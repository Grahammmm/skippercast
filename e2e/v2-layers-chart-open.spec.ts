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
 * Hit-test the rows `top`..`bottom` (viewport px): the longest run of columns where every sampled point reaches the
 * Chart canvas itself. A panel, card, switch or button on top of the chart breaks the run.
 */
function clearRun(page: Page, top: number, bottom: number): Promise<{left: number; right: number; width: number}> {
  return page.evaluate(([top, bottom]) => {
    const rows: number[] = [];
    for (let y = Math.ceil(top) + 1; y < bottom - 1; y += 4) rows.push(y);
    rows.push(Math.floor(bottom) - 1);
    let best = {left: 0, right: 0, width: 0}, start = -1;
    const width = document.documentElement.clientWidth;
    for (let x = 0; x <= width; x += 2) {
      const clear = x < width && rows.every(y => {
        const el = document.elementFromPoint(x, y);
        return el instanceof HTMLCanvasElement && el.classList.contains('maplibregl-canvas');
      });
      if (clear && start < 0) start = x;
      if (!clear && start >= 0) {
        if (x - start > best.width) best = {left: start, right: x, width: x - start};
        start = -1;
      }
    }
    return best;
  }, [top, bottom] as const);
}

for (const [width, height] of [[390, 844], [412, 915], [360, 740]] as const) {
  test(`phone ${width}x${height}: raised Layers leaves a clear stretch of chart, the control is named and axe is clean`, async ({page, v2, isMobile}) => {
    test.skip(!isMobile, 'the phone layout; the laptop case is below');
    test.fixme(width === 360, 'AGE-4408 finding: at 360x740 the raised sheet (top 313 px) is above the top card (bottom 337 px), so Layers covers the whole chart; waits for the maps owner\'s layout decision');
    await openChart(page, v2, {width, height});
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
    const band = {top: top.y + top.height, bottom: sheet.y};
    const run = await clearRun(page, band.top, band.bottom);
    test.info().annotations.push({type: 'chart band', description: `${width}x${height}: rows ${Math.round(band.top)}..${Math.round(band.bottom)}, clear x ${run.left}..${run.right}`});
    expect(band.bottom - band.top, `open chart between the top card (${band.top}) and the raised sheet (${band.bottom})`).toBeGreaterThanOrEqual(MIN_BAND);
    expect(run.width, `chart clear of every control in rows ${band.top}..${band.bottom}: ${JSON.stringify(run)}`).toBeGreaterThanOrEqual(MIN_CLEAR);
    await v2.a11y(`layers-open-${width}x${height}`, '.ui-sheet');
  });
}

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
