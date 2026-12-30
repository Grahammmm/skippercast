// The v2 map stage (FE-71, docs/plans/front-end/design.md § 3A.2): one stage,
// three presentations. The terrain is packages/coast's renderer mounted in the
// stage's shadow root by dynamic import; Chart is MapLibre (FE-11) over the
// synthetic basemap fixture (tests/fixtures/basemap/tiny.pmtiles, served by
// range here, since the published archive lives on R2) and the region's
// committed shoreline. The Fish Worker bridge (/api/coast, /coast-data) never answers
// here: it is held open for loading checks, answered by a tiny synthetic terrain
// for longer interaction sequences, or failed to check Chart fallback with v1's message.
import {createHash} from 'node:crypto';
import {syntheticTerrain} from './terrain-keyboard-fixture.ts';
import {existsSync, readFileSync} from 'node:fs';
import {inflateSync} from 'node:zlib';
import type {Locator, Page, Route} from '@playwright/test';
import {chartCentre, expect, PIXEL, test, type V2} from './fixtures.ts';

const UNAVAILABLE = 'Coastal graphics are unavailable. The chart, forecasts and trip tools remain usable.';
const PLACE = {region: 'morro-bay', profile: 'spear', target: 'rockfish', hour: '2030-01-02T03:00Z', habitat: 'reef:r1', view: '35.38000,-120.88000,12'};

// `v2` first: its catch-all /feeds/ stub is registered before the basemap routes, which take precedence.
test.beforeEach(async ({page, v2: _v2}) => {
  await page.addInitScript(() => { try { localStorage.setItem('skippercast-profile-v1', 'boat'); } catch { /* storage blocked */ } });
  await serveBasemap(page);
});

/** Hold every coast data request open: the renderer mounts and waits for its terrain. */
const holdCoastData = (page: Page) => page.route(/\/(?:api\/coast|coast-data)\//, () => { /* never answered */ });
const failCoastData = (page: Page) => page.route(/\/(?:api\/coast|coast-data)\//, route => route.fulfill({status: 503, json: {error: 'Offline map test'}}));
// M42: specs must not depend on which Morro Bay release is committed. When the repo commits a reviewed public relief
// pointer (catalog/relief/morro-bay.json, the go-live data), the Chart's always-on Depth shading draws from it; this server
// has no relief archive (its /feeds/ are stubs), so the first failed tile read honestly says "Depth shading unavailable.".
// Whether that happens before an assertion depends on the viewport, so a spec about another layer may allow that one row,
// and only when such a pointer is committed. With no pointer (today's v1) the row is never allowed.
const MORRO_POINTER = new URL('../catalog/relief/morro-bay.json', import.meta.url);
const PUBLIC_RELIEF = existsSync(MORRO_POINTER) && ((p: Record<string, unknown>) => p.region === 'morro-bay' && p.private === false && p.status === 'reviewed')(JSON.parse(readFileSync(MORRO_POINTER, 'utf8')));
/** `layer` is unavailable and no other layer is, except Depth shading's missing test archive when a public pointer is committed. */
async function onlyUnavailable(page: Page, layer: string) {
  const rows = page.locator('[data-unavailable]');
  await expect(page.locator(`[data-unavailable="${layer}"]`)).toHaveCount(1);
  const others = (await rows.evaluateAll(els => els.map(e => e.getAttribute('data-unavailable')))).filter(id => id !== layer);
  expect(others, 'other unavailable layers').toEqual(PUBLIC_RELIEF && others.length ? ['bottom-relief'] : []);
  if (others.length) await expect(page.locator('[data-unavailable="bottom-relief"]')).toHaveText('Depth shading unavailable.');
}
/** M45: no layer is unavailable, except Depth shading's missing test archive when a public pointer is committed. */
async function noneUnavailable(page: Page) {
  const ids = await page.locator('[data-unavailable]').evaluateAll(els => els.map(e => e.getAttribute('data-unavailable')));
  expect(ids, 'unavailable layers').toEqual(PUBLIC_RELIEF && ids.length ? ['bottom-relief'] : []);
  if (ids.length) await expect(page.locator('[data-unavailable="bottom-relief"]')).toHaveText('Depth shading unavailable.');
}
// M42: the contour click spec reads the ft-v1 contract (30 ft interval, survey edge, 2008 surveys) from a pinned copy of
// the ft-v1 overview committed on main d649d5b7 (sha256 187561c0…), not from whichever release the repo commits.
const CONTOURS_V1_OVERVIEW = readFileSync(new URL('../tests/fixtures/depth-contours/morro-bay-ft-v1-overview.geojson', import.meta.url));
async function serveV1Contours(page: Page, only?: string) {
  // A legacy listing cannot carry a later release's four-file hashes. Serve
  // the same checked geometry at the one URL under test in RF0035-8.
  await page.route('**/regions/morro-bay/region.json', async route => {
    const response = await route.fetch();
    const index = await response.json();
    delete index.contour_reference;
    index.chart_files = only ? [only, 'shoreline-overview.geojson']
      : index.chart_files.filter((file: string) => !file.startsWith('depth-reference'));
    await route.fulfill({response, json: index});
  });
  const asked: string[] = [];
  await page.route(/\/regions\/morro-bay\/depth-(?:contours|reference)(?:-overview)?\.geojson$/, route => {
    const file = new URL(route.request().url()).pathname.split('/').pop()!;
    asked.push(file);
    if (file !== (only ?? 'depth-contours-overview.geojson')) return route.abort();
    return route.fulfill({body: CONTOURS_V1_OVERVIEW, contentType: 'application/geo+json'});
  });
  return asked;
}
const TINY = readFileSync(new URL('../tests/fixtures/basemap/tiny.pmtiles', import.meta.url));
const ARCHIVE = 'tiles/basemap/ca-coast-fixture.pmtiles';
/** FE-10's manifest and archive, answered by byte range as R2 answers the PMTiles reader. */
async function serveBasemap(page: Page) {
  await page.route('**/feeds/tiles/basemap/manifest.json', route => route.fulfill({json: {schema_version: 1, key: ARCHIVE}}));
  await page.route(`**/feeds/${ARCHIVE}`, route => {
    const range = /bytes=(\d+)-(\d+)/.exec(route.request().headers().range ?? '');
    if (!range) return route.fulfill({body: TINY, headers: {'Accept-Ranges': 'bytes'}});
    const start = Number(range[1]), end = Math.min(Number(range[2]), TINY.length - 1);
    return route.fulfill({status: 206, body: TINY.subarray(start, end + 1),
      headers: {'Content-Range': `bytes ${start}-${end}/${TINY.length}`, 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream'}});
  });
}
const viewOf = (value: string | null) => { const [latitude, longitude, zoom] = (value ?? '').split(',').map(Number); return {latitude, longitude, zoom}; };
const toggle = (page: Page, name: string) => page.getByRole('group', {name: 'Map presentation'}).getByRole('button', {name, exact: true});
const params = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);

test('3D shows the terrain; switching to 2D keeps place, target, profile, hour and selection', async ({page, pageErrors, v2}) => {
  const three: string[] = [];
  page.on('request', request => { if (/\/assets\/(?:viewer|embed|terrain)\./.test(request.url())) three.push(request.url()); });
  await holdCoastData(page);
  // This multi-presentation/history sequence can outlast the real fetch timeout.
  const terrain = await syntheticTerrain(page);
  terrain.release();
  await v2.open('app', {...PLACE, presentation: 'chart'});
  await expect(page.locator('.app-map')).toBeVisible();
  expect(three, 'Chart loads no renderer').toEqual([]);

  await toggle(page, '3D').click();
  const host = page.locator('.app-terrain');
  await expect(host).toBeVisible();
  await expect(host).toHaveAttribute('data-coast-theme', 'tokens');
  // The managed renderer marks its scene with the perspective it draws.
  const perspective = () => host.evaluate(el => el.shadowRoot?.getElementById('scene')?.dataset.perspective ?? null);
  await expect.poll(perspective).toBe('3d');
  await expect(toggle(page, '3D')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.app-map')).toBeHidden();
  expect(three.length, 'the renderer loads on the first terrain choice').toBeGreaterThan(0);
  expect(params(page)).toMatchObject({...PLACE, presentation: '3d'});

  await toggle(page, '2D').click();
  await expect.poll(perspective).toBe('2d');
  expect(params(page)).toMatchObject({...PLACE, presentation: '2d'});
  await page.goBack();
  await expect.poll(perspective).toBe('3d');
  await toggle(page, 'Chart').click();
  await expect(host).toBeHidden();
  await expect(page.locator('.app-map')).toBeVisible();
  // Chart may mount late or already have moved while hidden. Check its rendered camera too:
  // the URL alone can still look right when the automatic 3D entry zoom has leaked into Chart.
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  await expect(page.locator('.app-chart')).toHaveAttribute('data-view', PLACE.view);
  // The DOM can reflect the choice before Playwright receives the history URL update.
  await expect.poll(() => params(page)).toMatchObject({...PLACE, presentation: 'chart'});
  await v2.a11y('v2-map-chart');
  expect(pageErrors).toEqual([]);
});

test('from 2D, Chart selects the Chart and 2D comes back, keeping the place', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  await v2.open('app', {...PLACE, presentation: '2d'});
  const host = page.locator('.app-terrain');
  const perspective = () => host.evaluate(el => el.shadowRoot?.getElementById('scene')?.dataset.perspective ?? null);
  await expect.poll(perspective).toBe('2d');
  // The stage's own setPerspective is reported back through onPerspective; Chart must not read that as a 3D choice.
  await toggle(page, 'Chart').click();
  await expect(toggle(page, 'Chart')).toHaveAttribute('aria-pressed', 'true');
  await expect(host).toBeHidden();
  await expect(page.locator('.app-map')).toBeVisible();
  expect(params(page)).toMatchObject({...PLACE, presentation: 'chart'});
  await toggle(page, '2D').click();
  await expect(host).toBeVisible();
  await expect.poll(perspective).toBe('2d');
  expect(params(page)).toMatchObject({...PLACE, presentation: '2d'});
  expect(pageErrors).toEqual([]);
});

test('the terrain chrome sits clear of the stage chrome and axe is clean', async ({page, v2}) => {
  await holdCoastData(page);
  await v2.open('app', {...PLACE, presentation: '3d'});
  await expect.poll(() => page.locator('.app-terrain').evaluate(el => [...(el.shadowRoot?.querySelectorAll('link') ?? [])].every(l => !!(l as HTMLLinkElement).sheet) && !!el.shadowRoot?.getElementById('scene'))).toBe(true);
  await expect(page.locator('#app-stage-note')).toBeEmpty();
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width, 'no horizontal page scroll').toBeLessThanOrEqual(page.viewportSize()!.width);
  await v2.a11y('v2-map-terrain');
});

test('with WebGL disabled the stage says the map graphics could not start, hides the map-only controls, and axe is clean', async ({page, v2}) => {
  await blockWebgl(page, EVERY_LOAD);
  await holdCoastData(page);
  await v2.open('app', {...PLACE, presentation: '3d'});
  // RF1925-2: a Chart that cannot start is explained once; the presentation toggle (and the terrain message it carried) is gone, not dead.
  await expect(page.getByRole('status').filter({hasText: GRAPHICS})).toBeVisible();
  await expect(page.locator('.app-map')).toBeVisible();
  await expect(page.locator('.app-terrain')).toBeHidden();
  await expect(page.getByRole('group', {name: 'Map presentation'})).toHaveCount(0);
  expect(params(page).presentation, 'the link keeps the request').toBe('3d');
  // SC1922-07: the layer buttons stay, but every one is aria-disabled with the reason. On a phone they sit in the Layers panel.
  if (page.viewportSize()!.width < 1024) await page.getByRole('button', {name: 'Layers', exact: true}).click();
  const toggles = page.locator('.ui-rail-toggle');
  await expect(toggles.first()).toBeVisible();
  for (const t of await toggles.all()) await expect(t).toHaveAttribute('aria-disabled', 'true');
  await v2.a11y('v2-map-no-webgl');
});

/** addInitScript arguments are JSON, so "every load" is a number, not Infinity. */
const EVERY_LOAD = 1_000_000;
const GRAPHICS = 'This browser could not start the map graphics.';
/** The Chart's WebGL context is refused for the first `loads` document loads of this tab (counted in sessionStorage); the 2D canvas is untouched. */
const blockWebgl = (page: Page, loads: number) => page.addInitScript(limit => {
  if (window !== window.top) return;
  const n = Number(sessionStorage.getItem('rf1925-loads') ?? '0') + 1;
  sessionStorage.setItem('rf1925-loads', String(n));
  if (n > limit) return;
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
    return /webgl/i.test(kind) ? null : (original as (...a: unknown[]) => unknown).call(this, kind, ...rest);
  } as typeof original;
}, loads);
/** The map's own Try again (the brief has a different one for its ranking). */
const retryButton = (page: Page) => page.getByRole('region', {name: 'Map'}).getByRole('button', {name: 'Try again', exact: true});
const notice = (page: Page) => page.getByRole('status').filter({hasText: GRAPHICS});
const overlap = (a: {x: number; y: number; width: number; height: number}, b: {x: number; y: number; width: number; height: number}) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

async function zoomClearOf(page: Page, status: Locator, label = 'Zoom in') {
  const zoom = page.locator('.app-chart').getByRole('button', {name: label, exact: true});
  await expect(status).toBeVisible();
  await expect(zoom).toBeEnabled();
  const box = (await zoom.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(overlap((await status.boundingBox())!, box), 'the notice does not cover any part of Zoom in').toBe(false);
  return zoom;
}

test('Try again reloads the same address once by keyboard and the Chart recovers when graphics return', async ({page, v2, isMobile}) => {
  await blockWebgl(page, 1);
  await holdCoastData(page);
  const loads: string[] = [];
  page.on('load', () => loads.push(page.url()));
  await v2.open('app', {...PLACE, presentation: 'chart', layers: 'swell', current: 'off'});
  await page.evaluate(() => { location.hash = 'rf1925'; });
  await expect(notice(page)).toBeVisible();
  // SC1922-07: the layer buttons stay (the phone's Layers trigger, the laptop's rail), disabled with the reason, instead of vanishing.
  if (isMobile) await expect(page.getByRole('button', {name: 'Layers', exact: true})).toHaveCount(1);
  else await expect(page.locator('.app-rail')).toHaveCount(1);
  await expect(page.getByRole('group', {name: 'Map presentation'})).toHaveCount(0);
  await expect(page.locator(isMobile ? 'input[aria-label="Hour"]' : '.app-dock')).toBeVisible();
  const before = page.url();
  expect(before).toContain('#rf1925');
  const retry = retryButton(page);
  await expect(retry).toHaveCount(1);
  expect((await retry.boundingBox())!.height, 'a full-size target').toBeGreaterThanOrEqual(44);
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  expect(page.url(), 'the complete address is kept').toBe(before);
  expect(loads.length, 'one initial load and one reload').toBe(2);
  await expect(page.getByRole('group', {name: 'Map presentation'})).toBeVisible();
});

test('where graphics never start the notice returns after Try again and nothing reloads by itself', async ({page, v2}) => {
  await blockWebgl(page, EVERY_LOAD);
  await holdCoastData(page);
  let loads = 0;
  page.on('load', () => { loads++; });
  await v2.open('app', {...PLACE, presentation: 'chart'});
  await expect(notice(page)).toBeVisible();
  await retryButton(page).click();
  await expect.poll(() => loads).toBe(2);
  await expect(notice(page)).toBeVisible();
  await page.waitForTimeout(1500);
  expect(loads, 'no automatic reload loop').toBe(2);
});

for (const width of [390, 320]) {
  test(`the failed-map notice is readable and clear of the header and time controls at ${width} px wide`, async ({page, v2, isMobile}) => {
    test.skip(!isMobile, 'the phone layout');
    await blockWebgl(page, EVERY_LOAD);
    await holdCoastData(page);
    await page.setViewportSize({width, height: 844});
    await v2.open('app', {...PLACE, presentation: 'chart'});
    await expect(notice(page)).toBeVisible();
    const box = (await page.locator('.app-stage-failed').boundingBox())!;
    expect(box.x, 'inside the viewport').toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), 'no horizontal page scroll').toBeLessThanOrEqual(width);
    const retry = (await retryButton(page).boundingBox())!;
    expect(retry.height).toBeGreaterThanOrEqual(44);
    for (const clear of ['.app-top', '.ui-sheet', '.app-tabs']) expect(overlap(box, (await page.locator(clear).boundingBox())!), `clear of ${clear}`).toBe(false);
  });
}

test('the failed-map notice sits clear of the dock on a laptop', async ({page, v2, isMobile}) => {
  test.skip(isMobile, 'the laptop layout');
  await blockWebgl(page, EVERY_LOAD);
  await holdCoastData(page);
  await v2.open('app', {...PLACE, presentation: 'chart'});
  await expect(notice(page)).toBeVisible();
  const box = (await page.locator('.app-stage-failed').boundingBox())!;
  expect(overlap(box, (await page.locator('.app-dock').boundingBox())!)).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test('unavailable terrain data returns the stage to Chart with v1\'s message', async ({page, v2}) => {
  await failCoastData(page);
  await v2.open('app', {...PLACE, presentation: '2d'});
  await zoomClearOf(page, page.getByRole('status').filter({hasText: UNAVAILABLE}));
  await expect(page.locator('.app-map')).toBeVisible();
  await expect(toggle(page, '2D')).toBeDisabled();
});

test('a region without terrain offers Chart only, says why, and leaves all of Zoom in usable', async ({page, v2, isMobile}) => {
  await page.setViewportSize(isMobile ? {width: 320, height: 844} : {width: 1440, height: 900});
  const day = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date());
  const place = {region: 'santa-cruz-monterey-bay', port: 'santa-cruz'};
  await v2.open('app', {...place, day, presentation: '3d', view: '36.95000,-122.02000,11'});
  const status = page.locator('#app-stage-note');
  await expect(status).toHaveText('No reviewed coastal terrain covers this region yet.');
  await expect(toggle(page, 'Chart')).toHaveAttribute('aria-pressed', 'true');
  for (const name of ['2D', '3D']) {
    await expect(toggle(page, name)).toBeDisabled();
    await expect(toggle(page, name)).toHaveAttribute('aria-describedby', 'app-stage-note');
  }
  const chart = page.locator('.app-chart');
  await expect(chart).toHaveAttribute('aria-busy', 'false');
  const zoom = await zoomClearOf(page, status);
  const canvas = chart.locator('canvas.maplibregl-canvas');
  const before = await canvas.screenshot();
  const {width, height} = (await zoom.boundingBox())!;
  const zoomLevel = () => viewOf(new URL(page.url()).searchParams.get('view')).zoom;
  for (const y of [5, height / 2, height - 5]) {
    const previous = zoomLevel();
    await zoom.click({position: {x: width / 2, y}, timeout: 5000});
    await expect.poll(zoomLevel).toBeGreaterThan(previous);
  }
  expect((await canvas.screenshot()).equals(before), 'the chart draws the changed view').toBe(false);
  expect(params(page)).toMatchObject({...place, day});
  await expect(status).toBeVisible();
});

test('at the desktop breakpoint the Spanish chart notice wraps at 200% without covering the controls', async ({page, v2, isMobile}) => {
  test.skip(isMobile, 'the desktop layout');
  await page.setViewportSize({width: 1024, height: 900});
  await page.route('**/chart-notice-text-size.css', route => route.fulfill({contentType: 'text/css', body: 'html { font-size: 200%; }'}));
  await v2.open('app', {region: 'santa-cruz-monterey-bay', presentation: 'chart', lang: 'es'});
  await page.addStyleTag({url: '/chart-notice-text-size.css'});
  const status = page.locator('#app-stage-note');
  await expect(status).toHaveText('Aún no hay terreno costero revisado que cubra esta región.');
  await expect(status).toHaveCSS('font-size', '26px');
  const zoom = await zoomClearOf(page, status, 'Acercar');
  await page.locator(SOURCES_LINK).click({trial: true});
  const before = new URL(page.url()).searchParams.get('view');
  await zoom.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => new URL(page.url()).searchParams.get('view')).not.toBe(before);
});

// The time dock (FE-12): the horizon is the 169 whole hours from now; the dock's hour reaches the renderer.
const HOUR_MS = 3_600_000;
const hourParam = (ms: number) => new Date(ms).toISOString().slice(0, 16) + 'Z';
const horizonStart = () => Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
const urlHour = (page: Page) => new URL(page.url()).searchParams.get('hour');

test('the terrain receives the dock\'s hour', async ({page, pageErrors, v2, isMobile}) => {
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: '3d'});
  const host = page.locator('.app-terrain');
  await expect(host).toHaveAttribute('data-hour', /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/);
  // The phone's day chips are in the sheet body, below its initial peek.
  if (isMobile) {
    const handle = page.locator('.ui-sheet-handle');
    await handle.focus();
    await handle.press('End');
    await expect(page.locator('.ui-sheet')).toHaveAttribute('data-detent', 'full');
  }
  // Tomorrow is a full day: reveal its chip before an actionable click.
  const tomorrow = page.getByRole('group', {name: 'Day'}).getByRole('button').nth(1);
  await tomorrow.scrollIntoViewIfNeeded();
  await expect(tomorrow).toBeInViewport();
  await tomorrow.click();
  await expect.poll(() => urlHour(page)).not.toBeNull();
  const slider = page.locator('input[aria-label="Hour"]');
  const atStart = await slider.inputValue() === '0';
  const beforeKey = urlHour(page);
  await slider.focus();
  await page.keyboard.press(atStart ? 'End' : 'Home');
  await expect(page.locator('.ui-dock-readout')).toHaveText(atStart ? 'Tomorrow · 11 pm' : 'Tomorrow · 12 am');
  await expect(slider).toHaveAttribute('aria-valuetext', atStart ? 'Tomorrow · 11 pm' : 'Tomorrow · 12 am');
  // The address follows the slider a beat after the readout does: wait for the key's hour, not the old one.
  await expect.poll(() => urlHour(page)).not.toBe(beforeKey);
  const chosen = urlHour(page)!;
  await expect(host).toHaveAttribute('data-hour', chosen.replace('Z', ':00.000Z'));
  expect(pageErrors).toEqual([]);
});

test('play steps hours, stops at the end of the horizon and pauses when the page is hidden', async ({page, pageErrors, v2, isMobile}) => {
  test.skip(isMobile, 'the play button is the desktop dock\'s');
  // Keep both navigations in the same horizon: a load across a UTC hour boundary
  // would otherwise make the requested start hour stale and correctly disable Play.
  const start = horizonStart();
  await page.clock.setFixedTime(new Date(start));
  const end = start + 168 * HOUR_MS;
  await v2.open('app', {region: 'morro-bay', hour: hourParam(end - 2 * HOUR_MS)});
  await page.getByRole('button', {name: 'Play'}).click();
  await expect(page.getByRole('button', {name: 'Pause'})).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', {name: 'Play'})).toBeVisible({timeout: 10_000});
  // Playback can stop on the preview before its debounced hour reaches the URL.
  await expect.poll(() => Date.parse(urlHour(page)!), {message: 'stopped on the horizon\'s last hour'}).toBeGreaterThanOrEqual(end);
  await page.waitForTimeout(1500);
  expect(Date.parse(urlHour(page)!)).toBeLessThanOrEqual(end);

  await page.goto(v2.url('app', {region: 'morro-bay', hour: hourParam(start)}));
  await page.getByRole('button', {name: 'Play'}).click();
  await expect.poll(() => urlHour(page)).not.toBe(hourParam(start));
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', {configurable: true, get: () => true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.getByRole('button', {name: 'Play'})).toHaveAttribute('aria-pressed', 'false');
  const paused = urlHour(page);
  await page.waitForTimeout(2500);
  expect(urlHour(page), 'no step while hidden').toBe(paused);
  expect(pageErrors).toEqual([]);
});

test('prefers-reduced-motion never auto-plays: the button steps one hour per press', async ({page, pageErrors, v2, isMobile}) => {
  test.skip(isMobile, 'the step button is the desktop dock\'s');
  await page.emulateMedia({reducedMotion: 'reduce'});
  const start = horizonStart();
  // Keep the requested first hour inside the horizon even if navigation crosses an hour.
  await page.clock.setFixedTime(new Date(start));
  await v2.open('app', {region: 'morro-bay', hour: hourParam(start)});
  await expect(page.getByRole('button', {name: 'Play'})).toHaveCount(0);
  await page.getByRole('button', {name: 'Next hour'}).click();
  await expect.poll(() => urlHour(page)).toBe(hourParam(start + HOUR_MS));
  await page.waitForTimeout(2500);
  expect(urlHour(page), 'one press, one hour').toBe(hourParam(start + HOUR_MS));
  await v2.a11y('v2-dock-reduced-motion');
  expect(pageErrors).toEqual([]);
});

for (const reduced of [false, true]) {
  test(`the final forecast hour disables ${reduced ? 'Next hour' : 'Play'} and the slider can return to earlier hours`, async ({page, pageErrors, v2, isMobile}) => {
    test.skip(isMobile, 'the playback control is in the desktop dock');
    await page.clock.setFixedTime(new Date('2026-10-05T20:00:00Z'));
    await page.emulateMedia({reducedMotion: reduced ? 'reduce' : 'no-preference'});
    const end = Date.parse('2026-10-12T20:00:00Z');
    await v2.open('app', {region: 'morro-bay', hour: hourParam(end - HOUR_MS)});
    const forward = page.getByRole('button', {name: reduced ? 'Next hour' : 'Play', exact: true});
    await expect(forward).toBeEnabled();
    await forward.click();
    await expect.poll(() => urlHour(page)).toBe(hourParam(end));
    await expect(forward).toBeDisabled();
    const slider = page.getByRole('slider', {name: 'Hour', exact: true});
    await expect(slider).toBeEnabled();
    await slider.focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => urlHour(page)).toBe(hourParam(end - HOUR_MS));
    await expect(forward).toBeEnabled();
    expect(pageErrors).toEqual([]);
  });
}

// MAP-SOURCES-PAGE-1 (G 2026-11-18): the map draws no source text; its one source control is a "Sources" link to /sources#data-sources.
const SOURCES_LINK = '.app-chart .map-sources-link a[data-sources-link]';
const NO_ATTRIBUTION = '.app-chart .maplibregl-ctrl-attrib';
async function sourcesLinkOnly(page: Page) {
  await expect(page.locator(SOURCES_LINK)).toHaveText('Sources');
  await expect(page.locator(SOURCES_LINK)).toHaveAttribute('href', '/sources#data-sources');
  await expect(page.locator(NO_ATTRIBUTION), 'no credit text on the map').toHaveCount(0);
}

test('the Chart draws the basemap and the Morro Bay coastline with a Sources link and no credit text', async ({page, pageErrors, v2}) => {
  const fetched: string[] = [];
  page.on('response', response => { if (/ca-coast-fixture\.pmtiles|shoreline(?:-overview)?\.geojson/.test(response.url())) fetched.push(`${response.status()} ${new URL(response.url()).pathname}`); });
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: '35.38000,-120.88000,11'});
  const chart = page.locator('.app-chart');
  await expect(chart.locator('canvas.maplibregl-canvas')).toBeVisible();
  await sourcesLinkOnly(page);
  await expect(chart.locator('.maplibregl-ctrl-scale')).toHaveText(/nm|ft/);
  await expect.poll(() => fetched.some(f => f.startsWith('206 /feeds/tiles/basemap/')), {message: 'the basemap is read by range'}).toBe(true);
  // #617: below the detail zoom the Chart draws the overview shoreline only.
  await expect.poll(() => fetched).toContain('200 /regions/morro-bay/shoreline-overview.geojson');
  expect(fetched.filter(f => f.endsWith('/shoreline.geojson')), 'no full shoreline at the opening zoom').toEqual([]);
  await expect(chart).toHaveAttribute('data-view', '35.38000,-120.88000,11');
  await noneUnavailable(page);
  await v2.a11y('v2-map-chart-engine');
  // At ?view= zoom 13 (MapLibre 12) it opens on the full shoreline, read once.
  fetched.length = 0;
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: '35.38000,-120.88000,13'});
  await expect(chart.locator('canvas.maplibregl-canvas')).toBeVisible();
  await expect.poll(() => fetched).toContain('200 /regions/morro-bay/shoreline.geojson');
  await page.waitForTimeout(1000);
  expect(fetched.filter(f => f.includes('/shoreline')), 'the full shoreline once, no overview').toEqual(['200 /regions/morro-bay/shoreline.geojson']);
  expect(pageErrors).toEqual([]);
});

test('a failing coastline marks only its layer unavailable; the basemap keeps drawing', async ({page, v2}) => {
  // #617: a failed overview shoreline falls back to the full one; only when both fail is the layer unavailable.
  const asked: string[] = [];
  await page.route(/\/regions\/morro-bay\/shoreline(?:-overview)?\.geojson$/, route => { asked.push(new URL(route.request().url()).pathname); return route.fulfill({status: 503, body: 'Offline map test'}); });
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart'});
  if (page.viewportSize()!.width < 1024) await page.getByRole('button', {name: 'Layers'}).click();
  await expect(page.locator('[data-unavailable="coastline"]')).toHaveText('Coastline unavailable.');
  await onlyUnavailable(page, 'coastline');
  await sourcesLinkOnly(page);
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  expect(asked).toEqual(['/regions/morro-bay/shoreline-overview.geojson', '/regions/morro-bay/shoreline.geojson']);
});

// RF2115-5 first_chart_local_delayed_frame: a held local basemap keeps the Chart from its first idle frame, so the stage says it is loading
// (a polite status in the chrome stack, and only the Chart host is aria-busy); once the basemap answers, the same status empties and the host is not busy.
test('the first Chart says "Loading the map…" and is busy until its basemap is released, then neither', async ({page, pageErrors, v2}) => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const asked: string[] = [];
  await page.route(`**/feeds/${ARCHIVE}`, async route => { asked.push(route.request().url()); await held; await route.fallback(); });
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: '35.38000,-120.88000,11'});
  const chart = page.locator('.app-chart');
  const status = page.locator('[data-chart-loading-status]');
  await expect(status).toBeVisible();
  await expect(status).toHaveText('Loading the map…');
  await expect(status).toHaveAttribute('role', 'status');
  await expect(chart).toHaveAttribute('aria-busy', 'true');
  // Only the Chart host is busy because of the map: the status and the presentation toggle around it are never marked busy.
  await expect(page.locator('.app-chart[aria-busy="true"]')).toHaveCount(1);
  await expect(page.locator('.app-presentation [aria-busy], .app-presentation[aria-busy]'), 'the status stays in the chrome stack, not busy').toHaveCount(0);
  await expect(page.locator('[data-chart-loading-status]')).toHaveCount(1);
  // SCB-11: the Chart's downloads wait for the first verdict, at most MAP_WAIT_MAX_MS (6 s) when the coast report never answers.
  await expect.poll(() => asked.length, {message: 'the held basemap was asked for', timeout: 12_000}).toBeGreaterThan(0);
  await zoomClearOf(page, status);
  release();
  await expect(chart.locator('canvas.maplibregl-canvas')).toBeVisible();
  await expect(status).toHaveText('');
  await expect(chart).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('.app-chart[aria-busy="true"]')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('RF2205-9: an overview-only region never asks for the full shoreline, even after the overview fails', async ({page, v2}) => {
  const asked: string[] = [];
  await page.route('**/regions/morro-bay/region.json', async route => {
    const response = await route.fetch();
    await route.fulfill({response, json: {...await response.json(), chart_files: ['shoreline-overview.geojson']}});
  });
  await page.route(/\/regions\/morro-bay\/shoreline(?:-overview)?\.geojson$/, route => { asked.push(new URL(route.request().url()).pathname); return route.fulfill({status: 503, body: 'Offline map test'}); });
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: '35.38000,-120.88000,13'});
  if (page.viewportSize()!.width < 1024) await page.getByRole('button', {name: 'Layers'}).click();
  await expect(page.locator('[data-unavailable="coastline"]')).toHaveText('Coastline unavailable.');
  await onlyUnavailable(page, 'coastline');
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  await page.waitForTimeout(500);
  expect(asked.filter(path => path.endsWith('/shoreline.geojson')), 'the unlisted full shoreline is never asked for').toEqual([]);
  expect(asked).toContain('/regions/morro-bay/shoreline-overview.geojson');
});

// MAP-SOURCES-PAGE-1 replaces BL-SC-1's folded credits: at phone and desktop width the Chart's one source control is the
// "Sources" link, a full touch target, whatever base the region opens on (Morro Bay opens on Aerial), and no credit text shows.
test('the Chart shows only a touch-sized Sources link on a phone and on the desktop', async ({page, pageErrors, v2}) => {
  await page.route('https://imagery.nationalmap.gov/**', route => route.fulfill({body: PIXEL, contentType: 'image/png', headers: {'Access-Control-Allow-Origin': '*'}}));
  await holdCoastData(page);
  const link = page.locator(SOURCES_LINK);
  const touchSized = async () => {
    await sourcesLinkOnly(page);
    const box = (await link.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
  };
  for (const [region, width] of [['morro-bay', 390], ['cambria-san-simeon', 360]] as const) {
    await page.setViewportSize({width, height: 844});
    await v2.open('app', {region, presentation: 'chart'});
    await touchSized();
  }
  await page.setViewportSize({width: 1280, height: 900});
  await touchSized();
  expect(pageErrors).toEqual([]);
});

test('Chart → 3D → Chart keeps the centre within one zoom step', async ({page, v2}) => {
  await holdCoastData(page);
  (await syntheticTerrain(page)).release();
  await v2.open('app', {...PLACE, presentation: 'chart'});
  const chart = page.locator('.app-chart');
  await expect(chart.locator('canvas.maplibregl-canvas')).toBeVisible();
  const before = viewOf(await chart.getAttribute('data-view'));
  await toggle(page, '3D').click();
  const host = page.locator('.app-terrain');
  const canvas = host.locator('canvas');
  await expect(canvas).toBeVisible();
  await expect(host.locator('#loading')).toHaveCount(0);
  // The renderer reports user moves to the link. Pan out and back without changing the entry zoom.
  await canvas.press('ArrowLeft');
  await canvas.press('ArrowRight');
  const entryZoom = before.zoom - 0.5;
  await expect.poll(() => viewOf(params(page).view).zoom, {message: 'the link records the half-step wider 3D entry zoom'}).toBe(entryZoom);
  await toggle(page, 'Chart').click();
  await expect(chart).toBeVisible();
  const after = viewOf(await chart.getAttribute('data-view'));
  expect(Math.abs(after.latitude - before.latitude)).toBeLessThan(0.01);
  expect(Math.abs(after.longitude - before.longitude)).toBeLessThan(0.01);
  expect(Math.abs(after.zoom - before.zoom)).toBeLessThanOrEqual(1);
  await expect.poll(() => viewOf(params(page).view).zoom, {message: 'the link keeps the settled zoom on return to Chart'}).toBe(entryZoom);
});

// Seafloor (FE-14): a synthetic publication (tests/fixtures/seafloor/chart.pmtiles, built by
// build-chart.mjs) with its manifest and the regional ledger whose SHA-256 the manifest names,
// answered as the Worker answers them. Candidate A covers the view's centre, offshore.
const SEAFLOOR = readFileSync(new URL('../tests/fixtures/seafloor/chart.pmtiles', import.meta.url));
const SEAFLOOR_LEDGER = JSON.stringify({region: 'morro-bay', reaches: [
  {id: 'morro-bay-fx1', region: 'morro-bay', status: 'habitat-screened'}, {id: 'morro-bay-fx2', region: 'morro-bay', status: 'habitat-held-for-screen'}]});
const SEAFLOOR_PLACE = {region: 'morro-bay', presentation: 'chart', view: '35.35300,-120.94800,13', target: 'lingcod'};
const HELD = 'Seafloor habitat is held for screening review';
const EXPIRED = 'Seafloor screening has expired and is being refreshed';
const byRange = (route: Route, bytes: Buffer) => {
  const range = /bytes=(\d+)-(\d+)/.exec(route.request().headers().range ?? '');
  if (!range) return route.fulfill({body: bytes, headers: {'Accept-Ranges': 'bytes'}});
  const start = Number(range[1]), end = Math.min(Number(range[2]), bytes.length - 1);
  return route.fulfill({status: 206, body: bytes.subarray(start, end + 1),
    headers: {'Content-Range': `bytes ${start}-${end}/${bytes.length}`, 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream'}});
};
async function serveSeafloor(page: Page, manifest: Record<string, unknown> = {}): Promise<string[]> {
  const archive: string[] = [], expires = new Date(Date.now() + 86_400_000).toISOString();
  await page.route('**/feeds/tiles/seafloor/manifest-morro-bay.json', route => route.fulfill({headers: {'Cache-Control': 'no-store'}, json: {
    schema_version: 1, region: 'morro-bay', status: 'ready', expires_at: expires, archive_sha256: 'f'.repeat(64),
    ledger_sha256: createHash('sha256').update(SEAFLOOR_LEDGER).digest('hex'), source_attribution: ['Fixture Survey Lab'],
    source_use_notice: 'Retain source-specific terms and credits.', planning_notice: 'Planning only. Not a navigation chart. Check current CDFW regulations.', ...manifest}}));
  await page.route('**/feeds/tiles/seafloor/regions/morro-bay/ledger.json', route => route.fulfill({body: SEAFLOOR_LEDGER, contentType: 'application/json'}));
  await page.route('**/feeds/tiles/seafloor/seafloor-morro-bay.pmtiles', route => { archive.push(route.request().url()); return byRange(route, SEAFLOOR); });
  return archive;
}
const narrow = (page: Page) => page.viewportSize()!.width < 1024;
/** The rail and legend: on a phone they are the sheet's Layers panel. */
const showLayers = async (page: Page) => { if (narrow(page)) await page.getByRole('button', {name: 'Layers', exact: true}).click(); };
const hideLayers = async (page: Page) => { if (narrow(page)) await page.getByRole('button', {name: 'Done'}).click(); };

test('layer presets preserve Back and helm view makes controls larger', async ({page, v2}) => {
  await v2.open('app', {...PLACE, presentation: 'chart', layers: 'seafloor', current: 'off'});
  await showLayers(page);
  const presets = page.getByRole('group', {name: 'Layer presets'});
  await presets.getByRole('button', {name: 'Offshore'}).click();
  // MB-13 (§ 2.5): one field at a time, so Offshore shows water temp and its contrast without chlorophyll.
  expect(params(page).layers).toBe('water-temp,sst-contrast,swell');
  expect(params(page).current).toBe('off');
  await expect(presets.getByRole('button', {name: 'Offshore'})).toHaveAttribute('aria-pressed', 'true');
  await page.goBack();
  expect(params(page).layers).toBe('seafloor');
  const bodyText = () => page.locator('body').evaluate(body => parseFloat(getComputedStyle(body).fontSize));
  const baseText = await bodyText();
  await page.getByRole('switch', {name: 'Large controls'}).click();
  await expect(page.locator('html')).toHaveClass(/helm/);
  expect(await bodyText(), 'Large controls raises the body text one token step').toBeGreaterThan(baseText);
  if (narrow(page)) {
    const small = await page.locator('button:visible, select:visible, input:visible, [role="switch"]:visible').evaluateAll(buttons => buttons.filter(button => {
      const rect = button.getBoundingClientRect();
      return rect.width < 48 || rect.height < 48;
    }).map(button => button.outerHTML.slice(0, 200)));
    expect(small).toEqual([]);
  }
  await v2.a11y('v2-map-helm');
  await page.reload();
  await expect(page.locator('html')).toHaveClass(/helm/);
});
/** Phone only: after the Layers panel, the sheet rests at half and covers the chart's centre (where the contours and fields draw). Drop it back to peek so the map is visible again. */
const collapseSheet = async (page: Page) => {
  if (!narrow(page)) return;
  await page.locator('.ui-sheet-handle').focus();
  await page.keyboard.press('Home');
  await expect(page.locator('.ui-sheet')).toHaveAttribute('data-detent', 'peek');
  await page.locator('.ui-sheet').evaluateAll(sheets => Promise.all(sheets.flatMap(sheet => sheet.getAnimations().map(slide => slide.finished.catch(() => undefined)))));
};
// A phone sheet still sliding to peek (220 ms) covers the centre: a click there lands in the Brief, the sheet
// moves to half and every later click hits the hour slider. Let the slide finish first.
const clickCentre = async (page: Page) => {
  await page.locator('.ui-sheet').evaluateAll(sheets => Promise.all(sheets.flatMap(sheet => sheet.getAnimations().map(slide => slide.finished.catch(() => undefined)))));
  const at = await chartCentre(page);
  await page.mouse.click(at.x, at.y);
};

test('Seafloor draws screened candidates and cells in Chart, names its surveys, and toggling removes its layers', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  const archive = await serveSeafloor(page);
  await v2.open('app', {...SEAFLOOR_PLACE, layers: 'seafloor'});
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  await expect.poll(() => archive.length, {message: 'the archive is read by range once the publication is admitted'}).toBeGreaterThan(0);
  // The candidate under the centre opens the card: nominal depth, survey and year, then basis, datum and credits.
  await expect(async () => {
    await clickCentre(page);
    await expect(page.locator('.app-mark h2')).toHaveText('Habitat candidate, unverified', {timeout: 1000});
  }).toPass();
  await expect(page.locator('.app-mark-kind')).toHaveText('Terrain grade A · fits lingcod habitat 3 of 3');
  await expect(page.locator('.app-mark .ui-reading')).toHaveText('41–90 ft nominal');
  await expect(page.locator('.app-mark-source')).toHaveText('Surveyed 2010 · 2 m grid');
  const basis = page.locator('.app-mark .ui-popover-body');
  await expect(basis).toContainText('Habitat candidate, unverified. Nominal depth (NAVD88); verify on your sounder.');
  // MAP-SOURCES-PAGE-1: no survey id or publisher credit on the card; the Sources page lists them.
  await expect(basis).not.toContainText('Fixture Survey Lab');
  await expect(page.locator('.app-mark')).not.toContainText('fixture-survey-2m');

  await showLayers(page);
  const row = page.locator('.app-legend-seafloor');
  await expect(row.locator('[data-surveys="seafloor"]')).toHaveText('1 survey, 2010, some undated');
  await expect(row.locator('[data-reason="seafloor"]')).toHaveText('2 candidates in view · 1 unranked search area · 1 unranked interpreted area · unverified; nominal depth');
  await expect(row.locator('.app-legend-title')).toHaveText('Physical habitat fit, not catch probability');
  await expect(row.locator('.app-key')).toHaveCount(7);
  await row.getByRole('group', {name: 'Colour seafloor by'}).getByRole('button', {name: 'Terrain grade'}).click();
  await expect(row.locator('.app-legend-title')).toHaveText('Terrain grade');
  await expect(row.locator('.app-key').first()).toHaveAttribute('data-tone', 'strong');
  await expect(row).toContainText('A · most rugged terrain');
  await v2.a11y('v2-map-seafloor');

  // Off: its layers leave the map, the card that showed one of its candidates closes, and the same click finds nothing.
  await page.locator('.ui-rail-item', {hasText: 'Seafloor'}).getByRole('button', {name: /Seafloor/}).click();
  await expect.poll(() => params(page).layers).not.toContain('seafloor');
  await expect(row).toHaveCount(0);
  await expect(page.locator('.app-mark')).toHaveCount(0);
  await hideLayers(page);
  await clickCentre(page);
  await page.waitForTimeout(700);  // past the 550 ms pick settle (RF2205-5), so "no card" is still tested
  await expect(page.locator('.app-mark')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('A held seafloor publication draws nothing and says why', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  const archive = await serveSeafloor(page, {status: 'held'});
  await v2.open('app', {...SEAFLOOR_PLACE, layers: 'seafloor'});
  await showLayers(page);
  await expect(page.locator('[data-reason="seafloor"]')).toHaveText(HELD);
  await expect(page.locator('.app-legend-seafloor .app-key')).toHaveCount(0);
  expect(archive, 'a held publication never opens its archive').toEqual([]);
  await v2.a11y('v2-map-seafloor-held');
  expect(pageErrors).toEqual([]);
});

test('A seafloor publication that expires while drawn hides its candidates with v1\'s message', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  await serveSeafloor(page, {expires_at: new Date(Date.now() + 20_000).toISOString()});
  await v2.open('app', {...SEAFLOOR_PLACE, layers: 'seafloor'});
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  await expect(async () => {
    await clickCentre(page);
    await expect(page.locator('.app-mark h2')).toHaveText('Habitat candidate, unverified', {timeout: 1000});
  }).toPass();
  // At expiry the layer hides before it asks for a fresh publication; the card that showed a candidate closes.
  await expect(page.locator('.app-mark')).toHaveCount(0, {timeout: 30_000});
  await showLayers(page);
  await expect(page.locator('[data-reason="seafloor"]')).toHaveText(EXPIRED);
  await expect(page.locator('.app-legend-seafloor .app-key')).toHaveCount(0);
  await hideLayers(page);
  await clickCentre(page);
  await page.waitForTimeout(700);  // past the 550 ms pick settle (RF2205-5), so "no card" is still tested
  await expect(page.locator('.app-mark')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

// Protected areas (FE-19): the committed region files, always drawn on the Chart. BUCHON is a
// point well inside Point Buchon SMR (about 1 km from its edges), so a click where the Chart draws its centre lands in it.
const BUCHON = '35.24178,-120.91053';
const mapAttr = async (page: Page, name: string) => Number(await page.locator('.app-chart').getAttribute(name));

test('protected areas draw with no credit on the map, are named from zoom 11 and open their card with the official rules page', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', layers: 'none', diagnostics: '1', view: `${BUCHON},10`});
  const chart = page.locator('.app-chart');
  await expect(chart).toHaveAttribute('data-mpa', 'complete');
  await expect.poll(() => mapAttr(page, 'data-mpa-drawn'), {message: 'outlines drawn in view'}).toBeGreaterThan(0);
  await expect(chart).toHaveAttribute('data-mpa-labels', '0');
  await sourcesLinkOnly(page);

  await page.goto(v2.url('app', {region: 'morro-bay', presentation: 'chart', layers: 'none', diagnostics: '1', view: `${BUCHON},11`}));
  await expect.poll(() => mapAttr(page, 'data-mpa-labels'), {message: 'names placed at zoom 11'}).toBeGreaterThan(0);
  const centre = await chartCentre(page);
  await page.mouse.click(centre.x, centre.y);
  const card = page.locator('.app-mark');
  await expect(card.locator('h2')).toHaveText('Point Buchon State Marine Reserve');
  await expect(card.locator('.app-mark-kind')).toHaveText('State Marine Reserve');
  await expect(card.locator('.ui-reading')).toHaveText('CCR Title 14, Section 632 (b) (93)');
  await expect(card.locator('.app-mark-source')).toHaveText('CDFW ds582 · checked 2026-09-21');
  await expect(card.getByRole('link', {name: /^Regulations/})).toHaveAttribute('href', 'https://wildlife.ca.gov/Conservation/Marine/MPAs');

  await showLayers(page);
  const row = page.locator('.app-legend-mpa');
  await expect(row.locator('.app-mpa-note')).toHaveText('CDFW ds582 snapshot for this region, checked 2026-09-21.');
  await expect(row.getByRole('link', {name: 'Official rules and boundaries (CDFW)'})).toHaveAttribute('href', 'https://wildlife.ca.gov/Conservation/Marine/MPAs');
  await v2.a11y('v2-map-mpas');
  expect(pageErrors).toEqual([]);
});

test('a region its snapshot does not cover, or boundaries that fail to load, say an area without an outline may still be protected', async ({page, v2}) => {
  await holdCoastData(page);
  // Every region now names its own file (AGE-7094), so Morro Bay's areas are handed to Bodega here.
  await page.route('**/regions/bodega-point-reyes/protected-areas.geojson', route => route.fulfill({path: 'dist/data/protected-areas.geojson'}));
  await v2.open('app', {region: 'bodega-point-reyes', presentation: 'chart', layers: 'none'});
  await expect(page.locator('.app-chart')).toHaveAttribute('data-mpa', 'incomplete');
  await showLayers(page);
  await expect(page.locator('.app-legend-mpa .app-mpa-note')).toHaveText('The boundary snapshot is incomplete for this region; an area without an outline may still be protected.');

  await page.route('**/data/protected-areas.geojson', route => route.fulfill({status: 503, body: 'Offline map test'}));
  await page.goto(v2.url('app', {region: 'morro-bay', presentation: 'chart', layers: 'none'}));
  await expect(page.locator('.app-chart')).toHaveAttribute('data-mpa', 'unavailable');
  await showLayers(page);
  await expect(page.locator('.app-legend-mpa .app-mpa-note')).toHaveText('Boundaries did not load, so none are drawn; an area without an outline may still be protected.');
  await expect(page.locator('[data-unavailable="mpas"]'), 'the row speaks for the layer').toHaveCount(0);
});

// FE-18: atlas reef marks on the Chart and the one mark card. SC26-001 sits alone (the next mark is
// 750 m away), so a click where the Chart draws its centre, with the view on it, picks it.
const MARK = {id: 'SC26-001', name: 'Southern rocky rise', view: '35.164314,-120.843179,14'};

test('clicking a reef mark sets ?spot=, drops ?habitat= and opens its card; closing returns focus to the chart', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', profile: 'boat', target: 'lingcod', habitat: 'reef:r1', view: MARK.view});
  const chart = page.locator('.app-chart');
  await expect(chart.locator('canvas.maplibregl-canvas')).toBeVisible();
  await expect(chart).toHaveAttribute('data-marks', /^[1-9]\d*$/);
  const centre = await chartCentre(page);
  await expect(async () => {
    await page.mouse.click(centre.x, centre.y);
    // RF2205-5: a click picks after PICK_SETTLE_MS (550 ms); wait for it, so a retry click never lands on the open card and takes the heading's focus.
    await expect.poll(() => params(page).spot, {timeout: 1500}).toBe(MARK.id);
  }).toPass({timeout: 20_000, intervals: [1000]});  // a second apart, never a double-click zoom
  expect(params(page).habitat, 'one selection at a time').toBeUndefined();
  const card = page.getByRole('region', {name: 'Selected mark'});
  const heading = card.getByRole('heading', {name: MARK.name});
  await expect(heading).toBeFocused();
  await expect(card.locator('.app-mark-kind')).toHaveText('Reef mark · grade A · ~135–184 ft');
  await expect(card.locator('.ui-reading')).toHaveText('Fits lingcod habitat 3 of 3');
  await expect(card.locator('.app-mark-source')).toHaveText('surveyed 2008 · atlas 2026-09-27');
  await expect(card.locator('.app-mark-rules')).toHaveText('Screened against protected areas with 2992 m clearance in the atlas of 2026-09-27; check current rules before you fish. CDFW ocean fishing regulations');
  await expect(card.locator('.app-mark-rules').getByRole('link', {name: /^CDFW ocean fishing regulations/})).toHaveAttribute('href', 'https://wildlife.ca.gov/Fishing/Ocean/Regulations');
  const close = card.getByRole('button', {name: 'Clear selection'});
  const size = (await close.boundingBox())!;
  expect(Math.min(size.width, size.height), 'a 44 px close button').toBeGreaterThanOrEqual(44);
  await v2.a11y('v2-map-mark-card');
  await close.click();
  await expect(card).toHaveCount(0);
  expect(params(page).spot).toBeUndefined();
  await expect(chart.locator('canvas.maplibregl-canvas')).toBeFocused();
  expect(pageErrors).toEqual([]);
});

test('#620: zoomed out the marks draw as a habitat candidate density; the rail\'s grade filter writes ?grade= and narrows them', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', profile: 'boat', target: 'rockfish', view: '35.30000,-120.90000,8.5'});
  const chart = page.locator('.app-chart');
  await expect(chart.locator('canvas.maplibregl-canvas')).toBeVisible();
  await expect(chart).toHaveAttribute('data-density', /^[1-9]\d*$/);
  const all = Number(await chart.getAttribute('data-marks'));
  await showLayers(page);
  const row = page.locator('.app-legend-density');
  await expect(row).toContainText(/habitat candidates, denser here/);
  await expect(row.locator('.app-legend-note')).toHaveText('Zoom in to see each reef mark');
  await expect(row).not.toContainText(/hotspot|fish here/i);
  const grades = page.getByRole('combobox', {name: 'Grade'});
  await grades.selectOption('a');
  await expect.poll(() => params(page).grade).toBe('a');
  await expect.poll(async () => Number(await chart.getAttribute('data-marks')), {message: 'only grade A marks remain'}).toBeLessThan(all);
  await expect(row.locator('.app-legend-note')).toHaveText('Grade A only · Zoom in to see each reef mark');
  await expect(grades).toHaveValue('a');
  await grades.selectOption('all');
  await expect.poll(() => params(page).grade).toBeUndefined();
  await expect.poll(async () => Number(await chart.getAttribute('data-marks'))).toBe(all);
  await v2.a11y('v2-map-grade-density');
  expect(pageErrors).toEqual([]);
});

test('a shared ?spot= names its mark in the terrain too, and Escape clears it', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: '3d', target: 'lingcod', spot: MARK.id});
  const card = page.getByRole('region', {name: 'Selected mark'});
  await expect(card.getByRole('heading')).toHaveText(MARK.name);
  await expect(card.locator('.ui-reading')).toHaveText('Fits lingcod habitat 3 of 3');
  await expect(card.getByRole('heading')).not.toBeFocused();
  await card.getByRole('button', {name: 'Clear selection'}).focus();
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  expect(params(page).spot).toBeUndefined();
  expect(pageErrors).toEqual([]);
});

// Currents (FE-15): a synthetic WCOFS packet on a 0.04° grid off Morro Bay, three-hourly native
// frames around now, answered for the bound place's ocean snapshot; the rest of the bridge is held.
const CURRENT_VIEW = '35.32000,-120.90000,11';
// Open-water points inside each synthetic field but clear of the always-on depth contours: those lines and
// their dashed survey edge cover the surveyed nearshore, so each point sits in a measured gap of the committed
// dist/regions/morro-bay/depth-contours-overview.geojson at CURRENT_VIEW (on both the phone and laptop canvases).
const SST_POINT = {lon: -121.00, lat: 35.34};
const CURRENT_POINT = {lon: -120.99, lat: 35.33};
const SWELL_POINT = {lon: -120.98, lat: 35.35};
// A deeper contour (270 ft) and a survey edge from the ft-v1 overview (pinned by serveV1Contours in the contour click spec): the shallow contours run under the ranked
// reef marks and the protected areas, so a deep open-water contour and a clear edge are the reliable pick targets.
const CONTOUR_POINT = {lon: -120.9499, lat: 35.2903};
const EDGE_POINT = {lon: -120.9681, lat: 35.2592};
async function serveOcean(page: Page, now = Date.now()) {
  const three = 3 * HOUR_MS, first = Math.floor(now / three) * three - three, iso = (ms: number) => new Date(ms).toISOString();
  const frames = [0, 1, 2, 3].map(k => {
    const [uMs, vMs] = k < 2 ? [0.3, 0.4] : [-0.5, -1.2];
    const speedKnots = Math.hypot(uMs, vMs) * 1.943844492, towardDeg = (Math.atan2(uMs, vMs) * 180 / Math.PI + 360) % 360;
    const cells = [];
    // Seventeen columns reach -120.60, over the basemap fixture's land (its tile's east half, east of -120.76).
    for (let j = 0; j < 9; j++) for (let i = 0; i < 17; i++) {
      const lon = +(-121.24 + i * 0.04).toFixed(6), lat = +(35.16 + j * 0.04).toFixed(6);
      cells.push({lat, lon, uMs, vMs, speedKnots, towardDeg});
    }
    return {validAt: iso(first + k * three), cells};
  });
  const wcofs = {id: 'wcofs', kind: 'forecast', label: 'NOAA WCOFS surface forecast', url: 'https://example.test/wcofs', fetchedAt: iso(now - 600_000),
    issuedAt: iso(now - three), sampleAt: null, nativeResolutionKm: 4, sampleStride: 1, horizontalDatum: 'NAD83', surfaceOnly: true,
    attribution: 'NOAA', license: 'public-domain-us-gov', limitations: 'Surface only.', frames};
  await page.route('**/api/coast/ocean', route => route.fulfill({json: {schemaVersion: 1, countyId: 'slo', generatedAt: iso(now - 300_000), currents: [wcofs], cloud: null, sources: []}}));
}
const flow = (page: Page) => page.locator('.app-chart canvas.chart-flow--dash');
/** Drawn pixels of the still canvas inside and outside the fixture's land (lon > -120.76, lat 35.18–35.47), 8 px kept clear of its edge. */
const flowOnLand = (page: Page, view: string) => page.evaluate(view => {
  const [lat0, lon0, zoom] = view.split(',').map(Number) as [number, number, number];
  const c = document.querySelector<HTMLCanvasElement>('canvas.chart-flow--base')!, w = c.width, h = c.height, world = 512 * 2 ** (zoom - 1);
  const mercator = (lat: number) => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
  const x = (lon: number) => w / 2 + (lon - lon0) / 360 * world, y = (lat: number) => h / 2 - (mercator(lat) - mercator(lat0)) / (2 * Math.PI) * world;
  const [east, top, bottom] = [x(-120.76) + 8, y(35.47) + 8, y(35.18) - 8], data = c.getContext('2d')!.getImageData(0, 0, w, h).data;
  let land = 0, water = 0;
  for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) if (data[(py * w + px) * 4 + 3]) { if (px > east && py > top && py < bottom) land++; else water++; }
  return {land, water};
}, view);
const openLayers = async (page: Page) => { if (page.viewportSize()!.width < 1024) await page.getByRole('button', {name: 'Layers'}).click(); };
const baseSelect = (page: Page) => page.locator('.app-rail-base').getByRole('combobox', {name: 'Base'});
/** The page coordinates of a lon/lat in a `?view=` (lat,lon,zoom): Web Mercator, 256 px tiles at that zoom, offset from where the Chart draws its centre (fixtures.ts `chartCentre`; as e2e/v2-trip.spec.ts `clickChart`). */
const chartPoint = async (page: Page, view: string, lon: number, lat: number) => {
  const [lat0, lon0, zoom] = view.split(',').map(Number) as [number, number, number];
  const world = 256 * 2 ** zoom;
  const x = (l: number) => (l + 180) / 360 * world;
  const y = (l: number) => { const s = Math.sin(l * Math.PI / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * world; };
  const centre = await chartCentre(page);
  return {x: centre.x + x(lon) - x(lon0), y: centre.y + y(lat) - y(lat0)};
};
/** Never mistake a sheet/legend click for a map pick. Use the real canvas with actionability checks. */
const clickChartPoint = async (page: Page, point: {x: number; y: number}) => {
  await collapseSheet(page);
  const canvas = page.locator('.app-chart canvas.maplibregl-canvas');
  const box = (await canvas.boundingBox())!;
  await canvas.click({position: {x: point.x - box.x, y: point.y - box.y}});
};

test('Currents draw the bound forecast as animated streamlines, read on click and follow ?current=', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  const now = Date.parse('2026-11-19T18:00:00Z');
  await page.clock.setFixedTime(new Date(now));
  await serveOcean(page, now);
  await page.route('**/api/coast/report', route => route.fulfill({status: 503, json: {error: 'Offline currents test'}}));
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: CURRENT_VIEW, current: 'wcofs', hour: hourParam(now)});
  if (!narrow(page)) await expect(page.locator('.app-first-answer')).toBeVisible();
  await expect(flow(page)).toHaveAttribute('data-motion', 'animated');
  expect(Number(await flow(page).getAttribute('data-paths')), 'streamlines over the field').toBeGreaterThan(10);
  const drawn = await flowOnLand(page, CURRENT_VIEW);
  expect(drawn.land, 'the land mask clips paths, arrowheads and source dots').toBe(0);
  expect(drawn.water).toBeGreaterThan(1000);
  // A click on open water inside the field reads the blended current (clear of the always-on depth contours).
  const pick = async () => {
    await collapseSheet(page);
    await clickChartPoint(page, await chartPoint(page, CURRENT_VIEW, CURRENT_POINT.lon, CURRENT_POINT.lat));
  };
  const reading = page.locator('.app-mark .ui-reading');
  await pick();
  await expect(page.locator('.app-mark h2')).toHaveText('Surface current');
  // 3–4–5 triangle: 0.5 m/s (0.97 kt), 37° clockwise from north.
  await expect(reading).toHaveText('0.97 kt toward 37° true');
  await expect(page.locator('.app-mark-source')).toHaveText('NOAA WCOFS surface forecast · issued 3 h ago');

  const slider = page.getByRole('slider', {name: 'Hour', exact: true});
  for (let k = 0; k < 3; k++) await slider.press('ArrowRight');
  await expect.poll(() => urlHour(page)).toBe(hourParam(now + 3 * HOUR_MS));
  await expect(reading).toHaveCount(0);
  await pick();
  // 5–12–13 triangle in the southwest quadrant: 1.3 m/s (2.53 kt), 180° + 23°.
  await expect(reading).toHaveText('2.53 kt toward 203° true');

  await openLayers(page);
  const entry = page.locator('.ui-rail-item', {hasText: 'Currents'});
  await expect(entry.locator('.ui-rail-note')).toHaveText(/^forecast \w{3} \d{1,2} [ap]m$/);
  await expect(page.locator('.app-legend-currents .ui-popover-body')).toHaveText(/^NOAA WCOFS surface forecast, about 4 km, issued 3 h ago; arrows follow the toward-bearing and their motion is illustrative\.How it’s built$/);
  await v2.a11y('v2-map-currents');

  const source = entry.getByRole('combobox', {name: 'Source'});
  await source.selectOption('hfr-6');
  await expect.poll(() => params(page).current).toBe('hfr-6');
  await expect(flow(page)).toHaveAttribute('data-paths', '0');
  await expect(page.locator('[data-reason="currents"]')).toHaveText('Currents unavailable: no fresh Observed HF radar · 6 km frame for this hour.');
  await source.selectOption('off');
  await expect.poll(() => params(page).current).toBe('off');
  await expect(entry.getByRole('button', {name: /Currents/})).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.app-legend-currents')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('Currents stand still under reduced motion and pause while the page is hidden', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  await serveOcean(page);
  await page.emulateMedia({reducedMotion: 'reduce'});
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: CURRENT_VIEW, current: 'wcofs'});
  await expect(flow(page)).toHaveAttribute('data-motion', 'still');
  expect(Number(await flow(page).getAttribute('data-paths'))).toBeGreaterThan(10);
  await page.emulateMedia({reducedMotion: 'no-preference'});
  await expect(flow(page)).toHaveAttribute('data-motion', 'animated');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', {configurable: true, get: () => true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(flow(page)).toHaveAttribute('data-motion', 'paused');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', {configurable: true, get: () => false});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(flow(page)).toHaveAttribute('data-motion', 'animated');
  expect(pageErrors).toEqual([]);
});

test('Currents in a region no packet or forecast covers draw nothing and say so', async ({page, v2}) => {
  await v2.open('app', {region: 'santa-cruz-monterey-bay', presentation: 'chart', current: 'wcofs'});
  await openLayers(page);
  await expect(page.locator('.ui-rail-item', {hasText: 'Currents'}).locator('.ui-rail-note')).toHaveText('Currents unavailable: no surface-current forecast covers this region yet.');
  await expect(page.locator('[data-reason="currents"]')).toHaveText('Currents unavailable: no surface-current forecast covers this region yet.');
  await expect(page.locator('canvas.chart-flow')).toHaveCount(0);
});

// FE-22: the cloud loop over a synthetic GOES index (goes-times.json's shape, times relative to now).
// nowCOAST answers with a 1×1 PNG; the CSP must let MapLibre fetch it, and only listed times are asked for.
test('Clouds loops over the listed GOES frames only, each labelled with its time and age', async ({page, pageErrors, v2}) => {
  const MIN = 60_000, newest = Math.floor(Date.now() / MIN) * MIN - 7 * MIN;
  const times = Array.from({length: 24}, (_, i) => new Date(newest - (23 - i) * 5 * MIN).toISOString());
  await v2.feed('**/feeds/conditions/goes-times.json', {id: 'goes-longwave', kind: 'observation', observedAt: times.at(-1), fetchedAt: new Date(newest).toISOString(),
    availableTimes: times, layer: 'goes_longwave_imagery', url: 'https://nowcoast.noaa.gov/', attribution: 'NOAA / NESDIS · GOES', license: 'public-domain-us-gov', limitations: 'Observed frames only.'});
  const requested: string[] = [], blocked: string[] = [];
  await page.route('https://nowcoast.noaa.gov/**', route => {
    requested.push(new URL(route.request().url()).searchParams.get('time') ?? 'none');
    return route.fulfill({body: PIXEL, contentType: 'image/png', headers: {'Access-Control-Allow-Origin': '*'}});
  });
  page.on('console', message => { if (/Content Security Policy/i.test(message.text())) blocked.push(message.text()); });
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', layers: 'clouds', view: '35.38000,-120.88000,9'});
  if (page.viewportSize()!.width < 1024) {
    // The phone's rail and legend are the sheet's layers panel; the full sheet shows both.
    await page.getByRole('button', {name: 'Layers'}).click();
    await page.locator('.ui-sheet-handle').focus();
    await page.keyboard.press('End');
  }
  await expect.poll(() => requested.length, {message: 'MapLibre fetches the frames'}).toBeGreaterThan(0);
  expect(blocked, 'the CSP allows nowCOAST for MapLibre').toEqual([]);
  const note = page.locator('.app-legend-clouds .app-legend-note');
  await expect(note).toHaveText(/^observed \d{1,2}:\d{2} [ap]m · (?:under 1|\d+) min ago$/);
  const first = await note.textContent();
  await expect(note, 'the loop steps').not.toHaveText(first!, {timeout: 10_000});
  await expect(page.locator('.ui-rail-item', {hasText: 'Clouds'}).locator('.ui-rail-note')).toHaveText(/^observed \d{1,2}:\d{2} [ap]m · \d+ min ago$/);
  await v2.a11y('v2-map-clouds');
  await page.getByRole('button', {name: 'Cloud loop'}).click();
  await expect(page.getByRole('button', {name: 'Cloud loop'})).toHaveAttribute('aria-pressed', 'false');
  const held = await note.textContent();
  await page.waitForTimeout(1500);
  await expect(note, 'held').toHaveText(held!);
  expect([...new Set(requested)].every(at => times.includes(at)), `only listed times: ${[...new Set(requested)].join(', ')}`).toBe(true);
  await page.locator('.ui-rail-item', {hasText: 'Clouds'}).locator('.ui-rail-toggle').click();
  await expect(note).toHaveCount(0);
  const count = requested.length;
  await page.waitForTimeout(1500);
  expect(requested.length, 'no frame is requested once Clouds is off').toBe(count);
  expect(pageErrors).toEqual([]);
});

// FE-23: the aerial base where the region's package offers it (region.json basemap.aerial). USGS answers with
// the 1×1 PNG; the CSP must let MapLibre fetch it, only the fixed NAIP service is asked, and only while it is on.
// Morro Bay opens on Aerial by default (basemap.default), so the link names Night first.
test('Aerial draws NAIP tiles from the fixed USGS service only while chosen, labelled with its dates', async ({page, pageErrors, v2}) => {
  const requested: string[] = [], blocked: string[] = [];
  await page.route('https://imagery.nationalmap.gov/**', route => {
    requested.push(route.request().url());
    return route.fulfill({body: PIXEL, contentType: 'image/png', headers: {'Access-Control-Allow-Origin': '*'}});
  });
  page.on('console', message => { if (/Content Security Policy/i.test(message.text())) blocked.push(message.text()); });
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: '35.38000,-120.88000,12', base: 'night'});
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  await openLayers(page);
  // FE-20: the rail's one base select; Aerial is listed where the region's package offers it.
  const select = baseSelect(page);
  await expect(select.locator('option')).toHaveText(['Night', 'Chart detail', 'Aerial']);
  await page.waitForTimeout(1000);
  expect(requested, 'nothing is requested before Aerial is chosen').toEqual([]);

  await select.selectOption('aerial');
  await expect(page.locator('#app-rail-base-note')).toHaveText('flown 13–29 May 2022');
  await expect.poll(() => params(page).base).toBe('aerial');
  await expect.poll(() => requested.length, {message: 'MapLibre fetches the tiles'}).toBeGreaterThan(0);
  expect(blocked, 'the CSP allows the USGS host for MapLibre').toEqual([]);
  expect(requested.every(url => url.startsWith('https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage?')),
    'the one NAIP service packages/coast names').toBe(true);
  await sourcesLinkOnly(page);
  await v2.a11y('v2-map-aerial');

  await select.selectOption('night');
  await expect.poll(() => params(page).base).toBe('night');
  await sourcesLinkOnly(page);
  const count = requested.length;
  await page.waitForTimeout(1500);
  expect(requested.length, 'no tile is requested once Aerial is off').toBe(count);
  expect(pageErrors).toEqual([]);
});

// K-17: no charter report or vessel track is drawn for a visitor, so the Spots row has no option and the legend no fleet row.
const PECHO_VIEW = '35.17586,-120.82186,14';
test('Spots on Morro asks for no charter or vessel file, offers no option and switches off', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  const asked: string[] = [];
  page.on('request', request => { if (/charter-grounds|commercial-ais|ais-evidence/.test(new URL(request.url()).pathname)) asked.push(request.url()); });
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', profile: 'boat', target: 'lingcod', view: PECHO_VIEW, layers: 'fleet'});
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();

  // The phone's rail and legend are the sheet's layers panel; the full sheet shows both.
  await showLayers(page);
  if (narrow(page)) { await page.locator('.ui-sheet-handle').focus(); await page.keyboard.press('End'); }
  const spots = page.getByRole('button', {name: /^Spots/});
  await expect(spots).toBeVisible();
  await expect(page.locator('.app-legend-fleet')).toHaveCount(0);
  await expect(page.locator('.app-rail-option')).toHaveCount(0);
  await sourcesLinkOnly(page);
  await v2.a11y('v2-map-fleet');
  await spots.click();   // MB-13: the row carries the `fleet` id
  await expect.poll(() => params(page).layers ?? '').not.toContain('fleet');
  expect(asked, 'no charter or vessel file is requested').toEqual([]);
  expect(pageErrors).toEqual([]);
});

// FE-24: v1's access check answered as for an admin with both fleet flags on; one synthetic stop at the view's centre.
test('an admin gets the fleet activity layers under Charter fleet; a stop opens a card that says it is inferred from movement', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  const asked: string[] = [];
  await page.route('**/api/session', route => route.fulfill({json: {signedIn: true, is_admin: true}}));
  await page.route('**/api/fleet/map/**', route => {
    const url = new URL(route.request().url());
    asked.push(url.pathname);
    if (url.pathname.endsWith('/filters')) return route.fulfill({json: {region: url.searchParams.get('region')}});
    const [lat, lon] = PECHO_VIEW.split(',').map(Number);
    const features = url.pathname.endsWith('/events') ? [{type: 'Feature', id: 'ev-1', geometry: {type: 'Point', coordinates: [lon, lat]}, properties: {
      layer: 'event', id: 'ev-1', vessel_name: 'Test Boat', kind: 'drift-anchor', dwell_min: 49, local_date: '2026-09-01', started_at: '2026-09-01T16:00:00Z',
      ended_at: '2026-09-01T16:49:00Z', port_id: 'morro-bay', basis: 'inferred-from-movement', rights: 'internal', planning_only: false}}] : [];
    return route.fulfill({json: {type: 'FeatureCollection', features, meta: {next: null, trips: 0, ignored: []}}});
  });
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', profile: 'boat', target: 'lingcod', view: PECHO_VIEW, layers: 'fleet'});
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  await showLayers(page);
  if (narrow(page)) { await page.locator('.ui-sheet-handle').focus(); await page.keyboard.press('End'); }
  const events = page.getByRole('checkbox', {name: 'Fleet events · admin'});
  await expect(events).not.toBeChecked();
  await expect(page.getByRole('checkbox', {name: /· admin$/})).toHaveCount(3);
  expect(asked, 'no layer loads until one is on').toEqual(['/api/fleet/map/filters']);
  await events.check();
  const row = page.locator('.app-legend-fleet');
  await expect(row.locator('[data-reason="fleet-activity"]')).toHaveText('1 stop · inferred from movement.');
  await expect(row.locator('.app-swatch[data-layer="fleet-events"]')).toHaveCount(1);
  await v2.a11y('v2-map-fleet-admin');
  await hideLayers(page);
  if (narrow(page)) { await page.locator('.ui-sheet-handle').focus(); await page.keyboard.press('Home'); }
  const card = page.getByRole('region', {name: 'Selected mark'});
  await expect(async () => {
    await clickCentre(page);
    await expect(card.getByRole('heading', {name: 'Test Boat'})).toBeVisible({timeout: 1000});
  }).toPass({timeout: 20_000, intervals: [1000]});
  await expect(card).toContainText('Inferred from movement (speed and track shape). Not a confirmed fishing stop or catch.');
  await card.getByRole('button', {name: 'Clear selection'}).click();
  await showLayers(page);
  await events.uncheck();
  await expect(row.locator('[data-reason="fleet-activity"]')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

// FE-53: the Fleet view. A visitor sees one sentence; an admin (v1's access check answered as for
// both fleet flags on) gets v1's filter form, and a filter reaches the map API in v1's query.
test('the Fleet view: one sentence for a visitor; an admin\'s filters reach the map API', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  const query = {region: 'morro-bay', presentation: 'chart', profile: 'boat', target: 'lingcod', view: 'fleet', layers: 'fleet'};
  // The sentence stands with the port pages off and on: no public page has a list of boats, so the view neither links to one nor asks for it.
  let ports = 404;
  const portPages: string[] = [];
  await page.route('**/ports/**', route => { portPages.push(route.request().url()); return route.fulfill({status: ports, contentType: 'text/html', body: ''}); });
  await v2.open('app', query);
  const view = page.locator('.app-fleet');
  const lift = async () => { if (narrow(page)) { await page.locator('.ui-sheet-handle').focus(); await page.keyboard.press('End'); } };
  await lift();
  await expect(view.getByRole('heading', {name: 'Fleet'})).toBeVisible();
  await expect(view.getByRole('status')).toHaveText('This map doesn\'t show charter reports or vessel tracks.');
  await expect(view.getByRole('checkbox')).toHaveCount(0);
  await expect(view.locator('form, select')).toHaveCount(0);
  await v2.a11y('v2-fleet-view');
  ports = 200;
  await page.reload();
  await lift();
  await expect(view.getByRole('status')).toHaveText('This map doesn\'t show charter reports or vessel tracks.');
  await expect(view.getByRole('link')).toHaveCount(0);
  expect(portPages).toEqual([]);

  const asked: string[] = [];
  await page.route('**/api/session', route => route.fulfill({json: {signedIn: true, is_admin: true}}));
  await page.route('**/api/fleet/map/**', route => {
    const url = new URL(route.request().url());
    asked.push(url.pathname + url.search);
    if (url.pathname.endsWith('/filters')) return route.fulfill({json: {region: url.searchParams.get('region'), vessels: [{id: 'v1', name: 'Test Boat'}], ports: ['morro-bay'],
      classes: [], trip_types: [], kinds: ['drift-anchor', 'troll-slow', 'troll-pelagic'], seasons: ['2026'], season_parts: [], dates: {min: '2026-06-01', max: '2026-09-30'}}});
    return route.fulfill({json: {type: 'FeatureCollection', features: [], meta: {next: null, trips: 0, ignored: []}}});
  });
  await page.reload();
  await lift();
  await expect(view.getByRole('heading', {name: 'Fleet activity · admin'})).toBeVisible();
  await expect(view).toContainText('Inferred from movement; filters in the Fleet view.');
  await view.getByLabel('Port').selectOption('morro-bay');
  await view.getByLabel('Activity type').selectOption('troll-slow');
  await view.getByRole('button', {name: 'Show on map'}).click();
  await expect.poll(() => asked.find(a => a.startsWith('/api/fleet/map/events')) ?? '').toContain('kind=troll-slow');
  const events = new URL(asked.find(a => a.startsWith('/api/fleet/map/events'))!, 'https://s.test');
  expect(events.searchParams.get('port')).toBe('morro-bay');
  expect(events.searchParams.has('vessel'), 'empty filters are left out').toBe(false);
  await expect(view.getByRole('checkbox', {name: 'Fleet events'})).toBeChecked();
  await expect(view.locator('.app-fleet-admin [role="status"]')).toHaveText('0 stops · inferred from movement.');
  await v2.a11y('v2-fleet-view-admin');
  expect(pageErrors).toEqual([]);
});

test('a region without basemap.aerial offers no Aerial base, whatever ?base= says', async ({page, v2}) => {
  const requested: string[] = [];
  await page.route('https://imagery.nationalmap.gov/**', route => { requested.push(route.request().url()); return route.abort(); });
  await v2.open('app', {region: 'santa-cruz-monterey-bay', presentation: 'chart', base: 'aerial'});
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  await openLayers(page);
  await expect(page.locator('.ui-rail-item', {hasText: 'Currents'})).toBeVisible();
  await expect(baseSelect(page).locator('option')).toHaveText(['Night', 'Chart detail']);
  await expect(baseSelect(page), 'what draws: the basemap alone').toHaveValue('night');
  await page.waitForTimeout(1000);
  expect(requested).toEqual([]);
});

// FE-20: the rail, the legend, ?layers= and the profile defaults; the base select (FE-23 review) and "Chart only" in the terrain.
const railToggle = (page: Page, name: string) => page.locator('.ui-rail-item', {hasText: name}).locator('.ui-rail-toggle');
const pressedEntries = (page: Page) => page.locator('.ui-rail-toggle[aria-pressed="true"] .ui-rail-label').allTextContents();

test('?layers= restores the rail, a Fish ?layer= opens its entry, and a profile switch applies that profile\'s layers', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  // Gap 3: a region with no seafloor publication shows Seafloor type off; this test is about the list, so the gate never answers.
  await page.route(/\/feeds\/tiles\/seafloor\//, () => { /* never answered */ });
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', layers: 'seafloor,currents'});
  await showLayers(page);
  // MB-13 (D5): Depth shading is always on, and Depth lines and Spots draw unless the list carries their off markers, so a link
  // from before the menu (no marker) shows all three on beside its own entries.
  await expect.poll(() => pressedEntries(page)).toEqual(['Depth shading', 'Depth lines', 'Seafloor type', 'Spots', 'Currents']);
  expect(params(page).current, 'the link names no source: its list turns on the forecast (#482)').toBeUndefined();
  await expect(page.locator('.app-legend-seafloor')).toBeVisible();
  await expect(page.locator('.app-legend-currents')).toBeVisible();
  // The held seafloor and currents show no colour key until their layer draws; the always-on depth contours
  // do draw, so only their key and the dashed survey-edge key (plus the MPAs') are present.
  await expect(page.locator('.app-legend .app-swatch:not([data-layer="mpas"]):not([data-layer="depth-contours"]):not([data-layer="depth-contours-edge"])'), 'no optional-layer colour key until its layer draws').toHaveCount(0);
  await expect(page.locator('.app-legend .app-swatch[data-layer="depth-contours"]'), 'the always-on depth contours key while they draw').toHaveCount(1);
  await expect(page.locator('.app-legend .app-swatch[data-layer="depth-contours-edge"]'), 'the survey-edge key while contours draw').toHaveCount(1);

  await page.locator('[aria-label="Profile"] button', {hasText: 'Shore'}).click();
  await expect.poll(() => params(page).profile).toBe('shore');
  expect(params(page).layers, 'a switch drops the link\'s list').toBeUndefined();
  await expect.poll(() => pressedEntries(page)).toEqual(['Depth shading', 'Depth lines', 'Spots']);   // MB-13 (D5): every profile opens with just the defaults
  await page.locator('[aria-label="Profile"] button', {hasText: 'Boat'}).click();
  await expect.poll(() => pressedEntries(page), 'Boat\'s own list (the link\'s) comes back').toEqual(['Depth shading', 'Depth lines', 'Seafloor type', 'Spots', 'Currents']);

  await v2.open('app', {place: 'morro', layer: 'temperature'});
  await showLayers(page);
  await expect.poll(() => pressedEntries(page), 'Fish\'s layer=temperature').toEqual(['Depth shading', 'Depth lines', 'Spots', 'Water temp']);   // MB-13 (D5): the defaults beside the Fish layer
  await expect(page.locator('.app-location')).toHaveAttribute('data-region', 'morro-bay');
  expect(pageErrors).toEqual([]);
});

test('in 3D the Chart\'s entries and the base read "Chart only" and never toggle hidden layers', async ({page, pageErrors, v2}) => {
  // Gap 3: a region with no seafloor publication shows Seafloor type off on the Chart; this test is about the 3D entries, so the gate never answers.
  await page.route(/\/feeds\/tiles\/seafloor\//, () => { /* never answered */ });
  // Keep 3D available throughout the rail and axe checks, not just until the fetch deadline.
  await terrain3d(page, v2);
  await expect(page.locator('.app-terrain')).toBeVisible();
  await showLayers(page);
  for (const name of ['Water temp', 'Swell', 'Clouds']) {
    await expect(railToggle(page, name), name).toBeDisabled();
    await expect(page.locator('.ui-rail-item', {hasText: name}).locator('.ui-rail-note'), name).toHaveText('Chart only');
  }
  await expect(railToggle(page, 'Currents'), 'Currents draw in the terrain too').toBeEnabled();
  await expect(railToggle(page, 'Spots'), 'FE-82: the spots drape on the terrain').toBeEnabled();
  await expect(page.locator('.app-legend-mpa'), 'FE-82: the protected areas drape on the terrain').toBeVisible();
  await expect(baseSelect(page)).toBeDisabled();
  await expect(page.locator('#app-rail-base-note')).toHaveText('Chart only');
  await expect(railToggle(page, 'Seafloor'), 'FE-80: Seafloor holds the terrain options').toBeEnabled();
  await expect(page.locator('.app-legend [data-reason="seafloor"]')).toHaveText('Screened candidates: Chart only');
  // UXFIX-11: the half-detent sheet's edge now holds the day chips, so the entry can sit in the body's end that is below the window;
  // bring it to the middle of the body first (a forced click needs it in the window).
  await railToggle(page, 'Water temp').evaluate(el => el.scrollIntoView({block: 'center'}));
  await railToggle(page, 'Water temp').click({force: true});
  await page.waitForTimeout(300);
  expect(params(page).layers, 'a disabled entry changes nothing').toBe('seafloor');
  await v2.a11y('v2-map-terrain-rail');

  await hideLayers(page);
  await toggle(page, 'Chart').click();
  await showLayers(page);
  await expect(railToggle(page, 'Water temp')).toBeEnabled();
  await expect(railToggle(page, 'Seafloor')).toHaveAttribute('aria-pressed', 'true');
  await expect(baseSelect(page)).toBeEnabled();
  expect(pageErrors).toEqual([]);
});

test('a link\'s ?base=chart shows Chart detail in the base select, which can be chosen again after another base', async ({page, pageErrors, v2}) => {
  const enc: string[] = [];
  await page.route('https://gis.charttools.noaa.gov/**', route => { enc.push(route.request().url()); return route.fulfill({body: PIXEL, contentType: 'image/png', headers: {'Access-Control-Allow-Origin': '*'}}); });
  await page.route('https://imagery.nationalmap.gov/**', route => route.fulfill({body: PIXEL, contentType: 'image/png', headers: {'Access-Control-Allow-Origin': '*'}}));
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', base: 'chart', view: '35.38000,-120.88000,12'});
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  await showLayers(page);
  const select = baseSelect(page);
  await expect(select).toHaveValue('chart');
  await expect(page.locator('#app-rail-base-note')).toHaveText('from zoom 10');
  await expect.poll(() => enc.length, {message: 'the ENC display draws'}).toBeGreaterThan(0);
  await select.selectOption('aerial');
  await expect.poll(() => params(page).base).toBe('aerial');
  await select.selectOption('chart');
  await expect.poll(() => params(page).base).toBe('chart');
  await sourcesLinkOnly(page);
  await v2.a11y('v2-map-base');
  expect(pageErrors).toEqual([]);
});

// FE-16: a synthetic coast report whose surface-temperature analysis covers the water off Morro Bay on
// a 0.02° grid (57.3 to 64.1 °F), analysed 30 hours ago and named by its
// own source status, as the bridge serves it; the rest of the bridge is held.
async function serveReport(page: Page, sst: Record<string, unknown> = {}) {
  const now = Date.now(), iso = (ms: number) => new Date(ms).toISOString(), points = [];
  for (let j = 0; j < 21; j++) for (let i = 0; i < 26; i++) {
    points.push({lon: +(-121.30 + i * 0.02).toFixed(6), lat: +(35.10 + j * 0.02).toFixed(6), tempF: +(57.3 + i * 0.2 + j * 0.09).toFixed(2), errorF: 0.6});
  }
  const source = {id: 'mur-surface-temperature', label: 'NASA JPL MUR · surface temperature analysis', url: 'https://example.test/mur', kind: 'analysis', outcome: 'ok', fetchedAt: iso(now - HOUR_MS)};
  await page.route('**/api/coast/report', route => route.fulfill({json: {schemaVersion: 1, countyId: 'slo', generatedAt: iso(now - 600_000),
    forecasts: [], observations: [], tides: [], tideEvents: [], alerts: [], catches: [], catchStatus: '', habitatStatus: '', sources: [source],
    visibility: {status: 'unknown', feet: null, observedAt: null, sourceUrl: null},
    spatial: {surfaceTemperature: {sourceId: source.id, analysedAt: iso(now - 30 * HOUR_MS), fetchedAt: source.fetchedAt, nativeResolutionDeg: 0.01,
      sampleSpacingDeg: 0.02, points, url: source.url, kind: 'analysis', ...sst}}}}));
}
/** The colour at a page point: a 1×1 screenshot, whose first PNG pixel is raw under every row filter. */
async function pixel(page: Page, x: number, y: number): Promise<number[]> {
  const png = await page.screenshot({clip: {x, y, width: 1, height: 1}}), data: Buffer[] = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) if (png.toString('ascii', at + 4, at + 8) === 'IDAT') data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  return [...inflateSync(Buffer.concat(data)).subarray(1, 4)];
}
const apart = (a: number[], b: number[]) => a.reduce((n, v, i) => n + Math.abs(v - b[i]!), 0);

test('Water temp draws the bound analysis as a field with contours, names it, reads it on click and leaves when off', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  await serveReport(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: CURRENT_VIEW, layers: 'none'});
  const sstProbe = await chartPoint(page, CURRENT_VIEW, SST_POINT.lon, SST_POINT.lat), x = sstProbe.x, y = sstProbe.y;
  // Open water (clear of the always-on depth contours) before the layer is on, once the chart has settled.
  let water: number[] = [];
  await expect.poll(async () => { const a = await pixel(page, x, y); await page.waitForTimeout(400); water = await pixel(page, x, y); return apart(a, water); }).toBe(0);

  await openLayers(page);
  const entry = page.locator('.ui-rail-item', {hasText: 'Water temp'});
  await entry.getByRole('button', {name: /Water temp/}).click();
  await expect.poll(() => params(page).layers).toBe('water-temp');
  const row = page.locator('.app-legend-water-temp');
  // SST-B stretches the visible water, not the entire analysis; the two viewport widths see different samples.
  await expect(row.locator('[data-range="water-temp"]')).toHaveText(narrow(page) ? '60–64 °F' : '58–64 °F');
  await expect(row.locator('[data-stamp="water-temp"]')).toHaveText(/^NASA JPL MUR · analysis \w{3} \d{1,2} · 30 h old$/);
  await expect(row.locator('.ui-popover-body')).toHaveText(/^SST °F, 1° bands, auto-stretched\. NASA JPL MUR daily analysis on a 0\.01° grid sampled every 0\.02°, for \w{3} \d{1,2} \(30 h old\), with an analysis error of 0\.6 °F\. Surface water only, neither bottom temperature nor a forecast; masked land and missing cells stay blank\.How it’s built$/);
  await expect(entry.locator('.ui-rail-note')).toHaveText(/^analysis \w{3} \d{1,2} · 30 h old$/);
  await expect(page.locator('[data-unavailable="water-temp"]')).toHaveCount(0);
  await v2.a11y('v2-map-water-temp');
  if (narrow(page)) await page.getByRole('button', {name: 'Done'}).click();
  await collapseSheet(page);
  await expect.poll(async () => apart(await pixel(page, x, y), water), {message: 'the field is drawn over the water'}).toBeGreaterThan(60);

  // A click on the field reads the analysis there, with its error, date and product.
  await clickChartPoint(page, {x, y});
  await expect(page.locator('.app-mark h2')).toHaveText('Surface temperature');
  await expect(page.locator('.app-mark .ui-reading')).toHaveText(/^(?:5[7-9]|6[0-5])\.\d °F · analysis error 0\.6 °F$/);
  await expect(page.locator('.app-mark-source')).toHaveText(/^NASA JPL MUR · analysis \w{3} \d{1,2} · 30 h old$/);

  // Off: the field, its contours and the reading of it go.
  await openLayers(page);
  await entry.getByRole('button', {name: /Water temp/}).click();
  await expect.poll(() => params(page).layers).toBe('none');
  await expect(row).toHaveCount(0);
  await expect(page.locator('.app-mark')).toHaveCount(0);
  if (narrow(page)) await page.getByRole('button', {name: 'Done'}).click();
  // Compare unobscured chart pixels at the same sheet detent as the baseline.
  await collapseSheet(page);
  await expect.poll(async () => apart(await pixel(page, x, y), water), {message: 'the water shows again'}).toBeLessThan(12);
  expect(pageErrors).toEqual([]);
});

test('Water temp draws nothing for a stale analysis or a region no report covers, and says why', async ({page, v2}) => {
  await holdCoastData(page);
  await serveReport(page, {analysedAt: new Date(Date.now() - 80 * HOUR_MS).toISOString()});
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: CURRENT_VIEW, layers: 'water-temp'});
  await openLayers(page);
  await expect(page.locator('.ui-rail-item', {hasText: 'Water temp'}).locator('.ui-rail-note')).toHaveText(/^no fresh analysis · last \w{3} \d{1,2}$/);
  await expect(page.locator('[data-reason="water-temp"]')).toHaveText(/^Water temp unavailable: the latest NASA JPL MUR analysis, for \w{3} \d{1,2}, is past its 72-hour age limit\.$/);
  await expect(page.locator('[data-range="water-temp"]')).toHaveCount(0);

  await page.goto(v2.url('app', {region: 'santa-cruz-monterey-bay', presentation: 'chart', layers: 'water-temp'}));
  await openLayers(page);
  await expect(page.locator('.ui-rail-item', {hasText: 'Water temp'}).locator('.ui-rail-note')).toHaveText('no analysis for this region');
  await expect(page.locator('[data-reason="water-temp"]')).toHaveText('Water temp unavailable: no local surface-temperature analysis covers this region yet.');
});

test('the always-on depth contours read on click: a contour names its depth, the survey edge its limit, and off-contour water still reads the field', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  await serveReport(page);
  await serveV1Contours(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: CURRENT_VIEW, layers: 'water-temp', diagnostics: '1'});
  // The always-on contours draw and key themselves while the water-temp field is on (the phone's legend lives in the Layers sheet).
  await showLayers(page);
  await expect(page.locator('.app-legend .app-swatch[data-layer="depth-contours"]')).toHaveCount(1);
  await hideLayers(page);
  // The key shows once the file is checked; MapLibre draws it later. A click picks only what is drawn, so wait for its click targets in view.
  await expect.poll(() => mapAttr(page, 'data-contours-drawn'), {message: 'contours drawn in view'}).toBeGreaterThan(0);

  // A click on a deep (270 ft) contour reads it first (contour-first pick over the field underneath).
  const contour = await chartPoint(page, CURRENT_VIEW, CONTOUR_POINT.lon, CONTOUR_POINT.lat);
  await clickChartPoint(page, contour);
  await expect(page.locator('.app-mark h2')).toHaveText('270 ft depth contour');
  await expect(page.locator('.app-mark .app-mark-kind')).toHaveText('Depth contour · every 30 ft');
  await expect(page.locator('.app-mark .ui-reading')).toContainText("270 ft below the survey's unverified source datum");
  await expect(page.locator('.app-mark-source')).toHaveText('Surveyed 2008 · unverified source datum');

  // A click on the dashed survey edge says where the reviewed grid stops.
  const edge = await chartPoint(page, CURRENT_VIEW, EDGE_POINT.lon, EDGE_POINT.lat);
  await clickChartPoint(page, edge);
  await expect(page.locator('.app-mark h2')).toHaveText('Survey edge');
  await expect(page.locator('.app-mark .app-mark-kind')).toHaveText('Where the reviewed survey grid stops');
  await expect(page.locator('.app-mark .ui-reading')).toContainText('no contours are drawn beyond it');

  // Off-contour open water still reads the field underneath.
  const off = await chartPoint(page, CURRENT_VIEW, SST_POINT.lon, SST_POINT.lat);
  await clickChartPoint(page, off);
  await expect(page.locator('.app-mark h2')).toHaveText('Surface temperature');

  expect(pageErrors).toEqual([]);
});

test('Santa Cruz without advertised contour files shows no depth-contour key', async ({page, pageErrors, v2}) => {
  const region = 'santa-cruz-monterey-bay';
  const contourRequests: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith(`/regions/${region}/depth-contours`)) contourRequests.push(path);
  });
  // Pin the terrain-only Chart index for this negative case even after Santa Cruz publishes its pair.
  // Other metadata and all real assets still come from the local app.
  let servedIndex = false;
  await page.route(`**/regions/${region}/region.json`, async route => {
    const response = await route.fetch();
    expect(response.ok(), 'the Santa Cruz region index exists').toBe(true);
    const index = await response.json();
    index.chart_files = (index.chart_files ?? []).filter((name: string) =>
      name !== 'depth-contours.geojson' && name !== 'depth-contours-overview.geojson');
    await route.fulfill({response, json: index});
    servedIndex = true;
  });
  await v2.open('app', {region, presentation: 'chart', layers: 'seafloor'});
  await expect.poll(() => servedIndex).toBe(true);
  await expect(page.locator('.app-chart canvas.maplibregl-canvas')).toBeVisible();
  await showLayers(page);
  await expect(page.locator('.app-legend-depth-contours')).toHaveCount(0);
  await expect(page.locator('.app-legend .app-swatch[data-layer="depth-contours"]')).toHaveCount(0);
  await expect(page.locator('.app-legend .app-swatch[data-layer="depth-contours-edge"]')).toHaveCount(0);
  expect(contourRequests, 'unadvertised contour files are not requested').toEqual([]);
  expect(pageErrors).toEqual([]);
});

// FE-17: a synthetic regional forecast feed whose NOAA GFS-Wave grid (3 × 3 points 0.2° apart) lies over the
// water in CURRENT_VIEW, from a run issued six hours before the current hour. The primary swell alternates
// between about 3 and 7 ft from hour to hour, its period crosses 12 and 13 s, and it comes from the west-northwest.
async function serveForecast(page: Page, {region = 'morro-bay', issuedHoursAgo = 6, points = 'grid'}: {region?: string; issuedHoursAgo?: number; points?: 'grid' | 'scattered'} = {}) {
  const now = Date.now(), start = Math.floor(now / HOUR_MS) * HOUR_MS, issued = start - issuedHoursAgo * HOUR_MS, times = Array.from({length: 60}, (_, k) => issued / 1000 + k * 3600);
  const requested: [string, number, number][] = [], data: unknown[] = [];
  for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) {
    requested.push([`p-${j}-${i}`, +(35.10 + j * 0.2 + (points === 'scattered' ? i * 0.01 : 0)).toFixed(2), +(-121.30 + i * 0.2).toFixed(2)]);
    data.push({utc_offset_seconds: 0, hourly_units: {time: 'unixtime', swell_wave_height: 'ft', swell_wave_period: 's', swell_wave_direction: '°'},
      hourly: {time: times, swell_wave_height: times.map((t, k) => 3 + (k % 2) * 4 + i * 0.3 + j * 0.2), swell_wave_period: times.map(() => 11.5 + i), swell_wave_direction: times.map(() => 285 + j * 5)}});
  }
  await page.route(new RegExp(`/api/forecast\\?region=${region}$`), route => route.fulfill({json: {region_id: region, requested_points: requested, retrieved: now - 600_000,
    models: {ncep_gfswave016: {data, meta: {last_run_initialisation_time: issued / 1000, data_end_time: times.at(-1)}}}}}));
  return {now, start};
}

test('Swell draws the model grid as a field with period lines and strokes, names the run, follows the hour and leaves when off', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  const {now, start} = await serveForecast(page);
  // Keep the model's age and forecast horizon on the same sampled clock even
  // if setup or assertions run across an hour boundary. Timers keep advancing.
  await page.clock.setFixedTime(new Date(now));
  // The terrain stays held, but its unrelated report must settle the desktop source guard.
  await page.route('**/api/coast/report', route => route.fulfill({status: 503, json: {error: 'Offline swell test'}}));
  // Tomorrow has all 24 hours, so the slider can always step.
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: CURRENT_VIEW, layers: 'none', hour: hourParam(start + 24 * HOUR_MS)});
  if (!narrow(page)) await expect(page.locator('.app-first-answer')).toBeVisible();
  // Sample the same geographic point, not cached page pixels: the first answer, dock and canvas scrolling move it.
  const probe = () => chartPoint(page, CURRENT_VIEW, SWELL_POINT.lon, SWELL_POINT.lat);
  const sample = async () => { const {x, y} = await probe(); return pixel(page, x, y); };
  // A stable pixel before deferred Aerial attaches is not the final water baseline.
  await expect(page.locator('.app-chart')).toHaveAttribute('aria-busy', 'false');
  let water: number[] = [];
  await expect.poll(async () => { const a = await sample(); await page.waitForTimeout(400); water = await sample(); return apart(a, water); }).toBe(0);

  await openLayers(page);
  const entry = page.locator('.ui-rail-item', {hasText: 'Swell'});
  await entry.getByRole('button', {name: /Swell/}).click();
  await expect.poll(() => params(page).layers).toBe('swell');
  const row = page.locator('.app-legend-swell'), stamp = row.locator('[data-stamp="swell"]');
  await expect(row.locator('[data-range="swell"]')).toHaveText(/^\d\.\d–\d\.\d ft · 11\.5–13\.5 s · from WNW$/);
  await expect(row.locator('[data-scale="swell"]')).toHaveText('0 ft to 15+ ft');
  await expect(stamp).toHaveText(/^NOAA GFS-Wave model forecast · run \w{3} \d{1,2}, \d{1,2} [ap]m · 6 h old · valid \w{3} \w{3} \d{1,2}, \d{1,2} [ap]m$/);
  await expect(row.locator('.ui-popover-body')).toContainText('A model forecast, not a buoy observation.');
  await expect(entry.locator('.ui-rail-note')).toHaveText(/^valid \w{3} \d{1,2} [ap]m · run 6 h old$/);
  await expect(page.locator('[data-unavailable="swell"]')).toHaveCount(0);
  await v2.a11y('v2-map-swell');
  const before = await stamp.textContent();
  if (narrow(page)) await page.getByRole('button', {name: 'Done'}).click();
  await collapseSheet(page);
  let drawn: number[] = [];
  await expect.poll(async () => apart(drawn = await sample(), water), {message: 'the field is drawn over the water'}).toBeGreaterThan(40);

  // The next (or previous) hour: about 4 ft apart, so new pixels and a new valid hour.
  const slider = page.locator('input[aria-label="Hour"]');
  await slider.focus();
  await page.keyboard.press(await slider.inputValue() === await slider.getAttribute('max') ? 'ArrowLeft' : 'ArrowRight');
  await collapseSheet(page);
  await expect.poll(async () => apart(await sample(), drawn), {message: 'the texture follows the hour'}).toBeGreaterThan(30);
  await openLayers(page);
  await expect(stamp).not.toHaveText(before!);
  if (narrow(page)) await page.getByRole('button', {name: 'Done'}).click();

  // A click on the field reads the model there (clear of the depth contours and the reef marks).
  if (!narrow(page)) await expect(page.locator('.app-first-answer')).toBeVisible();
  await clickChartPoint(page, await probe());
  await expect(page.locator('.app-mark h2')).toHaveText('Primary swell');
  await expect(page.locator('.app-mark .ui-reading')).toHaveText(/^\d\.\d ft · 1[123]\.\d s · from WNW \d{3}°$/);
  await expect(page.locator('.app-mark-source')).toHaveText(/^NOAA GFS-Wave · run \w{3} \d{1,2}, \d{1,2} [ap]m · 6 h old · valid /);

  await openLayers(page);
  await entry.getByRole('button', {name: /Swell/}).click();
  await expect.poll(() => params(page).layers).toBe('none');
  await expect(row).toHaveCount(0);
  await expect(page.locator('.app-mark')).toHaveCount(0);
  if (narrow(page)) await page.getByRole('button', {name: 'Done'}).click();
  await collapseSheet(page);
  await expect.poll(async () => apart(await sample(), water), {message: 'the water shows again'}).toBeLessThan(12);
  expect(pageErrors).toEqual([]);
});

test('Swell draws nothing for a stale run or points that form no grid, and says why', async ({page, v2}) => {
  await holdCoastData(page);
  await serveForecast(page, {issuedHoursAgo: 40});
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', view: CURRENT_VIEW, layers: 'swell'});
  await openLayers(page);
  await expect(page.locator('.ui-rail-item', {hasText: 'Swell'}).locator('.ui-rail-note')).toHaveText(/^no fresh forecast · run \w{3} \d{1,2}, \d{1,2} [ap]m$/);
  await expect(page.locator('[data-reason="swell"]')).toHaveText(/^Swell unavailable: the latest NOAA GFS-Wave run, of \w{3} \d{1,2}, \d{1,2} [ap]m, is past its 36-hour age limit\.$/);
  await expect(page.locator('[data-range="swell"]')).toHaveCount(0);

  await serveForecast(page, {region: 'santa-cruz-monterey-bay', points: 'scattered'});
  await page.goto(v2.url('app', {region: 'santa-cruz-monterey-bay', presentation: 'chart', layers: 'swell'}));
  await openLayers(page);
  await expect(page.locator('.ui-rail-item', {hasText: 'Swell'}).locator('.ui-rail-note')).toHaveText('no forecast grid for this region');
  await expect(page.locator('[data-reason="swell"]')).toHaveText('Swell unavailable: this region\'s forecast points do not form a grid, so no field is drawn.');
});

// FE-80: the renderer mounts with host chrome; its options live in the Seafloor entry and its view buttons in the stage.
// SC2222-09: one case did options, keyboard, axe and the view buttons in one 60 s budget; CI's laptop used 49-54 s of it
// when green and timed out at the last click (run 41285087793), so the sequence is split at the axe scan.
// The held dataset fetch aborts after the renderer's real 20 s timeout; the keyboard and axe sequence outlasts it on
// CI (#422 trace: Chart fallback at 20.9 s). A synthetic terrain loads once the held mount is checked (`held`).
async function terrain3d(page: Page, v2: V2, held?: (host: Locator) => Promise<void>) {
  await holdCoastData(page);
  const terrain = await syntheticTerrain(page);
  await v2.open('app', {region: 'morro-bay', presentation: '3d', layers: 'seafloor', view: PLACE.view});
  const host = page.locator('.app-terrain');
  await expect.poll(() => host.evaluate(el => !!el.shadowRoot?.getElementById('scene'))).toBe(true);
  await held?.(host);
  terrain.release();
  await expect.poll(() => host.evaluate(el => !el.shadowRoot!.getElementById('loading')), {message: 'the synthetic terrain loads'}).toBe(true);
}

test('in 3D the terrain options sit in the Seafloor entry; keyboard reaches each and axe is clean', async ({page, pageErrors, v2}) => {
  await terrain3d(page, v2, async host => {
    expect(await host.evaluate(el => ['.layers', '.view-controls', '#reading', '#target-detail'].filter(q => el.shadowRoot!.querySelector(q))),
      'no native panel in the root').toEqual([]);
    expect(await host.evaluate(el => !!el.shadowRoot!.getElementById('loading')), 'still loading while the terrain is held').toBe(true);
  });
  await showLayers(page);
  const options = page.locator('.app-rail-terrain');
  const summary = options.locator('summary');
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(options).toHaveAttribute('open', '');
  const relief = options.getByRole('slider', {name: /Seabed relief/});
  await relief.focus();
  await page.keyboard.press('ArrowRight');
  await expect(relief).toHaveValue('3');
  await expect(options.getByText('×3')).toBeVisible();
  for (const name of ['Water & channels', 'Depth contours · adapt to view', 'Fixed depth colours', 'Source coverage', 'Reefs & species pins']) {
    const box = options.getByRole('checkbox', {name});
    await box.focus();
    await expect(box, name).toBeFocused();
  }
  await options.getByRole('checkbox', {name: 'Source coverage'}).press('Space');
  await expect(options.getByRole('checkbox', {name: 'Source coverage'})).toBeChecked();
  await expect(options.getByRole('slider', {name: /Water opacity/})).toBeVisible();
  await v2.a11y('v2-map-terrain-options');
  expect(pageErrors).toEqual([]);
});

// FE-80, SC2222-09: the second half of the terrain options case, with its own setup (no Layers panel to close).
test('in 3D the view buttons sit in the stage beside the terrain options; keyboard reaches each and Chart takes over', async ({page, pageErrors, v2}) => {
  await terrain3d(page, v2);
  const view = page.getByRole('group', {name: 'Terrain view'});
  for (const name of ['Zoom in', 'Zoom out', 'Reset map view', 'View from above']) {
    await view.getByRole('button', {name}).focus();
    await expect(view.getByRole('button', {name}), name).toBeFocused();
  }
  await view.getByRole('button', {name: 'View from above'}).press('Enter');
  await expect.poll(() => new URL(page.url()).searchParams.get('presentation')).toBe('2d');
  await toggle(page, 'Chart').click();
  await expect(view).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('Stations legend stays bounded on phone and laptop and opens a station card from its list', async ({page, pageErrors, v2}) => {
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart'});
  await showLayers(page);
  const toggle = railToggle(page, 'Stations');
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const row = page.locator('.app-legend-stations');
  await expect(row).toBeVisible();
  for (const viewport of [{width: 390, height: 844}, {width: 1440, height: 900}]) {
    await page.setViewportSize(viewport);
    // On a narrow viewport the legend lives inside the sheet's Layers panel, so open it when it is not already open.
    if (narrow(page)) {
      const layersButton = page.getByRole('button', {name: 'Layers', exact: true});
      await layersButton.waitFor();
      if (await page.getByRole('button', {name: 'Done', exact: true}).count() === 0) await layersButton.click();
    }
    const geometry = await row.evaluate(el => {
      const legendBox = el.closest('.app-legend')!.getBoundingClientRect();
      const rowBox = el.getBoundingClientRect();
      const controls = [...el.querySelectorAll('summary, button')].map(node => node.getBoundingClientRect());
      return {legend: {left: legendBox.left, right: legendBox.right}, row: {left: rowBox.left, right: rowBox.right},
        controls: controls.map(box => ({left: box.left, right: box.right})), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth};
    });
    expect(geometry.row.left).toBeGreaterThanOrEqual(geometry.legend.left);
    expect(geometry.row.right).toBeLessThanOrEqual(geometry.legend.right);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);
    for (const control of geometry.controls) {
      expect(control.left).toBeGreaterThanOrEqual(geometry.legend.left);
      expect(control.right).toBeLessThanOrEqual(geometry.legend.right);
    }
  }
  await row.getByText('Station list', {exact: true}).click();
  const stationButton = row.locator('details button').first();
  await expect(stationButton).toBeVisible();
  await stationButton.click();
  await expect(page.locator('.app-mark')).toBeVisible();
  expect(pageErrors).toEqual([]);
});

// The desktop legend scrolls (overflow-y:auto) so a long legend shrinks instead of squeezing the mark card; its basis popovers must still escape that box.
test('the scrolling legend does not clip its basis popovers', async ({page, pageErrors, v2, isMobile}) => {
  test.skip(isMobile, 'the legend scrolls only in the desktop left column; on a phone it sits in the sheet');
  await holdCoastData(page);
  await v2.open('app', {region: 'morro-bay', presentation: 'chart', layers: 'seafloor,currents'});
  const legend = page.locator('.app-legend');
  await expect(legend.locator('.app-legend-seafloor, .app-legend-currents, .app-legend-depth-contours, .app-legend-mpa')).toHaveCount(4);
  await expect(legend).toHaveCSS('overflow-y', 'auto');
  const popovers = legend.locator('.ui-popover');
  expect(await popovers.count()).toBeGreaterThanOrEqual(4);   // seafloor, currents, depth contours, protected areas
  for (let i = 0; i < await popovers.count(); i++) {
    const popover = popovers.nth(i), summary = popover.locator('> summary');
    const name = await summary.getAttribute('aria-label');
    await summary.scrollIntoViewIfNeeded();
    await summary.click();
    const body = popover.locator('.ui-popover-body');
    await expect(body, name!).toBeVisible();
    // A point just inside the body's right edge and top edge is beyond the legend's box (the body is wider than the legend); the body, not the map, must answer there.
    const hit = await body.evaluate(el => {
      const box = el.getBoundingClientRect(), legendBox = el.closest('.app-legend')!.getBoundingClientRect();
      const x = box.right - 8, y = box.top + 8, answer = document.elementFromPoint(x, y);
      return {beyondLegend: x > legendBox.right, inside: !!answer && el.contains(answer)};
    });
    expect(hit.beyondLegend, `${name}: the body reaches past the legend's right edge`).toBe(true);
    expect(hit.inside, `${name}: the part beyond the legend's box is not clipped`).toBe(true);
    await summary.click();
  }
  expect(pageErrors).toEqual([]);
});

// RF1935-2 (UX audit S4-15): on the desktop the five layer presets wrap inside the layer rail, the rail keeps a native vertical scroll
// track, and neither the rail nor its focus order collides with the map's controls. Geometry is measured in a real browser.
const RAIL = '.app-stage > .app-rail';
const PRESET_LABELS = {en: ['Reef drift', 'Halibut', 'Crab', 'Offshore', 'Transit'], es: ['Deriva sobre arrecife', 'Mar adentro', 'Tránsito']} as const;
const rects = (page: Page, selector: string) => page.locator(selector).evaluateAll(els => els.map(el => {
  const {left, right, top, bottom} = el.getBoundingClientRect();
  return {left, right, top, bottom, label: el.getAttribute('aria-label') ?? el.textContent ?? ''};
}));
/** The rail's client box (without its scrollbar) and every preset button's box. */
const presetFit = (page: Page) => page.locator(RAIL).evaluate(rail => {
  const box = rail.getBoundingClientRect(), left = box.left + rail.clientLeft;
  const chips = [...rail.querySelectorAll(':scope > .ui-segmented button')].map(button => {
    const {left: l, right: r, top, height} = button.getBoundingClientRect();
    return {label: button.textContent ?? '', left: l, right: r, top: Math.round(top), height};
  });
  const probe = document.createElement('div'); probe.style.height = 'var(--touch-min)'; document.body.append(probe);
  const touchMin = probe.getBoundingClientRect().height; probe.remove();
  return {left, right: left + rail.clientWidth, scrollWidth: rail.scrollWidth, clientWidth: rail.clientWidth, scrollLeft: rail.scrollLeft, chips, touchMin,
    wrapped: new Set(chips.map(chip => chip.top)).size > 1};
});
const railApart = (a: {left: number; right: number; top: number; bottom: number}, b: typeof a) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;

test('desktop: all five layer presets fit inside the layer rail, in English and Spanish, at every desktop width', async ({page, pageErrors, v2, isMobile}) => {
  test.skip(isMobile, 'the desktop rail is not rendered on a phone');
  await holdCoastData(page);
  let wrapped = false;
  for (const [width, height, view] of [[1024, 768, 'coast'], [1024, 768, 'fleet'], [1100, 768, 'coast'], [1280, 800, 'coast'], [1440, 900, 'coast']] as const) {
    for (const lang of ['en', 'es'] as const) {
      await page.setViewportSize({width, height});
      await v2.open('app', {region: 'morro-bay', presentation: 'chart', layers: 'seafloor', lang, view});
      await expect(page.locator(RAIL), `${view} ${width}px ${lang}`).toBeVisible();
      const fit = await presetFit(page), where = `${view} ${width}px ${lang}`;
      expect(fit.chips.length, `${where}: five presets`).toBe(5);
      for (const label of PRESET_LABELS[lang]) expect(fit.chips.map(chip => chip.label), where).toContain(label);
      for (const chip of fit.chips) {
        expect(chip.left, `${where}: ${chip.label} starts inside the rail`).toBeGreaterThanOrEqual(fit.left - 0.5);
        expect(chip.right, `${where}: ${chip.label} ends inside the rail`).toBeLessThanOrEqual(fit.right + 0.5);
        expect(chip.height, `${where}: ${chip.label} keeps the touch size`).toBeGreaterThanOrEqual(fit.touchMin - 0.5);
        expect(chip.height, `${where}: ${chip.label} stays one line (the group wraps, the words do not)`).toBeLessThanOrEqual(fit.touchMin + 4);
      }
      expect(fit.scrollWidth, `${where}: the rail never scrolls sideways`).toBeLessThanOrEqual(fit.clientWidth + 1);
      expect(fit.scrollLeft).toBe(0);
      wrapped ||= fit.wrapped;
    }
  }
  expect(wrapped, 'the 280 px rail cannot hold five presets on one line, so the group wraps').toBe(true);
  expect(pageErrors).toEqual([]);
});

test('desktop: Transit is reached with Tab and activated by keyboard and by click without a sideways scroll', async ({page, pageErrors, v2, isMobile}) => {
  test.skip(isMobile, 'the desktop rail is not rendered on a phone');
  await holdCoastData(page);
  for (const [lang, name, helm] of [['en', 'Transit', 'Large controls'], ['es', 'Tránsito', 'Controles grandes']] as const) {
    await page.setViewportSize({width: 1024, height: 768});
    await v2.open('app', {region: 'morro-bay', presentation: 'chart', layers: 'seafloor', current: 'off', lang});
    await page.evaluate(() => { (window as unknown as {__same: boolean}).__same = true; });
    const presets = page.getByRole('group', {name: lang === 'en' ? 'Layer presets' : 'Preajustes de capas'}), transit = presets.getByRole('button', {name, exact: true});
    await presets.getByRole('button').first().focus();
    for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
    await expect(transit, `${lang}: four Tabs from the first preset reach ${name}`).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(transit).toHaveAttribute('aria-pressed', 'true');
    expect(params(page).layers).toBe('swell,stations');
    expect(params(page).current).toBe('off');
    await page.goBack();
    expect(params(page).layers).toBe('seafloor');
    await expect(transit).toHaveAttribute('aria-pressed', 'false');
    await transit.click();
    await expect(transit).toHaveAttribute('aria-pressed', 'true');
    expect(params(page).layers).toBe('swell,stations');
    expect(await page.evaluate(() => (window as unknown as {__same?: boolean}).__same), 'no reload').toBe(true);
    const fit = await presetFit(page);
    expect(fit.scrollLeft, 'no sideways scroll to reach it').toBe(0);
    expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth + 1);
    // Helm view keeps the same five buttons, their words and their wrap.
    await page.getByRole('switch', {name: helm}).click();
    await expect(page.locator('html')).toHaveClass(/helm/);
    const helmFit = await presetFit(page);
    expect(helmFit.chips.map(chip => chip.label)).toEqual(fit.chips.map(chip => chip.label));
    for (const chip of helmFit.chips) {
      expect(chip.right).toBeLessThanOrEqual(helmFit.right + 0.5);
      expect(chip.height).toBeGreaterThanOrEqual(48 - 0.5);
    }
    expect(helmFit.scrollWidth).toBeLessThanOrEqual(helmFit.clientWidth + 1);
    await page.getByRole('switch', {name: helm}).click();
  }
  expect(pageErrors).toEqual([]);
});

test('desktop: a short rail scrolls vertically to its last controls, with a long basis open and nothing clipped sideways', async ({page, pageErrors, v2, isMobile}) => {
  test.skip(isMobile, 'the desktop rail is not rendered on a phone');
  await holdCoastData(page);
  for (const [width, height] of [[1024, 768], [1280, 600]] as const) {
    await page.setViewportSize({width, height});
    await v2.open('app', {region: 'morro-bay', presentation: 'chart', layers: 'seafloor,currents'});
    const rail = page.locator(RAIL);
    await expect(rail).toHaveCSS('overflow-y', 'scroll');
    await expect(rail).toHaveCSS('scrollbar-gutter', 'stable');
    const trigger = rail.locator('summary[aria-label="Seafloor type basis"]');
    await trigger.focus();
    await page.keyboard.press('Enter');
    const body = rail.locator('.ui-popover:has(> summary[aria-label="Seafloor type basis"]) .ui-popover-body');
    await expect(body).toBeVisible();
    const fit = await body.evaluate(element => {
      const rail = element.closest('.app-rail')!, box = rail.getBoundingClientRect(), left = box.left + rail.clientLeft, lines: {left: number; right: number}[] = [];
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        if (!walker.currentNode.textContent?.trim()) continue;
        const range = document.createRange(); range.selectNodeContents(walker.currentNode);
        for (const r of range.getClientRects()) lines.push({left: r.left, right: r.right});
      }
      return {left, right: left + rail.clientWidth, lines, scrollWidth: rail.scrollWidth, clientWidth: rail.clientWidth};
    });
    expect(fit.lines.length).toBeGreaterThan(0);
    for (const line of fit.lines) { expect(line.left).toBeGreaterThanOrEqual(fit.left - 1); expect(line.right).toBeLessThanOrEqual(fit.right + 1); }
    expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth + 1);
    const scrolls = await rail.evaluate(element => { element.scrollTop = element.scrollHeight; return element.scrollHeight > element.clientHeight; });
    expect(scrolls, `${width}x${height}: a long rail scrolls`).toBe(true);
    const base = rail.locator('.app-rail-base').getByRole('combobox', {name: 'Base'});
    // MB-13: the menu's last row is now the Map theme row, below the Base; at the end of the scroll the last theme button is the control in view, and the Base
    // is one scroll up (the rail is only ~124 px tall here). Both must be reachable inside the rail, never clipped.
    const lastTheme = rail.locator('.app-rail-theme button').last();
    await expect(lastTheme).toBeInViewport({ratio: 1});
    await base.scrollIntoViewIfNeeded();
    await expect(base).toBeInViewport({ratio: 1});
    const box = (await base.boundingBox())!, railBox = (await rail.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(railBox.y);
    expect(box.y + box.height).toBeLessThanOrEqual(railBox.y + railBox.height);
    await base.focus();
    await expect(base).toBeFocused();
  }
  expect(pageErrors).toEqual([]);
});

// One test per presentation: each walks two viewports and three rail phases with many round trips, and the shared CI runners take 1.5-5 s over each,
// so the two together outlasted the 60 s default (twice, on the exact head) while passing in 9 s on a quiet machine.
for (const [presentation, controls] of [['chart', '.app-chart .maplibregl-ctrl-bottom-right .maplibregl-ctrl-group'], ['3d', '.app-terrain-controls']] as const) {
  test(`desktop: the rail stays clear of the map controls on the ${presentation === 'chart' ? 'Chart' : 'terrain'}, scrolled or not${presentation === 'chart' ? ', and the Sources link stays clickable' : ''}`, async ({page, pageErrors, v2, isMobile}) => {
    test.skip(isMobile, 'the desktop rail is not rendered on a phone');
    test.setTimeout(150_000);
    const terrain = await syntheticTerrain(page);
    terrain.release();
    const SOURCES = '.app-chart .map-sources-link';
    for (const [width, height] of [[1280, 800], [1024, 768]] as const) {
      await page.setViewportSize({width, height});
      await v2.open('app', {region: 'morro-bay', presentation, layers: 'seafloor,currents'});
      const rail = page.locator(RAIL);
      await expect(rail).toBeVisible();
      await expect(page.locator(controls).first(), `${presentation} controls`).toBeVisible();
      if (presentation === 'chart') await expect(page.locator(SOURCES)).toBeVisible();
      const hittable = `${controls}, .app-presentation .ui-segmented${presentation === 'chart' ? `, ${SOURCES}` : ''}`;
      for (const phase of ['top', 'scrolled', 'basis']) {
        // SC1722-19: on a window shorter than the header, command bar, first answer and the 480 px stage together, the app scrolls inside itself
        // (the document never does) and the time dock rides over the stage's bottom edge. The map controls sit at that edge, so a visitor scrolls the
        // app to its end to use them; the check does the same, and the dock is then back in its own slot below them.
        await expect(page.locator('.app-first-answer')).toBeVisible();
        await page.evaluate(() => { const app = document.querySelector('.app'); if (app) app.scrollTop = app.scrollHeight; });
        if (phase === 'scrolled') await rail.evaluate(element => { element.scrollTop = element.scrollHeight; });
        if (phase === 'basis') { await rail.locator('summary[aria-label="Seafloor type basis"]').click(); await rail.evaluate(element => { element.scrollTop = element.scrollHeight; }); }
        const [mine] = await rects(page, RAIL), others = [...await rects(page, controls), ...await rects(page, '.app-presentation .ui-segmented')];
        expect(others.length).toBeGreaterThan(1);
        for (const other of others) expect(railApart(mine, other), `${presentation} ${width}x${height} ${phase}: rail clear of "${other.label.slice(0, 30)}"`).toBe(true);
        // SC1922-04: the page no longer scrolls itself on load (TimeDock's chip reveal moves only the strip), so at 1024x768 the Map/Chart switch sits
        // below the first screen. A click scrolls its target into view first; do the same here, then hit-test the centre exactly as before.
        const hits = await page.locator(hittable).evaluateAll(els => els.map(el => {
          el.scrollIntoView({block: 'nearest', inline: 'nearest'});
          const box = el.getBoundingClientRect(), hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          return {label: el.getAttribute('aria-label') ?? el.className, ok: !!hit && (el === hit || el.contains(hit))};
        }));
        for (const hit of hits) expect(hit.ok, `${presentation} ${width}x${height} ${phase}: ${hit.label} receives a click at its centre`).toBe(true);
        // MAP-SOURCES-PAGE-1: the one-line Sources link replaced the expanded credits that used to reach about 8 px into the rail's
        // reservation (a pre-existing finding, recorded rather than asserted, as before).
        if (presentation === 'chart') {
          const [link] = await rects(page, SOURCES);
          if (!railApart(mine, link!)) test.info().annotations.push({type: 'finding', description: `${width}x${height} ${phase}: the Sources link overlaps the rail by ${Math.round((mine.bottom - link!.top) * 10) / 10} px`});
        }
      }
    }
    expect(pageErrors).toEqual([]);
  });
}

test('phone widths do not get the desktop rail rules', async ({page, pageErrors, v2, isMobile}) => {
  test.skip(isMobile, 'runs the phone widths in the laptop project');
  await holdCoastData(page);
  for (const [width, height] of [[390, 844], [320, 568]] as const) {
    await page.setViewportSize({width, height});
    await v2.open('app', {region: 'morro-bay', presentation: 'chart', layers: 'seafloor'});
    await showLayers(page);
    expect(await page.locator(RAIL).count(), `${width}px: the layers sit in the sheet, not in the desktop rail`).toBe(0);
    const presets = page.getByRole('group', {name: 'Layer presets'});
    await expect(presets.getByRole('button')).toHaveCount(5);
    const style = await presets.evaluate(group => ({wrap: getComputedStyle(group).flexWrap, radius: getComputedStyle(group).borderTopLeftRadius,
      railOverflow: getComputedStyle(group.closest('.app-rail')!).overflowY}));
    expect(style.wrap, 'the phone keeps the generic segmented group').toBe('nowrap');
    expect(style.railOverflow).not.toBe('scroll');
  }
  expect(pageErrors).toEqual([]);
});

// RF0035-8: a region.json that lists one contour form gets that form at every zoom, and the other is never asked for.
for (const [listed, other] of [['depth-contours.geojson', 'depth-contours-overview.geojson'], ['depth-contours-overview.geojson', 'depth-contours.geojson']]) {
  test(`RF0035-8: a region listing only ${listed} draws it at low and high zoom and never asks for the other form`, async ({page, v2}) => {
    const asked = await serveV1Contours(page, listed);
    await holdCoastData(page);
    for (const view of ['35.32000,-120.90000,8', '35.32000,-120.90000,15']) {
      const before = asked.length;
      await v2.open('app', {region: 'morro-bay', presentation: 'chart', view, layers: 'water-temp'});
      await showLayers(page);
      await expect(page.locator('.app-legend .app-swatch[data-layer="depth-contours"]')).toHaveCount(1);
      expect(asked.slice(before), 'read the listed form once at this zoom').toEqual([listed]);
    }
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter(name => name === other), 'the unlisted form is never asked for').toEqual([]);
  });
}

// RF2315-6: the settled 3D orbit is the five-number ?view=, Share carries it, and the reopened link restores it.
test('browser_orbit_survives_share_reopen: an orbit is shared as bearing and pitch and the reopened map reports the same angles', async ({page, context, pageErrors, v2}) => {
  await context.addInitScript(() => {
    const w = window as unknown as {copies: string[]};
    w.copies = [];
    Object.defineProperty(navigator, 'share', {configurable: true, value: undefined});
    Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async (text: string) => { w.copies.push(text); }}});
  });
  await terrain3d(page, v2);
  const angles = (value: string | null | undefined) => { const [, , , bearing, pitch] = (value ?? '').split(',').map(Number); return {bearing, pitch, fields: (value ?? '').split(',').length}; };
  const canvas = page.locator('.app-terrain canvas');
  const box = (await canvas.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 90, y + 30, {steps: 8});
  await page.mouse.up();
  await expect.poll(() => angles(params(page).view).fields, {message: 'the settled orbit is written as five numbers'}).toBe(5);
  const settled = params(page).view!;
  const saved = angles(settled);
  expect(saved.bearing).toBeGreaterThanOrEqual(-180);
  expect(saved.bearing).toBeLessThanOrEqual(180);
  expect(saved.pitch).toBeGreaterThan(0);
  expect(saved.pitch).toBeLessThanOrEqual(90);

  await page.getByRole('button', {name: 'Share this view'}).dispatchEvent('click');
  await expect.poll(() => page.evaluate(() => (window as unknown as {copies: string[]}).copies.length)).toBe(1);
  const link = (await page.evaluate(() => (window as unknown as {copies: string[]}).copies))[0]!;
  expect(new URL(link).searchParams.get('view'), 'Share carries the five-number view').toBe(settled);

  // Reopen the shared address, then zoom once so the renderer reports its real camera again.
  await page.goto(link);
  const host = page.locator('.app-terrain');
  await expect.poll(() => host.evaluate(el => !!el.shadowRoot?.getElementById('scene') && !el.shadowRoot.getElementById('loading')), {message: 'the synthetic terrain loads'}).toBe(true);
  await page.getByRole('group', {name: 'Terrain view'}).getByRole('button', {name: 'Zoom in'}).click();
  await expect.poll(() => angles(params(page).view).fields, {message: 'the zoom is written with the orientation'}).toBe(5);
  await expect.poll(() => params(page).view).not.toBe(settled);
  const restored = angles(params(page).view);
  expect(Math.abs(restored.bearing - saved.bearing)).toBeLessThan(0.05);
  expect(Math.abs(restored.pitch - saved.pitch)).toBeLessThan(0.05);
  expect(pageErrors).toEqual([]);
});
