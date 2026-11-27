import { Bot, type Context } from 'grammy';
import type { AppConfig } from '../config.ts';
import type { AppDatabase } from '../db/database.ts';
import {
  CycleSegmentCache,
  solveManualRoute,
  type SegmentFetcher,
} from '../domain/solver.ts';
import {
  formatStationLabel,
  getIntermediateStops,
  parseStationCode,
  validateRouteStations,
} from '../domain/stations.ts';
import {
  formatDateIdLong,
  formatDateIdMedium,
  validateTravelDate,
} from '../domain/time.ts';
import type { StationCode } from '../domain/types.ts';
import type { WatchScheduler } from '../scheduler/poller.ts';
import {
  formatManualCheckMessage,
  formatStatusMessage,
  formatWatchListMessage,
} from './formatters.ts';
import {
  buildDatePickerKeyboard,
  buildDestinationPickerKeyboard,
  buildMainMenuKeyboard,
  buildManualCheckKeyboard,
  buildOriginPickerKeyboard,
  buildResumeKeyboard,
  buildWatchAlertKeyboard,
  buildWatchListKeyboard,
  type WizardMode,
} from './keyboards.ts';

export interface BotDependencies {
  config: AppConfig;
  db: AppDatabase;
  searchSegment: SegmentFetcher;
  getScheduler: () => WatchScheduler;
}

const WELCOME_TEXT = [
  '🚆 Pantau Tiket KA Bukit Serelo',
  '📍 Rute: LLG ↔ LT ↔ ME ↔ PBM ↔ KPT (1 Dewasa)',
  '',
  'Bot mengecek kursi otomatis tiap ~5 menit:',
  '• Tiket langsung (tanpa pindah kursi)',
  '• Tiket sambung 2 tiket (kereta pagi yang sama, pindah kursi 1x)',
  '',
  'Pilih menu di bawah, atau ketik cepat:',
  '• /watch LLG KPT 2026-12-05',
  '• /check LLG KPT 2026-12-05',
].join('\n');

export function createTelegramBot(deps: BotDependencies): Bot {
  const bot = new Bot(deps.config.telegramBotToken);

  bot.command('start', async (ctx) => {
    await ctx.reply(WELCOME_TEXT, {
      reply_markup: buildMainMenuKeyboard(),
    });
  });

  bot.command('watch', async (ctx) => {
    const rawArgs = (ctx.match ?? '').trim();
    if (!rawArgs) {
      await ctx.reply(
        '🔔 Pantau Otomatis Tiap ~5 Menit\n\n1️⃣ Pilih stasiun keberangkatan:',
        { reply_markup: buildOriginPickerKeyboard('w') },
      );
      return;
    }

    const parts = rawArgs.split(/\s+/);
    if (parts.length < 3) {
      await ctx.reply(
        [
          'Format belum lengkap. Gunakan:',
          '`/watch <ASAL> <TUJUAN> <YYYY-MM-DD>`',
          '',
          'Contoh:',
          '`/watch LLG KPT 2026-12-05`',
          '',
          'Atau ketik /watch saja untuk memilih lewat tombol.',
        ].join('\n'),
        { parse_mode: 'Markdown' },
      );
      return;
    }

    const routeRes = validateRouteStations(parts[0], parts[1]);
    if (!routeRes.ok) {
      await ctx.reply(`❌ ${routeRes.error}`);
      return;
    }

    const dateRes = validateTravelDate(
      routeRes.origin,
      routeRes.destination,
      parts[2],
    );
    if (!dateRes.ok) {
      await ctx.reply(`❌ ${dateRes.error}`);
      return;
    }

    await handleAddWatch(
      ctx,
      deps,
      routeRes.origin,
      routeRes.destination,
      dateRes.departureDate,
    );
  });

  bot.command('check', async (ctx) => {
    const rawArgs = (ctx.match ?? '').trim();
    if (!rawArgs) {
      await ctx.reply(
        '🔍 Cek Tiket Sekarang\n\n1️⃣ Pilih stasiun keberangkatan:',
        { reply_markup: buildOriginPickerKeyboard('c') },
      );
      return;
    }

    const parts = rawArgs.split(/\s+/);
    if (parts.length < 3) {
      await ctx.reply(
        [
          'Format belum lengkap. Gunakan:',
          '`/check <ASAL> <TUJUAN> <YYYY-MM-DD>`',
          '',
          'Contoh:',
          '`/check LLG KPT 2026-12-05`',
          '',
          'Atau ketik /check saja untuk memilih lewat tombol.',
        ].join('\n'),
        { parse_mode: 'Markdown' },
      );
      return;
    }

    const routeRes = validateRouteStations(parts[0], parts[1]);
    if (!routeRes.ok) {
      await ctx.reply(`❌ ${routeRes.error}`);
      return;
    }

    const dateRes = validateTravelDate(
      routeRes.origin,
      routeRes.destination,
      parts[2],
    );
    if (!dateRes.ok) {
      await ctx.reply(`❌ ${dateRes.error}`);
      return;
    }

    await executeManualCheckAndReply(
      ctx,
      deps,
      routeRes.origin,
      routeRes.destination,
      dateRes.departureDate,
    );
  });

  bot.command('list', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const watches = deps.db.listActiveWatches(chatId);
    await ctx.reply(formatWatchListMessage(watches), {
      reply_markup: buildWatchListKeyboard(watches),
    });
  });

  bot.command('stop', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const arg = (ctx.match ?? '').trim().replace(/^#/, '');

    if (!arg) {
      const watches = deps.db.listActiveWatches(chatId);
      if (watches.length === 0) {
        await ctx.reply('Belum ada pantauan aktif yang perlu dihentikan.');
        return;
      }
      await ctx.reply('Pilih pantauan yang ingin dihentikan:', {
        reply_markup: buildWatchListKeyboard(watches),
      });
      return;
    }

    const id = Number.parseInt(arg, 10);
    if (!Number.isFinite(id) || id <= 0) {
      await ctx.reply(
        'Nomor pantauan tidak valid. Contoh: `/stop 12` (atau ketik `/list`).',
        { parse_mode: 'Markdown' },
      );
      return;
    }

    const stopped = deps.db.stopWatch(id, chatId);
    if (!stopped) {
      await ctx.reply(
        `Pantauan #${id} tidak ditemukan. Ketik /list untuk melihat pantauan yang aktif.`,
      );
      return;
    }

    await ctx.reply(
      `🛑 Pantauan #${stopped.id} (${stopped.origin_code} → ${stopped.dest_code}, ${formatDateIdMedium(stopped.departure_date)}) berhasil dihentikan.`,
    );
  });

  bot.command('status', async (ctx) => {
    const state = deps.db.getSystemState();
    const activeCount = deps.db.listActiveWatches().length;
    await ctx.reply(formatStatusMessage(state, activeCount), {
      reply_markup:
        state.polling_state === 'PAUSED'
          ? buildResumeKeyboard()
          : buildMainMenuKeyboard(),
    });
  });

  bot.command('resume', async (ctx) => {
    deps.db.resumePolling();
    deps.getScheduler().triggerImmediateCheck();
    await ctx.reply(
      '▶️ Pemantauan dilanjutkan! Bot segera mengecek ulang rute yang aktif.',
    );
  });

  // Callback query handlers for inline tap-to-use workflows
  bot.on('callback_query:data', async (ctx) => {
    const data = ctx.callbackQuery.data;
    const chatId = ctx.chat?.id ? String(ctx.chat.id) : String(ctx.from.id);

    if (data === 'menu:home') {
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(WELCOME_TEXT, {
        reply_markup: buildMainMenuKeyboard(),
      });
      return;
    }

    if (data === 'menu:list') {
      await ctx.answerCallbackQuery();
      const watches = deps.db.listActiveWatches(chatId);
      await ctx.editMessageText(formatWatchListMessage(watches), {
        reply_markup: buildWatchListKeyboard(watches),
      });
      return;
    }

    if (data === 'menu:status') {
      await ctx.answerCallbackQuery();
      const state = deps.db.getSystemState();
      const activeCount = deps.db.listActiveWatches().length;
      await ctx.editMessageText(formatStatusMessage(state, activeCount), {
        reply_markup:
          state.polling_state === 'PAUSED'
            ? buildResumeKeyboard()
            : buildMainMenuKeyboard(),
      });
      return;
    }

    if (data === 'sys:resume') {
      deps.db.resumePolling();
      deps.getScheduler().triggerImmediateCheck();
      await ctx.answerCallbackQuery({ text: 'Pemantauan dilanjutkan!' });
      await ctx.reply(
        '▶️ Pemantauan dilanjutkan! Bot sedang mengecek ulang rute yang aktif.',
      );
      return;
    }

    // Wizard Step 1: Pick Origin (`wiz:w:org` or `wiz:c:org`)
    const wizOrgMatch = data.match(/^wiz:(w|c):org$/);
    if (wizOrgMatch) {
      const mode = wizOrgMatch[1] as WizardMode;
      const title =
        mode === 'w'
          ? '🔔 Pantau Otomatis Tiap ~5 Menit'
          : '🔍 Cek Tiket Sekarang';
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(`${title}\n\n1️⃣ Pilih stasiun keberangkatan:`, {
        reply_markup: buildOriginPickerKeyboard(mode),
      });
      return;
    }

    // Wizard Step 2: Pick Destination (`wiz:w:dst:LLG`)
    const wizDstMatch = data.match(/^wiz:(w|c):dst:([A-Z]+)$/);
    if (wizDstMatch) {
      const mode = wizDstMatch[1] as WizardMode;
      const origin = parseStationCode(wizDstMatch[2]);
      if (!origin) {
        await ctx.answerCallbackQuery({ text: 'Stasiun tidak dikenali.' });
        return;
      }
      const title =
        mode === 'w'
          ? '🔔 Pantau Otomatis Tiap ~5 Menit'
          : '🔍 Cek Tiket Sekarang';
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(
        `${title}\n📍 Asal: ${formatStationLabel(origin)}\n\n2️⃣ Pilih stasiun tujuan:`,
        { reply_markup: buildDestinationPickerKeyboard(mode, origin) },
      );
      return;
    }

    // Wizard Step 3: Pick Date (`wiz:w:dt:LLG:KPT:0`)
    const wizDateMatch = data.match(/^wiz:(w|c):dt:([A-Z]+):([A-Z]+):(\d+)$/);
    if (wizDateMatch) {
      const mode = wizDateMatch[1] as WizardMode;
      const origin = parseStationCode(wizDateMatch[2]);
      const destination = parseStationCode(wizDateMatch[3]);
      const offset = Number.parseInt(wizDateMatch[4], 10);
      if (!origin || !destination || origin === destination) {
        await ctx.answerCallbackQuery({ text: 'Rute tidak valid.' });
        return;
      }
      const title =
        mode === 'w'
          ? '🔔 Pantau Otomatis Tiap ~5 Menit'
          : '🔍 Cek Tiket Sekarang';
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(
        `${title}\n📍 Rute: ${formatStationLabel(origin)} → ${formatStationLabel(destination)}\n\n3️⃣ Pilih tanggal berangkat:`,
        {
          reply_markup: buildDatePickerKeyboard(
            mode,
            origin,
            destination,
            offset,
          ),
        },
      );
      return;
    }

    // Execute Action (`act:w:LLG:KPT:2026-12-05` or `act:c:LLG:KPT:2026-12-05`)
    const actMatch = data.match(
      /^act:(w|c):([A-Z]+):([A-Z]+):(\d{4}-\d{2}-\d{2})$/,
    );
    if (actMatch) {
      const mode = actMatch[1] as WizardMode;
      const routeRes = validateRouteStations(actMatch[2], actMatch[3]);
      if (!routeRes.ok) {
        await ctx.answerCallbackQuery({
          text: routeRes.error,
          show_alert: true,
        });
        return;
      }
      const dateRes = validateTravelDate(
        routeRes.origin,
        routeRes.destination,
        actMatch[4],
      );
      if (!dateRes.ok) {
        await ctx.answerCallbackQuery({ text: dateRes.error, show_alert: true });
        return;
      }

      await ctx.answerCallbackQuery();
      if (mode === 'w') {
        await handleAddWatch(
          ctx,
          deps,
          routeRes.origin,
          routeRes.destination,
          dateRes.departureDate,
        );
      } else {
        await executeManualCheckAndReply(
          ctx,
          deps,
          routeRes.origin,
          routeRes.destination,
          dateRes.departureDate,
        );
      }
      return;
    }

    // Stop Watch button (`w:stp:12`)
    const stopMatch = data.match(/^w:stp:(\d+)$/);
    if (stopMatch) {
      const watchId = Number.parseInt(stopMatch[1], 10);
      const stopped = deps.db.stopWatch(watchId, chatId);
      if (!stopped) {
        await ctx.answerCallbackQuery({
          text: `Pantauan #${watchId} sudah tidak aktif.`,
        });
        return;
      }
      await ctx.answerCallbackQuery({
        text: `Pantauan #${watchId} dihentikan.`,
      });
      await ctx.reply(
        `🛑 Pantauan #${stopped.id} (${stopped.origin_code} → ${stopped.dest_code}, ${formatDateIdMedium(stopped.departure_date)}) telah dihentikan.`,
      );
      return;
    }

    // Check Now button on an existing Watch (`w:chk:12`)
    const checkWatchMatch = data.match(/^w:chk:(\d+)$/);
    if (checkWatchMatch) {
      const watchId = Number.parseInt(checkWatchMatch[1], 10);
      const watch = deps.db.getWatchById(watchId);
      if (!watch || watch.chat_id !== chatId) {
        await ctx.answerCallbackQuery({
          text: `Pantauan #${watchId} tidak ditemukan.`,
        });
        return;
      }
      await ctx.answerCallbackQuery({ text: 'Mengecek kursi sekarang...' });
      await executeManualCheckAndReply(
        ctx,
        deps,
        watch.origin_code,
        watch.dest_code,
        watch.departure_date,
        watch.status === 'ACTIVE' ? watch.id : undefined,
      );
      return;
    }

    await ctx.answerCallbackQuery();
  });

  bot.catch((err) => {
    console.error('[bot] Unhandled Telegram error:', err.error);
  });

  return bot;
}

async function handleAddWatch(
  ctx: Context,
  deps: BotDependencies,
  origin: StationCode,
  destination: StationCode,
  departureDate: string,
): Promise<void> {
  const chatId = String(ctx.chat?.id ?? ctx.from?.id);
  const { watch, created } = deps.db.createOrGetActiveWatch(
    chatId,
    origin,
    destination,
    departureDate,
  );

  const heading = created
    ? `✅ Pantauan #${watch.id} Aktif!`
    : `ℹ️ Pantauan #${watch.id} Sudah Aktif`;

  const footer = created
    ? 'Bot langsung mengecek sekarang, lalu lanjut memantau tiap ~5 menit. Pesan hanya dikirim saat ada kursi yang terbuka.'
    : 'Rute dan tanggal ini sudah dalam pemantauan otomatis tiap ~5 menit.';

  const msg = [
    heading,
    '',
    '🚆 KA Bukit Serelo • 1 Dewasa',
    `📍 ${formatStationLabel(origin)} → ${formatStationLabel(destination)}`,
    `📅 ${formatDateIdLong(departureDate)}`,
    '',
    footer,
  ].join('\n');

  await ctx.reply(msg, {
    reply_markup: buildWatchAlertKeyboard(watch.id),
  });

  if (created) {
    deps.getScheduler().triggerImmediateCheck();
  }
}

async function executeManualCheckAndReply(
  ctx: Context,
  deps: BotDependencies,
  origin: StationCode,
  destination: StationCode,
  departureDate: string,
  knownWatchId?: number,
): Promise<void> {
  const chatId = String(ctx.chat?.id ?? ctx.from?.id);
  const stopCount = getIntermediateStops(origin, destination).length;
  const waitHint =
    stopCount > 0
      ? 'Mohon tunggu ±10–25 detik (mengecek tiket langsung & potongan rute).'
      : 'Mohon tunggu beberapa detik...';

  const progressMsg = await ctx.reply(
    `⏳ Mengecek kursi KA Bukit Serelo...\n📍 ${origin} → ${destination} • 📅 ${formatDateIdMedium(departureDate)}\n\n${waitHint}`,
  );

  try {
    const cache = new CycleSegmentCache(deps.searchSegment);
    const result = await solveManualRoute(
      origin,
      destination,
      departureDate,
      cache.fetch,
    );

    const existingWatch =
      knownWatchId ??
      deps.db
        .listActiveWatches(chatId)
        .find(
          (w) =>
            w.origin_code === origin &&
            w.dest_code === destination &&
            w.departure_date === departureDate,
        )?.id;

    const text = formatManualCheckMessage(result);
    const keyboard = buildManualCheckKeyboard(
      origin,
      destination,
      departureDate,
      existingWatch,
    );

    await ctx.api.editMessageText(chatId, progressMsg.message_id, text, {
      reply_markup: keyboard,
      link_preview_options: { is_disabled: true },
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await ctx.api.editMessageText(
      chatId,
      progressMsg.message_id,
      `❌ Belum berhasil mengecek ${origin} → ${destination} (${formatDateIdMedium(departureDate)}):\n${errMsg}\n\nSilakan coba lagi beberapa saat.`,
    );
  }
}
