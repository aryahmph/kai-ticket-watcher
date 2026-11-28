import type { Api } from 'grammy';
import { loadConfig, validateBotConfig } from './config.ts';
import { AppDatabase } from './db/database.ts';
import { CycleSegmentCache, solveManualRoute } from './domain/solver.ts';
import { validateRouteStations } from './domain/stations.ts';
import { validateTravelDate } from './domain/time.ts';
import {
  WORKER_JSON_PREFIX,
  type WorkerManualResponse,
} from './worker-protocol.ts';
import {
  prepareWatchCycle,
  runPreparedWatchCycle,
  type TelegramSender,
} from './scheduler/poller.ts';
import { withFileLock } from './scraper/file-lock.ts';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function createLazyTelegramSender(token: string): TelegramSender {
  let apiPromise: Promise<Api> | null = null;
  const getApi = (): Promise<Api> => {
    if (!apiPromise) {
      apiPromise = import('grammy').then(({ Api }) => new Api(token));
    }
    return apiPromise;
  };

  return {
    api: {
      sendMessage: (async (...args: Parameters<Api['sendMessage']>) => {
        const api = await getApi();
        return api.sendMessage(...args);
      }) as Api['sendMessage'],
      sendPhoto: (async (...args: Parameters<Api['sendPhoto']>) => {
        const api = await getApi();
        return api.sendPhoto(...args);
      }) as Api['sendPhoto'],
    },
  };
}

async function runCycleCommand(applyJitter: boolean): Promise<void> {
  const config = loadConfig();
  validateBotConfig(config);

  const db = new AppDatabase(config.sqlitePath);
  const sender = createLazyTelegramSender(config.telegramBotToken);

  try {
    // Fast pre-check BEFORE loading Playwright or opening Chromium:
    // If paused or 0 active watches, exit in milliseconds with ~0 extra RAM.
    const prepared = await prepareWatchCycle(db, sender);
    if (prepared.status === 'PAUSED') {
      console.log('[cron] Polling is PAUSED — skipping cycle (Chromium not opened).');
      return;
    }
    if (prepared.status === 'IDLE') {
      console.log('[cron] 0 active watches — skipping cycle (Chromium not opened).');
      return;
    }

    if (applyJitter && config.pollJitterSeconds > 0) {
      const jitterMs = Math.round(Math.random() * config.pollJitterSeconds * 1000);
      if (jitterMs > 0) {
        await sleep(jitterMs);
      }
    }

    await withFileLock(config.chromiumLockPath, async () => {
      const { KaiScraper } = await import('./scraper/kai-scraper.ts');
      const scraper = new KaiScraper(config);
      try {
        await runPreparedWatchCycle(
          {
            config,
            db,
            bot: sender,
            searchSegment: scraper.searchSegment,
          },
          prepared.activeWatches,
        );
      } finally {
        await scraper.close();
      }
    });
  } finally {
    db.close();
  }
}

async function runManualCommand(
  originRaw: string,
  destRaw: string,
  dateRaw: string,
): Promise<void> {
  const writePayload = (payload: WorkerManualResponse): void => {
    process.stdout.write(`\n${WORKER_JSON_PREFIX}${JSON.stringify(payload)}\n`);
  };

  const routeRes = validateRouteStations(originRaw, destRaw);
  if (!routeRes.ok) {
    writePayload({ ok: false, error: routeRes.error });
    process.exitCode = 1;
    return;
  }

  const dateRes = validateTravelDate(
    routeRes.origin,
    routeRes.destination,
    dateRaw,
  );
  if (!dateRes.ok) {
    writePayload({ ok: false, error: dateRes.error });
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();

  try {
    const result = await withFileLock(config.chromiumLockPath, async () => {
      const { KaiScraper } = await import('./scraper/kai-scraper.ts');
      const scraper = new KaiScraper(config);
      try {
        const cache = new CycleSegmentCache(scraper.searchSegment);
        return await solveManualRoute(
          routeRes.origin,
          routeRes.destination,
          dateRes.departureDate,
          cache.fetch,
        );
      } finally {
        await scraper.close();
      }
    });

    writePayload({ ok: true, result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writePayload({ ok: false, error: message });
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mode = args[0] ?? 'cycle';

  if (mode === 'cycle' || mode.startsWith('--')) {
    const applyJitter = args.includes('--jitter');
    await runCycleCommand(applyJitter);
    return;
  }

  if (mode === 'manual') {
    const originRaw = args[1] ?? '';
    const destRaw = args[2] ?? '';
    const dateRaw = args[3] ?? '';
    await runManualCommand(originRaw, destRaw, dateRaw);
    return;
  }

  console.error(
    `Unknown worker mode "${mode}". Expected "cycle [--jitter]" or "manual <ORIGIN> <DEST> <YYYY-MM-DD>".`,
  );
  process.exitCode = 1;
}

if (import.meta.main) {
  await main();
}
