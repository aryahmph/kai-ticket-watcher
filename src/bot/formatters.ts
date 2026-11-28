import { STATION_BY_CODE, formatStationLabel } from '../domain/stations.ts';
import {
  formatDateIdLong,
  formatDateIdMedium,
  formatIsoToWib,
  formatRupiah,
} from '../domain/time.ts';
import type {
  AlertKind,
  ManualRouteResult,
  SegmentAvailability,
  SplitRouteOption,
  SystemStateRow,
  WatchRouteResult,
  WatchRow,
} from '../domain/types.ts';

function formatEndpointsWithTime(seg: SegmentAvailability): string {
  const origPart = seg.departTime
    ? `${seg.origin} (${seg.departTime})`
    : seg.origin;
  const destPart = seg.arriveTime
    ? `${seg.destination} (${seg.arriveTime})`
    : seg.destination;
  return `${origPart} → ${destPart}`;
}

function formatSeatsLabel(seg: SegmentAvailability): string {
  if (!seg.available) return 'Habis';
  return seg.seatsLeft !== null ? `Sisa ${seg.seatsLeft} kursi` : 'Tersedia';
}

function buildSplitBuyingTip(split: SplitRouteOption): string {
  const s1 = split.leg1.seatsLeft;
  const s2 = split.leg2.seatsLeft;
  if (s1 !== null && s2 !== null && s1 !== s2) {
    const tighterTicket = s1 < s2 ? 'Tiket 1' : 'Tiket 2';
    const tighterCount = Math.min(s1, s2);
    return `💡 Beli 2 tiket terpisah — amankan ${tighterTicket} dulu (sisa ${tighterCount} kursi).`;
  }
  return '💡 Beli 2 tiket terpisah di tanggal yang sama (dahulukan yang sisa kursinya lebih sedikit).';
}

export function formatWatchAlertMessage(
  watch: WatchRow,
  result: WatchRouteResult,
  alertKind: AlertKind,
): string {
  const dateLong = formatDateIdLong(watch.departure_date);

  if (alertKind === 'DIRECT' || alertKind === 'UPGRADE_DIRECT') {
    const lines = [
      alertKind === 'UPGRADE_DIRECT'
        ? `🎉 TIKET LANGSUNG TERBUKA! (Pantauan #${watch.id})`
        : `🎉 TIKET LANGSUNG TERSEDIA! (Pantauan #${watch.id})`,
    ];

    if (alertKind === 'UPGRADE_DIRECT') {
      lines.push('⬆️ Upgrade dari tiket sambung sebelumnya');
    }

    lines.push(
      '',
      '🚆 KA Bukit Serelo • 1 Dewasa',
      `📍 ${formatStationLabel(watch.origin_code)} → ${formatStationLabel(watch.dest_code)}`,
      `📅 ${dateLong}`,
      '',
      '✅ Langsung (tanpa pindah kursi):',
      `• Jadwal: ${formatEndpointsWithTime(result.direct)}`,
      `• Kursi: ${formatSeatsLabel(result.direct)} • ${formatRupiah(result.direct.priceRp)}`,
      '',
      '🔗 Pesan sekarang di Access by KAI atau:',
      'https://m.tiketkai.com/',
    );
    return lines.join('\n');
  }

  // SPLIT_2LEG alert
  const best = result.bestSplit;
  if (!best) {
    throw new Error('SPLIT_2LEG alert requires bestSplit to be non-null.');
  }

  const viaInfo = STATION_BY_CODE[best.via];
  const lines = [
    `🔔 TIKET SAMBUNG (2 TIKET) TERSEDIA! (Pantauan #${watch.id})`,
    '',
    '🚆 KA Bukit Serelo • 1 Dewasa',
    `📍 Rute: ${watch.origin_code} → ${watch.dest_code} • 📅 ${dateLong}`,
    `❌ Tiket langsung: Habis`,
    '',
    `✅ Naik kereta yang sama, pindah kursi di ${viaInfo.name} (${best.via}):`,
    `1️⃣ Tiket 1: ${formatEndpointsWithTime(best.leg1)}`,
    `   ${formatSeatsLabel(best.leg1)} • ${formatRupiah(best.leg1.priceRp)}`,
    `2️⃣ Tiket 2: ${formatEndpointsWithTime(best.leg2)}`,
    `   ${formatSeatsLabel(best.leg2)} • ${formatRupiah(best.leg2.priceRp)}`,
    '',
    `💰 Total 2 tiket: ${formatRupiah(best.totalPriceRp)}`,
    buildSplitBuyingTip(best),
  ];

  if (result.splits.length > 1) {
    const others = result.splits
      .slice(1)
      .map((s) => `pindah di ${s.via} (${formatRupiah(s.totalPriceRp)})`)
      .join(', ');
    lines.push(`🔄 Opsi lain: ${others}`);
  }

  lines.push(
    '',
    '🔗 https://m.tiketkai.com/',
    'ℹ️ Pantauan tetap aktif jika nanti tiket langsung terbuka.',
  );
  return lines.join('\n');
}

function formatSplitBlock(split: SplitRouteOption, index: number, total: number): string {
  const viaInfo = STATION_BY_CODE[split.via];
  const prefix = total > 1 ? `✅ Opsi ${index + 1} — ` : '✅ ';
  return [
    `${prefix}Pindah kursi di ${viaInfo.name} (${split.via}):`,
    `1️⃣ Tiket 1: ${formatEndpointsWithTime(split.leg1)} • ${formatSeatsLabel(split.leg1)} • ${formatRupiah(split.leg1.priceRp)}`,
    `2️⃣ Tiket 2: ${formatEndpointsWithTime(split.leg2)} • ${formatSeatsLabel(split.leg2)} • ${formatRupiah(split.leg2.priceRp)}`,
    `💰 Total: ${formatRupiah(split.totalPriceRp)}`,
  ].join('\n');
}

function formatPartialLine(seg: SegmentAvailability): string {
  if (!seg.available) {
    return `• ${seg.origin} → ${seg.destination}: ❌ Habis`;
  }
  const seatInfo =
    seg.seatsLeft !== null ? `Sisa ${seg.seatsLeft} kursi` : 'Tersedia';
  return `• ${seg.origin} → ${seg.destination}: ✅ ${seatInfo} (${formatRupiah(seg.priceRp)})`;
}

export function formatManualCheckMessage(result: ManualRouteResult): string {
  const dateLong = formatDateIdLong(result.departureDate);
  const header = `🔍 HASIL CEK: ${result.origin} → ${result.destination}\n📅 ${dateLong} • KA Bukit Serelo (1 Dewasa)`;

  if (result.tier === 'DIRECT') {
    return [
      header,
      '',
      '✅ TIKET LANGSUNG TERSEDIA (tanpa pindah kursi):',
      `• Jadwal: ${formatEndpointsWithTime(result.direct)}`,
      `• Kursi: ${formatSeatsLabel(result.direct)} • ${formatRupiah(result.direct.priceRp)}`,
      '',
      '🔗 Pesan di Access by KAI atau https://m.tiketkai.com/',
    ].join('\n');
  }

  const fromOriginSegments = result.partialSegments.filter(
    (s) => s.origin === result.origin,
  );
  const toDestSegments = result.partialSegments.filter(
    (s) => s.destination === result.destination,
  );

  if (result.tier === 'SPLIT_2LEG' && result.splits.length > 0) {
    const lines = [
      header,
      '',
      `❌ Tiket langsung (${result.origin} → ${result.destination}): Habis`,
      '🔔 BISA NAIK DENGAN 2 TIKET SAMBUNG (kereta sama, pindah kursi 1x):',
      '',
      ...result.splits.map((s, idx) =>
        formatSplitBlock(s, idx, result.splits.length),
      ),
      '',
      buildSplitBuyingTip(result.splits[0]),
      '🔗 https://m.tiketkai.com/',
    ];
    return lines.join('\n');
  }

  // NONE: Neither direct nor full 2-ticket split is open yet
  const lines = [
    header,
    '',
    `❌ Tiket langsung (${result.origin} → ${result.destination}): Habis`,
  ];

  if (result.partialSegments.length === 0) {
    lines.push(
      'ℹ️ Kedua stasiun bersebelahan (tidak ada stasiun transit di antaranya).',
      '',
      '💡 Tekan "🔔 Pantau Tiap 5 Menit" agar diberi tahu begitu ada pembatalan kursi.',
    );
    return lines.join('\n');
  }

  lines.push(
    '❌ Tiket sambung 2 tiket: Belum ada yang tembus sampai tujuan',
    '',
    '📊 Kondisi Kursi per Potongan Rute:',
  );

  if (fromOriginSegments.length > 0) {
    lines.push(`Dari ${result.origin}:`, ...fromOriginSegments.map(formatPartialLine));
  }
  if (toDestSegments.length > 0) {
    lines.push(
      '',
      `Lanjutan ke ${result.destination}:`,
      ...toDestSegments.map(formatPartialLine),
    );
  }

  lines.push(
    '',
    '💡 Tekan "🔔 Pantau Tiap 5 Menit" di bawah agar langsung dikabari saat kursi terbuka.',
  );

  return lines.join('\n');
}

export function formatWatchListMessage(watches: WatchRow[]): string {
  if (watches.length === 0) {
    return [
      '📋 Belum Ada Pantauan Aktif',
      '',
      'Tekan "➕ Pantau Rute Baru" di bawah, atau jalankan:',
      '`/watch asal:LLG tujuan:KPT tanggal:2026-12-05`',
    ].join('\n');
  }

  const lines = [`📋 PANTAUAN AKTIF (${watches.length})`, ''];
  for (const w of watches) {
    const tierBadge =
      w.last_alert_tier === 'DIRECT'
        ? '✅ Tiket langsung tersedia'
        : w.last_alert_tier === 'SPLIT_2LEG'
          ? '🔔 Tiket sambung tersedia'
          : '⏳ Menunggu kursi kosong';
    const checkedLabel = formatIsoToWib(w.last_checked_at, 'Segera dicek...');
    lines.push(
      `#${w.id} • ${w.origin_code} → ${w.dest_code} (${formatDateIdMedium(w.departure_date)})`,
      `   ${tierBadge} • Cek: ${checkedLabel}`,
    );
  }
  return lines.join('\n');
}

export function formatStatusMessage(
  state: SystemStateRow,
  activeWatchCount: number,
): string {
  const isRunning = state.polling_state === 'RUNNING';
  const healthBadge = isRunning
    ? activeWatchCount > 0
      ? '🟢 Aktif memantau'
      : '🟢 Siap (menunggu rute pantauan)'
    : '🔴 Dijeda sementara';

  const lines = [
    '📊 STATUS BOT',
    '',
    `• Kondisi: ${healthBadge}`,
    `• Pantauan aktif: ${activeWatchCount} rute`,
    `• Cek terakhir: ${formatIsoToWib(state.last_cycle_at, 'Belum ada')}`,
    `• Cek berikutnya: ${
      !isRunning
        ? 'Dijeda — tekan tombol Lanjutkan di bawah'
        : activeWatchCount === 0
          ? 'Otomatis mulai saat ada pantauan baru'
          : formatIsoToWib(state.next_check_at, 'Segera')
    }`,
  ];

  if (state.consecutive_failures > 0 || state.pause_reason) {
    lines.push(
      '',
      `⚠️ Kendala berturut-turut: ${state.consecutive_failures}/3`,
    );
    if (state.pause_reason) {
      lines.push(`• Detail: ${state.pause_reason}`);
    }
  }

  return lines.join('\n');
}

export function formatPauseAlertCaption(
  reason: string,
  failures: number,
): string {
  return [
    `⚠️ PEMANTAUAN DIJEDA SEMENTARA (${failures}x gagal berturut-turut)`,
    '',
    `Penyebab: ${reason}`,
    '',
    'Demi keamanan, bot tidak memaksa melewati CAPTCHA atau Cloudflare.',
    'Periksa tampilan situs pada gambar, lalu tekan tombol di bawah untuk lanjut memantau jika situs KAI sudah normal.',
  ].join('\n');
}
