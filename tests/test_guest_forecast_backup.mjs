// When NOAA is down, the guest app shows the ECMWF run as a dated backup for up to 24 hours. It is never a rating.
// Each case goes through the regional reader the site runs and the Trip page it serves. Nothing leaves this file.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';
import {regionPack} from '../release/rebuild-a/server/worker/front-door.mjs';
import {regionalReads} from '../release/rebuild-a/server/worker/regions.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope, directory} = original;
let dist, root, edition, guide, day, before120, views, picture;
const load = id => import(pathToFileURL(join(root, edition.staticFiles.filter(f => f.startsWith(id + '.') && f.endsWith('.js')).at(-1))));
// The day module of the page that was public before edition 120. A visitor may still have it open. Its name is its content
// hash, so a later edition cannot change what this file tests.
const EARLIER = 'day.c31019e6ace03f2d.js';
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-backup-'));
  root = join(dist, 'client', scope);
  const entry = join(dist, 'server/edition.mjs');
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), entry);
  await cp(new URL('client' + scope, kit), root, {recursive: true,
    filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  edition = (await import(pathToFileURL(entry))).default;
  [day, views, picture] = await Promise.all(['day', 'views', 'share-image'].map(id => load(id)));
  assert.ok(edition.staticFiles.includes(EARLIER), 'the earlier page still loads its own module');
  before120 = await import(pathToFileURL(join(root, EARLIER)));
  guide = JSON.parse(await readFile(new URL('client' + scope + 'data/guide.json', kit), 'utf8'));
  guide.species = (await load('places')).tripCatalog(guide.species);
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

const HOUR = 3600, date = '2026-12-26', slot = 7, start = Date.parse('2026-12-26T07:00:00-08:00') / 1000, now = start - 12 * HOUR;
const iso = t => new Date(t * 1000).toISOString();
const GFS = 'gfs_global', WAVE = 'ncep_gfswave016', IFS = 'ecmwf_ifs025', WAM = 'ecmwf_wam', NOAA = [GFS, WAVE], EUROPE = [IFS, WAM];
const fields = {
  [GFS]: {wind_speed_10m: ['kn', 4], wind_gusts_10m: ['kn', 6], wind_direction_10m: ['°', 90], visibility: ['m', 20000]},
  [WAVE]: {wave_height: ['ft', 2.3], wave_period: ['s', 10], swell_wave_height: ['ft', 2], swell_wave_period: ['s', 9]},
  [IFS]: {wind_speed_10m: ['kn', 6], wind_gusts_10m: ['kn', 8]}, [WAM]: {wave_height: ['ft', 2.4], wave_period: ['s', 10]}};
const home = directory.ports.find(p => p.id === 'santa-barbara');
const text = html => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

/** One region with made-up sources. `age` is each run's age in seconds, `edit` changes the forecast file.
 *  The function it returns opens Trip with the named sources down: a model, 'forecast' (the whole file), 'nws' or 'alerts'.
 *  With `edge` (a test context) each read is a new Worker request over one shared cache, as on the site. */
function region(id = home.region, {age = {}, edit = () => {}, events = [], days = 2, edge, prepare} = {}) {
  const area = directory.areas.find(a => a.region === id), spots = [...directory.ports.filter(p => p.region === id), area];
  const requested_points = [...new Map(spots.map(p => [p.point, [p.point, p.xy[1], p.xy[0]]])).values()];
  const first = now - 30 * HOUR, time = Array.from({length: 30 + days * 24}, (_, i) => first + i * HOUR);
  const models = Object.fromEntries(Object.entries(fields).map(([model, list]) => {
    const issue = now - (age[model] ?? 2 * HOUR);
    return [model, {meta: {last_run_initialisation_time: issue, cycle_iso: iso(issue)}, data: requested_points.map(([, latitude, longitude]) => ({latitude, longitude,
      hourly_units: {time: 'unixtime', ...Object.fromEntries(Object.entries(list).map(([f, [unit]]) => [f, unit]))},
      hourly: {time, ...Object.fromEntries(Object.entries(list).map(([f, [, v]]) => [f, time.map(() => v)]))}}))}];
  }));
  edit(models);
  const state = {at: now, down: [], asked: 0}, zone = area.zones[0];
  const geo = body => Response.json(body, {headers: {'Content-Type': 'application/geo+json', Date: new Date(state.at * 1000).toUTCString()}});
  const answer = async req => {
    const {pathname, searchParams} = new URL(req.url), gone = name => state.down.includes(name);
    if (pathname === '/api/forecast' && !gone('forecast'))
      return Response.json({region_id: id, requested_points, models: Object.fromEntries(Object.entries(models).filter(([model]) => !gone(model)))});
    if (pathname.startsWith('/zones/')) state.asked++;
    if (pathname === '/zones/coastal/' + zone + '/forecast' && !gone('nws'))
      return geo({type: 'Feature', properties: {zone: 'https://api.weather.gov/zones/forecast/' + zone, updated: iso(now - 2 * HOUR),
        periods: [{number: 1, name: 'Tonight', detailedForecast: 'W wind 5 kt.'}, {number: 2, name: 'Saturday', detailedForecast: 'NW wind 10 kt. Seas 5 ft.'}]}});
    if (pathname === '/alerts/active' && !gone('alerts'))
      return geo({type: 'FeatureCollection', updated: iso(state.at - 60), features: searchParams.get('zone').includes(zone) ? events.map(event => ({properties: {status: 'Actual',
        messageType: 'Alert', event, geocode: {UGC: [zone]}, onset: iso(now), ends: iso(start + 9 * HOUR), expires: iso(start + 9 * HOUR)}})) : []});
    return new Response(null, {status: 503});
  };
  let read = regionalReads(directory, answer, () => state.at);
  if (edge) {
    const rows = new Map(), cache = {match: async key => rows.get(String(key))?.clone(), put: async (key, value) => { rows.set(String(key), value.clone()); }};
    read = async () => {
      edge.mock.method(globalThis, 'fetch', answer); // Two regions can take turns.
      for (const key of rows.keys()) if (/\/(alerts|zones)\b/.test(key)) rows.delete(key); // The edge keeps these for a minute.
      // Another coast was just read, so the alerts are at the edge. Only then can this request also save its edition.
      const visit = name => regionPack(name, original, answer, {open: async () => cache}, () => state.at);
      await visit(directory.areas.find(a => a.region !== id).region);
      prepare?.(rows, state.at);
      return visit(id);
    };
  }
  return async (down = [], {later = 0, place = spots[0], offline = false} = {}) => {
    state.at += later; state.down = down;
    const pack = await read(id);
    // The visitor receives the pack as JSON.
    const ctx = {places: directory, place, area, guide, day: date, slot, now: state.at, pack: pack && JSON.parse(JSON.stringify(pack)), view: 'trip', mode: 'Boat', target: 'reef-fish', offline};
    ctx.r = day.outlook(ctx);
    ctx.r.backup ??= null;
    return {ctx, r: ctx.r, page: text(views.trip(ctx)), spots, asked: state.asked};
  };
}
const old = (hours, extra = 0) => Object.fromEntries(EUROPE.map(m => [m, hours * HOUR + extra]));
const runs = r => r.backup?.runs.map(run => [run.name, run.issued]);
/** No number on the page rates this trip, and no reader of the result can take the backup for the main forecast. */
function unrated({ctx, r, page}, label) {
  assert.deepEqual([r.comfort, r.comfortScore, r.estimate], [null, null, null], label);
  assert.doesNotMatch(page, /Estimated|Calmer|Comfort \d/, label);
  assert.match(page, /Comfort Unavailable/, label);
  assert.equal(picture.copy(ctx).comfort ?? null, null, label);
  assert.equal(day.matches(r, {target: 'reef-fish', wind: 99, wave: 99, comfort: 0, fishing: 0}, 'Boat'), false, label);
  assert.ok(day.timeline(ctx).every(h => h.comfort === null), label);
}

for (const {region: id} of directory.areas) test('a 22-hour ECMWF run is a dated backup without a rating: ' + id, async () => {
  const {spots} = await region(id, {age: old(22)})(NOAA);
  for (const place of spots) {
    const seen = await region(id, {age: old(22)})(NOAA, {place});
    assert.deepEqual(runs(seen.r), [['ECMWF IFS', now - 22 * HOUR], ['ECMWF WAM', now - 22 * HOUR]], place.id);
    assert.equal(seen.r.title, 'Backup forecast', place.id);
    assert.match(seen.page, /Backup forecast .*Peak wind 6 kt · Seas up to 2\.4 ft ECMWF IFS · [^·]+ · 22h old ECMWF WAM · [^·]+ · 22h old For reference only\. Check current marine bulletins\./, place.id);
    assert.match(seen.page, /ECMWF credit and limits/, place.id);
    unrated(seen, place.id);
  }
});

test('the estimate stops after 18 hours and the backup after 24, to the second', async () => {
  for (const [hours, extra, estimate, backup] of [[18, 0, 5, true], [18, 1, null, true], [22, 0, null, true], [24, 0, null, true], [24, 1, null, false]]) {
    const label = hours + 'h+' + extra, seen = await region(undefined, {age: old(hours, extra)})(NOAA), {r, page} = seen;
    assert.equal(r.estimate?.score ?? null, estimate, label);
    assert.equal(!!r.backup, backup, label);
    assert.deepEqual([r.comfort, r.comfortScore], [null, null], label);
    if (backup) assert.match(page, new RegExp('ECMWF WAM · [^·]+ · ' + hours + 'h old'), label);
    if (estimate === null) unrated(seen, label);
    if (backup) continue;
    // The coastal text comes next, and no ECMWF number stays on the page.
    assert.equal(r.title, 'Coastal forecast only');
    assert.match(page, /NW wind 10 kt\. Seas 5 ft\./);
    assert.doesNotMatch(page, /ECMWF|Backup forecast/);
  }
  // Either run past 24 hours leaves no complete backup.
  for (const model of EUROPE) assert.equal((await region(undefined, {age: {...old(22), [model]: 24 * HOUR + 1}})(NOAA)).r.backup, null, model);
});

test('a page left open lets the estimate and then the backup go at the same ages', async () => {
  const {ctx} = await region(undefined, {age: old(17)})(NOAA);
  const at = seconds => day.outlook({...ctx, now: now + seconds});
  assert.deepEqual([HOUR, HOUR + 1, 7 * HOUR, 7 * HOUR + 1].map(s => [at(s).estimate?.score ?? null, !!at(s).backup]), [[5, true], [null, true], [null, true], [null, false]]);
  assert.equal(at(7 * HOUR + 1).title, 'Coastal forecast only');
});

test('a NOAA run past 18 hours is never part of a backup, however old the ECMWF run may be', async () => {
  const late = {[GFS]: 18 * HOUR + 1, [WAVE]: 18 * HOUR + 1};
  const seen = await region(undefined, {age: {...late, ...old(22)}, edit: m => { for (const {hourly} of m[GFS].data) hourly.wind_speed_10m.fill(9); }})();
  assert.deepEqual(runs(seen.r).map(([name]) => name), ['ECMWF IFS', 'ECMWF WAM']);
  assert.equal(seen.r.backup.wind, 6);
  unrated(seen);
  for (const age of [late, {...late, [GFS]: 2 * HOUR}, {...late, [WAVE]: 2 * HOUR}]) {
    const {r} = await region(undefined, {age})(EUROPE);
    assert.deepEqual([r.backup, r.estimate, r.comfortScore, r.title], [null, null, null, 'Coastal forecast only']);
  }
  // At 18 hours exactly it still counts.
  assert.deepEqual(runs((await region(undefined, {age: {[WAVE]: 18 * HOUR, ...old(22)}})([GFS, WAM])).r).map(([name]) => name), ['ECMWF IFS', 'NOAA GFS-Wave']);
});

test('a backup of two sources names each with its own age, and one old run is enough to stop the estimate', async () => {
  const cases = [
    [[GFS], old(22), [['ECMWF IFS', 22], ['ECMWF WAM', 22]], [6, 2.4]],
    [[WAVE], old(22), [['ECMWF IFS', 22], ['ECMWF WAM', 22]], [6, 2.4]],
    [[GFS, WAM], old(22), [['ECMWF IFS', 22], ['NOAA GFS-Wave', 2]], [6, 2.3]],
    [[WAVE, IFS], old(22), [['NOAA GFS', 2], ['ECMWF WAM', 22]], [4, 2.4]],
    [NOAA, {[IFS]: 2 * HOUR, [WAM]: 22 * HOUR}, [['ECMWF IFS', 2], ['ECMWF WAM', 22]], [6, 2.4]],
    [NOAA, {[IFS]: 22 * HOUR, [WAM]: 2 * HOUR}, [['ECMWF IFS', 22], ['ECMWF WAM', 2]], [6, 2.4]]];
  for (const [down, age, expected, peaks] of cases) {
    const seen = await region(undefined, {age})(down), label = down + ' ' + JSON.stringify(age);
    assert.deepEqual(runs(seen.r), expected.map(([name, hours]) => [name, now - hours * HOUR]), label);
    assert.deepEqual([seen.r.backup.wind, seen.r.backup.seas], peaks, label);
    assert.match(seen.page, new RegExp(expected.map(([name, hours]) => name + ' · [^·]+ · ' + hours + 'h old').join(' ')), label);
    unrated(seen, label);
  }
  // The same pairs at two hours keep their estimate.
  for (const [down] of cases) assert.equal((await region()(down)).r.estimate?.score, 5, String(down));
});

test('a rougher ECMWF reading is not hidden behind a calmer NOAA one, and the older run dates it', async () => {
  const seen = await region(undefined, {age: old(22), edit: m => { for (const {hourly} of m[WAM].data) hourly.wave_height[hourly.time.indexOf(start + HOUR)] = 6.6; }})([GFS]);
  assert.equal(seen.r.backup.seas, 6.6);
  assert.equal(seen.r.title, 'Above comfort limits');
  assert.match(seen.page, /ECMWF WAM · [^·]+ · 22h old/);
  unrated(seen);
});

test('a complete main forecast keeps its own readings beside an old ECMWF run', async () => {
  // NOAA lacks one hour next day, so the file holds a backup. This window has no gap.
  const edit = m => { for (const {hourly} of m[WAVE].data) hourly.wave_height[hourly.time.indexOf(start + 20 * HOUR)] = null; };
  const {ctx, r, page} = await region(undefined, {age: old(22), edit})();
  assert.ok(ctx.pack.points[home.point].backup.some(run => run.alternate && run.issued === now - 22 * HOUR));
  assert.deepEqual([r.backup, r.recent, r.compared, r.comfort, r.title], [null, true, false, null, 'Check before you go']);
  assert.deepEqual([r.metrics.wind, r.metrics.wave], [6, 2.4], 'the higher of the two models');
  assert.match(page, /NOAA GFS \+ ECMWF · oldest run 22h old/);
  assert.doesNotMatch(page, /Backup forecast/);
  // Both current: the usual rating.
  const both = await region()();
  assert.deepEqual([both.r.backup, both.r.comfort, both.r.title], [null, 10, 'Calmer at this point']);
});

test('a gap in the backup is a gap on the page', async () => {
  const breaks = {
    'a missing hour': m => { for (const {hourly} of m[WAM].data) hourly.wave_height[hourly.time.indexOf(start + HOUR)] = null; },
    'another unit': m => { for (const cell of m[WAM].data) cell.hourly_units.wave_height = 'm'; },
    'another place': m => { for (const cell of m[IFS].data) cell.latitude += 1; },
    'a run that ends early': m => { m[IFS].meta.data_end_time = start + HOUR; },
    'a clock that disagrees': m => { m[WAM].meta.cycle_iso = iso(now); }};
  for (const [name, edit] of Object.entries(breaks)) {
    const {r, page} = await region(undefined, {age: old(22), edit})(NOAA);
    assert.deepEqual([r.backup, r.estimate, r.comfortScore, r.title], [null, null, null, 'Coastal forecast only'], name);
    assert.doesNotMatch(page, /Peak wind/, name);
  }
});

test('a warning stays first beside a 22-hour backup, and a failed alert check stays visible', async () => {
  const gale = await region(undefined, {age: old(22), events: ['Gale Warning']})(NOAA);
  assert.deepEqual([gale.r.title, gale.r.comfortScore, gale.r.estimate, !!gale.r.backup], ['Marine alert', 1, null, true]);
  assert.match(gale.page, /Gale Warning/);
  const unread = await region(undefined, {age: old(22)})([...NOAA, 'alerts']);
  assert.equal(unread.r.checked, false);
  assert.match(unread.page, /Check marine bulletins and local conditions/);
  unrated(unread);
  const offline = await region(undefined, {age: old(22)})(NOAA, {offline: true});
  assert.match(offline.page, /Saved backup forecast/);
  unrated(offline);
});

test('after a full outage the last backup is marked as saved, until its run is 36 hours old', async () => {
  const visit = region(undefined, {age: old(22)});
  await visit([...NOAA, 'nws']);
  const saved = await visit(['forecast', 'nws'], {later: 61});
  assert.equal(saved.ctx.pack.points[home.point].backup, undefined);
  assert.equal(saved.r.backupSaved, now);
  assert.equal(saved.r.title, 'Saved backup forecast');
  assert.match(saved.page, /Saved backup forecast Forecast update failed\. Saved [^.]+\. .*ECMWF WAM · [^·]+ · 22h old/);
  unrated(saved);
  // The coastal text still comes before a saved copy.
  const words = region(undefined, {age: old(22)});
  await words(NOAA);
  assert.equal((await words(['forecast'], {later: 61})).r.title, 'Coastal forecast only');
  // The run turns 36 hours old here. The trip has started by then, but the readings go by the run.
  assert.equal(!!day.outlook({...saved.ctx, now: now + 14 * HOUR}).backup, true);
  assert.equal(day.outlook({...saved.ctx, now: now + 14 * HOUR + 1}).backup, null);
  // A saved copy that says it was already too old is not read, for either source.
  const {project} = await import('../release/rebuild-a/server/tools/feeds.mjs'), {area, pack} = (await region(undefined, {age: old(22)})(NOAA)).ctx;
  const again = (name, seconds) => {
    const prior = structuredClone(pack), series = prior.points[home.point].backup, run = series.find(r => r.name === (name.startsWith('NOAA') ? 'ECMWF WAM' : name));
    Object.assign(run, {name, issued: now - seconds, values: run.values.filter(([t]) => t >= now - seconds)});
    return !!project(area, [home, area], null, null, now + 61, prior).points[home.point].lastBackup;
  };
  assert.deepEqual([again('ECMWF WAM', 24 * HOUR), again('ECMWF WAM', 24 * HOUR + 1), again('NOAA GFS-Wave', 18 * HOUR), again('NOAA GFS-Wave', 18 * HOUR + 1)], [true, false, true, false]);
});

/** The trips in the forecast week for which a page has no reading and no coastal text. */
function empty(page, ctx) {
  const list = [];
  for (let n = 0; n < 7; n++) for (const slot of page.slots) {
    const r = page.outlook({...ctx, day: page.shift(date, n), slot});
    if (r.start + 3 * HOUR <= now + 168 * HOUR && !(r.recent && r.metrics) && !r.backup && !r.coastal) list.push(r.day + ' ' + slot);
  }
  return list;
}

test('a page from before this edition keeps the coastal text while the new page shows an old backup all week', async () => {
  assert.notEqual(before120.outlook, day.outlook);
  let places = 0;
  for (const {region: id} of directory.areas) for (const hours of [22, 24]) {
    const read = region(id, {age: old(hours), days: 7}), {spots} = await read(NOAA);
    for (const place of spots) {
      const seen = await read(NOAA, {place}), label = place.id + ' ' + hours + 'h', was = before120.outlook(seen.ctx);
      assert.deepEqual([was.backup ?? null, was.estimate, was.comfortScore, was.title], [null, null, null, 'Coastal forecast only'], label);
      assert.equal(seen.asked, 1, label);
      assert.match(was.period.text, /NW wind 10 kt\. Seas 5 ft\./, label);
      assert.deepEqual([seen.r.title, seen.r.coastal, seen.r.backup.seas], ['Backup forecast', null, 2.4], label);
      assert.deepEqual([empty(before120, seen.ctx), empty(day, seen.ctx)], [[], []], label);
      unrated(seen, label);
      places += hours === 22;
    }
  }
  assert.equal(places, 39);
});

test('the coastal text is requested only when an earlier page would lack a reading', async () => {
  const at = (model, field, value, hour) => m => { for (const {hourly} of m[model].data) hour === undefined ? hourly[field].fill(value) : hourly[field][hourly.time.indexOf(hour)] = value; };
  const all = (...edits) => m => edits.forEach(edit => edit(m));
  const calm = at(WAM, 'wave_height', 1), mixed = {[WAM]: 22 * HOUR};
  const cases = [
    ['everything current', {}, [], 0],
    ['NOAA down, ECMWF at 2 hours', {}, NOAA, 0],
    ['NOAA down, ECMWF at 18 hours', old(18), NOAA, 0],
    ['NOAA down, ECMWF one second over', old(18, 1), NOAA, 1],
    ['NOAA complete beside an old ECMWF run', old(22), [], 0],
    ['a NOAA gap in the past', old(22), [], 0, at(WAVE, 'wave_height', null, now - HOUR)],
    ['a NOAA gap in this window', old(22), [], 1, at(WAVE, 'wave_height', null, start + HOUR)],
    ['the last hour of the week', old(22), [], 1, at(WAVE, 'wave_height', null, now + 167 * HOUR)],
    // The old, higher ECMWF seas replace current NOAA seas in the backup, and an earlier page skips them.
    ['current NOAA seas below an old ECMWF run', mixed, [GFS], 1],
    ['current NOAA seas above an old ECMWF run', mixed, [GFS], 0, calm],
    // Each hour has a current pair somewhere, but no one source has all three.
    ['a window split between the main rows and the backup', mixed, [], 1, all(calm, at(GFS, 'wind_speed_10m', null, start + HOUR), at(WAM, 'wave_height', 3, start))]];
  for (const [label, age, down, asked, edit] of cases) {
    const seen = await region(undefined, {age, edit, days: 7})(down);
    assert.deepEqual([empty(before120, seen.ctx), empty(day, seen.ctx)], [[], []], label);
    assert.equal(seen.asked, asked, label);
  }
});

test('a failed coastal request takes nothing from the new page', async () => {
  const read = region(undefined, {age: old(22), days: 7}), first = await read([...NOAA, 'nws']);
  assert.deepEqual([first.asked, first.ctx.pack.coastal, first.r.title], [1, undefined, 'Backup forecast']);
  unrated(first);
  // Text read earlier stays, marked as saved.
  await read(NOAA, {later: 61});
  const {ctx, r} = await read([...NOAA, 'nws'], {later: 61}), was = before120.outlook(ctx);
  assert.deepEqual([r.title, r.coastal, was.title, was.coastal.heldAt], ['Backup forecast', null, 'Saved forecast only', now + 61]);
});

const DARK = [...NOAA, 'nws'];
/** The saved streams a pack carries beside its current readings, by point. */
const kept = ctx => Object.values(ctx.pack.points).flatMap(p => ['previous', 'lastBackup'].filter(key => p[key]));

test('without NOAA or coastal text, an earlier page keeps the NOAA hours saved before the outage', async () => {
  let places = 0;
  for (const {region: id} of directory.areas) for (const age of [old(22), old(24, -61)]) {
    const read = region(id, {age, days: 7}), {spots, ctx: {pack: first}} = await read();
    assert.equal(first.coastal, undefined);
    await read(DARK, {later: 61});
    for (const place of spots) {
      const seen = await read(DARK, {place}), was = before120.outlook(seen.ctx), {previous} = seen.ctx.pack.points[place.point];
      assert.deepEqual(previous, {saved: now, windAt: now - 2 * HOUR, seaAt: now - 2 * HOUR, hours: first.points[place.point].hours,
        models: {windAt: now - age[IFS], seaAt: now - age[WAM]}}, place.id);
      assert.deepEqual([was.title, was.previous?.saved, was.recent, was.comfort, was.comfortScore, was.estimate], ['Saved forecast only', now, false, null, null, null], place.id);
      // The new page reads the backup, not the saved hours.
      assert.deepEqual([seen.r.title, seen.r.previous, seen.r.backup.seas], ['Backup forecast', null, 2.4], place.id);
      unrated(seen, place.id);
      places += age[WAM] === 22 * HOUR;
    }
    // The next failed refresh keeps the first date, and one copy per point.
    const {ctx} = await read(DARK, {later: 61});
    if (age[WAM] === 22 * HOUR) assert.ok(kept(ctx).every(key => key === 'previous') && Object.values(ctx.pack.points).every(p => p.previous.saved === now));
  }
  assert.equal(places, 39);
});

test('saved NOAA hours leave the file 36 hours after their run, to the second', async () => {
  for (const [seconds, stays] of [[34 * HOUR, true], [34 * HOUR + 1, false]]) {
    // The ECMWF run arrives later and is 22 hours old at the second reading.
    const read = region(undefined, {age: old(-12), days: 7});
    await read();
    const {ctx} = await read(DARK, {later: seconds}), point = ctx.pack.points[home.point];
    assert.deepEqual([point.previous?.saved, !!point.backup], [stays ? now : undefined, true]);
    const was = before120.outlook({...ctx, day: day.shift(date, 2)});
    assert.deepEqual([was.title, was.comfortScore], [stays ? 'Saved forecast only' : 'No current forecast', null]);
    // A page left open drops them at the same second.
    assert.equal(!!before120.outlook({...ctx, day: day.shift(date, 2), now: now + 34 * HOUR + 1}).previous, false);
  }
});

test('saved NOAA hours never score above the same hours while current, and give no comfort or watch match', async () => {
  const rough = m => { for (const {hourly} of m[WAVE].data) hourly.wave_height.fill(9); };
  const partial = m => { for (const {hourly} of m[WAVE].data) hourly.wave_height[hourly.time.indexOf(start + HOUR)] = null; };
  for (const edit of [undefined, rough, partial]) {
    const read = region(undefined, {age: old(22), edit, days: 7}), {ctx: fresh} = await read(['nws']), {ctx} = await read(DARK, {later: 61});
    assert.ok(ctx.pack.points[home.point].previous);
    for (const page of [day, before120]) for (const mode of ['Boat', 'Kayak', 'Charter']) for (let n = 0; n < 7; n++) for (const slot of page.slots) {
      const trip = {mode, day: page.shift(date, n), slot}, label = [mode, n, slot].join(' ');
      const [was, r] = [fresh, ctx].map(c => page.outlook({...c, ...trip}));
      assert.ok(r.fishing.score <= was.fishing.score && r.fishing.cap <= 4 && r.fishing.partial, label);
      assert.deepEqual([r.comfort, r.comfortScore ?? null, r.estimate ?? null], [null, null, null], label);
      assert.equal(page.matches(r, {target: 'reef-fish', wind: 10, wave: 4, comfort: 1, fishing: 0}, mode), false, label);
    }
  }
});

test('a file gets a saved copy only where an earlier page would lose a reading', async () => {
  const cases = [
    ['everything current', {}, [], []], ['NOAA back beside an old ECMWF run', old(22), [], []], ['ECMWF at 18 hours', old(18, -61), DARK, []],
    ['coastal text', old(22), NOAA, ['previous']], ['the same ECMWF run, read at 17 hours', old(17), DARK, ['lastBackup'], NOAA, 2 * HOUR],
    ['an old ECMWF run and nothing before it', old(22), DARK, [], DARK]];
  for (const [label, age, down, expected, first = [], later = 61] of cases) {
    const read = region(undefined, {age, days: 7});
    await read(first);
    const {ctx} = await read(down, {later});
    assert.deepEqual(kept(ctx), Object.keys(ctx.pack.points).flatMap(() => expected), label);
  }
});

test('hours before the NOAA run began do not add a second week to a healthy file', async () => {
  const hole = (model, hour) => m => { for (const {hourly} of m[model].data) hourly.wave_height[hourly.time.indexOf(hour)] = null; };
  const size = ctx => JSON.stringify(ctx.pack).length;
  for (const {region: id} of directory.areas) {
    const current = await region(id, {days: 7})(), late = await region(id, {age: old(22), days: 7})();
    // The same bytes as with a current ECMWF run, and the same higher readings.
    assert.equal(size(late.ctx), size(current.ctx), id);
    assert.deepEqual(Object.values(late.ctx.pack.points).map(p => [p.backup, p.hours]), Object.values(current.ctx.pack.points).map(p => [undefined, p.hours]), id);
    assert.deepEqual([late.r.metrics.wind, late.r.metrics.wave, late.r.comfort, late.r.compared], [6, 2.4, null, false], id);
  }
  // A backup is still sent for a gap ahead, for a NOAA run past 18 hours, and beside a younger ECMWF run as before.
  for (const [label, age, edit, sent] of [['past gap', old(22), hole(WAVE, now - HOUR), false], ['this hour', old(22), hole(WAVE, now), true],
    ['last hour', old(22), hole(WAVE, now + 167 * HOUR), true], ['ECMWF at 18 hours', old(18), undefined, true], ['one second over', old(18, 1), undefined, false],
    ['NOAA too old', {...old(22), [GFS]: 22 * HOUR, [WAVE]: 22 * HOUR}, undefined, true]]) {
    const {ctx, r} = await region(undefined, {age, edit, days: 7})();
    assert.equal(!!ctx.pack.points[home.point].backup, sent, label);
    if (label === 'NOAA too old') assert.deepEqual([r.recent, r.comfortScore, r.estimate, runs(r).map(([name]) => name)], [false, null, null, ['ECMWF IFS', 'ECMWF WAM']]);
  }
});

/** Every trip of the week as a page shows it, without the ECMWF ages that only the comparison of two models uses. */
const week = (page, ctx) => Array.from({length: 7}, (_, n) => page.slots.map(slot => {
  const {title, reason, recent, previous, backup, backupSaved, coastal, comfort, comfortScore, estimate, fishing} = page.outlook({...ctx, day: page.shift(date, n), slot});
  return {title, reason, recent, previous, backup, backupSaved, coastal, comfort, comfortScore, estimate, fishing};
})).flat();

test('through repeated failures an earlier page reads what it would without the older ECMWF run', async t => {
  const text = NOAA, noSeas = [...NOAA, WAM], noSeasText = [...DARK, WAM], none = [...NOAA, ...EUROPE, 'nws'];
  const series = [
    // NOAA fails while the ECMWF run is 22 hours old. The text comes and goes.
    ['previous', old(22), [[], text, DARK, text, noSeas, DARK, none, DARK], 61],
    // The ECMWF run was already in use at 17 hours, then loses a field or fails.
    ['lastBackup', old(17), [DARK, DARK, DARK, noSeasText, DARK, text, none, DARK, noSeas, DARK], 40 * 60],
    // The second reading is already past 18 hours.
    ['lastBackup', old(17), [DARK, DARK, noSeasText, DARK, none, DARK], 4000]];
  // At nine days each later reading of the same run reaches further. At seven the last hour stays the same.
  for (const days of [7, 9]) for (const edge of [undefined, t]) for (const [key, age, steps, later] of series) {
    // Before edition 120 the reader dropped an ECMWF run past 18 hours, so taking it away shows the earlier result.
    const [read, plain] = [0, 1].map(() => region(undefined, {age, days, edge}));
    let first;
    for (const [n, down] of steps.entries()) {
      const at = {later: n && later}, late = age[WAM] + n * later > 18 * HOUR, label = [edge ? 'edge' : 'reader', days, key, later, n, down].join(' ');
      const {ctx} = await read(down, at), {ctx: was} = await plain(late && down.length ? [...down, ...EUROPE] : down, at), point = ctx.pack.points[home.point];
      assert.deepEqual(week(before120, ctx), week(before120, was), label);
      if (!late || !down.length) continue;
      first ??= point[key];
      // The last save before the outage, or before the run turned 18 hours old.
      assert.equal(first.saved, key === 'previous' || later > HOUR ? now : now + later, label);
      assert.deepEqual(point[key], first, label);
      assert.deepEqual(kept(ctx), Object.keys(ctx.pack.points).map(() => key), label + ': one copy');
      assert.ok(week(before120, ctx).every(r => r.comfortScore === null && r.estimate === null && r.fishing.cap <= 4 && r.fishing.score <= 4), label);
      if (!down.includes(WAM)) assert.ok(week(day, ctx).every(r => r.backup?.runs.every(run => run.issued === now - age[WAM]) && !r.previous && !r.backupSaved && r.comfortScore === null && r.estimate === null), label);
    }
  }
});

test('a run read again past 18 hours keeps its first values and date, and a newer run replaces both', async () => {
  for (const [newer, saved, seas] of [[0, now, 2.4], [HOUR / 2, now + 2 * HOUR, 5]]) {
    let models;
    const read = region(undefined, {age: old(17), edit: m => { models = m; }, days: 9});
    await read(DARK);
    for (const model of EUROPE) {
      const issue = now - 17 * HOUR + newer;
      models[model].meta = {last_run_initialisation_time: issue, cycle_iso: iso(issue)};
    }
    for (const {hourly} of models[WAM].data) hourly.wave_height.fill(5);
    await read(DARK, {later: 2 * HOUR});
    const {ctx, r} = await read([...DARK, WAM], {later: 61}), was = before120.outlook(ctx);
    for (const shown of [was, r]) {
      assert.deepEqual([shown.backupSaved, shown.backup.seas], [saved, seas]);
      assert.deepEqual(runs(shown).map(([, issued]) => issued), EUROPE.map(() => now - 17 * HOUR + newer));
      assert.deepEqual([shown.comfort, shown.comfortScore, shown.estimate], [null, null, null]);
    }
  }
});

test('a NOAA gap ahead keeps the saved hours through the next readings', async t => {
  for (const edge of [undefined, t]) {
    let models;
    const read = region(undefined, {age: old(22), edit: m => { models = m; }, days: 7, edge}), {hours} = (await read(['nws'])).ctx.pack.points[home.point];
    for (const {hourly} of models[WAVE].data) hourly.wave_height[hourly.time.indexOf(start + HOUR)] = null;
    for (const down of [['nws'], [], ['nws']]) {
      const {ctx, r} = await read(down, {later: 61}), was = before120.outlook(ctx), point = ctx.pack.points[home.point];
      assert.deepEqual([point.previous?.saved, point.previous?.hours, point.lastBackup], [now, hours, undefined], String(down));
      // The coastal text names this trip, so the earlier page shows that first.
      assert.deepEqual([was.previous?.saved, !!was.coastal, was.comfort, was.comfortScore], [down.length ? now : undefined, !down.length, null, null], String(down));
      assert.deepEqual([r.backup.seas, r.comfortScore], [2.4, null], String(down));
    }
  }
});

test('a saved backup of the same run leaves the file and an open page 36 hours after that run', async () => {
  for (const [seconds, stays] of [[19 * HOUR, true], [19 * HOUR + 1, false]]) {
    const read = region(undefined, {age: old(17), days: 7});
    await read(DARK);
    await read(DARK, {later: 2 * HOUR});
    const {ctx} = await read(DARK, {later: seconds - 2 * HOUR}), trip = {...ctx, day: day.shift(date, 2)};
    assert.equal(ctx.pack.points[home.point].lastBackup?.saved, stays ? now : undefined);
    assert.deepEqual([before120.outlook(trip).title, !!before120.outlook({...trip, now: now + 19 * HOUR + 1}).backup], [stays ? 'Saved backup forecast' : 'No current forecast', false]);
  }
});

test('an earlier page still reads a saved backup that holds other runs than the current one', async () => {
  const read = region(undefined, {age: old(17), edit: m => { for (const {hourly} of m[GFS].data) hourly.wind_speed_10m.fill(9), hourly.wind_gusts_10m.fill(9); }, days: 7});
  await read([WAVE, 'nws']);
  const {ctx, r} = await read(DARK, {later: 2 * HOUR}), was = before120.outlook(ctx);
  assert.deepEqual([was.title, was.backupSaved, was.backup?.wind, was.estimate], ['Saved backup forecast', now, 9, null]);
  assert.deepEqual([r.title, r.backup.runs.map(run => run.name)], ['Backup forecast', ['ECMWF IFS', 'ECMWF WAM']]);
});

test('with nothing to show, the page says so', async () => {
  for (const [age, down] of [[{}, ['forecast', 'nws']], [{}, [...NOAA, ...EUROPE, 'nws']], [old(24, 1), [...NOAA, 'nws']]]) {
    const {r, page} = await region(undefined, {age})(down);
    assert.ok(!r.metrics && !r.backup && !r.coastal && !r.previous && !r.estimate);
    assert.deepEqual([r.comfort, r.comfortScore, r.title], [null, null, 'No current forecast']);
    assert.doesNotMatch(page, /Peak wind|ECMWF (IFS|WAM)/);
  }
});

// Edition 125. The file lists a backup when NOAA lacks any later hour of the week. Before, that list alone headed a trip with a
// complete main forecast "Backup forecast", dated it "Saved" and took its source and age away.
const LATER = m => { for (const {hourly} of m[WAVE].data) hourly.wave_height[hourly.time.indexOf(start + 20 * HOUR)] = null; };
const MODES = ['Boat', 'Charter', 'Shore', 'Spearfishing'], ROUGHER = 'Backup wind or seas exceed the reference boat limits. Check marine bulletins.';
/** Every place that names the forecast, for `ctx` with `changes`. */
async function screens(ctx, changes = {}) {
  const c = {...ctx, ...changes};
  c.styleGuide = c.mode === 'Boat' ? undefined : await load('conditions');
  c.r = day.outlook(c);
  const part = (html, open, close) => { const from = html.indexOf(open); return from < 0 ? '' : html.slice(from, html.indexOf(close, from)); };
  const html = String(views.trip(c)), port = String(views.shell({...c, view: 'port'}, {})), strip = page => part(page, '<div class="snapshot', 'data-do="retrySave"');
  return {c, r: c.r, page: text(html), hero: text(part(html, '<section class="decision"', '</section>')), stamp: text(strip(html)), held: strip(html).startsWith('<div class="snapshot held"'),
    port: text(strip(port)), portPage: text(port), hours: text(views.panel('hours', c)), about: text(views.panel('sources', c))};
}
const listed = ctx => ctx.pack.points[ctx.place.point];
const withPoint = (ctx, change) => ({pack: {...ctx.pack, points: {...ctx.pack.points, [ctx.place.point]: {...listed(ctx), ...change}}}});
/** The same file without its list of backup readings. */
const unlisted = ctx => ({...ctx, ...withPoint(ctx, {backup: undefined})});
const ratings = ({title, reason, comfort, comfortScore, estimate, fishing, metrics, warnings, checked}) => ({title, reason, comfort, comfortScore, estimate, fishing, metrics, warnings, checked});
const unread = ctx => ({pack: {...ctx.pack, zones: ctx.pack.zones.map(z => ({...z, checked: null}))}});
const recovered = ctx => ({pack: {...unread(ctx).pack, recovery: true}});
const BOTH = 'NOAA GFS \\+ ECMWF · oldest run 2h old';

test('a complete main forecast names its source and age beside the backup list, in every style', async () => {
  for (const id of [home.region, 'san-diego']) for (const mode of MODES) {
    const {ctx} = await region(id, {edit: LATER})(), label = id + ' ' + mode, [both, main] = [await screens(ctx, {mode}), await screens(unlisted(ctx), {mode})];
    assert.ok(both.r.backup && !main.r.backup, label);
    assert.deepEqual(ratings(both.r), ratings(main.r), label);
    for (const {hero, stamp, held, port, hours, about} of [both, main]) {
      assert.match(hero, /^ ?Should I go\?/, label);
      for (const line of [stamp, port]) assert.match(line, new RegExp('^ ?Forecast · [^·]+ PT ' + BOTH), label);
      assert.doesNotMatch(hero + stamp + port, /Backup|Saved/, label);
      assert.equal(held, false, label);
      assert.match(about, /All times are Pacific\. Forecast · [^.]+ PT\. The trip and map are not yet saved together on this device\./, label);
      if (mode === 'Boat' || mode === 'Charter') assert.match(hours, new RegExp('Forecast · [^·]+ PT ' + BOTH), label);
    }
    // The list stays for reference, with its own runs, and so does the direct check.
    assert.match(both.stamp, /Check again/, label);
    for (const place of [both.portPage, both.about]) assert.match(place, /Backup forecast .*ECMWF WAM · [^·]+ · 2h old .*For reference only\. Check current marine bulletins\./, label);
    if (mode !== 'Boat' && mode !== 'Charter') continue;
    assert.match(both.page, /Backup forecast .*For reference only\. Check current marine bulletins\..*Peak wind and seas · shortest period/, label);
    assert.match(both.hours, /The hourly table below shows only the main forecast\./, label);
    assert.doesNotMatch(both.page, /See the backup forecast for this window/, label);
  }
});

test('offline or recovered, a complete forecast says so and still names its source and age', async () => {
  const {ctx} = await region(undefined, {edit: LATER})();
  for (const mode of MODES) for (const [name, change, heading, dated, about] of [
    ['offline', () => ({offline: true}), 'Offline forecast', 'Saved', 'Saved'], ['recovered', recovered, 'Backup forecast', 'Backup ·', 'Last check']]) {
    const label = mode + ' ' + name, plain = unlisted(ctx), [both, main] = [await screens(ctx, {mode, ...change(ctx)}), await screens(plain, {mode, ...change(plain)})];
    assert.ok(both.r.backup && !main.r.backup, label);
    assert.deepEqual(ratings(both.r), ratings(main.r), label);
    for (const seen of [both, main]) {
      assert.match(seen.hero, new RegExp('^ ?' + heading), label);
      assert.match(seen.stamp, new RegExp('^ ?' + dated + ' [^·]+ PT ' + BOTH + ' .*Check again'), label);
      assert.match(seen.port, new RegExp(heading + ' ' + dated + ' [^·]+ PT ' + BOTH + ' .*Check again'), label);
      assert.match(seen.about, new RegExp('All times are Pacific\\. ' + about + ' [^.]+ PT\\.'), label);
      assert.equal(seen.held, true, label);
      assert.equal(seen.r.comfort, null, label);
      if (mode === 'Charter') assert.equal(seen.r.comfortScore, null, label);
    }
  }
});

test('a gap, an old run or a future time keeps the backup heading and dates the readings that stand in', async () => {
  const {ctx} = await region(undefined, {edit: LATER})(), point = listed(ctx), main = change => withPoint(ctx, change);
  const cell = (n, value) => main({hours: point.hours.map(h => h[0] === start + HOUR ? h.with(n, value) : h)});
  const cases = {
    'a missing hour': main({hours: point.hours.filter(h => h[0] !== start + HOUR)}), 'no hours': main({hours: []}), 'no wind': cell(1, null), 'no seas': cell(4, null), 'no swell': cell(6, null),
    'an old wind run': main({windAt: now - 18 * HOUR - 1}), 'an old wave run': main({seaAt: now - 18 * HOUR - 1}), 'a future run': main({seaAt: now + 1}), 'no run time': main({windAt: null}),
    'a future ECMWF run': main({second: {...point.second, seaAt: now + 1}})};
  for (const mode of ['Boat', 'Charter']) for (const offline of [false, true]) for (const [name, change] of Object.entries(cases)) {
    const seen = await screens({...ctx, mode, offline}, change), label = [mode, offline ? 'offline' : 'online', name].join(' ');
    assert.ok(seen.r.backup, label);
    assert.match(seen.hero, offline ? /Saved backup forecast/ : /Backup forecast/, label);
    // "Saved" is for a page without a live answer. Online, nothing was saved.
    const dated = offline && name !== 'no hours' ? 'Saved' : 'Checked', runs = seen.r.backup.runs.map(run => run.name + ' · 2h old').join(' ');
    for (const line of [seen.stamp, seen.port]) assert.match(line, new RegExp(dated + ' [^·]+ PT ' + runs + ' .*Check again'), label);
    assert.doesNotMatch(seen.stamp + seen.port, /oldest run|Forecast ·/, label);
    assert.equal(seen.held, true, label);
    assert.match(seen.page, /See the backup forecast for this window/, label);
    assert.match(seen.about, new RegExp('Pacific\\. ' + (dated === 'Saved' ? 'Saved' : 'Last check') + ' [^.]+ PT\\.'), label);
    assert.ok(seen.r.comfort === null && (mode === 'Boat' || seen.r.comfortScore === null), label);
  }
  // Without the list, no age is given for a run dated in the future.
  assert.doesNotMatch((await screens(unlisted({...ctx, ...cases['a future ECMWF run']}))).stamp, /NOAA|oldest run/);
});

test('a missing bulletin check, one model or an advisory keeps its caution and the direct check', async () => {
  const {ctx} = await region(undefined, {edit: LATER})(), {second} = listed(ctx), why = await load('reasons');
  const ecmwf = change => withPoint(ctx, {second: {...second, ...change}});
  for (const mode of ['Boat', 'Charter']) for (const [name, change, line] of [
    ['no check', unread(ctx), 'NOAA GFS + ECMWF · oldest run 2h old'], ['no ECMWF hour', ecmwf({missing: [start]}), 'NOAA GFS + ECMWF · oldest run 2h old'],
    ['an old ECMWF run', ecmwf({seaAt: now - 22 * HOUR}), 'NOAA GFS + ECMWF · oldest run 22h old'], ['no ECMWF run', ecmwf({windAt: null, seaAt: null}), 'NOAA GFS · oldest run 2h old']]) {
    const [both, main] = [await screens({...ctx, mode}, change), await screens(unlisted({...ctx, mode, ...change}))], label = mode + ' ' + name;
    assert.deepEqual(ratings(both.r), ratings(main.r), label);
    assert.deepEqual([both.r.comfort, both.r.comfortScore], [null, null], label);
    assert.ok(both.stamp.includes(line) && both.stamp.includes('Check again') && !both.stamp.includes('Saved'), label);
    assert.doesNotMatch(both.hero, /Backup forecast/, label);
    if (name === 'no check' && mode === 'Charter') assert.match(text(why.comfortWhy(both.r, both.c)), /Marine bulletins need a fresh check\. .*Check again/);
  }
  const alert = (await region(undefined, {edit: LATER, events: ['Small Craft Advisory']})()).ctx;
  for (const mode of ['Boat', 'Charter']) {
    const seen = await screens(alert, {mode});
    assert.match(seen.hero, /Small Craft Advisory/, mode);
    assert.equal(seen.r.comfortScore, 1, mode);
    assert.match(seen.stamp, /oldest run 2h old .*Check again/, mode);
  }
});

test('the stamp names ECMWF when either its wind or its waves feed the readings, and only then', async () => {
  // Through the regional reader. The older ECMWF run dates the stamp, so its name must stand beside that age.
  const age = {[IFS]: 5 * HOUR, [WAM]: 13 * HOUR};
  const edit = m => { LATER(m); for (const {hourly} of m[WAM].data) hourly.wave_height.fill(3); };
  for (const [name, down, times, peaks, line] of [
    ['both', [], [5, 13], [6, 3], 'NOAA GFS + ECMWF · oldest run 13h old'], ['waves only', [IFS], [null, 13], [4, 3], 'NOAA GFS + ECMWF · oldest run 13h old'],
    ['wind only', [WAM], [5, null], [6, 2.3], 'NOAA GFS + ECMWF · oldest run 5h old'], ['neither', EUROPE, [null, null], [4, 2.3], 'NOAA GFS · oldest run 2h old']]) {
    const {ctx} = await region(undefined, {age, edit})(down), {second, hours} = listed(ctx);
    assert.deepEqual([second.windAt, second.seaAt], times.map(h => h && now - h * HOUR), name);
    if (down.length) assert.deepEqual(second.missing, hours.map(([t]) => t), name + ': every hour lacks a model');
    for (const mode of ['Boat', 'Charter']) for (const offline of [false, true]) for (const list of [ctx, unlisted(ctx)]) {
      const seen = await screens(list, {mode, offline}), label = [name, mode, offline ? 'offline' : 'online', list === ctx ? 'listed' : 'unlisted'].join(' ');
      for (const place of [seen.stamp, seen.port, seen.hours]) assert.ok(place.includes(' PT ' + line), label + ': ' + place);
      assert.deepEqual([seen.r.metrics.wind, seen.r.metrics.wave], peaks, label);
      // One model alone gives no Charter ride score and calls no Boat hour calm. Online, its 3 ft seas still count as bumpy.
      if (down.length) assert.equal(seen.r.comfortScore ?? null, mode === 'Boat' && !offline && peaks[1] === 3 ? 5 : null, label);
    }
  }
});

test('a rougher backup still warns beside a complete main forecast, in every style', async () => {
  const {ctx} = await region(undefined, {edit: LATER})(), point = listed(ctx);
  const rougher = (key, value, change = {}) => withPoint(ctx, {...change, backup: point.backup.map(run => run.key === key ? {...run, values: run.values.map(([t, v]) => [t, t === start + HOUR ? value : v])} : run)});
  for (const mode of MODES) for (const [key, value] of [['seas', 6.6], ['wind', 14]]) for (const offline of [false, true]) {
    const seen = await screens(ctx, {mode, offline, ...rougher(key, value)}), label = [mode, key, offline].join(' ');
    assert.ok(seen.hero.includes(ROUGHER), label);
    assert.match(seen.stamp, new RegExp(BOTH + ' .*Check again'), label);
    // The number stays the main forecast's own.
    const calm = await screens(ctx, {mode, offline});
    assert.deepEqual([seen.r.comfortScore, seen.r.fishing.score], [calm.r.comfortScore, calm.r.fishing.score], label);
    if (mode === 'Boat') { assert.equal(seen.r.title, 'Above comfort limits', label); continue; }
    assert.ok(seen.port.includes(ROUGHER) && seen.held, label);
    if (mode === 'Charter') assert.ok(seen.hours.includes(ROUGHER) && seen.page.includes('For reference only.'), label);
  }
  // At the limits, or no rougher than the readings the score already uses, there is nothing to add.
  const heavy = {hours: point.hours.map(h => h.with(4, 6.6).with(1, 14).with(2, 18))};
  for (const change of [rougher('seas', 4), rougher('wind', 10), rougher('seas', 6.6, heavy), rougher('wind', 14, heavy)])
    assert.match((await screens(ctx, {mode: 'Charter', ...change})).hero, /^ ?Should I go\?/);
});

test('a boat plan keeps the backup warning of its departure, as a comparison without a schedule or a link', async t => {
  const [{restoreCourse, routeCode, launches}, {shortlist, project}, sharing, ui, spanish] = await Promise.all(['itinerary', 'spots', 'sharing', 'ui', 'spanish'].map(load));
  const {ctx} = await region(undefined, {edit: LATER})(), slot = 10, leave = day.windowStart(date, slot), spare = listed(ctx).backup;
  t.mock.timers.enable({apis: ['Date'], now: now * 1000});
  const frame = [87600, 207800, 900, 900], launch = launches(home.id)[0];
  const cells = [[-119.70, 34.37], [-119.66, 34.36]].map(xy => { const [x, y] = project(xy, frame); return {x: Math.round(x), y: Math.round(y), distance: 5200}; });
  const code = routeCode(launch, 15, 12, 'AB', shortlist(cells, frame[1]), frame);
  const backup = (wind, seas, change = {}, first = 0) => spare.map(run => ({...run, ...change, values: run.values.map(([at, v]) => [at, at < leave + first * HOUR ? v : run.key === 'wind' ? wind : seas])}));
  const trip = (change, over = {}) => { const c = {...ctx, ...withPoint(ctx, change), slot, view: 'map', heat: true, ...over}; return {...c, r: day.outlook(c)}; };
  const SAID = 'Comparison only. No schedule or sharing.', status = {isConnected: true};
  /** What the map, its Share menu and a tapped link say about `held`, a plan already open, or the plan as the link opens it. */
  const open = async (c, held = restoreCourse(c, code, cells, frame, now)) => {
    const seen = {...c, itinerary: held}, {draft, reason} = held.notice(seen), menu = text(sharing.menu(seen)), link = sharing.address(seen);
    if (draft) { status.textContent = ''; await sharing.offer('copyPlan', seen, status, assert.fail); assert.equal(status.textContent, ui.tr(SAID)); }
    assert.deepEqual([/Copy link|Share an image|Copiar enlace/.test(menu), link.includes('plan='), !!held.visit(seen, held.route.stops[0], false, now)], [!draft, !draft, !draft && !held.route.comparison]);
    return {held, draft, reason, menu, title: c.r.title, stops: held.route.stops.map(s => s.letter).join('')};
  };
  const good = await open(trip({backup: undefined})), plain = ({comparison, ...route}) => route;
  assert.deepEqual([good.draft, good.held.route.comparison, good.reason], ['', false, 'Includes your return.']);

  // At the limits, only after the departure window, with an old run or with no backup, the plan is as before.
  for (const [name, list] of Object.entries({'at the limits': backup(10, 4), 'rough after the window': backup(14, 6.6, {}, 3), 'an old run': backup(14, 6.6, {issued: now - 18 * HOUR - 1})}))
    assert.deepEqual(await open(trip({backup: list})).then(p => [p.draft, p.reason, p.held.route]), ['', good.reason, good.held.route], name);

  for (const [name, list] of Object.entries({seas: backup(4, 4.1), wind: backup(10.1, 2), 'the last hour': backup(4, 4.1, {}, 2)})) {
    const c = trip({backup: list}), got = await open(c), kept = await open(c, good.held);
    // The link still opens its stops. Trip, the plan it opens and one that was open before say the same.
    assert.deepEqual([got.title, got.stops, got.held.route.comparison], ['Above comfort limits', 'AB', true], name);
    for (const seen of [got, kept]) assert.deepEqual([seen.draft, seen.reason, seen.menu.includes(SAID + ' ' + ROUGHER)], ['Recheck', ROUGHER, true], name);
    // No leg, time or rating reads the backup.
    assert.deepEqual(plain(got.held.route), plain(good.held.route), name);
    assert.deepEqual([c.r.comfort, c.r.fishing.score], [trip({backup: undefined}).r.comfort, trip({backup: undefined}).r.fishing.score], name);
  }

  // A stricter reason stays, and stays first.
  const rough = {backup: backup(4, 4.1)}, gale = {name: 'Gale Warning', from: leave, until: leave + 9 * HOUR, expires: leave + 9 * HOUR};
  const zones = change => ({...withPoint(ctx, rough).pack, zones: ctx.pack.zones.map(z => ({...z, ...change}))});
  for (const [name, c, draft, first] of [
    ['an alert', trip(rough, {pack: zones({events: [gale]})}), 'Marine alert', 'Gale Warning'],
    ['no bulletin check', trip(rough, {pack: zones({checked: null})}), 'Recheck', 'Some checks are missing. Refresh the plan. · Warnings may be incomplete.'],
    ['a rough main forecast', trip({...rough, hours: listed(ctx).hours.map(h => h[0] === leave + 4 * HOUR ? h.with(4, 6.6) : h)}), 'Rough ride', 'Conditions exceed the reference boat’s limits.']]) {
    const got = await open(c);
    assert.deepEqual([got.draft, got.reason], [draft, first + ' · ' + ROUGHER], name);
  }

  // The regional reader puts the higher model in a complete main hour, so the plan has already named that reading.
  // Where NOAA lacks the hour, only the backup can. Both stay a comparison.
  const OVER = 'Conditions exceed the reference boat’s limits.', GAP = 'Some checks are missing. Refresh the plan.';
  const read = async (model, field, value, gap) => {
    const put = (m, id, name, v, offset = 1) => { for (const {hourly} of m[id].data) hourly[name][hourly.time.indexOf(leave + offset * HOUR)] = v; };
    // The gust at the end of the raised wind interval must be usable for the complete control.
    const {ctx: seen} = await region(undefined, {edit: m => { LATER(m); put(m, model, field, value); if (model === IFS) put(m, model, 'wind_gusts_10m', value, 2); if (gap) put(m, model === WAM ? WAVE : GFS, field, null); }})();
    return trip({}, {pack: seen.pack});
  };
  for (const [key, model, field, value] of [['seas', WAM, 'wave_height', 4.2], ['wind', IFS, 'wind_speed_10m', 10.1]]) {
    const whole = await read(model, field, value), gap = await read(model, field, value, true);
    assert.deepEqual([whole.r.backup[key], whole.r.metrics[key === 'seas' ? 'wave' : 'wind'], gap.r.backup[key], gap.r.metrics], [value, value, value, null], key);
    const [once, named] = [await open(whole), await open(gap)];
    assert.deepEqual([once.draft, once.reason, once.held.route.comparison], ['Rough ride', OVER, true], key);
    assert.deepEqual([named.draft, named.reason, named.held.route.comparison], ['Recheck', GAP + ' · ' + ROUGHER, true], key);
  }

  // The backup is still named when it says more than the main forecast, or when that forecast or its check is not current.
  const heavy = (changes = [[4, 4.2]]) => listed(ctx).hours.map(h => h[0] === leave + HOUR ? changes.reduce((row, [n, v]) => row.with(n, v), h) : h);
  const same = {hours: heavy(), backup: backup(4, 4.2)}, known = await open(trip(same)), late = now - 18 * HOUR - 1;
  assert.equal(known.reason, OVER);
  for (const [name, c, held] of [
    ['higher backup seas', trip({...same, backup: backup(4, 4.3)})], ['backup wind too', trip({...same, backup: backup(10.1, 4.2)})],
    ['low visibility', trip({...same, hours: heavy([[8, 2000]])})], ['an old main run', trip({...same, windAt: late, seaAt: late})],
    ['an alert', trip(same, {pack: {...withPoint(ctx, same).pack, zones: zones({events: [gale]}).zones}})],
    ['no bulletin check', trip(same, {pack: {...withPoint(ctx, same).pack, zones: zones({checked: null}).zones}})],
    ['a saved page', trip(same, {cached: true}), known.held], ['an offline page', trip(same, {offline: true}), known.held]]) {
    const got = await open(c, held);
    assert.ok(got.draft && got.reason.endsWith(ROUGHER), name + ': ' + got.reason);
  }

  // The open plan now rates the new main hours too. At the same height it already
  // names the limit. If the backup climbs higher, both warnings must appear.
  const held = (await open(trip({backup: undefined}))).held;
  for (const [change, reason] of [[same, OVER], [{...same, backup: backup(4, 4.3)}, OVER + ' · ' + ROUGHER]]) {
    const c = trip(change), refreshed = await open(c, held), reopened = await open(c);
    assert.deepEqual([refreshed.stops, refreshed.draft, refreshed.reason, held.route.comparison], ['AB', 'Rough ride', reason, true]);
    assert.deepEqual(held.route, reopened.held.route);
    assert.equal(refreshed.menu, reopened.menu);
  }

  ui.useSpanish(spanish);
  t.after(() => ui.useSpanish(undefined));
  assert.equal((await open(trip(rough))).reason, spanish.copy[ROUGHER]);
});

test('an open boat plan follows newer readings through the return, and only those', async t => {
  const [{restoreCourse, routeCode, launches, itineraryKey}, {shortlist, project}, sharing, ui] = await Promise.all(['itinerary', 'spots', 'sharing', 'ui'].map(load));
  const {ctx} = await region(undefined, {age: {[GFS]: 5 * HOUR}})(), slot = 10, back = 15, leave = day.windowStart(date, slot);
  t.mock.timers.enable({apis: ['Date'], now: now * 1000});
  const frame = [87600, 207800, 900, 900], launch = launches(home.id)[0];
  const trip = (pack, over = {}) => { const c = {...ctx, slot, view: 'trip', heat: true, pack, ...over}; return {...c, r: day.outlook(c)}; };
  const first = trip(ctx.pack), other = directory.ports.find(p => p.region === home.region && p.point !== home.point);
  // As on the chart, each stop keeps the forecast it was listed with. The second one belongs to another point.
  const cells = [[[-119.70, 34.37], home], [[-119.66, 34.36], other]].map(([xy, place]) => { const [x, y] = project(xy, frame);
    return {x: Math.round(x), y: Math.round(y), distance: 5200, rating: {context: {...first, place: {...home, point: place.point}}}}; });
  const code = routeCode(launch, back, 12, 'AB', shortlist(cells, frame[1]), frame);
  const plan = () => restoreCourse({...first, view: 'map'}, code, cells, frame, now);
  /** The next answer for this coast. `edit` changes the hours of the named points. */
  const answer = (edit = h => h, {points = Object.keys(ctx.pack.points), at = now + 61, read = {}} = {}) => ({...structuredClone(ctx.pack), saved: at, zones: ctx.pack.zones.map(z => ({...z, checked: at})),
    points: Object.fromEntries(Object.entries(ctx.pack.points).map(([id, p]) => [id, {...structuredClone(p), ...read, hours: points.includes(id) ? p.hours.map(edit).filter(Boolean) : p.hours}]))});
  const only = (hour, change) => h => h[0] === leave + hour * HOUR ? change(h) : h;
  /** What Trip, its Share menu and a tapped link say about `held` once `pack` is there. */
  const open = async (held, pack, over = {}) => {
    const c = {...trip(pack, {now: now + 61, ...over}), itinerary: held}, page = text(views.trip(c)), shared = {...c, view: 'map'};
    const {draft, reason} = held.notice(c), menu = text(sharing.menu(shared)), status = {isConnected: true, textContent: ''};
    if (draft) { await sharing.offer('copyPlan', shared, status, assert.fail); assert.equal(status.textContent, 'Comparison only. No schedule or sharing.'); }
    assert.deepEqual([page.includes('Draft only.'), page.includes('Includes your return.'), /Copy link|Share an image/.test(menu), sharing.address(shared).includes('plan=')], [!!draft, !draft, !draft, !draft]);
    return {draft, reason, route: held.route, message: picture.copy(shared, held).message};
  };
  const good = await open(plan(), ctx.pack);
  assert.deepEqual([good.draft, good.route.worst, good.route.order], ['', 10, 'AB']);

  // The same readings again, or a rough hour before the departure or after the return, leave every leg, time and word as it was.
  for (const [name, edit] of Object.entries({'read again': undefined, 'an hour before': only(-1, h => h.with(4, 6.6)), 'an hour after': only(6, h => h.with(4, 6.6))}))
    assert.deepEqual(await open(plan(), answer(edit)), good, name);
  // Within the limits the plan stays, with the new rating.
  const bumpy = await open(plan(), answer(h => h.with(4, 3)));
  assert.deepEqual([bumpy.draft, bumpy.route.worst, bumpy.route.arrive], ['', 5, good.route.arrive]);
  assert.match(bumpy.message, /^Lowest hourly comfort is 5 out of 10\./);

  const LIMITS = 'Conditions exceed the reference boat’s limits.', MISSING = 'Some checks are missing. Refresh the plan.';
  for (const [name, edit, draft, reason, options] of [
    ['seas', h => h.with(4, 4.1), 'Rough ride', LIMITS], ['gusts', h => h.with(2, 16), 'Rough ride', LIMITS], ['visibility', h => h.with(8, 2000), 'Rough ride', LIMITS],
    ['only the return', only(5, h => h.with(4, 4.1)), 'Rough ride', LIMITS], ['only the second stop', h => h.with(4, 4.1), 'Rough ride', LIMITS, {points: [other.point]}],
    ['a missing hour', only(4, () => null), 'Recheck', MISSING], ['a missing reading', only(4, h => h.with(1, null)), 'Recheck', MISSING]]) {
    const held = plan(), rough = answer(edit, options), got = await open(held, rough);
    assert.deepEqual([got.draft, got.reason, got.route.order, got.route.stops.length], [draft, reason, 'AB', 2], name);
    assert.doesNotMatch(got.message, /Lowest hourly comfort is (10|5)/, name);
    // A copy of the earlier forecast, such as an open picture has, cannot bring the old rating back. A newer answer can.
    assert.equal((await open(held, ctx.pack)).draft, draft, name);
    assert.deepEqual(await open(held, answer(undefined, {at: now + 122}), {now: now + 122}), good, name);
  }

  // The same file, once its run is 18 hours old.
  const aged = plan();
  assert.deepEqual([13 * HOUR, 13 * HOUR + 1].map(s => { aged.notice({...trip(ctx.pack, {now: now + s}), itinerary: aged}); return aged.route.complete; }), [true, false]);
  // Another day does not touch the plan.
  const kept = plan(), before = kept.route, next = trip(answer(h => h.with(4, 6.6)), {day: day.shift(date, 1)});
  assert.notEqual(itineraryKey(next), kept.key);
  kept.notice({...next, itinerary: kept});
  assert.equal(kept.route, before);

  // On the water the hours already begun keep their rating. The hours ahead still count.
  const late = leave + HOUR + 60, read = {windAt: late, seaAt: late, second: {windAt: late, seaAt: late, missing: []}};
  for (const [edit, draft] of [[undefined, ''], [only(0, () => null), ''], [only(4, h => h.with(4, 4.1)), 'Rough ride'], [only(4, () => null), 'Recheck']]) {
    const held = plan(), c = trip(answer(edit, {at: late, read}), {now: late});
    assert.equal(held.notice({...c, itinerary: held}).draft, draft);
  }

  const spanish = await load('spanish');
  ui.useSpanish(spanish);
  t.after(() => ui.useSpanish(undefined));
  const held = plan(), c = {...trip(answer(h => h.with(4, 4.1)), {now: now + 61}), itinerary: held};
  assert.equal(held.notice(c).reason, spanish.copy[LIMITS]);
});

test('an open page is drawn again when the age it shows changes', async () => {
  const {ctx} = await region(undefined, {age: {[GFS]: 3 * HOUR - 60}, edit: LATER})(), {r} = await screens(ctx);
  assert.ok(r.backup);
  const clock = t => views.forecastClock({...r, backup: {...r.backup, runs: []}}, t);
  assert.notEqual(clock(now), clock(now + 60));
});

// A failed update must not make yesterday's blend look like a younger NOAA-only forecast.
// Use the same regional feed and edge history that supply the card and its Hourly sheet.
for (const edge of [false, true]) test('the saved run names and age follow the retained hours through ' + (edge ? 'edge history' : 'the feed'), async t => {
  const age = {[GFS]: 3 * HOUR, [WAVE]: 4 * HOUR, [IFS]: 8 * HOUR, [WAM]: 9 * HOUR};
  for (const absent of [[], [IFS], [WAM], EUROPE]) {
    const read = region('san-diego', {age, edge: edge ? t : null}), baseline = await read(absent);
    const expected = absent.length === 2 ? 'NOAA GFS and GFS-Wave · oldest run 5h old' :
      'NOAA GFS + ECMWF · oldest run ' + (absent.includes(WAM) ? 9 : 10) + 'h old';
    for (const later of [HOUR, 61]) {
      const {ctx, r, page} = await read(['forecast', 'nws'], {later});
      assert.ok(r.previous, 'still have a reference');
      const card = text(views.forecastReference(ctx)), panel = text(views.panel('hours', ctx));
      for (const visible of [page, card, panel]) {
        assert.ok(visible.includes(expected), card);
        assert.match(visible, /Saved forecast · reference only/);
      }
      assert.match(panel, /These readings don’t count toward either score/);
      const source = baseline.ctx.pack.points[ctx.place.point];
      assert.deepEqual(r.previous.hours, source.hours);
      assert.equal(r.previous.saved, now);
      assert.deepEqual(r.previous.models, {windAt: source.second.windAt, seaAt: source.second.seaAt});
      assert.match(views.forecastClock(r, ctx.now), new RegExp(expected.match(/\d+h old/)[0]));
      assert.equal(r.backup, null);
      assert.deepEqual([r.comfort, r.comfortScore, r.estimate], [null, null, null]);
      assert.match(card, new RegExp('Peak wind ' + (absent.includes(IFS) ? 4 : 6) + ' kt · Seas up to ' + (absent.includes(WAM) ? '2\\.3' : '2\\.4') + ' ft'));
    }
  }
});

test('old or malformed model dates leave the values visible with unknown provenance', async () => {
  const {project} = await import('../release/rebuild-a/server/tools/feeds.mjs');
  const {ctx} = await region(undefined, {age: old(8)})();
  const {pack, area, place} = ctx, at = now + HOUR;
  const keep = prior => project(area, [place, area], null, null, at, prior);
  const check = previous => {
    assert.equal(previous.saved, now);
    assert.deepEqual(previous.hours, pack.points[place.point].hours);
    const copy = text(views.forecastReference({r: {...ctx.r, previous, coastal: null}, now: at}));
    assert.match(copy, /Source and run time unknown/);
    assert.doesNotMatch(copy, /NOAA|ECMWF|oldest run/);
    assert.match(copy, /Peak wind 6 kt · Seas up to 2\.4 ft/);
  };
  const recent = keep(pack);
  for (const models of [undefined, null, {}, {seaAt: null}, {windAt: now + 1, seaAt: null},
    {windAt: now - 36 * HOUR - 1, seaAt: now}, {windAt: now, seaAt: now - 36 * HOUR - 1},
    {windAt: String(now), seaAt: now}, {windAt: 0, seaAt: now}, {windAt: now, seaAt: now - 0.5}]) {
    const first = structuredClone(pack);
    first.points[place.point].second = models;
    const old = structuredClone(recent);
    old.points[place.point].previous.models = models;
    check(old.points[place.point].previous);
    for (const prior of [old, first]) {
      const previous = keep(prior).points[place.point].previous;
      assert.equal(previous.models, undefined);
      check(previous);
    }
  }
});

// Exercise both ways a retained full edition can win. The ordinary regional copy
// would otherwise hide an omitted date in the edge history.
for (const discard of [true, false]) test('a blended full edition wins beside ' + (discard ? 'no entry' : 'a later empty entry'), async t => {
  const id = 'san-diego', age = {[GFS]: 3 * HOUR, [WAVE]: 4 * HOUR, [IFS]: 8 * HOUR, [WAM]: 9 * HOUR};
  const read = region(id, {age, edge: t, prepare: (rows, at) => {
    if (at === now) return;
    const key = 'https://skippercast.com' + scope + 'data/' + id + '.json';
    assert.ok([...rows.keys()].some(k => k.startsWith(key + '/weather/full/')), 'full edition stored');
    rows.delete(key + '/weather');
    if (discard) rows.delete(key);
    else {
      const points = Object.fromEntries(directory.ports.filter(p => p.region === id).map(p => [p.point, {hours: []}]));
      rows.set(key, Response.json({id, saved: now + 120, points, zones: []}));
    }
  }});
  const first = await read();
  const {ctx, r} = await read(['forecast', 'nws'], {later: HOUR});
  assert.equal(r.previous?.saved, now);
  assert.deepEqual(r.previous.hours, first.ctx.pack.points[ctx.place.point].hours);
  assert.deepEqual(r.previous.models, {windAt: now - 8 * HOUR, seaAt: now - 9 * HOUR});
  assert.match(text(views.panel('hours', ctx)), /NOAA GFS \+ ECMWF · oldest run 10h old/);
});
