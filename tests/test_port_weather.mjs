// Isolated observations, dates and models, including the two ends of a two-hour block.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {planningWeather} from './_port_weather.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json'), 'southern-california': read('../regions/southern-california/region.json')};
globalThis.DEPLOYMENT = {allowed_origins: []};
const {portWeather} = await import('../server/advisor/pages/port-weather.ts');
const {fishingOutlook, FISHING_MODES} = await import('../server/advisor/pages/fishing-score.ts');
const NOW = Date.parse('2026-09-28T19:00:00Z');
const iso = ms => new Date(ms).toISOString();
const current = deps => portWeather(REGIONS['morro-bay'], 'morro-bay', '2026-09-28', NOW, deps);

test('the guide keeps Morro Bay hours and model periods apart, including the end gust', async () => {
  const {intel, deps, wave, air} = planningWeather(NOW);
  const i = intel.forecast.requested_points.findIndex(([id]) => id === 'central');
  const other = intel.forecast.models.ecmwf_wam.data[i];
  other.hourly_units.wave_period = 's';
  wave.hourly.wave_height[0] = 8.14;
  wave.hourly.wave_period[0] = 14.73;
  other.hourly.wave_height[0] = 9.26;
  other.hourly.wave_period[0] = 10.42;
  air.hourly.wind_gusts_10m[1] = 22;
  const first = async () => (await current(deps)).hourly.find(h => h.at === NOW);
  const h = await first();
  assert.deepEqual([h.sample[4], h.sample[5], h.sample[2]], [9.26, 10.42, 22]);
  wave.hourly.wave_period[0] = 17;
  assert.equal((await first()).longSea, true, 'keep the NOAA hold even when ECMWF is higher');
  wave.hourly.wave_height[0] = 1;
  assert.equal((await first()).longSea, false, 'a small long-period component is not the higher sea');
  other.hourly.wave_period[0] = null;
  assert.equal((await first()).sample[5], null);
  wave.hourly.wave_height[0] = 9.26;
  wave.hourly.wave_period[0] = 10.42;
  other.hourly.wave_height[0] = 8.14;
  other.hourly.wave_period[0] = 14.73;
  assert.deepEqual((await first()).sample.slice(4, 6), [9.26, 10.42]);
  wave.hourly.wave_period[0] = null;
  assert.deepEqual((await first()).sample.slice(4, 6), [9.26, null]);
});

test('an alert that starts after the last block is handed on as later, not dropped', async () => {
  const {sources, deps} = planningWeather(NOW), hour = 3600000; // noon Pacific; the outlook ends at 6 pm
  sources['alerts-PZZ645'].data.alerts = [{event: 'Gale Warning', onset: iso(NOW + 8 * hour), ends: iso(NOW + 20 * hour), expires: iso(NOW + 12 * hour)}];
  const tonight = await current(deps);
  assert.deepEqual([tonight.warnings.length, tonight.later.map(a => [a.event, a.start])], [0, [['Gale Warning', NOW + 8 * hour]]]);
  sources['alerts-PZZ645'].data.alerts[0].onset = iso(NOW + 2 * hour);
  const today = await current(deps);
  assert.deepEqual([today.warnings.map(a => a.event), today.later], [['Gale Warning'], []]);
});

test('hourly guides separate tide, light, fading local evidence and exposure by mode', async () => {
  const {air, sources, deps} = planningWeather(NOW), hour = 3600000;
  const ctx = {id: 'morro-bay', date: '2026-09-28', sunrise: new Date(NOW - 6 * hour), sunset: new Date(NOW + 5 * hour)};
  const readOutlook = async (mode, key = 'halibut', age) =>
    fishingOutlook({...ctx, weather: await current(deps)}, mode, {key, age});
  sources.tides.data.predictions = [-2, 4, 10].map((n, i) =>
    ({type: i === 1 ? 'H' : 'L', time: iso(NOW + n * hour), height_ft: i === 1 ? 4 : 1}));
  const {hours} = await readOutlook('boat');
  assert.equal(hours.length, 12);
  assert.equal(hours[8].water, 1.5, 'hour midpoint 90 minutes before high water');
  assert.ok(hours[11].water < hours[8].water, 'smaller on the falling tide');
  assert.deepEqual(hours.filter(h => h.light).map(h => (h.at - NOW) / hour), [-6, -5, 3, 4]);
  assert.ok((await readOutlook('boat', 'rockfish')).hours[8].water < hours[8].water);
  const bonus = async age => (await readOutlook('boat', 'halibut', age)).hours[6].recent;
  assert.ok(await bonus(0) > await bonus(5) && await bonus(5) > 0);
  assert.equal(await bonus(-1), 0);
  assert.equal(await bonus(10), 0);
  assert.equal((await readOutlook('boat', 'halibut', 0)).hours[5].recent, 0, 'no report into an earlier hour');
  for (const mode of ['shore', 'pier', 'kayak']) assert.equal((await readOutlook(mode, 'halibut', 0)).recent, 0);
  air.hourly.visibility[0] = 500;
  assert.ok((await readOutlook('boat')).hours[6].value < hours[6].value);
  air.hourly_units.visibility = 'mi';
  assert.ok((await readOutlook('boat')).hours[6].partial, 'no visibility from the wrong unit');
  air.hourly_units.visibility = 'm';
  air.hourly.visibility[0] = 16000;
  air.hourly.weather_code[0] = 45;
  assert.ok((await readOutlook('boat')).hours[6].value <= 3, 'fog code survives conflicting visibility');
  air.hourly.weather_code[0] = 0;
  air.hourly.wind_speed_10m[0] = 9;
  air.hourly.wind_gusts_10m[0] = 11;
  const boat = (await readOutlook('boat')).hours[6];
  assert.ok(boat.penalty > 0 && (await readOutlook('kayak')).hours[6].penalty > boat.penalty);
  sources.tides.data.predictions.push({...sources.tides.data.predictions[1], height_ft: 6});
  assert.equal((await readOutlook('boat')).hours[8].water, 0, 'conflicting tide heights');
  sources.tides.data.predictions.pop();
  sources.tides.data.station = '9410170';
  assert.ok((await readOutlook('boat')).hours.every(h => h.water === 0));
  sources.tides.data.station = '9412110';
  sources.tides.data_retrieved_at = iso(NOW - 40 * hour);
  assert.ok((await readOutlook('boat')).hours.every(h => h.water === 0));
  sources['alerts-PZZ645'].data.alerts = [{event: 'Small Craft Advisory'}];
  for (const mode of FISHING_MODES) {
    const outlook = await readOutlook(mode, 'halibut', 0);
    assert.ok(outlook.hours.every(h => h.value >= 0 && h.value <= 3));
    assert.ok(outlook.value <= 3);
  }
  const missing = await current({clock: () => NOW, feeds: async () => null});
  assert.ok(missing.hourly.every(h => h.comfort === null));
  // Until duet-hermes #602 the season alone gave 2 or more here, above a rough day that had a forecast.
  assert.ok(fishingOutlook({...ctx, weather: missing}, 'boat').hours.every(h => h.value >= 0 && h.value <= 1 && h.partial));
});

test('each fact keeps its own station and clock, with no fallback to another location', async () => {
  const {sources, intel, deps} = planningWeather(NOW);
  const data = await current(deps);
  assert.equal(data.low?.at, NOW + 7200000);
  assert.equal(data.water?.value, 59);
  assert.equal(data.airF, 66);
  assert.equal(data.limited, false);
  assert.deepEqual(data.coming.map(d => d.ride), ['nice', 'nice', 'nice']);
  sources.tides.data_retrieved_at = iso(NOW - 37 * 3600000);
  sources['buoy-46215'].data.observations[0].time = iso(NOW - 4 * 3600000);
  intel.forecast.models.gfs_global.meta.last_run_initialisation_time = NOW / 1000 - 40 * 3600;
  const stale = await current(deps);
  assert.deepEqual([stale.low, stale.water, stale.airF, stale.comfort, stale.feels], [null, null, null, null, 'unknown']);
  sources.tides.data_retrieved_at = iso(NOW);
  sources.tides.data.station = '9410170';
  sources['buoy-46215'].data.observations[0].time = iso(NOW);
  sources['buoy-46215'].station = '46258';
  intel.forecast.models.gfs_global.meta.last_run_initialisation_time = NOW / 1000;
  intel.forecast.requested_points.reverse();
  const wrong = await current(deps);
  assert.deepEqual([wrong.low, wrong.water, wrong.airF, wrong.comfort, wrong.feels], [null, null, null, null, 'unknown']);
  const area = await portWeather(REGIONS['southern-california'], 'dana-point', '2026-09-28', NOW, deps);
  assert.deepEqual(area.zones, ['PZZ655', 'PZZ745']);
  assert.equal(area.low, null);
});

test('the next low is withheld only when a high shares its instant', async () => {
  const hour = 3600000, first = NOW + 2 * hour;
  const low = {time: iso(first), type: 'L', height_ft: 0.5};
  const high = {...low, type: 'H', height_ft: 4.1};
  const between = {...high, time: iso(NOW + 8 * hour)};
  const later = {...low, time: iso(NOW + 14 * hour)};
  const {sources, deps} = planningWeather(NOW);
  for (const [name, rows, expected] of [
    ['high first', [high, low], null],
    ['low first', [low, high], null],
    ['same instant with a different offset', [low, {...high, time: '2026-09-28T14:00:00-07:00'}], null],
    ['do not promote a later low', [high, low, between, later], null],
    ['time-only high still contradicts the low', [low, {time: low.time, type: 'H'}], null],
    ['identical lows', [low, {...low}, between, later], first],
    ['time-only low', [{time: low.time, type: 'L'}], first],
    ['unordered turns', [later, between, low], first],
    ['later clash does not hide a valid first low', [low, between, later, {...high, time: later.time}], first],
  ]) {
    sources.tides.data.predictions = rows;
    const result = await current(deps);
    assert.equal(result.low?.at ?? null, expected, name);
    assert.equal(result.tideHole, false, `${name}: keep the existing gap horizon`);
  }
});

test('the port fact and its station source both withhold a clashing next low', {skip: sqliteUnavailable || false}, async t => {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  const {sources, deps} = planningWeather(NOW);
  const {portPage} = await import('../server/advisor/pages/port.ts');
  const page = async () => String((await portPage({DB: db}, 'morro-bay', 'en', {publicBase: 'https://skippercast.com', number: null}, deps)).body);
  assert.match(await page(), /<dt>Next low tide<\/dt><dd>2:00 PM<\/dd>/i);
  sources.tides.data.predictions.push({time: iso(NOW + 7200000), type: 'H'});
  const body = await page();
  assert.match(body, /<dt>Next low tide<\/dt><dd>–<\/dd>/);
  assert.match(body, /Next low tide · <a href="[^"]*id=9412110">[^<]*<\/a>\s*· No current reading here\. Check the station\./);
});

test('a new port outlook outlives the exact station or model deadline without borrowing stale values', async () => {
  const {forecastClock} = await import('../server/advisor/answers/forecast-clock.ts');
  const {sources, deps, intel} = planningWeather(NOW);
  const hour = 3600000, ago = h => NOW - h * hour;
  sources.tides.data_retrieved_at = iso(ago(36));
  sources['buoy-46215'].data.observations[0].time = iso(ago(3));
  const at = instant => portWeather(REGIONS['morro-bay'], 'morro-bay', '2026-09-28', instant, deps);
  const before = await at(NOW - 1);
  assert.ok(before.low && before.water && before.validUntil === NOW);
  const fresh = await at(NOW);
  assert.deepEqual([fresh.low, fresh.water, fresh.airF, fresh.comfort], [null, null, 66, 10]);
  assert.ok(fresh.validUntil > NOW);
  const model = intel.forecast.models.gfs_global.meta;
  for (const [age, old, next] of [[18, 'fresh', 'held'], [36, 'held', 'unusable']]) {
    model.last_run_initialisation_time = ago(age) / 1000;
    assert.equal(forecastClock(intel, NOW).state, old, 'the other readers keep their inclusive clock');
    assert.equal((await at(NOW - 1)).validUntil, NOW);
    const result = await at(NOW);
    assert.equal(result.modelState, next);
    assert.ok(result.validUntil > NOW);
  }
});

test('use the public conditions feed for a missing local buoy, never the region default or a different station', async () => {
  const region = REGIONS['southern-california'], other = 'morro-bay';
  const obs = {kind: 'observation', status: 'ok', station: '46222', data: {
    station: '46222', units: {WTMP: 'degC'}, observations: [{time: iso(NOW - 3600000), WTMP: 15}, {time: iso(NOW), WTMP: 17}]}};
  const {deps} = planningWeather(NOW), daily = await deps.feeds('daily');
  daily.region_id = region.id;
  daily.sources['buoy-46258'] = {...obs, station: '46258', data: {...obs.data, station: '46258'}};
  daily.sources.tides.data.station = '9410170';
  const live = {schema_version: 1, region_id: region.id, generated_at: iso(NOW), sources: {'buoy-46222': obs}};
  let reads = 0, result = live;
  const view = () => portWeather(region, 'dana-point', '2026-09-28', NOW, {feeds: async url => {
    if (url === region.daily_feed) return daily;
    if (url === region.conditions_feed) { reads++; if (!result) throw Error('offline'); return result; }
    return null;
  }});
  const {water, low, feels} = await view();
  assert.equal(water?.id, '46222');
  assert.equal(water.value, 63);
  assert.equal(water.at, NOW);
  assert.equal(low, null, 'San Diego tides do not travel with a Southern California buoy');
  assert.equal(feels, 'unknown', 'one local temperature cannot fill the model gap');
  assert.equal(reads, 1);
  for (const failed of [null, {...live, region_id: other}, {...live, schema_version: 2},
    {...live, generated_at: iso(NOW - 4 * 3600000)}, {...live, generated_at: iso(NOW + 3600000)}]) {
    result = failed;
    assert.equal((await view()).water, null);
  }
  result = live;
  obs.station = '46258';
  assert.equal((await view()).water, null);
  obs.station = '46222';
  obs.data.units.WTMP = 'degF';
  assert.equal((await view()).water, null);
  obs.data.units.WTMP = 'degC';
  obs.data.observations = [{time: iso(NOW - 4 * 3600000), WTMP: 18}];
  assert.equal((await view()).water, null);
  daily.sources['buoy-46222'] = {...obs, data: {...obs.data, observations: [{time: iso(NOW), WTMP: 18}]}};
  reads = 0;
  assert.equal((await view()).water.value, 64);
  assert.equal(reads, 0, 'a usable daily reading needs no extra request');
});

test('six nondefault port tides use only the package with the same point and reference station', async t => {
  const region = REGIONS['southern-california'];
  const feeds = new Map();
  const packages = [
    ['santa-barbara-channel', '9411340', 'santa-barbara', 'ventura'],
    ['santa-monica-palos-verdes', '9410660', 'marina-del-rey', 'long-beach'],
    ['san-pedro-orange-county', '9410660', 'newport-beach', 'dana-point'],
  ];
  const daily = (id, station) => ({schema_version: 1, region_id: id, generated_at: iso(NOW), reports: [],
    health: {}, catch_probability: null, bite_score: null, sources: {
      tides: {status: 'ok', kind: 'prediction', station, data_retrieved_at: iso(NOW),
        data: {station, timezone: 'UTC', predictions: [{type: 'L', time: iso(NOW + 7200000)}]}},
      'alerts-PZZ655': {status: 'ok', checked_at: iso(NOW), data: {alerts: [{event: 'Gale Warning'}]}},
    }});
  const calls = [];
  const sample = port => portWeather(region, port, '2026-09-28', NOW, {feeds: async url => {
    if (feeds.has(url)) calls.push(url);
    return feeds.get(url) ?? null;
  }});
  for (const [id, station] of packages) {
    const local = read('../regions/' + id + '/region.json');
    REGIONS[id] = local;
    t.after(() => { delete REGIONS[id]; });
    feeds.set(local.daily_feed, daily(id, station));
  }
  for (const [id, station, ...ports] of packages) for (const port of ports) {
    calls.length = 0;
    const result = await sample(port);
    assert.equal(result.low?.id, station, port);
    assert.equal(result.low.at, NOW + 7200000);
    assert.deepEqual(calls, [REGIONS[id].daily_feed]);
    assert.deepEqual(result.warnings, [], 'never import alerts or ride conditions from another package');
  }
  calls.length = 0;
  assert.equal((await sample('san-diego')).low, null);
  assert.deepEqual(calls, [], 'the regional default does not need another daily read');
  const sibling = REGIONS['san-pedro-orange-county'], feed = feeds.get(sibling.daily_feed);
  const low = async () => (await sample('dana-point')).low;
  feed.generated_at = iso(NOW - 36 * 3600000 + 17000);
  assert.equal((await sample('dana-point')).validUntil, NOW + 17000, 'bound the cache by the local package too');
  feed.generated_at = iso(NOW - 36 * 3600000);
  assert.equal(await low(), null);
  feed.generated_at = iso(NOW);
  feeds.set(region.daily_feed, daily(region.id, '9410170'));
  calls.length = 0;
  assert.equal((await low()).id, '9410660');
  assert.deepEqual(calls, [region.daily_feed, sibling.daily_feed]);
  feeds.set(region.daily_feed, daily(region.id, '9410660'));
  calls.length = 0;
  assert.equal((await low()).id, '9410660');
  assert.deepEqual(calls, [region.daily_feed], 'do not fetch the same tide twice');
  feeds.delete(region.daily_feed);
  for (const [object, field, bad] of [
    [sibling.forecast_points.find(p => p.id === 'dana-point'), 'longitude', -118],
    [sibling, 'status', 'draft'], [feed, 'region_id', 'other'], [feed, 'generated_at', iso(NOW - 37 * 3600000)],
    [feed.sources.tides, 'data_retrieved_at', iso(NOW - 37 * 3600000)], [feed.sources.tides, 'station', '9410170'],
    [feed.sources.tides.data, 'station', '9410170'], [feed.sources.tides, 'status', 'retained'],
  ]) {
    const original = object[field];
    object[field] = bad;
    assert.equal(await low(), null, field);
    object[field] = original;
  }
  REGIONS.duplicate = {...sibling, id: 'duplicate'};
  t.after(() => { delete REGIONS.duplicate; });
  assert.equal(await low(), null, 'a tie does not pick a source by catalog order');
});

test('the legacy live buoy alias must still identify the port’s station', async () => {
  const {sources, deps} = planningWeather(NOW), region = REGIONS['morro-bay'];
  const live = {schema_version: 1, region_id: region.id, generated_at: iso(NOW), sources: {diablo: sources['buoy-46215']}};
  delete sources['buoy-46215'];
  const see = () => current({feeds: async url => url === region.conditions_feed ? live : deps.feeds(url)});
  assert.equal((await see()).water?.id, '46215');
  live.generated_at = iso(NOW - 3 * 3600000 + 17000);
  assert.equal((await see()).validUntil, NOW + 17000, 'the live envelope expires even if the observation is newer');
  live.generated_at = iso(NOW - 3 * 3600000);
  assert.equal((await see()).water, null);
  live.generated_at = iso(NOW);
  live.sources.diablo.data.station = '46028';
  assert.equal((await see()).water, null);
});

test('neither a missing hour nor a missing primary measurement can yield a good ride', async () => {
  for (const [field, value] of [['wind_speed_10m', -1], ['wind_gusts_10m', 1], ['precipitation', null],
    ['temperature_2m', null], ['weather_code', null], ['swell_wave_height', -1], ['swell_wave_period', 0], ['wave_period', null]]) {
    const {air, wave, deps} = planningWeather(NOW);
    (field.includes('wave') ? wave : air).hourly[field][1] = value;
    const result = await current(deps);
    assert.deepEqual([result.feels, result.comfort], ['unknown', null], field);
  }
  const {air, deps} = planningWeather(NOW);
  air.hourly.time[1] = air.hourly.time[0];
  const result = await current(deps);
  assert.equal(result.feels, 'unknown');
  assert.equal(result.next.day.wind_kt, null);
});

test('a thunderstorm overrides a calm boat model even later in the day', async () => {
  const {air, deps} = planningWeather(NOW);
  for (const code of [95, 96, 97, 99]) {
    air.hourly.weather_code[5] = code;
    const result = await current(deps);
    assert.equal(result.feels, 'rough');
    assert.equal(result.thunder, true);
    assert.equal(result.comfort, 1);
    assert.equal(result.coming[0].ride, 'nice');
  }
});

test('a stale primary model cannot supply current measurements or a precise comfort number', async () => {
  const {intel, deps} = planningWeather(NOW);
  intel.forecast.models.gfs_global.meta.last_run_initialisation_time -= 24 * 3600;
  const result = await current(deps);
  assert.equal(result.modelState, 'held');
  assert.deepEqual([result.feels, result.comfort, result.next.day, result.airF], ['unknown', null, null, null]);
});

test('source-specific gaps do not discard unrelated measurements', async () => {
  const {sources, deps, air, intel} = planningWeather(NOW);
  sources.tides.status = 'retained';
  sources['buoy-46215'].data.units.WTMP = 'degF';
  const result = await current(deps);
  assert.deepEqual([result.water, result.low, result.airF, result.comfort], [null, null, 66, 10]);
  intel.forecast.models.gfs_global.meta.data_end_time = air.hourly.time[0];
  const expired = await current(deps);
  assert.deepEqual([expired.comfort, expired.feels, expired.airF], [null, 'unknown', 66]);
});

test('port marine products reach both the outlook and the right hours without changing other readers', async () => {
  const {advisoriesFrom} = await import('../server/advisor/answers/conditions.ts');
  const {PAGES_COPY} = await import('../web/advisor/copy.ts');
  const {deps, sources} = planningWeather(NOW);
  const products = [
    ...['Gale', 'Storm', 'Hazardous Seas', 'Heavy Freezing Spray', 'Hurricane Force Wind', 'Tropical Storm',
      'Hurricane', 'Storm Surge'].flatMap(name => [name + ' Watch', name + ' Warning']),
    ...['Ashfall', 'Brisk Wind', 'Dense Fog', 'Dense Smoke', 'Freezing Spray', 'Low Water', 'Small Craft']
      .map(name => name + ' Advisory'),
  ];
  const zone = sources['alerts-PZZ645'].data;
  zone.alerts = products.map(event => ({event, onset: iso(NOW), ends: iso(NOW + 3600000)}));
  zone.alerts.push({event: 'Marine Weather Statement'});
  const result = await current(deps);
  assert.deepEqual(result.warnings.map(w => w.event).sort(), [...products].sort());
  for (const name of products) for (const lang of ['en', 'es'])
    assert.ok(PAGES_COPY[lang].portAdvisory.events[name.toLowerCase()], name + ' ' + lang);
  assert.equal(result.next.ride, 'rough');
  assert.equal(result.remaining[1].ride, 'nice');
  zone.alerts = [{event: 'Dense Fog Advisory'}, {event: 'Gale Warning'}];
  const shared = advisoriesFrom({sources}, ['PZZ645'], NOW, NOW + 3600000);
  assert.deepEqual(shared.map(a => a.event), ['Gale Warning']);
  zone.alerts = [{event: 'Dense Fog Advisory'}, {event: 'Storm Watch'}];
  sources['alerts-PZZ670'].data.alerts = [{event: 'Gale Warning'}];
  assert.deepEqual((await current(deps)).warnings.map(a => a.event),
    ['Gale Warning', 'Dense Fog Advisory', 'Storm Watch']);
});

test('the alert clock separates bulletin expiry from the expected end of the hazard', async () => {
  const {sources, deps} = planningWeather(NOW);
  const zone = sources['alerts-PZZ645'], hour = 3600000;
  const alert = {event: 'Gale Warning', expires: iso(NOW), ends: null};
  zone.data.alerts = [alert];
  const overdue = await current(deps);
  assert.equal(overdue.checked, false);
  assert.equal(overdue.feels, 'unknown');
  assert.deepEqual(overdue.warnings.map(a => [a.event, a.zone, a.expiredAt]), [['Gale Warning', 'PZZ645', NOW]]);
  assert.equal(overdue.comfort, null);
  assert.ok(overdue.validUntil > NOW);
  alert.expires = iso(NOW + 60000);
  assert.equal((await current(deps)).coming[0].ride, 'unknown', 'a replacement is due, no end was given');
  alert.expires = iso(NOW);
  alert.ends = iso(NOW + hour);
  assert.equal((await current(deps)).feels, 'rough', 'do not drop a caution still in the forecast');
  alert.ends = iso(NOW);
  assert.equal((await current(deps)).feels, 'nice');
  alert.expires = iso(NOW + 30000);
  alert.ends = iso(NOW + 18 * hour);
  const untilSix = await current(deps);
  assert.equal(untilSix.validUntil, NOW + 30000);
  assert.equal(untilSix.coming[0].ride, 'nice', '6 am end excludes the new day');
  alert.ends = iso(NOW + 18 * hour + 1);
  assert.equal((await current(deps)).coming[0].ride, 'rough');
  zone.data.alerts = [{event: 'Marine Weather Statement', expires: iso(NOW)}];
  assert.equal((await current(deps)).checked, true);
  zone.checked_at = iso(NOW - 26 * hour);
  assert.equal((await current(deps)).checked, false);
});

test('guide weather promotes a renewal only in the verified zone, with the new bulletin deadline', async () => {
  const {sources, deps} = planningWeather(NOW);
  const hour = 3600000, deadline = NOW + 15 * 60000;
  const active = {event: 'Small Craft Advisory', onset: iso(NOW - hour), ends: iso(NOW + 8 * hour), expires: iso(NOW)};
  const later = {event: 'Gale Watch', onset: iso(NOW + 8 * hour), ends: iso(NOW + 22 * hour), expires: iso(NOW)};
  const storm = {event: 'Storm Warning', onset: iso(NOW + 22 * hour), ends: iso(NOW + 29 * hour)};
  Object.assign(sources['alerts-PZZ645'], {checked_at: iso(NOW - 2 * hour), data: {alerts: [active, later]}});
  sources['alerts-PZZ670'].data.alerts = [active];
  const updated = [active, later, storm].map(notice => ({properties: {...notice, sent: iso(NOW - hour), status: 'Actual', messageType: 'Update',
    expires: iso(deadline), geocode: {UGC: ['PZZ645']}}}));
  const read = async features => current({...deps, feeds: async url => {
    if (url.endsWith('zone=PZZ645')) return {type: 'FeatureCollection', features};
    if (url.endsWith('zone=PZZ670')) throw Error('Source unavailable');
    return deps.feeds(url);
  }});

  const fresh = await read(updated);
  assert.deepEqual(fresh.warnings.map(w => [w.event, w.zone, w.expiredAt]), [
    ['Small Craft Advisory', 'PZZ645', null], ['Small Craft Advisory', 'PZZ670', NOW],
  ]);
  assert.deepEqual(fresh.later.map(w => [w.event, w.expiredAt]), [['Gale Watch', null], ['Storm Warning', null]]);
  assert.equal(fresh.coming[0].ride, 'rough');
  assert.equal(fresh.validUntil, deadline);
  assert.equal(fresh.checkedAt, null);
  assert.equal(fresh.feels, 'rough');

  const missing = await read([]);
  assert.deepEqual(missing.warnings.map(w => w.expiredAt), [NOW, NOW]);
  assert.deepEqual(missing.later.map(w => [w.event, w.expiredAt]), [['Gale Watch', NOW]]);
  assert.equal(missing.checkedAt, null);
  assert.equal(missing.feels, 'rough');
});

// AGE-6621: on December 30 NWS replaced the warnings of the morning feed at 2:12 pm. The page kept the old ones until 11 am the next day.
test('the outlook follows what NWS lists now, and the daily feed only for a zone without an answer', async () => {
  const {sources, deps} = planningWeather(NOW), hour = 3600000, morning = iso(NOW - 5 * hour);
  const notice = (event, sent) => ({event, sent, onset: iso(NOW - hour), ends: iso(NOW + 8 * hour), expires: iso(NOW + 4 * hour)});
  const gale = notice('Gale Warning', iso(NOW - 6 * hour)), posted = notice('Small Craft Advisory', iso(NOW - hour));
  const view = async (feed, nws) => {
    for (const zone of ['PZZ645', 'PZZ670']) sources['alerts-' + zone] = {status: 'ok', checked_at: morning, data: {alerts: zone === 'PZZ645' ? feed : []}};
    const w = await current({...deps, feeds: async url => {
      const zone = /weather\.gov.*zone=(\w+)$/.exec(url)?.[1];
      if (!zone) return deps.feeds(url);
      if (!nws) throw Error('NWS did not answer');
      return {type: 'FeatureCollection', features: (zone === 'PZZ645' ? nws : []).map(p => ({properties: {...p, geocode: {UGC: [zone]}}}))};
    }});
    return [w.warnings.map(a => a.event), w.feels, w.checkedAt];
  };
  assert.deepEqual(await view([], [posted]), [['Small Craft Advisory'], 'rough', iso(NOW)], 'posted after the feed');
  assert.deepEqual(await view([gale], [posted]), [['Small Craft Advisory'], 'rough', iso(NOW)], 'it replaced the one in the feed');
  assert.deepEqual(await view([gale], []), [[], 'nice', iso(NOW)], 'cancelled since');
  assert.deepEqual(await view([gale], null), [['Gale Warning'], 'rough', morning], 'no answer: the feed, with the time of its check');
  assert.deepEqual(await view([], null), [[], 'nice', morning]);
});

test('a wrong-shaped series cannot invent a second hour and an advisory still wins', async () => {
  const {air, wave, deps, sources} = planningWeather(NOW);
  air.hourly.wind_speed_10m = {0: 0, 1: 0};
  wave.hourly.swell_wave_period[0] = null;
  const result = await current(deps);
  assert.deepEqual([result.feels, result.next.day.wind_kt, result.next.day.swell_ft, result.comfort],
    ['unknown', null, null, null]);
  sources['alerts-PZZ645'].data.alerts = [{event: 'Small Craft Advisory', onset: iso(NOW), ends: iso(NOW + 3600000)}];
  assert.equal((await current(deps)).feels, 'rough');
});

test('daylight-saving changes keep local six o’clock slots and next lows on their own clock', async () => {
  const now = Date.parse('2026-11-01T14:00:00Z');
  const {deps, sources, intel} = planningWeather(now);
  for (const model of Object.values(intel.forecast.models)) if (model?.meta) model.meta.data_end_time = now / 1000 + 80 * 3600;
  sources.tides.data.predictions = [null, {type: 'L', time: iso(now - 1000)}, {type: 'L', time: iso(now + 22 * 3600000)},
    {type: 'L', time: '2026-11-01T15:00:00'}, {type: 'L', time: iso(now + 20 * 3600000)}];
  const result = await portWeather(REGIONS['morro-bay'], 'morro-bay', '2026-11-01', now, deps);
  assert.equal(result.next.from, now);
  assert.equal(result.low.at, now + 20 * 3600000);
  assert.deepEqual(result.coming.map(d => d.date), ['2026-11-02', '2026-11-03', '2026-11-04']);
  assert.equal(result.coming[0].ride, 'nice');
});

test('combined seas stand beside a small swell, and a missing or stale reading is never a height', async () => {
  const {intel, wave, deps} = planningWeather(NOW), wam = intel.forecast.models.ecmwf_wam.data[intel.forecast.requested_points.findIndex(([id]) => id === 'central')];
  const heights = async () => { const {next} = await current(deps); return next.day && [next.day.swell_ft, next.day.seas_ft]; };
  for (const [field, value] of [['swell_wave_height', 0.2], ['swell_wave_period', 13], ['wave_height', 10.6], ['wave_period', 8], ['wind_wave_height', 10.5]]) wave.hourly[field].fill(value);
  assert.deepEqual(await heights(), [[0, 0], [11, 11]], 'a large wind sea is not hidden by 0 ft of swell');
  assert.equal((await current(deps)).next.ride, 'rough');
  wam.hourly.wave_height.fill(12.2);
  assert.deepEqual((await heights())[1], [12, 13], 'the higher model counts, rounded up at the top');
  // Either hour of the block missing, or a negative height, leaves no combined height. ECMWF alone does not fill the gap.
  for (const bad of [null, -1]) for (const hour of [0, 1]) {
    wave.hourly.wave_height.fill(10.6); wave.hourly.wave_height[hour] = bad;
    assert.deepEqual(await heights(), [[0, 0], null], `${bad} at hour ${hour}`);
  }
  wave.hourly.wave_height.fill(10.6);
  const ran = hoursAgo => { for (const model of Object.values(intel.forecast.models)) if (model?.meta) model.meta.last_run_initialisation_time = NOW / 1000 - hoursAgo * 3600; };
  ran(40);
  const old = await current(deps);
  assert.deepEqual([old.modelState, old.next.day], ['unusable', null], 'no height from a run past its limit');
});

// Change only the listed hourly series of one model, so its time array no longer matches the others.
const editRows = (series, edit) => {
  const keys = Object.keys(series), rows = edit(series.time.map((_, i) => Object.fromEntries(keys.map(k => [k, series[k][i]]))));
  for (const k of keys) series[k] = rows.map(r => r[k]);
};
// Small seas in the first hour of each block and 12 ft in the second.
const roughSecondHour = wave => wave.hourly.time.forEach((t, i) => {
  const odd = i % 2;
  wave.hourly.wave_height[i] = odd ? 12 : 2; wave.hourly.wind_wave_height[i] = odd ? 11 : 1; wave.hourly.swell_wave_height[i] = odd ? 9 : 1;
});

test('a block reads both of its hours when a model’s time list is missing, repeated or out of order', async () => {
  const cases = {
    'no gap': [() => {}, [2, 12], [1, 9], 'rough'],
    'second GFS hour missing': [({air}) => editRows(air.hourly, r => r.filter((_, i) => i !== 1)), [2, 12], [1, 9], 'rough'],
    'first GFS hour missing': [({air}) => editRows(air.hourly, r => r.filter((_, i) => i !== 0)), [2, 12], [1, 9], 'rough'],
    'GFS ends inside the block': [({air}) => editRows(air.hourly, r => r.slice(0, 1)), [2, 12], [1, 9], 'rough'],
    'GFS out of order': [({air}) => editRows(air.hourly, r => r.toReversed()), [2, 12], [1, 9], 'rough'],
    'GFS hour repeated in place of the second': [({air}) => editRows(air.hourly, r => [r[0], r[0], ...r.slice(2)]), [2, 12], [1, 9], 'rough'],
    'waves out of order': [({wave}) => editRows(wave.hourly, r => r.toReversed()), [2, 12], [1, 9], 'rough'],
    // Two values for one hour: neither is known to be right.
    'wave hour repeated with another height': [({wave}) => editRows(wave.hourly, r => [r[0], {...r[1], wave_height: 2, swell_wave_height: 1}, ...r.slice(1)]), null, null, 'unknown'],
    'second wave hour missing': [({wave}) => editRows(wave.hourly, r => r.filter((_, i) => i !== 1)), null, null, 'unknown'],
    'both models miss the second hour': [({air, wave}) => { for (const m of [air, wave]) editRows(m.hourly, r => r.filter((_, i) => i !== 1)); }, null, null, 'unknown'],
  };
  for (const [name, [change, seas, swell, ride]] of Object.entries(cases)) {
    const weather = planningWeather(NOW);
    roughSecondHour(weather.wave); change(weather);
    const {next} = await current(weather.deps);
    assert.deepEqual([next.day?.seas_ft ?? null, next.day?.swell_ft ?? null, next.ride], [seas, swell, ride], name);
  }
});

test('a missing GFS hour hides no rough water after either clock change or across midnight Pacific', async () => {
  for (const [date, six] of [['2026-11-01', '2026-11-01T14:00:00Z'], ['2026-11-02', '2026-11-02T14:00:00Z'], ['2027-03-14', '2027-03-14T13:00:00Z'], ['2027-03-15', '2027-03-15T13:00:00Z']]) {
    // Midnight Pacific, seven hours of clock time before the first block on the day the clock falls back.
    const midnight = Date.parse(`${date}T${date > '2026-11-01' && date < '2027-03-15' ? '08' : '07'}:00:00Z`);
    const {intel, deps, air, wave} = planningWeather(midnight), at = Date.parse(six), n = (at - midnight) / 3600000;
    for (const model of Object.values(intel.forecast.models)) if (model?.meta) model.meta.data_end_time = midnight / 1000 + 80 * 3600;
    wave.hourly.wave_height.fill(2); wave.hourly.wave_height[n + 1] = 12;
    editRows(air.hourly, r => r.filter((_, i) => i !== n + 1));
    const {next} = await portWeather(REGIONS['morro-bay'], 'morro-bay', date, midnight, deps);
    assert.deepEqual([next.from, next.day.seas_ft, next.day.wind_kt, next.ride], [at, [2, 12], null, 'rough'], date);
  }
});
