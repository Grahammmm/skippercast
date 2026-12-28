// An overnight trip saved after it has begun: the hours after midnight count as those before it. Until K-07 such a trip was checked to midnight only.
import assert from 'node:assert/strict';
import test from 'node:test';
import {clock, notice, HOUR, TICK} from './helpers/trip-clock.mjs';

const at = Date.parse, SAVED = at('2027-02-12T19:05:00-08:00'), MIDNIGHT = at('2027-02-13T00:00:00-08:00'), MARINE = 'PZZ645';
const night = (t, change = () => {}) => { const s = clock(t, SAVED); change(s); s.trip('alice', '2027-02-12', 18, 5, {travel_mode: 'boat'}); return s; };
const WITHIN = /^within limits|^Within your/im, gale = notice('Gale Warning', MARINE, MIDNIGHT + HOUR, MIDNIGHT + 12 * HOUR);

test('an overnight trip saved after launch: what comes after midnight counts from the first message', async t => {
  await t.test('a calm night is within, to the return the next day', async t => {
    const s = night(t); await s.run(SAVED + 3 * TICK);
    const said = s.said('alice'); assert.equal(said.length, 1); assert.match(said[0].message, WITHIN); assert.match(said[0].message, /18:00–5:00 the next day/);
  });
  for (const [name, change, words] of [
    ['wind over his limit from 2 am', s => { s.wind = e => e >= MIDNIGHT + 2 * HOUR ? 40 : 5; }, /40\.0 kt/],
    ['a gale warning from 1 am', s => { s.alerts[MARINE] = [gale]; }, /NWS: Gale Warning/],
    ['a forecast that ends at 1 am', s => { s.reach = -14; }, /./],
  ]) await t.test(name + ' is never called within', async t => {
    const s = night(t, change); await s.run(SAVED + 3 * TICK);
    const said = s.said('alice'); assert.ok(said.length > 0);
    for (const {message} of said) { assert.doesNotMatch(message, WITHIN); assert.match(message, words); }
  });
  await t.test('a warning that is issued after midnight reaches him while he is out', async t => {
    const s = night(t); await s.run(MIDNIGHT + HOUR); assert.equal(s.said('alice').length, 1);
    s.alerts[MARINE] = [gale]; await s.run(MIDNIGHT + 2 * HOUR);
    const said = s.said('alice'); assert.equal(said.length, 2); assert.match(said[1].message, /Gale Warning/); assert.doesNotMatch(said[1].message, WITHIN); assert.equal(said[1].status, 'delivered');
  });
});
