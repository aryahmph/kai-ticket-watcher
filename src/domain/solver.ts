import { getIntermediateStops, getSegmentDistance } from './stations.ts';
import { computeIntraCycleDelayMs } from './time.ts';
import type {
  ManualRouteResult,
  SegmentAvailability,
  SplitRouteOption,
  StationCode,
  WatchRouteResult,
} from './types.ts';

export type SegmentFetcher = (
  origin: StationCode,
  destination: StationCode,
  departureDate: string,
) => Promise<SegmentAvailability>;

export interface CycleCacheOptions {
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Per-cycle segment cache + natural intra-cycle pacing (2.0s - 4.5s between real searches).
 * If two watches in the same cycle request the exact same `(origin, dest, date)`,
 * it scrapes once and reuses the result.
 */
export class CycleSegmentCache {
  private readonly cache = new Map<string, Promise<SegmentAvailability>>();
  private readonly rawFetcher: SegmentFetcher;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private networkSearches = 0;
  private cacheHits = 0;

  constructor(rawFetcher: SegmentFetcher, options: CycleCacheOptions = {}) {
    this.rawFetcher = rawFetcher;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.randomFn = options.randomFn ?? Math.random;
  }

  get stats(): { networkSearches: number; cacheHits: number } {
    return {
      networkSearches: this.networkSearches,
      cacheHits: this.cacheHits,
    };
  }

  fetch: SegmentFetcher = async (origin, destination, departureDate) => {
    const key = `${origin}:${destination}:${departureDate}`;
    const existing = this.cache.get(key);
    if (existing) {
      this.cacheHits += 1;
      return existing;
    }

    const promise = (async () => {
      if (this.networkSearches > 0) {
        const delayMs = computeIntraCycleDelayMs(this.randomFn);
        if (delayMs > 0) {
          await this.sleepFn(delayMs);
        }
      }
      this.networkSearches += 1;
      return this.rawFetcher(origin, destination, departureDate);
    })();

    // If a scrape throws, evict from cache so subsequent error handling isn't poisoned
    promise.catch(() => {
      this.cache.delete(key);
    });

    this.cache.set(key, promise);
    return promise;
  };
}

export function buildSplitOption(
  via: StationCode,
  leg1: SegmentAvailability,
  leg2: SegmentAvailability,
): SplitRouteOption {
  const p1 = leg1.priceRp ?? 0;
  const p2 = leg2.priceRp ?? 0;
  const totalPriceRp = p1 > 0 && p2 > 0 ? p1 + p2 : 0;

  let minSeatsLeft: number | null = null;
  if (leg1.seatsLeft !== null && leg2.seatsLeft !== null) {
    minSeatsLeft = Math.min(leg1.seatsLeft, leg2.seatsLeft);
  } else if (leg1.seatsLeft !== null) {
    minSeatsLeft = leg1.seatsLeft;
  } else if (leg2.seatsLeft !== null) {
    minSeatsLeft = leg2.seatsLeft;
  }

  return {
    via,
    leg1,
    leg2,
    totalPriceRp,
    firstLegDistance: getSegmentDistance(leg1.origin, via),
    minSeatsLeft,
  };
}

/**
 * Ranks multiple 2-ticket split options:
 * 1. Cheapest total price first (known positive prices before unknown prices)
 * 2. Longest first leg (switch seats closer to destination)
 * 3. More seats left on the tighter leg as tie-breaker
 */
export function rankSplitOptions(options: SplitRouteOption[]): SplitRouteOption[] {
  return [...options].sort((a, b) => {
    const priceA = a.totalPriceRp > 0 ? a.totalPriceRp : Number.MAX_SAFE_INTEGER;
    const priceB = b.totalPriceRp > 0 ? b.totalPriceRp : Number.MAX_SAFE_INTEGER;
    if (priceA !== priceB) {
      return priceA - priceB;
    }
    if (a.firstLegDistance !== b.firstLegDistance) {
      return b.firstLegDistance - a.firstLegDistance;
    }
    const seatsA = a.minSeatsLeft ?? 99;
    const seatsB = b.minSeatsLeft ?? 99;
    return seatsB - seatsA;
  });
}

export interface SolveWatchRouteOptions {
  /**
   * When true, stops checking remaining intermediate stops as soon as any valid
   * 2-leg split is found (used when the watch already alerted on SPLIT_2LEG/DIRECT
   * so ranking additional splits would produce no Telegram notification).
   */
  stopOnFirstSplit?: boolean;
}

/**
 * Background Watch Route Solver (PRD Section 4A):
 * - Checks Direct first (stops immediately if available -> 1 search).
 * - Otherwise checks intermediate stops `(Origin -> Stop)`; smart-skips `Stop -> Dest`
 *   whenever Leg 1 is sold out.
 */
export async function solveWatchRoute(
  origin: StationCode,
  destination: StationCode,
  departureDate: string,
  fetchSegment: SegmentFetcher,
  options: SolveWatchRouteOptions = {},
): Promise<WatchRouteResult> {
  let searchesPerformed = 0;
  const countedFetch: SegmentFetcher = async (o, d, dt) => {
    searchesPerformed += 1;
    return fetchSegment(o, d, dt);
  };

  const direct = await countedFetch(origin, destination, departureDate);
  if (direct.available) {
    return {
      origin,
      destination,
      departureDate,
      tier: 'DIRECT',
      direct,
      bestSplit: null,
      splits: [],
      searchesPerformed,
    };
  }

  const stops = getIntermediateStops(origin, destination);
  const validSplits: SplitRouteOption[] = [];

  for (const stop of stops) {
    const leg1 = await countedFetch(origin, stop, departureDate);
    if (!leg1.available) {
      // Smart skip: Leg 1 is sold out, do NOT check Stop -> Destination
      continue;
    }
    const leg2 = await countedFetch(stop, destination, departureDate);
    if (leg2.available) {
      validSplits.push(buildSplitOption(stop, leg1, leg2));
      if (options.stopOnFirstSplit) {
        break;
      }
    }
  }

  const ranked = rankSplitOptions(validSplits);
  return {
    origin,
    destination,
    departureDate,
    tier: ranked.length > 0 ? 'SPLIT_2LEG' : 'NONE',
    direct,
    bestSplit: ranked[0] ?? null,
    splits: ranked,
    searchesPerformed,
  };
}

/**
 * Manual `/check` Route Solver (PRD Section 4B):
 * - Checks Direct first.
 * - If Direct is sold out, checks both `Origin -> Stop` and `Stop -> Destination`
 *   for all intermediate stops so partial available segments are also reported.
 */
export async function solveManualRoute(
  origin: StationCode,
  destination: StationCode,
  departureDate: string,
  fetchSegment: SegmentFetcher,
): Promise<ManualRouteResult> {
  let searchesPerformed = 0;
  const countedFetch: SegmentFetcher = async (o, d, dt) => {
    searchesPerformed += 1;
    return fetchSegment(o, d, dt);
  };

  const direct = await countedFetch(origin, destination, departureDate);
  if (direct.available) {
    return {
      origin,
      destination,
      departureDate,
      tier: 'DIRECT',
      direct,
      bestSplit: null,
      splits: [],
      partialSegments: [],
      searchesPerformed,
    };
  }

  const stops = getIntermediateStops(origin, destination);
  const leg1ByStop = new Map<StationCode, SegmentAvailability>();
  const leg2ByStop = new Map<StationCode, SegmentAvailability>();

  for (const stop of stops) {
    const leg1 = await countedFetch(origin, stop, departureDate);
    leg1ByStop.set(stop, leg1);
  }
  for (const stop of stops) {
    const leg2 = await countedFetch(stop, destination, departureDate);
    leg2ByStop.set(stop, leg2);
  }

  const validSplits: SplitRouteOption[] = [];
  for (const stop of stops) {
    const leg1 = leg1ByStop.get(stop)!;
    const leg2 = leg2ByStop.get(stop)!;
    if (leg1.available && leg2.available) {
      validSplits.push(buildSplitOption(stop, leg1, leg2));
    }
  }

  const partialSegments: SegmentAvailability[] = [
    ...stops.map((stop) => leg1ByStop.get(stop)!),
    ...stops.map((stop) => leg2ByStop.get(stop)!),
  ];

  const ranked = rankSplitOptions(validSplits);
  return {
    origin,
    destination,
    departureDate,
    tier: ranked.length > 0 ? 'SPLIT_2LEG' : 'NONE',
    direct,
    bestSplit: ranked[0] ?? null,
    splits: ranked,
    partialSegments,
    searchesPerformed,
  };
}
