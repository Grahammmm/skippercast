// SCB-12: prove the real built bootstrap downloads independently, without timing sleeps.
import {test, expect} from './fixtures.ts';
import {readFile} from 'node:fs/promises';
import type {Page} from '@playwright/test';
import {stubLiveFeeds} from '../scripts/measure_startup.mjs';

const MAIN = /\/assets\/main\.[0-9a-f]{10}\.js$/;
const LIBRARY = /\/assets\/maplibre-gl\.[0-9a-f]{10}\.js$/;
const TELEMETRY = /\/assets\/telemetry\.[0-9a-f]{10}\.js$/;

/** The attributes of each `<link>` in a built page, so their order and spacing do not matter. */
const linkTags = (html: string): Record<string, string | undefined>[] => [...html.matchAll(/<link\s[^>]*>/g)].map(([tag]) =>
  Object.fromEntries([...tag.slice('<link'.length).matchAll(/([^\s=<>"'/]+)(?:\s*=\s*"([^"]*)")?/g)].map(([, name, value]) => [name, value ?? ''])));

test('AGE-11016: landing and advisor retain the shared telemetry preload', async () => {
  const built = (file: string) => readFile(new URL(`../dist/client/${file}`, import.meta.url), 'utf8');
  const {build} = JSON.parse(await built('precache.json'));
  const manifest = JSON.parse(await built('.vite/manifest.json'));
  const optional = manifest['../web/telemetry.ts?app'].file;
  expect(`/${optional}`).toMatch(TELEMETRY);
  expect(manifest['../web/app/main.tsx'].imports.filter((key: string) => manifest[key].dynamicImports?.includes('../web/telemetry.ts?app'))).toEqual([expect.stringMatching(/^_day-verdicts\.[0-9a-f]{10}\.js$/)]);
  const shared = (name: string) => (manifest[`${name}.html`].imports as string[])
    .map(key => manifest[key].file).filter(file => TELEMETRY.test(`/${file}`));
  const landing = shared('landing');
  expect(landing).toHaveLength(1);
  expect(landing[0]).not.toBe(optional);
  expect(shared('chat')).toEqual(landing);
  for (const page of ['landing', 'chat']) {
    const html = await built(`${page}.${build}.html`);
    const preloads = linkTags(html).filter(link => link.href === `./${landing[0]}`);
    expect(preloads).toHaveLength(1);
    expect(preloads[0].rel).toBe('modulepreload');
    expect(['', 'anonymous']).toContain(preloads[0].crossorigin);
    expect(html).not.toContain(optional);
  }
});

async function localBeacons(page: Page) {
  await page.addInitScript(() => {
    const batches: string[] = [];
    Object.defineProperty(window, 'testBeaconBodies', {value: batches});
    Object.defineProperty(navigator, 'sendBeacon', {value: (_url: string, body: string) => { batches.push(body); return true; }});
  });
  return () => page.evaluate(() => {
    dispatchEvent(new PageTransitionEvent('pagehide'));
    return (window as Window & {testBeaconBodies: string[]}).testBeaconBodies.flatMap(body => JSON.parse(body).events);
  });
}

/** By design the app skips telemetry that takes over 150 ms to load (web/optional-telemetry.ts). A busy runner takes
 * longer, so a test that needs telemetry waits for it here. */
async function waitForTelemetry(page: Page) {
  await page.addInitScript(() => {
    const timer = window.setTimeout;
    window.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => timer(run, ms === 150 ? 15_000 : ms, ...rest)) as typeof setTimeout;
  });
}

test('SCB-12: Chart library starts before a held shell finishes, with one library request', async ({page, v2}) => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let libraryRequests = 0;
  page.on('request', request => { if (LIBRARY.test(request.url())) libraryRequests++; });
  await page.route(MAIN, async route => { await held; await route.continue(); });
  const main = page.waitForRequest(MAIN), library = page.waitForRequest(LIBRARY);
  try {
    await page.goto(v2.url('app', {region: 'morro-bay'}), {waitUntil: 'commit'});
    await Promise.all([main, library]);
    await expect(page.locator('.app-chart')).toHaveCount(0, {timeout: 1000});
  } finally { release(); }
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  expect(libraryRequests).toBe(1);
});

test('SCB-12: a failed early library still opens the shell and the normal map failure panel', async ({page, v2}) => {
  await page.route(LIBRARY, route => route.abort('failed'));
  await v2.open('app', {region: 'morro-bay'});
  await expect(page.locator('.app-location')).toContainText('Morro Bay');
  await expect(page.locator('.app-stage-failed')).toBeVisible();
  await expect(page.locator('.app-stage-failed button')).toBeVisible();
});

test('AGE-11016: missing telemetry still opens the chart', async ({page, v2}) => {
  let reads = 0;
  await page.route(TELEMETRY, route => { reads++; return route.abort('blockedbyclient'); });
  await v2.open('app', {region: 'morro-bay', port: 'morro-bay'});
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  expect(reads).toBe(1);
});

test('AGE-11016: blocking every first-party telemetry or analytics path still opens the chart', async ({page, v2, baseURL}) => {
  const origin = new URL(baseURL!).origin;
  const blocked: string[] = [];
  await page.route(u => u.origin === origin && /telemetry|analytics/i.test(u.pathname), route => {
    blocked.push(new URL(route.request().url()).pathname);
    return route.abort('blockedbyclient');
  });
  await v2.open('app', {region: 'morro-bay', port: 'morro-bay'});
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  expect(blocked).toEqual([expect.stringMatching(TELEMETRY)]);
});

test('AGE-11016: missing app code still shows the connection fallback', async ({page, v2}) => {
  await page.route(MAIN, route => route.abort('failed'));
  await v2.open('app', {region: 'morro-bay', port: 'morro-bay'});
  await expect(page.locator('#map-start')).toContainText('The map could not open. Check your connection');
  await expect(page.locator('.app-chart')).toHaveCount(0);
});

test('AGE-11016: healthy startup loads one telemetry asset and records one local map view', async ({page, v2}) => {
  const assets = new Set<string>();
  await page.route(TELEMETRY, route => { assets.add(new URL(route.request().url()).pathname); return route.continue(); });
  await waitForTelemetry(page);
  const flush = await localBeacons(page);
  await v2.open('app', {region: 'morro-bay', port: 'morro-bay'});
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  const views = (await flush()).filter(event => event.name === 'map_viewed');
  expect([...assets]).toEqual([expect.stringMatching(TELEMETRY)]);
  expect(views).toEqual([{type: 'funnel', name: 'map_viewed', region: 'morro-bay'}]);
});

test('AGE-11016: the chart opens before stalled telemetry and does not send late events', async ({page, v2}) => {
  const flush = await localBeacons(page);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  await page.route(TELEMETRY, async route => { reads++; await held; await route.continue(); });
  const requested = page.waitForRequest(TELEMETRY);
  try {
    await page.goto(v2.url('app', {region: 'morro-bay'}), {waitUntil: 'commit'});
    await requested;
    await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  } finally { release(); }
  await page.waitForLoadState('networkidle');
  expect(await flush()).toEqual([]);
  expect(reads).toBe(1);
});

for (const [signal, value] of [['globalPrivacyControl', true], ['doNotTrack', '1']] as const) {
  test(`AGE-11016: ${signal} opt-out opens the chart without downloading telemetry`, async ({page, v2}) => {
    const flush = await localBeacons(page);
    await page.addInitScript(([key, setting]) => Object.defineProperty(navigator, key, {value: setting}), [signal, value] as const);
    let reads = 0;
    await page.route(TELEMETRY, route => { reads++; return route.abort('blockedbyclient'); });
    await v2.open('app', {region: 'morro-bay'});
    await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
    expect(reads).toBe(0);
    expect(await flush()).toEqual([]);
  });
}

for (const mode of ['allowed', 'blocked', 'throwing']) {
  test.describe(`telemetry ${mode}`, () => {
    test.use({serviceWorkers: mode === 'blocked' ? 'allow' : 'block'});
    test('AGE-11016: saving a region works', async ({page, context, v2, isMobile}) => {
      const flush = await localBeacons(page);
      if (mode !== 'blocked') await waitForTelemetry(page);
      await stubLiveFeeds(page);
      await page.addInitScript(() => localStorage.setItem('skippercast-profile-v1', 'boat'));
      let reads = 0;
      await page.route(TELEMETRY, route => {
        reads++;
        if (mode === 'blocked') return route.abort('blockedbyclient');
        if (mode === 'throwing') return route.fulfill({contentType: 'text/javascript', body: `
          export function initTelemetry() { return {track(name) {
            if (name === 'offline_saved') {
              document.documentElement.dataset.testTrackThrew = name;
              throw new Error('synthetic analytics failure after committing the save');
            }
          }}; }
        `});
        return route.continue();
      });
      const map = {region: 'morro-bay', presentation: 'chart'};
      await v2.open('app', map);
      if (isMobile) await page.locator('.ui-sheet-handle').press('End');
      await page.locator('.app-account-trigger').click();
      await page.locator('.app-account-panel').getByRole('button', {name: 'Save for offline'}).click();
      const dialog = page.getByRole('dialog', {name: 'Save for offline'});
      await dialog.getByRole('button', {name: 'Save Morro Bay & Avila for offline'}).click();
      // Wait for a terminal outcome so a failed save reports its reason immediately.
      const result = dialog.getByRole('status').first();
      await expect(result).toContainText(/Saved Morro Bay & Avila ·|[Ss]aved regions are unchanged/, {timeout: 45_000});
      await expect(result).toContainText('Saved Morro Bay & Avila ·');
      const events = (await flush()).filter(event => event.name === 'offline_saved');
      expect(events).toEqual(mode === 'allowed' ? [{type: 'funnel', name: 'offline_saved', region: 'morro-bay'}] : []);
      expect(reads).toBe(1);
      if (mode === 'throwing') await expect(page.locator('html')).toHaveAttribute('data-test-track-threw', 'offline_saved');
      const pack = await page.evaluate(async () => {
        const name = (await caches.keys()).find(key => key.startsWith('sc-pack-v2:morro-bay:'));
        if (!name) throw new Error('No saved region pack');
        return (await (await caches.open(name)).keys()).map(request => new URL(request.url).pathname);
      });
      expect(pack.some(path => MAIN.test(path))).toBe(true);
      expect(pack.some(path => TELEMETRY.test(path))).toBe(false);
      if (mode === 'blocked') {
        await page.waitForFunction(() => !!navigator.serviceWorker?.controller, null, {timeout: 30_000});
        await page.close();
        await context.setOffline(true);
        const fresh = await context.newPage();
        const response = await fresh.goto(v2.url('app', map));
        expect(response?.fromServiceWorker()).toBe(true);
        await expect(fresh.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
      }
    });
  });
}
