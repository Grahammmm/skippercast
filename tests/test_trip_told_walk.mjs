// What a member was told last (trips.last_assessment) and whether the day-before message is out (trips.final_delivered_at), in every order of events: two
// messages and a free alert, sent, answered, reported on by the provider, the trip changed, the membership ended and back. The real checks, the real receipts
// and the real edit of a trip run on a memory database (tests/helpers/trip-clock.mjs); people, forecast, warnings and senders are made up.
//
// A check is stopped right before it writes its answers, and what it would have written is kept: carried out later it is a check that was slow, and never, one
// that stopped. So the walk can go back to any point and on from there another way. Two orders that lead to the same rows go on as one.
// The end of a membership and its return change no row, so each goes with the first event that it matters to.
import assert from 'node:assert/strict';
import test from 'node:test';
import {clock, HOUR, MINUTE, notice} from './helpers/trip-clock.mjs';

const {app} = await import('../server/app.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');
const {plugs} = await import('../server/trip-plugs.ts');
const {tripReceipt} = await import('../server/trip-members.ts');
const {checkOwnerTrips} = await import('../server/trips.ts');
const {useBucket} = await import('../server/feeds.ts');

const at = (date, hour, minute = 0) => Date.parse(`${date}T00:00:00-07:00`) + hour * HOUR + minute * MINUTE;
const THU = '2027-04-01', FRI = '2027-04-02', DAY = '2027-04-03', ZONE = 'PZZ645', EVENING = at(FRI, 18), TABLES = ['trips', 'trip_message', 'alert_events', 'delivery_receipts', 'trip_remedy', 'job_state', 'request_limits', 'safety_stop', 'safety_check'], KEPT = 5;
/** What each of them warns of, and nothing else does. */
const WARNS = ['Small Craft Advisory', 'Gale Warning'], FREE = 'Storm Warning', OTHER = 'Hurricane Force Wind Warning', STEP = 61000, BACK = ', taken back';
const warning = event => [notice(event, ZONE, at(DAY, 5), at(DAY, 20))];

/**
 * The rule in words.
 *
 * What came of a message: the first word on it stands, ours or the provider's. "Open" is no last word: a receipt can still make it accepted or failed. An
 * accepted one can still fail, and one that failed stays so. It arrived when it is accepted, or when a sender was called and we wrote down that it could not say.
 *
 * What he was told last: the newest message or free alert that arrived. A message counts only for the trip as it was when it was sent.
 *   it is a message      what that message said
 *   it takes a call back (K-20) what the message before it said, without its "within" or "close"
 *   it is a free alert   what that said. If a newer message was written over it and turns out not to count, its words are gone: then nothing, so he is told everything again
 *   there is none        nothing
 *
 * The day-before message is out when a message that was sent after 6 pm the evening before has arrived, also when he has changed the trip since: he did that
 * after 6 pm, and then no day-before message can be missed. Or when a free alert was that message. One that takes a call back is none.
 */
function rule({messages, free, version}) {
  const arrived = messages.filter(m => m.state === 'accepted' || m.state === 'open'), last = arrived.filter(m => m.version === version).at(-1);
  if (last && (!free || last.n > free.n)) return {words: last.warns, out: arrived.some(m => m.evening) || Boolean(free?.dayBefore), over: Boolean(free)};
  return {words: free && !free.over ? free.words : null, out: arrived.some(m => m.evening) || Boolean(free?.dayBefore), over: Boolean(free?.over)};
}

/** One start: when, whether he has a phone (the free alerts go to it, else they are in the app), whether he changes the trip, and whether the second message goes while the safety stop stands: no warning is out, and it takes the first one back. */
async function walk(t, {start, phone, changes, stops = false}) {
  const s = clock(t, at(THU, 12)), before = {...plugs}; t.after(() => Object.assign(plugs, before));
  s.trip('pat', DAY, 6, 13, {travel_mode: 'boat', boat_length_ft: 18, launch_point: 'morro-bay-public-launch', page_id: 'A'.repeat(16), ...stops ? {point: 'avila', launch_point: 'port-san-luis-launch'} : {}});
  // Without a forecast every trip "could not be checked". Only the start with something to take back needs one.
  if (stops) useBucket(s.env); if (!phone) s.sql.exec('DELETE FROM subscriptions');
  let member = null, answer = null;
  Object.assign(plugs, {memberOf: async () => member, text: null, email: {send: async () => answer}, promises: {'renewal 30 days later': '', 'free trip given again': ''}, waitMs: 20});
  s.env.IDENTITY_PROVIDER = 'skippercast'; const cookie = '__Host-sc_session=' + 'p'.repeat(43), digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('p'.repeat(43)))).toString('hex');
  // Changing a trip asks for the terms (tests/test_email_sign_in.mjs).
  s.sql.prepare("INSERT INTO terms_acceptance(id,account,version,words,language,accepted_at) VALUES('tick','pat',?,'made up','en',?)").run(TRIP_TERMS.version, new Date(s.now).toISOString());
  s.sql.prepare("INSERT INTO users(id,created_at,display_name) VALUES('pat',?,'Made Up')").run(new Date(s.now).toISOString()); s.sql.prepare("INSERT INTO sessions(id,user_id,created_at,expires_at) VALUES(?,'pat',?,?)").run(digest, new Date(s.now).toISOString(), Math.floor(s.now / 1000) + 30 * 86400);

  // The rows as they stand, to come back to.
  const columns = Object.fromEntries(TABLES.map(name => [name, s.sql.prepare(`PRAGMA table_info(${name})`).all().map(c => c.name)]));
  const reads = TABLES.map(name => s.sql.prepare(`SELECT rowid AS _row,* FROM ${name} ORDER BY rowid`)), wipes = TABLES.map(name => s.sql.prepare('DELETE FROM ' + name));
  const writes = TABLES.map(name => s.sql.prepare(`INSERT INTO ${name}(rowid,${columns[name].map(c => `"${c}"`)}) VALUES(?,${columns[name].map(() => '?')})`));
  const rows = () => reads.map(q => q.all().map(r => Object.values(r)));
  const restore = (stored, now) => { s.sql.exec('BEGIN'); for (const [i, list] of stored.entries()) { wipes[i].run(); for (const r of list) writes[i].run(...r); } s.sql.exec('COMMIT'); s.queued.length = 0; s.set(now); };
  /** Two states with the same rows go on alike, whatever the moments and the ids in them are, and which kind of message it was that brought the warning. */
  const NAMES = ['key', 'try', 'kind'].map(name => columns.trip_message.indexOf(name) + 1), shape = stored => {
    const ids = new Map(), text = JSON.stringify(stored.map((list, i) => i === 1 ? list.map(r => r.filter((_, at) => !NAMES.includes(at))) : list)).replace(/[0-9a-f]{64}/g, id => { if (!ids.has(id)) ids.set(id, '#' + ids.size); return ids.get(id); }), times = /\d{4}-\d\d-\d\dT[\d:.]+Z|\b1[78]\d{11}\b/g, ms = x => /^\d+$/.test(x) ? Number(x) : Date.parse(x);
    const order = new Map([...new Set((text.match(times) ?? []).map(ms))].sort((a, b) => a - b).map((x, i) => [x, '@' + i])); return text.replace(times, x => order.get(ms(x)));
  };
  /** A check that stops where it would write its answers: those are given back. */
  const cut = async () => { let kept = null; const env = {...s.env, DB: {prepare: q => s.env.DB.prepare(q), batch: async list => { if (list.some(q => /^UPDATE trip_message SET push=CASE/.test(q.query))) { kept = list; throw Error('stopped'); } return s.env.DB.batch(list); }}}; await assert.rejects(checkOwnerTrips(env, 'pat', s.now), /stopped/); assert.ok(kept); return kept; };

  const wrong = new Map(), asked = new Set(), all = {steps: 0, checks: 0, longest: 0};
  const report = (what, path) => { const w = wrong.get(what) ?? {times: 0, path}; w.times++; if (path.length < w.path.length) w.path = path; wrong.set(what, w); };
  const fields = () => { const {last_assessment: words, final_delivered_at: out} = s.sql.prepare('SELECT last_assessment,final_delivered_at FROM trips').get(), a = JSON.parse(words ?? 'null'); return {words: a && ((a.warnings ?? []).join() || 'no warning') + (a.call.blocks.includes('stopped') ? BACK : ''), out: out !== null}; };
  const stands = () => Boolean(s.sql.prepare('SELECT 1 AS x FROM safety_stop').get());

  const STEPS = {
    // After a free alert he is a member again, from now on.
    send: {may: x => x.messages.length < 2, async go(x) {
      const i = x.messages.length, warns = stops ? 'no warning' + (i ? BACK : '') : WARNS[i], answers = {}; s.alerts = stops ? {} : {[ZONE]: warning(warns)};
      if (stops && i) s.sql.prepare("INSERT INTO safety_stop(id,kind,open,at,seen,told) VALUES('stop','stopped','stopped',?,'',1)").run(s.now);
      const stored = rows(); member = {channels: ['email'], anyHour: true, plan: 'exempt', since: x.free ? s.now : 0};
      for (const status of ['accepted', 'open', 'failed']) { restore(stored, s.now); answer = {status, id: 'mail-made-up-' + i}; answers[status] = await cut(); }
      const id = s.sql.prepare('SELECT id FROM trip_message WHERE at=? ORDER BY rowid LIMIT 1').get(s.now).id; // the one that is cut off, if two are due
      x.messages.push({n: x.n, id, warns, version: x.version, evening: s.now >= EVENING, state: null, answers});
    }},
    ...Object.fromEntries([0, 1].flatMap(i => [
      ...['accepted', 'open', 'failed'].map(status => [`answer ${i + 1} ${status}`, {may: x => Boolean(x.messages[i]?.answers), async go(x) { const m = x.messages[i]; await s.env.DB.batch(m.answers[status]); m.answers = null; m.state ??= status; }}]),
      ...['accepted', 'failed'].map(status => [`receipt ${i + 1} ${status}`, {may: x => Boolean(x.messages[i]), async go(x) { const m = x.messages[i]; assert.equal(await tripReceipt(s.env, {channel: 'email', id: 'mail-made-up-' + i, ref: m.id}, status, s.now), 'settled'); m.state = m.state === 'failed' ? 'failed' : status; }}]),
    ])),
    // His membership has ended, and the free check comes.
    free: {may: x => !x.free, async go(x) {
      member = null; s.alerts = {[ZONE]: warning(FREE)}; await checkOwnerTrips(s.env, 'pat', s.now); const [event] = s.said('pat'); assert.equal(event.status, phone ? 'delivered' : 'in-app');
      // Without a phone the trip itself doesn't say that it is out: the event does (server/trips.ts).
      x.free = {n: x.n, words: FREE + (stands() ? BACK : ''), dayBefore: phone && s.now >= EVENING && !rule(x).out, over: false}; if ((event.kind === 'final') !== (s.now >= EVENING && !rule({...x, free: null}).out)) report(event.kind === 'final' ? 'the day-before message goes again as a free alert' : 'a free alert leaves out the day-before message', x.path);
    }},
    change: {may: x => changes && x.version === 0 && x.messages.length > 0, async go(x) {
      const r = await app.fetch(new Request('https://skippercast.com/api/trips', {method: 'PATCH', headers: {Cookie: cookie, Origin: 'https://skippercast.com', 'Content-Type': 'application/json'}, body: JSON.stringify({id: 'trip-pat', plan: {window: {depart: '05:30', return_by: '14:00'}}})}), s.env);
      assert.equal(r.status, 200); x.version++;
    }},
  };

  /** He is no member (any more), and a free check comes: what he has not been told last is sent, and "missed" is said when it is true, not else. */
  async function free(x, stored, expected) {
    const names = [...stops ? [] : x.messages.map(m => m.warns), ...x.free ? [FREE] : []].filter(name => name !== expected.words?.replace(BACK, '')), inApp = x.free && s.said('pat').some(e => e.kind === 'final'); member = null;
    // On the day, and every other time the evening before too; one of the warnings, by turns.
    const turn = asked.size, name = names[(turn >> 1) % names.length] ?? OTHER;
    for (const when of [at(DAY, 0, 30), ...turn % 2 ? [Math.max(x.now, EVENING) + STEP] : []]) {
      restore(stored, when); s.alerts = {[ZONE]: warning(name)}; const n = s.said('pat').length; await checkOwnerTrips(s.env, 'pat', when); all.checks++;
      const news = s.said('pat').slice(n), day = when >= at(DAY, 0);
      if (!news.some(e => e.message.includes(name) && ['delivered', 'in-app'].includes(e.status))) report(`a warning that he has not got is not sent, ${day ? 'on the day' : 'the evening before'}`, x.path);
      if (day && news.some(e => e.kind === 'missed-final') !== !(expected.out || inApp)) report(expected.out || inApp ? 'a day-before message that arrived is called missed' : 'a day-before message that did not arrive is not called missed', x.path);
    }
  }

  const first = {id: 0, messages: [], free: null, version: 0, n: 0, now: start, path: [], stored: rows()};
  const states = [first], known = new Map(), ways = [];
  for (const x of states) for (const [name, step] of Object.entries(STEPS)) {
    if (!step.may(x)) continue;
    const y = {...x, messages: x.messages.map(m => ({...m})), free: x.free && {...x.free}, n: x.n + 1, now: name === 'send' && x.messages.length === 1 && !stops ? Math.max(x.now, EVENING) + STEP : x.now + STEP, path: [...x.path, name]};
    restore(x.stored, y.now); await step.go(y); all.steps++; y.stored = rows();
    const expected = rule(y), got = fields(); if (y.free) y.free.over ||= expected.over;
    if (got.words !== expected.words) report(got.words === null ? 'told last: empty, though he was told' : expected.words === null ? 'told last: words that he was not told, or of the trip as it was' : 'told last: the words of another message', y.path);
    if (got.out !== expected.out) report(got.out ? 'day before: out, though it did not arrive' : 'day before: not out, though it arrived', y.path);
    const facts = shape(y.stored.slice(0, KEPT)), key = facts + JSON.stringify([y.messages.map(m => [m.state, m.version, m.evening, Boolean(m.answers)]), y.free && [y.free.over, y.free.dayBefore, y.messages.map(m => m.n > y.free.n)], y.version]);
    let same = known.get(key); if (!same) { known.set(key, same = y); y.id = states.length; states.push(y); }
    (ways[x.id] ??= []).push([name, same.id]);
    const question = facts + JSON.stringify([expected, y.messages.length, Boolean(y.free)]); if (!asked.has(question)) { asked.add(question); await free(y, y.stored, expected); }
  }
  // How many orders that is, with at most two receipts for each message. All else happens once at most.
  let level = new Map([['0,0,0', 1n]]), orders = 0n;
  for (; level.size; all.longest++) {
    const next = new Map();
    for (const [key, count] of level) { const [id, ...had] = key.split(',').map(Number); for (const [name, to] of ways[id] ?? []) { const i = /^receipt (.)/.exec(name)?.[1] - 1, now = had.map((n, j) => n + (i === j)); if (Math.max(...now) > 2) continue; const k = [to, ...now].join(); next.set(k, (next.get(k) ?? 0n) + count); orders += count; } }
    level = next;
  }
  s.sql.exec('DELETE FROM trips'); t.mock.timers.reset(); t.mock.restoreAll();
  return {...all, longest: all.longest - 1, states: states.length, orders, wrong};
}

for (const [name, how] of Object.entries({
  'both messages in the evening before': {start: at(FRI, 18, 1), phone: true, changes: true},
  'the first one in the afternoon, the second one in the evening': {start: at(FRI, 17, 31), phone: true, changes: false},
  'the second one takes the first one back': {start: at(FRI, 13, 1), phone: true, changes: true, stops: true},
  'without a phone, so the free alert is in the app': {start: at(FRI, 18, 1), phone: false, changes: false},
})) test('what he was told last and whether the day-before message is out, after every step of every order: ' + name, async t => {
  const began = performance.now(), {wrong, ...all} = await walk(t, how);
  t.diagnostic(`${all.orders} orders of up to ${all.longest} events, by ${all.states} states, ${all.steps} steps and ${all.checks} free checks, in ${((performance.now() - began) / 1000).toFixed(1)} s`);
  for (const [what, {times, path}] of wrong) t.diagnostic(`WRONG ${times} times: ${what}. First: ${path.join(' > ')}`);
  assert.deepEqual([...wrong.keys()], []); assert.ok(all.orders > 1000n);
});
