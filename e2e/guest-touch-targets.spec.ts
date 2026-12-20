// AGE-6431 (F25, F29): the guest app's main screens at phone width.
// F25: every visible control (links, buttons, summaries, fields) has at least a
// 44 x 44 CSS px hit area on Trip, Port, Places and the About sheet, in English
// and Spanish. F29: on a throttled phone the first paint already shows the app
// name, the loading line and the trip outline, never a blank page.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Page} from '@playwright/test';
import {test, expect, THROTTLED_MOBILE} from './fixtures.ts';

const dist = join(import.meta.dirname, '..', 'dist');
const start = Date.parse('2026-12-18T15:00:00Z') / 1000;
const MIN = 44;

async function guest(page: Page) {
  const source = await readFile(join(dist, 'server/edition.mjs'), 'utf8');
  const {scope, staticFiles, html} = JSON.parse(source.slice('export default '.length).trim().slice(0, -1));
  await page.clock.setFixedTime(new Date((start - 3600) * 1000));
  await page.route('**' + scope + '**', async route => {
    const key = new URL(route.request().url()).pathname.slice(scope.length);
    if (!key || (!key.includes('.') && !key.includes('/'))) return route.fulfill({contentType: 'text/html', body: html});
    const region = key.match(/^data\/([a-z-]+)\.json$/);
    if (region && !staticFiles.includes(key)) {
      // A synthetic saved forecast (values invented) so every screen renders offline.
      const point = {seaAt: start - 3600, windAt: start - 3600, hours: [0, 1, 2, 3, 4, 5].map(i => [start + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
      return route.fulfill({json: {id: region[1], saved: start - 3600, points: {central: point, north: point, south: point}, buoys: [], zones: [], tides: {}}});
    }
    if (!staticFiles.includes(key)) return route.fulfill({status: 404});
    return route.fulfill({path: join(dist, 'client', scope, key)});
  });
  return scope as string;
}

/** Visible controls smaller than 44 x 44 px, in the open sheet when there is one. */
function smallControls(page: Page) {
  return page.evaluate(min => {
    const within = document.querySelector('#sheet[open]') || document;
    return [...within.querySelectorAll('a[href], button, summary, select, input:not([type=hidden]), [role=button]')]
      .filter(e => !e.closest('[hidden], .skip') && getComputedStyle(e).visibility !== 'hidden')
      .map(e => ({e, r: e.getBoundingClientRect()}))
      .filter(({r}) => r.width && r.height && (r.width < min || r.height < min))
      .map(({e, r}) => `${e.tagName} "${(e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 40)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
  }, MIN);
}

const SCREENS: [string, string, string?][] = [
  ['Trip', '?place=morro-bay'],
  ['Port', '?place=morro-bay&view=port'],
  ['Port without a fleet total', '?place=shelter-cove&view=port'],
  ['Port with an operator list', '?place=san-diego&view=port'],
  ['Places', '?view=places'],
  ['About sheet', '?place=morro-bay', '[data-do="sources"]'],
];

for (const lang of ['en', 'es']) {
  for (const [name, query, open] of SCREENS) {
    test(`F25 ${name} (${lang}) controls have a 44 px hit area at 390 px`, async ({page}) => {
      test.skip(test.info().project.name !== 'phone', 'Measured at the 390 px phone width');
      const scope = await guest(page);
      await page.goto(scope + query + (query.includes('?') ? '&' : '?') + 'lang=' + lang);
      await expect(page.locator('.splash')).toHaveCount(0);
      if (open) {
        await page.locator(open + ':visible').first().click();
        await expect(page.locator('#sheet[open]')).toBeVisible();
        // Open the collapsed credits too, so their links are measured.
        const closed = page.locator('#sheet details:not([open]) > summary:visible');
        for (let n = await closed.count(); n > 0; n--) await closed.first().click();
      }
      expect(await smallControls(page)).toEqual([]);
    });
  }
}

test('F29 the first paint on a throttled phone shows the app shell, not a blank page', async ({page}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  const scope = await guest(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', {rate: THROTTLED_MOBILE.cpu});
  await cdp.send('Network.emulateNetworkConditions', {offline: false, latency: THROTTLED_MOBILE.latency,
    downloadThroughput: THROTTLED_MOBILE.downloadThroughput, uploadThroughput: THROTTLED_MOBILE.uploadThroughput});
  // Hold the forecast so the loading state stays on screen for both captures.
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**' + scope + 'data/san-diego*.json', async route => { await held; await route.fallback(); });
  await page.route('**' + scope + 'data/south*.json', async route => { await held; await route.fallback(); });
  const opened = Date.now();
  await page.goto(scope + '?place=san-diego', {waitUntil: 'commit'});
  for (const at of [100, 500]) {
    await page.waitForTimeout(Math.max(0, at - (Date.now() - opened)));
    const shot = await page.screenshot();
    await info.attach(`first-paint-${at}ms.png`, {body: shot, contentType: 'image/png'});
    const splash = page.locator('main.splash');
    if (await splash.count()) {
      await expect(splash.locator('h1')).toHaveText('SkipperCast');
      await expect(splash.locator('p')).toContainText(/Opening|Abriendo/);
      // The trip outline is drawn by the stylesheet itself, before any script runs.
      const outline = await splash.evaluate(e => getComputedStyle(e, '::after').height);
      expect(parseFloat(outline)).toBeGreaterThan(100);
    } else {
      // The trip already rendered from what was saved: that is not blank either.
      await expect(page.locator('#root')).not.toBeEmpty();
    }
  }
  release();
});
