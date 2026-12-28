import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readdirSync, readFileSync} from 'node:fs';
import {useBucket} from '../server/feeds.ts';
import {windowInstants} from '../server/alert-policy.ts';

const HOUR = 3600_000, MINUTE = 60_000, NOW = Date.parse('2026-12-26T20:00:00Z');
const iso = t => new Date(t).toISOString();
const region = {
  id: 'fixture', timezone: 'America/Los_Angeles', forecast_points: [{id: 'p', name: 'Fixture Point', latitude: 1, longitude: 2}],
  marine_zones: {coastal: 'TEST', offshore: 'TEST2'}, harbor: {information_url: 'https://fixture.invalid/harbor'},
  intelligence_feed: '/feeds/forecasts/fixture/intelligence.json', daily_feed: '/feeds/data/fixture/daily.json',
};
globalThis.REGIONS = {[region.id]: region};
globalThis.DEPLOYMENT = {allowed_origins: []};
const {checkTrip} = await import('../server/trips.ts');
const {storedZones, tripZones} = await import('../server/trip-zones.ts');
const trip = {id: 'trip', owner: 'owner', region: region.id, point: 'p', date: '2026-12-27', species: 'rockfish',
  start_hour: 7, end_hour: 11, wind_limit: 15, gust_limit: 20, sea_limit: 6, created_at: iso(NOW - HOUR), updated_at: null};
const time = windowInstants(trip.date, region.timezone, trip.start_hour, trip.end_hour);
const hourly_units = {time: 'unixtime', wind_speed_10m: 'kn', wind_gusts_10m: 'kn', visibility: 'm',
  weather_code: 'wmo code', wave_height: 'ft', wave_period: 's', wind_wave_height: 'ft'};
const samples = {wind_speed_10m: 4, wind_gusts_10m: 6, visibility: 10000, weather_code: 0,
  wave_height: 2, wave_period: 10, wind_wave_height: 0.5};
const hourly = {time, ...Object.fromEntries(Object.entries(samples).map(([k, value]) => [k, time.map(() => value)]))};
const names = ['gfs_global', 'ecmwf_ifs025', 'ncep_gfswave016', 'ecmwf_wam'];
const intel = {region_id: region.id, completed_at: iso(NOW), forecast: {requested_points: [['p', 1, 2]],
  models: Object.fromEntries(names.map(name => [name, {meta: {last_run_initialisation_time: (NOW - HOUR) / 1000, data_end_time: time.at(-1)},
    data: [{hourly, hourly_units}]}]))}, sources: Object.fromEntries(names.map(name => ['model-' + name, {status: 'ok'}]))};
const daily = {regulations: {valid_from: '2026-01-01', valid_through: '2027-01-01',
  species: {rockfish: {source_ids: [], windows: [{start: '2026-01-01', end: '2027-01-01'}]}}}};
const clear = {type: 'FeatureCollection', features: [], updated: '2026-12-20T00:00:00Z'};
const notice = (onset, ends) => ({type: 'Feature', geometry: null, properties: {event: 'Gale Warning', onset: iso(onset), ends: iso(ends)}});
const expired = notice(NOW - 5 * HOUR, NOW - HOUR);
const completeGale = {...clear, features: [notice(NOW, NOW + 32 * HOUR)]};
const firstPage = {...clear, features: [expired], pagination: {next: 'https://api.weather.gov/alerts/active?zone=TEST&page=2'}};

function database(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const dir = new URL('../drizzle/', import.meta.url);
  for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  sql.exec("INSERT INTO users(id,created_at) VALUES('owner','x')");
  const row = {...trip, enabled: 1};
  sql.prepare(`INSERT INTO trips(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  const DB = {prepare(query) {
    const stmt = sql.prepare(query); let args = [];
    return {bind(...a) { args = a; return this; }, async first() { return stmt.get(...args) ?? null; },
      async all() { return {results: stmt.all(...args)}; }, async run() { return {meta: {changes: stmt.run(...args).changes}}; },
      async any() { return /^\s*SELECT/i.test(query) ? this.all() : this.run(); }};
  }};
  DB.batch = async list => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.any()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  return {sql, env: {DB}};
}

// Real intake and real checkTrip, not a supplied advisory-input map. SQLite and every upstream response are private fixtures.
test('a partial bulletin retracts one saved all-clear; a complete gale is heard and a quiet recovery is possible', async t => {
  const {sql, env} = database(t), calls = [], signals = [];
  let clock = NOW, bulletin = clear;
  t.mock.method(Date, 'now', () => clock);
  const originalError = console.error;
  t.mock.method(console, 'error', (label, detail) => {
    if(detail === undefined && String(label).includes('ExperimentalWarning: SQLite')) originalError(label);
    else signals.push([label, detail]);
  });
  const originalCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {configurable: true, value: undefined});
  t.after(() => { if(originalCaches) Object.defineProperty(globalThis, 'caches', originalCaches); else delete globalThis.caches; });
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    const next = url === firstPage.pagination.next, coastal = url === 'https://api.weather.gov/alerts/active?zone=TEST';
    assert.ok(next || coastal || url === 'https://api.weather.gov/alerts/active?zone=TEST2', `unexpected fetch ${url}`);
    return Response.json(next ? completeGale : coastal ? bulletin : clear,
      {headers: {'Content-Type': 'application/geo+json', Date: new Date(clock).toUTCString()}});
  });
  useBucket({FEEDS: {async get(key) {
    const body = key === 'forecasts/fixture/intelligence.json' ? intel : key === 'data/fixture/daily.json' ? daily : undefined;
    return body ? {json: async () => body} : null;
  }}});
  t.after(() => useBucket(null));
  const saved = () => sql.prepare('SELECT last_assessment FROM trips').get().last_assessment;
  const state = () => JSON.parse(saved());
  const check = async (minutes, next) => {
    clock = NOW + minutes * MINUTE; bulletin = next;
    return checkTrip(env, {...trip, last_assessment: saved()}, clock, new Map());
  };

  assert.deepEqual(await check(0, clear), {created: true, outcome: 'in_app'});
  assert.equal(state().status, 'within limits');
  assert.equal(state().checked_at, iso(NOW));
  assert.deepEqual(state().issues, []);
  assert.deepEqual(signals, []);
  assert.deepEqual(await check(1, firstPage), {created: true, outcome: 'in_app'});
  assert.equal(state().status, 'unverified');
  assert.deepEqual(state().issues, ['Marine advisories unavailable']);
  assert.equal(state().checked_at, iso(NOW + MINUTE));
  assert.deepEqual(await check(2, firstPage), {created: false, outcome: 'unchanged'});
  // The trip page reads what the checks kept: no older full reading stands in for the half there either, and what the half lists is on it.
  const kept = async (later = 0) => { const z = await storedZones(env, region, region.forecast_points[0], 'boat', clock + later); return [z.unread, z.readAt, z.alerts.map(a => a.event)]; };
  assert.deepEqual(await kept(), [true, null, ['Gale Warning']]);
  // Another half without the gale doesn't take it back, and one that comes late neither.
  const quietHalf = {...firstPage, features: []}; bulletin = quietHalf; await tripZones(env, region, region.forecast_points[0], 'boat', clock + 1, new Map()); assert.deepEqual(await kept(1), [true, null, ['Gale Warning']]);
  await tripZones(env, region, region.forecast_points[0], 'boat', clock - MINUTE / 2, new Map()); assert.deepEqual(await kept(1), [true, null, ['Gale Warning']]); bulletin = firstPage; calls.length -= 2; signals.length = 2;
  // Nor does it after a read that failed for any other reason.
  const read = globalThis.fetch; t.mock.method(globalThis, 'fetch', async () => new Response('', {status: 503}));
  const failed = await tripZones(env, region, region.forecast_points[0], 'boat', clock, new Map()); assert.deepEqual([failed.unread, failed.alerts.map(a => a.event)], [true, ['Gale Warning']]);
  t.mock.method(globalThis, 'fetch', read); signals.pop();
  assert.equal(signals.length, 2);
  assert.ok(signals.every(([label, detail]) => label === 'Regional feed unavailable' && /Incomplete NWS/.test(detail.reason)));
  assert.deepEqual(await check(3, completeGale), {created: true, outcome: 'in_app'});
  assert.deepEqual(state().issues, ['Applicable marine advisory']);
  assert.deepEqual(await check(4, completeGale), {created: false, outcome: 'unchanged'});
  assert.deepEqual(await check(5, clear), {created: true, outcome: 'in_app'});
  assert.equal(state().status, 'within limits');
  assert.equal(state().checked_at, iso(NOW + 5 * MINUTE));
  assert.deepEqual(await kept(), [false, NOW + 5 * MINUTE, []], 'a full reading ends it');
  assert.deepEqual(await check(6, clear), {created: false, outcome: 'unchanged'});
  const events = sql.prepare('SELECT kind,status,message,created_at FROM alert_events ORDER BY created_at').all();
  assert.deepEqual(events.map(e => [e.kind, e.status, e.created_at]),
    [[0, 'initial'], [1, 'retraction'], [3, 'update'], [5, 'update']].map(([m, kind]) => [kind, 'in-app', iso(NOW + m * MINUTE)]));
  assert.match(events[1].message, /^Can no longer be confirmed/);
  assert.match(events[2].message, /Applicable marine advisory/);
  assert.ok(!calls.includes(firstPage.pagination.next));
  assert.equal(calls.length, 7, 'only the request for the zone of this trip, once per check');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM delivery_receipts').get().n, 0);
});
test('halves before any full reading, with an entry that is no notice: it applies, and nothing is lost', async t => {
  const {env} = database(t); let features = [null]; t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async () => Response.json({...firstPage, features}, {headers: {'Content-Type': 'application/geo+json', Date: new Date().toUTCString()}}));
  const look = () => tripZones(env, region, region.forecast_points[0], 'boat', Date.now(), new Map()); assert.deepEqual([(await look()).unread, (await look()).alerts], [true, [null]]);
  features = [expired]; const both = await look(); assert.equal(both.unread, true); assert.deepEqual(both.alerts.map(a => a?.event ?? null).sort(), ['Gale Warning', null]);
});
