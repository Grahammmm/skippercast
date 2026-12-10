// Fish Brain feed intake (server/advisor/fish-brain-intake.ts; spec fb-feed-intake-1208, AGE-2170). Contracts: (1) each
// batch-1 source of a daily feed (NDBC buoy and swell, CO-OPS tide predictions, HF radar currents) becomes one dated layer
// with its registry feed id, variables and units, issued and valid times, lag and licence; (2) stale, failed, empty or
// absent is `unknown` with values withheld and a reason, and a missing sensor value stays null (listed), never zero;
// (3) the door carries the layers for a region's own feed, and a draft reading a broader feed takes none of its layers;
// (4) no layer carries a coordinate. Synthetic feeds, values invented; the regions are the repository's own. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {asDraft} from './_fish_brain_draft.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS ??= {'morro-bay': read('../regions/morro-bay/region.json')};
const intake = await import('../server/advisor/fish-brain-intake.ts');
const door = await import('../server/advisor/fish-brain-door.ts');

const NOW = Date.parse('2026-12-08T20:00:00Z');
const iso = hoursAgo => new Date(NOW - hoursAgo * 3_600_000).toISOString();
const MORRO = read('../regions/morro-bay/region.json');
const SOCAL = read('../regions/southern-california/region.json');

const BUOY_UNITS = {WDIR: 'degT', WSPD: 'm/s', GST: 'm/s', WVHT: 'm', DPD: 'sec', APD: 'sec', MWD: 'degT', PRES: 'hPa', ATMP: 'degC', WTMP: 'degC'};
const src = (id, data, {status = 'ok', max = 6, read: readAt = iso(0.2)} = {}) =>
  [id, {id, name: id, status, checked_at: readAt, data_retrieved_at: readAt, max_age_hours: max, data}];
function feed({buoyAge = 1, tideEnd = iso(-200), cells = [[0.1, 0.2], [0.3, 0.0]], swellStatus = 'ok'} = {}) {
  return {region_id: 'morro-bay', schema_version: 1, generated_at: iso(0.2), reports: [], health: {}, catch_probability: null, bite_score: null, sources: Object.fromEntries([
    src('buoy-46215', {station: '46215', sample_at: iso(buoyAge), units: BUOY_UNITS, observations: [
      {time: iso(buoyAge + 0.5), WVHT: 9, DPD: 9, MWD: 9, WSPD: 9},
      {time: iso(buoyAge), WVHT: 2.1, DPD: 14, APD: 10.3, MWD: 257, WDIR: null, WSPD: null, GST: null, WTMP: 14.2, ATMP: null, PRES: null}]}),
    src('buoy-46215-swell', {station: '46215', sample_at: iso(0.6), units: {WVHT: 'm', SwH: 'm', SwP: 'sec', SwD: '-', WWH: 'm', WWP: 'sec', WWD: 'degT', MWD: 'degT'},
      observations: [{time: iso(0.6), WVHT: 2.3, SwH: 1.9, SwP: 15.4, SwD: 'WSW', WWH: 1.2, WWP: 9.1, WWD: 'WNW', MWD: 258}]}, {status: swellStatus}),
    src('tides', {station: '9412110', datum: 'MLLW', units: 'ft', coverage_start: iso(14), coverage_end: tideEnd,
      predictions: [{time: iso(3), height_ft: 3.6, type: 'H'}, {time: iso(-2), height_ft: 0.4, type: 'L'}, {time: iso(-8), height_ft: 4.1, type: 'H'}, {time: iso(-14), height_ft: 1.0, type: 'L'}]}, {max: 36}),
    src('currents', {sample_at: iso(2), units: {water_u: 'm s-1', water_v: 'm s-1'}, license: 'NOAA public data; attribute NOAA IOOS Surface Currents Program',
      samples: [...cells.map(([u, v], i) => ({time: iso(2), latitude: 35 + i / 10, longitude: -121, water_u: u, water_v: v})), {time: iso(2), latitude: 35.9, longitude: -121, water_u: null, water_v: null}]}, {max: 12}),
    ['sst', {status: 'ok', name: 'NOAA Geo-Polar Blended night SST, 5 km', max_age_hours: 72, data: {sample_at: iso(20)}}],
  ])};
}
const byId = layers => Object.fromEntries(layers.map(l => [l.id, l]));

test('Fish Brain intake: batch-1 sources become dated layers with feed id, units, lag and licence', () => {
  const L = byId(intake.intakeLayers(feed(), NOW));
  assert.deepEqual(Object.keys(L).sort(), ['acspo-sst', 'astronomy', 'buoy-46215', 'buoy-46215-swell', 'chl-anomaly', 'chlorophyll', 'climate-pdo', 'coastal-forecast', 'currents', 'gliders', 'goes-sst', 'hab-sampling', 'hrrr-wind', 'ifcb-imaging', 'model-gfs_global', 'model-ncep_gfswave016', 'mooring-bml', 'mooring-del-mar', 'mur-fronts', 'mur-sst', 'nearshore-model', 'ocean-model', 'river-gauges', 'sardine-habitat', 'ssh-anomaly', 'sst', 'tides', 'water-level', 'wave-buoys']);
  const b = L['buoy-46215'];
  assert.deepEqual([b.feed, b.batch, b.state, b.geometry, b.valid_at, b.age_hours, b.lag_hours, b.max_age_hours], ['D0081', 1, 'current', 'station 46215', iso(1), 1, 0.8, 6]);
  assert.deepEqual(b.variables.find(v => v.name === 'MWD'), {name: 'MWD', units: 'degT'});
  assert.match(b.licence, /NOAA/);
  // The newest row, and a sensor that reported nothing is null and listed, never 0.
  assert.deepEqual([b.values.WVHT, b.values.DPD, b.values.MWD, b.values.WSPD], [2.1, 14, 257, null]);
  assert.deepEqual(b.unknown, ['WDIR', 'WSPD', 'GST', 'ATMP', 'PRES']);
  const s = L['buoy-46215-swell'];
  assert.deepEqual([s.state, s.values.SwP, s.values.SwD, s.values.MWD], ['current', 15.4, 'WSW', 258]);
  const t = L.tides;
  assert.deepEqual([t.feed, t.state, t.geometry, t.age_hours], ['D0095', 'current', 'station 9412110', 0.2]);
  assert.deepEqual(t.values.next, [{time: iso(-2), type: 'low', height_ft: 0.4}, {time: iso(-8), type: 'high', height_ft: 4.1}]);
  const c = L.currents;
  assert.deepEqual([c.feed, c.state, c.values.cells_with_data, c.values.cells, c.values.mean_u_m_s, c.values.mean_v_m_s], ['D0069', 'current', 2, 3, 0.2, 0.1]);
  assert.match(c.licence, /IOOS/);
  assert.deepEqual([L['water-level'].feed, L['water-level'].state, L['water-level'].values], ['D0094', 'unknown', null]);
  assert.match(L['water-level'].why, /no observed water level/);
  assert.ok(!/latitude|longitude/.test(JSON.stringify(L)), 'no coordinate in a layer');
});

test('Fish Brain intake: stale, failed, empty or expired is unknown with no values, never zero', () => {
  const L = byId(intake.intakeLayers(feed({buoyAge: 7, tideEnd: iso(1), cells: [], swellStatus: 'failed'}), NOW));
  for (const id of ['buoy-46215', 'buoy-46215-swell', 'tides', 'currents']) {
    assert.equal(L[id].state, 'unknown', id);
    assert.equal(L[id].values, null, id);
    assert.ok(L[id].why, id);
  }
  assert.match(L['buoy-46215'].why, /older than 6 h \(7 h\)/);
  assert.match(L['buoy-46215-swell'].why, /failed/);
  assert.match(L.currents.why, /no usable values/);
  // A source missing from the feed, and no feed at all.
  const f = feed(); delete f.sources.tides;
  assert.equal(byId(intake.intakeLayers(f, NOW)).tides.why, 'no tide predictions in this region\'s daily feed');
  assert.ok(intake.intakeLayers(null, NOW).filter(l => l.id !== 'nearshore-model' && l.id !== 'ocean-model').every(l => l.state === 'unknown' && l.why === 'no readable daily feed'));
  assert.equal(intake.intakeLayer('mpa-boundaries', {status: 'ok'}, NOW), null, 'not an intake source');
});

test('Fish Brain intake batch 2: SST and chlorophyll grids and model forecasts (daily feed shapes) are dated layers', () => {
  // Shapes as the published Morro Bay daily feed carries them (values invented): a grid with per-cell samples, and a
  // forecast with a model cycle, per-point hourly arrays (unix seconds) and hourly_units.
  const H = 3600, t0 = Math.floor((NOW - 2 * 3_600_000) / 1000);
  const hourly = (vals, extra = {}) => ({time: [0, 1, 2, 3, 4].map(i => t0 + i * H), ...vals, ...extra});
  const wave = (hs, dir) => ({hourly_units: {time: 'unixtime', wave_height: 'ft', wave_period: 's', wave_direction: '°', swell_wave_height: 'ft', swell_wave_period: 's', swell_wave_direction: '°'},
    hourly: hourly({wave_height: [9, 9, hs, 9, 9], wave_period: [1, 1, 12, 1, 1], wave_direction: [0, 0, dir, 0, 0], swell_wave_height: [0, 0, 4, 0, 0], swell_wave_period: [0, 0, 14, 0, 0], swell_wave_direction: [0, 0, null, 0, 0]})});
  const f = feed();
  const put = ([k, v]) => { f.sources[k] = v; };
  put(src('sst', {sample_at: iso(32), units: {analysed_sst: 'degree_C'}, license: 'free/open GHRSST; attribute NOAA CoastWatch',
    samples: [{analysed_sst: 13.5, latitude: 35, longitude: -121}, {analysed_sst: 14.5}, {analysed_sst: null}]}, {max: 72}));
  put(src('chlorophyll', null, {status: 'failed', max: 96}));
  f.sources.chlorophyll.issue = 'ValueError: Legacy NOAA chlorophyll access on hold pending a permitted source';
  put(src('model-ncep_gfswave016', {model: 'ncep_gfswave016', sample_at: iso(8), meta: {cycle_iso: iso(8), data_end_time: t0 + 190 * H}, points: [wave(5, 350), wave(7, 10)]}, {max: 36}));
  put(src('model-gfs_global', {model: 'gfs_global', meta: {cycle_iso: iso(40)}, points: []}, {max: 36}));
  const L = byId(intake.intakeLayers(f, NOW));
  const s = L.sst;
  assert.deepEqual([s.feed, s.batch, s.state, s.geometry, s.valid_at, s.age_hours, s.max_age_hours], ['D0007', 2, 'current', 'grid 5 km (region box)', iso(32), 32, 72]);
  assert.deepEqual(s.values, {cells_with_data: 2, cells: 3, mean_sst: 14, min_sst: 13.5, max_sst: 14.5});
  assert.deepEqual(s.variables, [{name: 'analysed_sst', units: 'degree_C'}]);
  assert.match(s.licence, /GHRSST/);
  assert.deepEqual([L.chlorophyll.feed, L.chlorophyll.state, L.chlorophyll.values], ['D0056', 'unknown', null]);
  assert.match(L.chlorophyll.why, /failed: ValueError: Legacy NOAA chlorophyll access on hold/);
  const w = L['model-ncep_gfswave016'];
  assert.deepEqual([w.feed, w.state, w.geometry, w.valid_at, w.age_hours, w.lag_hours], ['D0083', 'current', '2 forecast points (region)', iso(8), 8, 7.8]);
  // The hour in effect now, averaged over points; directions 350 and 10 average to 0 (north), never 180; a variable no
  // point gives stays null and is listed.
  assert.deepEqual([w.values.points_with_data, w.values.wave_height, w.values.wave_period, w.values.wave_direction, w.values.swell_wave_direction], [2, 6, 12, 0, null]);
  assert.deepEqual(w.unknown, ['swell_wave_direction']);
  assert.deepEqual(w.variables.find(v => v.name === 'wave_height'), {name: 'wave_height', units: 'ft'});
  const g = L['model-gfs_global'];
  assert.deepEqual([g.feed, g.state, g.values], ['D0093', 'unknown', null]);
  assert.match(g.why, /older than 36 h/);
  // A forecast whose hours have all run out has no values, and an ECMWF run is labelled with no registry id.
  const [, ran] = src('model-ecmwf_wam', {model: 'ecmwf_wam', meta: {cycle_iso: iso(10)}, points: [{hourly: {time: [t0 - 10 * H], wave_height: [3]}}]}, {max: 36});
  const e = intake.intakeLayer('model-ecmwf_wam', ran, NOW);
  assert.deepEqual([e.feed, e.state, e.values, e.why], ['no registry id', 'unknown', null, 'no usable values in the source']);
  assert.match(e.licence, /ECMWF/);
  assert.ok(!/latitude|longitude/.test(JSON.stringify(L)), 'no coordinate in a layer');
});

test('Fish Brain intake: freshness is judged on unrounded times; future-dated or just past max age is unknown', () => {
  const M = 1 / 60;
  // 30 minutes in the future, and 6 h 2 min old against a 6 h limit: both unknown with values withheld.
  const future = byId(intake.intakeLayers(feed({buoyAge: -30 * M}), NOW))['buoy-46215'];
  assert.deepEqual([future.state, future.values, future.why], ['unknown', null, 'dated in the future']);
  const late = byId(intake.intakeLayers(feed({buoyAge: 6 + 2 * M}), NOW))['buoy-46215'];
  assert.deepEqual([late.state, late.values], ['unknown', null]);
  assert.match(late.why, /older than 6 h/);
  // Exactly at the limit is still current; one minute in the future is not.
  assert.equal(byId(intake.intakeLayers(feed({buoyAge: 6}), NOW))['buoy-46215'].state, 'current');
  assert.equal(byId(intake.intakeLayers(feed({buoyAge: -M}), NOW))['buoy-46215'].state, 'unknown');
  // A tide read whose retrieval time is in the future is unknown too.
  const [, tides] = src('tides', feed().sources.tides.data, {max: 36, read: iso(-0.5)});
  const t = intake.intakeLayer('tides', tides, NOW);
  assert.deepEqual([t.state, t.values, t.why], ['unknown', null, 'dated in the future']);
});

test('Fish Brain intake: observed water level (PR #4118 collector shape) is a dated station layer; stale or failed is unknown', () => {
  // The source exactly as parsers.water_level + the daily job "water-level" (kind water-level, max 6 h) write it.
  const level = (sampleAge, opts) => src('water-level', {station: '9412110', datum: 'MLLW', units: 'ft', timezone: 'UTC', sample_at: iso(sampleAge),
    latest_ft: 1.32, blank_readings: 1, observations: [{time: iso(sampleAge + 1), height_ft: 2.05, quality: 'p'}, {time: iso(sampleAge), height_ft: 1.32, quality: 'p'}],
    note: 'Observed water level at the region\'s tide station (preliminary). Not a current or bar-condition reading.'}, opts);
  const withLevel = (...a) => { const f = feed(); const [k, v] = level(...a); f.sources[k] = v; return byId(intake.intakeLayers(f, NOW))['water-level']; };
  const w = withLevel(0.4);
  assert.deepEqual([w.feed, w.state, w.geometry, w.valid_at, w.age_hours, w.max_age_hours, w.values], ['D0094', 'current', 'station 9412110', iso(0.4), 0.4, 6, {height_ft: 1.32}]);
  assert.deepEqual(w.variables, [{name: 'height_ft', units: 'ft'}]);
  const stale = withLevel(6.5);
  assert.deepEqual([stale.state, stale.values], ['unknown', null]);
  assert.match(stale.why, /older than 6 h/);
  const failed = withLevel(0.4, {status: 'failed'});
  assert.deepEqual([failed.state, failed.values], ['unknown', null]);
  assert.match(failed.why, /failed/);
  // Exactly one water-level layer either way: a known source never also gets the "not in the feed" placeholder.
  const f = feed(); const [k, v] = level(0.4); f.sources[k] = v;
  assert.equal(intake.intakeLayers(f, NOW).filter(l => l.feed === 'D0094').length, 1);
});

test('Fish Brain intake: USNO sun and moon (daily job "astronomy" shape) is a dated layer only inside the local day it covers', () => {
  // The source as parsers.astronomy writes it for the local day 2026-12-08 in America/Los_Angeles: 08:00Z to 08:00Z.
  const astro = (data, opts, at = NOW) => { const f = feed(); f.sources.astronomy = src('astronomy', {date: '2026-12-08', timezone: 'America/Los_Angeles',
    sample_at: '2026-12-08T08:00:00Z', coverage_start: '2026-12-08T08:00:00Z', coverage_end: '2026-12-09T08:00:00Z', phase: 'New Moon', illumination_pct: 0,
    units: {illumination_pct: '%'}, closest_phase: {phase: 'New Moon', time: '2026-12-09T00:52:00Z'}, moon: [{event: 'Rise', time: '2026-12-08T14:58:00Z'}],
    sun: [{event: 'Rise', time: '2026-12-08T15:00:00Z'}], license: 'USNO public data', ...data}, {max: 25, ...opts})[1];
    return byId(intake.intakeLayers(f, at)).astronomy; };
  const a = astro();
  assert.deepEqual([a.feed, a.batch, a.state, a.geometry, a.valid_at, a.age_hours, a.max_age_hours, a.licence],
    ['D0107', 2, 'current', 'point (region harbor)', '2026-12-08T08:00:00.000Z', 12, 25, 'USNO public data']);
  assert.deepEqual(a.values, {date: '2026-12-08', coverage_end: '2026-12-09T08:00:00Z', phase: 'New Moon', illumination_pct: 0,
    closest_phase: {phase: 'New Moon', time: '2026-12-09T00:52:00Z'}, moon: [{event: 'Rise', time: '2026-12-08T14:58:00Z'}], sun: [{event: 'Rise', time: '2026-12-08T15:00:00Z'}]});
  assert.deepEqual(a.variables.find(v => v.name === 'illumination_pct'), {name: 'illumination_pct', units: '%'});
  const noIllum = astro({illumination_pct: null});
  assert.deepEqual([noIllum.state, noIllum.values.illumination_pct, noIllum.unknown], ['current', null, ['illumination_pct']]);
  assert.deepEqual([astro({}, {status: 'failed'}).state, astro({moon: [], sun: []}).state, astro({coverage_end: null}).state], ['unknown', 'unknown', 'unknown']);
  // Midnight rollover: the last minute of the day is current; at the next local midnight (before the 04:17 run) and
  // after a missed daily run, yesterday's events are unknown with the reason, never shown for today.
  const t = s => Date.parse(s);
  assert.equal(astro({}, {}, t('2026-12-09T07:59:00Z')).state, 'current');
  for (const at of ['2026-12-09T08:00:00Z', '2026-12-09T08:59:00Z']) {
    const old = astro({}, {}, t(at));
    assert.deepEqual([old.state, old.values], ['unknown', null], at);
    assert.match(old.why, /covers the local day 2026-12-08 only, which ended 2026-12-09T08:00:00Z/);
  }
  // Missed daily run: still unknown through the next day.
  for (const at of ['2026-12-09T12:17:00Z', '2026-12-10T12:00:00Z']) {
    const missed = astro({}, {}, t(at));
    assert.deepEqual([missed.state, missed.values], ['unknown', null], at);
    assert.match(missed.why, /older than 25 h/);
  }
  assert.equal(astro({}, {}, t('2026-12-08T07:59:00Z')).why, 'dated in the future');
  // DST days: a 23 h day (2027-03-14, 08:00Z to 07:00Z) ends at its own next local midnight, not 24 h later.
  const spring = {date: '2027-03-14', sample_at: '2027-03-14T08:00:00Z', coverage_start: '2027-03-14T08:00:00Z', coverage_end: '2027-03-15T07:00:00Z'};
  assert.equal(astro(spring, {}, t('2027-03-15T06:59:00Z')).state, 'current');
  assert.equal(astro(spring, {}, t('2027-03-15T07:00:00Z')).state, 'unknown');
  // A 25 h day (2027-11-07, 07:00Z to 08:00Z) stays current through its last hour.
  const fall = {date: '2027-11-07', sample_at: '2027-11-07T07:00:00Z', coverage_start: '2027-11-07T07:00:00Z', coverage_end: '2027-11-08T08:00:00Z'};
  assert.equal(astro(fall, {}, t('2027-11-08T07:59:00Z')).state, 'current');
  assert.equal(astro(fall, {}, t('2027-11-08T08:00:00Z')).state, 'unknown');
  // Absent from the daily feed: one unknown placeholder, never a missing row.
  const none = byId(intake.intakeLayers(feed(), NOW)).astronomy;
  assert.deepEqual([none.feed, none.state, none.values], ['D0107', 'unknown', null]);
});

test('Fish Brain intake: CDIP wave buoys (daily job "wave-buoys" shape) give each station\'s own newest record; stale stations are withheld', () => {
  // The source as parsers.cdip_buoys writes it: good-QC records of the last 6 h per station, missing sites listed.
  const obs = (age, hs) => ({time: iso(age), waveHs: hs, waveTp: 15.38, waveDp: 268.3, waveTa: null});
  const cdip = (stations, opts, at = NOW) => { const f = feed(); f.sources['wave-buoys'] = src('wave-buoys', {sample_at: iso(1),
    units: {waveHs: 'meter', waveTp: 'second', waveDp: 'degreeT', waveTa: 'second'}, missing_sites: ['285p1'], license: 'CDIP licence', stations}, opts)[1];
    return byId(intake.intakeLayers(f, at))['wave-buoys']; };
  const two = [{site: '076p1', wmo: '46215', name: 'DIABLO CANYON, CA', observations: [obs(1.5, 9), obs(1, 2.9)]},
    {site: '071p1', wmo: '46218', name: 'HARVEST, CA', observations: [obs(7, 3.4)]}];
  const w = cdip(two);
  assert.deepEqual([w.feed, w.batch, w.state, w.geometry, w.valid_at, w.age_hours, w.max_age_hours, w.licence],
    ['D0075', 2, 'current', 'stations 076p1, 071p1', iso(1), 1, 6, 'CDIP licence']);
  assert.deepEqual(w.variables.map(v => [v.name, v.units]), [['waveHs', 'meter'], ['waveTp', 'second'], ['waveDp', 'degreeT'], ['waveTa', 'second']]);
  // 071p1's newest record is 7 h old: withheld and listed with the site the file did not have, never shown as current.
  assert.deepEqual(w.values, {stations_with_data: 1, stale_sites: ['071p1', '285p1'], stations: [{site: '076p1', wmo: '46215', name: 'DIABLO CANYON, CA',
    time: iso(1), age_hours: 1, waveHs: 2.9, waveTp: 15.38, waveDp: 268.3, waveTa: null}]});
  // Every station stale, future-dated, failed or empty: unknown with no values.
  const allStale = cdip([two[1]]);
  assert.deepEqual([allStale.state, allStale.values], ['unknown', null]);
  assert.match(allStale.why, /older than 6 h/);
  assert.equal(cdip([{site: '076p1', observations: [obs(-0.5, 1)]}]).why, 'dated in the future');
  assert.equal(cdip(two, {status: 'failed'}).state, 'unknown');
  assert.equal(cdip([]).state, 'unknown');
  // A region without CDIP stations has no job: one unknown placeholder.
  const none = byId(intake.intakeLayers(feed(), NOW))['wave-buoys'];
  assert.deepEqual([none.feed, none.state, none.values], ['D0075', 'unknown', null]);
  assert.match(none.why, /no CDIP wave buoy/);
});

test('Fish Brain intake: NWS Coastal Waters Forecast (daily job "coastal-forecast-<zone>" shape) gives the period in effect and the next two', () => {
  // The source as parsers.coastal_forecast writes it (numbers from the live PZZ670 product of 2026-12-08, times shifted).
  const per = (name, from, to, wind, gust, seas) => ({name, start: iso(from), end: iso(to), text: `${name} text`, wind_kt_min: wind[0], wind_kt_max: wind[1],
    gust_kt: gust, seas_ft_min: seas[0], seas_ft_max: seas[1]});
  const PERIODS = [per('TODAY', 2, -6, [10, 20], 25, [9, 11]), per('TONIGHT', -6, -18, [10, 20], 25, [10, 12]), per('WED', -18, -30, [10, 20], null, [10, 12]),
    per('WED NIGHT', -30, -42, [10, 15], null, [null, null]), {name: 'BROKEN', start: 'not a time', end: iso(-50)}];
  const cwf = (data = {}, opts = {}, at = NOW, zones = ['PZZ670']) => { const f = feed(); for (const z of zones) f.sources[`coastal-forecast-${z}`] = src(`coastal-forecast-${z}`, {zone: z,
    zone_name: 'Point Piedras Blancas to Point Sal from 10 to 60 NM', office: 'KLOX', issued_at: iso(2), sample_at: iso(2), expires_at: iso(-10),
    headlines: ['SMALL CRAFT ADVISORY IN EFFECT THROUGH WEDNESDAY AFTERNOON'], periods: PERIODS, units: {wind_kt: 'kt', gust_kt: 'kt', seas_ft: 'ft'},
    license: 'NWS licence', ...data}, {max: 36, ...opts})[1]; return intake.intakeLayers(f, at); };
  const c = byId(cwf())['coastal-forecast-PZZ670'];
  assert.deepEqual([c.feed, c.batch, c.state, c.geometry, c.valid_at, c.age_hours, c.max_age_hours, c.licence],
    ['D0086', 2, 'current', 'marine zone PZZ670 (Point Piedras Blancas to Point Sal from 10 to 60 NM)', iso(2), 2, 36, 'NWS licence']);
  assert.deepEqual(c.variables.map(v => [v.name, v.units]), [['wind_kt', 'kt'], ['gust_kt', 'kt'], ['seas_ft', 'ft'], ['headlines', '-']]);
  assert.deepEqual([c.values.zone, c.values.expires_at, c.values.expired, c.values.headlines], ['PZZ670', iso(-10), false, ['SMALL CRAFT ADVISORY IN EFFECT THROUGH WEDNESDAY AFTERNOON']]);
  assert.deepEqual(c.values.period, {name: 'TODAY', start: iso(2), end: iso(-6), wind_kt_min: 10, wind_kt_max: 20, gust_kt: 25, seas_ft_min: 9, seas_ft_max: 11, text: 'TODAY text'});
  assert.deepEqual(c.values.next.map(p => [p.name, p.gust_kt]), [['TONIGHT', 25], ['WED', null]]);
  // Past the product's expiry (NWS has issued a newer one): still the dated period now, marked expired.
  const later = byId(cwf({}, {}, NOW + 12 * 3_600_000))['coastal-forecast-PZZ670'];
  assert.deepEqual([later.state, later.values.period.name, later.values.expired, later.values.next.map(p => p.name)], ['current', 'TONIGHT', true, ['WED', 'WED NIGHT']]);
  // A number the text omits stays null, never 0.
  const night = byId(cwf({}, {}, NOW + 33 * 3_600_000))['coastal-forecast-PZZ670'].values.period;
  assert.deepEqual([night.name, night.seas_ft_min, night.seas_ft_max], ['WED NIGHT', null, null]);
  // Between the issuance and the first period (an afternoon product starting TONIGHT): the period ahead.
  const gap = byId(cwf({periods: PERIODS.slice(1)}))['coastal-forecast-PZZ670'];
  assert.deepEqual([gap.state, gap.values.period.name], ['current', 'TONIGHT']);
  // Every period over, older than 36 h, future-dated or failed: unknown with no values.
  const over = byId(cwf({periods: PERIODS.slice(0, 1)}, {}, NOW + 7 * 3_600_000))['coastal-forecast-PZZ670'];
  assert.deepEqual([over.state, over.values], ['unknown', null]);
  assert.equal(over.why, `its last period ended ${iso(-6)}`);
  assert.match(byId(cwf({}, {}, NOW + 35 * 3_600_000))['coastal-forecast-PZZ670'].why, /older than 36 h/);
  assert.equal(byId(cwf({issued_at: iso(-1)}))['coastal-forecast-PZZ670'].why, 'dated in the future');
  assert.equal(byId(cwf({}, {status: 'failed'}))['coastal-forecast-PZZ670'].state, 'unknown');
  // One layer per zone and no placeholder; a feed without the read gets one unknown placeholder.
  const both = cwf({}, {}, NOW, ['PZZ645', 'PZZ670']);
  assert.deepEqual(both.filter(l => l.feed === 'D0086').map(l => [l.id, l.state]), [['coastal-forecast-PZZ645', 'current'], ['coastal-forecast-PZZ670', 'current']]);
  const none = byId(intake.intakeLayers(feed(), NOW))['coastal-forecast'];
  assert.deepEqual([none.feed, none.state, none.values], ['D0086', 'unknown', null]);
  assert.match(none.why, /no NWS Coastal Waters Forecast/);
});

test('Fish Brain intake: USGS river gauges (daily job "river-gauges" shape) give each gauge\'s newest discharge and stage; stale or no-data is withheld', () => {
  // The source as parsers.river_gauges writes it (Avila Beach serves stage only while its rating is developed).
  const p = (age, value, first = value, extra = {}) => ({time: iso(age), value, provisional: true, first_time: iso(age + 24), first_value: first,
    min: Math.min(value, first), max: Math.max(value, first), readings: 96, ...extra});
  const usgs = (stations, opts, at = NOW) => { const f = feed(); f.sources['river-gauges'] = src('river-gauges', {sample_at: iso(0.5), stations,
    missing_sites: ['11143000'], issues: [], units: {discharge_cfs: 'ft3/s', gage_height_ft: 'ft'}, license: 'USGS licence'}, opts)[1];
    return byId(intake.intakeLayers(f, at))['river-gauges']; };
  const gauges = [{site: '11142010', name: 'SAN LUIS OBISPO C A AVILA BEACH CA', discharge_cfs: null, gage_height_ft: p(0.5, 6.35, 6.1)},
    {site: '11152500', name: 'SALINAS R NR SPRECKELS CA', discharge_cfs: p(1, 0), gage_height_ft: p(8, 3.2)},
    {site: '11160000', name: 'SOQUEL C A SOQUEL CA', discharge_cfs: p(7, 12), gage_height_ft: null}];
  const r = usgs(gauges);
  assert.deepEqual([r.feed, r.batch, r.state, r.geometry, r.valid_at, r.age_hours, r.max_age_hours, r.licence],
    ['D0099', 2, 'current', 'gauges 11142010, 11152500, 11160000', iso(0.5), 0.5, 6, 'USGS licence']);
  assert.deepEqual(r.variables.map(v => [v.name, v.units]), [['discharge_cfs', 'ft3/s'], ['gage_height_ft', 'ft']]);
  // Avila: stage only (discharge null, never 0); Salinas: a real 0 ft3/s kept, its 8 h old stage withheld; Soquel: 7 h old,
  // listed stale with the gauge the reply did not carry.
  assert.deepEqual(r.values, {gauges_with_data: 2, stale_sites: ['11160000', '11143000'], gauges: [
    {site: '11142010', name: 'SAN LUIS OBISPO C A AVILA BEACH CA', discharge_cfs: null, gage_height_ft: {value: 6.35, time: iso(0.5), age_hours: 0.5,
      provisional: true, first_value: 6.1, first_time: iso(24.5), min: 6.1, max: 6.35}},
    {site: '11152500', name: 'SALINAS R NR SPRECKELS CA', gage_height_ft: null, discharge_cfs: {value: 0, time: iso(1), age_hours: 1,
      provisional: true, first_value: 0, first_time: iso(25), min: 0, max: 0}}]});
  // Every gauge stale or future-dated, failed or empty: unknown with no values.
  const stale = usgs([gauges[2]]);
  assert.deepEqual([stale.state, stale.values], ['unknown', null]);
  assert.match(stale.why, /older than 6 h/);
  assert.equal(usgs([{site: '11142010', discharge_cfs: null, gage_height_ft: p(-0.5, 6)}]).why, 'dated in the future');
  assert.equal(usgs([{site: '11142010', discharge_cfs: {time: iso(1), value: null}, gage_height_ft: null}]).state, 'unknown');
  assert.equal(usgs(gauges, {status: 'failed'}).state, 'unknown');
  assert.equal(usgs([]).state, 'unknown');
  // A region without a listed gauge has no job: one unknown placeholder.
  const none = byId(intake.intakeLayers(feed(), NOW))['river-gauges'];
  assert.deepEqual([none.feed, none.state, none.values], ['D0099', 'unknown', null]);
  assert.match(none.why, /no USGS river gauge/);
});

test('Fish Brain intake: the California IFCB network (daily job "ifcb-imaging" shape) keeps sites with a bin from the last 14 days; others are withheld', () => {
  // The source as parsers.ifcb_sites wrote it for santa-cruz-monterey-bay on 2026-12-09 10:00Z (live dashboard, daily lists trimmed).
  const AT = Date.parse('2026-12-09T10:00:00Z');
  const site = (s, t, extra = {}) => ({site: s, time: t, newest_bin_at: t, concentration: 39.69, mean_24h: 20.2, bins_24h: 44,
    daily: [{date: '2026-12-07', mean: 22.62, bins: 60}, {date: '2026-12-08', mean: 19.79, bins: 44}], future_bins: 0, ...extra});
  const data = {sample_at: '2026-12-08T21:07:22Z', window_days: 14, missing_sites: ['stearns-wharf'], issues: ['stearns-wharf: read failed (HTTPStatusError)'],
    units: {concentration: 'ROIs/mL', mean_24h: 'ROIs/mL'}, license: 'IFCB licence',
    sites: [site('santa-cruz-municipal-wharf', '2026-12-08T21:07:22Z'), site('mbari-power-buoy', '2026-12-02T08:16:31Z', {concentration: 2.8, mean_24h: 98.21}),
      site('del-mar-mooring', null, {newest_bin_at: '2026-10-22T14:07:45Z', concentration: null, mean_24h: null, bins_24h: 0, daily: []})]};
  const ifcb = (d, opts, at = AT) => { const f = feed(); f.sources['ifcb-imaging'] = src('ifcb-imaging', d, {max: 336, read: '2026-12-09T09:58:00Z', ...opts})[1];
    return byId(intake.intakeLayers(f, at))['ifcb-imaging']; };
  const l = ifcb(data);
  assert.deepEqual([l.feed, l.batch, l.state, l.valid_at, l.age_hours, l.max_age_hours, l.licence],
    ['D0065', 3, 'current', '2026-12-08T21:07:22.000Z', 12.9, 336, 'IFCB licence']);
  assert.equal(l.geometry, 'IFCB sites santa-cruz-municipal-wharf, mbari-power-buoy, del-mar-mooring');
  assert.deepEqual(l.variables, [{name: 'concentration', units: 'ROIs/mL'}, {name: 'mean_24h', units: 'ROIs/mL'}]);
  assert.equal(l.values.sites_with_data, 2);
  assert.deepEqual(l.values.sites[1], {site: 'mbari-power-buoy', time: '2026-12-02T08:16:31.000Z', age_hours: 169.7, concentration: 2.8, mean_24h: 98.21, bins_24h: 44,
    daily: [{date: '2026-12-07', mean: 22.62, bins: 60}, {date: '2026-12-08', mean: 19.79, bins: 44}]});
  // Past the window (no bin time) and a failed read: withheld, listed; never a zero concentration.
  assert.deepEqual(l.values.stale_sites, ['del-mar-mooring', 'stearns-wharf']);
  assert.ok(!('newest_bin_at' in l.values.sites[0]) && !('latitude' in l.values.sites[0]));
  // MBARI 14 days after its bin while Santa Cruz is fresh: MBARI alone is withheld.
  const later = ifcb({...data, sites: [site('santa-cruz-municipal-wharf', '2026-12-16T08:00:00Z'), data.sites[1]]}, {}, Date.parse('2026-12-16T09:00:00Z'));
  assert.deepEqual([later.state, later.values.sites.map(s => s.site), later.values.stale_sites], ['current', ['santa-cruz-municipal-wharf'], ['mbari-power-buoy', 'stearns-wharf']]);
  // A site dated after now, or one whose newest bin has no value, is withheld; alone it leaves the layer unknown.
  const future = ifcb({...data, sites: [site('santa-cruz-municipal-wharf', '2026-12-09T12:00:00Z')]});
  assert.deepEqual([future.state, future.values], ['unknown', null]);
  const empty = ifcb({...data, sites: [site('santa-cruz-municipal-wharf', '2026-12-08T21:07:22Z', {concentration: null})]});
  assert.deepEqual([empty.state, empty.values], ['unknown', null]);
  assert.match(empty.why, /no IFCB site has a bin with a value/);
  assert.equal(ifcb(data, {status: 'stale'}).state, 'unknown');
  // A feed without the job (Morro Bay has no IFCB site, or an older daily feed): one unknown placeholder.
  const none = byId(intake.intakeLayers(feed(), NOW))['ifcb-imaging'];
  assert.deepEqual([none.feed, none.batch, none.state, none.values], ['D0065', 3, 'unknown', null]);
  assert.match(none.why, /no California IFCB read/);
});

test('Fish Brain intake: the NCEI PDO index (daily job "climate-pdo" shape) is a monthly layer dated at month end; past 45 days it is unknown', () => {
  // The source as parsers.pdo_index writes it for the live file of 2026-12-09 (November -0.49, posted 2026-12-03).
  const data = {index: 'PDO', month: '2026-11', value: -0.49, sample_at: '2026-12-01T00:00:00Z', units: {pdo: 'index'}, license: 'NCEI licence',
    recent: [{month: '2026-09', value: -0.73}, {month: '2026-10', value: -1.34}, {month: '2026-11', value: -0.49}]};
  const pdo = (d, opts, at = NOW) => { const f = feed(); f.sources['climate-pdo'] = src('climate-pdo', d, {max: 1080, ...opts})[1];
    return byId(intake.intakeLayers(f, at))['climate-pdo']; };
  const p = pdo(data);
  assert.deepEqual([p.feed, p.batch, p.state, p.geometry, p.valid_at, p.age_hours, p.max_age_hours, p.licence],
    ['D0113', 3, 'current', 'index (North Pacific, statewide)', '2026-12-01T00:00:00.000Z', 188, 1080, 'NCEI licence']);
  assert.deepEqual(p.variables, [{name: 'pdo', units: 'index'}]);
  assert.deepEqual(p.values, {month: '2026-11', pdo: -0.49, recent: data.recent});
  // 45 days after month end with no newer month: unknown, values withheld; a missing value or failed read: unknown, never 0.
  const late = pdo(data, {}, Date.parse('2027-01-15T01:00:00Z'));
  assert.deepEqual([late.state, late.values], ['unknown', null]);
  assert.match(late.why, /older than 1080 h/);
  assert.deepEqual([pdo({...data, value: null}).state, pdo({...data, value: null}).values], ['unknown', null]);
  assert.equal(pdo(data, {status: 'failed'}).state, 'unknown');
  // A feed without the job (an older daily feed): one unknown placeholder.
  const none = byId(intake.intakeLayers(feed(), NOW))['climate-pdo'];
  assert.deepEqual([none.feed, none.batch, none.state, none.values], ['D0113', 3, 'unknown', null]);
  assert.match(none.why, /no NCEI PDO index/);
});

test('Fish Brain intake: CoastWatch sea level anomaly (daily job "ssh-anomaly", ERDDAP grid shape) is a dated grid layer; empty or old is unknown', () => {
  // The source as parsers.erddap_grid writes it (values from the live Morro Bay read of 2026-12-10), dated ~2 days before NOW.
  const day = '2026-12-07T00:00:00Z';
  const data = {sample_at: day, units: {time: 'UTC', latitude: 'degrees_north', longitude: 'degrees_east', sla: 'm'}, kind: 'ssh-anomaly',
    valid_cells: 3, total_cells: 4, license: 'Data courtesy of NOAA; Sentinel data courtesy of Copernicus Program; Generated using AVISO+ products.',
    samples: [{time: day, latitude: 35.125, longitude: -121.125, sla: 0.3023}, {time: day, latitude: 35.125, longitude: -120.875, sla: 0.3369},
      {time: day, latitude: 35.375, longitude: -121.125, sla: 0.3459}, {time: day, latitude: 35.375, longitude: -120.625, sla: null}]};
  const ssh = (d, opts, at = NOW) => { const f = feed(); f.sources['ssh-anomaly'] = src('ssh-anomaly', d, {max: 96, ...opts})[1];
    return byId(intake.intakeLayers(f, at))['ssh-anomaly']; };
  const s = ssh(data);
  assert.deepEqual([s.feed, s.batch, s.state, s.geometry, s.valid_at, s.age_hours, s.max_age_hours],
    ['D0307', 4, 'current', 'grid 0.25 degree (region box)', '2026-12-07T00:00:00.000Z', 44, 96]);
  assert.deepEqual(s.variables, [{name: 'sla', units: 'm'}]);
  assert.match(s.licence, /AVISO\+/);
  // Cells without data stay out of the summary, never 0; no coordinate leaves the layer.
  assert.deepEqual(s.values, {cells_with_data: 3, cells: 4, mean_sla_m: 0.328, min_sla_m: 0.302, max_sla_m: 0.346});
  assert.ok(!/latitude|longitude/.test(JSON.stringify(s)), 'no coordinate in the layer');
  // Past 96 h from the grid's day, an all-empty grid, or a failed read: unknown, values withheld.
  const late = ssh(data, {}, Date.parse('2026-12-11T01:00:00Z'));
  assert.deepEqual([late.state, late.values], ['unknown', null]);
  const empty = ssh({...data, valid_cells: 0, samples: data.samples.map(c => ({...c, sla: null}))}, {status: 'missing'});
  assert.deepEqual([empty.state, empty.values], ['unknown', null]);
  assert.equal(ssh(data, {status: 'failed'}).state, 'unknown');
  const none = byId(intake.intakeLayers(feed(), NOW))['ssh-anomaly'];
  assert.deepEqual([none.feed, none.batch, none.state, none.values], ['D0307', 4, 'unknown', null]);
  assert.match(none.why, /no CoastWatch sea level anomaly/);
});

test('Fish Brain intake: the CoastWatch ERDDAP batch (MUR SST, ACSPO, GOES-West, MUR fronts, sardine habitat) are dated grid layers; cloud and old grids are unknown, never zero', () => {
  // Cells as parsers.erddap_grid writes them (values from the live Morro Bay read of 2026-12-10); a cell the pipeline
  // nulled (land, cloud or quality below 5) stays out of every summary and of the front share.
  const grid = (t, cells) => ({sample_at: t, kind: 'x', units: {time: 'UTC', analysed_sst: 'degree_C', sea_surface_temperature: 'degree_C', potential_habitat_probability: '1',
    sst_front_position: null, edges: null, magnitude_gradient: null}, samples: cells.map((c, i) => ({time: t, latitude: 35 + i / 25, longitude: -121, ...c}))});
  const layer = (id, d, max, at = NOW, opts = {}) => { const f = feed(); f.sources[id] = src(id, d, {max, ...opts})[1]; return byId(intake.intakeLayers(f, at))[id]; };
  const mur = layer('mur-sst', grid('2026-12-07T09:00:00Z', [{analysed_sst: 18.464, mask: 1}, {analysed_sst: 18.514, mask: 1}, {analysed_sst: null, mask: 2}]), 72);
  assert.deepEqual([mur.feed, mur.batch, mur.state, mur.age_hours, mur.max_age_hours], ['D0001', 4, 'current', 35, 72]);
  assert.deepEqual(mur.values, {cells_with_data: 2, cells: 3, mean_sst: 18.49, min_sst: 18.46, max_sst: 18.51});
  const goesCells = [{sea_surface_temperature: 18.36, sst_front_position: 0, quality_level: 5}, {sea_surface_temperature: 19.2, sst_front_position: 1, quality_level: 5},
    {sea_surface_temperature: 18.51, sst_front_position: null, quality_level: 5}, {sea_surface_temperature: null, sst_front_position: null, quality_level: 0}];
  const goes = layer('goes-sst', grid('2026-12-08T13:00:00Z', goesCells), 12);
  assert.deepEqual([goes.feed, goes.state, goes.age_hours], ['D0006', 'current', 7]);
  assert.deepEqual(goes.values, {cells_with_data: 3, cells: 4, mean_sst: 18.69, min_sst: 18.36, max_sst: 19.2, front_cells: 1, front_share: 0.5});
  assert.deepEqual(goes.variables, [{name: 'sea_surface_temperature', units: 'degree_C'}, {name: 'sst_front_position', units: '-'}]);
  // An hourly grid past its 12 h, ACSPO's grid 5 days old (as upstream on 2026-12-10), or all cloud: unknown, withheld.
  assert.deepEqual([layer('goes-sst', grid('2026-12-08T07:00:00Z', goesCells), 12).state], ['unknown']);
  const acspo = layer('acspo-sst', grid('2026-12-05T12:00:00Z', goesCells), 72);
  assert.deepEqual([acspo.feed, acspo.state, acspo.values], ['D0005', 'unknown', null]);
  assert.match(acspo.why, /older than 72 h/);
  const cloud = layer('acspo-sst', grid('2026-12-08T12:00:00Z', [goesCells[3], goesCells[3]]), 72);
  assert.deepEqual([cloud.state, cloud.values], ['unknown', null]);
  // No front flag anywhere: the share is unknown (listed), not 0.
  const noFlags = layer('goes-sst', grid('2026-12-08T13:00:00Z', [goesCells[2]]), 12);
  assert.deepEqual([noFlags.state, noFlags.values.front_cells, noFlags.values.front_share, noFlags.unknown], ['current', null, null, ['front_cells', 'front_share']]);
  const fronts = layer('mur-fronts', grid('2026-12-06T00:00:00Z', [{magnitude_gradient: 0.3031, edges: 1}, {magnitude_gradient: 0.27806, edges: 0}, {magnitude_gradient: null, edges: null}]), 120);
  assert.deepEqual([fronts.feed, fronts.state, fronts.values], ['D0009', 'current',
    {cells_with_data: 2, cells: 3, mean_gradient: 0.2906, min_gradient: 0.2781, max_gradient: 0.3031, front_cells: 1, front_share: 0.5}]);
  const sardine = layer('sardine-habitat', grid('2026-12-06T12:00:00Z', [{potential_habitat_probability: 0.12482}, {potential_habitat_probability: 0}, {potential_habitat_probability: null}]), 96);
  assert.deepEqual([sardine.feed, sardine.state, sardine.values], ['D0177', 'current',
    {cells_with_data: 2, cells: 3, mean_probability: 0.062, min_probability: 0, max_probability: 0.125}]);  // a real 0 stays 0
  for (const l of [mur, goes, fronts, sardine]) assert.ok(!/latitude|longitude/.test(JSON.stringify(l)), `${l.id}: no coordinate`);
  // D0044 chlorophyll anomaly: signed mg m^-3 (below the 61-day composite is negative, a real 0 stays 0), 120 h window
  // (the near-real-time copy runs about 3 days behind); past it, or a day all cloud, unknown.
  const chlCells = [{chlor_a_diff: -0.412}, {chlor_a_diff: 0}, {chlor_a_diff: 1.25}, {chlor_a_diff: null}];
  const chl = layer('chl-anomaly', grid('2026-12-06T12:00:00Z', chlCells), 120);
  assert.deepEqual([chl.feed, chl.batch, chl.state, chl.max_age_hours, chl.values], ['D0044', 4, 'current', 120,
    {cells_with_data: 3, cells: 4, mean_chl_anomaly: 0.279, min_chl_anomaly: -0.412, max_chl_anomaly: 1.25}]);
  const oldChl = layer('chl-anomaly', grid('2026-12-02T12:00:00Z', chlCells), 120);
  assert.deepEqual([oldChl.state, oldChl.values], ['unknown', null]);
  assert.match(oldChl.why, /older than 120 h/);
  const cloudChl = layer('chl-anomaly', grid('2026-12-06T12:00:00Z', [chlCells[3], chlCells[3]]), 120);
  assert.deepEqual([cloudChl.state, cloudChl.values], ['unknown', null]);
  // Absent from the daily feed: one unknown placeholder each, with its registry id.
  const L = byId(intake.intakeLayers(feed(), NOW));
  assert.deepEqual(['mur-sst', 'acspo-sst', 'goes-sst', 'mur-fronts', 'sardine-habitat', 'chl-anomaly'].map(id => [L[id].feed, L[id].batch, L[id].state, L[id].values]),
    [['D0001', 4, 'unknown', null], ['D0005', 4, 'unknown', null], ['D0006', 4, 'unknown', null], ['D0009', 4, 'unknown', null], ['D0177', 4, 'unknown', null], ['D0044', 4, 'unknown', null]]);
});

test('Fish Brain intake: CalHABMAP sampling (daily job "hab-sampling" shape) keeps sites sampled in the last 21 days; older ones are withheld', () => {
  // The source as parsers.hab_sites writes it for Morro Bay on 2026-12-09 (Cal Poly Pier 2026-12-06; the bay sites paused since October).
  const site = (s, t, extra = {}) => ({site: s, time: t, depth: 0.5, Temp: 18.4, Avg_Chloro: 0.6, pDA: null, tDA: null, dDA: null,
    Pseudo_nitzschia_delicatissima_group: 3731.537, Pseudo_nitzschia_seriata_group: 0, Alexandrium_spp: 0, Dinophysis_spp: 0, ...extra});
  const data = {sample_at: '2026-12-06T17:32:00Z', missing_sites: ['MorroBayBackBay'], issues: ['MorroBayBackBay: read failed (HTTPStatusError)'],
    units: {Temp: 'degree_C', Avg_Chloro: 'mg/m3', pDA: 'ng/mL', tDA: 'ng/mL', dDA: 'ng/mL', Pseudo_nitzschia_delicatissima_group: 'cells/L',
      Pseudo_nitzschia_seriata_group: 'cells/L', Alexandrium_spp: 'cells/L', Dinophysis_spp: 'cells/L'}, license: 'SCCOOS licence',
    sites: [site('CalPolyPier', '2026-12-06T17:32:00Z'), site('MorroBayFrontBay', '2026-10-13T18:20:00Z', {Pseudo_nitzschia_delicatissima_group: null})]};
  const habs = (d, opts, at = NOW) => { const f = feed(); f.sources['hab-sampling'] = src('hab-sampling', d, {max: 504, ...opts})[1];
    return byId(intake.intakeLayers(f, at))['hab-sampling']; };
  const h = habs(data);
  assert.deepEqual([h.feed, h.batch, h.state, h.valid_at, h.age_hours, h.max_age_hours, h.licence],
    ['D0063', 3, 'current', '2026-12-06T17:32:00.000Z', 50.5, 504, 'SCCOOS licence']);
  assert.equal(h.geometry, 'sampling sites CalPolyPier, MorroBayFrontBay');
  assert.deepEqual(h.variables.find(v => v.name === 'pDA'), {name: 'pDA', units: 'ng/mL'});
  assert.equal(h.values.sites_with_data, 1);
  assert.deepEqual(h.values.stale_sites, ['MorroBayFrontBay', 'MorroBayBackBay']);
  const cal = h.values.sites[0];
  // Not measured stays null; a counted 0 stays 0.
  assert.deepEqual([cal.site, cal.age_hours, cal.pDA, cal.Pseudo_nitzschia_seriata_group, cal.Pseudo_nitzschia_delicatissima_group], ['CalPolyPier', 50.5, null, 0, 3731.537]);
  assert.ok(!('depth' in cal) && !('latitude' in cal));
  // Every site over 21 days old (or dated in the future): unknown, values withheld; a failed read: unknown.
  const late = habs(data, {}, Date.parse('2026-12-27T18:00:00Z'));
  assert.deepEqual([late.state, late.values], ['unknown', null]);
  const future = habs({...data, sites: [site('CalPolyPier', iso(-2))]});
  assert.deepEqual([future.state, future.values], ['unknown', null]);
  assert.equal(habs(data, {status: 'failed'}).state, 'unknown');
  // Collector -> intake: the source test_collect_hab_sampling.py builds with one fresh site and one dated a day ahead
  // (pipeline status ok on the fresh site). The fresh site is read; the future one is withheld into stale_sites.
  const mixed = habs(read('./fixtures/advisor/hab-sampling-future-site.json'), {}, Date.parse('2026-12-09T08:00:00Z'));
  assert.deepEqual([mixed.state, mixed.valid_at, mixed.values.sites_with_data, mixed.values.sites.map(s => s.site), mixed.values.stale_sites],
    ['current', '2026-12-06T17:32:00.000Z', 1, ['CalPolyPier'], ['MorroBayFrontBay', 'MorroBayBackBay']]);
  // A feed without the job (a region with no site sampling now, or an older daily feed): one unknown placeholder.
  const none = byId(intake.intakeLayers(feed(), NOW))['hab-sampling'];
  assert.deepEqual([none.feed, none.batch, none.state, none.values], ['D0063', 3, 'unknown', null]);
  assert.match(none.why, /no CalHABMAP sampling/);
});

test('Fish Brain intake: IOOS gliders (daily job "gliders", parsers.gliders shape) keep each glider\'s profile from the last 24 h; older are withheld, no position leaves the layer', () => {
  // The source as parsers.gliders writes it (values from the live Santa Cruz / Monterey Bay read of 2026-12-10, re-dated).
  const level = (depth_m, temperature_c, salinity_psu) => ({depth_m, temperature_c, temperature_c_qc: temperature_c === null ? null : 'pass',
    temperature_c_depth_m: temperature_c === null ? null : depth_m, salinity_psu, salinity_psu_qc: salinity_psu === null ? null : 'pass',
    salinity_psu_depth_m: salinity_psu === null ? null : depth_m});
  const glider = (dataset, at, extra = {}) => ({dataset, profile_id: '657', profile_time: at, latitude: 36.84, longitude: -122.13,
    surface_temperature_c: 18.77, surface_depth_m: 2.3, max_depth_m: 118.4, kept_temperature_readings: 36,
    levels: [level(10, 18.715, 33.734), level(25, 18.695, 33.733), level(50, 18.668, 33.724), level(100, 17.846, 33.564), level(200, null, null)], ...extra});
  const data = {sample_at: iso(1.5), units: {temperature_c: 'degree_C', salinity_psu: 'practical salinity (PSU)', depth_m: 'm'},
    license: 'IOOS Glider DAC: per deployment licence (NOAA public domain or CC BY 4.0); credit the operator and the IOOS Glider DAC',
    skipped: [], gliders: [glider('sp055-20260930T1713', iso(1.5)), glider('old-glider', iso(30)), glider('sp999', iso(6), {surface_temperature_c: null})]};
  const gl = (d, opts, at = NOW) => { const f = feed(); f.sources.gliders = src('gliders', d, {max: 24, ...opts})[1];
    return byId(intake.intakeLayers(f, at)).gliders; };
  const g = gl(data);
  assert.deepEqual([g.feed, g.batch, g.state, g.geometry, g.valid_at, g.age_hours, g.max_age_hours],
    ['D0018', 4, 'current', '3 glider profile(s) inside the region', iso(1.5), 1.5, 24]);
  assert.deepEqual(g.variables, [{name: 'temperature_c', units: 'degree_C'}, {name: 'salinity_psu', units: 'practical salinity (PSU)'}]);
  assert.deepEqual([g.values.gliders_with_data, g.values.gliders.map(x => [x.dataset, x.age_hours]), g.values.stale_gliders],
    [2, [['sp055-20260930T1713', 1.5], ['sp999', 6]], ['old-glider']]);
  // A missing surface reading or a depth with no kept reading stays null, never 0.
  assert.deepEqual([g.values.gliders[1].surface_temperature_c, g.values.gliders[0].levels[4]], [null, {depth_m: 200, temperature_c: null, salinity_psu: null}]);
  assert.deepEqual(g.values.gliders[0].levels[3], {depth_m: 100, temperature_c: 17.846, salinity_psu: 33.564});
  assert.ok(!/latitude|longitude/.test(JSON.stringify(g)), 'no coordinate in the layer');
  // Every glider past 24 h, a future-dated profile, or a region with no glider (status missing): unknown, values withheld.
  const late = gl(data, {}, NOW + 26 * 3_600_000);
  assert.deepEqual([late.state, late.values], ['unknown', null]);
  assert.deepEqual(gl({...data, gliders: [glider('ahead', iso(-2))]}).values, null);
  const none = gl({...data, sample_at: null, gliders: [], skipped: [{dataset: 'sp055', reason: 'no profile with readings inside the region'}]},
    {status: 'missing'});
  assert.deepEqual([none.state, none.values], ['unknown', null]);
  assert.match(none.why, /failed/);
  const absent = byId(intake.intakeLayers(feed(), NOW)).gliders;
  assert.deepEqual([absent.feed, absent.batch, absent.state, absent.values], ['D0018', 4, 'unknown', null]);
  assert.match(absent.why, /no IOOS glider/);
});

test('Fish Brain intake: HRRR wind (daily job "hrrr-wind", collector fixture) gives each point\'s step now and the next 12 h top; run out or old is unknown', () => {
  // The Morro Bay source test_collect_hrrr_wind.py makes from real NOMADS subsets of the 2026-12-09 18Z run (steps 0 and 3).
  const data = read('./fixtures/advisor/hrrr-wind-morro.json');
  const hrrr = (d, at, opts) => { const f = feed(); f.sources['hrrr-wind'] = src('hrrr-wind', d, {max: 48, read: '2026-12-09T20:30:00Z', ...opts})[1];
    return byId(intake.intakeLayers(f, Date.parse(at)))['hrrr-wind']; };
  const h = hrrr(data, '2026-12-09T20:30:00Z');
  assert.deepEqual([h.feed, h.batch, h.state, h.valid_at, h.age_hours, h.max_age_hours, h.geometry],
    ['D0090', 3, 'current', '2026-12-09T18:00:00.000Z', 2.5, 48, '15 forecast points (region), nearest 3 km cell']);
  assert.deepEqual(h.variables.map(v => [v.name, v.units]), [['wind_kn', 'kn'], ['gust_kn', 'kn'], ['wind_from_deg', 'degrees from, true']]);
  assert.match(h.licence, /NOAA/);
  // 20:30Z: the 18Z step (2.5 h back) is in effect, never the 21Z one; the next 12 h top is the 21Z step.
  assert.deepEqual([h.values.points_with_data, h.values.stale_points, h.values.land_points, h.values.forecast_end], [15, [], [], '2026-12-09T21:00:00Z']);
  assert.deepEqual(h.values.points[0], {name: 'Point Estero', time: '2026-12-09T18:00:00.000Z', wind_kn: 19.8, gust_kn: 22.8, wind_from_deg: 69,
    next_12h_max_wind_kn: 7.7, next_12h_max_gust_kn: 10.9, cell: 'sea', cell_km: 1.42});
  assert.ok(!/latitude|longitude/.test(JSON.stringify(h)), 'no coordinate in the layer');
  // The cell each point read: a point left on a land cell is listed in land_points; an older feed without the cell keeps null.
  const onLand = hrrr({...data, points: data.points.map((p, i) => i ? p : {...p, cell: 'land', distance_km: 0.3})}, '2026-12-09T20:30:00Z');
  assert.deepEqual([onLand.state, onLand.values.land_points, onLand.values.points[0].cell, onLand.values.points[0].cell_km], ['current', ['Point Estero'], 'land', 0.3]);
  const noCell = hrrr({...data, points: data.points.map(({cell, distance_km, ...p}) => p)}, '2026-12-09T20:30:00Z');
  assert.deepEqual([noCell.values.points[0].cell, noCell.values.points[0].cell_km, noCell.values.land_points], [null, null, []]);
  // 21:30Z: the 21Z step; nothing ahead, so the 12 h top is null (not 0).
  const later = hrrr(data, '2026-12-09T21:30:00Z').values.points[0];
  assert.deepEqual([later.time, later.wind_kn, later.next_12h_max_wind_kn], ['2026-12-09T21:00:00.000Z', 7.7, null]);
  // The run's last step over 3 h back, a run over 48 h old or in the future, a failed read: unknown, values withheld.
  const ranOut = hrrr(data, '2026-12-10T00:30:00Z');
  assert.deepEqual([ranOut.state, ranOut.values, ranOut.why], ['unknown', null, 'no forecast step covers now at any point (steps at most 3 h back)']);
  assert.equal(hrrr({...data, points: data.points.map(p => ({...p, hours: [{...p.hours[0], time: '2026-12-11T18:00:00Z'}]}))}, '2026-12-11T19:00:00Z').why, 'older than 48 h (49 h)');
  assert.equal(hrrr(data, '2026-12-09T17:00:00Z').why, 'dated in the future');
  assert.equal(hrrr(data, '2026-12-09T20:30:00Z', {status: 'failed'}).state, 'unknown');
  // A point whose wind is missing at the step now is listed, never read as calm.
  const gap = hrrr({...data, points: data.points.map((p, i) => i ? p : {...p, hours: p.hours.map((x, j) => j ? x : {...x, wind_kn: null, wind_from_deg: null})})}, '2026-12-09T20:30:00Z');
  assert.deepEqual([gap.state, gap.values.points_with_data, gap.values.stale_points], ['current', 14, ['Point Estero']]);
  // A feed without the job (an older daily feed): one unknown placeholder.
  const none = byId(intake.intakeLayers(feed(), NOW))['hrrr-wind'];
  assert.deepEqual([none.feed, none.batch, none.state, none.values], ['D0090', 3, 'unknown', null]);
  assert.match(none.why, /no HRRR wind/);
});

test('Fish Brain intake: CeNCOOS moorings (daily jobs "mooring-del-mar", "mooring-bml") give each depth\'s readings inside the limit; older ones are withheld', () => {
  // The sources as parsers.mooring writes them (rows erddap.cencoos.org served on 2026-12-10, shifted to this test's clock).
  const reading = (f, v, t, qc) => ({[f]: v, [`${f}_time`]: t, [`${f}_qc`]: qc});
  const delMar = {dataset: 'del-mar-mooring-1', sample_at: iso(20), future_rows_left_out: 0, license: 'CeNCOOS licence',
    units: {temperature_c: 'degree_Celsius', salinity_psu: '1e-3'},
    depths: [{depth_m: 0, ...reading('temperature_c', 22.17, iso(20), 'not evaluated'), ...reading('salinity_psu', 34.21, iso(20), 'not evaluated')},
      {depth_m: 90, ...reading('temperature_c', 20.54, iso(20), 'not evaluated'), ...reading('salinity_psu', null, null, null)}]};
  const bml = {dataset: 'bodega-bay-bml_wts', sample_at: iso(0.5), license: 'CeNCOOS licence',
    units: {temperature_c: 'degree_Celsius', salinity_psu: '1e-3', chlorophyll_ug_l: 'microg.L-1'},
    depths: [{depth_m: 0, ...reading('temperature_c', 16.7286, iso(0.5), 'pass'), ...reading('salinity_psu', 33.4948, iso(13), 'pass'),
      ...reading('chlorophyll_ug_l', 0, iso(0.6), 'pass')}]};
  const layerOf = (id, d, max, opts = {}, at = NOW) => { const f = feed(); f.sources[id] = src(id, d, {max, ...opts})[1];
    return byId(intake.intakeLayers(f, at))[id]; };
  const dm = layerOf('mooring-del-mar', delMar, 120);
  assert.deepEqual([dm.feed, dm.batch, dm.state, dm.valid_at, dm.age_hours, dm.max_age_hours, dm.licence, dm.geometry],
    ['D0026', 4, 'current', iso(20), 20, 120, 'CeNCOOS licence', 'mooring del-mar-mooring-1 (2 depths)']);
  assert.deepEqual(dm.variables, [{name: 'temperature_c', units: 'degree_Celsius'}, {name: 'salinity_psu', units: '1e-3'}]);
  assert.deepEqual(dm.values.depths, [
    {depth_m: 0, temperature_c: 22.17, temperature_c_qc: 'not evaluated', temperature_c_age_hours: 20, salinity_psu: 34.21, salinity_psu_qc: 'not evaluated', salinity_psu_age_hours: 20},
    {depth_m: 90, temperature_c: 20.54, temperature_c_qc: 'not evaluated', temperature_c_age_hours: 20, salinity_psu: null, salinity_psu_qc: null, salinity_psu_age_hours: null}]);
  // BML: salinity 13 h old is past the 12 h limit -> null and listed; a measured 0 chlorophyll stays 0.
  const b = layerOf('mooring-bml', bml, 12);
  assert.deepEqual([b.feed, b.state, b.valid_at, b.values.depths_with_data, b.values.stale_readings], ['D0147', 'current', iso(0.5), 1, ['salinity_psu@0m']]);
  assert.deepEqual([b.values.depths[0].temperature_c, b.values.depths[0].salinity_psu, b.values.depths[0].chlorophyll_ug_l], [16.7286, null, 0]);
  assert.ok(!/latitude|longitude/.test(JSON.stringify([dm, b])));
  // Every reading past the limit or in the future, a stale or failed read: unknown, values withheld.
  const late = layerOf('mooring-del-mar', delMar, 120, {}, NOW + 101 * 3_600_000);
  assert.deepEqual([late.state, late.values], ['unknown', null]);
  const ahead = layerOf('mooring-bml', {...bml, depths: [{depth_m: 0, ...reading('temperature_c', 16.7, iso(-2), 'pass')}]}, 12);
  assert.deepEqual([ahead.state, ahead.values], ['unknown', null]);
  assert.equal(layerOf('mooring-bml', bml, 12, {status: 'stale'}).state, 'unknown');
  // A region without the mooring: one unknown placeholder each, with its registry id.
  const L = byId(intake.intakeLayers(feed(), NOW));
  assert.deepEqual(['mooring-del-mar', 'mooring-bml'].map(id => [L[id].feed, L[id].batch, L[id].state, L[id].values]),
    [['D0026', 4, 'unknown', null], ['D0147', 4, 'unknown', null]]);
  assert.match(L['mooring-del-mar'].why, /southern-california and san-diego only/);
});

test('Fish Brain intake: the published CDIP MOP nearshore feed gives each site\'s model hour now; stale or errored sites are withheld', async () => {
  // The live loop's nearshore.json (cdip_nearshore.collect): per site availability, issue time and native 3-hourly hours.
  const hrs = (from, to, ft) => Array.from({length: (to - from) / 3 + 1}, (_, i) => ({at: iso(-(from + 3 * i)), waveFt: ft + i, periodS: 14, directionDeg: null,
    qualityFlag: 1, secondaryFlag: 0}));
  const site = (id, issuedAgo, hours, availability = 'available') => ({id, name: id === 'SL097' ? 'Pismo Beach Pier' : id, areaId: 'south', lat: 35.1, lon: -120.6,
    sourceId: `cdip-${id}`, issuedAt: iso(issuedAgo), fetchedAt: iso(0.3), hours, kind: 'forecast', availability, freshness: 'current'});
  const published = (sites, extra = {}) => ({schema_version: 1, region_id: 'morro-bay', generated_at: iso(0.5), completed_at: iso(0.4), source_id: 'cdip-mop',
    nearshore: sites, sources: [], ...extra});
  const mop = (sites, extra, at = NOW) => byId(intake.intakeLayers(feed(), at, null, {'nearshore-model': intake.nearshoreSource(published(sites, extra), 'morro-bay')}))['nearshore-model'];
  const two = [site('SL097', 6, hrs(-2, 70, 2)), site('SL300', 50, hrs(-2, 70, 5)), site('SL165', 6, [], 'error')];
  const m = mop(two);
  assert.deepEqual([m.feed, m.batch, m.state, m.geometry, m.issued_at, m.valid_at, m.age_hours, m.lag_hours, m.max_age_hours],
    ['D0077', 2, 'current', 'MOP sites SL097, SL300, SL165', iso(0.4), iso(6), 6, 5.6, 48]);
  assert.deepEqual(m.variables.map(v => [v.name, v.units]), [['wave_ft', 'ft'], ['period_s', 's'], ['direction_deg', 'degrees from, true']]);
  // The hour in effect now is the newest at or before now (2 h back, 2 ft), never the next one; SL300 (issued 50 h ago)
  // and SL165 (errored) are listed, not shown.
  assert.deepEqual(m.values, {sites_with_data: 1, stale_sites: ['SL300', 'SL165'],
    sites: [{id: 'SL097', name: 'Pismo Beach Pier', issued_at: iso(6), time: iso(2), wave_ft: 2, period_s: 14, direction_deg: null}]});
  assert.deepEqual(m.unknown, undefined);
  // Hours that ran out (newest over 3 h back) or all in the future, a future issue, an old issue: unknown, values withheld.
  const ranOut = mop([site('SL097', 6, hrs(-30, -4, 2))]);
  assert.deepEqual([ranOut.state, ranOut.values, ranOut.why], ['unknown', null, 'no MOP site has a current model hour']);
  assert.equal(mop([site('SL097', 6, hrs(1, 7, 2))]).state, 'unknown');
  assert.equal(mop([site('SL097', -1, hrs(-2, 7, 2))]).why, 'dated in the future');
  assert.equal(mop([two[1]]).why, 'older than 48 h (50 h)');
  assert.equal(mop([]).state, 'unknown');
  // cdip_nearshore nulls height, period and direction of a bad-quality sample yet keeps the site when another hour is
  // good: an all-null hour now is no data. Alone the layer is unknown; beside a site with values it is listed stale.
  const blank = id => site(id, 6, hrs(-2, 70, 2).map((h, i) => i === 0 ? {...h, waveFt: null, periodS: null, directionDeg: null} : h));
  const empty = mop([blank('SL097')]);
  assert.deepEqual([empty.state, empty.values, empty.why], ['unknown', null, 'no MOP site has a current model hour']);
  const mixed = mop([blank('SL097'), site('SL300', 6, hrs(-2, 70, 5))]);
  assert.deepEqual([mixed.state, mixed.values.sites_with_data, mixed.values.sites.map(s => s.id), mixed.values.stale_sites], ['current', 1, ['SL300'], ['SL097']]);
  // One value is enough: a period-only hour stays, the others shown as null.
  const periodOnly = mop([site('SL097', 6, hrs(-2, 70, 2).map((h, i) => i === 0 ? {...h, waveFt: null} : h))]);
  assert.deepEqual([periodOnly.state, periodOnly.values.sites[0].wave_ft, periodOnly.values.sites[0].period_s], ['current', null, 14]);
  // Another region's, another schema's or a malformed feed is no source; a daily-feed key of that name is never read.
  assert.equal(intake.nearshoreSource(published(two, {region_id: 'southern-california'}), 'morro-bay'), undefined);
  assert.equal(intake.nearshoreSource(published(two, {schema_version: 2}), 'morro-bay'), undefined);
  assert.equal(intake.nearshoreSource(published(two, {nearshore: {}}), 'morro-bay'), undefined);
  const smuggled = feed(); smuggled.sources['nearshore-model'] = intake.nearshoreSource(published(two), 'morro-bay');
  const none = byId(intake.intakeLayers(smuggled, NOW))['nearshore-model'];
  assert.deepEqual([none.feed, none.state, none.values], ['D0077', 'unknown', null]);
  assert.match(none.why, /no readable published CDIP MOP nearshore feed/);
  // With no daily feed the nearshore layer still stands on its own feed; the daily layers say why they are missing.
  const alone = byId(intake.intakeLayers(null, NOW, null, {'nearshore-model': intake.nearshoreSource(published(two), 'morro-bay')}));
  assert.equal(alone['nearshore-model'].state, 'current');
  assert.equal(alone.tides.why, 'no readable daily feed');
  // Through the door: Morro Bay reads nearshore.json beside its intelligence feed; a draft (broader feed) reads none.
  const nearshoreUrl = MORRO.intelligence_feed.replace(/intelligence\.json$/, 'nearshore.json');
  const asked = [];
  const serve = async url => { asked.push(url); return url === MORRO.daily_feed ? feed() : url === nearshoreUrl ? published(two) : Promise.reject(Error('no feed')); };
  const d = byId((await door.fishBrainDoor('morro-bay', {feeds: serve, now: () => NOW, nearshore: true})).intake.layers)['nearshore-model'];
  assert.deepEqual([d.state, d.values.sites_with_data], ['current', 1]);
  assert.ok(asked.includes(nearshoreUrl));
  // Without deps.nearshore (the card) the door makes no extra read.
  asked.length = 0;
  await door.fishBrainDoor('morro-bay', {feeds: serve, now: () => NOW});
  assert.ok(!asked.includes(nearshoreUrl));
  asked.length = 0;
  const sd = byId((await asDraft(door, () => door.fishBrainDoor('san-diego', {feeds: serve, now: () => NOW, nearshore: true}))).intake.layers)['nearshore-model'];
  assert.equal(sd.state, 'unknown');
  assert.ok(!asked.some(u => u.endsWith('/nearshore.json')));
});

test('Fish Brain intake: the published WCOFS surface forecast gives the model frame now over the region; stale, failed or mismatched tiles are unknown', async () => {
  // habitat_dynamics.py's habitat-dynamics.json layer wcofs-surface-forecast (3-hourly frames, epoch seconds) and its tiles.
  const FIELDS = ['latitude', 'longitude', 'temperature_c', 'u_mps', 'v_mps', 'temperature_gradient_c_per_km'];
  const at = hoursAgo => (NOW - hoursAgo * 3_600_000) / 1000;
  const times = [5, 2, -1, -4].map(at);
  const ref = (n, extra = {}) => ({path: `habitat-tiles/wcofs-surface-forecast--244-${n}-${String(n).repeat(16).slice(0, 16)}.json`, bounds: [-122, 35, -121.5, 35.5],
    sha256: 'a'.repeat(64), bytes: 100, ...extra});
  const manifest = ({issued = 17, status = 'ok', region = 'morro-bay', tiles = [ref(1), ref(2)], frames = times} = {}) => ({schema_version: 1, region_id: region,
    generated_at: iso(0.5), sources: {'wcofs-surface-forecast': {data_retrieved_at: iso(16.5)}},
    layers: {'wcofs-surface-forecast': {id: 'wcofs-surface-forecast', kind: 'forecast', status, issued_at: iso(issued), fields: FIELDS, max_age_hours: 36,
      license: 'Public NOAA model data; retain attribution', valid_through: at(-4), frames: frames.map(time => ({time, valid_cells: 2, total_cells: 3})), tiles}}});
  // Tile 1: at the frame now one ocean cell and one with nothing; tile 2: a cell with temperature and u but no v.
  const tile = (n, cells, extra = {}) => ({schema_version: 1, region_id: 'morro-bay', layer_id: 'wcofs-surface-forecast', fields: FIELDS, bounds: [-122, 35, -121.5, 35.5],
    frames: times.map((time, i) => ({time, cells: i === 1 ? cells : [[35.1, -121, 30 + i, 9, 9, 9]], valid_cells: cells.length})), ...extra});
  const tiles = () => [tile(1, [[35.1, -121, 14, 0.1, 0.2, 0.05], [35.1, -120.96, null, null, null, null]]), tile(2, [[35.2, -121, 16, 0.3, null, 0.12]])];
  const ocean = (m = manifest(), t = tiles(), now = NOW) => byId(intake.intakeLayers(feed(), now, null, {'ocean-model': intake.oceanModelSource(m, t, 'morro-bay')}))['ocean-model'];
  const o = ocean();
  assert.deepEqual([o.feed, o.batch, o.state, o.geometry, o.issued_at, o.valid_at, o.age_hours, o.lag_hours, o.max_age_hours, o.licence],
    ['D0036', 2, 'current', 'grid 4 km (region box), surface 0 m', iso(16.5), iso(17), 17, 0.5, 36, 'Public NOAA model data; retain attribution']);
  assert.deepEqual(o.variables.map(v => [v.name, v.units]), [['temperature_c', 'degC'], ['u_mps', 'm/s'], ['v_mps', 'm/s'], ['temperature_gradient_c_per_km', 'degC/km']]);
  // The frame in effect now is 2 h back (never the next one, 1 h ahead); currents only where both components exist.
  assert.deepEqual(o.values, {frame_time: iso(2), cells_with_data: 2, cells: 3, mean_temperature_c: 15, min_temperature_c: 14, max_temperature_c: 16,
    mean_u_m_s: 0.1, mean_v_m_s: 0.2, mean_speed_m_s: 0.224, max_gradient_c_per_km: 0.12, forecast_end: iso(-4)});
  assert.ok(!/latitude|longitude/.test(JSON.stringify(o)), 'no coordinate in the layer');
  // Old cycle, a cycle in the future, no frame covering now, a frame now with no value: unknown, values withheld.
  assert.equal(ocean(manifest({issued: 37})).why, 'older than 36 h (37 h)');
  assert.equal(ocean(manifest({issued: -1})).why, 'dated in the future');
  // 9 h on, the cycle is still inside 36 h but the last frame (4 h ahead of NOW) is 5 h back: the forecast has run out.
  const late = ocean(manifest(), tiles(), NOW + 9 * 3_600_000);
  assert.deepEqual([late.state, late.values, late.why], ['unknown', null, 'no model frame covers now (3-hourly frames, at most 3 h back)']);
  const gap = byId(intake.intakeLayers(feed(), NOW, null, {'ocean-model': intake.oceanModelSource(manifest({frames: [at(4), at(-1)]}),
    tiles().map(t => ({...t, frames: [at(4), at(-1)].map(time => ({time, cells: [[35.1, -121, 14, 0.1, 0.2, 0.05]]}))})), 'morro-bay')}))['ocean-model'];
  assert.deepEqual([gap.state, gap.values, gap.why], ['unknown', null, 'no model frame covers now (3-hourly frames, at most 3 h back)']);
  const blank = ocean(manifest(), [tile(1, [[35.1, -121, null, null, null, null]]), tile(2, [])]);
  assert.deepEqual([blank.state, blank.why], ['unknown', 'the model frame now has no ocean cell with a value']);
  // A layer that is not ok, a missing tile, another region's or layer's tile, other fields, or an unlisted frame time: failed.
  assert.match(ocean(manifest({status: 'failed'})).why, /failed: the published layer's status is failed/);
  for (const bad of [[tiles()[0], null], [tiles()[0]], [tiles()[0], {...tiles()[1], region_id: 'big-sur-coast'}], [tiles()[0], {...tiles()[1], layer_id: 'sst-analysis'}],
    [tiles()[0], {...tiles()[1], fields: FIELDS.slice(0, 5)}], [tiles()[0], {...tiles()[1], frames: [{time: at(1), cells: []}]}]]) {
    const x = ocean(manifest(), bad);
    assert.deepEqual([x.state, x.values], ['unknown', null]);
    assert.match(x.why, /failed: (a WCOFS tile is missing or does not match the manifest|the published layer lists no readable tiles)/);
  }
  // Another region's manifest or no forecast layer is no source; a daily-feed key of that name is never read.
  assert.equal(intake.oceanModelSource(manifest({region: 'big-sur-coast'}), tiles(), 'morro-bay'), undefined);
  assert.equal(intake.oceanModelSource({...manifest(), layers: {}}, tiles(), 'morro-bay'), undefined);
  const smuggled = feed(); smuggled.sources['ocean-model'] = intake.oceanModelSource(manifest(), tiles(), 'morro-bay');
  assert.match(byId(intake.intakeLayers(smuggled, NOW))['ocean-model'].why, /no readable published WCOFS surface forecast/);
  // Through the door: Morro Bay reads habitat-dynamics.json and its tiles beside the intelligence feed; a tile path outside
  // habitat-tiles/ is never read; without deps.ocean (the card) or for a draft no extra read is made.
  const folder = MORRO.intelligence_feed.replace(/intelligence\.json$/, '');
  const asked = [];
  const serve = m => async url => { asked.push(url); return url === MORRO.daily_feed ? feed() : url === `${folder}habitat-dynamics.json` ? m
    : url === folder + ref(1).path ? tiles()[0] : url === folder + ref(2).path ? tiles()[1] : Promise.reject(Error('no feed')); };
  const d = byId((await door.fishBrainDoor('morro-bay', {feeds: serve(manifest()), now: () => NOW, ocean: true})).intake.layers)['ocean-model'];
  assert.deepEqual([d.state, d.values.mean_temperature_c], ['current', 15]);
  assert.ok(asked.includes(folder + ref(2).path));
  asked.length = 0;
  const odd = byId((await door.fishBrainDoor('morro-bay', {feeds: serve(manifest({tiles: [ref(1), ref(2, {path: 'habitat-tiles/../intelligence.json'})]})), now: () => NOW, ocean: true})).intake.layers)['ocean-model'];
  assert.match(odd.why, /a WCOFS tile is missing/);
  assert.ok(!asked.some(u => u.includes('..')));
  asked.length = 0;
  await door.fishBrainDoor('morro-bay', {feeds: serve(manifest()), now: () => NOW});
  assert.ok(!asked.some(u => /habitat/.test(u)));
  await asDraft(door, () => door.fishBrainDoor('san-diego', {feeds: serve(manifest()), now: () => NOW, ocean: true}));
  assert.ok(!asked.some(u => /habitat/.test(u)));
});

test('Fish Brain intake: the door carries its own feed\'s layers; a draft takes none from the broader feed', async () => {
  const serve = daily => async url => url === MORRO.daily_feed || url === SOCAL.daily_feed ? daily(url) : Promise.reject(Error('no feed'));
  const morro = await door.fishBrainDoor('morro-bay', {feeds: serve(() => feed()), now: () => NOW});
  assert.equal(morro.intake.version, intake.FISH_BRAIN_INTAKE_VERSION);
  assert.deepEqual(morro.intake.layers.filter(l => l.state === 'current').map(l => l.id), ['buoy-46215', 'buoy-46215-swell', 'currents', 'tides']);
  const sd = await asDraft(door, () => door.fishBrainDoor('san-diego', {feeds: serve(() => ({...feed(), region_id: 'southern-california'})), now: () => NOW}));
  assert.ok(sd.intake.layers.length && sd.intake.layers.every(l => l.state === 'unknown' && l.values === null && /broader/.test(l.why)));
});
