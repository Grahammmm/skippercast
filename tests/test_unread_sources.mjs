// AGE-5157 (Duet task Grahammmm/duet-hermes#564): a broken source reads as missing. It never puts an impossible number, a wrong
// next tide or an unearned "no alerts" on a page or in a text answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {planningWeather} from './_port_weather.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = {allowed_origins: []};
const {portWeather} = await import('../server/advisor/pages/port-weather.ts');
const {widgetData} = await import('../server/widget.ts');
const {tripConditions} = await import('../server/advisor/answers/planning.ts');
const {composeDaily, dailyInputs} = await import('../server/advisor/answers/reports.ts');

const NOW = Date.parse('2026-12-22T15:00:00Z'), HOUR = 3600000, iso = t => new Date(t).toISOString();
const none = {bind: () => none, first: async () => null, all: async () => ({results: []}), run: async () => ({})}, DB = {prepare: () => none, batch: async () => []};
const turns = [[-4, 'L', 0.6], [2, 'H', 4.9], [8, 'L', 0.7], [14, 'H', 4.4], [20, 'L', 1.1]].map(([h, type, height_ft]) => ({time: iso(NOW + h * HOUR), type, height_ft}));
function world(change = () => {}) {
  const w = planningWeather(NOW);
  w.sources.tides.data.predictions = structuredClone(turns);
  // The captured runs end in September; without this every hour here would read as missing.
  for (const m of Object.values(w.intel.forecast.models)) if (m?.meta) m.meta.data_end_time = NOW / 1000 + 80 * 3600;
  change(w);
  return w;
}
const row = async (w, label) => (await widgetData('morro-bay', w.deps)).rows.find(r => r.label === label).value;
const trip = async w => (await tripConditions({port: 'morro-bay', date: 'today'}, {now: NOW, language: 'en', deps: w.deps, contact: null, settings: {homePortDefault: 'morro-bay'}})).days[0];
const text = async (w, language = 'en') => composeDaily(await dailyInputs({DB}, 'morro-bay', '2026-12-22', w.deps, NOW), language);

test('the healthy world has every reading these tests take away', async () => {
  const w = world(), day = await trip(w);
  assert.match(await row(w, 'Wind'), /^4 kt/); assert.match(await row(w, 'Swell'), /^1\.0 ft at 10 s/);
  assert.deepEqual([day.wind_kt, day.seas_ft, day.swell_ft], [[4, 4], [1, 1], [1, 1]]);
  assert.match(await text(w), /seas 1 ft at 10 s, wind 4 kt/);
});

test('an impossible wind or sea is a gap on the page, the widget and in the text, and zero is still a reading', async () => {
  for (const bad of [640, -7]) {
    const w = world(({air, wave}) => { air.hourly.wind_speed_10m.fill(bad); wave.hourly.swell_wave_height.fill(bad); wave.hourly.wave_height.fill(bad); });
    assert.deepEqual([await row(w, 'Wind'), await row(w, 'Swell')], [null, null], `${bad}`);
    const {next} = await portWeather(globalThis.REGIONS['morro-bay'], 'morro-bay', '2026-12-22', NOW, w.deps);
    assert.deepEqual([next.day?.wind_kt ?? null, next.day?.seas_ft ?? null, next.day?.swell_ft ?? null], [null, null, null], `${bad}`);
    const day = await trip(w);
    assert.deepEqual([day.wind_kt, day.swell_ft], [null, null], `${bad}`);
    assert.doesNotMatch(await text(w), new RegExp(`${bad}`));
  }
  const calm = world(({air}) => { air.hourly.wind_speed_10m.fill(0); air.hourly.wind_gusts_10m.fill(0); });
  assert.match(await row(calm, 'Wind'), /^0 kt/);
  const period = world(({wave}) => wave.hourly.wave_period.fill(90));
  assert.equal((await portWeather(globalThis.REGIONS['morro-bay'], 'morro-bay', '2026-12-22', NOW, period.deps)).next.day.seas_ft, null, 'seas with an impossible period are not a height');
});

test('hot or frozen buoy water and a 196 ft tide are not readings', async () => {
  for (const bad of [99, 45, -40, null, '15', undefined, NaN]) assert.equal(await row(world(w => { w.sources['buoy-46215'].data.observations[0].WTMP = bad; }), 'Water'), null, `${bad}`);
  assert.equal(await row(world(), 'Water'), '59 °F');
  assert.equal(await row(world(w => { w.sources['buoy-46215'].data.observations[0].WTMP = 0; }), 'Water'), '32 °F', 'zero is a reading');
  for (const bad of [null, '15']) assert.equal((await portWeather(globalThis.REGIONS['morro-bay'], 'morro-bay', '2026-12-22', NOW, world(w => { w.sources['buoy-46215'].data.observations[0].WTMP = bad; }).deps)).water, null, `port page: ${bad}`);
  const w = world(({sources}) => { sources.tides.data.predictions[2].height_ft = 196; });
  assert.equal(await row(w, 'Next tides'), null);
  assert.equal((await portWeather(globalThis.REGIONS['morro-bay'], 'morro-bay', '2026-12-22', NOW, w.deps)).low, null);
});

test('the widget names the next tides only when no turn is missing, and keeps a listed NOAA fade', async () => {
  assert.match(await row(world(), 'Next tides'), /^High 9:00 AM .*Low 3:00 PM/);
  // One lost turn, an unreadable one, and a lost pair.
  for (const [name, change] of [['lost high', p => p.splice(1, 1)], ['unreadable', p => { p[1] = {time: 'noon', type: 'Q'}; }], ['lost pair', p => p.splice(1, 2, ...[])]]) {
    const w = world(({sources}) => { change(sources.tides.data.predictions); });
    if (name === 'lost pair') w.sources.tides.data.predictions[1].time = iso(NOW + 14.8 * HOUR);
    assert.equal(await row(w, 'Next tides'), null, name);
  }
  // Use the recorded NOAA turns for Port San Luis; a long interval alone is not a listed fade.
  const {turns: recorded} = read('./fixtures/noaa-tide-gaps.json').weeks.find(w =>
    w.station === '9412110' && w.turns.some(([s]) => s === 1770664140));
  const start = recorded.findIndex(([s]) => s === 1770664140);
  const neap = planningWeather(recorded[start][0] * 1000 - HOUR);
  neap.sources.tides.data.predictions = recorded.slice(start, start + 2).map(([s, type, height_ft]) => ({time: iso(s * 1000), type, height_ft}));
  assert.match(await row(neap, 'Next tides'), /^Low 11:09 AM .*High Tue 3:59 AM/);
});

test('a notice that names no event leaves the zone unchecked, and a readable gale beside it still shows', async () => {
  const gale = {event: 'Gale Warning', onset: iso(NOW - HOUR), ends: iso(NOW + 9 * HOUR), expires: iso(NOW + 9 * HOUR)};
  const only = await widgetData('morro-bay', world(({sources}) => { sources['alerts-PZZ645'].data.alerts = [{event: 42}]; }).deps);
  assert.match(String(only.alert.html ?? only.alert), /could not be checked/);
  const both = await widgetData('morro-bay', world(({sources}) => { sources['alerts-PZZ645'].data.alerts = [{event: 42}, gale]; }).deps);
  assert.match(String(both.alert.html ?? both.alert), /Gale Warning/);
});

test('the daily text says when alerts were not checked and when its forecast is too old to rate', async () => {
  assert.doesNotMatch(await text(world()), /check NWS|getting old/);
  const missing = world(({sources}) => { sources['alerts-PZZ645'] = {status: 'missing', data: null}; });
  assert.match(await text(missing), /^I couldn't check NWS marine alerts just now, so look at the NWS marine forecast\. /);
  assert.match(await text(missing, 'es'), /^No pude revisar las alertas marinas del NWS/);
  const down = world(); const feeds = down.deps.feeds;
  down.deps.feeds = async url => { if (!url.endsWith('intelligence.json')) throw Error('HTTP 503'); return feeds(url); };
  assert.match(await text(down), /couldn't check NWS marine alerts/, 'the whole daily feed down');
  const old = world(({intel}) => { for (const m of Object.values(intel.forecast.models)) m.meta.last_run_initialisation_time = NOW / 1000 - 30 * 3600; });
  assert.match(await text(old), /wind 4 kt.*That forecast is getting old, so check a newer one before you go\./);
});

test('an old forecast says so when it rates rough too, in the composed and the model-written daily text', async () => {
  const rough = world(({intel}) => {
    for (const m of Object.values(intel.forecast.models)) m.meta.last_run_initialisation_time = NOW / 1000 - 30 * 3600;
    for (const d of intel.forecast.models.gfs_global.data) { d.hourly.wind_speed_10m.fill(32); d.hourly.wind_gusts_10m.fill(40); }
  });
  const inputs = await dailyInputs({DB}, 'morro-bay', '2026-12-22', rough.deps, NOW);
  assert.equal(inputs.conditions.day.comfort, 'rough'); assert.equal(inputs.conditions.forecast_old, true);
  assert.match(composeDaily(inputs, 'en'), /wind 32 kt.*rough.*That forecast is getting old/);
  const fresh = await dailyInputs({DB}, 'morro-bay', '2026-12-22', world().deps, NOW);
  assert.equal('forecast_old' in fresh.conditions, false);
});
