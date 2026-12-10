// Fish Brain wave 2 dst (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice dst; the #4243 reviewer's note): on the two
// daylight-saving change days the timing lines read Pacific wall-clock time, as the angler's free time is written. Contracts:
// (1) wallMinutes is what a Pacific clock reads, counted on the asked date's face; (2) a tide event after the change sits at
// its clock time; (3) sunrise and sunset on a change day sit within two minutes of the next day's (they move about a minute
// a day), not an hour off; (4) on every other day nothing moves (the existing timing tests and the census).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {risingMinutes, sunTimes, timingOf, wallMinutes} from '../server/advisor/fish-brain-timing.ts';
import {cardFor} from '../server/advisor/answers/audience.ts';

const INDEX = JSON.parse(readFileSync(new URL('../catalog/advisor/fish-brain-spots.json', import.meta.url), 'utf8'));
const CAYUCOS = INDEX.shore.find(s => s.habitat_id === 'cayucos-beach' && s.ends).ends[0];
const SPRING = '2027-03-14', FALL = '2026-11-01';
// Synthetic predictions on the change days, by their UTC instants: a low at 03:00 and a high at 09:00 on the clock.
const tides = (low, high) => ({station: {id: '9412110', name: 'Port San Luis'}, version: 'test',
  events: [{at: '2026-01-01T00:00:00Z', type: 'H'}, {at: low, type: 'L'}, {at: high, type: 'H'}, {at: '2027-12-31T00:00:00Z', type: 'L'}]});

test('wave 2 dst: wallMinutes is the Pacific clock, on the asked date\'s face', () => {
  assert.equal(wallMinutes(Date.parse('2026-12-10T17:33:00Z'), '2026-12-10'), 9 * 60 + 33, 'standard time');
  assert.equal(wallMinutes(Date.parse('2027-03-14T10:00:00Z'), SPRING), 3 * 60, 'spring day 03:00 PDT: 120 minutes after midnight');
  assert.equal(wallMinutes(Date.parse('2027-03-14T09:59:00Z'), SPRING), 1 * 60 + 59, 'spring day 01:59 PST');
  assert.equal(wallMinutes(Date.parse('2026-11-01T11:00:00Z'), FALL), 3 * 60, 'fall day 03:00 PST: 240 minutes after midnight');
  assert.equal(wallMinutes(Date.parse('2026-12-10T07:30:00Z'), '2026-12-10'), -30, 'the evening before');
  assert.equal(wallMinutes(Date.parse('2026-12-11T08:30:00Z'), '2026-12-10'), 1440 + 30, 'the morning after');
  assert.equal(wallMinutes(Date.parse('2026-12-10T17:33:30Z'), '2026-12-10'), 9 * 60 + 33.5, 'seconds kept, rounded by the caller');
});

test('wave 2 dst: a tide on a change day sits at its clock time', () => {
  assert.deepEqual(risingMinutes(tides('2027-03-14T10:00:00Z', '2027-03-14T16:00:00Z'), SPRING, 0, 1440), [[180, 540]], 'spring: 03:00-09:00 PDT');
  assert.deepEqual(risingMinutes(tides('2026-11-01T11:00:00Z', '2026-11-01T17:00:00Z'), FALL, 0, 1440), [[180, 540]], 'fall: 03:00-09:00 PST');
  assert.deepEqual(risingMinutes(tides('2027-03-14T10:00:00Z', '2027-03-14T16:00:00Z'), SPRING, 8 * 60, 10 * 60), [[480, 540]], 'inside 08:00-10:00 free time');
});

test('wave 2 dst: sunrise and sunset on a change day are within two minutes of the next day\'s', () => {
  for (const [day, next] of [[SPRING, '2027-03-15'], [FALL, '2026-11-02']]) {
    const a = sunTimes(day, CAYUCOS), b = sunTimes(next, CAYUCOS);
    assert.ok(Math.abs(a.rise - b.rise) <= 2 && Math.abs(a.set - b.set) <= 2, `${day} ${JSON.stringify(a)} vs ${next} ${JSON.stringify(b)}`);
  }
  const s = sunTimes(SPRING, CAYUCOS);
  assert.ok(s.rise > 7 * 60 && s.set > 19 * 60, `spring day in daylight time: ${JSON.stringify(s)}`);
});

test('wave 2 dst: a spring-day beach answer\'s timing lines read the clock', () => {
  const req = {mode: 'shore', place: 'cayucos-beach', date: SPRING, available: {start: '06:00', end: '10:00'}, fish_min: 120,
    target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
  const t = timingOf(req, {decision: 'skip', window: null}, cardFor('surfperch'), tides('2027-03-14T10:00:00Z', '2027-03-14T16:00:00Z'), CAYUCOS);
  assert.deepEqual(t.rising, [{start: '06:00', end: '09:00'}]);
  assert.match(t.sunrise, /^07:/, `sunrise ${t.sunrise}`);
  assert.equal(t.light[0].start, t.sunrise);
});
