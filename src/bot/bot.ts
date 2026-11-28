import {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
} from 'discord.js';
import type { AppConfig } from '../config.ts';
import type { AppDatabase } from '../db/database.ts';
import {
  CORRIDOR_STATIONS,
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
import type { ManualRouteResult, StationCode } from '../domain/types.ts';
import { truncateDiscordMessage } from './discord-sender.ts';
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
  runManualCheck: (
    origin: StationCode,
    destination: StationCode,
    departureDate: string,
  ) => Promise<ManualRouteResult>;
  triggerImmediateCycle: () => void;
}

const WELCOME_TEXT = [
  '🚆 Pantau Tiket KA Bukit Serelo',
  '📍 Rute: LLG ↔ LT ↔ ME ↔ PBM ↔ KPT (1 Dewasa)',
  '',
  'Bot mengecek kursi otomatis tiap ~5 menit:',
  '• Tiket langsung (tanpa pindah kursi)',
  '• Tiket sambung 2 tiket (kereta pagi yang sama, pindah kursi 1x)',
  '',
  'Pilih menu di bawah, atau pakai slash command cepat:',
  '• `/watch asal:LLG tujuan:KPT tanggal:2026-12-05`',
  '• `/check asal:LLG tujuan:KPT tanggal:2026-12-05`',
].join('\n');

const STATION_CHOICES = CORRIDOR_STATIONS.map((st) => ({
  name: `${st.name} (${st.code})`,
  value: st.code,
}));

export function buildSlashCommands() {
  return [
    new SlashCommandBuilder()
      .setName('start')
      .setDescription('Buka menu utama'),
    new SlashCommandBuilder()
      .setName('watch')
      .setDescription('Pantau kursi otomatis tiap ~5 menit')
      .addStringOption((opt) =>
        opt
          .setName('asal')
          .setDescription('Stasiun keberangkatan (opsional — kosongkan untuk pilih lewat tombol)')
          .setRequired(false)
          .addChoices(...STATION_CHOICES),
      )
      .addStringOption((opt) =>
        opt
          .setName('tujuan')
          .setDescription('Stasiun tujuan')
          .setRequired(false)
          .addChoices(...STATION_CHOICES),
      )
      .addStringOption((opt) =>
        opt
          .setName('tanggal')
          .setDescription('Tanggal berangkat (format YYYY-MM-DD, contoh: 2026-12-05)')
          .setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName('check')
      .setDescription('Cek kursi sekarang (+ tiket sambung)')
      .addStringOption((opt) =>
        opt
          .setName('asal')
          .setDescription('Stasiun keberangkatan (opsional — kosongkan untuk pilih lewat tombol)')
          .setRequired(false)
          .addChoices(...STATION_CHOICES),
      )
      .addStringOption((opt) =>
        opt
          .setName('tujuan')
          .setDescription('Stasiun tujuan')
          .setRequired(false)
          .addChoices(...STATION_CHOICES),
      )
      .addStringOption((opt) =>
        opt
          .setName('tanggal')
          .setDescription('Tanggal berangkat (format YYYY-MM-DD, contoh: 2026-12-05)')
          .setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName('list')
      .setDescription('Lihat daftar pantauan aktif'),
    new SlashCommandBuilder()
      .setName('stop')
      .setDescription('Hentikan pantauan aktif')
      .addIntegerOption((opt) =>
        opt
          .setName('id')
          .setDescription('Nomor pantauan yang ingin dihentikan (kosongkan untuk pilih lewat tombol)')
          .setRequired(false)
          .setMinValue(1),
      ),
    new SlashCommandBuilder()
      .setName('status')
      .setDescription('Lihat kondisi bot & jadwal cek'),
    new SlashCommandBuilder()
      .setName('resume')
      .setDescription('Lanjutkan pantauan yang dijeda'),
  ].map((cmd) => cmd.toJSON());
}

export function createDiscordBot(deps: BotDependencies): Client {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds],
  });

  client.once(Events.ClientReady, async (readyClient) => {
    console.log(`[bot] Discord bot @${readyClient.user.tag} is online.`);

    const commands = buildSlashCommands();
    try {
      if (deps.config.discordGuildId) {
        await readyClient.application.commands.set(
          commands,
          deps.config.discordGuildId,
        );
        console.log(
          `[bot] Registered ${commands.length} guild slash commands for guild ${deps.config.discordGuildId}.`,
        );
      } else {
        await readyClient.application.commands.set(commands);
        console.log(
          `[bot] Registered ${commands.length} global slash commands.`,
        );
      }
    } catch (err) {
      console.warn('[bot] Could not register Discord slash commands:', err);
    }
  });

  client.on(Events.InteractionCreate, async (interaction: Interaction) => {
    try {
      if (interaction.isChatInputCommand()) {
        await handleSlashCommand(interaction, deps);
      } else if (interaction.isButton()) {
        await handleButtonInteraction(interaction, deps);
      }
    } catch (err) {
      console.error('[bot] Unhandled Discord interaction error:', err);
      if (interaction.isRepliable()) {
        const errorContent = '❌ Terjadi kesalahan saat memproses permintaan. Silakan coba lagi.';
        if (interaction.replied || interaction.deferred) {
          await interaction.followUp({ content: errorContent, flags: MessageFlags.Ephemeral }).catch(() => undefined);
        } else {
          await interaction.reply({ content: errorContent, flags: MessageFlags.Ephemeral }).catch(() => undefined);
        }
      }
    }
  });

  client.on(Events.Error, (err) => {
    console.error('[bot] Discord client error:', err);
  });

  return client;
}

async function handleSlashCommand(
  interaction: ChatInputCommandInteraction,
  deps: BotDependencies,
): Promise<void> {
  const chatId = interaction.channelId;

  switch (interaction.commandName) {
    case 'start': {
      await interaction.reply({
        content: WELCOME_TEXT,
        components: buildMainMenuKeyboard(),
      });
      return;
    }

    case 'watch': {
      const asal = interaction.options.getString('asal')?.trim();
      const tujuan = interaction.options.getString('tujuan')?.trim();
      const tanggal = interaction.options.getString('tanggal')?.trim();

      if (!asal && !tujuan && !tanggal) {
        await interaction.reply({
          content:
            '🔔 Pantau Otomatis Tiap ~5 Menit\n\n1️⃣ Pilih stasiun keberangkatan:',
          components: buildOriginPickerKeyboard('w'),
        });
        return;
      }

      if (!asal || !tujuan || !tanggal) {
        await interaction.reply({
          content: [
            'Format belum lengkap. Isi ketiga opsi (`asal`, `tujuan`, `tanggal`):',
            '`/watch asal:LLG tujuan:KPT tanggal:2026-12-05`',
            '',
            'Atau jalankan `/watch` tanpa opsi untuk memilih lewat tombol.',
          ].join('\n'),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const routeRes = validateRouteStations(asal, tujuan);
      if (!routeRes.ok) {
        await interaction.reply({
          content: `❌ ${routeRes.error}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const dateRes = validateTravelDate(
        routeRes.origin,
        routeRes.destination,
        tanggal,
      );
      if (!dateRes.ok) {
        await interaction.reply({
          content: `❌ ${dateRes.error}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await handleAddWatch(
        interaction,
        deps,
        routeRes.origin,
        routeRes.destination,
        dateRes.departureDate,
      );
      return;
    }

    case 'check': {
      const asal = interaction.options.getString('asal')?.trim();
      const tujuan = interaction.options.getString('tujuan')?.trim();
      const tanggal = interaction.options.getString('tanggal')?.trim();

      if (!asal && !tujuan && !tanggal) {
        await interaction.reply({
          content: '🔍 Cek Tiket Sekarang\n\n1️⃣ Pilih stasiun keberangkatan:',
          components: buildOriginPickerKeyboard('c'),
        });
        return;
      }

      if (!asal || !tujuan || !tanggal) {
        await interaction.reply({
          content: [
            'Format belum lengkap. Isi ketiga opsi (`asal`, `tujuan`, `tanggal`):',
            '`/check asal:LLG tujuan:KPT tanggal:2026-12-05`',
            '',
            'Atau jalankan `/check` tanpa opsi untuk memilih lewat tombol.',
          ].join('\n'),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const routeRes = validateRouteStations(asal, tujuan);
      if (!routeRes.ok) {
        await interaction.reply({
          content: `❌ ${routeRes.error}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const dateRes = validateTravelDate(
        routeRes.origin,
        routeRes.destination,
        tanggal,
      );
      if (!dateRes.ok) {
        await interaction.reply({
          content: `❌ ${dateRes.error}`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await executeManualCheckAndReply(
        interaction,
        deps,
        routeRes.origin,
        routeRes.destination,
        dateRes.departureDate,
      );
      return;
    }

    case 'list': {
      const watches = deps.db.listActiveWatches(chatId);
      await interaction.reply({
        content: truncateDiscordMessage(formatWatchListMessage(watches)),
        components: buildWatchListKeyboard(watches),
      });
      return;
    }

    case 'stop': {
      const id = interaction.options.getInteger('id');
      if (id === null) {
        const watches = deps.db.listActiveWatches(chatId);
        if (watches.length === 0) {
          await interaction.reply({
            content: 'Belum ada pantauan aktif yang perlu dihentikan.',
          });
          return;
        }
        await interaction.reply({
          content: 'Pilih pantauan yang ingin dihentikan:',
          components: buildWatchListKeyboard(watches),
        });
        return;
      }

      const stopped = deps.db.stopWatch(id, chatId);
      if (!stopped) {
        await interaction.reply({
          content: `Pantauan #${id} tidak ditemukan. Ketik \`/list\` untuk melihat pantauan yang aktif.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.reply({
        content: `🛑 Pantauan #${stopped.id} (${stopped.origin_code} → ${stopped.dest_code}, ${formatDateIdMedium(stopped.departure_date)}) berhasil dihentikan.`,
      });
      return;
    }

    case 'status': {
      const state = deps.db.getSystemState();
      const activeCount = deps.db.listActiveWatches().length;
      await interaction.reply({
        content: formatStatusMessage(state, activeCount),
        components:
          state.polling_state === 'PAUSED'
            ? buildResumeKeyboard()
            : buildMainMenuKeyboard(),
      });
      return;
    }

    case 'resume': {
      deps.db.resumePolling();
      deps.triggerImmediateCycle();
      await interaction.reply({
        content:
          '▶️ Pemantauan dilanjutkan! Bot segera mengecek ulang rute yang aktif.',
      });
      return;
    }
  }
}

async function handleButtonInteraction(
  interaction: ButtonInteraction,
  deps: BotDependencies,
): Promise<void> {
  const data = interaction.customId;
  const chatId = interaction.channelId;

  if (data === 'menu:home') {
    await interaction.update({
      content: WELCOME_TEXT,
      components: buildMainMenuKeyboard(),
    });
    return;
  }

  if (data === 'menu:list') {
    const watches = deps.db.listActiveWatches(chatId);
    await interaction.update({
      content: truncateDiscordMessage(formatWatchListMessage(watches)),
      components: buildWatchListKeyboard(watches),
    });
    return;
  }

  if (data === 'menu:status') {
    const state = deps.db.getSystemState();
    const activeCount = deps.db.listActiveWatches().length;
    await interaction.update({
      content: formatStatusMessage(state, activeCount),
      components:
        state.polling_state === 'PAUSED'
          ? buildResumeKeyboard()
          : buildMainMenuKeyboard(),
    });
    return;
  }

  if (data === 'sys:resume') {
    deps.db.resumePolling();
    deps.triggerImmediateCycle();
    await interaction.reply({
      content:
        '▶️ Pemantauan dilanjutkan! Bot sedang mengecek ulang rute yang aktif.',
    });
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
    await interaction.update({
      content: `${title}\n\n1️⃣ Pilih stasiun keberangkatan:`,
      components: buildOriginPickerKeyboard(mode),
    });
    return;
  }

  // Wizard Step 2: Pick Destination (`wiz:w:dst:LLG`)
  const wizDstMatch = data.match(/^wiz:(w|c):dst:([A-Z]+)$/);
  if (wizDstMatch) {
    const mode = wizDstMatch[1] as WizardMode;
    const origin = parseStationCode(wizDstMatch[2]);
    if (!origin) {
      await interaction.reply({
        content: 'Stasiun tidak dikenali.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const title =
      mode === 'w'
        ? '🔔 Pantau Otomatis Tiap ~5 Menit'
        : '🔍 Cek Tiket Sekarang';
    await interaction.update({
      content: `${title}\n📍 Asal: ${formatStationLabel(origin)}\n\n2️⃣ Pilih stasiun tujuan:`,
      components: buildDestinationPickerKeyboard(mode, origin),
    });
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
      await interaction.reply({
        content: 'Rute tidak valid.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const title =
      mode === 'w'
        ? '🔔 Pantau Otomatis Tiap ~5 Menit'
        : '🔍 Cek Tiket Sekarang';
    await interaction.update({
      content: `${title}\n📍 Rute: ${formatStationLabel(origin)} → ${formatStationLabel(destination)}\n\n3️⃣ Pilih tanggal berangkat:`,
      components: buildDatePickerKeyboard(mode, origin, destination, offset),
    });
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
      await interaction.reply({
        content: `❌ ${routeRes.error}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const dateRes = validateTravelDate(
      routeRes.origin,
      routeRes.destination,
      actMatch[4],
    );
    if (!dateRes.ok) {
      await interaction.reply({
        content: `❌ ${dateRes.error}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (mode === 'w') {
      await handleAddWatch(
        interaction,
        deps,
        routeRes.origin,
        routeRes.destination,
        dateRes.departureDate,
      );
    } else {
      await executeManualCheckAndReply(
        interaction,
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
      await interaction.reply({
        content: `Pantauan #${watchId} sudah tidak aktif.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.reply({
      content: `🛑 Pantauan #${stopped.id} (${stopped.origin_code} → ${stopped.dest_code}, ${formatDateIdMedium(stopped.departure_date)}) telah dihentikan.`,
    });
    return;
  }

  // Check Now button on an existing Watch (`w:chk:12`)
  const checkWatchMatch = data.match(/^w:chk:(\d+)$/);
  if (checkWatchMatch) {
    const watchId = Number.parseInt(checkWatchMatch[1], 10);
    const watch = deps.db.getWatchById(watchId);
    if (!watch || watch.chat_id !== chatId) {
      await interaction.reply({
        content: `Pantauan #${watchId} tidak ditemukan.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await executeManualCheckAndReply(
      interaction,
      deps,
      watch.origin_code,
      watch.dest_code,
      watch.departure_date,
      watch.status === 'ACTIVE' ? watch.id : undefined,
    );
    return;
  }

  await interaction.deferUpdate();
}

async function handleAddWatch(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  deps: BotDependencies,
  origin: StationCode,
  destination: StationCode,
  departureDate: string,
): Promise<void> {
  const chatId = interaction.channelId;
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

  await interaction.reply({
    content: msg,
    components: buildWatchAlertKeyboard(watch.id),
  });

  if (created) {
    deps.triggerImmediateCycle();
  }
}

async function executeManualCheckAndReply(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  deps: BotDependencies,
  origin: StationCode,
  destination: StationCode,
  departureDate: string,
  knownWatchId?: number,
): Promise<void> {
  const chatId = interaction.channelId;
  const stopCount = getIntermediateStops(origin, destination).length;
  const waitHint =
    stopCount > 0
      ? 'Mohon tunggu ±10–25 detik (mengecek tiket langsung & potongan rute).'
      : 'Mohon tunggu beberapa detik...';

  await interaction.reply({
    content: `⏳ Mengecek kursi KA Bukit Serelo...\n📍 ${origin} → ${destination} • 📅 ${formatDateIdMedium(departureDate)}\n\n${waitHint}`,
    flags: MessageFlags.SuppressEmbeds,
  });

  try {
    const result = await deps.runManualCheck(
      origin,
      destination,
      departureDate,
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

    await interaction.editReply({
      content: truncateDiscordMessage(text),
      components: keyboard,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await interaction.editReply({
      content: truncateDiscordMessage(
        `❌ Belum berhasil mengecek ${origin} → ${destination} (${formatDateIdMedium(departureDate)}):\n${errMsg}\n\nSilakan coba lagi beberapa saat.`,
      ),
      components: [],
    });
  }
}
