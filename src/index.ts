import { loadConfig, validateBotConfig } from './config.ts';
import { createTelegramBot } from './bot/bot.ts';
import { AppDatabase } from './db/database.ts';
import { KaiScraper } from './scraper/kai-scraper.ts';
import { WatchScheduler } from './scheduler/poller.ts';

async function main(): Promise<void> {
  const config = loadConfig();
  validateBotConfig(config);

  const db = new AppDatabase(config.sqlitePath);
  const scraper = new KaiScraper(config);

  let scheduler!: WatchScheduler;
  const bot = createTelegramBot({
    config,
    db,
    searchSegment: scraper.searchSegment,
    getScheduler: () => scheduler,
  });

  scheduler = new WatchScheduler({
    config,
    db,
    bot,
    searchSegment: scraper.searchSegment,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[main] Received ${signal}, shutting down gracefully...`);
    scheduler.stop();
    await bot.stop().catch(() => undefined);
    await scraper.close().catch(() => undefined);
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await bot.api
    .setMyCommands([
      { command: 'start', description: 'Buka menu utama' },
      { command: 'watch', description: 'Pantau kursi otomatis tiap ~5 menit' },
      { command: 'check', description: 'Cek kursi sekarang (+ tiket sambung)' },
      { command: 'list', description: 'Lihat daftar pantauan aktif' },
      { command: 'stop', description: 'Hentikan pantauan aktif' },
      { command: 'status', description: 'Lihat kondisi bot & jadwal cek' },
      { command: 'resume', description: 'Lanjutkan pantauan yang dijeda' },
    ])
    .catch((err) => {
      console.warn('[main] Could not set Telegram command list:', err);
    });

  scheduler.start();

  console.log(
    `[main] KAI Ticket Watcher started (headless=${config.playwrightHeadless}, interval=${config.pollIntervalSeconds}s ± ${config.pollJitterSeconds}s).`,
  );

  await bot.start({
    onStart: (botInfo) => {
      console.log(`[main] Telegram bot @${botInfo.username} is polling.`);
    },
  });
}

await main();
