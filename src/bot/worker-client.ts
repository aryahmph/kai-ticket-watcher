import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ManualRouteResult, StationCode } from '../domain/types.ts';
import {
  WORKER_JSON_PREFIX,
  type WorkerManualResponse,
} from '../worker-protocol.ts';

const WORKER_SCRIPT_PATH = fileURLToPath(
  new URL('../worker.ts', import.meta.url),
);

const MANUAL_WORKER_TIMEOUT_MS = 180_000;

export function parseWorkerManualStdout(stdout: string): WorkerManualResponse | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (line.startsWith(WORKER_JSON_PREFIX)) {
      const jsonPart = line.slice(WORKER_JSON_PREFIX.length);
      return JSON.parse(jsonPart) as WorkerManualResponse;
    }
  }
  return null;
}

/**
 * Spawns a short-lived worker process to run `/check` with Playwright,
 * parses the JSON result, and lets the OS reclaim 100% of Chromium RAM on exit.
 */
export function runManualCheckViaWorker(
  origin: StationCode,
  destination: StationCode,
  departureDate: string,
): Promise<ManualRouteResult> {
  return new Promise<ManualRouteResult>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [WORKER_SCRIPT_PATH, 'manual', origin, destination, departureDate],
      {
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, MANUAL_WORKER_TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);

      if (timedOut) {
        reject(
          new Error(
            'Waktu pengecekan habis (>3 menit). Silakan coba lagi beberapa saat.',
          ),
        );
        return;
      }

      try {
        const parsed = parseWorkerManualStdout(stdout);
        if (parsed) {
          if (parsed.ok) {
            resolve(parsed.result);
          } else {
            reject(new Error(parsed.error));
          }
          return;
        }
      } catch (parseErr) {
        reject(
          new Error(
            `Gagal membaca hasil pengecekan worker: ${
              parseErr instanceof Error ? parseErr.message : String(parseErr)
            }`,
          ),
        );
        return;
      }

      const fallbackErr =
        stderr.trim() ||
        `Worker pengecekan berhenti lebih awal (kode keluar: ${code ?? 'unknown'}).`;
      reject(new Error(fallbackErr));
    });
  });
}

let cycleSubprocessInFlight = false;
let cycleFollowUpQueued = false;

/**
 * Triggers a non-blocking one-shot `worker.ts cycle` in a child process
 * (used right after adding a new `/watch` or tapping `/resume`).
 */
export function triggerBackgroundCycleViaWorker(): void {
  if (cycleSubprocessInFlight) {
    cycleFollowUpQueued = true;
    return;
  }

  cycleSubprocessInFlight = true;
  const child = spawn(process.execPath, [WORKER_SCRIPT_PATH, 'cycle'], {
    env: process.env,
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  child.on('error', (err) => {
    console.error('[bot] Failed to spawn background check worker:', err);
  });

  child.on('close', () => {
    cycleSubprocessInFlight = false;
    if (cycleFollowUpQueued) {
      cycleFollowUpQueued = false;
      triggerBackgroundCycleViaWorker();
    }
  });
}
