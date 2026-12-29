// SC-PERF-INSTANT-1: the last brief that loaded is kept on the device and shown at once on the next visit,
// then replaced by the new read; a failed read keeps it and says so; an old one is amber; no store is no change.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {rendererPlugins} from './helpers/esbuild-url.mjs';
import montereyDaily from './fixtures/brief/monterey-daily.json' with {type: 'json'};

const ROOT = new URL('..', import.meta.url).pathname;
const ID = 'monterey-point-sur', HOUR = 3_600_000;
globalThis.document = {visibilityState: 'hidden', addEventListener: () => {}};

let href, n = 0;
async function load() {
  if (!href) {
    const out = join(await mkdtemp(join(tmpdir(), 'brief-saved-')), 'brief.mjs');
    await build({
      stdin: {resolveDir: ROOT, loader: 'ts', contents: `export * from './web/brief/Brief.tsx'; export * from './web/brief/saved-brief.ts'; export {createRegionReader, regionInfo} from './web/app/region-info.ts'; export {region} from './web/state.ts'; export {parseConditionsForecast} from './web/conditions.ts';`},
      bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact',
      plugins: rendererPlugins,
    });
    href = pathToFileURL(out).href;
  }
  return import(`${href}?${++n}`); // a fresh module, as a fresh page load
}
test.after(() => { delete globalThis.document; });

const memory = () => { const m = new Map(); return {getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, m}; };
const feedServer = ({daily = true, live = true} = {}) => async path => {
  path = String(path);
  if (path.startsWith('/api/daily')) return new Response('', {status: 404});
  const isDaily = path.startsWith('/feeds/data/'), id = decodeURIComponent(path.split('/')[4]);
  if (!(isDaily ? daily : live)) return new Response('', {status: 503});
  const conditions = {schema_version: 1, region_id: id, sources: {diablo: {id: 'diablo', name: 'NDBC 46042', kind: 'observation', url: '', checked_at: '2026-10-08T21:00:00Z', status: 'ok'}}};
  return new Response(JSON.stringify(isDaily ? {...montereyDaily, region_id: id} : conditions), {status: 200});
};

test('first visit: nothing saved, nothing shown, the first good read is saved', async () => {
  const m = await load(), store = memory();
  m.enableSavedBrief(store);
  assert.equal(m.showSavedBrief(ID), false);
  assert.equal(m.savedBrief.value, null);
  assert.equal(m.needsDailyLoad(ID), true);
  await m.loadDailyFeed(ID, feedServer());
  assert.equal(m.savedBrief.value, null, 'a live read shows no saved line');
  const saved = JSON.parse(store.m.get(m.SAVED_BRIEF_KEY));
  assert.equal(saved.region, ID);
  assert.equal(typeof saved.daily.at, 'number');
});

test('second visit: the saved brief is on screen before any read, then the new read replaces it', async () => {
  const first = await load(), store = memory();
  first.enableSavedBrief(store);
  await first.loadDailyFeed(ID, feedServer());
  const m = await load();
  m.enableSavedBrief(store);
  assert.equal(m.showSavedBrief(ID), true);
  assert.equal(m.dailyFeed.value.region_id, ID, 'shown with no network');
  assert.equal(m.savedBrief.value.state, 'updating');
  assert.equal(m.needsDailyLoad(ID), true, 'the new read is still made');
  await m.loadDailyFeed(ID, feedServer());
  assert.equal(m.savedBrief.value, null, 'replaced by the live read');
});

test('failed refresh: the saved brief stays and says the update failed', async () => {
  const first = await load(), store = memory();
  first.enableSavedBrief(store);
  await first.loadDailyFeed(ID, feedServer());
  const m = await load();
  m.enableSavedBrief(store);
  m.showSavedBrief(ID);
  const feed = m.dailyFeed.value;
  await m.loadDailyFeed(ID, feedServer({daily: false, live: false}));
  assert.equal(m.dailyFeed.value, feed, 'the saved feed is still shown');
  assert.equal(m.savedBrief.value.state, 'failed');
  assert.match(m.savedLine(Date.now(), Date.now(), 'failed', false, 'UTC').text, /Update failed/);
});

test('stale saved brief: amber past the freshness limit, and never calmer than live', async () => {
  const m = await load(), now = Date.now();
  const fresh = m.savedLine(now - HOUR, now, 'updating', false, 'UTC');
  const old = m.savedLine(now - (m.RUN_STALE_MS ?? 18 * HOUR) - HOUR, now, 'failed', false, 'UTC');
  assert.equal(fresh.amber, false);
  assert.equal(old.amber, true);
  assert.equal(m.savedLine(now - HOUR, now, 'updating', true, 'UTC').amber, true, 'a stale reading on screen makes it amber');
  assert.equal(m.savedLine(now + 3 * HOUR, now, 'updating', false, 'UTC').amber, true, 'a clock ahead of now is never fresh');
  assert.match(fresh.text, /^Last updated /);
});

test('stored data: validated on read, only the displayed parts and no personal data', async () => {
  const m = await load(), store = memory(), now = Date.now();
  const daily = {at: now - HOUR, data: {...montereyDaily, region_id: ID}};
  const forecast = {at: now - HOUR, data: {region: ID, retrieved: now, point: {lat: 1, lon: 2}, models: {}, extra: {trip: 'x'}}};
  assert.equal(m.writeSaved(store, ID, daily, forecast), true);
  const raw = store.m.get(m.SAVED_BRIEF_KEY);
  assert.ok(!raw.includes('"extra"'), 'only the forecast parts the brief reads are kept');
  assert.ok(m.readSaved(store, ID, now));
  assert.equal(m.readSaved(store, 'other-region', now), null);
  store.setItem(m.SAVED_BRIEF_KEY, '{not json');
  assert.equal(m.readSaved(store, ID, now), null);
  store.setItem(m.SAVED_BRIEF_KEY, JSON.stringify({v: 1, region: ID, daily: {at: now + 99 * HOUR, data: daily.data}, forecast: null}));
  assert.equal(m.readSaved(store, ID, now), null, 'a time far ahead is not trusted');
});

test('storage unavailable: no store, a throwing store and a full store change nothing', async () => {
  for (const store of [null, {getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); }}]) {
    const m = await load();
    m.enableSavedBrief(store);
    assert.equal(m.showSavedBrief(ID), false);
    const feed = await m.loadDailyFeed(ID, feedServer());
    assert.equal(feed.region_id, ID, 'the brief loads as before');
    assert.equal(m.savedBrief.value, null);
  }
  const m = await load(); // never enabled: nothing is read or written
  assert.equal(m.showSavedBrief(ID), false);
});

const INFO = {id: ID, name: 'Monterey to Point Sur', center: [36.5, -121.95], timezone: 'America/Los_Angeles', marineZones: ['PZZ565', 'PZZ576', 'PZZ535']};
const UNKNOWN_ZONES = [
  ['legacy', undefined], ['empty', []], ['mixed types', ['PZZ535', null]],
  ['blank', ['PZZ535', '']], ['whitespace', ['PZZ535', ' ']],
  ['invalid ID', ['PZZ535', 'not-a-zone']], ['non-array', 'PZZ535'],
];

test('unknown saved zones keep the original data and wait for live metadata before naming unchecked zones', async t => {
  for (const [label, marineZones] of UNKNOWN_ZONES) await t.test(label, async () => {
    const m = await load(), store = memory(), now = new Date();
    const daily = {at: now.getTime() - HOUR, data: montereyDaily}; // only PZZ535 was checked
    const forecast = {at: daily.at + HOUR / 2, data: m.parseConditionsForecast(liveForecastFeed(), ID, INFO.center)};
    store.setItem(m.SAVED_BRIEF_KEY, JSON.stringify({v: 1, region: ID, region_info: {...INFO, marineZones}, daily, forecast}));
    m.enableSavedBrief(store);
    assert.equal(m.showSavedBrief(ID, now.getTime()), true);
    assert.equal(m.savedRegion.value, null);
    assert.deepEqual(m.dailyFeed.value, daily.data);
    assert.ok(m.regionalForecast.value);
    assert.equal(m.savedBrief.value.at, daily.at);
    assert.equal(m.currentBrief(now), null);
    const waiting = m.verdictPresentation(now);
    assert.equal(waiting.state, 'pending');
    assert.equal(waiting.verdict, null);

    const readRegion = m.createRegionReader(async () => Response.json({id: ID, name: INFO.name, map: {center: INFO.center},
      timezone: INFO.timezone, marine_zones: {coastal: 'PZZ565', offshore: 'PZZ576', bay: 'PZZ535'}}));
    m.regionInfo.value = await readRegion(ID);
    m.noteRegionInfo(ID);
    const brief = m.currentBrief(now);
    assert.ok(brief.missing.includes('Current marine alert check unavailable'));
    for (const zone of ['PZZ565', 'PZZ576']) assert.ok(brief.gaps.some(g => g.text.includes(zone)), `missing ${zone}`);
    assert.equal(m.savedBrief.value.at, daily.at);
  });
});

test('writing unknown marine zones omits region metadata and preserves both saved clocks', async () => {
  const m = await load(), store = memory(), now = Date.now();
  const daily = {at: now - HOUR, data: montereyDaily};
  const forecast = {at: now - HOUR / 2, data: m.parseConditionsForecast(liveForecastFeed(), ID, INFO.center)};
  for (const [label, marineZones] of [...UNKNOWN_ZONES, ['sparse array', ['PZZ535', , 'PZZ576']]]) {
    assert.equal(m.writeSaved(store, ID, daily, forecast, {...INFO, marineZones}), true, label);
    const saved = JSON.parse(store.m.get(m.SAVED_BRIEF_KEY));
    assert.equal(saved.region_info, undefined, label);
    assert.deepEqual(saved.daily, daily, label);
    assert.deepEqual(saved.forecast, {at: forecast.at, data: m.displayedForecast(forecast.data)}, label);
  }
});

test('fresh page, region.json never read: the saved brief renders from the saved region metadata', async () => {
  const first = await load(), store = memory();
  first.enableSavedBrief(store);
  first.regionInfo.value = INFO;          // the first visit had read region.json
  await first.loadDailyFeed(ID, feedServer());
  const saved = JSON.parse(store.m.get(first.SAVED_BRIEF_KEY));
  assert.deepEqual(saved.region_info, {name: INFO.name, center: INFO.center, timezone: INFO.timezone, marineZones: INFO.marineZones}, 'only name, centre, time zone and marine zones are kept');
  const m = await load();                  // a fresh page: regionInfo is null and region.json is stalled or failed
  m.enableSavedBrief(store);
  assert.equal(m.regionInfo.value, null);
  assert.equal(m.currentBrief(new Date()), null, 'nothing to show before the saved brief is restored');
  assert.equal(m.showSavedBrief(ID), true);
  assert.equal(m.regionInfo.value, null, 'the real region is not faked');
  const brief = m.currentBrief(new Date());
  assert.ok(brief, 'the brief is rebuilt with no region.json read');
  assert.ok(brief.tiles.length > 0);
  assert.equal(m.shownRegion().timezone, 'America/Los_Angeles');
});

test('region file read after the daily feed: its metadata is added to the saved brief', async () => {
  const first = await load(), store = memory();
  first.enableSavedBrief(store);
  await first.loadDailyFeed(ID, feedServer());   // region.json not read yet
  assert.equal(JSON.parse(store.m.get(first.SAVED_BRIEF_KEY)).region_info, undefined);
  first.regionInfo.value = INFO;
  first.noteRegionInfo(ID);
  assert.equal(JSON.parse(store.m.get(first.SAVED_BRIEF_KEY)).region_info.name, INFO.name);
  const m = await load();
  m.enableSavedBrief(store);
  m.showSavedBrief(ID);
  assert.ok(m.currentBrief(new Date()));
});

test('saved region metadata is validated; a bad one is dropped and the brief waits for region.json as before', async () => {
  const m = await load(), store = memory(), now = Date.now();
  const daily = {at: now - HOUR, data: {...montereyDaily, region_id: ID}};
  for (const bad of [{name: 5, center: INFO.center, timezone: 'UTC'}, {name: 'x', center: [999, 0], timezone: 'UTC'}, {name: 'x', center: INFO.center, timezone: 'Not/AZone'}]) {
    store.setItem(m.SAVED_BRIEF_KEY, JSON.stringify({v: 1, region: ID, region_info: bad, daily, forecast: null}));
    const entry = m.readSaved(store, ID, now);
    assert.ok(entry && entry.region_info === undefined);
  }
  m.enableSavedBrief(store);
  m.showSavedBrief(ID);
  assert.equal(m.currentBrief(new Date()), null, 'no usable metadata: no brief until region.json arrives');
});

test('region switch: the restored brief of region A is withdrawn when B is selected and B region.json is delayed or failed', async () => {
  const first = await load(), store = memory();
  first.enableSavedBrief(store);
  first.regionInfo.value = INFO;
  await first.loadDailyFeed(ID, feedServer());
  const m = await load();
  m.enableSavedBrief(store);
  m.region.value = ID;
  assert.equal(m.showSavedBrief(ID), true);
  assert.equal(m.shownRegion().id, ID);
  assert.ok(m.currentBrief(new Date()), 'A shows while A is selected');
  m.region.value = 'other-region';        // B selected; its region.json never publishes regionInfo
  assert.equal(m.shownRegion(), null, 'A metadata does not stand in for B');
  assert.equal(m.currentBrief(new Date()), null, 'A brief is not shown under B');
  assert.equal(m.savedBrief.value, null, 'A saved status is withdrawn');
  assert.equal(m.dailyFeed.value, null);
  m.region.value = null;
});

// SC2252-05: the trip plan labels its arrival values "a saved copy" only while the forecast part itself is the saved one.
// savedBrief stays set while only the daily part is saved, so savedForecast says which part.
const liveForecastFeed = () => {
  const start = Math.floor(Date.now() / HOUR) * 3600, time = Array.from({length: 48}, (_, i) => start + i * 3600), issued = Date.now() / 1000 - 3600;
  const series = values => ({utc_offset_seconds: 0, hourly_units: {time: 'unixtime', ...Object.fromEntries(Object.entries(values).map(([k, [, u]]) => [k, u]))},
    hourly: {time, ...Object.fromEntries(Object.entries(values).map(([k, [v]]) => [k, time.map(() => v)]))}});
  const meta = {last_run_initialisation_time: issued, data_end_time: time.at(-1)};
  return {region_id: ID, retrieved: Date.now() - 20 * 60_000, requested_points: [['monterey-bay', 36.7, -121.95], ['offshore-0-0', 36.5, -122.25]],
    models: {gfs_global: {meta, data: [0, 1].map(() => series({wind_speed_10m: [9, 'kn'], wind_gusts_10m: [14, 'kn'], wind_direction_10m: [300, '°'], temperature_2m: [60, '°F'], cloud_cover: [30, '%']}))},
      ncep_gfswave016: {meta, data: [0, 1].map(() => series({wave_height: [5.1, 'ft'], wave_period: [12, 's']}))}}};
};

test('SC2252-05: savedForecast is true only while the forecast part is the saved copy, not while only the daily part is', async () => {
  const first = await load(), store = memory(), now = Date.now();
  first.writeSaved(store, ID, {at: now - HOUR, data: {...montereyDaily, region_id: ID}},
    {at: now - HOUR, data: first.parseConditionsForecast(liveForecastFeed(), ID, INFO.center)}, INFO);
  const m = await load();
  assert.equal(m.savedForecast.value, false, 'nothing saved on screen yet');
  m.enableSavedBrief(store);
  assert.equal(m.showSavedBrief(ID), true);
  assert.ok(m.regionalForecast.value, 'the saved forecast is on screen');
  assert.equal(m.savedBrief.value.state, 'updating');
  assert.equal(m.savedForecast.value, true, 'both parts saved: the forecast is a saved copy');
  // a fresh forecast replaces the saved one while the daily feed is still the saved one (the daily read has not answered)
  await m.ensureRegionalForecast(ID, INFO.center, async () => new Response(JSON.stringify(liveForecastFeed()), {status: 200}), 'https://skippercast.test/map');
  assert.notEqual(m.savedBrief.value, null, 'the daily part is still the saved one');
  assert.equal(m.savedForecast.value, false, 'live arrival values are not labelled a saved copy');
  await m.loadDailyFeed(ID, feedServer());
  assert.equal(m.savedBrief.value, null);
  assert.equal(m.savedForecast.value, false);
});

test('SC2252-05: a failed forecast refresh keeps the saved forecast and savedForecast true; selecting another region clears it', async () => {
  const first = await load(), store = memory(), now = Date.now();
  first.writeSaved(store, ID, {at: now - HOUR, data: {...montereyDaily, region_id: ID}},
    {at: now - HOUR, data: first.parseConditionsForecast(liveForecastFeed(), ID, INFO.center)}, INFO);
  const m = await load();
  m.enableSavedBrief(store);
  m.showSavedBrief(ID);
  await m.ensureRegionalForecast(ID, INFO.center, async () => new Response('', {status: 503}), 'https://skippercast.test/map');
  assert.equal(m.savedForecast.value, true, 'the saved forecast stays on screen and is still a saved copy');
  assert.equal(m.savedBrief.value.state, 'failed');
  m.region.value = 'other-region';
  assert.equal(m.savedForecast.value, false);
  assert.equal(m.savedBrief.value, null);
});
