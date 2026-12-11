// Fish Brain wave 2 tl (AGE-2378): thunderstorms over a kayak or boat trip, from the wind model's weather code.
// Contracts: (1) the day freeze keeps the GFS run's hourly WMO weather code as wx_code when the feed publishes it (a missing
// value is null), and freezes exactly as before when it does not; (2) on a day frozen with codes, a kayak or boat trip whose
// hours carry a thunderstorm code (95, 96, 99) is skipped with the hour and the code named, even when another hour has no
// code, and otherwise an hour without a code cannot reach go (fails closed) and never hides a wind, gust or wave hazard; (3) a go says the code shows no thunderstorm through the return; (4) a day frozen
// without codes answers exactly as before. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const LAUNCHES = read('../catalog/advisor/fish-brain-launches.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const {freezeDay} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {evaluateSpot, thunderCode, THUNDER_WMO} = await import('../server/advisor/fish-brain-spot.ts');
const {ENTRANCE, LAUNCH_HOURS, SPOT_PRESETS} = await import('../server/advisor/fish-brain-spot-card.ts');
await (await import('./_fish_brain_replay.mjs')).pinReplay();
const OPEN_REEF = [{species: 'rockfish', checked: '2026-11-30'}, {species: 'lingcod', checked: '2026-11-30'}];
const KAYAK = SPOT_PRESETS.find(p => p.id === 'psl-kayak').request;
const SKIFF = SPOT_PRESETS.find(p => p.id === 'psl-skiff').request;
const after = new Date(Date.parse(LAUNCHES.reviewed_at) + 3600_000).toISOString();
/** The pinned day with small seas at avila (as the kayak tests) and, when `code` is given, every point's hours carrying
 *  wx_code = code(HH:MM). */
const dayWith = (code = null) => {
  const d = structuredClone(DAY);
  d.points.avila.hours = d.points.avila.hours.map(h => ({...h, wave_ft: 2.5}));
  if (code) for (const p of Object.values(d.points)) p.hours = p.hours.map(h => ({...h, wx_code: code(h.t.slice(11, 16))}));
  return d;
};
const run = (req, day) => evaluateSpot({...req, date: DAY.date}, {index: INDEX, day, rules: OPEN_REEF, entrance: ENTRANCE, launch_hours: LAUNCH_HOURS, as_of: after});
const RUN = 'GFS run 2026-12-08 12Z';
const PASS = `; no thunderstorm in the ${RUN} weather code through your return`;

/** The two published feeds carrying the pinned day's wind and wave hours (`code`: also a weather_code series). */
function feedsOf(day, code = null) {
  const pts = Object.entries(day.points), at = day.as_of;
  const waves = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)}}));
  const winds = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wind_speed_10m: p.hours.map(h => h.wind_kt),
    wind_gusts_10m: p.hours.map(h => h.gust_kt), wind_direction_10m: p.hours.map(h => h.wind_from),
    ...(code ? {weather_code: p.hours.map(h => code(h.t.slice(11, 16)))} : {})}}));
  const runs = s => ({last_run_initialisation_time: Date.parse(s) / 1000});
  const intel = {region_id: day.region_id, generated_at: at, forecast: {requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]),
    models: {gfs_global: {meta: runs(day.models.wind.run), data: winds}, ncep_gfswave016: {meta: runs(day.models.waves.run), data: waves}}}};
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const far = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [far]}}}}};
  return {intelText: JSON.stringify(intel), dailyText: JSON.stringify(daily), date: day.date};
}

test('wave 2 tl: the day freeze keeps the GFS weather code when the feed publishes it, and nothing when it does not', () => {
  const wet = freezeDay(feedsOf(DAY, t => (t === '09:00' ? 95 : t === '10:00' ? null : 3)));
  const hours = wet.points.avila.hours;
  assert.equal(hours.find(h => h.t.slice(11, 16) === '09:00').wx_code, 95);
  assert.equal(hours.find(h => h.t.slice(11, 16) === '10:00').wx_code, null, 'a missing value is null, never 0');
  assert.equal(hours.find(h => h.t.slice(11, 16) === '11:00').wx_code, 3);
  assert.match(wet.method, / Weather code: wx_code is the same GFS run's WMO weather code for each hour as Open-Meteo publishes it \(.*95, 96 and 99 are thunderstorms\), a model reading, not an NWS forecast\.$/);
  const dry = freezeDay(feedsOf(DAY));
  assert.ok(Object.values(dry.points).every(p => p.hours.every(h => !Object.hasOwn(h, 'wx_code'))), 'no weather_code series: no wx_code');
  assert.doesNotMatch(dry.method, /Weather code:/);
  const strip = d => ({...d, method: '', sources: {...d.sources, intelligence: {...d.sources.intelligence, sha256: ''}},
    points: Object.fromEntries(Object.entries(d.points).map(([k, p]) => [k, {...p, hours: p.hours.map(({wx_code: _w, ...h}) => h)}]))});
  assert.deepEqual(strip(wet), strip(dry), 'the code (and the input it came in) is the only difference');
});

test('wave 2 tl: thunderCode is off without a series, and fails closed with one', () => {
  assert.deepEqual([...THUNDER_WMO].sort(), [95, 96, 99]);
  const hrs = d => d.points.avila.hours.filter(h => ['08:00', '09:00', '10:00'].includes(h.t.slice(11, 16)));
  assert.deepEqual(thunderCode(DAY, 'avila', hrs(DAY)), {status: 'off', why: ''});
  const calm = dayWith(() => 2);
  assert.deepEqual(thunderCode(calm, 'avila', hrs(calm)), {status: 'pass', why: `no thunderstorm in the ${RUN} weather code through your return`});
  for (const code of [95, 96, 99]) {
    const d = dayWith(t => (t === '09:00' ? code : 61));
    assert.deepEqual(thunderCode(d, 'avila', hrs(d)), {status: 'hazard',
      why: `the ${RUN} weather code marks a thunderstorm at the avila forecast point at 09:00 (WMO ${code}; a model reading, not an NWS forecast): NWS says no place outside is safe when thunderstorms are in the area`});
  }
  for (const bad of [null, 2.5, '95']) {
    const d = dayWith(t => (t === '10:00' ? bad : 0));
    assert.deepEqual(thunderCode(d, 'avila', hrs(d)), {status: 'missing',
      why: 'the frozen forecast has no weather code for 10:00 of your trip at the avila forecast point: a thunderstorm cannot be ruled out'}, String(bad));
  }
  const late = dayWith(t => (t === '16:00' ? 95 : 0));
  assert.equal(thunderCode(late, 'avila', hrs(late)).status, 'pass', 'a storm outside the trip hours does not count');
  const both = dayWith(t => (t === '08:00' ? null : t === '10:00' ? 95 : 0));
  assert.equal(thunderCode(both, 'avila', hrs(both)).status, 'hazard', 'a known thunderstorm outranks an earlier missing hour');
});

test('wave 2 tl: a trip with both a missing hour and a thunderstorm hour is skipped, naming the storm', () => {
  // Odd hours storm, even hours missing: every candidate trip window holds both.
  const mixed = dayWith(t => (Number(t.slice(0, 2)) % 2 ? 95 : null));
  for (const req of [KAYAK, SKIFF]) {
    const ans = run(req, mixed);
    assert.equal(ans.decision, 'skip', `${req.mode}: ${ans.reasons.join(' | ')}`);
    assert.match(ans.reasons[0], /weather code marks a thunderstorm at the avila forecast point at \d\d:00 \(WMO 95;/);
  }
});

test('wave 2 tl: a missing weather code never hides a wind, gust or wave hazard on a kayak or boat trip', () => {
  /** Every point's hours carry no weather code (null) plus `over` (e.g. wind far above every limit). */
  const gapWith = over => {
    const d = dayWith(() => null);
    for (const p of Object.values(d.points)) p.hours = p.hours.map(h => ({...h, ...over}));
    return d;
  };
  const cases = [
    [KAYAK, {wind_kt: 30, gust_kt: 35}, /^sustained wind reaches 30 kt by \d\d:00, Small Craft Advisory strength/],
    [KAYAK, {wave_ft: 12}, /^offshore seas reach 12 ft during the paddle, Small Craft Advisory strength/],
    [SKIFF, {gust_kt: 45}, /^gusts reach 45 kt by \d\d:00 before you could be back, over your \d+ kt limit$/],
    [SKIFF, {wave_ft: 20}, /^offshore waves reach 20 ft during the trip, over your [\d.]+ ft limit$/],
  ];
  for (const [req, over, why] of cases) {
    const ans = run(req, gapWith(over));
    assert.equal(ans.decision, 'skip', `${req.mode} ${JSON.stringify(over)}: ${ans.reasons.join(' | ')}`);
    assert.match(ans.reasons[0], why);
  }
});

test('wave 2 tl: a kayak trip skips a thunderstorm hour; a go names the code; a day without codes is unchanged', () => {
  const before = run(KAYAK, dayWith());
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  assert.match(before.reasons[1], /Small Craft Advisory strength$/, 'no codes: the reason is as before');
  const clear = run(KAYAK, dayWith(() => 1));
  assert.deepEqual([clear.decision, clear.window, clear.reasons[0], clear.reasons[2]], [before.decision, before.window, before.reasons[0], before.reasons[2]]);
  assert.equal(clear.reasons[1], before.reasons[1] + PASS);
  const storm = run(KAYAK, dayWith(() => 95));
  assert.equal(storm.decision, 'skip', storm.reasons.join(' | '));
  assert.match(storm.reasons[0], /^the GFS run 2026-12-08 12Z weather code marks a thunderstorm at the avila forecast point at \d\d:00 \(WMO 95; a model reading, not an NWS forecast\): NWS says no place outside is safe/);
  assert.equal(storm.window, null);
  const gap = run(KAYAK, dayWith(() => null));
  assert.equal(gap.decision, 'cannot-recommend', gap.reasons.join(' | '));
  assert.match(gap.reasons[0], /^the frozen forecast has no weather code for \d\d:00 of your trip at the avila forecast point: a thunderstorm cannot be ruled out$/);
  // A storm only after the trip's return (16:00) leaves the go and its window alone.
  const late = run(KAYAK, dayWith(t => (t === '16:00' ? 99 : 0)));
  assert.deepEqual([late.decision, late.window], [before.decision, before.window]);
});

test('wave 2 tl: a boat trip skips a thunderstorm hour, an hour without a code cannot be a go, and a go names the code', () => {
  const before = run(SKIFF, dayWith());
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  const clear = run(SKIFF, dayWith(() => 3));
  assert.deepEqual([clear.decision, clear.window, clear.trip], [before.decision, before.window, before.trip]);
  assert.equal(clear.reasons[1], before.reasons[1] + PASS);
  const storm = run(SKIFF, dayWith(() => 96));
  assert.equal(storm.decision, 'skip', storm.reasons.join(' | '));
  assert.match(storm.reasons[0], /weather code marks a thunderstorm at the avila forecast point at \d\d:00 \(WMO 96;/);
  assert.match(storm.instruction, /^Skip a .* boat trip on 2026-12-10: the GFS run/);
  const gap = run(SKIFF, dayWith(() => null));
  assert.equal(gap.decision, 'cannot-recommend', gap.reasons.join(' | '));
  assert.match(gap.reasons[0], /^the frozen forecast has no weather code for \d\d:00 of your trip/);
});
