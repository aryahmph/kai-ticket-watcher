import path from 'node:path';

export interface AppConfig {
  discordBotToken: string;
  discordGuildId: string | null;
  pollIntervalSeconds: number;
  pollJitterSeconds: number;
  playwrightHeadless: boolean;
  timezone: string;
  dataDir: string;
  sqlitePath: string;
  chromiumProfileDir: string;
  chromiumLockPath: string;
  screenshotsDir: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const discordBotToken = (env.DISCORD_BOT_TOKEN ?? '').trim();
  const discordGuildId = (env.DISCORD_GUILD_ID ?? '').trim() || null;

  const pollIntervalSeconds = parsePositiveInt(env.POLL_INTERVAL_SECONDS, 300);
  const pollJitterSeconds = Math.min(
    parseNonNegativeInt(env.POLL_JITTER_SECONDS, 30),
    Math.max(0, pollIntervalSeconds - 10),
  );

  const headlessRaw = (env.PLAYWRIGHT_HEADLESS ?? 'true').trim().toLowerCase();
  const playwrightHeadless = headlessRaw !== 'false' && headlessRaw !== '0';

  const timezone = (env.TZ ?? 'Asia/Jakarta').trim() || 'Asia/Jakarta';
  const dataDir = path.resolve(env.DATA_DIR ?? './data');

  return {
    discordBotToken,
    discordGuildId,
    pollIntervalSeconds,
    pollJitterSeconds,
    playwrightHeadless,
    timezone,
    dataDir,
    sqlitePath: path.join(dataDir, 'sqlite.db'),
    chromiumProfileDir: path.join(dataDir, 'chromium-profile'),
    chromiumLockPath: path.join(dataDir, 'chromium.lock'),
    screenshotsDir: path.join(dataDir, 'screenshots'),
  };
}

export function validateBotConfig(config: AppConfig): void {
  if (
    !config.discordBotToken ||
    config.discordBotToken.includes('replace_with_your_bot_token')
  ) {
    throw new Error(
      'DISCORD_BOT_TOKEN belum diisi di file .env. Buat bot & token lewat Discord Developer Portal lalu tempel ke .env.',
    );
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
