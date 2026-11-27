import fs from 'node:fs';
import { InputFile, type Bot } from 'grammy';
import type { AppConfig } from '../config.ts';
import type { AppDatabase } from '../db/database.ts';
import { evaluateAlertDecision } from '../domain/alerts.ts';
import { CycleSegmentCache, solveWatchRoute } from '../domain/solver.ts';
import {
  computeJitteredDelayMs,
  formatDateIdMedium,
  isDepartureExpired,
  nowIsoUtc,
} from '../domain/time.ts';
import {
  formatPauseAlertCaption,
  formatWatchAlertMessage,
} from '../bot/formatters.ts';
import {
  buildResumeKeyboard,
  buildWatchAlertKeyboard,
} from '../bot/keyboards.ts';
import { ScraperError } from '../scraper/errors.ts';
import type { SegmentFetcher } from '../domain/solver.ts';

export interface SchedulerDependencies {
  config: AppConfig;
  db: AppDatabase;
  bot: Bot;
  searchSegment: SegmentFetcher;
  sleepBetweenSegments?: (ms: number) => Promise<void>;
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
    const state = this.deps.db.getSystemState();
    if (state.polling_state === 'PAUSED') {
      return;
    }

    const allActive = this.deps.db.listActiveWatches();

    // Step 1: Auto-expire watches whose morning/station departure time has passed
    const stillActive = [];
    for (const watch of allActive) {
      if (
        isDepartureExpired(
          watch.origin_code,
          watch.dest_code,
          watch.departure_date,
        )
      ) {
        this.deps.db.markWatchExpired(watch.id);
        await this.deps.bot.api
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

    // If no active watches exist, wait quietly until next cycle or until a watch is added
    if (stillActive.length === 0) {
      this.scheduleNext();
      return;
    }

    const cycleCache = new CycleSegmentCache(this.deps.searchSegment, {
      sleepFn: this.deps.sleepBetweenSegments,
    });

    try {
      for (const watch of stillActive) {
        // Re-verify watch wasn't stopped mid-cycle by user
        const latest = this.deps.db.getWatchById(watch.id);
        if (!latest || latest.status !== 'ACTIVE') {
          continue;
        }

        const routeResult = await solveWatchRoute(
          latest.origin_code,
          latest.dest_code,
          latest.departure_date,
          cycleCache.fetch,
        );

        const decision = evaluateAlertDecision(
          latest.last_alert_tier,
          routeResult.tier,
        );

        this.deps.db.updateWatchAfterCheck(
          latest.id,
          decision.nextTier,
          nowIsoUtc(),
        );

        if (decision.shouldAlert && decision.alertKind) {
          const text = formatWatchAlertMessage(
            latest,
            routeResult,
            decision.alertKind,
          );
          await this.deps.bot.api.sendMessage(latest.chat_id, text, {
            reply_markup: buildWatchAlertKeyboard(latest.id),
            link_preview_options: { is_disabled: true },
          });
        }
      }

      const nextDelayMs = computeJitteredDelayMs(
        this.deps.config.pollIntervalSeconds,
        this.deps.config.pollJitterSeconds,
      );
      const nextIso = new Date(Date.now() + nextDelayMs).toISOString();
      this.deps.db.recordCycleSuccess(nowIsoUtc(), nextIso);
      console.log(
        `[scheduler] Cycle OK (${stillActive.length} watches, ${cycleCache.stats.networkSearches} searches, ${cycleCache.stats.cacheHits} cache hits). Next in ${Math.round(nextDelayMs / 1000)}s.`,
      );
      this.scheduleNext(nextDelayMs);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const screenshotPath =
        err instanceof ScraperError ? err.screenshotPath : null;

      const nextDelayMs = computeJitteredDelayMs(
        this.deps.config.pollIntervalSeconds,
        this.deps.config.pollJitterSeconds,
      );
      const nextIso = new Date(Date.now() + nextDelayMs).toISOString();
      const failureOutcome = this.deps.db.recordCycleFailure(
        reason,
        nowIsoUtc(),
        nextIso,
      );

      console.error(
        `[scheduler] Cycle error (strike ${failureOutcome.state.consecutive_failures}/3): ${reason}`,
      );

      if (failureOutcome.justPaused) {
        await this.notifyThreeStrikePause(
          reason,
          failureOutcome.state.consecutive_failures,
          screenshotPath,
        );
        return;
      }

      this.scheduleNext(nextDelayMs);
    }
  }

  private async notifyThreeStrikePause(
    reason: string,
    failures: number,
    screenshotPath: string | null,
  ): Promise<void> {
    const caption = formatPauseAlertCaption(reason, failures);
    const keyboard = buildResumeKeyboard();

    const targetChats = new Set<string>(
      this.deps.db.listActiveWatches().map((w) => w.chat_id),
    );

    const hasScreenshot =
      screenshotPath !== null && fs.existsSync(screenshotPath);

    for (const chatId of targetChats) {
      try {
        if (hasScreenshot && screenshotPath) {
          await this.deps.bot.api.sendPhoto(
            chatId,
            new InputFile(screenshotPath),
            {
              caption,
              reply_markup: keyboard,
            },
          );
        } else {
          await this.deps.bot.api.sendMessage(chatId, caption, {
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
}
