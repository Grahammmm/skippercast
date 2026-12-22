// Saved-trip assessment: long-period swell is a hazard note beside, never inside, the numeric-limits status.
// Pure synthetic fixtures only (no network, no real records).
import test from 'node:test';
import assert from 'node:assert/strict';
import {assessTrip, alertDecision, alertMessage, windowInstants} from '../server/alert-policy.ts';
import {LONG_PERIOD_SWELL} from '../web/score.ts';

const WAVE = ['ncep_gfswave016', 'ecmwf_wam'], ALL = ['gfs_global', 'ecmwf_ifs025', ...WAVE];
const now = Date.parse('2026-11-01T20:00Z');
const makeRegion = (timezone = 'America/Los_Angeles') => ({id: 'r', timezone, forecast_points: [{id: 'p', name: 'Test point', latitude: 1, longitude: 2}], marine_zones: {coastal: 'TEST'}, harbor: {information_url: 'https://example.test/harbor'}});
const region = makeRegion();
const trip = {point: 'p', date: '2026-11-02', species: 'rockfish', start_hour: 7, end_hour: 11, wind_limit: 15, gust_limit: 20, sea_limit: 6};
const rules = {valid_from: '2026-01-01', valid_through: '2027-12-31', species: {rockfish: {source_ids: [], windows: [{start: '2026-01-01', end: '2027-12-31'}]}}};
const planned = (window, base = trip) => ({...base, plan: JSON.stringify({window})});
const epochAt = (t, h, zone = region.timezone) => windowInstants(t.date, zone, h, h);
// `wave(model, epoch)` may return {height, period} to override the calm 2 ft / 10 s default of that hour.
function intelligence(t = trip, wave = () => null, {reg = region, nowMs = now} = {}) {
  const time = windowInstants(t.date, reg.timezone, 0, 23), models = {}, sources = {};
  for (const id of ALL) {
    const w = time.map(e => (WAVE.includes(id) ? wave(id, e) : null) || {});
    models[id] = {meta: {last_run_initialisation_time: nowMs / 1000, data_end_time: time.at(-1)}, data: [{
      hourly_units: {time: 'unixtime', wind_speed_10m: 'kn', wind_gusts_10m: 'kn', visibility: 'm', weather_code: 'wmo code', wave_height: 'ft', wave_period: 's', wind_wave_height: 'ft'},
      hourly: {time, wind_speed_10m: time.map(() => 4), wind_gusts_10m: time.map(() => 6), weather_code: time.map(() => 0),
        visibility: time.map(() => id === 'ecmwf_ifs025' ? null : 10000), // as published: ECMWF's open data has none
        wave_height: w.map(x => x.height ?? 2), wave_period: w.map(x => x.period ?? 10), wind_wave_height: time.map(() => .5)}}]};
    sources['model-' + id] = {status: 'ok'};
  }
  return {region_id: 'r', completed_at: new Date(nowMs).toISOString(), forecast: {requested_points: [['p', 1, 2]], models}, sources};
}
const check = (t, intel = intelligence(t), {reg = region, r = rules, adv = [], nowMs = now} = {}) => assessTrip(t, reg, intel, r, adv, nowMs);
const only = (model, epochs, sample) => (m, e) => m === model && epochs.has(e) ? sample : null;
const at = (t, h) => new Set(epochAt(t, h));
const note = (h, height = '2.5', period = '15') => `Long-period swell (${height} ft at ${period} s) at ${h}; surge and entrance conditions need a separate check.`;

test('visibility_is_required_from_gfs_only', () => {
  const filled = (model, key, value) => { const i = intelligence(trip); i.forecast.models[model].data[0].hourly[key].fill(value); return check(trip, i); };
  assert.equal(check(trip).status, 'within limits');
  const missing = ['Visibility or weather hazard check missing'];
  assert.deepEqual(filled('gfs_global', 'visibility', null).issues, missing);
  for (const model of ['gfs_global', 'ecmwf_ifs025']) {
    assert.deepEqual(filled(model, 'weather_code', null).issues, missing, model);
    assert.deepEqual(filled(model, 'visibility', 1500).issues, ['Fog or thunderstorm signal'], model + ': fog counts from either model');
  }
});

test('chop_the_wave_model_leaves_out', () => {
  // GFS wave finds only swell. The strongest wind comes in the last hour of the window and in the other wind model only.
  const leftOut = (wind, {sea = 3, swell = 3, t = trip} = {}) => {
    const i = intelligence(t, () => ({height: sea, period: 12})), wave = i.forecast.models.ncep_gfswave016.data[0];
    const other = i.forecast.models.ecmwf_ifs025.data[0].hourly, last = other.time.indexOf(epochAt(t, t.end_hour)[0]);
    other.wind_speed_10m[last] = wind; other.wind_gusts_10m[last] = wind + 2;
    wave.hourly_units.swell_wave_height = 'ft'; wave.hourly.swell_wave_height = wave.hourly.time.map(() => swell);
    wave.hourly_units.swell_wave_period = 's'; wave.hourly.swell_wave_period = wave.hourly.time.map(() => 12);
    wave.hourly.wind_wave_height.fill(null);
    return check(t, i);
  };
  const light = leftOut(6);
  assert.deepEqual([light.status, light.issues], ['within limits', []]);
  assert.ok(light.values.chop > .7 && light.values.chop < .8, 'the most 6 kt can raise, not zero: ' + light.values.chop);
  const open = ['unverified', ['Required chop sample missing']], answer = a => [a.status, a.issues];
  assert.deepEqual(answer(leftOut(7)), open, '7 kt can raise more than 1 ft');
  assert.deepEqual(answer(leftOut(7, {t: {...trip, boat_sea: 1.5}})), ['within limits', []], 'a boat that takes more chop');
  assert.equal(leftOut(9, {sea: .8}).values.chop, .8, 'never more than the whole sea');
  assert.deepEqual(answer(leftOut(6, {swell: null})), open, 'no swell either: the sea was not split, so the chop is missing');
  assert.deepEqual(answer(leftOut(12, {sea: 7})), ['above limits', []], 'the seas are over the limit whatever the chop is');
  assert.deepEqual(answer(leftOut(16)), ['above limits', []], 'and so is the wind');
});

// One row per hour, the first `before` hours ahead of the window. What a row leaves out is quiet: 4 kt and 3 ft of swell at 12 s, no chop.
function seas(rows, {t = trip, before = 0} = {}) {
  const i = intelligence(t), first = epochAt(t, t.start_hour)[0] - before * 3600;
  for (const id of ALL) {
    const {hourly, hourly_units} = i.forecast.models[id].data[0];
    const hours = hourly.time.map(e => ({wind: 4, gust: 6, sea: 3, chop: null, swell: [3, 12], second: [null, null], ...rows[(e - first) / 3600]}));
    for (const k of ['swell_wave', 'secondary_swell_wave']) { hourly_units[k + '_height'] = 'ft'; hourly_units[k + '_period'] = 's'; }
    Object.assign(hourly, {wind_speed_10m: hours.map(h => h.wind), wind_gusts_10m: hours.map(h => h.gust), wave_height: hours.map(h => h.sea), wind_wave_height: hours.map(h => h.chop),
      swell_wave_height: hours.map(h => h.swell[0]), swell_wave_period: hours.map(h => h.swell[1]), secondary_swell_wave_height: hours.map(h => h.second[0]), secondary_swell_wave_period: hours.map(h => h.second[1])});
  }
  return i;
}
const each = (n, row) => Array.from({length: n}, () => row);
const reply = (rows, options = {}) => { const a = check(options.t ?? trip, seas(rows, options)); return [a.status, a.issues]; };
const OPEN = ['unverified', ['Required chop sample missing']], WITHIN = ['within limits', []], ABOVE = ['above limits', []];

test('a_sea_the_wind_left_behind_keeps_the_answer_open', () => {
  // Santa Monica, Dec 27, 8 to 11 am, limits 8/12/3: 1.5 ft at 4.4 s stands under swell.
  const santaMonica = {...trip, start_hour: 8, end_hour: 11, wind_limit: 8, gust_limit: 12, sea_limit: 3};
  assert.deepEqual(reply([{wind: 3.7, gust: 6.9, sea: 1.99, swell: [1.53, 4.43], second: [1.08, 8.19]}, {wind: 5.2, gust: 7, sea: 1.97, swell: [1.5, 4.5], second: [1.08, 8.68]},
    {wind: 6, gust: 7, sea: 1.94, swell: [1.44, 4.57], second: [1.08, 8.92]}, {wind: 4.5, gust: 7.3, sea: 1.88, swell: [1.35, 4.63], second: [1.08, 8.91]}], {t: santaMonica}), OPEN);
  // San Miguel, Dec 23, 8 to 11 am, large boat (15/22/8, chop limit 2.6 ft): 6.8 ft of chop three hours before the window.
  const sanMiguel = {...trip, start_hour: 8, end_hour: 11, wind_limit: 15, gust_limit: 22, sea_limit: 8, boat_sea: 2.6};
  const morning = [{wind: 14.5, gust: 20.6, sea: 6.22, chop: 6.82, swell: [4.73, 12.8]}, {wind: 12.3, gust: 19.5, sea: 5.99, swell: [5.96, 11.81]}, {wind: 10.6, gust: 17.7, sea: 5.78, swell: [5.75, 11.77]},
    {wind: 7.4, gust: 14.1, sea: 5.59, swell: [5.55, 11.73]}, {wind: 5, gust: 9.8, sea: 5.39, swell: [5.35, 11.69]}, {wind: 3.6, gust: 7.7, sea: 5.19, swell: [5.16, 11.65]}, {wind: 2.4, gust: 7.7, sea: 5.01, swell: [4.97, 11.6]}];
  assert.deepEqual(reply(morning, {t: sanMiguel, before: 3}), OPEN);
  assert.deepEqual(reply(morning, {t: sanMiguel, before: 4}), WITHIN, 'four hours before the window it no longer counts');
  assert.deepEqual(reply([{}, {}, {}, {}, {}, {}, {}, {chop: 1.1}]), OPEN, 'three hours after the window it does');
  // Made up: 25 kt until one hour before, then 4 kt; 3.9 ft at 5 s.
  const dropped = {...trip, start_hour: 7, end_hour: 10, wind_limit: 10, gust_limit: 15, sea_limit: 4}, left = {sea: 3.9, swell: [3.9, 5]};
  assert.deepEqual(reply([...each(6, {...left, wind: 25, gust: 32}), ...each(4, left)], {t: dropped, before: 6}), OPEN);
});

test('which_swell_counts_as_chop', () => {
  const one = row => reply([{}, row]);
  assert.deepEqual(one({swell: [1.1, 7.9]}), OPEN);
  assert.deepEqual(one({swell: [1.1, 8]}), WITHIN);
  assert.deepEqual(one({swell: [1.1, null]}), OPEN, 'a part without a period');
  assert.deepEqual(one({second: [1.1, 5]}), OPEN, 'the second part too');
  assert.equal(check(trip, seas([{}, {swell: [.9, 5]}])).values.chop, .9, 'within the limit it is the number shown');
  assert.deepEqual(reply([{}, {swell: [1.5, 5]}], {t: {...trip, boat_sea: 1.6}}), WITHIN, 'a boat that takes more chop');
  assert.deepEqual(one({swell: [1.1, 5], wind: 16, gust: 18}), ABOVE, 'the wind is over its limit whatever the chop is');
  // Palos Verdes, Dec 23: the model names a chop in every hour and a higher short sea beside it.
  assert.deepEqual(reply(each(5, {sea: 1.8, chop: .94, swell: [1.33, 7.3], second: [.67, 9.23]})), ['unverified', ['Swell with a period under 8 s is over the chop limit']]);
});

test('a_window_that_names_a_chop_in_some_hours_only', () => {
  assert.deepEqual(reply([{sea: .8, swell: [.8, 12], wind: 7, gust: 9}, {}]), OPEN, 'the highest sea of the hours without a chop counts, not the lowest');
  const stale = seas([]); stale.forecast.models.ncep_gfswave016.meta.last_run_initialisation_time = now / 1000 - 37 * 3600;
  assert.deepEqual([check(trip, stale).status, check(trip, stale).issues], ['unverified', ['ncep_gfswave016 is unavailable or stale']], 'an old wave run that leaves the chop out');
  assert.deepEqual(reply([{wind: 7, gust: 21}]), ABOVE, 'the gust alone settles it');
  assert.deepEqual(reply([{wind: 7, gust: 9, chop: 1.5}]), ABOVE, 'and so does a chop known for one hour');
  assert.equal(check(trip, seas([{chop: .9}, ...each(3, {chop: .3}), {}])).values.chop, .9, 'a known chop above the assumed one stays, also four hours from the hour without one');
});

test('a_chop_number_that_comes_or_goes_sends_nothing', () => {
  const windy = {wind: 16, gust: 18}, every = check(trip, seas(each(5, {...windy, chop: 1.5}))), some = check(trip, seas([{...windy, chop: 1.5}, windy]));
  assert.deepEqual([every.status, every.values.chop, some.status, some.values.chop], ['above limits', 1.5, 'above limits', null]);
  assert.deepEqual([alertDecision(every, some), alertDecision(some, every)], [null, null]);
  assert.equal(alertDecision(every, {...every, values: {...every.values, chop: 2}}), 'update', 'half a foot more still counts');
  assert.equal(alertDecision(every, {...every, values: {...every.values, sea: null}}), 'update', 'another number that goes missing still counts');
});

test('message_says_what_the_answer_says', () => {
  const say = (a, kind) => alertMessage(trip, region, a, kind), calm = check(trip, seas([])), over = check(trip, seas([{wind: 16, gust: 18}])), open = check(trip, seas([{wind: 7, gust: 9}]));
  assert.deepEqual([calm.status, over.status, open.status], ['within limits', 'above limits', 'unverified']);
  const later = check(trip, seas([{wind: 19, gust: 20}]));
  for (const [a, kind] of [[over, alertDecision(null, over)], [over, alertDecision(calm, over)], [later, alertDecision(over, later)], [over, 'final']]) {
    assert.ok(say(a, kind).includes('Above your numerical preferences; this does not evaluate route, entrance or catch success.'), kind);
    assert.ok(!say(a, kind).includes('Within your'), kind);
  }
  assert.deepEqual([alertDecision(null, over), alertDecision(calm, over), alertDecision(over, later), alertDecision(calm, open)], ['initial', 'retraction', 'update', 'retraction']);
  assert.ok(say(over, 'retraction').startsWith('No longer within saved limits · '));
  assert.ok(say(open, 'retraction').startsWith('Can no longer be confirmed · ') && !say(open, 'retraction').includes('No longer within'));
  // the chop of one hour is not shown as the chop of the window
  const chop = (rows, t = trip) => /; chop ([^\n]*)\.\n/.exec(alertMessage(t, region, check(t, seas(rows, {t})), 'initial'))[1];
  assert.equal(chop([{chop: .3, sea: 7}]), 'unavailable', 'above limits for another reason');
  assert.equal(chop([{chop: .3, wind: 7, gust: 9}]), 'unavailable', 'the answer stays open');
  assert.equal(chop([{chop: .3}, {swell: [null, null]}]), 'unavailable', 'nothing can be assumed for one of the hours');
  assert.equal(chop([{chop: 1.5}]), 'over its limit', 'nothing else is over, so the message says what is');
  assert.equal(chop([{chop: .3}]), '0.3 ft', 'the assumed chop is a number');
  assert.equal(chop(each(5, {chop: 1.5})), '1.5 ft', 'and so is one known for every hour');
});

test('long_period_threshold_and_pairing', () => {
  assert.deepEqual(LONG_PERIOD_SWELL, {height: 2.5, period: 15});
  const calm = check(trip);
  assert.equal(calm.status, 'within limits');
  assert.ok(!('hazards' in calm), 'quiet assessment keeps its old shape');
  for (const model of WAVE) {
    const hit = check(trip, intelligence(trip, only(model, at(trip, 9), {height: 2.5, period: 15})));
    assert.deepEqual(hit.hazards, [note('9 am')], model);
    assert.equal(hit.status, 'within limits', 'a hazard note does not turn the status');
    assert.deepEqual(hit.issues, []);
    for (const miss of [{height: 2.4999, period: 15}, {height: 2.5, period: 14.999}, {height: 20, period: 14}, {height: 1, period: 25}])
      assert.ok(!('hazards' in check(trip, intelligence(trip, only(model, at(trip, 9), miss)))), model + JSON.stringify(miss));
  }
  // height from one model never combines with another model's period, and maxima of different hours never combine
  const cross = (m, e) => at(trip, 9).has(e) ? (m === 'ncep_gfswave016' ? {height: 4, period: 8} : {height: 1, period: 18}) : null;
  assert.ok(!('hazards' in check(trip, intelligence(trip, cross))));
  const hours = (m, e) => m !== 'ecmwf_wam' ? null : at(trip, 8).has(e) ? {height: 4, period: 8} : at(trip, 9).has(e) ? {height: 1, period: 18} : null;
  assert.ok(!('hazards' in check(trip, intelligence(trip, hours))));
  // display rounds, decision uses the raw value
  assert.deepEqual(check(trip, intelligence(trip, only('ecmwf_wam', at(trip, 9), {height: 3.04, period: 15.4}))).hazards, [note('9 am', '3', '15')]);
  assert.deepEqual(check(trip, intelligence(trip, only('ecmwf_wam', at(trip, 9), {height: 2.5, period: 15.4}))).hazards, [note('9 am', '2.5', '15')]);
  // invalid samples keep the existing issues and fabricate no hit
  for (const bad of [{period: -16, height: 3}, {period: 0, height: 3}, {period: NaN, height: 3}, {period: 16, height: NaN}, {period: 16, height: -3}]) {
    const a = check(trip, intelligence(trip, only('ecmwf_wam', at(trip, 9), bad)));
    assert.ok(!('hazards' in a), JSON.stringify(bad));
  }
  const bare = intelligence(trip, only('ecmwf_wam', at(trip, 9), {height: 3, period: 16}));
  bare.forecast.models.ecmwf_wam.data[0].hourly_units.wave_height = 'm';
  const wrongUnit = check(trip, bare);
  assert.ok(!('hazards' in wrongUnit)); assert.equal(wrongUnit.status, 'unverified'); assert.ok(wrongUnit.issues.includes('Required sea sample missing'));
  const badPeriod = check(trip, intelligence(trip, only('ecmwf_wam', at(trip, 9), {height: 3, period: -16})));
  assert.equal(badPeriod.status, 'unverified'); assert.ok(badPeriod.issues.includes('Combined wave period unavailable or invalid'));
  // saved limits and boat factors never scale the physical threshold
  const swell = intelligence(trip, only('ncep_gfswave016', at(trip, 9), {height: 2.5, period: 15}));
  for (const t of [{...trip, sea_limit: 20}, {...trip, sea_limit: 2.5}, {...trip, boat_sea: .45}, {...trip, boat_sea: 2.6, sea_limit: 30}])
    assert.deepEqual(check(t, swell).hazards, [note('9 am')]);
  assert.equal(check({...trip, sea_limit: 2}, swell).status, 'above limits');
  assert.deepEqual(check({...trip, sea_limit: 2}, swell).hazards, [note('9 am')]);
});

test('long_period_earliest_and_window', () => {
  const swell = (hours, sample = {height: 3, period: 16}) => (m, e) => hours.some(h => at(trip, h).has(e)) && m === 'ncep_gfswave016' ? sample : null;
  const intel = intelligence(trip, swell([10, 8, 9]));
  const before = JSON.stringify(intel);
  const reversed = JSON.parse(before);
  for (const m of WAVE) { const h = reversed.forecast.models[m].data[0].hourly; for (const k of Object.keys(h)) h[k].reverse(); }
  assert.deepEqual(check(trip, intel).hazards, [note('8 am', '3', '16')]);
  assert.deepEqual(check(trip, reversed).hazards, [note('8 am', '3', '16')], 'feed order does not matter');
  assert.equal(JSON.stringify(intel), before, 'inputs are not mutated');
  // same hour: greater height, then greater period, from either model
  const tie = (a, b) => (m, e) => at(trip, 9).has(e) ? (m === 'ncep_gfswave016' ? a : b) : null;
  assert.deepEqual(check(trip, intelligence(trip, tie({height: 2.6, period: 17}, {height: 3.1, period: 15}))).hazards, [note('9 am', '3.1', '15')]);
  assert.deepEqual(check(trip, intelligence(trip, tie({height: 3, period: 15}, {height: 3, period: 18}))).hazards, [note('9 am', '3', '18')]);
  assert.deepEqual(check(trip, intelligence(trip, tie({height: 3, period: 18}, {height: 3, period: 15}))).hazards, [note('9 am', '3', '18')]);
  // inclusive window boundaries; hours outside never name a note
  assert.deepEqual(check(trip, intelligence(trip, swell([7]))).hazards, [note('7 am', '3', '16')]);
  assert.deepEqual(check(trip, intelligence(trip, swell([11]))).hazards, [note('11 am', '3', '16')]);
  for (const h of [6, 12]) assert.ok(!('hazards' in check(trip, intelligence(trip, swell([h])))), 'hour ' + h);
  // noon, midnight and afternoon words
  const noon = {...trip, start_hour: 11, end_hour: 13};
  assert.deepEqual(check(noon, intelligence(noon, (m, e) => m === 'ecmwf_wam' && at(noon, 12).has(e) ? {height: 3, period: 16} : null)).hazards, [note('noon', '3', '16')]);
  const night = {...trip, start_hour: 0, end_hour: 2};
  assert.deepEqual(check(night, intelligence(night, (m, e) => m === 'ecmwf_wam' && at(night, 0).has(e) ? {height: 3, period: 16} : null)).hazards, [note('midnight', '3', '16')]);
  const pm = {...trip, start_hour: 13, end_hour: 15};
  assert.deepEqual(check(pm, intelligence(pm, (m, e) => m === 'ecmwf_wam' && at(pm, 13).has(e) ? {height: 3, period: 16} : null)).hazards, [note('1 pm', '3', '16')]);
  // another zone reads its own local hour
  const east = makeRegion('America/New_York'), eastTrip = {...trip, start_hour: 9, end_hour: 12};
  const eastHit = (m, e) => m === 'ecmwf_wam' && new Set(windowInstants(eastTrip.date, east.timezone, 10, 10)).has(e) ? {height: 3, period: 16} : null;
  assert.deepEqual(check(eastTrip, intelligence(eastTrip, eastHit, {reg: east}), {reg: east}).hazards, [note('10 am', '3', '16')]);
  // planned departure and return extend the window; fishing-hours-only trips ignore them
  const both = planned({depart: '05:00', return_by: '14:00'});
  assert.deepEqual(check(both, intelligence(both, swell([5]))).hazards, [note('5 am', '3', '16')]);
  assert.deepEqual(check(both, intelligence(both, swell([14]))).hazards, [note('2 pm', '3', '16')]);
  assert.ok(!('hazards' in check(trip, intelligence(both, swell([5, 14])))), 'no extension without a plan window');
  assert.ok(!('hazards' in check(both, intelligence(both, swell([4, 15])))));
  // fall-back day repeats 01:00; the earlier real epoch is chosen. Spring-forward has no 02:00 to invent.
  const fall = {...trip, date: '2026-11-01', start_hour: 0, end_hour: 3};
  const [first, second] = [Date.parse('2026-11-01T08:00Z') / 1000, Date.parse('2026-11-01T09:00Z') / 1000];
  assert.deepEqual(windowInstants(fall.date, region.timezone, 1, 1), [first, second]);
  assert.deepEqual(check(fall, intelligence(fall, (m, e) => m === 'ecmwf_wam' && e === second ? {height: 3, period: 16} : null)).hazards, [note('1 am', '3', '16')]);
  assert.deepEqual(check(fall, intelligence(fall, (m, e) => m === 'ecmwf_wam' && (e === first || e === second) ? {height: e === first ? 2.6 : 4, period: 16} : null)).hazards, [note('1 am', '2.6', '16')]);
  const spring = {...trip, date: '2027-03-14', start_hour: 0, end_hour: 4};
  const springHit = (m, e) => m === 'ecmwf_wam' ? {height: 3, period: 16} : null;
  const springHours = windowInstants(spring.date, region.timezone, 0, 4);
  assert.equal(springHours.length, 4, 'one hour of the local day does not exist');
  assert.deepEqual(check(spring, intelligence(spring, springHit)).hazards, [note('midnight', '3', '16')]);
  const lateSpring = (m, e) => m === 'ecmwf_wam' && e >= springHours[2] ? {height: 3, period: 16} : null;
  assert.deepEqual(check(spring, intelligence(spring, lateSpring)).hazards, [note('3 am', '3', '16')]);
});

test('long_period_evidence_precedence', () => {
  const hit = {height: 3, period: 16}, wave = (model) => only(model, at(trip, 9), hit);
  const broken = {
    'source not ok': i => { i.sources['model-ecmwf_wam'] = {status: 'stale'}; },
    'model error': i => { i.forecast.models.ecmwf_wam.error = 'boom'; },
    'run missing': i => { delete i.forecast.models.ecmwf_wam.meta.last_run_initialisation_time; },
    'run over 36 h old': i => { i.forecast.models.ecmwf_wam.meta.last_run_initialisation_time = now / 1000 - 36 * 3600 - 1; },
    'run in the future': i => { i.forecast.models.ecmwf_wam.meta.last_run_initialisation_time = now / 1000 + 3601; },
    'horizon missing': i => { delete i.forecast.models.ecmwf_wam.meta.data_end_time; },
    'horizon before the hour': i => { i.forecast.models.ecmwf_wam.meta.data_end_time = epochAt(trip, 8)[0]; },
  };
  for (const [name, mutate] of Object.entries(broken)) {
    const i = intelligence(trip, wave('ecmwf_wam')); mutate(i);
    const a = check(trip, i);
    assert.ok(!('hazards' in a), name + ': stale or unusable cached numbers create no hazard');
    assert.equal(a.status, 'unverified', name);
    // another model that is fine still names the hour, with the first model's existing issue untouched
    const j = intelligence(trip, (m, e) => at(trip, 9).has(e) ? hit : null); mutate(j);
    const b = check(trip, j);
    assert.deepEqual(b.hazards, [note('9 am', '3', '16')], name);
    assert.equal(b.status, 'unverified', name);
    assert.deepEqual(b.issues, a.issues, name + ': the hazard adds no issue and removes none');
  }
  // an exact-end horizon still counts the hour (later hours raise the existing issue)
  const exact = intelligence(trip, wave('ecmwf_wam')); exact.forecast.models.ecmwf_wam.meta.data_end_time = epochAt(trip, 9)[0];
  const e = check(trip, exact);
  assert.deepEqual(e.hazards, [note('9 am', '3', '16')]); assert.ok(e.issues.includes('ecmwf_wam published horizon does not cover the full window'));
  // unrelated missing rules, advisories and an applicable advisory keep their own wording and add no hazard of their own
  const swell = intelligence(trip, wave('ncep_gfswave016')), plain = check(trip, intelligence(trip));
  const noRules = check(trip, swell, {r: null}), noAdv = check(trip, swell, {adv: null});
  assert.deepEqual(noRules.hazards, [note('9 am', '3', '16')]); assert.equal(noRules.legal, 'unverified'); assert.equal(noRules.status, 'unverified');
  assert.deepEqual(noAdv.hazards, [note('9 am', '3', '16')]); assert.deepEqual(noAdv.issues, ['Marine advisories unavailable']);
  assert.deepEqual(check(trip, swell, {adv: [{}]}).issues, ['Applicable marine advisory']);
  // adding the hazard changes nothing else in the assessment
  const withHazard = check(trip, swell), {hazards, ...rest} = withHazard;
  assert.deepEqual(rest.values, {wind: 4, gust: 6, sea: 3, chop: .5});
  assert.equal(JSON.stringify({...rest, values: plain.values}), JSON.stringify(plain));
  assert.ok(Array.isArray(hazards) && hazards.length === 1);
  // above limits stays above; an old calm assessment stays the same quiet shape
  const rough = intelligence(trip, (m, e) => at(trip, 9).has(e) ? {height: 9, period: 16} : null);
  const above = check(trip, rough); assert.equal(above.status, 'above limits'); assert.deepEqual(above.hazards, [note('9 am', '9', '16')]);
  assert.ok(!('hazards' in plain));
  const early = assessTrip(trip, region, {...swell, region_id: 'x'}, rules, [], now);
  assert.ok(!('hazards' in early) && early.status === 'unverified', 'early unavailable return carries no hazard');
});

test('long_period_decision_legacy', () => {
  const a = check(trip), h = check(trip, intelligence(trip, only('ecmwf_wam', at(trip, 9), {height: 2.5, period: 15})));
  assert.equal(alertDecision(a, {...a, hazards: []}), null, 'absent and empty hazards are equal');
  assert.equal(alertDecision({...a, hazards: []}, a), null);
  assert.equal(alertDecision(a, h), 'update', 'appearance sends below every numeric delta');
  assert.equal(alertDecision(h, a), 'update', 'clearance sends');
  assert.equal(alertDecision(h, {...h, checked_at: '2026-11-01T21:00:00.000Z'}), null, 'time-only change is quiet');
  assert.equal(alertDecision(h, JSON.parse(JSON.stringify(h))), null, 'identical note suppresses the repeat');
  const earlier = check(trip, intelligence(trip, only('ecmwf_wam', at(trip, 8), {height: 2.5, period: 15})));
  assert.equal(alertDecision(h, earlier), 'update', 'earlier hour');
  const stronger = check(trip, intelligence(trip, only('ecmwf_wam', at(trip, 9), {height: 2.6, period: 15})));
  assert.equal(alertDecision(h, stronger), 'update', 'displayed severity');
  // priorities: missed-final, final, initial, retraction stay above the hazard rule
  assert.equal(alertDecision(a, h, {missed: true}), 'missed-final');
  assert.equal(alertDecision(a, h, {final: true}), 'final');
  assert.equal(alertDecision(null, h), 'initial');
  const bad = {...h, status: 'above limits'};
  assert.equal(alertDecision(h, bad), 'retraction', 'a status retraction wins over an unchanged note');
  assert.equal(alertDecision(a, bad), 'retraction');
  assert.equal(alertDecision({...a, status: 'above limits'}, {...h, status: 'above limits'}), 'update');
  // a hazard alone never produces a retraction or an unverified status
  assert.notEqual(alertDecision(a, h), 'retraction'); assert.equal(h.status, 'within limits');
});

test('long_period_message_plain', () => {
  const calm = check(trip), h = check(trip, intelligence(trip, only('ecmwf_wam', at(trip, 9), {height: 3.06, period: 15.2})));
  const plain = alertMessage(trip, region, calm, 'update'), msg = alertMessage(trip, region, h, 'update');
  assert.equal(plain.includes('Hazard note'), false);
  assert.equal(alertMessage(trip, region, {...calm, hazards: []}, 'update'), plain, 'empty hazards leave the message byte-identical');
  const line = 'Hazard note: ' + note('9 am', '3.1', '15');
  const lines = msg.split('\n');
  assert.ok(lines[2].startsWith('Wind ')); assert.equal(lines[3], line, 'the note follows the wind/seas/chop line');
  assert.equal(msg.replace(line + '\n', ''), alertMessage(trip, region, {...h, hazards: undefined}, 'update'), 'removing the hazard line leaves the quiet message');
  assert.ok(msg.includes('Within your numerical preferences; this does not evaluate route, entrance or catch success.'));
  assert.ok(msg.includes('https://example.test/harbor') && msg.includes('Rules: reviewed season.'));
  assert.ok(!/missing|unavailable data|clear to|safe/i.test(line.replace('surge and entrance conditions need a separate check', '')), 'plain wording only');
  // boat line and leg labels keep their place after the note
  const boat = {...trip, boat_sea: 1, boat_name: 'Test boat', ...planned({depart: '05:00'})};
  const bm = alertMessage(boat, region, {...h, legs: {depart: true, return: false}}, 'initial').split('\n');
  assert.equal(bm[3], line); assert.ok(bm[4].startsWith('Boat: Test boat')); assert.ok(bm.at(-1).startsWith('Departure at 05:00: above saved limits'));
  assert.ok(alertMessage(trip, region, {...h, status: 'above limits'}, 'retraction').startsWith('No longer within saved limits'));
  // the hazard survives the 1600-character push truncation even with long names and issue lists
  const long = {...h, issues: Array.from({length: 40}, (_, i) => 'Issue number ' + i + ' ' + 'x'.repeat(40))};
  const longRegion = makeRegion(); longRegion.forecast_points[0].name = 'N'.repeat(300);
  const body = alertMessage(boat, longRegion, long, 'update');
  assert.ok(body.length > 1600); assert.ok(body.slice(0, 1600).includes(line));
});
