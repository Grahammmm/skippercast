// Fish Brain FB06's habitat index (scripts/advisor/build-fish-brain-habitat.py -> catalog/advisor/fish-brain-habitat.json;
// specs 014 FB06, AGE-2296). The builder needs held CoNED tiles, so CI checks the committed file's contracts instead of
// rebuilding it: (1) every FB04 place has records and every record names its source, data age and footprint; (2) outside a
// footprint a record reads "not measured here" and carries no value; (3) "possible rocky structure" appears only in a
// covered structure record inside a reviewed window; (4) no coordinates beyond the two reviewed windows' footprints, no catch or best-spot wording. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const TEXT = read('catalog/advisor/fish-brain-habitat.json');
const INDEX = JSON.parse(TEXT);
const SPOTS = JSON.parse(read('catalog/advisor/fish-brain-spots.json'));
const LAYERS = {shore: ['foreshore_slope'], sea: ['depth_band', 'structure', 'substrate_cdfw', 'substrate_usgs']};
const FOOTPRINTS = new Set(['covered', 'partial', 'not-measured']);
const records = () => Object.entries(INDEX.places).flatMap(([id, p]) => p.records.map(r => ({id, kind: p.kind, ...r})));

test('the habitat index is dated, labelled and covers every FB04 place with its layers', () => {
  assert.equal(INDEX.version, 'fb06-habitat-v1');
  assert.equal(INDEX.label, 'early, unproven');
  assert.equal(INDEX.region_id, SPOTS.region_id);
  assert.equal(INDEX.built_from.spots.version, SPOTS.version);
  assert.ok(INDEX.sources.coned.tiles.length && INDEX.sources.coned.tiles.every(t => /^[0-9a-f]{64}$/.test(t.sha256)), 'tiles are hashed');
  const want = [...SPOTS.shore.map(s => [s.id, 'shore']), ...SPOTS.sea.map(c => [c.id, 'sea'])];
  assert.deepEqual(Object.keys(INDEX.places).sort(), want.map(([id]) => id).sort());
  for (const [id, kind] of want) {
    assert.equal(INDEX.places[id].kind, kind, id);
    assert.deepEqual(INDEX.places[id].records.map(r => r.layer), LAYERS[kind], id);
  }
});

test('every record names its source, data age and footprint; outside a footprint there is no value', () => {
  const sources = new Set([INDEX.sources.coned.source_id, INDEX.sources.D0134.source_id, INDEX.sources.D0123.source_id]);
  for (const r of records()) {
    assert.ok(sources.has(r.source_id), `${r.id} ${r.layer} source`);
    assert.ok(FOOTPRINTS.has(r.footprint), `${r.id} ${r.layer} footprint`);
    assert.ok(r.covered_share >= 0 && r.covered_share <= 1, `${r.id} ${r.layer} share`);
    if (r.footprint === 'covered') {
      assert.ok(r.value && r.data_age, `${r.id} ${r.layer}: a covered record carries a value and its data age`);
      assert.match(r.text, /^Measured here: .*compiled \d{4}$/, `${r.id} ${r.layer}`);
    } else {
      assert.equal(r.value, null, `${r.id} ${r.layer}: nothing is filled outside the footprint`);
      assert.match(r.text, /^Not measured here: /, `${r.id} ${r.layer}`);
    }
  }
  for (const r of records().filter(x => x.layer === 'foreshore_slope' && x.footprint === 'covered')) {
    assert.ok(r.covered_share >= INDEX.constants.covered_share, `${r.id}: covered needs ${INDEX.constants.covered_share} of transects`);
  }
  for (const r of records().filter(x => x.layer.startsWith('substrate_'))) {
    assert.equal(r.footprint, 'not-measured', `${r.id} ${r.layer}: not held or not qualified on this build`);
  }
});

test('"possible rocky structure" only inside a reviewed window; no catch, best-spot or invented-class wording', () => {
  const windows = new Set(INDEX.sources.windows.map(w => w.id));
  for (const r of records()) {
    const rocky = /rock/i.test(r.text) || r.value?.class === 'possible rocky structure';
    if (rocky) {
      assert.equal(r.layer, 'structure', `${r.id}: rock wording only on the structure layer`);
      assert.equal(r.footprint, 'covered');
      assert.ok(windows.has(r.window), `${r.id}: inside a reviewed window`);
    }
    assert.doesNotMatch(r.text, /\b(best|hotspot|catch|bite|guarante|validated|reef|sand|lee|calm|safe)/i, `${r.id} ${r.layer}`);
  }
});

test('no coordinates, rasters or images in the index beyond the two reviewed windows\' footprints', () => {
  // The only coordinates are each reviewed window's footprint: the public headland reference point and half-side the
  // builder used (scripts/advisor/build-fish-brain-habitat.py WINDOWS), so the evaluator can check a place against it.
  const script = read('scripts/advisor/build-fish-brain-habitat.py');
  for (const w of INDEX.sources.windows) {
    assert.deepEqual(Object.keys(w.footprint).sort(), ['centre', 'half_m'], w.id);
    assert.equal(w.footprint.half_m, 1600, w.id);
    assert.ok(script.includes(`'id': '${w.id}', 'name': '${w.name}', 'centre': (${w.footprint.centre.join(', ')})`), `${w.id}: the builder's centre`);
  }
  const rest = JSON.stringify({...INDEX, sources: {...INDEX.sources, windows: INDEX.sources.windows.map(({footprint, ...w}) => w)}});
  assert.doesNotMatch(rest, /"(centre|center|coordinates|lon|lat|longitude|latitude|bbox|geometry)"/);
  assert.doesNotMatch(rest, /-12[0-4]\.\d{2}|\b3[2-9]\.\d{3}/, 'no lon/lat-like numbers');
  assert.doesNotMatch(TEXT, /\.(png|jpe?g|webp)"/i, 'no preview images');
  // Wave 2 (AGE-2378) indexes every public shore place, so the bound is per place: a raster or point list would break it.
  assert.ok(TEXT.length < 1_000 * Object.keys(INDEX.places).length, 'summaries only');
});
