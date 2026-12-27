// K-03: the small forecast files of the trip checks (server/trip-feed.ts, scripts/trip_feeds.mjs, server/trip-feed-read.ts). A check must say
// exactly what it says from the whole published files. The two regions here are the live public feeds of December 23, 2026, cut down to three
// forecast points each (tests/fixtures/trip-feed). People, phones, alerts and bar reports are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {clock, notice, HOUR, TICK} from './helpers/trip-clock.mjs';
import {writeTripFeeds} from '../scripts/trip_feeds.mjs';
import {forecastFrom, smallDaily, smallForecast, smallName} from '../server/trip-feed.ts';
import {tripDaily, tripForecast} from '../server/trip-feed-read.ts';
import {RAW, serveFeed, useBucket} from '../server/feeds.ts';
import {pageData} from '../server/trip-page.ts';
import {assess, checkTrip, earlyForecasts} from '../server/trips.ts';
import {TRAVEL_MODES} from '../web/trip-form.ts';

const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const sha256 = text => createHash('sha256').update(text).digest('hex'), md5 = text => createHash('md5').update(text).digest('hex');
const at = text => Date.parse(text), keyOf = url => url.slice(RAW.length);
/** What one quarter hour with trips in one region may parse, bytes. */
const LIMIT = 300000;

const REGIONS = ['morro-bay', 'southern-california'].map(id => {
  const saved = name => readFileSync(new URL(`fixtures/trip-feed/${id}-${name}.json`, import.meta.url), 'utf8');
  const texts = {intelligence: saved('intelligence'), daily: saved('latest')}, intel = JSON.parse(texts.intelligence), region = json(`../regions/${id}/region.json`);
  region.forecast_points = intel.forecast.requested_points.map(([name]) => region.forecast_points.find(p => p.id === name));
  return {region, texts, intel, daily: JSON.parse(texts.daily), now: at(intel.completed_at) + HOUR};
});

/** A published tree on disk with these whole files, after the job's last step: file key (as in the bucket) to its text. */
function published(t, list, change = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'trip-feed-')); t.after(() => rmSync(root, {recursive: true}));
  const files = new Map();
  for (const {region, texts} of list) for (const [url, text] of [[region.intelligence_feed, texts.intelligence], [region.daily_feed, texts.daily]]) {
    const key = keyOf(url), [branch, ...path] = key.split('/'), tree = join(root, branch), folder = join(tree, ...path.slice(0, -1));
    mkdirSync(folder, {recursive: true}); writeFileSync(join(tree, ...path), text);
  }
  for (const branch of readdirSync(root)) {
    assert.deepEqual(writeTripFeeds(join(root, branch)).failed, []);
    for (const path of readdirSync(join(root, branch), {recursive: true})) if (path.endsWith('.json')) files.set(`${branch}/${path}`, readFileSync(join(root, branch, path), 'utf8'));
  }
  change(files);
  return files;
}
/** The bucket that holds them, as releases or in the older layout without. `read` lists the feed files that were parsed, `bytes` their size. */
function bucket(files, releases = true) {
  const store = new Map(), names = new Map(), out = {read: [], bytes: 0};
  for (const branch of releases ? new Set([...files.keys()].map(key => key.split('/')[0])) : []) {
    const table = {};
    for (const [key, text] of files) if (key.startsWith(branch + '/')) { const sha = sha256(text); table[key.slice(branch.length + 1)] = sha; store.set(`${branch}/.r2-objects/${sha}`, text); names.set(`${branch}/.r2-objects/${sha}`, key); }
    const text = JSON.stringify({schema_version: 1, files: table}), generation = sha256(text);
    store.set(`${branch}/.r2-releases/${generation}.json`, text); store.set(`${branch}/.r2-current.json`, JSON.stringify({schema_version: 1, generation}));
  }
  if (!releases) for (const [key, text] of files) store.set(key, text);
  // As R2 does it: the ETag of a file is its MD5.
  return Object.assign(out, {head: async key => store.has(key) ? {etag: md5(store.get(key))} : null, async get(key) {
    const text = store.get(key); if (text === undefined) return null;
    const feed = names.get(key) ?? (key.includes('/.r2-') ? null : key);
    return {httpEtag: `"${md5(text)}"`, size: Buffer.byteLength(text), body: new Response(text).body, arrayBuffer: async () => new TextEncoder().encode(text).buffer, json: async () => { if (feed) { out.read.push(feed); out.bytes += Buffer.byteLength(text); } return JSON.parse(text); }};
  }});
}
/** The bucket as the staging copy has it (docs/staging.md): each file is asked of the live site, whose own store is `live`. No release table, only the site's answer and its ETag. */
function staging(live) {
  const out = {read: []};
  const ask = async key => {
    // serveFeed takes the bucket before it waits for anything.
    useBucket({FEEDS: live}); const answer = serveFeed(new Request('https://skippercast.com/feeds/' + key), '/feeds/' + key); useBucket({FEEDS: out});
    const response = await answer; if (!response || response.status === 404) return null;
    assert.equal(response.status, 200, key); return response;
  };
  return Object.assign(out, {
    async head(key) { const response = await ask(key); return response && {etag: response.headers.get('ETag').replaceAll('"', '')}; },
    async get(key) { const response = await ask(key); return response && {json: () => { out.read.push(key); return response.json(); }}; },
  });
}
/** What the checks of one run get for these points from that bucket, and the lines they log. */
async function through(store, region, points) {
  const said = [], {warn} = console;
  useBucket({FEEDS: store}); console.warn = line => said.push(JSON.parse(line));
  try { const feeds = new Map(); return {intel: Object.fromEntries(await Promise.all(points.map(async p => [p, await tripForecast(feeds, region, p)]))), daily: await tripDaily(feeds, region), said}; } finally { useBucket({}); console.warn = warn; }
}

const BOATS = [{}, {boat_sea: .6, boat_name: 'Skiff', boat_length_ft: 16}, {boat_sea: 1.8, boat_name: 'Parker', boat_length_ft: 40}];
const LIMITS = [{wind_limit: 12, gust_limit: 18, sea_limit: 6}, {wind_limit: 30, gust_limit: 40, sea_limit: 10}, {wind_limit: 5, gust_limit: 8, sea_limit: 1}, {wind_limit: null, gust_limit: 20, sea_limit: null}];
const LAUNCHES = [null, 'morro-bay-public-launch', 'port-san-luis-launch'];
const trip = (region, extra) => ({id: 'trip', owner: 'pat', region: region.id, point: region.forecast_points[0].id, species: region.species[0], start_hour: 6, end_hour: 12, plan: null, launch_point: null, travel_mode: null, ...LIMITS[0], ...extra});
const days = (intel, extra = 1) => { const time = intel.forecast.models.gfs_global.data[0].hourly.time, out = new Set(); for (let t = time[0] - 86400; t <= time.at(-1) + extra * 86400; t += 86400) out.add(new Date(t * 1000).toISOString().slice(0, 10)); return [...out]; };
/** Every hour of every day at every point alone, and every kind of trip: species, way of going, boat, limits, launch, a plan with other hours, overnight. */
function* trips({region, intel}) {
  let n = 0; const pick = list => list[n % list.length];
  for (const date of days(intel)) for (const {id: point} of region.forecast_points) {
    for (let h = 0; h < 23; h++, n++) yield trip(region, {point, date, start_hour: h, end_hour: h + 1, species: pick(region.species), travel_mode: pick([null, ...TRAVEL_MODES]), ...pick(BOATS), ...pick(LIMITS), launch_point: pick(LAUNCHES)});
    for (const species of region.species) yield trip(region, {point, date, species});
    for (const travel_mode of [null, ...TRAVEL_MODES]) for (const limits of LIMITS) yield trip(region, {point, date, travel_mode, ...limits, start_hour: 5, end_hour: 15});
    for (const boat of BOATS) for (const launch_point of LAUNCHES) yield trip(region, {point, date, launch_point, ...boat, ...LIMITS[1]});
    yield trip(region, {point, date, plan: JSON.stringify({window: {depart: '04:30', return_by: '16:15', hours: []}})});
    yield trip(region, {point, date, start_hour: 20, end_hour: 4, travel_mode: TRAVEL_MODES[0]});
  }
}
const ZONES = [{alerts: [], unread: false}, {alerts: [{event: 'Gale Warning', onset: '2026-12-25T00:00:00Z', ends: '2026-12-26T00:00:00Z'}], unread: true}];
function judged(one, region, intel, daily, now, zones) {
  const seen = [];
  try { return {said: assess(one, region, intel, daily, zones, null, null, now, seen), seen}; } catch (error) { return {error: String(error)}; }
}

test('every kind of trip at every hour gets the same assessment from the small files, at every age of the feed', async t => {
  let compared = 0; const results = new Set();
  // Fresh; collected 18 hours later, with the ECMWF runs over 36 hours old; and a feed that is itself out of date.
  for (const saved of REGIONS) for (const [built, read, step] of [[0, 0, 1], [18, 18, 7], [0, 40, 11]]) {
    const intel = {...saved.intel, completed_at: new Date(at(saved.intel.completed_at) + built * HOUR).toISOString()}, own = {...saved, intel, texts: {...saved.texts, intelligence: JSON.stringify(intel)}};
    const {region} = own, store = bucket(published(t, [own])), points = region.forecast_points.map(p => p.id);
    const when = saved.now + read * HOUR, small = await through(store, region, points); let n = 0;
    for (const one of trips(own)) {
      if (n++ % step) continue;
      const zones = ZONES[n % 5 ? 0 : 1], whole = judged(one, region, intel, own.daily, when, zones);
      assert.deepEqual(judged(one, region, small.intel[one.point], small.daily, when, zones), whole, `${region.id} ${JSON.stringify(one)}`);
      compared++; results.add(whole.said?.status); results.add(whole.said?.call?.result); results.add(whole.said?.legal);
    }
    assert.ok(store.read.every(key => key.includes('-trips')), 'only small files were read');
  }
  assert.ok(compared > 5000, String(compared));
  for (const seen of ['within limits', 'above limits', 'unverified', 'within', 'above', 'reviewed season', 'closed']) assert.ok(results.has(seen), `the comparison has a trip that is "${seen}"`);
});

/** `value` that writes down every place that is read in it, as paths. Rows of a list count as one place, '*'. */
function watched(value, paths, path = [], place = []) {
  if (value === null || typeof value !== 'object') return value;
  const inner = new Map();
  return new Proxy(value, {get(target, name) {
    // 'then' of the feed itself is what `await` asks of any object.
    if (typeof name === 'symbol' || !path.length && name === 'then' || !Object.hasOwn(target, name) && name in target || name === 'length' && Array.isArray(target)) return Reflect.get(target, name);
    const here = [...path, name], there = [...place, Array.isArray(target) ? '*' : name];
    paths.set(there.join('.'), here);
    if (!inner.has(name)) inner.set(name, watched(target[name], paths, here, there));
    return inner.get(name);
  }});
}
const reach = (value, path) => path.reduce((v, key) => v?.[key], value);
/** Puts a mark at every place that was read and has nothing below it, makes the small file of that, and names the marks that did not come through. */
function forgotten(whole, paths, small) {
  const marked = structuredClone(whole), marks = [], parents = new Set([...paths.keys()].map(place => place.slice(0, Math.max(0, place.lastIndexOf('.')))));
  for (const [place, path] of paths) {
    // The names of the points are how the files are named; the assessments above compare them.
    if (parents.has(place) || path[1] === 'requested_points') continue;
    const parent = reach(marked, path.slice(0, -1)); assert.ok(parent && typeof parent === 'object', path.join('.'));
    parent[path.at(-1)] = 'mark ' + marks.length; marks.push(path);
  }
  assert.ok(marks.length);
  const made = small(marked);
  return marks.filter((path, i) => reach(made, path) !== 'mark ' + i).map(path => path.join('.'));
}
const remade = whole => { const {head, points} = smallForecast(whole, [], sha256); return forecastFrom(JSON.parse(JSON.stringify(head)), new Map([...points].map(([id, hours]) => [id, JSON.parse(JSON.stringify(hours))]))); };
const remadeDaily = whole => JSON.parse(JSON.stringify(smallDaily(whole, [], sha256)));

test('every field the checks, the trip page and the forecast of a later trip read is in the small files', async t => {
  // Nothing here lists the fields: they are the ones the real code asks for, also those the feed does not have today.
  const used = {intel: new Set(), daily: new Set()};
  const prove = (whole, daily, run) => {
    const seen = {intel: new Map(), daily: new Map()}, done = run(watched(whole, seen.intel), watched(daily, seen.daily));
    return Promise.resolve(done).then(() => {
      for (const [name, paths] of Object.entries(seen)) for (const key of paths.keys()) used[name].add(key);
      if (seen.intel.size) assert.deepEqual(forgotten(whole, seen.intel, remade), [], 'read of the forecast, not in the small file');
      if (seen.daily.size) assert.deepEqual(forgotten(daily, seen.daily, remadeDaily), [], 'read of the daily feed, not in the small file');
    });
  };
  for (const own of REGIONS) await prove(own.intel, own.daily, (intel, daily) => { let n = 0; for (const one of trips(own)) if (!(n++ % 17)) judged(one, own.region, intel, daily, own.now, ZONES[0]); });
  // The real check, page and later forecast, on the simulated clock.
  const s = clock(t, at('2026-12-24T18:00:00-08:00')), region = globalThis.REGIONS['morro-bay'];
  const made = JSON.parse(JSON.stringify(await (await s.env.FEEDS.get(keyOf(region.intelligence_feed))).json()));
  s.trip('pat', '2026-12-25', 7, 13, {launch_point: 'morro-bay-public-launch'}); s.trip('sam', '2026-12-24', 15, 21); s.trip('kim', '2027-01-20', 7, 13);
  const rows = s.sql.prepare('SELECT * FROM trips ORDER BY id').all();
  useBucket(s.env);
  await prove(made, REGIONS[0].daily, async (intel, daily) => {
    const feeds = new Map([[region.intelligence_feed, Promise.resolve(intel)], [region.daily_feed, Promise.resolve(daily)]]);
    for (const row of rows) { await checkTrip(s.env, row, s.now, feeds); await pageData(s.env, row, region, s.now, feeds); }
    await earlyForecasts(rows, s.now, feeds);
  });
  for (const field of ['completed_at', 'forecast.models.ecmwf_wam.data.*.hourly.wave_period.*']) assert.ok(used.intel.has(field), field);
  for (const field of ['regulations.reviewed_at', 'sources.tides.data.predictions.*.height_ft']) assert.ok(used.daily.has(field), field);
  // TRIP_FEED_FIELDS=<file> writes the list down.
  if (process.env.TRIP_FEED_FIELDS) writeFileSync(process.env.TRIP_FEED_FIELDS, Object.entries(used).map(([name, fields]) => name + '\n  ' + [...fields].sort().join('\n  ')).join('\n') + '\n');
});

test('a field that is read and not in the small file is found', () => {
  const {intel, daily} = REGIONS[0], ask = (whole, read, small) => { const paths = new Map(); read(watched(whole, paths)); return forgotten(whole, paths, small); };
  assert.deepEqual(ask(intel, f => f.forecast.models.gfs_global.data[1].hourly.cloud_cover[3], remade), ['forecast.models.gfs_global.data.1.hourly.cloud_cover.3']);
  assert.deepEqual(ask(intel, f => f.health_note, remade), ['health_note'], 'also one the feed does not have yet');
  assert.deepEqual(ask(daily, f => f.regulations.species.lingcod.bag_limit, remadeDaily), ['regulations.species.lingcod.bag_limit']);
});

const POINT = 'avila', headOf = region => smallName(keyOf(region.intelligence_feed)), hoursOf = (region, id = POINT) => smallName(keyOf(region.intelligence_feed), id), dailyOf = region => smallName(keyOf(region.daily_feed));
const change = (key, edit) => files => files.set(key, JSON.stringify(edit(JSON.parse(files.get(key)))));
/** The same with the file's own hash made right again: a file that says what its maker wrote, and the maker was wrong. */
const resealed = (key, edit) => change(key, ({sum, ...content}) => { const made = edit(content); return {sum: sha256(JSON.stringify(made)), ...made}; });
const all = (...edits) => files => { for (const edit of edits) edit(files); };
/** The live store with its releases; one from before there were releases; and staging, which asks the live site for its public feeds. */
const STORES = {releases: files => bucket(files), 'no releases': files => bucket(files, false), staging: files => staging(bucket(files))};
/** For whole feeds: assert.deepEqual would write out the difference, and that takes minutes and gigabytes. */
const same = (got, whole, what) => assert.ok(isDeepStrictEqual(got, whole), `${what}: not the whole file`);
/** Each whole feed was read once, and one line for each says why. */
function fellBack(store, got, {region, intel, daily}, reason, what) {
  same(got.intel[POINT], intel, what); same(got.daily, daily, what);
  assert.deepEqual(store.read.filter(key => !key.includes('-trips')).sort(), [keyOf(region.intelligence_feed), keyOf(region.daily_feed)].sort(), `${what}: each whole file is read once`);
  assert.deepEqual(got.said.map(line => JSON.stringify(line)).sort(), [region.intelligence_feed, region.daily_feed].map(url => JSON.stringify({event: 'trip_feed_fallback', feed: keyOf(url), reason})).sort(), what);
}

test('every store proves which whole file is published, and then only small files are read, however old they are', async t => {
  const [own] = REGIONS, {region} = own, files = published(t, [own]);
  for (const [name, open] of Object.entries(STORES)) {
    const store = open(files), got = await through(store, region, [POINT, 'central']);
    assert.ok(store.read.length === 4 && store.read.every(key => key.includes('-trips')), `${name}: ${store.read}`); assert.deepEqual(got.said, [], name);
    const {head, points} = smallForecast(own.intel, [], sha256);
    assert.deepEqual(got.intel.central.forecast, forecastFrom(head, new Map([['central', points.get('central')]])).forecast, name);
  }
  // An ETag that a compression on the way made weak is of the same file.
  const weak = bucket(files, false), {head} = weak; weak.head = async key => { const object = await head(key); return object && {etag: 'W/' + object.etag}; };
  assert.deepEqual((await through(weak, region, [POINT])).said, []);
});

test('a small file beside a newer whole one, or without the whole one, never counts, also when it is fresh', async t => {
  const [own] = REGIONS, {region} = own, files = published(t, [own]);
  // Made in the same minute as the small ones, with the same run and times: only the waves and one rule are different.
  const newer = {region, intel: JSON.parse(own.texts.intelligence.replace(/"wave_height":\[[^\]]*\]/g, list => list.replace(/[\d.]+/g, '14'))), daily: structuredClone(own.daily)};
  newer.daily.regulations.species.lingcod.windows = [];
  const wholes = [keyOf(region.intelligence_feed), keyOf(region.daily_feed)];
  for (const [name, open] of Object.entries(STORES)) {
    let store = open(new Map([...files, [wholes[0], JSON.stringify(newer.intel)], [wholes[1], JSON.stringify(newer.daily)]]));
    fellBack(store, await through(store, region, [POINT]), newer, 'other run', `${name}: a newer whole file`);
    store = open(new Map([...files].filter(([key]) => !wholes.includes(key))));
    const got = await through(store, region, [POINT]);
    assert.ok(got.intel[POINT] === null && got.daily === null, `${name}: the whole file is gone`);
    assert.deepEqual(got.said.map(line => line.reason), ['no proof', 'no proof'], name);
  }
  // A store that names no digest, or fails when it is asked.
  for (const head of [undefined, async () => ({}), async () => ({etag: 'd41d8cd98f00b204e9800998ecf8427e-2'}), async () => { throw Error('down'); }]) {
    const store = Object.assign(bucket(files, false), {head});
    fellBack(store, await through(store, region, [POINT]), own, 'no proof', String(head));
  }
  // One point's hours of another run than the file that names them, each of them whole.
  const other = published(t, [{...own, texts: {...own.texts, intelligence: JSON.stringify(newer.intel)}}]);
  for (const id of [POINT, 'central']) {
    const store = bucket(new Map([...files, [hoursOf(region, id), other.get(hoursOf(region, id))]])), got = await through(store, region, [POINT]);
    same(got.intel[POINT], own.intel, id); assert.deepEqual(got.said.map(line => line.reason), ['other run'], id);
  }
});

test('a small file whose content is not what it says, or not what a check needs, is not used', async t => {
  const [own] = REGIONS, {region} = own, head = headOf(region), day = dailyOf(region), files = published(t, [own]);
  const rules = edit => f => { edit(f.regulations); return f; }, both = (edit, how = change) => all(how(head, edit), how(day, edit));
  const wrong = {
    'cut short': f => { for (const key of [head, day]) f.set(key, f.get(key).slice(0, -40)); },
    'not an object': f => { f.set(head, 'null'); f.set(day, '[]'); },
    'of another region': both(f => ({...f, region_id: 'san-diego'}), resealed),
    'of another shape': both(f => ({...f, version: 2}), resealed),
    'one number changed': all(change(hoursOf(region), f => { f.models.ncep_gfswave016.hourly.wave_height[40] = .1; return f; }), change(day, rules(r => { r.valid_through = '2099-01-01'; }))),
    'a status changed': all(change(head, f => { f.sources['model-gfs_global'].status = 'error'; return f; }), change(day, rules(r => { Object.values(r.checks)[0].status = 'changed'; }))),
    'no hash': both(({sum, ...f}) => f),
  };
  // The hash is right and the shape is not.
  for (const [i, edit] of [r => { r.species = []; }, r => { delete r.species.lingcod.windows; }, r => { r.species.lingcod.windows = {}; }, r => { r.species.lingcod.windows = [null]; }, r => { r.species.lingcod.windows[0].start = 20260101; },
    r => { r.species.lingcod.source_ids = null; }, r => { delete r.valid_from; }, r => { r.checks = null; }, r => { delete r.sources; }].entries()) {
    const shapes = [f => ({...f, parts: null}), f => ({...f, sources: 'ok'}), f => ({...f, forecast: null}), f => { f.forecast.models = []; return f; }, f => { f.forecast.models.ecmwf_wam = 'x'; return f; }, f => { f.forecast.requested_points = [null]; return f; }, f => ({...f, of: null})];
    wrong[`shape ${i}: ${edit}`] = all(resealed(day, rules(edit)), resealed(head, shapes[i % shapes.length]));
  }
  wrong['no rules'] = all(resealed(day, ({regulations, ...f}) => f), f => f.set(head, '{}'));
  wrong['tides without a list'] = all(resealed(day, f => { assert.equal(f.sources.tides.status, 'ok'); f.sources.tides.data = {}; return f; }), f => f.set(head, '{}'));
  for (const [what, edit] of Object.entries(wrong)) {
    const now = new Map(files); edit(now);
    for (const name of ['releases', 'staging']) { const store = STORES[name](now); fellBack(store, await through(store, region, [POINT]), own, 'other content', `${name}, ${what}`); }
  }
  // The hours of a point, with a hash that the file of the run names too.
  for (const edit of [f => ({...f, times: null}), f => ({...f, times: [['x']]}), f => ({...f, models: []}), f => { f.models.gfs_global.hourly.time = 9; return f; }, f => { f.models.gfs_global.hourly.wind_speed_10m = {}; return f; },
    f => { f.models.gfs_global.hourly.wind_speed_10m[3] = '3'; return f; }, f => { delete f.models.gfs_global.hourly_units; return f; }]) {
    const now = new Map(files), hours = hoursOf(region); resealed(hours, edit)(now);
    resealed(head, f => { f.parts[POINT] = JSON.parse(now.get(hours)).sum; return f; })(now);
    const got = await through(bucket(now), region, [POINT]);
    same(got.intel[POINT], own.intel, String(edit)); assert.deepEqual(got.said.map(line => line.reason), ['other content'], String(edit));
  }
});

test('a small file that is not there reads the whole one, and the log says it once for each run and feed', async t => {
  const [own] = REGIONS, {region} = own, files = published(t, [own], all(f => f.delete(headOf(region)), f => f.delete(dailyOf(region))));
  for (const [name, open] of Object.entries(STORES)) { const store = open(files); fellBack(store, await through(store, region, [POINT, 'central', 'north', POINT]), own, 'missing', name); }
  // One point is gone: the others' trips still use the small files, and the line does not name the point.
  const store = bucket(published(t, [own], f => f.delete(hoursOf(region, 'north')))), got = await through(store, region, [POINT, 'north']);
  same(got.intel.north, own.intel, 'north'); assert.ok(!isDeepStrictEqual(got.intel[POINT], own.intel));
  assert.deepEqual(got.said, [{event: 'trip_feed_fallback', feed: keyOf(region.intelligence_feed), reason: 'missing'}]);
  // With neither, a trip is not checked, as before.
  const none = await through(bucket(new Map([['conditions/x.json', '{}'], ['data/x.json', '{}']])), region, [POINT]);
  assert.deepEqual([none.intel, none.daily, none.said.length], [{[POINT]: null}, null, 2]);
});

test('a missing hour or number stays missing, and never reads as calm', async t => {
  const [own] = REGIONS, {region, now} = own, point = 'avila', index = region.forecast_points.findIndex(p => p.id === point), date = '2026-12-24';
  const calm = structuredClone(own.intel), noon = at(`${date}T12:00:00-08:00`) / 1000;
  const every = (feed, key, edit) => { for (const model of Object.values(feed.forecast.models)) { const h = model.data[index].hourly; if (h[key]) edit(h[key], h); } };
  for (const [key, value] of [['wind_speed_10m', 3], ['wind_gusts_10m', 4], ['wave_height', 1], ['wave_period', 8], ['wind_wave_height', .5], ['visibility', 20000], ['weather_code', 0]]) every(calm, key, list => list.fill(value));
  const say = async feed => {
    const texts = {...own.texts, intelligence: JSON.stringify(feed)}, store = bucket(published(t, [{region, texts}])), {intel, daily} = await through(store, region, [point]);
    const one = trip(region, {point, date, start_hour: 10, end_hour: 14, launch_point: 'port-san-luis-launch'}), said = assess(one, region, intel[point], daily, ZONES[0], null, null, now);
    assert.ok(store.read.every(key => key.includes('-trips'))); assert.deepEqual(said, assess(one, region, feed, own.daily, ZONES[0], null, null, now));
    return said;
  };
  assert.equal((await say(calm)).call.result, 'within');
  for (const [what, edit] of Object.entries({
    'a null': feed => every(feed, 'wave_height', (list, h) => { list[h.time.indexOf(noon)] = null; }),
    'an hour that is not in the list': feed => every(feed, 'time', (list, h) => { const i = list.indexOf(noon); for (const values of Object.values(h)) values.splice(i, 1); }),
    'a list that is too short': feed => every(feed, 'wind_speed_10m', (list, h) => list.splice(h.time.indexOf(noon))),
    'a field that is gone': feed => every(feed, 'wind_gusts_10m', (list, h) => { delete h.wind_gusts_10m; }),
    'no hours for this point': feed => { for (const model of Object.values(feed.forecast.models)) model.data[index] = null; },
  })) {
    const feed = structuredClone(calm); edit(feed);
    const said = await say(feed);
    assert.equal(said.status, 'unverified', what); assert.equal(said.call.result, null, what); assert.ok(said.call.blocks.includes('unchecked'), what);
  }
  // A check that reads a point nobody asked for finds no hours there, never those of another point.
  const {head, points} = smallForecast(calm, [], sha256), other = trip(region, {point: 'central', date, launch_point: 'port-san-luis-launch'});
  const said = assess(other, region, forecastFrom(head, new Map([[point, points.get(point)]])), own.daily, ZONES[0], null, null, now);
  assert.deepEqual([said.status, said.values.wind, said.call.result], ['unverified', null, null]);
});

test('one quarter hour with trips in one region parses less than 300 KB, also in the largest region and in a storm', async () => {
  const sizes = {};
  for (const {id} of json('../dist/regions/index.json').regions) {
    const region = json(`../regions/${id}/region.json`), run = Date.parse('2026-12-23T00:00:00Z') / 1000, own = REGIONS.find(r => r.region.id === id) ?? REGIONS[1], now = run * 1000 + 9 * HOUR, of = [sha256('{}')];
    // The longest numbers the feed can have: 192 hours at every point, two digits before the point and two after.
    const time = Array.from({length: 192}, (_, i) => run + i * 3600), like = REGIONS[1].intel.forecast.models;
    const models = Object.fromEntries(Object.entries(like).map(([model, v]) => [model, {...v, data: region.forecast_points.map(() => ({...v.data[0], hourly: Object.fromEntries(Object.keys(v.data[0].hourly).map(key => [key, key === 'time' ? time : time.map(() => key === 'visibility' ? 24135 : 88.88)]))}))}]));
    const whole = {...REGIONS[1].intel, region_id: id, completed_at: new Date(now).toISOString(), forecast: {requested_points: region.forecast_points.map(p => [p.id, p.latitude, p.longitude]), models}};
    const {head, points} = smallForecast(whole, of, sha256), key = keyOf(region.intelligence_feed), files = new Map([[key, '{}'], [keyOf(region.daily_feed), '{}'], [smallName(key), JSON.stringify(head)]]);
    for (const [name, hours] of points) files.set(smallName(key, name), JSON.stringify(hours));
    files.set(smallName(keyOf(region.daily_feed)), JSON.stringify(smallDaily({...own.daily, region_id: id}, of, sha256)));
    // Eight people, each at another point as far as there are any, in two messages of four: two Worker runs.
    const store = bucket(files), eight = Array.from({length: 8}, (_, i) => region.forecast_points.at(-1 - i % region.forecast_points.length).id);
    for (const four of [eight.slice(0, 4), eight.slice(4)]) {
      const got = await through(store, region, four); assert.deepEqual(got.said, [], id);
      for (const p of four) assert.ok(got.intel[p] && got.daily, `${id} ${p}`);
    }
    sizes[id] = store.bytes;
    assert.ok(store.bytes < LIMIT, `${id}: ${store.bytes} bytes`);
  }
  assert.ok(sizes['southern-california'] > 50000, 'the files were read');
});

test('the publishing step: every small file is of the whole file beside it, a changed one is made again, and one that cannot be made is gone', t => {
  const root = mkdtempSync(join(tmpdir(), 'trip-feed-')), folder = join(root, 'regions', 'morro-bay'), [own] = REGIONS; t.after(() => rmSync(root, {recursive: true}));
  mkdirSync(folder, {recursive: true});
  const small = () => readdirSync(folder).filter(name => name.includes('-trips')).sort(), read = name => JSON.parse(readFileSync(join(folder, name), 'utf8'));
  writeFileSync(join(folder, 'intelligence.json'), own.texts.intelligence); writeFileSync(join(folder, 'latest.json'), own.texts.daily);
  assert.deepEqual(writeTripFeeds(root), {written: 5, failed: []});
  assert.deepEqual(small(), ['intelligence-trips-avila.json', 'intelligence-trips-central.json', 'intelligence-trips-north.json', 'intelligence-trips.json', 'latest-trips.json']);
  for (const [name, whole] of [['intelligence-trips.json', own.intel], ['latest-trips.json', own.daily]]) for (const key of ['region_id', 'run_id', 'generated_at', 'completed_at', 'published_at']) assert.equal(read(name)[key], whole[key], `${name} ${key}`);
  assert.equal(read('latest-trips.json').of[0], sha256(own.texts.daily)); assert.ok(read('latest-trips.json').run_id);
  const bytes = () => small().map(name => readFileSync(join(folder, name), 'utf8')), first = bytes();
  writeFileSync(join(folder, 'intelligence-trips-avila.json'), '{}'); writeTripFeeds(root); assert.deepEqual(bytes(), first, 'the same bytes from the same feeds, and a damaged one is made good');
  writeFileSync(join(folder, 'intelligence-trips-gone.json'), '{}'); writeFileSync(join(folder, 'intelligence.json'), own.texts.intelligence + ' ');
  assert.deepEqual(writeTripFeeds(root), {written: 5, failed: []}); assert.equal(read('intelligence-trips.json').of[0], sha256(own.texts.intelligence + ' '));
  assert.ok(!small().includes('intelligence-trips-gone.json'));
  writeFileSync(join(folder, 'intelligence.json'), '{"forecast":{}}');
  const {failed} = writeTripFeeds(root); assert.equal(failed.length, 1); assert.match(failed[0], /^morro-bay\/intelligence\.json: /); assert.deepEqual(small(), ['latest-trips.json']);
  // The live readings of the other tree have the same name and no season rules: no small file, and nothing to announce.
  writeFileSync(join(folder, 'latest.json'), '{"sources":{}}'); rmSync(join(folder, 'intelligence.json'));
  assert.deepEqual(writeTripFeeds(root), {written: 0, failed: []}); assert.deepEqual(small(), []);
  // Both jobs run it after everything else that writes the tree, and before the commit that is also the release.
  const cycle = readFileSync(new URL('../scripts/live_cycle.sh', import.meta.url), 'utf8'), job = readFileSync(new URL('../.github/workflows/daily-data.yml', import.meta.url), 'utf8');
  const order = (text, ...steps) => { const found = steps.map(step => text.lastIndexOf(step)); assert.ok(found.every((n, i) => n > (found[i - 1] ?? 0)), steps.map((step, i) => `${step}: ${found[i]}`).join(', ')); };
  order(cycle, 'coast_report --root var/live-published', 'node scripts/trip_feeds.mjs var/live-published', 'publish_branch_snapshot.sh conditions', 'publish_branch_r2.sh var/live-published');
  order(job, 'withhold_catch.py var/published', 'node scripts/trip_feeds.mjs var/published', 'data_branch_census.py var/published', 'publish_branch_snapshot.sh data', 'publish_branch_r2.sh var/published');
});

test('a day of the real clock: the same messages and the same stored results, and no whole file is read', async t => {
  const start = at('2026-12-24T12:00:00-08:00');
  const day = async (sub, small) => {
    const s = clock(sub, start), whole = s.env.FEEDS.get, read = [], made = new Map(), full = [];
    s.daily = {...REGIONS[0].daily, completed_at: new Date(start).toISOString()};
    s.wind = now => now > at('2026-12-25T09:00:00-08:00') ? 14 : 6;
    const stamp = () => sha256(String(Math.floor(s.now / (HOUR / 2)))).slice(0, 32);
    s.env.FEEDS.head = async () => ({etag: stamp()});
    s.env.FEEDS.get = async key => {
      const name = key.replace(/-trips.*(?=\.json$)/, '');
      if (name === key || !small) { const object = await whole(key); return object && {json: () => {
        if (key !== 'conditions/latest.json') full.push([s.running, s.now, key]);
        read.push(key); return object.json();
      }}; }
      const run = name + stamp();
      if (!made.has(run)) {
        const feed = await (await whole(name)).json(), files = new Map();
        if (feed.forecast) { const {head, points} = smallForecast(feed, [stamp()], sha256); files.set(smallName(name), head); for (const [id, hours] of points) files.set(smallName(name, id), hours); } else files.set(smallName(name), smallDaily(feed, [stamp()], sha256));
        made.set(run, files);
      }
      const value = made.get(run).get(key); return value ? {json: async () => { read.push(key); return JSON.parse(JSON.stringify(value)); }} : null;
    };
    s.trip('pat', '2026-12-25', 6, 13, {launch_point: 'morro-bay-public-launch', travel_mode: 'boat'}); s.trip('sam', '2026-12-25', 7, 12, {point: 'avila', launch_point: 'port-san-luis-launch'}); s.trip('kim', '2026-12-26', 7, 13, {travel_mode: 'kayak'});
    s.alerts.PZZ645 = [notice('Small Craft Advisory', 'PZZ645', start + 30 * HOUR, start + 50 * HOUR)];
    await s.run(start + 24 * HOUR - TICK);
    assert.deepEqual(s.dead, []);
    const truth = s.sql.prepare('SELECT day, answered, total, green, misses, ages FROM truth_checks WHERE finished_at IS NOT NULL ORDER BY day').all();
    const days = truth.map(row => row.day);
    assert.deepEqual(days, ['2026-12-24', '2026-12-25'], 'the first tick catches up, then the next morning runs');
    return {truth, days, full, read: [...new Set(read)].sort(), fell: s.logs.filter(line => line.includes('trip_feed_fallback')), runs: s.runs.filter(run => run.what === 'consumer').length, told: ['pat', 'sam', 'kim'].map(who => [s.said(who), s.stored(who)]), kept: s.sql.prepare('SELECT page_kept FROM trips ORDER BY id').all()};
  };
  let from; await t.test('from the whole files', async sub => { from = await day(sub, false); });
  await t.test('from the small ones', async sub => {
    const now = await day(sub, true);
    assert.deepEqual([now.told, now.kept], [from.told, from.kept]);
    assert.deepEqual(now.truth, from.truth, 'scheduled results and input ages match');
    // Consumers and morning checks now share the same two fallback paths.
    const missing = feed => JSON.stringify({event: 'trip_feed_fallback', feed, reason: 'missing'});
    const forecast = missing('conditions/regions/morro-bay/intelligence.json'), daily = missing('data/regions/morro-bay/latest.json');
    await sub.test('fallbacks match the consumer and scheduled runs, by feed', check => {
      check.diagnostic(`${from.runs} consumers, ${from.days.length} scheduled checks, ${from.fell.length} whole-file fallbacks`);
      assert.deepEqual(now.fell, []);
      assert.deepEqual(from.fell.sort(), Array(from.runs + from.days.length).fill([daily, forecast]).flat().sort());
    });
    assert.ok(from.told.every(([said]) => said.length)); assert.ok(from.kept.some(row => row.page_kept));
    assert.deepEqual(now.full.filter(([who]) => who === 'consumer'), [], 'no whole feed in a saved-trip consumer');
    assert.ok(now.read.length >= 4 && now.read.every(key => key.includes('-trips') || key === 'conditions/latest.json' /* the watchdog's */), JSON.stringify(now.full));
  });
});
