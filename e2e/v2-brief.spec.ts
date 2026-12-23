// FE-37 (docs/plans/front-end/dev-plan.md, design § 10): the brief column
// and the mobile sheet render the FE-31 model from the region's daily feed.
// The feed is synthetic (values invented) with clocks relative to a fixed base,
// today 12:00 in Morro Bay, and the page's clock is pinned there so the day's
// events never depend on when the suite runs: the buoy reading is five hours
// old, past the water tile's 3 h limit.
// 1. A stale tile renders the stale state and its age.
// 2. The mobile sheet shows the headline, tiles, top pick and hour slider at
//    the half detent.
// 3. axe is clean at both widths (the phone and laptop projects).
// #616: the brief's first two lines are the day verdict and its limit; the
// readings line, deck, gaps and caveat fold under Details, which expands.
// FE-33: the tide sparkline draws the bound coast report's curve through
// CoastMarkup in token colours; the regional brief (high and low events only)
// says there is no tide curve for this place and still lists the events.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {forecastFixture} from './forecast-fixture.ts';

const HOUR = 3_600_000, DAY = 24 * HOUR;

/** Midday in Morro Bay on the Pacific date of `now` (PDT or PST, whichever holds at noon). */
function pacificNoon(now: number): number {
  const day = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'}).format(now);
  const hour = (ms: number) => Number(new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23'}).format(ms));
  const candidates = ['-07:00', '-08:00'].map(offset => Date.parse(`${day}T12:00:00${offset}`));
  return candidates.find(ms => hour(ms) === 12)!;
}
/** The synthetic clock: the high (base + 2 h) and the low (base + 8 h) both fall on the same Pacific day. */
const BASE = pacificNoon(Date.now());
const iso = (offsetMs: number) => new Date(BASE + offsetMs).toISOString();

/** A synthetic Morro Bay daily feed (regions/<id>/latest.json shape): a buoy five hours old, tide predictions and a fresh, quiet advisory check. */
function feed() {
  const checked = iso(-10 * 60_000);
  return {
    schema_version: 1, generated_at: checked, region_id: 'morro-bay',
    sources: {
      'buoy-46011': {id: 'buoy-46011', name: 'NOAA NDBC 46011 observations', kind: 'observation', url: 'https://www.ndbc.noaa.gov/station_page.php?station=46011',
        checked_at: checked, max_age_hours: 6, status: 'ok',
        data: {station: '46011', units: {WVHT: 'm', DPD: 'sec', WTMP: 'degC', WSPD: 'm/s', GST: 'm/s', MWD: 'degT'},
          observations: [{time: iso(-5 * HOUR), WSPD: 4, GST: 6, WVHT: 1.2, DPD: 11, MWD: 295, WTMP: 14.5}]}},
      tides: {id: 'tides', name: 'NOAA CO-OPS 9412110 predictions', kind: 'prediction', url: 'https://tidesandcurrents.noaa.gov/stationhome.html?id=9412110',
        checked_at: checked, max_age_hours: 36, status: 'ok',
        data: {station: '9412110', datum: 'MLLW', predictions: [{time: iso(2 * HOUR), height_ft: 4.1, type: 'H'}, {time: iso(8 * HOUR), height_ft: 0.6, type: 'L'}]}},
      // As the collector writes them: one alert check for each of the region's marine zones.
      ...Object.fromEntries(['PZZ645', 'PZZ670'].map(zone => [`alerts-${zone}`, {id: `alerts-${zone}`, name: `NWS ${zone} advisories`, kind: 'advisory', url: `https://api.weather.gov/alerts/active/zone/${zone}`, checked_at: checked, status: 'ok', data: {alerts: []}}])),
    },
    // Every region's feed carries the publisher's trips; the landing names pick this region's (the Santa Cruz boat is not counted).
    landing_names: ['Morro Bay', 'Avila'],
    reports: [{date: iso(-DAY).slice(0, 10), boat: 'Fixture Gull', port: 'Morro Bay'}, {date: iso(-DAY).slice(0, 10), boat: 'Fixture Tern', port: 'Avila Beach'},
      {date: iso(-DAY).slice(0, 10), boat: 'Fixture Elsewhere', port: 'Santa Cruz'}],
  };
}

/**
 * SC1722-01: a forecast that cannot be read now says so in place of the day verdict (fixtures.ts answers /api/forecast with 503 by
 * default). The tests that read the verdict answer it with a calm synthetic /api/forecast (values invented): a feed from two hours
 * before the clock, eight days long, at the region's three points.
 */
async function answerForecast(page: Page) {
  const t0 = (BASE - 2 * HOUR) / 1000;
  const time = Array.from({length: 8 * 24}, (_, i) => t0 + i * 3600);
  const series = (values: Record<string, [number, string]>) => ({utc_offset_seconds: 0,
    hourly_units: {time: 'unixtime', ...Object.fromEntries(Object.entries(values).map(([k, [, u]]) => [k, u]))},
    hourly: {time, ...Object.fromEntries(Object.entries(values).map(([k, [v]]) => [k, time.map(() => v)]))}});
  const points = [['north', 35.45, -121.02], ['central', 35.36, -120.94], ['offshore-1-0', 35.3, -121.25]];
  const meta = {last_run_initialisation_time: (BASE - 3 * HOUR) / 1000, data_end_time: time.at(-1)};
  const model = (values: Record<string, [number, string]>) => ({meta, data: points.map(() => series(values))});
  const wind = {wind_speed_10m: [6, 'kn'], wind_gusts_10m: [9, 'kn'], wind_direction_10m: [300, '°'], temperature_2m: [60, '°F'], cloud_cover: [20, '%']} as Record<string, [number, string]>;
  const wave = {wave_height: [2.5, 'ft'], wave_period: [11, 's']} as Record<string, [number, string]>;
  const body = {region_id: 'morro-bay', retrieved: BASE - 20 * 60_000, requested_points: points,
    models: {gfs_global: model(wind), ncep_gfswave016: model(wave), ecmwf_ifs025: model(wind), ecmwf_wam: model(wave)}};
  await page.route('**/api/forecast?*', route => route.fulfill({json: body}));
}

test.beforeEach(async ({page, v2}) => {
  // The page reads the same clock as the synthetic feeds (timers keep running).
  await page.clock.setFixedTime(BASE);
  await page.route('**/api/om/**', route => route.fulfill({json: forecastFixture(new URL(route.request().url()), BASE)}));
  await page.addInitScript(() => { try { localStorage.setItem('skippercast-profile-v1', 'boat'); } catch { /* storage blocked */ } });
  // The daily feed (data branch); the conditions feed stays unstubbed (404), so the brief reads the daily feed alone.
  await v2.feed('**/feeds/data/regions/morro-bay/latest.json', feed());
  // No coast report unless a test answers one: the brief stays regional.
  await page.route('**/api/coast/report', route => route.fulfill({status: 503, json: {error: 'Offline UI test'}}));
});

test('acceptance 1 and 3: a stale tile shows the stale state and its age; the brief renders the model and axe is clean', async ({page, pageErrors, v2, isMobile}) => {
  await v2.open('app', {region: 'morro-bay'});
  const root = page.locator(isMobile ? '.app-sheet-brief' : 'aside.app-brief');
  await expect(root).toHaveAttribute('data-basis', 'regional');
  // The full sheet shows each tile's detail line and basis (below full the tiles are compact).
  if (isMobile) { await page.locator('.ui-sheet-handle').press('End'); await expect(page.locator('.ui-sheet')).toHaveAttribute('data-detent', 'full'); }
  const water = root.locator('.ui-tile', {hasText: /^\s*Water/});
  await expect(water).toHaveAttribute('data-state', 'stale');
  await expect(water.locator('.ui-tile-stale')).toHaveText('stale');
  // The desktop column's dense tiles drop "old" from the age; the full sheet keeps it.
  await expect(water.locator('.ui-tile-source')).toContainText(isMobile ? '5 h old' : '5 h');
  await expect(water.locator('.ui-reading')).toHaveText('58.1');
  // No regional forecast yet (FE-32): wind and swell say unavailable instead of a number.
  await expect(root.locator('.ui-tile', {hasText: 'Wind'}).locator('.ui-reading')).toHaveText('—');
  await expect(root.locator('.ui-tile', {hasText: 'Wind'}).locator('.ui-tile-source')).toContainText('unavailable');
  await expect(root.locator('.ui-tile', {hasText: 'Tide'}).locator('.ui-tile-detail')).toContainText('MLLW');
  await expect(root.locator('h1')).not.toHaveText('Waiting for readings.');
  await expect(root.locator('.app-local')).toContainText('Local coast report unavailable here');
  await expect(root.locator('.app-brief-links')).toContainText('2 boats reported from Morro Bay & Avila Beach in the last 7 days');
  const spark = root.locator('figure.app-spark');
  await expect(spark.locator('.app-spark-empty')).toHaveText('No tide curve for this place. The times below are the day’s predicted highs and lows.');
  // The day's events only, in time order: the high at 2:00 pm comes first.
  await expect(spark.locator('.app-spark-events li').first()).toHaveText(/^High \d{1,2}:\d\d [ap]m · 4\.1 ft MLLW$/);
  await v2.a11y(isMobile ? 'v2-brief-sheet' : 'v2-brief');
  expect(pageErrors).toEqual([]);
});

test('acceptance 2: at the half detent the sheet shows the headline, tiles and hour slider; expanding shows the top pick', async ({page, pageErrors, v2, isMobile}) => {
  test.skip(!isMobile, 'the sheet is the phone layout');
  await v2.open('app', {region: 'morro-bay'});
  await expect(page.locator('.app-sheet-brief')).toHaveAttribute('data-basis', 'regional');
  await page.locator('.ui-sheet-handle').click();
  await expect(page.locator('.ui-sheet')).toHaveAttribute('data-detent', 'half');
  const sheet = page.locator('.ui-sheet');
  // SC1722-01: /api/forecast answers 503 here (fixtures.ts), so the headline is "Couldn't load the forecast" with its reason and Try again
  // in place of the verdict, and the tiles and hour slider sit below it: they are reached by scrolling the sheet body.
  await expect(sheet.locator('h1')).toHaveText("Couldn't load the forecast");
  for (const part of [sheet.locator('h1'), sheet.locator('.app-forecast-retry')]) await expect(part).toBeInViewport({ratio: 1});
  // UXFIX-11: the pinned edge now holds the day chips too, so the body starts lower and its scrollport centre sits below the window's edge (the half detent
  // slides the sheet's end past it). Each part is centred in the part of the body that is in the window, and must still be wholly in view.
  for (const part of [sheet.locator('.app-tiles'), sheet.getByRole('slider', {name: 'Hour'})]) {
    // The Hour slider is pinned in the edge (not the body), so only a part inside the body is scrolled.
    await part.evaluate(el => { const scroller = el.closest('.ui-sheet-body'); if (!scroller) return; const body = scroller.getBoundingClientRect(), box = el.getBoundingClientRect(); scroller.scrollTop += (box.top + box.bottom) / 2 - (body.top + Math.min(body.bottom, innerHeight)) / 2; });
    await expect(part).toBeInViewport({ratio: 1});
  }
  // Compact tiles keep the stale state and the age.
  const water = sheet.locator('.ui-tile', {hasText: /^\s*Water/});
  await expect(water).toHaveAttribute('data-state', 'stale');
  await expect(water.locator('.ui-tile-source')).toContainText('NDBC 46011 · 5 h');
  // Expanded, the sheet holds Where to look and its top pick, scrolled to in the sheet body.
  await page.locator('.ui-sheet-handle').press('End');
  await expect(page.locator('.ui-sheet')).toHaveAttribute('data-detent', 'full');
  // Each part is scrolled to the middle of the sheet body: scrollIntoViewIfNeeded aligns a part already partly in view to
  // the body's edge, and the scroll offset snaps to device pixels, leaving a quarter pixel of a 16.5 px heading clipped.
  for (const part of [sheet.getByRole('heading', {name: 'Where to look'}), sheet.locator('.app-pick, .app-empty').first()]) { await part.evaluate(el => el.scrollIntoView({block: 'center'})); await expect(part).toBeInViewport({ratio: 1}); }
  expect(pageErrors).toEqual([]);
});

/** A synthetic coast report (values invented) with a six-minute tide curve from three hours ago to nine hours ahead, as the bridge serves it. */
function coastReport() {
  const t0 = Math.floor(BASE / HOUR) * HOUR - 3 * HOUR;
  const tides = Array.from({length: 121}, (_, i) => ({at: new Date(t0 + i * 360_000).toISOString(), heightFt: +(2.5 + 2 * Math.sin(i / 20)).toFixed(3)}));
  const source = {id: 'coops-9412110', label: 'NOAA CO-OPS 9412110 predictions', url: 'https://tidesandcurrents.noaa.gov/stationhome.html?id=9412110', kind: 'prediction', outcome: 'ok', fetchedAt: iso(-HOUR)};
  return {schemaVersion: 1, countyId: 'slo', generatedAt: iso(-600_000), forecasts: [], observations: [], tides,
    tideEvents: [{at: tides[40]!.at, heightFt: 4.4, type: 'H'}], alerts: [], catches: [], catchStatus: '', habitatStatus: '', sources: [source],
    visibility: {status: 'unknown', feet: null, observedAt: null, sourceUrl: null}};
}

test('FE-33: where a coast report binds, the sparkline draws its tide curve in token colours under the events', async ({page, pageErrors, v2, isMobile}) => {
  await page.route(/\/(?:api\/coast|coast-data)\//, () => { /* held: only the report answers */ });
  await page.route('**/api/coast/report', route => route.fulfill({json: coastReport()}));
  // #473: the brief requests the coast report for the bound place with no layer on.
  await v2.open('app', {region: 'morro-bay'});
  const root = page.locator(isMobile ? '.app-sheet-brief' : 'aside.app-brief');
  await expect(root).toHaveAttribute('data-basis', 'coast-report');
  if (isMobile) { await page.locator('.ui-sheet-handle').press('End'); await expect(page.locator('.ui-sheet')).toHaveAttribute('data-detent', 'full'); }
  const spark = root.locator('figure.app-spark');
  const chart = spark.locator('svg.series-chart');
  await expect(chart).toHaveAttribute('aria-label', /^Tide in ft MLLW\./);
  // The stroke comes from panel.css and the token bridge, linked in the chart's shadow root (web/app/CoastMarkup.tsx): read it once both have loaded.
  await expect.poll(() => chart.evaluate(el => {
    const links = [...(el.getRootNode() as ShadowRoot).querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')];
    return links.length === 2 && links.every(link => link.sheet !== null);
  }), {message: 'the shadow root stylesheets loaded'}).toBe(true);
  expect(await chart.locator('path').evaluate(el => getComputedStyle(el).stroke)).toBe(await page.evaluate(() => {
    const probe = Object.assign(document.createElement('i'), {style: 'color: var(--amber)'});
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  }));
  await expect(spark.locator('.app-spark-events li')).toHaveText([/^High \d{1,2}:\d\d [ap]m · 4\.4 ft MLLW$/]);
  await expect(root.locator('.ui-tile', {hasText: 'Tide'}).locator('.ui-tile-detail')).toHaveText(/^(Rising|Falling|Turning) · .+ · MLLW$/);
  await v2.a11y(isMobile ? 'v2-brief-spark-sheet' : 'v2-brief-spark');
  expect(pageErrors).toEqual([]);
});

/** The daily feed with its buoy and tide served by backup stations (#554 failover), optionally retained after a failed check. */
function backupFeed(retained = false) {
  const daily = feed();
  const status = retained ? 'retained' : 'ok';
  Object.assign(daily.sources['buoy-46011'], {station: '46028', fallback_for: '46011', name: 'NOAA NDBC 46028 observations', status, data: {...daily.sources['buoy-46011'].data, station: '46028'}});
  Object.assign(daily.sources.tides, {station: '9412340', fallback_for: '9412110', name: 'NOAA 9412340 tide predictions', status,
    data: {...daily.sources.tides.data, station: '9412340', note: 'NOAA 9412340 station-specific backup water-level predictions (MLLW).'}});
  return daily;
}

for (const retained of [false, true]) {
  test(`a ${retained ? 'retained ' : ''}backup buoy and tide are named and linked as themselves, never as the primary`, async ({page, pageErrors, v2, isMobile}) => {
    // Buoys can come from the conditions feed; the tide is read from the daily feed, so both carry the backup.
    await v2.feed('**/feeds/data/regions/morro-bay/latest.json', backupFeed(retained));
    await v2.feed('**/feeds/conditions/regions/morro-bay/latest.json', backupFeed(retained));
    await v2.open('app', {region: 'morro-bay'});
    const root = page.locator(isMobile ? '.app-sheet-brief' : 'aside.app-brief');
    await expect(root).toHaveAttribute('data-basis', 'regional');
    if (isMobile) { await page.locator('.ui-sheet-handle').press('End'); await expect(page.locator('.ui-sheet')).toHaveAttribute('data-detent', 'full'); }
    const water = root.locator('.ui-tile', {hasText: /^\s*Water/}), tide = root.locator('.ui-tile', {hasText: 'Tide'});
    await expect(water.locator('.ui-tile-source')).toContainText('NDBC 46028 (backup for 46011)');
    // The basis names the source and links to the actual station's official page.
    await water.locator('summary').click();
    await expect(water.locator('.ui-popover-body a[target="_blank"]')).toHaveAttribute('href', 'https://www.ndbc.noaa.gov/station_page.php?station=46028');
    await water.locator('summary').click();
    await expect(water).toHaveAttribute('data-state', 'stale');
    await expect(tide.locator('.ui-tile-detail')).toContainText('NOAA 9412340 (backup for 9412110)');
    await tide.locator('summary').click();
    await expect(tide.locator('.ui-popover-body a[target="_blank"]')).toHaveAttribute('href', 'https://tidesandcurrents.noaa.gov/noaatidepredictions.html?id=9412340');
    await expect(tide.locator('.ui-popover-body')).toContainText(retained ? 'last good reading' : 'Source:');
    await expect(tide).toHaveAttribute('data-state', retained ? 'stale' : 'ok');
    await expect(root).not.toContainText('NDBC 46011');
    expect(pageErrors).toEqual([]);
  });
}

test('#616: the brief opens with the day verdict and its limit, and Details expands to the readings, deck and caveat', async ({page, pageErrors, v2, isMobile}) => {
  await answerForecast(page);
  await v2.open('app', {region: 'morro-bay'});
  const root = page.locator(isMobile ? '.app-sheet-brief' : 'aside.app-brief');
  await expect(root).toHaveAttribute('data-basis', 'regional');
  const verdict = root.locator('.app-verdict');
  await expect(verdict.locator('h1 .app-verdict-word')).toHaveText(/^(Comfortable|Marginal|Rough|Unknown)$/);
  await expect(verdict.locator('.app-verdict-limit')).toHaveText(/\.$/);
  // The verdict and its limit come before the tiles and everything else.
  const order = await root.evaluate(el => [...el.querySelectorAll('.app-verdict-word, .app-verdict-limit, .app-tiles, .app-details')].map(n => n.className));
  expect(order.slice(0, 3)).toEqual(['app-verdict-word', 'app-verdict-limit', expect.stringContaining('app-tiles')]);
  if (isMobile) { await page.locator('.ui-sheet-handle').press('End'); await expect(page.locator('.ui-sheet')).toHaveAttribute('data-detent', 'full'); }
  const details = root.locator('details.app-details');
  await expect(details.locator('.app-caveat')).toBeHidden();
  await details.locator(':scope > summary').click();
  await expect(details).toHaveAttribute('open', '');
  await expect(details.locator('.app-readings')).toBeVisible();
  await expect(details.locator('.app-caveat')).toBeVisible();
  // The basis names the comfort rating and what it is not.
  await verdict.locator('summary').click();
  await expect(verdict.locator('.ui-popover-body')).toContainText('not a bite forecast or a safety clearance');
  if (!isMobile) expect(await root.evaluate(el => el.getBoundingClientRect().width)).toBeLessThanOrEqual(300);
  expect(pageErrors).toEqual([]);
});
