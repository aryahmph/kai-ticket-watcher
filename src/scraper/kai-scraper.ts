import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import type { AppConfig } from '../config.ts';
import { STATION_BY_CODE } from '../domain/stations.ts';
import { formatTiketKaiDateParts } from '../domain/time.ts';
import type { SegmentAvailability, StationCode } from '../domain/types.ts';
import { AsyncMutex, ScraperError } from './errors.ts';
import {
  EMPTY_SCHEDULE_REGEX,
  extractCardsFromHtml,
  inspectPageSafety,
  selectBukitSereloAvailability,
  type RawTrainCard,
} from './parser.ts';

const TIKETKAI_HOME_URL = 'https://m.tiketkai.com/home';
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'media', 'font']);
const BLOCKED_TRACKER_HOSTS = [
  'google-analytics.com',
  'googletagmanager.com',
  'doubleclick.net',
  'googlesyndication.com',
  'facebook.net',
  'hotjar.com',
];

interface HomeFormState {
  originText: string;
  destText: string;
  dateText: string;
  passengerText: string;
}

export class KaiScraper {
  private readonly config: AppConfig;
  private readonly mutex = new AsyncMutex();
  private context: BrowserContext | null = null;
  private page: Page | null = null;

  constructor(config: AppConfig) {
    this.config = config;
    fs.mkdirSync(this.config.chromiumProfileDir, { recursive: true });
    fs.mkdirSync(this.config.screenshotsDir, { recursive: true });
  }

  async close(): Promise<void> {
    await this.mutex.runExclusive(async () => {
      if (this.context) {
        await this.context.close().catch(() => undefined);
        this.context = null;
        this.page = null;
      }
    });
  }

  private async ensurePage(): Promise<Page> {
    if (this.context && this.page && !this.page.isClosed()) {
      return this.page;
    }

    if (this.context) {
      await this.context.close().catch(() => undefined);
    }

    this.context = await chromium.launchPersistentContext(
      this.config.chromiumProfileDir,
      {
        headless: this.config.playwrightHeadless,
        locale: 'id-ID',
        timezoneId: 'Asia/Jakarta',
        viewport: { width: 430, height: 932 },
        args: [
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--disable-gpu-compositing',
          '--disable-software-rasterizer',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-networking',
          '--disable-component-update',
          '--disable-default-apps',
          '--disable-extensions',
          '--disable-sync',
          '--no-pings',
          '--mute-audio',
        ],
      },
    );

    await this.context.route('**/*', (route) => {
      const req = route.request();
      if (BLOCKED_RESOURCE_TYPES.has(req.resourceType())) {
        return route.abort();
      }
      const url = req.url();
      if (BLOCKED_TRACKER_HOSTS.some((host) => url.includes(host))) {
        return route.abort();
      }
      return route.continue();
    });

    const existingPages = this.context.pages();
    this.page = existingPages[0] ?? (await this.context.newPage());
    this.page.setDefaultTimeout(25_000);
    return this.page;
  }

  async captureScreenshot(label = 'error'): Promise<string | null> {
    try {
      if (!this.page || this.page.isClosed()) return null;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filePath = path.join(this.config.screenshotsDir, `${label}-${stamp}.png`);
      await this.page.screenshot({ path: filePath, fullPage: true });
      return filePath;
    } catch {
      return null;
    }
  }

  /**
   * Searches m.tiketkai.com for a single segment (`origin -> destination` on `departureDate`)
   * for 1 Dewasa on KA Bukit Serelo. Serialized via an internal mutex.
   */
  searchSegment = async (
    origin: StationCode,
    destination: StationCode,
    departureDate: string,
  ): Promise<SegmentAvailability> => {
    return this.mutex.runExclusive(async () => {
      const page = await this.ensurePage();

      try {
        const currentUrl = page.url();
        let initialStatus: number | null = null;

        if (!currentUrl.startsWith('https://m.tiketkai.com/home')) {
          let returnedViaSpa = false;
          if (currentUrl.startsWith('https://m.tiketkai.com/')) {
            await page.goBack({ waitUntil: 'domcontentloaded', timeout: 4_000 }).catch(() => undefined);
            returnedViaSpa = await page
              .waitForURL('**/home*', { timeout: 2_000 })
              .then(() => true)
              .catch(() => false);
          }

          if (!returnedViaSpa) {
            const response = await page.goto(TIKETKAI_HOME_URL, {
              waitUntil: 'domcontentloaded',
              timeout: 30_000,
            });
            initialStatus = response?.status() ?? null;
          }
        }

        await this.waitForHomeReady(page);
        await this.assertPageHealthy(page, initialStatus);

        await this.configureStationsCollisionFree(page, origin, destination);
        await this.ensureDepartureDate(page, departureDate);
        await page.waitForTimeout(180 + Math.round(Math.random() * 200));

        await this.submitSearchAndAwaitSchedule(
          page,
          origin,
          destination,
          departureDate,
        );
        await this.assertPageHealthy(page, null);

        const { cards, emptyScheduleConfirmed } = await this.extractScheduleCards(page);
        return selectBukitSereloAvailability(
          cards,
          { origin, destination, departureDate },
          { emptyScheduleConfirmed },
        );
      } catch (err) {
        const screenshotPath = await this.captureScreenshot(
          `tiketkai-${origin}-${destination}-${departureDate}`,
        );
        if (err instanceof ScraperError) {
          throw new ScraperError(err.kind, err.message, {
            screenshotPath: err.screenshotPath ?? screenshotPath,
            cause: err,
          });
        }
        const message = err instanceof Error ? err.message : String(err);
        throw new ScraperError(
          'NETWORK',
          `Gagal mengecek ${origin} → ${destination} (${departureDate}): ${message}`,
          { screenshotPath, cause: err },
        );
      }
    });
  };

  private async waitForHomeReady(page: Page): Promise<void> {
    await page
      .waitForFunction(
        () => {
          const text = document.body?.innerText ?? '';
          return (
            window.location.pathname.startsWith('/home') &&
            text.includes('Cari Kereta') &&
            text.includes('Tanggal Berangkat')
          );
        },
        undefined,
        { timeout: 15_000, polling: 250 },
      )
      .catch(() => undefined);
  }

  private async assertPageHealthy(
    page: Page,
    httpStatus: number | null,
  ): Promise<void> {
    const snapshot = await page.evaluate((emptyPatternSource) => {
      const bodyText = document.body?.innerText ?? '';
      const hasHomeForm =
        bodyText.includes('Cari Kereta') && bodyText.includes('Tanggal Berangkat');
      const visibleCards = Array.from(
        document.querySelectorAll<HTMLElement>('ion-card, [class*="_scheduleCard_"]'),
      ).filter((el) => el.checkVisibility());
      const hasEmptyMessage = new RegExp(emptyPatternSource, 'i').test(bodyText);
      const hasBookingFormOrResults =
        hasHomeForm || visibleCards.length > 0 || hasEmptyMessage;
      return {
        title: hasBookingFormOrResults ? '' : (document.title ?? ''),
        bodyText: hasBookingFormOrResults ? '' : bodyText,
        hasBookingFormOrResults,
      };
    }, EMPTY_SCHEDULE_REGEX.source);

    if (snapshot.hasBookingFormOrResults) {
      return;
    }

    const html = await page.content();
    const safety = inspectPageSafety({
      title: snapshot.title,
      bodyText: snapshot.bodyText,
      html,
      httpStatus,
      hasBookingFormOrResults: snapshot.hasBookingFormOrResults,
    });

    if (!safety.ok) {
      const screenshotPath = await this.captureScreenshot(
        safety.kind.toLowerCase(),
      );
      throw new ScraperError(safety.kind, safety.reason, { screenshotPath });
    }
  }

  private async readHomeFormState(page: Page): Promise<HomeFormState> {
    return page.evaluate(() => {
      const visibleParagraphs = Array.from(document.querySelectorAll('p')).filter(
        (p) => p.checkVisibility() && !p.closest('.ion-page-hidden'),
      );

      const readField = (labelLower: string): string => {
        const labelEl = visibleParagraphs.find(
          (p) => (p.textContent ?? '').trim().toLowerCase() === labelLower,
        );
        if (!labelEl?.parentElement) return '';
        const siblings = Array.from(labelEl.parentElement.querySelectorAll('p')).filter(
          (p) => p !== labelEl,
        );
        return (siblings[0]?.textContent ?? '').replace(/\s+/g, ' ').trim();
      };

      return {
        originText: readField('dari'),
        destText: readField('ke'),
        dateText: readField('tanggal berangkat'),
        passengerText: readField('pilih penumpang'),
      };
    });
  }

  private extractCodeFromField(text: string): string | null {
    const m = text.match(/\(\s*([A-Z]{2,5})\s*\)/i);
    return m ? m[1].toUpperCase() : null;
  }

  /**
   * Updates `Dari` and `Ke` without ever selecting a station that collides with
   * the opposite field's current value.
   */
  private async configureStationsCollisionFree(
    page: Page,
    targetOrigin: StationCode,
    targetDest: StationCode,
  ): Promise<void> {
    let state = await this.readHomeFormState(page);
    let currOrigin = this.extractCodeFromField(state.originText);
    let currDest = this.extractCodeFromField(state.destText);

    if (currOrigin === targetOrigin && currDest === targetDest) {
      return;
    }

    // Exact reverse of current route -> tap the swap icon once
    if (currOrigin === targetDest && currDest === targetOrigin) {
      const swapIcon = page.locator('[class*="_swapIconContainer_"]:visible').first();
      if ((await swapIcon.count()) > 0) {
        await swapIcon.click();
        await page.waitForTimeout(250);
        state = await this.readHomeFormState(page);
        currOrigin = this.extractCodeFromField(state.originText);
        currDest = this.extractCodeFromField(state.destText);
        if (currOrigin === targetOrigin && currDest === targetDest) {
          return;
        }
      }
    }

    // If current destination equals desired origin (e.g. LLG->PBM followed by PBM->KPT),
    // update destination (`Ke`) first so `PBM` is freed before updating `Dari`.
    if (currDest === targetOrigin && currOrigin !== targetDest) {
      await this.selectStationField(page, 'Ke', targetDest);
      await page.waitForTimeout(200 + Math.round(Math.random() * 200));
      await this.selectStationField(page, 'Dari', targetOrigin);
      return;
    }

    if (currOrigin !== targetOrigin) {
      await this.selectStationField(page, 'Dari', targetOrigin);
      await page.waitForTimeout(200 + Math.round(Math.random() * 200));
    }

    state = await this.readHomeFormState(page);
    currDest = this.extractCodeFromField(state.destText);
    if (currDest !== targetDest) {
      await this.selectStationField(page, 'Ke', targetDest);
      await page.waitForTimeout(200 + Math.round(Math.random() * 200));
    }
  }

  private async clickHomeFieldByLabel(page: Page, label: string): Promise<void> {
    const fieldLocator = page
      .locator('[class*="_fieldValue_"]:visible')
      .filter({
        has: page.locator('p', {
          hasText: new RegExp(`^\\s*${label}\\s*$`, 'i'),
        }),
      })
      .first();

    if ((await fieldLocator.count()) === 0) {
      throw new ScraperError(
        'PARSE',
        `Kolom "${label}" tidak ditemukan di halaman beranda m.tiketkai.com.`,
      );
    }

    await fieldLocator.click();
  }

  private async selectStationField(
    page: Page,
    fieldLabel: 'Dari' | 'Ke',
    stationCode: StationCode,
  ): Promise<void> {
    const stationName = STATION_BY_CODE[stationCode].name;
    await this.clickHomeFieldByLabel(page, fieldLabel);

    try {
      await page.waitForURL('**/stasiun*', { timeout: 10_000 });
    } catch {
      throw new ScraperError(
        'PARSE',
        `Halaman pilih stasiun (${fieldLabel}) tidak terbuka di m.tiketkai.com.`,
      );
    }

    const exactCodeItem = page
      .locator('ion-item[role="listitem"]:visible, ion-item[class*="_stationItem_"]:visible')
      .filter({
        has: page.locator('[class*="_stationCode_"]', {
          hasText: new RegExp(`^\\s*${stationCode}\\s*$`, 'i'),
        }),
      })
      .first();

    try {
      await exactCodeItem.waitFor({ state: 'attached', timeout: 10_000 });
    } catch {
      throw new ScraperError(
        'PARSE',
        `Stasiun ${stationName} (${stationCode}) tidak ditemukan di daftar stasiun m.tiketkai.com.`,
      );
    }

    await exactCodeItem.scrollIntoViewIfNeeded().catch(() => undefined);
    await page.waitForTimeout(150);

    const labelTarget = exactCodeItem.locator('ion-label, [class*="_stationInfo_"]').first();
    if ((await labelTarget.count()) > 0) {
      await labelTarget.click();
    } else {
      await exactCodeItem.click();
    }

    const returnedQuickly = await page
      .waitForURL('**/home*', { timeout: 2_500 })
      .then(() => true)
      .catch(() => false);

    if (!returnedQuickly) {
      await exactCodeItem.evaluate((el) => (el as HTMLElement).click());
      await page.waitForURL('**/home*', { timeout: 8_000 }).catch(() => undefined);
    }

    await this.waitForHomeReady(page);

    const state = await this.readHomeFormState(page);
    const updatedText = fieldLabel === 'Dari' ? state.originText : state.destText;
    if (this.extractCodeFromField(updatedText) !== stationCode) {
      throw new ScraperError(
        'PARSE',
        `Gagal memilih stasiun ${stationCode} pada kolom "${fieldLabel}" (terbaca: "${updatedText}").`,
      );
    }
  }

  private async ensureDepartureDate(page: Page, departureDate: string): Promise<void> {
    const { monthYear, day, dateSummary } = formatTiketKaiDateParts(departureDate);
    const state = await this.readHomeFormState(page);

    // Example on /home: "Sabtu, 05 Desember 2026"
    const expectedRegex = new RegExp(
      `(?:^|\\D)0?${day}\\s+${monthYear}(?:\\D|$)`,
      'i',
    );
    if (expectedRegex.test(state.dateText)) {
      return;
    }

    await this.clickHomeFieldByLabel(page, 'Tanggal Berangkat');
    await page
      .waitForURL('**/tanggal-keberangkatan*', { timeout: 10_000 })
      .catch(() => undefined);

    const monthContainer = page
      .locator('[class*="_monthContainer_"]:visible')
      .filter({
        has: page.locator('[class*="_monthLabel_"]', { hasText: monthYear }),
      })
      .first();

    try {
      await monthContainer.waitFor({ state: 'visible', timeout: 10_000 });
    } catch {
      throw new ScraperError(
        'PARSE',
        `Kalender bulan "${monthYear}" untuk tanggal ${dateSummary} belum tersedia di m.tiketkai.com.`,
      );
    }

    await monthContainer.scrollIntoViewIfNeeded().catch(() => undefined);
    await page.waitForTimeout(150);

    const dayCell = monthContainer
      .locator('ion-col[class*="_dayCell_"]:not([class*="_disabled_"])')
      .filter({ hasText: new RegExp(`^\\s*${day}\\s*$`) })
      .first();

    if ((await dayCell.count()) === 0) {
      throw new ScraperError(
        'PARSE',
        `Tanggal ${dateSummary} tidak dapat dipilih (sudah lewat atau di luar masa pemesanan KAI).`,
      );
    }

    await dayCell.scrollIntoViewIfNeeded().catch(() => undefined);
    await dayCell.click();

    const returnedQuickly = await page
      .waitForURL('**/home*', { timeout: 2_500 })
      .then(() => true)
      .catch(() => false);

    if (!returnedQuickly) {
      await dayCell.evaluate((el) => (el as HTMLElement).click());
      await page.waitForURL('**/home*', { timeout: 8_000 }).catch(() => undefined);
    }

    await this.waitForHomeReady(page);

    const updated = await this.readHomeFormState(page);
    if (!expectedRegex.test(updated.dateText)) {
      throw new ScraperError(
        'PARSE',
        `Gagal memilih tanggal ${dateSummary} di m.tiketkai.com (terbaca: "${updated.dateText}").`,
      );
    }
  }

  private async submitSearchAndAwaitSchedule(
    page: Page,
    origin: StationCode,
    destination: StationCode,
    departureDate: string,
  ): Promise<void> {
    const searchBtn = page
      .locator('[class*="_cardButton_"]:visible')
      .filter({ hasText: /^Cari Kereta$/i })
      .first();

    if ((await searchBtn.count()) === 0) {
      throw new ScraperError(
        'PARSE',
        'Tombol "Cari Kereta" tidak ditemukan di m.tiketkai.com.',
      );
    }

    await searchBtn.click();
    await page
      .waitForURL('**/jadwal-kereta*', { timeout: 15_000 })
      .catch(() => undefined);

    const { day, monthYear } = formatTiketKaiDateParts(departureDate);

    // Wait until `/jadwal-kereta` shows our exact route header AND either visible train cards (`ion-card h2`) or empty-route notice
    await page
      .waitForFunction(
        ({ orig, dest, dayNum, monYear, emptyPatternSource }) => {
          if (!window.location.pathname.startsWith('/jadwal-kereta')) return false;
          const text = document.body?.innerText ?? '';
          const headerChunk = text.slice(0, 600);
          const hasRoute =
            new RegExp(`\\(\\s*${orig}\\s*\\)`, 'i').test(headerChunk) &&
            new RegExp(`\\(\\s*${dest}\\s*\\)`, 'i').test(headerChunk) &&
            new RegExp(`(?:^|\\D)0?${dayNum}\\s+${monYear}(?:\\D|$)`, 'i').test(
              headerChunk,
            );
          if (!hasRoute) return false;

          const headings = Array.from(
            document.querySelectorAll<HTMLElement>('ion-card h2, [class*="_trainName_"]'),
          ).filter(
            (el) =>
              el.checkVisibility() &&
              !el.closest('.ion-page-hidden') &&
              (el.textContent ?? '').trim().length > 0,
          );
          if (headings.length > 0) return true;

          return new RegExp(emptyPatternSource, 'i').test(text);
        },
        {
          orig: origin,
          dest: destination,
          dayNum: day,
          monYear: monthYear,
          emptyPatternSource: EMPTY_SCHEDULE_REGEX.source,
        },
        { timeout: 20_000, polling: 250 },
      )
      .catch(() => undefined);

    // Short settle beat so all subclass cards finish mounting into the DOM
    await page.waitForTimeout(300);

    const headerVerified = await page.evaluate(
      ({ orig, dest, dayNum, monYear }) => {
        const text = (document.body?.innerText ?? '').slice(0, 600);
        const hasOrigin = new RegExp(`\\(\\s*${orig}\\s*\\)`, 'i').test(text);
        const hasDest = new RegExp(`\\(\\s*${dest}\\s*\\)`, 'i').test(text);
        const hasDate = new RegExp(
          `(?:^|\\D)0?${dayNum}\\s+${monYear}(?:\\D|$)`,
          'i',
        ).test(text);
        return { ok: hasOrigin && hasDest && hasDate, preview: text.slice(0, 160) };
      },
      { orig: origin, dest: destination, dayNum: day, monYear: monthYear },
    );

    if (!headerVerified.ok) {
      throw new ScraperError(
        'PARSE',
        `Header hasil pencarian m.tiketkai.com tidak sesuai dengan rute ${origin} → ${destination} (${departureDate}): "${headerVerified.preview.replace(/\s+/g, ' ')}"`,
      );
    }
  }

  private async extractScheduleCards(page: Page): Promise<{
    cards: RawTrainCard[];
    emptyScheduleConfirmed: boolean;
  }> {
    const domExtracted = await page.evaluate((emptyPatternSource) => {
      const cardEls = Array.from(
        document.querySelectorAll<HTMLElement>(
          'ion-card[class*="_scheduleCard_"], ion-card',
        ),
      ).filter((el) => el.checkVisibility() && !el.closest('.ion-page-hidden'));

      const cards = cardEls
        .map((el) => {
          const fullText = (el.innerText ?? '').replace(/\s+/g, ' ').trim();
          const nameEl = el.querySelector<HTMLElement>(
            'h2[class*="_trainName_"], h2',
          );
          const trainName = nameEl?.innerText?.trim() ?? '';
          if (!trainName) return null;

          const subClassEl = el.querySelector<HTMLElement>(
            'p[class*="_trainClass_"], [class*="_trainClass_"]',
          );
          const timeEls = Array.from(
            el.querySelectorAll<HTMLElement>('span[class*="_time_"]'),
          );
          const priceEl = el.querySelector<HTMLElement>('span[class*="_price_"]');
          const badgeEl = el.querySelector<HTMLElement>(
            'div[class*="_availabilityBadge_"], [class*="_availabilityBadge_"]',
          );

          const parsedTimes = timeEls
            .map((t) => t.innerText?.match(/\b([01]\d|2[0-3]):[0-5]\d\b/)?.[0] ?? null)
            .filter((t): t is string => t !== null);

          const fallbackTimes = [
            ...fullText.matchAll(/\b([01]\d|2[0-3]):[0-5]\d\b/g),
          ].map((m) => m[0]);

          const departTime = parsedTimes[0] ?? fallbackTimes[0] ?? null;
          const arriveTime = parsedTimes[1] ?? fallbackTimes[1] ?? null;

          const rawPrice = priceEl?.innerText?.trim() ?? null;
          const priceText =
            (rawPrice && /Rp/i.test(rawPrice) ? rawPrice : null) ??
            fullText.match(/Rp\.?\s*[0-9][0-9.,-]*/i)?.[0] ??
            null;

          const badgeText = badgeEl?.innerText?.trim() ?? null;
          const isSoldOutByClass = /_disabledCard_|\bdisabled\b|\bsold-out\b/i.test(
            el.className,
          );
          const isSoldOutByPrice =
            (rawPrice !== null && /\bhabis\b/i.test(rawPrice)) ||
            (priceText === null && /\bhabis\b/i.test(fullText));

          const isSoldOutClass = isSoldOutByClass || isSoldOutByPrice;
          const availabilityText = isSoldOutClass
            ? 'Habis'
            : badgeText || (priceText ? 'Tersedia' : fullText);

          return {
            trainName,
            subClass: subClassEl?.innerText?.trim() ?? null,
            departTime,
            arriveTime,
            priceText,
            availabilityText,
            isSoldOutClass,
          };
        })
        .filter((c): c is NonNullable<typeof c> => c !== null);

      const bodyText = document.body?.innerText ?? '';
      const emptyScheduleConfirmed = new RegExp(emptyPatternSource, 'i').test(
        bodyText,
      );

      return { cards, emptyScheduleConfirmed };
    }, EMPTY_SCHEDULE_REGEX.source);

    if (domExtracted.cards.length > 0 || domExtracted.emptyScheduleConfirmed) {
      return domExtracted;
    }

    const html = await page.content();
    return extractCardsFromHtml(html);
  }
}
