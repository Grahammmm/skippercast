// AGE-5688: the peak gust of an hour is dated at its end, so a 7 to 10 am trip reads the gusts dated 8, 9 and 10 am.
// Bug caught: a 37.2 kt gust from 9 to 10 am left a Boat trip at 10/10, and one from 6 to 7 am gave a calm trip 2/10.
// Invented model runs pass through the forecast builder of the release and the built guest. No network.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';
import {project} from '../release/rebuild-a/server/tools/feeds.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope, directory} = original;
let dist, root, files, guide, day, views, styleGuide;
const load = id => import(pathToFileURL(join(root, files.findLast(f => f.startsWith(id + '.') && f.endsWith('.js')))));
before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'trip-gust-'));
  root = join(dist, 'client', scope);
  const entry = join(dist, 'server/edition.mjs');
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), entry);
  await cp(new URL('client' + scope, kit), root, {recursive: true, filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  files = (await import(pathToFileURL(entry))).default.staticFiles;
  [day, views, styleGuide] = await Promise.all(['day', 'views', 'conditions'].map(load));
  guide = JSON.parse(await readFile(new URL('client' + scope + 'data/guide.json', kit), 'utf8'));
  guide.species = (await load('places')).tripCatalog(guide.species, true);
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

const HOUR = 3600, PEAK = 37.2, GUST = 'wind_gusts_10m', GFS = 'gfs_global', IFS = 'ecmwf_ifs025', WAVE = 'ncep_gfswave016', WAM = 'ecmwf_wam';
const place = directory.ports.find(p => p.id === 'monterey'), area = directory.areas.find(a => a.region === place.region);
const DATE = '2026-12-26', start = Date.parse(DATE + 'T07:00:00-08:00') / 1000, now = start - 12 * HOUR;
const CALM = {[GFS]: {wind_speed_10m: ['kn', 5.2], [GUST]: ['kn', 8.2], wind_direction_10m: ['°', 240], visibility: ['m', 21000], precipitation: ['mm', 0]}, [IFS]: {wind_speed_10m: ['kn', 5], [GUST]: ['kn', 8]},
  [WAVE]: {wave_height: ['ft', 2], wave_period: ['s', 12], wave_direction: ['°', 260], swell_wave_height: ['ft', 1.2], swell_wave_period: ['s', 13]}, [WAM]: {wave_height: ['ft', 1.8], wave_period: ['s', 12]}};
/** The saved file as the release builds it. `edit(put, models)` changes a reading: put(model, field, hour from the start, value). */
function packOf(edit = () => {}, from = start) {
  const issue = now - 4 * HOUR, time = Array.from({length: 60}, (_, i) => from + (i - 24) * HOUR), models = {};
  for (const [id, fields] of Object.entries(CALM)) models[id] = {meta: {last_run_initialisation_time: issue, cycle_iso: new Date(issue * 1000).toISOString()},
    data: [{latitude: place.xy[1], longitude: place.xy[0], hourly_units: {time: 'unixtime', ...Object.fromEntries(Object.entries(fields).map(([f, [unit]]) => [f, unit]))},
      hourly: {time, ...Object.fromEntries(Object.entries(fields).map(([f, [, v]]) => [f, time.map(() => v)]))}}]};
  edit((id, field, hour, value) => { models[id].data[0].hourly[field][time.indexOf(from + hour * HOUR)] = value; }, models);
  const forecast = {region_id: place.region, requested_points: [[place.point, place.xy[1], place.xy[0]]], models};
  return {...project(area, [place, area], forecast, null, now), zones: area.zones.map(zone => ({zone, checked: now, events: []})), shore: []};
}
const pointOf = pack => pack.points[place.point];
/** The same file with its point changed, as an earlier release or a damaged copy may hold it. */
const changed = (change, pack = packOf()) => { change(pointOf(pack), pack); return pack; };
function look(pack, mode = 'Boat', extra = {}) {
  const ctx = {places: directory, place, area, guide, day: DATE, slot: 7, now, pack, view: 'trip', mode, target: 'reef-fish', ...mode === 'Boat' ? {} : {styleGuide}, ...extra}, was = JSON.stringify(pack);
  ctx.r = day.outlook(ctx);
  ctx.hours = day.timeline(ctx).filter(h => h.t >= start && h.t < start + 3 * HOUR);
  assert.equal(JSON.stringify(pack), was, 'the saved file is only read');
  return ctx;
}
const score = (pack, mode) => look(pack, mode).r.comfortScore;
const text = html => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('a peak counts in the hour it ends, whichever model has it, on the trip and in each hour', () => {
  for (const model of [GFS, IFS]) for (const [at, hit] of [[0, null], [1, 0], [2, 1], [3, 2], [4, null]]) {
    const pack = packOf(put => put(model, GUST, at, PEAK)), why = model + ' ' + at, expected = [0, 1, 2].map(i => i === hit ? PEAK : 8.2);
    for (const [mode, calm, rough, hourly] of [['Boat', 10, 2, [10, 2]], ['Charter', 9, 3]]) {
      const {r, hours, ...ctx} = look(pack, mode);
      assert.deepEqual([r.comfortScore, r.metrics.gust], hit === null ? [calm, 8.2] : [rough, PEAK], mode + ' ' + why);
      assert.deepEqual(r.rows.map(h => h[2]), expected, why);
      assert.deepEqual(hours.map(h => h.row[2]), expected, why);
      if (hourly) assert.deepEqual(hours.map(h => h.comfort), [0, 1, 2].map(i => hourly[+(i === hit)]), why);
      assert.match(text(views.trip({...ctx, r})), hit === null ? /Gusts 8\.2 kt/ : /Gusts 37\.2 kt/, mode + ' ' + why);
      // Every other reading keeps its own time, and agrees with the rows the coast already had.
      assert.deepEqual(r.rows.map(h => h.toSpliced(2, 1)), pointOf(pack).hours.filter(h => h[0] >= start && h[0] < start + 3 * HOUR).map(h => h.toSpliced(2, 1)));
      assert.deepEqual(r.rows.map(h => h.slice(0, 3)), pointOf(pack).coast.filter(h => h[0] >= start && h[0] < start + 3 * HOUR).map(h => h.slice(0, 3)));
    }
    // Shore and dive read the coast rows, whose gust is paired already.
    for (const mode of ['Shore', 'Spearfishing']) assert.equal(look(pack, mode).r.style.gust, hit === null ? 8.2 : PEAK, mode + ' ' + why);
  }
  const fishing = at => look(packOf(put => put(GFS, GUST, at, PEAK))).r.fishing.score, calm = look(packOf()).r.fishing.score;
  assert.deepEqual([fishing(0), fishing(4)], [calm, calm]);
  assert.ok(fishing(3) < calm);
});

test('one hour, midnight and both clock changes keep the same rule', () => {
  for (const [iso, duration] of [[DATE + 'T07:00:00-08:00', 1], [DATE + 'T23:00:00-08:00', 3], ['2027-03-14T01:00:00-08:00', 3], ['2026-11-01T00:00:00-07:00', 3]]) {
    const from = Date.parse(iso) / 1000, clock = Math.min(now, from - 12 * HOUR);
    for (const [at, gust] of [[0, 8.2], [duration, PEAK], [duration + 1, 8.2]]) {
      // The rule does not depend on the date, so one built file moves to each.
      const shift = from - start, pack = changed(p => { p.hours = p.hours.map(h => h.with(0, h[0] + shift));
        p.second.seas = Object.fromEntries(Object.entries(p.second.seas).map(([t, v]) => [+t + shift, v]));
        p.windAt = p.seaAt = p.second.windAt = p.second.seaAt = clock - HOUR; }, packOf(put => put(GFS, GUST, at, PEAK)));
      pack.saved = clock; for (const z of pack.zones) z.checked = clock;
      const r = day.assess({area, place, pack, mode: 'Boat', now: clock}, from, duration);
      assert.deepEqual([r.metrics.gust, r.comfortScore], [gust, gust === PEAK ? 2 : 10], [iso, duration, at].join(' '));
    }
  }
});

test('a last gust that is missing, or that only one model has, is never a calm trip', () => {
  const drop = (model, value = null) => packOf(put => put(model, GUST, 3, value)), end = start + 3 * HOUR;
  const cases = {
    'no NOAA gust': drop(GFS), 'no ECMWF gust': drop(IFS), 'NOAA below its wind': drop(GFS, 2), 'ECMWF below its wind': drop(IFS, 2),
    'the NOAA run ends a second early': packOf((_, m) => { m[GFS].meta.data_end_time = end - 1; }), 'the ECMWF run ends a second early': packOf((_, m) => { m[IFS].meta.data_end_time = end - 1; }),
    'no last row': changed(p => { p.hours = p.hours.filter(h => h[0] !== end); }), 'the last row twice': changed(p => { p.hours = p.hours.flatMap(h => h[0] === end ? [h, h] : [h]); }),
    'a word': changed(p => { p.hours = p.hours.map(h => h[0] === end ? h.with(2, '8') : h); }), 'a row half an hour late': changed(p => { p.hours = p.hours.map(h => h[0] === end ? h.with(0, end + 1800) : h); }),
    // Saved before the file named the gaps of the coast rows.
    'an older list': changed(p => { delete p.second.coast; delete p.coast; p.second.missing = [end]; }), 'a damaged list': changed(p => { p.second.coast = 'x'; p.second.missing = [end]; }),
    'no comparison': changed(p => { delete p.second; }),
  };
  for (const [name, pack] of Object.entries(cases)) for (const mode of ['Boat', 'Charter']) {
    const {r, hours, ...ctx} = look(pack, mode);
    assert.equal(r.comfortScore, null, mode + ' ' + name);
    assert.ok(!(r.estimate?.score > 5), name);
    assert.doesNotMatch(text(views.trip({...ctx, r})), /Calmer|Lighter seas/, name);
    if (mode === 'Boat') assert.deepEqual([r.title, hours[2].comfort], ['Check before you go', null], name);
    assert.ok(r.fishing.partial && r.fishing.cap <= 4, name);
  }
});

test('wind at the return cannot erase the peak gust of the preceding hour', () => {
  for (const model of [GFS, IFS]) for (const after of [null, 25]) {
    const pack = packOf(put => {
      put(model, GUST, 3, 18);
      put(model, 'wind_speed_10m', 3, after);
    });
    const {r, hours} = look(pack);
    assert.deepEqual([r.metrics.gust, r.comfortScore, hours[2].row[2]], [18, 2, 18]);
    assert.equal(pointOf(pack).coast.find(h => h[0] === start + 2 * HOUR)[2], 18);
    assert.equal(look(pack, 'Shore').r.style.gust, 18);
  }
});

test('an interior NOAA wind gap keeps the known rough ECMWF return gust', () => {
  const pack = packOf(put => {
    put(GFS, 'wind_speed_10m', 2, null);
    put(IFS, GUST, 3, PEAK);
  });
  const end = start + 3 * HOUR, point = pointOf(pack);
  assert.equal(point.hours.find(row => row[0] === end)[2], PEAK);
  assert.ok(point.second.missing.includes(end));
  const {r, hours, ...ctx} = look(pack);
  assert.deepEqual([r.title, r.comfortScore, hours[2].row[2]], ['Above comfort limits', null, PEAK]);
  assert.equal(point.origins[end][1], 2);
  const credits = ctx => text(views.panel('sources', ctx));
  assert.match(credits({...ctx, r}), /Available readings only.*Gusts 37\.2 kt — ECMWF IFS · .*9:00 am PT – .*10:00 am PT/);
  assert.doesNotMatch(credits({...ctx, r}), /Gusts 37\.2 kt — NOAA/);
  const legacy = look(changed(p => { delete p.origins; }, pack));
  assert.match(credits(legacy), /Gusts 37\.2 kt — Source unknown/);
  assert.deepEqual([legacy.r.title, legacy.r.comfortScore, legacy.hours[2].row[2]], [r.title, r.comfortScore, PEAK]);
  const unverified = packOf(put => { put(GFS, 'wind_speed_10m', 2, null); put(GFS, GUST, 3, PEAK); });
  assert.equal(pointOf(unverified).origins[end][1], 0, 'no source is inferred for an unverifiable interval');
});

test('the row after the trip is read for its gust alone', () => {
  // Its own wind, sea, fog or missing wave do not belong to the trip.
  const later = {wind: put => { put(GFS, 'wind_speed_10m', 3, 7.9); put(IFS, 'wind_speed_10m', 3, 7.9); }, seas: put => put(WAM, 'wave_height', 3, 9.4), fog: put => put(GFS, 'visibility', 3, 300),
    'no wave': put => put(WAVE, 'wave_height', 3, null), 'the NOAA wave run ends': (_, m) => { m[WAVE].meta.data_end_time = start + 2 * HOUR; }, 'the ECMWF wave run ends': (_, m) => { m[WAM].meta.data_end_time = start + 2 * HOUR; },
    'the wind runs end': (_, m) => { m[GFS].meta.data_end_time = m[IFS].meta.data_end_time = start + 3 * HOUR; }};
  for (const [name, edit] of Object.entries(later)) assert.deepEqual([score(packOf(edit)), score(packOf(edit), 'Charter')], [10, 9], name);
  // Files of earlier releases: without coast rows, and without the list of their gaps.
  assert.equal(score(changed(p => { delete p.coast; })), 10);
  assert.equal(score(changed(p => { delete p.coast; delete p.second.coast; })), 10);
  assert.equal(score(changed(p => { delete p.coast; delete p.second.coast; }, packOf(put => put(GFS, GUST, 3, PEAK)))), 2);
});

test('a warning, rough water, fog and old runs keep their place', () => {
  const lost = put => put(GFS, GUST, 3, null), gale = {name: 'Gale Warning', from: start, until: start + 3 * HOUR, expires: start + 9 * HOUR};
  for (const edit of [undefined, lost, put => put(GFS, GUST, 3, PEAK)]) for (const mode of ['Boat', 'Charter']) assert.equal(score(changed((_, pack) => { pack.zones[0].events = [gale]; }, packOf(edit)), mode), 1);
  // A known hazard still shows beside a lost last gust. It has an estimate of 2, not a rating.
  for (const [title, edit] of [['Above comfort limits', put => { lost(put); put(WAM, 'wave_height', 1, 8); }], ['Above comfort limits', put => { lost(put); put(IFS, GUST, 1, PEAK); }], ['Low visibility', put => { lost(put); put(GFS, 'visibility', 0, 800); }]]) {
    const {r} = look(packOf(edit));
    assert.deepEqual([r.title, r.comfortScore, r.estimate.score], [title, null, 2]);
  }
  assert.equal(score(packOf(put => put(GFS, 'visibility', 0, 800))), 2);
  const windy = packOf(put => put(GFS, GUST, 3, PEAK));
  assert.deepEqual([look(windy, 'Boat', {offline: true}).r.title, look(windy, 'Boat', {offline: true}).r.comfortScore], ['Above comfort limits', null]);
  assert.equal(look(packOf(), 'Boat', {offline: true}).r.title, 'Check when online');
  // An old run rates nothing. Its last gust still lowers the fishing outlook, and the saved table shows it in its hour.
  const old = pack => changed(p => { p.windAt = p.seaAt = now - 20 * HOUR; }, pack), aged = look(old(windy));
  assert.deepEqual([aged.r.title, aged.r.comfortScore], ['Forecast out of date', null]);
  assert.ok(aged.r.fishing.deduction > look(old(packOf())).r.fishing.deduction);
  const {hours} = pointOf(windy), previous = look(changed(p => { Object.assign(p, {previous: {saved: now - HOUR, windAt: now - 4 * HOUR, seaAt: now - 4 * HOUR, hours}, hours: [], coast: [], windAt: null, seaAt: null}); }));
  assert.ok(previous.r.previous);
  assert.deepEqual([...String(views.panel('hours', previous)).matchAll(/<tr class="chosen">[^]*?<td>(.*?)<br>(.*?)<\/td>/g)].map(m => m[2]), ['8.2', '8.2', '37.2']);
});

/** One reading at an hour of the day, in both models or in one. */
const reading = (hour, field, value, models = field.startsWith('wave') ? [WAVE, WAM] : field === 'visibility' ? [GFS] : [GFS, IFS]) => packOf(put => { for (const model of models) put(model, field, hour - 7, value); });
const alarm = hour => changed((_, pack) => { pack.zones[0].events = [{name: 'Gale Warning', from: start + (hour - 7) * HOUR, until: start + 12 * HOUR, expires: start + 16 * HOUR}]; });

test('a boat plan counts the return itself, and the gusts up to it but none after it', async () => {
  const {restoreCourse, routeCode, launches, tripHours} = await load('itinerary'), {shortlist} = await load('spots');
  const frame = [83500, 203500, 2200, 3200], cells = [{x: 1100, y: 1100, distance: 5200}], ramp = launches(place.id)[0];
  const plan = (pack, back) => {
    const ctx = {...look(pack), view: 'map', heat: true}, held = restoreCourse(ctx, routeCode(ramp, back, 12, 'A', shortlist(cells, frame[1]), frame), cells, frame, now);
    return {ctx: {...ctx, itinerary: held}, held};
  };
  // Due back at 2 pm, then the same day cut to noon: [over the limits, complete]. The day starts before sunrise, so it is a draft anyway.
  const seen = pack => [14, 12].map(back => {
    const {ctx, held: {route, notice}} = plan(pack, back), {draft} = notice(ctx);
    assert.equal(draft, route.warning ? 'Marine alert' : route.over ? 'Rough ride' : route.complete ? 'Outside daylight' : 'Recheck');
    assert.ok(route.comparison && route.dark);
    return [route.over, route.complete];
  });
  const fine = [false, true], over = [true, true], gap = [null, false];
  for (const models of [[GFS], [IFS]]) {
    for (const [hour, expected] of [[7, [fine, fine]], [8, [over, over]], [12, [over, over]], [13, [over, fine]], [14, [over, fine]], [15, [fine, fine]], [16, [fine, fine]]])
      assert.deepEqual(seen(reading(hour, GUST, PEAK, models)), expected, models + ' peak dated ' + hour);
    for (const [hour, expected] of [[8, [gap, gap]], [12, [gap, gap]], [13, [gap, fine]], [14, [gap, fine]], [15, [fine, fine]]])
      assert.deepEqual(seen(reading(hour, GUST, null, models)), expected, models + ' no gust dated ' + hour);
  }
  // The file may end at the return, or be older than the list of coast gaps.
  assert.deepEqual(seen(changed(p => { p.hours = p.hours.filter(h => h[0] <= start + 7 * HOUR); })), [fine, fine]);
  for (const [hour, expected] of [[14, [gap, fine]], [15, [fine, fine]]])
    assert.deepEqual(seen(changed(p => { delete p.coast; delete p.second.coast; }, reading(hour, GUST, null))), expected, 'older file ' + hour);
  // Everything else still counts at the return itself.
  for (const [field, value] of [['wind_speed_10m', 13], ['wave_height', 7.3], ['visibility', 800]]) {
    const set = hour => changed(p => { p.hours = p.hours.map(h => h[0] === start + (hour - 7) * HOUR ? h.with({wind_speed_10m: 1, wave_height: 4, visibility: 8}[field], value) : h); });
    assert.deepEqual([seen(set(14)), seen(set(15))], [[over, fine], [fine, fine]], field);
    assert.equal(plan(set(14), 14).held.route.rough.at, start + 7 * HOUR, field);
  }
  assert.deepEqual([[14, 14], [14, 12], [15, 14]].map(([hour, back]) => plan(alarm(hour), back).held.route.warning), ['Gale Warning', null, null]);
  // A newer forecast rates the same plan by the same rule.
  for (const [hour, expected] of [[14, over], [15, fine]]) {
    const {ctx, held} = plan(packOf(), 14), pack = {...reading(hour, GUST, PEAK), saved: now + 60};
    held.notice({...ctx, pack, now: now + 60});
    assert.deepEqual([held.route.over, held.route.complete], expected, 'refreshed ' + hour);
  }
  // Away from a return, the hour from 2 to 3 pm keeps its gust.
  const at = tripHours(look(reading(15, GUST, PEAK)));
  assert.deepEqual([at({}, start + 7 * HOUR).over, at({}, start + 7 * HOUR, start + 7 * HOUR).over], [true, false]);
  const returnPeak = packOf(put => { put(IFS, GUST, 14 - 7, PEAK); put(GFS, 'wind_speed_10m', 14 - 7, 30); });
  assert.equal(plan(returnPeak, 14).held.route.rough.returnGust, true);
  assert.equal(plan(returnPeak, 13).held.route.rough, null);
});

test('a kayak trip counts the return itself, and the gusts up to it but none after it', async () => {
  const [{readTrip, forecast}, {paddlePlan, span}] = await Promise.all(['coast', 'paddle'].map(load));
  const places = JSON.parse(await readFile(new URL('client' + scope + 'data/places.json', kit), 'utf8'));
  // The card of Del Monte Beach and the kayak planner on it. A return at 9 am makes three rows, as many as a Boat trip has.
  const seen = (pack, back) => {
    const trip = readTrip(`#coast:g1703279:Kayak:${DATE}:7:reef-fish:k1.own.2.${back}.W`, now), {state} = forecast(places, trip, pack, now, false);
    const {r, usable} = span(places, paddlePlan(trip.spot, trip.slot, trip.setup), trip, pack, now, false);
    assert.deepEqual([state.rows, state.metrics, state.compared], [r.rows, r.metrics, r.compared]);
    assert.deepEqual([r.rows.length, usable], [back - 6, !!r.metrics]);
    return [r.metrics?.gust, r.compared, state.fishing.partial];
  };
  for (const back of [9, 14]) {
    for (const [hour, gust] of [[7, 8.2], [8, PEAK], [back, PEAK], [back + 1, 8.2]]) assert.deepEqual(seen(reading(hour, GUST, PEAK), back), [gust, true, false], back + ' peak dated ' + hour);
    for (const model of [GFS, IFS]) assert.deepEqual(seen(reading(back + 1, GUST, null, [model]), back), [8.2, true, false], model);
    assert.deepEqual(seen(reading(back, GUST, null), back), [undefined, false, true]);
    assert.deepEqual(seen(reading(back, GUST, null, [IFS]), back), [8.2, false, true]);
    assert.deepEqual(seen(reading(back, 'visibility', 800), back).slice(0, 2), [8.2, true]);
  }
  const trip = readTrip(`#coast:g1703279:Kayak:${DATE}:7:reef-fish:k1.own.2.14.W`, now), {metrics, warnings} = forecast(places, trip, changed((_, pack) => { pack.zones = alarm(14).zones; }, reading(14, 'wind_speed_10m', 8)), now, false).state;
  assert.deepEqual([metrics.wind, warnings.length], [8, 1]);
});

test('a beach card and a planned stop read the same gusts as Trip', async () => {
  const [{readTrip, forecast}, {tripHours}] = await Promise.all(['coast', 'itinerary'].map(load));
  const places = JSON.parse(await readFile(new URL('client' + scope + 'data/places.json', kit), 'utf8'));
  places.targets = guide.species;
  for (const [at, gust] of [[0, 8.2], [3, PEAK]]) {
    const pack = packOf(put => put(GFS, GUST, at, PEAK));
    for (const mode of ['Boat', 'Charter', 'Spearfishing']) {
      const trip = readTrip(`#coast:g220605:${mode}:${DATE}:7:reef-fish`, now); // Carmel Beach
      assert.equal(forecast(places, trip, pack, now, false).state.metrics.gust, gust, mode + ' ' + at);
    }
    const stop = tripHours(look(pack))({}, start + 2 * HOUR);
    assert.deepEqual([stop.checked, stop.comfort, stop.over, stop.reading.rows[0][2]], [true, gust === PEAK ? 2 : 10, gust === PEAK, gust]);
  }
});
