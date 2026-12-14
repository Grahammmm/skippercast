// AGE-4408 (tool plan 2a): keep the release review's "Layers newly covers the chart" check in the product suite.
// Fine-map release reviews (R8) returned five of seven regions on 12-13 for chart images covered by the raised Layers
// sheet (AGE-3459/AGE-3460). scripts/relief/review-chart.mjs checks the same opening on public data; this spec checks
// the app itself, so a layout change that closes the chart under Layers fails here before any release review.
// The outcome is what a person sees: a stretch of chart, clear of every panel and control, between the top card and the
// raised sheet on a phone and beside the Layers rail on a laptop; the Layers control and panel carry their names; and a
// focused axe scan of the open panel is clean. A passing scan is not visual proof: release reviews keep their images.
import type {Page} from '@playwright/test';
import {expect, setSize, test, type V2} from './fixtures.ts';

// A Preview region has the tallest top card (area name over several lines, the Preview mark and the coverage note):
// its bottom is at 298 px on a 390x844 phone against Morro Bay's 145 px. Morro Bay keeps 220 px of chart under raised
// Layers and so hides the narrow case the reviews flagged (a 67 px band at 390, none at 360).
const REGION = 'monterey-point-sur';
/** px: at least one touch-target row of chart stays open. */
const MIN_BAND = 44;
/** px: that row has this much width clear of the presentation switch and every other control. */
const MIN_CLEAR = 120;

test.beforeEach(async ({page}) => {
  await page.addInitScript(() => { try { localStorage.setItem('skippercast-profile-v1', 'boat'); } catch { /* storage blocked */ } });
  // The Chart is under test; the 3D terrain's data is never needed.
  await page.route(/\/(?:api\/coast|coast-data)\//, () => { /* never answered */ });
});

async function openChart(page: Page, v2: V2, size: {width: number; height: number}): Promise<void> {
  await setSize(page, size);
  await v2.open('app', {region: REGION, presentation: 'chart'});
  await page.locator('.app-chart canvas.maplibregl-canvas').waitFor({state: 'visible'});
}

/** Wait until `selector` has finished moving: no running animation and the same box twice. */
async function settled(page: Page, selector: string): Promise<void> {
  let last = '';
  await expect.poll(async () => {
    const now = await page.locator(selector).evaluate(el => el.getAnimations().length ? 'moving'
      : JSON.stringify(el.getBoundingClientRect()));
    const same = now !== 'moving' && now === last;
    last = now;
    return same;
  }, {intervals: [100, 100, 200, 250]}).toBe(true);
}

/**
 * The rows `top`..`bottom` (viewport px): the longest run of columns where nothing is painted over the Chart canvas at
 * any sampled point. A panel, card, switch, button or text above the chart breaks the run, including painted chrome
 * that takes no pointer events (the chart loading status, web/app/app.css): hit testing runs with pointer events forced
 * on, then every layer above the canvas is checked for paint. Wrappers that paint nothing (.app-chrome-left,
 * .app-presentation, MapLibre's control container) do not break it.
 */
function clearRun(page: Page, top: number, bottom: number): Promise<{left: number; right: number; width: number}> {
  return page.evaluate(([top, bottom]) => {
    const alpha = (c: string): number => {
      if (c === 'transparent') return 0;
      const m = /\/\s*([\d.]+)(%?)\s*\)$/.exec(c) ?? /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)(%?)\)$/.exec(c);
      return m ? Number(m[1]) / (m[2] ? 100 : 1) : 1;
    };
    const REPLACED = new Set(['IMG', 'VIDEO', 'CANVAS', 'IFRAME', 'INPUT', 'TEXTAREA', 'SELECT', 'OBJECT', 'EMBED']);
    type Paint = {all: boolean; border: null | {r: DOMRect; t: number; rt: number; b: number; l: number}; text: DOMRect[]};
    const cache = new Map<Element, Paint>();
    const paintOf = (el: Element): Paint => {
      let p = cache.get(el);
      if (p) return p;
      p = {all: false, border: null, text: []};
      let faded = false;
      for (let a: Element | null = el; a; a = a.parentElement) if (Number(getComputedStyle(a).opacity) === 0) faded = true;
      const cs = getComputedStyle(el);
      if (faded) { /* paints nothing */ } else if (REPLACED.has(el.tagName) || (el instanceof SVGGraphicsElement && !(el instanceof SVGSVGElement))) {
        p.all = true;  // an SVG shape is only hit where it paints (fill or stroke)
      } else {
        p.all = alpha(cs.backgroundColor) > 0 || cs.backgroundImage !== 'none' || cs.backdropFilter !== 'none'
          || ['::before', '::after'].some(at => {
            const ps = getComputedStyle(el, at);
            return ps.content !== 'none' && ps.content !== 'normal'
              && (ps.content !== '""' || alpha(ps.backgroundColor) > 0 || ps.backgroundImage !== 'none');
          });
        const w = (side: string): number => cs.getPropertyValue(`border-${side}-style`) !== 'none'
          && alpha(cs.getPropertyValue(`border-${side}-color`)) > 0 ? parseFloat(cs.getPropertyValue(`border-${side}-width`)) : 0;
        const b = {r: el.getBoundingClientRect(), t: w('top'), rt: w('right'), b: w('bottom'), l: w('left')};
        if (b.t || b.rt || b.b || b.l) p.border = b;
        for (const n of el.childNodes) {
          if (n.nodeType !== Node.TEXT_NODE || !n.textContent?.trim() || alpha(cs.color) === 0) continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          p.text.push(...range.getClientRects());
        }
      }
      cache.set(el, p);
      return p;
    };
    const paints = (el: Element, x: number, y: number): boolean => {
      const p = paintOf(el);
      if (p.all) return true;
      const b = p.border;
      if (b && (y < b.r.top + b.t || y >= b.r.bottom - b.b || x < b.r.left + b.l || x >= b.r.right - b.rt)) return true;
      return p.text.some(r => x >= r.left && x < r.right && y >= r.top && y < r.bottom);
    };
    // A constructed sheet: the app's CSP (server/security-headers.ts, style-src-elem 'self') blocks an added <style>.
    const force = new CSSStyleSheet();
    force.replaceSync('*, *::before, *::after { pointer-events: auto !important; }');
    const sheets = document.adoptedStyleSheets;
    document.adoptedStyleSheets = [...sheets, force];
    try {
      if (getComputedStyle(document.querySelector('.app-presentation')!).pointerEvents !== 'auto') {
        throw new Error('pointer events were not forced on: the hit test would miss non-interactive paint');
      }
      const rows: number[] = [];
      for (let y = Math.ceil(top) + 1; y < bottom - 1; y += 4) rows.push(y);
      rows.push(Math.floor(bottom) - 1);
      let best = {left: 0, right: 0, width: 0}, start = -1;
      const width = document.documentElement.clientWidth;
      for (let x = 0; x <= width; x += 2) {
        const clear = x < width && rows.every(y => {
          for (const el of document.elementsFromPoint(x, y)) {
            if (el instanceof HTMLCanvasElement && el.classList.contains('maplibregl-canvas')) return true;
            if (paints(el, x, y)) return false;
          }
          return false;
        });
        if (clear && start < 0) start = x;
        if (!clear && start >= 0) {
          if (x - start > best.width) best = {left: start, right: x, width: x - start};
          start = -1;
        }
      }
      return best;
    } finally {
      document.adoptedStyleSheets = sheets;
    }
  }, [top, bottom] as const);
}

/** Open the phone Chart, raise Layers by its named button and return the rows between the top card and the sheet. */
async function raiseLayers(page: Page, v2: V2, size: {width: number; height: number}): Promise<{top: number; bottom: number}> {
  await openChart(page, v2, size);
  const layers = page.getByRole('button', {name: 'Layers', exact: true});
  await expect(layers).toHaveAttribute('aria-pressed', 'false');
  await layers.click();
  await expect(layers).toHaveAttribute('aria-pressed', 'true');
  const panel = page.locator('.ui-sheet');
  await expect(panel).toHaveAttribute('data-detent', 'half');
  await expect(page.getByRole('group', {name: 'Layers', exact: true}).and(panel)).toBeVisible();
  await expect(page.getByRole('button', {name: 'Done', exact: true})).toBeVisible();
  await settled(page, '.ui-sheet');
  await settled(page, '.app-presentation');
  const top = (await page.locator('.app-top').boundingBox())!, sheet = (await panel.boundingBox())!;
  return {top: top.y + top.height, bottom: sheet.y};
}

for (const [width, height] of [[390, 844], [412, 915], [360, 740]] as const) {
  test(`phone ${width}x${height}: raised Layers leaves a clear stretch of chart, the control is named and axe is clean`, async ({page, v2, isMobile}) => {
    test.skip(!isMobile, 'the phone layout; the laptop case is below');
    test.fixme(width === 360, 'AGE-4408 finding: at 360x740 the raised sheet (top 313 px) is above the top card (bottom 337 px), so Layers covers the whole chart; waits for the maps owner\'s layout decision');
    const band = await raiseLayers(page, v2, {width, height});
    const run = await clearRun(page, band.top, band.bottom);
    test.info().annotations.push({type: 'chart band', description: `${width}x${height}: rows ${Math.round(band.top)}..${Math.round(band.bottom)}, clear x ${run.left}..${run.right}`});
    expect(band.bottom - band.top, `open chart between the top card (${band.top}) and the raised sheet (${band.bottom})`).toBeGreaterThanOrEqual(MIN_BAND);
    expect(run.width, `chart clear of every control in rows ${band.top}..${band.bottom}: ${JSON.stringify(run)}`).toBeGreaterThanOrEqual(MIN_CLEAR);
    await v2.a11y(`layers-open-${width}x${height}`, '.ui-sheet');
  });
}

test('phone 390x844: the clear-chart check fails on paint over the chart that takes no pointer events', async ({page, v2, isMobile}) => {
  test.skip(!isMobile, 'one negative control is enough; the check is shared with the laptop case');
  const band = await raiseLayers(page, v2, {width: 390, height: 844});
  const before = await clearRun(page, band.top, band.bottom);
  expect(before.width, `the open band before the overlay: ${JSON.stringify(before)}`).toBeGreaterThanOrEqual(MIN_CLEAR);
  // An opaque layer over the whole Chart that hit testing passes through, like the chart loading status (app.css).
  const overlay = async (background: string): Promise<void> => page.evaluate(([background]) => {
    const chart = document.querySelector('.app-chart')!.getBoundingClientRect();
    const el = document.querySelector<HTMLElement>('#age-4408-overlay') ?? document.body.appendChild(document.createElement('div'));
    el.id = 'age-4408-overlay';
    el.style.cssText = `position: fixed; left: ${chart.left}px; top: ${chart.top}px; width: ${chart.width}px; height: ${chart.height}px; pointer-events: none; z-index: 2147483647; background: ${background};`;
  }, [background] as const);
  await overlay('rgb(255, 255, 255)');
  expect((await clearRun(page, band.top, band.bottom)).width, 'an opaque pointer-events:none overlay covers the chart').toBe(0);
  // The same layer painting nothing, like the .app-presentation and .app-chrome-left wrappers, leaves the band as it was.
  await overlay('transparent');
  expect(await clearRun(page, band.top, band.bottom), 'a transparent pointer-events:none layer leaves the chart clear').toEqual(before);
});

test('laptop: the chart stays clear beside the open Layers rail, which is named, and axe is clean', async ({page, v2, isMobile}) => {
  test.skip(isMobile, 'the laptop layout; the phone cases are above');
  await openChart(page, v2, {width: 1280, height: 800});
  // At 1,024 px and wider the rail is the Layers panel, always open beside the chart; there is no Layers button.
  const rail = page.getByRole('group', {name: 'Layers', exact: true});
  await expect(rail).toBeVisible();
  await expect(rail).toHaveClass(/\bapp-rail\b/);
  await expect(page.getByRole('button', {name: 'Layers', exact: true})).toHaveCount(0);
  const box = (await rail.boundingBox())!, height = page.viewportSize()!.height;
  const rows = {top: box.y, bottom: Math.min(box.y + box.height, height)};
  expect(rows.bottom - rows.top, `the rail is on screen: ${JSON.stringify(box)}`).toBeGreaterThanOrEqual(MIN_BAND);
  const run = await clearRun(page, rows.top, rows.bottom);
  test.info().annotations.push({type: 'chart band', description: `1280x800: rail rows ${Math.round(rows.top)}..${Math.round(rows.bottom)}, clear x ${run.left}..${run.right}, rail x ${Math.round(box.x)}`});
  expect(run.width, `chart clear of the rail and every control in its rows: ${JSON.stringify(run)}`).toBeGreaterThanOrEqual(MIN_CLEAR);
  await v2.a11y('layers-rail-laptop', '.app-rail');
});
