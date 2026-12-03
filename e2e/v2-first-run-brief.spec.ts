import {test, expect, THROTTLED_MOBILE} from './fixtures.ts';
import type {CDPSession, Page} from '@playwright/test';
import {stubLiveFeeds, stubForecast} from '../scripts/measure_startup.mjs';
import {readFileSync} from 'node:fs';
import {sharedForecastPoint} from './forecast-fixture.ts';
import {regionWarmList} from '../web/landing/region-warm.ts';

const FUNNEL_BUDGET_MS = 30_000;
const PORT_KEY = 'skippercast-home-port-v1';
const cells = [['morro', 'morro-bay', 'boat'], ['morro', 'morro-bay', 'shore'],
  ['morro', 'morro-bay', 'spear'], ['morro', 'morro-bay', 'kayak'], ['monterey', 'monterey-point-sur', 'boat']];
// The mobile CPU throttle belongs to the measured window only: from the user's first request until the brief's verdict word
// is on screen. Everything after that is an assertion about what the page shows, and the /map page it lands on starts the
// whole map there (SC0922-05: docs/diagnostics/SC0922-05.md), so a 4x throttle would multiply the map's startup into every
// remaining locator round trip. `cpuRates` records what was really sent, so a test can pin the measured window.
const cpuRates = new WeakMap<CDPSession, number[]>();
async function cpu(cdp: CDPSession, rate: number) {
  await cdp.send('Emulation.setCPUThrottlingRate', {rate});
  cpuRates.get(cdp)!.push(rate);
}
async function prepare(page: Page, region = 'morro-bay') {
  await prepareFeeds(page, region);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {offline: false, ...THROTTLED_MOBILE});
  cpuRates.set(cdp, []); await cpu(cdp, THROTTLED_MOBILE.cpu);
  return cdp;
}
async function prepareFeeds(page: Page, region = 'morro-bay') {
  await stubLiveFeeds(page, {id: region});
  // The real production CSP upgrades HTTP resources. WebKit honors that for local
  // http://localhost, where Wrangler has no TLS listener. Preserve the other directives.
  if (test.info().project.name === 'phone-webkit') await page.route(url => url.hostname === 'localhost' && url.protocol === 'http:' && url.pathname === '/map', async route => {
    const response = await route.fetch(), headers = response.headers();
    if (headers['content-security-policy']) headers['content-security-policy'] = headers['content-security-policy'].replace(/(?:^|;)\s*upgrade-insecure-requests\s*(?=;|$)/i, '');
    await route.fulfill({response, headers});
  });
  // Startup's byte-budget stand-in omits units; use the unit-checked calm UI fixture.
  const definition = JSON.parse(readFileSync(new URL(`../dist/regions/${region}/region.json`, import.meta.url), 'utf8'));
  await page.route('**/api/forecast?*', route => {
    const feed = stubForecast(definition);
    for (const model of Object.values(feed.models)) model.data = model.data.map(
      (point: Parameters<typeof sharedForecastPoint>[0]) => sharedForecastPoint(point));
    return route.fulfill({json: feed});
  });
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('funnel-started')) {
      localStorage.clear(); sessionStorage.setItem('funnel-started', '1');
      sessionStorage.setItem('funnel-actions', '[]'); sessionStorage.setItem('funnel-writes', '0');
    }
    localStorage.removeItem('skippercast-first-run-v1');
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (this === localStorage && key === 'skippercast-home-port-v1')
        set.call(sessionStorage, 'funnel-writes', String(Number(sessionStorage.getItem('funnel-writes')) + 1));
      return set.call(this, key, value);
    };
    for (const type of ['input', 'keydown', 'click']) document.addEventListener(type, event => {
      const actions = JSON.parse(sessionStorage.getItem('funnel-actions') || '[]');
      // Enter dispatches a native submit-button click, not another user action.
      if (type === 'click' && (event as MouseEvent).detail === 0 && actions.at(-1) === 'Enter'
        && (event.target as HTMLElement).matches('button[type="submit"]')) return;
      actions.push(type === 'keydown' ? (event as KeyboardEvent).key : type);
      sessionStorage.setItem('funnel-actions', JSON.stringify(actions));
    }, true);
  });
}
async function port(page: Page, query: string) {
  const input = page.getByLabel('Where are you launching?');
  // Go stays disabled until the port directory has loaded and matched the query; Enter before that does nothing.
  await input.fill(query); await expect(page.getByRole('button', {name: 'Go'})).toBeEnabled(); await input.press('Enter');
  await expect(page.locator('.landing-step[data-step="profile"]')).toBeVisible();
}
async function verdict(page: Page, cdp: CDPSession, started: number, label: string) {
  const word = page.locator('.app-verdict .app-verdict-word');
  await test.step(`${label}: verdict word within the funnel budget (throttled)`, async () => {
    // The clock stops on an accepted verdict word, not on a placeholder: a placeholder inside the budget followed by a
    // late word must fail, so the accepted-word assertion itself carries the budget while the throttle is still on.
    // The locator itself carries the accepted text, so a hidden placeholder that later receives a word cannot pass.
    await expect(word.filter({hasText: /^(Comfortable|Marginal|Rough)$/})).toBeVisible({timeout: Math.max(1, FUNNEL_BUDGET_MS - (Date.now() - started))});
    const elapsed = Date.now() - started;
    console.log(`FUNNEL ${label}: ${elapsed} ms`);
    expect(elapsed).toBeLessThanOrEqual(FUNNEL_BUDGET_MS);
  });
  // The budget is measured; the content checks below are not timed, so they run at full CPU speed.
  await cpu(cdp, 1);
  await test.step(`${label}: verdict content and absences (unthrottled)`, async () => {
    await expect(word).toHaveText(/^(Comfortable|Marginal|Rough)$/);
    await expect(page.locator('.app-verdict-limit')).toHaveText(/\.$/);
    await expect(page.locator('.app-verdict')).not.toContainText(/\b(?:Confidence|High|Low|Go)\b/);
    await expect(page.locator('dialog[open], [role="dialog"]:visible, .app-firstrun, .port-dialog[open]')).toHaveCount(0);
    await expect(page.getByText(/sign in to continue|create (an )?account|passkey|take a tour|welcome to/i).filter({visible: true})).toHaveCount(0);
  });
}
for (const [query, region, profile] of cells) test(`${query} → ${profile} → useful brief`, async ({page, pageErrors}, info) => {
  // This case checks three journeys, each still bounded by FUNNEL_BUDGET_MS.
  // Allow their combined budget plus assertion/setup overhead, not just the default minute.
  if (query === 'morro' && profile === 'boat') test.setTimeout(3 * FUNNEL_BUDGET_MS + 15_000);
  const cdp = await prepare(page, region);
  try {
    const started = Date.now(); await page.goto('/?ui=v2');
    await port(page, query); await page.locator(`[data-profile="${profile}"]`).click();
    await expect(page).toHaveURL(/\/map\?/);
    expect(new URL(page.url()).searchParams.get('region')).toBe(region);
    expect(new URL(page.url()).searchParams.get('profile')).toBe(profile);
    await verdict(page, cdp, started, `${info.project.name}/${query}/${profile}`);
    expect(cpuRates.get(cdp)).toEqual([THROTTLED_MOBILE.cpu, 1]);
    expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('funnel-actions')!))).toEqual(['input', 'Enter', 'click']);
    if (query === 'morro' && profile === 'boat') {
      await page.evaluate(() => sessionStorage.setItem('funnel-actions', '[]'));
      await cpu(cdp, THROTTLED_MOBILE.cpu); const returning = Date.now(); await page.goto('/');
      // Phase 1, the return: the landing resolves the saved port asynchronously (savedPortTarget awaits the port
      // directory, then web/landing/main.tsx calls location.replace), so goto('/') resolving does not mean the
      // redirect has happened. Wait for the /map document it lands on and for a useful verdict there; a reload
      // issued earlier would race that in-flight navigation (net::ERR_ABORTED, frame detached).
      await page.waitForURL(/\/map\?/, {waitUntil: 'load'});
      const saved = new URL(page.url());
      expect(saved.searchParams.get('region')).toBe(region);
      expect(saved.searchParams.get('profile')).toBe(profile);
      await verdict(page, cdp, returning, `${info.project.name}/returning`);
      expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('funnel-actions')!))).toEqual([]);
      // Phase 2, persistence: reloading the settled brief is a separate check with its own timer and budget.
      await cpu(cdp, THROTTLED_MOBILE.cpu); const reloading = Date.now(); await page.reload();
      await expect(page).toHaveURL(/\/map\?/);
      const reloaded = new URL(page.url());
      expect(reloaded.searchParams.get('region')).toBe(region);
      expect(reloaded.searchParams.get('profile')).toBe(profile);
      await verdict(page, cdp, reloading, `${info.project.name}/returning-reload`);
      expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('funnel-actions')!))).toEqual([]);
      // Each of the three timed visits was throttled, then lifted once its budget was measured.
      expect(cpuRates.get(cdp)).toEqual([THROTTLED_MOBILE.cpu, 1, THROTTLED_MOBILE.cpu, 1, THROTTLED_MOBILE.cpu, 1]);
    }
    expect(pageErrors).toEqual([]);
  } finally { await cdp.send('Emulation.setCPUThrottlingRate', {rate: 1}); await cdp.detach(); }
});

test('cancelled port and late warm-up cannot replace the second choice', async ({page, pageErrors}) => {
  const cdp = await prepare(page, 'monterey-point-sur');
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/regions/morro-bay/region.json', async route => { await held; await route.continue(); });
  try {
    await page.goto('/?ui=v2'); await port(page, 'morro');
    await page.getByRole('button', {name: 'Change port'}).click();
    expect(await page.evaluate(key => localStorage.getItem(key), PORT_KEY)).toBeNull();
    await port(page, 'monterey');
    await expect(page.locator('.landing-step [role="status"]')).toHaveText('Monterey map files ready.');
    // What the cancelled port's warm-up (web/landing/region-warm.ts) reads after its region.json: the
    // files that must not be fetched once that port is left. Its own regions/morro-bay/region.json is
    // the request the route above holds, and the regional forecast is what the landing's own verdict
    // reads for the default region -- which is morro-bay as well -- so neither path names the warm-up
    // alone; the warm-up asks for them in the same batch as the files below, so leaving them out of the
    // watch costs no coverage. The landing's hero readout and verdict go on reading the default region
    // whatever port is chosen, and that traffic is not what this guarantee is about.
    const morro = JSON.parse(readFileSync(new URL('../dist/regions/morro-bay/region.json', import.meta.url), 'utf8'));
    const cancelledWarmUp = new Set(regionWarmList('morro-bay', morro)
      .filter(path => !path.endsWith('/region.json') && !path.startsWith('/api/'))
      .map(path => new URL(path, page.url()).href));
    expect([...cancelledWarmUp].map(href => new URL(href).pathname).sort()).toEqual([
      '/data/protected-areas.geojson', '/regions/morro-bay/atlas-marks.json', '/regions/morro-bay/coverage.json',
      '/regions/morro-bay/poster.svg', '/regions/morro-bay/search-plan-index.json', '/regions/morro-bay/shoreline-overview.geojson']);
    const late: string[] = []; page.on('request', r => { if (cancelledWarmUp.has(r.url())) late.push(r.url()); });
    release();
    await expect(page.locator('.landing-step [role="status"]')).toHaveText('Monterey map files ready.');
    await page.locator('[data-profile="boat"]').click();
    await expect(page).toHaveURL(/region=monterey-point-sur/); expect(late).toEqual([]); expect(pageErrors).toEqual([]);
  } finally { release(); await cdp.detach(); }
});

test('duplicate profile activation saves and navigates once without waiting for warm-up', async ({page, pageErrors}) => {
  const cdp = await prepare(page);
  await page.route('**/regions/morro-bay/atlas-marks.json', route => route.abort());
  let navigations = 0; page.on('framenavigated', frame => { if (frame === page.mainFrame() && new URL(frame.url()).pathname === '/map') navigations++; });
  try {
    const started = Date.now(); await page.goto('/?ui=v2'); await port(page, 'morro');
    await page.locator('[data-profile="boat"]').evaluate(button => { (button as HTMLElement).click(); (button as HTMLElement).click(); });
    await expect(page).toHaveURL(/\/map\?/); await verdict(page, cdp, started, 'duplicate');
    expect(navigations).toBe(1);
    expect(await page.evaluate(() => Number(sessionStorage.getItem('funnel-writes')))).toBe(1); expect(pageErrors).toEqual([]);
  } finally { await cdp.detach(); }
});
// Spec edge 8 (Explore → default-region verdict) is voided by the t_d0a5b151 disposition of 2026-11-02:
// Explore deliberately opens coast=central with no region (e2e/v2-landing.spec.ts), so it has no brief.
test('Save-Data skips warm-up and reaches a brief', async ({page, pageErrors}) => {
  const cdp = await prepare(page);
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection', {value: {saveData: true}}));
  const requests: string[] = []; page.on('request', r => requests.push(r.url()));
  try {
    const started = Date.now(); await page.goto('/?ui=v2');
    await port(page, 'morro');
    await expect(page.locator('.landing-step [role="status"]')).toHaveText('');
    expect(requests.filter(p => /atlas-marks|search-plan-index|poster\.svg|\/api\/forecast/.test(p))).toEqual([]);
    await page.locator('[data-profile="boat"]').click(); await expect(page).toHaveURL(/profile=boat/);
    await verdict(page, cdp, started, 'Save-Data'); expect(pageErrors).toEqual([]);
  } finally { await cdp.detach(); }
});
test('failed feeds give an honest unavailable lead instead of waiting forever', async ({page, pageErrors}) => {
  const cdp = await prepare(page);
  await page.route(/\/(?:api\/(?:forecast|daily|om\/)|feeds\/)/, route => route.fulfill({status: 503, json: {error: 'Synthetic unavailable'}}));
  try {
    const started = Date.now(); await page.goto('/?ui=v2'); await port(page, 'morro');
    await page.locator('[data-profile="boat"]').click(); await expect(page).toHaveURL(/\/map\?/);
    await expect(page.locator('.app-verdict-word').or(page.getByText('Readings unavailable.', {exact: true}))).toBeVisible({timeout: FUNNEL_BUDGET_MS});
    expect(Date.now() - started).toBeLessThanOrEqual(FUNNEL_BUDGET_MS);
    if (await page.locator('.app-verdict-word').count()) {
      await expect(page.locator('.app-verdict-word')).toHaveText('Unknown'); await expect(page.locator('.app-verdict-limit')).toHaveText(/\.$/);
    }
    expect(pageErrors).toEqual([]);
  } finally { await cdp.detach(); }
});

// A first-screen word in the DOM is not an answer: the reason was previously painted under fixed tabs.
async function answerInFrame(page: Page) {
  return page.evaluate(() => {
    const checks = ['.app-verdict-word', '.app-verdict-window', '.app-verdict-limit', '.app-prototype-basis', '.app-prototype-warning'];
    return checks.every(selector => {
      const el = document.querySelector(`.app-prototype-answer ${selector}`);
      if (!el?.textContent?.trim()) return false;
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && [0.1, 0.5, 0.9].every(x => [0.2, 0.8].every(y => {
        const hit = document.elementFromPoint(box.x + box.width * x, box.y + box.height * y);
        return hit && el.contains(hit);
      }));
    });
  });
}

// A+B+C are one unbroken journey: a single actual method tap must change the grounded reason,
// not just the heading, and must not reset the renderer or navigate a different document.
test('UX prototype: useful answer, one refinement tap, and the chart stays', async ({page, isMobile}, info) => {
  await prepareFeeds(page);
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.addInitScript(() => {
    const detect = () => {
      if (document.querySelector('[data-options-panel], .app-sheet-layers'))
        sessionStorage.setItem('ux-options-ever-mounted', 'yes');
    };
    new MutationObserver(detect).observe(document, {subtree: true, childList: true, attributes: true});
  });
  const base = '/map?region=morro-bay';
  await page.goto(base, {waitUntil: 'domcontentloaded'});
  const answer = page.locator('.app-prototype-answer'), chart = page.locator('.app-chart');
  await expect.poll(() => answerInFrame(page)).toBe(true);
  const answerMs = await page.evaluate(() => performance.now());
  const screenshot = async (name: string) => {
    await info.attach(name, {body: await page.screenshot({animations: 'disabled'}), contentType: 'image/png'});
  };
  await expect(chart).toHaveAttribute('aria-busy', 'false');
  await expect(chart.locator('canvas.maplibregl-canvas')).toBeVisible();
  await expect(chart).toHaveAttribute('data-view', /^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?,\d/);
  const sample = async () => ({url: page.url(), answer: await answer.innerText(), reason: await answer.locator('.app-verdict-limit').innerText(),
    camera: (await chart.getAttribute('data-view'))!, pad: await chart.getAttribute('data-pad'), map: await chart.evaluate(host => {
      const vv = window.visualViewport!, viewport = [vv.offsetLeft, vv.offsetTop, vv.offsetLeft + vv.width, vv.offsetTop + vv.height];
      const bounds = (e: Element) => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom]; };
      const clip = (a: number[], b: number[]) => [Math.max(a[0]!, b[0]!), Math.max(a[1]!, b[1]!), Math.min(a[2]!, b[2]!), Math.min(a[3]!, b[3]!)];
      const stage = clip(viewport, bounds(host.closest('.app-stage')!));
      const selectors = '.app-top-card,.app-top-row button,.app-top-row > details,.app-profile,.app-tabs,.app-prototype-dock,.app-prototype-options,.app-sheet,.app-stage-note:not(:empty),.app-dock,.app-mark,.app-rail,.app-legend,.app-presentation > .ui-segmented,.app-terrain-controls > *,.maplibregl-ctrl:not(:empty),.maplibregl-popup,.maplibregl-marker,.app-chart-retry,.app-survey-gap,.app-coast-coverage,.app-layer-tip,dialog[open],[data-options-panel],.app-account-panel,.ui-popover[open] > .ui-popover-body';
      const rectangles = [...document.querySelectorAll(selectors)].filter(e => {
        const s = getComputedStyle(e); return s.visibility === 'visible' && s.opacity !== '0';
      }).map(e => ({element: e.tagName + ' ' + e.className, rect: clip(stage, bounds(e))}))
        .filter(({rect: [l = 0, t = 0, r = 0, b = 0]}) => r > l && b > t);
      const xs = [...new Set(rectangles.flatMap(({rect}) => [rect[0]!, rect[2]!]))].sort((a, b) => a - b);
      let union = 0;
      for (let i = 1; i < xs.length; i++) {
        const x0 = xs[i - 1]!, x1 = xs[i]!;
        const ys = rectangles.filter(({rect}) => rect[0]! < x1 && rect[2]! > x0).map(({rect}) => [rect[1]!, rect[3]!] as const).sort((a, b) => a[0] - b[0]);
        let bottom = -Infinity;
        for (const [lo, hi] of ys) { union += (x1 - x0) * Math.max(0, hi - Math.max(lo, bottom)); bottom = Math.max(hi, bottom); }
      }
      const freePx = Math.round((stage[2]! - stage[0]!) * (stage[3]! - stage[1]!) - union);
      const canvas = host.querySelector('canvas.maplibregl-canvas');
      const canvasHits = [0.2, 0.35, 0.5, 0.65, 0.8].flatMap(dx => [0.2, 0.35, 0.5, 0.65, 0.8].map(dy =>
        document.elementFromPoint(stage[0]! + dx * (stage[2]! - stage[0]!), stage[1]! + dy * (stage[3]! - stage[1]!)) === canvas)).filter(Boolean).length;
      const headerElement = document.querySelector('.app-top');
      const header = headerElement ? bounds(headerElement) : null;
      // A floating header's transparent rows must not intercept Chart gestures.
      const headerGaps = [];
      for (let y = Math.max(header?.[1] ?? 0, stage[1]!) + 4; header && y < header[3]!; y += 8) {
        for (let x = stage[0]! + 4; x < stage[2]!; x += 8) {
          if (rectangles.some(({rect: [l = 0, t = 0, r = 0, b = 0]}) => x >= l && x <= r && y >= t && y <= b)) continue;
          const hit = document.elementFromPoint(x, y);
          headerGaps.push(hit === canvas ? null : {x, y, interceptedBy: hit?.className?.toString()});
        }
      }
      return {freePx, freePct: Math.round(1000 * freePx / (vv.width * vv.height)) / 10, canvasHits, stage, header, rectangles,
        headerGapSamples: headerGaps.length, headerGapMisses: headerGaps.filter(Boolean)};
    })});
  const before = await sample();
  expect(await page.evaluate(() => ({actions: JSON.parse(sessionStorage.getItem('funnel-actions')!),
    opened: sessionStorage.getItem('ux-options-ever-mounted'), method: localStorage.getItem('skippercast-profile-v1')}))).toEqual({actions: [], opened: null, method: null});
  await screenshot('before-one-tap');
  const kayak = page.getByRole('button', {name: 'Kayak', exact: true});
  const tappedAt = Date.now();
  if (isMobile) await kayak.tap(); else await kayak.click();
  await expect(answer.locator('.app-verdict-limit')).not.toHaveText(before.reason);
  // The calm fixture's Kayak grader names wind, gusts and period; the Boat grader rates the whole window.
  await expect(answer.locator('.app-verdict-limit')).toHaveText(/Light wind \(6 kt, gust 9\), moderate seas \(2\.5 ft at 12 s\)/i);
  await expect(answer.locator('.app-prototype-basis')).toHaveText('Kayak · Forecast estimate');
  await expect.poll(() => answerInFrame(page)).toBe(true);
  const refinementMs = Date.now() - tappedAt;
  const after = await sample();
  const actions = await page.evaluate(() => ({actions: JSON.parse(sessionStorage.getItem('funnel-actions')!), opened: sessionStorage.getItem('ux-options-ever-mounted')}));
  expect(actions).toEqual({actions: ['click'], opened: null});
  expect(new URL(after.url).searchParams.get('region')).toBe('morro-bay');
  expect(new URL(after.url).searchParams.get('profile')).toBe('kayak');
  const [aLat = NaN, aLon = NaN, aZoom = NaN] = before.camera.split(',').map(Number);
  const [bLat = NaN, bLon = NaN, bZoom = NaN] = after.camera.split(',').map(Number);
  expect(Math.abs(aLat - bLat)).toBeLessThanOrEqual(0.00002);
  expect(Math.abs(aLon - bLon)).toBeLessThanOrEqual(0.00002);
  expect(Math.abs(aZoom - bZoom)).toBeLessThanOrEqual(0.1);
  expect(after.pad).toBe(before.pad);
  expect(before.map.canvasHits).toBeGreaterThan(0);
  expect(after.map.canvasHits).toBeGreaterThan(0);
  await expect(page.locator('.app-sheet[data-detent="full"], .app-mobile-page, [data-options-panel]')).toHaveCount(0);
  await screenshot('after-one-tap');
  const marker = await page.evaluate(() => performance.timeOrigin);
  await page.goBack();
  expect(new URL(page.url()).pathname).toBe('/map');
  expect(new URL(page.url()).searchParams.get('region')).toBe('morro-bay');
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(marker);
  await expect(chart).toHaveAttribute('data-view', after.camera);
  const acceptanceViewport = page.viewportSize();
  if (isMobile && acceptanceViewport?.width === 390 && acceptanceViewport.height === 844) {
    // The flow-only checkpoint could pass every answer check while losing ~22% of usable Chart.
    const reference = info.project.name === 'phone-webkit' ? [215263, 209959] : [215261, 209957];
    for (const [i, snapshot] of [before, after].entries()) {
      expect(Math.abs(snapshot.map.freePx - reference[i]!) / reference[i]!).toBeLessThanOrEqual(0.01);
      expect(snapshot.map.headerGapSamples).toBeGreaterThan(0);
      expect(snapshot.map.headerGapMisses).toEqual([]);
    }
  }
  if (isMobile) {
    // A narrow phone and larger browser type must not hide the estimate or safety warning under fixed controls.
    for (const width of [390, 320]) {
      await page.setViewportSize({width, height: width === 390 ? 844 : 640});
      await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      await expect.poll(() => answerInFrame(page)).toBe(true);
      await answer.getByRole('button', {name: 'Details', exact: true}).click({trial: true});
    }
  }
  const deploy = await page.request.get('/deploy.json');
  const deployMeta = deploy.ok() ? await deploy.json() : {url: deploy.url(), status: deploy.status(), unavailable: 'Local build; no production snapshot'};
  await info.attach('proof', {body: JSON.stringify({label: 'EMULATED', project: info.project.name, viewport: acceptanceViewport,
    browser: page.context().browser()?.version(), deploy: deployMeta, answerMs, refinementMs,
    before, after, actions, back: page.url(), steps: 'Open fresh Morro Bay link, tap Kayak once, then browser Back.'}, null, 2), contentType: 'application/json'});
});

// Cold outage: a previous trip's weather word would hide the failure or imply that an answer still applies.
test('UX prototype: cold feed failure gives visible Retry and no verdict', async ({page}) => {
  await prepareFeeds(page);
  await page.route(/\/(?:api\/(?:forecast|daily|om\/)|feeds\/)/, route => route.fulfill({status: 503, json: {error: 'Synthetic unavailable'}}));
  await page.goto('/map?region=morro-bay');
  const answer = page.locator('.app-prototype-answer');
  await expect(answer.getByText('Readings unavailable.', {exact: true})).toBeVisible();
  const retry = answer.getByRole('button', {name: 'Refresh'});
  await retry.click({trial: true});
  await expect(answer.locator('.app-verdict-word')).toHaveCount(0);
  await expect(page.locator('[data-options-panel]')).toHaveCount(0);
});

// Overlaid controls can be visible yet fail hit testing, and opening a sheet can strand keyboard focus.
test('UX prototype: existing map controls, keyboard and Sources remain reachable', async ({page, isMobile}) => {
  await prepareFeeds(page);
  await page.goto('/map?region=morro-bay');
  const chart = page.locator('.app-chart');
  await expect(chart).toHaveAttribute('aria-busy', 'false');
  const presentation = page.locator('.app-presentation').getByRole('button', {name: 'Chart', exact: true});
  const source = page.locator('.map-sources-link a');
  const zoom = chart.locator('.maplibregl-ctrl-zoom-in');
  await expect(source).toHaveAttribute('href', /\/sources#data-sources$/);
  for (const control of [source, zoom, presentation]) await control.click({trial: true});
  if (isMobile) {
    const header = page.locator('.app-top');
    const options = header.getByRole('button', {name: 'Map options', exact: true});
    const limits = header.locator('.app-limits-trigger');
    for (const control of [header.getByRole('link', {name: 'SkipperCast'}), options, limits,
      header.locator('.app-account-top-trigger'), header.getByRole('button', {name: 'Kayak', exact: true})]) {
      await control.click({trial: true});
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await options.click();
    const panel = page.locator('[data-options-panel]');
    await expect(panel.getByRole('region', {name: 'Legend'})).toBeVisible();
    await panel.press('Escape');
    await expect(options).toBeFocused();
    const details = page.locator('.app-prototype-answer').getByRole('button', {name: 'Details', exact: true});
    await details.press('Enter');
    const detailPanel = page.locator('#mobile-prototype-panel');
    await expect(detailPanel).toBeFocused();
    await detailPanel.press('Escape');
    await expect(details).toBeFocused();
    await page.setViewportSize({width: 844, height: 390});
    await source.click({trial: true});
  } else {
    await expect(page.getByRole('region', {name: 'Legend'})).toBeVisible();
    await expect(page.locator('.app-stage .app-rail')).toBeVisible();
  }
});

// Coast moved Port and Area into Details. A closed card must not strand either control.
for (const [lang, details, group, port, area, whole] of [
  ['en', 'Details', 'Area and port', 'Choose port', 'Area', 'Whole region'],
  ['es', 'Detalles', 'Área y puerto', 'Elegir puerto', 'Área', 'Toda la región'],
]) {
  test(`UX prototype: Coast Details keeps Port and Area reachable (${lang})`, async ({page, isMobile}) => {
    test.skip(!isMobile, 'desktop keeps its command bar');
    await prepareFeeds(page);
    await page.addInitScript(lang => localStorage.setItem('skippercast-language-v1', lang), lang);
    for (const selected of [false, true]) {
      await page.goto(`/map?region=morro-bay${selected ? '&area=estero' : ''}`);
      await page.locator('.app-prototype-answer').getByRole('button', {name: details, exact: true}).click();
      const controls = page.getByRole('group', {name: group, exact: true});
      await controls.getByRole('button', {name: port, exact: true}).click({trial: true});
      const picker = controls.getByRole('combobox', {name: area, exact: true});
      if (selected) {
        await expect(picker).toHaveValue('estero');
        await expect(picker.locator('option')).toHaveText([whole, 'Estero']);
      } else {
        await expect(picker).toHaveCount(0);
        await expect(controls.locator('label')).toHaveCount(0);
      }
    }
  });
}

// Shared view is a public guest URL, not a copied account or catch record. On resize and reload
// the requested camera must not fall back to the new layout's default port or the Boat method.
test('UX prototype: another port restores shared and returning state through resize', async ({page}) => {
  // Humboldt is Chart-only at this source pin; Monterey's draft terrain does not exercise that warning.
  const region = 'humboldt-bay-cape-mendocino', pose = '40.70900,-124.34500,11.8';
  await prepareFeeds(page, region);
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.goto(`/map?region=${region}&profile=shore&presentation=chart&view=${pose}`);
  const answer = page.locator('.app-prototype-answer'), chart = page.locator('.app-chart');
  await expect(answer.locator('.app-prototype-basis')).toHaveText(/Shore/);
  await expect(chart).toHaveAttribute('data-view', pose);
  // Keep the current main's Chart-only qualification; the held prototype rewrote this copy.
  await expect(page.locator('#app-stage-note')).toHaveText('No reviewed coastal terrain covers this region yet.');
  const original = page.viewportSize()!;
  for (const size of [{width: 320, height: 640}, {width: 360, height: 740}, {width: 844, height: 390}, original]) {
    await page.setViewportSize(size);
    await expect.poll(() => answerInFrame(page)).toBe(true);
    await expect(chart).toHaveAttribute('data-view', pose);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.goto(`/map?region=${region}&view=${pose}`);
  await expect(answer.locator('.app-prototype-basis')).toHaveText(/Shore/);
  await expect(chart).toHaveAttribute('data-view', pose);
});
