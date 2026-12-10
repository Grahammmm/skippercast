// Fish Brain wave 2 h (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice h): a beach or pier answer applies its fish's
// driver card tide, light and bait advice to the span it reads, from the frozen tide predictions and the sun at the place.
// Contracts: (1) Pacific local midnight in both offsets and across the change days; (2) the rising tide is the parts of the
// span between a low and the next high, and predictions that do not bracket the span are null, not a guess; (3) sunrise
// and sunset at the place (altitude -0.833°) agree with USNO's published times; (4) the span is the go window on a go,
// else the free time; light is the first hour after sunrise or the hour before sunset; both is their overlap; (5) a launch,
// a card without tide and light advice, or no point to time the sun at: no timing, or the sun parts null.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {pacificMidnight, risingMinutes, sunTimes, timingOf} from '../server/advisor/fish-brain-timing.ts';
import {cardFor} from '../server/advisor/answers/audience.ts';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
// The pinned 12-10 replay's Port San Luis 9412110 predictions: low 03:18 (11:18Z), high 09:33 (17:33Z), low 17:19 (01:19Z).
const TIDES = read('./fixtures/fish-brain-replay-1210/fish-brain-tides.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const CAYUCOS = INDEX.shore.find(s => s.habitat_id === 'cayucos-beach' && s.ends).ends[0];
const shore = (start, end, target = 'surfperch') => ({mode: 'shore', place: 'cayucos-beach', date: '2026-12-10', available: {start, end}, fish_min: 120,
  target, species: [target === 'surfperch' ? 'surfperch' : 'striped-bass'], surf_limit_ft: 3});
const SKIP = {decision: 'skip', window: null};
const PERCH = cardFor('surfperch'), BASS = cardFor('striped-bass');

test('wave 2 h: Pacific local midnight in standard and daylight time, and on both change days', () => {
  assert.equal(new Date(pacificMidnight('2026-12-10')).toISOString(), '2026-12-10T08:00:00.000Z');
  assert.equal(new Date(pacificMidnight('2026-07-04')).toISOString(), '2026-07-04T07:00:00.000Z');
  assert.equal(new Date(pacificMidnight('2026-03-08')).toISOString(), '2026-03-08T08:00:00.000Z', 'the spring change is at 02:00, after midnight');
  assert.equal(new Date(pacificMidnight('2026-11-01')).toISOString(), '2026-11-01T07:00:00.000Z', 'the fall change is at 02:00, after midnight');
});

test('wave 2 h: the rising tide is low to the next high inside the span; uncovered spans are null', () => {
  assert.deepEqual(risingMinutes(TIDES, '2026-12-10', 8 * 60 + 30, 11 * 60 + 30), [[510, 573]], '08:30 to the 09:33 high');
  assert.deepEqual(risingMinutes(TIDES, '2026-12-10', 10 * 60, 12 * 60), [], 'falling after the high: none');
  assert.deepEqual(risingMinutes(TIDES, '2026-12-10', 17 * 60, 20 * 60), [[1039, 1200]], 'from the 17:19 low');
  assert.deepEqual(risingMinutes(TIDES, '2026-12-10', 0, 24 * 60), [[198, 573], [1039, 1440]], 'the whole day: two rising parts');
  assert.equal(risingMinutes(TIDES, '2026-12-25', 480, 600), null, 'a date past the predictions');
  assert.equal(risingMinutes(TIDES, '2026-12-18', 12 * 60, 13 * 60), null, 'a span past the last prediction (11:59 Pacific)');
  assert.equal(risingMinutes({...TIDES, events: []}, '2026-12-10', 480, 600), null);
});

test('wave 2 h: sunrise and sunset at Cayucos agree with USNO\'s published Morro Bay times for 12-10 (07:02, 16:51)', () => {
  // USNO via the published Morro Bay daily feed (D0107, astronomy): Rise 2026-12-10T15:02Z, Set 2026-12-11T00:51Z.
  assert.deepEqual(sunTimes('2026-12-10', CAYUCOS), {rise: 7 * 60 + 2, set: 16 * 60 + 51});
  const june = sunTimes('2026-06-21', CAYUCOS);
  assert.ok(june.rise < 6 * 60 + 5 && june.set > 20 * 60 + 15, `June in daylight time: ${JSON.stringify(june)}`);
});

test('wave 2 h: a beach answer reads its free time (or its go window) against the card\'s tide, light and bait advice', () => {
  const t = timingOf(shore('06:00', '17:00'), SKIP, PERCH, TIDES, CAYUCOS);
  assert.deepEqual(t.span, {start: '06:00', end: '17:00', of: 'free time'});
  assert.deepEqual(t.rising, [{start: '06:00', end: '09:33'}]);
  assert.deepEqual([t.sunrise, t.sunset], ['07:02', '16:51']);
  assert.deepEqual(t.light, [{start: '07:02', end: '08:02'}, {start: '15:51', end: '16:51'}]);
  assert.deepEqual(t.both, [{start: '07:02', end: '08:02'}]);
  assert.equal(t.tides, 'Port San Luis 9412110 tide predictions (fb-tides-v1)');
  assert.match(t.tide_said, /^Beach-guide advice, not a catch study: fish bite more on an incoming high tide/);
  assert.match(t.light_said, /early morning or the hour before dusk/);
  assert.equal(t.confidence, 'low');
  assert.equal(new Set(t.sources).size, t.sources.length, 'sources once each');
  assert.deepEqual(t.bait, {said: 'Sand crabs (Pacific mole crabs) and amphipods.', sources: ['https://marinespecies.wildlife.ca.gov/barred-surfperch-and-redtail-surfperch/the-species/']});

  const go = timingOf(shore('06:00', '17:00'), {decision: 'go', window: {start: '15:00', end: '17:00'}}, PERCH, TIDES, CAYUCOS);
  assert.deepEqual([go.span, go.rising, go.light, go.both], [{start: '15:00', end: '17:00', of: 'go window'}, [], [{start: '15:51', end: '16:51'}], []]);
  const notGo = timingOf(shore('06:00', '17:00'), {decision: 'cannot-recommend', window: {start: '15:00', end: '17:00'}}, PERCH, TIDES, CAYUCOS);
  assert.equal(notGo.span.of, 'free time', 'only a go narrows the span');

  const bass = timingOf(shore('08:30', '11:30', 'striped bass'), SKIP, BASS, TIDES, CAYUCOS);
  assert.deepEqual([bass.fish, bass.rising, bass.light, bass.both], ['striped bass', [{start: '08:30', end: '09:33'}], [], []]);
  assert.match(bass.bait.said, /^Anchovies and shrimp/);
  const pier = timingOf({...shore('08:30', '11:30'), mode: 'pier', max_gust_kt: 20}, SKIP, PERCH, TIDES, CAYUCOS);
  assert.equal(pier.span.of, 'free time');
});

test('wave 2 h: no timing for a launch or a card without tide and light advice; unknown parts are null, not guessed', () => {
  const boat = {mode: 'boat', launch: 'port-san-luis-launch', date: '2026-12-10', available: {start: '06:30', end: '10:30'}, fish_min: 90, target: 'surfperch', species: ['surfperch']};
  assert.equal(timingOf(boat, SKIP, PERCH, TIDES, CAYUCOS), null);
  assert.equal(timingOf(shore('06:00', '17:00'), SKIP, null, TIDES, CAYUCOS), null, 'no card');
  const said = (value, confidence = 'low') => ({value, sources: ['https://example.org/guide'], confidence});
  assert.equal(timingOf(shore('06:00', '17:00'), SKIP, {drivers: {light: said('dawn')}}, TIDES, CAYUCOS), null, 'light advice without tide advice');
  assert.equal(timingOf(shore('06:00', '17:00'), SKIP, {drivers: {tide_current: said('flood')}}, TIDES, CAYUCOS), null, 'tide advice without light advice');
  assert.equal(timingOf(shore('06:00', '17:00'), SKIP, {drivers: {tide_current: {value: null, missing: 'x'}, light: said('dawn')}}, TIDES, CAYUCOS), null);
  // The lower confidence of the two is the line's; the card has no bait driver: no bait.
  const mixed = timingOf(shore('06:00', '17:00'), SKIP, {drivers: {tide_current: said('flood', 'high'), light: said('dawn', 'medium')}}, TIDES, CAYUCOS);
  assert.deepEqual([mixed.confidence, mixed.bait, mixed.sources], ['medium', null, ['https://example.org/guide']]);
  assert.equal(timingOf(shore('06:00', '17:00'), SKIP, {drivers: {tide_current: said('flood', 'medium'), light: said('dawn', 'high')}}, TIDES, CAYUCOS).confidence, 'medium');
  const dark = timingOf(shore('06:00', '17:00'), SKIP, PERCH, TIDES, null);
  assert.deepEqual([dark.sunrise, dark.sunset, dark.light, dark.both], [null, null, null, null]);
  assert.deepEqual(dark.rising, [{start: '06:00', end: '09:33'}]);
  const late = timingOf({...shore('06:00', '17:00'), date: '2026-12-25'}, SKIP, PERCH, TIDES, CAYUCOS);
  assert.deepEqual([late.rising, late.both, late.light.length], [null, null, 2]);
  assert.equal(timingOf(shore('11:00', '11:00'), SKIP, PERCH, TIDES, CAYUCOS), null, 'an empty span');
});

test('wave 2 t2: a card whose tide driver found no tide effect (rockfish) gets no timing, not the beach-guide reading', () => {
  const said = (value, confidence = 'low') => ({value, sources: ['https://example.org/guide'], confidence});
  const none = {drivers: {tide_current: {...said('no tide effect found'), fit: {effect: 'none'}}, light: said('dawn')}};
  assert.equal(timingOf(shore('06:00', '17:00'), SKIP, none, TIDES, CAYUCOS), null);
  assert.ok(timingOf(shore('06:00', '17:00'), SKIP, {drivers: {tide_current: {...said('flood'), fit: {}}, light: said('dawn')}}, TIDES, CAYUCOS), 'another fit is still read');
  const rock = cardFor('rockfish');
  assert.equal(rock.drivers.tide_current.fit.effect, 'none', 'the rockfish card says so');
  assert.equal(timingOf(shore('06:00', '17:00', 'nearshore rockfish'), SKIP, rock, TIDES, CAYUCOS), null);
});
