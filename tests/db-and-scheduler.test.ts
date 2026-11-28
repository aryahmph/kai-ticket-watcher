import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AppConfig } from '../src/config.ts';
import { AppDatabase } from '../src/db/database.ts';
import type { SegmentAvailability, StationCode } from '../src/domain/types.ts';
import { WatchScheduler, type MessageSender } from '../src/scheduler/poller.ts';
import { ScraperError } from '../src/scraper/errors.ts';

function makeTestConfig(): AppConfig {
  return {
    discordBotToken: 'TEST_DISCORD_BOT_TOKEN',
    discordGuildId: null,
    pollIntervalSeconds: 300,
    pollJitterSeconds: 30,
    playwrightHeadless: true,
    timezone: 'Asia/Jakarta',
    dataDir: '/tmp/kai-ticket-watcher-test',
    sqlitePath: ':memory:',
    chromiumProfileDir: '/tmp/kai-ticket-watcher-test/profile',
    chromiumLockPath: '/tmp/kai-ticket-watcher-test/chromium.lock',
    screenshotsDir: '/tmp/kai-ticket-watcher-test/screenshots',
  };
}

function makeFakeSender() {
  const sentMessages: Array<{ chatId: string; text: string }> = [];
  const sender: MessageSender = {
    sendMessage: async (chatId: string, text: string) => {
      sentMessages.push({ chatId, text });
    },
    sendPhoto: async (chatId: string, _filePath: string, caption: string) => {
      sentMessages.push({ chatId, text: caption || '[photo]' });
    },
  };
  return { sender, sentMessages };
}

describe('SQLite Watch Store & 3-Strike Scheduler Safety', () => {
  it('deduplicates identical active watches and supports stopping watches', () => {
    const db = new AppDatabase(':memory:');
    try {
      const first = db.createOrGetActiveWatch(
        '987654321',
        'LLG',
        'KPT',
        '2027-02-10',
      );
      const second = db.createOrGetActiveWatch(
        '987654321',
        'LLG',
        'KPT',
        '2027-02-10',
      );
      assert.equal(first.created, true);
      assert.equal(second.created, false);
      assert.equal(first.watch.id, second.watch.id);
      assert.equal(db.listActiveWatches('987654321').length, 1);

      db.stopWatch(first.watch.id, '987654321');
      assert.equal(db.listActiveWatches('987654321').length, 0);
    } finally {
      db.close();
    }
  });

  it('pauses polling and sends a Discord warning only on the 3rd consecutive failure', async () => {
    const db = new AppDatabase(':memory:');
    const { sender, sentMessages } = makeFakeSender();
    const config = makeTestConfig();

    db.createOrGetActiveWatch('987654321', 'LLG', 'KPT', '2027-02-10');

    const scheduler = new WatchScheduler({
      config,
      db,
      sender,
      sleepBetweenSegments: async () => undefined,
      searchSegment: async () => {
        throw new ScraperError(
          'BLOCKED',
          'Terdeteksi halaman tantangan Cloudflare / CAPTCHA di m.tiketkai.com.',
        );
      },
    });

    try {
      // Strike 1 -> still RUNNING, no pause alert
      await scheduler.runCycle();
      assert.equal(db.getSystemState().polling_state, 'RUNNING');
      assert.equal(db.getSystemState().consecutive_failures, 1);
      assert.equal(sentMessages.length, 0);

      // Strike 2 -> still RUNNING, no pause alert
      await scheduler.runCycle();
      assert.equal(db.getSystemState().polling_state, 'RUNNING');
      assert.equal(db.getSystemState().consecutive_failures, 2);
      assert.equal(sentMessages.length, 0);

      // Strike 3 -> PAUSED + sends Discord pause warning!
      await scheduler.runCycle();
      assert.equal(db.getSystemState().polling_state, 'PAUSED');
      assert.equal(db.getSystemState().consecutive_failures, 3);
      assert.equal(sentMessages.length, 1);
      assert.match(sentMessages[0].text, /PEMANTAUAN DIJEDA SEMENTARA/);

      // Resume resets failures to 0 and RUNNING
      const resumed = db.resumePolling();
      assert.equal(resumed.polling_state, 'RUNNING');
      assert.equal(resumed.consecutive_failures, 0);
    } finally {
      scheduler.stop();
      db.close();
    }
  });

  it('sends Split alert once, stays silent on repeat, and sends Upgrade alert when Direct opens', async () => {
    const db = new AppDatabase(':memory:');
    const { sender, sentMessages } = makeFakeSender();
    const config = makeTestConfig();

    db.createOrGetActiveWatch('987654321', 'LLG', 'KPT', '2027-02-10');

    let directOpen = false;
    const searchSegment = async (
      origin: StationCode,
      destination: StationCode,
      departureDate: string,
    ): Promise<SegmentAvailability> => {
      const isDirect = origin === 'LLG' && destination === 'KPT';
      const isSplitLeg =
        (origin === 'LLG' && destination === 'ME') ||
        (origin === 'ME' && destination === 'KPT');
      const available = isDirect ? directOpen : isSplitLeg;
      return {
        origin,
        destination,
        departureDate,
        available,
        trainName: 'KA Bukit Serelo',
        departTime: '10:15',
        arriveTime: '16:55',
        seatsLeft: available ? 3 : 0,
        priceRp: 32_000,
        subClass: 'Ekonomi (C)',
      };
    };

    const scheduler = new WatchScheduler({
      config,
      db,
      sender,
      searchSegment,
      sleepBetweenSegments: async () => undefined,
    });

    try {
      // Cycle 1: Split available -> alerts once
      await scheduler.runCycle();
      assert.equal(sentMessages.length, 1);
      assert.match(sentMessages[0].text, /TIKET SAMBUNG/);

      // Cycle 2: Still Split -> stays silent (anti-spam!)
      await scheduler.runCycle();
      assert.equal(sentMessages.length, 1);

      // Cycle 3: Direct opens up -> sends UPGRADE alert!
      directOpen = true;
      await scheduler.runCycle();
      assert.equal(sentMessages.length, 2);
      assert.match(sentMessages[1].text, /TIKET LANGSUNG TERBUKA/);
      assert.match(sentMessages[1].text, /Upgrade dari tiket sambung/);
    } finally {
      scheduler.stop();
      db.close();
    }
  });

  it('retries alert on next cycle and avoids scraper strikes when Discord sendMessage fails', async () => {
    const db = new AppDatabase(':memory:');
    const config = makeTestConfig();

    const w1 = db.createOrGetActiveWatch('111111', 'LLG', 'KPT', '2027-02-10').watch;
    const w2 = db.createOrGetActiveWatch('222222', 'LLG', 'KPT', '2027-02-10').watch;

    const sentMessages: Array<{ chatId: string; text: string }> = [];
    let failFirstChat = true;
    const sender: MessageSender = {
      sendMessage: async (chatId: string, text: string) => {
        if (chatId === '111111' && failFirstChat) {
          throw new Error('Discord network timeout');
        }
        sentMessages.push({ chatId, text });
      },
      sendPhoto: async () => undefined,
    };

    const searchSegment = async (
      origin: StationCode,
      destination: StationCode,
      departureDate: string,
    ): Promise<SegmentAvailability> => ({
      origin,
      destination,
      departureDate,
      available: true,
      trainName: 'KA Bukit Serelo',
      departTime: '10:15',
      arriveTime: '16:55',
      seatsLeft: 4,
      priceRp: 32_000,
      subClass: 'Ekonomi (C)',
    });

    const scheduler = new WatchScheduler({
      config,
      db,
      sender,
      searchSegment,
      sleepBetweenSegments: async () => undefined,
    });

    try {
      // Cycle 1: chat 111111 fails to send, chat 222222 still succeeds, 0 scraper strikes
      await scheduler.runCycle();
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0].chatId, '222222');
      assert.equal(db.getWatchById(w1.id)?.last_alert_tier, 'NONE');
      assert.equal(db.getWatchById(w2.id)?.last_alert_tier, 'DIRECT');
      assert.equal(db.getSystemState().consecutive_failures, 0);
      assert.equal(db.getSystemState().polling_state, 'RUNNING');

      // Cycle 2: Discord recovers -> w1 alert is retried, w2 stays silent
      failFirstChat = false;
      await scheduler.runCycle();
      assert.equal(sentMessages.length, 2);
      assert.equal(sentMessages[1].chatId, '111111');
      assert.equal(db.getWatchById(w1.id)?.last_alert_tier, 'DIRECT');
    } finally {
      scheduler.stop();
      db.close();
    }
  });
});
