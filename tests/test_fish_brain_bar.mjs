// Fish Brain wave 2 slice e3 (AGE-2378): the offshore bar estimate for a launch that crosses a regulated bar
// (scripts/advisor/freeze-fish-brain-tides.mjs -> catalog/advisor/fish-brain-tides.json; server/advisor/fish-brain-bar.ts;
// the boat and kayak search in server/advisor/fish-brain-spot.ts). Contracts: (1) the committed tide file is NOAA's high and
// low predictions for Port San Luis 9412110, alternating, in time order, covering the frozen day and every week date; (2) a
// frozen-day hour is read as the shared bar module reads a forecast hour; (3) a trip whose departure or return crossing
// reads Hazardous is a skip, by boat or kayak, naming the hour, the leg and the readings; (4) the estimate never clears the
// bar: any other reading leaves the entrance gate to decide and is said in a reason line; (5) only Morro Bay is wired:
// Port San Luis answers do not change; (6) the served card and week card pass the input. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const TIDES = read('./fixtures/fish-brain-replay-1210/fish-brain-tides.json');
const LAUNCHES = read('../catalog/advisor/fish-brain-launches.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const WEEK = read('./fixtures/fish-brain-replay-1210/fish-brain-week.json');
const {eventsOf, freezeTides, STATION, VERSION} = await import('../scripts/advisor/freeze-fish-brain-tides.mjs');
const {barInputs, crossing, forecastHour, BAR_LAUNCHES} = await import('../server/advisor/fish-brain-bar.ts');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const card = await import('../server/advisor/fish-brain-spot-card.ts');
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay

const OPEN_REEF = [{species: 'rockfish', checked: '2026-11-30'}, {species: 'lingcod', checked: '2026-11-30'}];
const BAR = barInputs(TIDES);
const MB = 'morro-bay-public-launch';
// A skiff the offshore limits never stop on the frozen day (7-8 ft swell), so only the bar and the entrance decide.
const SKIFF = {mode: 'boat', launch: MB, date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1,
  max_gust_kt: 40, max_wave_ft: 30};
const KAYAK = {mode: 'kayak', launch: MB, date: DAY.date, available: {start: '07:00', end: '16:00'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], paddle_kt: 2.5, range_nmi: 6, max_wind_kt: 20, max_wave_ft: 9.5};
/** The frozen day, replayed after the launch review, so Morro Bay's entrance record (no status on file) is in force. */
const after = new Date(Date.parse(LAUNCHES.reviewed_at) + 3600_000).toISOString();
const run = (req, over = {}) => evaluateSpot(req, {index: INDEX, day: DAY, rules: OPEN_REEF, entrance: card.ENTRANCE, launch_hours: card.LAUNCH_HOURS,
  as_of: after, bar: BAR, ...over});
// 2026-12-10 at Port San Luis: high 09:33 PST, then the ebb to the evening low.
const HIGH = TIDES.events.find(e => e.at === '2026-12-10T17:33:00Z');

test('the committed tide file: NOAA high and low predictions for Port San Luis, covering the day and the week', () => {
  assert.equal(TIDES.version, VERSION);
  assert.equal(TIDES.label, 'early, unproven');
  assert.deepEqual(TIDES.station, STATION);
  assert.equal(TIDES.datum, 'MLLW');
  assert.match(TIDES.response_sha256, /^[0-9a-f]{64}$/);
  assert.match(TIDES.source.licence, /public domain/);
  const at = TIDES.events.map(e => e.at);
  assert.deepEqual(at, [...at].sort(), 'time order');
  for (let i = 1; i < TIDES.events.length; i++) assert.notEqual(TIDES.events[i].type, TIDES.events[i - 1].type, at[i]);
  assert.ok(HIGH && HIGH.type === 'H', 'the frozen day has its morning high');
  // Every date the day and week files answer has a tide event before its first hour and after its last.
  const dates = [DAY.date, ...WEEK.dates.map(d => d.date)];
  for (const d of dates) {
    assert.ok(TIDES.from < `${d}T12:00:00Z` && TIDES.to > `${d}T23:59:00Z`, `${d} is bracketed`);
  }
});

test('the freeze reads GMT hilo rows only: a local-time row or two highs in a row is refused', () => {
  const ok = {predictions: [{t: '2026-12-10 11:18', v: '3.074', type: 'L'}, {t: '2026-12-10 17:33', v: '5.751', type: 'H'}]};
  assert.deepEqual(eventsOf(ok), [{at: '2026-12-10T11:18:00Z', type: 'L', ft: 3.074}, {at: '2026-12-10T17:33:00Z', type: 'H', ft: 5.751}]);
  assert.throws(() => eventsOf({predictions: [{t: '12/10/2026 11:18', v: '3', type: 'L'}]}), /not a GMT hilo/);
  assert.throws(() => eventsOf({predictions: [{t: '2026-12-10 11:18', v: '3', type: 'H'}, {t: '2026-12-10 17:33', v: '5', type: 'H'}]}), /two H in a row/);
  assert.throws(() => eventsOf({error: {message: 'No Predictions data was found'}}), /No Predictions/);
  const f = freezeTides({text: JSON.stringify(ok), fetchedAt: '2026-12-09T22:19:35Z'});
  assert.deepEqual([f.from, f.to, f.fetched_at], ['2026-12-10T11:18:00Z', '2026-12-10T17:33:00Z', '2026-12-09T22:19:35Z']);
});

test('a frozen-day hour reads as the bar module reads a forecast hour', () => {
  const h = {t: '2026-12-10T10:00:00-08:00', epoch: 1796925600, wind_kt: 6, gust_kt: 8, wind_from: 300, wave_ft: 7.4,
    parts: [{kind: 'secondary swell', ft: 0.9, s: 14, from: 199}, {kind: 'swell', ft: 7.3, s: 16.6, from: 295}]};
  assert.deepEqual(forecastHour(h), {at: '2026-12-10T18:00:00.000Z', windKnots: 6, gustKnots: 8, windDirectionDeg: 300, waveFt: 7.4,
    wavePeriodS: 16.6, swellFt: 7.3, swellPeriodS: 16.6});
  assert.deepEqual(forecastHour({...h, wave_ft: null, parts: []}), {at: '2026-12-10T18:00:00.000Z', windKnots: 6, gustKnots: 8, windDirectionDeg: 300,
    waveFt: null, wavePeriodS: null, swellFt: null, swellPeriodS: null});
});

test('crossings: long-period swell on the ebb is hazardous, on the flood a caution; a missing hour is unknown', () => {
  assert.deepEqual(Object.keys(BAR), Object.keys(BAR_LAUNCHES));
  assert.deepEqual(Object.keys(BAR), [MB]);
  const hours = DAY.points.central.hours, at = t => Date.parse(t) / 1000;
  const flood = crossing(BAR[MB], hours, at('2026-12-10T06:45:00-08:00'), at('2026-12-10T08:45:00-08:00'));
  assert.equal(flood.band, 'Caution');
  assert.ok(flood.reasons.includes('flood tide') && flood.reasons.some(r => /long-period swell/.test(r)), flood.reasons.join(', '));
  const ebb = crossing(BAR[MB], hours, at('2026-12-10T07:00:00-08:00'), at('2026-12-10T11:00:00-08:00'));
  assert.deepEqual([ebb.band, ebb.leg, ebb.at], ['Hazardous', 'return', '2026-12-10T19:00:00.000Z']);
  assert.ok(ebb.reasons.some(r => /ebb tide/.test(r)), ebb.reasons.join(', '));
  assert.equal(crossing(BAR[MB], hours, at('2026-12-10T02:00:00-08:00'), at('2026-12-10T08:00:00-08:00')).band, 'Unknown', 'no 02:00 hour in the day');
  // Without tide events, 7 ft offshore is a caution at worst (the ebb cannot be judged): never hazardous on swell alone under 10 ft.
  const blind = crossing({...BAR[MB], tides: []}, hours, at('2026-12-10T07:00:00-08:00'), at('2026-12-10T11:00:00-08:00'));
  assert.equal(blind.band, 'Caution');
});

test('Morro Bay skiff: a trip back on the ebb skips on the bar estimate, named with the hour and leg', () => {
  const r = run({...SKIFF, available: {start: '09:00', end: '13:30'}});
  assert.equal(r.decision, 'skip', r.reasons.join(' | '));
  assert.match(r.reasons[0], /^the offshore bar estimate for the Morro Bay entrance reads hazardous at \d\d:00 on your (departure|return) crossing \(.*ebb tide.*\)$/);
  assert.match(r.reasons[1], /not an official bar report/);
  assert.equal(r.where, null);
  assert.equal(r.window, null);
  assert.equal(r.data.bar, 'Morro Bay entrance: offshore bar estimate (Port San Luis 9412110 tide predictions, fb-tides-v1)');
});

test('Morro Bay skiff: a crossing the estimate does not flag still fails closed on the bar status, and says the reading', () => {
  const r = run(SKIFF);
  assert.equal(r.decision, 'cannot-recommend', r.reasons.join(' | '));
  assert.match(r.reasons[0], /no bar status for 2026-12-10 is on file .*Broadcast Notice to Mariners.*before crossing/);
  assert.match(r.reasons[2], /^the offshore bar estimate reads caution on this trip's crossings \(.*flood tide\); an estimate, not a bar status$/);
  // Unwired: the same answer, without the estimate line.
  const plain = run(SKIFF, {bar: undefined});
  assert.deepEqual([plain.decision, plain.reasons], [r.decision, r.reasons.slice(0, 2)]);
  assert.equal(plain.data.bar, undefined);
});

test('the estimate never clears: an official clear passes only crossings the estimate does not read hazardous', () => {
  const clear = {[MB]: {source: 'test clear bar report', reviewed_at: DAY.issued_at, applies: true, date: DAY.date, status: 'clear', hours: {start: '05:00', end: '17:00'}}};
  const go = run(SKIFF, {entrance: clear});
  assert.equal(go.decision, 'go', go.reasons.join(' | '));
  const late = run({...SKIFF, available: {start: '09:00', end: '13:30'}}, {entrance: clear});
  assert.equal(late.decision, 'skip');
  assert.match(late.reasons[0], /bar estimate .* reads hazardous/);
});

test('Morro Bay kayak: within the angler\'s limits, an ebb return skips on the bar estimate', () => {
  const r = run({...KAYAK, available: {start: '10:00', end: '15:30'}});
  assert.equal(r.decision, 'skip', r.reasons.join(' | '));
  assert.match(r.reasons[0], /bar estimate for the Morro Bay entrance reads hazardous/);
  assert.equal(r.paddle ?? null, null);
});

test('Port San Luis has no regulated bar: wiring the estimate changes no answer there', () => {
  for (const req of [{...SKIFF, launch: 'port-san-luis-launch', max_gust_kt: 10, max_wave_ft: 8}, {...SKIFF, launch: 'port-san-luis-launch', available: {start: '09:00', end: '13:30'}},
    {...KAYAK, launch: 'port-san-luis-launch'}]) {
    const a = run(req), b = run(req, {bar: undefined});
    assert.deepEqual(a, b, `${req.mode} ${req.available.start}`);
    assert.equal(a.data.bar, undefined);
  }
});

test('the served cards pass the bar input: a Morro Bay ask carries its source', async () => {
  assert.equal(card.BAR_INPUT[MB].entrance.name, 'Morro Bay entrance');
  const c = await card.fishBrainSpotCard(null, Date.parse('2026-12-09T22:00:00Z'), MB);
  assert.equal(c.answers[0].result.data.bar, 'Morro Bay entrance: offshore bar estimate (Port San Luis 9412110 tide predictions, fb-tides-v1)');
  const src = readFileSync(new URL('../server/advisor/fish-brain-week.ts', import.meta.url), 'utf8');
  assert.match(src, /bar: BAR_INPUT/);
  assert.match(src, /bar: inp\.bar/);
});
