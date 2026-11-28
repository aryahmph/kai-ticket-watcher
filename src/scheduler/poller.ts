import fs from 'node:fs';
import { InputFile, type Api, type Bot } from 'grammy';
import type { AppConfig } from '../config.ts';
import type { AppDatabase } from '../db/database.ts';
import { evaluateAlertDecision } from '../domain/alerts.ts';
import {
  CycleSegmentCache,
  solveWatchRoute,
  type SegmentFetcher,
} from '../domain/solver.ts';
import {
  computeJitteredDelayMs,
  formatDateIdMedium,
  isDepartureExpired,
  nowIsoUtc,
} from '../domain/time.ts';
import type { WatchRow } from '../domain/types.ts';
import {
  formatPauseAlertCaption,
  formatWatchAlertMessage,
} from '../bot/formatters.ts';
import {
  buildResumeKeyboard,
  buildWatchAlertKeyboard,
} from '../bot/keyboards.ts';
import { ScraperError } from '../scraper/errors.ts';

export interface TelegramSender {
  api: Pick<Api, 'sendMessage' | 'sendPhoto'>;
}

export interface WatchCycleDependencies {
  config: AppConfig;
  db: AppDatabase;
  bot: TelegramSender | Bot;
  searchSegment: SegmentFetcher;
  sleepBetweenSegments?: (ms: number) => Promise<void>;
}

export interface SchedulerDependencies extends WatchCycleDependencies {
  closeScraper?: () => Promise<void>;
}

export type PreparedCycleState =
  | { status: 'PAUSED'; activeWatches: [] }
  | { status: 'IDLE'; activeWatches: [] }
  | { status: 'READY'; activeWatches: WatchRow[] };

export interface CycleOutcome {
  status: 'PAUSED' | 'IDLE' | 'COMPLETED' | 'FAILED_PAUSED' | 'FAILED_RETRY';
  nextDelayMs: number;
}

/**
 * Lightweight pre-check before touching Playwright/Chromium:
 * 1. Skips immediately if polling is PAUSED.
 * 2. Auto-expires watches whose departure cutoff has passed.
 * 3. Returns IDLE if zero active watches remain so Chromium never launches.
 */
export async function prepareWatchCycle(
  db: AppDatabase,
  bot: TelegramSender | Bot,
): Promise<PreparedCycleState> {
  const state = db.getSystemState();
  if (state.polling_state === 'PAUSED') {
    return { status: 'PAUSED', activeWatches: [] };
  }

  const allActive = db.listActiveWatches();
  const stillActive: WatchRow[] = [];

  for (const watch of allActive) {
    if (
      isDepartureExpired(
        watch.origin_code,
        watch.dest_code,
        watch.departure_date,
      )
    ) {
      db.markWatchExpired(watch.id);
      await bot.api
        .sendMessage(
          watch.chat_id,
          `⏰ Pantauan #${watch.id} (${watch.origin_code} → ${watch.dest_code}, ${formatDateIdMedium(watch.departure_date)}) selesai otomatis karena jam keberangkatan kereta sudah lewat.`,
        )
        .catch((err) => {
          console.error('[scheduler] Failed to send expiry notice:', err);
        });
    } else {
      stillActive.push(watch);
    }
  }

  if (stillActive.length === 0) {
    db.setNextCheckAt(null);
    return { status: 'IDLE', activeWatches: [] };
  }

  return { status: 'READY', activeWatches: stillActive };
}

/**
 * Executes one scraping cycle for the given active watches and updates SQLite state + Telegram alerts.
 */
export async function runPreparedWatchCycle(
  deps: WatchCycleDependencies,
  candidateWatches: WatchRow[],
): Promise<CycleOutcome> {
  const nextDelayMs = computeJitteredDelayMs(
    deps.config.pollIntervalSeconds,
    deps.config.pollJitterSeconds,
  );

  // Re-check in case another process paused polling while we waited on the file lock
  const freshState = deps.db.getSystemState();
  if (freshState.polling_state === 'PAUSED') {
    return { status: 'PAUSED', nextDelayMs };
  }

  const cycleCache = new CycleSegmentCache(deps.searchSegment, {
    sleepFn: deps.sleepBetweenSegments,
  });

  try {
    let checkedCount = 0;

    for (const watch of candidateWatches) {
      const latest = deps.db.getWatchById(watch.id);
      if (!latest || latest.status !== 'ACTIVE') {
        continue;
      }

      checkedCount += 1;
      const routeResult = await solveWatchRoute(
        latest.origin_code,
        latest.dest_code,
        latest.departure_date,
        cycleCache.fetch,
        { stopOnFirstSplit: latest.last_alert_tier !== 'NONE' },
      );

      const decision = evaluateAlertDecision(
        latest.last_alert_tier,
        routeResult.tier,
      );

      let nextTierToPersist = decision.nextTier;

      if (decision.shouldAlert && decision.alertKind) {
        const text = formatWatchAlertMessage(
          latest,
          routeResult,
          decision.alertKind,
        );
        try {
          await deps.bot.api.sendMessage(latest.chat_id, text, {
            reply_markup: buildWatchAlertKeyboard(latest.id),
            link_preview_options: { is_disabled: true },
          });
        } catch (sendErr) {
          // Keep previous alert tier so the next cycle retries delivery,
          // and avoid counting a transient Telegram error as a scraper strike.
          nextTierToPersist = latest.last_alert_tier;
          console.error(
            `[scheduler] Failed to send watch alert #${latest.id} to ${latest.chat_id}:`,
            sendErr,
          );
        }
      }

      deps.db.updateWatchAfterCheck(latest.id, nextTierToPersist, nowIsoUtc());
    }

    if (checkedCount === 0) {
      deps.db.setNextCheckAt(null);
      return { status: 'IDLE', nextDelayMs };
    }

    const nextIso = new Date(Date.now() + nextDelayMs).toISOString();
    deps.db.recordCycleSuccess(nowIsoUtc(), nextIso);
    console.log(
      `[scheduler] Cycle OK (${checkedCount} watches, ${cycleCache.stats.networkSearches} searches, ${cycleCache.stats.cacheHits} cache hits). Next in ~${Math.round(nextDelayMs / 1000)}s.`,
    );
    return { status: 'COMPLETED', nextDelayMs };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const screenshotPath =
      err instanceof ScraperError ? err.screenshotPath : null;

    const nextIso = new Date(Date.now() + nextDelayMs).toISOString();
    const failureOutcome = deps.db.recordCycleFailure(
      reason,
      nowIsoUtc(),
      nextIso,
    );

    console.error(
      `[scheduler] Cycle error (strike ${failureOutcome.state.consecutive_failures}/3): ${reason}`,
    );

    if (failureOutcome.justPaused) {
      await notifyThreeStrikePause(
        deps.db,
        deps.bot,
        reason,
        failureOutcome.state.consecutive_failures,
        screenshotPath,
      );
      return { status: 'FAILED_PAUSED', nextDelayMs };
    }

    return { status: 'FAILED_RETRY', nextDelayMs };
  }
}

async function notifyThreeStrikePause(
  db: AppDatabase,
  bot: TelegramSender | Bot,
  reason: string,
  failures: number,
  screenshotPath: string | null,
): Promise<void> {
  const caption = formatPauseAlertCaption(reason, failures);
  const keyboard = buildResumeKeyboard();

  const targetChats = new Set<string>(
    db.listActiveWatches().map((w) => w.chat_id),
  );

  const hasScreenshot =
    screenshotPath !== null && fs.existsSync(screenshotPath);

  for (const chatId of targetChats) {
    try {
      if (hasScreenshot && screenshotPath) {
        await bot.api.sendPhoto(chatId, new InputFile(screenshotPath), {
          caption,
          reply_markup: keyboard,
        });
      } else {
        await bot.api.sendMessage(chatId, caption, {
          reply_markup: keyboard,
        });
      }
    } catch (sendErr) {
      console.error(
        `[scheduler] Failed to send 3-strike pause alert to ${chatId}:`,
        sendErr,
      );
    }
  }
}

export class WatchScheduler {
  private readonly deps: SchedulerDependencies;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private cycleInFlight: Promise<void> | null = null;

  constructor(deps: SchedulerDependencies) {
    this.deps = deps;
  }

  start(): void {
    this.running = true;
    const state = this.deps.db.getSystemState();
    if (state.polling_state === 'PAUSED') {
      console.log(
        '[scheduler] Starting in PAUSED state (waiting for /resume command).',
      );
      return;
    }
    this.scheduleNext(2_000);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  triggerImmediateCheck(): void {
    if (!this.running) return;
    const state = this.deps.db.getSystemState();
    if (state.polling_state === 'PAUSED') return;

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scheduleNext(500);
  }

  private scheduleNext(delayMs?: number): void {
    if (!this.running) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const effectiveDelay =
      delayMs ??
      computeJitteredDelayMs(
        this.deps.config.pollIntervalSeconds,
        this.deps.config.pollJitterSeconds,
      );

    const nextCheckIso = new Date(Date.now() + effectiveDelay).toISOString();
    this.deps.db.setNextCheckAt(nextCheckIso);

    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runCycle();
    }, effectiveDelay);
  }

  async runCycle(): Promise<void> {
    if (this.cycleInFlight) {
      return this.cycleInFlight;
    }

    this.cycleInFlight = this.executeCycleInternal().finally(() => {
      this.cycleInFlight = null;
    });
    return this.cycleInFlight;
  }

  private async executeCycleInternal(): Promise<void> {
    const prepared = await prepareWatchCycle(this.deps.db, this.deps.bot);
    if (prepared.status === 'PAUSED') {
      return;
    }
    if (prepared.status === 'IDLE') {
      this.scheduleNext();
      return;
    }

    try {
      const outcome = await runPreparedWatchCycle(
        this.deps,
        prepared.activeWatches,
      );
      if (outcome.status === 'FAILED_PAUSED' || outcome.status === 'PAUSED') {
        return;
      }
      this.scheduleNext(outcome.nextDelayMs);
    } finally {
      if (this.deps.closeScraper) {
        await this.deps.closeScraper().catch(() => undefined);
      }
    }
  }
}
