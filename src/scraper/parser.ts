import { ScraperError } from './errors.ts';
import type { SegmentAvailability, StationCode } from '../domain/types.ts';

export interface RawTrainCard {
  trainName: string;
  subClass: string | null;
  departTime: string | null;
  arriveTime: string | null;
  priceText: string | null;
  availabilityText: string | null;
  isSoldOutClass: boolean;
}

export interface PageInspectionInput {
  title: string;
  bodyText: string;
  html: string;
  httpStatus: number | null;
  hasBookingFormOrResults: boolean;
}

export const EMPTY_SCHEDULE_REGEX =
  /rute tidak tersedia|sepertinya tak ada kereta|jadwal tidak ditemukan|tiket tidak tersedia|kereta tidak tersedia|tidak ada jadwal/i;

/**
 * Detects Cloudflare / CAPTCHA challenges or maintenance windows on m.tiketkai.com
 * without false-positiving when normal search UI or schedule results are rendered.
 */
export function inspectPageSafety(
  input: PageInspectionInput,
): { ok: true } | { ok: false; kind: 'BLOCKED' | 'MAINTENANCE'; reason: string } {
  const titleLower = input.title.toLowerCase();
  const bodyLower = input.bodyText.toLowerCase();
  const htmlLower = input.html.toLowerCase();

  // Check maintenance notices first
  const maintenancePatterns = [
    /sedang dalam pemeliharaan/i,
    /sistem sedang dalam peningkatan/i,
    /under maintenance/i,
    /service temporarily unavailable/i,
    /mohon maaf.*pemeliharaan/i,
  ];
  if (
    !input.hasBookingFormOrResults &&
    maintenancePatterns.some((re) => re.test(bodyLower) || re.test(titleLower))
  ) {
    return {
      ok: false,
      kind: 'MAINTENANCE',
      reason: 'Situs m.tiketkai.com sedang dalam pemeliharaan sistem.',
    };
  }

  // Check Cloudflare / anti-bot / CAPTCHA gates when normal UI did not load
  const cloudflareTitle =
    /just a moment|attention required|security check|access denied|ddos-guard|sorry, you have been blocked/i.test(
      titleLower,
    );
  const challengeMarkers =
    htmlLower.includes('cdn-cgi/challenge-platform') ||
    htmlLower.includes('cf-chl-widget') ||
    htmlLower.includes('cf-browser-verification') ||
    /verify you are human|verifikasi bahwa anda manusia|enable javascript and cookies to continue|sorry, you have been blocked/i.test(
      bodyLower,
    );

  if (!input.hasBookingFormOrResults && (cloudflareTitle || challengeMarkers)) {
    return {
      ok: false,
      kind: 'BLOCKED',
      reason:
        'Akses ke m.tiketkai.com tertahan halaman keamanan Cloudflare / CAPTCHA.',
    };
  }

  if (
    !input.hasBookingFormOrResults &&
    (input.httpStatus === 403 || input.httpStatus === 429)
  ) {
    return {
      ok: false,
      kind: 'BLOCKED',
      reason: `Akses ke m.tiketkai.com ditolak sementara oleh server (HTTP ${input.httpStatus}).`,
    };
  }

  if (
    !input.hasBookingFormOrResults &&
    input.httpStatus !== null &&
    input.httpStatus >= 500
  ) {
    return {
      ok: false,
      kind: 'MAINTENANCE',
      reason: `Server m.tiketkai.com sedang gangguan (HTTP ${input.httpStatus}).`,
    };
  }

  return { ok: true };
}

/**
 * Parses Indonesian Rupiah text such as "Rp29.000", "Rp29.000/Org", "Rp 32.000,-", "Rp32.000,00" -> 29000 / 32000
 */
export function parseRupiahText(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = raw.match(/Rp\.?\s*([0-9][0-9.,]*)/i);
  if (!match) return null;
  const candidate = match[1];
  // Strip trailing Indonesian decimal suffix like ",-" or ",00"
  const withoutDecimals = candidate.replace(/,[0-9-]*$/, '');
  const digits = withoutDecimals.replace(/\D/g, '');
  if (!digits) return null;
  const value = Number.parseInt(digits, 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Parses availability text/state from a train schedule card.
 *
 * On `m.tiketkai.com`:
 * - Sold out: card has `_disabledCard_*` and price span shows `"Habis"`
 * - Low availability: price span shows `"Rp29.000"` + badge `"26 Kursi Tersedia"`
 * - High availability: price span shows `"Rp29.000"` with no seat-count badge
 */
export function parseSeatStatus(
  availabilityText: string | null | undefined,
  isSoldOutClass = false,
  hasValidPrice = false,
): { available: boolean; seatsLeft: number | null } {
  const normalized = (availabilityText ?? '').replace(/\s+/g, ' ').trim();

  if (isSoldOutClass || /\bhabis\b|\bpenuh\b|\bsold\s*out\b/i.test(normalized)) {
    return { available: false, seatsLeft: 0 };
  }

  // Match "26 Kursi Tersedia", "11 Kursi", "Sisa 4 kursi", "Tersedia 12 kursi"
  const seatMatch =
    normalized.match(/\b(\d+)\s*kursi(?:\s*tersedia)?\b/i) ??
    normalized.match(/(?:sisa|tersedia)\s*:?\s*(\d+)\s*(?:kursi|seat)?/i);

  if (seatMatch) {
    const count = Number.parseInt(seatMatch[1], 10);
    if (count <= 0) {
      return { available: false, seatsLeft: 0 };
    }
    return { available: true, seatsLeft: count };
  }

  if (/\btersedia\b|\bavailable\b|\bpesan\b/i.test(normalized) || hasValidPrice) {
    return { available: true, seatsLeft: null };
  }

  return { available: false, seatsLeft: null };
}

export function isBukitSereloMorningCard(card: RawTrainCard): boolean {
  if (!/bukit\s*serelo/i.test(card.trainName)) {
    return false;
  }
  // Safety check: KA Bukit Serelo is strictly the morning/daytime train (never night departure >= 18:00)
  if (card.departTime) {
    const hour = Number.parseInt(card.departTime.split(':')[0] ?? '9', 10);
    if (Number.isFinite(hour) && hour >= 18) {
      return false;
    }
  }
  return true;
}

/**
 * Selects the best KA Bukit Serelo result from extracted train cards on m.tiketkai.com.
 */
export function selectBukitSereloAvailability(
  cards: RawTrainCard[],
  query: {
    origin: StationCode;
    destination: StationCode;
    departureDate: string;
  },
  options: { emptyScheduleConfirmed?: boolean } = {},
): SegmentAvailability {
  const matching = cards.filter(isBukitSereloMorningCard);

  if (matching.length === 0) {
    if (cards.length > 0 || options.emptyScheduleConfirmed) {
      // Other trains (e.g. Sindang Marga) were listed or site explicitly showed "Rute tidak tersedia"
      return {
        origin: query.origin,
        destination: query.destination,
        departureDate: query.departureDate,
        available: false,
        trainName: 'KA Bukit Serelo',
        departTime: null,
        arriveTime: null,
        seatsLeft: 0,
        priceRp: null,
        subClass: null,
      };
    }
    throw new ScraperError(
      'PARSE',
      `Tidak menemukan daftar jadwal kereta untuk ${query.origin} → ${query.destination} (${query.departureDate}).`,
    );
  }

  const parsedCards = matching.map((card) => {
    const priceRp = parseRupiahText(card.priceText);
    const status = parseSeatStatus(
      card.availabilityText,
      card.isSoldOutClass,
      priceRp !== null,
    );
    return {
      card,
      available: status.available,
      seatsLeft: status.seatsLeft,
      priceRp,
    };
  });

  const availableCards = parsedCards.filter((c) => c.available);
  if (availableCards.length > 0) {
    // Pick cheapest available subclass first, then highest remaining seats
    availableCards.sort((a, b) => {
      const pa = a.priceRp ?? Number.MAX_SAFE_INTEGER;
      const pb = b.priceRp ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
      return (b.seatsLeft ?? 99) - (a.seatsLeft ?? 99);
    });
    const best = availableCards[0];
    return {
      origin: query.origin,
      destination: query.destination,
      departureDate: query.departureDate,
      available: true,
      trainName: normalizeTrainName(best.card.trainName),
      departTime: best.card.departTime,
      arriveTime: best.card.arriveTime,
      seatsLeft: best.seatsLeft,
      priceRp: best.priceRp,
      subClass: best.card.subClass,
    };
  }

  // All Bukit Serelo subclasses sold out
  parsedCards.sort(
    (a, b) => (a.priceRp ?? Number.MAX_SAFE_INTEGER) - (b.priceRp ?? Number.MAX_SAFE_INTEGER),
  );
  const fallback = parsedCards[0];
  return {
    origin: query.origin,
    destination: query.destination,
    departureDate: query.departureDate,
    available: false,
    trainName: normalizeTrainName(fallback.card.trainName),
    departTime: fallback.card.departTime,
    arriveTime: fallback.card.arriveTime,
    seatsLeft: 0,
    priceRp: fallback.priceRp,
    subClass: fallback.card.subClass,
  };
}

function normalizeTrainName(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'KA Bukit Serelo';
  return /^ka\b/i.test(cleaned) ? cleaned : `KA ${cleaned}`;
}

/**
 * Pure regex/HTML extractor used both in unit tests and as a fallback
 * if live DOM extraction returns empty. Supports `m.tiketkai.com` `<ion-card>`
 * cards as well as `.data-block` schedule blocks.
 */
export function extractCardsFromHtml(html: string): {
  cards: RawTrainCard[];
  emptyScheduleConfirmed: boolean;
} {
  const emptyScheduleConfirmed = EMPTY_SCHEDULE_REGEX.test(html);
  const cards: RawTrainCard[] = [];

  // 1. Primary: `m.tiketkai.com` `<ion-card>` schedule cards
  const ionCardRegex = /<ion-card\b([^>]*)>([\s\S]*?)<\/ion-card>/gi;
  for (const match of html.matchAll(ionCardRegex)) {
    const openAttrs = match[1] ?? '';
    const innerHtml = match[2] ?? '';
    const textOnly = stripHtmlTags(innerHtml);

    const nameMatch =
      innerHtml.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i) ??
      innerHtml.match(/class="[^"]*_trainName_[^"]*"[^>]*>([\s\S]*?)<\//i);
    const trainName = nameMatch ? stripHtmlTags(nameMatch[1]).trim() : '';
    if (!trainName) continue;

    const subClassMatch =
      innerHtml.match(/class="[^"]*_trainClass_[^"]*"[^>]*>([\s\S]*?)<\//i) ??
      textOnly.match(
        /\b(Ekonomi\s*\([A-Z0-9]+\)|Eksekutif\s*\([A-Z0-9]+\)|Bisnis\s*\([A-Z0-9]+\))/i,
      );
    const subClass = subClassMatch ? stripHtmlTags(subClassMatch[1]).trim() : null;

    const timeSpans = [
      ...innerHtml.matchAll(/<span[^>]*class="[^"]*_time_[^"]*"[^>]*>([\s\S]*?)<\/span>/gi),
    ]
      .map((m) => stripHtmlTags(m[1]).match(/\b([01]\d|2[0-3]):[0-5]\d\b/)?.[0] ?? null)
      .filter((t): t is string => t !== null);

    const fallbackTimes = [...textOnly.matchAll(/\b([01]\d|2[0-3]):[0-5]\d\b/g)].map(
      (m) => m[0],
    );
    const departTime = timeSpans[0] ?? fallbackTimes[0] ?? null;
    const arriveTime = timeSpans[1] ?? fallbackTimes[1] ?? null;

    const priceSpanMatch = innerHtml.match(
      /<span[^>]*class="[^"]*_price_[^"]*"[^>]*>([\s\S]*?)<\/span>/i,
    );
    const rawPriceSpan = priceSpanMatch ? stripHtmlTags(priceSpanMatch[1]).trim() : null;
    const priceText =
      (rawPriceSpan && /Rp/i.test(rawPriceSpan) ? rawPriceSpan : null) ??
      textOnly.match(/Rp\.?\s*[0-9][0-9.,-]*/i)?.[0] ??
      null;

    const badgeMatch = innerHtml.match(
      /class="[^"]*_availabilityBadge_[^"]*"[^>]*>([\s\S]*?)<\//i,
    );
    const badgeText = badgeMatch ? stripHtmlTags(badgeMatch[1]).trim() : null;

    const soldOutAttr = /_disabledCard_|\bdisabled\b|\bsold-out\b/i.test(openAttrs);
    const soldOutText =
      (rawPriceSpan !== null && /\bhabis\b/i.test(rawPriceSpan)) ||
      (priceText === null && /\bhabis\b/i.test(textOnly));

    const availabilityText = soldOutText
      ? 'Habis'
      : badgeText ?? (priceText ? 'Tersedia' : textOnly);

    cards.push({
      trainName,
      subClass,
      departTime,
      arriveTime,
      priceText,
      availabilityText,
      isSoldOutClass: soldOutAttr || soldOutText,
    });
  }

  if (cards.length > 0) {
    return { cards, emptyScheduleConfirmed };
  }

  // 2. Secondary fallback: generic `.data-block` schedule containers
  const blockRegex =
    /<div[^>]*class="[^"]*\bdata-block\b[^"]*"[^>]*>([\s\S]*?)(?=<div[^>]*class="[^"]*\bdata-block\b|$)/gi;

  for (const match of html.matchAll(blockRegex)) {
    const blockHtml = match[0];
    const textOnly = stripHtmlTags(blockHtml);

    const nameMatch =
      blockHtml.match(/class="[^"]*\bname\b[^"]*"[^>]*>([\s\S]*?)<\//i) ??
      textOnly.match(/\b(BUKIT\s+SERELO(?:\s*\([^)]+\))?|SINDANG\s+MARGA(?:\s*\([^)]+\))?)/i);

    const trainName = nameMatch ? stripHtmlTags(nameMatch[1]).trim() : '';
    if (!trainName) continue;

    const subClassMatch =
      blockHtml.match(/class="[^"]*(?:kelas|subclass|sub-class)[^"]*"[^>]*>([\s\S]*?)<\//i) ??
      textOnly.match(/\b(Ekonomi\s*\([A-Z]+\)|Eksekutif\s*\([A-Z]+\)|Bisnis\s*\([A-Z]+\))/i);
    const subClass = subClassMatch ? stripHtmlTags(subClassMatch[1]).trim() : null;

    const times = [...textOnly.matchAll(/\b([01]\d|2[0-3]):[0-5]\d\b/g)].map((m) => m[0]);
    const departTime = times[0] ?? null;
    const arriveTime = times[1] ?? null;

    const priceMatch = textOnly.match(/Rp\.?\s*[0-9][0-9.,-]*/i);
    const priceText = priceMatch ? priceMatch[0] : null;

    const sisaMatch =
      blockHtml.match(/class="[^"]*\bsisa-kursi\b[^"]*"[^>]*>([\s\S]*?)<\//i) ??
      textOnly.match(
        /\b(Habis|Sisa\s+\d+\s*(?:kursi)?|Tersedia(?:\s+\d+\s*kursi)?|\d+\s*Kursi\s*Tersedia)\b/i,
      );
    const availabilityText = sisaMatch ? stripHtmlTags(sisaMatch[1]).trim() : textOnly;
    const isSoldOutClass =
      /\b(?:habis|disabled|sold-out)\b/i.test(blockHtml) && /\bhabis\b/i.test(textOnly);

    cards.push({
      trainName,
      subClass,
      departTime,
      arriveTime,
      priceText,
      availabilityText,
      isSoldOutClass,
    });
  }

  return { cards, emptyScheduleConfirmed };
}

function stripHtmlTags(fragment: string): string {
  return fragment
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}
