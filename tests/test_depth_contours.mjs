// Shelf depth contours (CI6-13, docs/plans/front-end/design.md § 9): the published
// file's check, the overview/full switch, the overlay, the card and the Chart layer,
// read from the pinned ft-v1 Morro Bay publication (tests/fixtures/morro-legacy-ft-v1, byte-identical to the
// v1 dist files; the committed release may move to ft-v3) offline with a fake engine.
// web/map/depth-contours.ts runs by type stripping.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {signal} from '@preact/signals';
import {v2Fixture, v3Fixture, metreFixture, pointer, pin, textBytes, paired, refFiles} from './helpers/paired-contours.mjs';
import {contourReferenceOf, publishedChartFiles, REFERENCE_FILES} from '../web/chart-files.ts';
import {chartOpening, chartPanels, currentPair, pinnedContours} from '../web/map/contour-reference.ts';
import {lineSpan} from '../web/map/contour-label-points.ts';
import {prepareCatalogue} from '../web/i18n.ts';
import {resolveMarkCopy} from '../web/mark-copy.ts';
import {
  DEPTH_BOTTOM, DEPTH_EDGE, DEPTH_HIT, DEPTH_LABEL, DEPTH_LINE, DEPTH_LINE_INDEX, DEPTH_UNRESOLVED_FILL, DEPTH_UNRESOLVED_LINE, DETAIL_ZOOM, INDEX_FT, INTERVAL_FT, NOTES,
  assessContours, contourMark, contourState, contoursFor, contoursOverlay, createDepthContours, depthContoursOverviewURL, depthContoursURL, omittedNote,
} from '../web/map/depth-contours.ts';
import {ZOOM_OFFSET} from '../web/map/engine.ts';
import {DEPTH_CONTOURS_SOURCE, layerEntry, sourceLayer} from '../web/map/layers.ts';
import {MPA_FILL} from '../web/map/mpa.ts';
import {PLACE_LABELS} from '../web/map/style.ts';
import {NEARSHORE_STYLE} from '../web/map/nearshore-style.gen.ts';
import {readPalette} from '../web/map/palette.ts';
import {camera} from '../web/map/stage.ts';
import {configureStore, layers, region, syncFromURL} from '../web/state.ts';
import {themes} from '../scripts/check_contrast.mjs';

const ROOT = new URL('..', import.meta.url);
const json = path => JSON.parse(readFileSync(new URL(path, ROOT), 'utf8'));
const FULL = json('tests/fixtures/morro-legacy-ft-v1/depth-contours.geojson');
const OVERVIEW = json('tests/fixtures/morro-legacy-ft-v1/depth-contours-overview.geojson');
const TODAY = '2026-10-20';
const sentinel = readPalette(name => /^map-.*-(?:opacity|width)$/.test(name) ? '1' : `token(${name})`);
const flush = () => new Promise(resolve => setImmediate(resolve));
const clone = v => structuredClone(v);

test('the committed Morro Bay contours pass the check: feet, a 30 ft interval, a survey, date and datum on every line', () => {
  for (const file of [FULL, OVERVIEW]) {
    const r = assessContours(file, 'morro-bay', TODAY);
    assert.equal(r.status, 'drawn');
    assert.equal(r.data.features.length, file.features.length);
    assert.equal(r.expires, file.provenance.review_expires);
    assert.deepEqual(r.sources.map(s => s.source_id).sort(), ['usgs-morro-bay', 'usgs-point-buchon', 'usgs-point-estero']);
    for (const f of file.features) {
      const p = f.properties;
      assert.ok(r.sources.some(s => s.source_id === p.source_id && s.survey_date === p.survey_date && s.vertical_datum === p.vertical_datum), f.id);
      assert.ok(p.survey_date && p.vertical_datum, `${f.id} carries its survey date and datum`);
      if (p.kind === 'contour') {
        assert.equal(p.depth_ft % INTERVAL_FT, 0);
        assert.ok(p.depth_ft <= 600, 'shelf only');
        assert.equal(p.index, p.depth_ft % INDEX_FT === 0);
      }
    }
    assert.equal(file.provenance.units, 'ft');
    assert.equal(file.provenance.interval_ft, INTERVAL_FT);
    assert.ok(file.features.some(f => f.properties.kind === 'survey-edge'), 'the survey edge is published');
  }
  // The datum is never upgraded: the grids declare none, so every line says so.
  assert.ok(FULL.features.every(f => f.properties.vertical_datum === 'unverified source datum'));
});

test('past review_expires the contours are withheld; any gap in the file fails it whole', () => {
  const expires = FULL.provenance.review_expires;
  assert.equal(assessContours(FULL, 'morro-bay', expires).status, 'drawn', 'drawn on its last day');
  const next = new Date(Date.parse(`${expires}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const withheld = assessContours(FULL, 'morro-bay', next);
  assert.equal(withheld.status, 'withheld');
  assert.equal(withheld.data, null);
  const broken = [
    ['another region', d => d, 'cambria'],
    ['metres', d => { d.provenance.units = 'm'; }],
    ['another interval', d => { d.provenance.interval_ft = 20; }],
    ['no age limit', d => { delete d.provenance.review_expires; }],
    ['a line without its datum', d => { delete d.features[0].properties.vertical_datum; }],
    ['a line with another survey date', d => { d.features[0].properties.survey_date = '2019'; }],
    ['an unlisted source', d => { d.features[0].properties.source_id = 'gebco-2026'; }],
    ['an off-interval depth', d => { const f = d.features.find(x => x.properties.kind === 'contour'); f.properties.depth_ft = 45; }],
    ['a point instead of a line', d => { d.features[0].geometry = {type: 'Point', coordinates: [-121, 35.3]}; }],
    ['a source without a datum', d => { d.provenance.sources[0].vertical_datum = ''; }],
  ];
  for (const [what, edit, id = 'morro-bay'] of broken) {
    const d = clone(OVERVIEW);
    edit(d);
    assert.equal(assessContours(d, id, TODAY).status, 'failed', what);
  }
  assert.equal(assessContours(null, 'morro-bay', TODAY).status, 'failed');
});

test('the overview draws below the detail zoom; the full contours from it, and for the rest of the visit once loaded', () => {
  const detail = DETAIL_ZOOM + ZOOM_OFFSET;
  assert.equal(contoursFor('morro-bay', detail - 1), depthContoursOverviewURL('morro-bay'));
  assert.equal(contoursFor('morro-bay', detail), depthContoursURL('morro-bay'));
  assert.equal(contoursFor('morro-bay', 9, true), depthContoursURL('morro-bay'));
  assert.equal(depthContoursURL('morro-bay'), 'regions/morro-bay/depth-contours.geojson');
  assert.equal(OVERVIEW.provenance.overview.max_zoom, DETAIL_ZOOM, 'the build and the Chart agree on the switch');
});

test('the overlay: a dashed survey edge, contours heavier at the index, a click target and labels in feet, from the palette', () => {
  const o = contoursOverlay(sentinel, OVERVIEW);
  assert.deepEqual(Object.keys(o.sources), [DEPTH_CONTOURS_SOURCE]);
  assert.equal(sourceLayer(DEPTH_CONTOURS_SOURCE), 'depth-contours');
  assert.deepEqual(o.layers.map(l => l.id), [DEPTH_UNRESOLVED_FILL, DEPTH_UNRESOLVED_LINE, DEPTH_EDGE, DEPTH_LINE, DEPTH_LINE_INDEX, DEPTH_HIT, DEPTH_LABEL]);
  const by = id => o.layers.find(l => l.id === id);
  assert.deepEqual(by(DEPTH_EDGE).filter, ['==', ['get', 'kind'], 'survey-edge']);
  assert.deepEqual(by(DEPTH_EDGE).paint['line-dasharray'], [2, 2]);
  assert.equal(by(DEPTH_EDGE).paint['line-color'], 'token(map-label)');
  assert.equal(by(DEPTH_LINE).paint['line-color'], 'token(skn-map-contour-ns-minor)');
  assert.equal(by(DEPTH_LINE_INDEX).paint['line-color'], 'token(skn-map-contour-ns-index)');
  assert.equal(by(DEPTH_HIT).paint['line-opacity'], 0);
  assert.equal(by(DEPTH_HIT).filter, undefined, 'contours and edge are both selectable');
  assert.deepEqual(by(DEPTH_LABEL).layout['text-field'], ['concat', ['to-string', ['get', 'depth_ft']], ' ft']);
  assert.equal(by(DEPTH_LABEL).minzoom, undefined, 'index labels at every zoom');
  for (const l of o.layers) assert.equal(l.maxzoom, undefined, `${l.id} draws at every zoom`);
  assert.ok(o.layers.filter(l => l.type === 'line').every(l => l.minzoom === undefined), 'lines draw at every zoom');
});

test('the card names the depth, interval, survey date and datum, and no source name (MAP-SOURCES-PAGE-1); the edge says no reviewed grid continues', () => {
  const sources = assessContours(FULL, 'morro-bay', TODAY).sources;
  const f150 = FULL.features.find(f => f.properties.kind === 'contour' && f.properties.depth_ft === 150);
  const m = contourMark(f150.properties, sources);
  assert.equal(m.name, '150 ft depth contour');
  assert.equal(m.kind, `Index contour · every ${INDEX_FT} ft`);
  assert.match(m.reading, /150 ft below the survey's unverified source datum/);
  assert.match(m.reading, /not a sounding or a chart depth/);
  assert.equal(m.source, 'Surveyed 2008 · unverified source datum', 'the date and datum stay; the survey name and credit are on the Sources page');
  for (const s of sources) { assert.ok(!m.source.includes(s.name)); if (s.attribution) assert.ok(!m.source.includes(s.attribution)); }
  assert.equal(m.basis, layerEntry('depth-contours').basis);
  assert.ok(m.terms?.[0].href.startsWith('https://doi.org/'));
  const f60 = FULL.features.find(f => f.properties.kind === 'contour' && f.properties.depth_ft === 60);
  assert.equal(contourMark(f60.properties, sources).kind, `Depth contour · every ${INTERVAL_FT} ft`);
  const edge = contourMark(FULL.features.find(f => f.properties.kind === 'survey-edge').properties, sources);
  assert.equal(edge.name, 'Survey edge');
  assert.match(edge.reading, /No reviewed grid continues past this line/);
  assert.equal(contourMark({...f150.properties, source_id: 'gebco-2026'}, sources), null, 'an unlisted survey opens no card');
  assert.equal(contourMark(null, sources), null);
});

// RMSC-36 (the ROLL-A contour survey-date disposition): the contour stage writes survey_date "unstated" when a source
// states no date. Believable bugs: the card prints "Surveyed unstated" or a blank, or lifts a year from the id or name.
const UNSTATED_ID = 'noaa-morro-bay-topobathy-2022-9630';
const unstatedFile = () => {
  const d = clone(FULL), rename = id => id === 'usgs-morro-bay' ? UNSTATED_ID : id;
  for (const s of d.provenance.sources) { s.source_id = rename(s.source_id); s.survey_date = 'unstated'; s.name = `${s.name} 2022`; }
  for (const f of d.features) { f.properties.source_id = rename(f.properties.source_id); f.properties.survey_date = 'unstated'; }
  return d;
};

test('C1: an unstated survey date draws, and every card says the source states none, in English and Spanish, with no year', async () => {
  await prepareCatalogue('es');
  const r = assessContours(unstatedFile(), 'morro-bay', TODAY);
  assert.equal(r.status, 'drawn', 'the explicit token is a valid survey date');
  const f150 = FULL.features.find(f => f.properties.kind === 'contour' && f.properties.depth_ft === 150);
  const edge = FULL.features.find(f => f.properties.kind === 'survey-edge');
  for (const props of [f150.properties, edge.properties, {kind: 'unresolved-area', reason: 'hole'}, {kind: 'unresolved-area', reason: 'conflict', shoal_hint_ft: 40}]) {
    const m = contourMark({...props, source_id: UNSTATED_ID}, r.sources);
    assert.equal(m.source, 'Survey date not stated by the source · unverified source datum', props.kind);
    assert.equal(resolveMarkCopy(m, 'es').source, 'Fecha del levantamiento no indicada por la fuente · unverified source datum', props.kind);
  }
});

test('C2: a dated survey keeps its own date on the card, in English and Spanish', async () => {
  await prepareCatalogue('es');
  const sources = assessContours(FULL, 'morro-bay', TODAY).sources;
  const f150 = FULL.features.find(f => f.properties.kind === 'contour' && f.properties.depth_ft === 150);
  const m = contourMark(f150.properties, sources);
  assert.equal(m.source, 'Surveyed 2008 · unverified source datum');
  assert.equal(resolveMarkCopy(m, 'es').source, 'Levantado el 2008 · unverified source datum');
});

test('the registry entry: always on, Chart only, every zoom; the basis says not for navigation, names the datum and where lines stop', () => {
  const e = layerEntry('depth-contours');
  assert.equal(e.control, 'always');
  assert.deepEqual(e.presentations, ['chart']);
  assert.deepEqual(e.time, ['static']);
  assert.equal(e.gate, undefined, 'no zoom gate');
  assert.equal(e.task, 'CI6-13');
  assert.ok(e.attribution);
  assert.match(e.basis, /not for navigation/);
  assert.match(e.basis, /vertical datum/);
  assert.match(e.basis, /unverified/);
  assert.match(e.basis, /MLLW/);
  assert.match(e.basis, /stop at the dashed survey edge where no reviewed grid continues/);
  assert.match(e.basis, /every 30 ft/);
  assert.match(e.basis, /withheld one year after their source review/, 'the age limit');
  assert.match(e.basis, /2 m grids, surveyed 2008/, 'the product, grid and age');
  assert.doesNotMatch(e.basis + e.legend.map(r => r.label).join(' '), /\b(fish|catch|hotspot|feeding|bite)/i);
  assert.deepEqual(e.legend.map(r => r.swatch), ['sknContourIndex', 'mapLabel'], 'the contour swatch is the kit ink the index lines draw');
  // The ENC chart base is left as it was: its own entry, source, zoom gate and basis.
  assert.equal(layerEntry('chart').gate, 'zoom ≥ 10');
});

function setup(t, {files, today = Date.parse(`${TODAY}T18:00:00Z`), now = () => today} = {}) {
  globalThis.location = {href: 'https://s.test/map?region=morro-bay'};
  configureStore({v2: true, storage: null});
  syncFromURL(location.href);
  camera.value = {latitude: 35.35, longitude: -120.95, zoom: 11};
  const asked = [], calls = [];
  const fetchFn = async url => {
    const path = new URL(url).pathname.slice(1);
    asked.push(path);
    if (!(path in files)) return {ok: false, status: 404, json: async () => ({})};
    if (typeof files[path] === 'function') return files[path]();
    return {ok: true, status: 200, json: async () => clone(files[path])};
  };
  let latest;
  const engine = signal({setOverlay: (layer, o, before) => calls.push(['overlay', layer, o && o.layers.map(l => l.id), before ?? null]),
    setData: (id, data) => { latest = data; calls.push(['data', id, data.features.length]); }});
  const layer = createDepthContours({engine, fetchFn, page: () => location.href, palette: () => sentinel, now});
  t.after(() => { layer.destroy(); camera.value = null; });
  return {asked, calls, layer, visible: () => latest?.features ?? []};
}
const FILES = {[depthContoursOverviewURL('morro-bay')]: OVERVIEW, [depthContoursURL('morro-bay')]: FULL};

test('with diagnostics on, the host reports the contour click targets MapLibre drew at each idle; off, nothing is counted', async t => {
  globalThis.location = {href: 'https://s.test/map?region=morro-bay'};
  configureStore({v2: true, storage: null});
  syncFromURL(location.href);
  camera.value = {latitude: 35.35, longitude: -120.95, zoom: 11};
  t.after(() => { camera.value = null; });
  const fetchFn = async url => ({ok: true, status: 200, json: async () => clone(FILES[new URL(url).pathname.slice(1)])});
  for (const [name, href, diagnostics, enabled] of [['URL opt-in', '?diagnostics=1', undefined, true], ['default off', '', undefined, false], ['explicit false', '?diagnostics=1', false, false]]) {
    const idle = [], queries = [], host = {dataset: {}};
    const engine = signal({setOverlay() {}, setData() {}, rendered: id => { queries.push(id); return 5; },
      view: {on: (type, listener) => { idle.push(listener); return () => idle.splice(idle.indexOf(listener), 1); }}});
    const layer = createDepthContours({engine, fetchFn, host, diagnostics, page: () => `https://s.test/map${href}`, palette: () => sentinel, now: () => Date.parse(`${TODAY}T18:00:00Z`)});
    await flush(); await flush();
    for (const listener of [...idle]) listener();
    assert.equal(host.dataset.contoursDrawn, enabled ? '5' : undefined, name);
    assert.deepEqual(queries, enabled ? [DEPTH_HIT] : [], name);
    layer.destroy();
    assert.equal(idle.length, 0, `${name}: the idle listener goes with the layer`);
    assert.equal(host.dataset.contoursDrawn, undefined, name);
  }
});

test('the Chart layer draws the overview under the protected areas, swaps in the full contours at the detail zoom and keeps them', async t => {
  const {asked, calls, layer} = setup(t, {files: FILES});
  await flush(); await flush();
  assert.deepEqual(asked, [depthContoursOverviewURL('morro-bay')]);
  const drawnAt = calls.findIndex(c => c[0] === 'overlay' && c[2]);
  assert.deepEqual(calls[drawnAt], ['overlay', 'depth-contours', [DEPTH_UNRESOLVED_FILL, DEPTH_UNRESOLVED_LINE, DEPTH_EDGE, DEPTH_LINE, DEPTH_LINE_INDEX, DEPTH_HIT, DEPTH_LABEL], [PLACE_LABELS, MPA_FILL]]);
  assert.deepEqual(calls[drawnAt + 1], ['data', DEPTH_CONTOURS_SOURCE, OVERVIEW.features.length]);
  assert.equal(contourState.value.status, 'drawn');
  assert.equal(contourState.value.sources.length, 3);
  const edge = OVERVIEW.features.find(f => f.properties.kind === 'survey-edge');
  assert.equal(layer.pick.mark(DEPTH_HIT, edge.properties).name, 'Survey edge');
  assert.ok(layer.pick.ordered);
  camera.value = {...camera.value, zoom: DETAIL_ZOOM + ZOOM_OFFSET};
  await flush(); await flush();
  assert.deepEqual(asked, [depthContoursOverviewURL('morro-bay'), depthContoursURL('morro-bay')]);
  assert.deepEqual(calls.at(-1), ['data', DEPTH_CONTOURS_SOURCE, FULL.features.length]);
  assert.equal(calls.filter(c => c[0] === 'overlay' && c[2]).length, 1, 'the overlay is added once');
  camera.value = {...camera.value, zoom: 9};
  await flush(); await flush();
  assert.equal(asked.length, 2, 'zooming out keeps the full contours: no second request');
});

test('a region without contours draws none and shows no row; expired contours are withheld and say so', async t => {
  const none = setup(t, {files: {}});
  await flush(); await flush();
  assert.equal(none.calls.some(c => c[2]), false);
  assert.equal(contourState.value.status, 'none');
  assert.equal(contourState.value.note, NOTES.none);
  camera.value = {...camera.value, zoom: DETAIL_ZOOM + ZOOM_OFFSET};
  await flush();
  assert.equal(none.asked.length, 1, 'the full form of a region without contours is not asked for');
  none.layer.destroy();
  const after = Date.parse(`${FULL.provenance.review_expires}T00:00:00Z`) + 2 * 86_400_000;
  const old = setup(t, {files: FILES, today: after});
  await flush(); await flush();
  assert.equal(old.calls.some(c => c[2]), false, 'nothing drawn past the age limit');
  assert.equal(contourState.value.status, 'withheld');
  assert.equal(contourState.value.note, NOTES.withheld);
  assert.equal(old.layer.pick.mark(DEPTH_HIT, OVERVIEW.features[0].properties), null);
});

const NOAA_BAG = [{source_id: 'noaa-bag', review_status: 'candidate'}];
const BAG_NOTE = '1 survey not drawn because it is not approved.';
// Morro Bay's committed files now carry noaa-bag as approved (G, 2026-10-30), so the unreviewed wording
// is exercised on copies that state the survey as a candidate, as before.
const withBagCandidate = file => { const d = clone(file); d.provenance.sources_omitted = clone(NOAA_BAG); return d; };
const BAG_FULL = withBagCandidate(FULL);
const BAG_FILES = {[depthContoursOverviewURL('morro-bay')]: withBagCandidate(OVERVIEW), [depthContoursURL('morro-bay')]: BAG_FULL};

test('the committed Morro Bay file names noaa-bag as an approved survey it does not trace, with no unreviewed note', () => {
  const r = assessContours(FULL, 'morro-bay', TODAY);
  assert.deepEqual(r.omitted, [{source_id: 'noaa-bag', review_status: 'approved'}]);
  assert.equal(omittedNote(r.omitted), '');
});

test('the file names the bound surveys it does not draw; the card and the drawn note say so in plain words', async t => {
  const r = assessContours(BAG_FULL, 'morro-bay', TODAY);
  assert.deepEqual(r.omitted, NOAA_BAG);
  const f150 = BAG_FULL.features.find(f => f.properties.kind === 'contour' && f.properties.depth_ft === 150);
  const m = contourMark(f150.properties, r.sources, r.omitted);
  assert.ok(m.reading.endsWith(BAG_NOTE));
  assert.doesNotMatch(m.reading, /noaa-bag/);
  assert.match(m.reading, /150 ft below the survey's unverified source datum/);
  assert.equal(m.name, '150 ft depth contour');
  const edge = contourMark(BAG_FULL.features.find(f => f.properties.kind === 'survey-edge').properties, r.sources, r.omitted);
  assert.match(edge.reading, /No reviewed grid continues past this line/);
  assert.ok(edge.reading.endsWith(BAG_NOTE));
  const {layer} = setup(t, {files: BAG_FILES});
  await flush(); await flush();
  assert.equal(contourState.value.status, 'drawn');
  assert.equal(contourState.value.note, BAG_NOTE);
  assert.ok(layer.pick.mark(DEPTH_HIT, f150.properties).reading.endsWith(BAG_NOTE));
});

test('a file without a well-formed omitted list fails; the note counts only unapproved surveys', () => {
  for (const omitted of [undefined, [{source_id: ''}], [{source_id: 'noaa-bag'}], 'noaa-bag']) {
    const d = clone(FULL);
    if (omitted === undefined) delete d.provenance.sources_omitted; else d.provenance.sources_omitted = omitted;
    assert.equal(assessContours(d, 'morro-bay', TODAY).status, 'failed', JSON.stringify(omitted));
  }
  const none = clone(FULL);
  none.provenance.sources_omitted = [];
  assert.deepEqual(assessContours(none, 'morro-bay', TODAY).omitted, []);
  assert.equal(omittedNote([]), '');
  assert.equal(omittedNote([{source_id: 'usgs-x', review_status: 'approved'}]), '');
  assert.equal(omittedNote([{source_id: 'nos-r', review_status: 'restricted'}]), BAG_NOTE);
  assert.equal(omittedNote([...NOAA_BAG, {source_id: 'nos-r', review_status: 'restricted'}, {source_id: 'usgs-x', review_status: 'approved'}]),
    '2 surveys not drawn because they are not approved. 1 reviewed survey not traced in this file.');
  assert.equal(contourMark(FULL.features[0].properties, assessContours(FULL, 'morro-bay', TODAY).sources).reading.includes('not drawn'), false);
});

// EC6: provenance runs and unresolved areas (docs/seafloor-ec.md), on a copy of the committed full file.
const F60 = FULL.features.find(f => f.properties.kind === 'contour' && f.properties.depth_ft === 60);
const RUN = provenance => ({...clone(F60), id: `run-60ft-${provenance}`, properties: {...clone(F60.properties), provenance}});
const [X, Y] = F60.geometry.type === 'LineString' ? F60.geometry.coordinates[0] : F60.geometry.coordinates[0][0];
const SQUARE = [[X, Y], [X + 0.01, Y], [X + 0.01, Y + 0.01], [X, Y + 0.01], [X, Y]];
const AREA = (props = {reason: 'conflict', shoal_hint_ft: 12}, geometry = {type: 'Polygon', coordinates: [SQUARE]}) => ({type: 'Feature', id: 'area', geometry,
  properties: {kind: 'unresolved-area', source_id: F60.properties.source_id, survey_date: F60.properties.survey_date, vertical_datum: F60.properties.vertical_datum, blocks: 3, ...props}});
const EC = (...extra) => { const d = clone(FULL); d.features.push(RUN('filled'), RUN('verified'), AREA(), ...extra); return d; };
const card = (props, r = assessContours(EC(), 'morro-bay', TODAY)) => contourMark(props, r.sources, r.omitted);

test('EC6: filled and verified runs and a conflict area draw; their cards say how each was made, keeping the basis', () => {
  const r = assessContours(EC(), 'morro-bay', TODAY);
  assert.equal(r.status, 'drawn');
  assert.equal(r.data.features.length, FULL.features.length + 3);
  const filled = card(RUN('filled').properties), verified = card(RUN('verified').properties), area = card(AREA().properties);
  assert.match(filled.reading, /shallowest neighbouring depth; not measured at this spot\.$/);
  assert.match(verified.reading, /Two independent surveys agree here within the published tolerance\.$/);
  for (const m of [filled, verified]) assert.equal(m.name, '60 ft depth contour');
  assert.equal(card(RUN('measured').properties).reading, card(F60.properties).reading, 'measured reads as an unmarked line');
  assert.equal(area.name, 'Unverified / no data');
  assert.equal(area.kind, 'Where the survey could not be verified');
  assert.equal(area.reading, 'Two surveys disagree here; the shallower reading is 12 ft. Treat as a possible shoal.');
  for (const m of [filled, verified, area]) { assert.equal(m.basis, layerEntry('depth-contours').basis); assert.match(m.basis, /not for navigation/); }
  assert.match(area.source, /unverified source datum$/);
  const readings = {hole: /no usable measurement here; the gap is too large to fill safely\.$/, 'ring-range': /^A small gap on a steep or rough bottom; not filled\.$/,
    'datum-suspect': /may use different vertical datums; not compared\.$/, nodata: /^No data\.$/};
  for (const [reason, re] of Object.entries(readings)) assert.match(card(AREA({reason}).properties).reading, re, reason);
  const bag = withBagCandidate(EC()), rb = assessContours(bag, 'morro-bay', TODAY);
  assert.ok(contourMark(AREA({reason: 'hole'}).properties, rb.sources, rb.omitted).reading.endsWith(BAG_NOTE), 'then the omitted note');
  for (const props of [{reason: 'foo'}, {reason: ' conflict', shoal_hint_ft: 12}, {reason: 'conflict'}, {reason: 'conflict', shoal_hint_ft: 0}])
    assert.equal(card(AREA(props).properties), null, JSON.stringify(props));
  assert.equal(card({...F60.properties, kind: ' contour'}), null, 'a padded kind opens no card');
});

test('EC6: any unknown kind, geometry, reason, hint or provenance still fails the whole file', () => {
  const line = {type: 'LineString', coordinates: SQUARE.slice(0, 2)}, open = [...SQUARE.slice(0, 4), [X + 0.02, Y]];
  const broken = [
    ['an area drawn as a line', AREA(undefined, line)],
    ['an unknown reason', AREA({reason: 'foo'})],
    ['a padded reason', AREA({reason: 'hole '})],
    ['no reason', AREA({reason: undefined})],
    ['a shoal hint on a hole', AREA({reason: 'hole', shoal_hint_ft: 12})],
    ['a conflict without its hint', AREA({reason: 'conflict'})],
    ['a fractional hint', AREA({reason: 'conflict', shoal_hint_ft: 12.5})],
    ['a hint as text', AREA({reason: 'conflict', shoal_hint_ft: '12'})],
    ['a zero hint', AREA({reason: 'conflict', shoal_hint_ft: 0})],
    ['an open ring', AREA(undefined, {type: 'Polygon', coordinates: [open]})],
    ['a three-point ring', AREA(undefined, {type: 'Polygon', coordinates: [[SQUARE[0], SQUARE[1], SQUARE[0]]]})],
    ['a ring with a NaN', AREA(undefined, {type: 'Polygon', coordinates: [[...SQUARE.slice(0, 2), [NaN, Y], ...SQUARE.slice(3)]]})],
    ['an empty polygon', AREA(undefined, {type: 'Polygon', coordinates: []})],
    ['a padded area kind', {...AREA(), properties: {...AREA().properties, kind: ' unresolved-area'}}],
    ['a guessed contour', RUN('guessed')],
    ['an empty provenance', RUN('')],
    ['a contour drawn as a polygon', {...RUN('filled'), geometry: {type: 'Polygon', coordinates: [SQUARE]}}],
    ['a survey edge drawn as a polygon', {...AREA(), properties: {...FULL.features.find(f => f.properties.kind === 'survey-edge').properties}}],
  ];
  for (const [what, feature] of broken) assert.equal(assessContours(EC(feature), 'morro-bay', TODAY).status, 'failed', what);
  const multi = AREA({reason: 'nodata'}, {type: 'MultiPolygon', coordinates: [[SQUARE], [SQUARE]]});
  assert.equal(assessContours(EC(multi), 'morro-bay', TODAY).status, 'drawn', 'a MultiPolygon area draws');
});

for (const type of ['Polygon', 'MultiPolygon']) {
  test(`EC6: ${type} requires an exact geometry type or the whole file fails`, () => {
    const coordinates = type === 'Polygon' ? [SQUARE] : [[SQUARE]];
    const canonical = EC(AREA(undefined, {type, coordinates}));
    const drawn = assessContours(canonical, 'morro-bay', TODAY);
    assert.equal(drawn.status, 'drawn', 'canonical geometry still draws');
    assert.deepEqual(drawn.data.features, canonical.features, 'accepted geometry is passed through unchanged');
    for (const padded of [` ${type}`, `${type} `]) {
      const file = EC(AREA(undefined, {type: padded, coordinates}));
      const result = assessContours(file, 'morro-bay', TODAY);
      assert.equal(result.status, 'failed', JSON.stringify(padded));
      assert.equal(result.data, null, 'no partial collection escapes to the renderer');
    }
  });
}

test('EC6: the area draws muted and dashed at the bottom; filled runs dash and verified runs draw heavier; the area is clickable', async t => {
  const o = contoursOverlay(sentinel, EC()), by = id => o.layers.find(l => l.id === id), ids = o.layers.map(l => l.id);
  assert.equal(DEPTH_BOTTOM, DEPTH_UNRESOLVED_FILL);
  assert.ok(ids.indexOf(DEPTH_UNRESOLVED_FILL) < ids.indexOf(DEPTH_UNRESOLVED_LINE) && ids.indexOf(DEPTH_UNRESOLVED_LINE) < ids.indexOf(DEPTH_EDGE));
  const unresolved = ['==', ['get', 'kind'], 'unresolved-area'];
  assert.deepEqual(by(DEPTH_UNRESOLVED_FILL), {id: DEPTH_UNRESOLVED_FILL, type: 'fill', source: DEPTH_CONTOURS_SOURCE, filter: unresolved,
    paint: {'fill-color': 'token(map-label)', 'fill-opacity': 0.18}});
  assert.deepEqual(by(DEPTH_UNRESOLVED_LINE).filter, unresolved);
  assert.deepEqual(by(DEPTH_UNRESOLVED_LINE).paint, {'line-color': 'token(map-label)', 'line-width': 1, 'line-dasharray': [1, 2]});
  const line = by(DEPTH_LINE).paint, verified = ['case', ['==', ['get', 'provenance'], 'verified'], 1.25, 1], index = ['==', ['get', 'index'], true];
  assert.deepEqual(line['line-dasharray'], ['case', ['==', ['get', 'provenance'], 'filled'], ['literal', [4, 3]], ['literal', [1, 0]]]);
  assert.deepEqual(by(DEPTH_LINE_INDEX).paint['line-dasharray'], line['line-dasharray']);
  // The kit's minor widths (z11 0.30, z14 0.35, z16 0.40 px at web-map zooms) with the verified factor on each stop.
  assert.deepEqual(line['line-width'], ['interpolate', ['linear'], ['zoom'],
    10, ['*', 0.3, verified], 13, ['*', 0.35, verified], 15, ['*', 0.4, verified]]);
  assert.deepEqual(by(DEPTH_LABEL).filter, ['all', ['==', ['get', 'kind'], 'contour'], index], 'labels on index lines only');
  const {layer} = setup(t, {files: {[depthContoursOverviewURL('morro-bay')]: EC()}});
  await flush(); await flush();
  assert.equal(contourState.value.status, 'drawn');
  assert.deepEqual(layer.pick.layers, [DEPTH_HIT, DEPTH_UNRESOLVED_FILL]);
  assert.match(layer.pick.mark(DEPTH_UNRESOLVED_FILL, AREA().properties).reading, /shallower reading is 12 ft/);
});

const withExpiry = (file, value) => { const d = clone(file); d.provenance.review_expires = value; return d; };
const FAILED_SHAPE = {status: 'failed', data: null, sources: [], omitted: [], expires: null};

test('contour_expiry_rejects_impossible_calendar: an impossible date fails closed, never throws', () => {
  for (const bad of ['2026-99-99', '2026-00-10', '2026-13-01', '2026-11-31', '2027-02-29', '2026-11-00', '2026-11-32']) {
    const d = withExpiry(OVERVIEW, bad), before = JSON.stringify(d);
    const r = assessContours(d, 'morro-bay', TODAY);
    assert.ok(r.status === 'failed' && r.data === null && r.expires === null && r.sources.length === 0 && r.omitted.length === 0, bad);
    assert.equal(r.status, FAILED_SHAPE.status, bad);
    assert.equal(JSON.stringify(d), before, `${bad}: input unchanged`);
  }
  for (const bad of ['', '   ', '2026-1-01', 'soon']) assert.equal(assessContours(withExpiry(OVERVIEW, bad), 'morro-bay', TODAY).status, 'failed', bad);
});

test('contour_expiry_valid_leap_and_utc_boundaries: real dates keep the inclusive last day and next-day withholding', () => {
  assert.equal(assessContours(withExpiry(OVERVIEW, '2028-02-29'), 'morro-bay', '2028-02-29').status, 'drawn');
  assert.equal(assessContours(withExpiry(OVERVIEW, '2028-02-29'), 'morro-bay', '2028-03-01').status, 'withheld');
  assert.equal(assessContours(withExpiry(OVERVIEW, '2026-12-31'), 'morro-bay', '2026-12-31').status, 'drawn');
  assert.equal(assessContours(withExpiry(OVERVIEW, '2026-12-31'), 'morro-bay', '2027-01-01').status, 'withheld');
  assert.equal(assessContours(withExpiry(OVERVIEW, ' 2026-11-30 '), 'morro-bay', '2026-11-30').status, 'drawn', 'trimmed as before');
});

test('contour_invalid_expiry_never_draws: the layer shows failed with nothing drawn', async t => {
  const bad = withExpiry(OVERVIEW, '2026-11-31');
  const s = setup(t, {files: {[depthContoursOverviewURL('morro-bay')]: bad}});
  await flush(); await flush();
  assert.equal(s.calls.some(c => c[2]), false, 'nothing drawn');
  assert.equal(contourState.value.status, 'failed');
});

test('contour_invalid_expiry_never_exports: the trip export refuses the file, and a valid one still passes', async () => {
  const {loadContourFile} = await import('../web/planner.ts');
  const page = () => 'https://s.test/app/', respond = file => async () => new Response(JSON.stringify(file));
  const bad = await loadContourFile('morro-bay', TODAY, respond(withExpiry(FULL, '2027-02-29')), page);
  assert.ok(typeof bad.refused === 'string' && !('collection' in bad) && !('retry' in bad), 'refused, no collection, no retry');
  const exp = FULL.provenance.review_expires;
  assert.ok('collection' in await loadContourFile('morro-bay', exp, respond(FULL), page), 'last day exports');
  const next = new Date(Date.parse(`${exp}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  assert.ok(typeof (await loadContourFile('morro-bay', next, respond(FULL), page)).refused === 'string', 'next day refused');
});

// Published MB-03 pair: one ≤2 m patch and a separate 5 m-only patch.
test('ft-v2 selects published depths, replaces coarse runs at z14, and never exposes a hidden tap target', async t => {
  await prepareCatalogue('es');
  const full = v2Fixture(), overview = v2Fixture(true);
  const {asked, calls, layer, visible} = setup(t, {files: {[depthContoursOverviewURL('morro-bay')]: overview, [depthContoursURL('morro-bay')]: full}});
  const depths = source => visible().map(f => f.properties)
    .filter(p => p.kind === 'contour' && p.source_id === source).map(p => p.depth_ft).sort((a, b) => a - b);
  const move = async zoom => { camera.value = {...camera.value, zoom}; await flush(); };
  const z8 = [60, 120, 180, 240, 300];
  const z11 = [30, 60, 90, 120, 150, 180, 210, 240, 270, 300];
  const z13 = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 120, 150, 180, 210, 240, 270, 300];
  const z15 = [5, 10, 15, 20, 25, ...z13.slice(2)];
  const tap = (source, depth) => layer.pick.mark(DEPTH_HIT, visible().find(f => f.properties.source_id === source && f.properties.depth_ft === depth)?.properties);
  for (const [zoom, native, coarse, sample, interval] of [
    [8, z8, z8, 60, 60], [11, z11, z11, 60, 30], [13, z13, z13, 100, 10],
    [14, z13, z13, 100, 10], [15, z15, z13, 15, 5],
    [18, z15, z13, 15, 5], [8, z8, z8, 300, 60],
  ]) {
    await move(zoom);
    assert.deepEqual(depths('native'), native, `≤2 m lines at z${zoom}`);
    assert.deepEqual(depths('coarse'), coarse, `5 m-only lines at z${zoom}`);
    assert.equal(visible().filter(f => f.properties.kind === 'survey-edge').length, 2);
    const mark = tap('native', sample);
    assert.match(mark.kind, new RegExp(`every ${interval} ft$`));
    assert.match(resolveMarkCopy(mark, 'es').kind, new RegExp(`cada ${interval} ft$`));
    assert.match(mark.reading, /Estimated: .* NAVD88; not a sounding or a chart depth/);
    assert.equal(mark.basis, 'Not for navigation.');
    if (zoom === 13) assert.match(tap('coarse', 120).kind, /every 30 ft$/);
    if (zoom >= 14) assert.ok(visible().filter(f => f.properties.source_id === 'native' && f.properties.kind === 'contour')
      .every(f => f.properties.minzoom >= 14 && f.properties.maxzoom === undefined));
    if (zoom === 15) assert.match(tap('coarse', 20).kind, /every 10 ft$/);
  }
  const hidden = full.features.find(f => f.properties.depth_ft === 5);
  assert.equal(layer.pick.mark(DEPTH_HIT, hidden.properties), null);
  const before = calls.length;
  await move(8.9);
  assert.equal(calls.length, before, 'no source update within a zoom tier');
  assert.deepEqual(asked, [depthContoursOverviewURL('morro-bay'), depthContoursURL('morro-bay')]);
});

test('ft-v2 refuses wrong region, units, expiry, unsupported detail, or wrong indices', () => {
  const fixture = v2Fixture();
  assert.equal(assessContours(fixture, 'morro-bay', '2027-10-20').status, 'drawn');
  assert.equal(assessContours(fixture, 'morro-bay', '2027-10-21').status, 'withheld');
  assert.equal(assessContours(fixture, 'another-region', TODAY).status, 'failed');
  for (const [what, edit] of [
    ['metres', f => { f.provenance.units = 'm'; }],
    ['impossible date', f => { f.provenance.review_expires = '2026-11-31'; }],
    ['held', f => { f.provenance.publication_held = true; }],
    ['unknown set', f => { f.provenance.set = 'ft-v4'; f.provenance.interval_ft = 30; }],
    ['ambiguous legacy interval', f => { f.provenance.interval_ft = 30; }],
    ['wrong table', f => { f.provenance.intervals[3].minzoom = 14; }],
    ['deeper than 300 ft', f => { f.features.find(x => x.properties.depth_ft === 300).properties.depth_ft = 330; }],
    ['incorrect index', f => { f.features.find(x => x.properties.depth_ft === 60).properties.index = false; }],
    ['untagged native line', f => { delete f.features.find(x => x.properties.depth_ft === 5).properties.minzoom; }],
    ['too-early native line', f => { f.features.find(x => x.properties.depth_ft === 5).properties.minzoom = 14; }],
    ['5 m native claim', f => { f.provenance.sources[0].native_cell_m = 5; }],
  ]) {
    const data = clone(fixture); edit(data);
    assert.deepEqual(assessContours(data, 'morro-bay', TODAY), FAILED_SHAPE, what);
  }
});

test('only an explicit, complete pair of manifest entries and byte pins enables a reference', async () => {
  const {ptr, id, m, ft, pins} = paired();
  assert.equal(contourReferenceOf(undefined, null), undefined);
  assert.equal(contourReferenceOf(undefined, refFiles), 'invalid');
  assert.equal(contourReferenceOf(pins, null), 'invalid');
  assert.equal(contourReferenceOf({...pins, extra: 'unknown'}, refFiles), 'invalid');
  for (const key of Object.keys(pins)) assert.equal(contourReferenceOf({...pins, [key]: 'x'}, refFiles), 'invalid');
  for (const name of refFiles) assert.equal(contourReferenceOf(pins, refFiles.filter(f => f !== name)), 'invalid');
  assert.deepEqual(contourReferenceOf(pins, refFiles), pins);
  assert.ok(Object.isFrozen(contourReferenceOf(pins, refFiles)));
  for (const [data, feet] of [[m, false], [ft, true]]) {
    const body = (d, bindings = pins, overview = false) => pinnedContours(new Response(textBytes(d)), bindings, overview, feet);
    assert.deepEqual(await body(data), data);
    assert.equal(await body({...data, wrong: true}), null);
    assert.equal(await body(data, pins, true), null);
    assert.equal(await body(feet ? m : ft, {...pins, feet: pins.metre, metre: pins.feet}), null);
    for (const mutate of [d => {d.publication_held = false;}, d => {d.provenance.publication_held = true;},
      d => {d.features[0].properties.publication_held = true;}, d => {d.padding = 'x'.repeat(3000000); }]) {
      const copy = clone(data); mutate(copy);
      assert.equal(await body(copy, {...pins, [feet ? 'feet' : 'metre']: pin(copy)}), null);
    }
    assert.equal(currentPair(id, ptr, pins, data), true);
    for (const mutate of [q => {q.private = true;}, q => {q.generation = pins.previous_generation;},
      q => {q.previous.generation = pins.generation;}, q => {q.previous.style.contours = 'e'.repeat(64);},
      q => {q.sources[0].rights.public_display = 'denied';}, q => {q.region = 'other';}]) {
      const copy = clone(ptr); mutate(copy);
      assert.equal(currentPair(id, copy, pins, data), false);
    }
    const other = clone(data); other.provenance.sources_omitted.push({source_id: 'outside', review_status: 'approved'});
    assert.equal(currentPair(id, ptr, pins, other), false);
  }
});

async function pairedChart(t, {mobile = false, transform = d => d, pointer = p => new Response(textBytes(p)), blocked = false, full = true, now = () => Date.parse(TODAY), top = 298, edge = () => false, startFeet = false, answer, covers} = {}) {
  const {ptr, id, m, ft, pins} = paired();
  globalThis.location = {href: 'https://s.test/map?region=morro-bay'};
  configureStore({v2: true, storage: null}); syncFromURL(location.href);
  camera.value = {latitude: 35.35, longitude: -120.95, zoom: full ? 17.61 : 11};
  const doc = new EventTarget(), w = 390, h = 844;
  const box = (top, bottom) => ({top, left: 0, bottom, right: w, width: w, height: bottom - top});
  const host = {dataset: {}, ownerDocument: doc, getBoundingClientRect: () => box(0, h)};
  let sheet = 587;
  doc.documentElement = {clientWidth: w, clientHeight: h};
  const cover = {getBoundingClientRect: () => box(sheet, h)};
  doc.querySelector = selector => mobile && (selector === '.app-sheet' || sheet === 587 && selector === '.app-sheet[data-detent="peek"]') ? cover : null;
  doc.querySelectorAll = () => ['app-top', 'app-sheet'].map((name, i) => ({
    matches: q => q.includes('.' + name), getBoundingClientRect: () => i ? box(sheet, h) : box(0, top),
  }));
  // The real chart is padded once. Raising a translated sheet changes neither its size nor its camera.
  const listeners = new Map(), queries = [], calls = [], requests = [], overlays = new Map(), e = {
    view: {busy: () => false, on(type, f) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(f); return () => listeners.get(type).delete(f);
    }, project: () => ({x: 20, y: 10})},
    rendered(layer, area) {
      for (const [name, set] of [['depth-reference-strokes', 'ft-v3'], ['depth-metre-strokes', 'm-v1']]) {
        if (layer === name + '-' + DEPTH_LINE) return 0;
        if (layer === name + '-' + DEPTH_LINE_INDEX) {
          assert.ok(overlays.has(name));
          return Number(covers ? covers(set, area) : set === 'ft-v3' ? !blocked : area[1][1] > 400);
        }
      }
      assert.ok([DEPTH_LINE, DEPTH_LINE_INDEX].includes(layer), layer);
      queries.push(area);
      if (covers) return Number(layer === DEPTH_LINE_INDEX && covers(calls.at(-1).set, area));
      return layer === DEPTH_LINE_INDEX && (area[1][1] > 400 || area[0][1] < 282 || edge(area) || calls.at(-1)?.set === 'ft-v3' && !blocked) ? 1 : 0;
    },
    setOverlay(key, value) {
      if (!value) { overlays.delete(key); return; }
      // MapLibre consumes the initial data too. An opacity edit keeps the existing source.
      if (key === 'depth-contours' && value.syncLineOpacity && !overlays.has(key))
        calls.push(value.sources[DEPTH_CONTOURS_SOURCE].data);
      overlays.set(key, value);
    },
    setData(key, data) { if (key === DEPTH_CONTOURS_SOURCE) calls.push(data); },
  };
  const reference = contourReferenceOf(pins, refFiles);
  publishedChartFiles.value = startFeet === 'unknown' ? {region: id, files: null}
    : startFeet ? {region: id, files: refFiles.slice(0, 2)} : {region: id, files: refFiles, reference};
  const fetchFn = async (url, init) => {
    const path = new URL(url).pathname.split('/').at(-1);
    requests.push(path);
    if (answer) return answer(path, init);
    if (path === id + '.json') return pointer(ptr);
    const ref = REFERENCE_FILES.includes(path);
    const file = ref ? ft : m;
    const value = path.includes('overview') ? {...file, features: []} : file;
    const payload = await transform(value, ref);
    return payload instanceof Response ? payload : new Response(textBytes(payload));
  };
  const layer = createDepthContours({engine: signal(e), fetchFn, host, page: () => location.href,
    palette: () => sentinel, now});
  const settle = async (condition, turns = 100) => {
    for (let i = 0; i < turns && !condition(); i++) await new Promise(r => setTimeout(r, 2));
    assert.ok(condition(), JSON.stringify({state: contourState.value.status, requests}));
  };
  const event = type => [...listeners.get(type) ?? []].forEach(listener => listener());
  const detent = top => { sheet = top; doc.dispatchEvent(new Event('transitionend')); };
  t.after(() => { layer.destroy(); publishedChartFiles.value = null; camera.value = null; });
  // A test can leave the optional overview unresolved through its 250 ms join window.
  await settle(() => ['drawn', 'failed'].includes(contourState.value.status), mobile && !full ? 400 : 100);
  return {layer, m, ft, requests, calls, queries, event, detent, settle, overlays, cover, engine: e, host};
}

test('an actual vertical sheet transition can prepare the destination before its first moving frame', async t => {
  const {event, detent, requests, settle, cover, engine} = await pairedChart(t, {mobile: true});
  let painted = 0;
  engine.redraw = () => { painted++; };
  event('idle'); await settle(() => requests.length === 4); await flush(); event('idle');
  const prior = ['KeyframeEffect', 'DOMMatrixReadOnly', 'getComputedStyle'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  t.after(() => {
    for (const [name, prop] of prior) {
      if (prop) Object.defineProperty(globalThis, name, prop); else delete globalThis[name];
    }
  });
  globalThis.KeyframeEffect = class {
    target = cover;
    getKeyframes() { return [{transform: 'translateY(282px)'}]; }
  };
  globalThis.DOMMatrixReadOnly = class { is2D = true; a = 1; d = 1; f = 504; };
  globalThis.getComputedStyle = () => ({transform: 'matrix(1, 0, 0, 1, 0, 504)'});
  const motion = {playState: 'running', transitionProperty: 'opacity', effect: new KeyframeEffect()};
  cover.getAnimations = () => [motion];
  detent(587); assert.equal(contourState.value.set, 'm-v1', 'an unrelated animation cannot select a chart');
  motion.transitionProperty = 'transform';
  detent(587); await flush();
  assert.equal(contourState.value.set, 'ft-v3');
  assert.equal(painted, 0, 'let the sheet and ordinary map frame run together');
  motion.playState = 'finished';
  detent(365); event('idle'); detent(587); event('idle');
  assert.equal(contourState.value.set, 'm-v1');
  detent(365); await flush();
  assert.equal(painted, 1, 'an immediate change must paint before the next frame');
  detent(587); event('idle'); detent(365); event('movestart'); await flush();
  assert.equal(painted, 1, 'movement cancels a pending redraw');
});

test('Morro has exactly one visible pair of strokes during the first paint and a second opening', async t => {
  const {event, detent, settle, requests, overlays, calls} = await pairedChart(t, {mobile: true});
  const standby = 'depth-reference-strokes';
  const check = (id, on) => {
    const overlay = overlays.get(id);
    const strokes = overlay.layers.filter(l => [DEPTH_LINE, DEPTH_LINE_INDEX].some(k => l.id.endsWith(k)));
    assert.equal(strokes.length, 2);
    const edits = overlay.themePaint(sentinel);
    for (const l of strokes) {
      assert.equal(l.paint['line-opacity'] !== 0, on);
      assert.deepEqual(edits.find(v => v.layer === l.id && v.property === 'line-opacity').value, l.paint['line-opacity']);
    }
    if (id === standby) {
      assert.equal(overlay.layers.length, 2, 'no extra hit, label, survey edge or fill');
      assert.equal(overlay.sources[standby].data.set, 'ft-v3');
      if (on) assert.deepEqual(overlay.sources[standby].data.features, calls.at(-1).features);
    }
  };
  event('idle'); await settle(() => requests.length === 4); await flush();
  assert.ok(overlays.has(standby), 'prepare the checked strokes while the metre chart still covers the opening');
  for (let i = 0; i < 2; i++) {
    check(standby, false); check('depth-contours', true);
    detent(365);
    assert.equal(contourState.value.set, 'ft-v3');
    check(standby, true); check('depth-contours', false);
    event('idle');
    check(standby, false); check('depth-contours', true);
    detent(587);
    assert.equal(contourState.value.set, 'm-v1');
    event('idle');
  }
  assert.equal(requests.length, 4);
  const saved = layers.value;
  t.after(() => { layers.value = saved; });
  detent(365); layers.value = [...saved, 'lines-off']; event('idle');
  assert.equal(overlays.size, 0, 'a late idle cannot bring either set back');
});

for (const change of ['same', 'lowered', 'expired', 'movestart', 'resize', 'new list', 'closed']) {
  test(`Depth off at a settled phone opening, then ${change}`, async t => {
    let now = Date.parse(TODAY);
    const {event, detent, settle, layer, requests, overlays, calls, ft, m} = await pairedChart(t, {mobile: true, now: () => now});
    const saved = layers.peek();
    t.after(() => { layers.value = saved; });
    event('idle'); await settle(() => overlays.has('depth-reference-strokes')); event('idle');
    detent(365); await settle(() => contourState.value.set === 'ft-v3'); event('idle');
    const count = calls.length;
    const line = ft.features.find(f => f.properties.depth_ft === 5).properties;
    assert.ok(layer.pick.mark(DEPTH_HIT, line));
    layers.value = [...saved, 'lines-off'];
    event('idle');
    assert.equal(contourState.value.status, 'idle');
    assert.equal(overlays.has('depth-contours'), false);
    assert.equal(layer.pick.mark(DEPTH_HIT, line), null);
    for (const id of ['depth-reference-strokes', 'depth-metre-strokes']) {
      const hidden = overlays.get(id);
      assert.ok(hidden, 'keep the checked source through a stationary toggle');
      assert.equal(hidden.layers.length, 2);
      for (const l of hidden.layers) {
        assert.equal(l.type, 'line');
        assert.equal(l.paint['line-opacity'], 0);
        assert.equal(hidden.themePaint(sentinel).find(e => e.layer === l.id && e.property === 'line-opacity').value, 0);
      }
    }
    if (change === 'new list') publishedChartFiles.value = {region: 'morro-bay', files: []};
    if (change === 'closed') layer.destroy();
    if (change === 'movestart' || change === 'resize') event(change);
    if (['new list', 'closed', 'movestart', 'resize'].includes(change))
      assert.equal(overlays.size, 0, 'changing the chart discards even the transparent strokes');
    if (change === 'new list' || change === 'closed') return;
    if (change === 'lowered') detent(587);
    if (change === 'expired') now = Date.parse([ft, m].map(doc => doc.provenance.review_expires).sort()[0]) + 86400000;
    layers.value = saved;
    if (change === 'expired') {
      event('idle'); await flush();
      assert.equal(contourState.value.status, 'withheld');
      assert.equal(overlays.size, 0, 'neither expired document can paint again');
      return;
    }
    const feet = change === 'same';
    assert.equal(contourState.value.set, feet ? 'ft-v3' : 'm-v1', 'choose before waiting for the map worker');
    if (feet || change === 'lowered') {
      const id = feet ? 'depth-reference-strokes' : 'depth-metre-strokes';
      assert.ok(overlays.get(id).layers.every(l => l.paint['line-opacity'] !== 0), 'immediate ink');
      assert.equal(calls.length, count + 1, 'only the selected foreground is installed');
      event('idle');
      assert.ok(overlays.get(id).layers.every(l => l.paint['line-opacity'] === 0));
    }
    assert.equal(requests.length, 4, 'works with no further file or pointer reads');
    if (feet) {
      assert.ok(layer.pick.mark(DEPTH_HIT, line));
      layers.value = [...saved, 'lines-off']; event('idle'); layers.value = saved;
      assert.equal(contourState.value.set, 'ft-v3');
      assert.equal(calls.length, count + 2);
    }
  });
}

test('a moving map cannot carry a prepared Depth choice through an off/on toggle', async t => {
  const {event, engine, settle, overlays} = await pairedChart(t, {mobile: true});
  const saved = layers.peek();
  t.after(() => { layers.value = saved; });
  event('idle'); await settle(() => overlays.has('depth-reference-strokes')); event('idle');
  engine.view.busy = () => true;
  event('movestart');
  layers.value = [...saved, 'lines-off'];
  assert.equal(overlays.size, 0);
  layers.value = saved;
  assert.equal(contourState.value.set, 'm-v1');
  assert.deepEqual([...overlays.keys()], ['depth-contours']);
});

// AGE-3460 pass 120: after a camera change MapLibre can still be busy with the removed foreground when the toggle effect
// runs. Keep the checked feet once the map is idle at the same camera, so re-enabling skips a blank metre frame.
for (const then of ['idle', 'moved', 'early']) {
  test(`Depth off while the removed foreground is still drawing, then ${then}`, async t => {
    const {event, engine, detent, settle, overlays} = await pairedChart(t, {mobile: true});
    const saved = layers.peek();
    t.after(() => { layers.value = saved; });
    event('idle'); await settle(() => overlays.has('depth-reference-strokes')); event('idle');
    detent(365); await settle(() => contourState.value.set === 'ft-v3'); event('idle');
    engine.view.busy = () => true;
    layers.value = [...saved, 'lines-off'];
    engine.view.busy = () => false;
    if (then === 'moved') camera.value = {...camera.peek(), latitude: camera.peek().latitude + 0.001};
    if (then !== 'early') {
      event('idle');
      assert.equal(overlays.has('depth-reference-strokes'), then === 'idle');
    }
    layers.value = saved;
    assert.equal(contourState.value.set, then === 'idle' ? 'ft-v3' : 'm-v1', 'only a settled, unmoved map resumes feet');
  });
}

test('disabling while preparing does not install dormant strokes on a late completion', async t => {
  const delayed = Promise.withResolvers();
  const {event, requests, settle, overlays} = await pairedChart(t, {mobile: true,
    transform: async (data, ref) => { if (ref) await delayed.promise; return data; }});
  const saved = layers.peek();
  t.after(() => { layers.value = saved; });
  event('idle'); await settle(() => requests.includes(REFERENCE_FILES[0]));
  layers.value = [...saved, 'lines-off']; delayed.resolve();
  await settle(() => requests.length === 4); await flush(); event('idle');
  assert.equal(contourState.value.status, 'idle');
  assert.equal(overlays.size, 0);
});

test('an unchecked response cannot prepare strokes after the layer closes', async t => {
  const delayed = Promise.withResolvers();
  const {event, requests, settle, overlays, layer} = await pairedChart(t, {mobile: true,
    transform: async (data, ref) => { if (ref) await delayed.promise; return data; }});
  event('idle'); await settle(() => requests.includes(REFERENCE_FILES[0]));
  assert.deepEqual([...overlays.keys()], ['depth-contours']);
  layer.destroy(); delayed.resolve(); await flush();
  assert.equal(overlays.has('depth-reference-strokes'), false);
});

test('lowering Layers at Monterey’s 280 ft and Humboldt’s 300 ft positions never unloads the visible chart', async t => {
  const {calls, event, detent, requests, settle} = await pairedChart(t, {mobile: true,
    covers: set => set === 'ft-v3'});
  event('idle');
  await settle(() => contourState.value.set === 'ft-v3');
  event('idle');
  detent(365);
  // Re-enable while raised. Any measurement of the original opening is gone.
  const saved = layers.value;
  t.after(() => { layers.value = saved; });
  layers.value = [...saved, 'lines-off']; layers.value = saved;
  event('idle'); await settle(() => contourState.value.set === 'ft-v3'); event('idle');
  const n = calls.length;
  for (const edge of [424, 571, 586, 587, 611]) {
    detent(edge);
    assert.equal(contourState.value.set, 'ft-v3', 'the reference still paints the chart');
    event('idle');
  }
  assert.equal(calls.length, n, 'no extra trip to the renderer or gap in the labels');
  assert.equal(requests.length, 4);
});

test('Point Arena restores metres once when both charts miss and can lower back to feet', async t => {
  const {calls, event, detent, settle} = await pairedChart(t, {mobile: true,
    covers: (set, area) => set === 'ft-v3' && area[1][1] >= 380});
  event('idle'); await settle(() => contourState.value.set === 'ft-v3'); event('idle');
  for (const edge of [379, 371, 365]) { detent(edge); event('idle'); event('idle'); }
  assert.deepEqual(calls.map(c => c.set), ['m-v1', 'ft-v3', 'm-v1']);
  for (const edge of [432, 586, 587]) { detent(edge); event('idle'); }
  assert.deepEqual(calls.map(c => c.set), ['m-v1', 'ft-v3', 'm-v1', 'ft-v3']);
});

test('an interrupted switch cannot leave the main chart transparent after its zoom tier changes', async t => {
  const {event, detent, requests, settle, overlays} = await pairedChart(t, {mobile: true});
  event('idle'); await settle(() => requests.length === 4); await flush(); event('idle');
  detent(365); event('idle');
  detent(587);
  camera.value = {...camera.value, zoom: 16.75};
  event('idle');
  const lines = overlays.get('depth-contours').layers.filter(l => [DEPTH_LINE, DEPTH_LINE_INDEX].includes(l.id));
  assert.ok(lines.length === 2 && lines.every(l => l.paint['line-opacity'] !== 0));
});

test('after startup recovery Retry region details keeps a raised chart through a fresh pointer check', async t => {
  const {ptr, id, m, ft, pins} = paired();
  const retry = Promise.withResolvers();
  let checking = false;
  const {event, detent, requests, settle, calls} = await pairedChart(t, {
    mobile: true, startFeet: 'unknown',
    answer(path) {
      if (path === 'region.json') return Response.json({id, chart_files: refFiles, contour_reference: pins});
      if (path === id + '.json') return checking ? retry.promise : Response.json(ptr);
      return Response.json(REFERENCE_FILES.includes(path) ? ft : m);
    },
  });
  assert.equal(contourState.value.set, 'm-v1');
  event('idle'); detent(365);
  await settle(() => contourState.value.set === 'ft-v3');
  assert.deepEqual(requests.filter(x => x === 'region.json'), ['region.json']);
  assert.equal(publishedChartFiles.peek().files, null, 'a detail check does not publish other layers');
  const count = requests.length;
  checking = true;
  publishedChartFiles.value = {region: id, files: [...refFiles], reference: {...pins}};
  assert.equal(contourState.value.set, 'ft-v3', 'Retry must not clear the only exposed contour');
  event('idle');
  retry.resolve(Response.json(ptr));
  await flush(); event('idle');
  assert.deepEqual(requests.slice(count), [id + '.json'], 'only the renewed pointer, no double geometry download');
  assert.equal(contourState.value.set, 'ft-v3');
  assert.deepEqual(calls.map(v => v.set), ['m-v1', 'ft-v3']);
});

for (const fault of ['held', 'superseded', 'rights', 'dropped', 'expired', 'midnight', 'different pins', 'invalid list', 'late']) {
  test(`Retry after a checked chart does not retain an ineligible reference: ${fault}`, async t => {
    const {id, pins, ptr} = paired();
    let clock = Date.parse(TODAY), checking = false;
    const retry = Promise.withResolvers();
    const {event, detent, requests, settle} = await pairedChart(t, {mobile: true, now: () => clock,
      pointer: p => checking ? retry.promise : Response.json(p)});
    event('idle'); detent(365);
    await settle(() => contourState.value.set === 'ft-v3');
    const count = requests.length;
    checking = true;
    const fresh = {...pins};
    if (fault === 'different pins') fresh.feet_overview = '1'.repeat(64);
    if (fault === 'expired') clock = Date.parse('2027-10-21');
    publishedChartFiles.value = {region: id, files: refFiles, reference: fault === 'invalid list' ? 'invalid' : fresh};
    if (['different pins', 'expired', 'invalid list'].includes(fault)) {
      assert.equal(contourState.value.status, 'loading');
      assert.equal(requests[count], 'depth-contours.geojson');
      retry.resolve(Response.json(ptr));
      await settle(() => contourState.value.status !== 'loading');
      assert.equal(contourState.value.status, fault === 'expired' ? 'withheld' : fault === 'invalid list' ? 'failed' : 'drawn');
      assert.notEqual(contourState.value.set, 'ft-v3');
      return;
    }
    assert.deepEqual(requests.slice(count), [id + '.json']);
    if (fault === 'late') {
      checking = false;
      publishedChartFiles.value = {region: id, files: [...refFiles], reference: {...pins}};
      await flush();
    }
    if (fault === 'held' || fault === 'late') ptr.previous.publication_held = true;
    if (fault === 'superseded') ptr.generation = '2'.repeat(64);
    if (fault === 'rights') ptr.sources[0].rights.public_display = 'denied';
    if (fault === 'midnight') clock = Date.parse('2027-10-21');
    retry.resolve(fault === 'dropped' ? new Response(null, {status: 503}) : Response.json(ptr));
    await flush(); event('idle');
    if (fault === 'late') assert.equal(contourState.value.set, 'ft-v3');
    else assert.equal(contourState.value.status, 'failed');
  });
}

test('a new pack with identical pins must still prove the committed files', async t => {
  const {id, pins} = paired(), reads = [];
  const {event, detent, settle} = await pairedChart(t, {mobile: true});
  event('idle'); detent(365);
  await settle(() => contourState.value.set === 'ft-v3');
  publishedChartFiles.value = {region: id, files: refFiles, reference: {...pins},
    saved: {pins, rollback: false, async read(name) { reads.push(name); return undefined; }}};
  await settle(() => contourState.value.status === 'failed');
  assert.deepEqual(reads, ['depth-contours.geojson']);
});

for (const scenario of ['upgrade', 'rollback', 'missing', 'altered', 'held']) {
  test(`post-save detail reads committed forms and still checks eligibility: ${scenario}`, async t => {
    const {id, ptr, m, ft, pins} = paired(), rollback = scenario === 'rollback';
    const reads = [];
    let saved = false;
    const {requests, settle, event, detent} = await pairedChart(t, {
      mobile: true, startFeet: !rollback,
      answer(path) {
        if (path === id + '.json') {
          const p = saved === rollback ? pointer('v1') : ptr;
          return Response.json(saved && scenario === 'held' ? {...p, publication_held: true} : p);
        }
        // Network still answers with the old primary after a verified save.
        return Response.json(rollback ? m : ft);
      },
    });
    const count = requests.length;
    saved = true;
    publishedChartFiles.value = {region: id, files: rollback ? refFiles.slice(0, 2) : refFiles, reference: rollback ? undefined : pins,
      saved: {pins, rollback, async read(name) {
        reads.push(name);
        if (scenario === 'missing') return undefined;
        if (scenario === 'altered') return Response.json({...m, stale: true});
        return Response.json(rollback || REFERENCE_FILES.includes(name) ? ft : m);
      }}};
    await settle(() => contourState.value.status !== 'loading');
    if (scenario === 'upgrade') {
      assert.equal(contourState.value.set, 'm-v1');
      event('idle'); detent(365);
      await settle(() => contourState.value.set === 'ft-v3');
    } else if (rollback) assert.equal(contourState.value.set, 'ft-v3');
    else assert.equal(contourState.value.status, 'failed');
    assert.deepEqual(requests.slice(count).filter(path => path.endsWith('.geojson')), []);
    assert.deepEqual(reads, scenario === 'upgrade' ? ['depth-contours.geojson', 'depth-reference.geojson'] : ['depth-contours.geojson']);
  });
}

for (const slot of ['primary', 'reference', 'rollback']) {
  for (const fault of ['once', 'persistent', 'held', 'unrelated', 'expired', 'new hold']) {
    test(`after Save, recheck only a verified adjacent pointer once: ${slot} / ${fault}`, async t => {
      const {id, ptr, m, ft, pins} = paired(), rollback = slot === 'rollback';
      const stale = rollback ? ptr : pointer('v1'), fresh = rollback ? pointer('v1') : ptr;
      let saved = false, pointers = 0, clock = Date.parse(TODAY);
      const reads = [], cache = [], at = slot === 'reference' ? 2 : 1;
      const {requests, event, detent, settle} = await pairedChart(t, {
        startFeet: !rollback, now: () => clock,
        answer(path, init) {
          if (path !== id + '.json') return Response.json(rollback ? m : ft);
          if (!saved) return Response.json(stale);
          cache.push(init.cache);
          ++pointers;
          if (pointers < at) return Response.json(fresh);
          if (pointers > at) {
            return Response.json(fault === 'persistent' ? stale : fault === 'new hold' ? {...fresh, publication_held: true} : fresh);
          }
          if (fault === 'expired') clock = Date.parse('2027-10-21');
          return Response.json(fault === 'held' ? {...stale, publication_held: true}
            : fault === 'unrelated' ? {...stale, generation: '4'.repeat(64)} : stale);
        },
      });
      const before = requests.length;
      saved = true;
      publishedChartFiles.value = {region: id, files: rollback ? refFiles.slice(0, 2) : refFiles, reference: rollback ? undefined : pins,
        saved: {pins, rollback, async read(name) {
          reads.push(name);
          return Response.json(rollback || REFERENCE_FILES.includes(name) ? ft : m);
        }}};
      await settle(() => contourState.value.status !== 'loading');
      if (slot === 'reference') {
        assert.equal(contourState.value.set, 'm-v1');
        event('idle'); detent(365); event('idle');
        await settle(() => pointers >= at); await flush();
      }
      const retried = ['once', 'persistent', 'new hold'].includes(fault);
      assert.equal(pointers, at + Number(retried), 'one fresh pointer only for an eligible adjacent generation');
      assert.deepEqual(cache, [...Array(at).fill('no-cache'), ...retried ? ['reload'] : []]);
      if (fault === 'once') assert.equal(contourState.value.set, slot === 'primary' ? 'm-v1' : 'ft-v3');
      else if (slot === 'reference') assert.equal(contourState.value.set, 'm-v1');
      else assert.equal(contourState.value.status, 'failed');
      assert.deepEqual(requests.slice(before).filter(p => p.endsWith('.geojson')), []);
      assert.deepEqual(reads, slot === 'reference' ? [refFiles[0], REFERENCE_FILES[0]] : [refFiles[0]]);
    });
  }
}

test('a verified same-region save invalidates a rejected detail, even with identical pins', async t => {
  let saved = false;
  const {event, detent, requests, settle} = await pairedChart(t, {
    mobile: true, transform: doc => saved ? doc : {...doc, stale: true},
  });
  assert.equal(contourState.value.status, 'failed');
  saved = true;
  const offer = publishedChartFiles.peek();
  publishedChartFiles.value = {...offer, reference: {...offer.reference}};
  await settle(() => contourState.value.set === 'm-v1');
  event('idle'); detent(365);
  await settle(() => contourState.value.set === 'ft-v3');
  assert.equal(requests.filter(x => x === 'depth-contours.geojson').length, 2);
  assert.equal(requests.filter(x => x === 'depth-reference.geojson').length, 1);
});

// Monterey and Bodega add a new survey with metres. The prior pointer can
// identify the old release, but cannot authorize a single new line.
for (const transition of ['zoom', 'save', 'retry']) {
  for (const answer of ['current', 'persistent', 'denied', 'held', 'unrelated', 'source absent']) {
    test(`new survey during ${transition} waits for its own eligible pointer: ${answer}`, async t => {
      const {id, ptr, pins, m, ft} = paired(), old = pointer('v1'), extra = 'new-grid';
      ptr.sources.push({...ptr.sources[0], id: extra});
      const bands = ptr.detail_summary.depth_bands;
      bands.push({...bands[0], source_id: extra});
      m.provenance.sources[0].source_id = extra;
      for (const feature of m.features) feature.properties.source_id = extra;
      pins.metre = pin(m);
      pins.metre_overview = pin({...m, features: []});
      assert.equal(currentPair(id, ptr, pins, m), true);
      assert.equal(currentPair(id, ptr, pins, ft), true);
      const retry = transition === 'retry', zoom = transition === 'zoom', delayed = Promise.withResolvers();
      const checks = [];
      let changed = false;
      const {event, detent, settle, requests} = await pairedChart(t, {
        mobile: true, startFeet: retry ? 'unknown' : true, full: !zoom,
        answer(path, init) {
          if (path === 'region.json') return Response.json({id, chart_files: refFiles, contour_reference: pins});
          if (path === id + '.json') {
            if (!changed) return Response.json(retry ? ptr : old);
            checks.push(init.cache);
            if (checks.length === 1) {
              if (answer === 'denied') old.sources[0].rights.public_display = 'denied';
              if (answer === 'held') old.publication_held = true;
              if (answer === 'unrelated') old.generation = 'e'.repeat(64);
              return Response.json(old);
            }
            return checks.length === 2 ? delayed.promise : Response.json(ptr);
          }
          const doc = !retry && !changed || REFERENCE_FILES.includes(path) ? ft : m;
          return Response.json(path.includes('overview') ? {...doc, features: []} : doc);
        },
      });
      if (retry) {
        event('idle'); detent(365);
        await settle(() => contourState.value.set === 'ft-v3');
      }
      const count = requests.length;
      changed = true;
      if (zoom) camera.value = {...camera.value, zoom: 17.5};
      else publishedChartFiles.value = {region: id, files: refFiles, reference: {...pins},
        ...retry ? {} : {saved: {pins, rollback: false, async read(name) { return Response.json(REFERENCE_FILES.includes(name) ? ft : m); }}}};
      await settle(() => checks.length === 2 || contourState.value.status === 'failed');
      assert.notEqual(contourState.value.set, 'm-v1', 'the old pointer can never authorize the new survey');
      const blocked = ['denied', 'held', 'unrelated'].includes(answer);
      assert.deepEqual(checks, blocked ? ['no-cache'] : ['no-cache', 'reload']);
      assert.deepEqual(requests.slice(count).filter(p => p.endsWith('.geojson')), zoom ? [refFiles[0]] : []);
      if (!blocked) {
        const missing = pointer('v1_1-prev-v1');
        delayed.resolve(Response.json(answer === 'persistent' ? old : answer === 'source absent' ? missing : ptr));
        await flush();
      }
      if (answer === 'current') assert.equal(contourState.value.set, retry ? 'ft-v3' : 'm-v1');
      else assert.equal(contourState.value.status, 'failed');
    });
  }
}

for (const direction of ['upgrade', 'rollback']) {
  for (const fault of ['stale index', 'stale pointer', 'held', 'wrong bytes', null]) {
    test(`first zoom into detail across ${direction} checks the new listing, bytes and pointer: ${fault ?? 'aligned'}`, async t => {
      const {ptr, id, m, ft, pins} = paired(), original = pointer('v1');
      const startFeet = direction === 'upgrade';
      let changed = false;
      const {event, detent, requests, calls, settle} = await pairedChart(t, {
        startFeet, full: false, mobile: true,
        answer(path, init) {
          const feet = changed ? !startFeet : startFeet;
          if (path === 'region.json') {
            assert.ok(['no-cache', 'reload'].includes(init.cache));
            const old = fault === 'stale index' ? !feet : feet;
            return Response.json(old ? {id, chart_files: refFiles.slice(0, 2)}
              : {id, chart_files: refFiles, contour_reference: pins});
          }
          if (path === id + '.json') {
            const current = changed && fault === 'stale pointer' ? !feet : feet;
            const p = current ? original : ptr;
            return Response.json(changed && fault === 'held' ? {...p, publication_held: true} : p);
          }
          const file = feet || REFERENCE_FILES.includes(path) ? ft : m;
          return Response.json(path.includes('overview') ? {...file, features: []} : fault === 'wrong bytes' ? {...file, stale: true} : file);
        },
      });
      assert.equal(contourState.value.set, startFeet ? 'ft-v3' : 'm-v1');
      changed = true;
      camera.value = {...camera.value, zoom: 17.19};
      // The old overview can redraw at a new tier while detail is still in flight.
      await settle(() => contourState.value.status === 'failed' || calls.some(c => c.features.length));
      if (fault) {
        assert.equal(contourState.value.status, 'failed');
        assert.ok(calls.every(c => !c.features.length), 'never paint mixed files');
        return;
      }
      assert.equal(contourState.value.set, startFeet ? 'm-v1' : 'ft-v3');
      assert.equal(requests.filter(x => x === 'region.json').length, 1);
      event('idle'); detent(365);
      await settle(() => contourState.value.set === 'ft-v3');
      assert.equal(requests.filter(x => x === 'depth-reference.geojson').length, startFeet ? 1 : 0);
      const count = requests.length, old = layers.peek();
      layers.value = [...old, 'lines-off']; layers.value = old; event('idle');
      await settle(() => contourState.value.set === 'ft-v3');
      assert.equal(requests.length, count, 'offline toggle uses the same verified files');
      // A feet-only visit opened its newer saved metres offline. On reconnect
      // an exact rollback save must replace that cached primary even though
      // both the initial and the committed lists have no reference field.
      if (startFeet) {
        changed = false;
        publishedChartFiles.value = {region: id, files: refFiles.slice(0, 2)};
        await settle(() => requests.length > count && contourState.value.set === 'ft-v3');
        assert.deepEqual(requests.slice(count), ['depth-contours.geojson', id + '.json']);
      }
    });
  }
}

for (const direction of ['upgrade', 'rollback']) {
  for (const answer of ['current', 'stale', 'invalid', 'foreign', 'held', 'wrong digest', 'held pointer']) {
    test(`a single stale listing on first zoom into ${direction} still needs a checked replacement: ${answer}`, async t => {
      const {id, ptr, pins, m, ft} = paired(), upgrade = direction === 'upgrade';
      const pairedList = {id, chart_files: refFiles, contour_reference: pins}, plain = {id, chart_files: refFiles.slice(0, 2)};
      let moved = false;
      const indexes = [];
      const {requests, settle, calls} = await pairedChart(t, {startFeet: upgrade, full: false, mobile: true,
        answer(path, init) {
          const feet = moved ? !upgrade : upgrade;
          if (path === 'region.json') {
            indexes.push(init.cache);
            const stale = upgrade ? plain : pairedList;
            if (answer === 'invalid') return Response.json({...stale, chart_files: refFiles.slice(0, 1)});
            if (answer === 'foreign') return Response.json({...stale, id: 'elsewhere'});
            if (answer === 'held') return Response.json({...stale, publication_held: true});
            if (indexes.length === 1 || answer === 'stale') return Response.json(stale);
            return Response.json(feet ? plain : pairedList);
          }
          if (path === id + '.json') {
            const p = feet ? pointer('v1') : ptr;
            return Response.json(moved && answer === 'held pointer' ? {...p, publication_held: true} : p);
          }
          const doc = feet || REFERENCE_FILES.includes(path) ? ft : m;
          return Response.json(path.includes('overview') ? {...doc, features: []}
            : answer === 'wrong digest' ? {...doc, altered: true} : doc);
        },
      });
      assert.equal(contourState.value.set, upgrade ? 'ft-v3' : 'm-v1');
      moved = true;
      camera.value = {...camera.value, zoom: 18};
      await settle(() => contourState.value.status === 'failed' || calls.some(c => c.features.length));
      if (answer === 'current') assert.equal(contourState.value.set, upgrade ? 'm-v1' : 'ft-v3');
      else {
        assert.equal(contourState.value.status, 'failed');
        assert.ok(calls.every(c => !c.features.length));
      }
      if (upgrade ? answer === 'held pointer' : answer === 'wrong digest') assert.deepEqual(indexes, []);
      else if (['invalid', 'foreign', 'held'].includes(answer)) assert.deepEqual(indexes, ['no-cache']);
      else assert.deepEqual(indexes, ['no-cache', 'reload']);
      assert.equal(requests.filter(x => x === 'depth-contours.geojson').length, 1);
    });
  }
}

for (const second of ['current', 'old', 'held']) {
  test(`a stale speculative pointer gets one fresh eligibility read on a real miss: ${second}`, async t => {
    let reads = 0;
    const {event, detent, requests, settle} = await pairedChart(t, {
      mobile: true, pointer: p => {
        ++reads;
        if (reads === 2 || reads > 2 && second === 'old') return Response.json(pointer('v1'));
        if (reads > 2 && second === 'held') p.previous.publication_held = true;
        return Response.json(p);
      },
    });
    event('idle'); await settle(() => reads === 2); await flush();
    event('idle'); assert.equal(reads, 2, 'no speculative loop');
    detent(365);
    await settle(() => reads === 3); await flush();
    assert.equal(contourState.value.set, second === 'current' ? 'ft-v3' : 'm-v1');
    event('idle'); event('idle'); await flush();
    assert.equal(reads, 3);
    assert.equal(requests.filter(p => p === 'depth-reference.geojson').length, 1);
  });
}

test('Bodega first use and Boat view keep the original camera across peek, Layers, peek', async t => {
  const {layer, m, ft, requests, calls, queries, event, detent, settle} = await pairedChart(t);
  const mark = f => layer.pick.mark(DEPTH_HIT, f.properties)?.reading;
  assert.equal(contourState.value.set, 'm-v1');
  event('idle');
  assert.deepEqual(requests, ['depth-contours.geojson', 'morro-bay.json']);
  assert.match(mark(m.features[1]), /5 m below/);
  detent(365);
  await settle(() => contourState.value.set === 'ft-v3');
  assert.equal(calls.at(-1).set, 'ft-v3');
  assert.ok(calls.at(-1).features.every(f => f.properties.tier === 'z15'));
  assert.match(mark(ft.features[2]), /5 ft below/);
  assert.equal(mark(m.features[1]), undefined);
  assert.deepEqual(queries.at(-1), [[.5, 298.5], [389.5, 364.5]]);
  event('idle');
  assert.deepEqual(queries.at(-1), [[0, 298], [390, 365]]);
  detent(611);
  assert.equal(contourState.value.set, 'm-v1');
  assert.equal(calls.at(-1).set, 'm-v1');
  event('idle'); detent(365);
  assert.equal(contourState.value.set, 'ft-v3');
  event('movestart');
  assert.equal(contourState.value.set, 'm-v1');
  assert.equal(requests.filter(f => f === REFERENCE_FILES[0]).length, 1);
});

test('Morro Layers keeps the visible feet chart as the last six pixels close', async t => {
  const {calls, detent, event, ft, layer, queries, requests, settle} = await pairedChart(t, {mobile: true});
  event('idle');
  await settle(() => requests.length === 4); await flush();
  // The colour transition ends while the sheet is still moving. The feet
  // source is already visible when the last, smaller opening is measured.
  detent(371.11);
  await settle(() => contourState.value.set === 'ft-v3');
  detent(365);
  assert.equal(contourState.value.set, 'ft-v3');
  assert.deepEqual(queries.at(-1), [[0, 298], [390, 365]]);
  assert.match(layer.pick.mark(DEPTH_HIT, ft.features[2].properties).reading, /5 ft below/);
  for (let i = 0; i < 3; i++) event('idle');
  assert.deepEqual(calls.map(v => v.set), ['m-v1', 'ft-v3'], 'no intervening empty metre frame');
  detent(587);
  assert.equal(contourState.value.set, 'm-v1', 'newly exposed water gets the metre chart first');
  assert.equal(requests.length, 4);
});

test('a narrower opening still checks the feet strokes and stops if both charts miss', async t => {
  const {calls, detent, event, queries, settle} = await pairedChart(t, {blocked: true, edge: area => area[1][1] === 371});
  event('idle'); detent(371);
  await settle(() => contourState.value.set === 'ft-v3');
  event('idle');
  assert.equal(contourState.value.set, 'ft-v3');
  detent(365);
  assert.deepEqual(queries.at(-1), [[0, 298], [390, 365]]);
  assert.equal(contourState.value.set, 'm-v1');
  for (let i = 0; i < 4; i++) event('idle');
  assert.deepEqual(calls.map(v => v.set), ['m-v1', 'ft-v3', 'm-v1']);
});

test('shrinking the opening cannot retain expired feet', async t => {
  let clock = Date.parse(TODAY);
  const {detent, event, settle} = await pairedChart(t, {now: () => clock});
  event('idle'); detent(371);
  await settle(() => contourState.value.set === 'ft-v3');
  clock = Date.parse('2027-10-21');
  detent(365);
  assert.notEqual(contourState.value.set, 'ft-v3');
});

test('a paired phone can raise Layers for the first time after an offline disconnect', async t => {
  let offline = false;
  const {event, detent, settle, calls, requests} = await pairedChart(t, {mobile: true,
    transform: doc => { if (offline) throw new Error('offline'); return doc; },
  });
  assert.equal(requests.length, 2, 'metres settle first');
  event('idle'); event('idle');
  await settle(() => requests.length === 4); await flush();
  assert.deepEqual(calls.map(v => v.set), ['m-v1']);
  offline = true;
  detent(365);
  await settle(() => contourState.value.set === 'ft-v3');
  event('idle'); detent(587);
  assert.equal(contourState.value.set, 'm-v1');
  assert.equal(requests.length, 4);
});

for (const drop of ['file', 'pointer', 'both']) {
  test(`interrupted phone preparation leaves the first demand available: ${drop}`, async t => {
    let clock = Date.parse(TODAY), files = 0, pointers = 0;
    const {event, detent, settle, requests} = await pairedChart(t, {mobile: true, now: () => clock,
      transform: (doc, ref) => {
        if (ref && ++files <= (drop === 'both' ? 2 : drop === 'file' ? 1 : 0)) throw new TypeError('disconnected');
        return doc;
      },
      pointer: ptr => {
        if (++pointers === 2 && drop === 'pointer') throw new TypeError('disconnected');
        return new Response(textBytes(ptr));
      },
    });
    event('idle');
    await settle(() => requests.length === (drop === 'pointer' ? 4 : 3)); await flush();
    for (let i = 0; i < 5; i++) event('idle');
    assert.equal(files, 1, 'never repeat preparation');
    assert.equal(pointers, drop === 'pointer' ? 2 : 1);
    detent(365); await flush();
    if (drop === 'both') {
      assert.equal(files, 2, 'first demand starts immediately');
      clock += 59999; event('idle'); detent(587); detent(365);
      assert.equal(files, 2, 'a demand failure backs off even after a detent change');
      clock++; event('idle');
    }
    await settle(() => contourState.value.set === 'ft-v3');
    assert.equal(files, drop === 'pointer' ? 1 : drop === 'file' ? 2 : 3);
    assert.equal(pointers, drop === 'pointer' ? 3 : 2);
    detent(587); assert.equal(contourState.value.set, 'm-v1');
  });
}

test('phone overviews with both byte checks ready use one current pointer and still work offline', async t => {
  let disconnected = false;
  const {requests, calls, event, detent, settle} = await pairedChart(t, {mobile: true, full: false,
    pointer: ptr => {
      if (disconnected) throw new TypeError('no service');
      return Response.json(ptr);
    },
  });
  const expected = ['depth-contours-overview.geojson', 'depth-reference-overview.geojson', 'morro-bay.json'];
  assert.deepEqual(requests, expected);
  assert.deepEqual(calls.map(v => v.set), ['m-v1']);
  disconnected = true;
  event('idle'); detent(365);
  await settle(() => contourState.value.set === 'ft-v3');
  event('idle'); detent(587);
  assert.equal(contourState.value.set, 'm-v1');
  assert.deepEqual(requests, expected);
});

for (const fault of ['wrong reference', 'wrong primary', 'previous held', 'current held', 'wrong prior generation', 'rights withdrawn']) {
  test(`the shared phone overview check rejects ${fault}`, async t => {
    const {requests, calls, event, detent} = await pairedChart(t, {mobile: true, full: false,
      transform: (doc, ref) => fault === (ref ? 'wrong reference' : 'wrong primary') ? {...doc, changed: true} : doc,
      pointer: ptr => {
        if (fault === 'current held') ptr.publication_held = true;
        if (fault === 'previous held') ptr.previous.publication_held = true;
        if (fault === 'wrong prior generation') ptr.previous.generation = 'c'.repeat(64);
        if (fault === 'rights withdrawn') ptr.sources[0].rights.public_display = 'denied';
        return Response.json(ptr);
      },
    });
    event('idle'); detent(365); await flush();
    assert.equal(requests.filter(f => f === 'morro-bay.json').length, fault === 'wrong primary' ? 0 : 1);
    if (fault === 'wrong reference') assert.equal(contourState.value.set, 'm-v1');
    else assert.equal(contourState.value.status, 'failed');
    assert.deepEqual(calls.map(v => v.set), fault === 'wrong reference' ? ['m-v1'] : []);
  });
}

for (const held of [false, true]) {
  test(`a dropped phone overview gets one real demand read with a fresh pointer, held=${held}`, async t => {
    let files = 0, pointers = 0;
    const {event, detent, settle, calls} = await pairedChart(t, {mobile: true, full: false,
      transform: (doc, ref) => ref && !files++ ? new Response(null, {status: 503}) : doc,
      pointer: ptr => {
        if (++pointers === 2 && held) ptr.previous.publication_held = true;
        return Response.json(ptr);
      },
    });
    event('idle'); await flush(); event('idle');
    assert.deepEqual([files, pointers], [1, 1]);
    assert.equal(contourState.value.set, 'm-v1');
    detent(365);
    await settle(() => pointers === 2); await flush();
    event('idle'); event('idle');
    assert.deepEqual([files, pointers], [2, 2]);
    assert.equal(contourState.value.set, held ? 'm-v1' : 'ft-v3');
    if (held) assert.deepEqual(calls.map(v => v.set), ['m-v1']);
  });
}

for (const full of [false, true]) {
  for (const last of ['approved', 'prior', 'hold', 'unrelated']) {
    test(`a dropped preparation does not spend the single adjacent retry on ${full ? 'detail' : 'overview'}: ${last}`, async t => {
      // A late overview, like detail, must make a separate eligibility read.
      // Hold the actual file until metres have settled, then drop that read.
      const late = Promise.withResolvers();
      let checked = 0, release;
      const {event, detent, requests, settle} = await pairedChart(t, {mobile: true, full,
        transform: (doc, ref) => {
          if (full || !ref) return doc;
          release = () => late.resolve(doc);
          return late.promise;
        },
        pointer: ptr => {
          ++checked;
          if (checked === 2) return new Response(null, {status: 503});
          if (checked === 3 || checked > 3 && last === 'prior') return Response.json(pointer('v1'));
          if (checked > 3 && last === 'hold') ptr.previous.publication_held = true;
          if (checked > 3 && last === 'unrelated') ptr.generation = '4'.repeat(64);
          return Response.json(ptr);
        },
      });
      assert.equal(checked, 1);
      if (!full) release();
      event('idle'); await settle(() => checked === 2); await flush();
      event('idle'); assert.equal(checked, 2);
      detent(365); await flush();
      assert.equal(checked, 4);
      assert.equal(contourState.value.set, last === 'approved' ? 'ft-v3' : 'm-v1');
      event('idle'); detent(587); detent(365); event('idle'); await flush();
      assert.equal(checked, 4);
      assert.equal(requests.filter(p => REFERENCE_FILES.includes(p)).length, 1);
    });
  }
}

test('Layers raised during a dropped preparation gets one demand read and respects a new hold', async t => {
  const slow = Promise.withResolvers();
  let files = 0, n = 0;
  const {event, detent, settle, calls, requests} = await pairedChart(t, {mobile: true,
    transform: (doc, ref) => ref && !files++ ? slow.promise : doc,
    pointer: ptr => {
      if (++n > 1) ptr.previous.publication_held = true;
      return new Response(textBytes(ptr));
    },
  });
  event('idle'); detent(365); event('idle');
  assert.equal(files, 1);
  slow.reject(new TypeError('offline'));
  await settle(() => requests.length === 5); await flush();
  event('idle'); detent(587); detent(365);
  assert.equal(files, 2);
  assert.equal(requests.length, 5);
  assert.deepEqual(calls.map(v => v.set), ['m-v1']);
});

test('blank in both charts restores the primary and does not loop on its own idles', async t => {
  const {detent, event, settle, calls, requests} = await pairedChart(t, {blocked: true});
  event('idle'); detent(365);
  await settle(() => contourState.value.set === 'ft-v3');
  for (let i = 0; i < 6; i++) event('idle');
  assert.deepEqual(calls.map(v => v.set), ['m-v1', 'ft-v3', 'm-v1']);
  assert.equal(requests.length, 4);
});

test('stale reference or failed primary never substitutes a different chart', async t => {
  const {detent, event, settle, calls, requests} = await pairedChart(t, {transform: (doc, ref) => ref ? {...doc, stale: true} : doc});
  event('idle'); detent(365);
  await settle(() => requests.length === 3); await flush(); event('idle');
  assert.deepEqual(calls.map(v => v.set), ['m-v1']);
  assert.equal(contourState.value.set, 'm-v1');
});

test('an old feet response at the primary URL fails closed even with the shared style', async t => {
  const {calls, requests} = await pairedChart(t, {transform: () => paired().ft});
  assert.equal(contourState.value.status, 'failed');
  assert.deepEqual(calls, []);
  assert.deepEqual(requests, ['depth-contours.geojson', 'region.json'], 'no pointer or reference without an explicit rollback listing');
});

test('the matching overview is checked independently of the detail file', async t => {
  const {detent, event, settle, requests} = await pairedChart(t, {full: false});
  event('idle'); detent(365);
  await settle(() => contourState.value.set === 'ft-v3');
  assert.deepEqual(requests, ['depth-contours-overview.geojson', 'morro-bay.json', 'depth-reference-overview.geojson', 'morro-bay.json']);
  camera.value = {...camera.value, zoom: 18};
  await settle(() => contourState.value.set === 'm-v1');
  assert.deepEqual(requests.slice(4), ['depth-contours.geojson', 'morro-bay.json']);
});

test('a slow response follows the current opening instead of the one that asked', async t => {
  let finish;
  const slow = new Promise(resolve => { finish = resolve; });
  const {detent, event, calls, requests, settle} = await pairedChart(t, {transform: async (doc, ref) => {
    if (ref) await slow;
    return doc;
  }});
  event('idle'); detent(365); event('idle');
  assert.equal(requests.length, 3);
  detent(587); finish();
  await settle(() => requests.length === 4); await flush();
  assert.deepEqual(calls.map(v => v.set), ['m-v1']);
  detent(365); await settle(() => contourState.value.set === 'ft-v3');
  assert.equal(requests.length, 4);
});

test('a late reference cannot draw after a region change, even on a return to the same ID', async t => {
  let finish;
  const slow = new Promise(resolve => { finish = resolve; });
  const {detent, event, calls, requests} = await pairedChart(t, {transform: async (doc, ref) => {
    if (ref) await slow;
    return doc;
  }});
  event('idle'); detent(365);
  assert.equal(requests.length, 3);
  publishedChartFiles.value = {region: 'other', files: null, pending: true};
  region.value = 'other';
  publishedChartFiles.value = {region: 'morro-bay', files: null, pending: true};
  region.value = 'morro-bay';
  finish(); await new Promise(r => setTimeout(r, 25));
  event('idle');
  assert.ok(!calls.some(q => q.set === 'ft-v3'));
  assert.equal(contourState.value.status, 'loading');
});

test('a dropped reference preserves the metre chart and follows the same one-minute retry policy', async t => {
  let n = 0, clock = Date.parse(TODAY);
  const {detent, event, requests, settle} = await pairedChart(t, {now: () => clock,
    transform: (doc, ref) => ref && !n++ ? new Response(null, {status: 503}) : doc});
  event('idle'); detent(365); await flush();
  clock += 59999; event('movestart'); event('idle');
  assert.equal(requests.length, 3);
  assert.equal(contourState.value.set, 'm-v1');
  clock += 1; event('movestart'); event('idle');
  await settle(() => contourState.value.set === 'ft-v3');
  assert.equal(requests.length, 5);
});

for (const action of ['still', 'toggle', 'closed', 'hold', 'replaced']) {
  test(`retry of interrupted chart eligibility always checks current opening and pointer: ${action}`, {timeout: 5000}, async t => {
    let n = 0, clock = Date.parse(TODAY);
    const interrupted = Promise.withResolvers();
    const {detent, event, requests} = await pairedChart(t, {now: () => clock, pointer: ptr => {
      if (++n === 2) { interrupted.resolve(); throw new TypeError('interrupted'); }
      if (n > 2 && action === 'hold') ptr.previous.publication_held = true;
      if (n > 2 && action === 'replaced') ptr.generation = '0'.repeat(64);
      return new Response(textBytes(ptr));
    }});
    const prior = layers.peek();
    t.after(() => { layers.value = prior; });
    t.mock.timers.enable({apis: ['setTimeout']});
    event('idle'); detent(365);
    await interrupted.promise;
    assert.equal(requests.length, 4);
    await flush();
    if (action === 'closed') detent(587);
    if (action === 'toggle') {
      layers.value = [...prior, 'lines-off'];
      layers.value = prior; event('idle'); await flush();
      assert.equal(requests.length, 4);
    }
    clock += 59999; t.mock.timers.tick(59999); await flush();
    assert.equal(requests.length, 4);
    clock++; t.mock.timers.tick(1); await flush();
    assert.deepEqual(requests.slice(4), action === 'closed' ? [] : ['morro-bay.json']);
    assert.equal(contourState.value.set, ['still', 'toggle'].includes(action) ? 'ft-v3' : 'm-v1');
    clock += 60000; t.mock.timers.tick(60000); event('idle'); await flush();
    assert.equal(requests.length, action === 'closed' ? 4 : 5);
  });
}

test('a bare boundary intersection must not mask a visible prior stroke at a fractional zoom', async t => {
  // Monterey first use, 36.46437,-121.94138. z17.28 has 12 painted pixels.
  // At z17.29 the hit ends before the first pixel centre. Boat still has ink.
  const edge = ([[x, y], [right, bottom]]) => camera.peek().zoom < 17.29
    || x < .125 || y < 298.125 || right > 389.875 || bottom > 364.875;
  const {detent, event, settle, calls, requests} = await pairedChart(t, {edge});
  const zoom = z => { event('movestart'); camera.value = {...camera.value, zoom: z}; event('idle'); };
  zoom(17.28); detent(365);
  assert.equal(requests.length, 2);
  zoom(17.29);
  assert.equal(requests.length, 3);
  await settle(() => contourState.value.set === 'ft-v3');
  event('idle');
  assert.equal(calls.at(-1).set, 'ft-v3');
  zoom(17.28);
  assert.equal(calls.at(-1).set, 'm-v1');
  zoom(17.30);
  assert.equal(calls.at(-1).set, 'ft-v3');
  assert.equal(requests.length, 4);
});

for (const top of [282, 298]) {
  test(`Layers already raised at the first idle can compare checked lines (top ${top})`, async t => {
    const {event, detent, engine, requests, overlays, settle, layer, ft} =
      await pairedChart(t, {mobile: true, top, covers: () => true});
    const foot = ft.features.find(f => f.properties.depth_ft === 5).properties;
    engine.strokeSpan = (ids, area, limit) => Math.min(limit,
      ids[0].startsWith('depth-reference-strokes-') ? 90 : area[1][1] > 400 ? 18 : 2);
    detent(365);
    event('idle');
    assert.equal(contourState.value.set, 'm-v1', 'a guess cannot replace a valid primary');
    assert.equal(requests[2], REFERENCE_FILES[0], 'prepare at the first phone opening');
    await settle(() => overlays.has('depth-reference-strokes')); event('idle'); event('idle');
    assert.equal(contourState.value.set, 'ft-v3');
    assert.ok(layer.pick.mark(DEPTH_HIT, foot));
    detent(587); event('idle');
    assert.equal(contourState.value.set, 'm-v1', 'lowering reveals a readable primary line');
    assert.equal(layer.pick.mark(DEPTH_HIT, foot), null);
    detent(365); event('idle');
    assert.equal(contourState.value.set, 'ft-v3');
    assert.equal(requests.length, 4);
  });
}

test('raised first with an unavailable reference leaves the primary in place', async t => {
  const {event, detent, engine, requests, overlays} = await pairedChart(t, {
    mobile: true, covers: () => true, transform: (data, ref) => ref ? new Response(null, {status: 503}) : data,
  });
  engine.strokeSpan = () => 2;
  detent(365); event('idle'); await flush();
  assert.equal(requests[2], REFERENCE_FILES[0]);
  detent(587); event('idle'); detent(365); event('idle'); await flush();
  assert.equal(contourState.value.set, 'm-v1');
  assert.equal(overlays.has('depth-reference-strokes'), false);
  assert.equal(requests.length, 3, 'no repeated speculative reads');
});

test('a visible primary on a chart without a phone sheet does not start a speculative read', async t => {
  const {event, detent, engine, requests} = await pairedChart(t, {covers: () => true});
  engine.strokeSpan = () => 2;
  detent(365); event('idle'); await flush(); event('idle');
  assert.equal(contourState.value.set, 'm-v1');
  assert.equal(requests.length, 2);
});

// Big Sur desktop: one 90 m loop where the prior chart draws labelled 200 and 300 ft lines across the view.
// Opening [[0, 298], [390, 587]]: at most 289 px of metre line counts as sparse.
for (const [metres, feet, choice, reads] of [
  [60, 240, 'ft-v3', 4], [60, 239.9, 'm-v1', 4], [288.9, 2000, 'ft-v3', 4], [289, 2000, 'm-v1', 2],
]) test(`a desktop opening with ${metres} px of metre line reads the prior chart only when sparse (${feet} px)`, async t => {
  const {event, engine, overlays, requests, settle} = await pairedChart(t, {covers: () => true});
  engine.strokeSpan = (ids, area, limit) => limit;
  engine.strokeLength = (ids, area, limit) => {
    assert.ok(area[1][1] <= 587, 'never under the sheet');
    return Math.min(limit, ids[0].startsWith('depth-reference-strokes-') ? feet : metres);
  };
  event('idle');
  if (reads === 4) { await settle(() => overlays.has('depth-reference-strokes')); event('idle'); event('idle'); }
  else { await flush(); event('idle'); }
  assert.equal(contourState.value.set, choice);
  assert.equal(requests.length, reads);
});

test('a sparse desktop opening keeps metres once a pan shows a full metre line', async t => {
  const {event, engine, overlays, requests, settle} = await pairedChart(t, {covers: () => true});
  let metres = 60;
  engine.strokeSpan = (ids, area, limit) => limit;
  engine.strokeLength = (ids, area, limit) => Math.min(limit, ids[0].startsWith('depth-reference-strokes-') ? 2000 : metres);
  event('idle'); await settle(() => overlays.has('depth-reference-strokes')); event('idle'); event('idle');
  assert.equal(contourState.value.set, 'ft-v3');
  metres = 400;
  event('movestart'); event('idle'); event('idle');
  assert.equal(contourState.value.set, 'm-v1', 'a moved camera with enough metre line keeps the new chart');
  metres = 60;
  event('movestart'); event('idle'); event('idle');
  assert.equal(contourState.value.set, 'ft-v3', 'the retained prior chart needs no new read');
  assert.equal(requests.length, 4);
});

// Santa Cruz phone overview (#4516, z11-12.25): metre index lines start at z13-18, so the peek opening shows
// 34-43 px of metre line where the prior chart draws 238-1,294 px. Each metre run still spans a label.
// Peek opening [[0, 282], [390, 587]]: at most 305 px of metre line counts as sparse.
for (const [metres, feet, choice] of [
  [38, 152, 'ft-v3'], [38, 151.9, 'm-v1'], [304.9, 2000, 'ft-v3'], [305, 2000, 'm-v1'],
]) test(`a phone peek with ${metres} px of metre line switches only for a fourfold longer prior line (${feet} px)`, async t => {
  const {event, detent, engine, overlays, requests, settle} =
    await pairedChart(t, {mobile: true, top: 282, covers: () => true});
  engine.strokeSpan = (ids, area, limit) => limit;
  engine.strokeLength = (ids, area, limit) => {
    assert.ok(area[1][1] <= 587, 'never under the sheet');
    return Math.min(limit, ids[0].startsWith('depth-reference-strokes-') ? feet : metres);
  };
  detent(587); event('idle');
  await settle(() => overlays.has('depth-reference-strokes')); event('idle'); event('idle');
  assert.equal(contourState.value.set, choice);
  assert.equal(requests.length, 4, 'phones prepare the prior chart once either way');
});

// Point Arena desktop (#4453 RETURN): 559 px of metre line where the prior chart draws 2,050 px, a 3.7x gain
// (here scaled to the 289 px test opening). Santa Barbara Channel peek: about 110 px of metre line against a
// 335 px labelled 300 ft line, 3x. A sparse opening also gives way when the prior line at least spans the
// opening's shorter side and is twice as long. Moss Landing keeps 3-4 metre levels (175-272 px) against one
// 306-332 px feet line.
for (const [metres, feet, choice, opening] of [
  [180, 660, 'ft-v3', 'desktop'], [150, 300, 'ft-v3', 'desktop'], [150, 299.9, 'm-v1', 'desktop'],
  [100, 289, 'ft-v3', 'desktop'], [100, 288.9, 'm-v1', 'desktop'],
  [110, 335, 'ft-v3', 'phone'], [200, 332, 'm-v1', 'phone'], [272, 544, 'ft-v3', 'phone'],
  [100, 305, 'ft-v3', 'phone'], [100, 304.9, 'm-v1', 'phone'],
]) test(`a sparse ${opening} opening with ${metres} px of metre line takes a twofold prior line that spans it (${feet} px)`, async t => {
  const phone = opening === 'phone';
  const {event, detent, engine, overlays, requests, settle} =
    await pairedChart(t, phone ? {mobile: true, top: 282, covers: () => true} : {covers: () => true});
  engine.strokeSpan = (ids, area, limit) => limit;
  engine.strokeLength = (ids, area, limit) => Math.min(limit, ids[0].startsWith('depth-reference-strokes-') ? feet : metres);
  if (phone) detent(587);
  event('idle');
  await settle(() => overlays.has('depth-reference-strokes')); event('idle'); event('idle');
  assert.equal(contourState.value.set, choice);
  assert.equal(requests.length, 4);
});

test('raising Layers over sparse metre lines switches inside the band and lowering restores metres', async t => {
  const {event, detent, engine, overlays, requests, settle} =
    await pairedChart(t, {mobile: true, top: 282, covers: () => true});
  engine.strokeSpan = (ids, area, limit) => limit;
  // Band [[0, 282], [390, 365]]: 83 px is the sparse limit. The peek opening shows a full metre line.
  engine.strokeLength = (ids, [[, top], [, bottom]], limit) =>
    Math.min(limit, ids[0].startsWith('depth-reference-strokes-') ? 400 : bottom > 400 ? 400 : 60);
  detent(587); event('idle');
  await settle(() => overlays.has('depth-reference-strokes')); event('idle'); event('idle');
  assert.equal(contourState.value.set, 'm-v1');
  detent(365); event('idle'); event('idle');
  assert.equal(contourState.value.set, 'ft-v3', '60 px of metre line against 400 px of the prior chart');
  detent(587); event('idle'); event('idle');
  assert.equal(contourState.value.set, 'm-v1', 'the full metre line returns with the peek opening');
  assert.equal(requests.length, 4);
});

test('a diagonal corner sliver gives way to a longer checked line until the full label height is exposed', async t => {
  const {event, detent, engine, overlays, requests, settle} =
    await pairedChart(t, {mobile: true, top: 282, covers: () => true});
  engine.strokeSpan = (ids, [[x, y], [r, b]], limit, masks) => {
    const reach = b > 400 ? 16 : 8;
    const line = ids[0].startsWith('depth-metre-strokes-')
      ? [[x - 1, y + reach + 1], [x + reach + 1, y - 1]]
      : [[x + 23, y - 2], [x + 23, y + 67]];
    return lineSpan(line, (x, y) => ({x, y}), {left: x, right: r, top: y, bottom: b}, limit, masks);
  };
  detent(365); event('idle');
  await settle(() => overlays.has('depth-reference-strokes')); event('idle'); event('idle');
  assert.equal(contourState.value.set, 'ft-v3', 'only eight pixels across and down');
  detent(587); event('idle');
  assert.equal(contourState.value.set, 'm-v1', 'keep a primary that reaches the threshold');
  detent(365); event('idle');
  assert.equal(contourState.value.set, 'ft-v3');
  assert.equal(requests.length, 4);
});

test('a folded loop smaller than a label and its halo leaves a readable checked line in view', async t => {
  const {event, detent, engine, overlays, requests, settle} =
    await pairedChart(t, {mobile: true, top: 282, covers: () => true});
  // Fort Bragg. The loop spans about 10 by 13 pixels despite a long path.
  const loop = [[51, 296], [54, 309], [57, 306], [55, 304], [60, 302], [58, 297], [51, 296]];
  engine.strokeSpan = (ids, [[left, top], [right, bottom]], limit, masks) => {
    const span = line => lineSpan(line, (x, y) => ({x, y}), {left, right, top, bottom}, limit, masks);
    return ids[0].startsWith('depth-metre-strokes-')
      ? Math.max(span(loop), span([[72, 370], [78, 430]]))
      : span([[42, 280], [83, 365]]);
  };
  detent(365); event('idle');
  await settle(() => overlays.has('depth-reference-strokes')); event('idle'); event('idle');
  assert.equal(contourState.value.set, 'ft-v3');
  detent(587); event('idle');
  assert.equal(contourState.value.set, 'm-v1', 'the longer metre line is back in view');
  assert.equal(requests.length, 4);
});

test('a mode switch can hide the whole metre line without changing the opening', async t => {
  const {event, detent, engine, overlays, requests, settle, host} = await pairedChart(t, {mobile: true, top: 282, covers: () => true});
  const doc = host.ownerDocument, query = doc.querySelector;
  let left = 209;
  const plate = {getBoundingClientRect: () => ({left, right: left + 165, top: 287, bottom: 339, width: 165, height: 52})};
  doc.querySelector = selector => selector === '.app-presentation' ? {children: [plate]} : query(selector);
  doc.defaultView = {getComputedStyle: () => ({borderTopLeftRadius: '999px', visibility: 'visible'})};
  engine.strokeSpan = (ids, [[x, y], [r, b]], limit, masks) => {
    const line = ids[0].startsWith('depth-metre-strokes-') ? [[240, 289], [256, 305]] : [[0, 284], [21, 365]];
    return lineSpan(line, (x, y) => ({x, y}), {left: x, right: r, top: y, bottom: b}, limit, masks);
  };
  event('idle'); await settle(() => overlays.has('depth-reference-strokes')); event('idle');
  detent(365); event('idle');
  assert.equal(contourState.value.set, 'ft-v3', 'the only metre run is under the switch');
  left = 20; event('idle');
  assert.equal(contourState.value.set, 'm-v1', 'the real run is now exposed');
  left = 209; event('idle');
  assert.equal(contourState.value.set, 'ft-v3');
  assert.equal(requests.length, 4);
});

test('a covered metre line leaves even a short exposed reference in view', async t => {
  const {event, detent, engine, overlays, requests, settle, host} =
    await pairedChart(t, {mobile: true, top: 282, covers: () => true});
  const doc = host.ownerDocument, query = doc.querySelector;
  const plate = {getBoundingClientRect: () => ({left: 208, top: 286, right: 374, bottom: 340, width: 166, height: 54})};
  doc.querySelector = selector => selector === '.app-presentation' ? {children: [plate]} : query(selector);
  doc.defaultView = {getComputedStyle: () => ({borderTopLeftRadius: '27px', visibility: 'visible'})};
  let edge = false, prior = true;
  engine.strokeSpan = (ids, [[left, top], [right, bottom]], limit, masks) => {
    const span = line => lineSpan(line, (x, y) => ({x, y}), {left, top, right, bottom}, limit, masks);
    const hidden = span([[250, 310], [255, 313]]);
    return ids[0].startsWith('depth-metre-strokes-')
      ? Math.max(hidden, span([[53, 400], [92, 441]]), edge ? span([[.25, 310], [.25, 321]]) : 0)
      : prior ? span([[122, 355], [127, 353], [129.57, 348]]) : hidden;
  };
  event('idle'); await settle(() => overlays.has('depth-reference-strokes')); event('idle');
  assert.equal(contourState.value.set, 'm-v1');
  detent(365); event('idle');
  assert.equal(contourState.value.set, 'ft-v3', 'the panel hides every metre segment above the sheet');
  detent(587); event('idle');
  assert.equal(contourState.value.set, 'm-v1', 'lowering reveals the long metre run');
  edge = true;
  detent(365); event('idle');
  assert.equal(contourState.value.set, 'm-v1', 'an exposed segment at the outer edge is still visible');
  detent(587); event('idle');
  edge = prior = false;
  detent(365); event('idle');
  assert.equal(contourState.value.set, 'm-v1', 'a covered reference cannot displace metres');
  assert.equal(requests.length, 4);
});

test('a trace in place of a readable contour uses only the checked chart for that opening', async t => {
  const {event, detent, layer, engine, requests, overlays, settle, calls, ft} =
    await pairedChart(t, {mobile: true, covers: () => true});
  const saved = layers.peek();
  t.after(() => { layers.value = saved; });
  const foot = ft.features.find(f => f.properties.depth_ft === 5).properties;
  let earlier = 109;
  engine.strokeSpan = (ids, area, cap) => {
    const old = ids[0].startsWith('depth-reference-strokes-');
    assert.equal(ids.length, 2);
    assert.equal(area[0][0], old ? 0 : .5);
    return Math.min(cap, old ? earlier : area[1][1] > 400 ? 18 : 2.5);
  };
  event('idle'); await settle(() => overlays.has('depth-reference-strokes')); event('idle');
  assert.equal(contourState.value.set, 'm-v1', 'a visible metre run keeps priority');
  detent(365); event('idle');
  assert.equal(contourState.value.set, 'ft-v3', 'tiny loops in the raised opening');
  assert.ok(layer.pick.mark(DEPTH_HIT, foot));
  layers.value = [...saved, 'lines-off']; event('idle');
  assert.equal(layer.pick.mark(DEPTH_HIT, foot), null);
  layers.value = saved;
  assert.equal(contourState.value.set, 'ft-v3', 'stationary re-enable uses the same checked comparison');
  event('idle'); detent(587); event('idle');
  assert.equal(contourState.value.set, 'm-v1');
  assert.equal(layer.pick.mark(DEPTH_HIT, foot), null);
  earlier = 3;
  detent(365); event('idle');
  assert.equal(contourState.value.set, 'm-v1', 'two traces keep the new chart');
  const n = calls.length;
  for (let i = 0; i < 5; i++) event('idle');
  assert.equal(calls.length, n);
  assert.equal(requests.length, 4);
});

test('covering the only long reference line restores metres even if a prior fleck remains', async t => {
  const {event, detent, engine, requests, overlays, settle} = await pairedChart(t, {mobile: true, covers: () => true});
  engine.strokeSpan = (ids, area, cap) => Math.min(cap,
    ids[0].startsWith('depth-metre-strokes-') ? 3 : area[1][1] > 400 ? 100 : 5);
  event('idle'); await settle(() => overlays.has('depth-reference-strokes')); event('idle');
  assert.equal(contourState.value.set, 'ft-v3');
  event('idle'); detent(365); event('idle');
  assert.equal(contourState.value.set, 'm-v1');
  detent(587); event('idle');
  assert.equal(contourState.value.set, 'ft-v3');
  assert.equal(requests.length, 4);
});

for (const [metres, feet, choice] of [
  [2, 9.9, 'm-v1'], [2, 10, 'ft-v3'], [8, 15.9, 'm-v1'], [8, 16, 'ft-v3'],
  [10, 20, 'm-v1'], [10, 39.9, 'm-v1'], [10, 40, 'ft-v3'], [10, 90, 'ft-v3'],
  [14.5, 29.6, 'm-v1'], [13.4, 83, 'ft-v3'],
  [15.9, 90, 'ft-v3'], [16, 90, 'm-v1'],
  [undefined, 90, 'm-v1'], [1, undefined, 'm-v1'],
]) test(`compare visible spans only when both checked charts are ready (${metres}, ${feet})`, async t => {
  const {event, engine, overlays, requests, settle} = await pairedChart(t, {mobile: true, covers: () => true});
  engine.strokeSpan = ids => ids[0].startsWith('depth-metre-strokes-') ? metres : feet;
  event('idle');
  assert.equal(contourState.value.set, 'm-v1', 'unverified reference stays hidden');
  await settle(() => overlays.has('depth-reference-strokes')); event('idle'); event('idle');
  assert.equal(contourState.value.set, choice);
  assert.equal(requests.length, 4);
});

test('a fractional card edge cannot hide a blank opening under the first complete row', async t => {
  const {detent, event, queries, settle} = await pairedChart(t, {top: 281.5});
  event('idle'); detent(365);
  assert.deepEqual(queries.at(-1), [[.5, 282.5], [389.5, 364.5]]);
  await settle(() => contourState.value.set === 'ft-v3');
});

test('Stations keeps the reference on screen. Depth off removes it and on restores it offline', async t => {
  let offline = false;
  const {detent, event, requests, calls, settle} = await pairedChart(t, {
    transform: d => { if (offline) throw new TypeError('offline'); return d; },
  });
  const prior = layers.peek();
  t.after(() => { layers.value = prior; });
  event('idle'); detent(365);
  await settle(() => contourState.value.set === 'ft-v3');
  event('idle');
  const paints = calls.length;
  for (const extras of [['stations'], [], ['stations', 'swell']]) {
    layers.value = [...prior, ...extras];
    assert.equal(contourState.value.set, 'ft-v3');
    event('idle');
    assert.equal(requests.length, 4);
    assert.equal(calls.length, paints);
  }
  layers.value = [...prior, 'lines-off'];
  assert.equal(contourState.value.status, 'idle');
  offline = true;
  layers.value = prior; event('idle');
  await settle(() => contourState.value.set === 'ft-v3');
  assert.equal(requests.length, 4);
});

const reliefPath = 'catalog/relief/morro-bay.json';
const reply = (status, data) => ({ok: status === 200, status, json: async () => clone(data)});

test('the planner can retry a dropped pointer but still refuses verified metre tracks', async () => {
  const {loadContourFile} = await import('../web/planner.ts');
  const read = status => loadContourFile('morro-bay', TODAY, async url => url.endsWith('.geojson')
    ? reply(200, metreFixture()) : reply(status, pointer('v1')), () => 'https://s.test/');
  assert.equal((await read(503)).retry, true);
  assert.equal((await read(404)).retry, undefined);
  const checked = await read(200);
  assert.equal(checked.retry, undefined);
  assert.match(checked.refused, /metre contour tracks are not supported/i);
});

for (const [code, retry] of [[429, true], [503, true], [403, false], [404, false], [200, false]]) {
  test(`a detail pointer with ${code === 200 ? 'a mismatched style' : code} ${retry ? 'can recover after the back-off' : 'stays refused'}`, async t => {
    const overview = depthContoursOverviewURL('morro-bay'), full = depthContoursURL('morro-bay');
    const anchor = pointer('v1'), wrong = clone(anchor);
    wrong.style.contours = 'f'.repeat(64);
    const replies = [reply(200, anchor), reply(code, wrong), reply(200, anchor)];
    let clock = Date.parse(`${TODAY}T18:00:00Z`);
    const {asked, calls} = setup(t, {files: {[overview]: paired().m, [full]: paired().m,
      [reliefPath]: () => replies.shift()}, now: () => clock});
    await flush();
    assert.equal(contourState.value.status, 'drawn');
    camera.value = {...camera.value, zoom: 18}; await flush();
    assert.equal(contourState.value.status, 'failed');
    assert.equal(calls.at(-1)[2], null, 'remove the overview while the detail is unverified');
    clock += 59_999;
    camera.value = {...camera.value, zoom: 10}; await flush();
    assert.deepEqual(asked, [overview, reliefPath, full, reliefPath]);
    clock++;
    camera.value = {...camera.value, zoom: 11};
    camera.value = {...camera.value, zoom: 12}; await flush();
    assert.deepEqual(asked.slice(4), retry ? [full, reliefPath] : []);
    assert.equal(contourState.value.status, retry ? 'drawn' : 'failed');
    if (retry) assert.equal(contourState.value.set, 'm-v1');
  });
}

for (const late of ['older set', 'timeout', 'pending region list']) {
  test(`returning to the same region ignores the first visit's delayed pointer (${late})`, async t => {
    const overview = depthContoursOverviewURL('morro-bay'), other = 'cambria-san-simeon';
    const first = Promise.withResolvers(), anchor = pointer('v1');
    const replies = [first.promise, reply(200, anchor)];
    const files = {[overview]: v3Fixture(), [reliefPath]: () => replies.shift()};
    const {asked, calls} = setup(t, {files});
    t.after(() => { publishedChartFiles.value = null; });
    await flush();
    assert.deepEqual(asked, [overview, reliefPath]);
    if (late === 'pending region list') publishedChartFiles.value = {region: other, pending: true, files: null};
    region.value = other; await flush();
    files[overview] = paired().m;
    region.value = 'morro-bay'; await flush();
    assert.equal(contourState.value.set, 'm-v1');
    const before = calls.length;
    if (late === 'timeout') first.reject(new DOMException('timed out', 'TimeoutError'));
    else first.resolve(reply(200, anchor));
    await flush();
    assert.equal(contourState.value.status, 'drawn');
    assert.equal(contourState.value.set, 'm-v1');
    assert.equal(calls.length, before, 'a stale result cannot touch the current overlay');
  });
}

test('metre contract fails closed and renders zoom-filtered unlabelled lighter lines', async t => {
  const file = paired().m, anchor = pointer('v1');
  const assess = f => assessContours(f, 'morro-bay', TODAY, anchor);
  assert.equal(assess(file).status, 'drawn');
  assert.equal(assessContours(file, 'morro-bay', TODAY).status, 'failed');
  assert.equal(assessContours(file, 'morro-bay', '2099-01-01', anchor).status, 'withheld');
  for (const change of [p => p.depth_m = 11, p => p.depth_m = 91, p => p.depth_ft = 3,
    p => p.index = true, p => p.minzoom = 7, p => p.minzoom = 8.5, p => p.maxzoom = 15,
    p => p.native_cell_m = 17, p => p.tier = 'z13']) {
    const bad = clone(file); change(bad.features[0].properties); assert.equal(assess(bad).status, 'failed');
  }
  const held = clone(file); held.provenance.publication_held = true; assert.equal(assess(held).status, 'failed');
  const mixed = clone(file); mixed.provenance.shelf_limit_ft = 300; assert.equal(assess(mixed).status, 'failed');
  const heldFeature = clone(file); heldFeature.features[0].properties.publication_held = false;
  assert.equal(assess(heldFeature).status, 'failed');
  const overlay = contoursOverlay(sentinel, assess(file).data);
  assert.ok(!overlay.layers.some(l => l.id === DEPTH_LABEL || l.id === 'depth-contours-label-fallback'));
  assert.deepEqual(overlay.layers.find(l => l.id === DEPTH_LINE).paint['line-opacity'], ['interpolate', ['linear'], ['zoom'], 10, 0.1875, 14, 0.26249999999999996]);
  const {layer, visible} = setup(t, {files: {[depthContoursURL('morro-bay')]: file, [depthContoursOverviewURL('morro-bay')]: file, 'catalog/relief/morro-bay.json': anchor}});
  camera.value = {...camera.value, zoom: 9}; await flush();
  assert.deepEqual(visible().map(f => f.properties.depth_m), [1, 5]);
  assert.match(layer.pick.mark(DEPTH_HIT, file.features[1].properties).reading, /5 m below/);
  const mark = layer.pick.mark(DEPTH_HIT, file.features[1].properties);
  for (const lang of ['en', 'es']) {
    await prepareCatalogue(lang);
    const resolved = resolveMarkCopy(mark, lang);
    assert.match(resolved.name, /5 m/);
    assert.doesNotMatch(JSON.stringify(resolved), /\bft\b/);
  }
  assert.equal(layer.pick.mark(DEPTH_HIT, file.features[2].properties), null);
  camera.value = {...camera.value, zoom: 10}; await flush();
  assert.deepEqual(visible().map(f => f.properties.depth_m), [1, 5, 10]);
});

// A baked-only roll and rollback must follow the contours digest, never the baked key or previous.style.
test('ft-v3 validates against the current producer pointer, not the look or rollback lineage', () => {
  const file = v3Fixture(), assess = (data, p) => assessContours(data, 'morro-bay', TODAY, p).status;
  for (const name of ['v1', 'v1_1-prev-v1', 'v1']) assert.equal(assess(file, pointer(name)), 'drawn');
  for (const name of ['v1-no-contours', 'legacy']) {
    assert.equal(assess(file, pointer(name)), 'failed');
    assert.equal(assess(v2Fixture(), pointer(name)), 'drawn');
  }
  const wrong = pointer('v1_1-prev-v1'); wrong.style.contours = 'f'.repeat(64);
  assert.equal(assess(file, wrong), 'failed');
  for (const props of [{minzoom: 15}, {tier: 'z15'}, {index: false}, {native_cell_m: 5}]) {
    const mismatch = clone(file); Object.assign(mismatch.features[0].properties, props);
    assert.equal(assess(mismatch, pointer('v1')), 'failed');
  }
});

// Without the held vector layer, even a valid certified pier feature must never reach paint or picking.
test('ft-v3 swaps tier visibility, labels only indices, and does not expose pier tracks on Chart', async t => {
  const file = v3Fixture(), url = depthContoursURL('morro-bay');
  const {layer, visible} = setup(t, {files: {[url]: file, 'catalog/relief/morro-bay.json': pointer('v1')}});
  camera.value = {...camera.value, zoom: 13}; await flush();
  assert.deepEqual(visible().map(f => f.properties.depth_ft), [50, 40]);
  const {data} = assessContours(file, 'morro-bay', TODAY, pointer('v1'));
  assert.deepEqual(contoursOverlay(sentinel, data).layers.find(l => l.id === DEPTH_LABEL).filter,
    ['all', ['==', ['get', 'kind'], 'contour'], ['==', ['get', 'index'], true]]);
  camera.value = {...camera.value, zoom: 16}; await flush();
  assert.deepEqual(visible().map(f => f.properties.depth_ft), [5]);
  assert.equal(layer.pick.mark(DEPTH_HIT, file.features.at(-1).properties), null);
});

// MSK-2 contract: contour paint is G's nearshore kit, read through the generated module for both contour sets and both
// themes. Believable bugs: a width or ink copied into depth-contours.ts (an edited token would never reach the map), the
// kit's web-map zooms handed to MapLibre unshifted, labels left on minor lines, or a theme token leaking into the kit ink.
test('MSK-2: contour ink, widths, opacities and index labels follow the generated nearshore style, the same in both themes', () => {
  const {data} = assessContours(v2Fixture(), 'morro-bay', TODAY);
  const layersOf = (p, style) => contoursOverlay(p, data, style).layers, by = (ls, id) => ls.find(l => l.id === id);
  const zoom = (...stops) => ['interpolate', ['linear'], ['zoom'], ...stops];
  const kit = layersOf(sentinel), index = by(kit, DEPTH_LINE_INDEX).paint, label = by(kit, DEPTH_LABEL);
  assert.deepEqual(by(kit, DEPTH_LINE).paint['line-opacity'], zoom(10, 0.25, 14, 0.35));
  assert.deepEqual(index['line-opacity'], zoom(7, 0.65, 15, 0.65));
  assert.deepEqual(index['line-width'].slice(3).filter((_, i) => i % 2).map(w => w[1]), [0.6, 0.9, 0.9]);
  assert.deepEqual(by(kit, DEPTH_LINE_INDEX).filter, ['all', ['==', ['get', 'kind'], 'contour'], ['==', ['get', 'index'], true]]);
  assert.deepEqual(label.layout['text-size'], zoom(10, 10, 15, 12));
  assert.equal(label.layout['symbol-spacing'], 320);
  assert.deepEqual(label.layout['text-font'], ['dm-sans-medium'], 'DM Sans Medium stays the map font (C13)');
  assert.deepEqual([label.paint['text-color'], label.paint['text-halo-color'], label.paint['text-halo-width']],
    ['token(skn-map-label-ink)', 'token(skn-map-label-halo)', 3]);
  assert.deepEqual(contoursOverlay(sentinel, OVERVIEW).layers, kit, 'a v1 file draws with the same kit paint');

  const edited = structuredClone(NEARSHORE_STYLE);
  edited.contours.minor.opacity = [[11, 0.5], [15, 0.9]];
  edited.contours.ink = '--skn-map-label-halo';
  edited.typography.contour_label.halo_px = 2;
  const moved = layersOf(sentinel, edited);
  assert.deepEqual(by(moved, DEPTH_LINE).paint['line-opacity'], zoom(10, 0.5, 14, 0.9));
  assert.equal(by(moved, DEPTH_LINE).paint['line-color'], 'token(skn-map-label-halo)');
  assert.equal(by(moved, DEPTH_LABEL).paint['text-halo-width'], 2);

  const tokens = themes(readFileSync(new URL('web/tokens.css', ROOT), 'utf8'));
  const [dark, light] = ['dark', 'light'].map(theme => layersOf(readPalette(name => tokens[theme][name] ?? '1')));
  for (const id of [DEPTH_LINE, DEPTH_LINE_INDEX, DEPTH_LABEL]) assert.deepEqual(by(light, id).paint, by(dark, id).paint, `${id}: one kit look in both themes`);
  assert.match(by(dark, DEPTH_LINE).paint['line-color'], /^#[0-9a-f]{6}$/i);
});

// Point Arena desktop (#4453 RETURN camera 38.78299,-123.65524,16.79), measured on a 1600x1050 page: the map host is
// 300,344-1600,1050. The legend (316-622 x 360-958) and the dock (316-1584 x 962-1034) are inset by 16 px, and the
// Layers rail (1304-1584 x 360-712) is shorter than half the map. The opening used to be the whole 1300x706 host.
function screen(width, height, host, elements, stack = []) {
  const box = ([left, top, right, bottom]) => ({left, top, right, bottom, width: right - left, height: bottom - top});
  const make = ([name, edges, radius = 10]) => ({name, radius, matches: q => q.split(',').some(s => s.trim() === '.' + name),
    getBoundingClientRect: () => box(edges)});
  const all = elements.map(make), notices = stack.map(make);
  const doc = {
    documentElement: {clientWidth: width, clientHeight: height},
    defaultView: {getComputedStyle: el => ({visibility: 'visible', opacity: '1', borderTopLeftRadius: el.radius + 'px'})},
    querySelector: q => q === '.app-presentation' && notices.length ? {children: notices} : null,
    querySelectorAll: q => q === '.app-stage > .app-rail' ? all.filter(el => el.name === 'app-rail' && el.desktop)
      : all.filter(el => q.split(',').some(s => s.trim() === '.' + el.name)),
  };
  for (const el of all) el.desktop = !!elements.find(e => e[0] === el.name)?.[3];
  return {ownerDocument: doc, getBoundingClientRect: () => box(host)};
}

test('a desktop opening ends at the inset legend and dock, and the Layers rail is a panel', () => {
  const host = screen(1600, 1050, [300, 344, 1600, 1050],
    [['app-legend', [316, 360, 622, 958]], ['app-rail', [1304, 360, 1584, 712], 10, true], ['app-dock', [316, 962, 1584, 1034]]],
    [['app-stage-note', [1304, 766, 1584, 823]]]);
  assert.deepEqual(chartOpening(host), [[322, 0], [1300, 618]]);
  assert.deepEqual(chartPanels(host), [
    {left: 1004, top: 422, right: 1284, bottom: 479, radius: 10},
    {left: 1004, top: 16, right: 1284, bottom: 368, radius: 10},
  ]);
});

test('a phone opening keeps the sheet edge when its Layers rail and legend are inside the sheet', () => {
  // Layers raised on a 390x844 phone: the sheet starts at 365, and its rail and legend lie inside it.
  const host = screen(390, 844, [0, 0, 390, 844],
    [['app-top', [0, 0, 390, 281.5]], ['app-sheet', [0, 365, 390, 1070]], ['app-rail', [0, 410, 390, 700]],
     ['app-legend', [16, 720, 374, 840]]]);
  assert.deepEqual(chartOpening(host), [[0, 282], [390, 365]]);
  assert.deepEqual(chartPanels(host), []);
});
