import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractCardsFromHtml,
  inspectPageSafety,
  parseRupiahText,
  parseSeatStatus,
  selectBukitSereloAvailability,
} from '../src/scraper/parser.ts';

describe('m.tiketkai.com HTML & card parser', () => {
  it('parses Indonesian Rupiah strings with "/Org", ",-", or ",00" without inflating digits', () => {
    assert.equal(parseRupiahText('Rp29.000'), 29_000);
    assert.equal(parseRupiahText('Rp29.000/Org'), 29_000);
    assert.equal(parseRupiahText('Rp 32.000,-'), 32_000);
    assert.equal(parseRupiahText('Rp32.000,00'), 32_000);
    assert.equal(parseRupiahText('Habis'), null);
  });

  it('parses seat availability badges (26 Kursi Tersedia, price-only available, Sisa N kursi, Habis)', () => {
    assert.deepEqual(parseSeatStatus('26 Kursi Tersedia', false, true), {
      available: true,
      seatsLeft: 26,
    });
    assert.deepEqual(parseSeatStatus('', false, true), {
      available: true,
      seatsLeft: null,
    });
    assert.deepEqual(parseSeatStatus('Sisa 4 kursi'), {
      available: true,
      seatsLeft: 4,
    });
    assert.deepEqual(parseSeatStatus('Habis', true, false), {
      available: false,
      seatsLeft: 0,
    });
  });

  it('extracts m.tiketkai.com <ion-card> results, picks KA Bukit Serelo, and ignores night train Sindang Marga', () => {
    const sampleHtml = `
      <ion-card class="_scheduleCard_1qrff_78 md hydrated">
        <ion-card-content class="_cardContent_1qrff_104">
          <h2 class="_trainName_1qrff_134">Sindang Marga</h2>
          <p class="_trainClass_1qrff_142">Bisnis (BB)</p>
          <span class="_time_1qrff_268">19:45</span>
          <span class="_duration_1qrff_301">4j19m</span>
          <span class="_time_1qrff_268">00:04</span>
          <span class="_price_1qrff_149">Rp180.000</span>
          <span class="_pricePerPerson_1qrff_184">/Org</span>
        </ion-card-content>
      </ion-card>
      <ion-card class="_scheduleCard_1qrff_78 md hydrated">
        <ion-card-content class="_cardContent_1qrff_104">
          <h2 class="_trainName_1qrff_134">Bukit Serelo</h2>
          <p class="_trainClass_1qrff_142">Ekonomi (C)</p>
          <span class="_time_1qrff_268">10:15</span>
          <span class="_duration_1qrff_301">4j38m</span>
          <span class="_time_1qrff_268">14:53</span>
          <span class="_price_1qrff_149">Rp29.000</span>
          <span class="_pricePerPerson_1qrff_184">/Org</span>
          <div class="_availabilityBadge_1qrff_243">26 Kursi Tersedia</div>
        </ion-card-content>
      </ion-card>
    `;

    const { cards, emptyScheduleConfirmed } = extractCardsFromHtml(sampleHtml);
    assert.equal(cards.length, 2);

    const seg = selectBukitSereloAvailability(
      cards,
      { origin: 'LLG', destination: 'PBM', departureDate: '2026-12-03' },
      { emptyScheduleConfirmed },
    );

    assert.equal(seg.available, true);
    assert.equal(seg.trainName, 'KA Bukit Serelo');
    assert.equal(seg.subClass, 'Ekonomi (C)');
    assert.equal(seg.departTime, '10:15');
    assert.equal(seg.arriveTime, '14:53');
    assert.equal(seg.seatsLeft, 26);
    assert.equal(seg.priceRp, 29_000);
  });

  it('marks high-availability Bukit Serelo card (price shown without seat-count badge) as available', () => {
    const sampleHtml = `
      <ion-card class="_scheduleCard_1qrff_78 md hydrated">
        <ion-card-content>
          <h2 class="_trainName_1qrff_134">Bukit Serelo</h2>
          <p class="_trainClass_1qrff_142">Ekonomi (C)</p>
          <span class="_time_1qrff_268">09:00</span>
          <span class="_time_1qrff_268">15:40</span>
          <span class="_price_1qrff_149">Rp32.000</span>
          <span class="_pricePerPerson_1qrff_184">/Org</span>
        </ion-card-content>
      </ion-card>
    `;

    const { cards } = extractCardsFromHtml(sampleHtml);
    const seg = selectBukitSereloAvailability(cards, {
      origin: 'KPT',
      destination: 'LLG',
      departureDate: '2026-12-05',
    });

    assert.equal(seg.available, true);
    assert.equal(seg.seatsLeft, null);
    assert.equal(seg.priceRp, 32_000);
    assert.equal(seg.departTime, '09:00');
    assert.equal(seg.arriveTime, '15:40');
  });

  it('marks Bukit Serelo unavailable when card is disabled/"Habis" even if Sindang Marga has seats', () => {
    const sampleHtml = `
      <ion-card class="_scheduleCard_1qrff_78 md hydrated">
        <ion-card-content>
          <h2 class="_trainName_1qrff_134">Sindang Marga</h2>
          <p class="_trainClass_1qrff_142">Eksekutif (AA)</p>
          <span class="_time_1qrff_268">19:45</span>
          <span class="_time_1qrff_268">00:04</span>
          <span class="_price_1qrff_149">Rp265.000</span>
        </ion-card-content>
      </ion-card>
      <ion-card class="_scheduleCard_1qrff_78 _disabledCard_1qrff_98 md hydrated">
        <ion-card-content>
          <h2 class="_trainName_1qrff_134">Bukit Serelo</h2>
          <p class="_trainClass_1qrff_142">Ekonomi (C)</p>
          <span class="_time_1qrff_268">10:15</span>
          <span class="_time_1qrff_268">14:53</span>
          <span class="_price_1qrff_149">Habis</span>
        </ion-card-content>
      </ion-card>
    `;

    const { cards } = extractCardsFromHtml(sampleHtml);
    const seg = selectBukitSereloAvailability(cards, {
      origin: 'LLG',
      destination: 'KPT',
      departureDate: '2026-11-29',
    });

    assert.equal(seg.available, false);
    assert.equal(seg.seatsLeft, 0);
  });

  it('recognizes m.tiketkai.com "Rute tidak tersedia" empty state cleanly', () => {
    const emptyHtml = `
      <div>
        <p>Rute tidak tersedia</p>
        <p>Sepertinya tak ada kereta untuk perjalanan ini.</p>
      </div>
    `;
    const { cards, emptyScheduleConfirmed } = extractCardsFromHtml(emptyHtml);
    assert.equal(cards.length, 0);
    assert.equal(emptyScheduleConfirmed, true);

    const seg = selectBukitSereloAvailability(
      cards,
      { origin: 'LLG', destination: 'KPT', departureDate: '2026-11-27' },
      { emptyScheduleConfirmed },
    );
    assert.equal(seg.available, false);
    assert.equal(seg.seatsLeft, 0);
  });

  it('distinguishes Cloudflare/maintenance blocks from normal pages', () => {
    const normalSafety = inspectPageSafety({
      title: 'Jadwal Kereta Api - TiketKAI',
      bodyText: 'Lubuk Linggau (LLG) ke Kertapati (KPT)',
      html: '<ion-card class="_scheduleCard_1qrff_78"></ion-card>',
      httpStatus: 200,
      hasBookingFormOrResults: true,
    });
    assert.deepEqual(normalSafety, { ok: true });

    const cfSafety = inspectPageSafety({
      title: 'Just a moment...',
      bodyText: 'Verify you are human by completing the action below.',
      html: '<div id="cf-chl-widget"></div><script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script>',
      httpStatus: 403,
      hasBookingFormOrResults: false,
    });
    assert.equal(cfSafety.ok, false);
    if (!cfSafety.ok) {
      assert.equal(cfSafety.kind, 'BLOCKED');
    }

    const maintSafety = inspectPageSafety({
      title: 'Maintenance',
      bodyText: 'Mohon maaf, sistem sedang dalam pemeliharaan.',
      html: '<h1>Sistem sedang dalam pemeliharaan</h1>',
      httpStatus: 503,
      hasBookingFormOrResults: false,
    });
    assert.equal(maintSafety.ok, false);
    if (!maintSafety.ok) {
      assert.equal(maintSafety.kind, 'MAINTENANCE');
    }
  });
});
