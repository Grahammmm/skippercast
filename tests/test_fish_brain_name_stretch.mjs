// Wave 2 n (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice n): a go on a beach with more than one stretch names
// the stretch it assessed by its two ends, never the whole beach, whose other stretches may face the waves differently.
// (1) Every shore record in the index carries its first and last vertex (`ends`), the same ends the day freeze gives from
// the builder's cut; (2) a go names the winning stretch by those ends (instruction, where.sector, a `stretch` unknown);
// (3) under a swell head-on to one stretch it names only the passing one; (4) a one-stretch beach, an index without
// usable ends and every answer that is not a go name no stretch; (5) the protected-area path (wave 2 m) is unchanged.
// Early, unproven.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const {stretchScreen} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {OUT} = await import('../scripts/advisor/build-fish-brain-spots.mjs');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const INDEX = read(`../${OUT}`);
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');

// The evaluator on the pinned 10 December replay: Cayucos is a go with a 2 ft local surf check (test_fish_brain_spot.mjs).
const surf = ft => ({'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft: ft}))}});
const inputs = (over = {}) => ({index: INDEX, day: DAY, rules: [{species: 'surfperch', checked: '2026-11-30'}], local_surf: surf(2), ...over});
const SHORE = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
const cayucos = INDEX.shore.filter(s => s.habitat_id === 'cayucos-beach');
const measured = cayucos.filter(s => s.normal_deg !== null && s.normal_spread_deg && !s.unknowns.some(u => u.id === 'aspect'));
const facing = s => `faces ${s.normal_deg}° (measured ${s.normal_spread_deg[0]}-${s.normal_spread_deg[1]}°)`;
const words = ([lon, lat]) => `${lat.toFixed(5)}° N, ${(-lon).toFixed(5)}° W`;
const named = s => `the ${s.length_m} m stretch from ${words(s.ends[0])} to ${words(s.ends[1])}`;
const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const withShore = shore => ({...INDEX, shore: [...INDEX.shore.filter(s => s.habitat_id !== 'cayucos-beach'), ...shore]});

test('every shore record carries the ends the day freeze gives from the builder cut', () => {
  const reviewed = read('../catalog/shore-habitat/morro-bay.geojson'), pub = read('../catalog/advisor/fish-brain-shore-public.geojson');
  const features = [...reviewed.features, ...pub.features];
  const places = Object.fromEntries(features.map(f => [f.properties.id, [{name: 'Every place', how: 'touches'}]]));
  const {ends} = stretchScreen([], {features}, INDEX.shore, places);
  assert.equal(Object.keys(ends).length, INDEX.shore.length);
  for (const s of INDEX.shore) assert.deepEqual(s.ends, ends[s.id], s.id);
  assert.ok(INDEX.shore.some(s => s.piece_of), 'cut pieces are covered too');
});

test('a go on a beach with several stretches names the one it assessed by its ends', () => {
  assert.ok(cayucos.length >= 2 && measured.length >= 2, 'Cayucos has more than one measured stretch');
  const r = evaluateSpot(SHORE, inputs());
  assert.equal(r.decision, 'go');
  const winner = measured.find(s => r.reasons[0].startsWith(facing(s)));
  assert.ok(winner, `the reasons name one measured stretch's facing: ${r.reasons[0]}`);
  assert.match(r.instruction, new RegExp(`^Fish the public Cayucos sandy shore, ${esc(named(winner))}, on 2026-12-10, \\d\\d:\\d\\d-\\d\\d:\\d\\d Pacific\\.$`));
  assert.deepEqual(r.where, {area: 'Cayucos sandy shore', sector: named(winner)});
  const u = r.unknowns.filter(x => x.id === 'stretch');
  assert.equal(u.length, 1);
  assert.equal(u[0].why, `this answer is for ${named(winner)} only, the part of this beach that ranked best; the other ${cayucos.length - 1} stretch${cayucos.length > 2 ? 'es' : ''} here may face the waves differently, so fish this part`);
  assert.ok(!r.unknowns.some(x => x.id === 'mpa_boundary'), 'no protected area here');
  // Two stretches, one without a measured facing: the go still names the measured one, and the other is one stretch.
  const other = cayucos.find(s => s.id !== winner.id);
  const unmeasured = {...other, normal_deg: null, normal_spread_deg: null, fan: null, unknowns: [...other.unknowns, {id: 'aspect', why: 'test'}]};
  const two = evaluateSpot(SHORE, inputs({index: withShore([winner, unmeasured])}));
  assert.equal(two.decision, 'go');
  assert.deepEqual(two.where, {area: 'Cayucos sandy shore', sector: named(winner)});
  assert.equal(two.unknowns.find(x => x.id === 'stretch')?.why, `this answer is for ${named(winner)} only, the part of this beach that ranked best; the other 1 stretch here may face the waves differently, so fish this part`);
});

test('under a swell head-on to one stretch, the go names only the passing stretch', () => {
  // A 7 ft southern swell (from 180°): head-on to one Cayucos stretch, not to another (test_fish_brain_mpa_outside.mjs).
  const south = {...DAY, points: {...DAY.points, central: {hours: DAY.points.central.hours.map(h => ({...h,
    parts: h.parts.map(p => (p.kind === 'swell' ? {...p, from: 180, ft: 7} : p))}))}}};
  const alone = s => evaluateSpot(SHORE, inputs({day: south, index: withShore([s])}));
  const passing = measured.filter(s => alone(s).decision === 'go'), hazardous = measured.filter(s => alone(s).decision === 'skip');
  assert.ok(passing.length && hazardous.length, 'one stretch passes and another is open and head-on to the swell');
  const r = evaluateSpot(SHORE, inputs({day: south}));
  assert.equal(r.decision, 'go');
  const winner = passing.find(s => r.where.sector === named(s));
  assert.ok(winner, `the named stretch is one that passes alone: ${r.where.sector}`);
  assert.ok(r.reasons[0].startsWith(facing(winner)), 'the reasons are that stretch\'s exposure');
  for (const s of hazardous) assert.notEqual(r.where.sector, named(s), `never the hazardous stretch ${s.id}`);
});

test('a one-stretch beach, an index without usable ends and an answer that is not a go name no stretch', () => {
  const plain = evaluateSpot(SHORE, inputs());
  const winner = measured.find(s => plain.reasons[0].startsWith(facing(s)));
  const whole = /^Fish the public Cayucos sandy shore on 2026-12-10, \d\d:\d\d-\d\d:\d\d Pacific\.$/;
  const strip = ({ends, ...s}) => s;
  for (const [why, index] of [['one stretch', withShore([winner])], ['no ends', withShore(cayucos.map(strip))],
    ['bad ends', withShore(cayucos.map(s => ({...s, ends: [[Number.NaN, 35.45], s.ends[1]]})))],
    ['one end', withShore(cayucos.map(s => ({...s, ends: [s.ends[0]]})))],
    ['latitude out of range', withShore(cayucos.map(s => ({...s, ends: [[s.ends[0][0], 135.4], s.ends[1]]})))]]) {
    const r = evaluateSpot(SHORE, inputs({index}));
    assert.equal(r.decision, 'go', why);
    assert.match(r.instruction, whole, why);
    assert.deepEqual(r.where, {area: 'Cayucos sandy shore'}, why);
    assert.ok(!r.unknowns.some(x => x.id === 'stretch'), why);
  }
  const skip = evaluateSpot(SHORE, inputs({local_surf: surf(4)}));
  assert.equal(skip.decision, 'skip');
  assert.equal(skip.where, null);
  assert.ok(!skip.unknowns.some(x => x.id === 'stretch'));
  assert.doesNotMatch(skip.instruction, /stretch from/);
});

test('a place that touches a protected area keeps the wave 2 m answer, with no second stretch line', () => {
  const TOUCH = [{name: 'Test SMCA', how: 'touches'}];
  const other = measured[measured.length - 1];
  const day = {...DAY, closures: {...DAY.closures, places: {...DAY.closures.places, 'cayucos-beach': TOUCH},
    stretches: Object.fromEntries(measured.map(s => [s.id, s.id === other.id ? [] : TOUCH])), ends: {[other.id]: other.ends}}};
  const r = evaluateSpot(SHORE, inputs({day}));
  assert.equal(r.decision, 'go', r.reasons.join(' | '));
  assert.match(r.instruction, new RegExp(`^Fish the public Cayucos sandy shore, only ${esc(named(other))} \\(at least 200 m outside Test SMCA\\), on `));
  assert.deepEqual(r.where, {area: 'Cayucos sandy shore', sector: named(other)});
  assert.equal(r.unknowns.filter(x => x.id === 'mpa_boundary').length, 1);
  assert.ok(!r.unknowns.some(x => x.id === 'stretch'));
});
