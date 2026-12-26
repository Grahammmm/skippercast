// AGE-5688 (J325): Trip draws a dive or shore trip once before the module that rates that style arrives. "Since your last look"
// took the fishing score of that first draw as the guest's last look, so it reported changes nobody had seen and hid real ones.
// Only a score for the chosen style counts now. On the built edition on a loopback site with an invented forecast and a fixed clock.
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, sideScroll, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});

/** Wed Dec 23, 2026, 10 am PT. The trip is Sun Dec 27, 10 am to 1 pm. */
const NOW = Date.parse('2026-12-23T18:00:00Z') / 1000, HOUR = 3600, DAY = '2026-12-27', TEN = NOW + 4 * 24 * HOUR;
const STYLES = {Spearfishing: ['kelp-bass', 'Dive comfort'], Shore: ['surfperch', 'Shore comfort'], Charter: ['reef-fish', 'Ride comfort'], Boat: ['reef-fish', 'Comfort']} as const;
type Style = keyof typeof STYLES;
const RATER = /\/conditions\.[a-f0-9]{16}\.js$/, CALM = [4, 6, 2] as const, BREEZY = [10, 12, 5.5] as const, WINDY = [22, 31, 7] as const;

/** One saved forecast: when it was saved, and its wind, gust and seas. */
interface Sky {at: number; weather: readonly [number, number, number]}
function serve(site: GuestOrigin, style: Style): Sky {
  const first = style === 'Spearfishing' ? BREEZY : CALM, sky: Sky = {at: NOW - 120, weather: first};
  site.forecast = pack => {
    const [wind, gust, sea] = sky.weather, run = sky.weather === first ? NOW - HOUR / 2 : sky.at - 45;
    const point = {windAt: run, seaAt: run, second: {windAt: run, seaAt: run, missing: []},
      hours: Array.from({length: 150}, (_, i) => [NOW + i * HOUR, wind, gust, 90, sea, 10, 2, 9, 15000]),
      ...style !== 'Shore' && {coast: Array.from({length: 150}, (_, i) => [NOW + i * HOUR, wind, gust, 0])}}; // no rain forecast for Shore
    return {...pack, saved: sky.at, points: Object.fromEntries(Object.keys(pack.points).map(key => [key, point])), zones: pack.zones.map((zone: object) => ({...zone, checked: sky.at})),
      tides: {checked: NOW - HOUR / 2, turns: [[TEN - 5400, 'L', .7], [TEN + 16200, 'H', 4.4], [TEN + 37800, 'L', .3]]}};
  };
  return sky;
}
/** Keep back the module that rates every style but Boat, until `open`. */
function holdRater(site: GuestOrigin) {
  let open = () => {}, asks = 0;
  const wait = new Promise<void>(done => { open = done; });
  site.hold = address => RATER.test(address) ? (asks++, wait) : undefined;
  return {open: () => { site.hold = null; open(); }, asked: () => expect.poll(() => asks).toBeGreaterThan(0)};
}

const scores = (page: Page) => page.locator('.decision .scores'), note = (page: Page) => page.locator('.since-look');
const address = (site: GuestOrigin, style: Style, place = 'san-diego') => `${site.scope}?place=${place}&lang=en#seeDay:trip:${style}:${DAY}:10:${STYLES[style][0]}`;
const at = (page: Page, seconds: number) => page.clock.setFixedTime(new Date((NOW + seconds) * 1000));
const fishing = async (page: Page) => Number((await scores(page).innerText()).match(/Fishing outlook\s+([\d.]+)\s*\/\s*10/)![1]);
/** When this invented guest last looked and the score then, once every look already under way is done. */
const look = (page: Page) => page.evaluate(async () => {
  const key = 'rebuild-a-look-v1', frame = () => new Promise(done => requestAnimationFrame(done));
  for (let n = 0; n < 3; n++) {
    await frame();
    await crypto.subtle.digest('SHA-256', new Uint8Array(256));
    await navigator.locks.request(key, () => {});
  }
  const {at, score} = JSON.parse(localStorage.getItem(key) ?? '{}');
  return at ? {at, score} : null;
});
/** The score for the chosen style is on the screen, and it is the one kept as the last look. */
async function settled(page: Page, style: Style): Promise<number> {
  await expect(scores(page)).toContainText(STYLES[style][1]);
  const shown = await fishing(page);
  await expect.poll(async () => (await look(page))?.score).toBe(shown);
  expect(await sideScroll(page)).toBe(false);
  return shown;
}
/** The signal goes and comes back with a newer forecast. */
async function recheck(page: Page, sky: Sky, seconds: number, weather: Sky['weather'] = sky.weather): Promise<void> {
  Object.assign(sky, {at: NOW + seconds - 1, weather});
  await at(page, seconds);
  await page.context().setOffline(true);
  await expect(note(page)).toContainText('Offline. Check again when connected.');
  await page.context().setOffline(false);
  await expect(note(page)).toContainText('Newer forecast file.');
}
const change = (from: number, to: number) => `Fishing outlook changed from ${from} to ${to}/10.`;

test.describe('since your last look', () => {
  test.beforeEach(({}, info) => { test.skip(!/^(phone|laptop|webkit)$/.test(info.project.name), 'Phone and desktop widths only'); });

  for (const style of ['Spearfishing', 'Shore', 'Charter'] as const) {
    test(`${style}: a draw before its rating is no look, and the same weather is no change`, async ({page, site}) => {
      const sky = serve(site, style), rater = holdRater(site);
      await at(page, 0);
      await page.goto(address(site, style));
      await expect(scores(page)).toBeVisible();
      await rater.asked();
      expect.soft(await look(page)).toBeNull();
      await expect(note(page)).toBeHidden();
      const early = await fishing(page);
      rater.open();
      const first = await settled(page, style);
      if (style !== 'Charter') expect(first, 'the first draw had another score').not.toBe(early);
      await expect(note(page)).toBeHidden();
      await recheck(page, sky, 93);
      expect(await settled(page, style)).toBe(first);
      await expect(note(page)).not.toContainText('Fishing outlook changed');
    });
  }

  for (const style of ['Spearfishing', 'Shore', 'Boat'] as const) {
    test(`${style}: more wind after the first look is named, from the score the guest saw`, async ({page, site}) => {
      const sky = serve(site, style), rater = holdRater(site);
      await at(page, 0);
      await page.goto(address(site, style));
      await expect(scores(page)).toBeVisible();
      if (style !== 'Boat') await rater.asked();
      await look(page);
      rater.open();
      const first = await settled(page, style);
      await recheck(page, sky, 93, WINDY);
      const next = await settled(page, style);
      expect(next).toBeLessThan(first);
      await expect(note(page)).toContainText('Wind or sea times changed.');
      await expect(note(page)).toContainText(change(first, next));
    });
  }

  test('a reload that is left before its rating keeps the last look for the next one', async ({page, site}) => {
    const sky = serve(site, 'Spearfishing');
    await at(page, 0);
    await page.goto(address(site, 'Spearfishing'));
    const first = await settled(page, 'Spearfishing'), kept = await look(page);
    Object.assign(sky, {at: NOW + 119, weather: WINDY});
    await at(page, 120);
    for (const last of [false, true]) {
      const rater = holdRater(site);
      await page.reload();
      await expect(scores(page)).toBeVisible();
      await rater.asked();
      expect.soft(await look(page)).toEqual(kept);
      await expect(note(page)).toBeHidden();
      if (last) rater.open();
    }
    const next = await settled(page, 'Spearfishing');
    expect(next).toBeLessThan(first);
    await expect(note(page)).toContainText(change(first, next));
  });

  test('a rating that never arrives leaves the trip open and the last look alone', async ({page, site}) => {
    const sky = serve(site, 'Shore');
    await at(page, 0);
    await page.goto(address(site, 'Shore'));
    const first = await settled(page, 'Shore'), kept = await look(page);
    Object.assign(sky, {at: NOW + 119, weather: WINDY});
    await at(page, 120);
    let lost = 0;
    site.lose = path => RATER.test(path) && ++lost > 0;
    await page.reload();
    await expect(scores(page)).toBeVisible();
    await expect.poll(() => lost).toBeGreaterThan(0);
    expect.soft(await look(page)).toEqual(kept);
    await expect(note(page)).toBeHidden();
    await expect(page.locator('.chips')).toContainText('Shore');
    site.lose = null;
    await page.reload();
    const next = await settled(page, 'Shore');
    await expect(note(page)).toContainText(change(first, next));
  });

  test('a score still waiting for the nearshore waves is no look either', async ({page, site}) => {
    const sky = serve(site, 'Shore'), iso = (t: number) => new Date(t * 1000).toISOString(), issuedAt = iso(NOW - 60);
    let open = () => {}, asks = 0;
    const wait = new Promise<void>(done => { open = done; });
    await page.route('**/feeds/conditions/regions/morro-bay/nearshore.json', async route => {
      asks++;
      await wait;
      await route.fulfill({json: {schema_version: 1, region_id: 'morro-bay', source_id: 'cdip-mop', generated_at: issuedAt, sources: [{id: 'cdip-SL345', kind: 'forecast', outcome: 'ok', issuedAt}],
        nearshore: [{id: 'SL345', sourceId: 'cdip-SL345', name: 'Morro Rock', lat: 35.36503, lon: -120.87659, issuedAt, fetchedAt: issuedAt,
          hours: Array.from({length: 40}, (_, i) => ({at: iso(NOW + i * 3 * HOUR), waveFt: 1, periodS: 8, qualityFlag: 1, secondaryFlag: 0}))}]}});
    });
    await at(page, 0);
    await page.goto(address(site, 'Shore', 'morro-bay'));
    await expect(page.locator('[data-style="Shore"]')).toContainText('Checking the nearshore wave model…');
    await expect.poll(() => asks).toBe(1);
    const early = await fishing(page);
    expect.soft(await look(page)).toBeNull();
    open();
    await expect(page.locator('[data-style="Shore"]')).toContainText('Morro Rock waves up to 8 s');
    const first = await settled(page, 'Shore');
    expect(first).not.toBe(early);
    await recheck(page, sky, 93);
    expect(await settled(page, 'Shore')).toBe(first);
    await expect(note(page)).not.toContainText('Fishing outlook changed');
  });
});
