import type { CorridorDirection, StationCode, StationInfo } from './types.ts';

export const CORRIDOR_STATIONS: readonly StationInfo[] = [
  { code: 'LLG', name: 'Lubuk Linggau', position: 1 },
  { code: 'LT', name: 'Lahat', position: 2 },
  { code: 'ME', name: 'Muara Enim', position: 3 },
  { code: 'PBM', name: 'Prabumulih', position: 4 },
  { code: 'KPT', name: 'Kertapati', position: 5 },
] as const;

export const STATION_BY_CODE: Readonly<Record<StationCode, StationInfo>> = {
  LLG: CORRIDOR_STATIONS[0],
  LT: CORRIDOR_STATIONS[1],
  ME: CORRIDOR_STATIONS[2],
  PBM: CORRIDOR_STATIONS[3],
  KPT: CORRIDOR_STATIONS[4],
};

const VALID_STATIONS_HELP = [
  'Gunakan salah satu kode stasiun KA Bukit Serelo:',
  '• LLG — Lubuk Linggau',
  '• LT — Lahat',
  '• ME — Muara Enim',
  '• PBM — Prabumulih',
  '• KPT — Kertapati',
].join('\n');

export function isStationCode(value: string): value is StationCode {
  return Object.hasOwn(STATION_BY_CODE, value);
}

export function parseStationCode(raw: string): StationCode | null {
  const normalized = raw.trim().toUpperCase();
  return isStationCode(normalized) ? normalized : null;
}

export function formatStationLabel(code: StationCode): string {
  return `${STATION_BY_CODE[code].name} (${code})`;
}

export function validateRouteStations(
  originRaw: string,
  destRaw: string,
):
  | { ok: true; origin: StationCode; destination: StationCode }
  | { ok: false; error: string } {
  const origin = parseStationCode(originRaw);
  if (!origin) {
    return {
      ok: false,
      error: `Kode stasiun asal "${originRaw}" tidak dikenali.\n\n${VALID_STATIONS_HELP}`,
    };
  }
  const destination = parseStationCode(destRaw);
  if (!destination) {
    return {
      ok: false,
      error: `Kode stasiun tujuan "${destRaw}" tidak dikenali.\n\n${VALID_STATIONS_HELP}`,
    };
  }
  if (origin === destination) {
    return {
      ok: false,
      error: `Stasiun asal dan tujuan tidak boleh sama (${origin}). Pilih stasiun tujuan yang berbeda.`,
    };
  }
  return { ok: true, origin, destination };
}

export function getDirection(
  origin: StationCode,
  destination: StationCode,
): CorridorDirection {
  return STATION_BY_CODE[origin].position < STATION_BY_CODE[destination].position
    ? 'EASTBOUND'
    : 'WESTBOUND';
}

export function getSegmentDistance(a: StationCode, b: StationCode): number {
  return Math.abs(STATION_BY_CODE[a].position - STATION_BY_CODE[b].position);
}

/**
 * Returns intermediate stations strictly between `origin` and `destination`,
 * ordered from furthest from `origin` (closest to `destination`) back toward `origin`.
 *
 * Example:
 * - `LLG -> KPT`: `['PBM', 'ME', 'LT']`
 * - `KPT -> LLG`: `['LT', 'ME', 'PBM']`
 */
export function getIntermediateStops(
  origin: StationCode,
  destination: StationCode,
): StationCode[] {
  const startIdx = CORRIDOR_STATIONS.findIndex((s) => s.code === origin);
  const endIdx = CORRIDOR_STATIONS.findIndex((s) => s.code === destination);
  if (startIdx === -1 || endIdx === -1 || startIdx === endIdx) {
    return [];
  }

  const stops: StationCode[] = [];
  if (startIdx < endIdx) {
    for (let i = endIdx - 1; i > startIdx; i--) {
      stops.push(CORRIDOR_STATIONS[i].code);
    }
  } else {
    for (let i = endIdx + 1; i < startIdx; i++) {
      stops.push(CORRIDOR_STATIONS[i].code);
    }
  }
  return stops;
}
