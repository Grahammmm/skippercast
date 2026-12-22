// AGE-5688 (duet #648, from #611): one file that is slow or lost must not take the rest of the guest app with it. The map
// says it is opening, weather and alerts stand without the fish guide, and the chart opens without its bottom survey but
// never without its closed areas. A phone with a connection is not called offline.
import type {Page, Route} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {serveGuest, sideScroll} from './guest-edition.ts';

const TRIP = '?place=morro-bay&view=trip', PORT = '?place=morro-bay&view=port', MAP = '?place=morro-bay&view=map';
const lost = (route: Route) => route.fulfill({status: 503, body: 'error'});
const SURVEY = '**/maps/morro-bay.habitat.json', CLOSED = '**/maps/morro-bay.closed.json', GUIDE = '**/data/guide.json';
const chart = (page: Page) => page.locator('#chart[data-tiles]');
/** Share of the chart's pixels that are the closed-area red wash: red well above green and blue. */
const red = (page: Page) => page.locator('#chart').evaluate((node: HTMLCanvasElement) => {
  const {data} = node.getContext('2d')!.getImageData(0, 0, node.width, node.height);
  let n = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i]! > data[i + 1]! + 60 && data[i]! > data[i + 2]! + 40) n++;
  return n;
});

test.describe('guest app with one file slow or lost', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  test('the map says it is opening, then that the link is slow, until the chart is drawn', async ({page}) => {
    const scope = await serveGuest(page);
    let release = () => {};
    const held = new Promise<void>(done => { release = done; });
    await page.route('**/maps/morro-bay.webp', async route => { await held; await route.fallback(); });
    await page.goto(scope + MAP);
    const note = page.locator('.map-opening');
    await expect(note).toBeVisible();
    await expect(note).toHaveText('Opening map…');
    await expect(note).toHaveText('Slow connection. Still trying…', {timeout: 12_000});
    release();
    await expect(chart(page)).toBeVisible();
    await expect(note).toBeHidden();
  });

  for (const [name, view] of [['trip', TRIP], ['port', PORT]] as const)
    test(`a lost fish guide leaves the forecast and the alert on the ${name} page, and says what is missing`, async ({page}) => {
      const scope = await serveGuest(page, {warning: 'Gale Warning'});
      await page.route(GUIDE, lost);
      await page.goto(scope + view);
      const main = page.getByRole('main');
      await expect(main).toContainText('Fish guide didn’t load. Rules, access and catch notes are missing.', {timeout: 20_000});
      await expect(main).toContainText('Gale Warning');
      await expect(main).toContainText('Tide turns');
      await expect(page.getByText('Coast unavailable')).toHaveCount(0);
      // A missing guide must not read as a checked "none here".
      await expect(main).not.toContainText('No verified');
      expect(await sideScroll(page)).toBe(false);
      await page.unroute(GUIDE);
      await main.locator('[data-no-guide]').getByRole('button', {name: 'Retry'}).click();
      await expect(page.locator('.decision, .port-lead').first()).toBeVisible();
      await expect(page.locator('[data-no-guide]')).toHaveCount(0);
    });

  test('without the fish guide a sand fish is still mapped on sand, with the same spots', async ({page}) => {
    const scope = await serveGuest(page), sand = `${MAP}#seeDay:map:Boat:2026-12-18:7:halibut`;
    const spots = page.locator('#spots button');
    // Pins under the taller sheet are not drawn, so compare the whole list, with its scores.
    const shown = async () => {
      const legend = await page.locator('#legend').innerHTML();
      await page.getByRole('button', {name: 'Find a spot'}).click();
      await expect(page.locator('dialog[open]')).toContainText('/10');
      return [legend, await page.locator('dialog[open]').innerText()];
    };
    await page.goto(scope + sand);
    await expect(chart(page)).toBeVisible();
    await expect(spots.first()).toBeAttached();
    const before = await shown();
    await page.route(GUIDE, lost);
    await page.goto('about:blank');
    await page.goto(scope + sand);
    await expect(page.locator('[data-no-guide]')).toBeVisible({timeout: 20_000});
    await expect(chart(page)).toBeVisible();
    await expect(spots.first()).toBeAttached();
    expect(await shown()).toEqual(before);
  });

  test('with neither the guide nor a forecast there is nothing to show, and the page says so', async ({page}) => {
    const scope = await serveGuest(page);
    await page.route('**/data/**', route => /places\.json/.test(route.request().url()) ? route.fallback() : lost(route));
    await page.goto(scope + TRIP);
    await expect(page.getByRole('heading', {name: 'Coast unavailable'})).toBeVisible({timeout: 20_000});
  });

  test('a lost bottom survey leaves the chart with its closed areas, and offers no spots', async ({page}) => {
    const scope = await serveGuest(page);
    await page.goto(scope + MAP);
    await expect(chart(page)).toBeVisible();
    await expect.poll(() => red(page)).toBeGreaterThan(200);
    await page.route(SURVEY, lost);
    await page.reload();
    await expect(chart(page)).toBeVisible();
    await expect(page.locator('#legend')).toContainText('Bottom survey didn’t load. Closed areas are shown.');
    await expect.poll(() => red(page), 'closed areas stay red').toBeGreaterThan(200);
    await expect(page.locator('#spots button')).toHaveCount(0);
    await page.unroute(SURVEY);
    await page.getByRole('button', {name: 'Try again', exact: true}).click();
    await expect(page.locator('#spots button').first()).toBeAttached();
    await expect(page.locator('#legend')).not.toContainText('didn’t load');
  });

  test('without its closed areas the chart stays shut', async ({page}) => {
    const scope = await serveGuest(page);
    await page.route(SURVEY, lost);
    await page.route(CLOSED, lost);
    await page.goto(scope + MAP);
    await expect(page.locator('#legend')).toContainText('Map unavailable');
    await expect(chart(page)).toHaveCount(0);
    await expect(page.locator('.map-opening')).toHaveCount(0);
  });

  test('a lost forecast on a connected phone is not called offline; a lost link is', async ({page, context}) => {
    const scope = await serveGuest(page);
    await page.route('**/data/morro-bay.json', lost);
    await page.route('**/data/backup/**', lost);
    await page.goto(scope + TRIP);
    const pill = page.locator('.tools .offline');
    await expect(pill).toHaveText('No forecast');
    await expect(page.getByRole('main')).toContainText('Forecast update failed.');
    await context.setOffline(true);
    await expect(pill).toHaveText('Offline');
    await expect(page.getByRole('main')).toContainText('No saved forecast here.');
  });
});
