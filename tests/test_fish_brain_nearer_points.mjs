// Fish Brain wave 2 np (AGE-2378): places north of Point Estero read at a nearer forecast point.
// Contracts: (1) the index gives a place a nearer_point only when a near-shore point of regions/cambria-san-simeon is
// nearer than its own point; (2) the day freeze (--near) adds those points' hours from the same run's Cambria and San
// Simeon feed, refuses another run, region or a missing point, and freezes exactly as before without it; (3) the
// evaluator reads a place at its nearer point only when the day carries it, then drops the far-point line (or names the
// nearer point when it is still over 15 km away); without it the answer is unchanged; (4) a place without a nearer point
// never moves. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const NEAR = read('../regions/cambria-san-simeon/region.json').forecast_points.filter(p => !p.offshore);
const OWN = read('../regions/morro-bay/region.json').forecast_points.filter(p => !p.offshore);
const {freezeDay} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {freezeWeek} = await import('../scripts/advisor/freeze-fish-brain-week.mjs');
const {evaluateSpot, readPoint} = await import('../server/advisor/fish-brain-spot.ts');

const RULES = [{species: 'surfperch', checked: '2026-11-30'}];
const NEAR_IDS = ['cambria', 'north-coast', 'san-simeon'];
const placeOf = id => INDEX.shore.find(s => s.habitat_id === id) ?? INDEX.pier.find(p => p.id === id);
const ownPoint = id => INDEX.shore.find(s => s.habitat_id === id)?.area_id ?? INDEX.pier.find(p => p.id === id)?.forecast_point;
const calm = id => ({[id]: {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points[ownPoint(id)].hours.map(h => ({t: h.t, max_ft: 2})), headlines: []}});
const req = (mode, place, over = {}) => ({mode, place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch',
  species: ['surfperch'], surf_limit_ft: 8, max_gust_kt: 25, ...over});
const ask = (r, day) => evaluateSpot(r, {index: INDEX, day, rules: RULES, local_surf: calm(r.place)});
/** The pinned day plus the three nearer points, each the pinned Point Estero hours through `f`. */
const withNear = (f = h => h, base = DAY) => {
  const d = structuredClone(base);
  for (const id of NEAR_IDS) d.points[id] = {latitude: 35.6, longitude: -121.2, hours: d.points.north.hours.map(f)};
  return d;
};
const farLine = r => r.unknowns.filter(u => u.id === 'forecast_point').map(u => u.why);

test('wave 2 np: a nearer point is a Cambria or San Simeon near-shore point nearer than the place\'s own', () => {
  const kms = (a, b) => Math.hypot((b[0] - a[0]) * 111.32 * Math.cos((a[1] + b[1]) / 2 * Math.PI / 180), (b[1] - a[1]) * 110.54);
  const withPoint = [...INDEX.shore, ...INDEX.pier].filter(p => p.nearer_point);
  assert.ok(withPoint.length > 0);
  for (const p of withPoint) {
    const n = NEAR.find(x => x.id === p.nearer_point.id);
    assert.ok(n, `${p.id}: ${p.nearer_point.id} is a near-shore cambria-san-simeon point`);
    assert.equal(p.nearer_point.name, n.name);
    if (p.forecast_km !== undefined) {
      assert.ok(p.nearer_point.km < p.forecast_km, `${p.id}: ${p.nearer_point.km} km is nearer than ${p.forecast_km} km`);
      assert.ok(Math.abs(kms(p.centre, [n.longitude, n.latitude]) - p.nearer_point.km) <= 0.06, `${p.id}: km from its point`);
    }
  }
  // Every place whose own point is Point Estero and that lies north of the Cambria point gets one; none south of Point
  // Estero does (Cayucos Pier, Morro Strand, the Port San Luis piers keep their own).
  const north = OWN.find(p => p.id === 'north'), cambria = NEAR.find(p => p.id === 'cambria');
  for (const p of INDEX.pier) {
    if (p.centre[1] > cambria.latitude) assert.ok(p.nearer_point, `${p.id} north of Cambria`);
    if (p.centre[1] < north.latitude) assert.equal(p.nearer_point, undefined, `${p.id} south of Point Estero`);
  }
  for (const s of INDEX.shore) if (s.ends && s.ends[0][1] < north.latitude) assert.equal(s.nearer_point, undefined, `${s.id} south of Point Estero`);
  // The places this was built for, as measured.
  assert.deepEqual(placeOf('san-simeon-pier').nearer_point, {id: 'san-simeon', name: 'Off San Simeon', km: 4.8});
  assert.deepEqual(placeOf('hearst-memorial-beach').nearer_point, {id: 'san-simeon', name: 'Off San Simeon', km: 4.5});
  assert.deepEqual(placeOf('ragged-point-trail-and-overlook').nearer_point, {id: 'north-coast', name: 'San Simeon outer coast', km: 15.1});
  assert.equal(placeOf('cayucos-pier').nearer_point, undefined);
  // Every stretch of a place carries the same nearer point.
  for (const s of INDEX.shore) assert.deepEqual(s.nearer_point, INDEX.shore.find(x => x.habitat_id === s.habitat_id).nearer_point, s.id);
});

/** The two published feeds carrying a day's wind and wave hours (as tests/test_fish_brain_rain.mjs), and a Cambria and San
 *  Simeon feed of the same runs whose points carry the day's Point Estero hours through `f`. */
function feedsOf(day, f = h => h, over = {}) {
  const series = hours => ({wave: {hourly: {time: hours.map(h => h.epoch), wave_height: hours.map(h => h.wave_ft)}},
    wind: {hourly: {time: hours.map(h => h.epoch), wind_speed_10m: hours.map(h => h.wind_kt), wind_gusts_10m: hours.map(h => h.gust_kt), wind_direction_10m: hours.map(h => h.wind_from)}}});
  const runs = s => ({last_run_initialisation_time: Date.parse(s) / 1000});
  const intelOf = (region, pts, wr = day.models.wind.run, vr = day.models.waves.run) => ({region_id: region, generated_at: day.as_of, forecast: {
    requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]),
    models: {gfs_global: {meta: runs(wr), data: pts.map(([, p]) => series(p.hours).wind)}, ncep_gfswave016: {meta: runs(vr), data: pts.map(([, p]) => series(p.hours).wave)}}}});
  const at = day.as_of;
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const far = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [far]}}}}};
  const nearPts = (over.points ?? NEAR_IDS).map(id => [id, {latitude: 35.6, longitude: -121.2, hours: day.points.north.hours.map(f)}]);
  const near = intelOf(over.region ?? 'cambria-san-simeon', nearPts, over.windRun, over.waveRun);
  if (over.generated) near.generated_at = over.generated;
  return {intelText: JSON.stringify(intelOf(day.region_id, Object.entries(day.points))), dailyText: JSON.stringify(daily), date: day.date,
    nearText: JSON.stringify(near)};
}

test('wave 2 np: the day freeze adds the nearer points from the same runs\' Cambria and San Simeon feed, and nothing without it', () => {
  const feeds = feedsOf(DAY, h => ({...h, gust_kt: h.gust_kt + 1}));
  const day = freezeDay(feeds), plain = freezeDay({...feeds, nearText: null});
  assert.deepEqual(Object.keys(plain.points), ['north', 'central', 'south', 'avila'], 'without --near: the region\'s points only');
  assert.deepEqual(Object.keys(day.points), ['north', 'central', 'south', 'avila', ...NEAR_IDS]);
  for (const id of NEAR_IDS) assert.deepEqual(day.points[id].hours.map(h => h.gust_kt), plain.points.north.hours.map(h => h.gust_kt + 1), id);
  assert.deepEqual(day.sources.near_intelligence.points, NEAR_IDS);
  assert.equal(day.sources.near_intelligence.path, 'feeds/regions/cambria-san-simeon/intelligence.json');
  assert.match(day.sources.near_intelligence.sha256, /^[0-9a-f]{64}$/);
  assert.match(day.method, / Nearer points: cambria, north-coast, san-simeon are the same runs' hours at the cambria-san-simeon feed's near-shore points/);
  const strip = d => ({...d, method: '', sources: {...d.sources, near_intelligence: undefined},
    points: Object.fromEntries(Object.entries(d.points).filter(([k]) => !NEAR_IDS.includes(k)))});
  assert.deepEqual(strip(day), strip({...plain, sources: {...plain.sources, near_intelligence: undefined}}), 'the nearer points are the only difference');
  const week = freezeWeek(feeds);
  const dated = week.dates.filter(d => d.points);
  assert.ok(dated.length > 0);
  for (const d of dated) assert.deepEqual(Object.keys(d.points).slice(-3), NEAR_IDS, d.date);
  assert.deepEqual(week.sources.near_intelligence.points, NEAR_IDS);
});

test('wave 2 np: a Cambria feed published before, at or after the main feed never moves the day\'s as_of', () => {
  // The as_of picks the surf issue, alerts and reviews in force for every answer; the near hours are the same runs.
  const plain = freezeDay({...feedsOf(DAY), nearText: null});
  const at = Date.parse(DAY.as_of);
  for (const dt of [-3600_000, -1000, 0, 1000, 5 * 3600_000]) {
    const day = freezeDay(feedsOf(DAY, h => h, {generated: new Date(at + dt).toISOString()}));
    assert.equal(day.as_of, plain.as_of, `near feed ${dt / 1000} s from the main feed`);
    assert.equal(day.issued_at, plain.issued_at);
    assert.equal(day.sources.near_intelligence.generated_at, new Date(at + dt).toISOString(), 'its own time is kept as provenance');
  }
});

test('wave 2 np: the day freeze refuses a Cambria feed of another region, run or without a nearer point', () => {
  const other = new Date(Date.parse(DAY.models.wind.run) + 6 * 3600_000).toISOString();
  assert.throws(() => freezeDay(feedsOf(DAY, h => h, {region: 'morro-bay'})), /the --near feed is for morro-bay, not cambria-san-simeon/);
  assert.throws(() => freezeDay(feedsOf(DAY, h => h, {windRun: other})), /other GFS or GFS-Wave runs than the main feed/);
  assert.throws(() => freezeDay(feedsOf(DAY, h => h, {waveRun: other})), /other GFS or GFS-Wave runs than the main feed/);
  assert.throws(() => freezeDay(feedsOf(DAY, h => h, {points: ['cambria', 'san-simeon']})), /no forecast point north-coast/);
});

test('wave 2 np: readPoint uses the nearer point only when the day has hours there', () => {
  const far = [{id: 'access', why: 'a'}, {id: 'forecast_point', why: 'the nearest forecast point (Point Estero) is 26.2 km away'}];
  const n = {id: 'san-simeon', name: 'Off San Simeon', km: 4.8};
  assert.deepEqual(readPoint(DAY, 'north', n, far), {point: 'north', unknowns: far}, 'not in the day: own point, unknowns unchanged');
  assert.deepEqual(readPoint(DAY, 'north', undefined, far), {point: 'north', unknowns: far});
  const empty = structuredClone(DAY);
  empty.points['san-simeon'] = {latitude: 0, longitude: 0, hours: []};
  assert.equal(readPoint(empty, 'north', n, far).point, 'north', 'a point with no hours is not read');
  assert.deepEqual(readPoint(withNear(), 'north', n, far), {point: 'san-simeon', unknowns: [{id: 'access', why: 'a'}]});
  assert.deepEqual(readPoint(withNear(), 'north', {...n, km: 15.1}, far).unknowns,
    [{id: 'access', why: 'a'}, {id: 'forecast_point', why: 'the nearest forecast point (Off San Simeon) is 15.1 km away: conditions here may differ'}]);
  assert.deepEqual(readPoint(withNear(), 'north', {...n, km: 15}, far).unknowns, [{id: 'access', why: 'a'}], '15 km is not over the limit');
});

test('wave 2 np: a pier and beaches north of Point Estero are read at their nearer point when the day carries it', () => {
  const rough = withNear(h => ({...h, gust_kt: h.gust_kt + 30, parts: h.parts.map(p => ({...p, ft: p.ft * 3}))}));
  // San Simeon Pier: the pinned day reads Point Estero; the same hours at San Simeon move only the named point and the
  // far-point line; gusts there over the limit skip it.
  const pier = req('pier', 'san-simeon-pier');
  const before = ask(pier, DAY), same = ask(pier, withNear()), gusty = ask(pier, rough);
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  assert.match(before.reasons[0], /^gusts up to [\d.]+ kt at the north forecast point /);
  assert.deepEqual(farLine(before), ['the nearest forecast point (Point Estero) is 26.2 km away']);
  assert.equal(same.decision, 'go');
  assert.equal(same.reasons[0], before.reasons[0].replace('at the north forecast point', 'at the san-simeon forecast point'));
  assert.deepEqual(same.reasons.slice(1), before.reasons.slice(1));
  assert.deepEqual(farLine(same), []);
  assert.deepEqual(same.unknowns, before.unknowns.filter(u => u.id !== 'forecast_point'));
  assert.equal(gusty.decision, 'skip');
  assert.match(gusty.reasons[0], /^gusts reach [\d.]+ kt by \d\d:\d\d, over your 25 kt limit$/);
  // Ragged Point: its nearer point is still over 15 km away and is named instead of Point Estero; the swell read there
  // decides.
  const rp = req('shore', 'ragged-point-trail-and-overlook');
  const rp0 = ask(rp, DAY), rp1 = ask(rp, withNear()), rp2 = ask(rp, rough);
  assert.deepEqual([rp1.decision, rp1.reasons], [rp0.decision, rp0.reasons]);
  assert.deepEqual(farLine(rp0), ['the nearest forecast point (Point Estero) is 46.5 km away: conditions here may differ']);
  assert.deepEqual(farLine(rp1), ['the nearest forecast point (San Simeon outer coast) is 15.1 km away: conditions here may differ']);
  assert.equal(rp2.decision, 'skip');
  assert.match(rp2.reasons[0], /^open and head-on to [\d.]+ ft at 16 s swell/);
  // A reviewed beach (no far-point line in the index) is read there too, with nothing added.
  const hm = req('shore', 'hearst-memorial-beach');
  const hm0 = ask(hm, DAY), hm2 = ask(hm, rough);
  assert.deepEqual(farLine(hm0), []);
  assert.deepEqual(farLine(hm2), []);
  assert.notDeepEqual(hm2.reasons[0], hm0.reasons[0], 'the facing line reads the nearer point\'s waves');
});

test('wave 2 np: a place without a nearer point never moves when the day carries the nearer points', () => {
  const rough = withNear(h => ({...h, gust_kt: h.gust_kt + 30, parts: h.parts.map(p => ({...p, ft: p.ft * 3}))}));
  for (const [mode, place] of [['pier', 'cayucos-pier'], ['pier', 'harford-pier-port-san-luis'], ['shore', 'cayucos-beach'], ['shore', 'coon-creek-beach-sand-and-gravel-beach']]) {
    assert.equal(placeOf(place).nearer_point, undefined, place);
    const a = ask(req(mode, place), DAY), b = ask(req(mode, place), rough);
    assert.deepEqual([b.decision, b.reasons, b.unknowns, b.window], [a.decision, a.reasons, a.unknowns, a.window], place);
  }
});
