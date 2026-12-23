// The hour rule replayed on 120 real mornings (February 1 to May 31, 2026), four boats, 6 am to 1 pm, on the forecast from the
// morning before. The counts are the rule's own: a change here is a change of the rule, never a number to update in passing.
// Data and sources: tests/fixtures/hour-rule/README.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {windowInstants} from '../server/alert-policy.ts';
import {tripCall} from '../server/trip-call.ts';

const MORNINGS = JSON.parse(readFileSync(new URL('./fixtures/hour-rule/replay.json', import.meta.url)));
const HOURS = [6, 7, 8, 9, 10, 11, 12, 13], NUMBERS = ['wind', 'gust', 'sea'];
const BOATS = [[10, 15, 5], [12, 18, 6], [15, 20, 8], [18, 25, 8]].map(([wind, gust, sea]) => ({wind, gust, sea, chop: null}));
const NOTHING_BLOCKS = {nws: false, coastGuard: false, entrance: false, unchecked: false, numbersOnly: false};
const ALLOWED = {wind: 2, gust: 2, sea: 1}; // over a limit by more than this at the buoy, a call was wrong
const KNOTS = 1.943844, FEET = 3.28084, TO_10_M = 1.093;

const trips = MORNINGS.flatMap(row => {
  const at = windowInstants(row.date, 'America/Los_Angeles', 6, 13);
  const hours = HOURS.map((h, i) => ({t: at[i], chop: null, ...Object.fromEntries(NUMBERS.map(k => [k, Math.max(row.noaa[k][i], row.ecmwf[k][i])]))}));
  // [minute of the day, knots at 10 m or feet]
  const buoy = {wind: row[46011].filter(r => r[1] !== null).map(r => [r[0], r[1] * KNOTS * TO_10_M]), gust: row[46011].filter(r => r[2] !== null).map(r => [r[0], r[2] * KNOTS * TO_10_M]), sea: row[46215].map(r => [r[0], r[1] * FEET])};
  const hourly = Object.fromEntries(NUMBERS.map(k => [k, HOURS.map(h => buoy[k].filter(([m]) => m > h * 60 - 30 && m <= h * 60 + 30).map(r => r[1])).filter(v => v.length).map(v => v.reduce((a, b) => a + b, 0) / v.length)]));
  return BOATS.map(limits => ({date: row.date, limits, buoy, hourly, launch: at[0], call: tripCall({launch: at[0], hours, limits, conditions: NOTHING_BLOCKS}, {hour: String, hours: String})}));
});
const clock = (trip, t) => 6 + (t - trip.launch) / 3600;
/** Did a single buoy reading go over `key`'s limit by more than the allowance, from 6 am until `until` (null: 1 pm, included)? */
const broke = (trip, key, until) => trip.buoy[key].some(([m, v]) => m >= 360 && m <= 780 && v > trip.limits[key] + ALLOWED[key] && (until === null || m < clock(trip, until) * 60));
const count = (rows, is) => rows.filter(is).length;

test('the replay holds every forecast hour and no more than one empty buoy hour a morning', () => {
  assert.deepEqual([MORNINGS.length, MORNINGS[0].date, MORNINGS.at(-1).date, new Set(MORNINGS.map(r => r.date)).size], [120, '2026-02-01', '2026-05-31', 120]);
  for (const row of MORNINGS) for (const model of [row.noaa, row.ecmwf]) for (const k of NUMBERS) assert.ok(model[k].length === 8 && model[k].every(Number.isFinite), row.date);
  for (const trip of trips) for (const k of NUMBERS) assert.ok(trip.hourly[k].length >= 7, trip.date + ' ' + k);
});

test('the hour rule names the same calls on the same mornings', t => {
  const all = result => trips.filter(trip => trip.call.result === result), until = all('within-until');
  const counts = {within: all('within').length, 'within-until': until.length, close: all('close').length, 'close-then-above': all('close-then-above').length, above: all('above').length};
  const untilThen = {'no passing hour': count(until, ({call}) => call.passing === null), 'passing later': count(until, ({call}) => call.passing > call.near), 'in the same hour': count(until, ({call}) => call.passing === call.near)};
  t.diagnostic(`${trips.length} trips: ${JSON.stringify(counts)}; within-until: ${JSON.stringify(untilThen)}`);
  assert.deepEqual(counts, {within: 117, 'within-until': 32, close: 32, 'close-then-above': 42, above: 257});
  assert.deepEqual(untilThen, {'no passing hour': 24, 'passing later': 7, 'in the same hour': 1});
});

test('the near hour comes before the buoy goes over a limit', t => {
  const rows = trips.filter(trip => trip.call.near !== null && trip.call.near - trip.launch < 4 * 3600 && trip.call.passing !== null && clock(trip, trip.call.passing) >= 7);
  const early = hour => count(rows, trip => NUMBERS.some(k => broke(trip, k, trip.call[hour])));
  t.diagnostic(`${rows.length} trips near a limit under 4 hours after launch and over one from 7 am or later: the buoy was over before the near hour in ${early('near')}, before the passing hour in ${early('passing')}`);
  assert.equal(rows.length, 43);
  assert.ok(early('near') <= 2, 'before the near hour: ' + early('near'));
});

test('"within" is seldom wrong and often said', t => {
  const within = trips.filter(({call}) => call.result === 'within' || call.result === 'within-until');
  for (const k of NUMBERS) {
    const wrong = count(within, trip => broke(trip, k, trip.call.near));
    t.diagnostic(`"within" wrong for ${k}: ${wrong} of ${within.length} (${(100 * wrong / within.length).toFixed(1)}%)`);
    assert.ok(wrong <= .1 * within.length, k + ': ' + wrong);
  }
  // mornings when every hourly buoy average stayed inside the limits
  const inside = trips.filter(trip => NUMBERS.every(k => trip.hourly[k].every(v => v <= trip.limits[k])));
  const said = count(inside, trip => within.includes(trip)), above = count(inside, ({call}) => call.result === 'above' || call.result === 'close-then-above');
  t.diagnostic(`of ${inside.length} trips inside the limits all morning: "within" ${said} (${(100 * said / inside.length).toFixed(1)}%), any "above" ${above} (${(100 * above / inside.length).toFixed(1)}%)`);
  assert.ok(inside.length > 0 && said >= .65 * inside.length, '"within" said: ' + said);
  assert.ok(above <= .2 * inside.length, 'any "above" said: ' + above);
});
