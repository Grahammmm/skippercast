// duet-hermes #602 (AGE-5157): a port page turned a boat score of 0 into 2 when the forecast was missing. A missing reading now
// counts as the worst it could be, as in the guest app: no gap may score above the same hour with the reading in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {planningWeather} from './_port_weather.mjs';

globalThis.REGIONS = {'morro-bay': JSON.parse(readFileSync(new URL('../regions/morro-bay/region.json', import.meta.url)))};
globalThis.DEPLOYMENT = {allowed_origins: []};
const {portWeather} = await import('../server/advisor/pages/port-weather.ts');
const {fishingOutlook, FISHING_MODES} = await import('../server/advisor/pages/fishing-score.ts');
const NOW = Date.parse('2026-09-28T19:00:00Z'), H = 3600000;

/** Every mode's headline and each hour still to come, at a bar port and at one with no bar estimate. */
async function scores(change, port) {
  const day = planningWeather(NOW);
  day.sources.tides.data.predictions = [-8, -2, 4, 10].map((n, i) => ({time: new Date(NOW + n * H).toISOString(), type: i % 2 ? 'H' : 'L', height_ft: i % 2 ? 5 : .5}));
  change(day);
  const weather = await portWeather(REGIONS['morro-bay'], port, '2026-09-28', NOW, day.deps, 'central');
  const ctx = {id: port, date: '2026-09-28', sunrise: new Date(NOW - 6 * H), sunset: new Date(NOW + 5 * H), weather};
  return FISHING_MODES.map(mode => { const o = fishingOutlook(ctx, mode, {key: 'halibut'}); return {mode, value: o.value, partial: o.used.partial, hours: o.hours.filter(h => h.at >= NOW).map(h => h.value)}; });
}
// Only the first model turns bad, so the second cannot stand in for a lost reading.
const set = (kind, values, hours) => day => { for (const [k, v] of Object.entries(values)) for (const i of hours) day[kind].hourly[k][i] = v; };
const ALL = [...Array(80).keys()], LATER = [4], SOON = [0];
const DAYS = {
  calm: () => {},
  windy: set('air', {wind_speed_10m: 24, wind_gusts_10m: 32}, ALL),
  'rough seas': set('wave', {wave_height: 11, swell_wave_height: 9}, ALL),
  'long swell': set('wave', {swell_wave_height: 3, swell_wave_period: 17}, ALL),
  'fog bank': set('air', {visibility: 300}, ALL), 'fog code only': set('air', {weather_code: 45}, SOON),
  'thunder now': set('air', {weather_code: 95}, SOON), 'thunder later': set('air', {weather_code: 95}, LATER),
  'one rough hour': set('wave', {wave_height: 11, swell_wave_height: 9}, SOON), 'rough entrance later': set('wave', {wave_height: 14, swell_wave_height: 13, swell_wave_period: 18}, LATER),
};
const lose = (kind, keys, hours) => day => { for (const k of keys) for (const i of hours) day[kind].hourly[k][i] = null; };
const FIELDS = [['air', 'wind_speed_10m'], ['air', 'wind_gusts_10m'], ['air', 'visibility'], ['air', 'weather_code'], ['wave', 'wave_height'], ['wave', 'wave_period'], ['wave', 'swell_wave_height'], ['wave', 'swell_wave_period']];
const AIR = FIELDS.filter(f => f[0] === 'air').map(f => f[1]), WAVE = FIELDS.filter(f => f[0] === 'wave').map(f => f[1]);
const GAPS = {
  ...Object.fromEntries(FIELDS.flatMap(([kind, key]) => [['all day', ALL], ['this hour', SOON], ['later', LATER]].map(([when, hours]) => [`${key}, ${when}`, lose(kind, [key], hours)]))),
  'wind model': lose('air', AIR, ALL), 'wave model': lose('wave', WAVE, ALL), 'both, all day': d => { lose('air', AIR, ALL)(d); lose('wave', WAVE, ALL)(d); },
  'the whole forecast': d => { const {feeds} = d.deps; d.deps.feeds = async url => url.endsWith('intelligence.json') ? null : feeds(url); },
  'an old forecast': d => { for (const m of Object.values(d.intel.forecast.models)) if (m?.meta) m.meta.last_run_initialisation_time = NOW / 1000 - 90 * 3600; },
};

for (const port of ['morro-bay', 'port-san-luis']) test(`${port}: no missing reading scores above the same day with it`, async () => {
  for (const [day, make] of Object.entries(DAYS)) {
    const whole = await scores(make, port);
    for (const [gap, cut] of Object.entries(GAPS)) {
      const partial = await scores(d => { make(d); cut(d); }, port);
      for (const [i, {mode, value, hours}] of partial.entries()) {
        assert.ok(value <= whole[i].value, `${day}, no ${gap}, ${mode}: ${whole[i].value} became ${value}`);
        hours.forEach((n, h) => assert.ok(n <= whole[i].hours[h], `${day}, no ${gap}, ${mode}, hour ${h}: ${whole[i].hours[h]} became ${n}`));
      }
    }
  }
});

test('a rough day stays at 0 with no forecast, says so, and a whole calm day is unchanged', async () => {
  const boat = async change => (await scores(change, 'port-san-luis'))[0];
  const worst = d => { DAYS.windy(d); DAYS['rough seas'](d); DAYS['fog bank'](d); };
  const rough = await boat(worst), lost = await boat(d => { worst(d); GAPS['the whole forecast'](d); });
  assert.deepEqual([rough.value, lost.value, lost.partial], [0, 0, true]);
  const calm = await boat(DAYS.calm);
  assert.deepEqual([calm.value, calm.partial], [6, false]);
});

test('with both wave models missing, the stronger wind of the second model still counts', async () => {
  const strong = d => { for (const i of ALL) { const {hourly} = d.intel.forecast.models.ecmwf_ifs025.data[d.point]; hourly.wind_speed_10m[i] = 26; hourly.wind_gusts_10m[i] = 34; } };
  const noWaves = d => { for (const m of ['ncep_gfswave016', 'ecmwf_wam']) d.intel.forecast.models[m].data[d.point].hourly.wave_height.fill(null); };
  const at = d => { d.point = d.intel.forecast.requested_points.findIndex(([id]) => id === 'central'); };
  const whole = await scores(d => { at(d); strong(d); }, 'port-san-luis'), lost = await scores(d => { at(d); strong(d); noWaves(d); }, 'port-san-luis');
  assert.ok(whole.find(m => m.mode === 'shore').value <= 3, 'the day is windy in the second model');
  for (const [i, {mode, value, hours}] of lost.entries()) {
    assert.ok(value <= whole[i].value, `${mode}: ${whole[i].value} became ${value}`);
    hours.forEach((n, h) => assert.ok(n <= whole[i].hours[h], `${mode}, hour ${h}: ${whole[i].hours[h]} became ${n}`));
  }
});
