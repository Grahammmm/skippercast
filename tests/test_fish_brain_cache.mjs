// Fish Brain FB06 PR-C (specs/work-flow/work/SKIPPERCAST/fb06-habitat-footprints-1208.md, AGE-2296): the neutral exposure
// cache (server/advisor/fish-brain-cache.ts). Contracts: (1) a cached answer equals the uncached one for every preset, on
// the day and across the week; (2) entries are shared across requests and no request field reaches a key; (3) replay with
// one alert, closure or rules input changed and everything else fixed drops the old winner at once; (4) entries expire at
// the next Pacific midnight (daylight-saving days included) or when the alert check runs out, and an expired check is never
// stored; (5) the cap evicts oldest first and held values are frozen. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const WEEK = read('./fixtures/fish-brain-replay-1210/fish-brain-week.json');
const HABITAT = read('../catalog/advisor/fish-brain-habitat.json');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const {weekWindow} = await import('../server/advisor/fish-brain-week.ts');
const {ExposureCache, nextPacificMidnight, revisionOf, CACHE_MAX} = await import('../server/advisor/fish-brain-cache.ts');
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay

const RULES = ['rockfish', 'lingcod', 'surfperch'].map(species => ({species, checked: '2026-11-30'}));
const SURF = {'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft: 2}))}};
const NOW = Date.parse('2026-12-08T20:00:00Z');
const inputs = (over = {}) => ({index: INDEX, day: DAY, rules: RULES, local_surf: SURF, habitat: HABITAT, ...over});
const shore = (place, over = {}) => ({mode: 'shore', place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3, ...over});
const SKIFF = {mode: 'boat', launch: 'port-san-luis-launch', date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1,
  max_gust_kt: 10, max_wave_ft: 8};
const fresh = (max, clock = () => NOW) => new ExposureCache(max, clock);
const json = x => JSON.parse(JSON.stringify(x));

test('FB06 cache: a cached answer equals the uncached one, on the day and across the week', () => {
  const cache = fresh();
  for (const req of [shore('cayucos-beach'), shore('morro-strand'), SKIFF]) {
    const plain = evaluateSpot(req, inputs());
    assert.deepEqual(json(evaluateSpot(req, inputs({cache}))), json(plain), 'cold');
    assert.deepEqual(json(evaluateSpot(req, inputs({cache}))), json(plain), 'warm');
  }
  assert.equal(evaluateSpot(shore('cayucos-beach'), inputs({cache})).decision, 'go');
  for (const {date: _d, ...trip} of [shore('cayucos-beach'), shore('morro-strand'), SKIFF]) {
    const w = {week: WEEK, index: INDEX, rules: RULES, habitat: HABITAT};
    assert.deepEqual(json(weekWindow(trip, null, {...w, cache})), json(weekWindow(trip, null, w)));
  }
  assert.ok(cache.hits > 0 && cache.size > 0 && cache.size <= CACHE_MAX);
});

test('FB06 cache: entries are shared across requests and hold no request field', () => {
  const cache = fresh();
  evaluateSpot(shore('cayucos-beach'), inputs({cache}));
  const {size, misses} = cache;
  assert.ok(size > 0);
  // Another angler, other limits and target, same beach and hours: every exposure is a hit.
  const other = shore('cayucos-beach', {target: 'zz-private-target', species: ['surfperch'], surf_limit_ft: 7.25, fish_min: 90, available: {start: '09:00', end: '11:00'}});
  evaluateSpot(other, inputs({cache}));
  assert.equal(cache.size, size);
  assert.equal(cache.misses, misses);
  for (const k of cache.keys()) for (const bad of ['zz-private-target', '7.25', 'surfperch', '"09:00"', 'fish_min', 'surf_limit']) assert.ok(!k.includes(bad), `${bad} in ${k}`);
  // The boat answer computes no shore exposure and stores nothing.
  const boat = fresh();
  evaluateSpot(SKIFF, inputs({cache: boat}));
  assert.equal(boat.size, 0);
});

test('FB06 cache: replay with one alert, closure or rules input changed drops the old winner', () => {
  const cache = fresh();
  const go = evaluateSpot(shore('cayucos-beach'), inputs({cache}));
  assert.equal(go.decision, 'go');
  const [zid, zone] = Object.entries(DAY.alerts).find(([, z]) => z.role === 'coastal');
  const alerted = {...DAY, alerts: {...DAY.alerts, [zid]: {...zone, alerts: [{event: 'Small Craft Advisory', onset: null, ends: null}]}}};
  const changes = [
    ['alert', inputs({day: alerted}), 'skip'],
    ['closure', inputs({day: {...DAY, closures: {...DAY.closures, places: {...DAY.closures.places, 'cayucos-beach': [{name: 'Test MPA', how: 'inside'}]}}}}), 'do-not-target'],
    ['rules', inputs({rules: RULES.map(r => ({...r, closed: [DAY.date]}))}), 'do-not-target'],
  ];
  for (const [what, inp, decision] of changes) {
    const plain = evaluateSpot(shore('cayucos-beach'), inp);
    const cached = evaluateSpot(shore('cayucos-beach'), {...inp, cache});
    assert.equal(cached.decision, decision, what);
    assert.deepEqual(json(cached), json(plain), what);
    assert.notEqual(revisionOf(inp, NOW, 'r').key, revisionOf(inputs(), NOW, 'r').key, `${what} changes the revision`);
  }
  // And back: the original inputs give the original go.
  assert.deepEqual(json(evaluateSpot(shore('cayucos-beach'), inputs({cache}))), json(go));
});

test('FB06 cache: expiry at the next Pacific midnight or when the alert check runs out', () => {
  const at = iso => Date.parse(iso);
  assert.equal(nextPacificMidnight(at('2026-12-08T20:00:00Z')), at('2026-12-09T08:00:00Z'));
  assert.equal(nextPacificMidnight(at('2026-03-08T09:30:00Z')), at('2026-03-09T07:00:00Z'), 'spring forward');
  assert.equal(nextPacificMidnight(at('2026-03-08T07:30:00Z')), at('2026-03-08T08:00:00Z'));
  assert.equal(nextPacificMidnight(at('2026-11-01T07:30:00Z')), at('2026-11-02T08:00:00Z'), 'fall back');
  assert.equal(nextPacificMidnight(at('2026-11-01T20:00:00Z')), at('2026-11-02T08:00:00Z'));
  let clock = NOW;
  const cache = fresh(CACHE_MAX, () => clock);
  evaluateSpot(shore('cayucos-beach'), inputs({cache}));
  const misses = cache.misses;
  evaluateSpot(shore('cayucos-beach'), inputs({cache}));
  assert.equal(cache.misses, misses, 'warm before midnight');
  clock = nextPacificMidnight(NOW);
  evaluateSpot(shore('cayucos-beach'), inputs({cache}));
  assert.equal(cache.misses, 2 * misses, 'recomputed after midnight');
  // An alert check older than the gate allows at the answer's as-of time is never stored.
  const [zid, zone] = Object.entries(DAY.alerts).find(([, z]) => z.role === 'coastal');
  const old = {...DAY, alerts: {...DAY.alerts, [zid]: {...zone, checked_at: new Date(Date.parse(DAY.as_of ?? DAY.issued_at) - 37 * 3600_000).toISOString()}}};
  const none = fresh();
  evaluateSpot(shore('cayucos-beach'), inputs({day: old, cache: none}));
  assert.equal(none.size, 0);
  const rev = revisionOf(inputs(), NOW, 'r');
  assert.ok(rev.expires > NOW && rev.expires <= nextPacificMidnight(NOW));
});

test('FB06 cache: the cap evicts oldest first and held values are frozen', () => {
  const cache = fresh(3);
  const r = evaluateSpot(shore('cayucos-beach'), inputs({cache}));
  assert.equal(cache.size, 3);
  assert.ok(r.exposure.length && r.exposure.every(e => Object.isFrozen(e) && Object.isFrozen(e.parts)));
  const before = cache.keys();
  evaluateSpot(shore('morro-strand'), inputs({cache}));
  assert.equal(cache.size, 3);
  assert.ok(before.every(k => !cache.keys().includes(k)), 'the oldest entries left first');
});
