// Which trip message goes when, and by which way: the hours, the caps, a failed text, a missed message, the clock changes, and one made-up trip from start to end.
// Made-up trips and people. The states come from the fixtures of the message texts; launch and end from the real tripSpan.
import test from 'node:test';
import assert from 'node:assert/strict';
import {AGAIN_MS, CHANNELS, WATCH_MS, tripSchedule} from '../server/trip-schedule.ts';
import {region} from './fixtures/hour-rule/trips.mjs';
import {DAY, ZONE, bar, pacific, state} from './fixtures/trip-message/states.mjs';
Object.assign(globalThis, {REGIONS: {'morro-bay': region}, DEPLOYMENT: {}}); // trips.ts reads them
const {WATCH_MS: TIMER_WATCH_MS, tripSpan} = await import('../server/trips.ts');

const MINUTE = 60000, HOUR = 60 * MINUTE, FRI = '2027-04-02', THU = '2027-04-01', SAVED = pacific('2027-03-20', 12);
const PROMISES = {'renewal 30 days later': 'Your end date moves 30 days later.', 'free trip given again': 'Your free trip is yours again.'};
const ALL = ['push', 'email', 'text'], QUIET = ['push', 'email'];
const ANN = {channels: ALL, morningHour: 6, anyHour: true, plan: 'paying'}, BEN = {...ANN, anyHour: false}, CAL = {...ANN, channels: QUIET, anyHour: false};
const SCA = {event: 'Small Craft Advisory', until: null}, GALE = {event: 'Gale Warning', until: null}, ABOVE = {at: {11: {wind: 17}}}, WORST = {at: {9: {wind: 17}}};
const AVILA = {water: 'Off Avila', morroBay: false, start: 8, end: 14};

/** One check at `at`. `set`: what is known, for the fixture. */
function check(at, set = {}, {member = ANN, sent = [], savedAt = SAVED, cancelled = false, id = 'trip-1'} = {}) {
  const ashore = state({...AVILA, ...set, now: at}), span = tripSpan({...ashore.trip, plan: null}, ZONE);
  // On the water only the hours still ahead have readings.
  const out = () => state({...AVILA, ...set, now: at, out: true, at: Object.fromEntries(Object.entries(set.at ?? {}).filter(([h]) => pacific(set.date ?? DAY, Number(h)) > at - HOUR))});
  return {id, savedAt, cancelled, span, state: at >= span.launch ? out() : ashore, sent, member, at, promises: PROMISES};
}
/** What the caller will store of a decision. `answer`: what became of a message on a channel. */
const record = (c, {messages}, answer = () => 'accepted') => messages.map(m => ({trip: c.id, key: m.key, kind: m.kind, at: c.at, segments: m.message.segments, found: c.state,
  channels: Object.fromEntries([...m.channels.map(way => [way, answer(m, way, c.at)]), ...m.textAt === null ? [] : [['text', 'held']]])}));
/** The checks at `times`, each knowing what went before. `known(at)`: the set. Returns every message with its time. */
function follow(times, known, options = {}) {
  const {answer, ...rest} = options, sent = [...rest.sent ?? []], got = [], missed = [];
  for (const at of times) {
    const c = check(at, known(at), {...rest, sent}), decision = tripSchedule(c);
    for (const m of decision.messages) got.push({at, ...m});
    for (const m of decision.missed) if (!missed.some(old => old.key === m.key)) missed.push(m);
    sent.push(...record(c, decision, answer));
  }
  return {got, missed, sent};
}
const every = (from, to, step = 15 * MINUTE) => Array.from({length: Math.floor((to - from) / step) + 1}, (_, i) => from + i * step);
const clockOf = at => new Intl.DateTimeFormat('en-GB', {timeZone: ZONE, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(at).replace(',', '');
const ways = m => m.channels.join('+') || '-', short = got => got.map(m => `${clockOf(m.at)} ${m.kind} ${ways(m)}`);
/** A row that had arrived. */
const row = (at, kind, set = {}, more = {}) => { const c = check(at, set); return {trip: 'trip-1', key: `trip-1:${SAVED}:${kind}${kind === 'evening' || kind === 'morning' ? '' : ':' + at}`, kind, at, segments: 2, found: c.state, channels: {push: 'accepted', email: 'accepted', text: 'accepted'}, ...more}; };
const EVENING_IN = [row(pacific(FRI, 18), 'evening')], steady = () => ({});

// ---- 1: the windows ---------------------------------------------------------------------------

test('from 72 hours before launch, and not a minute earlier', () => {
  assert.equal(WATCH_MS, TIMER_WATCH_MS, 'the timer and the schedule agree');
  const from = pacific('2027-03-31', 8);
  assert.deepEqual(tripSchedule(check(from - MINUTE)), {messages: [], missed: []});
  assert.deepEqual(short(tripSchedule(check(from)).messages.map(m => ({at: from, ...m}))), ['Wed 08:00 first push+email+text']);
  // Until the evening message every change counts, better or worse; the same state twice says nothing.
  const {got} = follow([from, from + 3 * HOUR, from + 4 * HOUR, from + 5 * HOUR], at => at === from + 3 * HOUR || at === from + 4 * HOUR ? ABOVE : {});
  assert.deepEqual(short(got), ['Wed 08:00 first push+email+text', 'Wed 11:00 worse push+email+text', 'Wed 13:00 changed push+email+text']);
});

test('an evening message whose three tries said nothing is withdrawn when cover ends: the new one has tries of its own', () => {
  const push = {...ANN, channels: ['push']}, tries = [18, 18.5, 19].map(hour => row(pacific(FRI, 18) + (hour - 18) * HOUR, 'evening', {}, {channels: {push: 'open'}})), at = pacific(FRI, 20);
  const evening = sent => tripSchedule(check(at, {}, {member: push, sent})).messages.filter(m => m.kind === 'evening');
  assert.equal(evening(tries).length, 0); const [again] = evening([...tries, row(pacific(FRI, 19) + 45 * MINUTE, 'ended', {}, {key: 'trip-1:ended:x', channels: {push: 'accepted'}})]);
  assert.ok(again); assert.ok(!tries.some(r => r.key === again.key));
});

test('the evening message from 6 to 7 pm on the calendar day before, changed or not, once', () => {
  const said = [row(pacific(THU, 12), 'first')], {got} = follow(every(pacific(FRI, 17), pacific(FRI, 23)), steady, {sent: said});
  assert.deepEqual(short(got), ['Fri 18:00 evening push+email+text']);
  assert.deepEqual(short(follow([pacific(FRI, 17, 59), pacific(FRI, 18, 59)], steady, {sent: said}).got), ['Fri 18:59 evening push+email+text']);
  for (const [member, line] of [[ANN, false], [BEN, true], [CAL, true]]) for (const words of [got, follow([pacific(FRI, 18)], steady, {sent: said, member}).got].at(-1).map(m => m.message.full)) assert.equal(words.includes('No overnight texts'), line);
});

test('after the evening message only bad news, until the trip begins', () => {
  const night = set => short(follow([pacific(FRI, 20)], () => set, {sent: [row(pacific(FRI, 18), 'evening', ABOVE)]}).got);
  assert.deepEqual(night(ABOVE), []); assert.deepEqual(night({}), [], 'better waits for the morning');
  assert.deepEqual(night(WORST), ['Fri 20:00 worse push+email+text']); assert.deepEqual(night({...ABOVE, notices: [SCA]}), ['Fri 20:00 warning push+email+text']);
  assert.deepEqual(night({forecast: false}), ['Fri 20:00 could-not-check push+email+text']);
});

test('the morning message at his own hour, changed or not, also before 5 am and on the evening before', () => {
  const at = (morningHour, set = {}) => short(follow(every(pacific(FRI, 18), pacific(DAY, 12)), steady, {member: {...BEN, morningHour}, ...set}).got);
  assert.deepEqual(at(6), ['Fri 18:00 evening push+email+text', 'Sat 06:00 morning push+email+text']);
  assert.deepEqual(at(3), ['Fri 18:00 evening push+email+text', 'Sat 03:00 morning push+email+text'], 'his own hour is no night');
  assert.deepEqual(at(22), ['Fri 18:00 evening push+email+text', 'Fri 22:00 morning push+email+text'], 'after the evening message');
  assert.deepEqual(at(null), ['Fri 18:00 evening push+email+text']);
});

test('from launch to the end only new official warnings and failed checks; after the end nothing', () => {
  const launch = pacific(DAY, 8), held = {morroBay: true, water: 'Estero Bay', bar: bar(launch, 'Restricted', '20 ft')}, sent = [row(pacific(FRI, 18), 'evening', {morroBay: true}), row(pacific(DAY, 6), 'morning', {morroBay: true})];
  const at = (when, set) => short(follow([when], () => set, {sent}).got);
  assert.deepEqual(at(launch - MINUTE, {...WORST, morroBay: true}), ['Sat 07:59 worse push+email+text']); assert.deepEqual(at(launch, {...WORST, morroBay: true}), []);
  assert.deepEqual(at(pacific(DAY, 10), {morroBay: true, notices: [SCA]}), ['Sat 10:00 warning push+email+text']); assert.deepEqual(at(pacific(DAY, 10), held), ['Sat 10:00 restriction-out push+email+text']);
  assert.deepEqual(at(pacific(DAY, 14), {morroBay: true, notices: [SCA]}), ['Sat 14:00 warning push+email+text'], 'the last minute counts');
  assert.deepEqual(at(pacific(DAY, 14, 1), {morroBay: true, notices: [SCA]}), []);
});

test('"could not check" and "we can check again" at any time, also on the water', () => {
  for (const start of [pacific(THU, 10), pacific(FRI, 20), pacific(DAY, 9)]) {
    const {got} = follow(every(start, start + HOUR), at => at === start || at === start + 15 * MINUTE ? {forecast: false} : {}, {sent: [row(start - HOUR, 'first')], savedAt: start - HOUR});
    assert.deepEqual(got.map(m => m.kind).filter(kind => kind !== 'morning'), ['could-not-check', 'resumed']);
  }
});

// ---- 2: saved late ------------------------------------------------------------------------------

test('saved after 6 pm the evening before: the result by push and email at the next check, and no evening message is missed', () => {
  for (const savedAt of [pacific(FRI, 18, 1), pacific(FRI, 20), pacific(DAY, 7)]) {
    const {got, missed} = follow(every(savedAt + 14 * MINUTE, pacific(DAY, 10)), steady, {savedAt, member: {...BEN, morningHour: 6}});
    assert.deepEqual([got[0].kind, got[0].channels, got[0].left, got[0].at - savedAt <= 15 * MINUTE], ['first', QUIET, {text: 'saved after 6 pm'}, true]);
    assert.deepEqual(got.slice(1).map(m => m.kind), savedAt < pacific(DAY, 6) ? ['morning'] : []); assert.deepEqual(missed, []);
  }
  assert.equal(follow([pacific(FRI, 18, 10)], steady, {savedAt: pacific(FRI, 18)}).got[0].kind, 'evening', 'saved at 6 sharp');
  // A warning, or someone with texts alone: the text goes too.
  const late = (set, member = BEN) => follow([pacific(FRI, 20, 10)], () => set, {savedAt: pacific(FRI, 20), member}).got[0].channels;
  assert.deepEqual(late({notices: [SCA]}), ALL); assert.deepEqual(late({forecast: false}), ALL); assert.deepEqual(late({}, {...BEN, channels: ['text']}), ['text']);
});

test('saved within his morning hour he gets the morning message; saved then and not checked, none is missed', () => {
  const savedAt = pacific(DAY, 6, 20);
  assert.deepEqual(short(follow(every(pacific(DAY, 6, 30), pacific(DAY, 7, 45)), steady, {savedAt}).got), ['Sat 06:30 morning push+email+text']);
  const {got, missed} = follow([pacific(DAY, 7, 5)], steady, {savedAt}); assert.deepEqual([got.map(m => m.kind), missed], [['first'], []]);
});

test('a changed trip starts anew: what was said of the old day is not compared with, but its texts count', () => {
  const sent = [18, 19, 20].map(h => row(pacific(FRI, h), 'worse')), savedAt = pacific(FRI, 20, 10), [m] = follow([pacific(FRI, 20, 15)], steady, {sent, savedAt, member: {...BEN, channels: ['text', 'push']}}).got;
  assert.equal(m.kind, 'first'); assert.notEqual(m.key, tripSchedule(check(pacific(FRI, 20, 15), {}, {savedAt: savedAt + 1})).messages[0].key);
  assert.deepEqual(follow([pacific(FRI, 20, 15)], steady, {sent, savedAt, member: {...BEN, channels: ['text']}}).got, [], 'three texts today');
});

// ---- 3: the hours of texts ------------------------------------------------------------------------

test('a forecast that worsens at 3 am reaches a member who ticked any hour by text, and others by push and email', () => {
  const run = member => follow(every(pacific(DAY, 2), pacific(DAY, 7)), at => at >= pacific(DAY, 3) ? WORST : {}, {sent: EVENING_IN, member});
  assert.deepEqual(short(run(ANN).got), ['Sat 03:00 worse push+email+text', 'Sat 06:00 morning push+email+text']);
  const {got} = run(BEN); assert.deepEqual(short(got), ['Sat 03:00 worse push+email', 'Sat 05:00 worse text', 'Sat 06:00 morning push+email+text']);
  assert.deepEqual([got[0].left, got[0].textAt], [{text: 'outside texting hours'}, pacific(DAY, 5)]); assert.match(got[1].message.text, /No longer within your limits: ABOVE/);
  assert.deepEqual(short(run(CAL).got), ['Sat 03:00 worse push+email', 'Sat 06:00 morning push+email']); assert.equal(run(CAL).got[0].left.text, 'not switched on');
});

test('texts from 5 am up to 9 pm, Pacific, to the minute; good news never at night, whatever he ticked', () => {
  const at = (when, member = BEN, set = WORST, sent = [row(pacific(THU, 12), 'first')]) => { const [m] = follow([when], () => set, {sent, member}).got; return [m.channels.includes('text'), m.textAt]; };
  assert.deepEqual(at(pacific(THU, 20, 59)), [true, null]); assert.deepEqual(at(pacific(THU, 21)), [false, pacific(FRI, 5)]);
  assert.deepEqual(at(pacific(FRI, 4, 59)), [false, pacific(FRI, 5)]); assert.deepEqual(at(pacific(FRI, 5)), [true, null]);
  assert.deepEqual(at(pacific(THU, 23), ANN), [true, null]); assert.deepEqual(at(pacific(THU, 23), ANN, {}, [row(pacific(THU, 12), 'first', WORST)]), [false, pacific(FRI, 5)]);
  assert.deepEqual(at(pacific(THU, 23), ANN, {}, [row(pacific(THU, 12), 'first', {forecast: false})]), [false, pacific(FRI, 5)], '"we can check again" is no bad news');
});

test('a held text goes at 5 am only if it is still true, once, and says what is true then', () => {
  const night = (known, member = BEN) => follow(every(pacific(DAY, 0), pacific(DAY, 5, 45)), known, {sent: EVENING_IN, member}).got.filter(m => m.channels.includes('text'));
  const until = (hour, set) => at => at >= pacific(DAY, 1) && at < pacific(DAY, hour) ? set : {};
  assert.deepEqual(night(until(4, {notices: [SCA]})), [], 'the advisory is over'); assert.deepEqual(night(until(4, WORST)), []); assert.deepEqual(night(until(4, {forecast: false})), [], 'could not check, and can again');
  assert.deepEqual(short(night(until(12, {notices: [SCA]}))), ['Sat 05:00 warning text']);
  // Two held, one text: what is true of both.
  const [both, ...more] = night(at => at < pacific(DAY, 1) ? {} : at < pacific(DAY, 3) ? WORST : {...WORST, notices: [SCA]});
  assert.deepEqual([both.kind, more], ['warning', []]); assert.match(both.message.text, /Small Craft Advisory now covers.*ABOVE your limits from about 9am/);
  // Texts alone: nothing else has told him, and the text is asked for once.
  const {got} = follow(every(pacific(DAY, 0), pacific(DAY, 5, 45)), until(12, WORST), {sent: EVENING_IN, member: {...BEN, channels: ['text']}});
  assert.deepEqual(short(got), ['Sat 01:00 worse -', 'Sat 05:00 worse text']);
});

test('a held text that finds him on the water still tells of the result; a trip that is over by 5 am gets none', () => {
  const early = {...WORST, start: 4, end: 11}, {got} = follow(every(pacific(DAY, 3), pacific(DAY, 6)), at => at < pacific(DAY, 3, 30) ? {start: 4, end: 11} : early, {sent: [row(pacific(FRI, 18), 'evening', {start: 4, end: 11})], member: {...BEN, morningHour: null}});
  assert.deepEqual(short(got), ['Sat 03:30 worse push+email', 'Sat 05:00 worse text']);
  const night = {start: 20, end: 4}, over = follow(every(pacific(DAY, 23), pacific('2027-04-04', 6)), at => at < pacific(DAY, 23, 30) ? night : {...night, notices: [SCA]}, {sent: [row(pacific(FRI, 18), 'evening', night), row(pacific(DAY, 18), 'morning', night)], member: {...BEN, morningHour: 18}}).got;
  assert.deepEqual(short(over), ['Sat 23:30 warning push+email']); assert.deepEqual([over[0].left.text, over[0].textAt], ['the trip ends before texts start', null]);
});

test('the morning text after a held one compares with the last text, the push with the last push', () => {
  const [, m] = follow([pacific(DAY, 3), pacific(DAY, 4)], () => WORST, {sent: EVENING_IN, member: {...BEN, morningHour: 4}}).got;
  assert.match(m.message.text, /No longer within your limits: ABOVE/); assert.match(m.message.full, /No change: ABOVE/);
});

// ---- 4: the caps -----------------------------------------------------------------------------------

test('a warning whose text is held still goes at 5 am when the text of the morning message in between failed', () => {
  const member = {...BEN, morningHour: 4}, known = at => at >= pacific(DAY, 3) ? {notices: [SCA]} : {};
  const run = answer => follow(every(pacific(DAY, 2), pacific(DAY, 7)), known, {sent: EVENING_IN, member, answer}).got;
  const {4: extra, ...failed} = run((m, way) => way === 'text' && m.kind === 'morning' ? 'failed' : 'accepted');
  assert.deepEqual(short(Object.values(failed)), ['Sat 03:00 warning push+email', 'Sat 04:00 morning push+email+text', 'Sat 05:00 warning text']); assert.equal(extra, undefined);
  assert.match(failed[2].message.text, /Small Craft Advisory/i);
  // A held text that is sent at 5 am and fails has had its turn: it isn't sent every quarter hour.
  const own = follow(every(pacific(DAY, 2), pacific(DAY, 7)), known, {sent: EVENING_IN, member: {...BEN, morningHour: null}, answer: (m, way) => way === 'text' ? 'failed' : 'accepted'}).got;
  assert.deepEqual(short(own), ['Sat 03:00 warning push+email', 'Sat 05:00 warning text']);
  // Accepted, or without an answer yet, it said the warning itself.
  assert.deepEqual(short(run()), ['Sat 03:00 warning push+email', 'Sat 04:00 morning push+email+text']);
});

test('three texts a day for a trip: a change goes by push and email, and the day after by text again', () => {
  const day = [row(pacific(THU, 6), 'first'), row(pacific(THU, 8), 'worse', WORST), row(pacific(THU, 9), 'changed')], better = at => follow([at], steady, {sent: [...day, row(pacific(THU, 10), 'worse', WORST, {channels: {push: 'accepted'}})]}).got[0];
  assert.deepEqual([better(pacific(THU, 12)).channels, better(pacific(THU, 12)).left], [QUIET, {text: 'three texts today'}]); assert.deepEqual(better(pacific(FRI, 9)).channels, ALL);
  // Another trip's texts, and those that failed, don't count for the day.
  const other = day.map(r => ({...r, trip: 'trip-2'})), failed = day.map((r, i) => i ? r : {...r, channels: {push: 'accepted', text: 'failed'}});
  for (const sent of [other, failed]) assert.deepEqual(follow([pacific(THU, 12)], steady, {sent: [...sent, row(pacific(THU, 11), 'worse', WORST, {channels: {push: 'accepted'}})]}).got[0].channels, ALL);
});

test('no cap holds back "we can check again" after a text that said we could not; at night it waits, whatever he ticked', () => {
  const day = [row(pacific(THU, 6), 'first'), row(pacific(THU, 8), 'worse', WORST), row(pacific(THU, 9), 'changed'), row(pacific(THU, 10), 'could-not-check', {forecast: false})];
  assert.deepEqual(short(follow([pacific(THU, 12)], steady, {sent: day}).got), ['Thu 12:00 resumed push+email+text']);
  const full = [{...row(pacific(THU, 7), 'first'), trip: 'trip-2', segments: 60}, row(pacific(THU, 10), 'could-not-check', {forecast: false})];
  assert.deepEqual(short(follow([pacific(FRI, 12)], steady, {sent: full}).got), ['Fri 12:00 resumed push+email+text']);
  for (const member of [ANN, BEN]) assert.deepEqual(short(follow(every(pacific(FRI, 2), pacific(FRI, 6)), steady, {sent: day, member}).got), ['Fri 02:00 resumed push+email', 'Fri 05:00 resumed text']);
});

test('60 segments a month for a member, counted as sent, over all his trips and within the calendar month', () => {
  const at = pacific(FRI, 12), used = (segments, when = pacific(THU, 9), channels = {text: 'accepted'}) => [{...row(when, 'first'), trip: 'trip-2', segments, channels}, row(pacific(FRI, 8), 'worse', WORST, {channels: {push: 'accepted'}})];
  const ask = sent => tripSchedule(check(at, {}, {sent})).messages[0], {segments} = ask(used(0)).message;
  assert.ok(segments === 2); assert.deepEqual(ask(used(58)).channels, ALL, '60 is allowed'); assert.deepEqual([ask(used(59)).channels, ask(used(59)).left], [QUIET, {text: '60 segments this month'}]);
  assert.deepEqual(ask(used(59, pacific('2027-03-31', 23, 59))).channels, ALL, 'last month'); assert.deepEqual(ask(used(59, pacific(THU, 0))).channels, QUIET, 'the first minute of this one');
  assert.deepEqual(ask(used(59, undefined, {text: 'held'})).channels, ALL); assert.deepEqual(ask(used(59, undefined, {text: 'open'})).channels, QUIET);
});

test('no cap holds back a warning, a restriction, a worse result, "could not check", the evening or the morning message', () => {
  const full = {...row(pacific(THU, 9), 'first'), trip: 'trip-2', segments: 60}, three = day => [6, 7, 8].map(h => row(pacific(day, h), 'worse', {}, {found: check(pacific(day, h), {morroBay: true}).state}));
  const kinds = (at, set, sent) => { const [m] = tripSchedule(check(at, {morroBay: true, ...set}, {sent: [full, ...sent]})).messages; assert.ok(m.channels.includes('text'), m.kind); return m.kind; };
  assert.deepEqual([{notices: [SCA]}, {bar: bar(pacific(THU, 14), 'Closed')}, WORST, {forecast: false}].map(set => kinds(pacific(FRI, 12), set, three(FRI))), ['warning', 'restriction', 'worse', 'could-not-check']);
  assert.equal(kinds(pacific(FRI, 18), {}, three(FRI)), 'evening'); assert.equal(kinds(pacific(DAY, 6), {}, [row(pacific(FRI, 18), 'evening'), ...[1, 2, 3].map(h => row(pacific(DAY, h), 'worse'))]), 'morning');
});

// ---- 5: a text that failed --------------------------------------------------------------------------

test('a failed text goes by email and push at once, once, and not where it went already', () => {
  const t = pacific(FRI, 12), first = row(pacific(THU, 12), 'first'), {key} = tripSchedule(check(t, WORST, {sent: [first]})).messages[0], sent = channels => [first, row(t, 'worse', WORST, {key, channels})], next = (rows, at = t + 5 * MINUTE, set = WORST) => tripSchedule(check(at, set, {sent: rows})).messages;
  const [m, ...more] = next(sent({push: 'failed', email: 'failed', text: 'failed'})); assert.deepEqual([m.channels, more], [QUIET, []]);
  assert.deepEqual(next(sent({push: 'accepted', email: 'accepted', text: 'failed'})), []);
  const [half] = next(sent({push: 'accepted', email: 'failed', text: 'failed'})); assert.deepEqual([half.key, half.kind, half.channels, half.left], [key, 'worse', ['email'], {push: 'went already', text: 'tried already'}]);
  assert.match(half.message.full, /No longer within your limits: ABOVE/);
  assert.deepEqual(next([...sent({push: 'accepted', email: 'failed', text: 'failed'}), row(t + 5 * MINUTE, 'worse', WORST, {key, channels: {email: 'failed'}})], t + 40 * MINUTE), [], 'once');
  assert.deepEqual(next(sent({push: 'accepted', email: 'failed', text: 'failed'}), t + 5 * MINUTE, {}).map(x => x.kind), ['changed'], 'no longer true: the news of now');
});

test('a new warning has its own tries, also when the texts of the one before it all failed', () => {
  const noon = pacific(THU, 12), member = {...ANN, channels: ['text']}, sent = [row(pacific(THU, 11), 'first', {}, {channels: {text: 'accepted'}})];
  const {got} = follow(every(noon, noon + 2 * HOUR), at => ({notices: at < noon + 75 * MINUTE ? [SCA] : [SCA, GALE]}), {sent, member, answer: (m, way, at) => at < noon + 75 * MINUTE ? 'failed' : 'accepted'});
  assert.deepEqual(short(got), ['Thu 12:00 warning text', 'Thu 12:30 warning text', 'Thu 13:00 warning text', 'Thu 13:15 warning text']);
  assert.equal(new Set(got.map(m => m.key)).size, 2, 'the same news keeps its key'); assert.match(got[3].message.text, /Gale Warning/i);
});

test('a notice that lasts an hour longer into the trip has its own tries, and so has news that comes back after other news', () => {
  const noon = pacific(THU, 12), member = {...ANN, channels: ['text']}, sent = [row(pacific(THU, 11), 'first', {}, {channels: {text: 'accepted'}})], until = hour => ({notices: [{...SCA, until: pacific(DAY, hour)}]});
  const run = known => follow(every(noon, noon + 4 * HOUR), known, {sent, member, answer: () => 'failed'}).got, count = got => [got.length, new Set(got.map(m => m.key)).size];
  assert.deepEqual(count(run(at => until(at < noon + 75 * MINUTE ? 10 : 11))), [6, 2]); assert.deepEqual(count(run(at => until(at < noon + 75 * MINUTE ? 11 : 10))), [3, 1], 'an hour less is no news');
  const other = run(at => at < noon + 75 * MINUTE ? until(10) : at < noon + 150 * MINUTE ? {forecast: false} : {notices: [GALE]});
  assert.deepEqual([short(other).at(0), short(other).at(3), short(other).at(-1)], ['Thu 12:00 warning text', 'Thu 13:15 could-not-check text', 'Thu 15:30 warning text']); assert.equal(count(other)[1], 3);
});

test('a warning after an evening or morning message that never arrived has tries of its own, within that message', () => {
  const member = {...ANN, channels: ['text'], morningHour: 5}, sent = [row(pacific(FRI, 17), 'first', {}, {channels: {text: 'accepted'}})];
  for (const [from, news, to, kind, times] of [[pacific(FRI, 18), pacific(FRI, 19, 15), pacific(FRI, 23), 'evening', ['Fri 18:00', 'Fri 18:30', 'Fri 19:00', 'Fri 19:15']], [pacific(DAY, 5), pacific(DAY, 6, 15), pacific(DAY, 7, 45), 'morning', ['Sat 05:00', 'Sat 05:30', 'Sat 06:00', 'Sat 06:15']]]) {
    const before = kind === 'evening' ? sent : [...sent, row(pacific(FRI, 18), 'evening', {}, {channels: {text: 'accepted'}})], known = at => at < news ? {} : {notices: [SCA]};
    const {got, missed} = follow(every(from, to), known, {sent: before, member, answer: (m, way, at) => at < news && m.kind === kind ? 'failed' : 'accepted'}), own = got.filter(m => m.kind === kind);
    assert.deepEqual(short(own), times.map(time => `${time} ${kind} text`)); assert.match(own[3].message.text, /Small Craft Advisory/i);
    assert.deepEqual(got.filter(m => m.kind !== kind).map(m => m.kind), ['missed']); assert.deepEqual(missed.map(m => m.which), [kind], 'still missed, once');
  }
});

test('a further hour that could not be checked has its own tries; a gap that only gets smaller has none', () => {
  const noon = pacific(THU, 12), member = {...ANN, channels: ['text']}, sent = [row(pacific(THU, 11), 'first', {}, {channels: {text: 'accepted'}})], blind = (...hours) => ({at: Object.fromEntries(hours.map(h => [h, {wind: null, gust: null, sea: null}]))});
  const run = later => follow(every(noon, noon + 3 * HOUR), at => at < noon + 75 * MINUTE ? blind(10, 11) : later, {sent, member, answer: () => 'failed'}).got;
  const wider = run(blind(10, 11, 12)); assert.deepEqual(short(wider).slice(0, 4), ['12:00', '12:30', '13:00', '13:15'].map(time => `Thu ${time} could-not-check text`));
  assert.deepEqual([wider.length, new Set(wider.map(m => m.key)).size], [6, 2]);
  assert.equal(run(blind(10)).length, 3, 'one hour less is no news'); assert.equal(run(blind(10, 11)).length, 3);
  assert.equal(run({...blind(10, 11), alertsRead: false}).length, 6, 'the alerts as well');
});

test('a text that failed late goes by push, also when the push of a later message failed', () => {
  const noon = pacific(THU, 12), first = row(pacific(THU, 11), 'first'), a = row(noon, 'warning', {notices: [SCA]}, {channels: {push: 'failed', email: 'accepted', text: 'failed'}});
  const later = push => row(noon + 5 * MINUTE, 'warning', {notices: [SCA, GALE]}, {channels: {push, email: 'accepted', text: 'accepted'}}), ask = push => short(follow([noon + 6 * MINUTE], () => ({notices: [SCA, GALE]}), {sent: [first, a, later(push)]}).got);
  assert.deepEqual(ask('failed'), ['Thu 12:06 warning push']);
  assert.deepEqual(ask('accepted'), [], 'the later one said it');
});

test('news that reached nobody is tried again after half an hour, as the same message, while it is true', () => {
  const t = pacific(FRI, 12), first = row(pacific(THU, 12), 'first'), run = (known, answer) => follow(every(t, t + HOUR), known, {sent: [first], answer});
  const down = (m, way, at) => at < t + 20 * MINUTE ? 'failed' : 'accepted', {got} = run(() => ({notices: [SCA]}), down);
  assert.deepEqual(short(got), ['Fri 12:00 warning push+email+text', 'Fri 12:15 warning push+email', 'Fri 12:45 warning push+email+text']); assert.equal(new Set(got.map(m => m.key)).size, 1);
  const silent = run(() => ({notices: [SCA]}), (m, way, at) => at === t ? 'open' : 'accepted').got; assert.deepEqual(short(silent), ['Fri 12:00 warning push+email+text', 'Fri 12:30 warning push+email+text'], 'no answer for half an hour'); assert.equal(AGAIN_MS, 30 * MINUTE);
  assert.equal(run(at => at === t ? {notices: [SCA]} : {}, () => 'failed').got.length, 1, 'no longer true');
  // Nothing ever arrives: a text costs money and stops after three, push and email go on.
  const never = follow(every(t, t + 5 * HOUR), () => ({notices: [SCA]}), {sent: [first], answer: () => 'failed'}).got; assert.equal(never.filter(m => m.channels.includes('text')).length, 3); assert.deepEqual([never.at(-1).channels, never.at(-1).at >= t + 4 * HOUR], [QUIET, true]);
});

/** The same trip with nothing but an advisory, and what came of each way. */
const advised = (answer, {member = ANN, hours = 5, ...rest} = {}) => { const t = pacific(FRI, 9); return follow(every(t, t + hours * HOUR), () => ({notices: [SCA]}), {sent: [row(pacific(THU, 12), 'first')], member, answer, ...rest}); };
const times = (got, way) => got.filter(m => m.channels.includes(way)).map(m => clockOf(m.at).slice(4));

test('a way that has answered "open" three times for a message is not used again for it; one that failed goes on', () => {
  const HALVES = ['09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30', '13:00', '13:30', '14:00'], three = HALVES.slice(0, 3);
  const {got, sent} = advised(() => 'open'); for (const way of ALL) assert.deepEqual(times(got, way), three, way);
  // It doesn't count as arrived: the last thing he knows is what was said before it, and other news is compared with that.
  const at = pacific(FRI, 15), [next, ...more] = tripSchedule(check(at, {notices: [SCA, GALE]}, {sent})).messages; assert.deepEqual([next.kind, next.channels, more], ['warning', ALL, []]); assert.match(next.message.full, /NWS Small Craft Advisory, Gale Warning now cover/);
  assert.equal(tripSchedule(check(at, {}, {sent})).messages.length, 0, 'and what is no longer true is not taken back');
  // Each way for itself.
  const mixed = advised((m, way) => way === 'push' ? 'open' : 'failed').got; assert.deepEqual([times(mixed, 'push').length, times(mixed, 'text').length], [3, 3]); assert.ok(times(mixed, 'email').length >= 9 && times(mixed, 'email').at(-1) >= '13:30');
  // Three answers of "open", whatever stands between them; a text goes three times in all.
  let n = 0; const turns = advised(() => ['open', 'failed', 'open', 'failed', 'open'][n++] ?? 'failed', {member: {...ANN, channels: ['email']}}).got; assert.deepEqual(times(turns, 'email'), HALVES.slice(0, 5));
  n = 0; assert.deepEqual(times(advised(() => ['open', 'failed'][n++ % 2], {member: {...ANN, channels: ['text']}}).got, 'text'), three);
});

test('a try without any answer is none of the three, and one that was never sent is none at all', () => {
  const t = pacific(FRI, 12), first = row(pacific(THU, 12), 'first'), {key} = tripSchedule(check(t, {notices: [SCA]}, {sent: [first]})).messages[0], tries = (channels, more = {}) => [first, ...[90, 60, 30].map(ago => row(t - ago * MINUTE, 'warning', {notices: [SCA]}, {key, channels, sending: null, ...more}))];
  const next = (sent, member = ANN, at = t) => tripSchedule(check(at, {notices: [SCA]}, {sent, member})).messages.map(m => [m.key === key, ways(m)]), all = {push: 'open', email: 'open', text: 'open'};
  assert.deepEqual(next(tries(all)), []); assert.deepEqual(next(tries(all, {sending: t - 90 * MINUTE})), [[true, 'push+email+text']], 'nobody knows whether a sender was called');
  assert.deepEqual(next(tries(all, {sending: t - 90 * MINUTE}), ANN, t - 5 * MINUTE), [], 'but for half an hour it may have gone');
  assert.deepEqual(next(tries({}), ANN, t - 29 * MINUTE), [[true, 'push+email+text']], 'at once'); assert.deepEqual(next(tries({text: 'failed'}, {sending: 1}), {...ANN, channels: ['text']}), [], 'a receipt is an answer');
});

test('a check that is cut off after every text sends one message six times at most by text, and other news has its own', () => {
  const t = pacific(FRI, 9), sent = [row(pacific(THU, 12), 'first')], got = [];
  for (const at of every(t, t + 8 * HOUR)) { const c = check(at, {notices: at < t + 6 * HOUR ? [SCA] : [SCA, GALE]}, {sent}), decision = tripSchedule(c); for (const m of decision.messages) got.push({at, ...m}); sent.push(...record(c, decision, () => 'open').map(r => ({...r, sending: at}))); }
  assert.deepEqual(times(got, 'text'), ['09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '15:00', '15:30', '16:00', '16:30', '17:00']);
  assert.ok(times(got, 'push').includes('14:30'), 'push and email go on');
});

test('email and push do not take over from a text where they have answered "open" three times', () => {
  const t = pacific(FRI, 12), first = row(pacific(THU, 12), 'first'), {key} = tripSchedule(check(t, {notices: [SCA]}, {sent: [first]})).messages[0];
  const sent = email => [first, ...[90, 60, 30].map((ago, i) => row(t - ago * MINUTE, 'warning', {notices: [SCA]}, {key, channels: {push: 'open', email, text: i < 2 ? 'open' : 'failed'}}))], next = email => tripSchedule(check(t + MINUTE, {notices: [SCA]}, {sent: sent(email)})).messages.map(ways);
  assert.deepEqual(next('open'), []); assert.deepEqual(next('failed'), ['email']);
});

test('an evening message that was only ever answered with "open" is missed, and its apology is not risked twice', () => {
  const {got, missed} = follow(every(pacific(FRI, 18), pacific(FRI, 23)), steady, {sent: [row(pacific(THU, 12), 'first')], answer: () => 'open'});
  assert.deepEqual(short(got), ['Fri 18:00 evening push+email+text', 'Fri 18:30 evening push+email+text', 'Fri 19:00 missed push+email+text', 'Fri 19:00 evening push+email+text']); assert.equal(missed.length, 1);
});

test('"stopped" is at its end when each of his ways is used up, or its day is over', () => {
  const t = pacific(FRI, 9), key = `trip-1:${SAVED}:stopped`, end = check(t).span.end;
  const last = (channels, {n = 3, at = t, more = {}, member = ANN} = {}) => { const d = tripSchedule(check(at, {}, {cancelled: true, member, sent: Array.from({length: n}, (_, i) => row(at - (n - i) * 35 * MINUTE, 'stopped', {}, {key, channels, sending: null, ...more}))})); return [d.last ?? false, d.messages.map(ways).join()]; };
  assert.deepEqual(last({push: 'open', email: 'open'}), [true, '']); assert.deepEqual(last({push: 'open', email: 'open'}, {n: 2}), [false, 'push+email'], 'the third one can still be accepted');
  assert.deepEqual(last({push: 'open', email: 'failed'}), [false, 'email']); assert.deepEqual(last({push: 'failed', email: 'failed'}), [false, 'push+email']);
  assert.deepEqual(last({push: 'open', email: 'open'}, {more: {sending: 1}}), [false, 'push+email']); assert.deepEqual(last({}), [false, 'push+email']);
  const texts = {...ANN, channels: ['text']}, day = {member: texts, more: {trip: 'trip-1'}};
  assert.deepEqual(last({text: 'open'}, day), [true, '']); assert.deepEqual(last({text: 'failed'}, day), [true, '']); assert.deepEqual(last({text: 'open'}, {...day, more: {sending: 1}, at: pacific(FRI, 0, 40)}), [false, '-'], 'it waits for 5 am');
  assert.deepEqual(last({push: 'open', email: 'open'}, {n: 1, at: end - 10 * MINUTE}), [true, 'push+email'], 'the last one of the day');
});

// ---- 6: missed ------------------------------------------------------------------------------------------

test('a missed evening message apologises and moves the renewal 30 days', () => {
  const sent = [row(pacific(THU, 12), 'first')], at = pacific(FRI, 19), times = every(at, pacific(DAY, 5, 45)), {got, missed} = follow(times, steady, {sent});
  assert.deepEqual(short(got), ['Fri 19:00 missed push+email+text', 'Fri 19:00 evening push+email+text'], 'the apology, then what he should have heard');
  assert.deepEqual(missed.map(({which, remedy}) => [which, remedy]), [['evening', 'renewal 30 days later']]);
  assert.match(got[0].message.full, /We missed your evening message[^]*We're sorry\.\nYour end date moves 30 days later\./);
  assert.deepEqual(tripSchedule(check(at - MINUTE, {}, {sent})).missed, [], 'the slot lasts until 7');
  for (const [plan, set, remedy, words] of [['first free trip', {}, 'free trip given again', 'Your free trip is yours again.'], ['exempt', {}, null, "We're sorry.\nTreat"], ['free', {warningsOnly: true}, null, "We're sorry.\nTreat"]]) {
    const d = tripSchedule(check(at, set, {sent, member: {...ANN, plan}})); assert.equal(d.missed[0].remedy, remedy, plan); assert.ok(d.messages[0].message.full.includes(words), plan);
  }
});

test('missed means that no channel accepted it by the end of its hour', () => {
  const at = pacific(FRI, 19), evening = (channels, when = pacific(FRI, 18, 50)) => [row(when, 'evening', {}, {channels})], missed = (sent, now = at) => tripSchedule(check(now, {}, {sent})).missed.length;
  assert.equal(missed(evening({push: 'failed', email: 'accepted', text: 'failed'})), 0); assert.equal(missed(evening({push: 'failed', email: 'failed', text: 'failed'})), 1);
  assert.equal(missed(evening({push: 'open'})), 0, 'the answer may still come'); assert.equal(missed(evening({push: 'open'}), pacific(FRI, 19, 20)), 1);
  assert.equal(missed(evening({push: 'accepted'}, pacific(FRI, 19, 5)), pacific(FRI, 19, 20)), 1, 'late is missed');
});

test('one apology for each missed message, never two; one free trip for both', () => {
  const run = (plan, answer) => follow([pacific(DAY, 7), pacific(DAY, 7, 15), pacific(DAY, 7, 45), pacific(DAY, 9), pacific(DAY, 14, 15)], steady, {sent: [row(pacific(THU, 12), 'first')], member: {...ANN, plan}, answer});
  const {got, missed} = run('paying'); assert.deepEqual(short(got), ['Sat 07:00 missed push+email+text', 'Sat 07:00 missed push+email+text', 'Sat 07:00 morning push+email+text']);
  assert.deepEqual(missed.map(m => [m.which, m.remedy]), [['evening', 'renewal 30 days later'], ['morning', 'renewal 30 days later']]);
  assert.deepEqual(run('first free trip').missed.map(m => m.remedy), ['free trip given again', null]);
  assert.equal(run('paying', () => 'open').got.filter(m => m.kind === 'missed').length, 2, 'without an answer it is not risked twice');
  // A gap until after the trip: the apology still comes, and nothing else.
  assert.deepEqual(short(follow([pacific(DAY, 14, 15), pacific(DAY, 14, 30)], () => ({notices: [SCA]}), {sent: EVENING_IN}).got), ['Sat 14:15 missed push+email+text']);
  assert.deepEqual(tripSchedule(check(pacific(FRI, 19), {}, {member: {...ANN, channels: []}})), {messages: [], missed: []}, 'who switched everything off misses nothing');
});

test('an apology found at night waits with its text, a late evening message that brings bad news does not for who ticked it', () => {
  const run = (member, set) => follow(every(pacific(DAY, 2), pacific(DAY, 5, 45)), () => set, {sent: [row(pacific(THU, 12), 'first')], member}).got;
  assert.deepEqual(short(run(BEN, {})), ['Sat 02:00 missed push+email', 'Sat 02:00 evening push+email', 'Sat 05:00 missed text', 'Sat 05:00 evening text']);
  assert.deepEqual(short(run(ANN, WORST)), ['Sat 02:00 missed push+email', 'Sat 02:00 evening push+email+text', 'Sat 05:00 missed text']);
});

// ---- 7: the calendar -----------------------------------------------------------------------------------------

const local = text => Date.parse(text);
/** The whole watch of a trip on `date`, every 15 minutes, without news. */
function quiet(date, start, end, morningHour, launch, last) {
  const set = {date, start, end}, seen = follow(every(launch - WATCH_MS - HOUR, last + HOUR), () => set, {member: {...BEN, morningHour}, savedAt: launch - 30 * 24 * HOUR});
  assert.deepEqual(seen.missed, []); return seen.got.map(m => `${new Date(m.at).toISOString().slice(0, 16)} ${m.kind} ${ways(m)}`);
}
test('both clock changes: a day of 23 hours, a day of 25, and an hour that is not there', () => {
  // March 14: 2 am does not exist. 6 pm the day before is PST, his 5 am is PDT; 72 hours are real hours.
  const m14 = local('2027-03-14T07:00:00-07:00');
  assert.deepEqual(quiet('2027-03-14', 7, 13, 5, m14, m14 + 6 * HOUR), ['2027-03-11T14:00 first push+email+text', '2027-03-14T02:00 evening push+email+text', '2027-03-14T12:00 morning push+email+text']);
  assert.equal(quiet('2027-03-14', 7, 13, 2, m14, m14 + 6 * HOUR).at(-1), '2027-03-14T10:00 morning push+email+text', '2 am is 3 am');
  const three = local('2027-03-14T03:00:00-07:00'); assert.equal(quiet('2027-03-14', 3, 9, 2, three, three + 6 * HOUR).at(-1), '2027-03-14T09:00 morning push+email+text', 'and before a launch at 3, 1 am');
  // November 7: 1 am comes twice, and the first one counts, once.
  const n7 = local('2027-11-07T07:00:00-08:00');
  assert.deepEqual(quiet('2027-11-07', 7, 13, 1, n7, n7 + 6 * HOUR), ['2027-11-04T15:00 first push+email+text', '2027-11-07T01:00 evening push+email+text', '2027-11-07T08:00 morning push+email+text']);
  // A text held over the change waits for 5 am by the clock on the wall.
  for (const [date, night, five] of [['2027-03-14', '2027-03-13T23:00:00-08:00', '2027-03-14T05:00:00-07:00'], ['2027-11-07', '2027-11-06T23:00:00-07:00', '2027-11-07T05:00:00-08:00']]) {
    const at = local(night), old = check(at - 4 * HOUR, {date}), sent = [{trip: 'trip-1', key: 'e', kind: 'evening', at: at - 4 * HOUR, segments: 2, found: old.state, channels: {push: 'accepted'}}];
    assert.equal(tripSchedule(check(at, {date, ...WORST}, {sent, member: BEN, savedAt: at - HOUR * 24 * 9})).messages.at(-1).textAt, local(five));
  }
});

test('the first of a month, and a trip over midnight', () => {
  const may = pacific('2027-05-01', 7);
  assert.deepEqual(quiet('2027-05-01', 7, 13, 5, may, may + 6 * HOUR).slice(1), ['2027-05-01T01:00 evening push+email+text', '2027-05-01T12:00 morning push+email+text'], 'the evening before is April 30');
  // 10 pm to 3 am: a return at or before the launch hour is the next day, and a warning at 2 am still comes.
  const night = {start: 22, end: 3}, {got, missed} = follow(every(pacific(FRI, 17), pacific('2027-04-04', 5)), at => at >= pacific('2027-04-04', 2) ? {...night, notices: [SCA]} : night, {member: {...ANN, morningHour: 20}, sent: [row(pacific(THU, 12), 'first', night)]});
  assert.deepEqual(short(got), ['Fri 18:00 evening push+email+text', 'Sat 20:00 morning push+email+text', 'Sun 02:00 warning push+email+text']); assert.deepEqual(missed, []);
  assert.equal(tripSpan({...state(night).trip, plan: null}, ZONE).end, pacific('2027-04-04', 3));
  // Launch at midnight: the usual morning hour is 10 pm the evening before.
  const twelve = pacific(DAY, 0); assert.deepEqual(quiet(DAY, 0, 6, 22, twelve, twelve + 6 * HOUR).slice(-2), ['2027-04-03T01:00 evening push+email+text', '2027-04-03T05:00 morning push+email+text']);
});

// ---- 8: a free trip after the first, a cancelled one ------------------------------------------------------------

test('a free trip after the first: warnings and failed checks, the evening message, no result and no morning message', () => {
  const only = {warningsOnly: true}, sent = [row(pacific(THU, 12), 'first', only)], member = {...ANN, plan: 'free'};
  const run = known => short(follow(every(pacific(FRI, 12), pacific(DAY, 14)), at => ({...only, ...known(at)}), {sent, member}).got);
  assert.deepEqual(run(() => WORST), ['Fri 18:00 evening push+email+text']);
  assert.deepEqual(run(at => at >= pacific(DAY, 1) ? {notices: [SCA]} : {}), ['Fri 18:00 evening push+email+text', 'Sat 01:00 warning push+email+text']);
  assert.deepEqual(run(at => ({alertsRead: at < pacific(FRI, 13)})).slice(0, 1), ['Fri 13:00 could-not-check push+email+text']);
});

test('a cancelled trip gets "stopped" by push and email, once, and nothing else', () => {
  const {got, missed} = follow(every(pacific(FRI, 17), pacific(DAY, 15)), () => ({notices: [SCA]}), {cancelled: true, sent: [row(pacific(THU, 12), 'first')]});
  assert.deepEqual([short(got), missed], [['Fri 17:00 stopped push+email'], []]); assert.equal(got[0].left.text, 'goes by push and email');
  assert.deepEqual(short(follow([pacific('2027-03-25', 12)], steady, {cancelled: true}).got), ['Thu 12:00 stopped push+email'], 'also before the watch began');
  assert.deepEqual(short(follow([pacific(DAY, 15)], steady, {cancelled: true}).got), [], 'not after the trip');
  assert.deepEqual(short(follow([pacific(FRI, 17)], steady, {cancelled: true, member: {...ANN, channels: ['text']}}).got), ['Fri 17:00 stopped text']);
});

// ---- 9: late, twice, after a gap ---------------------------------------------------------------------------------

test('the same check twice is one message, by its key; with the first still open it is none', () => {
  for (const [at, set] of [[pacific(THU, 12), {}], [pacific(FRI, 18), {}], [pacific(FRI, 19), {}], [pacific(DAY, 6), {}], [pacific(DAY, 3), {notices: [SCA]}]]) {
    const sent = at > pacific(FRI, 19) ? EVENING_IN : [], one = check(at, set, {sent}), two = check(at + MINUTE, set, {sent}), a = tripSchedule(one), b = tripSchedule(two);
    assert.ok(a.messages.length); assert.deepEqual(a.messages.map(m => m.key), b.messages.map(m => m.key)); assert.equal(new Set(a.messages.map(m => m.key)).size, a.messages.length);
    assert.deepEqual(tripSchedule({...two, sent: [...sent, ...record(one, a, () => 'open')]}), {messages: [], missed: []});
  }
  // Another warning while the first is open is other news.
  const at = pacific(FRI, 12), {got} = follow([at, at + 15 * MINUTE], when => ({notices: when === at ? [SCA] : [SCA, GALE]}), {sent: [row(pacific(THU, 12), 'first')], answer: () => 'open'});
  assert.equal(got.length, 2); assert.notEqual(got[0].key, got[1].key);
});

test('after a gap of hours each thing is said once, and nothing that is still true is left out', () => {
  // Checks stop at 4 pm on Friday and come back at 4 am: the evening message was missed, an advisory came, and it is almost his hour.
  const known = at => at < pacific(FRI, 20) ? {} : {...WORST, notices: [SCA]}, {got, missed} = follow([pacific(FRI, 16), ...every(pacific(DAY, 4), pacific(DAY, 14))], known, {sent: [row(pacific(THU, 12), 'first')], member: BEN});
  assert.deepEqual(short(got), ['Sat 04:00 missed push+email', 'Sat 04:00 evening push+email', 'Sat 05:00 missed text', 'Sat 05:00 evening text', 'Sat 06:00 morning push+email+text']);
  for (const m of got.filter(m => m.kind !== 'missed')) assert.match(m.message.full, /Small Craft Advisory[^]*ABOVE (?:your limits )?from about 9am/); assert.equal(missed.length, 1);
  // Back on the water: the advisory, by its name.
  assert.deepEqual(short(follow(every(pacific(DAY, 9), pacific(DAY, 14)), known, {sent: [...EVENING_IN, row(pacific(DAY, 6), 'morning')]}).got), ['Sat 09:00 warning push+email+text']);
});

// ---- a whole trip --------------------------------------------------------------------------------------------------

const WED = '2027-03-31', OUT = 6;
/** What is known at each moment of the made-up trip: Saturday April 3, 6 am to 1 pm, off Estero Bay. */
function story(at) {
  const noon = at - ((at - pacific(WED, 14)) % (24 * HOUR) + 24 * HOUR) % (24 * HOUR), trip = {start: OUT, end: 13, morroBay: true, water: 'Estero Bay', bar: bar(noon, 'No Restrictions', null, {readAt: at})};
  const over = [[pacific(WED, 22), {at: {9: {wind: 11}}}], [pacific(THU, 10), {}], [pacific(THU, 14), {forecast: false}], [pacific(THU, 15, 30), {}], [pacific(DAY, 3), WORST], [pacific(DAY, 8), {...WORST, bar: bar(pacific(DAY, 8), 'Restricted', '20 ft', {readAt: at})}],
    [pacific(DAY, 10), {...WORST, bar: bar(pacific(DAY, 8), 'Restricted', '20 ft', {readAt: at}), notices: [SCA]}]].filter(([from]) => at >= from).at(-1)?.[1] ?? {};
  return {...trip, ...over};
}
const PEOPLE = {'text, any hour': {...ANN, morningHour: 4}, 'text': {...BEN, morningHour: 5}, 'push and email': {...CAL, morningHour: 4}, 'free, not the first': {...BEN, morningHour: 4, plan: 'free'}};

test('a whole trip, every 15 minutes for 72 hours and until its end, for four members', t => {
  const from = pacific(WED, OUT) - HOUR, to = pacific(DAY, 14), table = new Map();
  for (const [name, member] of Object.entries(PEOPLE)) {
    const {got, missed} = follow(every(from, to), at => ({...story(at), ...member.plan === 'free' ? {warningsOnly: true} : {}}), {member});
    assert.deepEqual(missed, []); for (const m of got) { const line = table.get(m.at) ?? {}; line[name] = [...line[name] ?? [], `${m.kind}: ${m.channels.join(', ')}${m.textAt === null ? '' : ` (text at ${clockOf(m.textAt)})`}`]; table.set(m.at, line); }
    for (const m of got) for (const words of [m.message.text, m.message.full]) assert.doesNotMatch(words.replaceAll('before you go', ''), /\b(?:go|safe|clear)\b/i);
  }
  const lines = [...table].sort(([a], [b]) => a - b).map(([at, line]) => [clockOf(at), ...Object.keys(PEOPLE).map(name => (line[name] ?? ['']).join('; '))]);
  for (const line of [['When', ...Object.keys(PEOPLE)], ['---', '---', '---', '---', '---'], ...lines]) t.diagnostic(`| ${line.join(' | ')} |`);
  const all = 'push, email, text', two = 'push, email';
  assert.deepEqual(lines, [
    ['Wed 06:00', 'first: ' + all, 'first: ' + all, 'first: ' + two, 'first: ' + all],
    ['Wed 22:00', 'worse: ' + all, `worse: ${two} (text at Thu 05:00)`, 'worse: ' + two, ''],
    ['Thu 05:00', '', 'worse: text', '', ''],
    ['Thu 10:00', 'changed: ' + all, 'changed: ' + all, 'changed: ' + two, ''],
    ['Thu 14:00', 'could-not-check: ' + all, 'could-not-check: ' + all, 'could-not-check: ' + two, 'could-not-check: ' + all],
    ['Thu 15:30', 'resumed: ' + all, 'resumed: ' + all, 'resumed: ' + two, 'resumed: ' + all],
    ['Fri 18:00', 'evening: ' + all, 'evening: ' + all, 'evening: ' + two, 'evening: ' + all],
    ['Sat 03:00', 'worse: ' + all, `worse: ${two} (text at Sat 05:00)`, 'worse: ' + two, ''],
    ['Sat 04:00', 'morning: ' + all, '', 'morning: ' + two, ''],
    ['Sat 05:00', '', 'morning: ' + all, '', ''],
    ['Sat 08:00', 'restriction-out: ' + all, 'restriction-out: ' + all, 'restriction-out: ' + two, 'restriction-out: ' + all],
    ['Sat 10:00', 'warning: ' + all, 'warning: ' + all, 'warning: ' + two, 'warning: ' + all],
  ]);
});

test('every message names each way he did not get, with a reason', () => {
  for (const member of [ANN, BEN, CAL, {...BEN, channels: ['text']}]) for (const m of follow(every(pacific(FRI, 12), pacific(DAY, 12)), story, {member}).got) assert.deepEqual([...m.channels, ...Object.keys(m.left)].sort(), [...CHANNELS].sort());
});
