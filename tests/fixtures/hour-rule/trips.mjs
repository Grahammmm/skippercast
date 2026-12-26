// Made-up trips on a made-up feed for the Morro Bay region, shared by tests/test_trip_call.mjs and record-assessments.mjs.
import {readFileSync} from 'node:fs';
import {windowInstants} from '../../../server/alert-policy.ts';

export const region = JSON.parse(readFileSync(new URL('../../../regions/morro-bay/region.json', import.meta.url)));
export const DAY = '2026-11-12', NOW = Date.parse('2026-11-11T20:00:00Z');
export const trip = {point: 'avila', date: DAY, species: 'rockfish', start_hour: 6, end_hour: 13, wind_limit: 12, gust_limit: 18, sea_limit: 6};
export const rules = {valid_from: '2026-01-01', valid_through: '2027-12-31', species: {rockfish: {source_ids: [], windows: [{start: '2026-01-01', end: '2027-12-31'}]}}};
export const WIND = ['gfs_global', 'ecmwf_ifs025'], WAVE = ['ncep_gfswave016', 'ecmwf_wam'];
// Low at 6 am and high at 2 pm: a flood all through the trip. EBB is the other way round.
const tides = first => ({sources: {tides: {status: 'ok', data: {predictions: ['2026-11-11T22:00-08:00', '2026-11-12T06:00-08:00', '2026-11-12T14:00-08:00', '2026-11-12T22:00-08:00']
  .map((time, i) => ({time, type: (i % 2 === 0) === (first === 'H') ? 'H' : 'L', height_ft: 3}))}}}});
export const FLOOD = tides('H'), EBB = tides('L');

const CALM = {wind_speed_10m: 4, wind_gusts_10m: 6, wind_direction_10m: 90, visibility: 10000, weather_code: 0, wave_height: 2, wave_period: 10, wind_wave_height: .5, swell_wave_height: 1, swell_wave_period: 8};
const UNITS = {time: 'unixtime', wind_speed_10m: 'kn', wind_gusts_10m: 'kn', wind_direction_10m: '°', visibility: 'm', weather_code: 'wmo code', wave_height: 'ft', wave_period: 's', wind_wave_height: 'ft', swell_wave_height: 'ft', swell_wave_period: 's'};
/** `set`: [models, key, local hour (or 'all'), value] rows laid over a calm day. */
export function feed(set = [], {day = DAY, nowMs = NOW, completed = nowMs} = {}) {
  const time = windowInstants(day, region.timezone, 0, 23), models = {}, sources = {};
  for (const id of [...WIND, ...WAVE]) {
    const hourly = {time, ...Object.fromEntries(Object.entries(CALM).map(([k, v]) => [k, time.map(() => k === 'visibility' && id === 'ecmwf_ifs025' ? null : v)]))};
    for (const [ids, key, hour, value] of set) if ([ids].flat().includes(id)) for (const t of hour === 'all' ? time : windowInstants(day, region.timezone, hour, hour)) hourly[key][time.indexOf(t)] = value;
    models[id] = {meta: {last_run_initialisation_time: nowMs / 1000, data_end_time: time.at(-1)}, data: region.forecast_points.map(() => ({hourly_units: UNITS, hourly}))};
    sources['model-' + id] = {status: 'ok'};
  }
  return {region_id: region.id, completed_at: new Date(completed).toISOString(), forecast: {requested_points: region.forecast_points.map(p => [p.id, p.latitude, p.longitude]), models}, sources};
}

const planned = {...trip, plan: JSON.stringify({window: {depart: '05:30', return_by: '15:00'}})};
const over = [WIND, 'wind_speed_10m', 9, 16], gap = [WAVE, 'wave_height', 8, null];
/** name: [trip, feed, advisories, rules, daily] */
export const CASES = {
  calm: [trip, feed()],
  near: [trip, feed([[WIND, 'wind_speed_10m', 11, 10]])],
  over: [trip, feed([over])],
  'an hour neither model has': [trip, feed([gap])],
  'an hour neither model has, another over': [trip, feed([gap, over])],
  'an advisory': [trip, feed(), [{}]],
  'advisories not read': [trip, feed(), null],
  'an old feed': [trip, feed([], {completed: NOW - 4 * 3600000})],
  'another region': [trip, {...feed(), region_id: 'x'}],
  'other forecast points': [trip, {...feed(), forecast: {...feed().forecast, requested_points: []}}],
  fog: [trip, feed([['gfs_global', 'visibility', 9, 800]])],
  'over on the way out': [planned, feed([[WIND, 'wind_gusts_10m', 5, 25]])],
  'chop over the limit of a boat': [{...trip, boat_sea: 1, boat_name: 'Test boat'}, feed([['ncep_gfswave016', 'wind_wave_height', 10, 1.5]])],
  'long swell': [trip, feed([[WAVE, 'wave_height', 9, 4], [WAVE, 'wave_period', 9, 17]])],
  'a rough entrance': [{...trip, point: 'central', sea_limit: 10}, feed([['ncep_gfswave016', 'wave_height', 'all', 7]]), [], rules, EBB],
  'a closed season': [trip, feed(), [], {...rules, species: {rockfish: {source_ids: [], windows: []}}}],
};
export const assess = (policy, [t, intelligence, advisories = [], r = rules, daily = FLOOD], ...rest) => policy.assessTrip(t, region, intelligence, r, advisories, NOW, daily, ...rest);
