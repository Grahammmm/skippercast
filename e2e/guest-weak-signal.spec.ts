// AGE-5128: a weak signal loses single files. The guest app asks again, reopens only when the file is there, and a map
// that cannot open says so with a way back. The site's front door writes each page, so its early scripts and script
// policy are the real ones.
import type {Page} from '@playwright/test';
import {test, expect} from './fixtures.ts';
import {guestEdition, serveBoatRouting, serveGuest} from './guest-edition.ts';

const active = async (id: string): Promise<string> => (await guestEdition()).staticFiles.findLast(f => new RegExp(`^${id}\\.[0-9a-f]{16}\\.js$`).test(f))!;
/** Open the guest app at `search` and drop `id`.js while `lost` says so. Counts the page's loads, and the drops before each. */
async function weak(page: Page, search: string, id: string, lost: (drops: number) => boolean, slowStarter = false) {
  const seen = {loads: [] as number[], drops: 0}, scope = await serveGuest(page);
  const {frontDoor} = await import(new URL('../dist/server/worker/front-door.mjs', import.meta.url).href);
  const site = frontDoor({fetch() { throw Error('The guest page fell through to the older app'); }}, await guestEdition(), 'candidate');
  await page.route(url => url.pathname === scope, async route => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    seen.loads.push(seen.drops);
    const sent = await site.fetch(new Request('https://skippercast.com' + scope + new URL(route.request().url()).search, {headers: {Accept: 'text/html'}}));
    return route.fulfill({contentType: 'text/html', headers: {'Content-Security-Policy': sent.headers.get('Content-Security-Policy')}, body: await sent.text()});
  });
  let dropped = () => {};
  const first = new Promise<void>(done => { dropped = done; });
  await page.route(`**${scope}${await active(id)}`, route => {
    if (!lost(seen.drops)) return route.fallback();
    seen.drops++;
    dropped();
    return route.abort('connectionreset');
  });
  if (slowStarter) await page.route(`**${scope}${await active('slow-start')}`, async route => {
    await first;
    await page.waitForTimeout(200);
    return route.fallback();
  });
  await page.goto(scope + search);
  return seen;
}
/** A lost module is an uncaught error by nature. Nothing else may go wrong. */
const onlyLost = (errors: string[]) => { for (const e of errors.splice(0)) expect(e).toMatch(/dynamically imported module/); };
const MAP = '?place=morro-bay&view=map';

test.describe('guest app on a weak signal', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  // The port list page does not name the planner's files. The starter finds them in the app, even if it arrives last.
  test('a planner file that keeps dropping under the port list arrives before the page reopens', async ({page, pageErrors}) => {
    const seen = await weak(page, '', 'outlook', drops => drops < 7, true);
    await expect.poll(() => seen.loads.length, {timeout: 40_000}).toBe(2);
    await page.getByRole('button', {name: /^Morro Bay/}).first().click();
    await expect(page).toHaveURL(/place=morro-bay/);
    await expect(page.getByRole('main')).toContainText('Fishing outlook');
    expect(seen.loads, 'one reopening, after the last drop').toEqual([0, 7]);
    onlyLost(pageErrors);
  });

  test('the early reads only save time: without them the trip opens at once', async ({page, pageErrors}) => {
    const seen = await weak(page, '?place=morro-bay&view=trip', 'reads', () => true);
    await expect(page.getByRole('main')).toContainText('Fishing outlook');
    expect(seen.drops).toBeGreaterThan(0);
    expect(seen.loads).toHaveLength(1);
    onlyLost(pageErrors);
  });

  test('a map script lost once is asked for again, without a reload', async ({page, pageErrors}) => {
    const seen = await weak(page, MAP, 'depth', drops => drops < 1);
    await expect(page.locator('#chart[data-tiles]')).toBeVisible();
    await expect(page.locator('#legend')).not.toContainText('unavailable');
    expect([seen.drops, seen.loads.length]).toEqual([1, 1]);
    onlyLost(pageErrors);
  });

  test('a map script that stays lost: the map says so, and Try again brings it back', async ({page, pageErrors}) => {
    let gone = true;
    const seen = await weak(page, MAP, 'depth', () => gone);
    const again = page.getByRole('button', {name: 'Try again', exact: true});
    await expect(again).toBeVisible();
    await expect(page.locator('#legend')).toHaveText('Map unavailable. Reconnect to open the overview.');
    await page.waitForTimeout(2500);
    const loads = seen.loads.length;
    expect(loads, 'no reload loop').toBeLessThan(3);
    gone = false;
    await again.click();
    await expect(page.locator('#chart[data-tiles]')).toBeVisible();
    await expect(page.getByText('Map unavailable')).toHaveCount(0);
    expect(seen.loads).toHaveLength(loads + 1);
    onlyLost(pageErrors);
  });

  // A phone short of memory can drop the chart's picture. The launch, R, stands beside the chart, after the navigation note.
  // The button that edited the stops then says and is named "Try again", for a screen reader too.
  for (const [lang, show, lost, again, edit, planner] of [
    ['en', /^Show .+ on map$/, 'Map unavailable. Reconnect to open the overview.', 'Try again', 'Edit stop order', 'Plan a boat day'],
    ['es', /^Ver .+ en el mapa$/, 'Mapa no disponible. Vuelve a conectarte para abrir la vista general.', 'Volver a intentar', 'Cambiar el orden de las paradas', 'Planea un día en lancha'],
  ] as const) test(`a chart lost under a saved boat trip takes its launch marker along, names its retry, and the trip reopens (${lang})`, async ({page}) => {
    const scope = await serveGuest(page, {warning: null});
    await serveBoatRouting(page);
    await page.goto(scope + `?place=morro-bay&lang=${lang}#seeDay:trip:Boat:2026-12-18:10:reef-fish`);
    await page.locator('[data-do="dayPlan"]:visible').first().click();
    await page.getByRole('dialog').getByRole('button', {name: show}).click();
    await expect(page).toHaveURL(/plan=v1-/);
    const saved = page.url(), chart = page.locator('#chart[data-tiles]'), legend = page.locator('#legend');
    const retry = page.getByRole('button', {name: again, exact: true}), stops = page.getByRole('button', {name: new RegExp(`^${edit} [ABC]( → [ABC])*$`)});
    const lose = () => chart.evaluate((canvas: HTMLCanvasElement) => { canvas.width = canvas.width; canvas.dataset.tiles = 'lost'; });
    const note = page.locator('#ocean .nav-warning'), launch = page.locator('[data-do="pin:R"]');

    // Open the address again, as a saved link does.
    await page.goto('about:blank');
    await page.goto(saved);
    await expect(chart).toBeVisible();
    await expect(stops).toBeVisible();
    await expect(note).toBeVisible();
    const order = await stops.innerText(), route = page.getByRole('button', {name: `${edit} ${order}`, exact: true});
    await page.evaluate(() => {
      document.querySelector('#key-panel')!.insertAdjacentHTML('beforeend', '<button class="spot-pin" data-do="pin:other" style="display:none">Other</button>');
    });
    await expect(launch).toBeVisible();

    await lose();
    await expect(legend).toHaveText(lost);
    await expect(launch).toHaveCount(0);
    await expect(page.locator('#spots .spot-pin')).toHaveCount(0);
    await expect(note, 'the caution stays').toBeVisible();
    await expect(page.locator('[data-do="pin:other"]'), 'a pin off the chart stays').toHaveCount(1);
    expect(page.url(), 'the trip stays in the address').toBe(saved);

    await expect(retry).toHaveText(again);
    await expect(stops, 'no longer named for the stops').toHaveCount(0);

    // The chart, its pins and the edit button come back: after the reload, and when the map is drawn again in the same page.
    const reopened = async () => {
      await expect(route).toHaveText(order);
      await expect(retry).toHaveCount(0);
      await expect(chart).toBeVisible();
      await expect(launch).toBeVisible();
      await expect(legend).not.toHaveText(lost);
      await expect(note).toBeVisible();
      await expect(page.locator('#spots .spot-pin').first()).toBeVisible();
      expect(page.url()).toBe(saved);
      await route.click();
      await expect(page.getByRole('dialog', {name: planner})).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    };
    await retry.click();
    await reopened();
    await lose();
    await expect(retry).toBeVisible();
    await expect(launch).toHaveCount(0);
    await page.locator('.tabs [data-do="view:trip"]:visible').first().click();
    await page.locator('.tabs [data-do="view:map"]:visible').first().click();
    await reopened();
  });
});
