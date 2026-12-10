// Wave 2 m (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice m): a shore place that only touches a protected area
// is answered for its stretches the frozen day screened at least 200 m outside every area. (1) The day freeze screens each
// stretch of such a place on its own densified vertices, from the spots builder's own cut; (2) the evaluator answers only
// from clear stretches, says so on a go and names the boundary as an unknown; without the screen, with no clear measured
// stretch or with a stretch the screen does not list, the place stays cannot-recommend as before; (3) the served day
// screens every stretch of every place that only touches an area. Early, unproven; not a legal finding.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const {stretchScreen, densify} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {stretchLines, OUT} = await import('../scripts/advisor/build-fish-brain-spots.mjs');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const INDEX = read(`../${OUT}`);
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');

// A straight test beach running east along 35.5 N; a square test area over its western end.
const LAT = 35.5, M_LON = 1 / (111_320 * Math.cos(LAT * Math.PI / 180)), M_LAT = 1 / 110_540;
const at = (x, y = 0) => [-121 + x * M_LON, LAT + y * M_LAT];
const beach = (id, xs) => ({type: 'Feature', properties: {id}, geometry: {type: 'LineString', coordinates: xs.map(x => at(x))}});
const square = (name, x0, x1, y0 = -300, y1 = 300) => ({type: 'Feature', properties: {NAME: name},
  geometry: {type: 'Polygon', coordinates: [[at(x0, y0), at(x1, y0), at(x1, y1), at(x0, y1), at(x0, y0)]]}});
const indexOf = f => stretchLines(f).map(s => ({id: s.sid, habitat_id: f.properties.id, vertices: s.points.length}));

test('the freeze screens each stretch of a place that touches an area on its own, from the builder cut', () => {
  const f = beach('test-beach', Array.from({length: 61}, (_, i) => i * 20));          // 1.2 km, a vertex every 20 m
  const shore = indexOf(f), mpa = square('Test SMR', -100, 250);
  assert.equal(shore.length, 3, 'three ~400 m stretches');
  const out = stretchScreen([mpa], {features: [f]}, shore, {'test-beach': [{name: 'Test SMR', how: 'touches'}]});
  assert.deepEqual(Object.keys(out), shore.map(s => s.id));
  assert.deepEqual(out['test-beach-1'], [{name: 'Test SMR', how: 'touches'}], 'the western stretch runs into the area');
  assert.deepEqual(out['test-beach-2'], [{name: 'Test SMR', how: 'touches'}], 'its first vertex is within 200 m of the edge');
  assert.deepEqual(out['test-beach-3'], [], 'the eastern stretch is more than 200 m outside');
  // A place the place screen calls clear, or one wholly inside an area, gets no stretch screen.
  assert.deepEqual(stretchScreen([mpa], {features: [f]}, shore, {'test-beach': []}), {});
  assert.deepEqual(stretchScreen([mpa], {features: [f]}, shore, {'test-beach': [{name: 'Test SMR', how: 'inside'}]}), {});
  // A stretch the builder does not cut that way is an error, never a clear stretch.
  assert.throws(() => stretchScreen([mpa], {features: [f]}, [{...shore[2], vertices: 3}], {'test-beach': [{name: 'Test SMR', how: 'touches'}]}),
    /stretch test-beach-3 is not the spots builder's cut of test-beach/);
});

test('every stretch and cut piece in the committed index is given back by the builder cut with its vertex count', () => {
  const reviewed = read('../catalog/shore-habitat/morro-bay.geojson'), pub = read('../catalog/advisor/fish-brain-shore-public.geojson');
  const features = [...reviewed.features, ...pub.features];
  const places = Object.fromEntries(features.map(f => [f.properties.id, [{name: 'Every place', how: 'touches'}]]));
  const out = stretchScreen([], {features}, INDEX.shore, places);
  assert.deepEqual(Object.keys(out).sort(), INDEX.shore.map(s => s.id).sort());
  assert.ok(INDEX.shore.some(s => s.piece_of), 'the index has cut pieces');
  assert.ok(Object.values(out).every(x => x.length === 0), 'no area, nothing touched');
});

test('a boundary between two far vertices is still found: the stretch is densified before it is screened', () => {
  const f = beach('long-edge', [0, 1200]);                                             // one 1.2 km edge, no vertex near the area
  const shore = indexOf(f), mpa = square('Small SMCA', 580, 620, -20, 20);
  assert.equal(shore.length, 1);
  assert.deepEqual(stretchScreen([mpa], {features: [f]}, shore, {'long-edge': [{name: 'Small SMCA', how: 'touches'}]}),
    {'long-edge-1': [{name: 'Small SMCA', how: 'touches'}]});
  const d = densify(f.geometry.coordinates);
  assert.equal(d.length, 61, 'a point every 20 m');
  assert.deepEqual([d[0], d[d.length - 1]], f.geometry.coordinates, 'the ends are kept');
});

// The evaluator on the pinned 10 December replay: Cayucos is a go with a 2 ft local surf check (test_fish_brain_spot.mjs).
const inputs = (day, over = {}) => ({index: INDEX, day, rules: [{species: 'surfperch', checked: '2026-11-30'}],
  local_surf: {'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft: 2}))}}, ...over});
const SHORE = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
const TOUCH = [{name: 'Test SMCA', how: 'touches'}];
const withScreen = (stretches, places = TOUCH) => ({...DAY, closures: {...DAY.closures, places: {...DAY.closures.places, 'cayucos-beach': places},
  ...(stretches ? {stretches} : {})}});
const measured = INDEX.shore.filter(s => s.habitat_id === 'cayucos-beach' && s.normal_deg !== null && s.normal_spread_deg && !s.unknowns.some(u => u.id === 'aspect'));
const facing = s => `faces ${s.normal_deg}° (measured ${s.normal_spread_deg[0]}-${s.normal_spread_deg[1]}°)`;

test('a place that touches an area is answered only from a stretch screened clear of it, and a go says so', () => {
  const plain = evaluateSpot(SHORE, inputs(DAY));
  assert.equal(plain.decision, 'go');
  assert.ok(measured.length >= 2, 'Cayucos has more than one measured stretch');
  const winner = measured.find(s => plain.reasons[0].startsWith(facing(s)));
  const other = measured.find(s => s.normal_deg !== winner.normal_deg);
  assert.ok(winner && other, 'two measured stretches with different facings');

  // Before (a day frozen without the stretch screen) and with no measured stretch clear: unanswered, as before.
  const all = Object.fromEntries(measured.map(s => [s.id, TOUCH]));
  for (const day of [withScreen(null), withScreen(all), withScreen({[winner.id]: TOUCH})]) {
    const r = evaluateSpot(SHORE, inputs(day));
    assert.equal(r.decision, 'cannot-recommend');
    assert.equal(r.reasons[0], 'part of this beach touches Test SMCA: only a checked portion could be fished');
    assert.equal(r.window, null);
  }
  // A stretch the screen does not list is not clear: only `other` is listed clear, so only it is searched.
  const r = evaluateSpot(SHORE, inputs(withScreen({...all, [winner.id]: undefined, [other.id]: []})));
  assert.equal(r.decision, 'go');
  assert.ok(r.reasons[0].startsWith(facing(other)), `answered from the clear stretch: ${r.reasons[0]}`);
  assert.match(r.instruction, /^Fish the public Cayucos sandy shore, only the part at least 200 m outside Test SMCA on 2026-12-10, \d\d:\d\d-\d\d:\d\d Pacific\.$/);
  const u = r.unknowns.find(x => x.id === 'mpa_boundary');
  assert.match(u?.why ?? '', /at least 200 m outside Test SMCA on the published CDFW map, not a legal finding.*check it on the CDFW map before fishing/);
  // A clear stretch never rescues a hazard: with a 4 ft local surf bound it is a skip, with no boundary line.
  const skip = evaluateSpot(SHORE, inputs(withScreen({[other.id]: []}), {local_surf: {'cayucos-beach': {source: 'test', issued_at: DAY.issued_at,
    hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft: 4}))}}}));
  assert.equal(skip.decision, 'skip');
  assert.ok(!skip.unknowns.some(x => x.id === 'mpa_boundary'));
  // Inside an area is still do-not-target, whatever the stretch screen says.
  assert.equal(evaluateSpot(SHORE, inputs(withScreen({[other.id]: []}, [{name: 'Test SMCA', how: 'inside'}]))).decision, 'do-not-target');
});

test('the served day screens every stretch of every shore place that only touches an area', () => {
  const day = read('../catalog/advisor/fish-brain-day.json');
  const touching = Object.entries(day.closures.places).filter(([id, hits]) => hits.length && !hits.some(h => h.how === 'inside')
    && INDEX.shore.some(s => s.habitat_id === id)).map(([id]) => id);
  assert.ok(touching.length >= 10, `${touching.length} shore places touch an area`);
  const want = INDEX.shore.filter(s => touching.includes(s.habitat_id)).map(s => s.id).sort();
  assert.deepEqual(Object.keys(day.closures.stretches).sort(), want);
  const clear = want.filter(id => day.closures.stretches[id].length === 0);
  assert.ok(clear.length > 0 && clear.length < want.length, `${clear.length} of ${want.length} stretches clear`);
});
