import { loadConfig, validateBotConfig } from './config.ts';
import { createTelegramBot } from './bot/bot.ts';
import {
  runManualCheckViaWorker,
  triggerBackgroundCycleViaWorker,
} from './bot/worker-client.ts';
import { AppDatabase } from './db/database.ts';

async function main(): Promise<void> {
  const config = loadConfig();
  validateBotConfig(config);

  const db = new AppDatabase(config.sqlitePath);

  const bot = createTelegramBot({
    config,
    db,
    runManualCheck: runManualCheckViaWorker,
    triggerImmediateCycle: triggerBackgroundCycleViaWorker,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[bot] Received ${signal}, shutting down gracefully...`);
    await bot.stop().catch(() => undefined);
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
      console.warn('[bot] Could not set Telegram command list:', err);
    });

  console.log(
    '[bot] KAI Ticket Watcher Bot started (lightweight mode — Chromium runs only on-demand in worker/cron).',
  );

  await bot.start({
    onStart: (botInfo) => {
      console.log(`[bot] Telegram bot @${botInfo.username} is polling.`);
    },
  });
}

await main();
