import fs from 'node:fs';
import path from 'node:path';

export interface FileLockOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxLockAgeMs?: number;
}

interface LockMetadata {
  pid: number;
  createdAt: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_INTERVAL_MS = 400;
const DEFAULT_MAX_LOCK_AGE_MS = 5 * 60_000;
const CORRUPT_LOCK_GRACE_MS = 10_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists under a different user
    return code === 'EPERM';
  }
}

function tryEvictStaleLock(lockPath: string, maxLockAgeMs: number): boolean {
  try {
    const stat = fs.statSync(lockPath);
    const ageMs = Date.now() - stat.mtimeMs;

    if (ageMs > maxLockAgeMs) {
      fs.unlinkSync(lockPath);
      return true;
    }

    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) {
      if (ageMs > CORRUPT_LOCK_GRACE_MS) {
        fs.unlinkSync(lockPath);
        return true;
      }
      return false;
    }

    const parsed = JSON.parse(raw) as Partial<LockMetadata>;
    if (typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return true;
    }
    // Corrupt JSON after grace period -> evict
    try {
      const stat = fs.statSync(lockPath);
      if (Date.now() - stat.mtimeMs > CORRUPT_LOCK_GRACE_MS) {
        fs.unlinkSync(lockPath);
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function releaseOwnedLock(lockPath: string): void {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LockMetadata>;
      if (parsed.pid && parsed.pid !== process.pid) {
        return;
      }
    }
    fs.unlinkSync(lockPath);
  } catch {
    // Ignore if already removed
  }
}

/**
 * Serializes access to the persistent Chromium profile across separate OS processes
 * (e.g. scheduled cron worker vs on-demand `/check` worker spawned by the bot).
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxLockAgeMs = options.maxLockAgeMs ?? DEFAULT_MAX_LOCK_AGE_MS;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        const payload: LockMetadata = {
          pid: process.pid,
          createdAt: new Date().toISOString(),
        };
        fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }

      if (tryEvictStaleLock(lockPath, maxLockAgeMs)) {
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(
          'Browser sedang dipakai pengecekan lain dan melebihi batas waktu tunggu. Silakan coba lagi sesaat.',
        );
      }

      await sleep(pollIntervalMs);
    }
  }

  try {
    return await fn();
  } finally {
    releaseOwnedLock(lockPath);
  }
}
