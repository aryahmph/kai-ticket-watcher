import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseWorkerManualStdout } from '../src/bot/worker-client.ts';
import { AppDatabase } from '../src/db/database.ts';
import { prepareWatchCycle, type TelegramSender } from '../src/scheduler/poller.ts';
import { withFileLock } from '../src/scraper/file-lock.ts';
import { WORKER_JSON_PREFIX } from '../src/worker-protocol.ts';

const dummySender: TelegramSender = {
  api: {
    sendMessage: (async () => ({ message_id: 1 })) as unknown as TelegramSender['api']['sendMessage'],
    sendPhoto: (async () => ({ message_id: 1 })) as unknown as TelegramSender['api']['sendPhoto'],
  },
};

describe('Separated Worker, File Lock & Idle Chromium Skipping', () => {
  it('serializes concurrent tasks and evicts stale locks from dead PIDs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kai-lock-test-'));
    const lockPath = path.join(tmpDir, 'chromium.lock');

    try {
      // Write a fake stale lock with a guaranteed-dead high PID
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999_999_999, createdAt: '2026-01-01T00:00:00.000Z' }),
        'utf8',
      );

      const events: string[] = [];

      await Promise.all([
        withFileLock(
          lockPath,
          async () => {
            events.push('start-1');
            await new Promise((r) => setTimeout(r, 60));
            events.push('end-1');
          },
          { pollIntervalMs: 15, timeoutMs: 2_000 },
        ),
        withFileLock(
          lockPath,
          async () => {
            events.push('start-2');
            await new Promise((r) => setTimeout(r, 20));
            events.push('end-2');
          },
          { pollIntervalMs: 15, timeoutMs: 2_000 },
        ),
      ]);

      // Tasks must not interleave
      const validOrder1 =
        events.join(',') === 'start-1,end-1,start-2,end-2';
      const validOrder2 =
        events.join(',') === 'start-2,end-2,start-1,end-1';
      assert.equal(validOrder1 || validOrder2, true);
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns IDLE or PAUSED in prepareWatchCycle so Chromium never launches unnecessarily', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const idle = await prepareWatchCycle(db, dummySender);
      assert.equal(idle.status, 'IDLE');
      assert.equal(idle.activeWatches.length, 0);

      db.createOrGetActiveWatch('111', 'LLG', 'KPT', '2027-02-10');
      const ready = await prepareWatchCycle(db, dummySender);
      assert.equal(ready.status, 'READY');
      assert.equal(ready.activeWatches.length, 1);

      db.recordCycleFailure('err1');
      db.recordCycleFailure('err2');
      db.recordCycleFailure('err3');
      const paused = await prepareWatchCycle(db, dummySender);
      assert.equal(paused.status, 'PAUSED');
    } finally {
      db.close();
    }
  });

  it('parses structured manual worker stdout even with preceding log lines', () => {
    const stdout = [
      '[playwright] browser started',
      `${WORKER_JSON_PREFIX}${JSON.stringify({ ok: false, error: 'Situs sedang penuh' })}`,
    ].join('\n');

    const parsed = parseWorkerManualStdout(stdout);
    assert.deepEqual(parsed, { ok: false, error: 'Situs sedang penuh' });
  });
});
