import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { CORRIDOR_STATIONS } from '../domain/stations.ts';
import {
  formatDateButtonLabel,
  getUpcomingDatesWib,
  isDepartureExpired,
} from '../domain/time.ts';
import type { StationCode, WatchRow } from '../domain/types.ts';
import type { DiscordActionRows } from './discord-sender.ts';

export type WizardMode = 'w' | 'c'; // 'w' = watch, 'c' = manual check

function btn(
  label: string,
  customId: string,
  style: ButtonStyle = ButtonStyle.Secondary,
): ButtonBuilder {
  return new ButtonBuilder()
    .setCustomId(customId)
    .setLabel(label)
    .setStyle(style);
}

function row(...buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);
}

export function buildMainMenuKeyboard(): DiscordActionRows {
  return [
    row(
      btn('🔔 Pantau Otomatis', 'wiz:w:org', ButtonStyle.Primary),
      btn('🔍 Cek Tiket Sekarang', 'wiz:c:org', ButtonStyle.Secondary),
    ),
    row(
      btn('📋 Pantauan Aktif', 'menu:list', ButtonStyle.Secondary),
      btn('📊 Status Bot', 'menu:status', ButtonStyle.Secondary),
    ),
  ];
}

export function buildOriginPickerKeyboard(mode: WizardMode): DiscordActionRows {
  const rows: DiscordActionRows = [];
  // 5 stations -> 3 rows (2, 2, 1) + 1 home row = 4 rows (within Discord's 5-row limit)
  for (let i = 0; i < CORRIDOR_STATIONS.length; i += 2) {
    const chunk = CORRIDOR_STATIONS.slice(i, i + 2);
    rows.push(
      row(
        ...chunk.map((st) =>
          btn(`${st.name} (${st.code})`, `wiz:${mode}:dst:${st.code}`),
        ),
      ),
    );
  }
  rows.push(row(btn('🏠 Menu Utama', 'menu:home')));
  return rows;
}

export function buildDestinationPickerKeyboard(
  mode: WizardMode,
  origin: StationCode,
): DiscordActionRows {
  const destinations = CORRIDOR_STATIONS.filter((st) => st.code !== origin);
  const rows: DiscordActionRows = [];
  // 4 destinations -> 2 rows (2, 2) + 1 navigation row = 3 rows
  for (let i = 0; i < destinations.length; i += 2) {
    const chunk = destinations.slice(i, i + 2);
    rows.push(
      row(
        ...chunk.map((st) =>
          btn(
            `${st.name} (${st.code})`,
            `wiz:${mode}:dt:${origin}:${st.code}:0`,
          ),
        ),
      ),
    );
  }
  rows.push(
    row(
      btn('⬅️ Ubah Asal', `wiz:${mode}:org`),
      btn('🏠 Menu', 'menu:home'),
    ),
  );
  return rows;
}

export function buildDatePickerKeyboard(
  mode: WizardMode,
  origin: StationCode,
  destination: StationCode,
  offsetDays = 0,
): DiscordActionRows {
  // Automatically skip today's button if today's train from `origin` already departed
  const todayStr = getUpcomingDatesWib(1, 0)[0];
  const minOffset =
    offsetDays === 0 && isDepartureExpired(origin, destination, todayStr)
      ? 1
      : offsetDays;
  const safeOffset = Math.max(0, Math.min(40, minOffset));
  const dates = getUpcomingDatesWib(8, safeOffset);

  const rows: DiscordActionRows = [];

  // 8 dates -> 2 rows of 4 buttons (leaves room for pagination + navigation within 5-row limit)
  for (let i = 0; i < dates.length; i += 4) {
    const chunk = dates.slice(i, i + 4);
    rows.push(
      row(
        ...chunk.map((d) =>
          btn(
            formatDateButtonLabel(d),
            `act:${mode}:${origin}:${destination}:${d}`,
          ),
        ),
      ),
    );
  }

  const navButtons: ButtonBuilder[] = [];
  if (safeOffset > 1) {
    const prev = Math.max(0, safeOffset - 8);
    navButtons.push(
      btn(
        '◀️ Tanggal Sebelumnya',
        `wiz:${mode}:dt:${origin}:${destination}:${prev}`,
      ),
    );
  }
  if (safeOffset + 8 <= 44) {
    const next = safeOffset + 8;
    navButtons.push(
      btn(
        'Tanggal Berikutnya ▶️',
        `wiz:${mode}:dt:${origin}:${destination}:${next}`,
      ),
    );
  }
  if (navButtons.length > 0) {
    rows.push(row(...navButtons));
  }

  rows.push(
    row(
      btn('⬅️ Ubah Tujuan', `wiz:${mode}:dst:${origin}`),
      btn('🏠 Menu', 'menu:home'),
    ),
  );

  return rows;
}

export function buildWatchAlertKeyboard(watchId: number): DiscordActionRows {
  return [
    row(
      btn(`🛑 Hentikan #${watchId}`, `w:stp:${watchId}`, ButtonStyle.Danger),
      btn('🔄 Cek Sekarang', `w:chk:${watchId}`, ButtonStyle.Secondary),
    ),
  ];
}

export function buildManualCheckKeyboard(
  origin: StationCode,
  destination: StationCode,
  departureDate: string,
  existingWatchId?: number,
): DiscordActionRows {
  const primaryAction = existingWatchId
    ? btn(
        `🛑 Hentikan Pantauan #${existingWatchId}`,
        `w:stp:${existingWatchId}`,
        ButtonStyle.Danger,
      )
    : btn(
        '🔔 Pantau Tiap 5 Menit',
        `act:w:${origin}:${destination}:${departureDate}`,
        ButtonStyle.Primary,
      );

  return [
    row(
      primaryAction,
      btn(
        '🔄 Cek Ulang',
        `act:c:${origin}:${destination}:${departureDate}`,
        ButtonStyle.Secondary,
      ),
    ),
  ];
}

export function buildWatchListKeyboard(watches: WatchRow[]): DiscordActionRows {
  const rows: DiscordActionRows = [];
  // Discord allows max 5 ActionRows per message; reserve 1 row for the footer.
  for (const w of watches.slice(0, 4)) {
    rows.push(
      row(
        btn(`🔍 Cek #${w.id} (${w.origin_code}→${w.dest_code})`, `w:chk:${w.id}`),
        btn(`🛑 Hentikan #${w.id}`, `w:stp:${w.id}`, ButtonStyle.Danger),
      ),
    );
  }
  rows.push(
    row(
      btn('➕ Pantau Rute Baru', 'wiz:w:org', ButtonStyle.Primary),
      btn('🔄 Segarkan', 'menu:list', ButtonStyle.Secondary),
    ),
  );
  return rows;
}

export function buildResumeKeyboard(): DiscordActionRows {
  return [
    row(btn('▶️ Lanjutkan Pantauan', 'sys:resume', ButtonStyle.Success)),
  ];
}
