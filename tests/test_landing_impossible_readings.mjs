// duet-hermes #599 (AGE-5157): the home page printed "Wind: 1942 kt", "Water: 210 °F" and "Tide: 196.0 ft" from a broken feed.
// A number no buoy or gauge on this coast can report is a missing reading.
import assert from 'node:assert/strict';
import test from 'node:test';
import {buoyReadings, tideReading} from '../web/landing/readings.ts';

const NOW = Date.parse('2026-12-22T15:00:00Z'), ago = min => new Date(NOW - min * 60000).toISOString();
const source = (station, units, observations) => ({status: 'ok', station, max_age_hours: 3, name: 'NDBC ' + station, data: {station, units, observations}});
/** One reading of each buoy, with `change` over the healthy values; `before` adds an older healthy row. */
function read(change = {}, before = false) {
  const row = (values, min = 20) => ({time: ago(min), ...values}), wind = {WSPD: 5.7, GST: 8.2, WDIR: 300}, swell = {SwH: 1.5, SwP: 13, SwD: 'WNW'}, water = {WTMP: 13.4};
  const rows = values => [row({...values, ...Object.fromEntries(Object.entries(change).filter(([k]) => k in values))}), ...before ? [row(values, 60)] : []];
  const feed = {schema_version: 1, generated_at: ago(10), sources: {offshore: source('46028', {WSPD: 'm/s', GST: 'm/s', WDIR: 'degT'}, rows(wind)),
    'diablo-spectrum': source('46215', {SwH: 'm', SwP: 'sec', SwD: '-'}, rows(swell)), diablo: source('46215', {WTMP: 'degC'}, rows(water))}};
  return Object.fromEntries(buoyReadings(feed, {}, NOW, 'en', {wind: 'kt', height: 'ft', temp: 'F'}).map(r => [r.id, r]));
}
const shown = (r, id) => [r[id].reading, r[id].unit, r[id].detail];

test('healthy and strong readings show', () => {
  const r = read();
  assert.deepEqual([shown(r, 'wind'), shown(r, 'swell'), shown(r, 'water')], [['11', 'kt', 'WNW · gusts 16'], ['4.9', 'ft', '13 s · WNW'], ['56', '°F', undefined]]);
  const storm = read({WSPD: 40, GST: 55, SwH: 14, SwP: 25, WTMP: 27});
  assert.deepEqual([storm.wind.reading, storm.swell.reading, storm.water.reading], ['78', '45.9', '81']);
  assert.equal(read({WSPD: 0, GST: 0}).wind.reading, '0', 'calm is a reading');
});

test('an impossible buoy value is a missing reading, never a number', () => {
  for (const [id, change] of [['wind', {WSPD: 999}], ['wind', {WSPD: -7}], ['swell', {SwH: 99}], ['swell', {SwH: -7}], ['water', {WTMP: 99}], ['water', {WTMP: 45}], ['water', {WTMP: -40}]]) {
    const r = read(change)[id];
    assert.deepEqual([r.reading, r.unit, r.stale], ['No reading', undefined, true], JSON.stringify(change));
    // The same station's last possible value stands, with its own age.
    const older = read(change, true)[id];
    assert.equal(older.reading, read()[id].reading, JSON.stringify(change));
    assert.match(older.source, /1 h$/);
  }
});

test('an impossible gust or period is left out and the rest of the reading stays', () => {
  for (const GST of [999, -7, 2]) assert.deepEqual(shown(read({GST}), 'wind'), ['11', 'kt', 'WNW'], `gust ${GST}`);
  assert.equal(read({GST: 5.7}).wind.detail, 'WNW · gusts 11', 'a gust equal to the wind is a reading');
  for (const SwP of [999, 0, -1]) assert.deepEqual(shown(read({SwP}), 'swell'), ['4.9', 'ft', 'WNW'], `period ${SwP}`);
});

test('an impossible water level is a missing reading and gives no trend', () => {
  const at = min => ago(min).slice(0, 16).replace('T', ' '), gauge = (...values) => tideReading({data: values.map((v, i) => ({t: at(12 + (values.length - 1 - i) * 60), v}))}, '9412110', 'Port San Luis', NOW, undefined, 'en', {wind: 'kt', height: 'ft', temp: 'F'});
  assert.deepEqual([gauge('3.0', '3.6').reading, gauge('3.0', '3.6').detail], ['3.6', 'rising']);
  assert.equal(gauge('-1.8').reading, '-1.8', 'a minus tide is a reading');
  assert.deepEqual([gauge('29.9').reading, gauge('-29.9').reading], ['29.9', '-29.9']);
  for (const v of ['30.0', '-30.0', '196.0', '-99.9', '-999']) assert.deepEqual([gauge(v).reading, gauge(v).unit, gauge(v).detail, gauge(v).stale], ['No reading', undefined, undefined, true], v);
  assert.deepEqual([gauge('3.0', '196.0').reading, gauge('3.0', '196.0').detail], ['3.0', undefined]);
});
