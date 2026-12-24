// AGE-5688 (J314): a guest reading a shared beach lost its card when the phone lost its signal, and again when a newer
// forecast arrived. The map behind it only said to check a marine notice. The card now stays open, names the notices that
// are current, and leaves the focus, the scroll and the link alone. On the built edition with invented bulletins and
// waves and no network.
import type {Page} from '@playwright/test';
import {test, expect, checkA11y} from './fixtures.ts';
import {guestEdition, serveGuest, sharedGuestURL, sideScroll} from './guest-edition.ts';

/** The trip: Sat Dec 26, 7 to 10 am PT. The page's clock starts the evening before, at 6 pm. */
const SEVEN = Date.parse('2026-12-26T15:00:00Z') / 1000, HOUR = 3600, NOW = SEVEN - 13 * HOUR;
const FLOOD = 'Coastal Flood Advisory', SURF = 'High Surf Warning', COAST = 'Santa Barbara County Southeastern Coast', MORRO = 'San Luis Obispo County Beaches', RECHECK = 'Recheck marine bulletins';
const UNREAD = 'Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.';
/** Every coastal zone of each region here. A card is only checked with all of them. The notices are in the zone of the beach. */
const LAND: Record<string, {beach: string; zones: Record<string, string>}> = {
  'santa-barbara-channel': {beach: 'CAZ350', zones: {CAZ349: 'Santa Barbara County Southwestern Coast', CAZ350: COAST, CAZ354: 'Ventura County Beaches'}},
  'morro-bay': {beach: 'CAZ340', zones: {CAZ340: MORRO}},
};
const BEACH = 'S · East Beach', PIER = 'P · Stearns Wharf', STRAND = 'S · Morro Strand', UNKNOWN = 'Local breakers unknown. Check surf before approaching the water.';
const EAST_BEACH = '~s1-S-171698-5881-x', WAVES = '2 ft waves near Morro Rock. Check breakers at the beach.';

interface Notice {name: string; from: number; until: number; expires: number}
/** What the next check answers, for each region. `fail` loses the forecast. `missing` leaves out a coastal zone. `hold` keeps back the forecast or the wave model until it settles. */
interface Sky {at: number; land: Notice[]; checked?: number; missing?: string; fail?: boolean; hold?: Promise<void>; holdWaves?: Promise<void>; asks: number}
const notice = (name: string, times: Partial<Notice> = {}): Notice => ({name, from: SEVEN - 2 * HOUR, until: SEVEN + 5 * HOUR, expires: SEVEN + 5 * HOUR, ...times});
const iso = (t: number) => new Date(t * 1000).toISOString();
const later = () => { let open = () => {}; const wait = new Promise<void>(done => { open = done; }); return {wait, open}; };

async function serve(page: Page): Promise<{scope: string; sky: Sky}> {
  const sky: Sky = {at: NOW, land: [], asks: 0};
  await page.context().route('**/*', route => route.abort('blockedbyclient')); // the page's own routes below answer first
  const scope = await serveGuest(page), {directory} = await guestEdition();
  await page.clock.setFixedTime(new Date(NOW * 1000));
  await page.route('**/feeds/**', route => route.fulfill({status: 404}));
  await page.route('**/feeds/conditions/regions/morro-bay/nearshore.json', async route => {
    const issuedAt = iso(sky.at), hours = Array.from({length: 24}, (_, i) => ({at: iso(SEVEN - 15 * HOUR + i * 3 * HOUR), waveFt: 2, periodS: 10, qualityFlag: 1, secondaryFlag: 0}));
    await sky.holdWaves;
    return route.fulfill({json: {schema_version: 1, region_id: 'morro-bay', source_id: 'cdip-mop', generated_at: issuedAt, sources: [{id: 'cdip-SL345', kind: 'forecast', outcome: 'ok', issuedAt}],
      nearshore: [{id: 'SL345', sourceId: 'cdip-SL345', name: 'Morro Rock', lat: 35.36503, lon: -120.87659, issuedAt, fetchedAt: issuedAt, hours}]}});
  });
  await page.route('**' + scope + 'data/*.json', async route => {
    const region = new URL(route.request().url()).pathname.match(/([a-z-]+)\.json$/)![1]!, area = directory.areas.find(a => a.region === region);
    if (!area) return route.fallback();
    sky.asks++;
    const {at, land, checked = at, missing, fail} = sky, {beach, zones} = LAND[region] ?? {beach: '', zones: {}};
    await sky.hold;
    if (fail) return route.fulfill({status: 503});
    const point = {windAt: NOW, seaAt: NOW, hours: Array.from({length: 120}, (_, i) => [NOW + i * HOUR, 4, 6, 90, 2, 10, 2, 9, 15000])};
    return route.fulfill({json: {id: region, saved: at, buoys: [], tides: {}, points: Object.fromEntries([area, ...directory.ports.filter(p => p.region === region)].map(p => [p.point, point])),
      zones: area.zones.map(zone => ({zone, checked, events: []})), shore: Object.entries(zones).filter(([zone]) => zone !== missing).map(([zone, name]) => ({zone, name, checked, events: zone === beach ? land : []}))}});
  });
  await page.addInitScript(() => {
    Object.assign(window, {copied: '', shut: 0});
    Object.defineProperty(navigator, 'share', {value: undefined});
    Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (text: string) => { Object.assign(window, {copied: text}); }}});
    document.addEventListener('close', () => { (window as unknown as {shut: number}).shut++; }, true);
  });
  return {scope, sky};
}
const address = (scope: string, spot = '', {place = 'santa-barbara', day = '2026-12-26'} = {}) => `${scope}?place=${place}&view=map&layer=species&lang=en#seeDay:map:Shore:${day}:7:surfperch${spot}`;
const card = (page: Page) => page.locator('#sheet[open]');
const row = (page: Page) => card(page).locator('[data-notices] > summary');
const pin = (page: Page, letter: string) => page.locator('#spots .spot-pin', {hasText: letter});
const header = (page: Page) => page.locator('.map-clock');
const closings = (page: Page) => page.evaluate(() => (window as unknown as {shut: number}).shut);
const opened = (page: Page, title: string) => expect(card(page).getByRole('heading', {level: 2, name: title, exact: true})).toBeVisible();
/** The chart of a shared link is at its spot. It is first drawn with both pins, and the card can open before the next drawing, which is close up and keeps only the pin being read. */
const arrived = (page: Page, letter: string) => expect(page.locator('#spots .spot-pin:visible')).toHaveText([letter]);
/** The lines of the notice row. An empty list is a card without one. */
const says = (page: Page, lines: string[]) => expect(row(page).locator('strong,small')).toHaveText(lines);
/** The guest comes back to the tab `seconds` after the start. A page that is due then asks for a newer forecast. */
async function comeBack(page: Page, sky: Sky, seconds: number, next: Partial<Sky> = {}): Promise<void> {
  Object.assign(sky, {at: NOW + seconds - 1, checked: undefined, missing: undefined}, next);
  await page.clock.setFixedTime(new Date((NOW + seconds) * 1000));
  await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
}
/** What must not move while the notices change: the address, the chart, the keyboard and the reader's line. */
const place = (page: Page) => page.evaluate(() => ({url: location.href, chart: document.getElementById('chart')!.dataset.focus, focus: document.activeElement?.outerHTML.slice(0, 90)}));

test.describe('a beach or pier card that is being read', () => {
  test.beforeEach(({}, info) => { test.skip(!/(phone|laptop)$/.test(info.project.name), 'Phone and desktop widths only'); });

  for (const [letter, title, keeps] of [['S', BEACH, 'Try the paid spaces near the Cabrillo Pavilion'], ['P', PIER, 'which sections of the pier are open']] as const)
    test(`${title} from a shared link stays open without a signal and names the notice when it is back`, async ({page, context}, info) => {
      const {scope, sky} = await serve(page);
      await page.goto(address(scope));
      await pin(page, letter).click();
      await card(page).locator('[data-do="shareSpot"]').click();
      await card(page).getByRole('button', {name: 'Copy link'}).click();
      const link = await page.evaluate(() => (window as unknown as {copied: string}).copied);
      await page.goto('about:blank');
      await page.goto(await sharedGuestURL(new URL(link)));
      await opened(page, title);
      await says(page, []);
      await arrived(page, letter);
      const before = await place(page);
      await page.screenshot({path: info.outputPath('reading.png')});

      await context.setOffline(true);
      await says(page, [RECHECK]);
      await expect(page.locator('.map-saved')).toContainText('Saved forecast');
      await expect(page.locator('.tools .offline')).toHaveCount(1);
      await page.screenshot({path: info.outputPath('no-signal.png')});

      Object.assign(sky, {at: NOW + 75, land: [notice(FLOOD)]});
      await page.clock.setFixedTime(new Date((NOW + 76) * 1000));
      await context.setOffline(false);
      await says(page, [FLOOD, COAST]);
      await page.screenshot({path: info.outputPath('back.png')});
      await opened(page, title);
      await expect(row(page)).toBeInViewport({ratio: 1});
      for (const text of ['Surfperch · Dec 26 · 7 am – 10 am PT', keeps, 'Marker is approximate. Step-free access and spaces are unconfirmed.']) await expect(card(page)).toContainText(text);
      await expect(header(page)).toContainText('Check marine notice');
      await expect(page.locator('.map-saved,.tools .offline')).toHaveCount(0);
      expect([await place(page), await closings(page)]).toEqual([before, 0]);
      expect(await sideScroll(page)).toBe(false);
      await checkA11y(page, 'guest-shore-reading', info.project.name, '#sheet');

      // The link is the same one, and closing leaves the map with its pins.
      await card(page).locator('[data-do="shareSpot"]').click();
      await card(page).getByRole('button', {name: 'Copy link'}).click();
      expect(await page.evaluate(() => (window as unknown as {copied: string}).copied)).toBe(link);
      await page.keyboard.press('Escape');
      await expect(card(page)).toHaveCount(0);
      await expect(pin(page, letter)).toBeVisible();
    });

  test('later forecasts change, end and let lapse the notices of the open card', async ({page}, info) => {
    const {scope, sky} = await serve(page);
    await page.goto(address(scope, EAST_BEACH));
    await opened(page, BEACH);
    await arrived(page, 'S');
    const before = await place(page);
    await comeBack(page, sky, 1810, {land: [notice(FLOOD)]});
    await says(page, [FLOOD, COAST]);
    await comeBack(page, sky, 3620, {land: [notice(SURF, {until: SEVEN + HOUR}), notice(FLOOD, {until: SEVEN + 2 * HOUR})]});
    await says(page, [SURF, COAST + ' until 8:00 am', FLOOD, COAST + ' until 9:00 am']);
    // It ends before the trip, and nothing on the card or the map keeps it.
    await comeBack(page, sky, 5430, {land: [notice(FLOOD, {until: SEVEN})]});
    await says(page, []);
    await expect(header(page)).not.toContainText('Check marine notice');
    await expect(card(page)).not.toContainText(/Advisory|Warning/);
    await comeBack(page, sky, 7240, {land: [notice(FLOOD)]});
    await says(page, [FLOOD, COAST]);
    // Past midnight the check is over six hours old and the next one fails.
    await comeBack(page, sky, 7240 + 6 * HOUR + 60, {fail: true});
    await says(page, [FLOOD, COAST + ' (Recheck)', UNREAD]);
    await expect(card(page)).toContainText('Surfperch · Dec 26 · 7 am – 10 am PT');
    await page.screenshot({path: info.outputPath('lapsed.png')});
    expect([await place(page), await closings(page)]).toEqual([before, 0]);
  });

  test('without every coastal zone the open card asks for a check and keeps its notice', async ({page}, info) => {
    const {scope, sky} = await serve(page);
    sky.missing = 'CAZ354';
    await page.goto(address(scope, EAST_BEACH));
    await opened(page, BEACH);
    await says(page, [UNREAD]);
    await arrived(page, 'S');
    const before = await place(page);
    await comeBack(page, sky, 1810, {land: [notice(FLOOD)]});
    await says(page, [FLOOD, COAST]);
    // The zone of the notice is not in the next answer. That does not clear it.
    await comeBack(page, sky, 3620, {land: [], missing: 'CAZ350'});
    await says(page, [FLOOD, COAST + ' (Recheck)', UNREAD]);
    await page.screenshot({path: info.outputPath('zone-missing.png')});
    // Only the full list does.
    await comeBack(page, sky, 5430, {land: []});
    await says(page, []);
    expect([await place(page), await closings(page)]).toEqual([before, 0]);
  });

  test('a keyboard reader keeps the control, the line and the opened times, and closes onto the pin', async ({page}, info) => {
    const {scope, sky} = await serve(page);
    // Short enough that the card scrolls.
    await page.setViewportSize({width: page.viewportSize()!.width, height: 480});
    await page.goto(address(scope));
    const open = async () => {
      await pin(page, 'S').focus();
      await page.keyboard.press('Enter');
      await opened(page, BEACH);
    };
    // The first opening moves the chart to the beach and draws its pins again. From then on closing returns to the pin.
    await open();
    await expect(page.locator('#spots .spot-pin')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(card(page)).toHaveCount(0);
    await open();
    const parking = card(page).getByRole('link', {name: 'Parking reference'});
    await parking.focus();
    await parking.evaluate(e => { e.scrollIntoView({block: 'center'}); Object.assign(window, {reading: e}); });
    const line = () => parking.evaluate(e => e === (window as unknown as {reading: Element}).reading ? e.getBoundingClientRect().top : NaN);
    const at = await line();
    expect(await page.locator('#sheet').evaluate(e => e.scrollTop)).toBeGreaterThan(0);
    await comeBack(page, sky, 1810, {land: [notice(FLOOD)]});
    await says(page, [FLOOD, COAST]);
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect(Math.abs(await line() - at)).toBeLessThanOrEqual(1);
    await expect(parking).toBeFocused();
    await page.screenshot({path: info.outputPath('further-down.png')});

    // Opened times stay open under a changed name, with the keyboard on them.
    await row(page).focus();
    await page.keyboard.press('Enter');
    await expect(card(page).getByRole('heading', {name: 'During this trip'})).toBeVisible();
    await comeBack(page, sky, 3620, {land: [notice('Coastal Flood Warning')]});
    await says(page, ['Coastal Flood Warning', COAST]);
    await expect(card(page).locator('[data-notices]')).toContainText(/CAZ350\s*Coastal Flood Warning/);
    await expect(card(page).getByRole('heading', {name: 'During this trip'})).toBeVisible();
    await expect(row(page)).toBeFocused();
    // When that row ends, the keyboard stays in the card.
    await comeBack(page, sky, 5430, {land: []});
    await says(page, []);
    await expect(card(page).getByRole('button', {name: 'Close'})).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(card(page)).toHaveCount(0);
    await expect(pin(page, 'S')).toBeFocused();
  });

  test('a closed card stays closed, and an answer on its way opens or changes nothing else', async ({page}) => {
    const {scope, sky} = await serve(page);
    await page.goto(address(scope, EAST_BEACH));
    await opened(page, BEACH);
    // Closed while the forecast is on its way. The map takes it in; the beach does not return.
    const first = later(), asks = sky.asks;
    await comeBack(page, sky, 1810, {land: [notice(FLOOD)], hold: first.wait});
    await expect.poll(() => sky.asks).toBeGreaterThan(asks);
    await page.keyboard.press('Escape');
    first.open();
    await expect(header(page)).toContainText('Check marine notice');
    await expect(card(page)).toHaveCount(0);

    // The guest moved to the pier before the next answer. It gets its own card, with the change.
    await pin(page, 'S').click();
    await opened(page, BEACH);
    const second = later(), again = sky.asks;
    await comeBack(page, sky, 3620, {land: [notice(SURF)], hold: second.wait});
    await expect.poll(() => sky.asks).toBeGreaterThan(again);
    await card(page).getByRole('button', {name: 'Compare shore spots'}).click();
    await card(page).getByRole('button', {name: PIER}).click();
    await opened(page, PIER);
    second.open();
    await says(page, [SURF, COAST]);
    await expect(card(page)).not.toContainText('Cabrillo Pavilion');

    // Left for the trip's conditions. No sheet follows.
    const third = later(), more = sky.asks;
    await comeBack(page, sky, 5430, {land: [notice(FLOOD)], hold: third.wait});
    await expect.poll(() => sky.asks).toBeGreaterThan(more);
    await card(page).getByRole('button', {name: 'Shore conditions'}).click();
    third.open();
    await expect(page.getByRole('main')).toContainText(FLOOD);
    await expect(card(page)).toHaveCount(0);
    await expect(page).toHaveURL(/#seeDay:trip:Shore:2026-12-26:7:surfperch$/);
    // Back follows the address, which still names the beach, and reads the notices of now.
    await page.goBack();
    await opened(page, BEACH);
    await says(page, [FLOOD, COAST]);
  });

  test('the notice does not wait for the wave model, and old waves do not stay', async ({page, context}) => {
    const {scope, sky} = await serve(page);
    await page.goto(address(scope, '', {place: 'morro-bay'}));
    await pin(page, 'S').click();
    await opened(page, STRAND);
    await expect(card(page)).toContainText(WAVES);
    await context.setOffline(true);
    await says(page, [RECHECK]);
    await expect(card(page)).toContainText(UNKNOWN);
    await expect(card(page)).not.toContainText('ft waves');
    // Back after twenty minutes. The wave model is due too, and slow.
    const waves = later();
    Object.assign(sky, {at: NOW + 1200, land: [notice(FLOOD)], holdWaves: waves.wait});
    await page.clock.setFixedTime(new Date((NOW + 1201) * 1000));
    await context.setOffline(false);
    await says(page, [FLOOD, MORRO]);
    waves.open();
    await expect(card(page)).toContainText(WAVES);
    expect(await closings(page)).toBe(0);

    // Closed while the waves are on their way: they do not bring it back, or land on the next card.
    const slow = later();
    const asked = page.waitForRequest('**/nearshore.json');
    await comeBack(page, sky, 3100, {land: [notice(SURF)], holdWaves: slow.wait});
    await asked;
    await says(page, [SURF, MORRO]);
    await page.keyboard.press('Escape');
    await expect(card(page)).toHaveCount(0);
    const answered = page.waitForResponse('**/nearshore.json');
    slow.open();
    await (await answered).finished();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(card(page)).toHaveCount(0);
  });

  test('a card whose day has passed is not carried over to the next trip', async ({page}) => {
    const {scope, sky} = await serve(page);
    await page.goto(address(scope, EAST_BEACH));
    await opened(page, BEACH);
    await comeBack(page, sky, 36 * HOUR);
    await expect(card(page)).toHaveCount(0);
    await expect(header(page)).toContainText('Dec 27');
  });
});
