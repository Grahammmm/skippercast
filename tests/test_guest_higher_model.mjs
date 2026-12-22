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
import {decodeCard, outlook as cardOutlook} from '../release/rebuild-a/server/worker/card-info.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope, directory} = original;
let dist, root, edition, guide, day, views, styleGuide;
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
  [day, views, styleGuide] = await Promise.all(['day', 'views', 'conditions'].map(load));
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
const CALM = {ecmwf_ifs025: {wind_speed_10m: 3, wind_gusts_10m: 5}, ecmwf_wam: {wave_height: 2}};
// Santa Barbara, December 26, 7 to 10 am: 2.3 ft in the NOAA model and 6.6 ft in ECMWF.
const ROUGH = {...CALM, ecmwf_wam: {wave_height: 6.6}};
/** A regional feed: one value per field and model, every hour. `edit(models)` changes it; `age` sets a model's run age in hours. */
function feed(second = CALM, edit = () => {}, age = {}) {
  const models = {};
  for (const [id, fields] of Object.entries({...NOAA, ...second})) {
    const issue = now - (age[id] ?? 6) * HOUR, first = Math.min(now, start) - 12 * HOUR, time = Array.from({length: 48}, (_, i) => first + i * HOUR);
    models[id] = {meta: {last_run_initialisation_time: issue, cycle_iso: new Date(issue * 1000).toISOString()},
      data: [{latitude: place.xy[1], longitude: place.xy[0], hourly_units: {time: 'unixtime', ...Object.fromEntries(Object.keys(fields).map(f => [f, units[f]]))},
        hourly: {time, ...Object.fromEntries(Object.entries(fields).map(([f, v]) => [f, time.map(() => v)]))}}]};
  }
  edit(models);
  return {region_id: place.region, requested_points: [[place.point, place.xy[1], place.xy[0]]], models};
}
const at = (models, id, field, hour, value) => { const {hourly} = models[id].data[0]; hourly[field][hourly.time.indexOf(start + hour * HOUR)] = value; };
const packOf = forecast => ({...project(area, [place, area], forecast, null, now), zones: area.zones.map(zone => ({zone, checked: now, events: []})),
  shore: [{zone: 'CAZ349', name: 'Santa Barbara coast', checked: now, events: []}]});
function visit(forecast, mode = 'Boat', alerts = [], extra = {}) {
  const pack = {...packOf(forecast), ...extra};
  if (alerts.length) pack.zones[0].events = alerts;
  const target = mode === 'Shore' ? 'surfperch' : 'reef-fish';
  const ctx = {places: directory, place, area, guide, day: date, slot, now, pack, view: 'trip', mode, target, ...mode === 'Boat' ? {} : {styleGuide}};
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
  assert.equal(visit(feed({...CALM, ecmwf_wam: {wave_height: 6.6}}, m => at(m, 'ecmwf_ifs025', 'wind_gusts_10m', 1, null))).r.comfortScore, 2);
});

test('the shore rows name the hours whose wind or next gust was not compared', () => {
  // Peak gusts at the end of an hour cover that hour. test_guest_editions.mjs checks what Shore comfort does with the list.
  const gaps = edit => packOf(feed(CALM, edit)).points[place.point].second.coast.filter(t => t >= start && t < start + 4 * HOUR).map(t => (t - start) / HOUR);
  assert.deepEqual(gaps(), []);
  assert.deepEqual(gaps(m => at(m, 'ecmwf_ifs025', 'wind_speed_10m', 1, null)), [0, 1]);
  assert.deepEqual(gaps(m => at(m, 'ecmwf_ifs025', 'wind_gusts_10m', 2, null)), [1]);
  assert.deepEqual(gaps(m => at(m, 'ecmwf_ifs025', 'wind_gusts_10m', 2, 2)), [1], 'a gust below its own wind');
  assert.deepEqual(gaps(m => { m.ecmwf_ifs025 = {error: 'down'}; }), [0, 1, 2, 3]);
  assert.deepEqual(gaps(m => { m.ecmwf_wam = {error: 'down'}; }), [], 'offshore seas say nothing about the wind on the beach');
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

test('the share picture leads with the most serious alert and the higher seas', () => {
  const input = decodeCard(new URL(`https://skippercast.com/?place=santa-barbara&card=Boat.${date}.${slot}.reef-fish`), directory);
  const pack = visit(feed(ROUGH)).pack;
  assert.match(cardOutlook(input, pack, now).note, /Seas to 6\.6 ft/);
  const alert = (name, from) => ({name, from, until: start + 9 * HOUR, expires: start + 9 * HOUR});
  pack.zones[0].events = [alert('Small Craft Advisory', start - 5 * HOUR), alert('Gale Warning', start + HOUR)];
  assert.match(cardOutlook(input, pack, now).note, /^Gale Warning · Small Craft Advisory/);
});

test('a boat route reads the higher model on every leg', async () => {
  const {readWeather, weatherField} = await load('transit');
  const region = place.region, [lon, lat] = place.xy, iso = t => new Date(t * 1000).toISOString(), saved = now;
  // A small steady surface current around the point, as WCOFS publishes it.
  const id = 'wcofs-surface-forecast', fields = ['latitude', 'longitude', 'u_mps', 'v_mps'], frames = [0, 1, 2].map(i => start - start % 10800 + i * 10800);
  const bounds = [-119.9, 34.25, -119.7, 34.45], cells = Array.from({length: 25}, (_, n) => [34.27 + Math.floor(n / 5) * .04, -119.88 + (n % 5) * .04, .05, .05]);
  const tile = JSON.stringify({schema_version: 1, region_id: region, layer_id: id, bounds, fields, resolution_degrees: [.04, .04], frames: frames.map(time => ({time, cells}))});
  const sha256 = createHash('sha256').update(tile).digest('hex'), path = `habitat-tiles/${id}--0-0-${sha256.slice(0, 16)}.json`;
  const dynamics = JSON.stringify({schema_version: 1, region_id: region, sources: {[id]: {status: 'ok', data_retrieved_at: iso(saved)}}, layers: {[id]: {id, status: 'ok', kind: 'forecast',
    surface_only: true, max_age_hours: 36, issued_at: iso(now - 3 * HOUR), resolution_degrees: [.04, .04], fields, frames: frames.map(time => ({time, valid_cells: 25})), tiles: [{path, sha256, bounds, bytes: tile.length}]}}});
  const sample = async (second, edit) => {
    const forecast = feed(second, m => {
      for (const {data: [cell]} of Object.values(m)) cell.utc_offset_seconds = 0;
      const {hourly, hourly_units: names} = m.ncep_gfswave016.data[0];
      hourly.swell_wave_direction = hourly.time.map(() => 270); names.swell_wave_direction = '°';
      edit?.(m);
    });
    const get = async url => new Response(url.startsWith('/api/forecast') ? JSON.stringify({...forecast, retrieved: saved * 1000}) : url.endsWith('habitat-dynamics.json') ? dynamics : tile);
    const field = weatherField(await readWeather(region, [lon - .06, lat - .06, lon + .06, lat + .06], start, now, get));
    return field?.([lon, lat], start);
  };
  const pick = s => [s.wind, s.gust, s.sea, s.over, s.alone];
  assert.deepEqual(pick(await sample(CALM)), [4, 6, 2.3, false, false]);
  assert.deepEqual(pick(await sample(ROUGH)), [4, 6, 6.6, true, false]);
  assert.deepEqual(pick(await sample({...CALM, ecmwf_ifs025: {wind_speed_10m: 18, wind_gusts_10m: 24}})), [18, 24, 2.3, true, false]);
  // ECMWF cannot stand in for a missing NOAA hour.
  assert.equal(await sample(ROUGH, m => at(m, 'ncep_gfswave016', 'wave_height', 0, null)), null);
  // A leg on one model alone is marked, so the plan cannot call it checked. A gust below its own wind is no reading.
  for (const edit of [m => { m.ecmwf_wam = {error: 'down'}; }, m => { delete m.ecmwf_ifs025; }, m => at(m, 'ecmwf_ifs025', 'wind_gusts_10m', 0, null), m => at(m, 'ecmwf_ifs025', 'wind_gusts_10m', 0, 2),
    m => { const old = now - 19 * HOUR; m.ecmwf_wam.meta = {last_run_initialisation_time: old, cycle_iso: iso(old)}; }]) assert.deepEqual(pick(await sample(CALM, edit)), [4, 6, 2.3, false, true]);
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
