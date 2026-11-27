import { InlineKeyboard } from 'grammy';
import { CORRIDOR_STATIONS } from '../domain/stations.ts';
import {
  formatDateButtonLabel,
  getUpcomingDatesWib,
  isDepartureExpired,
} from '../domain/time.ts';
import type { StationCode, WatchRow } from '../domain/types.ts';

export type WizardMode = 'w' | 'c'; // 'w' = watch, 'c' = manual check

export function buildMainMenuKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('🔔 Pantau Otomatis', 'wiz:w:org')
    .row()
    .text('🔍 Cek Tiket Sekarang', 'wiz:c:org')
    .row()
    .text('📋 Pantauan Aktif', 'menu:list')
    .text('📊 Status Bot', 'menu:status');
}

export function buildOriginPickerKeyboard(mode: WizardMode): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const st of CORRIDOR_STATIONS) {
    kb.text(`${st.name} (${st.code})`, `wiz:${mode}:dst:${st.code}`).row();
  }
  kb.text('🏠 Menu Utama', 'menu:home');
  return kb;
}

export function buildDestinationPickerKeyboard(
  mode: WizardMode,
  origin: StationCode,
): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const st of CORRIDOR_STATIONS) {
    if (st.code === origin) continue;
    kb.text(
      `${st.name} (${st.code})`,
      `wiz:${mode}:dt:${origin}:${st.code}:0`,
    ).row();
  }
  kb.text('⬅️ Ubah Asal', `wiz:${mode}:org`).text('🏠 Menu', 'menu:home');
  return kb;
}

export function buildDatePickerKeyboard(
  mode: WizardMode,
  origin: StationCode,
  destination: StationCode,
  offsetDays = 0,
): InlineKeyboard {
  // Automatically skip today's button if today's train from `origin` already departed
  const todayStr = getUpcomingDatesWib(1, 0)[0];
  const minOffset =
    offsetDays === 0 && isDepartureExpired(origin, destination, todayStr)
      ? 1
      : offsetDays;
  const safeOffset = Math.max(0, Math.min(40, minOffset));
  const dates = getUpcomingDatesWib(8, safeOffset);
  const kb = new InlineKeyboard();

  for (let i = 0; i < dates.length; i += 2) {
    const d1 = dates[i];
    kb.text(
      formatDateButtonLabel(d1),
      `act:${mode}:${origin}:${destination}:${d1}`,
    );
    const d2 = dates[i + 1];
    if (d2) {
      kb.text(
        formatDateButtonLabel(d2),
        `act:${mode}:${origin}:${destination}:${d2}`,
      );
    }
    kb.row();
  }

  if (safeOffset > 1) {
    const prev = Math.max(0, safeOffset - 8);
    kb.text('◀️ Tanggal Sebelumnya', `wiz:${mode}:dt:${origin}:${destination}:${prev}`);
  }
  if (safeOffset + 8 <= 44) {
    const next = safeOffset + 8;
    kb.text('Tanggal Berikutnya ▶️', `wiz:${mode}:dt:${origin}:${destination}:${next}`);
  }
  kb.row();
  kb.text('⬅️ Ubah Tujuan', `wiz:${mode}:dst:${origin}`).text(
    '🏠 Menu',
    'menu:home',
  );
  return kb;
}

export function buildWatchAlertKeyboard(watchId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text(`🛑 Hentikan #${watchId}`, `w:stp:${watchId}`)
    .text('🔄 Cek Sekarang', `w:chk:${watchId}`);
}

export function buildManualCheckKeyboard(
  origin: StationCode,
  destination: StationCode,
  departureDate: string,
  existingWatchId?: number,
): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (existingWatchId) {
    kb.text(`🛑 Hentikan Pantauan #${existingWatchId}`, `w:stp:${existingWatchId}`);
  } else {
    kb.text(
      '🔔 Pantau Tiap 5 Menit',
      `act:w:${origin}:${destination}:${departureDate}`,
    );
  }
  kb.text('🔄 Cek Ulang', `act:c:${origin}:${destination}:${departureDate}`);
  return kb;
}

export function buildWatchListKeyboard(watches: WatchRow[]): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const w of watches) {
    kb.text(`🔍 Cek #${w.id} (${w.origin_code}→${w.dest_code})`, `w:chk:${w.id}`)
      .text(`🛑 Hentikan #${w.id}`, `w:stp:${w.id}`)
      .row();
  }
  kb.text('➕ Pantau Rute Baru', 'wiz:w:org').text('🔄 Segarkan', 'menu:list');
  return kb;
}

export function buildResumeKeyboard(): InlineKeyboard {
  return new InlineKeyboard().text('▶️ Lanjutkan Pantauan', 'sys:resume');
}
