// The hour rule: which hour a trip nears or passes its limits, what may not be said, and what counts as worse. Made-up trips only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as policy from '../server/alert-policy.ts';
import {RESULTS, tripCall, gotWorse, changed} from '../server/trip-call.ts';
import {CASES, DAY, EBB, FLOOD, NOW, WAVE, WIND, assess, feed, region, rules, trip} from './fixtures/hour-rule/trips.mjs';

const LAUNCH = policy.windowInstants(DAY, region.timezone, 6, 6)[0], at = h => LAUNCH + (h - 6) * 3600; // `at(9)`: 9 am
const LIMITS = {wind: 12, gust: 18, sea: 6, chop: null}, CLEAR = {nws: false, coastGuard: false, entrance: false, unchecked: false, numbersOnly: false};
const names = {hour: t => 6 + (t - LAUNCH) / 3600 + 'h', hours: ts => ts.map(names.hour).join(', ')};
const NEAR = {wind: 10}, OVER = {wind: 13}, GAP = {sea: null};
/** 6 am to 1 pm, calm but for `set`: {hour: readings}. */
const call = (set = {}, {limits = LIMITS, conditions = {}, launch = LAUNCH} = {}) => tripCall({launch, limits, conditions: {...CLEAR, ...conditions},
  hours: [6, 7, 8, 9, 10, 11, 12, 13].map(h => ({t: at(h), wind: 4, gust: 6, sea: 2, chop: null, ...set[h]}))}, names);
const CANNOT = "We can't call this trip within your limits";

// near hour, passing hour: [readings, result, near, passing, what it says]
const TABLE = {
  'none, none': [{}, 'within', null, null, 'WITHIN your limits all trip'],
  '4 h or more, none': [{10: NEAR}, 'within-until', 10, null, 'WITHIN your limits until about 10h'],
  '4 h or more, later': [{10: NEAR, 12: OVER}, 'within-until', 10, 12, 'WITHIN your limits until about 10h, ABOVE from about 12h'],
  '4 h or more, same hour': [{11: OVER}, 'within-until', 11, 11, 'WITHIN your limits until about 11h, then ABOVE'],
  'under 4 h, none': [{7: NEAR}, 'close', 7, null, 'CLOSE to your limits from about 7h'],
  'under 4 h, later': [{7: NEAR, 11: OVER}, 'close-then-above', 7, 11, 'CLOSE to your limits from about 7h, ABOVE from about 11h'],
  'under 4 h, same hour': [{9: OVER}, 'above', 9, 9, 'ABOVE your limits from about 9h'],
};
const hourOf = h => h === null ? null : at(h);

test('every row of the table', () => {
  for (const [row, [set, result, near, passing, words]] of Object.entries(TABLE)) {
    const c = call(set);
    assert.deepEqual([c.result, c.near, c.passing, c.say, c.blocks, c.unchecked], [result, hourOf(near), hourOf(passing), [words], [], []], row);
  }
  assert.deepEqual(Object.values(TABLE).map(r => r[1]).filter((r, i, all) => all.indexOf(r) === i), RESULTS, 'the table holds every result, best to worst');
});

test('four hours after launch is late enough, a minute less is not', () => {
  for (const [set, late, early] of [[{10: NEAR}, 'within-until', 'close'], [{10: NEAR, 11: OVER}, 'within-until', 'close-then-above'], [{10: OVER}, 'within-until', 'above']])
    assert.deepEqual([call(set).result, call(set, {launch: LAUNCH + 60}).result], [late, early]);
  assert.equal(call({9: NEAR}).result, 'close', 'three hours');
});

test('wind and gusts come near 3 knots under the limit, seas and chop only over it', () => {
  const limits = {...LIMITS, chop: 1};
  for (const [key, limit, margin] of [['wind', 12, 3], ['gust', 18, 3], ['sea', 6, 0], ['chop', 1, 0]]) {
    const hours = value => { const c = call({8: {[key]: value}}, {limits}); return [c.near, c.passing]; };
    assert.deepEqual(hours(limit - margin), [null, null], key + ' at the edge');
    assert.deepEqual(hours(limit - margin + .1), [at(8), margin ? null : at(8)], key + ' just past the edge');
    assert.deepEqual(hours(limit), [margin ? at(8) : null, null], key + ' at the limit');
    assert.deepEqual(hours(limit + .1), [at(8), at(8)], key + ' over the limit');
  }
  // the two hours can come from two different numbers
  const c = call({7: {gust: 16}, 9: {sea: 6.5}}); assert.deepEqual([c.result, c.near, c.passing], ['close-then-above', at(7), at(9)]);
});

test('each condition alone takes "within" and "close" away, and the passing hour is never named alone', () => {
  const blocks = {nws: 'nws', coastGuard: 'coast-guard', entrance: 'entrance', unchecked: 'unchecked', numbersOnly: 'numbers-only'};
  for (const [flag, block] of Object.entries(blocks)) for (const [row, [set, result, near, passing]] of Object.entries(TABLE)) {
    const c = call(set, {conditions: {[flag]: true}}), name = flag + ': ' + row;
    assert.deepEqual(c.blocks, [block], name);
    assert.ok(![...RESULTS].filter(r => r !== 'above').includes(c.result), name);
    assert.ok(!c.say.some(line => /WITHIN|CLOSE/.test(line)), name);
    if (flag === 'numbersOnly') { assert.deepEqual([c.result, c.near, c.passing, c.say], [null, null, null, ["We aren't checking your limits"]], name); continue; }
    assert.deepEqual([c.near, c.passing], [hourOf(near), hourOf(passing)], name + ': the hours stay, for comparing');
    if (result === 'above') { assert.deepEqual([c.result, c.say[0]], ['above', 'ABOVE your limits from about 9h'], name); continue; }
    const hour = passing === null ? [] : [`Forecast nears or passes your limits from about ${near}h`];
    if (flag === 'unchecked') assert.deepEqual([c.result, c.say], passing === null ? [null, ['Could not check this trip', CANNOT]] : ['above', ['ABOVE your limits', 'Could not check all of this trip', CANNOT, ...hour]], name);
    else assert.deepEqual([c.result, c.say], [null, [CANNOT, ...hour]], name);
  }
  assert.deepEqual(call({}, {conditions: {nws: true, coastGuard: true, entrance: true, unchecked: true}}).blocks, ['nws', 'coast-guard', 'entrance', 'unchecked']);
});

test('a blank limit is not judged, and with no wind, gust or sea limit there is no result', () => {
  for (const [key, high] of [['wind', 40], ['gust', 40], ['sea', 20], ['chop', 9]]) {
    const limits = {...LIMITS, chop: 1, [key]: null};
    assert.equal(call({8: {[key]: high}}, {limits}).result, 'within', key);
    assert.deepEqual([call({8: {[key]: null}}, {limits}).result, call({8: {[key]: null}}, {limits}).unchecked], ['within', []], key + ': nor is its missing number');
  }
  const none = {wind: null, gust: null, sea: null, chop: null};
  for (const limits of [none, {...none, chop: 1}]) {
    const c = call({8: {wind: 40, chop: 9}}, {limits}); assert.deepEqual([c.result, c.near, c.passing, c.blocks], [null, null, null, ['numbers-only']]);
  }
  assert.deepEqual(call({8: GAP}, {limits: none}).say, ['Could not check 8h', "We aren't checking your limits"], 'the numbers are what this trip gets');
  assert.deepEqual([call({8: {chop: null}}, {limits: {...LIMITS, chop: 1}}).result], ['within'], 'chop the wave model leaves out is not an unchecked hour');
});

test('an hour nobody has is never calm', () => {
  for (const [where, gap] of [['before', 7], ['at', 8], ['after', 11]]) {
    const near = {8: {...NEAR, ...gap === 8 ? GAP : {}}, ...gap === 8 ? {} : {[gap]: GAP}};
    const c = call(near); // near at 8 am, nothing over a limit
    assert.deepEqual([c.result, c.near, c.passing, c.unchecked, c.blocks, c.say], [null, at(8), null, [at(gap)], ['unchecked'], [`Could not check ${gap}h`, CANNOT]], where);
    const over = call({...near, 12: OVER});
    assert.deepEqual([over.result, over.near, over.passing, over.unchecked, over.say], ['above', at(8), at(12), [at(gap)], ['ABOVE your limits', `Not checked: ${gap}h`, CANNOT, 'Forecast nears or passes your limits from about 8h']], where + ', another hour over');
    const late = call({[gap]: GAP, 12: OVER}); // the same for a trip that would have been within until noon
    assert.deepEqual([late.result, late.say.at(-1)], ['above', 'Forecast nears or passes your limits from about 12h'], where + ', over late');
  }
  assert.deepEqual(call({7: GAP}).result, null); assert.deepEqual(call({7: GAP}).say, ['Could not check 7h', CANNOT]);
  assert.deepEqual(call({6: GAP, 7: OVER}).say, ['ABOVE your limits from about 7h', 'Not checked: 6h']);
  assert.deepEqual([call({7: {wind: 13, sea: null}}).result, call({7: {wind: 13, sea: null}}).passing], ['above', at(7)], 'a number over its limit counts, whatever else its hour lacks');
  for (const bad of [undefined, NaN, Infinity]) assert.deepEqual(call({7: {wind: bad}}).unchecked, [at(7)], String(bad));
  const empty = tripCall({launch: LAUNCH, hours: [], limits: LIMITS, conditions: CLEAR}, names);
  assert.deepEqual([empty.result, empty.blocks, empty.say], [null, ['unchecked'], ['Could not check this trip', CANNOT]]);
});

test('the four hours are real hours on the days the clocks change', () => {
  const on = (day, start, nearHour) => {
    const nowMs = Date.parse(day + 'T12:00Z') - 86400000, t = {...trip, date: day, start_hour: start, end_hour: 9};
    return policy.assessTrip(t, region, feed([[WIND, 'wind_speed_10m', nearHour, 10]], {day, nowMs}), rules, [], nowMs, FLOOD).call.result;
  };
  // March 14, 2027: no 2 am. 5 am is three hours after 1 am, 6 am is four.
  assert.deepEqual([on('2027-03-14', 1, 5), on('2027-03-14', 1, 6)], ['close', 'within-until']);
  // November 1, 2026: 1 am comes twice. 2 am is three hours after midnight, 3 am is four.
  assert.deepEqual([on('2026-11-01', 0, 2), on('2026-11-01', 0, 3)], ['close', 'within-until']);
});

test('a result is worse further down the order, and changed either way', () => {
  const as = result => ({...call({8: NEAR, 11: OVER}), result}); // the same hours, so only the order decides
  for (let i = 1; i < RESULTS.length; i++) {
    const [better, worse] = [as(RESULTS[i - 1]), as(RESULTS[i])], name = RESULTS[i - 1] + ' and ' + RESULTS[i];
    assert.deepEqual([gotWorse(better, worse), gotWorse(worse, better), changed(better, worse), changed(worse, better)], [true, false, true, true], name);
  }
  for (const result of RESULTS) assert.deepEqual([gotWorse(as(result), as(result)), changed(as(result), as(result))], [false, false], result);
});

test('an hour that comes an hour or more earlier is worse, a passing hour gained is worse', () => {
  const base = call({10: NEAR, 12: OVER});
  for (const key of ['near', 'passing']) for (const [seconds, worse] of [[59 * 60, false], [3600, true], [2 * 3600, true], [-3600, false], [-2 * 3600, false]]) {
    const moved = {...base, [key]: base[key] - seconds};
    assert.deepEqual([gotWorse(base, moved), changed(base, moved)], [worse, worse], `${key} ${seconds / 60} minutes earlier`);
  }
  const gained = [call({10: NEAR}), base]; assert.equal(gained[0].result, gained[1].result);
  assert.deepEqual([gotWorse(...gained), changed(...gained)], [true, true]);
  assert.deepEqual([gotWorse(...gained.toReversed()), changed(...gained.toReversed())], [false, false], 'losing it is no news by itself');
});

test('a result that is now blocked is worse, and one that can be called again is a change', () => {
  for (const flag of ['nws', 'coastGuard', 'entrance', 'unchecked', 'numbersOnly']) for (const set of [{}, {7: NEAR}]) {
    const free = call(set), blocked = call(set, {conditions: {[flag]: true}});
    assert.deepEqual([gotWorse(free, blocked), changed(free, blocked), changed(blocked, free), gotWorse(blocked, blocked), changed(blocked, blocked)], [true, true, true, false, false], flag);
  }
  const blocked = set => call(set, {conditions: {nws: true}});
  assert.equal(gotWorse(blocked({}), blocked({8: OVER})), true, 'worse news behind a block still counts');
  assert.equal(gotWorse(blocked({11: NEAR}), blocked({10: NEAR})), true);
  assert.equal(gotWorse(call({7: GAP}), call({9: OVER})), true, 'could not check, then above');
  assert.deepEqual([gotWorse(call({10: NEAR, 12: OVER}), call({7: GAP, 10: NEAR, 12: OVER}))], [true], 'an unchecked hour turns "within until" into above');
});

test('a saved-trip check keeps every older field and text byte for byte, and adds the call and the entrance', () => {
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/hour-rule/assessments.json', import.meta.url)));
  assert.deepEqual(Object.keys(recorded), Object.keys(CASES));
  const results = {};
  for (const [name, input] of Object.entries(CASES)) {
    const assessment = assess(policy, input), {call: hourCall, entrance, ...old} = assessment;
    assert.equal(JSON.stringify(old), recorded[name].assessment, name);
    // What holds the trip is said before the old text, and the old text stays.
    const text = policy.alertMessage(input[0], region, assessment, 'initial').split('\n'), held = text.filter(line => /^(NWS:|entrance:)/i.test(line));
    assert.equal(text.filter(line => !held.includes(line)).join('\n'), recorded[name].message, name);
    assert.deepEqual(held, text.slice(1, 1 + held.length)); assert.equal(held.length, hourCall.blocks.filter(b => b === 'coast-guard' || b === 'entrance').length, name);
    assert.equal(policy.alertDecision(JSON.parse(recorded[name].assessment), assessment), null, name + ': no message goes out because of the new fields');
    assert.deepEqual(JSON.parse(JSON.stringify(hourCall)), hourCall, name + ': survives being stored');
    results[name] = hourCall.result ?? hourCall.blocks.join();
  }
  assert.deepEqual(results, {calm: 'within', near: 'within-until', over: 'above', 'an hour neither model has': 'unchecked', 'an hour neither model has, another over': 'above', 'an advisory': 'nws', 'advisories not read': 'unchecked',
    'an old feed': 'unchecked', 'another region': 'unchecked', 'other forecast points': 'unchecked', fog: 'within', 'over on the way out': 'above', 'chop over the limit of a boat': 'within-until', 'long swell': 'within',
    'a rough entrance': 'coast-guard,entrance', 'a closed season': 'within'});
  assert.deepEqual(assess(policy, CASES['an hour neither model has, another over']).call.say, ['ABOVE your limits from about 9 am', 'Not checked: 8 am']);
});

test('the entrance counts for trips from Morro Bay only', () => {
  const rough = feed([[WAVE[0], 'wave_height', 'all', 7]]);
  const report = {at: NOW, status: 'Restricted', restrictions: 'Recreational:ALL'}, none = {report: {at: NOW, status: 'No Restrictions', restrictions: null}, restriction: null, missing: false, readAt: NOW}, all = {...none, report, restriction: report};
  const from = (t, barReport, intelligence = rough, daily = EBB) => assess(policy, [{...trip, sea_limit: 10, ...t}, intelligence, [], rules, daily], barReport).call.blocks;
  for (const t of [{point: 'central'}, {point: 'avila', launch_point: 'morro-bay-public-launch'}, {point: 'central', launch_point: 'a-new-ramp'}]) {
    assert.deepEqual(from(t, none), ['entrance'], JSON.stringify(t));
    assert.deepEqual([from(t, none, feed(), FLOOD), from(t, all, feed(), FLOOD), from(t, undefined, feed(), FLOOD)], [[], ['coast-guard'], ['coast-guard']], 'a report never read holds the trip');
  }
  for (const t of [{point: 'avila'}, {point: 'central', launch_point: 'port-san-luis-launch'}, {point: 'south', launch_point: 'olde-port-beach'}])
    assert.deepEqual([from(t, null), from(t, all)], [[], []], JSON.stringify(t));
});

test('the four hours run from the minute the plan says', () => {
  const planned = depart => ({...trip, plan: JSON.stringify({window: {depart}})}), near = feed([[WIND, 'wind_speed_10m', 9, 10]]);
  const result = t => policy.assessTrip(t, region, near, rules, [], NOW, FLOOD).call.result;
  assert.deepEqual([result(planned('05:00')), result(planned('05:30')), result(trip)], ['within-until', 'close', 'close']);
});
