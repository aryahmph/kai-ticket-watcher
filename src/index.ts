import { loadConfig, validateBotConfig } from './config.ts';
import { createDiscordBot } from './bot/bot.ts';
import {
  runManualCheckViaWorker,
  triggerBackgroundCycleViaWorker,
} from './bot/worker-client.ts';
import { AppDatabase } from './db/database.ts';

async function main(): Promise<void> {
  const config = loadConfig();
  validateBotConfig(config);

  const db = new AppDatabase(config.sqlitePath);

  const client = createDiscordBot({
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
    await client.destroy();
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  console.log(
    '[bot] KAI Ticket Watcher Bot starting (lightweight mode — Chromium runs only on-demand in worker/cron).',
  );

  await client.login(config.discordBotToken);
}

await main();
