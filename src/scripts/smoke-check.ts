import { loadConfig } from '../config.ts';
import { CycleSegmentCache, solveManualRoute } from '../domain/solver.ts';
import { validateRouteStations } from '../domain/stations.ts';
import { getUpcomingDatesWib, validateTravelDate } from '../domain/time.ts';
import { KaiScraper } from '../scraper/kai-scraper.ts';
import { ScraperError } from '../scraper/errors.ts';

/**
 * CLI smoke-test utility for testing Playwright scraping on Mac or VPS
 * without starting the Telegram bot:
 *
 * PLAYWRIGHT_HEADLESS=false npm run scrape:smoke -- LLG KPT 2026-12-05
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const originRaw = args[0] ?? 'LLG';
  const destRaw = args[1] ?? 'KPT';
  const defaultDate = getUpcomingDatesWib(1, 3)[0];
  const dateRaw = args[2] ?? defaultDate;

  const routeCheck = validateRouteStations(originRaw, destRaw);
  if (!routeCheck.ok) {
    console.error(routeCheck.error);
    process.exitCode = 1;
    return;
  }

  const dateCheck = validateTravelDate(
    routeCheck.origin,
    routeCheck.destination,
    dateRaw,
  );
  if (!dateCheck.ok) {
    console.error(dateCheck.error);
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();
  console.log(
    `[smoke] Checking ${routeCheck.origin} → ${routeCheck.destination} on ${dateCheck.departureDate} (headless=${config.playwrightHeadless})...`,
  );

  const scraper = new KaiScraper(config);
  try {
    const cache = new CycleSegmentCache(scraper.searchSegment);
    const result = await solveManualRoute(
      routeCheck.origin,
      routeCheck.destination,
      dateCheck.departureDate,
      cache.fetch,
    );
    console.log(JSON.stringify({ result, cacheStats: cache.stats }, null, 2));
  } catch (err) {
    if (err instanceof ScraperError) {
      console.error(`[smoke] ScraperError (${err.kind}): ${err.message}`);
      if (err.screenshotPath) {
        console.error(`[smoke] Screenshot saved to: ${err.screenshotPath}`);
      }
    } else {
      console.error('[smoke] Unexpected error:', err);
    }
    process.exitCode = 1;
  } finally {
    await scraper.close();
  }
}

await main();
