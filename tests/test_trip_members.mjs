// The messages of members, from the clock to the ways out: the real Worker app, cron, queue consumer and trip check on a memory database, with a made-up
// forecast, made-up warnings, made-up senders and made-up people (tests/helpers/trip-clock.mjs). What goes when is tests/test_trip_schedule.mjs.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {bars, clock, D1_QUERIES, HOUR, MINUTE, notice, TICK} from './helpers/trip-clock.mjs';
import {freeStory, START} from './fixtures/trip-members/free-story.mjs';

const {app} = await import('../server/app.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');
const {emailOf, plugs} = await import('../server/trip-plugs.ts');
const {tripReceipt} = await import('../server/trip-members.ts');
const {checkOwnerTrips, checkTrips, prune} = await import('../server/trips.ts');
const {useBucket} = await import('../server/feeds.ts');

const pacific = (date, hour, minute = 0) => Date.parse(`${date}T00:00:00-07:00`) + hour * HOUR + minute * MINUTE;
const WED = '2027-03-31', THU = '2027-04-01', FRI = '2027-04-02', DAY = '2027-04-03', SUN = '2027-04-04', ZONE = 'PZZ645';
const ALL = ['push', 'email', 'text'], OWN = {travel_mode: 'boat', boat_length_ft: 18, launch_point: 'morro-bay-public-launch', morning_hour: 4};
const NUMBER = '+1805555' + '0123', ADDRESS = 'pat@' + 'example.com';
const PROMISES = {'renewal 30 days later': 'Your end date moves 30 days later.', 'free trip given again': 'Your free trip is yours again.'};
const clockOf = at => new Intl.DateTimeFormat('en-GB', {timeZone: 'America/Los_Angeles', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(at).replace(',', '');

/** A world with members: `people` is owner to what the plug answers. Every sender accepts until `answer` says otherwise. */
function world(t, start, people = {pat: {}}) {
  const s = clock(t, start), before = {...plugs};
  t.after(() => Object.assign(plugs, before));
  Object.assign(s, {people, sent: [], answer: {}, n: 0, /** Messages the queue holds back, and until when. */ later: []});
  const {sendBatch} = s.env.TRIP_QUEUE, {tick} = s;
  s.env.TRIP_QUEUE = {sendBatch: async list => { for (const m of list) if (m.delaySeconds && !m.body.tried) s.later.push({at: s.now + m.delaySeconds * 1000, body: m.body}); else await sendBatch([m]); }};
  /** Time passes until the next one of them comes, and it is delivered. */
  s.wait = async () => { const next = s.later.sort((a, b) => a.at - b.at).shift(); s.set(Math.max(s.now, next.at)); s.queued.push(next.body); await s.deliver(); };
  s.tick = async (now = s.now) => { while (s.later.some(m => m.at <= now)) await s.wait(); await tick(now); };
  s.env.IDENTITY_PROVIDER = 'skippercast';
  useBucket(s.env);
  const sender = way => ({async send(env, message) {
    s.sent.push({way, at: s.now, ...message});
    return s.answer[way] ? s.answer[way](message) : {status: 'accepted', id: `${way}-made-up-${++s.n}`};
  }});
  Object.assign(plugs, {memberOf: async (env, owner) => s.people[owner] ? {channels: ALL, anyHour: true, plan: 'paying', since: start - 30 * 24 * HOUR, ...s.people[owner]} : null, text: sender('text'), email: sender('email'), promises: PROMISES, waitMs: 20});
  s.member = (owner, extra = {}, hours = [6, 13]) => s.trip(owner, DAY, hours[0], hours[1], {...OWN, ...extra});
  s.rows = (owner = 'pat') => s.sql.prepare('SELECT * FROM trip_message WHERE owner=? ORDER BY at,rowid').all(owner).map(r => ({...r}));
  s.short = owner => s.rows(owner).map(r => `${clockOf(r.at)} ${r.kind} ${ALL.filter(c => r[c]).map(c => r[c] === 'accepted' ? c : `${c}:${r[c]}`).join('+')}`);
  s.owed = () => s.sql.prepare('SELECT owner,trip_id,remedy,done_at FROM trip_remedy ORDER BY rowid').all().map(r => ({...r}));
  s.all = () => s.pushes.length + s.sent.length;
  /** A queue message, without the timer. */
  s.again = async (owner = 'pat') => { s.queued.push({owners: [owner], slot: 'again'}); await s.deliver(); };
  return s;
}
async function signIn(s, owner) {
  const token = owner.padEnd(43, 'x'), digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
  s.sql.prepare('INSERT OR IGNORE INTO users(id,created_at,display_name) VALUES(?,?,?)').run(owner, new Date(s.now).toISOString(), 'Made Up');
  // Saving and changing a trip asks for the terms (tests/test_email_sign_in.mjs).
  s.sql.prepare("INSERT OR IGNORE INTO terms_acceptance(id,account,version,words,language,accepted_at) VALUES(?,?,?,'made up','en',?)").run('tick-' + owner, owner, TRIP_TERMS.version, new Date(s.now).toISOString());
  s.sql.prepare('INSERT OR IGNORE INTO sessions(id,user_id,created_at,expires_at) VALUES(?,?,?,?)').run(digest, owner, new Date(s.now).toISOString(), Math.floor(s.now / 1000) + 30 * 86400);
  return `__Host-sc_session=${token}`;
}
const call = async (s, owner, method, path, body) => app.fetch(new Request('https://skippercast.com' + path, {method, headers: {Cookie: await signIn(s, owner), Origin: 'https://skippercast.com', 'Content-Type': 'application/json'}, ...body ? {body: JSON.stringify(body)} : {}}), s.env);
const windy = (s, from, wind = 17) => { s.wind = hour => hour >= from ? wind : 5; };

// ---- everyone who is no member -------------------------------------------------------------------------------------

test('who is no member gets what he got before, to the byte', async t => {
  const before = JSON.parse(readFileSync(new URL('./fixtures/trip-members/free-alerts.json', import.meta.url), 'utf8'));
  assert.ok(before.events.length > 60 && before.words.length > 60 && before.pushes.length >= before.words.length);
  await t.test('nothing plugged in: no extra trip queries on the shared timer', async t => {
    assert.equal(plugs.memberOf, null); assert.equal(plugs.text, null); assert.equal(emailOf({}), null);
    // The fixture predates fleet maintenance (four calls per tick) and the daily truth check
    // (five at 05:00 Pacific, then one lookup per tick). This entire week is on PDT.
    let tick = 0;
    const queries = before.queries.map(run => {
      if (!run.startsWith('cron ')) return run;
      assert.equal(run, 'cron 5');
      const time = (START + tick++ * TICK - 7 * HOUR) % (24 * HOUR);
      const truth = time < 5 * HOUR ? 0 : time === 5 * HOUR ? 5 : 1;
      return `cron ${5 + 4 + truth}`;
    });
    const {got, s} = await freeStory(t);
    assert.ok(s.runs.every(r => r.queries <= D1_QUERIES));
    assert.deepEqual(got, {...before, queries});
  });
  await t.test('with members and senders in the same world', async t => {
    const plugged = {...plugs}, sent = []; t.after(() => Object.assign(plugs, plugged));
    const sender = {send: async (env, message) => { sent.push(message.owner); return {status: 'accepted', id: 'made-up-id-1'}; }};
    const {got, s} = await freeStory(t, s => {
      Object.assign(plugs, {memberOf: async (env, owner) => owner === 'zed' ? {channels: ALL, anyHour: true, plan: 'paying', since: 0} : null, text: sender, email: sender});
      s.trip('zed', DAY, 6, 13, OWN); s.sql.exec("DELETE FROM subscriptions WHERE owner='zed'");
    });
    // With email on a run takes fewer people, so what goes out at the same moment can go in another order.
    const inOrder = story => Object.fromEntries(Object.entries({...story, queries: null}).map(([key, list]) => [key, Array.isArray(list) ? list.map(one => JSON.stringify(one)).sort() : list]));
    assert.deepEqual(inOrder(got), inOrder(before));
    assert.deepEqual([...new Set(sent)], ['zed']); assert.ok(sent.length > 10);
    assert.deepEqual(s.sql.prepare('SELECT DISTINCT owner FROM trip_message').all().map(r => r.owner), ['zed']);
    assert.equal(s.said('zed').length, 0, 'and the member gets none of the free alerts');
  });
});

// ---- the whole trip --------------------------------------------------------------------------------------------------

test('a member\'s whole trip of 72 hours, through the real timer: the table of the schedule', async t => {
  const s = world(t, pacific(WED, 5), {'text, any hour': {}, text: {anyHour: false}, 'push and email': {channels: ['push', 'email'], anyHour: false}, 'free, not the first': {anyHour: false, plan: 'free'}});
  for (const owner of Object.keys(s.people)) s.member(owner, {morning_hour: owner === 'text' ? 5 : 4});
  const nine = pacific(DAY, 9), ten = pacific(DAY, 10);
  s.wind = hour => hour !== nine ? 5 : s.now >= pacific(DAY, 3) ? 17 : s.now >= pacific(WED, 22) && s.now < pacific(THU, 10) ? 11 : 5;
  await s.run(pacific(DAY, 14), now => {
    s.readable = now < pacific(THU, 14) || now >= pacific(THU, 15, 30);
    if (now >= pacific(DAY, 8)) s.bar = bars(pacific(DAY, 8), 'Restricted', '20 ft');
    if (now >= ten) s.alerts = {[ZONE]: [notice('Small Craft Advisory', ZONE, ten, pacific(DAY, 20))]};
  });
  const table = new Map();
  for (const owner of Object.keys(s.people)) for (const r of s.rows(owner)) {
    const line = table.get(r.at) ?? {}; line[owner] = `${r.kind}: ${ALL.filter(c => r[c] === 'accepted').join(', ')}${r.text === 'held' ? ' (text waits)' : ''}`; table.set(r.at, line);
  }
  const all = 'push, email, text', two = 'push, email', got = [...table].sort(([a], [b]) => a - b).map(([at, line]) => [clockOf(at), ...Object.keys(s.people).map(owner => line[owner] ?? '')]);
  for (const line of got) t.diagnostic(`| ${line.join(' | ')} |`);
  assert.deepEqual(got, [
    ['Wed 06:00', 'first: ' + all, 'first: ' + all, 'first: ' + two, 'first: ' + all],
    ['Wed 22:00', 'worse: ' + all, `worse: ${two} (text waits)`, 'worse: ' + two, ''],
    ['Thu 05:00', '', 'worse: text', '', ''],
    ['Thu 10:00', 'changed: ' + all, 'changed: ' + all, 'changed: ' + two, ''],
    ['Thu 14:00', 'could-not-check: ' + all, 'could-not-check: ' + all, 'could-not-check: ' + two, 'could-not-check: ' + all],
    ['Thu 15:30', 'resumed: ' + all, 'resumed: ' + all, 'resumed: ' + two, 'resumed: ' + all],
    ['Fri 18:00', 'evening: ' + all, 'evening: ' + all, 'evening: ' + two, 'evening: ' + all],
    ['Sat 03:00', 'worse: ' + all, `worse: ${two} (text waits)`, 'worse: ' + two, ''],
    ['Sat 04:00', 'morning: ' + all, '', 'morning: ' + two, ''],
    ['Sat 05:00', '', 'morning: ' + all, '', ''],
    ['Sat 08:00', 'restriction-out: ' + all, 'restriction-out: ' + all, 'restriction-out: ' + two, 'restriction-out: ' + all],
    ['Sat 10:00', 'warning: ' + all, 'warning: ' + all, 'warning: ' + two, 'warning: ' + all],
  ]);
  // What was written as sent is what the made-up phone, mailbox and number got.
  for (const owner of Object.keys(s.people)) {
    const count = way => s.rows(owner).filter(r => r[way] === 'accepted').length;
    assert.deepEqual([s.pushes.filter(p => p.owner === owner).length, ...['email', 'text'].map(way => s.sent.filter(m => m.owner === owner && m.way === way).length)], [count('push'), count('email'), count('text')]);
    assert.equal(s.said(owner).length, 0, 'none of the free alerts');
  }
  assert.deepEqual(s.owed(), []); assert.deepEqual(s.dead, []);
  assert.ok(Math.max(...s.runs.map(r => r.queries)) <= D1_QUERIES);
});

test('a tap on a push opens the page its message links to; without a page it opens the app', async t => {
  const told = [], encrypt = crypto.subtle.encrypt.bind(crypto.subtle), {stopWatching} = await import('../server/trip-page.ts');
  t.mock.method(crypto.subtle, 'encrypt', (how, key, data) => { told.push(JSON.parse(new TextDecoder().decode(data).replace(/[\u0000-\u0002]+$/, ''))); return encrypt(how, key, data); });
  for (const [name, stop, after] of [['stopped', s => stopWatching(s.env, s.sql.prepare('SELECT * FROM trips').get(), s.now), page => page],
    ['removed', async s => assert.equal((await call(s, 'pat', 'DELETE', '/api/trips', {id: 'trip-pat'})).status, 200), () => '/#forecast']]) await t.test(name, async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); told.length = 0; await s.tick();
    const page = /skippercast\.com(\/t\/[\w-]{16})$/m.exec(s.sent.find(m => m.way === 'email').body)[1];
    await stop(s); s.set(s.now + TICK); await s.tick();
    assert.deepEqual(told.map(m => m.url), [page, after(page)]); assert.match(told[1].body, /stopped watching/);
  });
});

test('the link in a message opens the trip page for someone who is not signed in, and the page quotes the message', async t => {
  const s = world(t, pacific(THU, 12)); s.member('pat'); s.env.ASSETS = {fetch: async () => new Response('')};
  await s.tick();
  assert.deepEqual([...new Set(s.sent.map(m => /skippercast\.com\/t\/[\w-]{16}(?=$|\s)/m.exec(m.body)?.[0]))].length, 1);
  const link = /skippercast\.com(\/t\/[\w-]{16})/.exec(s.sent.find(m => m.way === 'text').body)[1], {TRIP_TERMS} = await import('../web/trip-page-terms.ts');
  const open = async headers => { const r = await app.fetch(new Request('https://skippercast.com' + link, {headers}), s.env); assert.equal(r.status, 200); return (await r.text()).replace(/<[^>]*>/g, ' ').replaceAll('&#39;', "'").replace(/\s+/g, ' '); };
  assert.match(await open({}), /Sat, Apr 3/);
  const ticked = {Cookie: `__Host-sc_terms=${TRIP_TERMS.version}`};
  assert.doesNotMatch(await open(ticked), /last message/i, 'the page says the same');
  windy(s, pacific(DAY, 9)); s.set(s.now + 5 * MINUTE);
  assert.match(await open(ticked), /last message.*WITHIN your limits all trip/i);
  s.set(pacific(SUN, 9));
  assert.match(await open(ticked), /WITHIN your limits all trip/, 'and the day after it says what was last sent');
});

// ---- once, and never lost ----------------------------------------------------------------------------------------------

test('the same check twice at once sends once', async t => {
  const s = world(t, pacific(THU, 12)); s.member('pat');
  // Both have read before either writes.
  let waiting = [];
  const gate = {...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { if (list.some(q => /^INSERT OR IGNORE INTO trip_message/.test(q.query))) await new Promise(go => { waiting.push(go); if (waiting.length === 2) waiting.forEach(g => g()); }); return s.env.DB.batch(list); }}};
  const two = await Promise.all([checkOwnerTrips(gate, 'pat', s.now), checkOwnerTrips(gate, 'pat', s.now)]);
  assert.equal(waiting.length, 2); assert.deepEqual(s.short(), ['Thu 12:00 first push+email+text']); assert.equal(s.all(), 3); assert.equal(two[0].delivered + two[1].delivered, 1);
  await s.again(); assert.equal(s.all(), 3, 'a queue message that comes again');
  assert.equal(s.later.length, 1); await s.wait(); assert.equal(s.all(), 3, 'the one that lost asked for another check'); assert.deepEqual(s.later, []);
  // They saw different things, so their messages have different keys: still one of them speaks, and the next check says the rest.
  waiting = []; s.set(pacific(THU, 13));
  windy(s, pacific(DAY, 9)); const worse = checkOwnerTrips(gate, 'pat', s.now);
  while (!waiting.length) await new Promise(setImmediate);
  s.alerts = {[ZONE]: [notice('Gale Warning', ZONE, pacific(DAY, 5), pacific(DAY, 20))]};
  await Promise.all([worse, checkOwnerTrips(gate, 'pat', s.now)]);
  assert.deepEqual(s.short().slice(1), ['Thu 13:00 worse push+email+text']);
  await s.tick(s.now + TICK); assert.deepEqual(s.short().slice(2), ['Thu 13:01 warning push+email+text'], 'as soon as the first one is surely done');
});

/** The environment of a Worker that stops: `at` is the first query it no longer makes, or with `after` the last one it does. */
const stopping = (s, at, after = false) => { const stop = {on: true}; return [{...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { const here = stop.on && list.some(q => at.test(q.query)); if (here && !after) throw Error('stopped'); const out = await s.env.DB.batch(list); if (here) throw Error('stopped'); return out; }}}, stop]; };
const WRITES = /^INSERT OR IGNORE INTO trip_message/, ANSWERS = /^UPDATE trip_message/;

test('a Worker that stops: at each point, what is written, what went, and what the next checks do', async t => {
  const stories = {
    'before the row': {at: WRITES, after: false, rows: [], went: 0, later: ['Thu 12:15 first push+email+text']},
    'between the row and sending': {at: WRITES, after: true, rows: ['Thu 12:00 first push:open+email:open+text:open'], went: 0, later: ['Thu 12:30 first push+email+text']},
    'between sending and the answers': {at: ANSWERS, after: false, rows: ['Thu 12:00 first push:open+email:open+text:open'], went: 3, later: ['Thu 12:30 first push+email+text']},
    'after the answers': {at: ANSWERS, after: true, rows: ['Thu 12:00 first push+email+text'], went: 3, later: []},
  };
  for (const [name, {at, after, rows, went, later}] of Object.entries(stories)) await t.test(name, async t => {
    const s = world(t, pacific(THU, 11, 45)); await s.tick(); s.set(pacific(THU, 12)); s.member('pat');
    const [env] = stopping(s, at, after);
    await assert.rejects(checkOwnerTrips(env, 'pat', s.now), /stopped/);
    assert.deepEqual(s.short(), rows); assert.equal(s.all(), went);
    await checkOwnerTrips(s.env, 'pat', s.now);
    if (rows.length) assert.deepEqual([s.short(), s.all()], [rows, went], 'the queue brings the message again: nothing goes twice');
    else return assert.deepEqual([s.short(), s.all()], [['Thu 12:00 first push+email+text'], 3], 'decided again');
    await s.run(s.now + 3 * HOUR);
    assert.deepEqual(s.short(), [...rows, ...later]); assert.equal(s.all(), went + 3 * later.length);
    if (later.length) assert.deepEqual(s.rows().map(r => r.try), [1, 2]); // two tries of one message
    assert.equal(new Set(s.rows().map(r => r.key)).size, 1);
  });
  await t.test('an apology without answers is tried again, and what is owed for it is written once, with its first row', async t => {
    for (const [at, after] of [[WRITES, true], [ANSWERS, false]]) await t.test(`${at} ${after}`, async t => {
      const s = world(t, pacific(FRI, 12)); s.member('pat'); await s.tick();
      s.set(pacific(FRI, 19));
      const [env] = stopping(s, at, after);
      await assert.rejects(checkOwnerTrips(env, 'pat', s.now), /stopped/);
      assert.deepEqual(s.owed(), [{owner: 'pat', trip_id: 'trip-pat', remedy: 'renewal 30 days later', done_at: null}]);
      await s.run(pacific(FRI, 23));
      assert.deepEqual(s.short().filter(r => /missed/.test(r)), ['Fri 19:00 missed push:open+email:open+text:open', 'Fri 19:30 missed push+email'], 'three texts that day may have gone'); assert.equal(s.owed().length, 1);
      assert.match(s.sent.findLast(m => m.way === 'email' && /We missed/.test(m.body)).body, /Your end date moves 30 days later/);
      assert.equal(s.rows().filter(r => r.kind === 'evening' && r.push === 'accepted').length, 1, 'the evening message itself still comes');
    });
    const s = world(t, pacific(FRI, 12)); s.member('pat'); await s.tick(); s.set(pacific(FRI, 19));
    await assert.rejects(checkOwnerTrips(stopping(s, WRITES)[0], 'pat', s.now), /stopped/);
    assert.deepEqual([s.owed(), s.rows().length], [[], 1], 'both or neither');
  });
  await t.test('an apology that was answered with "open" is never sent a second time', async t => {
    const s = world(t, pacific(FRI, 12)); s.member('pat'); await s.tick(); s.set(pacific(FRI, 19));
    s.pushStatus = 400; s.answer = {text: () => ({status: 'open', id: 'SM-made-up-7'}), email: () => { throw Error('gone'); }};
    await s.tick(); s.pushStatus = 201; s.answer = {}; await s.run(pacific(DAY, 3));
    assert.deepEqual(s.short().filter(r => /missed/.test(r)), ['Fri 19:00 missed push:failed+email:open+text:open']);
  });
  await t.test('a run that has only a text to hold back sends nothing, so nobody waits for its answers', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['text'], anyHour: false}}); s.member('pat'); await s.tick();
    windy(s, pacific(DAY, 9), 11); await s.tick(pacific(THU, 23)); assert.deepEqual(s.short().slice(1), ['Thu 23:00 worse text:held']);
    await s.again(); assert.deepEqual(s.later, []);
  });
});

test('nothing goes for a trip that is stopped, removed or changed while its check runs', async t => {
  for (const change of ['UPDATE trips SET enabled=0', 'DELETE FROM trips', "UPDATE trips SET saved_at='2027-04-01T19:00:01.000Z'"]) await t.test(change, async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat');
    const env = {...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { if (list.some(q => WRITES.test(q.query))) s.sql.exec(change); return s.env.DB.batch(list); }}};
    await checkOwnerTrips(env, 'pat', s.now);
    assert.deepEqual([s.rows(), s.all()], [[], 0]);
  });
});

/** The environment of a check that stands still right after it has written its rows, before it sends. */
const halting = s => { const at = {}; at.reached = new Promise(go => { at.here = go; }); at.held = new Promise(go => { at.go = go; }); return [{...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { const out = await s.env.DB.batch(list); if (list.some(q => WRITES.test(q.query))) { at.here(); await at.held; } return out; }}}, at]; };
const GALE = [notice('Gale Warning', ZONE, pacific(DAY, 5), pacific(DAY, 20))];
/** Told on Thursday at noon; an hour later one check has "worse" written down and has not sent it yet, and a Gale Warning is out. */
async function halfway(t, people) {
  const s = world(t, pacific(THU, 12), people); s.member('pat'); await s.tick(); s.set(pacific(THU, 13)); windy(s, pacific(DAY, 9), 11);
  const [env, at] = halting(s), first = checkOwnerTrips(env, 'pat', s.now); await at.reached;
  s.alerts = {[ZONE]: GALE}; s.sent.length = 0; s.pushes.length = 0; s.set(s.now + 10000);
  return {s, go: async () => { at.go(); await first; }};
}
const mails = s => s.sent.filter(m => m.way === 'email').map(m => /Gale/.test(m.body) ? 'warning' : /stopped watching/.test(m.body) ? 'stopped' : 'worse');

test('while one check is sending, another one of that trip decides nothing: the older message never follows the newer one', async t => {
  await t.test('it asks for a check for when the minute is over', async t => {
    const {s, go} = await halfway(t), out = await checkOwnerTrips(s.env, 'pat', s.now);
    assert.deepEqual([out.delivered, out.held, s.all(), s.rows().length], [0, 0, 0, 2]); assert.deepEqual(s.later.map(m => [m.at, m.body.owners]), [[pacific(THU, 13, 1), ['pat']]]);
    await go(); assert.deepEqual(mails(s), ['worse']); await s.wait();
    assert.deepEqual(mails(s), ['worse', 'warning']); assert.deepEqual(s.short().slice(1), ['Thu 13:00 worse push+email+text', 'Thu 13:01 warning push+email+text']); assert.deepEqual([s.later, s.queued], [[], []]);
  });
  await t.test('the first one never comes back: the minute is waited for once, and the warning not half an hour', async t => {
    const {s} = await halfway(t); await checkOwnerTrips(s.env, 'pat', s.now); await s.wait();
    assert.deepEqual(mails(s), ['warning']); assert.deepEqual(s.short().slice(1), ['Thu 13:00 worse push:open+email:open+text:open', 'Thu 13:01 warning push+email+text']); assert.deepEqual([s.later, s.queued], [[], []]);
  });
  await t.test('the first one stands still for longer than a minute: it no longer sends', async t => {
    const {s, go} = await halfway(t); s.set(pacific(THU, 13, 2)); await s.again(); assert.deepEqual(mails(s), ['warning']);
    await go(); assert.deepEqual(mails(s), ['warning']); assert.equal(s.all(), 3); await s.run(pacific(THU, 15)); assert.deepEqual(mails(s), ['warning']);
  });
  for (const [name, queue] of [['without a queue', undefined], ['with a queue that takes nothing', {sendBatch: async () => { throw Error('queue'); }}]]) await t.test(name + ' the next quarter hour does it', async t => {
    const {s, go} = await halfway(t); await checkOwnerTrips({...s.env, TRIP_QUEUE: queue}, 'pat', s.now); assert.equal(s.all(), 0); await go();
    await s.tick(pacific(THU, 13, 15)); assert.deepEqual(mails(s), ['worse', 'warning']);
  });
  await t.test('one question to the queue for all his trips, and a trip nobody is sending for is not held up', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['email']}}); for (const id of ['a', 'b', 'c']) { s.sql.exec('DELETE FROM subscriptions'); s.member('pat', {id}); }
    await s.tick(); s.sql.prepare("UPDATE trip_message SET email='open',sending=? WHERE trip_id<>'c'").run(s.now); s.alerts = {[ZONE]: GALE}; s.set(s.now + 1000); await s.again();
    assert.deepEqual(s.rows().slice(3).map(r => [r.trip_id, r.kind]), [['c', 'warning']]); assert.equal(s.later.length, 1);
    await s.wait(); assert.deepEqual(s.rows().slice(4).map(r => [r.trip_id, r.kind]), [['a', 'warning'], ['b', 'warning']]); assert.deepEqual(s.later, []);
  });
  await t.test('"stopped" waits for it too', async t => {
    const {s, go} = await halfway(t), {stopWatching} = await import('../server/trip-page.ts'); await stopWatching(s.env, s.sql.prepare('SELECT * FROM trips').get(), s.now);
    await s.again(); assert.equal(s.all(), 0); await go(); await s.wait(); assert.deepEqual(mails(s), ['worse', 'stopped']); await s.run(pacific(THU, 15)); assert.deepEqual(mails(s), ['worse', 'stopped']);
  });
  await t.test('an apology with nothing to send asks for nothing', async t => {
    // Only texts, none at night, and the trip is over before 5 am: what is owed is written, and no check follows on another.
    const s = world(t, pacific(THU, 12), {pat: {channels: ['text'], anyHour: false}}); s.member('pat', {morning_hour: null}, [1, 4]); await s.tick();
    await s.tick(pacific(DAY, 2)); assert.equal(s.owed().length, 1); assert.deepEqual([s.later, s.queued], [[], []]);
  });
});

/** So long that a sender would no longer have to answer within the minute; and the environment of a check that stands still that long right after it has written its rows. */
const STALL = 59990, stalling = (s, ms, then = () => {}) => ({...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { const out = await s.env.DB.batch(list); if (list.some(q => WRITES.test(q.query))) { s.set(s.now + ms); then(); } return out; }}});

test('a message that its own check decides not to send is no message: no try, no slot, no cap, and the next check decides anew at once', async t => {
  const sends = (s, from) => s.sent.slice(from).filter(m => m.way === 'email').length;
  await t.test('the second of two, after a slow first one', async t => {
    const s = world(t, pacific(FRI, 12)); s.member('pat'); await s.tick(); s.set(pacific(FRI, 19)); const before = s.sent.length;
    s.answer.email = () => { s.set(pacific(FRI, 19) + STALL); return {status: 'accepted', id: 'mail-made-up-' + ++s.n}; };
    await checkOwnerTrips(s.env, 'pat', s.now); s.answer = {};
    assert.deepEqual(s.short().slice(1), ['Fri 19:00 missed push+email+text', 'Fri 19:00 evening ']); assert.deepEqual([s.rows().at(-1).sending, sends(s, before)], [null, 1]);
    assert.deepEqual(s.later.map(m => m.at), [pacific(FRI, 19) + STALL + 1000]); await s.wait();
    assert.deepEqual(s.short().slice(3), ['Fri 19:01 evening push+email+text']); assert.equal(sends(s, before), 2); assert.deepEqual(s.later, []);
    await s.run(pacific(DAY, 3)); assert.equal(s.rows().length, 4);
  });
  await t.test('an apology: said by the next check, and what is owed for it stays once', async t => {
    const s = world(t, pacific(FRI, 12)); s.member('pat'); await s.tick(); s.set(pacific(FRI, 19)); const before = s.all();
    const out = await checkOwnerTrips(stalling(s, STALL), 'pat', s.now); assert.deepEqual([out.delivered, out.held], [0, 0]);
    assert.deepEqual([s.short().slice(1), s.all() - before, s.owed().length], [['Fri 19:00 missed ', 'Fri 19:00 evening '], 0, 1]);
    await s.wait(); assert.deepEqual(s.short().slice(3), ['Fri 19:01 missed push+email+text', 'Fri 19:01 evening push+email+text'], 'the texts of the first two count for no cap'); assert.equal(s.owed().length, 1);
  });
  await t.test('without a queue the next quarter hour does it, not the next half hour', async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); await checkOwnerTrips({...stalling(s, STALL), TRIP_QUEUE: undefined}, 'pat', s.now); assert.equal(s.all(), 0);
    await s.tick(pacific(THU, 12, 15)); assert.deepEqual(s.short(), ['Thu 12:00 first ', 'Thu 12:15 first push+email+text']);
  });
  await t.test('nor does it count for his other trip in the same run', async t => {
    const s = world(t, pacific(THU, 6)); s.member('pat'); s.sql.exec('DELETE FROM subscriptions'); s.member('pat', {id: 'trip-2'}); await s.tick();
    // One more text fits this month, and both trips have good news.
    const used = s.rows().reduce((n, r) => n + r.segments, 0), one = s.rows()[0].segments; let stood = false;
    s.sql.prepare("INSERT INTO trip_message(id,owner,trip_id,key,try,kind,at,text,segments,found) VALUES('x','pat','trip-old','k',1,'first',?,'accepted',?,'null')").run(pacific(THU, 1), 60 - used - 3 * one);
    windy(s, pacific(DAY, 9), 11); await s.tick(pacific(THU, 7)); windy(s, pacific(DAY, 9), 5); s.set(pacific(THU, 8));
    const slow = {...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { const out = await s.env.DB.batch(list); if (!stood && list.some(q => WRITES.test(q.query))) { stood = true; s.set(s.now + STALL); } return out; }}};
    await checkOwnerTrips(slow, 'pat', s.now); assert.deepEqual(s.short().slice(-2), ['Thu 08:00 changed ', 'Thu 08:00 changed push+email+text']);
  });
  await t.test('it touches only a row that is still its own', async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); await checkOwnerTrips(stalling(s, STALL, () => s.sql.exec('UPDATE trip_message SET sending=sending+1')), 'pat', s.now);
    assert.deepEqual(s.short(), ['Thu 12:00 first push:open+email:open+text:open']); assert.equal(s.all(), 0);
  });
});

/** The environment of a check that has sent and stands still before it writes the answers. */
const pausing = s => { const at = {}; at.reached = new Promise(go => { at.here = go; }); at.held = new Promise(go => { at.go = go; }); return [{...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { if (list.some(q => ANSWERS.test(q.query))) { at.here(); await at.held; } return s.env.DB.batch(list); }}}, at]; };

test('what he was told last never goes back: the late answers of an older message', async t => {
  const story = async (t, after) => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); await s.tick(); s.set(pacific(THU, 13)); windy(s, pacific(DAY, 9), 11);
    const [env, at] = pausing(s), first = checkOwnerTrips(env, 'pat', s.now); await at.reached;
    s.alerts = {[ZONE]: GALE}; s.set(pacific(THU, 13, 2)); await after(s); at.go(); await first; return s;
  };
  const warned = s => (s.stored('pat').warnings ?? []).join();
  await t.test('a newer one was told', async t => { const s = await story(t, s => s.again()); assert.deepEqual(s.short().slice(1), ['Thu 13:00 worse push+email+text', 'Thu 13:02 warning push+email+text']); assert.equal(warned(s), 'Gale Warning'); });
  await t.test('a newer one reached nobody: then the older one is the last he was told', async t => {
    const s = await story(t, async s => { s.pushStatus = 400; s.answer = {text: () => ({status: 'failed'}), email: () => ({status: 'failed'})}; await checkOwnerTrips(s.env, 'pat', s.now); });
    assert.equal(warned(s), ''); assert.equal(s.stored('pat').checked_at, new Date(pacific(THU, 13)).toISOString());
  });
  await t.test('a receipt has accepted the newer one, and its check stopped before its answers', async t => {
    const s = await story(t, async s => {
      const {text} = plugs; plugs.text = {send: async (env, m) => { await tripReceipt(s.env, {channel: 'text', id: 'SM-made-up-early', ref: m.ref}, 'accepted', s.now); return {status: 'open', id: 'SM-made-up-early'}; }};
      await assert.rejects(checkOwnerTrips(stopping(s, ANSWERS)[0], 'pat', s.now), /stopped/); plugs.text = text;
    });
    assert.deepEqual([s.rows().at(-1).text, s.rows().at(-1).sending !== null], ['accepted', true]); assert.equal(warned(s), 'Gale Warning', 'the receipt wrote it, and the older one is not written over it');
    // Changed since: what was said of the trip as it was is not put back.
    s.sql.exec("UPDATE trips SET last_assessment=NULL,saved_at='2027-04-01T20:05:00.000Z'"); await tripReceipt(s.env, {channel: 'text', id: 'SM-made-up-early'}, 'accepted', s.now); assert.equal(s.sql.prepare('SELECT last_assessment FROM trips').get().last_assessment, null);
  });
  await t.test('he changed the trip before the answers came: what was said of the old one is not written into it', async t => {
    const s = await story(t, async s => { s.sql.exec("UPDATE trips SET last_assessment=NULL,saved_at='2027-04-01T20:01:00.000Z'"); });
    assert.equal(s.sql.prepare('SELECT last_assessment FROM trips').get().last_assessment, null); assert.equal(s.rows().at(-1).push, 'accepted');
  });
  await t.test('he is no member any more, and a free alert was the newer one', async t => {
    const s = await story(t, async s => { s.people = {}; await s.again(); }); assert.equal(s.said('pat').length, 1); assert.equal(warned(s), 'Gale Warning');
  });
});

test('told last and the day before: what the walk over every order (tests/test_trip_told_walk.mjs) does not reach', async t => {
  const fields = s => { const {last_assessment: words, final_delivered_at: out} = s.sql.prepare('SELECT last_assessment,final_delivered_at FROM trips').get(); return [words && JSON.parse(words).checked_at, out]; }, iso = at => new Date(at).toISOString();
  await t.test('an apology says nothing of the trip, but after it no day-before message is missed', async t => {
    const s = world(t, pacific(FRI, 12), {pat: {channels: ['email']}}); s.member('pat'); await s.tick(); s.set(pacific(FRI, 19)); let mails = 0;
    s.answer.email = () => ++mails === 1 ? {status: 'accepted', id: 'mail-made-up-sorry'} : {status: 'failed'}; await checkOwnerTrips(s.env, 'pat', s.now);
    assert.deepEqual(s.short().slice(1), ['Fri 19:00 missed email', 'Fri 19:00 evening email:failed']); assert.deepEqual(fields(s), [iso(pacific(FRI, 12)), iso(pacific(FRI, 19))]);
    await tripReceipt(s.env, {channel: 'email', id: 'mail-made-up-sorry'}, 'failed', s.now); assert.deepEqual(fields(s), [iso(pacific(FRI, 12)), null]);
  });
  await t.test('a check that decides not to send leaves what an older one said', async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); await s.tick(); windy(s, pacific(DAY, 9), 11); s.set(pacific(THU, 13));
    await checkOwnerTrips(stalling(s, STALL), 'pat', s.now); assert.deepEqual(s.short().slice(1), ['Thu 13:00 worse ']); assert.deepEqual(fields(s), [iso(pacific(THU, 12)), null]);
  });
  await t.test('a free alert that was in the app counts from then on, not from when it was read', async t => {
    const s = world(t, pacific(THU, 12), {}); s.member('pat'); s.sql.exec('DELETE FROM subscriptions'); await s.tick(); assert.deepEqual(s.said('pat').map(e => e.status), ['in-app']); assert.deepEqual(fields(s), [iso(pacific(THU, 12)), null]);
    s.people = {pat: {channels: ['email']}}; s.answer.email = () => ({status: 'open', id: 'mail-made-up-late'}); s.set(pacific(THU, 13)); await assert.rejects(checkOwnerTrips(stopping(s, ANSWERS)[0], 'pat', s.now), /stopped/); assert.deepEqual(fields(s), [iso(pacific(THU, 12)), null]);
    s.set(pacific(THU, 14)); assert.equal((await call(s, 'pat', 'POST', '/api/events/ack', {id: s.sql.prepare('SELECT id FROM alert_events').get().id})).status, 200);
    await tripReceipt(s.env, {channel: 'email', id: 'mail-made-up-late', ref: s.rows()[0].id}, 'accepted', s.now); assert.deepEqual(fields(s), [iso(pacific(THU, 13)), null]);
  });
  await t.test('a day-before message of the free alerts that is still on its way keeps its words', async t => {
    const s = world(t, pacific(FRI, 12), {pat: {channels: ['email']}}); s.member('pat'); s.answer.email = () => ({status: 'open', id: 'mail-made-up-late'}); await s.tick();
    s.people = {}; s.pushStatus = 503; windy(s, pacific(DAY, 9)); s.set(pacific(FRI, 18, 5)); await checkOwnerTrips(s.env, 'pat', s.now); assert.deepEqual(s.said('pat').map(e => [e.kind, e.status]), [['final', 'pending']]);
    await tripReceipt(s.env, {channel: 'email', id: 'mail-made-up-late'}, 'accepted', s.now); assert.deepEqual([fields(s), s.stored('pat').unsent], [[iso(pacific(FRI, 18, 5)), null], true]);
  });
  await t.test('a trip of someone who never was a member is not touched, whatever he changes', async t => {
    const s = world(t, pacific(THU, 12), {}); s.member('ned'); await s.tick(); const before = fields(s); assert.ok(before[0]); s.sql.exec("UPDATE trips SET final_delivered_at='x'");
    assert.equal((await call(s, 'ned', 'PATCH', '/api/trips', {id: 'trip-ned', plan: {window: {depart: '05:30', return_by: '14:00'}}})).status, 200); assert.deepEqual(fields(s), [before[0], 'x']);
  });
  await t.test('a receipt is one database call, whatever it says', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['email']}}); s.member('pat'); s.answer.email = () => ({status: 'open', id: 'mail-made-up-late'}); await s.tick(); let calls = 0;
    const env = {...s.env, DB: {prepare: q => { const p = s.env.DB.prepare(q); for (const way of ['first', 'all', 'run']) { const real = p[way]; p[way] = function () { calls++; return real.call(this); }; } return p; }, batch: list => { calls++; return s.env.DB.batch(list); }}};
    for (const status of ['accepted', 'accepted', 'failed', 'failed']) { calls = 0; assert.equal(await tripReceipt(env, {channel: 'email', id: 'mail-made-up-late'}, status, s.now), 'settled'); assert.equal(calls, 1, status); }
  });
});

// ---- every state a row can have ----

/**
 * The rule in words. A row is one try by one way. What is known of it, and what follows:
 *   never sent   its check decided so: as if there were no row
 *   waits        a text for 5 am: goes as soon as it may, and has not been tried
 *   no answer    a check began to send it, and nobody knows what came of it. For a minute that check may be at it, and nobody else speaks for the trip. For half an
 *                hour it may have arrived. Then it goes again, as often as it takes, an apology too. It may have cost a text. It ends nothing
 *   open         a sender was called and could not say. For half an hour it may have arrived, an apology for good. Three of them and this way is used up. It may have cost a text
 *   accepted     it arrived. Never again
 *   failed       it did not arrive. Again after half an hour; three texts and no more. It cost nothing
 * A receipt is an answer, also when our own is not written yet. "Stopped" ends with one accepted, or with the last try he can get, if a sender was called and could not say.
 */
const WALK = {
  'never sent': {row: {state: null}, again: 0, uses: false, cap: false, ends: false}, waits: {row: {state: 'held'}, again: 0, uses: false, cap: false, ends: false},
  'no answer': {row: {state: 'open', sending: true}, again: 30, uses: false, cap: true, ends: false, holds: true}, open: {row: {state: 'open'}, again: 30, apology: Infinity, uses: true, cap: true, ends: true},
  accepted: {row: {state: 'accepted'}, again: Infinity, cap: true, ends: true, at: 'once'}, 'accepted, by a receipt before our answer': {row: {state: 'accepted', sending: true}, again: Infinity, cap: true, ends: true, at: 'once', holds: true},
  failed: {row: {state: 'failed'}, again: 30, uses: 'text', cap: false, ends: false}, 'failed, by a receipt before our answer': {row: {state: 'failed', sending: true}, again: 30, uses: 'text', cap: false, ends: false, holds: true},
};
test('every state a row can have, against every question that is asked of it', async t => {
  const {stopWatching} = await import('../server/trip-page.ts'), T = pacific(FRI, 19, 30), AGES = [.2, 2, 29, 31]; let walked = 0;
  for (const way of ALL) {
    const s = world(t, pacific(FRI, 12), {pat: {channels: [way]}}); s.member('pat'); await s.tick();
    // One real row of each kind, to copy.
    s.sql.exec('UPDATE trips SET page_id=NULL'); const by = {push: null, email: null, text: null, [way === 'email' ? 'push' : 'email']: 'accepted'}, first = {...s.rows()[0], ...by}, blank = s.sql.prepare('SELECT * FROM trips').get(), quiet = {...s.alerts}, copies = {};
    const put = (table, row) => s.sql.prepare(`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
    const reset = (enabled = 1) => { for (const table of ['trip_message', 'trip_remedy', 'alert_events', 'trips']) s.sql.exec('DELETE FROM ' + table); put('trips', {...blank, enabled, page_id: 'A'.repeat(16)}); s.alerts = {...quiet}; s.later.length = s.queued.length = 0; s.set(T); };
    const told = () => put('trip_message', first), evening = () => put('trip_message', {...first, id: 'e', key: 'evening', kind: 'evening', at: pacific(FRI, 18)}), advise = (...events) => { s.alerts = {[ZONE]: events.map(e => notice(e, ZONE, pacific(DAY, 5), pacific(DAY, 20)))}; };
    const KINDS = {warning: () => { reset(); told(); evening(); advise('Small Craft Advisory'); }, missed: () => { reset(); told(); }, stopped: async () => { reset(); told(); await stopWatching(s.env, s.sql.prepare('SELECT * FROM trips').get(), T - 3 * HOUR); }};
    const run = async () => { const n = s.all(); await checkOwnerTrips(s.env, 'pat', s.now); return s.all() - n; }, of = kind => s.rows().filter(r => r.kind === kind);
    for (const [kind, begin] of Object.entries(KINDS)) { await begin(); await run(); [copies[kind]] = of(kind); assert.ok(copies[kind], kind); if (kind === 'missed') copies.evening = {...of('evening')[0], ...by}; }
    /** `n` tries in that state, the last one `age` minutes ago. */
    const tries = (kind, {state, sending = false}, age, n = 1) => { for (let i = n; i--;) { const at = T - (age + 31 * i) * MINUTE; put('trip_message', {...copies[kind], id: kind + i, try: n - i, at, push: null, email: null, text: null, [way]: state, sending: sending ? at : null}); } };
    for (const [name, {row, again, apology = again, uses, cap, ends, at, holds}] of Object.entries(WALK)) {
      if (row.state === 'held' && way !== 'text') continue;
      const why = (...rest) => { walked++; return [way, name, ...rest].join(', '); }, busy = age => Boolean(holds) && age < 1;
      for (const age of AGES) for (const kind of ['warning', 'missed', 'stopped']) {
        await KINDS[kind](); if (kind === 'missed') put('trip_message', {...copies.evening, id: 'late'}); tries(kind, row, age); const wait = kind === 'missed' ? apology : again;
        await run(); assert.equal(of(kind).length - 1, Number(!busy(age) && age >= wait), why(kind, age, 'goes again'));
        assert.equal(s.later.length, Number(busy(age)), why(kind, age, 'holds the trip up'));
      }
      // Another warning beside it: only a check that may be at it is waited for.
      for (const age of AGES) { await KINDS.warning(); tries('warning', row, age); advise('Small Craft Advisory', 'Gale Warning'); assert.equal(await run() > 0, !busy(age), why(age, 'other news')); }
      // Three of them. Accepted stands once: after it there is no other.
      const spent = uses === true || uses === way;
      if (at !== 'once') { await KINDS.warning(); tries('warning', row, 31, 3); await run(); assert.equal(of('warning').length - 3, Number(!spent), why('three times')); }
      if (way === 'text') {
        // Three texts today, of something that says nothing of the trip; then news that a cap may hold back: the sky clears.
        reset(); s.set(pacific(FRI, 16)); told(); put('trip_message', {...first, id: 'w', key: 'w', kind: 'worse', at: pacific(FRI, 12, 5), text: null, email: 'accepted', found: JSON.stringify({...JSON.parse(first.found), assessment: {...JSON.parse(first.found).assessment, call: {...JSON.parse(first.found).assessment.call, result: 'above'}}})});
        for (const i of [1, 2, 3]) put('trip_message', {...first, id: 'x' + i, key: 'x' + i, kind: 'missed', at: pacific(FRI, 13, i), text: row.state, sending: row.sending ? pacific(FRI, 13, i) : null});
        s.sql.exec("DELETE FROM trip_message WHERE id='" + first.id + "'"); assert.equal(await run(), Number(!cap), why('counts for the cap'));
      }
      // "Stopped": whatever goes now fails, so only what stands there can end it.
      s.pushStatus = 400; s.answer = {text: () => ({status: 'failed'}), email: () => ({status: 'failed'})};
      const status = () => s.said('pat')[0].status, end = Boolean(ends);
      for (const [n, day, expected] of [[1, false, at === 'once'], [3, false, at === 'once' || end && spent], [1, true, end]]) if (n === 1 || at !== 'once') {
        await KINDS.stopped(); if (day) s.sql.prepare('UPDATE alert_events SET created_at=?').run(new Date(T - 23.75 * HOUR).toISOString());
        const key = `trip-pat:${Date.parse(s.said('pat')[0].created_at)}:stopped`; tries('stopped', row, 31, n); s.sql.prepare("UPDATE trip_message SET key=? WHERE kind='stopped'").run(key);
        await run(); assert.equal(status(), expected ? 'delivered' : 'pending', why('stopped', n, day ? 'the end of its day' : 'its day goes on'));
      }
      s.pushStatus = 201; s.answer = {};
    }
    // What was he told last? By our answer, a receipt before it, and what was said after it; else what stood there before. What the field held doesn't matter.
    const says = (row, checked_at) => { const found = JSON.parse(row.found); return JSON.stringify({...found, assessment: {...found.assessment, checked_at}}); };
    if (way !== 'push') for (const answer of ['accepted', 'open', 'failed', 'an error']) for (const receipt of [null, 'accepted', 'failed']) for (const newer of [null, 'accepted', 'open', 'failed', 'never sent', 'no answer']) {
      await KINDS.warning(); s.sql.prepare('UPDATE trip_message SET found=?').run(says(first, 'before')); const went = state => state === 'accepted' || state === 'open';
      s.answer[way] = async ({ref}) => {
        if (receipt) assert.equal(await tripReceipt(s.env, {channel: way, id: 'made-up-id-' + ++s.n, ref}, receipt, s.now), 'settled');
        if (newer) put('trip_message', {...copies.warning, id: 'newer', key: 'newer', found: says(first, 'newer'), at: T, push: null, email: null, text: null, [way]: newer === 'never sent' ? null : newer === 'no answer' ? 'open' : newer, sending: newer === 'no answer' ? T : null});
        if (answer === 'an error') throw Error('made up'); return answer === 'failed' ? {status: answer} : {status: answer, id: 'made-up-id-' + s.n};
      };
      await run(); const stands = receipt ?? (answer === 'an error' ? 'open' : answer), kept = s.stored('pat').checked_at; walked++;
      assert.equal(kept === 'before' || kept === 'newer' ? kept : 'this one', went(newer) ? 'newer' : went(stands) ? 'this one' : 'before', [way, answer, receipt, newer].join(', '));
    }
    s.sql.exec('DELETE FROM trips'); t.mock.timers.reset(); t.mock.restoreAll();
  }
  t.diagnostic(walked + ' cells');
});

// ---- the ways out ----------------------------------------------------------------------------------------------------

test('a text that fails late calls the check at once, and email and push take over within 10 minutes', async t => {
  const s = world(t, pacific(FRI, 17)); s.member('pat'); await s.tick();
  s.pushStatus = 400; s.answer = {email: () => ({status: 'failed'}), text: () => ({status: 'open', id: 'SM-made-up-text-1'})};
  await s.tick(pacific(FRI, 18));
  assert.deepEqual(s.short().slice(1), ['Fri 18:00 evening push:failed+email:failed+text:open']);
  assert.equal(s.rows().at(-1).text_id, 'SM-made-up-text-1');
  s.pushStatus = 201; s.answer = {}; s.set(pacific(FRI, 18, 6));
  assert.equal(await tripReceipt(s.env, {channel: 'text', id: 'SM-made-up-text-9'}, 'failed', s.now), 'unknown'); assert.equal(s.queued.length, 0);
  assert.equal(await tripReceipt(s.env, {channel: 'text', id: 'SM-made-up-text-1'}, 'failed', s.now), 'settled');
  assert.deepEqual(s.queued.map(m => m.owners), [['pat']]);
  await s.deliver();
  assert.deepEqual(s.short().slice(1), ['Fri 18:00 evening push:failed+email:failed+text:failed', 'Fri 18:06 evening push+email']);
  await tripReceipt(s.env, {channel: 'text', id: 'SM-made-up-text-1'}, 'failed', s.now); await s.run(pacific(FRI, 23));
  assert.equal(s.rows().length, 3, 'once, also when the receipt comes twice'); assert.deepEqual(s.owed(), []);
});

test('a text that fails at once does not wait for the timer either', async t => {
  const s = world(t, pacific(FRI, 17)); s.member('pat'); await s.tick();
  let mails = 0; s.pushStatus = 400; s.answer = {email: () => ++mails === 1 ? {status: 'failed'} : {status: 'accepted', id: 'made-up-mail-2'}, text: () => ({status: 'failed'})};
  await s.tick(pacific(FRI, 18));
  assert.deepEqual(s.short().slice(1), ['Fri 18:00 evening push:failed+email:failed+text:failed', 'Fri 18:00 evening push:failed+email']);
});

test('receipts: open becomes accepted or failed, an accepted message can still fail, and what failed stays so', async t => {
  const s = world(t, pacific(THU, 12)); s.member('pat');
  s.answer = {text: () => ({status: 'open', id: 'SM-made-up-1'}), email: () => ({status: 'accepted', id: 'mail-made-up-1'})};
  await s.tick();
  const states = () => { const {email, text} = s.rows()[0]; return {email, text}; }, receipt = (channel, id, status, ref) => tripReceipt(s.env, {channel, id, ref}, status, s.now);
  assert.deepEqual(states(), {email: 'accepted', text: 'open'});
  assert.equal(await receipt('text', 'SM-made-up-1', 'accepted'), 'settled'); assert.deepEqual(states(), {email: 'accepted', text: 'accepted'});
  assert.equal(await receipt('email', 'SM-made-up-1', 'failed'), 'unknown', 'a text is no email');
  await receipt('email', 'mail-made-up-1', 'failed'); await receipt('email', 'mail-made-up-1', 'accepted'); assert.deepEqual(states(), {email: 'failed', text: 'accepted'});
  assert.equal(await receipt('text', NUMBER, 'failed'), 'unknown');
  // It comes before our own answer is written: by our reference, and it is not overwritten.
  s.people.ann = {}; s.member('ann');
  s.answer.text = async ({ref}) => { assert.equal(await receipt('text', 'SM-made-up-2', 'failed', ref), 'settled'); return {status: 'open', id: 'SM-made-up-2'}; };
  await s.again('ann');
  assert.deepEqual([s.rows('ann')[0].text, s.rows('ann')[0].text_id], ['failed', 'SM-made-up-2']);
  // Without its check a failed text would be forgotten: the provider has to ask again.
  await assert.rejects(tripReceipt({...s.env, TRIP_QUEUE: {sendBatch: async () => { throw Error('queue'); }}}, {channel: 'text', id: 'SM-made-up-2'}, 'failed', s.now));
});

test('what a receipt said before our answer was written decides what he was told', async t => {
  for (const [name, receipt, answer, told] of [['failed, and the sender says open', 'failed', 'open', false], ['failed, and the sender says accepted', 'failed', 'accepted', false], ['accepted, and the sender says failed', 'accepted', 'failed', true]]) await t.test(name, async t => {
    const s = world(t, pacific(FRI, 18), {pat: {channels: ['text']}}); s.member('pat', {created_at: new Date(pacific(THU, 12)).toISOString()});
    s.answer.text = async ({ref}) => { assert.equal(await tripReceipt(s.env, {channel: 'text', id: 'SM-made-up-3', ref}, receipt, s.now), 'settled'); return answer === 'failed' ? {status: answer} : {status: answer, id: 'SM-made-up-3'}; };
    const out = await checkOwnerTrips(s.env, 'pat', s.now), trip = s.sql.prepare('SELECT last_assessment,final_delivered_at FROM trips').get();
    assert.deepEqual(s.short(), ['Fri 18:00 evening text' + (told ? '' : ':failed')]);
    assert.deepEqual([trip.last_assessment !== null, trip.final_delivered_at !== null, out.delivered, out.held], [told, told, Number(told), Number(!told)]);
    // One check for the receipt, one because no other way took it.
    assert.equal(s.queued.length, told ? 0 : 2);
  });
  await t.test('and a failed text whose push went needs no check of its own', async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); s.answer.text = () => ({status: 'failed'}); await checkOwnerTrips(s.env, 'pat', s.now); assert.equal(s.queued.length, 0);
  });
});

test('a receipt settles one message or none', async t => {
  const s = world(t, pacific(THU, 12), {pat: {channels: ['email', 'text']}, ann: {channels: ['email', 'text']}, bea: {channels: ['email']}}); for (const owner of ['pat', 'ann', 'bea']) s.member(owner);
  s.answer.text = ({owner}) => owner === 'pat' ? {status: 'open', id: 'SM-made-up-pat'} : undefined;
  await s.tick(); const [pat, ann, bea] = ['pat', 'ann', 'bea'].map(owner => s.rows(owner)[0].id), all = () => JSON.stringify(['pat', 'ann', 'bea'].map(owner => s.rows(owner))), before = all();
  const receipt = (id, ref, status = 'failed') => tripReceipt(s.env, {channel: 'text', id, ref}, status, s.now);
  assert.equal(s.rows('ann')[0].text_id, null);
  for (const [what, id, ref] of [['the id of one and the ref of another', 'SM-made-up-pat', ann], ['the ref of one that has another id', 'SM-made-up-new', pat], ['an id of ours with a ref that is not', 'SM-made-up-pat', 'nobody'], ['neither', 'SM-made-up-new', null], ['the ref of one that no text went for', 'SM-made-up-new', bea]]) {
    assert.equal(await receipt(id, ref), 'unknown', what); assert.equal(all(), before, what); assert.equal(s.queued.length, 0, what);
  }
  assert.equal(await receipt('SM-made-up-pat', pat, 'accepted'), 'settled'); assert.equal(await receipt('SM-made-up-ann', ann), 'settled');
  assert.deepEqual([s.rows('pat')[0].text, s.rows('ann')[0].text, s.rows('ann')[0].text_id], ['accepted', 'failed', 'SM-made-up-ann']); assert.deepEqual(s.queued.map(m => m.owners), [['ann']]);
  // A sender that gives two messages one id: nobody can say which is meant.
  s.sql.exec("UPDATE trip_message SET text_id='SM-made-up-pat',text='open'"); assert.equal(await receipt('SM-made-up-pat', null), 'unknown'); assert.equal(s.rows('pat')[0].text, 'open');
});

test('what a plug-in point throws is never logged: not the member question, not his plan, not a sender', async t => {
  const secret = () => { throw Error(`no row for ${NUMBER} ${ADDRESS}`); };
  for (const [name, plug] of [['who is a member', s => { plugs.memberOf = async () => secret(); }], ['at once', s => { plugs.memberOf = secret; }], ['his plan', s => { s.people.pat = {plan: secret}; }]]) await t.test(name, async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); plug(s);
    await s.tick(); assert.equal(s.dead.length, 1, 'it was tried again, and the timer comes back to it'); assert.equal(s.all(), 0);
    await assert.rejects(checkTrips(s.env), error => !error.message.includes(NUMBER) && !error.cause);
    assert.equal((await call(s, 'pat', 'DELETE', '/api/trips', {id: 'trip-pat'})).status, 200);
    assert.ok(s.logs.some(line => /Trip check failed/.test(line))); for (const text of [NUMBER, ADDRESS]) assert.ok(!s.logs.join('\n').includes(text));
  });
});

test('a sender that throws, hangs or answers nonsense: open, tried again after half an hour, and neither number nor address is kept or logged', async t => {
  const odd = {throws: () => { throw Error(`no route to ${NUMBER} for ${ADDRESS}`); }, hangs: () => new Promise(() => {}), nothing: () => undefined, 'a word': () => 'ok', 'another status': () => ({status: 'sent', id: 'made-up-id-1'}),
    'a number for an id': () => ({status: 'accepted', id: NUMBER}), 'digits for an id': () => ({status: 'accepted', id: NUMBER.slice(1)}), 'an address for an id': () => ({status: 'open', id: ADDRESS}), 'no id': () => ({status: 'accepted'})};
  for (const [name, answer] of Object.entries(odd)) await t.test(name, async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); s.pushStatus = 400; s.answer = {text: answer, email: answer};
    await s.tick();
    assert.deepEqual(s.short(), ['Thu 12:00 first push:failed+email:open+text:open']); assert.deepEqual([s.rows()[0].text_id, s.rows()[0].email_id], [null, null]);
    await s.tick(s.now + TICK); assert.equal(s.rows().length, 1);
    s.answer = {}; await s.tick(s.now + TICK);
    assert.deepEqual(s.short().slice(1), [`Thu 12:30 first push:failed+email+text`]); assert.deepEqual(s.dead, []);
    const kept = JSON.stringify(s.sql.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(({name}) => s.sql.prepare(`SELECT * FROM "${name}"`).all())) + s.logs.join('\n');
    for (const secret of [NUMBER, NUMBER.slice(1), ADDRESS]) assert.ok(!kept.includes(secret));
  });
});

test('a way without its sender, or push without a phone, is not switched on; without any way the free alerts go on', async t => {
  const s = world(t, pacific(THU, 12)); plugs.text = null; s.member('pat'); await s.tick();
  assert.deepEqual(s.short(), ['Thu 12:00 first push+email']);
  s.people.ann = {}; s.member('ann'); s.sql.exec("DELETE FROM subscriptions WHERE owner='ann'"); await s.again('ann'); assert.deepEqual(s.short('ann'), ['Thu 12:00 first email']);
  plugs.email = null; s.people.bea = {}; s.member('bea'); s.sql.exec("DELETE FROM subscriptions WHERE owner='bea'"); await s.again('bea');
  assert.deepEqual([s.short('bea'), s.said('bea').map(e => [e.kind, e.status])], [[], [['initial', 'in-app']]]);
});

test('two phones: one that takes it is enough, and one that is gone is forgotten', async t => {
  const s = world(t, pacific(THU, 12), {pat: {channels: ['push']}}); s.member('pat');
  s.sql.exec("INSERT INTO subscriptions SELECT 'sub-old',owner,endpoint||'-old',p256dh,auth,created_at FROM subscriptions");
  const fetching = globalThis.fetch; t.mock.method(globalThis, 'fetch', async input => String(input.url ?? input).endsWith('-old') ? new Response(null, {status: 410}) : fetching(input));
  await s.tick();
  assert.deepEqual(s.short(), ['Thu 12:00 first push']); assert.deepEqual(s.sql.prepare('SELECT id FROM subscriptions').all().map(r => r.id), ['sub-pat']);
});

// ---- the timer -------------------------------------------------------------------------------------------------------

test('from 72 hours before launch, and once more after the trip for an apology still owed', async t => {
  const s = world(t, pacific(WED, 5, 45)); s.member('pat'); await s.tick(); assert.deepEqual(s.rows(), []);
  await s.tick(pacific(WED, 6)); assert.deepEqual(s.short(), ['Wed 06:00 first push+email+text']);
  // The timer stands still from before the evening message until the trip is over.
  await s.tick(pacific(DAY, 14)); await s.tick(pacific(DAY, 14, 15)); await s.tick(pacific(DAY, 20)); await s.tick(pacific(SUN, 9));
  const late = s.rows().slice(1);
  assert.deepEqual(late.map(r => r.kind), ['missed', 'missed']); assert.ok(late.every(r => r.at > pacific(DAY, 13)));
  assert.deepEqual(s.owed().map(o => o.remedy), ['renewal 30 days later', 'renewal 30 days later']);
  assert.match(s.sent.find(m => m.way === 'text' && /evening message/.test(m.body)).body, /Your end date moves 30 days later\./);
});

test('a missed message brings one free trip again, whatever else is missed; an exempt account the apology only', async t => {
  for (const [plan, owed] of [['first free trip', ['free trip given again']], ['exempt', []], [trip => trip.id === 'trip-pat' ? 'paying' : 'free', ['renewal 30 days later', 'renewal 30 days later']]]) await t.test(String(owed), async t => {
    const s = world(t, pacific(FRI, 12), {pat: {plan}}); s.member('pat'); await s.tick();
    await s.tick(pacific(FRI, 20)); await s.tick(pacific(DAY, 5, 30)); await s.tick(pacific(DAY, 5, 45));
    assert.deepEqual(s.rows().filter(r => r.kind === 'missed').length, 2); assert.deepEqual(s.owed().map(o => o.remedy), owed);
  });
});

test('on the water only the hours ahead count: a forecast that no longer has the ones behind is no failed check', async t => {
  const s = world(t, pacific(DAY, 12)); s.member('pat', {morning_hour: 10}, [14, 20]);
  await s.run(pacific(DAY, 21)); // the feed starts anew at 5 pm Pacific, midnight UTC
  assert.deepEqual(s.short(), ['Sat 12:00 first push+email']);
});

test('a free first trip beside another trip: the plan goes by the trip, and the other one gets warnings only', async t => {
  const s = world(t, pacific(THU, 12), {pat: {plan: trip => trip.id === 'trip-pat' ? 'first free trip' : 'free'}}); s.member('pat'); s.sql.exec('DELETE FROM subscriptions'); s.member('pat', {id: 'trip-2'}); await s.tick();
  const body = id => s.sent.find(m => m.way === 'email' && m.ref === s.rows().find(r => r.trip_id === id).id).body;
  assert.match(body('trip-pat'), /WITHIN your limits all trip/); assert.doesNotMatch(body('trip-2'), /WITHIN/); assert.match(body('trip-2'), /We aren't checking your limits/);
  windy(s, pacific(DAY, 9)); await s.tick(s.now + HOUR); assert.deepEqual(s.rows().slice(2).map(r => [r.trip_id, r.kind]), [['trip-pat', 'worse']]);
});

test('saved after 6 pm the evening before: the result by push and email within 15 minutes, and nothing was missed', async t => {
  const s = world(t, pacific(FRI, 20, 45)); s.set(pacific(FRI, 20, 50)); s.member('pat');
  await s.tick(pacific(FRI, 21)); assert.deepEqual(s.short(), ['Fri 21:00 first push+email']);
  await s.run(pacific(DAY, 5)); assert.deepEqual(s.short().slice(1), ['Sat 04:00 morning push+email+text']); assert.deepEqual(s.owed(), []);
});

test('the morning message has the newest reading of the buoy', async t => {
  const s = world(t, pacific(DAY, 3, 45)); s.member('pat', {created_at: new Date(pacific(FRI, 20)).toISOString()});
  s.live = {schema_version: 1, region_id: 'morro-bay', sources: {'buoy-46215': {status: 'ok', kind: 'observation', data: {station: '46215', units: {WSPD: 'm/s', GST: 'm/s', WVHT: 'm', DPD: 'sec', WTMP: 'degC'}, observations: [{time: new Date(pacific(DAY, 3, 30)).toISOString(), WVHT: 1.2, DPD: 9, WSPD: null, GST: null, WTMP: null}]}}}};
  await s.run(pacific(DAY, 4));
  assert.deepEqual(s.rows().map(r => r.kind), ['first', 'morning']); assert.match(s.sent.find(m => m.way === 'text' && m.at === pacific(DAY, 4)).body, /Buoy 3:30am: 3\.9 ft at 9 s\./);
});

// ---- who he is, and what he saved ------------------------------------------------------------------------------------

test('a member who stops being one goes on with the free alerts from what he was told, and starts anew when he comes back', async t => {
  const s = world(t, pacific(THU, 12)); s.member('pat'); await s.run(pacific(FRI, 19)); // told on Thursday and on Friday evening
  assert.deepEqual(s.rows().map(r => r.kind), ['first', 'evening']);
  s.people = {}; await s.run(pacific(FRI, 23));
  assert.deepEqual(s.said('pat'), [], 'the same again is not said, and the evening message he got is not called missed');
  windy(s, pacific(DAY, 9)); await s.tick(pacific(DAY, 1)); await s.tick(pacific(DAY, 1, 15));
  assert.deepEqual(s.said('pat').map(e => e.kind), ['retraction']); assert.equal(s.rows().length, 2);
  s.people = {pat: {since: pacific(DAY, 1, 20)}}; await s.run(pacific(DAY, 4));
  assert.deepEqual(s.short().slice(2), ['Sat 01:30 first push+email', 'Sat 04:00 morning push+email+text']); assert.deepEqual(s.owed(), []);
  assert.equal(s.said('pat').length, 1);
});

test('another launch or other hours start the watch anew; looking at a trip, its spots or its targets don\'t', async t => {
  const s = world(t, pacific(THU, 12)); s.member('pat', {created_at: new Date(pacific(THU, 11)).toISOString()}); await s.tick();
  const saved = () => s.sql.prepare('SELECT saved_at FROM trips').get().saved_at, patch = async body => assert.equal((await call(s, 'pat', 'PATCH', '/api/trips', {id: 'trip-pat', ...body})).status, 200);
  const list = await (await call(s, 'pat', 'GET', '/api/trips')).json(); assert.ok(!('saved_at' in list.trips[0]));
  await patch({launch_point: OWN.launch_point}); await patch({targets: ['reef']}); await patch({plan: {spots: [{id: 'a', name: 'A', lat: 35, lon: -121}], window: {hours: [7]}}}); await patch({status: 'planned'});
  assert.equal(saved(), null); await s.tick(s.now + TICK); assert.equal(s.rows().length, 1);
  await patch({plan: {window: {depart: '05:30', return_by: '14:00'}}}); assert.equal(saved(), new Date(s.now).toISOString());
  await s.tick(s.now + TICK); assert.deepEqual(s.rows().map(r => r.kind), ['first', 'first']); assert.equal(new Set(s.rows().map(r => r.key)).size, 2);
  const once = saved(); await patch({plan: {window: {depart: '05:30', return_by: '14:00'}}}); assert.equal(saved(), once);
  await patch({launch_point: 'port-san-luis-launch'}); assert.notEqual(saved(), once);
});

test('a watch that is stopped, or a trip that is removed: "stopped" once by push and email, and nothing after it', async t => {
  for (const [name, stop] of [['cancelled', s => s.stopNow()], ['removed', async s => assert.equal((await call(s, 'pat', 'DELETE', '/api/trips', {id: 'trip-pat'})).status, 200)]]) await t.test(name, async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); await s.tick(); const before = s.sent.length;
    s.stopNow = async () => { const {stopWatching} = await import('../server/trip-page.ts'); await stopWatching(s.env, s.sql.prepare('SELECT * FROM trips').get(), s.now); };
    await stop(s); windy(s, pacific(DAY, 9)); await s.run(pacific(DAY, 14));
    assert.deepEqual(s.short().slice(1), ['Thu 12:15 stopped push+email']);
    const mail = s.sent[before]; assert.match(mail.body, /^We've stopped watching Sat, Apr 3, off Estero Bay, 6am-1pm\.\nAny earlier call is withdrawn/); assert.equal(/skippercast\.com\/t\//.test(mail.body), name === 'cancelled');
    assert.deepEqual(s.said('pat').map(e => [e.kind, e.status]), [['stopped', 'delivered']]);
  });
  await t.test('stopped, and removed before the next check', async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); await s.tick();
    const {stopWatching} = await import('../server/trip-page.ts'); await stopWatching(s.env, s.sql.prepare('SELECT * FROM trips').get(), s.now); await call(s, 'pat', 'DELETE', '/api/trips', {id: 'trip-pat'});
    await s.run(pacific(THU, 14)); assert.deepEqual(s.short().slice(1), ['Thu 12:15 stopped push+email']);
  });
  await t.test('a trip of someone who is no member: not a word', async t => {
    const s = world(t, pacific(THU, 12), {}); s.member('pat'); await s.tick(); const before = s.all();
    await call(s, 'pat', 'DELETE', '/api/trips', {id: 'trip-pat'}); await s.run(pacific(FRI, 12)); assert.equal(s.all(), before); assert.equal(s.rows().length, 0);
  });
  await t.test('it reached nobody: tried again', async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); await s.tick(); await call(s, 'pat', 'DELETE', '/api/trips', {id: 'trip-pat'});
    s.pushStatus = 400; s.answer = {email: () => ({status: 'failed'})}; await s.tick(pacific(THU, 12, 15)); s.pushStatus = 201; await s.run(pacific(THU, 14));
    assert.deepEqual(s.short().slice(1), ['Thu 12:15 stopped push:failed+email:failed', 'Thu 12:45 stopped push+email:failed']);
  });
});

test('"stopped" without an answer stays owed: tried by the rules of every message, for a day', async t => {
  const status = s => s.said('pat').map(e => e.status).join(), stopped = async (s, id = 'trip-pat') => assert.equal((await call(s, 'pat', 'DELETE', '/api/trips', {id})).status, 200);
  const open = id => ({status: 'open', id});
  await t.test('no answer, then a way takes it', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['email']}}); s.member('pat'); await s.tick(); await stopped(s);
    s.answer.email = () => { throw Error('gone'); }; await s.tick(pacific(THU, 12, 15)); assert.equal(status(s), 'pending'); await s.tick(pacific(THU, 12, 30)); assert.equal(s.rows().length, 2);
    s.answer = {}; await s.tick(pacific(THU, 12, 45)); assert.equal(status(s), 'delivered'); await s.run(pacific(THU, 15));
    assert.deepEqual(s.short().slice(1), ['Thu 12:15 stopped email:open', 'Thu 12:45 stopped email']);
  });
  await t.test('a receipt says that it arrived, or that it failed', async t => {
    for (const [said, rows] of [['accepted', []], ['failed', ['Thu 12:45 stopped email']]]) {
      const s = world(t, pacific(THU, 12), {pat: {channels: ['email']}}); s.member('pat'); await s.tick(); await stopped(s); s.answer.email = () => open('mail-made-up-9'); await s.tick(pacific(THU, 12, 15));
      s.answer = {}; await tripReceipt(s.env, {channel: 'email', id: 'mail-made-up-9'}, said, s.now); await s.tick(pacific(THU, 12, 30)); assert.equal(status(s), said === 'accepted' ? 'delivered' : 'pending');
      await s.run(pacific(THU, 15)); assert.equal(status(s), 'delivered'); assert.deepEqual(s.short().slice(2), rows); t.mock.timers.reset();
    }
  });
  await t.test('only texts, never answered: three, and that is the end of it', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['text']}}); s.member('pat'); await s.tick(); s.set(pacific(FRI, 12)); await stopped(s); s.answer.text = () => open('SM-made-up-' + ++s.n);
    await s.run(pacific(FRI, 12, 45)); assert.equal(status(s), 'pending'); await s.run(pacific(FRI, 18));
    assert.deepEqual(s.short().slice(1), ['12:00', '12:30', '13:00'].map(at => `Fri ${at} stopped text:open`)); assert.equal(status(s), 'delivered');
  });
  await t.test('the third one stops before its answers: that is no answer, so there is another', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['text']}}); s.member('pat'); await s.tick(); s.set(pacific(FRI, 12)); await stopped(s); s.answer.text = () => open('SM-made-up-' + ++s.n); await s.run(pacific(FRI, 12, 45));
    s.set(pacific(FRI, 13)); await assert.rejects(checkOwnerTrips(stopping(s, ANSWERS)[0], 'pat', s.now), /stopped/); assert.equal(status(s), 'pending');
    await s.tick(pacific(FRI, 13, 15)); assert.equal(status(s), 'pending'); await s.run(pacific(DAY, 5, 15));
    assert.deepEqual(s.short().slice(1), ['Fri 12:00 stopped text:open', 'Fri 12:30 stopped text:open', 'Fri 13:00 stopped text:open', 'Fri 21:00 stopped text:held', 'Sat 05:00 stopped text:open'], 'three texts that day may have gone'); assert.equal(status(s), 'delivered');
  });
  await t.test('three checks that stop before a sender is called do not end it', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['text']}}); s.member('pat'); await s.tick(); s.set(pacific(FRI, 12)); await stopped(s); const before = s.all();
    for (const at of [pacific(FRI, 12, 1), pacific(FRI, 12, 31), pacific(FRI, 13, 1)]) { s.set(at); await assert.rejects(checkOwnerTrips(stopping(s, WRITES, true)[0], 'pat', s.now), /stopped/); }
    s.set(pacific(FRI, 13, 15)); await s.run(pacific(FRI, 23)); assert.deepEqual([s.all() - before, status(s)], [0, 'pending']); await s.run(pacific(DAY, 5)); assert.deepEqual([s.all() - before, status(s)], [1, 'delivered']);
  });
  await t.test('all of them failed: it stays owed, and is not called told', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['text']}}); s.member('pat'); await s.tick(); await stopped(s); s.answer.text = () => ({status: 'failed'}); await s.run(pacific(FRI, 14));
    assert.deepEqual([s.rows().length, status(s)], [4, 'pending']);
  });
  await t.test('an email that is never answered goes three times, and that is the end of it', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['email']}}); s.member('pat'); await s.tick(); await stopped(s); s.answer.email = () => open('mail-made-up-' + ++s.n);
    await s.run(pacific(THU, 13)); assert.equal(status(s), 'pending'); await s.run(pacific(FRI, 15)); assert.equal(status(s), 'delivered');
    assert.deepEqual(s.short().slice(1), ['12:15', '12:45', '13:15'].map(at => `Thu ${at} stopped email:open`));
  });
  await t.test('its day is over before that', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['email']}}); s.member('pat'); await s.tick(); await stopped(s); s.set(pacific(FRI, 11, 15)); s.answer.email = () => open('mail-made-up-' + ++s.n);
    await s.tick(pacific(FRI, 11, 15)); assert.equal(status(s), 'pending'); await s.run(pacific(FRI, 15)); assert.equal(status(s), 'delivered'); assert.equal(s.rows().length, 3);
  });
  await t.test('six at once: the ones without an answer do not keep the sixth from its turn', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['email']}}), ids = ['a', 'b', 'c', 'd', 'e', 'f']; for (const id of ids) { s.sql.exec('DELETE FROM subscriptions'); s.member('pat', {id}); }
    await s.tick(); s.answer.email = () => open('mail-made-up-' + ++s.n); for (const id of ids) await stopped(s, id);
    await s.tick(pacific(THU, 12, 15)); await s.tick(pacific(THU, 12, 30)); assert.deepEqual([...new Set(s.rows().filter(r => r.kind === 'stopped').map(r => r.trip_id))].sort(), ids);
  });
});

test('removing a stopped trip keeps its record for a member only, and when nobody can say who he is', async t => {
  const {stopWatching} = await import('../server/trip-page.ts');
  for (const [name, plug, kept] of [['nothing plugged in', null, []], ['no member', async () => null, []], ['a member', undefined, ['pending']], ['the question fails', async () => { throw Error('down'); }, ['pending']]]) await t.test(name, async t => {
    const s = world(t, pacific(THU, 12)); s.member('pat'); if (plug !== undefined) plugs.memberOf = plug;
    await stopWatching(s.env, s.sql.prepare('SELECT * FROM trips').get(), s.now); assert.equal((await call(s, 'pat', 'DELETE', '/api/trips', {id: 'trip-pat'})).status, 200);
    assert.deepEqual(s.said('pat').map(e => e.status), kept);
  });
});

test('two trips of one member: three texts a day each', async t => {
  const s = world(t, pacific(THU, 6)); s.member('pat'); s.sql.exec("DELETE FROM subscriptions"); s.member('pat', {id: 'trip-2'});
  // Better and worse by turns, every hour.
  await s.run(pacific(THU, 12), now => { s.wind = hour => hour === pacific(DAY, 9) && Math.floor((now - pacific(THU, 6)) / HOUR) % 2 ? 11 : 5; });
  for (const trip of ['trip-pat', 'trip-2']) {
    const rows = s.rows().filter(r => r.trip_id === trip); assert.deepEqual(rows.map(r => r.kind), ['first', 'worse', 'changed', 'worse', 'changed', 'worse', 'changed']);
    assert.deepEqual(rows.map(r => r.text), ['accepted', 'accepted', 'accepted', 'accepted', null, 'accepted', null], 'good news is held back by the cap, bad news never');
  }
});

test('two trips of one member: 60 segments a month together, counted within one run', async t => {
  const other = world(t, pacific(THU, 6)); other.member('pat'); other.sql.exec('DELETE FROM subscriptions'); other.member('pat', {id: 'trip-2'}); await other.tick();
  const used = other.rows().reduce((n, r) => n + r.segments, 0), one = other.rows()[0].segments;
  // One more text fits this month, not two: the second trip of the same run knows of the first one's.
  other.sql.prepare("INSERT INTO trip_message(id,owner,trip_id,key,try,kind,at,text,segments,found) VALUES('x','pat','trip-old','k',1,'first',?,'accepted',?,'null')").run(pacific(THU, 1), 60 - used - 3 * one);
  windy(other, pacific(DAY, 9), 11); await other.tick(pacific(THU, 7)); windy(other, pacific(DAY, 9), 5); await other.tick(pacific(THU, 8));
  const better = other.rows().filter(r => r.kind === 'changed'), total = other.rows().filter(r => r.text === 'accepted').reduce((n, r) => n + r.segments, 0);
  assert.equal(better.length, 2); assert.deepEqual(better.map(r => r.text), ['accepted', null]); assert.ok(total <= 60, String(total));
});

// ---- what it costs, and what is kept -----------------------------------------------------------------------------------

test('a member with three trips: the database calls of one run', async t => {
  const s = world(t, pacific(THU, 12)); for (const id of ['a', 'b', 'c']) { s.member('pat', {id}); s.sql.exec("UPDATE subscriptions SET id='x',owner='x',endpoint='x'"); s.sql.exec("DELETE FROM subscriptions"); } s.phone('pat');
  const cost = () => s.runs.filter(r => r.what === 'consumer').at(-1).queries;
  await s.tick(); const first = cost(); assert.equal(s.rows().length, 3); await s.tick(s.now + TICK); const quiet = cost();
  windy(s, pacific(DAY, 9)); await s.tick(s.now + TICK); const news = cost(); assert.equal(s.rows().length, 6);
  t.diagnostic(`first messages with new links ${first}, news for all three ${news}, nothing new ${quiet}`);
  assert.deepEqual({first, news, quiet}, {first: 13, news: 10, quiet: 4});
});

test('more trips than one run has room for: every one is checked in the same quarter hour, and once', async t => {
  const s = world(t, pacific(THU, 12)), ids = Array.from({length: 20}, (_, i) => 'trip-' + String(i).padStart(2, '0'));
  for (const id of ids) { s.sql.exec('DELETE FROM subscriptions'); s.member('pat', {id}); }
  await s.tick(); assert.deepEqual(s.rows().map(r => r.trip_id).sort(), ids); assert.ok(Math.max(...s.runs.map(r => r.queries)) <= D1_QUERIES); assert.ok(s.runs.length > 2);
});

test('the manual job checks a member\'s trips by the schedule too', async t => {
  const s = world(t, pacific(THU, 12)); s.member('pat'); s.trip('ned', DAY, 6, 13, OWN);
  const result = await checkTrips(s.env); assert.deepEqual([result.checked, result.delivered], [2, 2]);
  assert.deepEqual([s.short(), s.said('pat').length, s.said('ned').length], [['Thu 12:00 first push+email+text'], 0, 1]);
});

test('the manual job tells who has stopped a watch, also when no trip of his is left', async t => {
  /** All pages, each with its database calls. */
  const job = async s => { const pages = []; let cursor = ''; do { let calls = 0; const DB = {prepare: q => { calls++; return s.env.DB.prepare(q); }, batch: list => { calls -= list.length - 1; return s.env.DB.batch(list); }}, page = await checkTrips({...s.env, TRIP_QUEUE: undefined, DB}, cursor); pages.push({...page, calls}); cursor = page.next_cursor; assert.ok(cursor === null || cursor.length <= 50); assert.ok(pages.length < 60); } while (cursor); return pages; };
  const remove = async (s, owner, id = 'trip-' + owner) => assert.equal((await call(s, owner, 'DELETE', '/api/trips', {id})).status, 200), stops = (s, owner) => s.short(owner).filter(r => /stopped/.test(r));
  await t.test('no trip left, one still there, and a trip that was only switched off', async t => {
    const s = world(t, pacific(THU, 12), {pat: {}, ann: {}, bea: {}}); for (const owner of ['pat', 'ann', 'bea']) s.member(owner); s.trip('ned', DAY, 6, 13, OWN); s.sql.exec("INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,created_at) SELECT 'second',owner,region,point,species,date,start_hour,end_hour,created_at FROM trips WHERE owner='ann'"); await job(s);
    await remove(s, 'pat'); await remove(s, 'ann'); await remove(s, 'ned'); const {stopWatching} = await import('../server/trip-page.ts'); await stopWatching(s.env, s.sql.prepare("SELECT * FROM trips WHERE owner='bea'").get(), s.now);
    const before = s.all(); s.set(s.now + TICK); await job(s); for (const owner of ['pat', 'ann', 'bea']) assert.deepEqual([stops(s, owner), s.said(owner).map(e => e.status)], [['Thu 12:15 stopped push+email'], ['delivered']], owner);
    assert.equal(s.all() - before, 6); s.set(s.now + TICK); await job(s); assert.equal(s.all() - before, 6, 'once'); assert.equal(s.rows('ned').length, 0);
  });
  await t.test('one that fails is tried again after half an hour, for its day', async t => {
    const s = world(t, pacific(THU, 12), {pat: {channels: ['email']}}); s.member('pat'); await job(s); await remove(s, 'pat'); s.answer.email = () => ({status: 'failed'}); await job(s); await job(s); assert.equal(stops(s, 'pat').length, 1);
    s.set(s.now + 2 * TICK); await job(s); assert.equal(stops(s, 'pat').length, 2); s.set(pacific(FRI, 12, 1)); assert.equal((await job(s)).length, 1, 'then nobody is looked for');
  });
  await t.test('many of them: page by page, no page with more calls than a run may make, and nobody is left out', async t => {
    const owners = Array.from({length: 30}, (_, i) => 'p' + String(i).padStart(2, '0')), s = world(t, pacific(THU, 12), Object.fromEntries(owners.map(o => [o, {}])));
    for (const [i, owner] of owners.entries()) { s.phone(owner); for (let n = i % 7 ? 1 : 5; n--;) s.sql.prepare("INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at) VALUES(?,?,?,'stopped','We have stopped.',?)").run(owner + n, owner + '-trip-' + n, owner, new Date(s.now).toISOString()); }
    const pages = await job(s); assert.ok(pages.length > 2 && Math.max(...pages.map(p => p.calls)) <= D1_QUERIES, String(pages.map(p => p.calls))); t.diagnostic('calls by page: ' + pages.map(p => p.calls));
    for (const [i, owner] of owners.entries()) assert.equal(stops(s, owner).length, i % 7 ? 1 : 5, owner);
    // The same when none of them can be told: they stay owed, and the pages still go on to the last one.
    s.sql.exec("DELETE FROM trip_message; UPDATE alert_events SET status='pending'"); s.pushStatus = 400; s.answer = {email: () => ({status: 'failed'})}; await job(s);
    for (const [i, owner] of owners.entries()) assert.equal(stops(s, owner).length, i % 7 ? 1 : 5, owner);
  });
  await t.test('without email a page is as long as it was before there was any', async t => {
    const owners = ['ann', 'bea', 'pat'], s = world(t, pacific(THU, 12), Object.fromEntries(owners.map(o => [o, {}]))); plugs.email = null; s.pushStatus = 400;
    for (const owner of owners) { s.phone(owner); for (let n = 5; n--;) s.sql.prepare("INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at) VALUES(?,?,?,'stopped','We have stopped.',?)").run(owner + n, owner + '-trip-' + n, owner, new Date(s.now).toISOString()); }
    // Two people with five each, then the third: also when nothing is due for them again yet, and looking costs little.
    assert.equal((await job(s)).length, 3); const again = await job(s); t.diagnostic('calls by page: ' + again.map(p => p.calls)); assert.equal(again.length, 3);
  });
  await t.test('one whose member question fails does not keep the others from theirs, and the job says so', async t => {
    const s = world(t, pacific(THU, 12), {ann: {}, pat: {}}); for (const owner of ['ann', 'pat']) { s.member(owner); await remove(s, owner); } const {memberOf} = plugs; plugs.memberOf = async (env, owner, now) => { if (owner === 'ann') throw Error('no row for ' + NUMBER); return memberOf(env, owner, now); };
    const pages = await job(s); assert.equal(stops(s, 'pat').length, 1); assert.equal(pages.reduce((n, p) => n + p.held, 0), 1); assert.ok(!s.logs.join().includes(NUMBER)); assert.equal(s.said('ann')[0].status, 'pending');
  });
});

test('the rows outlive the 90 days and the trip; they go with the account', async t => {
  const s = world(t, pacific(FRI, 12)); s.member('pat'); await s.tick(); await s.tick(pacific(FRI, 20));
  const rows = s.rows(), owed = s.owed(); assert.ok(rows.length > 1 && owed.length === 1);
  assert.equal((await call(s, 'pat', 'DELETE', '/api/trips', {id: 'trip-pat'})).status, 200);
  s.people = {}; s.set(s.now + 91 * 24 * HOUR); await prune(s.env, s.now);
  assert.deepEqual([s.rows(), s.owed()], [rows, owed]);
  // The trip terms recorded at sign-in need confirmation even without an active plan.
  const first = await call(s, 'pat', 'DELETE', '/api/privacy');
  assert.equal(first.status, 409);
  const notice = await first.json();
  assert.equal(notice.record_stays, true); assert.equal(notice.closing, undefined);
  assert.deepEqual([s.rows(), s.owed()], [rows, owed]);
  const closed = await call(s, 'pat', 'DELETE', '/api/privacy', {confirmed: true});
  assert.equal(closed.status, 200); assert.equal((await closed.json()).deleted, true);
  assert.deepEqual([s.rows(), s.owed()], [[], []]);
});
