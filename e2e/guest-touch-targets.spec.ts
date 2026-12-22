// AGE-6431 (F25, F29): the guest app's main screens at phone width.
// F25: every visible control (links, buttons, summaries, fields) has at least a
// 44 x 44 CSS px hit area on Trip, Port, Places and the About sheet, in English
// and Spanish. F29: on a throttled phone the first paint already shows the app
// name, the loading line and the trip outline, never a blank page.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import type {Browser, Page} from '@playwright/test';
import {test, expect, THROTTLED_MOBILE} from './fixtures.ts';

const dist = join(import.meta.dirname, '..', 'dist');
const start = Date.parse('2026-12-18T15:00:00Z') / 1000;
const MIN = 44;

async function guest(page: Page, change: (html: string) => string = html => html) {
  const source = await readFile(join(dist, 'server/edition.mjs'), 'utf8');
  const {scope, staticFiles, html} = JSON.parse(source.slice('export default '.length).trim().slice(0, -1));
  await page.clock.setFixedTime(new Date((start - 3600) * 1000));
  await page.route('**' + scope + '**', async route => {
    const key = new URL(route.request().url()).pathname.slice(scope.length);
    if (!key || (!key.includes('.') && !key.includes('/'))) return route.fulfill({contentType: 'text/html', body: change(html)});
    const region = key.match(/^data\/([a-z-]+)\.json$/);
    if (key === 'baseline.css') return route.fulfill({contentType: 'text/css', body: ':root{}'});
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

// F29 is judged on the frames the browser really drew, taken from its own trace, not on the DOM: a script can change
// the page between a paint and any observer that hears about it.
interface Frame {ms: number; jpeg: string}
interface Opening {firstPaint: number; frames: Frame[]}
/** Where the shell's parts are, as shares of the screen. */
interface Box {x: number; y: number; w: number; h: number}
type Boxes = Record<'title' | 'line' | 'card', Box>;
type Variant = (html: string) => string;
const CHECKPOINTS = [100, 500];
const STYLESHEET = /<link rel="stylesheet" href="([^"]+)">/;

/** Open the guest app on a throttled phone, with its forecast held back, and return every frame drawn from the navigation on. */
async function record(browser: Browser, {change = h => h, cssDelay = 0}: {change?: Variant; cssDelay?: number} = {}) {
  const context = await browser.newContext({viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true, colorScheme: 'dark', serviceWorkers: 'block'});
  const page = await context.newPage();
  try {
    const scope = await guest(page, change);
    // Never answered, so the loading shell stays up for the whole recording.
    await page.route(new RegExp(`${scope}data/(?:san-diego|south)[a-z-]*\\.json`), () => {});
    if (cssDelay) await page.route(`**${scope}style*.css`, async route => { await new Promise(resolve => setTimeout(resolve, cssDelay)); await route.fallback(); });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', {rate: THROTTLED_MOBILE.cpu});
    await cdp.send('Network.emulateNetworkConditions', {offline: false, latency: THROTTLED_MOBILE.latency,
      downloadThroughput: THROTTLED_MOBILE.downloadThroughput, uploadThroughput: THROTTLED_MOBILE.uploadThroughput});
    await browser.startTracing(page, {categories: ['loading', 'blink.user_timing', 'devtools.timeline', 'disabled-by-default-devtools.screenshot']});
    let events: {name: string; ts: number; args: {snapshot?: string; data?: {documentLoaderURL?: string}}}[];
    try {
      await page.goto(`http://localhost:${process.env.E2E_PORT || '8787'}${scope}?place=san-diego`, {waitUntil: 'commit'});
      await page.waitForFunction(() => new Promise(resolve => new PerformanceObserver(() => resolve(true)).observe({type: 'paint', buffered: true})));
      await page.waitForTimeout(CHECKPOINTS.at(-1)! + 200);
    } finally { events = JSON.parse((await browser.stopTracing()).toString()).traceEvents; }
    const start = events.find(e => e.name === 'navigationStart' && e.args.data?.documentLoaderURL?.includes(scope))!.ts;
    const at = (e: {ts: number}) => (e.ts - start) / 1000;
    const opening: Opening = {firstPaint: at(events.find(e => e.name === 'firstPaint' && e.ts >= start)!),
      frames: events.filter(e => e.name === 'Screenshot' && e.ts >= start).map(e => ({ms: at(e), jpeg: e.args.snapshot!})).sort((a, b) => a.ms - b.ms)};
    const boxes = await page.evaluate(() => {
      const splash = document.querySelector('main.splash'), h1 = splash?.querySelector('h1'), p = splash?.querySelector('p');
      if (!splash || !h1 || !p) return null;
      const after = getComputedStyle(splash, '::after'), text = p.getBoundingClientRect(), gap = parseFloat(getComputedStyle(splash).rowGap) || 0;
      const share = (x: number, y: number, w: number, h: number) => ({x: x / innerWidth, y: y / innerHeight, w: w / innerWidth, h: h / innerHeight});
      const box = (r: DOMRect) => share(r.x, r.y, r.width, r.height), width = parseFloat(after.width), height = parseFloat(after.height);
      return {title: box(h1.getBoundingClientRect()), line: box(text), card: share((innerWidth - width) / 2, text.bottom + gap, width, height)};
    });
    return {opening, boxes};
  } finally { await context.close(); }
}

/** For each frame, the parts of the shell that are missing from its pixels ([] is a complete shell). */
async function missing(browser: Browser, frames: Frame[], boxes: Boxes) {
  const page = await browser.newPage();
  try {
    return await page.evaluate(async ({jpegs, boxes}) => Promise.all(jpegs.map(async jpeg => {
      const bytes = Uint8Array.from(atob(jpeg), c => c.charCodeAt(0)), image = await createImageBitmap(new Blob([bytes], {type: 'image/jpeg'}));
      const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
      canvas.drawImage(image, 0, 0);
      const light = (x: number, y: number, w: number, h: number) => {
        const d = canvas.getImageData(Math.round(x * image.width), Math.round(y * image.height), Math.max(1, Math.round(w * image.width)), Math.max(1, Math.round(h * image.height))).data;
        return Array.from({length: d.length / 4}, (_, i) => (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3);
      };
      // Share of a box that differs from the page background, read just left of the title.
      const ground = light(0.02, boxes.title.y, 0.03, 0.01).reduce((a, b) => a + b) / light(0.02, boxes.title.y, 0.03, 0.01).length;
      const ink = (box: {x: number; y: number; w: number; h: number}, by: number) => { const all = light(box.x, box.y, box.w, box.h); return all.filter(v => Math.abs(v - ground) > by).length / all.length; };
      return [ink(boxes.title, 60) > 0.05 ? '' : 'name', ink(boxes.line, 30) > 0.02 ? '' : 'loading line', ink(boxes.card, 5) > 0.5 ? '' : 'trip outline'].filter(Boolean);
    })), {jpegs: frames.map(frame => frame.jpeg), boxes});
  } finally { await page.close(); }
}

/** The first frame the page itself drew: the one nearest its first paint, as the trace stamps a frame a few ms either side of it. */
const firstFrame = ({frames, firstPaint}: Opening) => frames.reduce<Frame | undefined>((near, frame) => near && Math.abs(near.ms - firstPaint) <= Math.abs(frame.ms - firstPaint) ? near : frame, undefined);
/** The frame on screen `ms` after the navigation. */
const shownAt = (opening: Opening, ms: number) => opening.frames.filter(frame => frame.ms <= ms).at(-1);
/** What is wrong with one opening; `ready` is the soonest this browser can draw the shell (baseline). */
async function openingFaults(browser: Browser, opening: Opening, boxes: Boxes, ready: number) {
  const first = firstFrame(opening);
  const looks: [string, Frame | undefined][] = [['first frame', first], ...CHECKPOINTS.map((ms): [string, Frame | undefined] => [`${ms} ms`, shownAt(opening, ready + ms)])];
  const drawn = looks.filter((look): look is [string, Frame] => !!look[1]), parts = await missing(browser, drawn.map(([, frame]) => frame), boxes);
  return looks.map(([name, frame]) => { const lacks = frame ? parts[drawn.findIndex(([n]) => n === name)] : ['any frame']; return lacks.length ? `${name}: no ${lacks.join(', ')}` : ''; }).filter(Boolean);
}
/** The guest page with its styles inline, so only what is left in the HTML can hold up drawing. */
const inlined: Variant = html => {
  const css = readFileSync(join(dist, 'client', html.match(STYLESHEET)![1]), 'utf8').replace(/@import[^;]*;/g, '');
  return html.replace(new RegExp(STYLESHEET, 'g'), (link, _href, at) => at === html.search(STYLESHEET) ? `<style>${css}</style>` : '');
};
/**
 * The soonest this browser, as busy as it is now, can draw the shell: the same page and the same module scripts, waiting for
 * one small stylesheet that is answered at once. Anything else that would hold up drawing is taken out.
 */
const soonest: Variant = html => inlined(html).replace(/<script(?![^>]*type="(?:module|application\/ld\+json)")[\s\S]*?<\/script>/g, '')
  .replace('</head>', `<link rel="stylesheet" href="${html.match(STYLESHEET)![1].replace(/[^/]*$/, 'baseline.css')}"></head>`);
async function baseline(browser: Browser) {
  const {opening, boxes} = await record(browser, {change: soonest});
  expect(boxes, 'the guest page has a loading shell').not.toBeNull();
  return {ready: opening.firstPaint, boxes: boxes!};
}

test('F29 a throttled phone shows the app shell from the first frame, at 100 ms and at 500 ms', async ({browser}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  // A busy runner can only make a paint later. So the soonest of a few openings is compared with the soonest baseline: a page
  // that makes the phone wait is late, or blank, in every one of them.
  let ready = Infinity; const seen: string[] = [];
  for (let opened = 0; opened < 5; opened++) {
    const base = await baseline(browser);
    ready = Math.min(ready, base.ready);
    const {opening} = await record(browser), faults = await openingFaults(browser, opening, base.boxes, ready);
    seen.push(`drawable at ${Math.round(ready)} ms, first paint at ${Math.round(opening.firstPaint)} ms${faults.length ? `; ${faults.join('; ')}` : ''}`);
    const first = firstFrame(opening);
    if (first) await info.attach(`first-frame-${opened + 1}.jpg`, {body: Buffer.from(first.jpeg, 'base64'), contentType: 'image/jpeg'});
    if (!faults.length) { info.annotations.push({type: 'openings', description: seen.join(' | ')}); return; }
  }
  expect(seen, 'every opening was late or incomplete').toEqual([]);
});

// Negative controls for F29: the real guest page, broken in one way each, judged by the same check.
const BROKEN: [string, {change?: Variant; cssDelay?: number}, RegExp][] = [
  ['waits 900 ms for its stylesheet', {cssDelay: 900}, /^100 ms: no /],
  ['waits 2.5 s for its stylesheet', {cssDelay: 2500}, /^100 ms: no .*;500 ms: no /],
  ['opens on its background, then draws a complete shell', {change: html => inlined(html).replace(/<main class="splash">[\s\S]*?<\/main>/, main =>
    `<script>new PerformanceObserver(() => setTimeout(() => { document.getElementById('root').innerHTML = ${JSON.stringify(main).replaceAll('</', '<\\/')}; }, 50)).observe({type: 'paint', buffered: true})</script>`)}, /^first frame: no name, loading line, trip outline/],
  ['never draws anything', {change: html => inlined(html).replace(/<main class="splash">[\s\S]*?<\/main>/, '')}, /^first frame: no name.*;100 ms: .*;500 ms: /],
  ['has no trip outline', {change: html => inlined(html).replace('</head>', '<style>.splash::after{background:none!important;box-shadow:none!important}</style></head>')}, /^first frame: no trip outline;/],
];
for (const [name, broken, expected] of BROKEN) test(`F29 the check fails a page that ${name}`, async ({browser}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  const {ready, boxes} = await baseline(browser), {opening} = await record(browser, broken);
  expect((await openingFaults(browser, opening, boxes, ready)).join(';')).toMatch(expected);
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
