// The guest Trip and Port pages read the higher of the NOAA and ECMWF models, as the port pages do (duet-hermes #577).
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import {bySeriousness} from '../packages/coast/src/alert-order.ts';
import original from '../release/rebuild-a/server/edition.mjs';
import {project} from '../release/rebuild-a/server/tools/feeds.mjs';
import {landZones} from '../release/rebuild-a/server/worker/regions.mjs';
import {decodeCard, outlook as cardOutlook} from '../release/rebuild-a/server/worker/card-info.mjs';
import {ramps} from '../release/rebuild-a/server/worker/card-data.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope, directory} = original;
let dist, root, edition, guide, day, views, styleGuide, why;
const load = id => import(pathToFileURL(join(root, edition.staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js')))));
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-higher-'));
  root = join(dist, 'client', scope);
  const entry = join(dist, 'server/edition.mjs');
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), entry);
  await cp(new URL('client' + scope, kit), root, {recursive: true,
    filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  edition = (await import(pathToFileURL(entry))).default;
  [day, views, styleGuide, why] = await Promise.all(['day', 'views', 'conditions', 'reasons'].map(load));
  guide = JSON.parse(await readFile(new URL('client' + scope + 'data/guide.json', kit), 'utf8'));
  guide.species = (await load('places')).tripCatalog(guide.species);
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

const HOUR = 3600, date = '2026-12-26', slot = 7, start = Date.parse('2026-12-26T07:00:00-08:00') / 1000, now = start - 12 * HOUR;
const place = directory.ports.find(p => p.id === 'santa-barbara'), area = directory.areas.find(a => a.region === place.region);
const units = {wind_speed_10m: 'kn', wind_gusts_10m: 'kn', wind_direction_10m: '°', visibility: 'm', precipitation: 'mm',
  wave_height: 'ft', wave_period: 's', wave_direction: '°', swell_wave_height: 'ft', swell_wave_period: 's'};
const NOAA = {gfs_global: {wind_speed_10m: 4, wind_gusts_10m: 6, wind_direction_10m: 90, visibility: 9000, precipitation: 0},
  ncep_gfswave016: {wave_height: 2.3, wave_period: 10, wave_direction: 270, swell_wave_height: 2, swell_wave_period: 9}};
const CALM = {ecmwf_ifs025: {wind_speed_10m: 3, wind_gusts_10m: 5}, ecmwf_wam: {wave_height: 2, wave_period: 12}};
// Santa Barbara, December 26, 7 to 10 am: 2.3 ft in the NOAA model and 6.6 ft in ECMWF.
const ROUGH = {...CALM, ecmwf_wam: {wave_height: 6.6, wave_period: 12}};
/** A regional feed: one value per field and model, every hour. `edit(models)` changes it; `age` sets a model's run age in hours. */
function feed(second = CALM, edit = () => {}, age = {}, home = place) {
  const models = {};
  for (const [id, fields] of Object.entries({...NOAA, ...second})) {
    const issue = now - (age[id] ?? 6) * HOUR, first = Math.min(now, start) - 12 * HOUR, time = Array.from({length: 48}, (_, i) => first + i * HOUR);
    models[id] = {meta: {last_run_initialisation_time: issue, cycle_iso: new Date(issue * 1000).toISOString()},
      data: [{latitude: home.xy[1], longitude: home.xy[0], hourly_units: {time: 'unixtime', ...Object.fromEntries(Object.keys(fields).map(f => [f, units[f]]))},
        hourly: {time, ...Object.fromEntries(Object.entries(fields).map(([f, v]) => [f, time.map(() => v)]))}}]};
  }
  edit(models);
  return {region_id: home.region, requested_points: [[home.point, home.xy[1], home.xy[0]]], models};
}
const at = (models, id, field, hour, value) => { const {hourly} = models[id].data[0]; hourly[field][hourly.time.indexOf(start + hour * HOUR)] = value; };
const around = home => directory.areas.find(a => a.region === home.region);
const packOf = (forecast, home = place) => ({...project(around(home), [home, around(home)], forecast, null, now), zones: around(home).zones.map(zone => ({zone, checked: now, events: []})),
  shore: landZones.get(home.region).map(zone => ({zone, name: 'Coast ' + zone, checked: now, events: []}))});
function visit(forecast, mode = 'Boat', alerts = [], extra = {}, home = place) {
  const pack = {...packOf(forecast, home), ...extra};
  if (alerts.length) pack.zones[0].events = alerts;
  const target = mode === 'Shore' ? 'surfperch' : 'reef-fish';
  const ctx = {places: directory, place: home, area: around(home), guide, day: date, slot, now, pack, view: 'trip', mode, target, ...mode === 'Boat' ? {} : {styleGuide}};
  return {...ctx, r: day.outlook(ctx)};
}
const text = html => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('a day that ECMWF has rough is not called calm on Trip or Port', () => {
  const calm = visit(feed(CALM)), rough = visit(feed(ROUGH));
  assert.deepEqual([calm.r.title, calm.r.comfort, calm.r.comfortScore, calm.r.metrics.wave], ['Calmer at this point', 10, 10, 2.3]);
  assert.deepEqual([rough.r.title, rough.r.comfort, rough.r.comfortScore, rough.r.metrics.wave], ['Above comfort limits', null, 2, 6.6]);
  assert.match(text(views.trip(rough)), /Comfort 2 \/10 Poor.*Seas 6\.6 ft/);
  assert.match(text(views.port({...rough, view: 'port'})), /Seas 6\.6 ft/);
  assert.doesNotMatch(text(views.trip(rough)), /Calmer/);
  assert.ok(rough.r.fishing.score < calm.r.fishing.score, 'the fishing score reads the same seas');
});

test('the higher model is taken hour by hour for wind, gusts and seas, in either direction', () => {
  const rows = forecast => packOf(forecast).points[place.point].hours.filter(h => h[0] >= start && h[0] < start + 3 * HOUR);
  assert.deepEqual(rows(feed({ecmwf_ifs025: {wind_speed_10m: 26.6, wind_gusts_10m: 33}, ecmwf_wam: {wave_height: 8.4}}))[0].slice(1, 5), [26.6, 33, 90, 8.4]);
  assert.deepEqual(rows(feed(CALM))[0].slice(1), [4, 6, 90, 2.3, 10, 2, 9, 9000], 'a lower second model changes nothing');
  // One rough hour in the middle is enough.
  const one = feed(CALM, m => at(m, 'ecmwf_wam', 'wave_height', 1, 7));
  assert.deepEqual(rows(one).map(h => h[4]), [2.3, 7, 2.3]);
  assert.equal(visit(one).r.comfortScore, 2);
  // A gust below its own wind is not a reading, and it cannot raise the NOAA gust.
  assert.equal(rows(feed({...CALM, ecmwf_ifs025: {wind_speed_10m: 20, wind_gusts_10m: 12}}))[0][2], 6);
  // The shore wind reads the same two models.
  assert.deepEqual(packOf(feed({...CALM, ecmwf_ifs025: {wind_speed_10m: 18, wind_gusts_10m: 24}})).points[place.point].coast.find(r => r[0] === start), [start, 18, 24, 0]);
});

test('credits bind the unrounded wind and gust winners independently of direction and of each other', () => {
  const forecast = feed(CALM, m => {
    at(m, 'ecmwf_ifs025', 'wind_speed_10m', 0, 8.04);
    at(m, 'gfs_global', 'wind_speed_10m', 0, 8.03);
    at(m, 'gfs_global', 'wind_gusts_10m', 1, 11);
    at(m, 'ecmwf_ifs025', 'wind_speed_10m', 1, 4);
    at(m, 'ecmwf_ifs025', 'wind_gusts_10m', 2, 11);
    at(m, 'gfs_global', 'wind_speed_10m', 2, 4.1);
    at(m, 'ecmwf_ifs025', 'wind_speed_10m', 2, 4.1);
    at(m, 'ecmwf_ifs025', 'wind_gusts_10m', 3, 6);
  });
  const {r} = visit(forecast), {origins} = r.point;
  assert.deepEqual(r.rows.map(row => row.slice(1, 4)), [[8.04, 11, 90], [4, 11, 90], [4.1, 6, 90]]);
  assert.deepEqual([0, 1, 2].map(i => [origins[start + i * HOUR][0], origins[start + (i + 1) * HOUR][1]]), [[2, 1], [3, 2], [3, 3]]);
});

const seaRun = (height, period, otherHeight, otherPeriod, home = place) => feed(CALM, models => {
  for (const [id, h, p] of [['ncep_gfswave016', height, period], ['ecmwf_wam', otherHeight, otherPeriod]]) {
    const {hourly} = models[id].data[0];
    hourly.wave_height.fill(h);
    hourly.wave_period.fill(p);
  }
}, {}, home);

test('Humboldt Bay credits name each 9 am model, and can show peaks from separate hours', () => {
  const home = directory.ports.find(p => p.id === 'humboldt-bay');
  const replay = seaRun(12.77, 13.74, 11.01, 12.88, home);
  for (const [id, h1, h2, p1, p2] of [['ncep_gfswave016', 12.79, 13, 13.61, 13.57], ['ecmwf_wam', 11.11, 11.2, 12.7, 12.5]]) {
    at(replay.models, id, 'wave_height', 1, h1);
    at(replay.models, id, 'wave_height', 2, h2);
    at(replay.models, id, 'wave_period', 1, p1);
    at(replay.models, id, 'wave_period', 2, p2);
  }
  const credits = () => text(views.panel('sources', visit(replay, 'Boat', [], {}, home)));
  assert.match(credits(), /Departure window · Outside Humboldt Bay/);
  assert.match(credits(), /Seas 13 ft — NOAA GFS-Wave · .*9:00 am PT Shortest period 12\.5 s — ECMWF WAM · .*9:00 am PT/);
  at(replay.models, 'ncep_gfswave016', 'wave_height', 0, 13.25);
  assert.match(credits(), /Seas 13\.3 ft — NOAA GFS-Wave · .*7:00 am PT Shortest period 12\.5 s — ECMWF WAM · .*9:00 am PT/);
  at(replay.models, 'ecmwf_wam', 'wave_height', 0, 13.25);
  assert.match(credits(), /Seas 13\.3 ft — NOAA GFS-Wave \+ ECMWF WAM/);
});

test('Morro Bay on December 28 and every regional card name the extremes beside the readings', () => {
  for (const home of [directory.ports.find(p => p.id === 'morro-bay'), ...directory.areas]) {
    const ctx = visit(seaRun(8.14, 14.73, 9.26, 10.42, home), 'Boat', [], {}, home);
    assert.deepEqual(ctx.r.rows[0].slice(4, 8), [9.26, 10.42, 2, 9], home.id);
    for (const page of [views.trip(ctx), views.port({...ctx, view: 'port'}), views.panel('hours', ctx)]) {
      const copy = text(page);
      assert.match(copy, /9\.3.*10\.4/, home.id);
      assert.match(copy, /NOAA.*ECMWF.*shortest/i, home.id);
      assert.doesNotMatch(copy, /9\.3.*14\.7|Swell and period are NOAA only/);
    }
  }
});

test('an already open 241 Trip and Port retain both long-sea decisions on a new pack', async () => {
  // Import the exact modules used by app.0136f9fdc071c868.js, including its fishing score.
  const retained = name => import(pathToFileURL(join(root, name)));
  const old = await retained('day.963f4819f2aefbfa.js'), pages = await retained('views.f5887cdf309e97ab.js');
  const open = forecast => {
    const ctx = visit(forecast);
    return {...ctx, r: old.outlook(ctx)};
  };
  const reference = open(seaRun(3, 9, 2, 9)).r;
  for (const values of [[3, 16, 2, 9], [2, 9, 3, 16], [3, null, 3, 16], [3, 16, 2, null]]) {
    const forecast = seaRun(...values), older = open(forecast), latest = visit(forecast);
    assert.doesNotMatch(text(pages.trip(older)), /Period 16 s/);
    assert.doesNotMatch(text(pages.port({...older, view: 'port'})), /Period 16 s/);
    assert.doesNotMatch(text(pages.panel('hours', older)), /3 16 2 9/);
    assert.equal(older.r.comfortScore, null, 'the retained reader cannot rate this hour');
    assert.ok(!older.r.estimate && !older.r.metrics && !older.r.comfort, 'no fallback to a higher score');
    assert.deepEqual(older.r.rows[0].slice(4, 8), [null, null, 2, 9]);
    assert.match(text(pages.panel('hours', older)), /— — 2 9/);
    assert.ok(older.r.fishing.score < reference.fishing.score);
    assert.ok(older.r.fishing.score <= latest.r.fishing.score);
    assert.equal(old.matches(older.r, {target: older.target, wind: 10, wave: 3, comfort: 1, fishing: 0}, 'Boat'), false);
    assert.doesNotMatch(text(pages.trip(older)), /Calmer at this point/);
    assert.doesNotMatch(text(pages.port({...older, view: 'port'})), /Calmer at this point/);
    if (values.includes(null)) {
      assert.equal(latest.r.metrics, null);
      assert.equal(latest.r.estimate?.score, 2);
    } else assert.deepEqual([latest.r.metrics.period, latest.r.comfortScore], [9, 2]);
    assert.equal(older.r.point.hours.find(h => h[0] === start).length, 9);
  }
  const equal = open(seaRun(3, 16, 2, 16)).r;
  assert.deepEqual([equal.metrics.period, equal.comfortScore], [16, 2]);
  const withBackup = seaRun(3, 16, 2, 9);
  at(withBackup.models, 'gfs_global', 'wind_speed_10m', 8, null);
  const held = open(withBackup).r;
  assert.ok(held.point.backup?.length, 'a separate wind gap activated the backup');
  assert.ok(!held.backup && !held.estimate && !held.comfortScore, 'no fallback around the long-sea check');
  const morro = open(seaRun(8.14, 14.73, 9.26, 10.42));
  for (const page of [pages.trip(morro), pages.port({...morro, view: 'port'})])
    assert.match(text(page), /Seas 9\.3 ft Period 10\.4 s/);
});

test('separate peaks never create a long-period limit or hide either real model pair on Trip or a leg', async () => {
  for (const [a, b, c, d, over] of [[3, 16, 2, 9, true], [2, 9, 3, 16, true], [3, 9, 2, 16, false], [2, 16, 3, 9, false]]) {
    const forecast = seaRun(a, b, c, d), ctx = visit(forecast), {r} = ctx;
    assert.deepEqual([r.metrics.wave, r.metrics.period, r.comfortScore], [3, 9, over ? 2 : 5]);
    assert.equal(day.matches(r, {target: ctx.target, wind: 10, wave: 3, comfort: 1, fishing: 0}, 'Boat'), !over);
    if (over) assert.ok(why.comfortWhy(r, ctx).includes('seas of 3 ft every 16 seconds (' + (b === 16 ? 'NOAA' : 'ECMWF') + ')'));
    const leg = (await routeWeather(forecast)).field(place.xy, start);
    assert.deepEqual([leg.sea, leg.period, leg.over, leg.alone], [3, 9, over, false]);
  }
  const split = seaRun(2, 12, 2, 12);
  at(split.models, 'ecmwf_wam', 'wave_height', 0, 3);
  at(split.models, 'ncep_gfswave016', 'wave_period', 1, 16);
  at(split.models, 'ecmwf_wam', 'wave_period', 2, 7);
  const {r} = visit(split);
  assert.deepEqual([r.metrics.wave, r.metrics.period, r.comfortScore], [3, 7, 5]);
  assert.deepEqual(r.rows.map(h => h[5]), [12, 12, 7]);
});

test('a higher wave with an unknown period cannot borrow another forecast’s period', async () => {
  for (const bad of [0, null, 61, '8']) {
    const forecast = seaRun(2, 12, 2.4, bad), {r} = visit(forecast);
    assert.equal(r.rows[0][5], null);
    assert.equal(r.comfortScore, null);
    assert.equal((await routeWeather(forecast)).field(place.xy, start), null);
  }
  const older = visit(feed(CALM));
  delete older.r.point.second.seas;
  for (const page of [views.trip(older), views.panel('hours', older)]) {
    assert.match(text(page), /NOAA period only/);
    assert.doesNotMatch(text(page), /shortest period/);
  }
});

test('an hour that one model misses is unknown, never calm', () => {
  const drop = (id, field) => feed(CALM, m => at(m, id, field, 1, null));
  for (const [id, field] of [['ecmwf_wam', 'wave_height'], ['ecmwf_ifs025', 'wind_speed_10m'], ['ncep_gfswave016', 'wave_height'], ['gfs_global', 'wind_speed_10m']]) {
    const {r} = visit(drop(id, field));
    assert.deepEqual([r.comfort, r.comfortScore, r.title, r.reason], [null, null, 'Check before you go', 'Some hours or readings are missing.'], id);
    assert.ok(!(r.estimate?.score > 5), id);
  }
  // ECMWF never fills a NOAA gap in the rated rows.
  assert.equal(packOf(drop('ncep_gfswave016', 'wave_height')).points[place.point].hours.find(h => h[0] === start + HOUR)[4], null);
  // Whole model gone, one timestamp gone, past the end of the run, or a pack from before this change.
  const gone = {wam: feed(CALM, m => { m.ecmwf_wam = {error: 'down'}; }), ifs: feed(CALM, m => { delete m.ecmwf_ifs025; }),
    shifted: feed(CALM, m => { const h = m.ecmwf_wam.data[0].hourly, i = h.time.indexOf(start); h.time.splice(i, 1); h.wave_height.splice(i, 1); }),
    ended: feed(CALM, m => { m.ecmwf_wam.meta.data_end_time = start + HOUR; })};
  for (const [name, forecast] of Object.entries(gone)) assert.equal(visit(forecast).r.comfortScore, null, name);
  const old = visit(feed(CALM)); delete old.pack.points[place.point].second;
  assert.equal(day.outlook(old).comfortScore, null);
  // Charter comfort follows the same rule. A rough reading still counts with one model.
  assert.equal(visit(feed(CALM), 'Charter').r.comfortScore, 9);
  assert.deepEqual([visit(gone.wam, 'Charter').r.comfortScore, visit(gone.wam, 'Charter').r.title], [null, 'Ask the landing']);
  assert.equal(visit(feed(CALM, m => { m.ecmwf_wam = {error: 'down'}; m.ncep_gfswave016.data[0].hourly.wave_height.fill(6); })).r.comfortScore, 2);
});

test('a missing or unusable ECMWF gust is a gap, never a calm hour', () => {
  const gust = (value, hour = 1) => feed(CALM, m => at(m, 'ecmwf_ifs025', 'wind_gusts_10m', hour, value));
  const none = feed(CALM, m => { delete m.ecmwf_ifs025.data[0].hourly.wind_gusts_10m; }), unit = feed(CALM, m => { m.ecmwf_ifs025.data[0].hourly_units.wind_gusts_10m = 'km/h'; });
  const short = feed(CALM, m => { m.ecmwf_ifs025.data[0].hourly.wind_gusts_10m.pop(); });
  // Absent, below its own 3 kt wind, not a number, past the cap, a missing field, another unit, a short list.
  for (const [name, forecast] of Object.entries({absent: gust(null), 'below the wind': gust(2), text: gust('5'), 'past the cap': gust(251), 'no field': none, unit, short})) {
    const {r} = visit(forecast);
    assert.deepEqual([r.comfort, r.comfortScore, r.title, r.reason], [null, null, 'Check before you go', 'Some hours or readings are missing.'], name);
    assert.ok(!(r.estimate?.score > 5), name);
    assert.deepEqual([visit(forecast, 'Charter').r.comfortScore, visit(forecast, 'Charter').r.title], [null, 'Ask the landing'], name);
  }
  assert.equal(visit(gust(2, 5)).r.comfortScore, 10, 'an hour outside the trip does not matter');
  // A rough day stays rough on one model.
  assert.equal(visit(feed(ROUGH, m => at(m, 'ecmwf_ifs025', 'wind_gusts_10m', 1, null))).r.comfortScore, 2);
});

test('Charter names an old or incomplete comparison as the regional reader sends it', () => {
  const aged = (seconds, ids) => feed(CALM, m => { for (const id of ids) m[id].meta = {last_run_initialisation_time: now - seconds, cycle_iso: new Date((now - seconds) * 1000).toISOString()}; });
  const said = forecast => { const ctx = visit(forecast, 'Charter'); return [ctx.r.comfortScore, why.comfortWhy(ctx.r, ctx).split('. ')[0]]; };
  for (const ids of [['ecmwf_ifs025'], ['ecmwf_wam'], ['ecmwf_ifs025', 'ecmwf_wam']]) {
    assert.equal(said(aged(18 * HOUR, ids))[0], 9, ids.join());
    assert.deepEqual(said(aged(18 * HOUR + 1, ids)), [null, 'The second forecast is too old to compare'], ids.join());
  }
  // The list also holds an hour with a full ECMWF reading and an unusable NOAA gust. The words stay true there.
  const part = [null, 'We don’t have full readings from both forecasts for this time'], hole = (model, field, value = null) => feed(CALM, m => at(m, model, field, 1, value));
  for (const [name, forecast] of Object.entries({'no ECMWF': feed({}), 'no ECMWF seas': feed({ecmwf_ifs025: CALM.ecmwf_ifs025}), 'no ECMWF wind': feed({ecmwf_wam: CALM.ecmwf_wam}),
    'one hour of seas': hole('ecmwf_wam', 'wave_height'), 'one ECMWF gust': hole('ecmwf_ifs025', 'wind_gusts_10m'), 'one NOAA gust': hole('gfs_global', 'wind_gusts_10m', 2)})) assert.deepEqual(said(forecast), part, name);
  // A missing NOAA reading is a gap in the main forecast.
  assert.deepEqual(said(hole('ncep_gfswave016', 'wave_height')), [null, 'No comfort score doesn’t mean calm water']);
});

const GUST = 'wind_gusts_10m';
test('a NOAA gust below its own wind is a gap too, never a calm hour', () => {
  // NOAA has 4 kt of wind. The ECMWF hour is complete, so only the NOAA gust is in question.
  const gust = (value, hour = 1, second = CALM) => feed(second, m => at(m, 'gfs_global', GUST, hour, value));
  for (const value of [2, 0, 3.9]) {
    const {r, ...ctx} = visit(gust(value));
    assert.deepEqual([r.compared, r.comfort, r.comfortScore, r.title, r.reason], [false, null, null, 'Check before you go', 'Some hours or readings are missing.'], String(value));
    // The readings stay on the page. The verdict is held on both pages, in the watch and for a charter.
    assert.deepEqual([r.metrics.wind, r.metrics.wave], [4, 2.3]);
    for (const html of [views.trip({...ctx, r}), views.port({...ctx, r, view: 'port'})]) { assert.doesNotMatch(text(html), /Calmer/); assert.match(text(html), /Check before you go/); }
    assert.ok(!(r.estimate?.score > 5));
    assert.equal(day.matches(r, {target: 'reef-fish', wind: 10, wave: 4, comfort: 1, fishing: 0}, 'Boat'), false);
    assert.deepEqual([visit(gust(value), 'Charter').r.comfortScore, visit(gust(value), 'Charter').r.title], [null, 'Ask the landing']);
  }
  assert.deepEqual(day.timeline(visit(gust(2))).filter(h => h.t >= start && h.t < start + 3 * HOUR).map(h => h.comfort), [null, null, 10],
    'a bad gust holds the hour it ends, and the hour of its row, whose list does not say which reading is missing');
  // A gust equal to its wind is a reading in either model, and so is a still hour. An hour outside the trip does not matter.
  assert.equal(visit(gust(4)).r.comfortScore, 10);
  assert.equal(visit(feed({...CALM, ecmwf_ifs025: {wind_speed_10m: 3, wind_gusts_10m: 3}})).r.comfortScore, 10);
  assert.equal(visit(feed({...CALM, ecmwf_ifs025: {wind_speed_10m: 0, wind_gusts_10m: 0}}, m => { for (const f of ['wind_speed_10m', GUST]) m.gfs_global.data[0].hourly[f].fill(0); })).r.comfortScore, 10);
  assert.equal(visit(gust(2, 5)).r.comfortScore, 10);
  // Rough or bumpy in the other model still counts.
  assert.equal(visit(gust(2, 1, ROUGH)).r.comfortScore, 2);
  assert.equal(visit(gust(2, 1, {...CALM, ecmwf_ifs025: {wind_speed_10m: 8, wind_gusts_10m: 9}})).r.comfortScore, 5);
});

test('a model is compared up to and including the end of its run, on Trip and on a route', async () => {
  // The rule of the port page and the map: the last hour is read, one second less is not. The window is start to start + 2 h.
  // The gust of the last hour is dated an hour later, so a wind run has to reach start + 3 h. A wave run does not.
  const last = start + 2 * HOUR, ends = (id, end) => feed(CALM, m => { m[id].meta.data_end_time = end; });
  for (const [id, due] of [['ecmwf_ifs025', last + HOUR], ['ecmwf_wam', last], ['gfs_global', last + HOUR], ['ncep_gfswave016', last]]) {
    const route = async end => (await routeWeather(ends(id, end))).field?.(place.xy, last), noaa = !id.startsWith('ecmwf');
    for (const [name, after] of Object.entries({'at the end': 0, later: HOUR, 'no end': undefined, 'null end': null, 'text end': String(start)})) {
      const end = Number.isFinite(after) ? due + after : after;
      assert.equal(visit(ends(id, end)).r.comfortScore, 10, id + ' ' + name);
      assert.equal((await route(end)).alone, false, id + ' ' + name);
    }
    for (const short of [1, HOUR]) {
      const end = due - short;
      assert.equal(visit(ends(id, end)).r.comfortScore, null, id);
      // Past the NOAA run there is no reading to route on. Past the ECMWF run the NOAA reading is on its own.
      if (noaa) assert.equal(await route(end), null, id);
      else assert.equal((await route(end)).alone, true, id);
    }
  }
  // Hours past the end do not raise the seas either.
  assert.equal((await routeWeather(feed(ROUGH, m => { m.ecmwf_wam.meta.data_end_time = last - 1; }))).field(place.xy, last).sea, 2.3);
});

test('the shore rows name the hours whose wind or next gust was not compared', () => {
  // Peak gusts at the end of an hour cover that hour. test_guest_editions.mjs checks what Shore comfort does with the list.
  const gaps = edit => packOf(feed(CALM, edit)).points[place.point].second.coast.filter(t => t >= start && t < start + 4 * HOUR).map(t => (t - start) / HOUR);
  assert.deepEqual(gaps(), []);
  assert.deepEqual(gaps(m => at(m, 'ecmwf_ifs025', 'wind_speed_10m', 1, null)), [1], 'wind at 1 cannot invalidate the gust of hour 0');
  assert.deepEqual(gaps(m => at(m, 'ecmwf_ifs025', 'wind_gusts_10m', 2, null)), [1]);
  assert.deepEqual(gaps(m => at(m, 'ecmwf_ifs025', 'wind_gusts_10m', 2, 2)), [1], 'a gust below its own wind');
  assert.deepEqual(gaps(m => at(m, 'gfs_global', GUST, 2, 2)), [1], 'a NOAA gust below its own wind');
  assert.deepEqual(gaps(m => at(m, 'gfs_global', GUST, 2, 4)), [], 'a gust equal to its wind');
  assert.deepEqual(gaps(m => { m.ecmwf_ifs025.meta.data_end_time = start + 3 * HOUR; }), [3], 'the gust after the last hour of the run');
  assert.deepEqual(gaps(m => { m.ecmwf_ifs025 = {error: 'down'}; }), [0, 1, 2, 3]);
  assert.deepEqual(gaps(m => { m.ecmwf_wam = {error: 'down'}; }), [], 'offshore seas say nothing about the wind on the beach');
});

const iso = t => new Date(t * 1000).toISOString();
test('shore and dive comfort are limited when either model has no usable gust', async t => {
  const home = directory.ports.find(p => p.id === 'port-san-luis');
  t.mock.method(globalThis, 'fetch', async () => Response.json({schema_version: 1, source_id: 'cdip-mop', region_id: home.region, generated_at: iso(now),
    sources: [{id: 'cdip-SL165', issuedAt: iso(now), kind: 'forecast', outcome: 'ok'}],
    nearshore: [{id: 'SL165', name: 'Port San Luis', lat: 35.16219, lon: -120.74368, sourceId: 'cdip-SL165', issuedAt: iso(now), fetchedAt: iso(now),
      hours: Array.from({length: 8}, (_, i) => ({at: iso(start - start % 10800 + (i - 2) * 10800), waveFt: 1, periodS: 9, directionDeg: 230, qualityFlag: 1, secondaryFlag: 0}))}]}));
  await new Promise(done => styleGuide.load(home, 'Shore', now, done));
  const trip = edit => ['Shore', 'Spearfishing'].map(mode => { const {r} = visit(feed(CALM, edit, {}, home), mode, [], {}, home); return [r.comfortScore, r.style.detail]; });
  const full = [[10, 'Nearshore'], [7, 'Surface only']], limited = [[5, 'Limited data'], [5, 'Limited data']];
  assert.deepEqual(trip(), full);
  for (const id of ['gfs_global', 'ecmwf_ifs025']) {
    // The gust at the end of an hour covers that hour, so the one at the start of the visit is not part of it.
    assert.deepEqual([0, 1, 3, 4].map(hour => trip(m => at(m, id, GUST, hour, 2))), [full, limited, limited, full], id);
    assert.deepEqual(trip(m => at(m, id, GUST, 1, m[id].data[0].hourly.wind_speed_10m[0])), full, id + ' gust equal to its wind');
  }
  assert.deepEqual(trip(m => { m.ecmwf_ifs025.meta.data_end_time = start + 3 * HOUR; }), full);
  assert.deepEqual(trip(m => { m.ecmwf_ifs025.meta.data_end_time = start + 3 * HOUR - 1; }), limited);
});

test('an old ECMWF run can make a day rougher but cannot vouch for a calm one', () => {
  const age = hours => ({ecmwf_ifs025: hours, ecmwf_wam: hours});
  assert.equal(visit(feed(CALM, undefined, age(18))).r.comfortScore, 10);
  assert.equal(visit(feed(CALM, undefined, age(19))).r.comfortScore, null);
  const rough = visit(feed(ROUGH, undefined, age(19)));
  assert.deepEqual([rough.r.comfortScore, rough.r.metrics.wave], [2, 6.6]);
  assert.match(text(views.trip(rough)), /NOAA GFS \+ ECMWF · oldest run 19h old/);
  const about = text(views.panel('sources', rough));
  assert.match(about, /higher of the NOAA and ECMWF readings each hour/);
  assert.match(about, /based on data and products of the European Centre/);
  assert.doesNotMatch(about, /one model family/);
});

test('a Fishing score read from one model is limited data, and an older run that still counts is not', () => {
  const age = hours => ({ecmwf_ifs025: hours, ecmwf_wam: hours});
  for (const mode of ['Boat', 'Charter']) {
    const fishing = (second, edit, old) => visit(feed(second, edit, old), mode).r.fishing, calm = fishing(CALM), rough = fishing(ROUGH);
    assert.deepEqual([calm.partial, calm.cap, rough.partial, rough.score < calm.score], [false, 10, false, true], mode);
    const kept = visit(feed(ROUGH), mode), {windAt, seaAt, hours} = kept.pack.points[place.point];
    kept.pack.points[place.point] = {windAt, seaAt, hours}; // a download from before both models were read
    const lost = {
      'no ECMWF at all': fishing(ROUGH, m => { delete m.ecmwf_ifs025; delete m.ecmwf_wam; }), 'no ECMWF waves': fishing(ROUGH, m => { m.ecmwf_wam = {error: 'HTTP 503'}; }),
      'one hour without its wind': fishing(ROUGH, m => at(m, 'ecmwf_ifs025', 'wind_speed_10m', 1, null)), 'one hour without its seas': fishing(ROUGH, m => at(m, 'ecmwf_wam', 'wave_height', 2, null)),
      'a run that ends too soon': fishing(ROUGH, m => { m.ecmwf_wam.meta.data_end_time = start; }), 'a run over 36 hours old': fishing(ROUGH, undefined, age(37)), 'an old download': day.outlook(kept).fishing,
    };
    // Without the rough reading the page cannot know the day is rough. It says so, and stays below the day both models call calm.
    for (const [name, got] of Object.entries(lost)) assert.deepEqual([got.partial, got.cap, got.score < calm.score], [true, 4, true], `${mode}, ${name}: ${got.score} against ${calm.score}`);
    // The sentence under the score names it, on a calm day too.
    for (const second of [CALM, ROUGH]) assert.match(why.fishingWhy(visit(feed(second, m => { delete m.ecmwf_ifs025; delete m.ecmwf_wam; }), mode).r, {mode}), /missing/i, mode);
    // ECMWF runs twice a day and comes about 8 hours late, so 18 to 21 hours is a normal age.
    for (const hours of [18, 19, 21, 36]) assert.deepEqual([fishing(CALM, undefined, age(hours)), fishing(ROUGH, undefined, age(hours))], [calm, rough], `${mode}, run ${hours} h old`);
  }
});

test('the backup readings keep the higher model where both have the hour', () => {
  // NOAA wind is down, so the backup lends the ECMWF wind. The seas next to it must not be the lower ones.
  const {r} = visit(feed(ROUGH, m => { m.gfs_global = {error: 'down'}; }));
  assert.equal(r.backup.seas, 6.6);
  assert.equal(r.title, 'Above comfort limits');
  assert.equal(visit(feed(CALM, m => { m.gfs_global = {error: 'down'}; })).r.backup.seas, 2.3);
});

test('a shore trip says it has no surf height and shows the seas offshore', () => {
  const shore = visit(feed({...CALM, ecmwf_wam: {wave_height: 8.9}}), 'Shore');
  assert.equal(shore.r.title, 'Check the breakers');
  assert.match(shore.r.reason, /check surf at the entry\. Offshore seas up to 8\.9 ft\.$/);
  for (const html of [views.trip(shore), views.port({...shore, view: 'port'})])
    assert.match(text(html), /Waves — ft.*Nearshore waves unavailable\. Offshore seas( \([\d.]+ mi away\))? up to 8\.9 ft/);
  // A missing hour offshore is a gap too, not the highest of the rest.
  const gap = visit(feed(CALM, m => at(m, 'ncep_gfswave016', 'wave_height', 1, null)), 'Shore');
  assert.match(gap.r.reason, /Offshore seas unavailable\.$/);
});

test('the most serious alert leads, in one readable sentence', async () => {
  const alert = (name, from = start - HOUR) => ({name, from, until: start + 9 * HOUR, expires: start + 9 * HOUR});
  const small = alert('Small Craft Advisory', start - 5 * HOUR), gale = alert('Gale Warning');
  for (const list of [[small, gale], [gale, small]]) {
    const {r} = visit(feed(), 'Boat', list);
    assert.equal(r.reason, 'The Gale Warning and Small Craft Advisory make this a poor time to head out by boat.');
    assert.deepEqual(r.warnings.map(w => w.name), ['Gale Warning', 'Small Craft Advisory']);
  }
  assert.equal(visit(feed(), 'Boat', [gale]).r.reason, 'The Gale Warning makes this a poor time to head out by boat.');
  assert.match(visit(feed(), 'Boat', [alert('Gale Watch'), small, gale]).r.reason, /^The Gale Warning, Small Craft Advisory and Gale Watch make/);
  assert.match(visit(feed(), 'Charter', [small, gale]).r.reason, /about the Gale Warning and Small Craft Advisory before/);
  // An expired bulletin stays behind a current one, as before.
  assert.equal(visit(feed(), 'Boat', [{...gale, expires: now - 1}, small]).r.warnings[0].name, 'Small Craft Advisory');
  // Spanish keeps its reviewed sentence.
  const {useSpanish} = await load('ui');
  try {
    useSpanish(await load('spanish'));
    assert.match(visit(feed(), 'Boat', [small, gale]).r.reason, /^Con esta alerta \(Aviso de galerna · Advertencia para embarcaciones pequeñas\)/);
  } finally { useSpanish(undefined); }
  // The order is the site's own.
  const names = ['Tsunami Warning', 'Special Marine Warning', 'Storm Warning', 'Tsunami Advisory', 'Tsunami Watch', 'Gale Warning', 'Hazardous Seas Warning',
    'High Surf Warning', 'Small Craft Advisory', 'High Surf Advisory', 'Hurricane Force Wind Watch', 'Storm Watch', 'Gale Watch', 'Beach Hazards Statement'];
  const site = names.toReversed().sort((a, b) => bySeriousness({event: a}, {event: b}));
  assert.deepEqual(names.toReversed().map(name => ({name})).sort(day.worstFirst).map(e => e.name), site);
});

test('the saved forecast needs exactly one gust at the end of the last hour', async () => {
  const {assess} = await load('trip-pack'), weather = packOf(feed());
  const trip = {start, day: date, slot, mode: 'Boat', region: place.region, point: place.point, zones: area.zones};
  const hours = weather.points[place.point].hours, last = hours.find(h => h[0] === start + 3 * HOUR);
  const gaps = () => assess({weather}, trip, now).find(r => r.id === 'forecast').notes.some(s => /wind and sea/.test(s));
  const hidden = packOf(seaRun(3, 16, 2, 9));
  const notes = pack => assess({weather: pack}, trip, now).find(r => r.id === 'forecast').notes;
  assert.equal(notes(hidden).some(s => /wind and sea/.test(s)), false, 'the current saved trip reads both periods');
  assert.ok(notes(packOf(seaRun(3, 16, 2, null))).some(s => /wind and sea/.test(s)));
  hours.find(h => h[0] === start)[2] = null;
  assert.equal(gaps(), false);
  hours.push(last);
  assert.equal(gaps(), true);
  hours.pop();
  last[2] = null;
  assert.equal(gaps(), true);
});

test('the share picture leads with the most serious alert and the higher seas', () => {
  const input = decodeCard(new URL(`https://skippercast.com/?place=santa-barbara&card=Boat.${date}.${slot}.reef-fish`), directory);
  const pack = visit(feed(ROUGH)).pack;
  assert.match(cardOutlook(input, pack, now).note, /Seas to 6\.6 ft/);
  const last = pack.points[place.point].hours.find(r => r[0] === start + 3 * HOUR);
  last[2] = null;
  assert.doesNotMatch(cardOutlook(input, pack, now).note, /Seas to/);
  const alert = (name, from) => ({name, from, until: start + 9 * HOUR, expires: start + 9 * HOUR});
  pack.zones[0].events = [alert('Small Craft Advisory', start - 5 * HOUR), alert('Gale Warning', start + HOUR)];
  assert.match(cardOutlook(input, pack, now).note, /^Gale Warning · Small Craft Advisory/);
});

test('a coastal return uses the arriving point gust, not the next coastal gust', () => {
  const pack = packOf(feed(CALM)), point = pack.points[place.point], end = start + 3 * HOUR;
  const arriving = point.hours.find(row => row[0] === end);
  const next = point.coast.find(row => row[0] === end);
  const shore = decodeCard(new URL(`https://skippercast.com/?place=santa-barbara&card=Shore.${date}.${slot}.reef-fish`), directory);
  // The picture decoder currently only accepts Boat plans in public URLs.
  // Exercise the outlook's return rule directly with both coastal contexts.
  for (const mode of ['Shore', 'Spearfishing']) {
    const plan = {...shore, mode, order: 'A'};
    arriving[2] = 12; next[2] = null;
    assert.match(cardOutlook(plan, pack, now).note, /^Wind to /, mode);
    arriving[2] = null; next[2] = 12;
    assert.doesNotMatch(cardOutlook(plan, pack, now).note, /^Wind to /, mode);
  }
});

test('opening a shared trip or route lists every alert, also those its picture had no room for', async () => {
  const alert = name => ({name, from: start, until: start + 9 * HOUR, expires: start + 9 * HOUR});
  const names = ['Small Craft Advisory', 'High Surf Advisory', 'Gale Warning', 'Tsunami Warning', 'Storm Warning', 'Hazardous Seas Warning', 'Beach Hazards Statement',
    'Hurricane Force Wind Warning', 'Special Marine Warning', 'Tsunami Advisory', 'Tsunami Watch', 'Storm Watch'];
  // The beach statement has its name on a trip that reads land zones. Elsewhere it stays a general alert.
  const lead = /^Tsunami Warning · Marine alert · Hurricane Force Wind Warning\nSpecial Marine Warning · .*More alerts$/s;
  const ashore = /^Tsunami Warning · Hurricane Force Wind Warning\nSpecial Marine Warning · .*More alerts$/s;
  const link = query => decodeCard(new URL(`https://skippercast.com/?place=santa-barbara&${query}`), directory);
  for (const mode of ['Boat', 'Charter', 'Shore', 'Spearfishing']) {
    const land = mode === 'Shore' || mode === 'Spearfishing', shore = [{zone: 'CAZ349', name: 'Santa Barbara coast', checked: now, events: names.map(alert)}];
    const trip = visit(feed(), mode, land ? [] : names.map(alert), land ? {shore} : {});
    const input = link(`card=${mode}.${date}.${slot}.${trip.target}`), [zone] = land ? trip.pack.shore : trip.pack.zones;
    assert.match(cardOutlook(input, trip.pack, now).note, land ? ashore : lead, mode);
    // With an expired bulletin beside them, the picture also keeps its recheck cue.
    const old = {...zone, events: [{...alert('Gale Watch'), expires: now - 1}, ...zone.events]};
    assert.match(cardOutlook(input, {...trip.pack, [land ? 'shore' : 'zones']: [old]}, now).note, /^Tsunami Warning · .* · More alerts · Recheck(?: alerts)?$/s, mode);
    assert.equal(trip.r.warnings[0].name, 'Tsunami Warning');
    for (const name of names) assert.ok(text(views.trip(trip)).includes(name), `${mode} ${name}`);
  }
  // A planned route also lists the alert that starts as it returns.
  const {boatNotice, itineraryKey} = await load('itinerary'), back = 12, ramp = ramps.find(([port]) => port === place.id)[1];
  const late = {...alert('Gale Watch'), from: start + (back - slot) * HOUR};
  const plan = {...visit(feed(), 'Boat', [...names.map(alert), late]), view: 'map', heat: true};
  plan.itinerary = {key: itineraryKey(plan), notice: boatNotice, back, shown: true, route: {complete: false}};
  const input = link(`view=map&layer=species&plan=v1-${ramp}-${back}-12-A-1ec9y1nx&card=Boat.${date}.${slot}.reef-fish`);
  assert.equal(input.order, 'A');
  assert.match(cardOutlook(input, plan.pack, now).note, lead);
  const listed = text(views.warnings(plan)).split('Other times')[0];
  for (const name of [...names, late.name]) assert.ok(listed.includes(name), `route ${name}`);
});

test('sharing a trip read from one model does not call it calm', async () => {
  const {copy} = await load('share-image'), input = decodeCard(new URL(`https://skippercast.com/?place=santa-barbara&card=Boat.${date}.${slot}.reef-fish`), directory);
  const shared = ctx => { const {condition, comfort, comfortLabel, message} = copy(ctx); return [condition, comfort, comfortLabel, message]; };
  assert.deepEqual(shared(visit(feed(CALM))), ['Calmer at this point', 10, 'Comfort', 'Check warnings, harbor entrance and return route.']);
  const held = ['Check before you go', 5, 'Est. comfort', 'Some hours or readings are missing.'];
  // The edition the server keeps for an outage has these four fields only, like a pack from before the comparison.
  const old = visit(feed(CALM)), {windAt, seaAt, hours, backup} = old.pack.points[place.point];
  old.pack.points[place.point] = {windAt, seaAt, hours, backup}; old.r = day.outlook(old);
  const cases = {'low NOAA gust': visit(feed(CALM, m => at(m, 'gfs_global', GUST, 1, 2))), 'low ECMWF gust': visit(feed(CALM, m => at(m, 'ecmwf_ifs025', GUST, 1, 2))),
    'run over': visit(feed(CALM, m => { m.ecmwf_wam.meta.data_end_time = start; })), 'a kept edition': old};
  for (const [name, ctx] of Object.entries(cases)) {
    assert.deepEqual(shared(ctx), held, name);
    // The link's card gives the readings and no verdict.
    assert.equal(cardOutlook(input, ctx.pack, now).note, 'Wind to 4 kt · Seas to 2.3 ft · Check alerts', name);
  }
});

/** The route's own weather, read as the app reads it: the forecast and a small steady surface current around `at`, as WCOFS publishes it. */
async function routeWeather(forecast, [lon, lat] = place.xy, region = place.region) {
  const {readWeather, weatherField} = await load('transit'), saved = now;
  const id = 'wcofs-surface-forecast', fields = ['latitude', 'longitude', 'u_mps', 'v_mps'], frames = [0, 1, 2, 3, 4].map(i => start - start % 10800 + i * 10800);
  const [west, south] = [lon, lat].map(n => Math.floor(n / .04 + 1e-6) * .04 - .08), bounds = [west - .02, south - .02, west + .22, south + .22];
  const cells = Array.from({length: 25}, (_, n) => [south + Math.floor(n / 5) * .04 + .02, west + (n % 5) * .04 + .02, .05, .05]);
  const tile = JSON.stringify({schema_version: 1, region_id: region, layer_id: id, bounds, fields, resolution_degrees: [.04, .04], frames: frames.map(time => ({time, cells}))});
  const sha256 = createHash('sha256').update(tile).digest('hex'), path = `habitat-tiles/${id}--0-0-${sha256.slice(0, 16)}.json`;
  const dynamics = JSON.stringify({schema_version: 1, region_id: region, sources: {[id]: {status: 'ok', data_retrieved_at: iso(saved)}}, layers: {[id]: {id, status: 'ok', kind: 'forecast',
    surface_only: true, max_age_hours: 36, issued_at: iso(now - 3 * HOUR), resolution_degrees: [.04, .04], fields, frames: frames.map(time => ({time, valid_cells: 25})), tiles: [{path, sha256, bounds, bytes: tile.length}]}}});
  // The feed says it is in UTC. An edit can say otherwise.
  for (const {data = []} of Object.values(forecast.models)) for (const cell of data) cell.utc_offset_seconds ??= 0;
  for (const {hourly, hourly_units: names} of forecast.models.ncep_gfswave016.data) {
    hourly.swell_wave_direction = hourly.time.map(() => 270); names.swell_wave_direction = '°';
  }
  const get = async url => new Response(url.startsWith('/api/forecast') ? JSON.stringify({...forecast, retrieved: saved * 1000}) : url.endsWith('habitat-dynamics.json') ? dynamics : tile);
  const data = await readWeather(region, [lon - .06, lat - .06, lon + .06, lat + .06], start, now, get);
  return {field: weatherField(data), expires: data?.expires};
}

test('a leg cannot take wind at one point and seas at another', async () => {
  const forecast = feed(CALM), [x, y] = place.xy;
  forecast.requested_points.push(['beside', y, x + .09]);
  for (const model of Object.values(forecast.models)) {
    const cell = model.data[0];
    model.data.push({...structuredClone(cell), longitude: x + .09});
  }
  // A coastal grid can return the same wind point and a different sea point.
  for (const id of ['ncep_gfswave016', 'ecmwf_wam']) {
    const cells = forecast.models[id].data;
    cells[0].longitude = x - .08;
    cells[0].hourly.wave_height[0] = 8;
    cells[1].longitude = x + .01;
  }
  const {field} = await routeWeather(forecast);
  assert.equal(field(place.xy, start), null);
});

test('a boat route reads the higher model on every leg', async () => {
  const sample = async (second, edit, age) => (await routeWeather(feed(second, edit, age))).field?.(place.xy, start);
  const pick = s => [s.wind, s.gust, s.sea, s.over, s.alone];
  assert.deepEqual(pick(await sample(CALM)), [4, 6, 2.3, false, false]);
  assert.deepEqual(pick(await sample(ROUGH)), [4, 6, 6.6, true, false]);
  assert.deepEqual(pick(await sample({...CALM, ecmwf_ifs025: {wind_speed_10m: 18, wind_gusts_10m: 24}})), [18, 24, 2.3, true, false]);
  // ECMWF cannot stand in for a missing NOAA hour.
  assert.equal(await sample(ROUGH, m => at(m, 'ncep_gfswave016', 'wave_height', 0, null)), null);
  // A leg on one model alone is marked, so the plan cannot call it checked. A gust below its own wind is no reading.
  for (const edit of [m => { m.ecmwf_wam = {error: 'down'}; }, m => { delete m.ecmwf_ifs025; }, m => at(m, 'ecmwf_ifs025', GUST, 1, null), m => at(m, 'ecmwf_ifs025', GUST, 1, 2),
    m => { const old = now - 19 * HOUR; m.ecmwf_wam.meta = {last_run_initialisation_time: old, cycle_iso: iso(old)}; }]) assert.deepEqual(pick(await sample(CALM, edit)), [4, 6, 2.3, false, true]);
  // The NOAA gust is held to the same rule, before the ECMWF gust can cover for it. A gust equal to its wind is a reading.
  // The gust of the first hour is dated at its end, hour 1.
  assert.deepEqual(pick(await sample(CALM, m => at(m, 'gfs_global', GUST, 1, 2))), [4, 5, 2.3, false, true]);
  assert.deepEqual(pick(await sample(CALM, m => at(m, 'gfs_global', GUST, 1, 4))), [4, 5, 2.3, false, false]);
  assert.deepEqual(pick(await sample(CALM, m => at(m, 'ecmwf_ifs025', GUST, 1, 3))), [4, 6, 2.3, false, false]);
  assert.deepEqual(pick(await sample({...CALM, ecmwf_ifs025: {wind_speed_10m: 20, wind_gusts_10m: 12}})), [20, 6, 2.3, true, true], 'its gust cannot raise the NOAA gust, its wind still counts');
  assert.equal((await sample(ROUGH, m => at(m, 'gfs_global', GUST, 1, 2))).over, true, 'rough on one model is still rough');
  // The answer lasts no longer than the run that vouched for it.
  assert.equal((await routeWeather(feed(CALM, undefined, {ecmwf_wam: 15}))).expires, now + 3 * HOUR);
  assert.equal((await routeWeather(feed(CALM, undefined, {ecmwf_wam: 19}))).expires, now + 6 * HOUR, 'an old run vouched for nothing');
});

test('a route compares an hour exactly when Trip does, whatever is wrong with the feed', async () => {
  // Trip reads the feed on the server and a route reads it in the browser. Neither may accept what the other refuses.
  const ifs = m => m.ecmwf_ifs025, wam = m => m.ecmwf_wam, cell = m => m.data[0];
  const faults = {
    // Both take the gust of the first hour from hour 1.
    none: () => {}, 'no gust': m => at(m, 'ecmwf_ifs025', GUST, 1, null), 'no wind': m => at(m, 'ecmwf_ifs025', 'wind_speed_10m', 0, null), 'no seas': m => at(m, 'ecmwf_wam', 'wave_height', 0, null),
    'gust below wind': m => at(m, 'ecmwf_ifs025', GUST, 1, 2), 'NOAA gust below wind': m => at(m, 'gfs_global', GUST, 1, 2), 'negative gust': m => at(m, 'ecmwf_ifs025', GUST, 1, -1),
    'gust past its cap': m => at(m, 'ecmwf_ifs025', GUST, 1, 251), 'seas past their cap': m => at(m, 'ecmwf_wam', 'wave_height', 0, 126), 'gust unit': m => { cell(ifs(m)).hourly_units[GUST] = 'km/h'; },
    'wave unit': m => { cell(wam(m)).hourly_units.wave_height = 'm'; }, 'no gust list': m => { delete cell(ifs(m)).hourly[GUST]; }, 'short gust list': m => { cell(ifs(m)).hourly[GUST].pop(); },
    'short wave list': m => { cell(wam(m)).hourly.wave_height.pop(); }, 'model down': m => { m.ecmwf_wam = {error: 'down'}; }, 'model absent': m => { delete m.ecmwf_ifs025; },
    'cell elsewhere': m => { cell(wam(m)).latitude += .4; }, 'cell without a place': m => { delete cell(ifs(m)).longitude; }, 'another time zone': m => { cell(ifs(m)).utc_offset_seconds = 3600; },
    'time unit': m => { cell(wam(m)).hourly_units.time = 'iso8601'; }, 'times out of order': m => { cell(wam(m)).hourly.time.reverse(); }, 'another cycle': m => { ifs(m).meta.cycle_iso = iso(now); },
    'run from the future': m => { ifs(m).meta = {last_run_initialisation_time: now + HOUR, cycle_iso: iso(now + HOUR)}; }, 'no run time': m => { wam(m).meta = {}; }, 'too many points': m => { wam(m).data.push(cell(wam(m))); },
    'run over': m => { wam(m).meta.data_end_time = start - 1; }, 'run ends now': m => { wam(m).meta.data_end_time = start; }
  };
  const compared = {};
  for (const [name, edit] of Object.entries(faults)) {
    const forecast = feed(CALM, edit), {field} = await routeWeather(forecast);
    compared[name] = day.assess(visit(forecast), start, 1).compared;
    assert.equal(!field(place.xy, start).alone, compared[name], name);
  }
  assert.deepEqual(Object.keys(compared).filter(name => compared[name]), ['none', 'run ends now']);
});

test('a leg read from a cell without a comparison leaves the boat plan open, out or back', async () => {
  const home = directory.ports.find(p => p.id === 'port-san-luis'), [{orderDay, launches, chartGrid, routeCard, tripHours}, {locationOf}, {limitsFor}] =
    await Promise.all(['itinerary', 'plotter', 'map'].map(load));
  const chartData = async suffix => JSON.parse(await readFile(new URL('client' + scope + 'maps/morro-bay' + suffix + '.json', kit), 'utf8'));
  const [chart, habitat] = await Promise.all(['', '.habitat'].map(chartData)), leave = start + 3 * HOUR;
  chart.limits = await limitsFor(chart.frame);
  const grid = chartGrid(chart, habitat, leave), launch = launches(home.id)[0];
  const marks = [{letter: 'A', x: 1692, y: 1229, xy: locationOf([1692, 1229], chart.frame)}];
  // Two cells answer: the port's own, which the stops read, and one beside the run, which the legs read.
  const plan = async (edit = () => {}) => {
    const forecast = feed(CALM, undefined, {}, home);
    for (const model of Object.values(forecast.models)) model.data.push({...structuredClone(model.data[0]), latitude: launch.outer[1], longitude: launch.outer[0]});
    forecast.requested_points.push(['beside', launch.outer[1], launch.outer[0]]);
    edit(Object.fromEntries(Object.entries(forecast.models).map(([id, {data}]) => [id, {data: [data[1]]}])));
    const ctx = visit(forecast, 'Boat', [], {}, home);
    ctx.slot = 10; ctx.r = day.outlook(ctx);
    const weather = await routeWeather(forecast, launch.outer, home.region), setup = {grid, start: leave, back: leave + 5 * HOUR, speed: 12, ...weather};
    const due = hours => orderDay({...setup, back: leave + hours * HOUR}, launch, marks, tripHours(ctx))[0], route = due(5);
    assert.equal(ctx.r.comfort, 10, 'the stops read the other cell');
    return {route, due, card: text(routeCard(setup, launch, route))};
  };
  const seen = r => [r.complete, r.over, r.comparison, r.missingWeather, r.legs.map(l => l.comfort !== null)];
  const good = await plan();
  assert.deepEqual(seen(good.route), [true, false, false, false, [true, true]]);
  assert.match(good.card, /Back around/);
  const [out, back] = good.route.legs.map(l => [Math.floor(l.begin / HOUR), Math.floor((l.end - 1) / HOUR)].map(h => h * HOUR));
  assert.ok(out[1] < back[0], 'the two legs use different hours');
  // The gust of each hour is dated at its end.
  const during = (id, [first, last], value) => m => { for (let t = first; t <= last; t += HOUR) at(m, id, GUST, (t - start) / HOUR + 1, value); };
  for (const id of ['gfs_global', 'ecmwf_ifs025']) for (const [hours, legs] of [[out, [false, true]], [back, [true, false]]]) {
    const {route, card} = await plan(during(id, hours, 2));
    assert.deepEqual(seen(route), [false, null, true, false, legs], id);
    assert.match(card, /Affected legs have no comfort score\./);
    assert.doesNotMatch(card, /Leave at|Back around/);
  }
  assert.deepEqual(seen((await plan(during('gfs_global', back, 4))).route), [true, false, false, false, [true, true]], 'a gust equal to its wind');
  // Bug caught: 37.2 kt in the last hour of the way back left the plan open to share, and the same peak before departure held it.
  const clear = [true, false, false], held = [true, true, true], state = r => [r.complete, r.over, r.comparison];
  for (const id of ['gfs_global', 'ecmwf_ifs025']) {
    const peak = async t => plan(m => at(m, id, GUST, (t - start) / HOUR, 37.2));
    assert.deepEqual(state((await peak(leave)).route), clear, id + ' before departure');
    assert.deepEqual(state((await peak(back[1] + 2 * HOUR)).route), clear, id + ' after the return');
    // One forecast, with the return changed to an hour earlier and back.
    const {due} = await peak(back[1] + HOUR);
    assert.deepEqual([5, 4, 5].map(hours => state(due(hours))), [held, clear, held], id);
  }
});

test('a leg takes the gust at the end of its hour from either model, and every other reading from its start', async () => {
  const PEAK = 37.2, HOURS = [0, 1, 2];
  const legs = async (edit, second = CALM, age = {}) => { const {field} = await routeWeather(feed(second, edit, age)); return HOURS.map(h => field(place.xy, start + h * HOUR)); };
  for (const id of ['gfs_global', 'ecmwf_ifs025']) for (const dated of [0, 1, 2, 3, 4]) {
    const seen = await legs(m => at(m, id, GUST, dated, PEAK));
    assert.deepEqual(seen.map(s => [s.gust, s.over, s.alone]), HOURS.map(h => h + 1 === dated ? [PEAK, true, false] : [6, false, false]), id + ' ' + dated);
  }
  for (const [id, field, value, key] of [['gfs_global', 'wind_speed_10m', 5.5, 'wind'], ['gfs_global', 'wind_direction_10m', 200, 'windFrom'], ['ncep_gfswave016', 'wave_height', 7, 'sea'], ['ecmwf_wam', 'wave_height', 7, 'sea']])
    assert.deepEqual((await legs(m => at(m, id, field, 1, value))).map(s => s[key] === value), [false, true, false], id + ' ' + field);
  assert.deepEqual((await legs(m => at(m, 'gfs_global', 'visibility', 1, 800))).map(s => s.over), [false, true, false]);
  // `null` is a leg without weather, `true` one that a single model covers, `false` one that both cover.
  const known = async (...args) => (await legs(...args)).map(s => s && s.alone);
  const without = (id, hour) => m => { const {hourly} = m[id].data[0], i = hourly.time.indexOf(start + hour * HOUR); for (const list of Object.values(hourly)) list.splice(i, 1); };
  const cases = [
    ['the gust before the trip', m => at(m, 'gfs_global', GUST, 0, null), [false, false, false]],
    ['a NOAA gust', m => at(m, 'gfs_global', GUST, 3, null), [false, false, null]], ['an ECMWF gust', m => at(m, 'ecmwf_ifs025', GUST, 3, null), [false, false, true]],
    ['a NOAA row', without('gfs_global', 2), [false, null, null]], ['an ECMWF row', without('ecmwf_ifs025', 2), [false, true, true]],
    // The row after the last hour is read for its gust alone.
    ...[['gfs_global', 'wind_speed_10m'], ['gfs_global', 'wind_direction_10m'], ['gfs_global', 'visibility'], ['ecmwf_ifs025', 'wind_speed_10m'], ['ncep_gfswave016', 'wave_height'], ['ecmwf_wam', 'wave_height']]
      .map(([id, field]) => ['the next ' + id + ' ' + field, m => at(m, id, field, 3, null), [false, false, false]]),
    // A gust is compared with the wind of its own hour, which starts an hour before its date.
    ['a NOAA gust under its wind', m => at(m, 'gfs_global', 'wind_speed_10m', 1, 7), [false, true, false]], ['an ECMWF gust under its wind', m => at(m, 'ecmwf_ifs025', 'wind_speed_10m', 1, 7), [false, true, false]],
  ];
  for (const [name, edit, expected] of cases) assert.deepEqual(await known(edit), expected, name);
  // A strong gust still counts beside a lost wind of its hour, or from an old run. It does not make the leg checked.
  for (const [edit, age] of [[m => { at(m, 'ecmwf_ifs025', GUST, 2, PEAK); at(m, 'ecmwf_ifs025', 'wind_speed_10m', 1, null); }], [m => at(m, 'ecmwf_ifs025', GUST, 2, PEAK), {ecmwf_ifs025: 19}]]) {
    const {gust, over, alone} = (await legs(edit, CALM, age))[1];
    assert.deepEqual([gust, over, alone], [PEAK, true, true]);
  }
  // The twelfth hour after the start keeps its reading, with a gust dated after it.
  const {field} = await routeWeather(feed(CALM, m => at(m, 'gfs_global', GUST, 13, PEAK)));
  assert.deepEqual([11, 12, 13].map(h => field(place.xy, start + h * HOUR)?.gust), [6, PEAK, undefined]);
});

test('a plan whose legs were read from one model has no comfort score and is not complete', async () => {
  const [{orderDay, launches, chartGrid}, {locationOf}, {limitsFor}] = await Promise.all(['itinerary', 'plotter', 'map'].map(load));
  const chartData = async suffix => JSON.parse(await readFile(new URL('client' + scope + 'maps/morro-bay' + suffix + '.json', kit), 'utf8'));
  const [chart, habitat] = await Promise.all(['', '.habitat'].map(chartData));
  chart.limits = await limitsFor(chart.frame);
  const from = day.windowStart('2026-12-21', 10), launch = launches('port-san-luis')[0], xy = locationOf([1692, 1229], chart.frame);
  const hour = {checked: true, comfort: 10, over: false, warnings: [], fishing: 6, wind: 4, windFrom: 285, sea: 2, waveFrom: 265};
  const plan = extra => orderDay({grid: chartGrid(chart, habitat, from), start: from, back: from + 6 * HOUR, speed: 12,
    field: () => ({east: .1, north: 0, wind: 4, gust: 6, windFrom: 285, sea: 1, period: 12, waveFrom: 265, swell: 1, swellFrom: 275, swellPeriod: 12, over: false, ...extra})},
  launch, [{letter: 'A', x: 1692, y: 1229, xy}], () => hour)[0];
  const seen = r => [r.complete, r.over, r.legs.map(l => l.comfort !== null), r.legs.map(l => l.over)];
  assert.deepEqual(seen(plan({alone: false})), [true, false, [true, true], [false, false]]);
  assert.deepEqual(seen(plan({alone: true})), [false, null, [false, false], [null, null]]);
  assert.deepEqual(seen(plan({alone: true, over: true}))[1], true, 'over a limit on one model is still over');
});
