import assert from 'node:assert/strict';
import test from 'node:test';
import {parseForecast, swellPoints, WAVE_MODEL} from '../web/map/forecast-grid.ts';
import {swellFrame} from '../web/map/swell.ts';

const HOUR = 3600, AT = Date.parse('2026-12-26T19:00:00Z') / 1000;
const HOURS = [AT - HOUR, AT, AT + HOUR];
const TZ = 'America/Los_Angeles', REGION = 'morro-bay';
const points = [35, 35.25].flatMap(lat => [-121.5, -121.25, -121].map(lon => [`${lat},${lon}`, lat, lon]));

function forecast(height, period) {
  const data = points.map((_, i) => ({
    utc_offset_seconds: 0,
    hourly_units: {time: 'unixtime', swell_wave_height: 'ft', swell_wave_period: 's', swell_wave_direction: '°',
      wind_wave_height: 'ft', wind_wave_period: 's', wind_wave_direction: '°',
      secondary_swell_wave_height: 'ft', secondary_swell_wave_period: 's', secondary_swell_wave_direction: '°'},
    hourly: {time: HOURS, swell_wave_height: [6, 6, 6], swell_wave_period: [14, 14, 14], swell_wave_direction: [290, 290, 290],
      wind_wave_height: [2, 2, 2], wind_wave_period: [5, 5, 5], wind_wave_direction: [315, 315, 315],
      secondary_swell_wave_height: [0, i === 0 ? height : 4, 125],
      secondary_swell_wave_period: [0, i === 0 ? period : 11, 60], secondary_swell_wave_direction: [0, 245, 245]},
  }));
  return parseForecast({region_id: REGION, retrieved: AT * 1000, requested_points: points,
    models: {[WAVE_MODEL.id]: {data, meta: {last_run_initialisation_time: HOURS[0], data_end_time: HOURS[2]}}}}, REGION);
}

const frame = (f, hour, part) => swellFrame(f, hour * 1000, new Date(AT * 1000), TZ, part);

for (const [name, height, period] of [['126 ft', 126, 11], ['61 s', 4, 61], ['missing height', null, 11]]) {
  test(`secondary swell with ${name} at one corner leaves only that cell blank`, () => {
    const f = forecast(height, period);
    assert.equal(swellPoints(f, AT, 'secondary').length, points.length - 1);
    const drawn = frame(f, AT, 'secondary');
    assert.equal(drawn.field.quads.length, 1);
    assert.equal(drawn.field.quads[0].west, -121.25, 'only the intact eastern cell draws');
    assert.deepEqual(drawn.height, [4, 4]);
    assert.deepEqual(drawn.period, [11, 11]);
    for (const [part, ht, sec, from] of [['primary', 6, 14, 290], ['wind', 2, 5, 315]]) {
      const other = frame(f, AT, part);
      assert.equal(other.field.quads.length, 2);
      assert.deepEqual(other.height, [ht, ht]);
      assert.deepEqual(other.period, [sec, sec]);
      assert.ok(Math.abs(other.from - from) < 1e-9);
    }
  });
}

test('neighboring secondary hours keep complete cells at zero and the inclusive limits', () => {
  const f = forecast(126, 11);
  for (const [hour, height, period] of [[HOURS[0], 0, 0], [HOURS[2], 125, 60]]) {
    const drawn = frame(f, hour, 'secondary');
    assert.equal(drawn.field.quads.length, 2);
    assert.deepEqual(drawn.height, [height, height]);
    assert.deepEqual(drawn.period, [period, period]);
  }
});
