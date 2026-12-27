// Saved-trip assessment: long-period swell is a hazard note beside, never inside, the numeric-limits status.
// Pure synthetic fixtures only (no network, no real records).
import test from 'node:test';
import assert from 'node:assert/strict';
import {assessTrip, alertDecision, alertMessage, dateInZone, windowInstants} from '../server/alert-policy.ts';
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

// One hour of one model's series set to `value` (null: the model has no reading for it).
function set(i, models, keys, hour, value, t = trip) {
  for (const m of [models].flat()) for (const k of [keys].flat()) { const h = i.forecast.models[m].data[0].hourly; h[k][h.time.indexOf(epochAt(t, hour)[0])] = value; }
  return i;
}
const WIND = ['gfs_global', 'ecmwf_ifs025'], ATMOS = ['wind_speed_10m', 'wind_gusts_10m'];
const say = (a, kind = 'initial', t = trip) => alertMessage(t, region, a, kind);

test('a trip that lacks a limit is never within limits, however calm it is, and still above one that it has', () => {
  assert.equal(check(trip).status, 'within limits');
  for (const blank of [{wind_limit: null}, {gust_limit: null}, {sea_limit: null}, {wind_limit: null, gust_limit: null, sea_limit: null}, {sea_limit: undefined}]) {
    const t = {...trip, ...blank}, storm = intelligence(); for (const model of WIND) set(storm, model, ATMOS, 9, 40); for (const model of WAVE) set(storm, model, 'wave_height', 9, 20);
    for (const feed of [intelligence(), storm]) assert.notEqual(check(t, feed).status, 'within limits', JSON.stringify(blank));
    assert.deepEqual([check(t).status, check(t).issues], ['unverified', ['A limit of this trip is missing']]); assert.doesNotMatch(say(check(t), 'initial', t), /within limits/);
  }
  const windy = intelligence(); for (const model of WIND) set(windy, model, ATMOS, 9, 40); assert.equal(check({...trip, sea_limit: null}, windy).status, 'above limits');
});

test('a trip that a newer version saved is never within limits here: its chop limit and its night are not read', () => {
  for (const newer of [{travel_mode: 'boat', chop_limit: 1}, {travel_mode: 'boat', chop_limit: null}, {travel_mode: 'kayak'}, {travel_mode: 'boat', start_hour: 20, end_hour: 6}]) {
    const t = {...trip, ...newer}, a = check(t); assert.equal(a.status, 'unverified', JSON.stringify(newer)); assert.ok(a.issues.includes('This trip was saved in a newer version and can only be checked in part'));
    assert.doesNotMatch(say(a, 'initial', t), /within limits/);
  }
  const windy = intelligence(); for (const model of WIND) set(windy, model, ATMOS, 9, 40); assert.equal(check({...trip, travel_mode: 'boat'}, windy).status, 'above limits');
  for (const today of [trip, {...trip, travel_mode: null}]) assert.equal(check(today).status, 'within limits', 'trips of today stay as they are');
});

test('one_model_fills_the_gap_of_the_other', () => {
  assert.deepEqual([check(trip).status, 'notes' in check(trip)], ['within limits', false], 'ECMWF never has a visibility');
  for (const [model, other] of [WIND, [...WIND].reverse()]) {
    const i = set(intelligence(), model, ATMOS, 9, null);
    assert.deepEqual([check(trip, i).status, check(trip, i).issues], ['within limits', []], model + ' lacks 9 am');
    assert.equal(check(trip, set(i, other, 'wind_speed_10m', 9, 16)).status, 'above limits', other + ' alone is over at 9 am');
  }
  for (const [model, other] of [WAVE, [...WAVE].reverse()]) {
    const i = set(intelligence(), model, 'wave_height', 9, null);
    assert.equal(check(trip, i).status, 'within limits', model + ' lacks 9 am');
    assert.equal(check(trip, set(i, other, 'wave_height', 9, 6.1)).status, 'above limits', other + ' alone is over at 9 am');
  }
  assert.equal(check(trip, set(intelligence(), 'ecmwf_ifs025', 'wind_speed_10m', 9, 9)).values.wind, 9, 'the higher of the two');
  for (const model of ALL) {
    const old = intelligence(); old.forecast.models[model].meta.last_run_initialisation_time = now / 1000 - 37 * 3600;
    if (model in {gfs_global: 1, ecmwf_ifs025: 1}) set(old, model, 'wind_speed_10m', 9, 40); else set(old, model, 'wave_height', 9, 40);
    assert.equal(check(trip, old).status, 'within limits', model + ': an old run is not read, the other model answers');
  }
});

test('an_hour_neither_model_has_is_never_calm', () => {
  for (const [models, keys, kind] of [[WIND, 'wind_speed_10m', 'wind'], [WIND, 'wind_gusts_10m', 'gust'], [WAVE, 'wave_height', 'sea']]) {
    const i = set(intelligence(), models, keys, 9, null), a = check(trip, i);
    assert.deepEqual([a.status, a.issues, a.unchecked], ['unverified', [`No ${kind} forecast from either model for part of the trip`], '9 am'], kind);
    assert.ok(say(a).includes('\nCould not check 9 am. Window '), kind);
    // another hour is over a limit: above, and the hour nobody could read is named
    const over = check(trip, set(i, 'gfs_global', 'wind_speed_10m', 7, 16));
    assert.deepEqual([over.status, over.unchecked], ['above limits', '9 am'], kind);
    assert.ok(say(over).includes('\nabove limits. Not checked: 9 am. Window '), kind);
  }
  const wide = intelligence(); for (const h of [7, 8, 11]) set(wide, WAVE, 'wave_height', h, null);
  assert.equal(check(trip, wide).unchecked, '7 am to 8 am, 11 am');
  assert.equal(check(trip, set(intelligence(), WAVE, 'wave_height', 9, -3)).status, 'unverified', 'a negative height is no reading');
  const stale = intelligence(); stale.completed_at = new Date(now - 3 * 3600000 - 1000).toISOString(); set(stale, 'gfs_global', 'wind_speed_10m', 9, 40);
  const a = check(trip, stale);
  assert.deepEqual([a.status, a.unchecked, a.values.wind, a.issues], ['unverified', '7 am to 11 am', null, ['Forecast feed time is missing, stale or invalid']]);
});

test('a_posted_advisory_or_fog_still_keeps_the_answer_from_being_within', () => {
  const calm = check(trip, intelligence(), {adv: [{}]});
  assert.deepEqual([calm.status, calm.issues], ['unverified', ['Applicable marine advisory']]);
  assert.ok(say(calm).includes("\nWe can't call this trip within your limits. Window ") && !say(calm).includes('Could not check'));
  assert.ok(!say(calm).includes('Within your'));
  const rough = check(trip, set(intelligence(), 'gfs_global', 'wind_speed_10m', 9, 16), {adv: [{}]});
  assert.equal(rough.status, 'above limits');
  assert.ok(say(rough).includes('Applicable marine advisory; Above your numerical preferences; '));
  assert.deepEqual(check(trip, set(intelligence(), 'gfs_global', 'visibility', 9, 1500)).issues, ['Fog or thunderstorm signal']);
  for (const model of WIND) assert.deepEqual(check(trip, set(intelligence(), model, 'weather_code', 9, 95)).issues, ['Fog or thunderstorm signal'], model);
});

test('what_was_not_looked_at_is_said_and_changes_nothing_else', () => {
  const fog = check(trip, set(intelligence(), 'gfs_global', 'visibility', 9, null)), {notes, ...rest} = fog;
  assert.deepEqual(notes, ['Fog not checked']); assert.deepEqual(rest, check(trip));
  assert.ok(say(fog).includes('\nFog not checked.\n'));
  assert.deepEqual(check(trip, set(intelligence(), WIND, 'weather_code', 9, null)).notes, ['Thunderstorms not checked']);
  assert.ok(!('notes' in check(trip, set(intelligence(), 'gfs_global', 'weather_code', 9, null))));
});

test('a_gap_that_opens_or_moves_is_news_and_a_note_that_goes_away_is_not', () => {
  const gap = (hours, i = intelligence()) => { for (const h of hours) set(i, WIND, 'wind_speed_10m', h, null); return check(trip, i); };
  // The same reason, the same highest values: only the hours nobody could read are others.
  const nine = gap([9]), more = gap([8, 9]), other = gap([10]);
  assert.deepEqual([nine.issues, nine.values], [more.issues, more.values]);
  assert.deepEqual([alertDecision(nine, more), alertDecision(nine, other), alertDecision(nine, gap([9]))], ['update', 'update', null]);
  // Also when the answer is "above" both times.
  const over = hours => gap(hours, set(intelligence(), 'gfs_global', 'wind_speed_10m', 7, 16));
  assert.deepEqual([over([]).status, over([9]).status], ['above limits', 'above limits']);
  assert.deepEqual([alertDecision(over([]), over([9])), alertDecision(over([9]), over([8, 9])), alertDecision(over([9]), over([]))], ['update', 'update', 'update'], 'when every hour can be read again its reason goes, and that was news before');
  // What was not looked at, beside an answer that stays the same.
  for (const [models, key] of [['gfs_global', 'visibility'], [WIND, 'weather_code'], [WAVE, 'wave_period']]) {
    const open = check(trip, set(intelligence(), models, key, 9, null));
    assert.equal(open.notes.length, 1, key); assert.equal(open.status, 'within limits');
    assert.deepEqual([alertDecision(check(trip), open), alertDecision(open, open), alertDecision(open, check(trip))], ['update', null, null], key);
  }
  // Chop: from every hour to fewer or none is a gap that opens, on a trip with a chop limit.
  const chopless = (hours, t) => { const i = intelligence(); for (const h of hours) set(i, 'ncep_gfswave016', 'wind_wave_height', h, null); return check(t, i); };
  const boat = {...trip, boat_sea: 1}, [every, some, fewer, none] = [[], [9], [9, 10], [7, 8, 9, 10, 11, 12, 13]].map(hours => chopless(hours, boat));
  assert.deepEqual([every.values.chop === null, some.notes, none.values.chop], [false, ['Chop not reported for every hour'], null]);
  assert.deepEqual([every.status, some.status, some.values.chop], ['within limits', 'within limits', every.values.chop]);
  assert.deepEqual([alertDecision(every, some), alertDecision(every, none)], ['update', 'update']);
  assert.deepEqual([[some, some], [some, fewer], [some, none], [none, some], [some, every], [none, every]].map(([a, b]) => alertDecision(a, b)), Array(6).fill(null), 'the wave model names chop for more or fewer hours from run to run');
  assert.equal(alertDecision(chopless([], trip), chopless([9], trip)), null, 'without a chop limit it says nothing about the answer');
});

test('fishing_rules_never_change_the_conditions_answer', () => {
  const species = {rockfish: {source_ids: ['a'], windows: [{start: '2026-01-01', end: '2027-12-31'}]}}, base = {...rules, species, sources: {a: {approved_content_sha256: 'x'}}};
  const page = {status: 'unchanged', source_status: 'ok', content_sha256: 'x', data_retrieved_at: new Date(now).toISOString()};
  const good = {...base, checks: {a: page}};
  assert.ok(!('rules' in check(trip, intelligence(), {r: good})));
  const cases = {
    changed: [{...base, checks: {a: {...page, status: 'changed'}}}, 'unverified', 'Rules changed or need a fresh source check', 'Season NOT CONFIRMED: '],
    closed: [{...good, species: {rockfish: {source_ids: [], windows: []}}}, 'closed', 'Outside the reviewed species season', 'Season closed: '],
    expired: [{...good, valid_through: '2026-10-31'}, 'unverified', 'Trip-date rules unavailable', 'Season NOT CONFIRMED: '],
    restricted: [{...good, species: {rockfish: {source_ids: [], windows: [{start: '2026-01-01', end: '2027-12-31', restriction: 'Hoop nets only.'}]}}}, 'restricted', 'Hoop nets only.', 'Season restricted: '],
    missing: [null, 'unverified', 'Trip-date rules unavailable', 'Season NOT CONFIRMED: '],
  };
  for (const [name, [r, legal, note, lead]] of Object.entries(cases)) {
    for (const i of [intelligence(), set(intelligence(), 'gfs_global', 'wind_speed_10m', 9, 16)]) {
      const a = check(trip, i, {r}), plain = check(trip, i, {r: good});
      assert.deepEqual([a.status, a.issues, a.values], [plain.status, plain.issues, plain.values], name);
      assert.deepEqual([a.legal, a.rules], [legal, [note]], name);
      const lines = say(a).split('\n');
      assert.equal(lines[1], lead + note.replace('only.', 'only') + '.', name + ': its own line, before the conditions');
      assert.ok(lines[2].startsWith(a.status + '. Window '), name);
      assert.equal(alertDecision(plain, a), 'update', name + ' is news'); assert.equal(alertDecision(a, a), null);
    }
  }
});

test('chop_is_judged_only_against_the_limit_of_a_saved_boat', () => {
  const boat = {...trip, boat_sea: 1, boat_name: 'Test boat'}, rough = set(intelligence(), 'ncep_gfswave016', 'wind_wave_height', 9, 1.5);
  assert.deepEqual([check(trip, rough).status, check(trip, rough).values.chop, 'chop_limit' in check(trip, rough)], ['within limits', 1.5, false], 'no limit: shown, not judged');
  assert.deepEqual([check(boat, rough).status, check(boat, rough).chop_limit], ['above limits', 1]);
  assert.equal(check({...boat, boat_sea: 1.6}, rough).status, 'within limits');
  const some = check(boat, set(intelligence(), 'ncep_gfswave016', 'wind_wave_height', 9, null)), none = intelligence();
  assert.deepEqual([some.status, some.values.chop, some.notes], ['within limits', .5, ['Chop not reported for every hour']]);
  none.forecast.models.ncep_gfswave016.data[0].hourly.wind_wave_height.fill(null);
  for (const t of [trip, boat]) { assert.equal(check(t, none).status, 'within limits'); assert.ok(say(check(t, none), 'initial', t).includes('; chop not reported.')); }
  assert.deepEqual([alertDecision(check(boat), check(boat, none)), alertDecision(check(boat, none), check(boat))], ['update', null], 'chop that was there for every hour and goes is news, chop that comes is not');
  assert.deepEqual([alertDecision(check(trip), check(trip, none)), alertDecision(check(trip, none), check(trip))], [null, null], 'and neither is without a chop limit');
});

test('a_gust_is_never_less_than_the_wind', () => {
  const a = check({...trip, gust_limit: 15}, set(set(intelligence(), WIND, 'wind_speed_10m', 9, 14), WIND, 'wind_gusts_10m', 9, 11));
  assert.deepEqual([a.status, a.values.wind, a.values.gust], ['within limits', 14, 14]);
});

test('the_message_says_what_the_answer_says', () => {
  const calm = check(trip), over = check(trip, set(intelligence(), 'gfs_global', 'wind_speed_10m', 9, 16)), open = check(trip, set(intelligence(), WIND, ATMOS, 9, null));
  assert.deepEqual([alertDecision(calm, over), alertDecision(calm, open)], ['retraction', 'retraction']);
  assert.ok(say(over, 'retraction').startsWith('No longer within saved limits · ') && say(over).includes('Above your numerical preferences; ') && !say(over).includes('Within your'));
  assert.ok(say(open, 'retraction').startsWith('Can no longer be confirmed · ') && !/Within your|Above your|No longer within/.test(say(open, 'retraction')));
  // the longest period stands beside the seas and is not called the period of the highest sea
  const long = check(trip, intelligence(trip, (m, e) => m !== 'ecmwf_wam' ? null : at(trip, 8).has(e) ? {height: 5, period: 9} : at(trip, 9).has(e) ? {height: 1, period: 18} : null));
  assert.equal(long.status, 'within limits');
  assert.ok(say(long).includes('; seas 5.0 ft, longest period 18 s; ') && say(long).includes('\nLong swell: watch shallow reef.\n'));
  assert.ok(!say(calm).includes('longest period') && !say(calm).includes('Long swell'));
});

test('one check of a trip makes no new time formatters once its time zone is known', () => {
  const Real = Intl.DateTimeFormat;
  let made = 0;
  const count = zone => { made = 0; const reg = makeRegion(zone); check(trip, intelligence(trip, () => null, {reg}), {reg}); return made; };
  Intl.DateTimeFormat = new Proxy(Real, {construct(target, args) { made++; return Reflect.construct(target, args); }});
  try {
    count('America/Los_Angeles');
    assert.deepEqual([count('America/Los_Angeles'), count('Pacific/Honolulu'), count('Pacific/Honolulu'), count('America/Los_Angeles')], [0, 2, 0, 0], 'two for each new zone, a day and an hour');
  } finally { Intl.DateTimeFormat = Real; }
  // Kept by zone: the same moment stays another day and hour elsewhere.
  assert.deepEqual([dateInZone(Date.parse('2026-11-02T08:30Z'), 'America/Los_Angeles'), dateInZone(Date.parse('2026-11-02T08:30Z'), 'Pacific/Honolulu')], ['2026-11-02', '2026-11-01']);
  assert.equal(windowInstants(trip.date, 'Pacific/Honolulu', 7, 7)[0] - windowInstants(trip.date, 'America/Los_Angeles', 7, 7)[0], 2 * 3600);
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
  // invalid samples fabricate no hit; the other wave model answers for the hour
  for (const bad of [{period: -16, height: 3}, {period: 0, height: 3}, {period: NaN, height: 3}, {period: 16, height: NaN}, {period: 16, height: -3}]) {
    const a = check(trip, intelligence(trip, only('ecmwf_wam', at(trip, 9), bad)));
    assert.ok(!('hazards' in a), JSON.stringify(bad));
  }
  const bare = intelligence(trip, only('ecmwf_wam', at(trip, 9), {height: 3, period: 16}));
  bare.forecast.models.ecmwf_wam.data[0].hourly_units.wave_height = 'm';
  const wrongUnit = check(trip, bare);
  assert.ok(!('hazards' in wrongUnit)); assert.equal(wrongUnit.status, 'within limits'); assert.equal(wrongUnit.values.sea, 2, 'NOAA alone');
  const badPeriod = check(trip, intelligence(trip, only('ecmwf_wam', at(trip, 9), {height: 3, period: -16})));
  assert.equal(badPeriod.status, 'within limits'); assert.ok(!('notes' in badPeriod), 'NOAA has the period');
  assert.deepEqual(check(trip, intelligence(trip, (m, e) => at(trip, 9).has(e) ? {period: 0} : null)).notes, ['Swell period not reported'], 'neither has one');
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
    assert.equal(a.status, 'within limits', name + ': the other wave model answers');
    // another model that is fine still names the hour
    const j = intelligence(trip, (m, e) => at(trip, 9).has(e) ? hit : null); mutate(j);
    const b = check(trip, j);
    assert.deepEqual(b.hazards, [note('9 am', '3', '16')], name);
    assert.equal(b.status, 'within limits', name);
    assert.deepEqual(b.issues, [], name + ': the hazard adds no issue');
  }
  // an exact-end horizon still counts the hour
  const exact = intelligence(trip, wave('ecmwf_wam')); exact.forecast.models.ecmwf_wam.meta.data_end_time = epochAt(trip, 9)[0];
  const e = check(trip, exact);
  assert.deepEqual(e.hazards, [note('9 am', '3', '16')]); assert.equal(e.status, 'within limits', 'NOAA covers the later hours');
  // unrelated missing rules, advisories and an applicable advisory keep their own wording and add no hazard of their own
  const swell = intelligence(trip, wave('ncep_gfswave016')), plain = check(trip, intelligence(trip));
  const noRules = check(trip, swell, {r: null}), noAdv = check(trip, swell, {adv: null});
  assert.deepEqual(noRules.hazards, [note('9 am', '3', '16')]); assert.equal(noRules.legal, 'unverified'); assert.deepEqual([noRules.status, noRules.rules], ['within limits', ['Trip-date rules unavailable']]);
  assert.deepEqual(noAdv.hazards, [note('9 am', '3', '16')]); assert.deepEqual(noAdv.issues, ['Marine advisories unavailable']);
  assert.deepEqual(check(trip, swell, {adv: [{}]}).issues, ['Applicable marine advisory']);
  // adding the hazard changes nothing else in the assessment
  const withHazard = check(trip, swell), {hazards, notes, swell_period, ...rest} = withHazard;
  assert.deepEqual([notes, swell_period], [['Long swell: watch shallow reef'], 16]);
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
