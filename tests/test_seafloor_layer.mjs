// FE-61 deleted v1's dist/seafloor-layer.js with the v1 shell; its tests went with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GRADE_STYLE, FIT_STYLE } from '../dist/seafloor-data.js';

// ---- v2 Chart layer (FE-14, web/map/seafloor.ts) over tests/fixtures/seafloor/chart.pmtiles
// (synthetic; built by build-chart.mjs). A fake engine records which MapLibre
// layers turn on and off and what the GeoJSON source holds.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {PMTiles} from 'pmtiles';
import {decodeTile as decodeV2, dedupeById as dedupeV2, manifestState, tileFeatures as tileFeaturesV2} from '../dist/seafloor-data.js';
import {
  EXPIRED, INCOMPLETE, NO_PUBLICATION, ROUGH_ZOOM, SEAFLOOR_LAYERS, SEAFLOOR_SOURCE, TILE_PARALLEL, admitCell, admitHabitat, createSeafloor, fitKey, legendKey,
  roughFirst, seafloorRough,
  cellBasis, publicationRights, seafloorAbsent, seafloorHeld, seafloorHeldFor, seafloorLayers, seafloorMark, seafloorState, seafloorUnpublished, seafloorView, surveyList, surveySummary, toneOf, viewBounds,
} from '../web/map/seafloor.ts';
import {clickMark} from '../web/map/chart.ts';
import {readPalette} from '../web/map/palette.ts';
import {camera, shownPresentation} from '../web/map/stage.ts';
import {configureStore, layers as layerList, presentation, region, syncFromURL} from '../web/state.ts';
import {signal} from '@preact/signals';

const FIXTURE = readFileSync(new URL('./fixtures/seafloor/chart.pmtiles', import.meta.url));
// Reads and feed answers still in flight (not counting ones a test holds on purpose); settle() waits for them.
let inflight = 0;
const tracked = async work => { inflight++; try { return await work(); } finally { inflight--; } };
/** The fixture archive; `bounds` widens its header (a region larger than the two tiles it holds). */
const fixtureReader = (hold = null, bounds = null) => {
  const archive = new PMTiles({getKey: () => 'fixture', getBytes: async (offset, length) => ({data: FIXTURE.buffer.slice(FIXTURE.byteOffset + offset, FIXTURE.byteOffset + offset + length)})});
  return {async getHeader() { return tracked(async () => ({...await archive.getHeader(), ...bounds})); }, async getZxy(z, x, y) { if (hold) await hold.promise; return tracked(() => archive.getZxy(z, x, y)); }};
};
async function fixtureFeatures() {
  const reader = fixtureReader(), habitat = [], cells = [];
  for (const x of [671, 672]) {
    const decoded = decodeV2(new Uint8Array((await reader.getZxy(12, x, 1617)).data));
    habitat.push(...tileFeaturesV2(decoded, 'habitat', 12, x, 1617));
    cells.push(...tileFeaturesV2(decoded, 'cells', 12, x, 1617));
  }
  return {habitat: dedupeV2(habitat), cells: dedupeV2(cells)};
}
const MANIFEST_BASE = {schema_version: 1, region: 'morro-bay', status: 'ready', archive_sha256: 'a'.repeat(64), expires_at: '2099-01-01T00:00:00Z',
  source_attribution: ['Fixture Survey Lab'], source_use_notice: 'Retain source-specific terms and credits; mixed data do not become public-domain.',
  planning_notice: 'Planning only. Not a navigation chart. Check current CDFW regulations.'};
const LEDGER = JSON.stringify({region: 'morro-bay', reaches: [
  {id: 'morro-bay-fx1', region: 'morro-bay', status: 'habitat-screened'},
  {id: 'morro-bay-fx2', region: 'morro-bay', status: 'habitat-held-for-screen'},
  {id: 'morro-bay-fx3', region: 'morro-bay', status: 'unassessed'}]});
const LEDGER_SHA = createHash('sha256').update(LEDGER).digest('hex');
const PUB = {screened: new Set(['morro-bay-fx1']), rights: publicationRights(MANIFEST_BASE)};
const FORBIDDEN = /hotspot|chance|probabilit(?:y|ies)\b(?<!not catch probability)|bite|catch rate|productive|best spot/i;

test('v2: only screened, unheld, credited features of ledger-screened reaches are admitted, each with its basis and rights', async () => {
  const {habitat, cells} = await fixtureFeatures();
  const admitted = habitat.map(f => admitHabitat(f, PUB)).filter(Boolean);
  assert.deepEqual(admitted.map(f => [f.id, f.kind]), [
    ['fixture-candidate-a', 'candidate'], ['fixture-candidate-deep', 'candidate'], ['fixture-search', 'search'], ['fixture-interpreted', 'interpreted']]);
  assert.equal(admitted[0].geometry.coordinates.length, 2, 'the candidate split across two tiles is one feature');
  for (const f of admitted) {
    assert.match(f.basis, /fish presence is unverified\.$/, `${f.id} basis`);
    assert.doesNotMatch(f.basis, FORBIDDEN);
    assert.deepEqual(f.rights.map(r => r.credit), ['Fixture Survey Lab'], `${f.id} carries its source rights`);
    assert.equal(f.rights[0].policyURL, 'https://example.org/terms');
  }
  assert.match(admitted[0].basis, /^Habitat candidate, unverified\. Nominal depth \(NAVD88\); verify on your sounder\. Terrain screening of survey data, 2010, on a 2 m grid;/);
  assert.doesNotMatch(admitted.map(f => f.basis).join(' '), /fixture-survey-2m/, 'MAP-SOURCES-PAGE-1: no survey identifier in any basis; year, grid and datum stay');
  assert.match(admitted[2].basis, /^Measured rough-bottom search area, unranked: .* Nominal depth \(NAVD88\); search with your sounder\./);
  assert.match(admitted[3].basis, /^Publisher-interpreted rugose-rock habitat area, unranked: .* Within the nominal 25–300 ft band \(vertical datum unknown\); verify on your sounder\./);
  // Each gate on its own: a held reach, a held screen, hold reasons, missing rights, an unpublished status.
  const a = habitat[0].properties, as = properties => admitHabitat({...habitat[0], properties: {...a, ...properties}}, PUB);
  assert.ok(as({}));
  for (const [name, change] of [['held reach', {reach: 'morro-bay-fx2'}], ['unlisted reach', {reach: 'morro-bay-r99'}], ['screen held', {screen: '{"status":"held"}'}],
    ['no screen', {screen: undefined}], ['hold reason', {hold_reasons: '["overlap-cdfw-mpa"]'}], ['no hold list', {hold_reasons: undefined}],
    ['quality hold', {habitat_quality_hold: true}], ['no rights', {source_rights: '[]'}], ['bad rights', {source_rights: '[{"source_id":"x"}]'}],
    ['held status', {status: 'held'}], ['prototype status', {status: 'constructor'}], ['no id', {id: ''}]]) assert.equal(as(change), null, name);
  assert.deepEqual(cells.map(f => admitCell(f, PUB)?.id ?? null), ['cell:3310:fx:1', null, null, null], 'tier-0 water stays blank; held and unscreened reaches\' cells never draw');
  const cell = admitCell(cells[0], PUB);
  assert.deepEqual(cell.rights.map(r => r.credit), ['Fixture Survey Lab']);
  assert.match(cell.basis, /coverage only, with no habitat rank\.$/);
  // #422 FE-14 follow-up: a cell's basis keeps year and datum unknown (no revision binding on cells); it names no survey (MAP-SOURCES-PAGE-1).
  assert.match(cell.basis, /^Surveyed 250 m cell \(year and vertical datum not recorded for this cell\):/);
  assert.doesNotMatch(cell.basis, /fixture-survey-2m/, 'no survey identifier in the cell basis');
  assert.equal(cell.survey.year, 'unknown');
  assert.equal(cellBasis('unknown'), cellBasis('fixture-survey-2m'), 'the cell basis does not depend on the survey id');
  assert.equal(admitCell(cells[0], {...PUB, rights: publicationRights({source_attribution: ['x']})}), null, 'cells need the publication\'s credits and use notice');
});

test('v2: grade and fit draw on the depth ramp from palette tokens; the key keeps v1\'s words', async () => {
  const {habitat} = await fixtureFeatures();
  const [a, deep, search, , , interpreted] = habitat.map(f => admitHabitat(f, PUB));
  assert.deepEqual([toneOf(a, 'terrain'), toneOf(a, 'fit_lingcod'), toneOf(deep, 'terrain'), toneOf(deep, 'fit_lingcod'), toneOf(a, 'fit_gopher_rockfish')],
    ['strong', 'strong', 'some', 'some', 'unknown']);
  assert.deepEqual([toneOf(search, 'fit_lingcod'), toneOf(interpreted, 'terrain')], ['search', 'interpreted']);
  assert.deepEqual([fitKey('lingcod', 'boat'), fitKey('rockfish', 'boat'), fitKey(null, 'spear'), fitKey('reef', 'boat')],
    ['fit_lingcod', 'fit_rockfish_reef', 'fit_cabezon_shallow_reef', null]);
  const sentinel = readPalette(name => /^map-.*-(?:opacity|width)$/.test(name) ? '1' : `token(${name})`), layers = seafloorLayers(sentinel);
  assert.deepEqual(layers.map(l => l.id), [...SEAFLOOR_LAYERS]);
  assert.ok(layers.every(l => l.source === SEAFLOOR_SOURCE && l.layout.visibility === 'none'), 'hidden until the publication admits something');
  const color = layers[1].paint['fill-color'], outputs = Object.fromEntries(color.slice(2, -1).reduce((pairs, v, i, all) => i % 2 ? pairs : [...pairs, [v, all[i + 1]]], []));
  assert.deepEqual(outputs, {strong: 'token(depth-0)', moderate: 'token(depth-1)', some: 'token(depth-2)', search: 'token(amber)', interpreted: 'token(blue)'});
  assert.equal(color.at(-1), 'token(map-label)');
  assert.equal(layers[0].paint['fill-color'], 'token(depth-3)', 'cells are the deepest step');
  for (const l of layers) for (const [key, value] of Object.entries(l.paint)) if (key.endsWith('color')) {
    for (const v of [value].flat(Infinity)) if (typeof v === 'string' && /^[#(]|rgb|hsl/.test(v)) assert.fail(`${l.id} ${key} has a literal colour ${v}`);
  }
  assert.deepEqual(layers.slice(2).map(l => l.paint['line-dasharray'] ?? null), [null, [3, 2]], 'unranked areas are dashed');
  const terrain = legendKey('terrain'), fit = legendKey('fit');
  assert.deepEqual(terrain.slice(0, 3).map(([, label]) => label), Object.values(GRADE_STYLE).map(s => s.label));
  assert.deepEqual(fit.slice(0, 3).map(([, label]) => label), Object.values(FIT_STYLE).map(s => s.label).reverse());
  for (const [, label] of [...terrain, ...fit]) assert.doesNotMatch(label, FORBIDDEN);
  // #697: the legend counts the surveys and spans their years; the ids (source file names) move to the basis popover.
  assert.equal(surveySummary(['a (2010)']), '1 survey, 2010');
  assert.equal(surveySummary(['a (2010)', 'b (2008)', 'c (2008)', 'd (2006)']), '4 surveys, 2006–2010');
  assert.equal(surveySummary(['a (2010)', 'a (unknown)']), '1 survey, 2010, some undated', 'one survey, its cells undated');
  assert.equal(surveySummary(['a (unknown)', 'b (unknown)']), '2 surveys, undated');
  assert.equal(surveyList(['a (2010)', 'b (2008)', 'c (2008)', 'd (2006)', 'e (2004)']), 'Surveys drawn: a (2010), b (2008), c (2008), d (2006), e (2004).', 'every survey, none elided');
});

test('v2: the mark card names the candidate, its nominal depth, survey and year, and carries basis and credits', async () => {
  const {habitat} = await fixtureFeatures();
  const [a, , search] = habitat.map(f => admitHabitat(f, PUB));
  const mark = seafloorMark(a, 'fit_lingcod');
  assert.deepEqual({...mark, basis: undefined, copy: undefined, copyTerms: undefined}, {id: 'seafloor:fixture-candidate-a', name: 'Habitat candidate, unverified',
    kind: 'Terrain grade A · fits lingcod habitat 3 of 3', reading: '41–90 ft nominal', source: 'Surveyed 2010 · 2 m grid', basis: undefined,
    terms: [{href: 'https://example.org/terms', label: 'Publisher terms'}], copy: undefined, copyTerms: undefined});
  assert.ok(mark.basis.startsWith(a.basis));
  assert.match(mark.basis, /Planning only\. Not a navigation chart\. Check current CDFW regulations\.$/);
  assert.doesNotMatch(mark.basis, /Fixture Survey Lab|Synthetic test credit/, 'MAP-SOURCES-PAGE-1: the card names no source; the Sources page does');
  assert.equal(seafloorMark(a, 'terrain').kind, 'Terrain grade A');
  assert.equal(seafloorMark(a, 'fit_gopher_rockfish').kind, 'Terrain grade A · gopher rockfish fit unknown');
  assert.equal(seafloorMark(search, 'fit_lingcod').kind, 'Rough-bottom search area · unranked');
  assert.equal(seafloorMark(search, 'fit_lingcod').name, 'Measured rough-bottom search area');
  for (const m of [mark, seafloorMark(search, 'terrain')]) assert.doesNotMatch(Object.values(m).join(' '), FORBIDDEN);
  // v1's "Publisher terms": one link per distinct page, no source name on the card (MAP-SOURCES-PAGE-1); none without a page.
  const right = a.rights[0], other = {...right, credit: 'Other Lab', policyURL: 'https://example.net/terms'};
  assert.deepEqual(seafloorMark({...a, rights: [right, {...right, credit: 'Same page'}, other]}, 'terrain').terms, [
    {href: 'https://example.org/terms', label: 'Publisher terms'}, {href: 'https://example.net/terms', label: 'Publisher terms'}]);
  assert.equal(seafloorMark({...a, rights: [{...right, policyURL: ''}]}, 'terrain').terms, undefined);
});

test('v2: view bounds follow web-mercator spans for a north-up camera', () => {
  const [w, s, e, n] = viewBounds({latitude: 0, longitude: 0, zoom: 12}, 256, 256);
  assert.ok(Math.abs(e - w - 360 / 4096) < 1e-12 && Math.abs(w + 180 / 4096) < 1e-12);
  assert.ok(Math.abs(n + s) < 1e-12 && n > 0);
  const world = viewBounds({latitude: 0, longitude: 0, zoom: 0}, 256, 256);
  assert.ok(Math.abs(world[3] - 85.0511287798) < 1e-6, 'the whole Mercator world at zoom 0');
});

const PAGE_V2 = 'https://s.test/map';
// Until no tracked read is in flight and a few macrotask turns pass with none starting (a loaded
// machine can need longer than any fixed delay; before FE-61 the v1 tests above warmed the modules).
const turn = () => new Promise(resolve => setTimeout(resolve, 5));
async function settle() {
  for (let quiet = 0, limit = Date.now() + 10_000; quiet < 4 && Date.now() < limit;) { await turn(); quiet = inflight ? 0 : quiet + 1; }
}
/** A seafloor layer over the fixture with injected feeds, clock and timers. */
function seafloorRig({manifest = {}, ledger = LEDGER, profile = 'boat', layers = 'seafloor', target = '', bounds = null, startReady, reader = null} = {}) {
  configureStore({v2: true, storage: null});
  const url = layers => `${PAGE_V2}?region=morro-bay&profile=${profile}&layers=${layers}${target ? `&target=${target}` : ''}`;
  syncFromURL(url(layers));
  camera.value = {latitude: 35.353, longitude: -120.948, zoom: 13};
  seafloorView.value = 'fit';
  const rig = {
    clock: Date.parse('2030-01-01T00:00:00Z'), timers: new Map(), next: 0, requests: [], opened: [], calls: [], data: null, hold: null, tileHold: null,
    manifest: {...MANIFEST_BASE, ledger_sha256: createHash('sha256').update(ledger).digest('hex'), ...manifest}, ledger,
    layers: value => syncFromURL(url(value)),
    async fire() { const [id, t] = rig.timers.entries().next().value; rig.timers.delete(id); t.fn(); await settle(); },
  };
  rig.layer = createSeafloor({
    startReady,
    engine: {setVisible: (id, on) => rig.calls.push(['visible', id, on]), setData: (id, data) => { rig.calls.push(['data', id, data.features.length]); rig.data = data; }},
    open: url => { rig.opened.push(url); return reader ?? fixtureReader(rig.tileHold, bounds); }, size: () => ({width: 1000, height: 700}), page: () => PAGE_V2, now: () => rig.clock,
    setTimer: (fn, delay) => { const id = ++rig.next; rig.timers.set(id, {fn, delay}); return id; }, clearTimer: id => rig.timers.delete(id),
    fetchFn: async url => {
      rig.requests.push(url);
      await null;  // the test may change the feeds right after creating the layer
      if (rig.hold) await rig.hold.promise;
      return tracked(async () => {
        if (url === '/feeds/tiles/seafloor/manifest-morro-bay.json') return rig.manifest === 404 ? new Response('{}', {status: 404}) : Response.json(rig.manifest);
        if (url === '/feeds/tiles/seafloor/regions/morro-bay/ledger.json') return new Response(rig.ledger);
        return new Response('{}', {status: 404});
      });
    },
  });
  return rig;
}
const deferred = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return {promise, release}; };
const drawnIds = rig => rig.data.features.map(f => f.properties.id).sort();

test('SCB-12: deferred seafloor requests still run the unchanged publication gate on release', async t => {
  const ready = signal(false);
  const rig = seafloorRig({startReady: () => ready.value, manifest: {status: 'held'}});
  t.after(() => rig.layer.destroy());
  await settle();
  assert.deepEqual(rig.requests, []);
  assert.equal(seafloorState.value.status, 'checking');
  ready.value = true;
  await settle();
  assert.deepEqual(rig.requests, ['/feeds/tiles/seafloor/manifest-morro-bay.json']);
  assert.equal(seafloorState.value.status, 'held');
  assert.deepEqual(rig.opened, [], 'a held publication never opens an archive');
});

test('v2: toggling Seafloor adds and removes exactly its layers; held reaches and held features never draw', async t => {
  const rig = seafloorRig({layers: 'currents'});
  t.after(() => rig.layer.destroy());
  await settle();
  assert.deepEqual(rig.calls, [], 'off: no layer touched');
  assert.deepEqual(rig.requests, [], 'off: no publication request');
  assert.equal(seafloorState.value.status, 'off');

  rig.layers('seafloor,currents');
  await settle();
  assert.deepEqual(rig.requests, ['/feeds/tiles/seafloor/manifest-morro-bay.json', '/feeds/tiles/seafloor/regions/morro-bay/ledger.json']);
  assert.deepEqual(rig.opened, ['https://s.test/feeds/tiles/seafloor/seafloor-morro-bay.pmtiles']);
  assert.deepEqual(rig.calls.filter(c => c[0] === 'visible'), SEAFLOOR_LAYERS.map(id => ['visible', id, true]), 'exactly the seafloor layers turn on');
  assert.deepEqual(drawnIds(rig), ['cell:3310:fx:1', 'fixture-candidate-a', 'fixture-candidate-deep', 'fixture-interpreted', 'fixture-search']);
  assert.deepEqual(Object.fromEntries(rig.data.features.map(f => [f.properties.id, f.properties.tone])), {
    'cell:3310:fx:1': 'cell', 'fixture-candidate-a': 'strong', 'fixture-candidate-deep': 'some', 'fixture-interpreted': 'interpreted', 'fixture-search': 'search'});
  const state = seafloorState.value;
  assert.deepEqual({...state, note: undefined}, {status: 'ready', note: undefined, view: 'fit', fit: 'lingcod', drawn: 5,
    surveys: ['fixture-survey-2m (2010)', 'fixture-survey-2m (unknown)'], credits: ['Fixture Survey Lab']});
  assert.equal(state.note, '2 candidates in view · 1 unranked search area · 1 unranked interpreted area · unverified; nominal depth');
  assert.equal(rig.layer.mark('fixture-candidate-a').kind, 'Terrain grade A · fits lingcod habitat 3 of 3');
  for (const id of ['fixture-held', 'fixture-held-reach', 'fixture-uncredited', '3310:fx:2']) assert.equal(rig.layer.mark(id), null, id);

  seafloorView.value = 'terrain';
  await settle();
  assert.equal(seafloorState.value.view, 'terrain');
  assert.equal(rig.layer.mark('fixture-candidate-a').kind, 'Terrain grade A');
  assert.equal(rig.opened.length, 1, 'a view change reuses the archive');

  rig.calls.length = 0;
  rig.layers('currents');
  await settle();
  assert.deepEqual(rig.calls, [...SEAFLOOR_LAYERS.map(id => ['visible', id, false]), ['data', SEAFLOOR_SOURCE, 0]], 'exactly the seafloor layers turn off and empty');
  assert.equal(rig.layer.mark('fixture-candidate-a'), null);
  assert.equal(seafloorState.value.status, 'off');
  assert.equal(rig.timers.size, 0, 'off cancels the expiry check');
});

test('v2: the status lines carry v1\'s counts and caveat when the manifest states them (#422 FE-14 follow-up)', async t => {
  // Production's mix: layers.habitat (3968) also counts the unranked search and interpreted areas; only habitat_counts.habitat are candidates.
  const rig = seafloorRig({manifest: {layers: {habitat: 3968, cells: 10101}, habitat_counts: {habitat: 3064, 'search-area': 81, 'classified-area': 823},
    reach_inputs: {a: {}, b: {}, c: {}}}});
  t.after(() => rig.layer.destroy());
  await settle();
  assert.equal(seafloorState.value.note, '2 candidates in view · 1 unranked search area · 1 unranked interpreted area · unverified; nominal depth · 3 published reach inputs in this region');
  camera.value = {latitude: 35.353, longitude: -120.948, zoom: 9};
  await settle();
  assert.equal(seafloorState.value.note, 'Zoom in to see seafloor candidates · 3064 screened candidates across 3 published reach inputs', 'candidates only, not the layer total');
  rig.layer.destroy();
  const totalOnly = seafloorRig({manifest: {layers: {habitat: 3968}, reach_inputs: {a: {}}}});
  t.after(() => totalOnly.layer.destroy());
  await settle();
  camera.value = {latitude: 35.353, longitude: -120.948, zoom: 9};
  await settle();
  assert.equal(seafloorState.value.note, 'Zoom in to see seafloor candidates', 'without per-status counts the mixed total is never called candidates');
});

test('v2: a view with cells and no candidates empties the source when it zooms out, leaves the archive or needs too many tiles', async t => {
  const onlyCells = LEDGER.replace('"morro-bay-fx1","region":"morro-bay","status":"habitat-screened"', '"morro-bay-fx1","region":"morro-bay","status":"terrain-pending"')
    .replace('"morro-bay-fx3","region":"morro-bay","status":"unassessed"', '"morro-bay-fx3","region":"morro-bay","status":"habitat-screened"');
  assert.notEqual(onlyCells, LEDGER);
  const rig = seafloorRig({ledger: onlyCells, bounds: {minLon: -122, minLat: 34.5, maxLon: -120, maxLat: 36}});
  t.after(() => rig.layer.destroy());
  await settle();
  assert.deepEqual(drawnIds(rig), ['cell:3310:fx:3'], 'only the screened reach\'s cell');
  assert.equal(seafloorState.value.note, '0 candidates in view · unverified; nominal depth');
  for (const [move, note] of [
    [{latitude: 35.353, longitude: -120.948, zoom: 9}, 'Zoom in to see seafloor candidates'],
    [{latitude: 35.0, longitude: -122.5, zoom: 13}, 'No published seafloor survey in this view · the rest of the coast is not assessed'],
    [{latitude: 35.353, longitude: -120.948, zoom: 10.5}, 'Zoom in to load seafloor candidates'],
  ]) {
    camera.value = {latitude: 35.353, longitude: -120.948, zoom: 13};
    await settle();
    assert.deepEqual(drawnIds(rig), ['cell:3310:fx:3'], 'drawn again');
    rig.calls.length = 0;
    camera.value = move;
    await settle();
    assert.deepEqual(rig.calls, [['data', SEAFLOOR_SOURCE, 0]], `${note}: the cells leave the map`);
    assert.equal(seafloorState.value.note, note);
  }
});

test('v2: Spear leaves out candidates deeper than its limit; a target without published fit draws terrain grade', async t => {
  const rig = seafloorRig({profile: 'spear'});
  t.after(() => rig.layer.destroy());
  await settle();
  assert.deepEqual(drawnIds(rig), ['cell:3310:fx:1', 'fixture-candidate-a', 'fixture-interpreted', 'fixture-search']);
  assert.equal(seafloorState.value.note, '1 candidate in view · 1 unranked search area · 1 unranked interpreted area · unverified; nominal depth · 1 deeper than the Spear limit (60 ft nominal) left out');
  assert.deepEqual([seafloorState.value.view, seafloorState.value.fit], ['terrain', null], 'cabezon fit is not in this publication');
});

test('v2: held, updating, unpublished and ledger-mismatched publications draw nothing, with v1\'s messages', async t => {
  const held = seafloorRig({manifest: {status: 'held'}});
  await settle();
  held.layer.destroy();
  assert.deepEqual([held.calls, held.opened, held.timers.size], [[], [], 0]);
  assert.equal(held.requests.length, 1, 'a held manifest is the end: no ledger, no archive');

  const updating = seafloorRig({manifest: {status: 'updating'}});
  t.after(() => updating.layer.destroy());
  await settle();
  assert.equal(seafloorState.value.status, 'updating');
  assert.equal(seafloorState.value.note, 'Seafloor layer is updating; try again shortly · retrying in 30s');
  assert.deepEqual([...updating.timers.values()].map(v => v.delay), [30000]);
  assert.deepEqual(updating.calls, []);
  updating.manifest = {...updating.manifest, status: 'ready'};
  await updating.fire();
  assert.equal(seafloorState.value.status, 'ready', 'recovers on the retry');
  assert.ok(updating.data.features.length > 0);
  updating.layer.destroy();

  const mismatch = seafloorRig({ledger: LEDGER});
  mismatch.ledger = LEDGER.replace('habitat-held-for-screen', 'habitat-screened');
  t.after(() => mismatch.layer.destroy());
  await settle();
  assert.equal(seafloorState.value.status, 'unavailable');
  assert.equal(seafloorState.value.note, `${INCOMPLETE} · retrying in 30s`, 'a ledger that is not the manifest\'s never unlocks a reach');
  assert.deepEqual([mismatch.calls, mismatch.opened], [[], []]);
  mismatch.layer.destroy();

  const none = seafloorRig({});
  none.manifest = 404;
  t.after(() => none.layer.destroy());
  await settle();
  assert.deepEqual([seafloorState.value.status, seafloorState.value.note, none.timers.size], ['unavailable', NO_PUBLICATION, 0]);
  assert.deepEqual([seafloorAbsent.value, seafloorUnpublished.value], ['morro-bay', true], 'the gate\'s no-publication answer is kept for the region');
  // Checker RETURN at 8909c81b: a preset or profile that drops Seafloor type resets the state to off, but the region
  // still publishes nothing; the confirmed absence stays scoped to that region.
  none.layers('currents');
  await settle();
  assert.deepEqual([seafloorState.value.status, seafloorUnpublished.value], ['off', true], 'layer off: still not published');
  syncFromURL(`${PAGE_V2}?region=monterey-point-sur&profile=boat&layers=currents`);
  await settle();
  assert.equal(seafloorUnpublished.value, false, 'another region fails open');
  none.layers('currents');
  await settle();
  assert.equal(seafloorUnpublished.value, true, 'back in the region (layer still off): still not published');
  none.manifest = {...MANIFEST_BASE, ledger_sha256: LEDGER_SHA, status: 'updating'};
  none.layers('seafloor');
  await settle();
  assert.deepEqual([seafloorState.value.status, seafloorAbsent.value, seafloorUnpublished.value], ['updating', null, false], 'a transient answer for the region fails open');
  none.manifest = 404;
  await none.fire();
  assert.equal(seafloorUnpublished.value, true, 'a new no-publication answer confirms it again');
  none.manifest = {...MANIFEST_BASE, ledger_sha256: LEDGER_SHA};
  none.layers('currents');
  none.layers('seafloor');
  await settle();
  assert.deepEqual([seafloorState.value.status, seafloorUnpublished.value], ['ready', false], 'a ready publication clears it');
  none.layer.destroy();

  for (const status of ['held', 'expired']) {
    const reason = manifestState(status === 'held' ? {status} : {...MANIFEST_BASE, expires_at: '2000-01-01T00:00:00Z'}, 'morro-bay').reason;
    const rig = seafloorRig({manifest: status === 'held' ? {status} : {expires_at: '2000-01-01T00:00:00Z'}});
    await settle();
    assert.deepEqual([seafloorState.value.status, seafloorState.value.note, rig.calls.length], [status, reason, 0]);
    rig.layer.destroy();
  }
  assert.equal(EXPIRED, manifestState({...MANIFEST_BASE, expires_at: '2000-01-01T00:00:00Z'}, 'morro-bay').reason);
});

// Santa Cruz on production: a held manifest draws nothing, so the region is marked held (the menu shows Seafloor type off
// and held, the depth colours stay undimmed); a ready, transient or no-publication answer for it, and another region, clear it.
test('v2: a held publication is kept per region like a missing one, and any other answer clears it', async t => {
  const rig = seafloorRig({manifest: {status: 'held'}});
  t.after(() => rig.layer.destroy());
  await settle();
  assert.deepEqual([seafloorState.value.status, seafloorHeldFor.value, seafloorHeld.value, seafloorUnpublished.value],
    ['held', 'morro-bay', true, false], 'held: marked held, not unpublished');
  rig.layers('currents');
  await settle();
  assert.deepEqual([seafloorState.value.status, seafloorHeld.value], ['off', true], 'layer off: still held');
  syncFromURL(`${PAGE_V2}?region=monterey-point-sur&profile=boat&layers=currents`);
  await settle();
  assert.equal(seafloorHeld.value, false, 'another region fails open');
  rig.layers('currents');
  await settle();
  assert.equal(seafloorHeld.value, true, 'back in the region: still held');
  rig.manifest = {...MANIFEST_BASE, ledger_sha256: LEDGER_SHA, status: 'updating'};
  rig.layers('seafloor');
  await settle();
  assert.deepEqual([seafloorState.value.status, seafloorHeldFor.value, seafloorHeld.value], ['updating', null, false], 'a transient answer clears it');
  rig.manifest = {...MANIFEST_BASE, ledger_sha256: LEDGER_SHA, status: 'held'};
  await rig.fire();
  assert.equal(seafloorHeld.value, true, 'held again on the retry');
  rig.manifest = 404;
  rig.layers('currents');
  rig.layers('seafloor');
  await settle();
  assert.deepEqual([seafloorHeld.value, seafloorUnpublished.value], [false, true], 'no publication replaces held');
  rig.manifest = {...MANIFEST_BASE, ledger_sha256: LEDGER_SHA, status: 'held'};
  rig.layers('currents');
  rig.layers('seafloor');
  await settle();
  rig.manifest = {...MANIFEST_BASE, ledger_sha256: LEDGER_SHA};
  rig.layers('currents');
  rig.layers('seafloor');
  await settle();
  assert.deepEqual([seafloorState.value.status, seafloorHeld.value, seafloorUnpublished.value], ['ready', false, false], 'a ready publication clears it');
});

test('v2: expiry hides candidates before the refresh answers, and a late tile never draws (the #395 race fix)', async t => {
  const rig = seafloorRig({manifest: {expires_at: '2030-01-01T00:01:00Z'}});
  t.after(() => rig.layer.destroy());
  await settle();
  assert.ok(rig.data.features.length > 0);
  assert.deepEqual([...rig.timers.values()].map(v => v.delay), [60000], 'the expiry check is scheduled');
  rig.hold = deferred();
  rig.clock = Date.parse('2030-01-01T00:01:00Z');
  rig.calls.length = 0;
  const [id, timer] = rig.timers.entries().next().value;
  rig.timers.delete(id);
  timer.fn();
  assert.deepEqual(rig.calls, [...SEAFLOOR_LAYERS.map(l => ['visible', l, false]), ['data', SEAFLOOR_SOURCE, 0]], 'hidden synchronously, before the refresh answers');
  assert.equal(seafloorState.value.status, 'checking');
  rig.hold.release(); rig.hold = null;
  await settle();
  assert.deepEqual([seafloorState.value.status, seafloorState.value.note], ['expired', EXPIRED]);
  assert.equal(rig.calls.length, SEAFLOOR_LAYERS.length + 1, 'nothing drawn after expiry');

  // A clock past expiry with no timer (a sleeping tab) hides on the next draw.
  const asleep = seafloorRig({manifest: {expires_at: '2030-01-01T00:01:00Z'}});
  t.after(() => asleep.layer.destroy());
  await settle();
  asleep.clock = Date.parse('2030-01-01T00:02:00Z');
  asleep.calls.length = 0;
  camera.value = {latitude: 35.35, longitude: -120.95, zoom: 13};
  await settle();
  assert.deepEqual(asleep.calls, [...SEAFLOOR_LAYERS.map(l => ['visible', l, false]), ['data', SEAFLOOR_SOURCE, 0]]);
  assert.deepEqual([seafloorState.value.status, seafloorState.value.note], ['expired', EXPIRED]);
  asleep.layer.destroy();

  // Tiles still loading when the layer turns off never reach the map.
  const late = seafloorRig({});
  t.after(() => late.layer.destroy());
  late.tileHold = deferred();
  await settle();
  assert.equal(late.data, null, 'still loading');
  late.layers('currents');
  await settle();
  late.tileHold.release();
  await settle();
  assert.ok(late.calls.every(c => c[0] !== 'data' || c[2] === 0), 'no features after off');
});

test('v2: a rendered habitat hit reads only on Chart and strictly before publication expiry', async t => {
  const expiresAt = '2030-01-01T00:01:00Z';
  const rig = seafloorRig({manifest: {expires_at: expiresAt}});
  t.after(() => { rig.layer.destroy(); presentation.value = 'chart'; });
  await settle();
  const hit = rig.data.features.find(f => f.properties.id === 'fixture-candidate-a');
  assert.ok(hit, 'the Chart actually drew the admitted candidate');
  const tap = () => rig.layer.mark(String(hit.properties.id));

  presentation.value = '3d';
  assert.equal(shownPresentation.value, '3d', 'Chart is hidden, not a terrain fallback to Chart');
  assert.ok(rig.data.features.includes(hit), 'the hidden Chart still has the rendered feature');
  const hidden = tap();

  presentation.value = 'chart';
  await settle();
  assert.equal(shownPresentation.value, 'chart');
  rig.clock = Date.parse(expiresAt) - 1;
  const fresh = tap();
  assert.equal(fresh?.id, 'seafloor:fixture-candidate-a');
  assert.match(fresh.basis, /Planning only\. Not a navigation chart\./);

  const pending = [...rig.timers.entries()];
  assert.deepEqual(pending.map(([, timer]) => timer.delay), [60000]);
  const lastPaint = rig.data;
  // A rendered hit can arrive while the tab's refresh callback is delayed. Change only the clock;
  // a lookup that trusts the last drawn map opens the old card even at the exact expiry boundary.
  rig.clock = Date.parse(expiresAt);
  assert.equal(rig.data, lastPaint, 'no intervening paint');
  assert.equal(seafloorState.value.status, 'ready', 'nothing has withdrawn the publication yet');
  const expired = tap();
  assert.deepEqual([...rig.timers.entries()], pending, 'the scheduled refresh has not fired');
  assert.deepEqual({hidden, expired}, {hidden: null, expired: null});
});

// #706: a person can open a drawn coverage cell's basis. Fixture cell 3310:fx:1 spans about -120.987 to -120.970,
// 35.344 to 35.358 and overlaps candidate fixture-candidate-a east of -120.981; 3310:fx:2 lies in held reach fx2.
const CELL_ONLY = {lon: -120.985, lat: 35.35}, OVERLAP = {lon: -120.975, lat: 35.35}, HELD_CELL = {lon: -120.961, lat: 35.337};
test('v2: a drawn coverage cell opens its own card: its survey, year and datum not recorded, the credits, and no depth or fit', async t => {
  const rig = seafloorRig();
  t.after(() => rig.layer.destroy());
  await settle();
  const card = rig.layer.cellAt(CELL_ONLY);
  assert.deepEqual({...card, basis: undefined, copy: undefined}, {id: 'seafloor:cell:3310:fx:1', name: 'Surveyed 250 m cell', kind: 'Survey coverage · no habitat rank',
    reading: 'Depth not given for this cell', source: 'Year and vertical datum not recorded for this cell', basis: undefined, copy: undefined});
  assert.ok(card.basis.startsWith(cellBasis('fixture-survey-2m')), 'the cell\'s own basis');
  assert.match(card.basis, /Planning only\. Not a navigation chart\./, 'with the publication\'s notice');
  assert.doesNotMatch(card.basis, /Fixture Survey Lab/, 'MAP-SOURCES-PAGE-1: no source credit on the card');
  assert.doesNotMatch(`${card.kind} ${card.reading} ${card.source}`, /grade|fits|\bft\b|candidate/i, 'no terrain grade, fit or depth from the habitat branch');
  assert.doesNotMatch(card.basis, FORBIDDEN);
  assert.equal(rig.layer.cellAt(HELD_CELL), null, 'a held reach\'s cell never draws and never opens');
  assert.equal(rig.layer.cellAt({lon: -120.5, lat: 35.0}), null, 'open water outside every cell');
  assert.equal(rig.layer.mark('cell:3310:fx:1'), null, 'cells are not habitat marks');
});

test('v2: a cell reads only where nothing more specific is picked, and goes with an expired or hidden publication', async t => {
  const rig = seafloorRig({manifest: {expires_at: '2030-01-01T00:01:00Z'}});
  t.after(() => rig.layer.destroy());
  await settle();
  const cell = p => rig.layer.cellAt(p), habitat = rig.layer.mark('fixture-candidate-a');
  assert.ok(cell(OVERLAP) && habitat, 'the candidate overlaps the cell');
  // The candidate's pick wins over the cell under it; the cell comes before the current and water-temperature readings.
  const field = () => ({id: 'current:x', name: 'Surface current', kind: '', reading: '', source: '', basis: ''});
  assert.equal(clickMark(habitat, OVERLAP, [cell, field]), habitat);
  assert.equal(clickMark(null, OVERLAP, [cell, field]).id, 'seafloor:cell:3310:fx:1');
  assert.equal(clickMark(null, {lon: -120.5, lat: 35.0}, [cell, field]).id, 'current:x', 'no cell: the field reading');
  assert.equal(clickMark(null, null, [cell, field]), null);

  rig.clock = Date.parse('2030-01-01T00:02:00Z');
  assert.equal(cell(CELL_ONLY), null, 'past expires_at the cell reads nothing, at the click');
  assert.deepEqual([seafloorState.value.status, seafloorState.value.note], ['expired', EXPIRED]);

  const off = seafloorRig();
  t.after(() => off.layer.destroy());
  await settle();
  assert.ok(off.layer.cellAt(CELL_ONLY));
  off.layers('currents');
  await settle();
  assert.equal(off.layer.cellAt(CELL_ONLY), null, 'off withdraws the cells');
});

// R4-SC-09: at most TILE_PARALLEL tile ranges in flight, the view's centre first, a newer view's before an older one's;
// what draws is the same as reading every tile at once.
test('R4-SC-09: seafloor tiles load TILE_PARALLEL at a time, centre first and newest view first, and draw the same features', async t => {
  const BOUNDS = {minLon: -122, minLat: 34.5, maxLon: -120, maxLat: 36};
  const reference = seafloorRig({bounds: BOUNDS});
  await settle();
  const expected = drawnIds(reference);
  reference.layer.destroy();

  const base = fixtureReader(null, BOUNDS), asked = [], waiting = [];
  let active = 0, most = 0;
  const reader = {
    getHeader: () => base.getHeader(),
    getZxy(z, x, y) {
      asked.push(`${z}/${x}/${y}`); most = Math.max(most, ++active);
      const gate = deferred();
      waiting.push(gate.release);
      return gate.promise.then(() => base.getZxy(z, x, y)).finally(() => { active--; });
    },
  };
  const rig = seafloorRig({bounds: BOUNDS, reader});
  t.after(() => rig.layer.destroy());
  await settle();
  assert.equal(TILE_PARALLEL, 2);
  assert.equal(asked.length, TILE_PARALLEL, 'only TILE_PARALLEL ranges asked at once');
  const centre = [Math.floor((-120.948 + 180) / 360 * 4096), Math.floor((1 - Math.asinh(Math.tan(35.353 * Math.PI / 180)) / Math.PI) / 2 * 4096)];
  assert.equal(asked[0], `12/${centre[0]}/${centre[1]}`, 'the tile under the view\'s centre first');

  // Another view while the first one's ranges wait: its tiles go before the older view's that have not started.
  camera.value = {latitude: 35.30, longitude: -121.10, zoom: 13};
  await settle();
  const moved = [Math.floor((-121.10 + 180) / 360 * 4096), Math.floor((1 - Math.asinh(Math.tan(35.30 * Math.PI / 180)) / Math.PI) / 2 * 4096)];
  waiting.shift()();
  await settle();
  assert.equal(asked[TILE_PARALLEL], `12/${moved[0]}/${moved[1]}`, 'the new view\'s centre takes the freed slot');

  camera.value = {latitude: 35.353, longitude: -120.948, zoom: 13};
  for (let i = 0; i < 200 && waiting.length; i++) { waiting.shift()(); await settle(); }
  assert.equal(waiting.length, 0);
  assert.ok(most <= TILE_PARALLEL, `never more than ${TILE_PARALLEL} in flight (saw ${most})`);
  assert.deepEqual(drawnIds(rig), expected, 'the same features as reading every tile at once');
  assert.equal(seafloorState.value.status, 'ready');
});

// R4-SC-09-F1c: a rough-first archive (its manifest names rough_first) draws its rough z10 layer first, labelled, and the
// z12 detail replaces it; a failed detail read leaves the rough view and its label. Without rough_first nothing changes.
// The rough tile is synthetic: one square over the whole z10 tile carrying fixture-candidate-a's own properties.
const pbVarint = n => { const out = []; do { out.push((n % 128) | (n >= 128 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return out; };
const pbField = (number, value) => typeof value === 'number' ? [...pbVarint(number * 8), ...pbVarint(value)]
  : [...pbVarint(number * 8 + 2), ...pbVarint(value.length), ...value];
const pbText = s => [...new TextEncoder().encode(s)];
const pbDouble = v => { const b = new DataView(new ArrayBuffer(8)); b.setFloat64(0, v, true); return [...pbVarint(3 * 8 + 1), ...new Uint8Array(b.buffer)]; };
const pbValue = v => typeof v === 'string' ? pbField(1, pbText(v)) : typeof v === 'boolean' ? pbField(7, v ? 1 : 0)
  : Number.isInteger(v) && v >= 0 ? pbField(5, v) : pbDouble(v);
function roughTile(properties) {
  const keys = Object.keys(properties).filter(k => properties[k] !== null && properties[k] !== undefined), zz = n => (n << 1) ^ (n >> 31);
  const square = [1 | (1 << 3), zz(0), zz(0), 2 | (3 << 3), zz(4096), zz(0), zz(0), zz(4096), zz(-4096), zz(0), 7 | (1 << 3)];
  const feature = pbField(2, [...pbField(1, 1), ...pbField(2, keys.flatMap((k, i) => [...pbVarint(i), ...pbVarint(i)])), ...pbField(3, 3), ...pbField(4, square.flatMap(pbVarint))]);
  return Uint8Array.from(pbField(3, [...pbField(15, 2), ...pbField(1, pbText('habitat')), ...feature,
    ...keys.flatMap(k => pbField(3, pbText(k))), ...keys.flatMap(k => pbField(4, pbValue(properties[k]))), ...pbField(5, 4096)]));
}
const ROUGH = {rough_first: {maxzoom: 11, detail_minzoom: 12}};

test('R4-SC-09-F1c: a rough-first archive shows its labelled rough layer first; the detail replaces it, and a failed detail read keeps the label', async t => {
  assert.deepEqual([roughFirst(ROUGH), roughFirst({}), roughFirst(null), roughFirst({rough_first: {maxzoom: 12, detail_minzoom: 12}}),
    roughFirst({rough_first: {maxzoom: 11, detail_minzoom: 13}})], [true, false, false, false, false]);
  const {habitat} = await fixtureFeatures();
  const rough = roughTile(habitat.find(f => f.properties.id === 'fixture-candidate-a').properties);
  const full = (await fixtureFeatures()).habitat.length;
  assert.ok(full > 1);
  const roughReader = (detail) => {
    const base = fixtureReader(), asked = [];
    return {asked, getHeader: () => base.getHeader(), async getZxy(z, x, y) {
      asked.push(z);
      if (z === ROUGH_ZOOM) return {data: rough.buffer.slice(rough.byteOffset, rough.byteOffset + rough.byteLength)};
      return detail(() => base.getZxy(z, x, y));
    }};
  };

  // The detail waits: the rough layer draws, habitat only, with the label on.
  const gate = deferred();
  const reader = roughReader(async read => { await gate.promise; return read(); });
  const rig = seafloorRig({manifest: ROUGH, reader});
  t.after(() => rig.layer.destroy());
  await settle();
  assert.equal(reader.asked[0], ROUGH_ZOOM, 'the rough tiles are asked first');
  assert.equal(seafloorRough.value, true, 'labelled while only the rough layer is drawn');
  assert.deepEqual(drawnIds(rig), ['fixture-candidate-a'], 'rough habitat only; cells come with the detail');
  assert.equal(seafloorState.value.status, 'ready');
  assert.match(seafloorState.value.note, /^Rough outlines; full detail loading · 1 candidate in view · unverified; nominal depth/);
  assert.equal(rig.layer.mark('fixture-candidate-a').name, 'Habitat candidate, unverified', 'the rough candidate keeps its card');
  gate.release();
  await settle();
  assert.equal(seafloorRough.value, false, 'the label goes once the z12 detail has drawn');
  assert.deepEqual(drawnIds(rig), ['cell:3310:fx:1', 'fixture-candidate-a', 'fixture-candidate-deep', 'fixture-interpreted', 'fixture-search']);
  assert.equal(seafloorState.value.note, '2 candidates in view · 1 unranked search area · 1 unranked interpreted area · unverified; nominal depth');
  // After the detail has drawn, a new view reads detail only, as before.
  const before = reader.asked.length;
  camera.value = {latitude: 35.352, longitude: -120.947, zoom: 13};
  await settle();
  assert.ok(!reader.asked.slice(before).includes(ROUGH_ZOOM), 'no rough read once the detail has drawn');
  assert.equal(seafloorRough.value, false);
  rig.layer.destroy();

  // A failed detail read leaves the rough view and its label, and says so.
  const failing = roughReader(async () => { throw new Error('range failed'); });
  const broken = seafloorRig({manifest: ROUGH, reader: failing});
  t.after(() => broken.layer.destroy());
  await settle();
  assert.equal(seafloorRough.value, true, 'the label stays on when the detail fails');
  assert.deepEqual(drawnIds(broken), ['fixture-candidate-a']);
  assert.match(seafloorState.value.note, /^Rough outlines; full detail loading · .* · full detail could not load · try again$/);
  broken.layer.destroy();
  assert.equal(seafloorRough.value, false, 'destroy clears the label');

  // Without rough_first (today's archives) nothing rough is read or labelled.
  const plain = roughReader(read => read());
  const today = seafloorRig({reader: plain});
  t.after(() => today.layer.destroy());
  await settle();
  assert.ok(plain.asked.length > 0 && !plain.asked.includes(ROUGH_ZOOM));
  assert.equal(seafloorRough.value, false);
  assert.equal(drawnIds(today).length, 5);
});

// SCA1123-2135-08. Contract: the survey bounds a pan is judged against belong to the region now on screen. A
// superseded region's archive header, however late it settles, is dropped before it touches that shared state;
// otherwise the next pan says "No published seafloor survey in this view" over ground the new region surveys.
test('SCA1123-2135-08: a superseded region\'s archive header arriving first, last or failing last leaves the new region\'s survey bounds alone', async () => {
  const NORTH = {minLat: 36, maxLat: 37, minLon: -122, maxLon: -121, maxZoom: 12};  // the new region's survey
  const SOUTH = {minLat: 35, maxLat: 36, minLon: -121, maxLon: -120, maxZoom: 12};  // the old region's: misses HOME
  const HOME = {latitude: 36.1, longitude: -121.6, zoom: 14};
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  async function run(oldSettles) {
    configureStore({v2: true, storage: null});
    syncFromURL(`${PAGE_V2}?region=morro-bay&presentation=chart`);
    presentation.value = 'chart';
    layerList.value = ['seafloor'];
    camera.value = {latitude: 35.1, longitude: -120.6, zoom: 14};
    const started = deferred(), oldHeader = deferred(), newHeader = deferred(), newTile = deferred();
    let oldTiles = 0;
    const layer = createSeafloor({engine: {setVisible() {}, setData() {}}, page: () => PAGE_V2, now: () => Date.parse('2026-11-23T00:00:00Z'),
      size: () => ({width: 300, height: 250}),
      fetchFn: async url => {
        const id = url.includes('morro-bay') ? 'morro-bay' : 'monterey-point-sur';
        const ledger = JSON.stringify({region: id, reaches: []});
        if (url.endsWith('/ledger.json')) return new Response(ledger);
        return Response.json({...MANIFEST_BASE, region: id, ledger_sha256: createHash('sha256').update(ledger).digest('hex'), expires_at: '2026-12-01T00:00:00Z'});
      },
      open: url => url.includes('morro-bay')
        ? {getHeader() { started.release(); return oldHeader.promise; }, async getZxy() { oldTiles++; throw new Error('superseded archive must not draw'); }}
        : {getHeader: () => newHeader.promise, async getZxy() { newTile.release(); return undefined; }}});
    try {
      await started.promise;
      region.value = 'monterey-point-sur';
      camera.value = HOME;
      const settleOld = () => oldSettles === 'fails' ? oldHeader.release(Promise.reject(new Error('old archive range failed'))) : oldHeader.release(SOUTH);
      if (oldSettles === 'first') { settleOld(); await flush(); }
      newHeader.release(NORTH);
      await newTile.promise; await flush();
      const drawn = seafloorState.peek().note;
      if (oldSettles !== 'first') { settleOld(); await flush(); }
      camera.value = {...HOME, latitude: 36.1001};  // the pan
      await flush();
      return {drawn, panned: seafloorState.peek(), oldTiles};
    } finally { layer.destroy(); }
  }
  const control = await run('first'), late = await run('last'), failing = await run('fails');
  // Control, unaffected by the fix: the old header lands before the new region's own, so the new bounds always win.
  assert.match(control.drawn, /^0 candidates in view · unverified; nominal depth/);
  assert.equal(control.panned.status, 'ready');
  assert.match(control.panned.note, /^0 candidates in view · unverified; nominal depth/);
  // Catches `header = await archive.getHeader()` written before the superseded check: the old SOUTH bounds replace
  // NORTH after the new region drew, and the pan reports no survey where the new region has one.
  assert.doesNotMatch(late.panned.note, /No published seafloor survey/);
  assert.equal(late.panned.note, control.panned.note, 'completion order must not change the status for the same view and pan');
  assert.equal(late.panned.status, 'ready');
  // Catches the late header also disturbing the view that had already drawn.
  assert.equal(late.drawn, control.drawn);
  // Catches a late failure of the old archive fail()-ing or dropping the new region's archive and header.
  assert.equal(failing.panned.note, control.panned.note);
  assert.equal(failing.panned.status, 'ready');
  // Catches the superseded archive being drawn from once its header lands.
  assert.deepEqual([control.oldTiles, late.oldTiles, failing.oldTiles], [0, 0, 0]);
});
