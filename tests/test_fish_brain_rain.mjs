// Fish Brain wave 2 rn (AGE-2378): rain around a beach or pier window.
// Contracts: (1) the day freeze keeps the GFS run's hourly precipitation as rain_mm when the feed publishes it, and freezes
// exactly as before when it does not; (2) a pier answer on a day frozen with rain drops the pier's static "rain is not in
// the frozen forecast" unknown; on a day without rain it keeps it; (3) a beach or pier go names the model's rain over the
// whole hours around its window (each hour's total is over the hour before its time), and when those hours are not all
// kept it says so as an unknown; (4) rain never changes a decision. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const {freezeDay} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {evaluateSpot, rainOver} = await import('../server/advisor/fish-brain-spot.ts');

const RULES = [{species: 'surfperch', checked: '2026-11-30'}];
const COON = 'coon-creek-beach-sand-and-gravel-beach';
const pointOf = id => INDEX.shore.find(s => s.habitat_id === id)?.area_id ?? INDEX.pier.find(p => p.id === id)?.forecast_point;
const calm = id => ({[id]: {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points[pointOf(id)].hours.map(h => ({t: h.t, max_ft: 2})), headlines: []}});
const shoreReq = (place, over = {}) => ({mode: 'shore', place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 8, ...over});
const pierReq = (place, over = {}) => ({mode: 'pier', place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], max_gust_kt: 40, surf_limit_ft: 3, ...over});
const ask = (req, day) => evaluateSpot(req, {index: INDEX, day, rules: RULES, local_surf: calm(req.place)});
/** The pinned day with every hour given a rain total: `mm(t)` by the hour's local HH:MM (0 when none). */
const rainy = (mm = () => 0, base = DAY) => {
  const d = structuredClone(base);
  for (const p of Object.values(d.points)) p.hours = p.hours.map(h => ({...h, rain_mm: mm(h.t.slice(11, 16))}));
  return d;
};
const RUN = 'GFS run 2026-12-08 12Z; a model forecast, not a radar reading';

/** The two published feeds carrying the pinned day's wind and wave hours (`rain`: also a precipitation series). */
function feedsOf(day, rain = null) {
  const pts = Object.entries(day.points), at = day.as_of;
  const waves = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)}}));
  const winds = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wind_speed_10m: p.hours.map(h => h.wind_kt),
    wind_gusts_10m: p.hours.map(h => h.gust_kt), wind_direction_10m: p.hours.map(h => h.wind_from),
    ...(rain ? {precipitation: p.hours.map(h => rain(h.t.slice(11, 16)))} : {})}}));
  const runs = s => ({last_run_initialisation_time: Date.parse(s) / 1000});
  const intel = {region_id: day.region_id, generated_at: at, forecast: {requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]),
    models: {gfs_global: {meta: runs(day.models.wind.run), data: winds}, ncep_gfswave016: {meta: runs(day.models.waves.run), data: waves}}}};
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const far = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [far]}}}}};
  return {intelText: JSON.stringify(intel), dailyText: JSON.stringify(daily), date: day.date};
}

test('wave 2 rn: the day freeze keeps the GFS hourly rain when the feed publishes it, and nothing when it does not', () => {
  const wet = freezeDay(feedsOf(DAY, t => (t === '09:00' ? 1.2 : t === '10:00' ? null : 0)));
  const hours = wet.points.central.hours;
  assert.equal(hours.find(h => h.t.slice(11, 16) === '09:00').rain_mm, 1.2);
  assert.equal(hours.find(h => h.t.slice(11, 16) === '10:00').rain_mm, null, 'a missing value is null, never 0');
  assert.equal(hours.find(h => h.t.slice(11, 16) === '11:00').rain_mm, 0);
  assert.match(wet.method, / Rain: rain_mm is the same GFS run's precipitation in mm over the hour before each hour's time, a model forecast, not a radar or gauge reading\.$/);
  const dry = freezeDay(feedsOf(DAY));
  assert.ok(Object.values(dry.points).every(p => p.hours.every(h => !Object.hasOwn(h, 'rain_mm'))), 'no precipitation series: no rain_mm');
  assert.doesNotMatch(dry.method, /Rain:/);
  const strip = d => ({...d, method: '', sources: {...d.sources, intelligence: {...d.sources.intelligence, sha256: ''}},
    points: Object.fromEntries(Object.entries(d.points).map(([k, p]) => [k, {...p, hours: p.hours.map(({rain_mm: _r, ...h}) => h)}]))});
  assert.deepEqual(strip(wet), strip(dry), 'rain (and the input it came in) is the only difference');
});

test('wave 2 rn: rainOver reads the whole hours around the window, each total over the hour before its time', () => {
  const day = rainy(t => ({'09:00': 0.4, '10:00': 1.26, '11:00': 0.03}[t] ?? 0));
  assert.equal(rainOver(day, 'central', 8 * 60 + 30, 10 * 60 + 30),
    `1.7 mm of rain in the forecast at the central forecast point 08:00-11:00, the whole hours around your window; the wettest hour ends 10:00 (1.3 mm) (${RUN})`);
  assert.equal(rainOver(day, 'central', 6 * 60, 8 * 60), `no rain in the forecast at the central forecast point 06:00-08:00, the whole hours around your window (${RUN})`);
  assert.equal(rainOver(day, 'central', 10 * 60 + 30, 11 * 60),
    `a trace of rain in the forecast at the central forecast point 10:00-11:00, the whole hours around your window; the wettest hour ends 11:00 (a trace) (${RUN})`);
  assert.equal(rainOver(day, 'central', 16 * 60, 17 * 60 + 30), null, 'the 18:00 total (17:00-18:00) is not kept');
  assert.equal(rainOver(DAY, 'central', 8 * 60 + 30, 10 * 60 + 30), null, 'a day frozen without rain');
  assert.equal(rainOver(rainy(t => (t === '10:00' ? -1 : 0)), 'central', 8 * 60 + 30, 10 * 60 + 30), null, 'a negative total is unreadable');
  assert.equal(rainOver(day, 'nowhere', 8 * 60, 9 * 60), null);
});

test('wave 2 rn: a pier on a day frozen with rain drops its rain unknown; a go names the rain; the decision never moves', () => {
  assert.ok(INDEX.pier.every(p => p.unknowns.some(u => u.id === 'rain')), 'every indexed pier carries the static rain unknown');
  const before = ask(pierReq('cayucos-pier'), DAY);
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  assert.ok(before.unknowns.some(u => u.id === 'rain'), 'a day without rain keeps the unknown');
  assert.equal(before.rain, undefined);
  const point = pointOf('cayucos-pier');
  const wet = ask(pierReq('cayucos-pier'), rainy(t => (t === '10:00' ? 2.5 : 0)));
  assert.deepEqual([wet.decision, wet.window, wet.reasons], [before.decision, before.window, before.reasons], 'rain is never a veto');
  assert.ok(!wet.unknowns.some(u => u.id === 'rain'), wet.unknowns.map(u => u.id).join(','));
  assert.deepEqual(wet.window, {start: '09:00', end: '11:00'});
  assert.equal(wet.rain, `2.5 mm of rain in the forecast at the ${point} forecast point 09:00-11:00, the whole hours around your window; the wettest hour ends 10:00 (2.5 mm) (${RUN})`);
  // A skip on the same day: no rain line, and the static unknown is still answered.
  const skip = ask(pierReq('cayucos-pier', {max_gust_kt: 1}), rainy());
  assert.equal(skip.decision, 'skip');
  assert.equal(skip.rain, undefined);
  assert.ok(!skip.unknowns.some(u => u.id === 'rain'));
  // A window whose last hour's total is not kept: the go says so instead of a partial line.
  const late = ask(pierReq('cayucos-pier', {available: {start: '15:30', end: '17:30'}}), rainy());
  assert.equal(late.decision, 'go', late.reasons.join(' | '));
  assert.equal(late.rain, undefined);
  assert.deepEqual(late.unknowns.filter(u => u.id === 'rain'), [{id: 'rain', why: 'the frozen forecast has no rain total for every hour around your window'}]);
});

test('wave 2 rn: a beach go names the rain around its window; a day without rain adds nothing', () => {
  const before = ask(shoreReq(COON), DAY);
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  assert.equal(before.rain, undefined);
  assert.ok(!before.unknowns.some(u => u.id === 'rain'));
  const dry = ask(shoreReq(COON), rainy());
  assert.deepEqual([dry.decision, dry.window, dry.reasons, dry.unknowns], [before.decision, before.window, before.reasons, before.unknowns]);
  const [s, e] = [dry.window.start, dry.window.end];
  const h = x => +x.slice(0, 2) * 60 + +x.slice(3);
  const from = Math.floor(h(s) / 60) * 60, to = Math.ceil(h(e) / 60) * 60, hh = m => `${String(m / 60).padStart(2, '0')}:00`;
  assert.equal(dry.rain, `no rain in the forecast at the ${pointOf(COON)} forecast point ${hh(from)}-${hh(to)}, the whole hours around your window (${RUN})`);
});

// Review RETURN at 97fd35e8: a day frozen with a rain series can still lack a total (freezeDay keeps a missing value as
// null). Inside the window that is a gap the go names; outside it the window's line stands; neither moves a decision.
test('wave 2 rn: a missing or invalid total inside the window is a named gap; one outside it is not', () => {
  const GAP = [{id: 'rain', why: 'the frozen forecast has no rain total for every hour around your window'}];
  const pierBefore = ask(pierReq('cayucos-pier'), DAY);
  assert.deepEqual(pierBefore.window, {start: '09:00', end: '11:00'});
  for (const [what, bad] of [['null', null], ['negative', -1]]) {
    for (const at of ['10:00', '11:00']) {
      const r = ask(pierReq('cayucos-pier'), rainy(t => (t === at ? bad : 0)));
      assert.deepEqual([r.decision, r.window, r.reasons], [pierBefore.decision, pierBefore.window, pierBefore.reasons], `pier ${what} ${at}`);
      assert.equal(r.rain, undefined, `pier ${what} ${at}`);
      assert.deepEqual(r.unknowns.filter(u => u.id === 'rain'), GAP, `pier ${what} ${at}: the gap, not the static "not in the frozen forecast" line`);
    }
  }
  const pierOut = ask(pierReq('cayucos-pier'), rainy(t => (t === '15:00' ? null : 0)));
  assert.match(pierOut.rain, /^no rain in the forecast at the .* forecast point 09:00-11:00/);
  assert.ok(!pierOut.unknowns.some(u => u.id === 'rain'), 'a gap outside the window: no rain unknown');
  const shoreBefore = ask(shoreReq(COON), DAY);
  const h = x => +x.slice(0, 2) * 60 + +x.slice(3), hh = m => `${String(m / 60).padStart(2, '0')}:00`;
  const inside = hh(Math.floor(h(shoreBefore.window.start) / 60) * 60 + 60);
  assert.ok(h(inside) > h(shoreBefore.window.start) - 60 && h(inside) - 60 < h(shoreBefore.window.end), `${inside} ends an hour of the window`);
  for (const bad of [null, -1]) {
    const r = ask(shoreReq(COON), rainy(t => (t === inside ? bad : 0)));
    assert.deepEqual([r.decision, r.window, r.reasons], [shoreBefore.decision, shoreBefore.window, shoreBefore.reasons]);
    assert.equal(r.rain, undefined);
    assert.deepEqual(r.unknowns.filter(u => u.id === 'rain'), GAP, `beach ${bad} ${inside}`);
  }
  const shoreOut = ask(shoreReq(COON), rainy(t => (t === '17:00' ? null : 0)));
  assert.ok(h(shoreBefore.window.end) <= 16 * 60, 'the 17:00 total is outside the window');
  assert.match(shoreOut.rain, /^no rain in the forecast /);
  assert.ok(!shoreOut.unknowns.some(u => u.id === 'rain'));
});
