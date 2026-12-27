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
  const weather = await reading(change, port);
  const ctx = {id: port, date: '2026-09-28', sunrise: new Date(NOW - 6 * H), sunset: new Date(NOW + 5 * H), weather};
  return FISHING_MODES.map(mode => { const o = fishingOutlook(ctx, mode, {key: 'halibut'}); return {mode, value: o.value, partial: o.used.partial,
    penalty: o.used.penalty, hours: o.hours.filter(h => h.at >= NOW).map(h => h.value)}; });
}
async function reading(change, port) {
  const day = planningWeather(NOW);
  day.point = day.intel.forecast.requested_points.findIndex(([id]) => id === 'central');
  day.air2 = day.intel.forecast.models.ecmwf_ifs025.data[day.point];
  day.wave2 = day.intel.forecast.models.ecmwf_wam.data[day.point];
  day.sources.tides.data.predictions = [-8, -2, 4, 10].map((n, i) => ({time: new Date(NOW + n * H).toISOString(), type: i % 2 ? 'H' : 'L', height_ft: i % 2 ? 5 : .5}));
  change(day);
  return portWeather(REGIONS['morro-bay'], port, '2026-09-28', NOW, day.deps, 'central');
}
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

function noIncrease(whole, partial, label) {
  for (const [i, {mode, value, hours}] of partial.entries()) {
    assert.ok(value <= whole[i].value, `${label}, ${mode}: ${whole[i].value} became ${value}`);
    assert.equal(hours.length, whole[i].hours.length);
    hours.forEach((n, h) => assert.ok(n <= whole[i].hours[h], `${label}, ${mode}, hour ${h}: ${whole[i].hours[h]} became ${n}`));
  }
}

const PORTS = ['morro-bay', 'port-san-luis'];
for (const port of PORTS) test(`${port}: no missing primary reading scores above the same day with it`, async () => {
  for (const [day, make] of Object.entries(DAYS)) {
    const whole = await scores(make, port);
    for (const [gap, cut] of Object.entries(GAPS)) {
      const partial = await scores(d => { make(d); cut(d); }, port);
      noIncrease(whole, partial, `${day}, no ${gap}`);
    }
  }
});

const secondaryLosses = [
  ['wind only', set('air2', {wind_speed_10m: 13, wind_gusts_10m: 15}, ALL), lose('air2', ['wind_speed_10m'], ALL)],
  ['gust only', set('air2', {wind_gusts_10m: 48}, ALL), lose('air2', ['wind_gusts_10m'], ALL)],
  ['seas only', set('wave2', {wave_height: 14}, ALL), lose('wave2', ['wave_height'], ALL)],
  ['both models', d => { set('air2', {wind_speed_10m: 29, wind_gusts_10m: 40}, ALL)(d); d.wave2.hourly.wave_height.fill(11); },
    d => { lose('air2', ['wind_speed_10m', 'wind_gusts_10m'], ALL)(d); d.wave2.hourly.wave_height.fill(null); }],
  ['one later hour', set('wave2', {wave_height: 14}, LATER), lose('wave2', ['wave_height'], LATER)],
];
for (const port of PORTS) {
  test(`${port}: a hole in a fresh secondary row cannot make a fishing score rise`, async () => {
    for (const [label, make, cut] of secondaryLosses) {
      const changed = d => { make(d); cut(d); };
      const whole = await scores(make, port), partial = await scores(changed, port);
      noIncrease(whole, partial, label);
      if (label === 'both models') assert.deepEqual([whole[0].value, partial[0].value, partial[0].partial], [0, 0, true]);
      if (label === 'seas only') for (const i of [1, 2]) {
        assert.equal(partial[i].penalty, whole[i].penalty, `${partial[i].mode} does not charge offshore height as local surf`);
      }
      if (label === 'one later hour') {
        const hours = (await reading(changed, port)).hourly.filter(h => h.at >= NOW);
        assert.deepEqual(hours.filter(h => h.unread.height).map(h => h.at), [NOW + LATER[0] * H]);
        assert.equal(hours[LATER[0]].sample[4], 1, 'the valid primary height is still read');
      }
    }
  });

  test(`${port}: invalid sky is unknown, not an all-clear`, async () => {
    const storm = await scores(DAYS['thunder later'], port);
    const missing = await scores(lose('air', ['weather_code'], LATER), port);
    for (const code of [-1, 95.5, 100]) {
      const invalid = await scores(set('air', {weather_code: code}, LATER), port);
      noIncrease(storm, invalid, `storm replaced with ${code}`);
      assert.deepEqual(invalid, missing);
    }
  });

  test(`${port}: calm paired and intentionally single-model forecasts still work`, async () => {
    const absent = ({intel}) => { delete intel.forecast.models.ecmwf_ifs025; delete intel.forecast.models.ecmwf_wam; };
    const noPoint = ({intel, point}) => {
      intel.forecast.models.ecmwf_ifs025.data[point] = null;
      intel.forecast.models.ecmwf_wam.data[point] = null;
    };
    const beforeHorizon = ({intel}) => {
      for (const id of ['ecmwf_ifs025', 'ecmwf_wam']) intel.forecast.models[id].meta.data_end_time = NOW / 1000 - 1;
    };
    for (const [change, limited, boatScore] of [[DAYS.calm, false, 6], [absent, true, 4], [noPoint, true, 4], [beforeHorizon, true, 4]]) {
      const weather = await reading(change, port);
      assert.ok(weather.comfort !== null, 'calm hourly ratings are still available');
      assert.equal(weather.limited, limited);
      assert.deepEqual(weather.hourly.filter(h => h.at >= NOW && (h.unread.wind || h.unread.height)), []);
      const [boat] = await scores(change, port);
      assert.deepEqual([boat.value, boat.partial], [boatScore, false]);
    }
  });
}

test('a rough day stays at 0 with no forecast, says so, and a whole calm day is unchanged', async () => {
  const boat = async change => (await scores(change, 'port-san-luis'))[0];
  const worst = d => { DAYS.windy(d); DAYS['rough seas'](d); DAYS['fog bank'](d); };
  const rough = await boat(worst), lost = await boat(d => { worst(d); GAPS['the whole forecast'](d); });
  assert.deepEqual([rough.value, lost.value, lost.partial], [0, 0, true]);
  const calm = await boat(DAYS.calm);
  assert.deepEqual([calm.value, calm.partial], [6, false]);
});

test('with both wave models missing, the stronger wind of the second model still counts', async () => {
  const strong = set('air2', {wind_speed_10m: 26, wind_gusts_10m: 34}, ALL);
  const whole = await scores(strong, 'port-san-luis'), lost = await scores(d => {
    strong(d); d.wave.hourly.wave_height.fill(null); d.wave2.hourly.wave_height.fill(null);
  }, 'port-san-luis');
  assert.ok(whole.find(m => m.mode === 'shore').value <= 3, 'the day is windy in the second model');
  noIncrease(whole, lost, 'both wave heights missing');
});
