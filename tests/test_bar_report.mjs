// The Coast Guard's report on the Morro Bay entrance: what our entry says, what stays in force, and when a trip from there may not be called.
// Two real files (tests/fixtures/bar-report) and made-up entries laid into them. Made-up trips only; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as policy from '../server/alert-policy.ts';
import {entranceLine, nextBarState, readBars, says} from '../server/bar-report.ts';
import {EBB, FLOOD, WAVE, feed, region, rules, trip} from './fixtures/hour-rule/trips.mjs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
globalThis.REGIONS = {'morro-bay': region}; globalThis.DEPLOYMENT = JSON.parse(readFileSync(new URL('../deployments/production.json', import.meta.url)));
const {checkTrip} = await import('../server/trips.ts');
const {BAR_REPORT_URL, refreshBarReport, storedBarState} = await import('../server/bar-report-read.ts');

const file = day => readFileSync(new URL(`./fixtures/bar-report/allbars-${day}.xml`, import.meta.url), 'utf8');
const REAL = file('20261221'), HOUR = 3600000, pst = s => Date.parse(s + '-08:00');
const NOW = pst('2026-12-21T18:00'), OURS = /<barstatus>\s*<name>Morro Bay<\/name>[\s\S]*?<\/barstatus>/;
/** The real file with our entry replaced. `time` as the file writes it. */
const entry = (status, words, time = '12/21/2026 14:00:00') => `<barstatus>\n  <name>Morro Bay</name>\n  <time>${time}</time>\n  <status>${status}</status>\n  <restrictions>${words}</restrictions>\n  <conditions>MADE UP.</conditions>\n</barstatus>`;
const both = words => `Recreational:${words} / Uninspected Passenger Vessels:${words}`, NONE = ['No Restrictions', 'No Restrictions'], UNMANNED = ['USCG Station Temporarily Unmanned', both('UNK')];
const xml = (...args) => REAL.replace(OURS, () => entry(...args));
/** Reads in order: [file text or null for a failed fetch, when]. */
const after = (...reads) => reads.reduce((state, [text, now]) => nextBarState(state, text === null ? null : readBars(text, now), now), null);
const line = (state, boatFt = null, now = NOW) => { const l = entranceLine(state, boatFt, now); return [l.kind, l.blocks, l.text]; };
const NOT_CHECKED = 'Entrance: not checked, call Harbor Patrol.';

const feeds = new Map(); // one calm feed per time of checking: building one per call is what makes this slow
const calm = now => { if (!feeds.has(now)) feeds.set(now, feed([], {day: '2026-12-22', nowMs: now})); return feeds.get(now); };
/** A calm trip on December 22 from Morro Bay, checked the evening before. */
const check = (state, t = {}, {now = NOW} = {}) =>
  policy.assessTrip({...trip, point: 'central', date: '2026-12-22', launch_point: 'morro-bay-public-launch', ...t}, region, calm(now), rules, [], now, null, state);
const called = (...args) => { const {call} = check(...args); return [call.result, call.blocks]; };
const HELD = [null, ['coast-guard']], WITHIN = ['within', []];

test('the December 21 report still blocks a 26 ft boat on December 22 and a trip with no launch saved, not one from Port San Luis', () => {
  const state = after([REAL, NOW]);
  assert.deepEqual(state.restriction, {at: pst('2026-12-21T16:41:31'), status: 'Restricted', restrictions: 'Recreational:ALL REC/UPV / Uninspected Passenger Vessels:ALL REC/UPV'});
  assert.deepEqual(called(state, {boat_length_ft: 26}), HELD);
  assert.deepEqual(called(state, {launch_point: null}), HELD);
  assert.deepEqual(called(state, {boat_length_ft: 26}, {now: pst('2026-12-22T05:00')}), HELD, 'the next morning, with nothing newer');
  assert.ok(check(state, {boat_length_ft: 26}).call.say.includes("We can't call this trip within your limits"));
  for (const t of [{launch_point: 'port-san-luis-launch'}, {launch_point: 'olde-port-beach'}, {launch_point: null, point: 'avila'}]) {
    const a = check(state, {boat_length_ft: 26, ...t});
    assert.deepEqual([a.call.result, a.call.blocks, 'entrance' in a], ['within', [], false], JSON.stringify(t));
  }
  assert.deepEqual(line(state, 26), ['restricted', true, 'ENTRANCE: Coast Guard 4:41pm RESTRICTS all recreational boats at Morro Bay.']);
  assert.equal(line(state, 26, pst('2026-12-22T05:00'))[2], 'ENTRANCE: Coast Guard 4:41pm Mon RESTRICTS all recreational boats at Morro Bay.');
});

test('a 30 ft report blocks 26 ft, 30 ft and unknown boats, not 32 ft; closed and unreadable wording block every boat', () => {
  for (const words of [both('30FT'), both('30'), 'Recreational:30FT', '30FT', '30', '30-FOOT', both('30 FT REC/UPV'), both('30 FEET IN LENGTH OR LESS WEST OF BUOY 10.')]) {
    const state = after([xml('Restricted', words), NOW]);
    for (const [feet, answer] of [[26, HELD], [30, HELD], [null, HELD], [undefined, HELD], [30.5, WITHIN], [32, WITHIN]]) assert.deepEqual(called(state, {boat_length_ft: feet}), answer, `${words}: ${feet} ft`);
    assert.deepEqual(line(state, 32), ['restricted', false, 'Coast Guard 2pm restricts boats 30 ft or less at Morro Bay (yours 32).']);
    assert.equal(line(state, 26)[2], 'ENTRANCE: Coast Guard 2pm RESTRICTS boats 30 ft or less at Morro Bay (yours 26).');
    assert.equal(line(state)[2], 'ENTRANCE: Coast Guard 2pm RESTRICTS boats 30 ft or less at Morro Bay (no length saved for yours).');
  }
  const UNREADABLE = " RESTRICTS boats at Morro Bay. We can't read which, so we count yours.", ALL = ' RESTRICTS all recreational boats at Morro Bay.', CLOSED = ' reports Morro Bay CLOSED.';
  for (const [status, words, text] of [['Closed', both('ALL'), CLOSED], ['Bar Closed', '', CLOSED], ['Restricted', both('closed'), CLOSED], ['Restricted', both('ALL.'), ALL], ['Restricted', both('ALL 30FT'), ALL],
    ...['SEE NOTICE', '20-30 FT', '30 FT AND UP', 'OVER 30 FT', '&gt;30 FT', '30+ FT', '30.30 FT', '8-10FT SWELLS', '8FT', '3O FT', 'UNK', 'RECREATIONAL VESSELS SHALL NOT TRANSIT THE BAR', ''].map(w => ['Restricted', both(w), UNREADABLE]), ['Restricted', '', UNREADABLE]]) {
    const state = after([xml(status, words), NOW]), name = status + ': ' + words;
    assert.deepEqual(called(state, {boat_length_ft: 120}), HELD, name);
    for (const feet of [26, 32, null]) assert.equal(line(state, feet)[1], true, name);
    assert.equal(line(state, 32)[2], 'ENTRANCE: Coast Guard 2pm' + text, name);
  }
});

test('unmanned and unknown reports lift nothing, "No Restrictions" does; with nothing in force an unmanned report blocks nothing', () => {
  const steps = [[['Restricted', both('ALL')], '10:00', HELD, 'restricted'], [UNMANNED, '11:00', HELD, 'restricted'], [['Unknown', both('UNK')], '12:00', HELD, 'restricted'], [NONE, '13:00', WITHIN, 'no-restrictions']];
  let state = null;
  for (const [report, time, answer, kind] of steps) {
    state = nextBarState(state, readBars(xml(...report, `12/21/2026 ${time}:00`), NOW), NOW);
    assert.deepEqual([called(state, {boat_length_ft: 26}), line(state, 26)[0]], [answer, kind], report[0]);
  }
  const lost = nextBarState(after([REAL, NOW]), {report: null}, NOW + HOUR);
  assert.deepEqual(called(lost, {boat_length_ft: 26}), HELD, 'nor does a file without our entry');
  for (const quiet of [after([xml(...UNMANNED), NOW]), after([xml('Unknown', ''), NOW]), nextBarState(state, readBars(xml(...UNMANNED, '12/21/2026 14:00:00'), NOW), NOW), after([xml(...UNMANNED), NOW - HOUR], [REAL.replace(OURS, ''), NOW])]) {
    assert.deepEqual(line(quiet, 26), ['not-checked', false, NOT_CHECKED]);
    assert.deepEqual(called(quiet, {boat_length_ft: 26}), WITHIN);
  }
});

test('"No Restrictions" is repeated with its time on its own day, and is no report yet on the next', () => {
  const state = after([xml(...NONE), NOW]);
  assert.deepEqual(line(state), ['no-restrictions', false, 'Coast Guard 2pm: no restrictions.']);
  assert.deepEqual(line(state, null, pst('2026-12-21T23:59')), ['no-restrictions', false, 'Coast Guard 2pm: no restrictions.']);
  for (const now of ['2026-12-22T00:00', '2026-12-22T06:00']) assert.deepEqual(line(state, null, pst(now)), ['none-yet-today', false, 'No Coast Guard bar report yet today.'], now);
  assert.deepEqual(called(state, {}, {now: pst('2026-12-22T05:00')}), WITHIN);
});

test('our own hazardous estimate at any hour of the trip, read at the ramp, blocks "within"', () => {
  const state = {...after([xml(...NONE), NOW]), readAt: Date.parse('2026-11-11T20:00:00Z')}, index = id => region.forecast_points.findIndex(p => p.id === id);
  // 10 ft at one hour of one forecast point; 2 ft everywhere else. 10 ft is hazardous on any tide.
  const rough = (point, hour) => { const f = feed(), high = feed([[WAVE, 'wave_height', hour, 10]]); for (const m of WAVE) f.forecast.models[m].data[index(point)] = high.forecast.models[m].data[index(point)]; return f; };
  const run = (t, intelligence, daily = FLOOD) => policy.assessTrip({...trip, launch_point: 'morro-bay-public-launch', sea_limit: 10, ...t}, region, intelligence, rules, [], state.readAt, daily, state);
  for (const hour of [6, 9, 10, 13]) for (const point of ['central', 'north', 'avila']) {
    const a = run({point}, rough('central', hour));
    assert.deepEqual([a.call.result, a.call.blocks], [null, ['entrance']], `${hour}:00, fishing at ${point}`);
    assert.deepEqual(a.entrance.estimate, {hazardous: policy.windowInstants(trip.date, region.timezone, hour, hour)[0], judged: true});
  }
  const north = run({point: 'north'}, rough('north', 9));
  assert.deepEqual([north.call.blocks, north.entrance.estimate.hazardous], [[], null], 'rough water where he fishes is not the entrance');
  assert.match(north.hazards[0], /hazardous at 9 am/, "today's note still reads the trip's own water");
  assert.deepEqual(run({}, rough('central', 14)).call.blocks, [], 'after the trip');
  assert.deepEqual(run({launch_point: 'port-san-luis-launch'}, rough('central', 9)).call.blocks, []);
  const unjudged = run({}, feed(), null);
  assert.deepEqual([unjudged.call.result, unjudged.entrance.estimate], ['within', {hazardous: null, judged: false}], 'not judged blocks nothing');
  assert.deepEqual(run({}, feed([[WAVE[0], 'wave_height', 'all', 7]]), EBB).call.blocks, ['entrance'], 'the tide counts');
  const {forecast_point} = JSON.parse(readFileSync(new URL('../catalog/launch-points.json', import.meta.url))).launch_points.find(p => p.id === 'morro-bay-public-launch');
  assert.equal(policy.MORRO_BAY_RAMP_POINT, forecast_point);
});

test('23 hours without the file blocks nothing new, 24 hours does, and a restriction from before stays', () => {
  const free = after([xml(...NONE), NOW], [null, NOW + 12 * HOUR], [null, NOW + 23 * HOUR]);
  assert.equal(free.readAt, NOW, 'a failed fetch is not a read');
  assert.deepEqual(line(free, 26, NOW + 23 * HOUR), ['none-yet-today', false, 'No Coast Guard bar report yet today.']);
  const at = hours => ({now: NOW + hours * HOUR});
  assert.deepEqual([called(free, {}, at(23)), called(free, {}, at(24))], [WITHIN, HELD]);
  assert.deepEqual(line(free, 26, NOW + 24 * HOUR), ['not-checked', true, NOT_CHECKED]);
  const held = after([xml('Restricted', both('30')), NOW], [null, NOW + 24 * HOUR]);
  for (const hours of [23, 24, 90]) assert.deepEqual(line(held, 26, NOW + hours * HOUR).slice(0, 2), ['restricted', true], hours + ' hours');
  assert.deepEqual([called(held, {boat_length_ft: 32}, at(23)), called(held, {boat_length_ft: 32}, at(24))], [WITHIN, HELD], 'a boat it does not name waits for the file too');
  assert.deepEqual(line(null), ['not-checked', true, NOT_CHECKED]);
  assert.deepEqual([called(null), called(nextBarState(null, null, NOW))], [HELD, HELD], 'nothing was ever read');
});

test('24 hours of files without our entry hold the trip as 24 hours without the file do, and an entry that comes back lets go', () => {
  // The entry gone or renamed, or its time or status unreadable: the file itself comes every hour.
  const without = {gone: REAL.replace(OURS, ''), renamed: xml(...NONE).replace('<name>Morro Bay</name>', '<name>Estero Bay</name>'), 'no time': xml(...NONE, 'soon'), 'no status': xml('', NONE[1])};
  const hourly = (first, text, hours) => after([first, NOW], ...Array.from({length: hours}, (_, i) => [text, NOW + (i + 1) * HOUR])), at = hours => ({now: NOW + hours * HOUR});
  for (const [name, text] of Object.entries(without)) {
    const day = hourly(xml(...NONE), text, 24);
    assert.deepEqual([day.readAt, day.missing], [NOW, true], name);
    assert.deepEqual([called(day, {}, at(23)), called(day, {}, at(24))], [WITHIN, HELD], name);
    assert.deepEqual([line(day, 26, NOW + 23 * HOUR), line(day, 26, NOW + 24 * HOUR)], [['not-checked', false, NOT_CHECKED], ['not-checked', true, NOT_CHECKED]], name);
    assert.deepEqual(line(hourly(xml('Restricted', both('30')), text, 24), 26, NOW + 24 * HOUR).slice(0, 2), ['restricted', true], name + ': a restriction stays');
    assert.equal(after([text, NOW]), null, name + ': never read is held from the start');
  }
  const back = nextBarState(hourly(xml(...NONE), without.gone, 30), readBars(xml(...NONE, '12/22/2026 23:30:00'), NOW + 31 * HOUR), NOW + 31 * HOUR);
  assert.deepEqual([back.missing, back.readAt, called(back, {}, at(31))], [false, NOW + 31 * HOUR, WITHIN]);
});

test('only our entry is read: a broken neighbour costs nothing, and what is not the file is a failed read', () => {
  const real = {at: pst('2026-12-22T12:55:19'), status: 'Restricted', restrictions: 'Recreational:ALL REC/UPV / Uninspected Passenger Vessels:ALL REC/UPV'}, now = pst('2026-12-22T13:55');
  const today = file('20261222'), noyo = /(<name>Noyo River<\/name>[\s\S]*?)<\/barstatus>/;
  assert.deepEqual(readBars(today, now), {report: real});
  for (const [name, broken] of Object.entries({'never ends': today.replace(noyo, '$1'), 'no time': today.replace(/(<name>Noyo River<\/name>\s*)<time>.*?<\/time>/, '$1'), 'cut-off tag': today.replace(noyo, '<name>Noyo River<'), 'no end of file': today.replace('</barXML>', '')})) {
    assert.notEqual(broken, today, name); assert.deepEqual(readBars(broken, now), {report: real}, name);
  }
  for (const [name, text] of Object.entries({'an error page': '<html><body>Service unavailable: Morro Bay</body></html>', empty: '', 'cut off before ours': today.slice(0, today.indexOf('<name>Morro Bay')), 'no bars': '<barXML></barXML>'})) assert.equal(readBars(text, now), null, name);
  for (const [name, text] of Object.entries({'no time': xml('Restricted', both('ALL'), ''), 'a time that does not exist': xml(...NONE, '2/30/2026 10:00:00'), 'no status': xml('', both('ALL')), 'no entry': REAL.replace(OURS, ''), 'a day ahead': xml(...NONE, '12/22/2026 18:00:00')})) assert.deepEqual(readBars(text, NOW), {report: null}, name);
  assert.equal(readBars(xml(...NONE, '7/4/2026 14:00:00'), NOW).report.at, Date.parse('2026-07-04T21:00Z'), 'summer time');
  assert.equal(readBars(xml(...NONE).replace('</barXML>', entry('Restricted', both('ALL'), '12/21/2026 15:00:00') + '</barXML>'), NOW).report.status, 'Restricted', 'of two entries the newer');
});

test('an older report never replaces a newer one, whichever way it points', () => {
  const lifted = xml(...NONE, '12/21/2026 12:00:00'), held = xml('Restricted', both('ALL'), '12/21/2026 12:00:00');
  for (const [first, second, answer] of [[REAL, lifted, HELD], [xml(...NONE), held, WITHIN]]) assert.deepEqual(called(after([first, NOW], [second, NOW + HOUR])), answer);
  assert.deepEqual(called(after([REAL, NOW], [REAL.replace(OURS, ''), NOW], [lifted, NOW])), HELD, 'also after a file without our entry');
  assert.deepEqual(called(after([held, NOW], [xml(...UNMANNED), NOW], [xml(...NONE, '12/21/2026 13:00:00'), NOW])), HELD, 'also behind an unmanned one');
  assert.equal(after([REAL, NOW], [lifted, NOW + HOUR]).readAt, NOW + HOUR, 'the file did come');
});

test('conflicting reports at the same second keep the stricter restriction, in one file or across reads', () => {
  const none = entry(...NONE), short = entry('Restricted', '26'), long = entry('Restricted', '36'), closed = entry('Closed', 'ALL');
  const file = (...entries) => REAL.replace(OURS, entries.join(''));
  for (const [a, b, limit] of [[none, closed, null], [short, closed, null], [short, long, 36], [none, long, 36]]) {
    for (const [first, second] of [[a, b], [b, a]]) {
      for (const state of [after([file(first, second), NOW]), after([file(first), NOW], [file(second), NOW + HOUR])]) {
        assert.deepEqual(called(state, {boat_length_ft: 32}), HELD);
        assert.deepEqual(called(state, {boat_length_ft: 40}), limit === null ? HELD : WITHIN);
      }
    }
  }
});

test('a partial or contradictory Morro Bay entry cannot release a restriction or refresh the last successful read', () => {
  const newer = xml(...NONE, '12/21/2026 17:00:00');
  const damaged = change => newer.replace(OURS, change);
  for (const broken of [newer.slice(0, newer.lastIndexOf('<restrictions>')), damaged(b => b.replace('</restrictions>', '')),
    damaged(b => b.replace('</status>', '</status><status>Closed</status>')), damaged(b => b.replace('</restrictions>', '</restrictions><restrictions>ALL</restrictions>'))]) {
    const state = after([REAL, NOW], [broken, NOW + HOUR]);
    assert.equal(state.readAt, NOW);
    assert.deepEqual(called(state, {boat_length_ft: 32}), HELD);
    assert.deepEqual(called(nextBarState(state, readBars(newer, NOW + 2 * HOUR), NOW + 2 * HOUR)), WITHIN);
  }
  const older = {...after([REAL, NOW]), report: null};
  assert.deepEqual(called(nextBarState(older, readBars(xml(...NONE), NOW), NOW)), HELD, 'the restriction has its own time even if the last report is missing');
});

test('a newer restriction takes the place of the old: a length the boat meets lifts it for that boat', () => {
  const state = after([xml('Restricted', both('ALL'), '12/21/2026 10:00:00'), NOW], [xml('Restricted', both('26')), NOW]);
  assert.deepEqual([26, 28, null].map(feet => called(state, {boat_length_ft: feet})), [HELD, WITHIN, HELD]);
  const words = {status: 'Restricted', restrictions: 'Recreational:36 FOOT. / Uninspected Passenger Vessels:30 FOOT.', at: NOW};
  assert.deepEqual(says(words), {feet: 36}, 'the length for recreational boats, not the one for charters');
  assert.deepEqual(['No Restrictions', 'Unrestricted', 'Open', 'No Restrictions'].map((status, i) => says({at: NOW, status, restrictions: i === 3 ? both('30') : ''})), ['lifts', 'nothing', 'nothing', {feet: 30}]);
});

test('no line says open, clear, safe or when to cross, and each says when the report is from', () => {
  const reports = [NONE, UNMANNED, ['Open', 'CLEAR AND SAFE'], ['Closed', ''], ['Restricted', both('OPEN BOATS')], ['Restricted', both('30')], ['Restricted', both('ALL')]];
  for (const report of reports) for (const feet of [null, 26, 32]) for (const hours of [0, 12, 24, 24 * 8]) {
    const [kind, , text] = line(after([xml(...report), NOW]), feet, NOW + hours * HOUR);
    assert.doesNotMatch(text, /\b(open|clear|safe|cross|go)\b/i, text);
    if (kind === 'restricted') assert.match(text, [/Coast Guard 2pm (?!Mon|Dec)/, /Coast Guard 2pm Mon /, /Coast Guard 2pm Mon /, /Coast Guard 2pm Dec 21 /][[0, 12, 24, 192].indexOf(hours)], text);
  }
});

const database = {skip: sqliteUnavailable ?? false};
/** Runs `body` with `fetch` answering `reply` (a text, a status, or an error to throw). */
async function fetching(t, reply, body) {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async url => { seen.push(url); if (reply instanceof Error) throw reply; return typeof reply === 'number' ? new Response('no', {status: reply}) : new Response(reply); });
  t.mock.method(console, 'error', () => {});
  const out = await body(); assert.deepEqual(seen, [BAR_REPORT_URL]); t.mock.restoreAll(); return out;
}

test('each read on the clock is stored, and a failed one leaves everything as it was', database, async t => {
  const {db: DB, sql} = advisorDatabase(), env = {DB}, rows = () => sql.prepare('SELECT * FROM bar_reports').all().map(r => ({...r}));
  assert.equal(await storedBarState(env), null);
  for (const nothing of [503, REAL.replace(OURS, '')]) assert.equal(await fetching(t, nothing, () => refreshBarReport(env, NOW - HOUR)), null); assert.deepEqual(rows(), []);
  const first = await fetching(t, REAL, () => refreshBarReport(env, NOW));
  // K-20: when the restriction was first reported, and when we first read it.
  assert.deepEqual(first, {...after([REAL, NOW]), since: first.restriction.at, seen: NOW}); assert.deepEqual(await storedBarState(env), first);
  for (const bad of [503, 302, '<html>busy</html>', new Error('timed out')]) assert.deepEqual(await fetching(t, bad, () => refreshBarReport(env, NOW + HOUR)), first);
  const unmanned = xml(...UNMANNED, '12/21/2026 17:00:00'), second = await fetching(t, unmanned, () => refreshBarReport(env, NOW + HOUR));
  assert.deepEqual([second.report.status, second.restriction, second.readAt, second.since, second.seen], [UNMANNED[0], first.restriction, NOW + HOUR, first.since, NOW]); assert.deepEqual(await storedBarState(env), second);
  const third = await fetching(t, REAL.replace(OURS, ''), () => refreshBarReport(env, NOW + 2 * HOUR)); assert.deepEqual([third.missing, third.readAt, third.report], [true, NOW + HOUR, second.report]); assert.deepEqual(await storedBarState(env), third);
  const again = await fetching(t, xml('Restricted', both('ALL REC/UPV'), '12/21/2026 17:45:00'), () => refreshBarReport(env, NOW + 2 * HOUR)); assert.deepEqual([again.restriction.at > first.since, again.since, again.seen], [true, first.since, NOW], 'reported again in the same words');
  const other = await fetching(t, xml('Restricted', both('30'), '12/21/2026 18:00:00'), () => refreshBarReport(env, NOW + 2.5 * HOUR)); assert.deepEqual([other.since, other.seen], [other.restriction.at, NOW + 2.5 * HOUR], 'another restriction');
  await fetching(t, xml(...NONE, '12/21/2026 18:30:00'), () => refreshBarReport(env, NOW + 3 * HOUR)); assert.deepEqual([rows()[0].restriction_since, rows()[0].restriction_seen], [null, null]);
  assert.equal(rows().length, 1); assert.deepEqual([rows()[0].restriction, rows()[0].read_at], [null, new Date(NOW + 3 * HOUR).toISOString()]);
});

test('of two overlapping reads the first to write counts, and a database that fails holds the trip', database, async t => {
  const {db: DB} = advisorDatabase(), env = {DB}, newer = xml(...NONE, '12/21/2026 17:30:00');
  await fetching(t, REAL, () => refreshBarReport(env, NOW));
  // Another call stores the newer report between this one's look at the table and its write.
  let raced = false;
  const slow = {DB: {...DB, prepare(query) { const s = DB.prepare(query); if (!query.startsWith('INSERT') || raced) return s; raced = true; return {bind: (...a) => ({run: async () => { await DB.prepare(query).bind('morro-bay', JSON.stringify(readBars(newer, NOW).report), null, 0, new Date(NOW + 1).toISOString(), null, null, null, new Date(NOW).toISOString()).run(); return s.bind(...a).run(); }})}; }}};
  assert.equal((await fetching(t, REAL, () => refreshBarReport(slow, NOW + HOUR))).restriction, null); assert.equal((await storedBarState(env)).report.status, 'No Restrictions');
  t.mock.method(console, 'error', () => {});
  assert.equal(await storedBarState({DB: {prepare() { throw Error('no such table'); }}}), null);
});

test('a saved trip is checked against the stored report and its own length', database, async () => {
  const {db: DB, sql} = advisorDatabase(), env = {DB}, now = NOW;
  const save = (id, launch, feet) => sql.prepare("INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,created_at,launch_point,boat_length_ft) VALUES(?,'made-up','morro-bay','central','reef','2026-12-22',6,13,12,18,6,'2026-12-20T00:00:00Z',?,?)").run(id, launch, feet);
  save('a', 'morro-bay-public-launch', 26); save('b', 'morro-bay-public-launch', 32); save('c', 'port-san-luis-launch', null); save('d', null, null);
  const run = async () => { const out = {}, inputs = new Map([[region.intelligence_feed, Promise.resolve(calm(now))], [region.daily_feed, Promise.resolve({regulations: rules})], ['marine:' + region.marine_zones.coastal, Promise.resolve({alerts: [], unread: false})]]); for (const row of sql.prepare('SELECT * FROM trips ORDER BY id').all()) { await checkTrip(env, {...row, last_assessment: null}, now, inputs); const a = JSON.parse(sql.prepare('SELECT last_assessment FROM trips WHERE id=?').get(row.id).last_assessment); out[row.id] = [a.call.blocks.join(), a.entrance?.kind]; } return out; };
  const put = state => sql.prepare('INSERT OR REPLACE INTO bar_reports(bar,report,restriction,missing,read_at) VALUES(?,?,?,0,?)').run('morro-bay', JSON.stringify(state.report), JSON.stringify(state.restriction), new Date(state.readAt).toISOString());
  assert.deepEqual(await run(), {a: ['coast-guard', 'not-checked'], b: ['coast-guard', 'not-checked'], c: ['', undefined], d: ['coast-guard', 'not-checked']}, 'before the first read');
  sql.exec("DELETE FROM alert_events"); put(after([xml('Restricted', both('30')), now]));
  assert.deepEqual(await run(), {a: ['coast-guard', 'restricted'], b: ['', 'restricted'], c: ['', undefined], d: ['coast-guard', 'restricted']});
});
