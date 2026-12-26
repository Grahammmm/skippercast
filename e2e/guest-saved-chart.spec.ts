// AGE-5688 (J298): a page of a new release can lose its signal while the worker of the last release still answers for it. Its own
// chart is then out of reach, and the one that worker keeps has to open. The entry used to carry the name of every earlier chart
// for this. It now looks in the worker's store, and in no other store of the site. The guest's real service worker runs on the
// loopback site of e2e/guest-home.spec.ts.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestEdition, guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); await use(site); await site.close(); },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.use({serviceWorkers: 'allow'});

const isChart = (file: string) => /^map\.\w{16}\.js$/.test(file), act = (page: Page, action: string) => page.locator(`[data-do="${action}"]:visible`).first();

/** Write down each store the page opens or searches from here on. */
async function watchStores(page: Page) {
  await page.evaluate(() => {
    const looks: string[] = [], names = new WeakMap<Cache, string>(), {open, match} = CacheStorage.prototype, own = {keys: Cache.prototype.keys, match: Cache.prototype.match};
    Object.assign(window, {looks});
    CacheStorage.prototype.open = async function (name) { looks.push(name); const cache = await open.call(this, name); names.set(cache, name); return cache; };
    CacheStorage.prototype.match = function (request, options) { looks.push('any store'); return match.call(this, request, options); };
    Cache.prototype.keys = function (...rest) { looks.push(names.get(this) ?? 'unknown'); return own.keys.apply(this, rest); };
    Cache.prototype.match = function (...rest) { looks.push(names.get(this) ?? 'unknown'); return own.match.apply(this, rest); };
  });
  return () => page.evaluate(() => [...new Set((window as unknown as {looks: string[]}).looks)]);
}

/** The worker of the release with the chart before this one: it keeps that chart and the modules the chart itself names. */
async function earlierWorker() {
  const {scope, staticFiles} = await guestEdition(), charts = staticFiles.filter(isChart), [chart, current] = charts.slice(-2) as [string, string];
  const files = new Set([chart]);
  for (const file of files) {
    const body = await readFile(join(import.meta.dirname, '../dist/client', scope, file), 'utf8'), folder = file.slice(0, file.lastIndexOf('/') + 1);
    for (const [, name] of body.matchAll(/["']\.\/([\w./-]+\.js)["']/g)) files.add(folder + name);
  }
  const change = (source: string) => {
    let older = source.replace(/(const name = prefix \+ ')\w{16}/, '$1' + '0'.repeat(16));
    for (const file of files) {
      const now = staticFiles.findLast(name => name.startsWith(file.split('.')[0] + '.') && name.endsWith('.js'))!;
      older = older.replace(`'/${now}'`, `'/${file}'`);
    }
    expect(older).toContain(`'/${chart}'`);
    expect(older).not.toContain(current);
    return older;
  };
  return {chart, current, change};
}

test.describe('the chart of an earlier release', () => {
  test.beforeEach(({}, info) => { test.skip(!['phone', 'laptop', 'webkit'].includes(info.project.name), 'Phone and desktop widths only'); });

  for (const copy of ['whole', 'missing', 'damaged']) {
    const kept = copy === 'whole';
    test(kept ? 'opens for a new page that lost its signal' : `is not promised when the worker's copy is ${copy}`, async ({page, context, site}, info) => {
      const {chart, current, change} = await earlierWorker(), address = site.scope + '?place=morro-bay&lang=en';
      site.worker = change;
      await page.goto(address);
      await expect(page.locator('.snapshot')).toHaveAttribute('data-saved', 'true');
      await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
      // The next page is new, and the earlier worker is in control of it from the start.
      const next = await context.newPage();
      await next.goto(address);
      await expect(next.locator('.snapshot')).toHaveAttribute('data-saved', 'true');
      const own = 'sc-rebuild-' + site.scope + '-' + '0'.repeat(16);
      expect(await next.evaluate(() => caches.keys())).toContain(own);
      // Other stores of the site hold the same address: the guest's coasts, another guest, the older site and another app.
      const others = ['sc-rebuild-' + site.scope + '-regions-v1-0123456789abcdef', 'sc-rebuild-/rebuild-a/00000000000000000000/-0123456789abcdef',
        own.slice(0, -1), own + '-copy', 'sc-shell-0123456789', 'another-app'];
      await next.evaluate(async ([own, url, copy, ...others]) => {
        const chart = (await (await caches.open(own!)).match(url!))!;
        for (const name of others) await (await caches.open(name)).put(url!, chart.clone());
        const store = await caches.open(own!);
        if (copy === 'missing') await store.delete(url!);
        // Half a file, as a full or failing disk could leave it.
        if (copy === 'damaged') { const text = await chart.text(); await store.put(url!, new Response(text.slice(0, text.length / 2), {headers: chart.headers})); }
      }, [own, site.scope + chart, copy, ...others] as const);
      expect(site.requests.filter(url => url.endsWith(current)), 'Trip does not load the chart').toEqual([]);
      site.down = true;
      await context.setOffline(true);
      const drawn: string[] = [];
      next.on('response', response => { const file = response.url().split('/').at(-1)!; if (isChart(file)) drawn.push(file); });
      const looks = await watchStores(next);
      await act(next, 'view:map').click();
      if (kept) {
        await expect(next.locator('#chart[data-tiles]'), 'the map is drawn').toBeVisible();
        await expect(next.locator('#legend')).toContainText('Reef fish');
        await expect(next.locator('.map-opening')).toBeHidden();
        expect(drawn).toEqual([chart]);
        await act(next, 'pin:list').click();
        await expect(next.locator('#sheet h2')).toBeVisible();
        await expect(next.locator('#sheet')).not.toContainText(/<\/?\w+|undefined/, {useInnerText: true});
      } else {
        await expect(next.locator('#legend')).toHaveText('Map unavailable. Reconnect to open the overview.');
        await expect(act(next, 'reload')).toHaveText('Try again');
        expect(drawn).toEqual(copy === 'damaged' ? [chart] : []);
      }
      expect(await looks(), 'only the store of the worker in control is read').toEqual([own]);
      await next.screenshot({path: info.outputPath('chart.png'), animations: 'disabled'});
      // Trip itself is still there.
      if (kept) await next.keyboard.press('Escape');
      await act(next, 'view:trip').click();
      await expect(next.locator('.decision h1')).toBeVisible();
    });
  }

  test('is not looked for while the chart of this release arrives', async ({page, site}) => {
    const {current} = await earlierWorker();
    await page.addInitScript(() => {
      const looks: string[] = [], open = CacheStorage.prototype.open;
      Object.assign(window, {looks});
      CacheStorage.prototype.keys = async function () { looks.push('keys'); return []; };
      CacheStorage.prototype.open = function (name) { looks.push(name); return open.call(this, name); };
    });
    await page.goto(site.scope + '?place=morro-bay&lang=en');
    await expect(page.locator('.decision h1')).toBeVisible();
    await act(page, 'view:map').click();
    await expect(page.locator('#chart[data-tiles]')).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as {looks: string[]}).looks)).toEqual([]);
    const charts = site.requests.map(url => url.split('/').at(-1)!).filter(isChart);
    expect([...new Set(charts)], 'no earlier chart is downloaded').toEqual([current]);
  });
});
