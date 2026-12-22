// AGE-5688: during a rollout the site answers from two versions for about a minute, and a page can ask for a file the
// other version lacks. The guest app must retry, reload once and then say so, never sit on "Opening your coast".
import type {Page} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test, expect} from './fixtures.ts';
import {guestEdition, serveGuest} from './guest-edition.ts';

const active = async (id: string): Promise<string> => (await guestEdition()).staticFiles.findLast(f => new RegExp(`^${id}\\.[0-9a-f]{16}\\.js$`).test(f))!;
/** Answer 404 for one file while `gone()` says so, and count the page's own loads. The page keeps its real script policy. */
async function missing(page: Page, scope: string, file: string, gone: (loads: number) => boolean) {
  const seen = {loads: 0, misses: 0}, source = await readFile(join(import.meta.dirname, '..', 'dist/server/edition.mjs'), 'utf8');
  const {html, security} = JSON.parse(source.slice('export default '.length).trim().slice(0, -1));
  await page.route(url => url.pathname === scope, route => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    seen.loads++;
    return route.fulfill({contentType: 'text/html', headers: {'Content-Security-Policy': security['Content-Security-Policy']}, body: html});
  });
  await page.route(`**${scope}${file}`, route => {
    if (!gone(seen.loads)) return route.fallback();
    seen.misses++;
    return route.fulfill({status: 404, headers: {'Cache-Control': 'no-store'}});
  });
  return seen;
}
const splash = (page: Page) => page.getByText('Opening your coast…');
const PLACE = '?place=morro-bay&view=trip', trip = (page: Page) => page.getByRole('button', {name: /Morro Bay/}).first();
/** A missing module is an uncaught error by nature. Nothing else may go wrong. */
const onlyMissing = (errors: string[]) => { for (const e of errors.splice(0)) expect(e).toMatch(/dynamically imported module/); };

test.describe('guest app with a missing file', () => {
  let scope = '';
  test.beforeEach(async ({page}, info) => {
    test.skip(!['phone', 'laptop'].includes(info.project.name), 'Phone and desktop widths only');
    scope = await serveGuest(page);
  });

  // A static import of the entry, one the app loads as it starts, and the entry itself.
  for (const id of ['outlook', 'views', 'app']) test(`${id}: one reload opens the trip once the file is back`, async ({page, pageErrors}) => {
    const seen = await missing(page, scope, await active(id), loads => loads < 2);
    await page.goto(scope + PLACE);
    await expect(trip(page)).toBeVisible();
    expect(seen.misses).toBeGreaterThan(0);
    expect(seen.loads).toBe(2);
    expect(new URL(page.url()).search).toContain('place=morro-bay');
    onlyMissing(pageErrors);
  });

  test('a file that stays missing ends in a plain message and a button, after a single reload', async ({page, pageErrors}) => {
    let gone = true;
    const seen = await missing(page, scope, await active('outlook'), () => gone);
    await page.goto(scope + PLACE);
    await expect(page.getByRole('alert')).toHaveText('Part of this page did not load. We may be updating the site. Wait a minute, then try again.');
    await expect(splash(page)).toHaveCount(0);
    await page.waitForTimeout(2500);
    expect(seen.loads, 'no reload loop').toBe(2);
    gone = false;
    await page.getByRole('button', {name: 'Try again'}).click();
    await expect(trip(page)).toBeVisible();
    expect(seen.loads).toBe(3);
    onlyMissing(pageErrors);
  });

  test('a file dropped by the network is fetched again before the page reopens', async ({page, pageErrors}) => {
    const seen = await missing(page, scope, 'none.js', () => false), file = await active('outlook');
    let asked = 0;
    await page.route(`**${scope}${file}`, route => ++asked < 5 ? route.abort('connectionreset') : route.fallback());
    await page.goto(scope + PLACE);
    await expect(trip(page)).toBeVisible({timeout: 30_000});
    expect(asked).toBeGreaterThan(4);
    expect(seen.loads, 'the guard does not reload while the files are being fetched').toBe(2);
    onlyMissing(pageErrors);
  });

  // The starter can arrive after the first failure. The guard must not reload the page while it fetches.
  test('a planner file that keeps dropping under the port list is fetched before the page reopens', async ({page, pageErrors}) => {
    const seen = await missing(page, scope, 'none.js', () => false), file = await active('outlook');
    let asked = 0, dropped = () => {};
    const first = new Promise<void>(done => { dropped = done; });
    await page.route(`**${scope}${file}`, route => { dropped(); return ++asked < 8 ? route.abort('connectionreset') : route.fallback(); });
    await page.route(`**${scope}${await active('slow-start')}`, async route => { await first; await page.waitForTimeout(200); return route.fallback(); });
    await page.goto(scope);
    await expect.poll(() => seen.loads, {timeout: 40_000}).toBe(2);
    expect(asked, 'fetched until it arrived, then reopened').toBeGreaterThan(7);
    await page.getByRole('button', {name: /^Morro Bay/}).first().click();
    await expect(page).toHaveURL(/place=morro-bay/);
    await expect(page.getByRole('main')).toContainText('Fishing outlook');
    expect(seen.loads).toBe(2);
    onlyMissing(pageErrors);
  });

  // The list can show without the planner. It must not stay up when no port in it can open.
  test('a planner file that stays missing under the port list ends in the message, after a single reload', async ({page, pageErrors}) => {
    let gone = true;
    const seen = await missing(page, scope, await active('outlook'), () => gone);
    await page.goto(scope);
    await expect(page.getByRole('alert')).toHaveText('Part of this page did not load. We may be updating the site. Wait a minute, then try again.');
    await page.waitForTimeout(2500);
    expect(seen.loads, 'no reload loop').toBe(2);
    gone = false;
    await page.getByRole('button', {name: 'Try again'}).click();
    await page.getByRole('button', {name: /^Morro Bay/}).first().click();
    await expect(page.getByRole('main')).toContainText('Fishing outlook');
    onlyMissing(pageErrors);
  });

  test('without session storage the page never reloads by itself', async ({page, pageErrors}) => {
    await page.addInitScript(() => Object.defineProperty(window, 'sessionStorage', {get() { throw new DOMException('blocked', 'SecurityError'); }}));
    const seen = await missing(page, scope, await active('outlook'), () => true);
    await page.goto(scope + PLACE);
    await expect(page.getByRole('button', {name: 'Try again'})).toBeVisible();
    expect(seen.loads).toBe(1);
    onlyMissing(pageErrors);
  });

  test('nothing missing: one load, no message', async ({page}) => {
    const seen = await missing(page, scope, 'none.js', () => false), refused: string[] = [];
    page.on('console', m => { if (/Content.Security.Policy/i.test(m.text())) refused.push(m.text()); });
    await page.goto(scope + PLACE);
    await expect(trip(page)).toBeVisible();
    await page.waitForTimeout(1500);
    expect(seen.loads).toBe(1);
    expect(refused).toEqual([]);
  });

  test('a tap on Find a spot before the map is ready still opens the list', async ({page}) => {
    let open = () => {};
    const ready = new Promise<void>(done => { open = done; });
    await page.route(`**${scope}${await active('map')}`, async route => { await ready; await route.fallback(); });
    await page.goto(scope + '?place=morro-bay&view=map');
    const button = page.getByRole('button', {name: 'Find a spot', exact: true}).first();
    await button.click();
    await expect(page.locator('#sheet')).toBeHidden();
    open();
    await expect(page.locator('#sheet')).toBeVisible();
    await expect(page.locator('#sheet-title')).toHaveText('Find a spot');
  });
});
