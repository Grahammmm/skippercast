// G139 (Fable slot1, 2026-11-30 10:xx) - v2 of the G136 browser acceptance (replaces scratch/fable/g136/f49-boot-status.spec.ts).
// F49 residual 1: a truthful place status before the app's code runs, and no verdict word before data.
// Drop into e2e/ of a SkipperCast worktree (with or without the G136 change) after `pnpm build`; add `|f49-boot-status` to the
// phone-webkit testMatch at playwright.config.ts:62 (the describe title already carries "UX prototype" for its grep).
//   E2E_UX_PROTOTYPE=1 pnpm exec playwright test e2e/f49-boot-status.spec.ts --project=phone --project=phone-webkit
// Writes one JSON summary per case to $G136_OUT (default /home/user/agent-work/scratch/fable/g139/results) BEFORE asserting.
// Expected: S1 RED on 593c0ea4 ("the shell carries a boot status line"), GREEN with g136.diff; S2 + S3 GREEN on both.
//
// What v1 got wrong (assist A60, reports/fable/assist/A60.md), and the v2 rule for each:
//  1. page.goto() waited for `load`. WebKit counts the held app code (and everything it then loads) toward `load`, so goto came
//     back at ~24 s and the "3 s" sample was taken at 23,96x ms; Chromium came back at ~3.5 s (also not "at 3 s").
//     v2: goto(..., {waitUntil: 'commit'}) and an IN-PAGE sampler (addInitScript, every 50 ms, page clock) - the 3 s frame is
//     the last sample at or before 3,000 ms of the page's own clock, whatever Playwright's round trips cost.
//  2. Holds were timers on the Node clock (Date.now() taken before goto) compared with performance.now() in the page - two
//     clocks. v2: holds are GATES the test opens itself, after it has read what it needs from the page clock.
//  3. S2 was nearly vacuous: under this throttle the app's code arrives at ~10 s, the data was released at ~12 s, so the app had
//     ~1.5 s (Chromium) or none (WebKit) to show a verdict without data. v2: the data stays held until the app's answer card has
//     been on screen for 3 s of page clock (cap 25 s, after which the case FAILS as vacuous rather than passing).
//  4. In-flight route handlers outlived the test ("apiResponse.body: Response has been disposed" at v1:53, S3 Chromium change).
//     v2: afterEach opens every gate, marks the harness closing and calls page.unrouteAll({behavior: 'ignoreErrors'}); a
//     handler that fails after closing is ignored, any other failure still fails the test.
// Slow link (unchanged from v1): every same-origin /assets/ and /regions/ answer waits 400 ms + size at 50 KB/s (CDP "Slow 3G"
// numbers); WebKit has no CDP throttle so this route throttle is the one both engines share. The app's own code
// (/assets/main.<hash>.js) is held by gate in S1. The builder's CDP Slow-3G run stays in its own f49-followup.py network gate.
import {test, expect} from './fixtures.ts';
import type {Page, Route} from '@playwright/test';
import {stubLiveFeeds, stubForecast} from '../scripts/measure_startup.mjs';
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {sharedForecastPoint} from './forecast-fixture.ts';

const OUT = process.env.G136_OUT ?? '/home/user/agent-work/scratch/fable/g139/results';
mkdirSync(OUT, {recursive: true});
const FRAME_MS = 3_000;          // the status must be on screen at 3 s of page clock
const FRAME_FRESH_MS = 250;      // ... in a sample no older than this (the sampler was not starved)
const SAMPLE_EVERY_MS = 50;
const CARD_HELD_MS = 3_000;      // S2: the answer card must have been on screen this long with the data held
const DATA_CAP_MS = 25_000;      // S2: release the data by this page time even if the card never showed (the case then FAILS)
const MAIN_JS = /^\/assets\/main\.[0-9a-f]+\.js$/;
const NAME = 'Morro Bay & Avila';
const VERDICT_WORDS: string[] = (() => {
  const table = JSON.parse(readFileSync(new URL('../catalog/app/strings.json', import.meta.url), 'utf8'));
  const out: string[] = [];
  const walk = (o: Record<string, unknown>) => { for (const [k, v] of Object.entries(o)) {
    if (v && typeof v === 'object' && !('en' in (v as object))) walk(v as Record<string, unknown>);
    else if (/^brief\.verdict\./.test(k)) out.push((v as {en: string}).en, (v as {es: string}).es);
  } };
  walk(table);
  return out.filter(Boolean);
})();

type Row = {ms: number; boot: {text: string | null; role: string | null; live: string | null; visible: boolean} | null; card: boolean;
  statuses: string[]; verdictWord: boolean; verdictWordsInText: string[]};
type Gate = {opened: boolean; open: () => void; wait: Promise<void>};
type Harness = {app: Gate; data: Gate; closing: boolean; mainRequested: boolean; mainServed: boolean; dataServed: number};

function gate(): Gate {
  let release!: () => void;
  const g: Gate = {opened: false, open: () => { g.opened = true; release(); }, wait: new Promise<void>(r => { release = r; })};
  return g;
}
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let current: Harness | null = null;

async function prepare(page: Page, {holdApp, holdData}: {holdApp: boolean; holdData: boolean}): Promise<Harness> {
  const h: Harness = {app: gate(), data: gate(), closing: false, mainRequested: false, mainServed: false, dataServed: 0};
  if (!holdApp) h.app.open();
  if (!holdData) h.data.open();
  current = h;
  // A handler that fails only because the test is over is not a finding; anything else still is.
  const guarded = (fn: (route: Route) => Promise<unknown>) =>
    async (route: Route) => { try { await fn(route); } catch (error) { if (!h.closing) throw error; } };
  await stubLiveFeeds(page, {id: 'morro-bay'});
  const definition = JSON.parse(readFileSync(new URL('../dist/regions/morro-bay/region.json', import.meta.url), 'utf8'));
  await page.route('**/api/forecast?*', guarded(async route => {
    await h.data.wait;
    h.dataServed += 1;
    const feed = stubForecast(definition);
    for (const model of Object.values(feed.models) as {data: Parameters<typeof sharedForecastPoint>[0][]}[]) model.data = model.data.map(p => sharedForecastPoint(p));
    await route.fulfill({json: feed});
  }));
  if (holdData) await page.route(u => /^\/(api\/daily|feeds\/conditions\/)/.test(u.pathname), guarded(async route => {
    await h.data.wait;
    h.dataServed += 1;
    await route.fallback();
  }));
  await page.route(u => /^\/(assets|regions)\//.test(u.pathname), guarded(async route => {
    const path = new URL(route.request().url()).pathname, main = MAIN_JS.test(path);
    if (main) { h.mainRequested = true; await h.app.wait; }
    const response = await route.fetch();
    const body = await response.body();
    if (!(main && holdApp)) await pause(400 + body.length / 50);
    if (main) h.mainServed = true;
    await route.fulfill({response, body});
  }));
  await page.addInitScript(() => { localStorage.clear(); });
  // The in-page sampler: what a person sees, on the page's own clock, from the first moment the document exists.
  await page.addInitScript(({every, words}) => {
    if (window !== window.top) return;
    const rows: unknown[] = [];
    (window as unknown as {__g139: {rows: unknown[]}}).__g139 = {rows};
    const patterns = words.map(w => new RegExp(`(^|[^\\p{L}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\p{L}]|$)`, 'iu'));
    const visible = (e: Element | null) => !!e && e.getClientRects().length > 0;
    const tick = () => {
      const boot = document.querySelector('#app [data-boot-status]');
      const card = document.querySelector('.app-prototype-answer') as HTMLElement | null;
      // The places that could speak a verdict: the boot line and the answer card (the rest of the page may say "unknown" of a reading).
      const text = [boot?.textContent ?? '', card?.innerText ?? ''].join('\n');
      rows.push({
        ms: Math.round(performance.now()),
        boot: boot ? {text: boot.textContent, role: boot.getAttribute('role'), live: boot.getAttribute('aria-live'), visible: visible(boot)} : null,
        card: visible(card),
        statuses: [...document.querySelectorAll('[role="status"], [aria-live="polite"]')].filter(visible).map(e => (e as HTMLElement).innerText.trim()).filter(Boolean),
        verdictWord: visible(document.querySelector('.app-verdict-word')),
        verdictWordsInText: words.filter((_, i) => patterns[i].test(text)),
      });
    };
    tick();
    setInterval(tick, every);
  }, {every: SAMPLE_EVERY_MS, words: VERDICT_WORDS});
  return h;
}

const rowsOf = (page: Page) => page.evaluate(() => (window as unknown as {__g139: {rows: Row[]}}).__g139.rows);
const record = (name: string, row: unknown) => writeFileSync(`${OUT}/${name}.json`, JSON.stringify(row, null, 2) + '\n');
const hasVerdict = (r: Row) => r.verdictWord || r.verdictWordsInText.length > 0;

test.afterEach(async ({page}) => {
  const h = current;
  current = null;
  if (!h) return;
  h.closing = true;
  h.app.open();
  h.data.open();
  await page.unrouteAll({behavior: 'ignoreErrors'});
});

test.describe('UX prototype G139 boot status', () => {
  test('S1 at 3 s on a slow link the page names the place it is loading, as a polite status, with no verdict word', async ({page}, info) => {
    test.setTimeout(60_000);
    const h = await prepare(page, {holdApp: true, holdData: false});
    await page.goto('/map?region=morro-bay', {waitUntil: 'commit'});
    await page.waitForFunction(at => ((window as unknown as {__g139?: {rows: Row[]}}).__g139?.rows ?? []).some(r => r.ms > at), FRAME_MS, {polling: 50, timeout: 20_000});
    const rows = await rowsOf(page);
    // Non-vacuity: the app's code was asked for and is still behind the gate, so whatever shows at 3 s came before it.
    await expect.poll(() => h.mainRequested, {message: 'the app code (/assets/main.<hash>.js) was requested and held', timeout: 15_000}).toBe(true);
    const mainServedAtFrame = h.mainServed;
    h.app.open();
    const frame = [...rows].reverse().find(r => r.ms <= FRAME_MS) ?? null;
    const firstBoot = rows.find(r => r.boot?.visible && (r.boot.text ?? '').startsWith('Loading the forecast')) ?? null;
    record(`${info.project.name}-S1-3s`, {frame, firstBootMs: firstBoot?.ms ?? null, samplesTo3s: rows.filter(r => r.ms <= FRAME_MS).length,
      mainRequested: h.mainRequested, mainServedAtFrame, verdictRowsTo3s: rows.filter(r => r.ms <= FRAME_MS && hasVerdict(r)).slice(0, 5)});
    expect(mainServedAtFrame, 'the app code was still held at the 3 s frame').toBe(false);
    expect(frame, 'a page-clock sample at or before 3 s').not.toBeNull();
    expect(frame!.ms, 'the 3 s sample is fresh (sampler not starved)').toBeGreaterThanOrEqual(FRAME_MS - FRAME_FRESH_MS);
    expect(frame!.boot, 'the shell carries a boot status line').not.toBeNull();
    expect(frame!.boot!.visible).toBe(true);
    expect(frame!.boot!.role).toBe('status');
    expect(frame!.boot!.live).toBe('polite');
    expect(frame!.boot!.text).toBe(`Loading the forecast for ${NAME}…`);
    expect(rows.filter(r => r.ms <= FRAME_MS && hasVerdict(r)), 'no verdict word up to 3 s').toEqual([]);
  });

  test('S2 negative control: with the data held, no verdict word appears before the data, and the answer follows the data', async ({page}, info) => {
    test.setTimeout(90_000);
    const h = await prepare(page, {holdApp: false, holdData: true});
    await page.goto('/map?region=morro-bay', {waitUntil: 'commit'});
    // Hold the data until the app's answer card has been on screen CARD_HELD_MS (page clock), or the cap.
    await page.waitForFunction(({held, cap}) => {
      const rows = (window as unknown as {__g139?: {rows: Row[]}}).__g139?.rows ?? [];
      const first = rows.find(r => r.card), last = rows[rows.length - 1];
      return !!last && ((!!first && last.ms - first.ms >= held) || last.ms >= cap);
    }, {held: CARD_HELD_MS, cap: DATA_CAP_MS}, {polling: 100, timeout: 60_000});
    const servedWhileHeld = h.dataServed;
    const releaseMs = await page.evaluate(() => performance.now());
    h.data.open();
    // Positive control so the negative is not vacuous: once the data is released the verdict appears.
    await expect(page.locator('.app-prototype-answer .app-verdict-word, .app-verdict-word').first()).toBeVisible({timeout: 30_000});
    // ... and the in-page sampler has seen it too (its next tick can trail the locator by one interval).
    await page.waitForFunction(at => ((window as unknown as {__g139?: {rows: Row[]}}).__g139?.rows ?? []).some(r => r.ms >= at && r.verdictWord),
      releaseMs, {polling: 50, timeout: 5_000}).catch(() => undefined);
    const rows = await rowsOf(page);
    const before = rows.filter(r => r.ms < releaseMs), after = rows.filter(r => r.ms >= releaseMs);
    const cardFirst = before.find(r => r.card) ?? null;
    const cardRowsBefore = before.filter(r => r.card).length;
    record(`${info.project.name}-S2-held`, {releaseMs: Math.round(releaseMs), cardFirstMs: cardFirst?.ms ?? null, cardRowsBefore,
      rowsBefore: before.length, servedWhileHeld, verdictRowsBefore: before.filter(hasVerdict).slice(0, 5),
      firstVerdictAfterMs: after.find(hasVerdict)?.ms ?? null, lastBefore: before[before.length - 1] ?? null});
    expect(servedWhileHeld, 'no data was answered while held').toBe(0);
    expect(cardFirst, 'the answer card rendered while the data was held (else this control is vacuous)').not.toBeNull();
    expect(cardRowsBefore, `the card was on screen >= ${CARD_HELD_MS} ms with the data held`).toBeGreaterThanOrEqual(Math.floor(CARD_HELD_MS / SAMPLE_EVERY_MS / 2));
    expect(before.filter(hasVerdict), 'no verdict word before data').toEqual([]);
    expect(after.some(r => r.verdictWord), 'the verdict follows the data').toBe(true);
  });

  test('S3 once the app renders, the boot line is gone and only the app speaks', async ({page}, info) => {
    test.setTimeout(60_000);
    await prepare(page, {holdApp: false, holdData: false});
    await page.goto('/map?region=morro-bay', {waitUntil: 'commit'});
    await expect(page.locator('.app-verdict-word').first()).toBeVisible({timeout: 45_000});
    const rows = await rowsOf(page);
    const s = rows[rows.length - 1];
    record(`${info.project.name}-S3-rendered`, {last: s, firstBootMs: rows.find(r => r.boot)?.ms ?? null, lastBootMs: [...rows].reverse().find(r => r.boot)?.ms ?? null});
    expect(s.boot).toBeNull();
    expect(s.statuses.filter(t => t.startsWith('Loading the forecast'))).toEqual([]);
  });
});
