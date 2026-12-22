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

/** What is on the page at one instant, read once (no retries), so a blank capture cannot pass later. */
interface PaintState {splash: boolean; title: string; line: string; outline: number; rootText: number}
/** The first contentful paint. `served`: the shell was already in the parsed page, before any app script ran. */
interface FirstPaint extends PaintState {served: boolean}
type PaintWindow = Window & {paintState: () => PaintState; served?: boolean; paints: string[]; firstPaint?: FirstPaint};

/**
 * Record the state at the first contentful paint, from inside the page. The stylesheet blocks rendering, so
 * before that paint there is nothing on screen to judge, however long a busy runner takes to get there.
 */
async function watchFirstPaint(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as PaintWindow;
    w.paintState = () => {
      const splash = document.querySelector('main.splash');
      const root = document.getElementById('root');
      return {
        splash: !!splash,
        title: splash?.querySelector('h1')?.textContent?.trim() ?? '',
        line: splash?.querySelector('p')?.textContent?.trim() ?? '',
        outline: splash ? parseFloat(getComputedStyle(splash, '::after').height) || 0 : 0,
        rootText: (root?.innerText ?? '').trim().length,
      };
    };
    // "interactive" comes after the HTML is parsed and before module scripts run.
    document.addEventListener('readystatechange', () => { w.served ??= !!document.querySelector('main.splash h1'); });
    // Read the observer's entries: the fixed test clock (page.clock) empties performance.getEntries().
    w.paints = [];
    new PerformanceObserver(list => {
      w.paints.push(...list.getEntries().map(entry => entry.name));
      if (!w.firstPaint && w.paints.includes('first-contentful-paint')) w.firstPaint = {...w.paintState(), served: !!w.served};
    }).observe({type: 'paint', buffered: true});
  });
}
const paintState = (page: Page) => page.evaluate(() => (window as unknown as PaintWindow).paintState());
const firstPaint = (page: Page) => page.evaluate(() => (window as unknown as PaintWindow).firstPaint ?? null);
/** Not blank: the loading shell with its name, line and drawn outline, or an already rendered trip. */
const painted = (s: PaintState) => s.splash ? s.title === 'SkipperCast' && /Opening|Abriendo/.test(s.line) && s.outline > 100 : s.rootText > 0;
const shellFirst = (s: FirstPaint | null) => !!s && s.served && painted(s);

test('F29 the first paint on a throttled phone shows the app shell, not a blank page', async ({page}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  const scope = await guest(page);
  await watchFirstPaint(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', {rate: THROTTLED_MOBILE.cpu});
  await cdp.send('Network.emulateNetworkConditions', {offline: false, latency: THROTTLED_MOBILE.latency,
    downloadThroughput: THROTTLED_MOBILE.downloadThroughput, uploadThroughput: THROTTLED_MOBILE.uploadThroughput});
  // Hold the forecast so the loading state stays on screen for both captures.
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**' + scope + 'data/san-diego*.json', async route => { await held; await route.fallback(); });
  await page.route('**' + scope + 'data/south*.json', async route => { await held; await route.fallback(); });
  await page.goto(scope + '?place=san-diego', {waitUntil: 'commit'});
  // Wait for the paint, not for a time. The state was recorded once, at that paint, so waiting cannot improve it.
  await expect.poll(() => firstPaint(page), {message: 'the page never painted any content'}).not.toBeNull();
  const first = await firstPaint(page);
  await info.attach('first-paint.json', {body: JSON.stringify(first), contentType: 'application/json'});
  await info.attach('first-paint.png', {body: await page.screenshot(), contentType: 'image/png'});
  expect(shellFirst(first), `first paint: ${JSON.stringify(first)}`).toBe(true);
  // The page does not go blank after that while the forecast is still loading.
  await page.waitForTimeout(400);
  const later = await paintState(page);
  await info.attach('still-loading.png', {body: await page.screenshot(), contentType: 'image/png'});
  expect(painted(later), `400 ms after the first paint: ${JSON.stringify(later)}`).toBe(true);
  release();
});

// Negative controls for F29: the same first-paint record rejects pages that open blank or half drawn.
test('F29 the first-paint check rejects a blank page', async ({page}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  const scope = await guest(page);
  await watchFirstPaint(page);
  const styled = '<style>body{background:#062f39}.splash::after{content:"";display:block;height:300px}</style>';
  const splash = '<main class="splash"><h1>SkipperCast</h1><p>Opening your coast…</p></main>';
  let body = '';
  await page.route('**' + scope, route => route.fulfill({contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width">' + body}));

  // Never any content: the browser draws its background and nothing else.
  body = styled + '<div id="root"></div>';
  await page.goto(scope);
  await expect.poll(() => page.evaluate(() => (window as unknown as PaintWindow).paints)).toEqual(['first-paint']);
  expect(await paintState(page)).toEqual({splash: false, title: '', line: '', outline: 0, rootText: 0});
  expect(shellFirst(await firstPaint(page))).toBe(false);

  // Blank until a script draws the shell: complete when it appears, but the served page was empty.
  body = styled + `<div id="root"></div><script type="module">document.getElementById('root').innerHTML = '${splash.replaceAll('</', '<\\/')}'</script>`;
  await page.goto(scope);
  await expect.poll(() => firstPaint(page)).toMatchObject({splash: true, outline: 300, served: false});
  expect(painted(await paintState(page))).toBe(true);
  expect(shellFirst(await firstPaint(page))).toBe(false);

  // A splash without its outline (the skeleton missing) is not enough either.
  body = `<div id="root">${splash}</div>`;
  await page.goto(scope);
  await expect.poll(() => firstPaint(page)).toMatchObject({splash: true, outline: 0, served: true});
  expect(shellFirst(await firstPaint(page))).toBe(false);

  // And the check does accept the same shell once its outline is drawn.
  body = styled + `<div id="root">${splash}</div>`;
  await page.goto(scope);
  await expect.poll(() => firstPaint(page)).not.toBeNull();
  expect(shellFirst(await firstPaint(page))).toBe(true);
});

/** Computed ::after of the splash and of its first line: the skeleton and progress bar. */
function splashMotion(page: Page) {
  return page.evaluate(() => {
    const splash = document.querySelector('main.splash')!, line = splash.querySelector('p');
    const after = getComputedStyle(splash, '::after'), bar = line ? getComputedStyle(line, '::after') : null;
    return {skeleton: after.content, skeletonAnimation: after.animationName, bar: bar?.content ?? 'none', barAnimation: bar?.animationName ?? 'none'};
  });
}
const still = {skeleton: 'none', skeletonAnimation: 'none', bar: 'none', barAnimation: 'none'};

// The loading skeleton and progress bar belong to loading only. A failure screen asks the guest
// to act, so it must not suggest that recovery is under way.
test('F29 the Coast unavailable screen shows no loading skeleton or progress bar', async ({page}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  const scope = await guest(page);
  await page.route('**' + scope + 'data/places.json', route => route.fulfill({status: 503}));
  for (const lang of ['en', 'es']) {
    await page.goto(scope + '?place=morro-bay&lang=' + lang);
    const retry = page.locator('main.splash [data-do="reload"]');
    await expect(retry).toBeVisible();
    await expect(page.locator('main.splash h1')).toHaveText(lang === 'es' ? 'Costa no disponible' : 'Coast unavailable');
    expect(await splashMotion(page), lang).toEqual(still);
  }
});

test('F29 the Spanish load failure screen shows no loading skeleton or progress bar', async ({page}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  const scope = await guest(page);
  await page.route(new RegExp(scope.replaceAll('/', '\\/') + 'spanish\\.[0-9a-f]{16}\\.js$'), route => route.fulfill({status: 503}));
  await page.goto(scope + '?place=morro-bay&lang=es');
  await expect(page.locator('main.splash [data-do="english"]')).toBeVisible();
  expect(await splashMotion(page)).toEqual(still);
});

// Positive control for the two tests above: the same reading sees the skeleton while loading.
test('F29 the loading splash keeps its skeleton and progress bar', async ({page}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  const scope = await guest(page);
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**' + scope + 'data/places.json', async route => { await held; await route.fallback(); });
  await page.goto(scope + '?place=morro-bay', {waitUntil: 'commit'});
  await expect(page.locator('main.splash h1')).toHaveText('SkipperCast');
  const loading = await splashMotion(page);
  release();
  expect(loading.skeleton).toBe('""');
  expect(loading.bar).toBe('""');
  expect(loading.skeletonAnimation).toBe('splash-wait');
  expect(loading.barAnimation).toBe('splash-bar');
});
