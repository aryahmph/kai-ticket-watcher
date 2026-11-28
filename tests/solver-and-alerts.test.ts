import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatManualCheckMessage,
  formatWatchAlertMessage,
} from '../src/bot/formatters.ts';
import { evaluateAlertDecision } from '../src/domain/alerts.ts';
import {
  CycleSegmentCache,
  solveManualRoute,
  solveWatchRoute,
  type SegmentFetcher,
} from '../src/domain/solver.ts';
import {
  getIntermediateStops,
  validateRouteStations,
} from '../src/domain/stations.ts';
import {
  computeJitteredDelayMs,
  formatDateIdLong,
  formatKaiIndonesianDate,
  formatRupiah,
  formatTiketKaiDateParts,
  isDepartureExpired,
} from '../src/domain/time.ts';
import type {
  SegmentAvailability,
  StationCode,
  WatchRow,
} from '../src/domain/types.ts';

function makeSeg(
  origin: StationCode,
  destination: StationCode,
  available: boolean,
  opts: {
    seatsLeft?: number | null;
    priceRp?: number | null;
    departTime?: string;
    arriveTime?: string;
  } = {},
): SegmentAvailability {
  return {
    origin,
    destination,
    departureDate: '2026-12-05',
    available,
    trainName: 'KA Bukit Serelo',
    departTime: opts.departTime ?? '10:15',
    arriveTime: opts.arriveTime ?? '16:55',
    seatsLeft: available ? (opts.seatsLeft === undefined ? 4 : opts.seatsLeft) : 0,
    priceRp: opts.priceRp ?? 32_000,
    subClass: 'Ekonomi (C)',
  };
}

describe('Corridor stations & intermediate stops', () => {
  it('validates only the 5 allowed Bukit Serelo corridor stations (LLG, LT, ME, PBM, KPT)', () => {
    assert.deepEqual(validateRouteStations('llg', 'kpt'), {
      ok: true,
      origin: 'LLG',
      destination: 'KPT',
    });
    assert.equal(validateRouteStations('LLG', 'PYK').ok, false);
    assert.equal(validateRouteStations('GMR', 'BD').ok, false);
    assert.equal(validateRouteStations('LLG', 'LLG').ok, false);
  });

  it('orders intermediate stops from furthest-from-origin back toward origin', () => {
    assert.deepEqual(getIntermediateStops('LLG', 'KPT'), ['PBM', 'ME', 'LT']);
    assert.deepEqual(getIntermediateStops('KPT', 'LLG'), ['LT', 'ME', 'PBM']);
    assert.deepEqual(getIntermediateStops('LLG', 'PBM'), ['ME', 'LT']);
    assert.deepEqual(getIntermediateStops('LLG', 'LT'), []);
  });
});

describe('Background Watch Solver (PRD Section 4A)', () => {
  it('stops immediately in 1 search when Direct ticket is available', async () => {
    const calls: string[] = [];
    const fetcher: SegmentFetcher = async (o, d) => {
      calls.push(`${o}->${d}`);
      return makeSeg(o, d, true, { seatsLeft: 4, priceRp: 32_000 });
    };

    const res = await solveWatchRoute('LLG', 'KPT', '2026-12-05', fetcher);
    assert.equal(res.tier, 'DIRECT');
    assert.equal(res.searchesPerformed, 1);
    assert.deepEqual(calls, ['LLG->KPT']);
  });

  it('uses smart-skip (4 searches total) when all Leg 1 segments from Origin are sold out', async () => {
    const calls: string[] = [];
    const fetcher: SegmentFetcher = async (o, d) => {
      calls.push(`${o}->${d}`);
      return makeSeg(o, d, false);
    };

    const res = await solveWatchRoute('LLG', 'KPT', '2026-12-05', fetcher);
    assert.equal(res.tier, 'NONE');
    assert.equal(res.searchesPerformed, 4);
    assert.deepEqual(calls, [
      'LLG->KPT',
      'LLG->PBM',
      'LLG->ME',
      'LLG->LT',
    ]);
  });

  it('caps worst-case LLG -> KPT watch cycle at max 7 searches and ranks cheapest then longest Leg 1', async () => {
    const table: Record<string, SegmentAvailability> = {
      'LLG->KPT': makeSeg('LLG', 'KPT', false),
      'LLG->PBM': makeSeg('LLG', 'PBM', true, { priceRp: 32_000, seatsLeft: 3 }),
      'PBM->KPT': makeSeg('PBM', 'KPT', true, { priceRp: 29_000, seatsLeft: 5 }), // total 61k, dist 3
      'LLG->ME': makeSeg('LLG', 'ME', true, { priceRp: 32_000, seatsLeft: 6 }),
      'ME->KPT': makeSeg('ME', 'KPT', true, { priceRp: 29_000, seatsLeft: 2 }), // total 61k, dist 2
      'LLG->LT': makeSeg('LLG', 'LT', true, { priceRp: 29_000, seatsLeft: 8 }),
      'LT->KPT': makeSeg('LT', 'KPT', true, { priceRp: 29_000, seatsLeft: 4 }), // total 58k, dist 1 (cheapest!)
    };

    const res = await solveWatchRoute(
      'LLG',
      'KPT',
      '2026-12-05',
      async (o, d) => table[`${o}->${d}`],
    );

    assert.equal(res.searchesPerformed, 7);
    assert.equal(res.tier, 'SPLIT_2LEG');
    assert.equal(res.splits.length, 3);
    // Cheapest total (58k via LT) wins; between equal 61k (PBM vs ME), longest first leg (PBM, dist 3) comes before ME (dist 2)
    assert.deepEqual(
      res.splits.map((s) => s.via),
      ['LT', 'PBM', 'ME'],
    );
  });

  it('handles reverse corridor KPT -> LLG 2-ticket splits cleanly', async () => {
    const open = new Set(['KPT->ME', 'ME->LLG']);
    const res = await solveWatchRoute(
      'KPT',
      'LLG',
      '2026-12-05',
      async (o, d) => makeSeg(o, d, open.has(`${o}->${d}`)),
    );

    assert.equal(res.tier, 'SPLIT_2LEG');
    assert.equal(res.bestSplit?.via, 'ME');
  });

  it('stops after the first valid split when stopOnFirstSplit is enabled', async () => {
    const calls: string[] = [];
    const res = await solveWatchRoute(
      'LLG',
      'KPT',
      '2026-12-05',
      async (o, d) => {
        calls.push(`${o}->${d}`);
        const isDirect = o === 'LLG' && d === 'KPT';
        return makeSeg(o, d, !isDirect);
      },
      { stopOnFirstSplit: true },
    );

    assert.equal(res.tier, 'SPLIT_2LEG');
    assert.equal(res.searchesPerformed, 3);
    assert.deepEqual(calls, ['LLG->KPT', 'LLG->PBM', 'PBM->KPT']);
  });
});

describe('Manual /check Solver & Same-Cycle Cache', () => {
  it('lists partial available segments when Direct and complete 2-ticket splits are unavailable', async () => {
    const open = new Set(['LLG->PBM', 'LLG->ME', 'LLG->LT']);
    const res = await solveManualRoute('LLG', 'KPT', '2026-12-05', async (o, d) =>
      makeSeg(o, d, open.has(`${o}->${d}`), {
        seatsLeft: o === 'LLG' && d === 'PBM' ? 3 : null,
        priceRp: d === 'LT' ? 29_000 : 32_000,
      }),
    );

    assert.equal(res.tier, 'NONE');
    assert.equal(res.partialSegments.length, 6);

    const formatted = formatManualCheckMessage(res);
    assert.match(formatted, /🔍 HASIL CEK: LLG → KPT/);
    assert.match(formatted, /Sabtu, 05 Des 2026/);
    assert.match(formatted, /Dari LLG:/);
    assert.match(formatted, /• LLG → PBM: ✅ Sisa 3 kursi \(Rp 32\.000\)/);
    assert.match(formatted, /• LLG → ME: ✅ Tersedia \(Rp 32\.000\)/);
    assert.match(formatted, /Lanjutan ke KPT:/);
    assert.match(formatted, /• PBM → KPT: ❌ Habis/);
  });

  it('deduplicates identical segments within the same cycle and paces uncached searches', async () => {
    const delays: number[] = [];
    let rawCalls = 0;

    const cache = new CycleSegmentCache(
      async (o, d) => {
        rawCalls += 1;
        return makeSeg(o, d, false);
      },
      {
        sleepFn: async (ms) => {
          delays.push(ms);
        },
        randomFn: () => 0.5, // 2000 + 0.5 * 2500 = 3250ms
      },
    );

    await cache.fetch('LLG', 'PBM', '2026-12-05');
    await cache.fetch('LLG', 'PBM', '2026-12-05'); // cache hit!
    await cache.fetch('LLG', 'ME', '2026-12-05'); // 2nd uncached search -> sleeps 3250ms

    assert.equal(rawCalls, 2);
    assert.deepEqual(cache.stats, { networkSearches: 2, cacheHits: 1 });
    assert.deepEqual(delays, [3250]);
  });
});

describe('Anti-Spam Alert State Machine & Formatting (PRD Section 5)', () => {
  it('follows all anti-spam deduplication, upgrade, and reopen rules', () => {
    // 1. First match (Split)
    const d1 = evaluateAlertDecision('NONE', 'SPLIT_2LEG');
    assert.deepEqual(d1, {
      shouldAlert: true,
      alertKind: 'SPLIT_2LEG',
      nextTier: 'SPLIT_2LEG',
    });

    // 2. Same status next cycle -> silent
    const d2 = evaluateAlertDecision('SPLIT_2LEG', 'SPLIT_2LEG');
    assert.equal(d2.shouldAlert, false);
    assert.equal(d2.nextTier, 'SPLIT_2LEG');

    // 3. Upgrade Split -> Direct -> alerts UPGRADE_DIRECT!
    const d3 = evaluateAlertDecision('SPLIT_2LEG', 'DIRECT');
    assert.deepEqual(d3, {
      shouldAlert: true,
      alertKind: 'UPGRADE_DIRECT',
      nextTier: 'DIRECT',
    });

    // 4. Same Direct next cycle -> silent
    assert.equal(evaluateAlertDecision('DIRECT', 'DIRECT').shouldAlert, false);

    // 5. Sells out completely -> resets to NONE silently, then reopens -> alerts again!
    const soldOut = evaluateAlertDecision('DIRECT', 'NONE');
    assert.deepEqual(soldOut, {
      shouldAlert: false,
      alertKind: null,
      nextTier: 'NONE',
    });
    const reopened = evaluateAlertDecision(soldOut.nextTier, 'SPLIT_2LEG');
    assert.equal(reopened.shouldAlert, true);
  });

  it('formats Direct and 2-Ticket Split Telegram alerts with station names, times, and prices', async () => {
    const watch: WatchRow = {
      id: 12,
      chat_id: '987654321',
      origin_code: 'LLG',
      dest_code: 'KPT',
      departure_date: '2026-12-05',
      status: 'ACTIVE',
      last_alert_tier: 'NONE',
      last_checked_at: null,
      created_at: '2026-11-27T09:00:00Z',
    };

    const directResult = await solveWatchRoute(
      'LLG',
      'KPT',
      '2026-12-05',
      async (o, d) =>
        makeSeg(o, d, true, {
          departTime: '10:15',
          arriveTime: '16:55',
          seatsLeft: 4,
          priceRp: 32_000,
        }),
    );
    const directMsg = formatWatchAlertMessage(watch, directResult, 'DIRECT');
    assert.match(directMsg, /🎉 TIKET LANGSUNG TERSEDIA! \(Pantauan #12\)/);
    assert.match(directMsg, /Sabtu, 05 Des 2026/);
    assert.match(directMsg, /Jadwal: LLG \(10:15\) → KPT \(16:55\)/);
    assert.match(directMsg, /Kursi: Sisa 4 kursi • Rp 32\.000/);
    assert.match(directMsg, /https:\/\/m\.tiketkai\.com\//);

    const splitResult = await solveWatchRoute(
      'LLG',
      'KPT',
      '2026-12-05',
      async (o, d) => {
        if (o === 'LLG' && d === 'ME') {
          return makeSeg(o, d, true, {
            departTime: '10:15',
            arriveTime: '13:35',
            seatsLeft: 6,
            priceRp: 32_000,
          });
        }
        if (o === 'ME' && d === 'KPT') {
          return makeSeg(o, d, true, {
            departTime: '13:40',
            arriveTime: '16:55',
            seatsLeft: 2,
            priceRp: 29_000,
          });
        }
        return makeSeg(o, d, false);
      },
    );
    const splitMsg = formatWatchAlertMessage(watch, splitResult, 'SPLIT_2LEG');
    assert.match(
      splitMsg,
      /🔔 TIKET SAMBUNG \(2 TIKET\) TERSEDIA! \(Pantauan #12\)/,
    );
    assert.match(splitMsg, /pindah kursi di Muara Enim \(ME\)/);
    assert.match(splitMsg, /Total 2 tiket: Rp 61\.000/);
    assert.match(splitMsg, /amankan Tiket 2 dulu \(sisa 2 kursi\)/);
  });
});

describe('Temporal WIB dates, expiry cutoffs, and jitter', () => {
  it('formats Indonesian dates and m.tiketkai.com calendar strings accurately', () => {
    assert.equal(formatDateIdLong('2026-12-05'), 'Sabtu, 05 Des 2026');
    assert.equal(formatKaiIndonesianDate('2026-12-05'), '05-Desember-2026');
    assert.deepEqual(formatTiketKaiDateParts('2026-12-05'), {
      monthYear: 'Desember 2026',
      day: 5,
      dateSummary: '05 Desember 2026',
    });
    assert.equal(formatRupiah(32000), 'Rp 32.000');
  });

  it('auto-expires travel-day watches once morning departure cutoff passes in Asia/Jakarta', () => {
    const TemporalGlobal = (globalThis as unknown as {
      Temporal: {
        Instant: {
          from(s: string): { toZonedDateTimeISO(tz: string): never };
        };
      };
    }).Temporal;

    // 2026-12-05 08:30 WIB (01:30 UTC) -> LLG -> KPT (departs 10:15 WIB) has NOT departed yet
    const beforeDeparture = TemporalGlobal.Instant.from(
      '2026-12-05T01:30:00Z',
    ).toZonedDateTimeISO('Asia/Jakarta');
    assert.equal(
      isDepartureExpired('LLG', 'KPT', '2026-12-05', beforeDeparture),
      false,
    );

    // 2026-12-05 10:45 WIB (03:45 UTC) -> LLG -> KPT morning train HAS departed
    const afterDeparture = TemporalGlobal.Instant.from(
      '2026-12-05T03:45:00Z',
    ).toZonedDateTimeISO('Asia/Jakarta');
    assert.equal(
      isDepartureExpired('LLG', 'KPT', '2026-12-05', afterDeparture),
      true,
    );

    // At 10:45 WIB on 2026-12-05, ME -> KPT (departs ~13:40 WIB) is STILL upcoming!
    assert.equal(
      isDepartureExpired('ME', 'KPT', '2026-12-05', afterDeparture),
      false,
    );
  });

  it('computes poll jitter strictly within [interval - jitter, interval + jitter]', () => {
    assert.equal(computeJitteredDelayMs(300, 30, () => 0), 270_000);
    assert.equal(computeJitteredDelayMs(300, 30, () => 0.5), 300_000);
    assert.equal(computeJitteredDelayMs(300, 30, () => 1), 330_000);
  });
});
