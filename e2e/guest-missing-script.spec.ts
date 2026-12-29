// AGE-5128 (AGE-10133): for about a minute after a release a place that still has the old one answers 404 for a script that
// is new. The page then used up its three reopenings in half a second, and a coastal page or the port list never tried again.
// Now it asks until the script is there and opens again once. A fault that lasts gets one reload in a tab, not a loop. The
// service worker is blocked here, so nothing on the phone can answer.
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
const TRIP = '?place=morro-bay&view=trip', LIST = '?view=places', SPOT = LIST + '#coast:p86';
const again = (page: Page) => page.getByRole('button', {name: 'Try again', exact: true});
const failed = (page: Page) => page.getByRole('heading', {level: 1, name: 'Coast unavailable', exact: true});
/** Answer 404 for `file`.js while `gone` says so. Counts the page's loads and the 404 answers. */
async function missing(page: Page, file: string, gone: (asked: number) => boolean) {
  const seen = {loads: 0, asked: 0};
  page.on('request', request => { if (request.isNavigationRequest()) seen.loads++; });
  await page.route(url => new RegExp(`/${file}\\.[0-9a-f]{16}\\.js$`).test(url.pathname), route =>
    gone(++seen.asked) ? route.fulfill({status: 404, headers: {'Cache-Control': 'no-store'}}) : route.fallback());
  return seen;
}
/** A script that is not there is an uncaught error by nature. Nothing else may go wrong. */
const onlyMissing = (errors: string[]) => { for (const e of errors.splice(0)) expect(e).toMatch(/module/); };
/** The page's own clock. Playwright's also empties the list of loaded files, which the starter reads. Keep the real one. */
async function ownClock(page: Page) {
  await page.addInitScript(() => { Object.assign(window, {files: performance.getEntriesByType.bind(performance)}); });
  await page.clock.install();
  await page.addInitScript(() => { performance.getEntriesByType = (window as unknown as {files: typeof performance.getEntriesByType}).files; });
}
/** Let `seconds` pass on the page's own clock, with time for its requests. */
async function pass(page: Page, seconds: number) {
  for (let i = 0; i < seconds; i += 5) {
    await page.clock.runFor(5000);
    await page.waitForTimeout(100);
  }
}

test.describe('guest app with a script that is missing for a moment', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  for (const [file, search, there] of [
    ['app', TRIP, '.decision'], ['connect', TRIP, '.decision'], ['picker', LIST, '#directory'], ['coast', SPOT, '#water-plan'],
  ] as const) test(`a missing ${file}.js: the page opens by itself after one reload`, async ({page, site, pageErrors}) => {
    const seen = await missing(page, file, asked => asked < 6);
    await page.goto(site.scope + search);
    await expect(again(page)).toBeVisible();
    await expect(page.locator(there)).toBeVisible({timeout: 20_000});
    expect(seen.loads).toBe(2);
    onlyMissing(pageErrors);
  });

  for (const [file, search, there] of [['connect', TRIP, '.decision'], ['picker', LIST, '#directory'], ['coast', SPOT, '#water-plan']] as const)
    test(`a missing ${file}.js: the page also opens by itself when the starter arrives last`, async ({page, site, pageErrors}) => {
      const seen = await missing(page, file, asked => asked < 6);
      let arrive = () => {};
      const late = new Promise<void>(done => { arrive = done; });
      await page.route('**/slow-start.*.js', async route => { if (seen.loads === 1) await late; await route.fallback(); });
      await page.goto(site.scope + search, {waitUntil: 'commit'});
      // The app's own screen is up, or marks the page for the starter, before the starter is there.
      await expect(again(page).or(page.locator('[data-reopen]')).first()).toBeAttached();
      expect(seen.loads).toBe(1);
      arrive();
      await expect(page.locator(there)).toBeVisible({timeout: 20_000});
      expect(seen.loads).toBe(2);
      onlyMissing(pageErrors);
    });

  for (const [file, search] of [['connect', TRIP], ['picker', LIST], ['coast', SPOT]] as const)
    test(`a ${file}.js that stays missing gets one reload, then the message stays`, async ({page, site, pageErrors}) => {
      await ownClock(page);
      const seen = await missing(page, file, () => true);
      await page.goto(site.scope + search);
      await expect(again(page)).toBeVisible();
      await pass(page, 25);
      expect(seen.loads, 'it still asks for the script').toBe(1);
      await pass(page, 45);
      expect(seen.loads).toBe(2);
      await expect(failed(page)).toBeVisible();
      await pass(page, 120);
      expect(seen.loads, 'no second reload').toBe(2);
      // The visitor's own try is one load. It does not start the reloads again.
      await again(page).click();
      await expect.poll(() => seen.loads).toBe(3);
      await expect(failed(page)).toBeVisible();
      await pass(page, 120);
      expect(seen.loads).toBe(3);
      onlyMissing(pageErrors);
    });

  test('without a connection it never reloads by itself', async ({page, site}) => {
    await ownClock(page);
    const seen = await missing(page, 'coast', () => true);
    await page.goto(site.scope + SPOT);
    await expect(failed(page)).toBeVisible();
    await page.context().setOffline(true);
    await pass(page, 120);
    expect(seen.loads).toBe(1);
    await expect(failed(page)).toBeVisible();
    await expect(again(page)).toBeVisible();
  });

  test('a visitor who went back to the list is left alone', async ({page, site}) => {
    await ownClock(page);
    let gone = true;
    const seen = await missing(page, 'coast', () => gone);
    await page.goto(site.scope + SPOT);
    await expect(failed(page)).toBeVisible();
    await page.evaluate(() => { location.hash = ''; });
    await expect(page.locator('#directory')).toBeVisible();
    gone = false;
    await pass(page, 60);
    expect(seen.loads).toBe(1);
    await expect(page.locator('#directory')).toBeVisible();
  });
});
