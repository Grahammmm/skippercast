// AGE-5128: a forecast that never comes, or comes late, must not hold the whole page. The guest app kept "Opening" for up to
// 21 s: 12 for the forecast, then 9 for the backup. It now opens after six seconds and says that the forecast is missing.
// The request goes on, and what it brings reaches the open page, a warning too. The service worker is blocked here, so
// nothing on the phone can answer.
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
const TRIP = '?place=morro-bay&view=trip', forecast = /\/data\/(backup\/)?morro-bay\.json$/;
const decision = (page: Page) => page.locator('.decision'), badge = (page: Page) => page.getByText('No forecast', {exact: true}).first();
const asked = (site: GuestOrigin) => site.requests.filter(address => address.endsWith('/data/morro-bay.json')).length;
/** Hold every answer for `file` until the returned function is called. */
function hold(site: GuestOrigin, file = forecast): () => void {
  let release = () => {};
  const held = new Promise<void>(done => { release = done; });
  site.hold = address => file.test(address) ? held : undefined;
  return release;
}

test.describe('guest app with a forecast that hangs', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only'); });

  for (const [name, open] of [
    ['the Morro Bay card', async (page: Page) => { await page.goto('/'); await page.getByRole('button', {name: 'Morro Bay', exact: true}).click(); }],
    ['the Port San Luis card', async (page: Page) => { await page.goto('/'); await page.getByRole('button', {name: 'Port San Luis', exact: true}).click(); }],
    ['a trip link', async (page: Page, site: GuestOrigin) => { await page.goto(site.scope + TRIP); }],
    ['a dated trip link', async (page: Page, site: GuestOrigin) => {
      const day = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(Date.now() + 86400_000);
      await page.goto(site.scope + TRIP + `#seeDay:trip:Boat:${day}:10:reef-fish`);
    }],
  ] as const) test(`${name} opens within eight seconds, says so, and takes in the late warning`, async ({page, site}) => {
    const release = hold(site);
    await open(page, site);
    // 6 s after the app starts, inside the 8 s a visitor may wait.
    await expect(decision(page)).toContainText('No current forecast', {timeout: 8000});
    await expect(decision(page).locator('[data-do=comfort]')).toContainText('Unavailable');
    await expect(badge(page)).toBeVisible();
    await expect(page.locator('#root')).not.toHaveAttribute('aria-busy', 'true');
    // The page works meanwhile.
    const tab = (name: string) => page.getByRole('navigation', {name: 'Main'}).getByRole('button', {name, exact: true});
    await tab('Port').click();
    await expect(page).toHaveURL(/view=port/);
    await tab('Trip').click();
    await expect(decision(page)).toContainText('No current forecast');
    site.warning = 'Gale Warning';
    // In force for two days, so that it covers tomorrow's trip at any hour of this test.
    site.forecast = pack => ({...pack, zones: pack.zones.map((zone: {events: {expires: number}[]}) => ({...zone,
      events: zone.events.map(event => ({...event, until: event.expires + 86400, expires: event.expires + 86400}))}))});
    release();
    await expect(decision(page)).toContainText('Gale Warning');
    await expect(badge(page)).toHaveCount(0);
    expect(asked(site), 'the first request was used, not a second one').toBe(1);
  });

  test('a map reload opens within eight seconds, and the late forecast clears the notice', async ({page, site}) => {
    await page.goto(site.scope + '?place=morro-bay&view=map');
    await expect(page.locator('#chart[data-tiles]')).toBeVisible();
    await expect(badge(page)).toHaveCount(0);
    const release = hold(site), before = asked(site);
    await page.reload({waitUntil: 'commit'});
    await expect(badge(page)).toBeVisible({timeout: 8000});
    await expect(page.locator('#chart[data-tiles]')).toBeVisible();
    release();
    await expect(badge(page)).toHaveCount(0);
    await expect(page.locator('#chart[data-tiles]')).toBeVisible();
    expect(asked(site) - before).toBe(1);
  });

  test('a backup that answers after the forecast gave up still reaches the open page', async ({page, site}) => {
    const release = hold(site, /\/data\/morro-bay\.json$/);
    const saved = Math.floor(Date.now() / 1000) - 60, first = Math.floor(saved / 3600) * 3600;
    const point = {windAt: saved, seaAt: saved, second: {windAt: saved, seaAt: saved, missing: []}, hours: Array.from({length: 192}, (_, i) => [first + i * 3600, 4, 6, 90, 2, 10, 2, 9, 15000])};
    await page.route('**/data/backup/morro-bay.json', route => route.fulfill({json: {id: 'morro-bay', recovery: true, saved, points: {central: point, north: point, south: point},
      buoys: [], tides: {}, shore: [], zones: ['PZZ645', 'PZZ670'].map(zone => ({zone, checked: null, events: []}))}}));
    try {
      await page.goto(site.scope + TRIP);
      await expect(decision(page)).toContainText('No current forecast', {timeout: 8000});
      await expect(decision(page)).toContainText('Backup forecast', {timeout: 12_000});
      await expect(badge(page)).toHaveCount(0);
    } finally { release(); }
  });

  test('opening the port again keeps the warning this page has, unrated, until the forecast answers', async ({page, site}) => {
    site.warning = 'Gale Warning';
    await page.goto(site.scope + TRIP);
    await expect(decision(page)).toContainText('Gale Warning');
    await page.locator('[data-do=places]:visible').first().click();
    const release = hold(site);
    await page.locator('[data-do="choose:morro-bay"]:visible').first().click();
    await expect(decision(page)).toContainText('Gale Warning', {timeout: 8000});
    await expect(decision(page).locator('[data-do=comfort]')).toContainText('Unavailable');
    await expect(page.getByText('Saved', {exact: true}).first()).toBeVisible();
    release();
    await expect(page.getByText('Saved', {exact: true})).toHaveCount(0);
    await expect(decision(page)).toContainText('Gale Warning');
  });

  test('choosing another port gives up the request that still hangs', async ({page, site}) => {
    const release = hold(site), choose = async (name: string, id: string) => {
      await page.locator('#search').fill(name);
      await page.locator(`[data-do="choose:${id}"]:visible`).first().click();
    };
    await page.goto(site.scope + '?view=places');
    await choose('Morro Bay', 'morro-bay');
    await expect(decision(page)).toContainText('No current forecast', {timeout: 8000});
    await page.locator('[data-do=places]:visible').first().click();
    // Its own limit would end it only after twelve seconds.
    const dropped = page.waitForEvent('requestfailed', {predicate: request => forecast.test(request.url()), timeout: 3000});
    await Promise.all([dropped, choose('Santa Cruz', 'santa-cruz')]);
    await expect(page).toHaveURL(/place=santa-cruz/);
    await expect(badge(page)).toHaveCount(0);
    site.warning = 'Gale Warning';
    release();
    await page.waitForTimeout(500);
    await expect(page).toHaveURL(/place=santa-cruz/);
    await expect(decision(page)).not.toContainText('Gale Warning');
  });
});
