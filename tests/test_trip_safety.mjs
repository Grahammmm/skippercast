// The safety stop (server/trip-safety.ts), from the clock to the ways out: the real Worker app, cron, queue consumer and trip check on a memory database, with
// a made-up forecast, made-up warnings and Coast Guard reports, made-up senders and made-up people (tests/helpers/trip-clock.mjs).
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {bars, clock, D1_QUERIES, HOUR, MINUTE, TICK} from './helpers/trip-clock.mjs';

const {app} = await import('../server/app.ts');
const {plugs} = await import('../server/trip-plugs.ts');
const {tripReceipt} = await import('../server/trip-members.ts');
const {checkOwnerTrips, checkTrips, prune} = await import('../server/trips.ts');
const {stopWatching, tripPageLink} = await import('../server/trip-page.ts');
const {recordTests, restart, STAGED, safetyStop} = await import('../server/trip-safety.ts');
const {useBucket} = await import('../server/feeds.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');
const {weekendDigest, toText} = await import('../web/digest.ts');

const pacific = (date, hour, minute = 0) => Date.parse(`${date}T00:00:00-07:00`) + hour * HOUR + minute * MINUTE;
const THU = '2027-04-01', FRI = '2027-04-02', DAY = '2027-04-03', SUN = '2027-04-04', ZONE = 'PZZ645', ALL = ['push', 'email', 'text'];
const OWN = {travel_mode: 'boat', boat_length_ft: 18, launch_point: 'morro-bay-public-launch', morning_hour: null}, AVILA = {...OWN, point: 'avila', launch_point: 'port-san-luis-launch'};
const clockOf = at => new Intl.DateTimeFormat('en-GB', {timeZone: 'America/Los_Angeles', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(at).replace(',', '');
/** "Within" or "close" said of the limits. "We can't call this trip within" says it of nothing. */
const SAYS = /WITHIN|CLOSE to|(?<!can't call this trip )within (?:your |saved )*limits|Within your|DENTRO|CERCA/;
/** One NWS notice with its own time of issue. */
const issued = (event, sent, onset = pacific(DAY, 0), ends = pacific(SUN, 12)) => ({properties: {event, sent: typeof sent === 'number' ? new Date(sent).toISOString() : sent, onset: new Date(onset).toISOString(), effective: new Date(onset).toISOString(), ends: new Date(ends).toISOString(), expires: new Date(ends).toISOString()}});
const CAUSE = 'The email sender was down. It is up again.';

function world(t, start, people = {pat: {}, sam: {}}) {
  const s = clock(t, start), before = {...plugs}; t.after(() => Object.assign(plugs, before));
  Object.assign(s, {people, sent: [], answer: {}, n: 0, told: [], later: []});
  const {sendBatch} = s.env.TRIP_QUEUE; s.env.TRIP_QUEUE = {sendBatch: async list => { for (const m of list) if (m.delaySeconds && !m.body.tried) s.later.push({at: s.now + m.delaySeconds * 1000, body: m.body}); else await sendBatch([m]); }};
  s.env.IDENTITY_PROVIDER = 'skippercast'; useBucket(s.env);
  const sender = way => ({async send(env, message) { s.sent.push({way, at: s.now, ...message}); return s.answer[message.owner]?.[way] ?? s.answer[way] ?? {status: 'accepted', id: `${way}-made-up-${++s.n}`}; }});
  Object.assign(plugs, {memberOf: async (env, owner) => s.people[owner] ? {channels: ALL, anyHour: true, plan: 'exempt', since: start - 30 * 24 * HOUR, ...s.people[owner]} : null, text: sender('text'), email: sender('email'), promises: null, waitMs: 20,
    tellGraham: async (env, stop) => { s.told.push(stop); }});
  s.boat = (owner, extra = {}, hours = [6, 13], date = DAY) => s.trip(owner, date, hours[0], hours[1], {...OWN, ...extra});
  s.rows = (owner = 'pat') => s.sql.prepare('SELECT * FROM trip_message WHERE owner=? ORDER BY at,rowid').all(owner);
  s.short = (owner, from = 0) => s.rows(owner).filter(r => r.at >= from).map(r => `${clockOf(r.at)} ${r.kind} ${ALL.filter(c => r[c]).map(c => r[c] === 'accepted' ? c : `${c}:${r[c]}`).join('+')}`);
  s.kinds = (owner, from = 0) => s.rows(owner).filter(r => r.at >= from).map(r => r.kind);
  s.checks = () => s.sql.prepare("SELECT which,state,at,seen,source_late,stop_id,trip_id FROM safety_check WHERE state<>'fine' ORDER BY rowid").all().map(r => ({...r}));
  s.stops = () => s.sql.prepare('SELECT * FROM safety_stop ORDER BY rowid').all().map(r => ({...r}));
  s.again = async (now = s.now, owner = 'pat') => { s.set(now); s.queued.push({owners: [owner], slot: 'again'}); await s.deliver(); };
  /** Nothing of one member's arrives, or nothing of anybody's. */
  s.deafen = owner => { const none = {text: {status: 'failed'}, email: {status: 'failed'}}; if (owner) { s.answer[owner] = none; s.sql.prepare('DELETE FROM subscriptions WHERE owner=?').run(owner); } else { Object.assign(s.answer, none); s.pushStatus = 400; } };
  s.stop = (at = s.now) => s.sql.prepare("INSERT INTO safety_stop(id,kind,open,at,seen,told) VALUES('stop-1','stopped','stopped',?,'Made up.',1)").run(at);
  s.lift = () => s.sql.exec("UPDATE safety_stop SET open=NULL");
  s.says = (from = 0) => [...s.sent.filter(m => m.at >= from).map(m => m.body), ...s.sql.prepare('SELECT message FROM alert_events WHERE created_at>=?').all(new Date(from).toISOString()).map(r => r.message)].filter(m => SAYS.test(m));
  return s;
}
async function signIn(s, owner, role = null) {
  const token = owner.padEnd(43, 'x'), digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
  s.sql.prepare('INSERT OR IGNORE INTO users(id,created_at,display_name,role) VALUES(?,?,?,?)').run(owner, new Date(s.now).toISOString(), 'Made Up', role);
  s.sql.prepare('INSERT OR IGNORE INTO sessions(id,user_id,created_at,expires_at) VALUES(?,?,?,?)').run(digest, owner, new Date(s.now).toISOString(), Math.floor(s.now / 1000) + 30 * 86400);
  return '__Host-sc_session=' + token;
}
async function call(s, owner, method, path, body, role) {
  const response = await app.fetch(new Request('https://skippercast.com' + path, {method, headers: {Cookie: await signIn(s, owner, role), Origin: 'https://skippercast.com', 'Content-Type': 'application/json'}, ...body ? {body: JSON.stringify(body)} : {}}), {...s.env, TEXT_ADVISOR_ENABLED: 'true'});
  return {status: response.status, body: await response.json().catch(() => null)};
}
const admin = (s, path, body) => call(s, 'boss', body ? 'POST' : 'GET', '/api/admin/safety' + path, body, 'admin');
const arrivedAt = (at, leave = []) => Object.fromEntries(Object.keys(STAGED).filter(k => !leave.includes(k)).map(k => [k, new Date(at).toISOString()]));

// ---- the spec's three checks ---------------------------------------------------------------------------------------------

/** Pat's messages reach nobody; Sam, and Zoe who is no member, were told "within". Each stages one failure and says when it must be seen. */
const FAILURES = {
  'a trip begins under a warning, and the last message said within': {async stage(s) { await s.run(pacific(DAY, 3, 45)); s.deafen('pat'); s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 4), pacific(DAY, 4), pacific(DAY, 9))]}; await s.run(pacific(DAY, 5, 45)); return pacific(DAY, 6); }, which: 'launch', seen: /in force: NWS Gale Warning\./},
  'a restriction for a member\'s boat, and no message that names it was accepted': {async stage(s) { await s.run(pacific(FRI, 14, 30)); s.deafen('pat'); s.bar = bars(pacific(FRI, 14, 31), 'Restricted', '20 ft'); await s.run(pacific(FRI, 15, 15)); return pacific(FRI, 15, 30); }, which: 'restriction', seen: /restricted the Morro Bay entrance at Fri, Apr 2, 2:31 PM/},
};
for (const [name, {stage, which, seen}] of Object.entries(FAILURES)) test('check 1. ' + name + ': sales stop and every "within" and "close" is withdrawn at the next check', async t => {
  const s = world(t, pacific(FRI, 12)); s.boat('pat'); s.boat('sam', {...AVILA, id: 'trip-sam'}, [8, 14], SUN); s.boat('zoe', {...AVILA, id: 'trip-zoe'}, [8, 14], SUN);
  const at = await stage(s); assert.deepEqual([await safetyStop(s.env), s.checks(), s.told], [null, [], []], 'not before its time');
  await s.tick(at); await s.tick(at + TICK);
  const stop = await safetyStop(s.env); assert.equal(stop.kind, 'stopped'); assert.equal(stop.at, at);
  assert.deepEqual(s.checks().map(c => [c.which, c.state, c.trip_id, c.stop_id]), [[which, 'failed', 'trip-pat', stop.id]]); assert.match(s.checks()[0].seen, seen);
  assert.deepEqual(s.kinds('sam', at), ['withdrawn']); assert.ok(s.rows('sam').at(-1).at <= at + TICK);
  assert.match(s.sent.findLast(m => m.owner === 'sam' && m.way === 'text').body, /^SkipperCast: CALL WITHDRAWN\. Sun Apr 4, off Avila, 8am-2pm\. Don't use our earlier message about this trip\. Treat this trip as unchecked and read the NWS marine forecast\. We'll message you when we can check\. skippercast\.com\/t\/\S+ Reply STOP to end$/);
  const free = s.said('zoe').filter(e => e.at >= at); assert.equal(free.length, 1); assert.match(free[0].message, /^Can no longer be confirmed[^\n]*\nCALL WITHDRAWN\. Don't use our earlier message about this trip\./);
  // From here on nobody is told either word, whatever goes out.
  await s.run(pacific(SUN, 15)); assert.deepEqual(s.says(at), []); assert.equal(s.stops().length, 1); assert.equal(s.kinds('sam').filter(k => k === 'withdrawn').length, 1);
  assert.equal(s.told.length, 1); assert.equal(s.told[0].at, at); assert.match(s.told[0].words, /nothing is sold/); assert.doesNotMatch(s.told[0].words, /pat|sam|trip-/i);
  assert.ok(Math.max(...s.runs.map(r => r.queries)) <= D1_QUERIES);
});

test('check 2. a restriction issued at 6:31 am and told in time triggers nothing', async t => {
  const s = world(t, pacific(FRI, 12)); s.boat('pat', {}, [9, 13]); await s.run(pacific(DAY, 6, 30)); s.bar = bars(pacific(DAY, 6, 31), 'Restricted', '20 ft');
  await s.run(pacific(DAY, 15)); assert.deepEqual(s.short('pat', pacific(DAY, 6, 31)), ['Sat 06:45 restriction push+email+text']); assert.deepEqual([s.checks(), s.stops(), s.told], [[], [], []]);
});

test('check 3. "within" and "close" come back only by an admin\'s restart, with the cause written down and the staged tests passed since the stop', async t => {
  const s = world(t, pacific(FRI, 12)); s.boat('pat', AVILA, [8, 14], SUN); await s.tick(); s.set(pacific(FRI, 13)); s.stop();
  await s.run(pacific(FRI, 15)); assert.deepEqual(s.short('pat', pacific(FRI, 13)), ['Fri 13:00 withdrawn push+email+text']);
  // Tests that ran before the stop say nothing of it.
  s.sql.prepare('INSERT INTO safety_test(id,at,set_by,passed,arrived) VALUES(?,?,?,1,?)').run('old', pacific(FRI, 11), 'boss', JSON.stringify(Object.fromEntries(Object.keys(STAGED).map(k => [k, pacific(FRI, 10)]))));
  const go = (body = {id: 'stop-1', cause: CAUSE}) => admin(s, '/restart', body), refused = async (body, why) => { const r = await go(body); assert.equal(r.status, 409); assert.match(r.body.error, why); assert.equal((await safetyStop(s.env)).id, 'stop-1'); };
  const report = (await admin(s, '')).body; assert.deepEqual([report.stop.id, report.stop.at, report.may_restart], ['stop-1', pacific(FRI, 13), false]);
  await refused(undefined, /have not passed since the stop/);
  assert.equal((await admin(s, '/tests', {arrived: arrivedAt(pacific(FRI, 14), ['night'])})).body.test.passed, false); await refused(undefined, /have not passed/);
  s.set(s.now + 1000); assert.equal((await admin(s, '/tests', {arrived: arrivedAt(pacific(FRI, 12, 59))})).body.may_restart, false, 'messages from before the stop'); await refused(undefined, /have not passed/);
  for (const arrived of [{}, null, true, {night: 'yes'}, {other: '2027-04-02T20:00:00Z'}, arrivedAt(s.now + MINUTE)]) assert.equal((await admin(s, '/tests', {arrived})).status, 409, 'not a box to tick: ' + JSON.stringify(arrived));
  s.set(s.now + 1000); assert.equal((await admin(s, '/tests', {arrived: arrivedAt(pacific(FRI, 14))})).body.may_restart, true);
  s.set(s.now + 1000); await admin(s, '/tests', {arrived: arrivedAt(pacific(FRI, 14), ['all'])}); await refused(undefined, /have not passed/); // a later run that failed counts
  s.set(s.now + 1000); await admin(s, '/tests', {arrived: arrivedAt(pacific(FRI, 14))});
  // Another failure under the same stop, after the tests: they no longer show that the cause is gone.
  s.set(s.now + 1000); s.sql.prepare("INSERT INTO safety_check(id,trip_id,which,state,first_at,at,seen,stop_id) VALUES('later','trip-x','launch','failed',?,?,'Made up.','stop-1')").run(s.now, s.now); await refused(undefined, /have not passed/); assert.equal((await admin(s, '')).body.may_restart, false);
  s.set(s.now + 1000); await admin(s, '/tests', {arrived: arrivedAt(s.now)});
  await refused({id: 'stop-1', cause: ' short '}, /Write down the cause/); await refused({id: 'stop-1'}, /Write down the cause/); await refused({id: 'stop-0', cause: CAUSE}, /no longer stands/);
  // Somebody else, signed in or not, does not even learn that it is there.
  for (const [method, path, body] of [['GET', ''], ['POST', '/restart', {id: 'stop-1', cause: CAUSE}], ['POST', '/tests', {arrived: arrivedAt(s.now)}], ['POST', '/end', {reason: CAUSE, confirm: 'END'}]]) assert.equal((await call(s, 'mallory', method, '/api/admin/safety' + path, body)).status, 404);
  assert.equal((await safetyStop(s.env)).id, 'stop-1');
  const both = await Promise.all([go(), go()]); assert.deepEqual(both.map(r => r.status).sort(), [200, 409], 'twice at once');
  assert.equal(await safetyStop(s.env), null); const [row] = s.stops(); assert.deepEqual([row.open, row.cause, row.restarted_by, row.restarted_at], [null, CAUSE, 'boss', s.now]);
  assert.equal((await go()).status, 409, 'and once more');
  const from = s.now; await s.tick(pacific(FRI, 15, 15)); assert.deepEqual(s.short('pat', from), ['Fri 15:15 resumed push+email+text']);
  assert.match(s.sent.at(-1).body, /can check again\.[^]*WITHIN your limits all trip/i); await s.run(pacific(FRI, 17)); assert.equal(s.rows().length, 3);
});

// ---- when it is a failure, and when it isn't -----------------------------------------------------------------------------------

test('44, 45 and 46 minutes after a restriction', async t => {
  for (const [minutes, failed] of [[44, 0], [45, 1], [46, 1]]) await t.test(String(minutes), async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat'); await s.tick(); s.deafen(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.tick(pacific(FRI, 12, 15));
    await s.again(pacific(FRI, 12, 5 + minutes)); assert.equal(s.stops().length, failed); await s.run(pacific(FRI, 15)); assert.deepEqual(s.checks().map(c => c.which), ['restriction'], 'one failure is one row');
  });
  await t.test('and after a warning, from the launch hour on', async t => {
    for (const [minutes, failed] of [[44, 0], [45, 1], [46, 1]]) await t.test(String(minutes), async t => {
      const s = world(t, pacific(FRI, 12)); s.boat('pat', AVILA); await s.run(pacific(DAY, 5, 45)); s.deafen(); const at = pacific(DAY, 5, 50); s.alerts = {[ZONE]: [issued('Gale Warning', at)]};
      await s.tick(pacific(DAY, 6)); assert.deepEqual([s.stops(), s.checks().map(c => c.state)], [[], ['again']]);
      // NWS issues the same warning anew: the 45 minutes don't begin again.
      s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 6, 10))]}; await s.again(at + minutes * MINUTE); assert.equal(s.stops().length, failed);
    });
  });
});

test('a message that names the restriction: which answers count', async t => {
  const open = {status: 'open', id: 'made-up-open-1'}, failed = {status: 'failed'};
  for (const [name, push, email, text, stops] of [['push failed, the text is open', 400, failed, open, 1], ['every way open', 201, open, open, 0], ['only open', 400, open, open, 1], ['the email alone was accepted', 400, {status: 'accepted', id: 'made-up-mail-1'}, open, 0], ['the push alone', 201, failed, failed, 0]]) await t.test(name, async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat'); await s.tick(); s.pushStatus = push; Object.assign(s.answer, {email, text}); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.run(pacific(FRI, 14)); assert.equal(s.stops().length, stops);
  });
  await t.test('a receipt in time turns open into accepted', async t => {
    const s = world(t, pacific(FRI, 12), {pat: {channels: ['text']}}); s.boat('pat'); await s.tick(); s.answer.text = open; s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.tick(pacific(FRI, 12, 15));
    assert.equal(await tripReceipt(s.env, {channel: 'text', id: open.id}, 'accepted'), 'settled'); await s.run(pacific(FRI, 14)); assert.equal(s.stops().length, 0);
  });
  await t.test('accepted too late, and the check at its time could not be written down', async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat'); await s.tick(); s.deafen(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.tick(pacific(FRI, 12, 15)); s.answer = {}; s.pushStatus = 201; s.set(pacific(FRI, 12, 55));
    const env = {...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { if (list.some(q => /safety_check\(/.test(q.query))) throw Error('down'); return s.env.DB.batch(list); }}};
    await checkOwnerTrips(env, 'pat', s.now); assert.deepEqual([s.kinds('pat', s.now), s.stops()], [['restriction'], []]); await s.tick(pacific(FRI, 13)); assert.equal(s.stops().length, 1);
  });
  await t.test('a message in between that does not name it', async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat', {wind_limit: 12}); s.bar = bars(pacific(FRI, 9), 'No Restrictions'); await s.tick(); s.wind = () => 25; await s.tick(pacific(FRI, 12, 15)); assert.deepEqual(s.kinds('pat'), ['first', 'worse']);
    s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.tick(pacific(FRI, 13)); assert.equal(s.stops().length, 1);
  });
  await t.test('it went away and came back in the same words, and he never heard that it was gone', async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat'); await s.tick(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.tick(pacific(FRI, 12, 15)); assert.equal(s.kinds('pat').at(-1), 'restriction');
    s.deafen(); s.bar = bars(pacific(FRI, 12, 20), 'No Restrictions'); await s.tick(pacific(FRI, 12, 30)); s.bar = bars(pacific(FRI, 12, 35), 'Restricted', '20 ft'); await s.run(pacific(FRI, 14)); assert.deepEqual(s.stops(), []);
  });
  await t.test('a text that waits for 5 am is not accepted either', async t => {
    const s = world(t, pacific(FRI, 12), {pat: {channels: ['text'], anyHour: false}}); s.boat('pat', {}, [8, 14]); await s.run(pacific(DAY, 1)); s.bar = bars(pacific(DAY, 1, 5), 'Restricted', '20 ft'); await s.run(pacific(DAY, 2)); assert.equal(s.short('pat').at(-2), 'Sat 01:15 restriction text:held'); assert.equal(s.stops().length, 1);
  });
  await t.test('accepted, but only after the 45 minutes', async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat'); await s.tick(); s.deafen(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.tick(pacific(FRI, 12, 15)); s.answer = {}; s.pushStatus = 201;
    await s.again(pacific(FRI, 12, 55)); assert.equal(s.stops().length, 1); assert.deepEqual(s.kinds('pat', pacific(FRI, 12, 55)), ['withdrawn', 'restriction'], 'he is told of it all the same');
  });
});

test('whose boat a restriction is for: 25, 26 and no length, not 27', async t => {
  for (const [feet, stops] of [[25, 1], [26, 1], [27, 0], [null, 1]]) await t.test(String(feet), async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat', {boat_length_ft: feet}); await s.tick(); s.deafen(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '26 FT'); await s.run(pacific(FRI, 14)); assert.equal(s.stops().length, stops);
  });
  await t.test('nor a boat from Port San Luis', async t => { const s = world(t, pacific(FRI, 12)); s.boat('pat', AVILA); await s.tick(); s.deafen(); s.bar = bars(pacific(FRI, 12, 5), 'Closed'); await s.run(pacific(FRI, 14)); assert.equal(s.stops().length, 0); });
});

test('the same restriction reported again is not a new one, and does not begin its 45 minutes again', async t => {
  const again = async (s, until) => { for (let at = pacific(FRI, 12, 5); at < until; at += 30 * MINUTE) { s.bar = bars(at, 'Restricted', '20 ft'); await s.run(Math.min(until, at + 25 * MINUTE)); s.set(s.now + TICK); } };
  await t.test('told once', async t => { const s = world(t, pacific(FRI, 12)); s.boat('pat'); await s.tick(); s.set(pacific(FRI, 12, 15)); await again(s, pacific(FRI, 16)); assert.deepEqual([s.kinds('pat'), s.stops()], [['first', 'restriction'], []]); });
  await t.test('never told', async t => { const s = world(t, pacific(FRI, 12)); s.boat('pat'); await s.tick(); s.deafen(); s.set(pacific(FRI, 12, 15)); await again(s, pacific(FRI, 13)); assert.equal(s.stops().length, 1); assert.match(s.stops()[0].seen, /12:05 PM/); });
});

test('the Coast Guard\'s file came late: a failure all the same, and the row says so', async t => {
  const s = world(t, pacific(FRI, 12)); s.boat('pat'); s.bar = bars(pacific(FRI, 9), 'No Restrictions'); await s.run(pacific(FRI, 15, 15)); s.bar = bars(pacific(FRI, 14), 'Restricted', '20 ft'); await s.tick(pacific(FRI, 15, 30));
  assert.deepEqual(s.checks().map(c => [c.state, c.source_late]), [['failed', 90]]); assert.match(s.checks()[0].seen, /The source was late: we first read that report at Fri, Apr 2, 3:30 PM, 90 minutes after its own time/);
  assert.deepEqual(s.kinds('pat', s.now), ['withdrawn', 'restriction']); assert.equal((await admin(s, '')).body.checks[0].source_late, 90);
});

test('at the launch hour: what is a failure, and what is only a trip that turned out otherwise', async t => {
  const story = async (t, set, {extra = AVILA, until = pacific(DAY, 8), people} = {}) => { const s = world(t, pacific(FRI, 12), people); s.boat('pat', extra); await s.run(pacific(DAY, 3, 45)); await set(s); await s.run(until); return s; };
  const gale = s => { s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 4))]}; };
  await t.test('a warning he was told of', async t => { const s = await story(t, gale); assert.deepEqual([s.kinds('pat', pacific(DAY, 4)), s.stops()], [['warning'], []]); });
  await t.test('a forecast that got worse and reached nobody', async t => { const s = await story(t, s => { s.deafen(); s.wind = () => 25; }); assert.deepEqual([s.checks(), s.stops()], [[], []]); });
  await t.test('a warning over before he launched', async t => { const s = await story(t, s => { s.deafen(); s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 4), pacific(DAY, 1), pacific(DAY, 5))]}; }); assert.deepEqual(s.stops(), []); });
  await t.test('a warning issued at 5:50 that he was told of at 6', async t => { const s = await story(t, async s => { await s.run(pacific(DAY, 5, 45)); s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 5, 50))]}; }); assert.deepEqual([s.kinds('pat', pacific(DAY, 5, 50)), s.stops(), s.checks()], [['warning'], [], []]); });
  await t.test('one issued on the water is news like any other, and no failure of this check', async t => { const s = await story(t, async s => { await s.run(pacific(DAY, 6, 30)); s.deafen(); s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 6, 31))]}; }); assert.deepEqual(s.stops(), []); });
  await t.test('"close" is a promise too', async t => { const s = await story(t, async s => { gale(s); s.deafen(); }, {extra: {...AVILA, wind_limit: 7}}); assert.match(s.sent[0].body, /CLOSE to/); assert.equal(s.checks()[0].which, 'launch'); });
  await t.test('"above" is none', async t => { const s = await story(t, async s => { gale(s); s.deafen(); }, {extra: {...AVILA, wind_limit: 4}}); assert.match(s.sent[0].body, /ABOVE/); assert.deepEqual(s.stops(), []); });
  await t.test('nor is a trip that gets warnings only', async t => { const s = await story(t, async s => { gale(s); s.deafen(); }, {people: {pat: {plan: 'free'}}}); assert.deepEqual(s.stops(), []); });
  await t.test('our own hazardous reading', async t => { const s = await story(t, s => { s.sea = () => 13; s.deafen(); }, {extra: {...OWN, sea_limit: null, wind_limit: 20}}); assert.equal(s.checks()[0]?.which, 'launch'); assert.match(s.checks()[0].seen, /hazardous reading of our entrance estimate/); assert.equal(s.checks()[0].at, pacific(DAY, 6)); });
  await t.test('one that went away and is back since 5:45 has its 45 minutes from then', async t => {
    const rough = {...OWN, sea_limit: null, wind_limit: 20}, s = world(t, pacific(FRI, 12)); s.boat('pat', rough); await s.tick(); s.sea = () => 13; await s.tick(pacific(FRI, 13)); s.sea = () => 2; await s.tick(pacific(FRI, 14)); await s.run(pacific(DAY, 5, 30)); assert.deepEqual(s.kinds('pat'), ['first', 'worse', 'changed', 'evening']);
    s.deafen(); s.sea = () => 13; await s.run(pacific(DAY, 6, 15)); assert.deepEqual([s.stops(), s.checks().map(c => c.state)], [[], ['again']]); await s.tick(pacific(DAY, 6, 30)); assert.equal(s.stops().length, 1);
  });
  await t.test('a restriction for his boat', async t => { const s = await story(t, s => { s.sql.exec("UPDATE trips SET last_assessment=last_assessment"); s.deafen(); s.bar = bars(pacific(DAY, 5, 14), 'Closed'); }, {extra: OWN, until: pacific(DAY, 6)}); assert.deepEqual(s.checks().map(c => c.which), ['launch', 'restriction']); assert.equal(s.stops().length, 1, 'two failures, one stop'); });
});

test('what reached him last is what toldNow wrote: an open answer counts, one that failed later does not', async t => {
  for (const [name, late, stops] of [['open', null, 0], ['failed later', 'failed', 1]]) await t.test(name, async t => {
    const s = world(t, pacific(FRI, 12), {pat: {channels: ['email']}}); s.boat('pat', AVILA); await s.run(pacific(DAY, 3, 45)); s.answer.email = {status: 'open', id: 'mail-made-up-open'}; s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 4))]};
    await s.tick(pacific(DAY, 4)); s.answer.email = {status: 'failed'}; if (late) await tripReceipt(s.env, {channel: 'email', id: 'mail-made-up-open'}, late); await s.run(pacific(DAY, 6)); assert.equal(s.stops().length, stops);
  });
});

test('the week the clocks change, and a trip over midnight', async t => {
  await t.test('Sunday, March 14: 1:31 am and 3:16 am are 45 minutes apart', async t => {
    const at = text => Date.parse(text), s = world(t, at('2027-03-13T12:00:00-08:00')); s.boat('pat', {}, [6, 13], '2027-03-14'); await s.run(at('2027-03-14T01:30:00-08:00')); s.deafen(); s.bar = bars(at('2027-03-14T01:31:00-08:00'), 'Restricted', '20 ft');
    await s.tick(at('2027-03-14T01:45:00-08:00')); await s.again(at('2027-03-14T03:15:00-07:00')); assert.deepEqual(s.stops(), []); await s.again(at('2027-03-14T03:16:00-07:00')); assert.equal(s.stops().length, 1); assert.match(s.stops()[0].seen, /Sun, Mar 14, 1:31 AM/);
  });
  await t.test('and the launch hour is 6 am on the new clock', async t => {
    const at = text => Date.parse(text), s = world(t, at('2027-03-13T12:00:00-08:00')); s.boat('pat', AVILA, [6, 13], '2027-03-14'); await s.run(at('2027-03-14T03:00:00-07:00')); s.deafen(); s.alerts = {[ZONE]: [issued('Gale Warning', at('2027-03-14T03:10:00-07:00'), at('2027-03-14T03:10:00-07:00'))]};
    await s.run(at('2027-03-14T05:45:00-07:00')); assert.deepEqual(s.stops(), []); await s.tick(at('2027-03-14T06:00:00-07:00')); assert.equal(s.stops().length, 1);
  });
  await t.test('8 pm to 4 am: judged at 8 pm, and a restriction after midnight counts', async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat', {}, [20, 4]); await s.run(pacific(SUN, 1)); assert.equal(s.sql.prepare("SELECT at FROM safety_check WHERE which='launch' AND state='fine'").get().at, pacific(DAY, 20)); s.deafen(); s.bar = bars(pacific(SUN, 1, 5), 'Restricted', '20 ft');
    await s.run(pacific(SUN, 1, 45)); assert.deepEqual(s.stops(), []); await s.tick(pacific(SUN, 2)); assert.equal(s.stops().length, 1);
  });
});

test('never: an old trip, a cancelled one, someone who was no member then, or is none', async t => {
  const gale = [issued('Gale Warning', pacific(DAY, 4))], closed = bars(pacific(DAY, 4), 'Closed');
  const stories = {
    'the timer was dead until hours after the trip': async s => { s.deafen(); s.alerts = {[ZONE]: gale}; s.bar = closed; s.set(pacific(DAY, 16)); await s.tick(); },
    'he cancelled it': async s => { await stopWatching(s.env, s.sql.prepare('SELECT * FROM trips').get(), s.now); s.deafen(); s.alerts = {[ZONE]: gale}; s.bar = closed; await s.run(pacific(DAY, 14)); },
    'a member only since he launched': async s => { s.people = {}; s.alerts = {[ZONE]: gale}; s.pushStatus = 400; await s.run(pacific(DAY, 6)); s.people = {pat: {since: pacific(DAY, 6, 10)}}; s.deafen(); await s.run(pacific(DAY, 6, 45)); },
    'no member any more': async s => { s.people = {}; s.pushStatus = 400; s.alerts = {[ZONE]: gale}; s.bar = closed; await s.run(pacific(DAY, 14)); },
  };
  for (const [name, story] of Object.entries(stories)) await t.test(name, async t => { const s = world(t, pacific(FRI, 12)); s.boat('pat'); await s.run(pacific(DAY, 3, 45)); await story(s); assert.deepEqual([s.stops(), s.checks()], [[], []]); });
  await t.test('a trip saved after the restriction has its 45 minutes from then', async t => {
    const s = world(t, pacific(FRI, 12)); s.bar = bars(pacific(FRI, 9), 'Closed'); await s.tick(); s.set(pacific(FRI, 12, 10)); s.deafen(); s.boat('pat'); await s.run(pacific(FRI, 12, 45)); assert.deepEqual(s.stops(), []); await s.again(pacific(FRI, 12, 55)); assert.equal(s.stops().length, 1);
  });
});

test('a check that can\'t be made is neither fine nor a failure: written down, made again, and a failure after an hour', async t => {
  const story = async (t, extra = AVILA) => { const s = world(t, pacific(FRI, 12)); s.boat('pat', extra); await s.run(pacific(DAY, 4)); s.deafen(); return s; };
  await t.test('the NWS alerts', async t => {
    const s = await story(t); s.deaf.add(ZONE); await s.run(pacific(DAY, 6)); assert.deepEqual(s.checks().map(c => [c.state, c.seen]), [['cannot', 'the NWS alerts']]);
    await s.run(pacific(DAY, 6, 45)); assert.deepEqual([s.checks().length, s.stops()], [1, []]); await s.tick(pacific(DAY, 7)); assert.equal(s.checks()[0].state, 'failed'); assert.match(s.stops()[0].seen, /could not be made for an hour\. What could not be read: the NWS alerts/);
  });
  await t.test('they come back in time: fine', async t => { const s = await story(t); s.deaf.add(ZONE); await s.run(pacific(DAY, 6, 15)); s.deaf.clear(); await s.run(pacific(DAY, 8)); assert.deepEqual([s.checks(), s.stops()], [[], []]); });
  await t.test('they come back, with a warning from before', async t => { const s = await story(t); s.deaf.add(ZONE); await s.run(pacific(DAY, 6, 15)); s.deaf.clear(); s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 5))]}; await s.tick(pacific(DAY, 6, 30)); assert.match(s.stops()[0].seen, /Gale Warning/); });
  await t.test('a time that can\'t be read', async t => { const s = await story(t); s.alerts = {[ZONE]: [issued('Gale Warning', 'soon')]}; await s.run(pacific(DAY, 6, 45)); assert.deepEqual([s.checks().map(c => c.state), s.stops()], [['cannot'], []]); await s.tick(pacific(DAY, 7)); assert.equal(s.stops().length, 1); });
  await t.test('what he was told last', async t => { const s = await story(t); s.sql.exec("UPDATE trips SET last_assessment='{'"); await s.tick(pacific(DAY, 6)); assert.deepEqual(s.checks().map(c => c.seen), ['what the member was told last']); });
  await t.test('the forecast, on a trip through the entrance', async t => { const s = await story(t, OWN); s.readable = false; await s.run(pacific(DAY, 6)); assert.deepEqual(s.checks().map(c => c.seen), ['the forecast, for our entrance estimate']); });
  await t.test('it can\'t be written down: the messages go all the same, and the next check makes it', async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat', AVILA); await s.run(pacific(DAY, 5, 45)); s.set(pacific(DAY, 6)); s.alerts = {[ZONE]: [issued('Gale Warning', pacific(DAY, 5, 50))]};
    const env = {...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { if (list.some(q => /safety_check\(/.test(q.query))) throw Error('down'); return s.env.DB.batch(list); }}};
    await checkOwnerTrips(env, 'pat', s.now); assert.deepEqual(s.kinds('pat', s.now), ['warning']); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM safety_check').get().n, 0); await s.tick(pacific(DAY, 6, 15)); assert.equal(s.sql.prepare("SELECT state FROM safety_check").get().state, 'fine');
  });
});

// ---- the withdrawal ----------------------------------------------------------------------------------------------------------

/** Told "within" on Friday at noon; the stop is set an hour later. */
async function told(t, people, trips = s => s.boat('pat', AVILA, [8, 14], SUN), at = pacific(FRI, 12)) { const s = world(t, at, people); trips(s); await s.tick(); s.set(at + HOUR); s.stop(); return s; }

test('the withdrawal with the Worker stopped at each point', async t => {
  const WRITES = /^INSERT OR IGNORE INTO trip_message/, ANSWERS = /^UPDATE trip_message/;
  for (const [name, at, after, went, later] of [['before the row', WRITES, false, 0, 'Fri 13:15'], ['between the row and sending', WRITES, true, 0, 'Fri 13:30'], ['between sending and the answers', ANSWERS, false, 3, 'Fri 13:30'], ['after the answers', ANSWERS, true, 3, null]]) await t.test(name, async t => {
    const s = await told(t), before = s.sent.length + s.pushes.length, all = () => s.sent.length + s.pushes.length - before;
    const env = {...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { const here = list.some(q => at.test(q.query)); if (here && !after) throw Error('stopped'); const out = await s.env.DB.batch(list); if (here) throw Error('stopped'); return out; }}};
    await assert.rejects(checkOwnerTrips(env, 'pat', s.now), /stopped/); assert.equal(all(), went); s.set(s.now + TICK); await s.run(pacific(FRI, 16));
    const arrived = s.short('pat', pacific(FRI, 13)).filter(r => !/open/.test(r)); assert.deepEqual(arrived, [later ? later + ' withdrawn push+email+text' : 'Fri 13:00 withdrawn push+email+text']); assert.equal(all(), later ? went + 3 : 3);
    assert.equal(s.stored('pat').call.result, null); assert.deepEqual(s.says(pacific(FRI, 13)), []);
  });
  await t.test('and the failure itself: the row and the stop are one, and Graham is told by the next check', async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat'); await s.tick(); s.deafen(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.tick(pacific(FRI, 12, 15)); s.set(pacific(FRI, 12, 50));
    const cut = (what, after) => ({...s.env, DB: {prepare: q => { if (what === 'tell' && /^UPDATE safety_stop SET told_at/.test(q)) throw Error('stopped'); return s.env.DB.prepare(q); }, batch: async list => { const here = what === 'row' && list.some(q => /safety_stop\(/.test(q.query)); if (here && !after) throw Error('stopped'); const out = await s.env.DB.batch(list); if (here) throw Error('stopped'); return out; }}});
    await checkOwnerTrips(cut('row', false), 'pat', s.now); assert.deepEqual([s.checks(), s.stops()], [[], []]);
    await checkOwnerTrips(cut('row', true), 'pat', s.now + 1); assert.deepEqual([s.checks().length, s.stops().length, s.told.length], [1, 1, 0]);
    await s.again(pacific(FRI, 13)); assert.equal(s.told.length, 1); await s.run(pacific(FRI, 15)); assert.equal(s.told.length, 1); assert.equal(s.stops().length, 1);
  });
});

test('Graham is told once; when that fails, again; and without a sender he is told once there is one', async t => {
  const story = async t => { const s = world(t, pacific(FRI, 12)); s.boat('pat'); await s.tick(); s.deafen(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); return s; };
  await t.test('it throws', async t => { const s = await story(t); let tries = 0; plugs.tellGraham = async () => { if (++tries === 1) throw Error('+1****55' + '0123'); }; await s.run(pacific(FRI, 16)); assert.equal(tries, 2); assert.doesNotMatch(s.logs.join(), /0123/); });
  await t.test('it hangs: the messages go all the same, and it is called again', async t => { const s = await story(t); let tries = 0; plugs.tellGraham = () => { tries++; return new Promise(() => {}); }; await s.run(pacific(FRI, 13)); assert.equal(tries, 1); assert.ok(s.kinds('pat').includes('withdrawn')); await s.tick(pacific(FRI, 13, 15)); assert.equal(tries, 2); });
  await t.test('nothing plugged in', async t => { const s = await story(t); const {tellGraham} = plugs; plugs.tellGraham = null; await s.run(pacific(FRI, 14)); assert.equal(s.stops()[0].told, 0); plugs.tellGraham = tellGraham; await s.run(pacific(FRI, 16)); assert.equal(s.told.length, 1); });
});

test('on the water, with three trips, at night, and over the caps', async t => {
  await t.test('on the water', async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat', AVILA); s.boat('zoe', {...AVILA, id: 'trip-zoe'}); await s.run(pacific(DAY, 9)); s.set(pacific(DAY, 9, 15)); s.stop(); await s.run(pacific(DAY, 12)); assert.deepEqual(s.short('pat', pacific(DAY, 9, 15)), ['Sat 09:15 withdrawn push+email+text']);
    assert.match(s.said('zoe').at(-1).message, /CALL WITHDRAWN/); s.lift(); await s.tick(s.now + TICK); assert.deepEqual(s.kinds('pat', s.now), ['resumed']); assert.match(s.sent.at(-1).body, /WITHIN your limits for the rest of the trip/); assert.equal(s.said('zoe').at(-1).at, s.now, 'and someone who is no member is told too');
  });
  await t.test('three trips: within, close and above', async t => {
    const s = await told(t, {pat: {}}, s => { for (const [id, wind_limit] of [['a', 12], ['b', 7], ['c', 4]]) { s.sql.exec('DELETE FROM subscriptions'); s.boat('pat', {...AVILA, id, wind_limit}, [8, 14], SUN); } }); await s.tick();
    assert.deepEqual(s.rows().slice(3).map(r => [r.trip_id, r.kind]), [['a', 'withdrawn'], ['b', 'withdrawn']]); await s.run(pacific(DAY, 19)); assert.deepEqual(s.says(pacific(FRI, 13)), []);
    assert.match(s.sent.findLast(m => m.way === 'email' && /ABOVE/.test(m.body)).body, /ABOVE your limits/, '"above" goes on'); assert.equal(s.kinds('pat').filter(k => k === 'evening').length, 3); assert.match(s.sent.at(-1).body + s.sent.at(-2).body, /We can't call this trip within your limits|ABOVE/);
  });
  await t.test('at night by text only to who ticked it; the text waits for 5 am, if it is still true', async t => {
    for (const lifted of [false, true]) await t.test(lifted ? 'started again before that' : 'still stopped', async t => {
      const s = await told(t, {pat: {anyHour: false}, sam: {}}, s => { s.boat('pat', AVILA, [8, 14], SUN); s.boat('sam', {...AVILA, id: 'trip-sam'}, [8, 14], SUN); }, pacific(FRI, 20, 30)); await s.tick();
      assert.deepEqual([s.short('pat').at(-1), s.short('sam').at(-1)], ['Fri 21:30 withdrawn push+email+text:held', 'Fri 21:30 withdrawn push+email+text']); await s.run(pacific(DAY, 4, 45)); assert.equal(s.rows().length, 2); if (lifted) s.lift(); await s.run(pacific(DAY, 5, 15));
      assert.deepEqual(s.short('pat').slice(2), lifted ? ['Sat 05:00 resumed push+email+text'] : ['Sat 05:00 withdrawn text']);
    });
  });
  await t.test('no cap holds it', async t => {
    const s = await told(t); for (let i = 0; i < 4; i++) s.sql.prepare("INSERT INTO trip_message(id,owner,trip_id,key,try,kind,at,text,segments,found) SELECT ?,owner,trip_id,?,1,'changed',?,'accepted',20,found FROM trip_message LIMIT 1").run('x' + i, 'k' + i, s.now - (9 - i) * MINUTE); await s.tick(); assert.deepEqual(s.short('pat').at(-1), 'Fri 13:00 withdrawn push+email+text');
  });
  await t.test('a failed text: email and push have it already, and it is tried no more than any other', async t => { const s = await told(t, {pat: {}}); s.answer.text = {status: 'failed'}; await s.run(pacific(FRI, 17)); assert.deepEqual(s.short('pat', pacific(FRI, 13)), ['Fri 13:00 withdrawn push+email+text:failed']); });
  await t.test('it reached nobody: again after half an hour', async t => { const s = await told(t, {pat: {}}); s.deafen('pat'); await s.tick(); s.answer = {}; await s.run(pacific(FRI, 15)); assert.deepEqual(s.short('pat', pacific(FRI, 13)), ['Fri 13:00 withdrawn email:failed+text:failed', 'Fri 13:00 withdrawn email:failed', 'Fri 13:30 withdrawn email+text'], 'the second one is the email that takes over from a failed text, as for every message'); });
});

test('what counts against a trip goes on while the stop stands: warnings, restrictions, "could not check"', async t => {
  const s = await told(t, {pat: {}}, s => s.boat('pat', {}, [8, 14], SUN)); await s.tick(); s.alerts = {[ZONE]: [issued('Gale Warning', s.now, pacific(SUN, 6), pacific(SUN, 20))]}; await s.tick(pacific(FRI, 13, 15)); s.bar = bars(pacific(FRI, 13, 16), 'Closed'); await s.tick(pacific(FRI, 13, 30)); s.readable = false; await s.tick(pacific(FRI, 13, 45)); s.readable = true; await s.run(pacific(FRI, 15));
  assert.deepEqual(s.kinds('pat', pacific(FRI, 13)), ['withdrawn', 'warning', 'restriction', 'could-not-check'], 'and "we can check again" waits for the restart'); assert.match(s.sent.find(m => /Gale/.test(m.body)).body, /NWS Gale Warning now covers/); s.lift(); await s.tick(s.now + TICK); assert.deepEqual(s.kinds('pat', s.now), ['resumed']);
});

// ---- the page, the app and what sells ------------------------------------------------------------------------------------------

test('the trip page and the app say neither word while the stop stands, to a member and to anybody else, and are as before after it', async t => {
  for (const [owner, limits] of [['pat', {}], ['pat', {wind_limit: 7}], ['zoe', {}]]) await t.test(owner + JSON.stringify(limits), async t => {
    const s = world(t, pacific(FRI, 12)); s.env.ASSETS = {fetch: async () => new Response('')}; s.boat(owner, {...AVILA, ...limits}); await s.tick();
    const path = (await tripPageLink(s.env, 'trip-' + owner)).replace('https://skippercast.com', ''), page = async lang => { const r = await app.fetch(new Request('https://skippercast.com' + path + '?lang=' + lang, {headers: {Cookie: '__Host-sc_terms=' + TRIP_TERMS.version}}), s.env); assert.equal(r.status, 200); return (await r.text()).replace(/<[^>]*>/g, ' ').replaceAll('&#39;', "'").replace(/\s+/g, ' '); };
    const look = async () => { const {body} = await call(s, owner, 'GET', '/api/trips'); return {en: await page('en'), es: await page('es'), app: JSON.stringify(body), weekend: toText(weekendDigest(body.trips, {point: new Map(), species: new Map()}, FRI))}; };
    const before = await look(); assert.match(before.en, SAYS); assert.match(before.es, SAYS); assert.match(before.app, SAYS); if (!limits.wind_limit) assert.match(before.weekend, /within your saved limits/);
    s.stop(); for (const what of [await look(), await (async () => { await s.tick(pacific(FRI, 12, 15)); return look(); })(), await (async () => { s.set(pacific(DAY, 15)); return look(); })()]) {
      for (const [where, words] of Object.entries(what)) assert.doesNotMatch(words.replace(/"feedback".*/, ''), /WITHIN|CLOSE to|within limits|within your saved|Within your|"result":"(?!above)|DENTRO|CERCA/, where); assert.match(what.en, /Any earlier call on this trip is withdrawn\. Treat this trip as unchecked/); assert.doesNotMatch(what.en, /No message about this trip went out/);
    }
    s.lift(); s.set(pacific(FRI, 12, 15)); s.sql.exec("DELETE FROM alert_events WHERE kind='retraction'"); if (owner === 'pat') s.sql.exec("DELETE FROM trip_message WHERE kind='withdrawn'"); assert.match((await look()).en, SAYS);
  });
});

test('the page of a trip that is over does not say that no message went out', async t => {
  const s = world(t, pacific(FRI, 12)); s.env.ASSETS = {fetch: async () => new Response('')}; s.boat('pat', AVILA); await s.tick(); s.stop(); s.set(pacific(DAY, 15));
  const r = await app.fetch(new Request(await tripPageLink(s.env, 'trip-pat'), {headers: {Cookie: '__Host-sc_terms=' + TRIP_TERMS.version}}), s.env), words = await r.text(); assert.equal(r.status, 200); assert.doesNotMatch(words, /No message about this trip went out/); assert.doesNotMatch(words, SAYS);
});

test('two at once: a restart by two admins, and a failure that another check wrote before the restart', async t => {
  await t.test('two admins read the same stop', async t => {
    const s = await told(t); await recordTests(s.env, 'boss', arrivedAt(s.now + 1), s.now + 2); let other = null;
    const env = {...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { const out = await s.env.DB.batch(list); other ??= await restart(s.env, 'first', 'stop-1', CAUSE, s.now + 3); return out; }}};
    assert.equal((await restart(env, 'second', 'stop-1', 'Another cause, written later.', s.now + 4)).ok, false); assert.equal(other.ok, true); assert.deepEqual([s.stops()[0].restarted_by, s.stops()[0].cause], ['first', CAUSE]);
  });
  await t.test('a check that is late does not stop us again for the same failure', async t => {
    const s = world(t, pacific(FRI, 12)); s.boat('pat'); await s.tick(); s.deafen(); s.bar = bars(pacific(FRI, 12, 5), 'Restricted', '20 ft'); await s.tick(pacific(FRI, 12, 15)); s.set(pacific(FRI, 12, 50)); let cut = false;
    const env = {...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { if (!cut && list.some(q => /safety_stop\(/.test(q.query))) { cut = true; await checkOwnerTrips(s.env, 'pat', s.now); assert.equal(s.stops().length, 1); s.lift(); } return s.env.DB.batch(list); }}};
    await checkOwnerTrips(env, 'pat', s.now); assert.equal(cut, true); assert.deepEqual([s.stops().length, await safetyStop(s.env)], [1, null]);
  });
});

test('taken back too: what a free alert said to him before he became a member', async t => {
  const s = world(t, pacific(FRI, 12), {}); s.boat('pat', AVILA, [8, 14], SUN); await s.tick(); assert.match(s.said('pat')[0].message, /within/i); s.people = {pat: {since: pacific(FRI, 12, 5)}}; s.set(pacific(FRI, 12, 15)); s.stop(); await s.tick(); assert.ok(s.kinds('pat').includes('withdrawn'));
});

test('the withdrawal says nothing of what is new at that check, so that stays news', async t => {
  const s = await told(t); s.alerts = {[ZONE]: [issued('Gale Warning', s.now, pacific(SUN, 6), pacific(SUN, 20))]}; await s.tick(); const rows = s.rows().slice(1); assert.deepEqual(rows.map(r => r.kind), ['withdrawn', 'warning']);
  assert.doesNotMatch(rows[0].found, /Gale/); assert.match(rows[1].found, /Gale/);
});

test('a trip that is not watched yet, or has no limits, says nothing of an earlier call', async t => {
  for (const [name, date, extra] of [['early', '2027-04-20', AVILA], ['kayak', DAY, {travel_mode: 'kayak', wind_limit: null, gust_limit: null, sea_limit: null, point: 'avila'}]]) await t.test(name, async t => {
    const s = world(t, pacific(FRI, 12)); s.env.ASSETS = {fetch: async () => new Response('')}; s.boat('zoe', extra, [8, 14], date); await s.tick(); s.stop();
    const r = await app.fetch(new Request(await tripPageLink(s.env, 'trip-zoe'), {headers: {Cookie: '__Host-sc_terms=' + TRIP_TERMS.version}}), s.env); assert.equal(r.status, 200); assert.doesNotMatch(await r.text(), /earlier call on this trip/);
  });
});

test('safetyStop never throws, and says "stopped" when it can\'t be read; then nobody is told of a stop, warnings go on, and nothing says "within"', async t => {
  const broken = {prepare() { throw Error('down'); }, batch: async () => { throw Error('down'); }};
  const s = world(t, pacific(FRI, 12)); for (const DB of [broken, undefined, {prepare: () => ({first: async () => { throw Error('down'); }})}]) assert.deepEqual([(await safetyStop({...s.env, DB})).kind, (await safetyStop({...s.env, DB})).id], ['stopped', null]);
  assert.equal(await safetyStop(s.env), null); s.boat('pat', AVILA); s.boat('zoe', {...AVILA, id: 'trip-zoe'}); await s.tick(); const n = s.said('zoe').length;
  s.sql.exec('ALTER TABLE safety_stop RENAME TO gone'); await s.tick(pacific(FRI, 12, 15)); assert.deepEqual([s.rows().length, s.said('zoe').length], [1, n], 'nothing is taken back on a guess');
  s.alerts = {[ZONE]: [issued('Gale Warning', s.now)]}; await s.tick(pacific(FRI, 12, 30)); assert.deepEqual(s.kinds('pat').slice(1), ['warning']); assert.equal(s.said('zoe').length, n + 1); s.alerts = {}; s.boat('amy', {...AVILA, id: 'trip-amy'}); await s.run(pacific(FRI, 19)); assert.deepEqual(s.says(pacific(FRI, 12, 15)), []);
});

test('the manual job obeys the stop too', async t => { const s = await told(t, {pat: {}}, s => { s.boat('pat', AVILA, [8, 14], SUN); s.boat('zoe', {...AVILA, id: 'trip-zoe'}, [8, 14], SUN); }); await checkTrips(s.env); assert.deepEqual(s.kinds('pat'), ['first', 'withdrawn']); assert.match(s.said('zoe').at(-1).message, /CALL WITHDRAWN/); });

// ---- for good ------------------------------------------------------------------------------------------------------------------

test('we stop judging for good: a reason and a second confirmation, the other message, warnings only from then on, and no way back', async t => {
  const s = world(t, pacific(FRI, 12), {pat: {plan: 'paying'}, sam: {}}); s.boat('pat', AVILA, [8, 14], SUN); s.boat('sam', {...AVILA, id: 'trip-sam'}, [8, 14], SUN); s.boat('zoe', {...AVILA, id: 'trip-zoe'}, [8, 14], SUN); await s.tick(); s.set(pacific(FRI, 13));
  for (const body of [{reason: CAUSE}, {reason: CAUSE, confirm: 'end'}, {reason: 'no', confirm: 'END'}, {confirm: 'END'}]) assert.equal((await admin(s, '/end', body)).status, 409); assert.equal(await safetyStop(s.env), null);
  assert.equal((await admin(s, '/end', {reason: 'A made-up reason for the end.', confirm: 'END'})).status, 200); assert.equal((await admin(s, '/end', {reason: CAUSE, confirm: 'END'})).status, 409); assert.equal(s.told.length, 1); assert.match(s.told[0].words, /A made-up reason for the end/);
  await s.run(pacific(FRI, 14)); assert.deepEqual([s.short('pat', pacific(FRI, 13)), s.kinds('sam')], [['Fri 13:00 ended push+email+text'], ['first', 'ended']]);
  const text = owner => s.sent.findLast(m => m.owner === owner && m.way === 'text').body; assert.match(text('pat'), /^SkipperCast: from today we no longer check limits\. Any earlier call on Sun Apr 4, off Avila, 8am-2pm is withdrawn\. Official warnings still come\. We've emailed you about your refund\. Read the NWS marine forecast\. skippercast/); assert.doesNotMatch(text('sam'), /refund/); assert.match(s.said('zoe').at(-1).message, /CALL WITHDRAWN/);
  s.set(s.now + 1000); await admin(s, '/tests', {arrived: arrivedAt(s.now)}); assert.match((await admin(s, '/restart', {id: (await safetyStop(s.env)).id, cause: CAUSE})).body.error, /for good/); assert.equal((await safetyStop(s.env)).kind, 'ended');
  s.alerts = {[ZONE]: [issued('Gale Warning', s.now, pacific(SUN, 6), pacific(SUN, 20))]}; await s.run(pacific(DAY, 19)); assert.deepEqual(s.kinds('pat').slice(2), ['warning', 'evening']); assert.match(text('pat'), /We aren't checking your limits/); assert.deepEqual(s.says(pacific(FRI, 13)), []);
});
test('after a stop, those who wait for "we can check again" are told as well, and that stop can\'t be started again either', async t => { const s = await told(t, {pat: {}}); await s.tick(); await admin(s, '/end', {reason: CAUSE, confirm: 'END'}); s.set(s.now + TICK); await admin(s, '/tests', {arrived: arrivedAt(s.now)}); assert.equal((await admin(s, '/restart', {id: 'stop-1', cause: CAUSE})).status, 409); await s.run(pacific(FRI, 15)); assert.deepEqual(s.kinds('pat'), ['first', 'withdrawn', 'ended']); });

// ---- what it costs, and what stays ------------------------------------------------------------------------------------------------

test('the database calls of one run, for a member with three trips', async t => {
  const s = world(t, pacific(FRI, 12), {pat: {}}); for (const id of ['a', 'b', 'c']) { s.sql.exec('DELETE FROM subscriptions'); s.boat('pat', {id}); } const cost = async now => { await s.tick(now); return s.runs.at(-1).queries; };
  const calls = {'first messages': await cost(), 'nothing new': await cost(pacific(FRI, 12, 15))}; s.set(pacific(FRI, 12, 20)); s.stop(); calls['taken back'] = await cost(pacific(FRI, 12, 30)); s.lift(); calls['again'] = await cost(pacific(FRI, 12, 45));
  await s.run(pacific(DAY, 5, 45)); calls['the launch hour'] = await cost(pacific(DAY, 6)); calls['on the water'] = await cost(pacific(DAY, 6, 15)); t.diagnostic(JSON.stringify(calls));
  assert.deepEqual(calls, {'first messages': 13, 'nothing new': 4, 'taken back': 10, again: 10, 'the launch hour': 10, 'on the water': 7});
});

test('no row of the three goes: not with the account, the trip or its age, and no code deletes one; none names its owner', async t => {
  const s = await told(t, {pat: {}}); s.sql.exec("INSERT INTO safety_check(id,trip_id,which,state,first_at,at,seen) VALUES('c','trip-pat','launch','failed',1,1,'')"); await call(s, 'pat', 'DELETE', '/api/trips', {id: 'trip-pat'}); await call(s, 'pat', 'DELETE', '/api/privacy', {confirm: true}); await prune(s.env, s.now + 400 * 24 * HOUR);
  assert.deepEqual([s.stops().length, s.checks().length], [1, 1]); for (const table of ['safety_stop', 'safety_check', 'safety_test']) assert.ok(!s.sql.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === 'owner'));
  for (const file of ['trip-safety', 'trips', 'trip-members', 'routes/admin', 'routes/account']) assert.doesNotMatch(readFileSync(new URL(`../server/${file}.ts`, import.meta.url), 'utf8'), /DELETE FROM safety_/);
});
