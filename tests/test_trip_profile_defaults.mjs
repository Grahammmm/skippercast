// The skipper's own Boat limits as the planner's trip shortcut sends them (web/planner-alerts.ts): in the server's ranges and steps, unscaled.
// The trip form itself starts blank whatever is saved on the device: tests/test_trip_form.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {profileTripDefaults, tripDefaults} from '../web/alerts.ts';

test('clamps both ends, rounds steps, and never sets gust below wind', () => {
  for (const [input, expected] of [
    [{wind: 45, gust: 2, seas: .2}, {wind: 30, gust: 30, sea: .5}],
    [{wind: 6.4, gust: 9.6, seas: 1.3}, {wind: 6, gust: 10, sea: 1.5}],
    [{wind: -5, gust: 100, seas: 99}, {wind: 1, gust: 40, sea: 10}],
  ]) assert.deepEqual(profileTripDefaults(input), expected);
});

test('non-finite or missing fields fall back independently, without mutating inputs', () => {
  for (const [field, output] of [['wind', 'wind'], ['gust', 'gust'], ['seas', 'sea']]) {
    for (const bad of [NaN, Infinity, -Infinity, undefined]) {
      const input = {wind: 6, gust: 9, seas: 1.5, [field]: bad};
      const expected = {wind: 6, gust: 9, sea: 1.5, [output]: tripDefaults()[output]};
      assert.deepEqual(profileTripDefaults(Object.freeze(input)), expected);
    }
  }
  assert.deepEqual(profileTripDefaults({}), tripDefaults());
});
