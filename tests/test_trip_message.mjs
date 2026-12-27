// The words of a watched trip's messages: the examples word for word, every text at its longest, what may never be said and what may never be left out. Made-up trips only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {KINDS, helpReply, messageFor, stopReply, tripMessage} from '../server/trip-message.ts';
import {CASES, assess, region} from './fixtures/hour-rule/trips.mjs';
import * as policy from '../server/alert-policy.ts';
import {DAY, DAY_TRIP, ENTRANCES, EXTRAS, FRIDAY_6PM, LAND_NOTICES, LONG_DAY, LONG_LINK, NIGHT_TRIP, NOTICES, RESULTS, SATURDAY_4AM, bar, longest, pacific, state} from './fixtures/trip-message/states.mjs';

const AVILA = {water: 'Off Avila', morroBay: false}, CALM = {base: {wind: 9, sea: 4.5}}, SCA = {event: 'Small Craft Advisory', until: pacific(DAY, 21)};
const RESTRICTED = {bar: bar(pacific('2027-04-02', 14), 'Restricted', '20 ft')}, CANNOT = "We can't call this trip within your limits";
const both = m => [m.text, m.full], calm = state(CALM);

// ---- the ten examples ---------------------------------------------------------------------

/** [case, kind, state, options, text, and where it differs from the first draft: the draft's words, why]. */
const EXAMPLES = [
  ['within all trip', 'evening', state({...AVILA, ...CALM}), {}, 'SkipperCast: Sat Apr 3, off Avila, 6am-1pm. WITHIN your limits all trip: wind 9 kt (yours 12), seas 4.5 ft (yours 6). Fog not checked. Rules: open when reviewed Mar 25, check CDFW. Planning aid: check NWS before you go. skippercast.com/t/8Kq2 Reply STOP to end'],
  ['within until, then above', 'evening', state({at: {11: {wind: 11}, 13: {wind: 14}}}), {}, 'SkipperCast: Sat Apr 3, off Estero Bay, 6am-1pm. WITHIN your limits until about 11am, ABOVE from about 1pm: wind 14 kt (yours 12). Coast Guard 2pm: no restrictions. Fog not checked. Rules: open when reviewed Mar 25, check CDFW. Planning aid: check NWS. skippercast.com/t/8Kq2 Reply STOP to end'],
  ['close, then above', 'evening', state({...AVILA, at: {7: {wind: 11}, 11: {wind: 14}}}), {}, 'SkipperCast: Sat Apr 3, off Avila, 6am-1pm. CLOSE to your limits from about 7am, ABOVE from about 11am: wind 14 kt (yours 12). Fog not checked. Rules: open when reviewed Mar 25, check CDFW. Planning aid: check NWS. skippercast.com/t/8Kq2 Reply STOP to end'],
  ['changed overnight', 'worse', state({at: {9: {wind: 17}}, fogUnchecked: false, now: SATURDAY_4AM}), {said: calm}, 'SkipperCast: CHANGED. Sat Apr 3, off Estero Bay, 6am-1pm. No longer within your limits: ABOVE from about 9am, wind 17 kt (yours 12). No Coast Guard bar report yet today. Check NWS before you go. skippercast.com/t/8Kq2 Reply STOP to end',
    ['No Coast Guard bar report yet today.', 'Coast Guard 2pm Fri: no restrictions.', 'after midnight yesterday\'s "no restrictions" is not repeated']],
  ['new advisory', 'warning', state({...CALM, notices: [SCA]}), {said: calm}, "SkipperCast: NWS Small Craft Advisory now covers Sat Apr 3, off Estero Bay, 6am-1pm. We can't call this trip within your limits. Read the NWS marine forecast. Planning aid. skippercast.com/t/8Kq2 Reply STOP to end"],
  ['entrance restricted for this boat', 'restriction', state({...CALM, ...RESTRICTED}), {said: calm}, "SkipperCast: Sat Apr 3, off Estero Bay, 6am-1pm. ENTRANCE: Coast Guard 2pm RESTRICTS boats 20 ft or less at Morro Bay (yours 18). We can't call this trip within your limits. Wind 9 kt (yours 12), seas 4.5 ft (yours 6). Fog not checked. Call Harbor Patrol or VHF 16. skippercast.com/t/8Kq2 Reply STOP to end",
    [" We can't call this trip within your limits. Wind", ' Wind', 'a blocked result says so']],
  ['restriction while out', 'restriction-out', state({...CALM, now: pacific(DAY, 10, 15), out: true, bar: bar(pacific(DAY, 10), 'Restricted', '20 ft')}), {said: calm}, 'SkipperCast: ENTRANCE: Coast Guard 10am RESTRICTS boats 20 ft or less at Morro Bay (yours 18). Call Harbor Patrol or VHF 16 before coming in. skippercast.com/t/8Kq2 Reply STOP to end',
    ['ENTRANCE: Coast Guard 10am RESTRICTS boats 20 ft or less at Morro Bay (yours 18).', 'Coast Guard 10am now RESTRICTS boats 20 ft or less at Morro Bay entrance (yours 18).', 'the entrance has one sentence everywhere, that of server/bar-report.ts']],
  ['could not check', 'could-not-check', state({forecast: false}), {said: calm}, "SkipperCast: we could NOT check Sat Apr 3, off Estero Bay, 6am-1pm: our forecast is late. Treat this trip as unchecked and read the NWS marine forecast. We'll message you when we can check. skippercast.com/t/8Kq2 Reply STOP to end"],
  ['kayak, numbers only', 'evening', state({mode: 'kayak', water: 'Port San Luis', morroBay: false, start: 7, end: 11, base: {wind: 9, gust: 13, sea: 5}, period: 14, fogUnchecked: false, notices: [{event: 'High Surf Advisory', until: pacific(DAY, 15)}]}), {}, "SkipperCast: Sat Apr 3, Port San Luis by kayak, 7-11am. NWS HIGH SURF ADVISORY to Sat 3pm. Wind 9 kt, gusts 13, seas 5 ft at 14 s. We aren't checking your limits, or surf at your launch. Check NWS. skippercast.com/t/8Kq2 Reply STOP to end"],
  ['warnings only, evening', 'evening', state({...AVILA, warningsOnly: true}), {}, "SkipperCast: Sat Apr 3, off Avila, 6am-1pm. As of 6pm, NWS has no warning or advisory posted for your trip. We aren't checking your limits. Read the NWS marine forecast. skippercast.com/t/8Kq2 Reply STOP to end"],
];

test('the ten examples, word for word; three differ from the draft, each in one sentence', () => {
  for (const [name, kind, s, options, text] of EXAMPLES) { const m = tripMessage(kind, s, options); assert.equal(m.text, text, name); assert.deepEqual([m.dropped, m.segments], [[], 2], name); }
  for (const [name, , , , text, change] of EXAMPLES) if (change) assert.equal(text.split(change[0]).length, 2, name + ': the changed words stand once');
  assert.equal(EXAMPLES.filter(e => e[5]).length, 3);
});

// ---- every text at its longest ------------------------------------------------------------

const BLOCKING = ['length', 'no length held', 'all boats', 'closed', 'unreadable'], WATCH = ['first', 'evening', 'evening, no overnight texts', 'morning', 'changed', 'worse', 'resumed', 'warning', 'restriction', 'restriction-out', 'could-not-check'];
/** One thing on top of a plain trip: an entrance, a warning, or a line of EXTRAS. */
const ADDED = {nothing: {}, ...Object.fromEntries(Object.keys(ENTRANCES).filter(e => e !== 'no restrictions').map(e => ['entrance: ' + e, {entrance: e}])),
  'a warning': {notices: NOTICES.one}, 'two warnings': {notices: NOTICES.two}, ...Object.fromEntries(Object.keys(EXTRAS).map(e => [e, {extras: [e]}]))};
const kept = new Map(), build = given => { const key = JSON.stringify(given); if (!kept.has(key)) kept.set(key, longest({...given, trip: given.night ? NIGHT_TRIP : DAY_TRIP})); return kept.get(key); };
const SAID = {none: null, within: build({}), close: build({result: 'close'})}, UNREAD = build({extras: ['alerts not read']});
const merge = (a, b) => ({...a, ...b, extras: [...a.extras ?? [], ...b.extras ?? []]});

/** A case per kind, result, day or overnight trip, last message and what is added. Kinds that need a reason get it. */
function* watched(added, {nights = [false, true], saids = Object.keys(SAID), results = Object.keys(RESULTS), names = WATCH, out = false} = {}) {
  for (const name of names) for (const [what, extra] of Object.entries(added)) for (const result of results) for (const night of nights) for (const last of saids) {
    const kind = name.split(',')[0], given = {...merge({}, extra), result, night, out, morning: kind === 'morning'};
    if (kind === 'first' ? last !== 'none' : ['changed', 'worse', 'resumed'].includes(kind) && last === 'none' || kind === 'resumed' && last === 'close') continue;
    if (kind === 'warning') given.notices ??= NOTICES.one;
    if (kind.startsWith('restriction') && !BLOCKING.includes(given.entrance)) given.entrance = 'length';
    if (kind === 'could-not-check') given.extras = [...new Set([...given.extras, 'hours missing'])];
    const options = {said: kind === 'resumed' ? UNREAD : SAID[last], noOvernight: name !== kind}, s = build(given);
    yield {name, kind, what, result, s, options, given, m: tripMessage(kind, s, options), label: [name, what, result, night ? 'overnight' : 'day', last, out ? 'on the water' : 'ashore'].join(' | ')};
  }
}
/** What `messageFor` can call for on the water. */
const AT_SEA = {names: ['first', 'resumed', 'warning', 'restriction-out', 'could-not-check'], out: true};
const MODES = {kayak: {mode: 'kayak'}, shore: {mode: 'shore'}, dive: {mode: 'dive'}, charter: {mode: 'charter'}, 'no limit set': {limits: {}}, 'warnings only': {warningsOnly: true}};
/** The trips without a result, numbers or only warnings: with every entrance, or with one or two notices. */
function* unjudged() {
  for (const [what, mode] of Object.entries(MODES)) for (const name of ['first', 'evening', 'evening, no overnight texts', 'resumed', 'warning', 'restriction', 'restriction-out', 'could-not-check']) for (const entrance of Object.keys(ENTRANCES)) for (const count of Object.keys(LAND_NOTICES)) for (const night of [false, true]) {
    const kind = name.split(',')[0];
    if (count !== 'none' && !(kind.startsWith('restriction') ? entrance === 'length' : entrance === 'no restrictions') || kind === 'warning' && count === 'none' || kind.startsWith('restriction') && (!BLOCKING.includes(entrance) || mode.mode === 'shore')) continue;
    const s = build({entrance, notices: LAND_NOTICES[count], night, ...mode, ...kind === 'could-not-check' ? {alertsRead: false} : {}});
    const options = {said: kind === 'resumed' ? UNREAD : null, noOvernight: name !== kind}, group = what === 'warnings only' ? what : 'numbers only', thing = count === 'one' ? 'a warning' : count === 'two' ? 'two warnings' : entrance === 'no restrictions' ? 'nothing' : 'entrance: ' + entrance;
    yield {name, kind, what: group + ', ' + thing, s, options, given: {entrance}, m: tripMessage(kind, s, options), label: [name, what, entrance, count, night].join(' | ')};
  }
}
const SINGLE = [...watched(ADDED), ...watched(ADDED, AT_SEA)], PLAIN_MODES = [...unjudged()];
const ALONE = ['stopped', 'missed', 'withdrawn', 'ended'];   // they say nothing of the forecast
const FIXED = ALONE.flatMap(kind => [false, true].flatMap(night => ['evening', 'morning'].map(which => { const s = build({night}), options = {missed: {which, remedy: 'x'.repeat(44) + '.'}, refund: true}; return {name: kind, kind, what: which, s, options, given: {}, m: tripMessage(kind, s, options), label: kind + which}; })));
// Two things at once, on the overnight trip that was called within: for what is said, not for how long it is.
const names = Object.keys(ADDED).slice(1), PAIRS = {};
for (const [i, a] of names.entries()) for (const b of names.slice(i + 1)) if (!(a.startsWith('entrance') && b.startsWith('entrance')) && !(a.includes('warning') && b.includes('warning')) && !(a.startsWith('season') && b.startsWith('season')) && !(a.includes('blank') && (b.includes('blank') || b === 'chop not reported'))) PAIRS[a + ' + ' + b] = merge(ADDED[a], ADDED[b]);
const SOME = {nights: [true], saids: ['none', 'within'], results: ['within', 'until, above', 'close, above', 'above']}, DOUBLE = [...watched(PAIRS, SOME), ...watched(PAIRS, {...SOME, ...AT_SEA})];
const ALL = [...SINGLE, ...DOUBLE, ...PLAIN_MODES, ...FIXED];

/** Counted here on its own: one text holds 160 characters, a part of a longer one 153. */
const counted = n => n <= 160 ? 1 : n <= 306 ? 2 : n <= 459 ? 3 : 4;
test('two segments, and a third only when nothing is left that may go; never more, with one or two things on top of a plain trip', t => {
  const seen = {}, thirds = list => list.filter(c => c.m.segments === 3).length;
  // A failed check is itself a thing on top. Beside two others it makes three, and only then may a text here be longer.
  const over = [];
  for (const {name, kind, what, m, label} of ALL) {
    if (kind === 'could-not-check' && what.includes(' + ') && !/hours missing|alerts not read/.test(what)) { if (m.text.length > 459) over.push(m.text.length); }
    else assert.ok(m.text.length <= 459, `${label}: ${m.text.length}\n${m.text}`);
    assert.equal(m.segments, counted(m.text.length), label);
    seen[name] = (seen[name] ?? 0) + 1;
  }
  assert.ok(Object.values(seen).every(n => n >= 4) && new Set(ALL.map(c => c.kind)).size === KINDS.length, 'every kind is there');
  assert.ok(thirds(ALL) > 1000, 'the third segment is really tried');
  assert.deepEqual([over.length, Math.max(...over)], [24, 480], 'a restriction, our hazardous estimate and a failed check');
  t.diagnostic(`${ALL.length} longest texts, ${thirds(ALL)} take a third segment; of the ${DOUBLE.length} with two things at once ${thirds(DOUBLE)}. The longest has ${Math.max(...ALL.map(c => c.m.text.length))} characters`);
});

test('the count of segments turns at 160, 306 and 459 characters, and a text gives something up at 307', () => {
  const missed = n => tripMessage('missed', calm, {missed: {which: 'evening', remedy: 'x'.repeat(n)}}), base = missed(1).text.length - 1;
  for (const [length, segments] of [[306, 2], [307, 3], [459, 3], [460, 4]]) { const m = missed(length - base); assert.equal(m.text.length, length); assert.equal(m.segments, segments, String(length)); }
  const help = n => helpReply({helpAt: 'x'.repeat(n)}), start = help(1).text.length - 1;
  for (const [length, segments] of [[306, 2], [307, 3]]) assert.deepEqual([help(length - start).text.length, help(length - start).segments], [length, segments]);
  const short = n => tripMessage('restriction-out', state({...CALM, now: pacific(DAY, 10, 15), out: true, bar: bar(pacific(DAY, 10), 'Closed'), link: 'x'.repeat(n)})), least = short(1).text.length - 1;
  for (const [length, segments] of [[160, 1], [161, 2]]) assert.deepEqual([short(length - least).text.length, short(length - least).segments], [length, segments]);
  const evening = n => tripMessage('evening', state({...CALM, link: 'x'.repeat(n)})), plain = evening(1).text.length - 1;
  assert.deepEqual([evening(306 - plain).text.length, evening(306 - plain).dropped], [306, []]); assert.deepEqual(evening(307 - plain).dropped, ['rules']);
});

test('more at once than three segments hold: whole and counted, nothing that may never go is lost', () => {
  const s = build({night: true, result: 'above', entrance: 'no length held', notices: NOTICES.two, extras: ['our estimate hazardous', 'season not confirmed', 'fog and storms forecast', 'two limits blank']}), {text, segments, dropped} = tripMessage('evening', s, {noOvernight: true});
  for (const words of [...NOTICES.two.map(n => n.event), s.assessment.entrance.text, 'HAZARDOUS', 'NOT CONFIRMED', 'Forecast fog', 'ABOVE', 'Not judged: gusts, chop.', 'No overnight texts', LONG_LINK, 'Reply STOP to end']) assert.ok(text.includes(words), words);
  assert.ok(text.length > 459 && segments === Math.ceil(text.length / 153) && dropped.includes('first number'), text);
});

test('a text over two segments has given up everything that may go, and only then', () => {
  const ORDER = ['rules', 'number', 'chop', 'nears', 'first number'], signs = {rules: /Rules: open/, chop: /chop not reported/i, nears: /Forecast nears/, 'first number': /\(yours [\d.]+\)(?! at)|\d kt|\d ft \(/};
  for (const {m, label, s, kind} of ALL) {
    assert.deepEqual(m.dropped, ORDER.filter(x => m.dropped.includes(x)), label);
    const body = m.text.replaceAll(s.assessment.entrance?.text ?? '-', '').replace(/Buoy [^.]*(?:\.\d[^.]*)*\./, '');
    for (const [what, sign] of Object.entries(signs)) {
      if (m.dropped.includes(what)) assert.doesNotMatch(body, sign, label);
      if (m.text.length > 306 && !ALONE.includes(kind)) assert.doesNotMatch(body, sign, label + ': a third segment, and still has ' + what);
    }
  }
  // Nothing goes while there is room, and no more than needed.
  assert.deepEqual(tripMessage('evening', calm).dropped, []);
  const near = {7: {wind: 11, gust: 17}, 11: {wind: 14, gust: 20, sea: 6.6}}, dropped = (set, options) => tripMessage('evening', state({at: near, ...set}), options).dropped;
  assert.deepEqual(dropped({}), ['rules']);
  assert.deepEqual(dropped({link: LONG_LINK, base: {chop: null}}), ['rules', 'number']);
  assert.deepEqual(dropped({notices: [SCA], base: {chop: null}}, {noOvernight: true}), ['rules', 'number', 'chop', 'nears']);
});

test('only characters of the plain text alphabet, and no gaps in the words', () => {
  const GSM = /^[@£$¥èéùìòÇ\nØøÅåΔ_ΦΓΛΩΠΨΣΘΞ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà]+$/;
  for (const {m, label} of ALL) for (const words of both(m)) { assert.match(words, GSM, label); assert.doesNotMatch(words, /undefined|null|NaN|\[object|\.\.|: \.|, \.| {2}|Infinity/, label); }
  for (const {m, label} of ALL) assert.ok(m.full.length < 1600, label + ': a notification holds 1,600');
});

// ---- what may never be said ---------------------------------------------------------------

test('no "go", "safe" or "clear", except in "before you go"', () => {
  for (const {m, label} of [...ALL, ...EXAMPLES.map(([label, kind, s, o]) => ({label, m: tripMessage(kind, s, o)}))]) for (const words of both(m)) assert.doesNotMatch(words.replaceAll('before you go', ''), /\b(?:go|safe|safely|clear)\b/i, label);
});

/** "We can't call this trip within your limits" and "No longer within your limits" deny it; anything else promises. */
const promises = words => /\b(?:within|close)\b/i.test(words.replaceAll(CANNOT, '').replaceAll('No longer within your limits', ''));
test('each block alone takes "within" and "close" out of both forms, in every kind of message and every row of the hour rule', () => {
  const BLOCKS = {'an NWS notice': {notices: NOTICES.one}, ...Object.fromEntries([...BLOCKING, 'report out for a day'].map(e => ['Coast Guard: ' + e, {entrance: e}])), 'our estimate hazardous': {extras: ['our estimate hazardous']},
    'hours missing': {extras: ['hours missing']}, 'alerts not read': {extras: ['alerts not read']}, 'no forecast': {forecast: false}, ...Object.fromEntries(Object.entries(MODES).map(([k, v]) => [k, v])), 'the safety stop': {halted: true}};
  let n = 0, promised = 0;
  for (const [block, given] of Object.entries(BLOCKS)) for (const result of block === 'no forecast' ? ['within'] : Object.keys(RESULTS)) for (const kind of KINDS) for (const said of [null, SAID.within, SAID.close]) {
    const {halted, ...set} = given, made = build({result, ...set}), s = halted ? {...made, assessment: policy.withheld(made.assessment)} : made;
    if (kind.startsWith('restriction') && s.assessment.entrance?.kind !== 'restricted' || kind === 'warning' && !s.notices.length) continue;
    for (const words of both(tripMessage(kind, s, {said}))) { n++; assert.ok(!promises(words), [block, result, kind, words].join('\n')); }
  }
  // The same trips without a block do promise, so the check above can fail.
  for (const result of ['within', 'until', 'until, above', 'until, then above', 'close', 'close, above']) for (const kind of ['first', 'evening', 'morning', 'resumed']) for (const words of both(tripMessage(kind, build({result})))) { promised++; assert.ok(promises(words)); assert.match(words, /Planning aid.*\bNWS\b/s); }
  assert.ok(n > 2500 && promised === 48, String(n));
});

// ---- what may never be left out -----------------------------------------------------------

/** The three texts that are news, not a state. */
const NEWS = ['warning', 'restriction-out', 'could-not-check'], HARBOR = 'Call Harbor Patrol or VHF 16', clock = h => `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}`;
/** "Forecast fog about 7am, thunderstorms about 10am.", or null when neither is forecast. */
const forecast = s => { const list = [['fog', s.fogAt], ['thunderstorms', s.stormAt]].filter(([, t]) => t !== null).map(([what, t]) => `${what} about ${clock(policy.localHour(t, s.zone))}`); return list.length ? `Forecast ${list.join(', ')}.` : null; };
/** The one rule: everything known that speaks against the trip, in the order it is said. [what, its words, what a text over two segments gives up of it]. */
function against(s) {
  const {call, entrance, legal} = s.assessment, plain = call.blocks.includes('numbers-only'), judged = !plain && !s.warningsOnly, at = t => clock(policy.localHour(t, s.zone));
  return [
    ...s.notices.map(({event}) => ['a warning', plain ? event.toUpperCase() : event]),
    ...entrance?.blocks ? [['the entrance', entrance.text]] : [],
    ...entrance && entrance.estimate.hazardous !== null && !s.warningsOnly ? [['our estimate', 'our estimate reads HAZARDOUS from about ' + at(entrance.estimate.hazardous) + '.']] : [],
    ...!s.warningsOnly && ['closed', 'unverified'].includes(legal) ? [['the season', legal === 'closed' ? 'SEASON CLOSED' : 'Season NOT CONFIRMED']] : [],
    ...!s.warningsOnly && forecast(s) ? [['the weather', forecast(s)]] : [],
    ...judged && call.passing !== null ? [['the hour over a limit', new RegExp('(?:limits|WITHIN|CLOSE|ABOVE) (?:from|until) about ' + at(call.near)), 'nears'], ['its number', 'ind 38 kt (yours 22)', 'first number']] : [],
    ...!s.warningsOnly && call.unchecked.length ? [['unchecked', new RegExp('(?:[Nn]ot check(?:ed:)?|no forecast for) ' + at(call.unchecked[0]))]] : [],
    ...s.alertsRead ? [] : [['unchecked', /e can't read the NWS alerts|could NOT check official warnings/]],
  ];
}
const found = (words, what) => typeof what === 'string' ? words.indexOf(what) : words.search(what);
/** Everything at once, for the three news texts. */
const MANY = NEWS.flatMap(kind => ['no restrictions', 'length', 'closed'].flatMap(entrance => [[], ['season closed'], ['season not confirmed']].flatMap(season => [[], ['our estimate hazardous']].flatMap(hazard => [[], ['hours missing'], ['alerts not read'], ['hours missing', 'alerts not read']].flatMap(open => [[], ['fog and storms forecast']].flatMap(weather => Object.keys(RESULTS).filter(() => (kind !== 'restriction-out' || entrance !== 'no restrictions') && (kind !== 'could-not-check' || open.length)).map(result => {
  const s = build({night: true, result, entrance, notices: NOTICES.one, out: kind === 'restriction-out', extras: [...season, ...hazard, ...open, ...weather, 'one limit blank']}), options = {said: SAID.within};
  return {kind, s, m: tripMessage(kind, s, options), label: [kind, entrance, ...season, ...hazard, ...open, ...weather, result].join(' | ')};
})))))));

test('a news text: the news, then everything known against the trip, in order; nothing only unknown or harmless', () => {
  const own = {warning: 'a warning', 'restriction-out': 'the entrance', 'could-not-check': 'unchecked'}, seen = {};
  for (const {kind, s, m, label} of [...SINGLE, ...DOUBLE, ...PLAIN_MODES, ...MANY].filter(c => NEWS.includes(c.kind))) {
    let last = found(m.text, kind === 'could-not-check' ? /e could NOT check/ : against(s).find(([what]) => what === own[kind])[1]);
    assert.ok(last >= 0 && last < 80, label + ': the news leads\n' + m.text);
    for (const [what, words, less] of against(s)) {
      const at = found(m.text, words); seen[kind + ', ' + what] = true;
      if (at < 0 && m.dropped.includes(less)) continue;
      assert.ok(at >= 0, label + '\n' + what + ': ' + words + '\n' + m.text);
      if (what === own[kind] || what === 'its number') continue;
      // The result opens with ABOVE; beside an unchecked hour its own hour comes last, as in every other message.
      const place = what === 'the hour over a limit' && s.assessment.call.result === 'above' ? m.text.indexOf('ABOVE') : at;
      assert.ok(place > last, label + '\n' + what + ' is out of order\n' + m.text); last = place;
    }
    assert.doesNotMatch(m.text, /Fog not checked|Not judged|Rules: open|\bWITHIN\b|\bCLOSE\b|not reported|No entrance estimate|Long swell|SEASON RESTRICTED/, label);
    const {entrance} = s.assessment; if (entrance && !entrance.blocks) assert.ok(!m.text.includes(entrance.text), label + '\n' + m.text);
  }
  assert.equal(Object.keys(seen).length, 24, 'each of the three has met each of the eight');
});

test('our hazardous estimate never stands without "Call Harbor Patrol or VHF 16", once, in any text and any full form', () => {
  let n = 0;
  for (const {kind, m, label} of [...ALL, ...MANY]) for (const words of both(m)) if (words.includes('HAZARDOUS')) { n++; assert.equal(words.split(HARBOR).length, 2, label + '\n' + words); }
  for (const kind of NEWS) assert.ok(MANY.some(c => c.kind === kind && c.m.text.includes('HAZARDOUS')), kind);
  assert.ok(n > 5000, String(n));
});

test('forecast fog and thunderstorms: the same sentence once, in every text and full form of a trip that is told of them, and in no other', () => {
  for (const {kind, s, m, label} of [...ALL, ...MANY]) for (const words of both(m)) assert.equal(words.split(/Forecast (?:fog|thunderstorms)/).length - 1, forecast(s) && !s.warningsOnly && !ALONE.includes(kind) ? 1 : 0, label + '\n' + words);
  // Each alone and both, for every way to fish: a news text has it exactly when the evening text has it, behind the season and before the result.
  for (const [what, mode] of Object.entries({boat: {}, ...MODES})) for (const [set, sentence] of [[{fogAt: 7}, 'Forecast fog about 7am.'], [{stormAt: 10}, 'Forecast thunderstorms about 10am.'], [{fogAt: 7, stormAt: 10}, 'Forecast fog about 7am, thunderstorms about 10am.']]) {
    const s = kind => state({...mode, ...set, ...RESTRICTED, legal: 'closed', notices: [SCA], alertsRead: false, ...kind === 'restriction-out' ? {now: pacific(DAY, 6, 15), out: true} : {}}), told = what !== 'warnings only';
    // From shore there is no entrance to restrict.
    for (const kind of ['evening', ...NEWS].filter(k => what !== 'shore' || k !== 'restriction-out')) for (const [form, words] of Object.entries(tripMessage(kind, s(kind))).slice(0, 2)) {
      const label = [what, kind, form, words].join('\n'); assert.equal(words.includes(sentence), told, label);
      if (told) assert.match(words, new RegExp('SEASON CLOSED: check CDFW\\.\\s' + sentence.replaceAll('.', '\\.') + "\\s(?:We can't call|Could not check|We aren't checking|Treat this trip|Wind )"), label);
    }
  }
});

test('what may never go is in every text, and the full form has all of it', () => {
  // What speaks against the trip is in every text. A news text says no more of the state than that; any other text, and every full form, says all of it.
  const hourly = {within: [], until: ['near'], 'until, above': ['near', 'passing'], 'until, then above': ['near'], close: ['early'], 'close, above': ['early', 'near'], above: ['early']};
  for (const {kind, name, s, m, label, result, given, options} of [...SINGLE, ...DOUBLE, ...PLAIN_MODES]) for (const form of ['text', 'full']) {
    const words = m[form], has = (x, why) => assert.ok(words.includes(x), `${label}\n${why}: ${x}\n${words}`), full = form === 'full', whole = full || !NEWS.includes(kind), {call, entrance, legal} = s.assessment, numbersOnly = call.blocks.includes('numbers-only');
    has(LONG_LINK, 'the link');
    if (!full) assert.ok(words.startsWith('SkipperCast: ') && words.endsWith(' Reply STOP to end'), label);
    for (const [what, part, less] of against(s)) assert.ok(found(words, part) >= 0 || !full && m.dropped.includes(less), `${label}\n${what}: ${part}\n${words}`);
    if (s.warningsOnly || numbersOnly) has("We aren't checking your limits", 'nothing is judged');
    // The example on the water names neither the trip nor the call: he is out there.
    if (full || kind !== 'restriction-out') {
      has('Wed Oct 13, ' + (['kayak', 'shore', 'dive', 'charter'].includes(s.trip.travel_mode) ? '' : 'off ') + 'Point Estero', 'the trip');
      if (s.warningsOnly || numbersOnly) { /* said above */ }
      else if (call.result === null) has(kind === 'could-not-check' && !full ? 'Treat this trip as unchecked' : CANNOT, 'why there is no result');
      else { has({within: 'WITHIN', until: 'WITHIN', 'until, above': 'WITHIN', 'until, then above': 'WITHIN', close: 'CLOSE', 'close, above': 'CLOSE', above: 'ABOVE'}[call.result === 'above' ? 'above' : result], 'the result');
        if (!call.blocks.includes('unchecked')) for (const key of hourly[result]) has('about ' + clock(given.night ? NIGHT_TRIP.hours[key] : DAY_TRIP.hours[key]), 'its hour');
        if (call.result !== 'above') has('Planning aid', 'within or close'); }
    }
    if (whole && !s.warningsOnly) {
      if (s.fogAt === null) has('Fog not checked.', 'fog'); else { has('Forecast fog about ', 'fog'); assert.ok(!words.includes('Fog not checked'), label); }
      if (legal === 'restricted') has('SEASON RESTRICTED', 'the season');
      for (const key of s.assessment.not_judged ?? []) assert.match(words, new RegExp(`Not judged[^.]*: [^.]*${{gust: 'gusts', chop: 'chop'}[key]}`), label);
      if (s.period >= 15) has('Long swell: watch shallow reef.', 'long swell');
    }
    if (whole && entrance) has(entrance.text, 'the entrance');
    if (name !== kind) has('No overnight texts: recheck NWS before you go.', 'the no-overnight line');
    if (kind === 'morning') has('uoy 10:30am: 10.9 ft at 13 s', 'the buoy');
    if (kind === 'could-not-check') has("We'll message you when we can check.", 'that we come back');
    assert.match(words, /\bNWS\b|Harbor Patrol/, label + ': where to check');
    if (full && !s.warningsOnly) { for (const k of ['wind', 'gusts', 'seas']) assert.match(words, new RegExp(k + ' [\\d.]+ (?:kt|ft)', 'i'), label); if (legal === 'reviewed season') has('Rules: open when reviewed Sep 25, check CDFW.', 'the rules'); }
    if (full && s.assessment.values.chop === null && !numbersOnly && s.assessment.chop_limit !== undefined) assert.match(words, /chop not reported/i, label);
    // An earlier "within" that no longer stands is taken back in words.
    if (full && !numbersOnly && !s.warningsOnly && call.result === null && [SAID.within, SAID.close].includes(options.said)) has('Our earlier call is withdrawn.', 'the call taken back');
    if (!numbersOnly && !s.warningsOnly && ['evening', 'morning', 'worse'].includes(kind) && options.said && result !== 'within' && options.said === SAID.within) assert.match(words, /No longer within your limits|Worse than we said|We can't call this trip/, label);
  }
});

test('the order: official warnings, the call taken back, the entrance, the season, the result', () => {
  const s = build({result: 'above', entrance: 'length', notices: NOTICES.one, extras: ['our estimate hazardous', 'season closed', 'fog and storms forecast']});
  for (const kind of ['evening', 'morning', 'worse']) for (const words of both(tripMessage(kind, s, {said: SAID.within}))) {
    const at = ['NWS Hurricane', 'No longer within your limits.', 'ENTRANCE: Coast Guard', 'ENTRANCE: our estimate', 'SEASON CLOSED', 'Forecast fog about', 'ABOVE'].map(x => words.indexOf(x));
    assert.ok(at.every((n, i) => n >= 0 && (!i || n > at[i - 1])), kind + ' ' + at + '\n' + words);
  }
  // Blocked: the reason, "We can't call", the numbers, and the hour the forecast nears a limit; never the passing hour alone.
  const {full} = tripMessage('evening', build({result: 'until, above', notices: NOTICES.one}));
  assert.match(full, /NWS Hurricane[^]*\nWe can't call this trip within your limits\.\nWind 38 kt \(yours 22\)[^]*\nForecast nears or passes your limits from about 10pm\./i); assert.doesNotMatch(full, /ABOVE|about 11pm/);
  // The report that has been out for a day opens too. A failed check is the news of its message, so a known warning comes right after it.
  assert.match(tripMessage('evening', build({entrance: 'report out for a day'})).text, /pm\. Entrance: not checked, call Harbor Patrol\. We can't call/);
  for (const words of both(tripMessage('could-not-check', state({forecast: false, notices: [SCA]})))) assert.match(words, /^(?:SkipperCast: )?[Ww]e could NOT check [^.]*: our forecast is late\.\sNWS Small Craft Advisory(?: to Sat 9pm)?\./);
});

// ---- numbers, blank limits, fog ------------------------------------------------------------

test('numbers: worst first, only the near ones in a text, and never rounded back under the limit', () => {
  const figures = (set, form = 'text') => /(?:: |, |\. |\n)((?:wind|gusts|seas|chop) \d.*?)\.(?: |\n)/i.exec(tripMessage('evening', state({...AVILA, ...set}))[form])[1];
  assert.equal(figures({at: {7: {wind: 11}, 9: {sea: 6.6, gust: 27}}}), 'gusts 27 kt (yours 18), seas 6.6 ft (yours 6), wind 11 kt (yours 12)');
  assert.equal(figures({at: {9: {chop: 1.5, wind: 13}}}), 'chop 1.5 ft (yours 1), wind 13 kt (yours 12)');
  assert.equal(figures({at: {9: {wind: 12.4}}}), 'wind 12.4 kt (yours 12)'); assert.equal(figures({at: {9: {sea: 6.04}}}), 'seas 6.1 ft (yours 6)'); assert.equal(figures({at: {9: {wind: 14.6}}}), 'wind 15 kt (yours 12)');
  assert.equal(figures({at: {9: {wind: 14}}}, 'full'), 'wind 14 kt (yours 12), gusts 7 kt (yours 18), seas 3 ft (yours 6), chop 0.5 ft (yours 1)');
  // 9 knots is 3 under: not near. Without a near number, wind and seas; without those limits, gusts.
  assert.equal(figures(CALM), 'wind 9 kt (yours 12), seas 4.5 ft (yours 6)'); assert.equal(figures({limits: {gust: 18}}), 'gusts 7 kt (yours 18)');
  // Long swell brings the seas with their period, near or not; a shorter one is not said.
  assert.equal(figures({at: {9: {wind: 14}}, period: 15.2}), 'wind 14 kt (yours 12), seas 3 ft at 15 s (yours 6)'); assert.doesNotMatch(tripMessage('evening', state({period: 14.9})).full, / at \d+ s|Long swell/);
});

test('a blank limit is named and never judged, a missing chop reading is said', () => {
  const gale = tripMessage('evening', state({...AVILA, limits: {gust: 18, sea: 6}, base: {wind: 40}}));
  assert.match(gale.text, /WITHIN your limits all trip: seas 3 ft \(yours 6\)\. Fog not checked\. Not judged: wind, chop\./); assert.match(gale.full, /wind 40 kt[,.]/); assert.match(gale.full, /\nNot judged, no limit set: wind, chop\.\n/);
  assert.match(tripMessage('evening', state({...AVILA, base: {chop: null}})).text, /seas 3 ft \(yours 6\), chop not reported\./);
  assert.match(tripMessage('evening', state({...AVILA, at: {8: {chop: null}}})).text, /, chop not reported for every hour\./);
  assert.doesNotMatch(tripMessage('evening', state({limits: {wind: 12, sea: 6}, base: {chop: null}})).full, /not reported/, 'no chop limit, no word about its readings');
  assert.match(tripMessage('evening', state({limits: {}})).text, /We aren't checking your limits: you set none\./);
});

test('forecast fog and thunderstorms stand right before the result, with their hour; "not checked" only when it was not', () => {
  for (const [set, words] of [[{fogAt: 8}, 'Forecast fog about 8am.'], [{stormAt: 10}, 'Forecast thunderstorms about 10am.'], [{fogAt: 8, stormAt: 10}, 'Forecast fog about 8am, thunderstorms about 10am.']]) for (const [at, result] of [[{}, 'WITHIN'], [{7: {wind: 11}}, 'CLOSE']])
    for (const form of both(tripMessage('evening', state({at, ...set})))) { assert.match(form, new RegExp(words.replaceAll('.', '\\.') + `\\s${result} `)); assert.equal(form.includes('Fog not checked'), set.fogAt === undefined); }
  assert.doesNotMatch(tripMessage('evening', state({fogUnchecked: false})).full, /fog/i);
  assert.match(tripMessage('evening', state({forecast: false})).text, /Could not check this trip: our forecast is late\..*Fog not checked\./);
});

test('could not check: why, which hours, and an hour over a limit is still said', () => {
  const text = set => tripMessage('could-not-check', state(set), {said: calm}).text;
  assert.match(text({at: {10: {wind: null}, 11: {sea: null}}, alertsRead: false}), /: no forecast for 10-11am and we can't read the NWS alerts\. Treat/);
  assert.match(text({alertsRead: false}), /: we can't read the NWS alerts\. Treat/);
  assert.match(text({at: {9: {wind: 15}, 10: {wind: null}}}), /check all of Sat Apr 3.*ABOVE your limits from about 9am: wind 15 kt \(yours 12\)\. Not checked: 10am\. Read the NWS/);
  const out = tripMessage('restriction-out', state({warningsOnly: true, ...RESTRICTED, out: true}), {said: state({warningsOnly: true})});
  assert.match(out.text, /RESTRICTS boats 20 ft or less at Morro Bay \(yours 18\)\. Call Harbor Patrol or VHF 16 before coming in\. We aren't checking your limits\. skippercast/);
  for (const words of both(out)) assert.equal(words.split("We aren't checking your limits").length, 2);
  assert.match(tripMessage('could-not-check', state({warningsOnly: true, alertsRead: false})).text, /we could NOT check official warnings for Sat Apr 3.*We aren't checking your limits\. Read/);
  const gap = {warningsOnly: true, at: {10: {wind: null}}};
  for (const words of both(tripMessage('could-not-check', state(gap)))) { assert.match(words, /ould NOT check the forecast for Sat Apr 3/); assert.doesNotMatch(words, /official warnings for|WITHIN|ABOVE|CLOSE|\bkt\b/); }
  assert.match(tripMessage('evening', state(gap)).text, /Could not check this trip: no forecast for 10am\./); assert.match(tripMessage('could-not-check', state({...gap, alertsRead: false})).full, /could NOT check official warnings or the forecast for Sat/);
  assert.match(tripMessage('could-not-check', state({...gap, notices: [SCA]})).full, /Small Craft Advisory/); assert.doesNotMatch(tripMessage('could-not-check', state({...gap, notices: [SCA]})).full, /has no warning/);
  assert.match(tripMessage('evening', state({warningsOnly: true, alertsRead: false})).text, /Could not check this trip: we can't read the NWS alerts\./); assert.doesNotMatch(tripMessage('evening', state({warningsOnly: true, alertsRead: false})).full, /has no warning/);
  const held = tripMessage('evening', state({warningsOnly: true, ...RESTRICTED})); assert.match(held.text, /1pm\. ENTRANCE: Coast Guard 2pm RESTRICTS/); assert.match(held.full, /As of 6pm, NWS has no warning[^]*ENTRANCE/);
});

test('the morning message: changed or not, the buoy and how the entrance stands', () => {
  const buoy = {name: 'Diablo Canyon', at: pacific(DAY, 3, 30), seas: 3.9, period: 13, wind: null, gust: null}, morning = {now: SATURDAY_4AM, buoy}, until = {at: {11: {wind: 11}}};
  assert.equal(tripMessage('morning', state({...until, ...morning}), {said: state(until)}).text, 'SkipperCast: Sat Apr 3, off Estero Bay, 6am-1pm. No change: WITHIN your limits until about 11am, wind 11 kt (yours 12). Buoy 3:30am: 3.9 ft at 13 s. No Coast Guard bar report yet today. Fog not checked. Planning aid: check NWS. skippercast.com/t/8Kq2 Reply STOP to end');
  assert.match(tripMessage('morning', state({...CALM, ...morning}), {said: state(until)}).text, /^SkipperCast: Sat Apr 3.*1pm\. Now WITHIN your limits all trip: wind/);
  const worse = tripMessage('morning', state({at: {9: {wind: 17}}, ...morning}), {said: calm}); assert.match(worse.text, /^SkipperCast: Sat Apr 3.*1pm\. No longer within your limits: ABOVE from about 9am, wind 17/); assert.match(worse.full, /^CHANGED\.\nSat Apr 3/);
  assert.match(tripMessage('morning', state({...CALM, ...morning, notices: [SCA]}), {said: state({...CALM, notices: [SCA]})}).text, /1pm\. NWS Small Craft Advisory\. No change\. We can't call/);
  assert.match(tripMessage('morning', state({...CALM, ...morning, notices: [SCA]}), {said: calm}).text, /^SkipperCast: CHANGED\. .*1pm\. NWS Small Craft Advisory\. We can't call/);
  const said = (b, form = 'text') => tripMessage('morning', state({...morning, buoy: b}))[form];
  assert.match(said(null), /\. No buoy reading\. /); assert.match(said({...buoy, at: pacific('2027-04-02', 23, 50)}), / Buoy Fri 11:50pm: 3\.9 ft at 13 s\. /);
  assert.match(said({...buoy, seas: null, wind: 12.4, gust: 16}), / Buoy 3:30am: wind 12 kt, gusts 16 kt\. /); assert.match(said({...buoy, wind: 12, gust: null}, 'full'), /\nDiablo Canyon buoy 3:30am: 3\.9 ft at 13 s, wind 12 kt\.\n/);
});

test('an overnight trip names the day it comes back, a trip that is out is not told what to do before it', () => {
  assert.match(tripMessage('evening', state({start: 20, end: 4})).text, /: Sat Apr 3, off Estero Bay, 8pm-4am Sun\. /);
  for (const kind of ['resumed', 'worse', 'warning', 'could-not-check']) for (const words of both(tripMessage(kind, state({at: {12: {wind: 14}}, now: pacific(DAY, 9), out: true, notices: kind === 'warning' ? [SCA] : []}), {said: calm}))) assert.doesNotMatch(words, /before you go/, kind);
});

test('on the water no text speaks of the whole trip: "for the rest of the trip"', () => {
  const now = pacific(DAY, 9, 5), at = set => state({...CALM, now, out: true, ...set}), blind = at({forecast: false});
  assert.equal(tripMessage('resumed', at({}), {said: blind}).text, 'SkipperCast: we can check again. Sat Apr 3, off Estero Bay, 6am-1pm. WITHIN your limits for the rest of the trip: wind 9 kt (yours 12), seas 4.5 ft (yours 6). No Coast Guard bar report yet today. Fog not checked. Planning aid: check NWS. skippercast.com/t/8Kq2 Reply STOP to end');
  let n = 0;
  for (const s of [at({}), at({at: {12: {wind: 11}}}), at({notices: [SCA]}), blind, at({alertsRead: false}), at({at: {10: {wind: null}, 11: {wind: 20}}}), at({mode: 'kayak'}), at({warningsOnly: true})]) for (const kind of KINDS) for (const said of [null, calm, blind]) {
    if (kind.startsWith('restriction')) continue;
    for (const words of both(tripMessage(kind, s, {said}))) { n++; assert.doesNotMatch(words, /all trip/i, kind); }
  }
  assert.ok(n > 400);
  for (const {m, s, label} of ALL) if (s.trip.from !== undefined) for (const words of both(m)) assert.doesNotMatch(words, /all trip/i, label);
  for (const words of both(tripMessage('evening', calm))) assert.match(words, /WITHIN your limits all trip:/, 'before launch it is the whole trip');
});

test('the reply to STOP: no more texts, what still comes, the membership, and START', () => {
  const at = {manageAt: '[where to manage]'}, reply = (email, push) => stopReply({email, push, ...at}).text, end = " If you have a membership, it isn't cancelled. Manage it at [where to manage]. Reply START to get texts again.", lead = "SkipperCast: You're unsubscribed and will get no more texts. ";
  assert.equal(reply(true, true), lead + 'Trip alerts still come by email and phone notification.' + end);
  assert.equal(reply(true, false), lead + 'Trip alerts still come by email.' + end); assert.equal(reply(false, true), lead + 'Trip alerts still come by phone notification.' + end);
  assert.equal(reply(false, false), lead + 'Alerts by email and phone notification are off too, so no trip alert will reach you.' + end);
});

test('the reply to HELP: who we are, what the texts are, where help is, and STOP', () => {
  assert.equal(helpReply({helpAt: '[where to get help]'}).text, 'SkipperCast: we check the forecast and official warnings for the fishing trips you save, and text you about them. Msg frequency varies. Msg & data rates may apply. Help: [where to get help]. Reply STOP to cancel.');
});

test('both replies: two segments with a blank of 45 characters, plain words, no price, and never an empty blank', () => {
  const x = 'x'.repeat(45), all = [helpReply({helpAt: x}), ...[true, false].flatMap(email => [true, false].map(push => stopReply({email, push, manageAt: x})))];
  for (const {text, segments} of all) { assert.ok(text.length <= 306, text); assert.equal(segments, 2); assert.match(text, /^[A-Za-z0-9 .,:&']+$/); assert.doesNotMatch(text, /\b(?:go|safe|safely|clear)\b|[$\d]/i); }
  for (const blank of ['', '  ']) { assert.throws(() => helpReply({helpAt: blank}), /helpAt is empty/); assert.throws(() => stopReply({email: true, push: true, manageAt: blank}), /manageAt is empty/); }
});

test('a new warning names the new ones first, an unreadable notice counts, and a missed message says what the caller promises', () => {
  const gale = {event: 'Gale Warning', until: null}, said = state({notices: [SCA]});
  assert.match(tripMessage('warning', state({notices: [SCA, gale]}), {said}).text, /^SkipperCast: NWS Gale Warning now covers Sat Apr 3.*1pm\. Also posted: Small Craft Advisory\. We can't call/);
  assert.match(tripMessage('warning', state({notices: [SCA, gale]})).text, /NWS Small Craft Advisory, Gale Warning now cover Sat/); assert.match(tripMessage('warning', state({notices: [{event: null, until: null}]})).text, /NWS notice we can't read now covers Sat/);
  assert.match(tripMessage('warning', state({notices: [SCA, {...SCA, until: pacific(DAY, 9)}]})).full, /^NWS Small Craft Advisory now covers .*\nNWS Small Craft Advisory to Sat 9pm, Small Craft Advisory to Sat 9am\./);
  assert.match(tripMessage('warning', state({notices: [SCA], ...RESTRICTED}), {said: calm}).text, /now covers .*ENTRANCE: Coast Guard 2pm RESTRICTS.*We can't call/, 'a restriction found in the same check');
  assert.equal(tripMessage('missed', calm, {missed: {which: 'morning', remedy: 'Our promise.'}}).full, "We missed your morning message for Sat Apr 3, off Estero Bay, 6am-1pm.\nWe're sorry.\nOur promise.\nTreat this trip as unchecked and read the NWS marine forecast.\nskippercast.com/t/8Kq2");
  // K-20: the two that take a call back, word for word, and what a message says of a trip while the stop stands.
  assert.equal(tripMessage('withdrawn', calm).text, "SkipperCast: CALL WITHDRAWN. Sat Apr 3, off Estero Bay, 6am-1pm. Don't use our earlier message about this trip. Treat this trip as unchecked and read the NWS marine forecast. We'll message you when we can check. skippercast.com/t/8Kq2 Reply STOP to end");
  assert.equal(tripMessage('ended', calm, {refund: true}).text, "SkipperCast: from today we no longer check limits. Any earlier call on Sat Apr 3, off Estero Bay, 6am-1pm is withdrawn. Official warnings still come. We've emailed you about your refund. Read the NWS marine forecast. skippercast.com/t/8Kq2 Reply STOP to end");
  const end = tripMessage('ended', calm);
  assert.match(end.full, /^From today we no longer check limits\./);
  assert.doesNotMatch(end.full, /refund/);
  const stopped = 'Your plan no longer covers this trip. It goes on as your free first trip.';
  const lapse = tripMessage('ended', {...calm, stopped}, {refund: true});
  for (const words of [lapse.full, lapse.text]) {
    assert.ok(words.includes(stopped));
    assert.doesNotMatch(words, /from today|refund/i);
  }
  const halted = {...calm, assessment: policy.withheld(calm.assessment)};
  assert.equal(tripMessage('evening', halted).text, "SkipperCast: Sat Apr 3, off Estero Bay, 6am-1pm. We can't call this trip within your limits. Wind 9 kt (yours 12), seas 4.5 ft (yours 6). Coast Guard 2pm: no restrictions. Fog not checked. Rules: open when reviewed Mar 25, check CDFW. Treat this trip as unchecked and read the NWS marine forecast. skippercast.com/t/8Kq2 Reply STOP to end".replace(' Rules: open when reviewed Mar 25, check CDFW.', ''));
  for (const s of [state({at: {7: {wind: 17}}}), state({mode: 'kayak'})]) assert.equal(policy.withheld(s.assessment), s.assessment, 'above, and numbers only, stay as they are');
  assert.match(tripMessage('stopped', calm).text, /^SkipperCast: we've stopped watching Sat Apr 3, off Estero Bay, 6am-1pm\. Any earlier call is withdrawn/);
});

// ---- which message ------------------------------------------------------------------------

test('only the near hour moves, from 11 am to 9 am: worse, in words, and no cap may hold it', () => {
  const before = state({start: 5, at: {11: {wind: 11}}}), after = state({start: 5, at: {9: {wind: 11}, 11: {wind: 11}}});
  assert.deepEqual(before.assessment.values, after.assessment.values, 'the highest numbers are the same');
  assert.equal(policy.alertDecision(before.assessment, {...after.assessment}), null, 'the older comparison sees nothing');
  for (const moment of ['early', 'before']) assert.deepEqual(messageFor(before, after, moment), {kind: 'worse', always: true});
  assert.equal(messageFor(before, after, 'out'), null, 'on the water a changed result by itself is not sent'); assert.equal(messageFor(after, before, 'before'), null, 'the other way is good news');
  const {text, full} = tripMessage('worse', after, {said: before});
  for (const words of [text, full]) assert.match(words, /CHANGED\.\sSat Apr 3, off Estero Bay, 5am-1pm\.\sWorse than we said: WITHIN until about 9am, wind 11 kt \(yours 12\)/);
  // Launch at 6: 9 am is under four hours, so the call itself is another.
  assert.match(tripMessage('worse', state({at: {9: {wind: 11}}}), {said: state({at: {11: {wind: 11}}})}).text, /No longer within your limits: CLOSE from about 9am, wind 11 kt/);
});

test('which message two states call for, and which of them no cap may hold back', () => {
  const sca = state({...CALM, notices: [SCA]}), gale = state({...CALM, notices: [SCA, {event: 'Gale Warning', until: null}]}), held = state({...CALM, ...RESTRICTED}), blind = state({forecast: false}), above = state({at: {9: {wind: 17}}}), hazard = state({...CALM, hazardousAt: 8});
  const kayak = set => state({mode: 'kayak', ...set}), only = set => state({warningsOnly: true, ...set});
  // said, now: early, before, out. A capital means that no cap may hold it.
  const TABLE = [
    [null, calm, 'first', 'first', 'first'], [null, sca, 'FIRST', 'FIRST', 'FIRST'], [null, blind, 'FIRST', 'FIRST', 'FIRST'], [null, held, 'FIRST', 'FIRST', 'FIRST'], [calm, calm, null, null, null],
    [calm, above, 'WORSE', 'WORSE', null], [above, calm, 'changed', null, null], [calm, hazard, 'WORSE', 'WORSE', null], [hazard, calm, 'changed', null, null],
    [calm, sca, 'WARNING', 'WARNING', 'WARNING'], [sca, sca, null, null, null], [sca, state({...CALM, notices: [{...SCA, until: pacific(DAY, 23)}]}), null, null, null], [sca, gale, 'WARNING', 'WARNING', 'WARNING'], [gale, sca, null, null, null],
    [calm, held, 'RESTRICTION', 'RESTRICTION', 'RESTRICTION-OUT'], [held, held, null, null, null], [calm, state({...CALM, bar: null}), 'WORSE', 'WORSE', null], [calm, state({...CALM, bar: RESTRICTED.bar, boatFt: 26}), null, null, null],
    [calm, blind, 'COULD-NOT-CHECK', 'COULD-NOT-CHECK', 'COULD-NOT-CHECK'], [blind, blind, null, null, null], [blind, calm, 'resumed', 'resumed', 'resumed'], [blind, above, 'RESUMED', 'RESUMED', 'RESUMED'], [blind, sca, 'WARNING', 'WARNING', 'WARNING'],
    [kayak(), kayak({base: {wind: 30}}), null, null, null], [kayak(), kayak({notices: [SCA]}), 'WARNING', 'WARNING', 'WARNING'], [kayak(), kayak({forecast: false}), 'COULD-NOT-CHECK', 'COULD-NOT-CHECK', 'COULD-NOT-CHECK'],
    [only(), only({at: {9: {wind: 17}}}), null, null, null], [only(), only({forecast: false}), 'COULD-NOT-CHECK', 'COULD-NOT-CHECK', 'COULD-NOT-CHECK'], [only({forecast: false}), only(), 'resumed', 'resumed', 'resumed'], [only({forecast: false}), only({forecast: false}), null, null, null],
    [only(), only({bar: null}), 'COULD-NOT-CHECK', 'COULD-NOT-CHECK', 'COULD-NOT-CHECK'], [only({forecast: false}), only({forecast: false, bar: null}), 'COULD-NOT-CHECK', 'COULD-NOT-CHECK', 'COULD-NOT-CHECK'], [only(), only({alertsRead: false}), 'COULD-NOT-CHECK', 'COULD-NOT-CHECK', 'COULD-NOT-CHECK'], [only(), only(RESTRICTED), 'RESTRICTION', 'RESTRICTION', 'RESTRICTION-OUT'],
  ];
  for (const [i, [said, now, ...expected]] of TABLE.entries()) {
    assert.deepEqual(['early', 'before', 'out'].map(moment => { const m = messageFor(said, now, moment); return m && (m.always ? m.kind.toUpperCase() : m.kind); }), expected, 'row ' + (i + 1));
    for (const moment of ['evening', 'morning']) assert.deepEqual(messageFor(said, now, moment), {kind: moment, always: true}, 'always sent, whatever changed');
  }
  // After a morning message without a restriction, the same one is news again.
  assert.equal(messageFor(state({...CALM, now: SATURDAY_4AM}), held, 'before').kind, 'restriction');
});

const MOMENTS = ['early', 'before', 'out'], calls = (said, now) => MOMENTS.map(moment => { const m = messageFor(said, now, moment); return m && (m.always ? m.kind.toUpperCase() : m.kind); });
const every = kind => [kind, kind, kind], NEVER = [null, null, null], HELD = ['RESTRICTION', 'RESTRICTION', 'RESTRICTION-OUT'];
/** Every row both on the water and ashore: [what, said, now, the message early, before and out]. */
const rows = list => { for (const [what, said, now, expected] of list) assert.deepEqual(calls(said, now), expected, what); };
const guard = (status, words = null, set = {}, at = 14) => state({...CALM, bar: bar(pacific('2027-04-02', at), status, words), ...set});

test('a restriction in force that now says something else is news, on the water too', () => {
  const feet = n => guard('Restricted', n + ' ft'), all = guard('Restricted', 'All recreational'), closed = guard('Closed'), unreadable = guard('Restricted', 'see harbor notice');
  rows([['20 ft, then closed', feet(20), closed, HELD], ['20 ft, then 36 ft', feet(20), feet(36), HELD], ['36 ft, then 20 ft, still his', feet(36), feet(20), HELD], ['20 ft, then all boats', feet(20), all, HELD],
    ['20 ft, then unreadable', feet(20), unreadable, HELD], ['all boats, then closed', all, closed, HELD], ['closed, then 20 ft', closed, feet(20), HELD], ['16 ft, not his, then 20 ft', feet(16), feet(20), HELD]]);
  const kayak = (...a) => guard(...a, {mode: 'kayak'}), only = (...a) => guard(...a, {warningsOnly: true});
  rows([['by kayak', kayak('Restricted', '20 ft'), kayak('Closed', null), HELD], ['warnings only', only('Restricted', '20 ft'), only('Closed', null), HELD]]);
  assert.match(tripMessage('restriction-out', guard('Closed', null, {now: pacific(DAY, 10, 15), out: true}), {said: feet(20)}).text, /^SkipperCast: ENTRANCE: Coast Guard 2pm Fri reports Morro Bay CLOSED\. Call Harbor Patrol/);
});

test('the same restriction in other words, from a later report or with his length filled in, is not news; nor is one that no longer covers him', () => {
  const held = guard('Restricted', '20 ft');
  rows([['a later report', held, guard('Restricted', '20 ft', {}, 17), NEVER], ['read the next day', held, guard('Restricted', '20 ft', {now: SATURDAY_4AM}), NEVER], ['other words', held, guard('RESTRICTED', '20 FEET IN LENGTH OR LESS'), NEVER], ['a length filled in', guard('Restricted', '20 ft', {boatFt: null}), held, NEVER],
    ['closed twice', guard('Closed'), guard('CLOSED', 'All', {}, 17), NEVER], ['all twice', guard('Restricted', 'All'), guard('Restricted', 'ALL RECREATIONAL VESSELS', {}, 17), NEVER], ['two we cannot read', guard('Restricted', 'see harbor notice'), guard('Restricted', 'call the station', {}, 17), NEVER],
    ['no longer his', held, guard('Restricted', '16 ft'), ['changed', null, null]], ['smaller boats, twice', guard('Restricted', '14 ft'), guard('Restricted', '16 ft'), NEVER]]);
});

const until = (hour, event = 'Small Craft Advisory', minute = 0) => ({event, until: hour === null ? null : pacific(DAY, hour, minute)}), posted = (...notices) => state({...CALM, notices});
test('a second warning, a stronger one and one that lasts longer into the trip are news', () => {
  rows([['a second', posted(until(21)), posted(until(21), until(21, 'Dense Fog Advisory')), every('WARNING')], ['a stronger one instead', posted(until(21)), posted(until(21, 'Gale Warning')), every('WARNING')],
    ['to 9 am, then to 11 am', posted(until(9)), posted(until(11)), every('WARNING')], ['to 9 am, then to the evening', posted(until(9)), posted(until(21)), every('WARNING')], ['to 9 am, then without an end', posted(until(9)), posted(until(null)), every('WARNING')],
    ['the longer of two', posted(until(9)), posted(until(9), until(12)), every('WARNING')], ['longer, beside another', posted(until(21, 'Gale Warning'), until(9)), posted(until(21, 'Gale Warning'), until(12)), every('WARNING')]]);
  const said = posted(until(9), until(21, 'Gale Warning'));
  assert.match(tripMessage('warning', posted(until(11)), {said: posted(until(9))}).text, /^SkipperCast: NWS Small Craft Advisory now lasts to Sat 11am\. Sat Apr 3, off Estero Bay, 6am-1pm\. We can't call this trip within your limits\. Read the NWS/);
  assert.match(tripMessage('warning', posted(until(null)), {said: posted(until(9))}).text, /^SkipperCast: NWS Small Craft Advisory now lasts longer\. Sat Apr 3/);
  assert.match(tripMessage('warning', posted(until(12), until(21, 'Gale Warning')), {said}).text, /^SkipperCast: NWS Small Craft Advisory now lasts to Sat 12pm\. Sat Apr 3.*1pm\. Also posted: Gale Warning\. We can't/);
  assert.match(tripMessage('warning', posted(until(12), until(21, 'Dense Fog Advisory')), {said}).text, /^SkipperCast: NWS Dense Fog Advisory now covers Sat Apr 3.*1pm\. NWS Small Craft Advisory now lasts to Sat 12pm\. We can't/);
});

test('the same warning issued again, shorter, or longer only after the trip, is not news', () => {
  rows([['again', posted(until(11)), posted(until(11)), NEVER], ['half an hour more', posted(until(9)), posted(until(9, undefined, 30)), NEVER], ['shorter', posted(until(11)), posted(until(9)), NEVER], ['longer after the trip', posted(until(13)), posted(until(23)), NEVER],
    ['an end named', posted(until(null)), posted(until(21)), NEVER], ['no end any more, but it had covered the trip', posted(until(21)), posted(until(null)), NEVER], ['one of two is over', posted(until(21), until(21, 'Gale Warning')), posted(until(21)), NEVER], ['one we cannot read, twice', posted(until(null, null)), posted(until(null, null)), NEVER], ['the other order', posted(until(9), until(12)), posted(until(12), until(9)), NEVER]]);
});

const blindAt = (...hours) => state({...CALM, at: Object.fromEntries(hours.map(h => [h, {wind: null}]))}), late = state({forecast: false}), noAlerts = state({...CALM, alertsRead: false});
test('a further hour or a new reason that we could not check is news', () => {
  rows([['10 am, then 10 and 11 am', blindAt(10), blindAt(10, 11), every('COULD-NOT-CHECK')], ['10 am, then 11 am', blindAt(10), blindAt(11), every('COULD-NOT-CHECK')], ['an hour, then the whole forecast', blindAt(10), late, every('COULD-NOT-CHECK')],
    ['an hour, then the alerts too', blindAt(10), state({...CALM, at: {10: {wind: null}}, alertsRead: false}), every('COULD-NOT-CHECK')], ['the alerts, then an hour', noAlerts, state({...CALM, at: {10: {wind: null}}, alertsRead: false}), every('COULD-NOT-CHECK')], ['the alerts, then only an hour', noAlerts, blindAt(10), every('COULD-NOT-CHECK')], ['the forecast, then the alerts too', late, state({forecast: false, alertsRead: false}), every('COULD-NOT-CHECK')]]);
  const kayak = (...hours) => state({mode: 'kayak', at: Object.fromEntries(hours.map(h => [h, {wind: null}]))}); rows([['by kayak', kayak(10), kayak(10, 11), every('COULD-NOT-CHECK')]]);
  assert.match(tripMessage('could-not-check', blindAt(10, 11), {said: blindAt(10)}).text, /: no forecast for 10-11am\. Treat/);
  // The new reason is in the words, an hour over a limit or not.
  for (const wind of [9, 15]) for (const words of both(tripMessage('could-not-check', state({at: {9: {wind}, 10: {wind: null}}, alertsRead: false}), {said: blindAt(10)}))) assert.match(words, /10am,? and we can't read the NWS alerts\./);
});

test('the same failure, fewer hours, or hours that have passed are not a new failure', () => {
  rows([['the same hour', blindAt(10), blindAt(10), NEVER], ['another number of the same hour', blindAt(10), state({...CALM, at: {10: {sea: null}}}), NEVER], ['one of two is back', blindAt(10, 11), blindAt(11), NEVER], ['the forecast is back but for an hour', late, blindAt(10), NEVER], ['late twice', late, state({forecast: false, now: SATURDAY_4AM}), NEVER],
    ['the alerts twice', noAlerts, noAlerts, NEVER], ['all is back', blindAt(10), calm, every('resumed')], ['warnings only: an hour is missing', state({warningsOnly: true}), state({warningsOnly: true, at: {10: {wind: null}}}), every('COULD-NOT-CHECK')], ['warnings only: and is back', state({warningsOnly: true, at: {10: {wind: null}}}), state({warningsOnly: true}), every('resumed')],
    ['warnings only: the alerts go too', state({warningsOnly: true, at: {10: {wind: null}}}), state({warningsOnly: true, alertsRead: false, at: {10: {wind: null}}}), every('COULD-NOT-CHECK')], ['warnings only: another hour is no news', state({warningsOnly: true, alertsRead: false}), state({warningsOnly: true, alertsRead: false, at: {10: {wind: null}}}), NEVER]]);
  assert.equal(messageFor(blindAt(8, 11), state({...CALM, at: {11: {wind: null}}, now: pacific(DAY, 9, 5), out: true}), 'out'), null, '8 am has passed');
});

test('our estimate that turns hazardous, or an hour earlier, is a worse result on a blocked trip too; the same one is not', () => {
  const sca = set => state({...CALM, notices: [SCA], ...set}), worse = ['WORSE', 'WORSE', null];
  rows([['under an advisory', sca({}), sca({hazardousAt: 8}), worse], ['earlier', sca({hazardousAt: 10}), sca({hazardousAt: 8}), worse], ['above, then hazardous too', state({at: {7: {wind: 17}}}), state({at: {7: {wind: 17}}, hazardousAt: 8}), worse], ['the report out for a day', sca({}), sca({bar: null}), worse],
    ['the same', sca({hazardousAt: 8}), sca({hazardousAt: 8}), NEVER], ['later', sca({hazardousAt: 8}), sca({hazardousAt: 10}), NEVER], ['gone', sca({hazardousAt: 8}), sca({}), NEVER]]);
  assert.match(tripMessage('worse', sca({hazardousAt: 8}), {said: sca({})}).text, /^SkipperCast: CHANGED\. Sat Apr 3.*NWS Small Craft Advisory\. ENTRANCE: our estimate reads HAZARDOUS from about 8am\. We can't call/);
});

// ---- news beside what was already there ------------------------------------------------------

test('a news text names everything official in force, the news first', () => {
  const order = (kind, s, said, ...parts) => { for (const [form, words] of Object.entries(tripMessage(kind, s, {said})).slice(0, 2)) { const at = parts.map(p => words.search(p)); assert.ok(at.every((n, i) => n >= 0 && (!i || n > at[i - 1])), [kind, form, at, words].join('\n')); } };
  const held = {...CALM, ...RESTRICTED}, NWS = /NWS Small Craft Advisory/i, ENTRANCE = /ENTRANCE: Coast Guard 2pm(?: Fri)? RESTRICTS/, FAILED = /[Cc]ould not check/, out = {now: pacific(DAY, 9, 15), out: true};
  for (const watch of [{}, {mode: 'kayak'}, {warningsOnly: true}]) for (const when of [{}, out]) {
    const at = set => state({...held, ...watch, ...when, ...set}), named = /NWS (?:Small Craft Advisory|SMALL CRAFT ADVISORY) now covers/;
    order('warning', at({notices: [SCA]}), at({}), named, ENTRANCE);
    order('could-not-check', at({alertsRead: false, notices: [SCA]}), at({notices: [SCA]}), /[Ww]e could NOT check/, NWS, ENTRANCE);
    order('could-not-check', at({alertsRead: false}), at({}), /[Ww]e could NOT check/, ENTRANCE);
    order(when.out ? 'restriction-out' : 'restriction', at({notices: [SCA]}), state({...CALM, ...watch, ...when, notices: [SCA]}), ENTRANCE, NWS);
    // Found in the same check as a warning or a restriction: said there, because the next check has nothing new.
    order('warning', at({notices: [SCA], alertsRead: false}), at({}), named, ENTRANCE, FAILED);
    order(when.out ? 'restriction-out' : 'restriction', at({notices: [SCA], alertsRead: false}), state({...CALM, ...watch, ...when, notices: [SCA]}), ENTRANCE, NWS, FAILED);
  }
  order('could-not-check', state({...held, notices: [SCA], at: {9: {wind: 15}, 10: {wind: null}}}), state({...held, notices: [SCA]}), /[Ww]e could NOT check all of/, NWS, ENTRANCE, /ABOVE/, /Not checked: 10am/);
  // A restriction for smaller boats is none for him.
  assert.doesNotMatch(tripMessage('warning', guard('Restricted', '16 ft', {notices: [SCA]}), {said: calm}).text, /Coast Guard/);
});

test('the morning message says "No change" only when nothing official changed either way', () => {
  const morning = set => state({...CALM, now: SATURDAY_4AM, buoy: null, ...set}), text = (now, said) => tripMessage('morning', morning(now), {said: morning(said)}).text, above = {at: {7: {wind: 17}}}, sat = (status, words) => ({bar: bar(pacific('2027-04-02', 14), status, words)});
  const held = sat('Restricted', '20 ft'), closed = sat('Closed');
  for (const [now, said] of [[closed, held], [{notices: [until(11)]}, {notices: [until(9)]}], [{at: {10: {wind: null}, 11: {wind: null}}}, {at: {10: {wind: null}}}], [{...above, notices: [SCA]}, above], [{...above, ...closed}, {...above, ...held}]]) { const words = text(now, said); assert.match(words, /^SkipperCast: CHANGED\. /); assert.doesNotMatch(words, /No change/); }
  for (const [now, said] of [[held, closed], [{...held}, {...held, notices: [SCA]}]]) assert.doesNotMatch(text(now, said), /No change/, 'better is a change too');
  for (const same of [held, closed, {notices: [SCA]}, {at: {10: {wind: null}}}]) assert.match(text(same, same), /No change\. /);
  assert.match(text(above, above), /No change: ABOVE/);
});

test('real assessments go in as they are', () => {
  for (const [name, args] of Object.entries(CASES)) {
    const [trip] = args, assessment = assess(policy, args), s = {assessment, notices: Array.isArray(args[2] ?? []) ? (args[2] ?? []).map(() => ({event: null, until: null})) : [], alertsRead: args[2] !== null, trip, zone: region.timezone, water: 'Off Avila', link: LONG_LINK, fogAt: null, stormAt: null, period: assessment.swell_period ?? null, reviewedAt: FRIDAY_6PM};
    for (const kind of ['first', 'evening', 'could-not-check', 'stopped', 'missed']) for (const words of both(tripMessage(kind, s))) { assert.match(words, /Thu Nov 12, off Avila, \d+am-\dpm/, name); assert.doesNotMatch(words, /undefined|null|NaN/, name); assert.ok(assessment.call.result !== null || !promises(words), name); }
  }
  assert.ok(LONG_DAY > DAY);
});
