// AGE-5688 (J207, J208): the planner at the plain home address. The guest service worker covers only the release scope, so
// a page at / cannot keep a forecast. A first visitor browses at /, and each choice opens a real page in that scope. The
// site's own front door answers on a loopback port with a synthetic forecast; nothing else is reachable.
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.use({serviceWorkers: 'allow'});

const port = (page: Page, name: string) => page.getByRole('button', {name, exact: true});
const act = (page: Page, action: string) => page.locator(`[data-do="${action}"]:visible`).first();
const planner = (page: Page) => page.getByRole('heading', {level: 1, name: 'Plan a fishing trip'});
const day = (page: Page) => page.getByRole('group', {name: 'Departure date'}).getByRole('button', {pressed: true}).getAttribute('data-do');
/** The place, style, day, hour and fish of the trip in the address. */
const trip = (page: Page) => { const url = new URL(page.url()); return [url.pathname, url.searchParams.get('place'), ...url.hash.split(':').slice(2)]; };
/** Wait until the guest worker controls the page and holds this coast's forecast, chart and survey. */
const kept = (page: Page, scope: string, region: string) => expect.poll(() => page.evaluate(async ({scope, region}) => {
  const files = ['data/', 'maps/', 'depth/'].map(folder => caches.match(scope + folder + region + '.json'));
  return navigator.serviceWorker.controller?.scriptURL.endsWith(scope + 'sw.js') && (await Promise.all(files)).every(Boolean);
}, {scope, region}), {timeout: 30_000}).toBe(true);
/** Choose the second day at 1 pm, so that nothing restored can be a default. */
async function later(page: Page): Promise<string> {
  const date = (await page.locator('[data-do^="day:"]').nth(1).getAttribute('data-do'))!;
  await act(page, date).click();
  await act(page, 'window').click();
  await act(page, 'slot:13').click();
  await expect.poll(() => trip(page).slice(3, 5)).toEqual([date.slice(4), '13']);
  return date;
}

test.describe('the planner at the home address', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  test('J208: the first choice opens where the forecast is kept, and it reopens without a connection', async ({page, context, site}) => {
    const {origin, scope} = site, home = origin + '/';
    await page.goto('/', {waitUntil: 'load'});
    await expect(planner(page)).toBeVisible();
    await act(page, 'coast:North').click();
    await act(page, 'coast:Central').click();
    await act(page, 'setMode:Shore').click();
    expect(page.url(), 'a new visitor stays').toBe(home);
    await expect(page.locator('meta[name=robots], link[hreflang]')).toHaveCount(0);
    await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', 'https://skippercast.com/');
    // The home address starts no worker, so nothing takes over the older map or its alerts.
    expect(site.requests.filter(address => address.endsWith('sw.js'))).toEqual([]);

    await port(page, 'Morro Bay').click();
    await expect(page).toHaveURL(url => url.pathname === scope && url.searchParams.get('place') === 'morro-bay');
    expect(trip(page)[2]).toBe('Shore');
    await act(page, 'mode').click();
    await act(page, 'setMode:Boat').click();
    await expect.poll(() => trip(page)[2]).toBe('Boat');
    const date = await later(page), chosen = page.url();
    await kept(page, scope, 'morro-bay');
    expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map(r => r.scope))).toEqual([origin + scope]);

    await page.goBack();
    await expect(planner(page)).toBeVisible();
    expect(page.url(), 'Back is the list, not the trip again').toBe(home);
    await page.goForward();
    await expect.poll(() => day(page)).toBe(date);
    expect(page.url()).toBe(chosen);

    site.down = true;
    await context.setOffline(true);
    const copy = await context.newPage();
    for (const address of [chosen, scope]) { // the saved link, and the address an installed app opens
      const response = await copy.goto(address);
      expect(response?.fromServiceWorker()).toBe(true);
      await expect(copy.getByRole('main')).toContainText('Offline forecast');
      await expect(copy.getByRole('main')).toContainText('Morro Bay');
      if (address === chosen) expect(await day(copy)).toBe(date);
    }
    site.down = false;
    await context.setOffline(false);
    await expect(copy.getByRole('main')).not.toContainText('Offline forecast', {timeout: 30_000});
  });

  // A worker claims only the pages that exist when it starts. One started from the home address would miss this trip.
  test('J208: a first trip that is slow to arrive still keeps its forecast', async ({page, site}) => {
    const {scope} = site;
    site.hold = address => address.startsWith(scope + '?place=') ? new Promise(done => { setTimeout(done, 4000); }) : undefined;
    await page.goto('/', {waitUntil: 'load'});
    await port(page, 'Morro Bay').click();
    await expect(page).toHaveURL(/place=morro-bay/);
    await kept(page, scope, 'morro-bay');
  });

  test('J207: a saved departure reopens from the home address, and a named place still wins', async ({page, site}) => {
    const {origin, scope} = site;
    await page.goto('/');
    await port(page, 'Santa Cruz').click();
    await expect(page).toHaveURL(/place=santa-cruz/);
    // The address changes before the port and its offline chart finish loading.
    await expect(page.getByRole('main')).toContainText('Santa Cruz');
    await kept(page, scope, 'santa-cruz-monterey-bay');
    // Someone's link does not replace the usual port. The guest then saves that trip.
    await page.goto('/?place=morro-bay');
    await expect(page.getByRole('main')).toContainText('Morro Bay');
    const date = await later(page);
    await act(page, 'saveTrip').click();
    await act(page, 'pinTrip').click();
    await expect(page.locator('[data-do="saveTrip"][aria-pressed="true"]').first()).toBeVisible();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('rebuild-a-preferences-v1')!).place)).toBe('santa-cruz');

    await page.goto('about:blank');
    await page.goto('/');
    await expect(page.getByRole('main')).toContainText('Morro Bay');
    await expect.poll(() => day(page)).toBe(date);
    expect(new URL(page.url()).pathname, 'where its saved copy is').toBe(scope);
    // The home address left no entry behind to trap Back.
    await page.goBack();
    expect(page.url()).toBe('about:blank');

    await page.goto('/?place=monterey');
    await expect(page.getByRole('main')).toContainText('Monterey');
    expect(page.url().startsWith(origin + scope + '?place=monterey')).toBe(true);
  });

  // The front door drops the marks that Facebook, Google and campaigns add. Only the plain address may be listed by search,
  // so a marked one moves on to the release address and opens the same page there.
  test('a link with a tracking mark opens what the same link without it opens', async ({page, site}) => {
    const {origin, scope} = site, main = page.getByRole('main');
    const open = async (link: string, name: string) => {
      await page.goto('about:blank');
      await page.goto(link);
      await expect(main).toContainText(name);
      return page.url().replace(origin, '');
    };
    expect(await open('/', 'Plan a fishing trip')).toBe('/');
    const list = await main.innerText();
    for (const mark of ['fbclid=x', 'gclid=x', 'utm_source=x&utm_medium=y']) {
      expect(await open('/?' + mark, 'Plan a fishing trip')).toBe(scope);
      expect(await main.innerText()).toBe(list);
      await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
    }
    expect(await open('/?fbclid=x#coast:map:morro-bay', 'Morro Bay')).toMatch(new RegExp('^' + scope + '#coast:map:'));

    // A returning guest gets the usual port. A place, the list or an older map named in the link still wins.
    await open('/?fbclid=x', 'Plan a fishing trip');
    await port(page, 'Santa Cruz').click();
    await expect(page).toHaveURL(/place=santa-cruz/);
    expect(await open('/?fbclid=x', 'Santa Cruz')).toBe(await open('/', 'Santa Cruz'));
    expect(await open('/?place=monterey&gclid=x', 'Monterey')).toBe(await open('/?place=monterey', 'Monterey'));
    expect(await open('/?fbclid=x&view=places', 'Plan a fishing trip')).toBe(await open('/?view=places', 'Plan a fishing trip'));
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('rebuild-a-preferences-v1')!).place)).toBe('santa-cruz');
    for (const older of ['/?region=morro-bay&port=morro-bay&fbclid=x', '/map?region=morro-bay&fbclid=x', '/?note=x']) {
      await page.goto(older);
      await expect(page.getByRole('heading', {name: 'The older site'})).toBeVisible();
      expect(page.url()).toBe(origin + older);
    }
  });

  test('a port chosen before the planner has arrived still opens, once', async ({page, site}) => {
    let release = () => {};
    const gate = new Promise<void>(done => { release = done; });
    site.hold = path => /\/views\.[0-9a-f]+\.js$/.test(path) ? gate : undefined;
    await page.goto('/', {waitUntil: 'commit'});
    await port(page, 'Monterey').click();
    await expect(page.locator('#status')).toHaveText('Opening Monterey…');
    expect(page.url()).toBe(site.origin + '/');
    release();
    await expect(page).toHaveURL(/place=monterey/);
    await expect(page.getByRole('main')).toContainText('Fishing outlook');
    expect(site.requests.filter(path => path.startsWith(site.scope + '?'))).toHaveLength(1);
  });

  test.describe('in Spanish', () => {
    test.use({locale: 'es-MX'});
    test('the browser language, the coast map and the language switch keep the home address plain', async ({page, site}) => {
      const {origin, scope} = site, home = origin + '/', list = page.getByRole('heading', {level: 1, name: 'Planea una salida de pesca'});
      await page.goto('/');
      await expect(list).toBeVisible();
      expect(page.url()).toBe(home);
      await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', 'https://skippercast.com/');
      await page.locator('[data-pick-coast]').click();
      await expect(page).toHaveURL(url => url.pathname === scope && url.hash.startsWith('#coast:map:'));
      await expect(page.locator('#drop-pin')).toBeVisible();
      await page.goBack();
      await expect(list).toBeVisible();
      expect(page.url()).toBe(home);
      await act(page, 'language').click();
      await expect(planner(page)).toBeVisible();
      expect(new URL(page.url()).pathname).toBe(scope);
    });
  });
});
