// Wave 2 m (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice m): a shore place that only touches a protected area
// is answered for its stretches the frozen day screened at least 200 m outside every area. (1) The day freeze screens each
// stretch of such a place on its own segments (never sampled points), from the spots builder's own cut, and keeps each
// clear stretch's ends; the place screen also reads segments; (2) the evaluator answers only from clear stretches with
// ends, and a go names that one stretch by its ends and names the boundary as an unknown; without the screen, with no
// clear measured stretch or with a stretch the screen does not list, the place stays cannot-recommend as before; (3) the
// served day screens every stretch of every place that only touches an area. Early, unproven; not a legal finding.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const {stretchScreen, closureScreen, segSegMetres} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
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
// A test area whose one corner points at the beach from the south, its tip `gap` metres from it at x = `x`.
const spike = (name, x, gap) => ({type: 'Feature', properties: {NAME: name},
  geometry: {type: 'Polygon', coordinates: [[at(x - 90, -gap - 300), at(x + 90, -gap - 300), at(x, -gap), at(x - 90, -gap - 300)]]}});
const indexOf = f => stretchLines(f).map(s => ({id: s.sid, habitat_id: f.properties.id, vertices: s.points.length}));
const r5 = ([lon, lat]) => [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5];
const EVERY_20 = Array.from({length: 61}, (_, i) => i * 20);                            // 1.2 km, a vertex every 20 m

test('the freeze screens each stretch of a place that touches an area on its own, from the builder cut, with its ends', () => {
  const f = beach('test-beach', EVERY_20);
  const shore = indexOf(f), mpa = square('Test SMR', -100, 250);
  assert.equal(shore.length, 3, 'three ~400 m stretches');
  const {stretches, ends} = stretchScreen([mpa], {features: [f]}, shore, {'test-beach': [{name: 'Test SMR', how: 'touches'}]});
  assert.deepEqual(Object.keys(stretches), shore.map(s => s.id));
  assert.deepEqual(stretches['test-beach-1'], [{name: 'Test SMR', how: 'touches'}], 'the western stretch runs into the area');
  assert.deepEqual(stretches['test-beach-2'], [{name: 'Test SMR', how: 'touches'}], 'its first vertex is within 200 m of the edge');
  assert.deepEqual(stretches['test-beach-3'], [], 'the eastern stretch is more than 200 m outside');
  const third = stretchLines(f)[2].points;
  assert.deepEqual(ends, {'test-beach-3': [r5(third[0]), r5(third[third.length - 1])]}, 'ends only for the clear stretch');
  // A place the place screen calls clear, or one wholly inside an area, gets no stretch screen.
  assert.deepEqual(stretchScreen([mpa], {features: [f]}, shore, {'test-beach': []}), {stretches: {}, ends: {}});
  assert.deepEqual(stretchScreen([mpa], {features: [f]}, shore, {'test-beach': [{name: 'Test SMR', how: 'inside'}]}), {stretches: {}, ends: {}});
  // A stretch the builder does not cut that way is an error, never a clear stretch.
  assert.throws(() => stretchScreen([mpa], {features: [f]}, [{...shore[2], vertices: 3}], {'test-beach': [{name: 'Test SMR', how: 'touches'}]}),
    /stretch test-beach-3 is not the spots builder's cut of test-beach/);
});

test('every stretch and cut piece in the committed index is given back by the builder cut with its vertex count', () => {
  const reviewed = read('../catalog/shore-habitat/morro-bay.geojson'), pub = read('../catalog/advisor/fish-brain-shore-public.geojson');
  const features = [...reviewed.features, ...pub.features];
  const places = Object.fromEntries(features.map(f => [f.properties.id, [{name: 'Every place', how: 'touches'}]]));
  const {stretches, ends} = stretchScreen([], {features}, INDEX.shore, places);
  assert.deepEqual(Object.keys(stretches).sort(), INDEX.shore.map(s => s.id).sort());
  assert.ok(INDEX.shore.some(s => s.piece_of), 'the index has cut pieces');
  assert.ok(Object.values(stretches).every(x => x.length === 0), 'no area, nothing touched');
  assert.deepEqual(Object.keys(ends).sort(), Object.keys(stretches).sort());
});

test('the screen is exact on segments: a boundary between two vertices, or a corner closer than 200 m between them, is found', () => {
  // One 1.2 km edge with no vertex near a small area it runs through.
  const f = beach('long-edge', [0, 1200]);
  const shore = indexOf(f), small = square('Small SMCA', 580, 620, -20, 20);
  assert.equal(shore.length, 1);
  assert.deepEqual(stretchScreen([small], {features: [f]}, shore, {'long-edge': [{name: 'Small SMCA', how: 'touches'}]}).stretches,
    {'long-edge-1': [{name: 'Small SMCA', how: 'touches'}]});
  // An area the edge runs through whose corners are all 300 m away: only the crossing finds it.
  assert.deepEqual(closureScreen([square('Tall SMCA', 580, 620)], {features: [f]}, [])['long-edge'], [{name: 'Tall SMCA', how: 'touches'}]);
  // Both ends inside an area of two parts, the middle outside it: touches, never inside.
  const ends2 = {type: 'Feature', properties: {NAME: 'Split SMR'}, geometry: {type: 'MultiPolygon',
    coordinates: [square('', -100, 100).geometry.coordinates, square('', 1100, 1300).geometry.coordinates]}};
  assert.deepEqual(closureScreen([ends2], {features: [f]}, [])['long-edge'], [{name: 'Split SMR', how: 'touches'}]);
  // A corner 199.9 m from the beach between two of the points 20 m sampling would take (a 1190 m edge cut into 60 steps
  // of 19.83 m, the corner midway between two of them): both samples are just over 200 m from it.
  const g = beach('sampled-edge', [0, 1190]), cut = indexOf(g), hits = {'sampled-edge': [{name: 'Spike SMR', how: 'touches'}]};
  const x = 29.5 * 1190 / 60, h = 1190 / 120;
  const near = spike('Spike SMR', x, 199.9), far = spike('Spike SMR', x, 200.5);
  assert.ok(segSegMetres(at(x - h), at(x - h), at(x - 90, -499.9), at(x, -199.9)) > 200 && segSegMetres(at(x + h), at(x + h), at(x, -199.9), at(x + 90, -499.9)) > 200,
    'the sample points either side are more than 200 m away');
  const tip = cut[0];
  assert.equal(cut.length, 1);
  const screened = stretchScreen([near], {features: [g]}, cut, hits);
  assert.deepEqual(screened.stretches[tip.id], [{name: 'Spike SMR', how: 'touches'}], 'a corner 199.9 m away touches');
  assert.ok(!(tip.id in screened.ends));
  assert.deepEqual(stretchScreen([far], {features: [g]}, cut, hits).stretches[tip.id], [], 'a corner 200.5 m away is clear');
  // The place screen reads the same segments.
  assert.deepEqual(closureScreen([near], {features: [g]}, [])['sampled-edge'], [{name: 'Spike SMR', how: 'touches'}]);
  assert.deepEqual(closureScreen([far], {features: [g]}, [])['sampled-edge'], []);
  assert.deepEqual(closureScreen([small], {features: [f]}, [])['long-edge'], [{name: 'Small SMCA', how: 'touches'}]);
  // Wholly inside: every vertex in and no segment meeting the edge.
  assert.deepEqual(closureScreen([square('Big SMR', -100, 1300)], {features: [g]}, [])['sampled-edge'], [{name: 'Big SMR', how: 'inside'}]);
});

// The evaluator on the pinned 10 December replay: Cayucos is a go with a 2 ft local surf check (test_fish_brain_spot.mjs).
const inputs = (day, over = {}) => ({index: INDEX, day, rules: [{species: 'surfperch', checked: '2026-11-30'}],
  local_surf: {'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft: 2}))}}, ...over});
const SHORE = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
const TOUCH = [{name: 'Test SMCA', how: 'touches'}];
// Test ends for each stretch (lon, lat): one distinct pair per stretch number.
const endsFor = id => [[-120.9 - Number(id.split('-').pop()) / 1000, 35.45], [-120.9 - Number(id.split('-').pop()) / 1000, 35.451]];
const withScreen = (stretches, places = TOUCH, day = DAY, ends = undefined) => ({...day, closures: {...day.closures,
  places: {...day.closures.places, 'cayucos-beach': places},
  ...(stretches ? {stretches, ends: ends ?? Object.fromEntries(Object.entries(stretches).filter(([, v]) => v?.length === 0).map(([id]) => [id, endsFor(id)]))} : {})}});
const measured = INDEX.shore.filter(s => s.habitat_id === 'cayucos-beach' && s.normal_deg !== null && s.normal_spread_deg && !s.unknowns.some(u => u.id === 'aspect'));
const facing = s => `faces ${s.normal_deg}° (measured ${s.normal_spread_deg[0]}-${s.normal_spread_deg[1]}°)`;
const words = ([lon, lat]) => `${lat.toFixed(5)}° N, ${(-lon).toFixed(5)}° W`;
const named = s => `the ${s.length_m} m stretch from ${words(endsFor(s.id)[0])} to ${words(endsFor(s.id)[1])}`;
const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('a place that touches an area is answered only from a stretch screened clear of it, and a go names that stretch', () => {
  const plain = evaluateSpot(SHORE, inputs(DAY));
  assert.equal(plain.decision, 'go');
  assert.ok(measured.length >= 2, 'Cayucos has more than one measured stretch');
  const winner = measured.find(s => plain.reasons[0].startsWith(facing(s)));
  const other = measured.find(s => s.normal_deg !== winner.normal_deg);
  assert.ok(winner && other, 'two measured stretches with different facings');

  // Before (a day frozen without the stretch screen) and with no measured stretch clear: unanswered, as before. Ends
  // never make a stretch clear (an unlisted stretch with ends), and a clear stretch without good ends cannot be named.
  const all = Object.fromEntries(measured.map(s => [s.id, TOUCH]));
  const bad = [{}, {[other.id]: [endsFor(other.id)[0]]}, {[other.id]: [[Number.NaN, 35.45], [-120.9, 35.451]]}, {[other.id]: [[-120.9, 135.45], [-120.9, 35.451]]}];
  for (const day of [withScreen(null), withScreen(all), withScreen({[winner.id]: TOUCH}),
    withScreen({...all, [winner.id]: undefined}, TOUCH, DAY, {[winner.id]: endsFor(winner.id)}),
    ...bad.map(ends => withScreen({...all, [other.id]: []}, TOUCH, DAY, ends))]) {
    const r = evaluateSpot(SHORE, inputs(day));
    assert.equal(r.decision, 'cannot-recommend', 'a clear stretch without its ends cannot be named, so it is not answered');
    assert.equal(r.reasons[0], 'part of this beach touches Test SMCA: only a checked portion could be fished');
    assert.equal(r.window, null);
  }
  // A stretch the screen does not list is not clear: only `other` is listed clear, so only it is searched.
  const r = evaluateSpot(SHORE, inputs(withScreen({...all, [winner.id]: undefined, [other.id]: []})));
  assert.equal(r.decision, 'go');
  assert.ok(r.reasons[0].startsWith(facing(other)), `answered from the clear stretch: ${r.reasons[0]}`);
  assert.match(r.instruction, new RegExp(`^Fish the public Cayucos sandy shore, only ${esc(named(other))} \\(at least 200 m outside Test SMCA\\), on 2026-12-10, \\d\\d:\\d\\d-\\d\\d:\\d\\d Pacific\\.$`));
  assert.deepEqual(r.where, {area: 'Cayucos sandy shore', sector: named(other)});
  const u = r.unknowns.find(x => x.id === 'mpa_boundary');
  assert.match(u?.why ?? '', /only, at least 200 m outside Test SMCA on the published CDFW map, not a legal finding; the rest of this beach was not assessed for it.*check it on the CDFW map before fishing/);
  // A clear stretch never rescues a hazard: with a 4 ft local surf bound it is a skip, with no boundary line.
  const skip = evaluateSpot(SHORE, inputs(withScreen({[other.id]: []}), {local_surf: {'cayucos-beach': {source: 'test', issued_at: DAY.issued_at,
    hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft: 4}))}}}));
  assert.equal(skip.decision, 'skip');
  assert.ok(!skip.unknowns.some(x => x.id === 'mpa_boundary'));
  // Inside an area is still do-not-target, whatever the stretch screen says.
  assert.equal(evaluateSpot(SHORE, inputs(withScreen({[other.id]: []}, [{name: 'Test SMCA', how: 'inside'}]))).decision, 'do-not-target');
});

test('a go from one clear stretch never sends the angler to another outside part whose exposure is hazardous', () => {
  // A 7 ft southern swell (from 180°): head-on to one Cayucos stretch, not to another.
  const south = {...DAY, points: {...DAY.points, central: {hours: DAY.points.central.hours.map(h => ({...h,
    parts: h.parts.map(p => (p.kind === 'swell' ? {...p, from: 180, ft: 7} : p))}))}}};
  const alone = s => evaluateSpot(SHORE, inputs(withScreen(Object.fromEntries(measured.map(x => [x.id, x.id === s.id ? [] : TOUCH])), TOUCH, south)));
  const passing = measured.find(s => alone(s).decision === 'go'), hazardous = measured.find(s => alone(s).decision === 'skip');
  assert.ok(passing && hazardous, 'one stretch passes and another is open and head-on to the swell');
  assert.match(alone(hazardous).reasons[0], /^open and head-on to 7 ft/);
  // The hazardous stretch is not screened clear (part of it is near the area, part more than 200 m outside): the go
  // names only the passing stretch, never "the part of the beach outside the area", which would include the hazard.
  const r = evaluateSpot(SHORE, inputs(withScreen(Object.fromEntries(measured.map(x => [x.id, x.id === passing.id ? [] : TOUCH])), TOUCH, south)));
  assert.equal(r.decision, 'go');
  assert.ok(r.reasons[0].startsWith(facing(passing)));
  assert.ok(r.instruction.includes(`only ${named(passing)} (at least 200 m outside Test SMCA)`), r.instruction);
  assert.doesNotMatch(r.instruction, /the part (of this beach )?at least 200 m outside/);
  assert.ok(!r.instruction.includes(named(hazardous)));
  assert.equal(r.where.sector, named(passing));
  assert.match(r.unknowns.find(x => x.id === 'mpa_boundary').why, /the rest of this beach was not assessed for it/);
});

test('the served day screens every stretch of every shore place that only touches an area, with ends for each clear one', () => {
  const day = read('../catalog/advisor/fish-brain-day.json');
  const touching = Object.entries(day.closures.places).filter(([id, hits]) => hits.length && !hits.some(h => h.how === 'inside')
    && INDEX.shore.some(s => s.habitat_id === id)).map(([id]) => id);
  assert.ok(touching.length >= 10, `${touching.length} shore places touch an area`);
  const want = INDEX.shore.filter(s => touching.includes(s.habitat_id)).map(s => s.id).sort();
  assert.deepEqual(Object.keys(day.closures.stretches).sort(), want);
  const clear = want.filter(id => day.closures.stretches[id].length === 0);
  assert.ok(clear.length > 0 && clear.length < want.length, `${clear.length} of ${want.length} stretches clear`);
  assert.deepEqual(Object.keys(day.closures.ends).sort(), clear);
  assert.ok(Object.values(day.closures.ends).every(e => e.length === 2 && e.flat().length === 4 && e.flat().every(Number.isFinite)));
});
