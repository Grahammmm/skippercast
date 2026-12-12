// Fish Brain wave 2 ec (AGE-2378): the ECMWF second opinion (IFS 0.25 degree wind and gust, WAM wave height) on pier,
// kayak and boat limits, as the app's comfort rating already reads it (web/score.ts rateComfort: the rougher of the two
// models' wind, seas and consistent gust). Contracts: (1) the day freeze keeps the intelligence feed's ECMWF values on each
// hour with the same timestamp (null where a model has no value), a model only where the feed gives it in kn / ft, the
// runs and each point's grid cell, and the nearer points only when the --near feed has the same ECMWF runs; it never moves
// as_of, a feed without it freezes exactly as before, and the week carries it; (2) ecmwfCheck raises wind and gust to the
// IFS's where higher only when its gust is at least its wind, waves to the WAM's, keeps a missing NOAA value missing, and
// reads no ECMWF, saying so, at a point not read or for a run with no or a later availability time; (3) a pier, kayak or
// boat trip over a limit on ECMWF is skipped naming the run (the rougher of HRRR and ECMWF named), and a go names it; a go
// whose highest wave is the WAM's still names the GFS-Wave swell period. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const LAUNCHES = read('../catalog/advisor/fish-brain-launches.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const {freezeDay, ecmwfOf, ecmwfRuns, HRRR_SOURCE} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {freezeWeek} = await import('../scripts/advisor/freeze-fish-brain-week.mjs');
const {dayOf} = await import('../server/advisor/fish-brain-week.ts');
const {evaluateSpot, ecmwfCheck, joinWords, SCA} = await import('../server/advisor/fish-brain-spot.ts');
const {ENTRANCE, LAUNCH_HOURS, SPOT_PRESETS} = await import('../server/advisor/fish-brain-spot-card.ts');
const {rulesWatched} = await import('./_fish_brain_replay.mjs');

const EC_RUN = '2026-12-08T00:00:00Z', EC_AVAIL = '2026-12-08T07:30:00Z';
const IFS = 'the ECMWF IFS (run 2026-12-08 00Z)', WAM = 'the ECMWF WAM (run 2026-12-08 00Z)';
const NEAR_IDS = ['cambria', 'north-coast', 'san-simeon'];
const hhmm = h => h.t.slice(11, 16);

/** The two published feeds carrying the pinned day's GFS and GFS-Wave hours; with `ec(name, hour)` ({wind, gust, wave};
 *  undefined leaves the hour out of the series) also ECMWF IFS and WAM of run `EC_RUN`, `units(name)` overriding a point's
 *  units ({wind, waves}); `near`: also a Cambria feed of the same GFS runs whose ECMWF is of run `nearRun`. */
function feedsOf(day, {ec = null, units = () => ({}), near = false, nearRun = EC_RUN, avail = EC_AVAIL, nearAt = day.as_of} = {}) {
  const runs = (s, a = null) => ({last_run_initialisation_time: Date.parse(s) / 1000, ...(a ? {last_run_availability_time: Date.parse(a) / 1000} : {})});
  const intelOf = (region, pts, er, at = day.as_of) => {
    const models = {
      gfs_global: {meta: runs(day.models.wind.run), data: pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wind_speed_10m: p.hours.map(h => h.wind_kt),
        wind_gusts_10m: p.hours.map(h => h.gust_kt), wind_direction_10m: p.hours.map(h => h.wind_from)}}))},
      ncep_gfswave016: {meta: runs(day.models.waves.run), data: pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)}}))}};
    if (ec) {
      const rows = (name, p) => p.hours.map(h => [h.epoch, ec(name, h)]).filter(([, x]) => x !== undefined);
      models.ecmwf_ifs025 = {meta: runs(er, avail), data: pts.map(([name, p]) => { const r = rows(name, p); return {latitude: p.latitude + 0.1, longitude: p.longitude,
        hourly_units: {time: 'unixtime', wind_speed_10m: 'kn', wind_gusts_10m: 'kn', ...units(name).wind}, hourly: {time: r.map(([t]) => t), wind_speed_10m: r.map(([, x]) => x.wind), wind_gusts_10m: r.map(([, x]) => x.gust)}}; })};
      models.ecmwf_wam = {meta: runs(er, avail), data: pts.map(([name, p]) => { const r = rows(name, p); return {latitude: p.latitude - 0.1, longitude: p.longitude,
        hourly_units: {time: 'unixtime', wave_height: 'ft', ...units(name).waves}, hourly: {time: r.map(([t]) => t), wave_height: r.map(([, x]) => x.wave)}}; })};
    }
    return {region_id: region, generated_at: at, forecast: {requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]), models}};
  };
  const at = day.as_of;
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const far = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [far]}}}}};
  const out = {intelText: JSON.stringify(intelOf(day.region_id, Object.entries(day.points), EC_RUN)), dailyText: JSON.stringify(daily), date: day.date};
  if (near) out.nearText = JSON.stringify(intelOf('cambria-san-simeon', NEAR_IDS.map(id => [id, {latitude: 35.6, longitude: -121.2, hours: day.points.north.hours}]), nearRun, nearAt));
  return out;
}
/** The pinned day with `ec(name, HH:MM)` ({wind_kt, gust_kt, wave_ft} or undefined) on each hour and the ECMWF block. */
const withEc = (ec, base = DAY, over = {}) => {
  const d = structuredClone(base);
  for (const [name, p] of Object.entries(d.points)) p.hours = p.hours.map(h => { const x = ec(name, hhmm(h)); return x ? {...h, ecmwf: x} : h; });
  d.ecmwf = {wind: {id: 'ecmwf_ifs025', run: EC_RUN, available_at: EC_AVAIL}, waves: {id: 'ecmwf_wam', run: EC_RUN, available_at: EC_AVAIL},
    points: Object.fromEntries(Object.keys(d.points).map(n => [n, {wind: [0, 0], waves: [0, 0], retrieved_at: DAY.issued_at}])), ...over};
  return d;
};
/** The pinned day with an HRRR read of `hrrr(name, HH:MM)` on each hour (as tests/test_fish_brain_hrrr.mjs). */
const withHrrr = (hrrr, base) => {
  const d = structuredClone(base);
  for (const [name, p] of Object.entries(d.points)) p.hours = p.hours.map(h => { const x = hrrr(name, hhmm(h)); return x ? {...h, hrrr: x} : h; });
  d.hrrr = {id: HRRR_SOURCE, name: 'HRRR', url: null, run: '2026-12-08T12:00:00Z', checked_at: DAY.as_of, retrieved_at: DAY.issued_at, last_step: '2026-12-11T00:00:00Z',
    points: Object.fromEntries(Object.entries(d.points).map(([n, p]) => [n, {name: n, latitude: p.latitude, longitude: p.longitude}]))};
  return d;
};
const HRRR = 'the 3 km HRRR (run 2026-12-08 12Z)';

test('wave 2 ec: the day freeze keeps the ECMWF values on the same hours, nulls kept, as_of unmoved; without it, as before', () => {
  const skip = h => hhmm(h) === '09:00', nullGust = h => hhmm(h) === '10:00';
  const ec = (name, h) => (skip(h) ? undefined : {wind: h.wind_kt + 5, gust: nullGust(h) ? null : h.gust_kt + 8, wave: h.wave_ft + 1});
  const day = freezeDay(feedsOf(DAY, {ec})), plain = freezeDay(feedsOf(DAY));
  assert.deepEqual(day.ecmwf, {wind: {id: 'ecmwf_ifs025', run: EC_RUN, available_at: EC_AVAIL}, waves: {id: 'ecmwf_wam', run: EC_RUN, available_at: EC_AVAIL},
    points: Object.fromEntries(Object.entries(DAY.points).map(([n, p]) => [n, {wind: [p.latitude + 0.1, p.longitude], waves: [p.latitude - 0.1, p.longitude], retrieved_at: DAY.as_of}]))});
  for (const [name, p] of Object.entries(day.points)) for (const h of p.hours) {
    const g = DAY.points[name].hours.find(x => x.epoch === h.epoch);
    if (skip(h)) assert.ok(!Object.hasOwn(h, 'ecmwf'), `${name} ${hhmm(h)}: not in the series`);
    else assert.deepEqual(h.ecmwf, {wind_kt: g.wind_kt + 5, gust_kt: nullGust(h) ? null : g.gust_kt + 8, wave_ft: g.wave_ft + 1}, `${name} ${hhmm(h)}`);
  }
  assert.equal(day.as_of, plain.as_of);
  assert.match(day.method, / ECMWF: ecmwf is the same intelligence feed's ECMWF IFS 0\.25 degree wind and gust \(run 2026-12-08T00:00:00Z\) and ECMWF WAM wave height \(run 2026-12-08T00:00:00Z\) at the hour, at the 0\.25 degree cells the feed returned for north, central, south, avila \(ecmwf\.points\); .* It never moves as_of; each point keeps the generation time of the feed its values came in \(ecmwf\.points\[\]\.retrieved_at: .*\), and the limits read a point's values only when evaluated as of that time or later\.$/);
  assert.ok(!Object.hasOwn(plain, 'ecmwf') && !/ECMWF/.test(plain.method));
  const strip = d => { const {ecmwf: _e, method: _m, ...rest} = d; return {...rest, sources: {...d.sources, intelligence: {...d.sources.intelligence, sha256: ''}},
    points: Object.fromEntries(Object.entries(d.points).map(([n, p]) => [n, {...p, hours: p.hours.map(({ecmwf: _x, ...h}) => h)}]))}; };
  assert.deepEqual(strip(day), strip(plain), 'the ECMWF values and runs are the only difference');
  assert.equal(plain.method, day.method.replace(/ ECMWF: .*$/, ''));
  const week = freezeWeek(feedsOf(DAY, {ec}));
  assert.deepEqual([week.ecmwf.wind.run, week.ecmwf.waves.run, week.as_of], [EC_RUN, EC_RUN, freezeWeek(feedsOf(DAY)).as_of]);
  assert.match(week.method, / ECMWF: ecmwf is the same feed's ECMWF IFS wind and gust \(run 2026-12-08T00:00:00Z\) and WAM wave height \(run 2026-12-08T00:00:00Z\) on each hour, as in freezeDay\.$/);
  const dated = week.dates.filter(d => d.points);
  assert.ok(dated.length >= 1);
  for (const d of dated) for (const p of Object.values(d.points)) for (const h of p.hours) assert.equal(Object.hasOwn(h, 'ecmwf'), !skip(h), `${d.date} ${h.t}`);
});

test('wave 2 ec: ecmwfOf reads a model at a point only in kn / ft with hour times; a feed without a run reads nothing', () => {
  const units = name => (name === 'central' ? {wind: {wind_gusts_10m: 'm/s'}} : name === 'south' ? {wind: {wind_speed_10m: 'km/h'}, waves: {wave_height: 'm'}} : {});
  const day = freezeDay(feedsOf(DAY, {ec: (n, h) => ({wind: 30, gust: 40, wave: 9}), units}));
  assert.deepEqual(Object.keys(day.ecmwf.points), ['north', 'central', 'avila'], 'south: neither model in its units');
  assert.deepEqual(Object.keys(day.ecmwf.points.central), ['waves', 'retrieved_at'], 'central: the wind model is not in kn');
  assert.ok(day.points.central.hours.every(h => h.ecmwf.wind_kt === null && h.ecmwf.gust_kt === null && h.ecmwf.wave_ft === 9));
  assert.ok(day.points.south.hours.every(h => !Object.hasOwn(h, 'ecmwf')));
  assert.ok(day.points.north.hours.every(h => h.ecmwf.wind_kt === 30 && h.ecmwf.gust_kt === 40 && h.ecmwf.wave_ft === 9));
  const f = JSON.parse(feedsOf(DAY, {ec: () => ({wind: 1, gust: 2, wave: 3})}).intelText).forecast;
  const pts = () => structuredClone({north: DAY.points.north});
  const noRun = structuredClone(f);
  delete noRun.models.ecmwf_wam.meta.last_run_initialisation_time;
  assert.deepEqual(ecmwfRuns(noRun).waves, null);
  const p = pts();
  assert.deepEqual(Object.keys(ecmwfOf(noRun, ['north'], p, DAY.as_of).points.north), ['wind', 'retrieved_at'], 'a model with no run start is not read');
  assert.deepEqual([ecmwfOf(f, ['north'], pts(), DAY.as_of).points.north.retrieved_at, ecmwfOf(f, ['north'], pts()).points.north.retrieved_at,
    ecmwfOf(f, ['north'], pts(), 'soon').points.north.retrieved_at], [DAY.as_of, null, null], 'the feed time is kept only when it is a time');
  assert.ok(p.north.hours.every(h => h.ecmwf.wave_ft === null));
  const bare = structuredClone(f);
  delete bare.models.ecmwf_ifs025; delete bare.models.ecmwf_wam;
  const q = pts();
  assert.equal(ecmwfOf(bare, ['north'], q), null);
  assert.ok(q.north.hours.every(h => !Object.hasOwn(h, 'ecmwf')));
  const noAvail = structuredClone(f);
  delete noAvail.models.ecmwf_ifs025.meta.last_run_availability_time;
  assert.equal(ecmwfRuns(noAvail).wind.available_at, null, 'no availability time is kept as none');
});

test('wave 2 ec: the nearer points read ECMWF only from a Cambria feed of the same ECMWF runs', () => {
  const ec = () => ({wind: 30, gust: 40, wave: 9});
  const day = freezeDay(feedsOf(DAY, {ec, near: true}));
  assert.deepEqual(Object.keys(day.ecmwf.points), ['north', 'central', 'south', 'avila', ...NEAR_IDS]);
  for (const id of NEAR_IDS) assert.ok(day.points[id].hours.every(h => h.ecmwf?.gust_kt === 40), id);
  assert.ok(Object.values(day.ecmwf.points).every(p => p.retrieved_at === DAY.as_of), 'each point keeps its feed\'s time');
  const other = freezeDay(feedsOf(DAY, {ec, near: true, nearRun: '2026-12-07T12:00:00Z'}));
  assert.deepEqual(Object.keys(other.ecmwf.points), ['north', 'central', 'south', 'avila']);
  for (const id of NEAR_IDS) assert.ok(other.points[id].hours.every(h => !Object.hasOwn(h, 'ecmwf')), `${id}: another ECMWF run`);
  assert.ok(!Object.hasOwn(freezeDay(feedsOf(DAY, {near: true})), 'ecmwf'));
});

test('wave 2 ec: ecmwfCheck raises to the rougher model, only on a consistent gust, and says when it reads no ECMWF', () => {
  const asOf = Date.parse(DAY.as_of);
  const pick = d => d.points.avila.hours.filter(h => ['08:00', '09:00', '10:00'].includes(hhmm(h)));
  const off = ecmwfCheck(DAY, 'avila', pick(DAY), asOf);
  assert.deepEqual([off.hours, off.wind, off.wave, off.model('gust_kt'), off.model('wave_ft')], [pick(DAY), '', '', '', ''], 'no ECMWF: off');
  const hi = withEc(() => ({wind_kt: 30, gust_kt: 40, wave_ft: 9}));
  const up = ecmwfCheck(hi, 'avila', pick(hi), asOf);
  assert.ok(up.hours.every(h => h.wind_kt === 30 && h.gust_kt === 40 && h.wave_ft === 9));
  assert.deepEqual([up.wind, up.wave], [`ECMWF second opinion: ${IFS} where higher`, `ECMWF second opinion: ${WAM} where higher`]);
  assert.deepEqual([up.model('wind_kt'), up.model('gust_kt'), up.model('wave_ft')], [` in ${IFS}`, ` in ${IFS}`, ` in ${WAM}`]);
  const lo = withEc(() => ({wind_kt: 0, gust_kt: 0, wave_ft: 0}));
  const same = ecmwfCheck(lo, 'avila', pick(lo), asOf);
  assert.deepEqual(same.hours.map(h => [h.wind_kt, h.gust_kt, h.wave_ft]), pick(DAY).map(h => [h.wind_kt, h.gust_kt, h.wave_ft]), 'a lower ECMWF never lowers NOAA');
  assert.deepEqual([same.model('gust_kt'), same.model('wave_ft')], ['', '']);
  // A gust under its own wind is not a reading (rateComfort drops it): neither the wind nor the gust is raised that hour.
  const odd = withEc(() => ({wind_kt: 30, gust_kt: 20, wave_ft: null}));
  const oc = ecmwfCheck(odd, 'avila', pick(odd), asOf);
  assert.deepEqual(oc.hours, pick(odd));
  assert.deepEqual([oc.wind, oc.wave, oc.model('gust_kt')], [`no ECMWF second opinion: ${IFS} has no usable value for your hours`, `no ECMWF second opinion: ${WAM} has no usable value for your hours`, '']);
  const nullNoaa = structuredClone(hi);
  nullNoaa.points.avila.hours = nullNoaa.points.avila.hours.map(h => (hhmm(h) === '09:00' ? {...h, gust_kt: null, wave_ft: null} : h));
  const nn = ecmwfCheck(nullNoaa, 'avila', pick(nullNoaa), asOf).hours.find(h => hhmm(h) === '09:00');
  assert.deepEqual([nn.gust_kt, nn.wave_ft, nn.wind_kt], [null, null, 30], 'a missing NOAA value stays missing');
  const part = withEc((n, t) => (t < '09:00' ? {wind_kt: 30, gust_kt: 40, wave_ft: 9} : t === '09:00' ? {wind_kt: 30, gust_kt: null, wave_ft: 9} : undefined));
  const pc = ecmwfCheck(part, 'avila', pick(part), asOf);
  assert.deepEqual([pc.wind, pc.wave], [`ECMWF second opinion: ${IFS} where higher, none at 09:00, 10:00`, `ECMWF second opinion: ${WAM} where higher, none at 10:00`]);
  assert.deepEqual(pc.hours.map(h => h.gust_kt === 40), [true, false, false]);
  const gfs = pick(hi).map(h => h.gust_kt);
  const cases = [
    [{points: {north: {wind: [0, 0], waves: [0, 0]}}}, `no ECMWF second opinion: ${IFS} was not read at this forecast point`],
    [{wind: {id: 'ecmwf_ifs025', run: EC_RUN, available_at: '2026-12-08T19:47:29Z'}}, `no ECMWF second opinion: ${IFS} came out after the replay time`],
    [{wind: {id: 'ecmwf_ifs025', run: EC_RUN, available_at: null}}, `no ECMWF second opinion: ${IFS} has no time it came out`],
    [{wind: null}, 'no ECMWF second opinion: the feed has no ECMWF IFS'],
    [{points: {avila: {wind: [0, 0], waves: [0, 0], retrieved_at: null}}}, `no ECMWF second opinion: ${IFS} has no retrieval time at this forecast point`],
    [{points: {avila: {wind: [0, 0], waves: [0, 0]}}}, `no ECMWF second opinion: ${IFS} has no retrieval time at this forecast point`],
    [{points: {avila: {wind: [0, 0], waves: [0, 0], retrieved_at: '2026-12-08T19:47:29Z'}}}, `no ECMWF second opinion: ${IFS} was retrieved for this forecast point 2026-12-08 19:47:29Z, after the replay time`]];
  for (const [over, words] of cases) {
    const r = ecmwfCheck(withEc(() => ({wind_kt: 30, gust_kt: 40, wave_ft: 9}), DAY, over), 'avila', pick(hi), asOf);
    assert.deepEqual([r.hours.map(h => h.gust_kt), r.wind, r.model('gust_kt')], [gfs, words, ''], JSON.stringify(over));
  }
  assert.ok(ecmwfCheck(withEc(() => ({wind_kt: 30, gust_kt: 40, wave_ft: 9}), DAY, {wind: {id: 'ecmwf_ifs025', run: EC_RUN, available_at: DAY.as_of}}), 'avila', pick(hi), asOf)
    .hours.every(h => h.gust_kt === 40), 'available at the as-of: read');
  assert.ok(ecmwfCheck(withEc(() => ({wind_kt: 30, gust_kt: 40, wave_ft: 9}), DAY, {points: {avila: {wind: [0, 0], waves: [0, 0], retrieved_at: DAY.as_of}}}), 'avila', pick(hi), asOf)
    .hours.every(h => h.gust_kt === 40), 'retrieved at the as-of: read');
  assert.deepEqual([joinWords('', ''), joinWords(' (a)', ''), joinWords(' (a)', 'b'), joinWords('', 'b')], ['', ' (a)', ' (a; b)', ' (b)']);
});

// Pier: the HRRR test's calm Cayucos Pier trip (go on the pinned day with a 40 kt gust limit).
const PIER_RULES = [{species: 'surfperch', checked: '2026-11-30'}];
const pierPoint = INDEX.pier.find(p => p.id === 'cayucos-pier').forecast_point;
const calm = {'cayucos-pier': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points[pierPoint].hours.map(h => ({t: h.t, max_ft: 2})), headlines: []}};
const pierReq = {mode: 'pier', place: 'cayucos-pier', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], max_gust_kt: 40, surf_limit_ft: 3};
const pier = day => evaluateSpot(pierReq, {index: INDEX, day, rules: PIER_RULES, local_surf: calm});

test('wave 2 ec: a pier trip skips an ECMWF gust over its limit, naming the rougher model; a go names it', () => {
  const before = pier(DAY);
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  const lo = pier(withEc(() => ({wind_kt: 1, gust_kt: 2, wave_ft: 99})));
  assert.deepEqual([lo.decision, lo.window, lo.reasons.slice(1)], [before.decision, before.window, before.reasons.slice(1)], 'a pier never reads the WAM');
  assert.equal(lo.reasons[0], before.reasons[0].replace(', under your 40 kt limit', ` (ECMWF second opinion: ${IFS} where higher), under your 40 kt limit`));
  const hi = pier(withEc(() => ({wind_kt: 30, gust_kt: 45, wave_ft: null})));
  assert.equal(hi.decision, 'skip', hi.reasons.join(' | '));
  assert.match(hi.reasons[0], /^gusts reach 45 kt in the ECMWF IFS \(run 2026-12-08 00Z\) by \d\d:\d\d, over your 40 kt limit$/);
  // With an HRRR read too: the rougher of the two is named; both lines join in one parenthesis on a go.
  assert.match(pier(withHrrr(() => ({wind_kt: 30, gust_kt: 50}), withEc(() => ({wind_kt: 30, gust_kt: 45, wave_ft: null})))).reasons[0], /^gusts reach 50 kt in the 3 km HRRR \(run 2026-12-08 12Z\) by /);
  assert.match(pier(withHrrr(() => ({wind_kt: 30, gust_kt: 42}), withEc(() => ({wind_kt: 30, gust_kt: 45, wave_ft: null})))).reasons[0], /^gusts reach 45 kt in the ECMWF IFS \(run 2026-12-08 00Z\) by /);
  const both = pier(withHrrr(() => ({wind_kt: 1, gust_kt: 2}), withEc(() => ({wind_kt: 1, gust_kt: 2, wave_ft: null}))));
  assert.equal(both.reasons[0], before.reasons[0].replace(', under your 40 kt limit', ` (the higher of GFS and ${HRRR} each hour; ECMWF second opinion: ${IFS} where higher), under your 40 kt limit`));
  // An absent reading and a veto, both orders: no GFS gust with an ECMWF gust over the limit stays a missing value (never a
  // go, never filled from ECMWF); a GFS gust over the limit with no ECMWF value is still a skip.
  const noGfs = withEc(() => ({wind_kt: 30, gust_kt: 45, wave_ft: null}));
  for (const p of Object.values(noGfs.points)) p.hours = p.hours.map(h => ({...h, gust_kt: null}));
  const ng = pier(noGfs);
  assert.deepEqual([ng.decision, ng.reasons[0]], ['cannot-recommend', 'the forecast has no gust value for part of your free time']);
  const gfsHi = withEc(() => undefined, structuredClone(DAY));
  for (const p of Object.values(gfsHi.points)) p.hours = p.hours.map(h => ({...h, gust_kt: 45}));
  const gh = pier(gfsHi);
  assert.deepEqual([gh.decision, gh.reasons[0]], ['skip', 'gusts reach 45 kt by 08:00, over your 40 kt limit'], gh.reasons.join(' | '));
});

// The RETURN case (PR #4416 review): a Cambria feed of the same ECMWF runs, the runs available upstream before as_of, but the
// feed itself generated after as_of. San Simeon Pier reads the nearer san-simeon point when the day carries it.
test('wave 2 ec: nearer-point ECMWF from a --near feed retrieved after as_of is kept but read only from its retrieval (day and week)', () => {
  const LATE = '2026-12-08T20:30:00Z', late = Date.parse(LATE), ec = () => ({wind: 30, gust: 45, wave: 9});
  assert.ok(Date.parse(EC_AVAIL) < Date.parse(DAY.as_of) && Date.parse(DAY.as_of) < late, 'model out before as_of; near feed after');
  const dayLate = rulesWatched(freezeDay(feedsOf(DAY, {ec, near: true, nearAt: LATE}))), dayOn = rulesWatched(freezeDay(feedsOf(DAY, {ec, near: true})));
  const dayNone = rulesWatched(freezeDay(feedsOf(DAY, {near: true})));
  // Retained: the values and the later time are frozen; as_of (the alert, surf and closure boundary) does not move.
  assert.deepEqual([dayLate.as_of, dayOn.as_of], [dayNone.as_of, dayNone.as_of]);
  assert.deepEqual([dayLate.ecmwf.points['san-simeon'].retrieved_at, dayLate.ecmwf.points.north.retrieved_at, dayOn.ecmwf.points['san-simeon'].retrieved_at], [LATE, DAY.as_of, DAY.as_of]);
  assert.ok(dayLate.points['san-simeon'].hours.every(h => h.ecmwf?.gust_kt === 45));
  assert.match(dayLate.sources.near_intelligence.generated_at, /^2026-12-08T20:30:00Z$/);
  // ecmwfCheck at the boundary: one second before the retrieval, not read (said so); at it, read; the region's own points
  // (retrieved with the main feed) are read at as_of.
  const hrs = d => d.points['san-simeon'].hours.slice(0, 3);
  const before = ecmwfCheck(dayLate, 'san-simeon', hrs(dayLate), late - 1000), at = ecmwfCheck(dayLate, 'san-simeon', hrs(dayLate), late);
  assert.deepEqual([before.hours, before.wind], [hrs(dayLate), `no ECMWF second opinion: ${IFS} was retrieved for this forecast point 2026-12-08 20:30:00Z, after the replay time`]);
  assert.ok(at.hours.every(h => h.gust_kt === 45) && at.wind === `ECMWF second opinion: ${IFS} where higher`);
  assert.ok(ecmwfCheck(dayLate, 'north', dayLate.points.north.hours.slice(0, 3), Date.parse(dayLate.as_of)).hours.every(h => h.gust_kt === 45));
  // The pier answer: San Simeon Pier on its nearer point, a 45 kt ECMWF gust over a 40 kt limit.
  const ss = {'san-simeon-pier': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.north.hours.map(h => ({t: h.t, max_ft: 2})), headlines: []}};
  const ask = (day, as_of) => evaluateSpot({...pierReq, place: 'san-simeon-pier'}, {index: INDEX, day, rules: PIER_RULES, local_surf: ss, ...(as_of ? {as_of} : {})});
  const none = ask(dayNone), on = ask(dayOn);
  assert.equal(none.decision, 'go', none.reasons.join(' | '));
  assert.equal(on.decision, 'skip', 'an on-time near feed crosses the limit: a real boundary');
  assert.match(on.reasons[0], /^gusts reach 45 kt in the ECMWF IFS \(run 2026-12-08 00Z\) by /);
  const LATE_WORDS = ` (no ECMWF second opinion: ${IFS} was retrieved for this forecast point 2026-12-08 20:30:00Z, after the replay time)`;
  const notRead = a => [a.decision, a.window, a.reasons[0].replace(LATE_WORDS, ''), a.reasons.slice(1)];
  // Served (no replay time: as_of) and an explicit replay one second before the retrieval: answered as without ECMWF,
  // the late retrieval named; an explicit replay at the retrieval reads it.
  for (const [what, a] of [['served', ask(dayLate)], ['replay before', ask(dayLate, new Date(late - 1000).toISOString())]]) {
    assert.ok(a.reasons[0].includes(LATE_WORDS), `${what}: ${a.reasons[0]}`);
    assert.deepEqual(notRead(a), notRead(none), what);
  }
  const atRet = ask(dayLate, LATE);
  assert.equal(atRet.decision, 'skip', atRet.reasons.join(' | '));
  assert.match(atRet.reasons[0], /^gusts reach 45 kt in the ECMWF IFS \(run 2026-12-08 00Z\) by /);
  // The week carries each point's time; a week date is held to it the same way.
  const weekLate = rulesWatched(freezeWeek(feedsOf(DAY, {ec, near: true, nearAt: LATE}))), weekNone = rulesWatched(freezeWeek(feedsOf(DAY, {near: true})));
  assert.deepEqual([weekLate.as_of, weekLate.ecmwf.points['san-simeon'].retrieved_at], [weekNone.as_of, LATE]);
  const wd = dayOf(weekLate, DAY.date), wn = dayOf(weekNone, DAY.date);
  const wServed = ask(wd), wBefore = ask(wd, new Date(late - 1000).toISOString()), wAt = ask(wd, LATE);
  for (const a of [wServed, wBefore]) { assert.ok(a.reasons[0].includes(LATE_WORDS), a.reasons[0]); assert.deepEqual(notRead(a), notRead(ask(wn))); }
  assert.equal(wAt.decision, 'skip', wAt.reasons.join(' | '));
});

const OPEN_REEF = [{species: 'rockfish', checked: '2026-11-30'}, {species: 'lingcod', checked: '2026-11-30'}];
const KAYAK = SPOT_PRESETS.find(p => p.id === 'psl-kayak').request;
const SKIFF = SPOT_PRESETS.find(p => p.id === 'psl-skiff').request;
const after = new Date(Date.parse(LAUNCHES.reviewed_at) + 3600_000).toISOString();
const seaDay = (base = DAY) => { const d = structuredClone(base); d.points.avila.hours = d.points.avila.hours.map(h => ({...h, wave_ft: 2.5})); return d; };
const launch = (req, day) => evaluateSpot({...req, date: DAY.date}, {index: INDEX, day, rules: OPEN_REEF, entrance: ENTRANCE, launch_hours: LAUNCH_HOURS, as_of: after});
const calmWind = {wind_kt: 0.5, gust_kt: 0.6};

test('wave 2 ec: a kayak trip skips ECMWF wind or WAM seas over a limit; a go whose top wave is the WAM\'s keeps the swell period', () => {
  const before = launch(KAYAK, seaDay());
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  const sca = launch(KAYAK, seaDay(withEc(() => ({wind_kt: 22, gust_kt: 26, wave_ft: 1}))));
  assert.equal(sca.decision, 'skip', sca.reasons.join(' | '));
  assert.match(sca.reasons[0], /^sustained wind reaches 22 kt in the ECMWF IFS \(run 2026-12-08 00Z\) by \d\d:00, Small Craft Advisory strength \(21 kt or more\): never a kayak trip$/);
  const seas = launch(KAYAK, seaDay(withEc(() => ({...calmWind, wave_ft: SCA.seas_ft + 1}))));
  assert.match(seas.reasons[0], new RegExp(`^offshore seas reach ${SCA.seas_ft + 1} ft in the ECMWF WAM \\(run 2026-12-08 00Z\\) during the paddle, Small Craft Advisory strength`));
  const over = launch(KAYAK, seaDay(withEc(() => ({...calmWind, wave_ft: KAYAK.max_wave_ft + 0.5}))));
  assert.equal(over.decision, 'skip', over.reasons.join(' | '));
  assert.equal(over.reasons[0], `offshore waves reach ${KAYAK.max_wave_ft + 0.5} ft in the ECMWF WAM (run 2026-12-08 00Z) during the paddle, over your ${KAYAK.max_wave_ft} ft limit`);
  // Under the limit: a go; the highest wave is the WAM's (no GFS-Wave hour has it), and the swell period is still named.
  const go = launch(KAYAK, seaDay(withEc(() => ({...calmWind, wave_ft: KAYAK.max_wave_ft - 0.5}))));
  assert.equal(go.decision, 'go', go.reasons.join(' | '));
  assert.deepEqual([go.window, go.paddle.max_wave_ft, go.reasons[0]], [before.window, KAYAK.max_wave_ft - 0.5, before.reasons[0]]);
  assert.equal(go.reasons[2], before.reasons[2].replace(/^offshore waves up to 2\.5 ft/, `offshore waves up to ${KAYAK.max_wave_ft - 0.5} ft`)
    .replace(/, under your /, ` (ECMWF second opinion: ${WAM} where higher), under your `));
  assert.match(go.reasons[2], /\(\d+ s swell\)/, 'the GFS-Wave swell period of the hour with the highest wave');
  assert.equal(go.reasons[1], before.reasons[1].replace(/, under your /, ` (ECMWF second opinion: ${IFS} where higher), under your `));
});

test('wave 2 ec: a boat trip skips an ECMWF gust or WAM wave over its limit; ECMWF not read here leaves the answer as before', () => {
  const before = launch(SKIFF, seaDay());
  assert.equal(before.decision, 'go', before.reasons.join(' | '));
  const hi = launch(SKIFF, seaDay(withEc(() => ({wind_kt: 5, gust_kt: SKIFF.max_gust_kt + 5, wave_ft: 1}))));
  assert.equal(hi.decision, 'skip', hi.reasons.join(' | '));
  assert.match(hi.reasons[0], new RegExp(`^gusts reach ${SKIFF.max_gust_kt + 5} kt in the ECMWF IFS \\(run 2026-12-08 00Z\\) by \\d\\d:00 before you could be back, over your ${SKIFF.max_gust_kt} kt limit$`));
  // With an HRRR read over GFS too: the rougher of the two is named.
  const ecHi = withEc(() => ({wind_kt: 5, gust_kt: SKIFF.max_gust_kt + 5, wave_ft: 1}));
  assert.match(launch(SKIFF, seaDay(withHrrr(() => ({wind_kt: 5, gust_kt: SKIFF.max_gust_kt + 2}), ecHi))).reasons[0], new RegExp(`^gusts reach ${SKIFF.max_gust_kt + 5} kt in the ECMWF IFS `));
  assert.match(launch(SKIFF, seaDay(withHrrr(() => ({wind_kt: 5, gust_kt: SKIFF.max_gust_kt + 8}), ecHi))).reasons[0], new RegExp(`^gusts reach ${SKIFF.max_gust_kt + 8} kt in the 3 km HRRR `));
  const wave = launch(SKIFF, seaDay(withEc(() => ({...calmWind, wave_ft: SKIFF.max_wave_ft + 1}))));
  assert.equal(wave.reasons[0], `offshore waves reach ${SKIFF.max_wave_ft + 1} ft in the ECMWF WAM (run 2026-12-08 00Z) during the trip, over your ${SKIFF.max_wave_ft} ft limit`);
  const elsewhere = launch(SKIFF, seaDay(withEc(() => ({wind_kt: 50, gust_kt: 60, wave_ft: 20}), DAY, {points: {north: {wind: [0, 0], waves: [0, 0]}}})));
  assert.deepEqual([elsewhere.decision, elsewhere.window, elsewhere.trip], [before.decision, before.window, before.trip]);
  assert.equal(elsewhere.reasons[1], before.reasons[1].replace(/, under your /, ` (no ECMWF second opinion: ${IFS} was not read at this forecast point), under your `));
  assert.equal(elsewhere.reasons[2], before.reasons[2].replace(/, under your /, ` (no ECMWF second opinion: ${WAM} was not read at this forecast point), under your `));
});
