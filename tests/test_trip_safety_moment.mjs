// Both safety checks judge a moment, and are made up to a quarter hour after it, or later when runs fail. Here everything that can change does so before that moment,
// between it and the check, and after the check: the restriction or the warning itself, what can be read of it, the trip, the membership, the ways, the stop. The real
// timer, queue and checks run on a memory database with made-up people. What must come out of each class is written by hand in the two tables.
import assert from 'node:assert/strict';
import test from 'node:test';
import {bars, HOUR, TICK} from './helpers/trip-clock.mjs';
import {pacific, FRI, DAY, ZONE, OWN, AVILA, ALL, issued, world} from './helpers/trip-world.mjs';

const {stopWatching} = await import('../server/trip-page.ts');
const {checkOwnerTrips} = await import('../server/trips.ts');
const {toldNow} = await import('../server/trip-members.ts');
const {tripZones} = await import('../server/trip-zones.ts');

const time = at => new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit'}).format(at).replace(/\s[AP]M$/, '');
/** Changed as the app saves it: what was said of the old one is not what he was told of this one. */
const trip = async (s, set) => { s.sql.prepare(`UPDATE trips SET ${set},saved_at=? WHERE id='trip-pat'`).run(new Date(s.now).toISOString()); await toldNow(s.env, '?', 'trip-pat').run(); };
const person = (s, change) => { s.people.pat = {...s.people.pat, ...change}; };
/** What can happen to him, his trip and the stop, in both tables. */
const LIFE = {
  stopped: s => stopWatching(s.env, s.sql.prepare("SELECT * FROM trips WHERE id='trip-pat'").get(), s.now), removed: s => { s.sql.exec("DELETE FROM trips WHERE id='trip-pat'"); },
  ended: s => { delete s.people.pat; }, begun: s => { s.people.pat = {channels: ALL, since: s.now}; }, off: s => person(s, {channels: []}), on: s => person(s, {channels: ALL}),
  stop: s => { s.stop(); }, restart: s => { s.lift(); }, nothing() {},
};
/** Many small worlds in one test: each is closed before the next one opens. */
async function each(t, go) { const close = [], one = {mock: t.mock, after: f => close.push(f)}; try { return await go(one); } finally { for (const f of close) f(); t.mock.reset(); } }
/** The quarter hours from `from` to `until`. In those that are `lost` no trip is checked; `half`: only his is not, and what the timer and others read is read. */
async function run(s, from, until, events, lost, half) {
  const left = [...events];
  for (let now = from; now <= until; now += TICK) {
    while (left.length && left[0][0] <= now) { const [at, act] = left.shift(); s.set(at); await act(s, at); }
    if (!lost.includes(now)) await s.tick(now);
    else if (half) { await s.read(now); if (half === 'others') await checkOwnerTrips(s.env, 'zoe', now); }
  }
}
const runs = (first, n) => Array.from({length: n}, (_, i) => first + i * TICK);

// ---- the restriction: issued at 12:05, his 45 minutes are over at 12:50, the check is at 1 pm --------------------------------------------------

const noon = (minute, hour = 12) => pacific(FRI, hour, minute), WHEN = {before: noon(40), between: noon(55), after: noon(5, 13)};
const bar = (...report) => (s, at) => { s.bar = bars(at, ...report); }, lift = bar('No Restrictions'), R1 = ['Restricted', '20 ft'];
/**
 * What fails when nobody is told, for a change before the 45 minutes were over, between then and the check, and after the check: the time of issue of each restriction that
 * failed, and the time of the check that found it when no run is lost. `told`: when every message is accepted. There nothing fails, except what is named by the number of lost runs.
 */
const RESTRICTION = {
  'nothing changes': {act: LIFE.nothing, before: ['12:05 at 1:00'], between: ['12:05 at 1:00'], after: ['12:05 at 1:00']},
  'lifted': {act: lift, before: [], between: ['12:05 at 1:00'], after: ['12:05 at 1:00']},
  'a milder one, not for his boat': {act: bar('Restricted', '16 ft'), before: [], between: ['12:05 at 1:00'], after: ['12:05 at 1:00']},
  'a stricter one': {act: bar('Closed'), before: ['12:40 at 1:30'], between: ['12:05 at 1:00', '12:55 at 1:45'], after: ['12:05 at 1:00', '1:05 at 2:00'], told: {4: {between: ['12:55']}}},
  'reported again in the same words': {act: bar(...R1), before: ['12:05 at 1:00'], between: ['12:05 at 1:00'], after: ['12:05 at 1:00']},
  'lifted, and issued again in the same words a quarter hour later': {act: lift, then: bar(...R1), before: ['12:55 at 1:45'], between: ['12:05 at 1:00', '1:10 at 2:00'], after: ['12:05 at 1:00', '1:20 at 2:15'], told: {4: {between: []}}, onlyLost: [0]},
  'the file can\'t be read any more': {act: s => { s.bar = null; }, before: ['12:05 at 2:00'], between: ['12:05 at 2:15'], after: ['12:05 at 1:00']},
  'the file has no entry of ours any more': {act: s => { s.bar = '<barXML><barstatus><name>Other</name></barstatus></barXML>'; }, before: ['12:05 at 2:00'], between: ['12:05 at 2:15'], after: ['12:05 at 1:00']},
  'the file can\'t be read, and is back at 1:25: lifted at 12:45': {act: s => { s.bar = null; }, back: s => { s.bar = bars(noon(45), 'No Restrictions'); }, before: [], between: [], after: ['12:05 at 1:00']},
  'the file can\'t be read, and is back at 1:25: lifted at 12:52': {act: s => { s.bar = null; }, back: s => { s.bar = bars(noon(52), 'No Restrictions'); }, before: ['12:05 at 1:30'], between: ['12:05 at 1:30'], after: ['12:05 at 1:00']},
  'other hours': {act: s => trip(s, 'end_hour=15'), before: ['12:05 at 1:30'], between: ['12:05 at 1:00'], after: ['12:05 at 1:00']},
  'other limits': {act: s => trip(s, 'wind_limit=9'), before: ['12:05 at 1:30'], between: ['12:05 at 1:00'], after: ['12:05 at 1:00']},
  'a longer boat, which it is not for': {act: s => trip(s, 'boat_length_ft=30'), before: [], between: ['12:05 at 1:00'], after: ['12:05 at 1:00']},
  'another harbor': {act: s => trip(s, "launch_point='port-san-luis-launch',point='avila'"), before: [], between: ['12:05 at 1:00'], after: ['12:05 at 1:00']},
  'he stopped the watch': {act: LIFE.stopped, before: [], between: [], after: ['12:05 at 1:00']},
  'he removed the trip': {act: LIFE.removed, before: [], between: [], after: ['12:05 at 1:00']},
  'his membership ended': {act: LIFE.ended, before: [], between: [], after: ['12:05 at 1:00']},
  'his membership began': {none: true, act: LIFE.begun, before: ['12:05 at 1:30'], between: ['12:05 at 1:45'], after: ['12:05 at 2:00'], told: {4: {between: ['12:05']}}},
  'he switched off every way': {act: LIFE.off, before: [], between: ['12:05 at 1:00'], after: ['12:05 at 1:00']},
  'he switched on his first ways': {late: true, ways: [], act: LIFE.on, before: ['12:05 at 1:30'], between: ['12:05 at 1:45'], after: ['12:05 at 2:00']},
  'a stop stands already': {act: LIFE.stop, stops: 1, before: ['12:05 at 1:00'], between: ['12:05 at 1:00'], after: ['12:05 at 1:00'], onlyWhen: ['before', 'between']},
  'a stop from before, and an admin starts again': {act: LIFE.restart, stopped: true, stops: 2, before: ['12:05 at 1:00'], between: ['12:05 at 1:00'], after: ['12:05 at 1:00'], onlyWhen: ['before', 'between']},
};

async function restriction(t, row, {when, lost, half, told, ways}) {
  return each(t, async t => {
    const s = world(t, noon(0), row.none ? {} : {pat: {channels: row.ways ?? ways}}), at = WHEN[when], late = row.late || [...row.before, ...row.between].some(f => / at 2:/.test(f)); s.boat('pat'); s.bar = bars(noon(0, 9), 'No Restrictions');
    const events = [[noon(5), s => { if (!told) s.deafen(); s.bar = bars(noon(5), ...R1); if (row.stopped) s.stop(); }], [at, row.act], ...row.then ? [[at + TICK, row.then]] : [], ...row.back ? [[noon(25, 13), row.back]] : []].sort((a, b) => a[0] - b[0]);
    await run(s, noon(0), noon(15, late ? 15 : 14), events, lost, half);
    const failed = s.sql.prepare("SELECT at,seen,state FROM safety_check WHERE which='restriction' AND state IN ('failed','cannot') ORDER BY rowid").all();
    return {failed: failed.map(f => f.state === 'cannot' ? 'cannot be told' : `${/could not be made/.test(f.seen) ? '12:05' : time(Date.parse(`${/on \w+, (Apr \d), ([\d:]+ [AP]M)/.exec(f.seen).slice(1).join(', 2027 ')} GMT-0700`))} at ${time(f.at)}`), stops: s.stops().length};
  });
}

test('the restriction, 45 minutes after it was issued: whatever changes before then, between then and the check, and after it', async t => {
  let cases = 0; const began = performance.now();
  for (const [name, row] of Object.entries(RESTRICTION)) await t.test(name, async t => {
    const wrong = [], same = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`); };
    for (const when of row.onlyWhen ?? ['before', 'between', 'after']) for (const n of when === 'after' ? [0] : row.onlyLost ?? [0, 1, 2, 4]) for (const half of n === 1 || n === 4 ? [false, true] : [false]) for (const told of half && n < 4 ? [false] : [false, true]) for (const ways of n || told || row.ways || row.none ? [ALL] : [ALL, ['email']]) {
      const what = `${when} the check, ${n} runs lost${half ? ', the file was read' : ''}, ${told ? 'every message accepted' : 'nobody told'}, ${ways.join('+')}`, got = await restriction(t, row, {when, lost: runs(noon(0, 13), n), half, told, ways}), hours = list => list.map(f => f.split(' at ')[0]); cases++;
      if (told) same(hours(got.failed), row.told?.[n]?.[when] ?? [], what);
      else if (n) same(hours(got.failed), hours(row[when]), what);
      else same(got.failed, row[when], what);
      if (!told && row.stops) same(got.stops, row.stops, what + ', stops');
    }
    assert.deepEqual(wrong, []);
  });
  t.diagnostic(`${cases} cases in ${((performance.now() - began) / 1000).toFixed(1)} s`);
});

test('the restriction, when no check saw him in his 45 minutes, and when the report itself is late', async t => {
  const story = (t, {events, lost, half = true, told = false, people = {pat: {}}}) => each(t, async t => { const s = world(t, noon(0), people); s.boat('pat'); s.bar = bars(noon(0, 9), 'No Restrictions'); await run(s, noon(0), noon(30, 15), [[noon(1), s => { if (!told) s.deafen(); }], ...events], lost, half); return s.checks().filter(c => c.which === 'restriction').map(c => `${c.state} at ${time(c.at)}${c.source_late ? ', late' : ''}`); });
  const first = [noon(5), bar(...R1)], all = runs(noon(15), 4);
  for (const told of [false, true]) {
    assert.deepEqual(await story(t, {told, events: [first, [noon(55), lift]], lost: all}), ['failed at 1:15'], 'the timer read it, his checks failed');
    assert.deepEqual(await story(t, {told, events: [first, [noon(45), lift]], lost: all}), [], 'lifted in time');
    // Nobody can know of one that came and went while nothing was read, and no report of it is left.
    assert.deepEqual(await story(t, {told, events: [first, [noon(55), lift]], lost: all, half: false}), []);
    assert.deepEqual(await story(t, {told, events: [first], lost: all, half: false}), ['failed at 1:15, late'], 'nothing was read, and it is still there');
    assert.deepEqual(await story(t, {told, events: [[noon(58), s => { s.bar = bars(noon(5), ...R1); }], [noon(5, 13), lift]], lost: []}), ['failed at 1:00, late'], 'the report came late');
  }
  assert.deepEqual(await story(t, {events: [first, [noon(10, 13), s => { s.bar = bars(noon(45), 'No Restrictions'); }]], lost: []}), ['failed at 1:00'], 'that it was lifted in time was read only after the check');
  assert.deepEqual(await story(t, {events: [first, [noon(55), s => { s.sql.exec('DELETE FROM bar_reports'); s.bar = null; }]], lost: []}), ['failed at 2:00'], 'nothing is left of the reports: it can\'t be told, and that has an hour');
});

test('a restriction that was lifted in time, or was not for his boat any more, is done with, also when the reports of it are no longer kept', async t => {
  for (const [until, events] of [[noon(40), []], [noon(0, 14), [[noon(40), s => trip(s, 'boat_length_ft=30')]]]]) await each(t, async t => {
    const s = world(t, noon(0)); s.boat('pat', {}, [13, 20], '2027-04-04'); s.bar = bars(noon(0, 9), 'No Restrictions');
    await run(s, noon(0), noon(0, 15), [[noon(5), s => { s.deafen(); s.bar = bars(noon(5), ...R1); }], ...events, [until, lift]], []); const kept = () => s.sql.prepare('SELECT restriction_past AS past FROM bar_reports').get().past;
    assert.deepEqual(JSON.parse(kept()).map(p => [p.since, p.until]), [[noon(5), until]]); s.bar = undefined; for (const hour of [37, 59, 60, 62, 63]) await s.tick(noon(0, hour));
    assert.equal(kept(), null, 'two days'); assert.deepEqual(s.checks().filter(c => c.which === 'restriction'), []);
  });
});

test('the restriction at night, for someone who gets texts only by day: another way switched on, or texts at night, has its own 45 minutes', async t => {
  const night = (hour, minute) => pacific(DAY, hour, minute);
  const story = (t, {events, lost = [], told = false, channels = ['text']}) => each(t, async t => { const s = world(t, night(0, 45), {pat: {channels, anyHour: false}}); s.boat('pat', {}, [8, 14]); s.bar = bars(night(0, 0), 'No Restrictions'); await run(s, night(0, 45), night(6, 45), [[night(1, 5), s => { if (!told) s.deafen(); s.bar = bars(night(1, 5), ...R1); }], ...events], lost, true); return s.checks().filter(c => c.which === 'restriction').map(c => `${c.state} at ${time(c.at)}`); });
  assert.deepEqual(await story(t, {events: []}), ['failed at 5:45']); assert.deepEqual(await story(t, {events: [], told: true}), []);
  assert.deepEqual(await story(t, {events: [[night(5, 40), lift]]}), []); assert.deepEqual(await story(t, {events: [[night(5, 50), lift]], lost: [night(5, 45)]}), ['failed at 6:00']);
  for (const [name, change] of [['email', {channels: ['text', 'email']}], ['texts at night', {anyHour: true}]]) {
    const on = [night(2, 40), s => person(s, change)]; assert.deepEqual(await story(t, {events: [on], told: true}), [], name + ': told at once'); assert.deepEqual(await story(t, {events: [on]}), ['failed at 3:30'], name + ': seen at 2:45');
  }
  assert.deepEqual(await story(t, {channels: ['text', 'email'], events: [[night(1, 40), s => person(s, {channels: ['text']})]]}), ['failed at 5:45'], 'he switched the other way off in time'); assert.deepEqual(await story(t, {channels: ['text', 'email'], events: [[night(1, 55), s => person(s, {channels: ['text']})]]}), ['failed at 2:00'], 'and after its time');
});

test('the log of an NWS zone: readings that say the same are one, unless an hour lies between them, and it goes back two days', t => each(t, async t => {
  const s = world(t, noon(0)), region = globalThis.REGIONS['morro-bay'], point = region.forecast_points[0]; let logs = null;
  const read = async (hour, minute, ...list) => { s.set(noon(minute, hour)); s.alerts = {[ZONE]: list}; ({logs: [logs]} = await tripZones(s.env, region, point, 'boat', s.now, new Map())); return logs.map(r => `${time(r.from)}-${time(r.to)} ${r.alerts.length}`); }, gale = issued('Gale Warning', noon(20));
  await read(12, 0); await read(12, 15); assert.deepEqual(await read(12, 30, gale), ['12:00-12:15 0', '12:30-12:30 1']); await read(12, 45, gale); assert.deepEqual(await read(13, 0), ['12:00-12:15 0', '12:30-12:45 1', '1:00-1:00 0']);
  assert.deepEqual((await read(14, 0)).slice(2), ['1:00-1:00 0', '2:00-2:00 0'], 'nothing was read for an hour'); s.deaf.add(ZONE); assert.equal((await read(14, 15)).length, 4, 'and it is there when the zone can\'t be read'); s.deaf.clear();
  assert.equal(logs[1].alerts[0].event, 'Gale Warning'); assert.equal((await read(12 + 49, 0))[0], '12:30-12:45 1'); for (let i = 0; i < 70; i++) await read(12 + 50, i, ...i % 2 ? [gale] : []); assert.equal(logs.length, 60);
}));

// ---- the launch hour: 6 am. He was told "within" at 4:45, and a gale warning came at 4:50 ----------------------------------------------------

const dawn = (hour, minute = 0) => pacific(DAY, hour, minute), LAUNCH = {before: dawn(5, 50), between: dawn(6, 5), after: dawn(6, 20)};
const nws = (...list) => (s, at) => { s.alerts = {[ZONE]: list.map(([event, ends]) => issued(event, at, dawn(4), ends ?? dawn(12)))}; }, GALE = 'NWS Gale Warning', UNKNOWN = 'the NWS alerts', none = nws();
const over = (ends, gone) => [[dawn(4, 50), nws(['Gale Warning', ends])], [gone, none]];
/** What was in force at the launch, in the words of the failure; UNKNOWN when nobody can tell any more, which is a failure an hour later; null: no failure. `between` is after a lost run. `seen`: the same when others' checks read the NWS alerts meanwhile. */
const START = {
  'nothing changes': {act: LIFE.nothing, before: GALE, between: GALE, after: GALE},
  'cancelled': {act: none, before: null, between: UNKNOWN, after: GALE, seen: {before: null, between: GALE}, lostBefore: UNKNOWN},
  'it ran out by itself': {events: when => over(LAUNCH[when], LAUNCH[when]), before: null, between: GALE, after: GALE},
  'issued again in the same words': {act: nws(['Gale Warning']), before: GALE, between: GALE, after: GALE},
  'a milder one instead': {act: nws(['Small Craft Advisory']), before: 'NWS Small Craft Advisory', between: UNKNOWN, after: GALE, seen: {before: 'NWS Small Craft Advisory', between: GALE}, lostBefore: 'NWS Small Craft Advisory'},
  'a stricter one beside it': {act: (s, at) => { s.alerts[ZONE].push(issued('Storm Warning', at, dawn(4), dawn(12))); }, four: GALE + ', NWS Storm Warning', before: GALE, between: GALE, after: GALE},
  'the first one comes now': {calm: true, act: nws(['Gale Warning']), before: GALE, between: null, after: null, told: {4: {before: GALE}}},
  'the first one comes now, and is cancelled a quarter hour after the launch': {calm: true, act: nws(['Gale Warning']), then: [dawn(6, 16), none], before: GALE, between: null, onlyWhen: ['before'], onlyLost: [0]},
  'one that came at 5:20 was told of too late, and is over': {calm: true, act: LIFE.nothing, then: [dawn(5, 20), nws(['Gale Warning', dawn(6, 10)])], before: GALE, onlyWhen: ['before'], between: null, onlyLost: [0]},
  'the alerts can\'t be read any more': {act: s => { s.deaf.add(ZONE); }, before: GALE, between: GALE, after: GALE},
  'the alerts can\'t be read, and there was no warning': {calm: true, act: s => { s.deaf.add(ZONE); }, before: null, between: null, after: null},
  'the alerts could not be read since 4:50, and there was no warning': {calm: true, act: LIFE.nothing, then: [dawn(4, 50), s => { s.deaf.add(ZONE); }], before: UNKNOWN, onlyWhen: ['before'], between: UNKNOWN, after: UNKNOWN},
  'and they are back at 6:20 without one': {calm: true, act: LIFE.nothing, then: [dawn(4, 50), s => { s.deaf.add(ZONE); }], back: s => { s.deaf.clear(); }, before: UNKNOWN, onlyWhen: ['before'], between: UNKNOWN, after: UNKNOWN},
  'other hours': {act: s => trip(s, 'end_hour=15'), before: null, between: GALE, after: GALE},
  'other limits': {act: s => trip(s, 'wind_limit=9'), before: null, between: GALE, after: GALE},
  'he stopped the watch': {act: LIFE.stopped, before: null, between: null, after: GALE},
  'he removed the trip': {act: LIFE.removed, before: null, between: null, after: GALE},
  'his membership ended': {act: LIFE.ended, before: null, between: null, after: GALE},
  'his membership began': {none: true, act: LIFE.begun, before: GALE, between: null, after: null},
  'he switched off every way': {act: LIFE.off, before: GALE, between: GALE, after: GALE},
  'he switched on his first ways': {ways: [], act: LIFE.on, before: GALE, between: GALE, after: GALE},
  'a stop stands already': {act: LIFE.stop, stops: 1, before: GALE, between: GALE, after: GALE, onlyWhen: ['before', 'between']},
  'a stop from before, and an admin starts again': {act: LIFE.restart, stopped: true, stops: 2, before: GALE, between: GALE, after: GALE, onlyWhen: ['before', 'between']},
};
async function launch(t, row, {when, lost, half, told}, extra = AVILA, base = null) {
  return each(t, async t => {
    const s = world(t, pacific(FRI, 12), row.none ? {} : {pat: {channels: row.ways ?? ALL}}); s.boat('pat', extra); if (half) s.boat('zoe', {...extra, id: 'trip-zoe'}); await s.tick(); await s.tick(dawn(4, 45));
    const events = [[dawn(4, 46), s => { if (!told) s.deafen(); if (row.stopped) s.stop(); }], ...row.events?.(when) ?? [...row.calm ? [] : [base ?? [dawn(4, 50), nws(['Gale Warning'])]], [LAUNCH[when], row.act]], ...row.then ? [row.then] : [], ...row.back ? [[dawn(6, 20), row.back]] : []].sort((a, b) => a[0] - b[0]);
    await run(s, dawn(5), dawn([row.before, row.between, row.lostBefore].includes(UNKNOWN) || row.late ? 8 : 7, 15), events, lost, half && 'others');
    const [found] = s.sql.prepare("SELECT at,state,seen FROM safety_check WHERE which='launch'").all();
    return {found: found?.state === 'cannot' ? 'cannot be told' : found?.state === 'failed' ? /(?:in force|not be read): (.*?)\.(?: Our| *$)/.exec(found.seen)[1] : null, at: found && time(found.at), stops: s.stops().length};
  });
}

test('the launch hour: what was in force then counts, whatever changes before it, between it and a check that comes late, and after', async t => {
  let cases = 0; const began = performance.now();
  for (const [name, row] of Object.entries(START)) await t.test(name, async t => {
    const wrong = [], same = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`); };
    for (const when of row.onlyWhen ?? ['before', 'between', 'after']) for (const n of when === 'after' ? [0] : when === 'between' ? [1, 2, 4] : row.onlyLost ?? [0, 1, 2, 4]) for (const half of n === 1 || n === 4 ? [false, true] : [false]) for (const told of half && n < 4 ? [false] : [false, true]) {
      const what = `${when} the launch, ${n} runs lost${half ? ', the alerts were read' : ''}, ${told ? 'every message accepted' : 'nobody told'}`, got = await launch(t, row, {when, lost: runs(dawn(6), n), half, told}); cases++;
      same(got.found, told ? row.told?.[n]?.[when] ?? null : half && row.seen ? row.seen[when] : n && when === 'before' && row.lostBefore ? row.lostBefore : n === 4 && when === 'before' && row.four ? row.four : row[when], what);
      if (!told && row.stops) same(got.stops, row.stops, what + ', stops');
    }
    assert.deepEqual(wrong, []);
  });
  t.diagnostic(`${cases} cases in ${((performance.now() - began) / 1000).toFixed(1)} s`);
});

test('the launch hour through the Morro Bay entrance: a restriction that is lifted since, and our own hazardous reading', async t => {
  const guard = 'Coast Guard restriction at Morro Bay', first = [dawn(4, 50), bar(...R1)], hazard = 'hazardous reading of our entrance estimate';
  for (const [act, before, between, after] of [[LIFE.nothing, guard, guard, guard], [lift, null, guard, guard], [bar('Restricted', '16 ft'), null, guard, guard], [bar('Closed'), guard, guard, guard], [s => { s.bar = null; }, guard, guard, guard]]) for (const [when, want] of Object.entries({before, between, after})) for (const [n, half] of when === 'after' ? [[0, false]] : when === 'between' ? [[1, false], [4, true]] : [[0, false], [4, false]])
    assert.equal((await launch(t, {act}, {when, lost: runs(dawn(6), n), half}, OWN, first)).found, want, `${act} ${when} ${n} ${half}`);
  const rough = {...OWN, sea_limit: null, wind_limit: 20}, sea = feet => s => { s.sea = typeof feet === 'function' ? feet : () => feet; }, early = at => at < dawn(7) ? 13 : 2;
  for (const [name, base, act, when, n, want] of [['since 4:50', 13, LIFE.nothing, 'before', 0, hazard], ['since 4:50, and the check is late', 13, LIFE.nothing, 'before', 4, hazard], ['in the first hour only, and the check is late', early, LIFE.nothing, 'before', 4, hazard], ['gone before the launch', 13, sea(2), 'before', 0, null], ['a new forecast after the launch has it', 2, sea(13), 'between', 4, null], ['a new forecast after the launch has it no more', 13, sea(2), 'between', 4, 'our entrance estimate'], ['gone after the check', 13, sea(2), 'after', 0, hazard]])
    assert.equal((await launch(t, {act, late: true}, {when, lost: runs(dawn(6), n)}, rough, [dawn(4, 50), sea(base)])).found, want, name);
});

test('the launch hour when the Coast Guard\'s file had been out for a day: a report from after the launch doesn\'t tell what was in force', async t => {
  for (const [at, want] of [[dawn(6, 10), 'the Coast Guard\'s report'], [dawn(5), null]]) await each(t, async t => {
    const s = world(t, pacific(FRI, 5, 30)); s.boat('pat', OWN); await s.tick(); s.bar = null; await s.tick(dawn(4, 45));
    await run(s, dawn(5), dawn(7, 15), [[dawn(4, 50), s => s.deafen()], [dawn(6, 20), s => { s.bar = bars(at, 'No Restrictions'); }]], []); const [row] = s.sql.prepare("SELECT state,seen FROM safety_check WHERE which='launch'").all();
    assert.equal(row.state === 'fine' ? null : /not be read: (.*)\.$/.exec(row.seen)[1], want);
  });
});

test('a warning that NWS issued anew just before a late check counts from its first time, and one that came at 5:50 is judged by what he knew at 6:35', async t => {
  assert.equal((await launch(t, START['issued again in the same words'], {when: 'between', lost: runs(dawn(6), 1)})).at, '6:15'); assert.equal((await launch(t, START['issued again in the same words'], {when: 'before', lost: []})).at, '6:00');
  assert.equal((await launch(t, START['the first one comes now'], {when: 'before', lost: []})).at, '6:45'); assert.equal((await launch(t, START.cancelled, {when: 'between', lost: runs(dawn(6), 1)})).at, '7:15', 'it can\'t be told, and that has an hour');
  assert.equal(HOUR, 4 * TICK);
});
