// AGE-5128 (AGE-10133 C-0-12): "Drop a pin" on the launch page with a lost chart picture put the visitor back on the list, at
// the address of the map, with a line that was gone after three seconds. A picture that is lost once is now asked for again.
// If it stays lost, or a script of a coastal page does, the page says so until the visitor tries again or goes back to the
// list. The service worker is blocked here, so nothing on the phone can answer.
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, sideScroll, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
const PICTURE = /\/maps\/[a-z-]+\.webp$/, picture = (url: URL) => PICTURE.test(url.pathname), SLOW = 'The connection is too slow or keeps dropping. Try again in a moment.';
const chart = (page: Page) => page.locator('#drop-pin');
const heading = (page: Page, name: string) => page.getByRole('heading', {level: 1, name, exact: true});
const again = (page: Page) => page.getByRole('button', {name: 'Try again', exact: true});

test.describe('guest coastal pages with a lost file', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  test('Drop a pin opens the chart when its picture is lost once', async ({page}) => {
    // Lost in the browser: it asks again by itself when a server drops a kept connection.
    let asked = 0;
    await page.route(picture, route => asked++ ? route.fallback() : route.abort());
    await page.goto('/');
    await page.getByRole('link', {name: 'Drop a pin'}).click();
    await expect(chart(page)).toBeVisible();
    expect(asked).toBe(2);
  });

  test('Drop a pin with a picture that stays lost says so, tries again and leads back to the list', async ({page}) => {
    let asked = 0;
    await page.route(picture, route => { asked++; return route.abort(); });
    await page.goto('/');
    await page.getByRole('link', {name: 'Drop a pin'}).click();
    await expect(heading(page, 'Map unavailable')).toBeVisible();
    // The old line was gone after 3.3 seconds.
    await page.waitForTimeout(3600);
    await expect(page.getByRole('main')).toContainText(SLOW);
    await expect(page).toHaveURL(/#coast:map:morro-bay$/);
    expect(await sideScroll(page)).toBe(false);
    for (const way of [again(page), page.getByRole('link', {name: 'All places'})]) {
      const box = await way.boundingBox();
      expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
    }
    expect(asked, 'the picture is asked for twice').toBe(2);
    await again(page).click();
    await expect.poll(() => asked).toBe(4);
    await expect(heading(page, 'Map unavailable')).toBeVisible();
    await page.getByRole('link', {name: 'All places'}).click();
    await expect(heading(page, 'Plan a fishing trip')).toBeVisible();
    await page.goBack();
    await expect(heading(page, 'Map unavailable')).toBeVisible();
    await page.unroute(picture);
    await again(page).click();
    await expect(chart(page)).toBeVisible();
    await expect(page).toHaveURL(/#coast:map:morro-bay$/);
  });

  for (const [file, hash, name, there] of [
    ['coast-map', '#coast:map:morro-bay', 'Map unavailable', '#drop-pin'],
    ['coast', '#coast:p86', 'Coast unavailable', '#water-plan'],
  ] as const) test(`a lost ${file}.js says so, and Try again opens the page`, async ({page, site}) => {
    site.lose = address => new RegExp(`/${file}\\.[0-9a-f]+\\.js$`).test(address);
    await page.goto(site.scope + '?view=places');
    await expect(heading(page, 'Plan a fishing trip')).toBeVisible();
    await page.evaluate(to => { location.hash = to; }, hash);
    await expect(heading(page, name)).toBeVisible();
    await expect(page.getByRole('main')).toContainText(SLOW);
    site.lose = null;
    await again(page).click();
    await expect(page.locator(there)).toBeVisible();
  });

  test('without a connection it asks to reconnect', async ({page, site}) => {
    await page.goto(site.scope + '?view=places');
    await expect(heading(page, 'Plan a fishing trip')).toBeVisible();
    await page.context().setOffline(true);
    await page.getByRole('link', {name: 'Drop a pin'}).click();
    await expect(heading(page, 'Map unavailable')).toBeVisible();
    await expect(page.getByRole('main')).toContainText('Reconnect to open this stretch of coast.');
    await page.context().setOffline(false);
    await again(page).click();
    await expect(chart(page)).toBeVisible();
  });

  test('an address with no such place opens the list and does not blame the connection', async ({page, site}) => {
    for (const hash of ['#coast:map:nowhere', '#coast:map:morro-bay:nowhere', '#coast:map:', '#coast:nowhere']) {
      await page.goto('about:blank');
      await page.goto(site.scope + '?view=places' + hash);
      await expect(page.locator('#status'), hash).toHaveText('Trip link unavailable. Choose a place.');
      await expect(heading(page, 'Plan a fishing trip'), hash).toBeVisible();
      await expect(again(page), hash).toHaveCount(0);
    }
  });

  test.describe('in Spanish', () => {
    test.use({locale: 'es-MX'});
    test('the page and its way back are in Spanish', async ({page, site}) => {
      site.lose = address => PICTURE.test(address);
      await page.goto('/');
      await page.locator('[data-pick-coast]').click();
      await expect(heading(page, 'Mapa no disponible')).toBeVisible();
      await expect(page.getByRole('main')).toContainText('La conexión es muy lenta o se corta.');
      await page.getByRole('main').getByRole('link').click();
      await expect(heading(page, 'Planea una salida de pesca')).toBeVisible();
    });
  });
});
