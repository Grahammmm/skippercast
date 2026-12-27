// AGE-5688 (J311): the picture of a shared beach named a Coastal Flood Advisory, and the beach card that its link opens did
// not. A friend now reads every notice for those hours on the card of the beach or pier, and one tap opens their times
// there. On the built edition with invented bulletins and no network. Santa Barbara's region is read in several land zones.
import type {BrowserContext, Page} from '@playwright/test';
import {test, expect, checkA11y} from './fixtures.ts';
import {guestEdition, serveGuest, sharedGuestURL, sideScroll} from './guest-edition.ts';

const SIZES: Record<string, {width: number; height: number}> = {phone: {width: 390, height: 844}, laptop: {width: 1440, height: 900}};
/** The shared trip: Sat Dec 26, 7 to 10 am PT. The page's clock starts the evening before, at 6 pm. */
const SEVEN = Date.parse('2026-12-26T15:00:00Z') / 1000, HOUR = 3600, NOW = SEVEN - 13 * HOUR;
const COAST = 'Santa Barbara County Southeastern Coast', VENTURA = 'Ventura County Beaches';
/** Two zones share one name, as some NWS zones do. */
const ZONES = {CAZ349: COAST, CAZ350: COAST, CAZ354: VENTURA};
const FLOOD = 'Coastal Flood Advisory', SURF = 'High Surf Warning', UNREAD = 'Coastal flood and surf alerts were not checked. See weather.gov before going to the shore.';
const BEACH = 'S · East Beach', PIER = 'P · Stearns Wharf', DATE = 'Surfperch · Dec 26 · 7 am – 10 am PT';
const SPOT = '~s1-S-171698-5881-x';

interface Notice {name: string; from: number; until: number; expires: number}
interface Week {land?: Partial<Record<keyof typeof ZONES, Notice[]>>; sea?: Notice[]; checked?: number | null; seaChecked?: number | null}
const notice = (name: string, times: Partial<Notice> = {}): Notice => ({name, from: SEVEN - 2 * HOUR, until: SEVEN + 5 * HOUR, expires: SEVEN + 5 * HOUR, ...times});

/** Serve Santa Barbara's region with these notices and every other region with none. Change `week` and load again for a later check. */
async function serve(page: Page, week: Week): Promise<string> {
  await page.context().route('**/*', route => route.abort('blockedbyclient')); // the page's own routes below answer first
  const scope = await serveGuest(page), {directory} = await guestEdition();
  await page.clock.setFixedTime(new Date(NOW * 1000));
  await page.route('**/feeds/**', route => route.fulfill({status: 404}));
  await page.route('**' + scope + 'data/*.json', route => {
    const region = new URL(route.request().url()).pathname.match(/([a-z-]+)\.json$/)![1]!, area = directory.areas.find(a => a.region === region);
    if (!area) return route.fallback();
    const here = region === 'santa-barbara-channel', {land = {}, sea = [], checked = NOW, seaChecked = NOW} = here ? week : {};
    const point = {windAt: NOW, seaAt: NOW, hours: Array.from({length: 120}, (_, i) => [NOW + i * HOUR, 4, 6, 90, 2, 10, 2, 9, 15000])};
    return route.fulfill({json: {id: region, saved: NOW, buoys: [], tides: {}, points: Object.fromEntries([area, ...directory.ports.filter(p => p.region === region)].map(p => [p.point, point])),
      zones: area.zones.map((zone, i) => ({zone, checked: seaChecked, events: i ? [] : sea})),
      shore: here ? Object.entries(ZONES).map(([zone, name]) => ({zone, name, checked, events: land[zone as keyof typeof ZONES] ?? []})) : [{zone: 'CAZ340', name: 'Beaches', checked: NOW, events: []}]}});
  });
  await page.addInitScript(() => {
    Object.assign(window, {copied: ''});
    Object.defineProperty(navigator, 'share', {value: undefined});
    Object.defineProperty(navigator, 'clipboard', {value: {writeText: async (text: string) => { Object.assign(window, {copied: text}); }}});
  });
  return scope;
}
const address = (scope: string, {place = 'santa-barbara', day = '2026-12-26', slot = 7, lang = 'en', spot = SPOT} = {}) =>
  `${scope}?place=${place}&view=map&layer=species&lang=${lang}#seeDay:map:Shore:${day}:${slot}:surfperch${spot}`;
const card = (page: Page) => page.locator('#sheet[open]');
const row = (page: Page) => card(page).locator('[data-notices] > summary');
/** What the row says, one line for each part. */
const lines = (page: Page) => row(page).locator('strong,small').allInnerTexts();
const opened = (page: Page, title: string) => expect(card(page).getByRole('heading', {level: 2, name: title})).toBeVisible();
async function arrive(page: Page, link: string, title = BEACH) {
  await page.goto(link);
  await opened(page, title);
}
/** Open a pin, check that both pictures name `says`, and return the link that its Copy button gives. */
async function shareSpot(page: Page, pin: string, says: string): Promise<string> {
  await page.locator('#spots .spot-pin', {hasText: pin}).click();
  await card(page).locator('[data-do="shareSpot"]').click();
  await card(page).locator('[data-picture] summary').click();
  for (const height of [1350, 1920]) {
    await card(page).locator(`[data-height="${height}"]`).click();
    await expect(card(page).locator(`canvas[role=img][height="${height}"]`)).toHaveAttribute('aria-label', new RegExp(says));
  }
  await card(page).getByRole('button', {name: 'Copy link'}).click();
  const link = await page.evaluate(() => (window as unknown as {copied: string}).copied);
  await card(page).getByRole('button', {name: 'Close'}).click();
  return link;
}

test.describe('arriving at a shared beach or pier', () => {
  let friends: BrowserContext[] = [];
  test.beforeEach(async ({page}, info) => {
    const size = SIZES[info.project.name];
    test.skip(!size, 'Phone and desktop widths only');
    await page.setViewportSize(size);
  });
  test.afterEach(async () => { await Promise.all(friends.map(context => context.close())); friends = []; });

  test('a friend reads the notice of the picture on the card its link opens, for the beach and for the pier', async ({page, browser}, info) => {
    const scope = await serve(page, {land: {CAZ349: [notice(FLOOD)]}});
    for (const [pin, title, keeps] of [['S', BEACH, ['Sandy surf zone for Surfperch', 'Local breakers unknown. Check surf before approaching the water.', 'Try the paid spaces near the Cabrillo Pavilion']],
      ['P', PIER, ['Pier access · check fishing rules', 'which sections of the pier are open', 'Check wharf parking signs and time limits.']]] as const) {
      // Opening one pin moves the chart away from the other.
      await page.goto('about:blank');
      await page.goto(address(scope, {spot: ''}));
      const link = await shareSpot(page, pin, FLOOD);
      // The friend has nothing saved. The forecast is the friend's own, read on opening.
      const context = await browser.newContext({viewport: SIZES[info.project.name]!, serviceWorkers: 'block', timezoneId: 'America/Los_Angeles', locale: 'en-US'}), friend = await context.newPage();
      friends.push(context);
      await serve(friend, {land: {CAZ349: [notice(FLOOD)]}});
      await arrive(friend, await sharedGuestURL(new URL(link)), title);
      await friend.screenshot({path: info.outputPath(`friend-${pin}.png`)});
      expect(await lines(friend)).toEqual([FLOOD, COAST]);
      await expect(row(friend)).toBeInViewport({ratio: 1});
      expect(await row(friend).evaluate(e => e.scrollWidth <= e.clientWidth + 1)).toBe(true);
      for (const text of [DATE, ...keeps, 'Marker is approximate. Step-free access and spaces are unconfirmed.']) await expect(card(friend)).toContainText(text);
      await expect(card(friend).getByRole('link', {name: 'Parking reference'})).toBeVisible();
      await expect(card(friend)).not.toContainText(/dive|safe|all clear/i);
      expect(await sideScroll(friend)).toBe(false);
      await checkA11y(friend, 'guest-shore-notice', info.project.name, '#sheet');

      // A keyboard opens the hours under the name and closes them. The spot, the map and the address stay.
      const here = friend.url(), focus = await friend.locator('#chart').getAttribute('data-focus'), times = card(friend).locator('[data-notices]');
      await row(friend).focus();
      await friend.keyboard.press('Enter');
      await expect(times.getByRole('heading', {name: 'During this trip'})).toBeVisible();
      await expect(times).toContainText(/CAZ349\s*Coastal Flood Advisory\s*Listed event from Dec 26 at 5:00 am PT\s*to Dec 26 at 12:00 pm PT/);
      await friend.keyboard.press('Enter');
      await expect(times.getByText('During this trip')).toBeHidden();
      await expect(row(friend)).toBeFocused();
      await opened(friend, title);
      expect([friend.url(), await friend.locator('#chart').getAttribute('data-focus')]).toEqual([here, focus]);

      // The same trip follows to its conditions.
      await card(friend).getByRole('button', {name: 'Shore conditions'}).click();
      await expect(friend.getByRole('main')).toContainText(FLOOD);
      await expect(friend).toHaveURL(/#seeDay:trip:Shore:2026-12-26:7:surfperch$/);
    }
  });

  test('simultaneous notices are named once each, worst first, with every zone and any change during the trip', async ({page}, info) => {
    const scope = await serve(page, {sea: [notice('Small Craft Advisory')], land: {CAZ349: [notice(FLOOD), notice(SURF, {from: SEVEN + HOUR})],
      CAZ350: [notice(FLOOD), notice(SURF, {from: SEVEN + 2 * HOUR})], CAZ354: [notice(FLOOD, {until: SEVEN + HOUR}), notice('Beach Hazards Statement')]}});
    await arrive(page, address(scope));
    await page.screenshot({path: info.outputPath('several.png')});
    expect(await lines(page)).toEqual([SURF, `${COAST} from 8:00 am · ${COAST} from 9:00 am`, 'Small Craft Advisory', 'Marine waters',
      FLOOD, `${COAST} · ${VENTURA} until 8:00 am`, 'Beach Hazards Statement', VENTURA]);
    await expect(row(page)).toBeInViewport({ratio: 1});
    await expect(card(page).getByRole('heading', {name: 'Sandy surf zone for Surfperch'})).toBeInViewport({ratio: 1});
    expect(await sideScroll(page)).toBe(false);
    await row(page).click();
    // The two zones of one name keep their own codes and hours.
    for (const zone of ['CAZ349', 'CAZ350']) await expect(card(page).locator('[data-notices]')).toContainText(`${zone} · ${COAST} · Checked`);
    await page.screenshot({path: info.outputPath('times.png')});
    expect(await sideScroll(page)).toBe(false);
  });

  test('a notice stays with its own hours, day and place', async ({page}) => {
    const scope = await serve(page, {land: {CAZ349: [notice(FLOOD, {until: SEVEN + 3 * HOUR})]}});
    await arrive(page, address(scope));
    expect(await lines(page)).toEqual([FLOOD, COAST]);
    // The notice ends as the next window starts. The same tab then opens the next day and another region.
    for (const [choice, title] of [[{slot: 10}, BEACH], [{day: '2026-12-27'}, BEACH]] as const) {
      await page.goto('about:blank');
      await arrive(page, address(scope, choice), title);
      await expect(row(page)).toHaveCount(0);
      await expect(card(page)).not.toContainText(FLOOD);
    }
    // The pin appears while Morro Bay is still loading its survey. Finish this read before navigating away.
    const survey = page.waitForResponse('**/depth/morro-bay-fine.json');
    await page.goto(address(scope, {place: 'morro-bay', spot: ''}));
    await page.locator('#spots .spot-pin', {hasText: 'S'}).click();
    await expect(card(page).getByRole('heading', {level: 2})).toContainText('S · ');
    await expect(row(page)).toHaveCount(0);
    expect(await (await survey).finished()).toBeNull();
    await page.goto(address(scope));
    await opened(page, BEACH);
    expect(await lines(page)).toEqual([FLOOD, COAST]);
  });

  test('the link opens the bulletins of today, not those of the day it was sent', async ({page}) => {
    const week: Week = {land: {CAZ349: [notice(FLOOD)]}}, scope = await serve(page, week);
    await page.goto(address(scope, {spot: ''}));
    const link = await sharedGuestURL(new URL(await shareSpot(page, 'S', FLOOD)));
    week.land = {CAZ349: [notice('Coastal Flood Warning', {until: SEVEN + 2 * HOUR})]};
    await page.goto('about:blank');
    await arrive(page, link);
    expect(await lines(page)).toEqual(['Coastal Flood Warning', COAST + ' until 9:00 am']);
    week.land = {};
    await page.goto('about:blank');
    await arrive(page, link);
    await expect(row(page)).toHaveCount(0);
  });

  test('a known notice stays when its check is unavailable, and an unread coast is never quiet', async ({page}, info) => {
    const week: Week = {land: {CAZ349: [notice(FLOOD, {from: SEVEN + HOUR})]}, checked: null}, scope = await serve(page, week);
    await arrive(page, address(scope));
    await page.screenshot({path: info.outputPath('recheck.png')});
    // An old bulletin gives no hours to go by.
    expect(await lines(page)).toEqual([FLOOD, COAST + ' (Recheck)', UNREAD]);
    for (const [next, says] of [[{land: {}, checked: null}, UNREAD], [{land: {}, checked: NOW, seaChecked: null}, 'Recheck marine bulletins']] as const) {
      Object.assign(week, next);
      await page.goto('about:blank');
      await arrive(page, address(scope));
      expect(await lines(page)).toEqual([says]);
      await page.screenshot({path: info.outputPath(next.seaChecked === null ? 'unread-sea.png' : 'unread-coast.png')});
      await row(page).click();
      await expect(card(page).locator('[data-notices]')).toContainText('Marine bulletins need a fresh check.');
      await expect(card(page).locator('[data-notices]')).not.toContainText('No listed alert overlaps this window.');
    }
  });

  test('without a signal the card keeps the notice and asks for a recheck', async ({page, context}) => {
    const scope = await serve(page, {land: {CAZ349: [notice(FLOOD)]}});
    await arrive(page, address(scope));
    await card(page).getByRole('button', {name: 'Close'}).click();
    await context.setOffline(true);
    await page.locator('#spots .spot-pin', {hasText: 'S'}).click();
    await opened(page, BEACH);
    expect(await lines(page)).toEqual([FLOOD, COAST, 'Recheck marine bulletins']);
  });

  test('a quiet trip has the card it had, with no all-clear', async ({page}, info) => {
    const scope = await serve(page, {});
    await arrive(page, address(scope));
    await expect(row(page)).toHaveCount(0);
    await expect(card(page)).not.toContainText(/alert|bulletin|notice|safe/i);
    await expect(card(page)).toContainText('Local breakers unknown. Check surf before approaching the water.');
    await page.screenshot({path: info.outputPath('quiet.png')});
  });

  test('in Spanish the notice and its hours are translated and the zone keeps its name', async ({page}) => {
    const scope = await serve(page, {land: {CAZ349: [notice(FLOOD, {from: SEVEN + HOUR})]}});
    await arrive(page, address(scope, {lang: 'es'}));
    expect(await lines(page)).toEqual(['Advertencia de inundación costera', COAST + ' desde las 08:00']);
    await expect(row(page).locator('[lang="en"]')).toHaveText(COAST);
    expect(await sideScroll(page)).toBe(false);
  });
});
