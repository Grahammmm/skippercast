// AGE-7073: the built guest log keeps synthetic catches and blank trips on this device.
import {readFile} from 'node:fs/promises';
import type {Page} from '@playwright/test';
import {test as base, expect} from './fixtures.ts';
import {guestEdition, guestOrigin, type GuestOrigin} from './guest-edition.ts';

const test = base.extend<{site: GuestOrigin}>({
  site: async ({}, use) => { const site = await guestOrigin(); try { await use(site); } finally { await site.close(); } },
  baseURL: async ({site}, use) => { await use(site.origin); },
});
test.use({serviceWorkers: 'allow'});

const mapURL = (site: GuestOrigin) => `${site.origin}${site.scope}?place=morro-bay&lang=en&view=map`;
const logBar = (page: Page) => page.locator('#log-bar');
const logModule = async (scope: string) => {
  const name = (await guestEdition()).staticFiles.findLast(name => /^trip-log\.[a-f0-9]{16}\.js$/.test(name));
  expect(name).toBeDefined();
  return scope + name;
};

test('the guest map log records, reopens offline, exports and deletes on this device only', async ({page, context, site}) => {
  const files = (await guestEdition()).staticFiles;
  const scripts = files.filter(name => /^trip-log\.[a-f0-9]{16}\.js$/.test(name));
  const styles = files.filter(name => /^trip-log\.[a-f0-9]{16}\.css$/.test(name));
  // Earlier charts retain their pinned readers. The current chart uses the latest reader.
  expect(scripts.slice(0,-1)).toEqual([
    'trip-log.04072b6fa812b1c9.js',
    'trip-log.8db5470fdc74ecaf.js',
    'trip-log.6881e6715562ce1c.js',
    'trip-log.9ffca61ae6d346f1.js',
    'trip-log.668dcae32f900b8a.js',
    'trip-log.af6cc8236953774a.js',
    'trip-log.c5e2c5acc9eb78fa.js',
    'trip-log.bd733373906ecc14.js',
    'trip-log.ffd873585c59a5c6.js',
  ]);
  expect(new Set(scripts).size).toBe(scripts.length);
  expect(styles).toHaveLength(1);
  const assets = [scripts.at(-1)!, styles[0]!];
  const paths: string[] = [];
  context.on('request', request => paths.push(request.url() + ' ' + (request.postData() ?? '')));
  const chart = `${site.scope}?place=morro-bay&lang=en&view=map`;
  await page.goto(`${site.scope}?place=morro-bay&lang=en&view=trip`);
  await expect(page.getByRole('button', {name: 'Share or save trip'})).toBeVisible();
  await expect(page.locator('#log-bar')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await page.goto(chart);
  const bar = page.locator('#log-bar');
  const log = page.getByRole('dialog', {name: 'My trip log'});
  await bar.getByRole('button', {name: 'Log a catch now'}).click();
  await expect(bar).toContainText('Catch saved on this device.');
  await bar.getByRole('button', {name: 'Chart center'}).click();
  await expect(bar).toContainText('chart center');
  await bar.getByRole('button', {name: 'My log'}).click();
  await expect(log).toContainText('Never sent or added to shared maps');
  const caught = log.locator('.log-entry').filter({has: page.locator('summary').getByText('Catch', {exact: true})});
  await caught.locator('summary').click();
  await caught.getByLabel('Count').fill('17');
  await caught.getByRole('button', {name: 'Save changes'}).click();
  // A committed edit closes the editor and renames the row from Catch to 17 fish.
  const edited = log.locator('.log-entry').filter({has: page.locator('summary').getByText('17 fish', {exact: true})});
  await expect(edited.locator('summary')).toBeVisible();
  await expect(edited.locator('form')).toBeHidden();
  const record = page.waitForEvent('download');
  await log.getByRole('button', {name: 'Download JSON'}).click();
  const exported = JSON.parse(await readFile(await (await record).path(), 'utf8'));
  expect(exported.entries).toMatchObject([{outcome:'catch', count:17, pos:{from:'chart'}}]);
  expect(exported.entries[0]).not.toHaveProperty('owner');
  const position = exported.entries[0].pos;
  const privatePair = `${position.lat.toFixed(4)}, ${position.lon.toFixed(4)}`;
  await log.getByRole('button', {name: 'Close'}).click();

  await context.setOffline(true);
  try {
    await page.close();
    const fresh = await context.newPage();
    await fresh.goto(site.origin + chart);
    expect(await fresh.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await fresh.getByRole('button', {name: 'Log a blank trip now'}).click();
    await expect(fresh.locator('#log-bar')).toContainText('Blank trip saved');
    await fresh.getByRole('button', {name: 'My log'}).click();
    const reopened = fresh.getByRole('dialog', {name: 'My trip log'});
    await expect(reopened.locator('.log-entry')).toHaveCount(2);
    const blank = reopened.locator('.log-entry').filter({has: fresh.locator('summary').getByText('Blank trip', {exact: true})});
    await blank.locator('summary').click();
    await blank.getByRole('button', {name: 'Delete', exact: true}).click();
    await expect(blank.locator('[data-log="ask"]')).toBeHidden();
    await expect(blank.getByText('Delete this entry for good?', {exact: true})).toBeVisible();
    await blank.getByRole('button', {name: 'Delete', exact: true}).click();
    await expect(reopened.locator('.log-entry')).toHaveCount(1);
    const kept = reopened.locator('.log-entry');
    await expect(kept.locator('summary').getByText('17 fish', {exact: true})).toBeVisible();
    await kept.locator('summary').click();
    await expect(kept.getByLabel('Count')).toHaveValue('17');
    expect(await fresh.evaluate(async names => (await Promise.all(names.map(name => caches.match(new URL(name, location.href))))).every(Boolean), assets)).toBe(true);
    await fresh.close();
  } finally { await context.setOffline(false); }
  expect(paths.join('\n')).not.toContain(privatePair);
  expect(paths.join('\n')).not.toContain(encodeURIComponent(privatePair));
  expect(paths.join('\n')).not.toMatch(/\/(?:position|dock|member)\.js(?:\?|\s)/);
});

test('two guest tabs cannot both take the 500th slot, but existing ids remain writable', async ({page, context, site}) => {
  const second = await context.newPage(), module = await logModule(site.scope);
  for (const tab of [page, second]) {
    await tab.goto(mapURL(site));
    await expect(logBar(tab).getByRole('button', {name: 'Log a catch now'})).toBeVisible();
  }
  const prior = Array.from({length:499}, (_, i) => ({owner:'guest', id:`prior-${i}`, at:i, count:1, outcome:'catch'}));
  // Load the real module first so it creates the real stores. Seed in one transaction; only the last-slot writers are under test.
  await page.evaluate(async entries => {
    const opened = indexedDB.open('sc-trip-log', 1);
    await new Promise<void>((resolve, reject) => {
      opened.onerror = () => reject(opened.error);
      opened.onsuccess = () => {
        const db = opened.result, tx = db.transaction('entries', 'readwrite');
        tx.onabort = () => { db.close(); reject(tx.error); };
        tx.oncomplete = () => { db.close(); resolve(); };
        for (const entry of entries) tx.objectStore('entries').add(entry);
      };
    });
  }, prior);
  // Release two warmed windows with one origin-local message. Both try distinct IDs against the same journal.
  const arm = (tab: Page, id: string) => tab.evaluate(async ({module, id}) => {
    const {journal} = await import(module), book = journal('guest'), gate = new BroadcastChannel('test-last-slot');
    if ((await book.list()).length !== 499) throw Error('Expected 499 committed entries before either try');
    const attempt = new Promise(resolve => {
      gate.onmessage = async () => {
        gate.close();
        try { await book.save({id, at:600, outcome:'blank'}); resolve({id, result:'saved'}); }
        catch (error) { resolve({id, result:(error as Error & {full?:boolean}).full ? 'full' : String(error)}); }
      };
    });
    Object.assign(window, {attempt});
  }, {module, id});
  await Promise.all([arm(page, 'new-a'), arm(second, 'new-b')]);
  await page.evaluate(() => {
    const gate = new BroadcastChannel('test-last-slot');
    gate.postMessage('go');
    gate.close();
  });
  type Result = {id: string; result: string};
  const attempts = await Promise.all([page, second].map(tab => tab.evaluate(() =>
    (window as unknown as {attempt: Promise<Result>}).attempt)));
  expect(attempts.map(({result}) => result).sort()).toEqual(['full','saved']);
  const winner = attempts.find(({result}) => result === 'saved')!.id;
  const state = await second.evaluate(async ({module, winner}) => {
    const {journal} = await import(module), book = journal('guest');
    await book.edit('prior-0', (entry: {count: number}) => ({...entry, count:17}));
    const saved = (await book.list()).find((entry: {id: string}) => entry.id === winner);
    // Retrying the same tap at the limit updates its existing key, not the quota.
    await book.save({...saved, outcome:'catch', count:2});
    await book.save({...saved, outcome:'catch', count:2});
    return await book.list();
  }, {module, winner});
  expect(state).toHaveLength(500);
  const before = state.filter((entry: {id: string}) => entry.id.startsWith('prior-'));
  expect(before).toHaveLength(499);
  const byId = new Map(before.map((entry: (typeof prior)[number]) => [entry.id, entry]));
  for (const entry of prior) expect(byId.get(entry.id)).toEqual({...entry, count:entry.id === 'prior-0' ? 17 : 1});
  expect(state.filter((entry: {id: string}) => entry.id.startsWith('new-'))).toEqual([
    {id:winner, at:600, owner:'guest', outcome:'catch', count:2}
  ]);
  await second.close();
});

type Links = {copy: string[]; share: string[]};
function withoutCamera(value: string) {
  const link = new URL(value), card = link.searchParams.get('card');
  // Both carriers matter: the query is what a messaging app keeps if it drops the fragment.
  expect(card).toMatch(/\.m1-[\d-]+$/);
  expect(link.hash).toMatch(/~m1-[\d-]+$/);
  link.searchParams.set('card', card!.replace(/\.m1-[\d-]+$/, ''));
  link.hash = link.hash.replace(/~m1-[\d-]+$/, '');
  return link.href;
}
async function adjustMap(page: Page, site: GuestOrigin) {
  await page.goto(mapURL(site));
  const chart = page.locator('#chart');
  await expect(chart).toHaveAttribute('data-span', /\d/);
  const span = await chart.getAttribute('data-span');
  await page.getByRole('button', {name: 'Zoom in'}).click();
  await expect(chart).not.toHaveAttribute('data-span', span!);
}
async function shareMap(page: Page) {
  await page.evaluate(() => {
    const links = (window as unknown as {links: Links}).links;
    links.copy.length = links.share.length = 0;
  });
  await page.getByRole('button', {name: 'Share or save map'}).click();
  const copy = page.getByRole('dialog').getByRole('button', {name: 'Copy link'});
  await copy.click();
  const read = () => page.evaluate(() => (window as unknown as {links: Links}).links);
  await expect.poll(async () => (await read()).copy.length).toBe(1);
  await page.getByRole('dialog').locator('[data-do="sharePlan"]').click();
  await expect.poll(async () => (await read()).share.length).toBe(1);
  const result = await read();
  await page.keyboard.press('Escape');
  await expect(copy).toBeHidden();
  return [result.copy[0]!, result.share[0]!];
}

test.describe('guest map links with a private log', () => {
  // Block the worker so the missing-module case really reaches a 404, without a cached copy.
  test.use({serviceWorkers:'block'});
  test.beforeEach(async ({context}) => {
    await context.addInitScript(() => {
      const links: Links = {copy:[], share:[]};
      Object.assign(window, {links});
      Object.defineProperty(navigator, 'clipboard', {value:{writeText:async (url: string) => { links.copy.push(url); }}});
      Object.defineProperty(navigator, 'share', {value:async ({url}: ShareData) => { if (url) links.share.push(url); }});
    });
  });

  test('copy and native share drop the camera for a nearby catch saved after this tab opened', async ({page, context, site}) => {
    await adjustMap(page, site);
    const before = await shareMap(page);
    expect(before[1]).toBe(before[0]);
    const plain = withoutCamera(before[0]!);

    const writer = await context.newPage();
    await adjustMap(writer, site);
    const focus = await page.locator('#chart').getAttribute('data-focus');
    expect(focus).toMatch(/^[\d.]+,[\d.]+$/);
    await expect(writer.locator('#chart')).toHaveAttribute('data-focus', focus!);
    const bar = logBar(writer);
    await bar.getByRole('button', {name:'Log a catch now'}).click();
    await bar.getByRole('button', {name:'Chart center'}).click();
    await expect(bar).toContainText('On this device · chart center');
    const position = await writer.evaluate(async module => {
      const {journal} = await import(module);
      const [entry] = await journal('guest').list();
      return entry.pos as {lat:number; lon:number};
    }, await logModule(site.scope));
    expect(Number.isFinite(position.lat) && Number.isFinite(position.lon)).toBe(true);
    await writer.close();

    const actual = await shareMap(page);
    expect(actual).toEqual([plain, plain]);
    for (const link of actual) {
      expect(decodeURIComponent(link)).not.toContain(String(position.lat));
      expect(decodeURIComponent(link)).not.toContain(String(position.lon));
    }
  });

  for (const unavailable of ['storage','module'] as const) {
    test(`copy and native share drop the adjusted camera when log ${unavailable} is unavailable`, async ({page, context, site}) => {
      const control = await context.newPage();
      await adjustMap(control, site);
      const [publicCamera] = await shareMap(control);
      const plain = withoutCamera(publicCamera!);
      await control.close();

      let missing = 0;
      if (unavailable === 'storage') {
        await page.addInitScript(() => {
          const open = IDBFactory.prototype.open;
          IDBFactory.prototype.open = function (name, version) {
            if (name === 'sc-trip-log') throw new DOMException('Test storage refusal', 'SecurityError');
            return open.call(this, name, version);
          };
        });
      } else {
        await page.route(site.origin + await logModule(site.scope), route => { missing++; return route.fulfill({status:404}); });
      }
      await adjustMap(page, site);
      expect(await shareMap(page)).toEqual([plain, plain]);
      if (unavailable === 'storage') await expect(logBar(page)).toContainText('needs browser storage');
      else expect(missing).toBeGreaterThan(0);
    });
  }
});
