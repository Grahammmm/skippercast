// Fish Brain wave 2 hr (AGE-2378): the NOAA HRRR 3 km wind (registry D0090) beside GFS on pier, kayak and boat limits.
// Contracts: (1) the day freeze keeps the daily feed's HRRR read on each hour the run covers at a forecast point with the
// same coordinates and a sea cell: the step's value, or between two steps at most 3 h apart the higher of the two; nothing
// past its last step, at a land cell, at other coordinates or from a feed without it ok (then the day freezes exactly as
// before), and the week carries it too; its retrieval never moves the day's or week's as_of (the alert, surf and closure
// gates' boundary), so a late retrieval changes no gate; one later than as_of is kept as wind_as_of, the wind limits' own
// evaluation time, and an undated one as no retrieval; (2) windCheck raises each hour's wind and gust to the HRRR's where
// higher, keeps a missing GFS value missing, and reads GFS alone, saying so, at a point not read, for a read with no
// retrieval time, or for a run started or a read retrieved after the time the limits are evaluated as of (a given replay
// time, else the day's wind_as_of or as_of); a read retrieved after as_of names its retrieval and the answer carries
// wind_as_of; (3) a pier, kayak or boat trip whose HRRR wind or gust is over a limit is skipped naming the HRRR run,
// and a go names which models its limit line read; (4) a day frozen without HRRR answers exactly as before. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const LAUNCHES = read('../catalog/advisor/fish-brain-launches.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const {freezeDay, hrrrOf, HRRR_SOURCE} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {freezeWeek} = await import('../scripts/advisor/freeze-fish-brain-week.mjs');
const {evaluateSpot, windCheck} = await import('../server/advisor/fish-brain-spot.ts');
const {ENTRANCE, LAUNCH_HOURS, SPOT_PRESETS, SPOT_PLACES, fishBrainSpotCard} = await import('../server/advisor/fish-brain-spot-card.ts');
const {useReplay, fishBrainWeekCard, readWeekAsk} = await import('../server/advisor/fish-brain-week.ts');
const {replay1210, pinReplay} = await import('./_fish_brain_replay.mjs');
await pinReplay();

const RUN = '2026-12-08T12:00:00Z', LABEL = 'the 3 km HRRR (run 2026-12-08 12Z)';
const HOUR = 3600;
/** The daily feed's hrrr-wind source: one point per frozen point (same coordinates, sea cell) unless `points` is given;
 *  `steps(name)` gives each point's [epoch, wind, gust] steps (default: hourly from the run to 48 h, 5 kt / 6 kt). */
const feedHrrr = ({steps = null, points = null, status = 'ok', over = {}} = {}) => {
  const run = Date.parse(RUN) / 1000;
  const flat = Array.from({length: 49}, (_, i) => [run + i * HOUR, 5, 6]);
  const pts = points ?? Object.entries(DAY.points).map(([name, p]) => ({name: `HRRR ${name}`, latitude: p.latitude, longitude: p.longitude, cell: 'sea',
    hours: (steps?.(name) ?? flat).map(([t, w, g]) => ({time: new Date(t * 1000).toISOString().replace('.000Z', 'Z'), wind_kn: w, wind_from_deg: 300, gust_kn: g}))}));
  return {name: 'NOAA HRRR 3 km wind forecast (NOMADS)', url: 'https://nomads.ncep.noaa.gov/gribfilter.php?ds=hrrr_2d', status, checked_at: DAY.as_of,
    data_retrieved_at: DAY.issued_at, data: {cycle: RUN, points: pts}, ...over};
};
/** The two published feeds carrying the pinned day's wind and wave hours (`hrrr`: also the daily feed's HRRR source). */
function feedsOf(day, hrrr = null, date = day.date) {
  const pts = Object.entries(day.points), at = day.as_of;
  const waves = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)}}));
  const winds = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wind_speed_10m: p.hours.map(h => h.wind_kt),
    wind_gusts_10m: p.hours.map(h => h.gust_kt), wind_direction_10m: p.hours.map(h => h.wind_from)}}));
  const runs = s => ({last_run_initialisation_time: Date.parse(s) / 1000});
  const intel = {region_id: day.region_id, generated_at: at, forecast: {requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]),
    models: {gfs_global: {meta: runs(day.models.wind.run), data: winds}, ncep_gfswave016: {meta: runs(day.models.waves.run), data: waves}}}};
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const far = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [far]}}}, ...(hrrr ? {[HRRR_SOURCE]: hrrr} : {})}};
  return {intelText: JSON.stringify(intel), dailyText: JSON.stringify(daily), date};
}
const hhmm = h => h.t.slice(11, 16);
/** The pinned day with `hrrr(name, HH:MM)` ({wind_kt, gust_kt} or undefined) on each hour and the HRRR run block. */
const withHrrr = (hrrr, base = DAY, over = {}) => {
  const d = structuredClone(base);
  for (const [name, p] of Object.entries(d.points)) p.hours = p.hours.map(h => { const x = hrrr(name, hhmm(h)); return x ? {...h, hrrr: x} : h; });
  d.hrrr = {id: HRRR_SOURCE, name: 'NOAA HRRR 3 km wind forecast (NOMADS)', url: null, run: RUN, checked_at: DAY.as_of, retrieved_at: DAY.issued_at,
    last_step: '2026-12-10T12:00:00Z', points: Object.fromEntries(Object.entries(d.points).map(([n, p]) => [n, {name: n, latitude: p.latitude, longitude: p.longitude}])), ...over};
  return d;
};

test('wave 2 hr: the day freeze keeps the HRRR run on the hours it covers, the higher step between steps, and nothing past it', () => {
  const run = Date.parse(RUN) / 1000;
  // Hourly to 17 h, then 3-hourly to 48 h, as the pipeline reads it; the north point's 3-hourly values climb so a between
  // hour must take the higher; the last step is 2026-12-10 12Z (04:00 Pacific): later hours get none.
  const steps = () => [...Array.from({length: 18}, (_, i) => [run + i * HOUR, 4, 5]), ...Array.from({length: 11}, (_, i) => [run + (18 + 3 * i) * HOUR, 10 + i, 20 + i])];
  const day = freezeDay(feedsOf(DAY, feedHrrr({steps})));
  assert.deepEqual(day.hrrr, {id: 'hrrr-wind', name: 'NOAA HRRR 3 km wind forecast (NOMADS)', url: 'https://nomads.ncep.noaa.gov/gribfilter.php?ds=hrrr_2d',
    run: RUN, checked_at: DAY.as_of, retrieved_at: DAY.issued_at, last_step: '2026-12-10T12:00:00Z',
    points: Object.fromEntries(Object.entries(DAY.points).map(([n, p]) => [n, {name: `HRRR ${n}`, latitude: p.latitude, longitude: p.longitude}]))});
  const north = day.points.north.hours;
  const at = t => north.find(h => hhmm(h) === t);
  // 2026-12-10 04:00 Pacific = 12Z = 48 h, the last step (10 + 10, 20 + 10); 03:00 Pacific = 45 h step; nothing at 05:00+.
  assert.equal(day.date, '2026-12-10');
  assert.deepEqual(at('04:00')?.hrrr, {wind_kt: 20, gust_kt: 30});
  for (const h of north.filter(h => hhmm(h) > '04:00')) assert.ok(!Object.hasOwn(h, 'hrrr'), `${hhmm(h)}: past the last step`);
  assert.match(day.method, / HRRR: hrrr is the daily feed's NOAA HRRR 3 km model wind and gust \(run 2026-12-08T12:00:00Z, last step 2026-12-10T12:00:00Z\) at the same coordinates' sea cell for north, central, south, avila: .* A second model forecast, not an observation; its retrieval \(data_retrieved_at, retrieved_at\) does not move as_of, and the limits read it only when it was retrieved by the time they are evaluated as of: as_of, or wind_as_of \(the retrieval, later than as_of\) for the wind limits alone\.$/);
  assert.equal(day.as_of, DAY.as_of, 'a read retrieved before the other checks leaves as_of alone');
  assert.ok(!Object.hasOwn(day, 'wind_as_of'), 'and needs no later wind time');
  // A retrieval after every other check is kept with its time, leaves as_of (the gates' boundary) alone, and becomes the
  // wind limits' own evaluation time.
  const later = freezeDay(feedsOf(DAY, feedHrrr({over: {data_retrieved_at: '2026-12-08T19:50:00Z'}})));
  assert.deepEqual([later.as_of, later.hrrr.retrieved_at, later.wind_as_of], [DAY.as_of, '2026-12-08T19:50:00Z', '2026-12-08T19:50:00Z']);
  // An undated read keeps no retrieval time (never the check's start in its place) and no wind time.
  for (const over of [{data_retrieved_at: undefined}, {data_retrieved_at: 'soon'}]) {
    const undated = freezeDay(feedsOf(DAY, feedHrrr({over})));
    assert.deepEqual([undated.as_of, undated.hrrr.retrieved_at, Object.hasOwn(undated, 'wind_as_of')], [DAY.as_of, null, false], JSON.stringify(over));
  }
});

test('wave 2 hr: hrrrOf reads the higher of two steps between them, never across a gap over 3 h, and skips land or moved points', () => {
  const f = JSON.parse(feedsOf(DAY).intelText).forecast;
  const pts = () => ({north: {hours: [{epoch: 1000 * HOUR}, {epoch: 1001 * HOUR}, {epoch: 1002 * HOUR}, {epoch: 1003 * HOUR}, {epoch: 1010 * HOUR}]}});
  const [, lat, lon] = f.requested_points.find(p => p[0] === 'north');
  const iso = t => new Date(t * HOUR * 1000).toISOString();
  const src = (hours, over = {}) => ({sources: {[HRRR_SOURCE]: {status: 'ok', data: {cycle: RUN, points: [{name: 'N', latitude: lat, longitude: lon, cell: 'sea', hours, ...over}]}}}});
  const steps = [[1000, 8, 12], [1003, 20, 9], [1007, 30, 40], [1011, 1, 1]].map(([t, w, g]) => ({time: iso(t), wind_kn: w, gust_kn: g}));
  const p = pts();
  const x = hrrrOf(src(steps), {...f, requested_points: f.requested_points.filter(r => r[0] === 'north')}, p);
  assert.equal(x.last_step, iso(1011).replace('.000Z', 'Z'));
  assert.deepEqual(p.north.hours.map(h => h.hrrr ?? null), [{wind_kt: 8, gust_kt: 12}, {wind_kt: 20, gust_kt: 12}, {wind_kt: 20, gust_kt: 12}, {wind_kt: 20, gust_kt: 9}, null],
    'between steps the higher of each value; 1010 lies between steps 4 h apart: none');
  const gap = pts();
  hrrrOf(src([{time: iso(1000), wind_kn: 8, gust_kn: null}, ...steps.slice(1)]), {...f, requested_points: f.requested_points.filter(r => r[0] === 'north')}, gap);
  assert.deepEqual(gap.north.hours.slice(0, 3).map(h => h.hrrr ?? null), [null, null, null], 'a missing value is never read as calm');
  for (const over of [{cell: 'land'}, {latitude: lat + 0.01}, {hours: 'x'}]) {
    const q = pts();
    assert.equal(hrrrOf(src(steps, over), f, q), null, JSON.stringify(over));
    assert.ok(q.north.hours.every(h => !Object.hasOwn(h, 'hrrr')));
  }
  for (const bad of [{status: 'error'}, {data: {cycle: 'soon', points: []}}, {data: {cycle: RUN}}]) {
    const q = pts();
    assert.equal(hrrrOf({sources: {[HRRR_SOURCE]: {...src(steps).sources[HRRR_SOURCE], ...bad}}}, f, q), null, JSON.stringify(bad));
  }
  assert.equal(hrrrOf({sources: {}}, f, pts()), null);
});

test('wave 2 hr: a feed without an ok HRRR read freezes exactly as before; the week carries the read on covered dates', () => {
  const plain = freezeDay(feedsOf(DAY));
  assert.ok(!Object.hasOwn(plain, 'hrrr') && !/HRRR/.test(plain.method));
  for (const off of [feedHrrr({status: 'error'}), feedHrrr({points: Object.entries(DAY.points).map(([, p]) => ({latitude: p.latitude, longitude: p.longitude, cell: 'land', hours: []}))})]) {
    const d = freezeDay(feedsOf(DAY, off));
    assert.deepEqual({...d, sources: {...d.sources, daily: null}}, {...plain, sources: {...plain.sources, daily: null}});
  }
  const week = freezeWeek(feedsOf(DAY, feedHrrr()));
  assert.equal(week.hrrr.run, RUN);
  assert.match(week.method, / HRRR: hrrr is the daily feed's NOAA HRRR 3 km wind and gust \(run 2026-12-08T12:00:00Z, last step 2026-12-10T12:00:00Z\) on the hours it covers, as in freezeDay \(its retrieval does not move as_of; one later than as_of is wind_as_of, the wind limits' own evaluation time\)\.$/);
  const dated = week.dates.filter(d => d.points);
  assert.ok(dated.length >= 1);
  for (const d of dated) for (const p of Object.values(d.points)) for (const h of p.hours)
    assert.equal(Object.hasOwn(h, 'hrrr'), h.epoch <= Date.parse('2026-12-10T12:00:00Z') / 1000, `${d.date} ${h.t}`);
});

test('wave 2 hr: windCheck raises to the HRRR where higher, keeps a missing GFS value, and says when it reads GFS alone', () => {
  const asOf = Date.parse(DAY.as_of);
  const pick = d => d.points.avila.hours.filter(h => ['08:00', '09:00', '10:00'].includes(hhmm(h)));
  const off = windCheck(DAY, 'avila', pick(DAY), asOf);
  assert.deepEqual([off.hours, off.words, off.model('gust_kt'), off.model('wind_kt')], [pick(DAY), '', '', ''], 'no HRRR: off');
  const hi = withHrrr(() => ({wind_kt: 30, gust_kt: 40}));
  const up = windCheck(hi, 'avila', pick(hi), asOf);
  assert.ok(up.hours.every(h => h.wind_kt === 30 && h.gust_kt === 40));
  assert.equal(up.words, ` (the higher of GFS and ${LABEL} each hour)`);
  assert.equal(up.model('gust_kt'), ` in ${LABEL}`);
  const lo = withHrrr(() => ({wind_kt: 0, gust_kt: 0}));
  const same = windCheck(lo, 'avila', pick(lo), asOf);
  assert.deepEqual(same.hours.map(h => [h.wind_kt, h.gust_kt]), pick(DAY).map(h => [h.wind_kt, h.gust_kt]), 'a lower HRRR never lowers GFS');
  assert.equal(same.model('gust_kt'), '');
  const nullGfs = structuredClone(hi);
  nullGfs.points.avila.hours = nullGfs.points.avila.hours.map(h => (hhmm(h) === '09:00' ? {...h, gust_kt: null} : h));
  assert.equal(windCheck(nullGfs, 'avila', pick(nullGfs), asOf).hours.find(h => hhmm(h) === '09:00').gust_kt, null, 'a missing GFS gust stays missing');
  const part = withHrrr((n, t) => (t < '09:00' ? {wind_kt: 1, gust_kt: 1} : undefined), DAY, {last_step: '2026-12-10T16:00:00Z'});
  assert.equal(windCheck(part, 'avila', pick(part), asOf).words, ` (the higher of GFS and ${LABEL}; GFS alone at 09:00, 10:00, where the HRRR has no value or has ended)`);
  const gap = withHrrr((n, t) => (t === '09:00' ? undefined : {wind_kt: 1, gust_kt: 1}), DAY, {last_step: '2026-12-11T00:00:00Z'});
  assert.equal(windCheck(gap, 'avila', pick(gap), asOf).words, ` (the higher of GFS and ${LABEL}; GFS alone at 09:00, where the HRRR has no value)`);
  const none = withHrrr(() => undefined);
  assert.equal(windCheck(none, 'avila', pick(none), asOf).words, ` (GFS alone: ${LABEL} has no value for your hours, past its last step)`);
  const notRead = withHrrr(() => ({wind_kt: 30, gust_kt: 40}), DAY, {points: {north: {name: 'n', latitude: 0, longitude: 0}}});
  const nr = windCheck(notRead, 'avila', pick(notRead), asOf);
  assert.deepEqual([nr.hours.map(h => h.gust_kt), nr.words], [pick(notRead).map(h => h.gust_kt), ` (GFS alone: ${LABEL} was not read at this forecast point)`]);
  // A run started after the replay time is never read; nor a read with no retrieval time, or retrieved after the time the
  // limits are evaluated as of (fail closed). A read retrieved after the gates' as-of is read only by a later wind time,
  // and then names its retrieval.
  const after = withHrrr(() => ({wind_kt: 30, gust_kt: 40}), DAY, {run: '2026-12-08T19:47:29Z'});
  const af = windCheck(after, 'avila', pick(after), asOf);
  assert.deepEqual([af.hours.map(h => h.gust_kt), af.words], [pick(after).map(h => h.gust_kt), ' (GFS alone: the 3 km HRRR (run 2026-12-08 19Z) started after the replay time)']);
  const gfs = pick(hi).map(h => h.gust_kt);
  const undated = windCheck(withHrrr(() => ({wind_kt: 30, gust_kt: 40}), DAY, {retrieved_at: null}), 'avila', pick(hi), asOf, Infinity);
  assert.deepEqual([undated.hours.map(h => h.gust_kt), undated.words], [gfs, ` (GFS alone: ${LABEL} has no retrieval time)`]);
  const LATE = '2026-12-12T01:00:00Z', lateDay = withHrrr(() => ({wind_kt: 30, gust_kt: 40}), DAY, {retrieved_at: LATE});
  const strict = windCheck(lateDay, 'avila', pick(hi), asOf);
  assert.deepEqual([strict.hours.map(h => h.gust_kt), strict.words], [gfs, ` (GFS alone: ${LABEL} was retrieved 2026-12-12 01:00:00Z, after the replay time)`]);
  assert.deepEqual(windCheck(lateDay, 'avila', pick(hi), asOf, Date.parse(LATE) - 1000).hours.map(h => h.gust_kt), gfs, 'a second before the retrieval');
  const lateRead = windCheck(lateDay, 'avila', pick(hi), asOf, Date.parse(LATE));
  assert.ok(lateRead.hours.every(h => h.gust_kt === 40));
  assert.equal(lateRead.words, ' (the higher of GFS and the 3 km HRRR (run 2026-12-08 12Z, retrieved 2026-12-12 01:00:00Z, after the as-of) each hour)');
  for (const over of [{run: DAY.as_of}, {retrieved_at: DAY.as_of}]) {
    const r = windCheck(withHrrr(() => ({wind_kt: 30, gust_kt: 40}), DAY, over), 'avila', pick(hi), asOf);
    assert.ok(r.hours.every(h => h.gust_kt === 40), JSON.stringify(over));
    assert.ok(!/retrieved/.test(r.words), 'a read retrieved by the as-of names no retrieval');
  }
});

test('wave 2 hr: on-time, late and undated HRRR availability across a real alert boundary (day and week)', async () => {
  const LATE = '2026-12-12T01:00:00Z', NOW = Date.parse('2026-12-10T16:00:00Z');
  // A strong HRRR over the whole day, so the read shows wherever a limit reads it.
  const run = Date.parse(RUN) / 1000, steps = () => Array.from({length: 61}, (_, i) => [run + i * HOUR, 30, 45]);
  const onTime = feedHrrr({steps}), late = feedHrrr({steps, over: {data_retrieved_at: LATE}}), undated = feedHrrr({steps, over: {data_retrieved_at: undefined}});
  const strip = d => { const {wind_as_of: _w, ...rest} = d; return {...rest, hrrr: {...d.hrrr, retrieved_at: null}, sources: {...d.sources, daily: {...d.sources.daily, sha256: ''}}}; };
  const dayLate = freezeDay(feedsOf(DAY, late)), dayOn = freezeDay(feedsOf(DAY, onTime)), dayUndated = freezeDay(feedsOf(DAY, undated));
  assert.deepEqual([dayLate.as_of, dayLate.hrrr.retrieved_at, dayLate.wind_as_of], [DAY.as_of, LATE, LATE]);
  assert.deepEqual([dayOn.as_of, Object.hasOwn(dayOn, 'wind_as_of'), dayUndated.as_of, dayUndated.hrrr.retrieved_at, Object.hasOwn(dayUndated, 'wind_as_of')],
    [DAY.as_of, false, DAY.as_of, null, false]);
  assert.deepEqual(strip(dayLate), strip(dayOn), 'the retrieval and wind times (and the input they came in) are the only difference');
  assert.deepEqual(strip(dayUndated), strip(dayOn));
  const weekLate = freezeWeek(feedsOf(DAY, late)), weekOn = freezeWeek(feedsOf(DAY, onTime)), weekUndated = freezeWeek(feedsOf(DAY, undated)), weekNone = freezeWeek(feedsOf(DAY));
  assert.deepEqual([weekLate.as_of, weekOn.as_of, weekUndated.as_of], [weekNone.as_of, weekNone.as_of, weekNone.as_of], 'nor the week\'s');
  assert.deepEqual([weekLate.wind_as_of, Object.hasOwn(weekOn, 'wind_as_of'), Object.hasOwn(weekUndated, 'wind_as_of')], [LATE, false, false]);
  assert.deepEqual(strip(weekLate), strip(weekOn));

  // The served cards on the pinned day, with the frozen HRRR hours, block and wind time added.
  const asks = SPOT_PLACES.flatMap(p => (p.kind === 'launch' ? [[p, undefined, undefined], [p, 'kayak', undefined]] : (p.fish ?? []).map(t => [p, undefined, t])));
  const all = async () => Promise.all(asks.map(async ([p, mode, target]) => (await fishBrainSpotCard(null, NOW, p.id, mode, target ? {target} : undefined)).answers[0]));
  const withRead = (d, frozen) => ({...d, hrrr: frozen.hrrr, ...(frozen.wind_as_of ? {wind_as_of: frozen.wind_as_of} : {}),
    points: Object.fromEntries(Object.entries(d.points).map(([n, p]) => [n,
      {...p, hours: p.hours.map(h => { const x = frozen.points[n]?.hours.find(f => f.epoch === h.epoch)?.hrrr; return x ? {...h, hrrr: x} : h; })}]))});
  const jetty = asks.findIndex(([p, , t]) => p.id === 'morro-bay-north-jetty' && t === 'cabezon');
  const shore = asks.map(([p], i) => [p, i]).filter(([p]) => !['pier', 'jetty', 'breakwater', 'launch'].includes(p.kind));
  assert.ok(shore.length > 0);
  // The late read named, and the wind time shown, are the only differences from an on-time read.
  const LBL = ', retrieved 2026-12-12 01:00:00Z, after the as-of';
  const plain = a => JSON.parse(JSON.stringify(a).replaceAll(LBL, ''), (k, v) => (k === 'wind_as_of' ? undefined : v));
  const NO_TIME = ` (GFS alone: ${LABEL} has no retrieval time)`;
  const before = await all();
  const r = replay1210();
  try {
    // The counterfactual (the late retrieval counted toward the as-of): the alert checks age past their limit, so the
    // jetty's alert skip goes to cannot-recommend.
    useReplay({...r, day: {...r.day, as_of: LATE}});
    const moved = await all();
    assert.deepEqual([before[jetty].result.decision, moved[jetty].result.decision], ['skip', 'cannot-recommend'], 'the case crosses a real boundary');

    // On time: read by the limits, no separate wind time.
    useReplay({...r, day: withRead(r.day, dayOn)});
    const on = await all();
    const changed = on.filter((a, i) => JSON.stringify(a) !== JSON.stringify(before[i]));
    assert.ok(changed.length > 0, 'an on-time read is read by the limits');
    for (const a of changed) assert.match(a.result.reasons.join(' | '), /3 km HRRR \(run 2026-12-08 12Z\)/, a.title ?? '');
    assert.ok(on.every(a => !Object.hasOwn(a.result, 'wind_as_of') && !JSON.stringify(a).includes(LBL)));

    // Late: every gate stays as of as_of (the jetty alert skip is kept); the wind limits read it as of its retrieval,
    // which each pier, boat and kayak answer shows as wind_as_of and the read names.
    useReplay({...r, day: withRead(r.day, dayLate)});
    const lateCards = await all();
    assert.deepEqual(lateCards[jetty].result.decision, 'skip', 'the jetty alert skip is unchanged');
    assert.deepEqual(plain(lateCards[jetty]), before[jetty]);
    assert.deepEqual(lateCards.map(plain), on, 'the same decisions and windows as an on-time read');
    for (const [p, i] of shore) assert.deepEqual(lateCards[i], before[i], `${p.id}: a shore answer is unchanged`);
    const windy = lateCards.filter(a => a.result.mode !== 'shore');
    assert.ok(windy.length > 0);
    for (const a of windy) assert.deepEqual([a.result.as_of, a.result.wind_as_of], [DAY.as_of, LATE], `${a.title ?? ''} ${a.result.decision}: the wind time is shown beside as_of`);
    for (const a of lateCards.filter((x, i) => JSON.stringify(on[i]) !== JSON.stringify(before[i]))) assert.ok(JSON.stringify(a.result.reasons).includes(LBL), a.title ?? '');

    // Undated: GFS alone, said so; every answer otherwise as without HRRR.
    useReplay({...r, day: withRead(r.day, dayUndated)});
    const und = await all();
    assert.deepEqual(und.map(a => JSON.parse(JSON.stringify(a).replaceAll(NO_TIME, ''))), before, 'the pinned day\'s go words name it (pier test)');

    // The week: the late week answers as the on-time week but for the shown wind time; the jetty's 10 December call is
    // kept; an undated week answers as one without HRRR.
    const ask = readWeekAsk({place: 'morro-bay-north-jetty', target: 'cabezon', days: null});
    const card = async week => { const {served_at: _s, ...c} = await fishBrainWeekCard(null, NOW, ask, week); return c; };
    const [cl, co, cu, cn] = [await card(weekLate), await card(weekOn), await card(weekUndated), await card(weekNone)];
    assert.deepEqual(plain(cl), co);
    assert.equal(cl.as_of, weekNone.as_of);
    const d10 = c => c.days.find(d => d.date === DAY.date);
    assert.deepEqual([d10(cl).decision, d10(cl).result?.wind_as_of ?? null], [d10(cn).decision, LATE]);
    assert.deepEqual(JSON.parse(JSON.stringify(cu).replaceAll(NO_TIME, '')), cn);
    const movedWeek = await card({...weekLate, as_of: LATE});
    assert.notDeepEqual(d10(movedWeek), d10(cl), 'the week crosses the same boundary when as_of moves');
  } finally { useReplay(replay1210()); }
});

// Pier: the rain test's calm Cayucos Pier trip (go on the pinned day with a 40 kt gust limit).
const PIER_RULES = [{species: 'surfperch', checked: '2026-11-30'}];
const pierPoint = INDEX.pier.find(p => p.id === 'cayucos-pier').forecast_point;
const calm = {'cayucos-pier': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points[pierPoint].hours.map(h => ({t: h.t, max_ft: 2})), headlines: []}};
const pierReq = (over = {}) => ({mode: 'pier', place: 'cayucos-pier', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], max_gust_kt: 40, surf_limit_ft: 3, ...over});
const pier = (day, over) => evaluateSpot(pierReq(over), {index: INDEX, day, rules: PIER_RULES, local_surf: calm});

test('wave 2 hr: a pier trip skips an HRRR gust over its limit, naming the run; a go names both models', () => {
  const before = pier(DAY);
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  const lo = pier(withHrrr(() => ({wind_kt: 1, gust_kt: 2})));
  assert.deepEqual([lo.decision, lo.window, lo.reasons.slice(1)], [before.decision, before.window, before.reasons.slice(1)]);
  assert.equal(lo.reasons[0], before.reasons[0].replace(', under your 40 kt limit', ` (the higher of GFS and ${LABEL} each hour), under your 40 kt limit`));
  const hi = pier(withHrrr(() => ({wind_kt: 30, gust_kt: 45})));
  assert.equal(hi.decision, 'skip', hi.reasons.join(' | '));
  assert.match(hi.reasons[0], new RegExp(`^gusts reach 45 kt in the 3 km HRRR \\(run 2026-12-08 12Z\\) by \\d\\d:\\d\\d, over your 40 kt limit$`));
  // Only the 10:00 hour is over: the search finds no two-hour window from 08:30-11:30 without it.
  const one = pier(withHrrr((n, t) => (t === '10:00' ? {wind_kt: 30, gust_kt: 45} : undefined), DAY, {last_step: '2026-12-11T00:00:00Z'}));
  assert.equal(one.decision, 'skip', one.reasons.join(' | '));
  assert.match(one.reasons[0], /by 10:00, over your 40 kt limit$/);
  // A day whose HRRR was retrieved after its as-of: served, the gust limit reads it as of its retrieval (wind_as_of), named;
  // a replay as of a given time never reads a read retrieved after that time (GFS alone, said so).
  const LATE = '2026-12-12T01:00:00Z', lateDay = {...withHrrr(() => ({wind_kt: 30, gust_kt: 45}), DAY, {retrieved_at: LATE}), wind_as_of: LATE};
  const served = pier(lateDay);
  assert.deepEqual([served.decision, served.as_of, served.wind_as_of], ['skip', DAY.as_of, LATE], served.reasons.join(' | '));
  assert.match(served.reasons[0], /^gusts reach 45 kt in the 3 km HRRR \(run 2026-12-08 12Z, retrieved 2026-12-12 01:00:00Z, after the as-of\) by \d\d:\d\d, over your 40 kt limit$/);
  const replay = evaluateSpot(pierReq(), {index: INDEX, day: lateDay, rules: PIER_RULES, local_surf: calm, as_of: DAY.as_of});
  assert.deepEqual([replay.decision, replay.window, Object.hasOwn(replay, 'wind_as_of')], [before.decision, before.window, false]);
  assert.equal(replay.reasons[0], before.reasons[0].replace(', under your 40 kt limit', ` (GFS alone: ${LABEL} was retrieved 2026-12-12 01:00:00Z, after the replay time), under your 40 kt limit`));
  const undated = pier({...withHrrr(() => ({wind_kt: 30, gust_kt: 45}), DAY, {retrieved_at: null})});
  assert.deepEqual([undated.decision, undated.reasons[0]], [before.decision, before.reasons[0].replace(', under your 40 kt limit', ` (GFS alone: ${LABEL} has no retrieval time), under your 40 kt limit`)]);
});

const OPEN_REEF = [{species: 'rockfish', checked: '2026-11-30'}, {species: 'lingcod', checked: '2026-11-30'}];
const KAYAK = SPOT_PRESETS.find(p => p.id === 'psl-kayak').request;
const SKIFF = SPOT_PRESETS.find(p => p.id === 'psl-skiff').request;
const after = new Date(Date.parse(LAUNCHES.reviewed_at) + 3600_000).toISOString();
const seaDay = (base = DAY) => { const d = structuredClone(base); d.points.avila.hours = d.points.avila.hours.map(h => ({...h, wave_ft: 2.5})); return d; };
const launch = (req, day) => evaluateSpot({...req, date: DAY.date}, {index: INDEX, day, rules: OPEN_REEF, entrance: ENTRANCE, launch_hours: LAUNCH_HOURS, as_of: after});

test('wave 2 hr: a kayak trip skips HRRR wind at Small Craft Advisory strength or over its limit; a go names both models', () => {
  const before = launch(KAYAK, seaDay());
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  const lo = launch(KAYAK, seaDay(withHrrr(() => ({wind_kt: 0.5, gust_kt: 0.5}))));
  assert.deepEqual([lo.decision, lo.window, lo.paddle, lo.reasons[0], lo.reasons[2]], [before.decision, before.window, before.paddle, before.reasons[0], before.reasons[2]]);
  assert.equal(lo.reasons[1], before.reasons[1].replace(/, under your /, ` (the higher of GFS and ${LABEL} each hour), under your `));
  const sca = launch(KAYAK, seaDay(withHrrr(() => ({wind_kt: 22, gust_kt: 26}))));
  assert.equal(sca.decision, 'skip', sca.reasons.join(' | '));
  assert.match(sca.reasons[0], /^sustained wind reaches 22 kt in the 3 km HRRR \(run 2026-12-08 12Z\) by \d\d:00, Small Craft Advisory strength \(21 kt or more\): never a kayak trip$/);
  const over = launch(KAYAK, seaDay(withHrrr(() => ({wind_kt: KAYAK.max_wind_kt + 2, gust_kt: KAYAK.max_wind_kt + 3}))));
  assert.equal(over.decision, 'skip', over.reasons.join(' | '));
  assert.match(over.reasons[0], new RegExp(`^sustained wind reaches ${KAYAK.max_wind_kt + 2} kt in the 3 km HRRR \\(run 2026-12-08 12Z\\) by \\d\\d:00 before you could be back, over your ${KAYAK.max_wind_kt} kt limit$`));
});

test('wave 2 hr: a boat trip skips an HRRR gust over its limit; a go names both models; a day without HRRR is unchanged', () => {
  const before = launch(SKIFF, seaDay());
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  const lo = launch(SKIFF, seaDay(withHrrr(() => ({wind_kt: 0.5, gust_kt: 0.5}))));
  assert.deepEqual([lo.decision, lo.window, lo.trip, lo.reasons[0], lo.reasons[2]], [before.decision, before.window, before.trip, before.reasons[0], before.reasons[2]]);
  assert.equal(lo.reasons[1], before.reasons[1].replace(/, under your /, ` (the higher of GFS and ${LABEL} each hour), under your `));
  const hi = launch(SKIFF, seaDay(withHrrr(() => ({wind_kt: 20, gust_kt: SKIFF.max_gust_kt + 5}))));
  assert.equal(hi.decision, 'skip', hi.reasons.join(' | '));
  assert.match(hi.reasons[0], new RegExp(`^gusts reach ${SKIFF.max_gust_kt + 5} kt in the 3 km HRRR \\(run 2026-12-08 12Z\\) by \\d\\d:00 before you could be back, over your ${SKIFF.max_gust_kt} kt limit$`));
  // A HRRR read for other points only: the avila trip reads GFS alone and says so; the decision is as before.
  const elsewhere = launch(SKIFF, seaDay(withHrrr(() => ({wind_kt: 50, gust_kt: 60}), DAY, {points: {north: {name: 'n', latitude: 0, longitude: 0}}})));
  assert.deepEqual([elsewhere.decision, elsewhere.window], [before.decision, before.window]);
  assert.equal(elsewhere.reasons[1], before.reasons[1].replace(/, under your /, ` (GFS alone: ${LABEL} was not read at this forecast point), under your `));
});
