// F49 (Fable slot5, 2026-11-29): answer-card slice-1 cell grid. The browser-side acceptance for HANDOFFS "## F49" contract C1-C5.
// Drop into e2e/ of a SkipperCast worktree (needs e2e/fixtures.ts, forecast-fixture.ts, scripts/measure_startup.mjs and a `pnpm build`).
// Run:  E2E_UX_PROTOTYPE=1 pnpm exec playwright test e2e/f49-cells.spec.ts --project=phone --project=phone-webkit --grep "UX prototype"
// Writes one JSON row per cell to $F49_OUT (default /home/user/agent-work/scratch/fable/f49/results) BEFORE asserting, so the table survives.
// Expected: RED on 8fc27aa7 (320x640@200% both regions, 320x640@100% humboldt, 844x390@200% both), GREEN on the F49 flow-layout candidate.
import {test, expect} from './fixtures.ts';
import type {Page} from '@playwright/test';
import {stubLiveFeeds, stubForecast} from '../scripts/measure_startup.mjs';
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {sharedForecastPoint} from './forecast-fixture.ts';

const OUT = process.env.F49_OUT ?? '/home/user/agent-work/scratch/fable/f49/results';
mkdirSync(OUT, {recursive: true});

// Same fixture routing as e2e/v2-first-run-brief.spec.ts prepareFeeds (not exported there).
async function prepareFeeds(page: Page, region: string) {
  await stubLiveFeeds(page, {id: region});
  const definition = JSON.parse(readFileSync(new URL(`../dist/regions/${region}/region.json`, import.meta.url), 'utf8'));
  await page.route('**/api/forecast?*', route => {
    const feed = stubForecast(definition);
    for (const model of Object.values(feed.models)) model.data = model.data.map(
      (point: Parameters<typeof sharedForecastPoint>[0]) => sharedForecastPoint(point));
    return route.fulfill({json: feed});
  });
  await page.addInitScript(() => { localStorage.clear(); localStorage.removeItem('skippercast-first-run-v1'); });
}

const PARTS = ['.app-verdict-word', '.app-verdict-window', '.app-verdict-limit', '.app-prototype-basis', '.app-prototype-warning'];
// Header chrome that must never sit on the card: location card, top-row buttons, method chips, tab bar, map controls.
// v3 (G132s2 2026-11-30): `.maplibregl-ctrl` = EVERY map control (zoom, scale, sources link, attribution). v2 listed only the zoom
// group + sources link, so the nautical scale sat on the recovered reason at 593c0ea4 (25x18.5 px, every 390x844 card state) while
// the 32-cell gate stayed green.
const HEADER_CHROME = '.app-top-card,.app-top-row button,.app-profile,.app-tabs,.maplibregl-ctrl';

type Rect = {top: number; bottom: number; left: number; right: number; width: number; height: number};
const overlap = (a: Rect, b: Rect) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

async function sample(page: Page) {
  return page.evaluate(({PARTS, HEADER_CHROME}) => {
    const r = (el: Element | null): Rect | null => { if (!el) return null; const b = el.getBoundingClientRect(); return {top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height}; };
    const vw = window.innerWidth, vh = window.innerHeight;
    const parts: Record<string, {rect: Rect | null; inFrame: boolean; hit6: string}> = {};
    for (const sel of PARTS) {
      const el = document.querySelector(`.app-prototype-answer ${sel}`);
      const rect = r(el);
      let hit6 = '';
      if (el && rect) for (const x of [0.1, 0.5, 0.9]) for (const y of [0.2, 0.8]) {
        const h = document.elementFromPoint(rect.left + rect.width * x, rect.top + rect.height * y);
        hit6 += h && el.contains(h) ? '1' : '0';
      }
      parts[sel] = {rect, inFrame: !!rect && rect.top >= 0 && rect.bottom <= vh && rect.left >= 0 && rect.right <= vw, hit6};
    }
    const dock = r(document.querySelector('.app-prototype-dock')), header = r(document.querySelector('.app-top')), stage = r(document.querySelector('.app-stage'));
    const chrome = [...document.querySelectorAll(HEADER_CHROME)].map(el => ({name: el.className?.toString().slice(0, 40), rect: r(el)!}));
    const canvas = document.querySelector('.app-chart canvas');
    const centreHit = stage && canvas ? document.elementFromPoint((stage.left + stage.right) / 2, Math.max(1, Math.min(vh - 1, (stage.top + stage.bottom) / 2))) : null;
    const details = document.querySelector('.app-prototype-answer button');
    const dockScroll = document.querySelector('.app-prototype-dock') as HTMLElement | null;
    return {vw, vh, root: parseFloat(getComputedStyle(document.documentElement).fontSize), parts, dock, header, stage, chrome,
      mode: dock && header ? (dock.top >= header.bottom - 1 && stage && dock.bottom <= stage.top + 1 ? 'flow' : 'overlay') : 'none',
      dockInnerScroll: dockScroll ? dockScroll.scrollHeight - dockScroll.clientHeight : null,
      mapCentreOnCanvas: !!(centreHit && canvas && (centreHit === canvas || canvas.contains(centreHit) || centreHit.closest('.app-chart') === canvas.closest('.app-chart'))),
      detailsRect: r(details), pageScrollable: document.scrollingElement!.scrollHeight > vh || (document.querySelector('.app-mobile') as HTMLElement).scrollHeight > vh,
      horizontalOverflow: document.documentElement.scrollWidth > vw,
      // v3: control rects + the scale's own inline width (MapLibre writes style.width from maxWidth); a CSS clamp would make the
      // rendered box narrower than the width MapLibre computed the distance label for = a scale that lies.
      ctrls: [...document.querySelectorAll('.app-chart .maplibregl-ctrl')].map(el => ({name: el.className?.toString().slice(0, 40), rect: r(el)!})),
      scale: (() => { const el = document.querySelector('.app-chart .maplibregl-ctrl-scale') as HTMLElement | null;
        return el ? {inline: parseFloat(el.style.width), rendered: el.getBoundingClientRect().width, text: el.textContent ?? ''} : null; })()};
  }, {PARTS, HEADER_CHROME});
}

const CELLS = [
  {w: 320, h: 640}, {w: 360, h: 740}, {w: 390, h: 844}, {w: 844, h: 390},
];
const TEXTS = ['100%', '200%'];
const REGIONS = [{id: 'morro-bay', q: ''}, {id: 'humboldt-bay-cape-mendocino', q: '&profile=shore&presentation=chart&view=40.70900,-124.34500,11.8'}];

for (const region of REGIONS) for (const cell of CELLS) for (const text of TEXTS) {
  const label = `${cell.w}x${cell.h}@${text}/${region.id}`;
  test(`UX prototype: F49 cell ${label}`, async ({page, isMobile}, info) => {
    test.skip(!isMobile, 'phone projects only');
    await prepareFeeds(page, region.id);
    await page.emulateMedia({reducedMotion: 'reduce'});
    await page.setViewportSize({width: cell.w, height: cell.h});
    await page.goto(`/map?region=${region.id}${region.q}`);
    await page.evaluate(size => { document.documentElement.style.fontSize = size; }, text);
    const answer = page.locator('.app-prototype-answer');
    await expect(answer.locator('.app-verdict-word')).not.toBeEmpty();
    await expect(answer.locator('.app-prototype-warning')).not.toBeEmpty();
    await page.waitForTimeout(300);
    const s = await sample(page);
    const chromeOnParts = s.chrome.filter(c => c.rect && Object.values(s.parts).some(p => p.rect && overlap(c.rect, p.rect!) > 4)).map(c => c.name);
    const row = {label, project: info.project.name, text, ...s, chromeOnParts,
      C1_verdict_in_frame: Object.values(s.parts).every(p => p.inFrame && p.hit6 === '111111'),
      C2_no_header_overlap: chromeOnParts.length === 0 && (!s.dock || !s.header || s.dock.top >= s.header.bottom - 1),
      C3_no_inner_scroller: (s.dockInnerScroll ?? 0) <= 1,
      C4_map_reachable: s.mode === 'overlay' ? s.mapCentreOnCanvas : (s.stage !== null && s.stage.height >= 6 * s.root - 1) || s.pageScrollable,
      C5_header_budget: s.mode === 'flow' || (s.header !== null && s.header.height <= 0.4 * s.vh),
      C7_no_horizontal_overflow: !s.horizontalOverflow,
      // v3 C6: in overlay no map control intersects the WHOLE dock (PARTS omit the reason line, which is what the scale covered).
      C6_controls_clear_card: s.mode !== 'overlay' || !s.dock || s.ctrls.every(c => !c.rect || overlap(c.rect, s.dock!) === 0),
      // v3 C6b: the scale is shown at the width MapLibre measured its distance for (no CSS clamp), with a non-empty label.
      C6b_scale_honest: !s.scale || (s.scale.text.trim() !== '' && Math.abs(s.scale.rendered - s.scale.inline) <= 1.5)};
    writeFileSync(`${OUT}/${info.project.name}-${label.replace(/[^a-z0-9]+/gi, '_')}.json`, JSON.stringify(row, null, 2));
    await info.attach('f49-cell', {body: JSON.stringify(row), contentType: 'application/json'});
    // Details must be reachable by a trial click (scrolls into view if the page scrolls; must not be under chrome).
    await answer.getByRole('button', {name: 'Details', exact: true}).click({trial: true});
    for (const k of ['C1_verdict_in_frame', 'C2_no_header_overlap', 'C3_no_inner_scroller', 'C4_map_reachable', 'C5_header_budget', 'C7_no_horizontal_overflow', 'C6_controls_clear_card', 'C6b_scale_honest'] as const)
      expect(row[k], `${label} ${k} chromeOnParts=${chromeOnParts.join('|')} mode=${s.mode}`).toBe(true);
  });
}
