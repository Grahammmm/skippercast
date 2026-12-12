// Layer rail, legend, ?layers= and profile defaults (FE-20, docs/plans/front-end/dev-plan.md;
// design § 6, § 8, § 9): the store's rail list and Currents choice from links, storage and profile
// switches (#482), and the rail and legend rendered to strings on the Chart and in Terrain 2D/3D,
// with the base choice. LayerRail.tsx and Legend.tsx are bundled with esbuild; MapLibre and the
// terrain renderer stay out (dynamic imports that rendering never reaches). Layer states are set
// on the modules' signals with synthetic values; nothing is fetched.
import assert from 'node:assert/strict';
import test from 'node:test';
import util from 'node:util';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {rendererPlugins} from './helpers/esbuild-url.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const ORIGIN = 'https://s.test/map';
const memory = () => { const m = new Map(); return {getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), map: m}; };

let bundle;
async function load() {
  if (bundle) return bundle;
  const out = join(await mkdtemp(join(tmpdir(), 'rail-')), 'rail.mjs');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `
      export {LayerRail, baseNote, baseOptions, shownBase} from './web/app/LayerRail.tsx';
      export {Legend} from './web/app/Legend.tsx';
      export {mpaState} from './web/map/mpa.ts';
      export {RAIL_ENTRIES} from './web/app/rail.ts';
      export {CHART_ONLY, depthLinesOn, drawsIn, menuList, spotsOn, withDepthLines, withSpots} from './web/map/layers.ts';
      export {seafloorAbsent, seafloorHeldFor, seafloorState} from './web/map/seafloor.ts';
      export {publishedChartFiles} from './web/chart-files.ts';
      export {contourState} from './web/map/depth-contours.ts';
      export {currentsState, currentsStatus} from './web/map/currents.ts';
      export {waterTempState} from './web/map/sst.ts';
      export {swellState} from './web/map/swell.ts';
      export {cloudStamp} from './web/map/clouds.ts';
      export {groundsState} from './web/map/charter-grounds.ts';
      export {aisOn, aisState} from './web/map/commercial-ais.ts';
      export {currentStatus, terrainCoarsened, terrainOptions, terrainShading, TERRAIN_DEFAULTS} from './web/map/stage.ts';
      export * as state from './web/state.ts';
      export {PROFILE_TABLE, RAIL_IDS} from './web/profile.ts';
      export {render} from 'preact-render-to-string';
      export {h} from 'preact';`},
    bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact',
    plugins: rendererPlugins,
  });
  bundle = await import(pathToFileURL(out).href);
  return bundle;
}

/** The rail's toggles by label: pressed, disabled (SC2222-06: aria-disabled, never native) and the note under the name. */
const railItems = html => Object.fromEntries([...html.matchAll(
  /<li class="ui-rail-item" data-on="(true|false)"><button([^>]*)>.*?<span class="ui-rail-label">([^<]+)<\/span>(?:<span(?: id="([^"]+)")? class="ui-rail-note ui-mono">([^<]*)<\/span>)?/gs,
)].map(m => {
  m[3] = m[3].replace(/&amp;/g, '&');
  assert.doesNotMatch(m[2], /\sdisabled(?:[\s>=]|$)/, `${m[3]}: no native disabled, so the toggle stays in the tab order`);
  return [m[3], {on: m[1] === 'true', disabled: /\saria-disabled="true"/.test(m[2]), describedBy: m[2].match(/aria-describedby="([^"]+)"/)?.[1], noteId: m[4], note: m[5] ?? ''}];
}));
const pressed = items => Object.keys(items).filter(label => items[label].on);
/** MB-13 (D5): the menu rows that are on at open and are not Conditions; `cond` is what a test of the Conditions and Seafloor rows means by "pressed". */
const MENU_ON = ['Depth shading', 'Depth lines', 'Spots & charter activity'];
const cond = items => pressed(items).filter(label => !MENU_ON.includes(label));
/** The colour keys the legend shows, in order. */
const swatches = html => [...html.matchAll(/class="app-swatch" data-layer="([a-z-]+)"/g)].map(m => m[1]);
const reasons = html => Object.fromEntries([...html.matchAll(/data-reason="([a-z-]+)">([^<]*)</g)].map(m => [m[1], m[2]]));
/** The base select and its note. */
const baseChoice = html => html.match(/<div class="app-rail-base">.*$/s)[0];

test('?layers=seafloor,currents restores both; Fish ?layer=temperature opens Water temp (Accept 1)', async () => {
  const m = await load(), s = m.state;
  s.configureStore({v2: true, storage: memory()});
  s.syncFromURL(`${ORIGIN}?region=morro-bay&layers=seafloor,currents`);
  assert.deepEqual(s.layers.value, ['seafloor', 'currents']);
  assert.equal(s.current.value, 'wcofs', 'no ?current=: a rail list with Currents draws the WCOFS forecast (#482)');
  assert.deepEqual(cond(railItems(m.render(m.h(m.LayerRail)))), ['Seafloor type', 'Currents']);
  const legend = m.render(m.h(m.Legend));
  assert.match(legend, /class="app-legend-seafloor"/);
  assert.match(legend, /class="app-legend-currents"/);
  // An explicit choice wins: off stays off, and a named source draws whatever the list says.
  s.syncFromURL(`${ORIGIN}?region=morro-bay&layers=seafloor,currents&current=off`);
  assert.equal(s.current.value, 'off');
  assert.deepEqual(cond(railItems(m.render(m.h(m.LayerRail)))), ['Seafloor type']);
  s.syncFromURL(`${ORIGIN}?region=morro-bay&layers=seafloor&current=hfr-6`);
  assert.equal(s.current.value, 'hfr-6');
  s.syncFromURL(`${ORIGIN}?region=morro-bay&layers=seafloor`);
  assert.equal(s.current.value, 'off', 'a list without Currents draws none');
  // A Fish link is translated before the store reads it (web/fish-links.ts).
  s.syncFromURL(`${ORIGIN}?place=morro&layer=temperature`);
  assert.equal(s.region.value, 'morro-bay');
  assert.deepEqual(s.layers.value, ['water-temp']);
  assert.deepEqual(cond(railItems(m.render(m.h(m.LayerRail)))), ['Water temp']);
  s.syncFromURL(`${ORIGIN}?place=morro&layer=currents`);
  assert.equal(s.current.value, 'wcofs', 'Fish\'s currents layer opens with Currents drawn');
  // v1 keeps its rule (#402): no ?current= is off.
  s.configureStore({v2: false, storage: null});
  s.syncFromURL(`${ORIGIN}?region=morro-bay&layers=seafloor,currents`);
  assert.equal(s.current.value, 'off');
});

test('switching profile with no ?layers= applies that profile\'s layers, its defaults until chosen (Accept 2)', async () => {
  const m = await load(), s = m.state, store = memory();
  s.configureStore({v2: true, storage: store});
  let href = `${ORIGIN}?region=morro-bay&profile=boat`;
  const go = patch => { href = s.withParams(href, patch); s.syncFromURL(href); return new URL(href).searchParams; };
  go({});
  assert.deepEqual(s.layers.value, m.PROFILE_TABLE.boat.defaultLayers);
  assert.equal(s.current.value, 'off', 'D5: no profile opens with Currents or any other condition');
  // The rail writes ?layers= and its Currents source; an unchosen profile uses its defaults.
  go({layers: 'seafloor,currents,clouds', current: 'hfr-6', target: 'vermilion'});
  let params = go(s.profilePatch('shore'));
  assert.deepEqual(['layers', 'current', 'target'].filter(key => params.has(key)), []);
  assert.equal(params.get('profile'), 'shore');
  assert.deepEqual(s.layers.value, m.PROFILE_TABLE.shore.defaultLayers);
  assert.equal(s.current.value, 'off');
  assert.deepEqual(pressed(railItems(m.render(m.h(m.LayerRail)))), MENU_ON, 'the shore profile opens like every other: depth, lines and spots only');
  // Each profile keeps its own last list and Currents source; an unchosen one gets its defaults.
  go({layers: 'swell'});
  go(s.profilePatch('boat'));
  assert.deepEqual(s.layers.value, ['seafloor', 'currents', 'clouds']);
  assert.equal(s.current.value, 'hfr-6', 'the profile restores its chosen Currents source with its list');
  go(s.profilePatch('shore'));
  assert.deepEqual(s.layers.value, ['swell']);
  go(s.profilePatch('spear'));
  assert.deepEqual(s.layers.value, m.PROFILE_TABLE.spear.defaultLayers);
  assert.equal(s.current.value, 'off');
  s.configureStore({storage: null});
});

test('undrawable current grids expose the rejection reason in the rail and legend; a supported frame keeps its source and time', async t => {
  const m = await load(), s = m.state, previous = m.currentsState.value;
  t.after(() => { m.currentsState.value = previous; });
  s.configureStore({v2: true, storage: null});
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=chart&layers=currents&current=wcofs`);
  const now = new Date('2026-10-07T12:00:00Z');
  const grid = (width, height, step) => Array.from({length: width * height}, (_, i) => ({
    lon: -121 + (i % width) * step, lat: 35 + Math.floor(i / width) * step,
    uMs: 1, vMs: 0, speedKnots: 1.943844492, towardDeg: 90,
  }));
  const field = cells => ({id: 'wcofs', kind: 'forecast', label: 'Synthetic original WCOFS', surfaceOnly: true,
    fetchedAt: now.toISOString(), issuedAt: '2026-10-07T09:00:00Z', nativeResolutionKm: 4, sampleStride: 1,
    frames: [{validAt: now.toISOString(), cells}]});
  const ragged = grid(3, 3, .01);
  ragged[4] = {...ragged[4], lon: ragged[4].lon + .003};
  for (const [name, cells] of [['coarse', grid(3, 3, .2)], ['ragged', ragged], ['over 10000 cells', grid(101, 100, .01)]]) {
    const state = m.currentsStatus('wcofs', 'ready', {currents: [field(cells)]}, now, now, 'UTC');
    assert.equal(state.drawn, null, name);
    assert.match(state.note, /^grid cannot be drawn/, name);
    assert.match(state.reason, /NOAA WCOFS forecast frame valid Wed 12 pm.*without bridging gaps.*no other source is shown/, name);
    m.currentsState.value = state;
    assert.equal(railItems(m.render(m.h(m.LayerRail))).Currents.note, state.reason, `${name}: visible rail reason`);
    const legend = m.render(m.h(m.Legend));
    assert.equal(reasons(legend).currents, state.reason, `${name}: visible legend reason`);
    assert.deepEqual(swatches(legend), [], `${name}: no drawn-current key`);
  }
  const valid = field(grid(3, 3, .01));
  const state = m.currentsStatus('wcofs', 'ready', {currents: [valid]}, now, now, 'UTC');
  assert.equal(state.drawn.field, valid, 'exact chosen source retained');
  assert.equal(state.drawn.frame, valid.frames[0], 'exact chosen frame retained');
  assert.ok(state.drawn.surface.quads.length > 0, 'supported grid can draw');
  assert.equal(state.reason, '');
  assert.equal(state.note, 'forecast Wed 12 pm');
  m.currentsState.value = state;
  assert.equal(railItems(m.render(m.h(m.LayerRail))).Currents.note, state.note);
  assert.deepEqual(swatches(m.render(m.h(m.Legend))), ['currents', 'currents-fast']);
});

test('the legend shows a colour key only while its layer draws, and says why otherwise (Accept 3)', async t => {
  const m = await load(), s = m.state;
  t.after(() => {
    for (const [signal, value] of reset) signal.value = value;
  });
  const reset = [m.mpaState, m.seafloorState, m.currentsState, m.waterTempState, m.swellState, m.cloudStamp, m.currentStatus, m.groundsState, m.aisOn, m.aisState].map(signal => [signal, signal.value]);
  s.configureStore({v2: true, storage: null});
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=chart&layers=seafloor,currents,water-temp,swell,fleet,clouds`);
  m.swellState.value = {...m.swellState.value, drawn: null, reason: 'Swell unavailable: no forecast grid for this region.'};
  m.currentsState.value = {...m.currentsState.value, drawn: null, note: 'loading', reason: 'Loading the surface-current packet.'};
  m.waterTempState.value = {...m.waterTempState.value, drawn: null, reason: 'Water temp unavailable: no analysis for this region.'};
  let html = m.render(m.h(m.Legend));
  assert.deepEqual(swatches(html), [], 'nothing draws, including boundaries that have not loaded');
  assert.equal(reasons(html)['charter-grounds'], 'Loading charter grounds.', 'FE-21: the grounds say why they do not draw');
  assert.equal(reasons(html).currents, 'Loading the surface-current packet.');
  assert.match(reasons(html)['water-temp'], /^Water temp unavailable/);
  assert.match(reasons(html).swell, /^Swell unavailable/);
  // Each key appears once its layer draws (synthetic states).
  m.mpaState.value = {status: 'complete', note: '', detail: '', checked: '2026-09-21', count: 8};
  m.seafloorState.value = {status: 'ready', note: '', view: 'terrain', fit: null, surveys: [], credits: [], drawn: 3};
  m.currentsState.value = {...m.currentsState.value, drawn: {}, note: 'forecast Wed 5 am', reason: ''};
  m.waterTempState.value = {...m.waterTempState.value, drawn: {range: [57, 65], product: 'Synthetic analysis', stamp: 'Oct 8'}, reason: ''};
  m.swellState.value = {...m.swellState.value, drawn: {key: 'k', validAt: 0, issuedAt: 0, step: [0.25, 0.25], height: [3, 5], period: [11, 13], from: 290, stamp: 'run Oct 8'}, reason: ''};
  m.cloudStamp.value = {at: '2026-10-08T20:00:00Z', label: 'observed 1:00 pm · 5 min ago', canLoop: false};
  m.groundsState.value = {drawn: 2, note: '', audit: '2026-09-21'};
  m.aisOn.value = true;
  m.aisState.value = {offered: true, drawn: 3, note: '3 historical grid cells · Jul & Sep 2024 · depth unknown'};
  html = m.render(m.h(m.Legend));
  assert.deepEqual(swatches(html), ['seafloor', 'currents', 'currents-fast', 'water-temp', 'swell', 'swell', 'charter-grounds', 'commercial-ais', 'clouds', 'mpas'], 'the swell row\'s key and its scale');
  assert.equal(reasons(html)['charter-grounds'], undefined, 'FE-21: drawn grounds give no reason');
  assert.equal(reasons(html)['commercial-ais'], '3 historical grid cells · Jul &amp; Sep 2024 · depth unknown', 'v1\'s status line (HTML-escaped)');
  // The Charter fleet entry offers v1's commercial AIS layer as an option where the region has it, off by default.
  // MB-13: a rail checkbox carries a 24 px minimum target (WCAG 2.5.8; e2e/wcag-views.spec.ts fails the page without it).
  assert.match(m.render(m.h(m.LayerRail)), /<label class="app-rail-option"><input type="checkbox" style="min-width:24px;min-height:24px;" checked\/?>Commercial AIS 2024<\/label>/);
  m.aisState.value = {offered: false, drawn: 0, note: ''};
  assert.doesNotMatch(m.render(m.h(m.LayerRail)), /app-rail-option/);
  // In 3D the Chart's layers draw nothing: chart-only rows say so, Currents gives the renderer's status, and
  // the layers the terrain drapes (FE-82: charter grounds, protected areas) keep their keys.
  m.currentStatus.value = 'Surface currents: NOAA WCOFS forecast.';
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=3d&layers=seafloor,currents,water-temp,swell,fleet,clouds`);
  html = m.render(m.h(m.Legend));
  assert.deepEqual(swatches(html), ['seafloor', 'charter-grounds', 'mpas'], 'FE-80: the Seafloor row keys the terrain\'s depth ramp');
  const why = reasons(html);
  for (const id of ['water-temp', 'swell', 'clouds']) assert.equal(why[id], m.CHART_ONLY, id);
  assert.equal(why.seafloor, `Screened candidates: ${m.CHART_ONLY}`, 'the screened candidates still draw on the Chart only');
  assert.equal(why.fleet, undefined, 'the charter grounds drape on the terrain');
  assert.equal(why.currents, 'Surface currents: NOAA WCOFS forecast.');
  assert.match(html, /app-legend-mpa/, 'the protected areas drape on the terrain');
  // Commercial AIS has no drape: its option says so in the terrain and shows no key.
  m.aisState.value = {offered: true, drawn: 3, note: '3 historical grid cells · Jul & Sep 2024 · depth unknown'};
  html = m.render(m.h(m.Legend));
  assert.equal(reasons(html)['commercial-ais'], m.CHART_ONLY);
  assert.deepEqual(swatches(html), ['seafloor', 'charter-grounds', 'mpas']);
  m.aisState.value = {offered: false, drawn: 0, note: ''};
});

test('in Terrain, chart-only entries and the base read "Chart only" and cannot be switched (Accept 4)', async () => {
  const m = await load(), s = m.state;
  for (const id of m.RAIL_IDS) assert.equal(m.drawsIn(id, 'chart'), true, `${id} draws on the Chart`);
  assert.deepEqual(m.RAIL_IDS.filter(id => m.drawsIn(id, '3d')).sort(), ['currents', 'fleet', 'seafloor'],
    'Currents (setCurrentLayer), the charter grounds (FE-82 setOverlay) and the terrain itself (FE-80, the Seafloor entry\'s options) draw in the terrain');
  assert.deepEqual([m.drawsIn('base', 'chart'), m.drawsIn('base', '2d')], [true, false]);
  s.configureStore({v2: true, storage: null});
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=3d&layers=seafloor,water-temp`);
  let html = m.render(m.h(m.LayerRail)), items = railItems(html);
  for (const label of ['Water temp', 'Swell + wind', 'Clouds']) {
    assert.deepEqual([items[label].disabled, items[label].note], [true, m.CHART_ONLY], label);
  }
  assert.deepEqual([items['Seafloor type'].disabled, items['Seafloor type'].note], [false, ''], 'FE-80: Seafloor holds the terrain\'s options');
  assert.deepEqual([items['Depth lines'].disabled, items['Depth lines'].note], [true, m.CHART_ONLY], 'MB-13: the depth lines are a Chart layer');
  assert.deepEqual(cond(items), ['Seafloor type', '3D view', 'Water temp'], 'the choice is kept for the Chart; the 3D view row shows the 3D terrain');
  assert.equal(items.Currents.disabled, false);
  assert.deepEqual([items['Spots & charter activity'].disabled, items['Spots & charter activity'].note], [false, ''], 'FE-82: no "Chart only" on an entry the terrain drapes');
  assert.match(baseChoice(html), /<select disabled aria-describedby="app-rail-base-note">.*<span id="app-rail-base-note" class="ui-rail-note ui-mono">Chart only<\/span>/s);
  // On the Chart, and wherever the stage falls back to it, every entry can be switched.
  for (const href of [`${ORIGIN}?region=morro-bay&presentation=chart`, `${ORIGIN}?region=santa-cruz-monterey-bay&presentation=3d`]) {
    s.syncFromURL(href);
    html = m.render(m.h(m.LayerRail));
    const all = railItems(html);
    assert.deepEqual(Object.keys(all).filter(label => all[label].disabled && label !== '3D view'), [], href);
    if (href.includes('santa-cruz')) assert.deepEqual([all['3D view'].disabled, all['3D view'].on], [true, false], 'MB-13: no reviewed terrain, so the 3D view row says why and cannot be pressed');
    assert.doesNotMatch(html, /Chart only|<select disabled/, href);
  }
});

test('SC2222-06: a "Chart only" toggle stays focusable, names its note and ignores presses; on the Chart it toggles', async t => {
  const m = await load(), s = m.state, saved = [globalThis.location, globalThis.history], chartOnly = ['Water temp', 'Swell + wind', 'Clouds'];
  t.after(() => { [globalThis.location, globalThis.history] = saved; });
  s.configureStore({v2: true, storage: null});
  globalThis.history = {state: null, replaceState(_s, _t, url) { location.href = url; }};
  const go = shown => { globalThis.location = {href: `${ORIGIN}?region=morro-bay&presentation=${shown}&layers=seafloor,water-temp&current=wcofs`}; s.syncFromURL(location.href); return railItems(m.render(m.h(m.LayerRail))); };
  /** Press an entry (click, Enter and Space all fire a <button>'s onClick); `spy` replaces its onToggle when given. */
  const press = (label, spy) => {
    const item = m.LayerRail().props.children.find(v => v.props.label === label);
    item.type(spy ? {...item.props, onToggle: spy} : item.props).props.children[0].props.onClick();
  };
  for (const shown of ['3d', '2d']) {
    const items = go(shown);
    for (const label of chartOnly) assert.deepEqual([items[label].disabled, items[label].note, items[label].describedBy], [true, m.CHART_ONLY, items[label].noteId ?? 'no note id'], `${shown} ${label}`);
    for (const label of ['Seafloor type', 'Currents', 'Spots & charter activity']) assert.equal(items[label].describedBy, undefined, `${shown} ${label}`);
    for (const label of chartOnly) press(label, () => assert.fail(`${shown} ${label}: onToggle called`));
    for (const label of chartOnly) press(label);
    assert.deepEqual([s.layers.value, s.current.value], [['seafloor', 'water-temp'], 'wcofs'], `${shown}: presses change nothing`);
  }
  const Item = m.LayerRail().props.children[0].type;
  assert.doesNotMatch(m.render(m.h(Item, {id: 'x', label: 'X', icon: 'current', on: false, onToggle() {}, disabled: true})), /aria-describedby|\sdisabled/, 'no note, nothing named');
  const items = go('chart');
  for (const label of chartOnly) assert.deepEqual([items[label].disabled, items[label].describedBy, items[label].noteId], [false, undefined, undefined], label);
  for (const label of ['Water temp', 'Swell + wind', 'Currents']) press(label);
  assert.deepEqual([s.layers.value, s.current.value], [['seafloor', 'currents'], 'wcofs'], 'on the Chart a press toggles; Swell + wind then Currents leaves one flow (MB-13)');
});

test('the base choice: Night and Chart detail everywhere, Aerial where offered, the drawn base selected', async () => {
  const m = await load(), s = m.state;
  const offer = {source: 'usgs-naip', first: '2022-05-13', last: '2022-05-29', checkedAt: '2026-10-07', note: 'Synthetic.'};
  assert.deepEqual(m.baseOptions(null).map(o => o.label), ['Night', 'Chart detail']);
  assert.deepEqual(m.baseOptions(offer).map(o => o.value), ['night', 'chart', 'aerial']);
  assert.deepEqual([m.shownBase('aerial', null), m.shownBase('aerial', offer), m.shownBase('chart', null)], ['night', 'aerial', 'chart']);
  assert.deepEqual([m.baseNote('night', null, true), m.baseNote('chart', null, true), m.baseNote('aerial', offer, true), m.baseNote('night', null, false)],
    ['', 'from zoom 10', 'flown 13–29 May 2022', m.CHART_ONLY]);
  s.configureStore({v2: true, storage: null});
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=chart&base=chart`);
  const html = baseChoice(m.render(m.h(m.LayerRail)));
  assert.match(html, /<label class="app-rail-source">Base<select aria-describedby="app-rail-base-note"><option value="night">Night<\/option><option selected value="chart">Chart detail<\/option><\/select><\/label>/);
  assert.match(html, /<summary class="ui-popover-summary ui-eyebrow" aria-label="Base basis">/);
  // #620: the grade filter shares the row, its meaning read with it and kept out of its label.
  assert.match(html, /<label class="app-rail-source app-rail-grade">Grade<select aria-describedby="app-rail-grade-meaning"><option selected value="all">All<\/option><option value="ab">A and B<\/option><option value="a">A only<\/option><\/select><\/label><span id="app-rail-grade-meaning" class="app-visually-hidden">Terrain grade ranks search priority from surveys, not catch\./);
  assert.match(html, /Chart detail: NOAA electronic navigational chart display service, drawn from zoom 10; for planning, never for navigation\./);
  assert.match(html, /class="ui-rail-note ui-mono">from zoom 10</);
});

test('FE-80: in 2D and 3D the Seafloor entry holds the terrain\'s options with labelled controls; the Chart shows none', async () => {
  const m = await load(), s = m.state;
  s.configureStore({v2: true, storage: null});
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=2d&layers=seafloor`);
  m.terrainOptions.value = m.TERRAIN_DEFAULTS;
  let html = m.render(m.h(m.LayerRail));
  const terrain = html.match(/<details class="app-rail-options app-rail-terrain"><summary class="app-rail-option">Terrain options<\/summary>.*?<\/details>/s)[0];
  assert.match(terrain, /<label for="terrain-relief">Seabed relief <b class="ui-mono">×2<\/b><\/label><input id="terrain-relief" type="range" min="1" max="12" step="1" value="2" aria-valuetext="×2"/);
  assert.match(terrain, /<label for="terrain-water">Water opacity <b class="ui-mono">50%<\/b>/);
  assert.match(terrain, /Illustrative \+0\.8 m water surface\. Not a live tide\./, 'the native note, verbatim');
  const boxes = [...terrain.matchAll(/<label class="app-rail-option"><input type="checkbox"([^>]*)\/?>([^<]+)<\/label>/g)].map(x => [x[2], /checked/.test(x[1]), /disabled/.test(x[1])]);
  assert.deepEqual(boxes, [['Water &amp; channels', true, false], ['Depth contours · adapt to view', true, false], ['Fixed depth colours', false, false], ['Source coverage', false, false], ['Reefs &amp; species pins', true, false]]);
  assert.match(terrain, /<label for="terrain-sun">Sun direction <b class="ui-mono">305°<\/b><\/label><input id="terrain-sun" type="range" min="0" max="360" step="5" value="305"/);
  assert.match(terrain, /<label for="terrain-photo">Land <b class="ui-mono">Photo<\/b><\/label><input id="terrain-photo" type="range" min="0" max="1" step="0.05" value="1"/);
  assert.doesNotMatch(terrain, /contours \d+ ft/, 'no readout before the renderer reports one');
  m.terrainShading.value = {readout: 'Ramp 61–142 ft in view · contours 10 ft, index 50 ft', rampMinM: 18.6, rampMaxM: 43.3, contourMinorM: 3.048, contourIndexM: 15.24, fixedRamp: false, relief: 5};
  assert.match(m.render(m.h(m.LayerRail)), /<p class="app-rail-hint" role="status">Ramp 61–142 ft in view · contours 10 ft, index 50 ft<\/p>/, 'the renderer\'s readout, verbatim');
  m.terrainShading.value = null;
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=3d&layers=currents`);
  html = m.render(m.h(m.LayerRail));
  assert.match(html, /<input type="checkbox" style="min-width:24px;min-height:24px;" disabled\/?>Reefs &amp; species pins/, 'with Seafloor off the reefs and pins are off and fixed');
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=chart&layers=seafloor`);
  assert.doesNotMatch(m.render(m.h(m.LayerRail)), /app-rail-terrain/);
});

// SC0452-04: a fill the terrain draped with fewer samples says so in the Legend, on the terrain only.
const DRAPE_NOTE = 'This fill was draped with fewer terrain samples. On steep relief it can sit above or below the surface. Its outline positions are unchanged.';
const drapeNotes = html => [...html.matchAll(/<p class="app-legend-note" data-drape="([a-z-]+)">([^<]*)<\/p>/g)].map(m => [m[1], m[2]]);

test('SC0452-04: a coarsened protected-area fill shows one note in 2D and 3D, never on the Chart, and none when uncapped', async t => {
  const m = await load(), s = m.state;
  t.after(() => { m.terrainCoarsened.value = []; });
  s.configureStore({v2: true, storage: null});
  for (const presentation of ['2d', '3d']) {
    s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=${presentation}&layers=none`);
    m.terrainCoarsened.value = [];
    assert.deepEqual(drapeNotes(m.render(m.h(m.Legend))), [], `${presentation}: uncapped shows none`);
    m.terrainCoarsened.value = ['mpas'];
    const html = m.render(m.h(m.Legend));
    assert.deepEqual(drapeNotes(html), [['mpas', DRAPE_NOTE]], `${presentation}: exactly one note, with no MPA rail entry`);
    assert.match(html, /<a class="app-mpa-rules" href="[^"]+"[^>]*>Official rules and boundaries \(CDFW\)<\/a>/, `${presentation}: the CDFW rules link stays`);
    assert.doesNotMatch(DRAPE_NOTE, /legal|official|accurate|safe|clear/i, 'the note makes no claim about the drawn boundary');
    m.terrainCoarsened.value = ['marks'];
    assert.deepEqual(drapeNotes(m.render(m.h(m.Legend))), [], `${presentation}: a layer without a note row shows none`);
  }
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=chart`);
  m.terrainCoarsened.value = ['mpas', 'charter-grounds'];
  assert.deepEqual(drapeNotes(m.render(m.h(m.Legend))), [], 'the Chart never draws that fill, though the flag is retained');
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=3d&layers=none`);
  assert.deepEqual(drapeNotes(m.render(m.h(m.Legend))), [['mpas', DRAPE_NOTE]], 'back on the terrain the retained flag speaks again (no charter fleet, so no fleet note)');
});

test('SC0452-04: a coarsened charter-grounds fill shows one note in the Charter fleet row, in 2D and 3D only', async t => {
  const m = await load(), s = m.state;
  t.after(() => { m.terrainCoarsened.value = []; m.groundsState.value = grounds; });
  const grounds = m.groundsState.value;
  s.configureStore({v2: true, storage: null});
  m.groundsState.value = {drawn: 2, note: '', audit: '2026-09-21'};
  for (const presentation of ['2d', '3d']) {
    s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=${presentation}&layers=fleet`);
    m.terrainCoarsened.value = [];
    assert.deepEqual(drapeNotes(m.render(m.h(m.Legend))), [], `${presentation}: nominal grounds show none`);
    m.terrainCoarsened.value = ['charter-grounds'];
    const html = m.render(m.h(m.Legend));
    assert.deepEqual(drapeNotes(html), [['charter-grounds', DRAPE_NOTE]], `${presentation}: one fleet note`);
    assert.match(html.match(/<li class="app-legend-fleet">.*?<\/li>/s)[0], /data-drape="charter-grounds"/, `${presentation}: inside the fleet row`);
    m.terrainCoarsened.value = ['mpas', 'charter-grounds'];
    assert.deepEqual(drapeNotes(m.render(m.h(m.Legend))).map(n => n[0]), ['charter-grounds', 'mpas'], `${presentation}: each fill keeps its own note`);
  }
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=chart&layers=fleet`);
  assert.deepEqual(drapeNotes(m.render(m.h(m.Legend))), [], 'the Chart shows none');
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=3d&layers=none`);
  m.terrainCoarsened.value = ['charter-grounds'];
  assert.deepEqual(drapeNotes(m.render(m.h(m.Legend))), [], 'fleet off: no fleet row, so no note');
});

test('MB-13 (D5): every profile opens with depth shading, depth lines and spots only, under the title "Map layers" with the Map theme row', async () => {
  const m = await load(), s = m.state;
  s.configureStore({v2: true, storage: memory()});
  for (const profile of ['boat', 'shore', 'spear', 'kayak']) {
    s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=chart&profile=${profile}`);
    const html = m.render(m.h(m.LayerRail)), items = railItems(html);
    assert.deepEqual(pressed(items), MENU_ON, profile);
    assert.deepEqual(Object.keys(items).slice(0, 5), ['Depth shading', 'Depth lines', 'Seafloor type', '3D view', 'Spots & charter activity'], 'the menu\'s row order');
    assert.equal(s.current.value, 'off', `${profile}: no flow at open`);
    assert.match(html, /<h2 class="ui-eyebrow app-rail-title">Map layers<\/h2>/);
    assert.match(html, /role="group" class="app-rail-theme"[^>]*><h2[^>]*>Map theme<\/h2>.*?Auto.*?Light.*?Dark/s, `${profile}: the theme row reuses ThemeChoice`);
    assert.equal(items['Depth shading'].disabled, false);
  }
});

test('MB-13: one field and one flow at a time; a second replaces the first; the lines and spots markers survive other toggles', async () => {
  const m = await load();
  assert.deepEqual(m.menuList(['water-temp'], 'chlorophyll', true), ['chlorophyll'], 'a second field replaces the first');
  assert.deepEqual(m.menuList(['chlorophyll'], 'water-temp', true), ['water-temp']);
  assert.deepEqual(m.menuList(['swell', 'water-temp'], 'currents', true), ['currents', 'water-temp'], 'a flow replaces the other flow, the field stays');
  assert.deepEqual(m.menuList(['currents', 'chlorophyll'], 'swell', true), ['chlorophyll', 'swell']);
  assert.deepEqual(m.menuList(['water-temp'], 'water-temp', false), []);
  assert.deepEqual(m.menuList(['seafloor', 'fleet'], 'clouds', true), ['seafloor', 'fleet', 'clouds'], 'other entries are independent');
  const off = m.withDepthLines(['fleet'], false);
  assert.deepEqual([off, m.depthLinesOn(off), m.depthLinesOn(['seafloor'])], [['fleet', 'lines-off'], false, true], 'a list from before the menu still draws the lines');
  assert.deepEqual(m.menuList(off, 'chlorophyll', true), ['chlorophyll', 'fleet', 'lines-off'], 'the marker is kept');
  assert.deepEqual(m.withDepthLines(off, true), ['fleet']);
  const none = m.withSpots(['fleet', 'water-temp'], false);
  assert.deepEqual([none, m.spotsOn(none), m.spotsOn(['water-temp'])], [['water-temp', 'spots-off'], false, true]);
  assert.deepEqual(m.withSpots(none, true), ['water-temp', 'fleet']);
});

test('MB-13: the menu writes the lists the rules say (press the rows)', async t => {
  const m = await load(), s = m.state, saved = [globalThis.location, globalThis.history];
  t.after(() => { [globalThis.location, globalThis.history] = saved; });
  s.configureStore({v2: true, storage: null});
  globalThis.history = {state: null, replaceState(_s, _t, url) { location.href = url; }};
  globalThis.location = {href: `${ORIGIN}?region=morro-bay&presentation=chart`};
  s.syncFromURL(location.href);
  const press = label => { const item = m.LayerRail().props.children.find(v => v.props.label === label); item.type(item.props).props.children[0].props.onClick(); s.syncFromURL(location.href); };
  const rows = () => cond(railItems(m.render(m.h(m.LayerRail))));
  press('Chlorophyll'); press('Water temp');
  assert.deepEqual(rows(), ['Water temp'], 'a second field replaces the first');
  press('Swell + wind'); press('Currents');
  assert.deepEqual([rows(), s.current.value], [['Currents', 'Water temp'], 'wcofs'], 'a second flow replaces the first');
  press('Swell + wind');
  assert.deepEqual([rows(), s.current.value], [['Swell + wind', 'Water temp'], 'off'], 'Wind ends the current source');
  press('Depth lines'); press('Spots & charter activity');
  assert.deepEqual(pressed(railItems(m.render(m.h(m.LayerRail)))), ['Depth shading', 'Swell + wind', 'Water temp']);
  assert.deepEqual([m.depthLinesOn(s.layers.value), m.spotsOn(s.layers.value)], [false, false]);
  assert.match(new URL(location.href).searchParams.get('layers'), /lines-off/);
  press('Depth lines'); press('Spots & charter activity');
  assert.deepEqual([m.depthLinesOn(s.layers.value), m.spotsOn(s.layers.value)], [true, true]);
  press('Depth shading');
  assert.equal(m.depthLinesOn(s.layers.value), true, 'Depth shading is the base map and cannot be switched off');
});

// SC2052-01: the rail reads the Spanish table installed after the bundle was imported (a fresh module graph, no prior install).
test('rail_uses_late_catalogue', async () => {
  const out = join(await mkdtemp(join(tmpdir(), 'rail-cold-')), 'rail.mjs');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `
      export {LayerRail} from './web/app/LayerRail.tsx';
      export {railEntries} from './web/app/rail.ts';
      export {prepareCatalogue} from './web/i18n-catalogue.ts';
      export {language} from './web/i18n.ts';
      export {render} from 'preact-render-to-string';
      export {h} from 'preact';`},
    bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact', plugins: rendererPlugins,
  });
  const m = await import(pathToFileURL(out).href);
  assert.equal(m.railEntries('es')[0].label, 'Seafloor', 'before the install the fallback is English');
  await m.prepareCatalogue('es');
  const es = m.railEntries('es');
  assert.deepEqual(es.map(e => e.label).slice(0, 3), ['Fondo marino', 'Corrientes', 'Temperatura del agua']);
  assert.deepEqual(es.map(e => e.id), m.railEntries('en').map(e => e.id), 'order and ids do not depend on the language');
  assert.equal(m.railEntries('en')[0].label, 'Seafloor');
  m.language.value = 'es';
  try {
    const html = m.render(m.h(m.LayerRail));
    assert.match(html, /rail-label">Corrientes</);
    assert.doesNotMatch(html, /rail-label">Currents</);
  } finally { m.language.value = 'en'; }
});

// SC2137-04: the one ?current= control (rail and Conditions) names its four sources in the page language.
// Protects: a Spanish page must not show the English labels in CURRENT_SOURCES; the values, order, English text and
// the reason sentences built from `.label` stay as published. Fails if the option text is read from `.label` again.
const sourceOptions = html => [...html.matchAll(/<option(?: selected)? value="([^"]+)">([^<]*)<\/option>/g)].map(m => [m[1], m[2]]);
const EN_SOURCES = [['off', 'Off'], ['wcofs', 'NOAA WCOFS forecast'], ['hfr-1', 'Observed HF radar · 1 km'], ['hfr-6', 'Observed HF radar · 6 km']];
const ES_SOURCES = [['off', 'Desactivada'], ['wcofs', 'Pronóstico de NOAA WCOFS'], ['hfr-1', 'Observaciones de HF radar · 1 km'], ['hfr-6', 'Observaciones de HF radar · 6 km']];
test('current_source_options_bilingual', async () => {
  const out = join(await mkdtemp(join(tmpdir(), 'rail-src-')), 'rail.mjs');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `
      export {CurrentSource} from './web/app/LayerRail.tsx';
      export {CURRENT_SOURCES, currentsStatus} from './web/map/currents.ts';
      export {prepareCatalogue} from './web/i18n-catalogue.ts';
      export {language} from './web/i18n.ts';
      export * as state from './web/state.ts';
      export {render} from 'preact-render-to-string';
      export {h} from 'preact';`},
    bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact', plugins: rendererPlugins,
  });
  const m = await import(pathToFileURL(out).href);
  m.state.configureStore({v2: true, storage: null});
  m.state.syncFromURL(`${ORIGIN}?region=morro-bay&layers=currents&current=hfr-6`);
  const show = () => m.render(m.h(m.CurrentSource));
  assert.ok(util.isDeepStrictEqual(sourceOptions(show()), EN_SOURCES), 'English: exact [value, text] pairs, in order');
  assert.ok(util.isDeepStrictEqual(m.CURRENT_SOURCES.map(s => [s.value, s.label]), EN_SOURCES), 'the English labels the reasons use are unchanged');
  await m.prepareCatalogue('es');
  m.language.value = 'es';
  try {
    const html = show();
    assert.ok(util.isDeepStrictEqual(sourceOptions(html), ES_SOURCES), 'Spanish: values unchanged, text in Spanish');
    assert.match(html, /<label class="app-rail-source">Fuente/);
    assert.match(html, /<option selected value="hfr-6">Observaciones de HF radar · 6 km<\/option>/, '?current=hfr-6 stays the selected value');
    assert.equal(m.state.current.value, 'hfr-6');
    m.state.syncFromURL(`${ORIGIN}?region=morro-bay&layers=currents&current=bogus`);
    assert.match(show(), /<option selected value="[^"]+">Fuente no compatible<\/option>/, 'the unsupported option is unchanged');
    assert.ok(util.isDeepStrictEqual(sourceOptions(show()).slice(0, 4), ES_SOURCES), 'Spanish pairs also hold beside the unsupported option');
    // The reason is built from `.label`, not the catalogue, even while the page is in Spanish.
    const now = new Date('2026-10-07T12:00:00Z');
    const status = m.currentsStatus('wcofs', 'ready', {currents: []}, now, now, 'UTC');
    assert.equal(status.drawn, null);
    assert.match(status.reason, /NOAA WCOFS forecast/, 'reason names the English label');
    assert.doesNotMatch(status.reason, /Pronóstico/, 'reason is not translated by this unit');
  } finally { m.language.value = 'en'; }
  m.state.syncFromURL(`${ORIGIN}?region=morro-bay&layers=currents&current=hfr-6`);
  assert.ok(util.isDeepStrictEqual(sourceOptions(show()), EN_SOURCES), 'back in English: same pairs, byte for byte');
});

// Gap 3 (terrain-only regions): a layer the region does not publish must not look active. Depth lines follow the
// region's published chart_files (no contour file -> off, not published); Seafloor type follows the seafloor gate's
// confirmed "no publication" for this region (seafloorAbsent; the gate logic is in test_seafloor_layer.mjs), kept when a
// preset or profile drops the layer from the list. Unknown lists and other regions fail open.
test('Depth lines info follows metres, the retained feet chart and the return to metres', async t => {
  const m = await load(), old = m.contourState.peek();
  t.after(() => { m.contourState.value = old; });
  m.state.configureStore({v2: true, storage: null});
  m.state.syncFromURL(ORIGIN + '?region=humboldt-bay-cape-mendocino&presentation=chart');
  for (const set of [undefined, 'm-v1', 'ft-v3', 'm-v1', 'ft-v2', undefined]) {
    m.contourState.value = {...old, status: set ? 'drawn' : 'idle', set};
    const html = m.render(m.h(m.LayerRail));
    assert.equal(html.includes('Estimated depth lines in metres to 90 m'), set === 'm-v1', String(set));
    assert.equal(html.includes('Depth lines in feet to 300 ft'), set !== 'm-v1', String(set));
    assert.equal(html.includes('Heavier lines mark 60, 150 and 300 ft at wide zoom'), set === 'ft-v3', String(set));
    assert.equal(html.includes('The 60, 150 and 300 ft lines are heavier'), !set || set === 'ft-v2', String(set));
  }
});

test('a region without contour files or a seafloor publication shows Depth lines and Seafloor type off and not published', async t => {
  const m = await load(), s = m.state;
  const reset = [m.seafloorState, m.seafloorAbsent, m.publishedChartFiles].map(signal => [signal, signal.value]);
  t.after(() => { for (const [signal, value] of reset) signal.value = value; });
  s.configureStore({v2: true, storage: null});
  const NOT = 'Not published for this area';
  const rows = () => { const items = railItems(m.render(m.h(m.LayerRail))); return {lines: items['Depth lines'], seafloor: items['Seafloor type']}; };
  s.syncFromURL(`${ORIGIN}?region=monterey-point-sur&presentation=chart&layers=seafloor`);
  m.publishedChartFiles.value = {region: 'monterey-point-sur', files: null, pending: true};
  assert.deepEqual([rows().lines.on, rows().lines.disabled], [true, false], 'list not known yet: fail open');
  m.publishedChartFiles.value = {region: 'monterey-point-sur', files: ['land-water.json', 'land-water-lines.json', 'shoreline.geojson']};
  m.seafloorState.value = {...reset[0][1], status: 'unavailable', note: 'No seafloor publication for this region'};
  m.seafloorAbsent.value = 'monterey-point-sur';
  let r = rows();
  assert.deepEqual([r.lines.on, r.lines.disabled, r.lines.note], [false, true, NOT], 'no contour file: Depth lines off and not published');
  assert.deepEqual([r.seafloor.on, r.seafloor.disabled, r.seafloor.note], [false, true, NOT], 'no seafloor publication: Seafloor type off and not published');
  // Checker RETURN at 8909c81b: a preset (Transit) drops Seafloor type from the list and the layer resets its state to off;
  // the region still publishes nothing, so both rows keep their note.
  s.syncFromURL(`${ORIGIN}?region=monterey-point-sur&presentation=chart&layers=currents`);
  m.seafloorState.value = reset[0][1];
  r = rows();
  assert.deepEqual([r.lines.disabled, r.lines.note], [true, NOT], 'preset without Seafloor type: Depth lines still not published');
  assert.deepEqual([r.seafloor.on, r.seafloor.disabled, r.seafloor.note], [false, true, NOT], 'preset without Seafloor type: still not published');
  m.seafloorAbsent.value = 'morro-bay';
  s.syncFromURL(`${ORIGIN}?region=monterey-point-sur&presentation=chart&layers=seafloor`);
  m.seafloorState.value = {...reset[0][1], status: 'checking', note: 'Checking seafloor publication…'};
  r = rows();
  assert.deepEqual([r.seafloor.on, r.seafloor.disabled], [true, false], 'another region\'s absence says nothing about this one');
  m.seafloorAbsent.value = null;
  m.seafloorState.value = {...reset[0][1], status: 'unavailable', note: 'Seafloor publication is incomplete · retrying in 30s'};
  r = rows();
  assert.deepEqual([r.seafloor.on, r.seafloor.disabled], [true, false], 'a transient failure keeps the switch');
  m.publishedChartFiles.value = {region: 'morro-bay', files: ['land-water.json']};
  assert.deepEqual([rows().lines.on, rows().lines.disabled], [true, false], 'another region\'s list says nothing about this one');
  s.syncFromURL(`${ORIGIN}?region=morro-bay&presentation=chart&layers=seafloor`);
  m.publishedChartFiles.value = {region: 'morro-bay', files: ['depth-contours-overview.geojson', 'depth-contours.geojson', 'land-water.json']};
  m.seafloorState.value = {...reset[0][1], status: 'ready', note: '', drawn: 3};
  r = rows();
  assert.deepEqual([r.lines.on, r.lines.disabled, r.lines.note], [true, false, ''], 'a contour region keeps Depth lines');
  assert.deepEqual([r.seafloor.on, r.seafloor.disabled], [true, false], 'a drawn seafloor keeps Seafloor type');
  m.publishedChartFiles.value = {region: 'morro-bay', files: ['depth-contours-overview.geojson']};
  assert.equal(rows().lines.on, true, 'either contour file keeps Depth lines');
  s.syncFromURL(`${ORIGIN}?region=monterey-point-sur&presentation=3d&layers=seafloor`);
  m.publishedChartFiles.value = {region: 'monterey-point-sur', files: ['land-water.json']};
  m.seafloorState.value = {...reset[0][1], status: 'unavailable', note: 'No seafloor publication for this region'};
  m.seafloorAbsent.value = 'monterey-point-sur';
  r = rows();
  assert.equal(r.lines.note, m.CHART_ONLY, 'in the terrain the lines still read Chart only first');
  assert.deepEqual([r.seafloor.disabled, r.seafloor.note], [false, ''], 'in the terrain Seafloor holds the terrain options (FE-80)');
});

// Santa Cruz on production: the seafloor gate says the publication is held for screening review, so nothing draws; the
// row must not look active. Not published wins over held; another region's hold says nothing about this one.
test('a region whose seafloor publication is held shows Seafloor type off and held', async t => {
  const m = await load(), s = m.state;
  const reset = [m.seafloorState, m.seafloorAbsent, m.seafloorHeldFor].map(signal => [signal, signal.value]);
  t.after(() => { for (const [signal, value] of reset) signal.value = value; });
  s.configureStore({v2: true, storage: null});
  const HELD = 'Held for screening review';
  const seafloor = () => railItems(m.render(m.h(m.LayerRail)))['Seafloor type'];
  s.syncFromURL(`${ORIGIN}?region=santa-cruz-monterey-bay&presentation=chart&layers=seafloor`);
  m.seafloorAbsent.value = null;
  m.seafloorState.value = {...reset[0][1], status: 'held', note: 'Seafloor habitat is held for screening review'};
  m.seafloorHeldFor.value = 'santa-cruz-monterey-bay';
  let r = seafloor();
  assert.deepEqual([r.on, r.disabled, r.note], [false, true, HELD], 'held: off, disabled, held');
  m.seafloorAbsent.value = 'santa-cruz-monterey-bay';
  r = seafloor();
  assert.deepEqual([r.on, r.disabled, r.note], [false, true, 'Not published for this area'], 'not published wins');
  m.seafloorAbsent.value = null;
  m.seafloorHeldFor.value = 'morro-bay';
  m.seafloorState.value = {...reset[0][1], status: 'checking', note: 'Checking seafloor publication…'};
  r = seafloor();
  assert.deepEqual([r.on, r.disabled], [true, false], 'another region\'s hold says nothing about this one');
  m.seafloorHeldFor.value = 'monterey-point-sur';
  s.syncFromURL(`${ORIGIN}?region=monterey-point-sur&presentation=3d&layers=seafloor`);
  r = seafloor();
  assert.deepEqual([r.disabled, r.note], [false, ''], 'in the terrain Seafloor still holds the terrain options');
});
