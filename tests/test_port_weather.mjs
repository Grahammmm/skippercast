// Isolated observations, dates and models, including the two ends of a two-hour block.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {planningWeather} from './_port_weather.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json'), 'southern-california': read('../regions/southern-california/region.json')};
globalThis.DEPLOYMENT = {allowed_origins: []};
const {portWeather} = await import('../server/advisor/pages/port-weather.ts');
const NOW = Date.parse('2026-09-28T19:00:00Z');
const iso = ms => new Date(ms).toISOString();
const current = deps => portWeather(REGIONS['morro-bay'], 'morro-bay', '2026-09-28', NOW, deps);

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
