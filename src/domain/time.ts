import { STATION_BY_CODE, getDirection } from './stations.ts';
import type { CorridorDirection, StationCode } from './types.ts';

export const WIB_TIMEZONE = 'Asia/Jakarta';

interface TemporalPlainDateLike {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly dayOfWeek: number; // 1 (Mon) .. 7 (Sun)
  add(duration: { days?: number }): TemporalPlainDateLike;
  toString(): string;
}

interface TemporalZonedDateTimeLike {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly epochMilliseconds: number;
  toPlainDate(): TemporalPlainDateLike;
  toInstant(): { toString(): string };
}

interface TemporalNamespaceLike {
  Now: {
    zonedDateTimeISO(tz: string): TemporalZonedDateTimeLike;
  };
  PlainDate: {
    from(
      item: string | { year: number; month: number; day: number },
      options?: { overflow?: 'constrain' | 'reject' },
    ): TemporalPlainDateLike;
    compare(
      a: TemporalPlainDateLike | string,
      b: TemporalPlainDateLike | string,
    ): number;
  };
  Instant: {
    from(iso: string): {
      toZonedDateTimeISO(tz: string): TemporalZonedDateTimeLike;
    };
  };
}

const TemporalApi = (globalThis as unknown as { Temporal: TemporalNamespaceLike })
  .Temporal;

const ID_DAY_NAMES = [
  '',
  'Senin',
  'Selasa',
  'Rabu',
  'Kamis',
  'Jumat',
  'Sabtu',
  'Minggu',
] as const;

const ID_SHORT_DAY_NAMES = [
  '',
  'Sen',
  'Sel',
  'Rab',
  'Kam',
  'Jum',
  'Sab',
  'Min',
] as const;

const ID_SHORT_MONTHS = [
  '',
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'Mei',
  'Jun',
  'Jul',
  'Agu',
  'Sep',
  'Okt',
  'Nov',
  'Des',
] as const;

const ID_FULL_MONTHS = [
  '',
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
] as const;

/**
 * Latest morning/daytime departure cutoff (HH:mm WIB) per origin station and direction
 * for KA Bukit Serelo, with a short grace buffer after scheduled departure.
 * Once travel-day local time passes this cutoff, the watch auto-expires.
 */
const DEPARTURE_CUTOFF_WIB: Readonly<
  Record<
    CorridorDirection,
    Partial<Record<StationCode, { hour: number; minute: number }>>
  >
> = {
  EASTBOUND: {
    LLG: { hour: 10, minute: 30 },
    LT: { hour: 13, minute: 0 },
    ME: { hour: 14, minute: 0 },
    PBM: { hour: 15, minute: 20 },
  },
  WESTBOUND: {
    KPT: { hour: 9, minute: 20 },
    PBM: { hour: 10, minute: 50 },
    ME: { hour: 12, minute: 10 },
    LT: { hour: 13, minute: 20 },
  },
};

export function nowWib(): TemporalZonedDateTimeLike {
  return TemporalApi.Now.zonedDateTimeISO(WIB_TIMEZONE);
}

export function nowIsoUtc(): string {
  return new Date().toISOString();
}

export function todayWibIso(now: TemporalZonedDateTimeLike = nowWib()): string {
  return now.toPlainDate().toString();
}

export function isValidIsoDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return false;
  }
  const [y, m, d] = dateStr.split('-').map((n) => Number.parseInt(n, 10));
  try {
    const parsed = TemporalApi.PlainDate.from(
      { year: y, month: m, day: d },
      { overflow: 'reject' },
    );
    return parsed.toString() === dateStr;
  } catch {
    return false;
  }
}

export function isDepartureExpired(
  origin: StationCode,
  destination: StationCode,
  departureDate: string,
  now: TemporalZonedDateTimeLike = nowWib(),
): boolean {
  if (!isValidIsoDate(departureDate)) {
    return true;
  }
  const today = now.toPlainDate();
  const cmp = TemporalApi.PlainDate.compare(departureDate, today);
  if (cmp < 0) return true;
  if (cmp > 0) return false;

  const direction = getDirection(origin, destination);
  const cutoff = DEPARTURE_CUTOFF_WIB[direction][origin] ?? {
    hour: 10,
    minute: 30,
  };
  const nowMinutes = now.hour * 60 + now.minute;
  const cutoffMinutes = cutoff.hour * 60 + cutoff.minute;
  return nowMinutes >= cutoffMinutes;
}

export function validateTravelDate(
  origin: StationCode,
  destination: StationCode,
  dateRaw: string,
  now: TemporalZonedDateTimeLike = nowWib(),
): { ok: true; departureDate: string } | { ok: false; error: string } {
  const trimmed = dateRaw.trim();
  if (!isValidIsoDate(trimmed)) {
    return {
      ok: false,
      error: `Format tanggal "${dateRaw}" belum sesuai.\nGunakan format TAHUN-BULAN-HARI, contoh: 2026-12-05.`,
    };
  }

  const today = now.toPlainDate();
  const cmp = TemporalApi.PlainDate.compare(trimmed, today);
  if (cmp < 0) {
    return {
      ok: false,
      error: `Tanggal ${formatDateIdLong(trimmed)} sudah lewat. Pilih tanggal hari ini atau ke depan.`,
    };
  }

  if (isDepartureExpired(origin, destination, trimmed, now)) {
    const originName = STATION_BY_CODE[origin].name;
    return {
      ok: false,
      error: `KA Bukit Serelo dari ${originName} (${origin}) untuk hari ini sudah berangkat. Silakan pilih tanggal besok atau setelahnya.`,
    };
  }
  return { ok: true, departureDate: trimmed };
}

/**
 * Example: "Sabtu, 05 Des 2026"
 */
export function formatDateIdLong(dateStr: string): string {
  const pd = TemporalApi.PlainDate.from(dateStr);
  const dayName = ID_DAY_NAMES[pd.dayOfWeek];
  const dd = String(pd.day).padStart(2, '0');
  const mon = ID_SHORT_MONTHS[pd.month];
  return `${dayName}, ${dd} ${mon} ${pd.year}`;
}

/**
 * Example: "Sab, 05 Des 2026"
 */
export function formatDateIdMedium(dateStr: string): string {
  const pd = TemporalApi.PlainDate.from(dateStr);
  const dayShort = ID_SHORT_DAY_NAMES[pd.dayOfWeek];
  const dd = String(pd.day).padStart(2, '0');
  const mon = ID_SHORT_MONTHS[pd.month];
  return `${dayShort}, ${dd} ${mon} ${pd.year}`;
}

/**
 * Example: "05 Des 2026"
 */
export function formatDateIdShort(dateStr: string): string {
  const pd = TemporalApi.PlainDate.from(dateStr);
  const dd = String(pd.day).padStart(2, '0');
  const mon = ID_SHORT_MONTHS[pd.month];
  return `${dd} ${mon} ${pd.year}`;
}

/**
 * Compact button label with weekday so users don't need to check a calendar:
 * Example: "Sab, 05 Des" (or "Jum, 01 Jan '27" if next year)
 */
export function formatDateButtonLabel(
  dateStr: string,
  now: TemporalZonedDateTimeLike = nowWib(),
): string {
  const pd = TemporalApi.PlainDate.from(dateStr);
  const dayShort = ID_SHORT_DAY_NAMES[pd.dayOfWeek];
  const dd = String(pd.day).padStart(2, '0');
  const mon = ID_SHORT_MONTHS[pd.month];
  const yearSuffix =
    pd.year !== now.year ? ` '${String(pd.year).slice(-2)}` : '';
  return `${dayShort}, ${dd} ${mon}${yearSuffix}`;
}

/**
 * Legacy KAI Indonesian date format: "05-Desember-2026"
 */
export function formatKaiIndonesianDate(dateStr: string): string {
  const pd = TemporalApi.PlainDate.from(dateStr);
  const dd = String(pd.day).padStart(2, '0');
  const monthFull = ID_FULL_MONTHS[pd.month];
  return `${dd}-${monthFull}-${pd.year}`;
}

/**
 * Month + Year label used on m.tiketkai.com `/tanggal-keberangkatan`:
 * Example: `{ monthYear: "Desember 2026", day: 5, dateSummary: "05 Desember 2026" }`
 */
export function formatTiketKaiDateParts(dateStr: string): {
  monthYear: string;
  day: number;
  dateSummary: string;
} {
  const pd = TemporalApi.PlainDate.from(dateStr);
  const dd = String(pd.day).padStart(2, '0');
  const monthFull = ID_FULL_MONTHS[pd.month];
  return {
    monthYear: `${monthFull} ${pd.year}`,
    day: pd.day,
    dateSummary: `${dd} ${monthFull} ${pd.year}`,
  };
}

export function getUpcomingDatesWib(
  count: number,
  offsetDays = 0,
  now: TemporalZonedDateTimeLike = nowWib(),
): string[] {
  const start = now.toPlainDate().add({ days: offsetDays });
  const dates: string[] = [];
  for (let i = 0; i < count; i++) {
    dates.push(start.add({ days: i }).toString());
  }
  return dates;
}

export function formatRupiah(amount: number | null): string {
  if (amount === null || !Number.isFinite(amount) || amount <= 0) {
    return 'Lihat harga di web';
  }
  const formatted = Math.round(amount)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `Rp ${formatted}`;
}

/**
 * Concise, human-friendly WIB timestamp:
 * - Same day: "17:05 WIB"
 * - Different day: "27 Nov, 17:05 WIB"
 */
export function formatIsoToWib(
  iso: string | null,
  emptyLabel = 'Belum pernah',
  now: TemporalZonedDateTimeLike = nowWib(),
): string {
  if (!iso) return emptyLabel;
  try {
    const zdt = TemporalApi.Instant.from(iso).toZonedDateTimeISO(WIB_TIMEZONE);
    const hh = String(zdt.hour).padStart(2, '0');
    const mm = String(zdt.minute).padStart(2, '0');
    if (
      zdt.year === now.year &&
      zdt.month === now.month &&
      zdt.day === now.day
    ) {
      return `${hh}:${mm} WIB`;
    }
    const dd = String(zdt.day).padStart(2, '0');
    const mon = ID_SHORT_MONTHS[zdt.month];
    return `${dd} ${mon}, ${hh}:${mm} WIB`;
  } catch {
    return iso;
  }
}

export function computeJitteredDelayMs(
  intervalSeconds: number,
  jitterSeconds: number,
  randomFn: () => number = Math.random,
): number {
  const minMs = Math.max(10_000, (intervalSeconds - jitterSeconds) * 1000);
  const maxMs = Math.max(minMs, (intervalSeconds + jitterSeconds) * 1000);
  return Math.round(minMs + randomFn() * (maxMs - minMs));
}

export function computeIntraCycleDelayMs(
  randomFn: () => number = Math.random,
): number {
  const minMs = 2000;
  const maxMs = 4500;
  return Math.round(minMs + randomFn() * (maxMs - minMs));
}
