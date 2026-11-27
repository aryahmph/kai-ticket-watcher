import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nowIsoUtc } from '../domain/time.ts';
import type {
  AlertTier,
  StationCode,
  SystemStateRow,
  WatchRow,
} from '../domain/types.ts';

export const MAX_CONSECUTIVE_FAILURES = 3;

export class AppDatabase {
  private readonly db: DatabaseSync;

  constructor(sqlitePath: string) {
    if (sqlitePath !== ':memory:') {
      fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
    }
    this.db = new DatabaseSync(sqlitePath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS watches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        origin_code TEXT NOT NULL,
        dest_code TEXT NOT NULL,
        departure_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'STOPPED', 'EXPIRED')),
        last_alert_tier TEXT NOT NULL DEFAULT 'NONE' CHECK (last_alert_tier IN ('NONE', 'SPLIT_2LEG', 'DIRECT')),
        last_checked_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_watches_status ON watches(status);
      CREATE INDEX IF NOT EXISTS idx_watches_chat_status ON watches(chat_id, status);

      CREATE TABLE IF NOT EXISTS system_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        polling_state TEXT NOT NULL DEFAULT 'RUNNING' CHECK (polling_state IN ('RUNNING', 'PAUSED')),
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT,
        paused_at TEXT,
        last_cycle_at TEXT,
        next_check_at TEXT
      );

      INSERT OR IGNORE INTO system_state (id, polling_state, consecutive_failures)
      VALUES (1, 'RUNNING', 0);

      UPDATE watches SET origin_code = 'KPT' WHERE origin_code = 'PYK';
      UPDATE watches SET dest_code = 'KPT' WHERE dest_code = 'PYK';
    `);
  }

  close(): void {
    this.db.close();
  }

  createOrGetActiveWatch(
    chatId: string,
    origin: StationCode,
    destination: StationCode,
    departureDate: string,
  ): { watch: WatchRow; created: boolean } {
    const existing = this.db
      .prepare(
        `SELECT * FROM watches
         WHERE chat_id = ? AND origin_code = ? AND dest_code = ? AND departure_date = ? AND status = 'ACTIVE'
         ORDER BY id ASC LIMIT 1`,
      )
      .get(chatId, origin, destination, departureDate) as unknown as WatchRow | undefined;

    if (existing) {
      return { watch: existing, created: false };
    }

    const createdAt = nowIsoUtc();
    const result = this.db
      .prepare(
        `INSERT INTO watches (chat_id, origin_code, dest_code, departure_date, status, last_alert_tier, last_checked_at, created_at)
         VALUES (?, ?, ?, ?, 'ACTIVE', 'NONE', NULL, ?)`,
      )
      .run(chatId, origin, destination, departureDate, createdAt);

    const watch = this.getWatchById(Number(result.lastInsertRowid));
    if (!watch) {
      throw new Error('Failed to retrieve newly created watch row.');
    }
    return { watch, created: true };
  }

  getWatchById(id: number): WatchRow | null {
    const row = this.db
      .prepare('SELECT * FROM watches WHERE id = ?')
      .get(id) as unknown as WatchRow | undefined;
    return row ?? null;
  }

  listActiveWatches(chatId?: string): WatchRow[] {
    if (chatId) {
      return this.db
        .prepare(
          `SELECT * FROM watches
           WHERE chat_id = ? AND status = 'ACTIVE'
           ORDER BY departure_date ASC, id ASC`,
        )
        .all(chatId) as unknown as WatchRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM watches
         WHERE status = 'ACTIVE'
         ORDER BY departure_date ASC, id ASC`,
      )
      .all() as unknown as WatchRow[];
  }

  stopWatch(id: number, chatId?: string): WatchRow | null {
    const existing = this.getWatchById(id);
    if (!existing) return null;
    if (chatId && existing.chat_id !== chatId) return null;

    this.db
      .prepare(`UPDATE watches SET status = 'STOPPED' WHERE id = ?`)
      .run(id);
    return this.getWatchById(id);
  }

  markWatchExpired(id: number): WatchRow | null {
    this.db
      .prepare(`UPDATE watches SET status = 'EXPIRED' WHERE id = ? AND status = 'ACTIVE'`)
      .run(id);
    return this.getWatchById(id);
  }

  updateWatchAfterCheck(
    id: number,
    nextTier: AlertTier,
    checkedAtIso: string = nowIsoUtc(),
  ): void {
    this.db
      .prepare(
        `UPDATE watches
         SET last_alert_tier = ?, last_checked_at = ?
         WHERE id = ?`,
      )
      .run(nextTier, checkedAtIso, id);
  }

  getSystemState(): SystemStateRow {
    const row = this.db
      .prepare('SELECT * FROM system_state WHERE id = 1')
      .get() as unknown as SystemStateRow | undefined;
    if (!row) {
      throw new Error('Missing system_state singleton row.');
    }
    return row;
  }

  setNextCheckAt(nextCheckAtIso: string | null): void {
    this.db
      .prepare('UPDATE system_state SET next_check_at = ? WHERE id = 1')
      .run(nextCheckAtIso);
  }

  recordCycleSuccess(
    checkedAtIso: string = nowIsoUtc(),
    nextCheckAtIso: string | null = null,
  ): SystemStateRow {
    this.db
      .prepare(
        `UPDATE system_state
         SET consecutive_failures = 0,
             pause_reason = NULL,
             last_cycle_at = ?,
             next_check_at = ?
         WHERE id = 1`,
      )
      .run(checkedAtIso, nextCheckAtIso);
    return this.getSystemState();
  }

  /**
   * Increments consecutive failures; pauses polling on the 3rd consecutive strike.
   */
  recordCycleFailure(
    reason: string,
    nowIso: string = nowIsoUtc(),
    nextCheckAtIso: string | null = null,
  ): { state: SystemStateRow; justPaused: boolean } {
    const current = this.getSystemState();
    const nextFailures = current.consecutive_failures + 1;
    const shouldPause = nextFailures >= MAX_CONSECUTIVE_FAILURES;

    if (shouldPause) {
      this.db
        .prepare(
          `UPDATE system_state
           SET polling_state = 'PAUSED',
               consecutive_failures = ?,
               pause_reason = ?,
               paused_at = ?,
               last_cycle_at = ?,
               next_check_at = NULL
           WHERE id = 1`,
        )
        .run(nextFailures, reason, nowIso, nowIso);
    } else {
      this.db
        .prepare(
          `UPDATE system_state
           SET consecutive_failures = ?,
               pause_reason = ?,
               last_cycle_at = ?,
               next_check_at = ?
           WHERE id = 1`,
        )
        .run(nextFailures, reason, nowIso, nextCheckAtIso);
    }

    return {
      state: this.getSystemState(),
      justPaused: shouldPause && current.polling_state !== 'PAUSED',
    };
  }

  resumePolling(nextCheckAtIso: string | null = null): SystemStateRow {
    this.db
      .prepare(
        `UPDATE system_state
         SET polling_state = 'RUNNING',
             consecutive_failures = 0,
             pause_reason = NULL,
             paused_at = NULL,
             next_check_at = ?
         WHERE id = 1`,
      )
      .run(nextCheckAtIso);
    return this.getSystemState();
  }
}
