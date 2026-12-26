// AGE-6431 (F25, F29): the guest app's main screens at phone width.
// F25: every visible control (links, buttons, summaries, fields) has at least a
// 44 x 44 CSS px hit area on Trip, Port, Places and the About sheet, in English
// and Spanish. F29: on a throttled phone the first paint already shows the app
// name, the loading line and the trip outline, never a blank page.
import {readFile} from 'node:fs/promises';
import {once} from 'node:events';
import {join} from 'node:path';
import {Worker} from 'node:worker_threads';
import type {Browser, Page, TestInfo} from '@playwright/test';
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
    if (key === 'chain.css') return route.fulfill({contentType: 'text/css', body: `@import "${new URL(route.request().url()).search.slice(1)}";`});
    if (region && !staticFiles.includes(key)) {
      // A synthetic saved forecast (values invented) so every screen renders offline.
      const point = {seaAt: start - 3600, windAt: start - 3600, second: {seaAt: start - 3600, windAt: start - 3600, missing: []}, hours: [0, 1, 2, 3, 4, 5].map(i => [start + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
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
//
// Every opening is judged and none is tried again. Two measures hold it to 100 ms and 500 ms:
// - clockMs, the real time from navigation to the first frame, whatever caused it. A busy runner can add a second to that,
//   so the time the browser spent queueing for a processor is taken off (runner-wait.mjs), as is one round trip. An
//   ideal page still reads 100 to 300 ms here, all of it the browser's own start, so this is the 500 ms deadline.
// - pageMs, the waits and work known to be the page's own (pageTime below). It leaves the browser's start out, so it can
//   also hold the 100 ms limit, which is too fine for the clock.
interface Frame {ms: number; jpeg: string}
/** Where the shell's parts are, as shares of the screen. */
interface Box {x: number; y: number; w: number; h: number}
type Boxes = Record<'title' | 'line' | 'card', Box>;
/** `frames`: from the first one the page drew. No frame: nothing was drawn. */
interface Opening {clockMs: number; pageMs: number; frames: Frame[]; boxes: Boxes | null}
/**
 * `css`: how long the stylesheet takes to come back; one round trip unless given, 0 when the phone already has it.
 * `html`: how long the page itself takes to come back. `unseen`: that wait is kept from pageMs, so only the clock can tell.
 */
interface Variant {change?: (html: string) => string; css?: number; html?: number; unseen?: boolean}
interface Trace {name: string; ph: string; ts: number; dur?: number; tdur?: number; pid: number; tid: number;
  args: {snapshot?: string; source_id?: number; begin_frame_id?: {source_id?: number}; data?: {documentLoaderURL?: string; url?: string; renderBlocking?: string}}}
/** One answer: when the request came in, when it was answered, and how long it was held on purpose. */
interface Answer {url: string; from: number; to: number; held: number; document: boolean}
const CHECKPOINTS = [100, 500], DEADLINE = 500;

/** Processor time a new browser needs for its own first layout and style. On a cold machine it was seen from 30 to 170 ms. */
const OWN_WORK = 100;

/**
 * How long the page itself keeps its first frame waiting: the answers that block drawing, less the one round trip every
 * page with a stylesheet needs, plus the main thread's work beyond OWN_WORK. Work is counted in processor time and an
 * answer by the time it was held, so waiting for a busy runner adds nothing. A blocking script counts by the clock, as
 * it can also wait.
 */
function pageTime(work: Trace[], answers: Answer[]) {
  // The page's own answer is held only by a control, so all of that wait counts.
  const page = answers.filter(answer => answer.document).reduce((sum, {held}) => sum + held, 0);
  let waited = 0, until = -Infinity, longest = 0;
  for (const {from, to, held} of answers.filter(answer => !answer.document).sort((x, y) => x.from - y.from)) {
    // Answers held together are one wait; one asked for after the last came back is another.
    if (from >= until) { waited += longest; longest = 0; }
    longest = Math.max(longest, held); until = Math.max(until, to);
  }
  const busy = work.reduce((sum, e) => sum + (e.name === 'EvaluateScript' ? e.dur || 0
    : /^(ParseHTML|v8\.evaluateModule|UpdateLayoutTree|Layout|PrePaint|Paint|Layerize)$/.test(e.name) ? e.tdur || 0 : 0), 0) / 1000;
  return page + Math.max(0, waited + longest - THROTTLED_MOBILE.latency) + Math.max(0, busy - OWN_WORK);
}

/** Real time from navigation to the first frame, less the time spent queueing for a processor and one round trip. */
function clockTime(from: number, to: number, runner: {ts: number; ms: number}[]) {
  let queued = 0;
  for (const [i, {ts, ms}] of runner.entries()) if (i) queued += Math.max(0, Math.min(ms, (Math.min(ts, to) - Math.max(runner[i - 1].ts, from)) / 1000));
  return (to - from) / 1000 - queued - THROTTLED_MOBILE.latency;
}

/** Open the guest app on a throttled phone, with its forecast held back, and return what was drawn. */
async function open(browser: Browser, {change = h => h, css = THROTTLED_MOBILE.latency, html = 0, unseen = false}: Variant = {}): Promise<Opening> {
  const context = await browser.newContext({viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true, colorScheme: 'dark', serviceWorkers: 'block'});
  const page = await context.newPage();
  try {
    const scope = await guest(page, change), answers: Answer[] = [];
    // Playwright's own answers skip the browser's emulated latency, so it is added here.
    await page.route(`**${scope}**`, async route => {
      const url = route.request().url(), document = route.request().isNavigationRequest(), from = performance.now();
      const held = document ? html : /\/style[^/]*\.css$/.test(url) ? css : THROTTLED_MOBILE.latency;
      if (held) await new Promise(resolve => setTimeout(resolve, held));
      if (!document || !unseen) answers.push({url, from, to: performance.now(), held, document});
      await route.fallback().catch(() => {});   // the page may have closed meanwhile
    });
    // Never answered, so the loading shell stays up for the whole recording.
    await page.route(new RegExp(`${scope}data/(?:san-diego|south)[a-z-]*\\.json`), () => {});
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', {rate: THROTTLED_MOBILE.cpu});
    await browser.startTracing(page, {categories: ['loading', 'blink.user_timing', 'devtools.timeline', 'disabled-by-default-devtools.screenshot']});
    const {processInfo} = await (await browser.newBrowserCDPSession()).send('SystemInfo.getProcessInfo');
    const runner = new Worker(new URL('./runner-wait.mjs', import.meta.url), {workerData: {browser: processInfo.find(({type}) => type === 'browser')!.id}});
    await once(runner, 'message');
    let events: Trace[], queue: {ts: number; ms: number}[];
    try {
      await page.goto(`http://localhost:${process.env.E2E_PORT || '8787'}${scope}?place=san-diego`, {waitUntil: 'commit'});
      // The fixed clock replaces `performance`, so the paint is heard from an observer. A page that never draws is given up on.
      await Promise.race([page.waitForTimeout(10_000), page.evaluate(() => new Promise<void>(resolve => new PerformanceObserver(() => resolve()).observe({type: 'paint', buffered: true})))]);
      await page.waitForTimeout(CHECKPOINTS.at(-1)! + 200);
      runner.postMessage('stop');
      [queue] = await once(runner, 'message');
    } finally {
      await runner.terminate();
      events = JSON.parse((await browser.stopTracing()).toString()).traceEvents;
    }
    const start = events.find(e => e.name === 'navigationStart' && e.args.data?.documentLoaderURL?.includes(scope))!;
    const paint = events.find(e => e.name === 'firstPaint' && e.pid === start.pid && e.ts >= start.ts);
    if (!paint) return {clockMs: Infinity, pageMs: Infinity, frames: [], boxes: null};
    const before = events.filter(e => e.pid === start.pid && e.ts >= start.ts && e.ts < paint.ts);
    const blocking = new Set(before.filter(e => e.name === 'ResourceSendRequest' && /^(blocking|in_body_parser_blocking)$/.test(e.args.data?.renderBlocking || '')).map(e => e.args.data!.url));
    const shots = events.filter(e => e.name === 'Screenshot' && e.ts >= start.ts).sort((x, y) => x.ts - y.ts);
    // The trace stamps a frame a few ms either side of its paint: the nearest one is the first the page drew.
    const first = shots.reduce((near, e, i) => Math.abs(e.ts - paint.ts) < Math.abs(shots[near].ts - paint.ts) ? i : near, 0);
    const boxes = await page.evaluate(() => {
      const splash = document.querySelector('main.splash'), h1 = splash?.querySelector('h1'), p = splash?.querySelector('p');
      if (!splash || !h1 || !p) return null;
      const after = getComputedStyle(splash, '::after'), text = p.getBoundingClientRect(), gap = parseFloat(getComputedStyle(splash).rowGap) || 0;
      const share = (x: number, y: number, w: number, h: number) => ({x: x / innerWidth, y: y / innerHeight, w: w / innerWidth, h: h / innerHeight});
      const box = (r: DOMRect) => share(r.x, r.y, r.width, r.height), width = parseFloat(after.width), height = parseFloat(after.height);
      return {title: box(h1.getBoundingClientRect()), line: box(text), card: share((innerWidth - width) / 2, text.bottom + gap, width, height)};
    });
    return {clockMs: clockTime(start.ts, paint.ts, queue), boxes,
      pageMs: pageTime(before.filter(e => e.ph === 'X' && e.tid === start.tid), answers.filter(({url, document}) => document || blocking.has(url))),
      frames: shots.slice(first).map(e => ({ms: (e.ts - shots[first].ts) / 1000, jpeg: e.args.snapshot!}))};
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

/** What is wrong with one opening: its first frame, how long it took to show, and every frame after it. */
async function openingFaults(browser: Browser, {clockMs, pageMs, frames, boxes}: Opening) {
  if (!frames.length) return ['first frame: nothing was drawn'];
  if (!boxes) return ['first frame: no loading shell in the page'];
  const parts = await missing(browser, frames, boxes), later = parts.findIndex((lacks, i) => i > 0 && lacks.length);
  return [parts[0].length ? `first frame: no ${parts[0].join(', ')}` : '',
    ...CHECKPOINTS.map(ms => pageMs > ms ? `${ms} ms: nothing drawn, the page takes ${Math.round(pageMs)} ms` : ''),
    clockMs > DEADLINE ? `${DEADLINE} ms: nothing drawn, the clock reads ${Math.round(clockMs)} ms` : '',
    later > 0 ? `${Math.round(frames[later].ms)} ms after the first frame: no ${parts[later].join(', ')}` : ''].filter(Boolean);
}
/** Open the app once for each variant and report the faults of every opening. A good opening never makes up for a bad one. */
async function judge(launch: () => Promise<Browser>, variants: Variant[], info: TestInfo) {
  const faults: string[] = [];
  for (const [i, variant] of variants.entries()) {
    // A new browser each time: its first page is the slowest to read, which is when a phone can draw half of it.
    const browser = await launch();
    try {
      const opening = await open(browser, variant), wrong = await openingFaults(browser, opening);
      info.annotations.push({type: `opening ${i + 1}`, description: `clock ${Math.round(opening.clockMs)} ms; page time ${Math.round(opening.pageMs)} ms; ${wrong.join('; ') || 'complete'}`});
      if (opening.frames.length) await info.attach(`first-frame-${i + 1}.jpg`, {body: Buffer.from(opening.frames[0].jpeg, 'base64'), contentType: 'image/jpeg'});
      faults.push(...wrong.map(fault => `opening ${i + 1}, ${fault}`));
    } finally { await browser.close(); }
  }
  return faults;
}

/** A return visit: the stylesheet is there before the page is read, so the browser may draw as soon as it can. */
const KEPT: Variant = {css: 0};

test('F29 a throttled phone shows the app shell from the first frame, at 100 ms and at 500 ms', async ({playwright, launchOptions}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  expect(await judge(() => playwright.chromium.launch(launchOptions), [{}, KEPT, {}, KEPT], info)).toEqual([]);
});

// Negative controls for F29: the real guest page, broken in one way each, judged by the same check.
const SPLASH = /<main class="splash">[\s\S]*?<\/main>/;
// Put the full sheet back in the render path for the two slow-stylesheet controls.
const blocking = (html: string) => html.replace(/<link rel="preload" href="([^"]+)" as="style">/, '<link rel="stylesheet" href="$1">');
const late: Variant = {change: blocking, css: THROTTLED_MOBILE.latency + 900};
const blankFirst: Variant = {change: html => html.replace(SPLASH, main => `<script>new PerformanceObserver(() => setTimeout(() => { document.getElementById('root').innerHTML = ${
  JSON.stringify(main).replaceAll('</', '<\\/')}; }, 50)).observe({type: 'paint', buffered: true})</script>`)};
// The clock may agree. On an overloaded runner it can forgive part of a wait, and then the page's own time still tells.
const LATE = /^opening 1, 100 ms: [^;]*(;opening 1, 500 ms: [^;]*){1,2}$/;
const BROKEN: [string, Variant[], RegExp][] = [
  ['waits 900 ms for its stylesheet', [late], LATE],
  ['waits 900 ms for its document', [{html: 900}], LATE],
  // The deadline is a real one: nothing has to know about a wait for the clock to see it.
  ['waits 1,500 ms where only the clock can tell, then opens on time', [{html: 1500, unseen: true}, {}, KEPT], /^opening 1, 500 ms: nothing drawn, the clock reads [^;]*$/],
  ['needs one more round trip before it can draw', [{change: html => blocking(html).replace(/(<link rel="stylesheet" href="[^"]*\/)(style[^"]*)"/, '$1chain.css?$2"')}], /^opening 1, 100 ms: [^;]*$/],
  ['opens on its background, then draws a complete shell', [blankFirst], /^opening 1, first frame: no name, loading line, trip outline/],
  ['never draws its shell', [{change: html => html.replace(SPLASH, '')}], /^opening 1, first frame: no loading shell/],
  ['has no trip outline', [{change: html => html.replace('</head>', '<style>.splash::after{background:none!important;box-shadow:none!important}</style></head>')}], /^opening 1, first frame: no trip outline;/],
  // One bad opening fails the check, whatever the openings after it look like.
  ['opens blank once, then well', [blankFirst, {}, KEPT], /^opening 1, first frame: no name, loading line, trip outline(;opening 1, [^;]*)*$/],
  ['is late once, then on time', [late, {}, KEPT], LATE],
];
for (const [name, variants, expected] of BROKEN) test(`F29 the check fails a page that ${name}`, async ({playwright, launchOptions}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  expect((await judge(() => playwright.chromium.launch(launchOptions), variants, info)).join(';')).toMatch(expected);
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

test('F29 the loading screen paints even if the full stylesheet is still in flight', async ({page}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  const scope = await guest(page);
  let release = () => {}, requested = false;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/style\.[0-9a-f]{16}\.css$/, async route => {
    requested = true;
    await held;
    await route.fallback();
  });
  await page.addInitScript(() => {
    new PerformanceObserver(() => document.documentElement.setAttribute('data-painted', ''))
      .observe({type:'paint', buffered:true});
  });
  try {
    await page.goto(scope + '?view=places', {waitUntil:'commit'});
    await expect.poll(() => requested).toBe(true);
    await expect(page.locator('html')).toHaveAttribute('data-painted', '');
    await expect(page.locator('main.splash h1')).toHaveText('SkipperCast');
    await expect(page.locator('main.splash p')).toBeVisible();
    expect((await splashMotion(page)).skeleton).toBe('""');
    await page.emulateMedia({reducedMotion:'reduce'});
    expect(await splashMotion(page)).toMatchObject({skeletonAnimation:'none', barAnimation:'none'});
    // A fast module must not replace the shell with an unstyled search form.
    await expect(page.locator('html')).toHaveAttribute('data-started', '');
    await expect(page.locator('#search')).toHaveCount(0);
  } finally { release(); }
  await expect(page.locator('#search')).toBeVisible();
});

// The loading skeleton and progress bar belong to loading only. A failure screen asks the guest
// to act, so it must not suggest that recovery is under way.
test('F29 a missing stylesheet offers retry and never shows an unstyled list', async ({page}, info) => {
  test.skip(info.project.name !== 'phone', 'Phone profile only');
  const scope = await guest(page);
  let missing = true;
  await page.route(/\/style\.[0-9a-f]{16}\.css$/, route => missing ? route.abort() : route.fallback());
  await page.goto(scope + '?view=places');
  const again = page.getByRole('button', {name:'Try again'});
  await expect(again).toBeVisible();
  await expect(page.locator('#search')).toHaveCount(0);
  expect(await splashMotion(page)).toEqual(still);
  missing = false;
  await again.click();
  await expect(page.locator('#search')).toBeVisible();
});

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
