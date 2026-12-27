import test from 'node:test';
import assert from 'node:assert/strict';
import {explainFishing, fishingHour, profileFor, reportBonus, tideCue, weights}
  from '../web/fishing-score.ts';
import {bindingFishingLimit} from '../server/advisor/pages/fishing-score.ts';

const t = Date.parse('2026-12-12T15:00Z') / 1000;
const hour = 3600, day = 24 * hour;
const turns = [[t - hour, 'L', -1], [t + 5 * hour, 'H', 5], [t + 11 * hour, 'L', 1]];
const input = {mode: 'Boat', now: t, base: 5, target: 'halibut', turns, sun: [t, t + 10 * hour]};
const row = [t, 3, 4, 220, 1, 9, 0.9, 10, 8000];
const state = {recent: true, checked: true, rows: [row], warnings: []};
const score = (patch = {}, changes = {}) => fishingHour({...input, ...patch}, {...state, ...changes}, t);
const report = {mode: 'Boat', approved: true, aggregate: true, signal: 'strong', observed: t, posted: t};

test('the ordinary 10/10 ceiling is not a forecast limit even with maximum bonuses', () => {
  const h = score({base: 7, report});
  const total = h.base + h.tide + h.light + h.reports - h.cost;
  assert.ok(total > 10 && h.checked && !h.partial);
  assert.equal(h.score, 10);
  assert.equal(bindingFishingLimit(total, h.cap, 'readings'), null, 'no port cap sentence');
  assert.equal(bindingFishingLimit(total, weights.advisoryCap, 'alert'), 'alert');
  assert.equal(bindingFishingLimit(weights.advisoryCap, weights.advisoryCap, 'alert'), null);
});

test('every mode and target gets a finite guide, including true zero and missing regional history', () => {
  for (const mode of Object.keys(weights.modes)) for (const target of Object.keys(weights.groups)) {
    const result = fishingHour({mode, target, now: t}, {recent: false, checked: false, warnings: []}, t);
    assert.ok(result.score >= 0 && result.score <= 4);
    assert.match(explainFishing(result), /Limited seasonal history.*Tide timing unavailable.*Check current alerts/);
    assert.equal('comfort' in result, false);
  }
  for (const base of [undefined, null, NaN, Infinity, -1, 8, '7']) {
    assert.equal(score({base, regionBase: 4}).base, 4);
  }
  assert.equal(score({base: 0, regionBase: 6, turns: [], sun: null}).score, 0);
  assert.equal(score({base: 7, report}).score, 10);
  assert.equal(score({base: 1}, {rows: [[t, 30, 40, 190, 12, 15, 11, 15, 400]]}).score, 0);
  assert.equal(score().score, 7.5);
  assert.match(explainFishing(score()), /Season 5.*Tide timing \+1.5.*light \+1.*Fishing 7.5\/10/);
});

test('height timing needs two coherent turns and weights the first and last daylight minutes', () => {
  const cue = hours => tideCue(turns, turns[0][0] + hours * hour, profileFor('halibut'))?.points;
  assert.deepEqual([1, 1.5, 2, 3, 4, 5, 6].map(cue), [1.5, 1.5, 1.5, 0.5, 1.5, 1.5, 0]);
  assert.ok(cue(7) < cue(1));
  assert.ok(score({target: 'rockfish'}).tide < score().tide);
  assert.equal(score({target: 'redtail-surfperch'}).light, 1);
  assert.equal(score({target: 'lingcod'}).light, 0.3);
  for (const end of [[t + 18 * hour, 'H', 3], [t + hour, 'L', 3], [t + hour, 'H', -2],
    [t + hour, 'H', null], [t + hour, 'H', NaN]]) {
    assert.equal(score({turns: [turns[0], end]}).hasTide, false);
  }
  assert.equal(score({sun: [t + 900, t + 11 * hour]}).light, 0.75);
  assert.equal(score({sun: [t - 10 * hour, t + 1800]}).light, 0.5);
  assert.equal(score({sun: [t + 1, t]}).light, 0);
  assert.equal(score({turns: [], sun: [t - 7 * hour, t + 3 * hour]}).score, 5);
});

test('only approved aggregate signals available by the forecast clock can affect the guide', () => {
  const bonus = (patch = {}, days = 0) => reportBonus({...report, ...patch}, 'Boat', t + days * day, t);
  assert.deepEqual([0, 5, 10, 11].map(d => bonus({}, d)), [1.5, 0.75, 0, 0]);
  assert.equal(bonus({signal: 'quiet'}), -1);
  assert.equal(bonus({signal: 'quiet'}, 10), 0);
  for (const patch of [{approved: false}, {aggregate: false}, {mode: 'Kayak'}, {posted: t + 1},
    {signal: 'count'}, {signal: 'constructor'}, {observed: t + 1}, {posted: NaN}]) assert.equal(bonus(patch, 1), 0);
  const result = score({report: {...report, note: 'private display test'}});
  assert.ok(result.reports > 1 && result.reports < 1.5);
  assert.doesNotMatch(JSON.stringify(result) + explainFishing(result), /private display test/);
});

test('boat, drift, anchor and kayak respond differently. Only local surf can complete the shore inputs', () => {
  const rows = [[t, 9, 10, 220, 3, 12, 2, 9, 8000]];
  const cost = mode => score({mode}, {rows}).cost;
  assert.equal(cost('Boat'), cost('Drift'));
  assert.ok(cost('Kayak') > cost('Anchor') && cost('Anchor') > cost('Boat'));
  assert.equal(score({mode: 'Shore'}).missingSurf, true);
  const surf = {issued: t, feet: {[t]: 5}};
  assert.equal(score({mode: 'Shore', surf}).cost, 3);
  assert.equal(score({mode: 'Pier', surf}).cost, 1.5);
  assert.equal(score({mode: 'Shore', surf: {...surf, issued: t - 19 * hour}}).missingSurf, true);
  assert.equal(score({}, {rows: [[t, 18, 24, 20, 9, 20, 8, 18, 100]]}).cost, 6);
  assert.equal(score({}, {rows: [[...row.slice(0, 8), 999]]}).cost, 3);
});

test('incomplete and duplicate hours never look clear. Alerts still override stale or missing readings', () => {
  for (const patch of [{rows: [row, row]}, {rows: [[t + hour, ...row.slice(1)]]},
    {rows: [row.slice(0, 8)]}, {recent: false}, {checked: false}, {warnings: null}]) {
    assert.ok(score({}, patch).score <= 4);
  }
  assert.equal(score({offline: true}).score, 4);
  for (const mode of ['Boat', 'Anchor', 'Drift', 'Charter']) {
    const warnings = [{name: 'Small Craft Advisory'}];
    assert.equal(score({mode, base: 7}, {warnings}).score, 3);
    assert.equal(score({mode, base: 7}, {warnings, rows: [], checked: false}).score, 3);
    warnings.push({name: 'Gale Warning'});
    assert.ok(score({mode, base: 7}, {warnings}).score <= 1);
  }
});
