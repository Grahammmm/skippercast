// The safety stop in every order: it opens before, between and after what one check does (it read its trip, made its message, claimed the send, handed it over, got
// its answer), for members with one, two and three ways, one whose way has no sender, and free accounts with and without a phone; for a first message, the
// day-before one, one that is tried again and a text that waited for 5 am. Each way takes the message, refuses it or never says; the Worker stops halfway or not; a
// warning is there, comes later or doesn't; an admin starts again or not. The real checks run on a memory database, with made-up people and senders.
//
// After every step
//   1  nobody has got a "within" or "close" that was claimed while the stop stood
//   2  nobody has got the withdrawal twice by a way that had accepted it
// and an hour later, with every way working again
//   3  whoever was told "within" or "close" last has the withdrawal on each of his ways; other news since then took its place
//   4  whoever has a warning on his trip was told of it. A free account whose day-before message failed gets both with the report at midnight
//   5  after a restart nobody is left with the withdrawal
// Two orders that lead to the same rows and the same messages go on as one.
import assert from 'node:assert/strict';
import test from 'node:test';
import {MINUTE, TICK} from './helpers/trip-clock.mjs';
import {pacific, FRI, DAY, SUN, ZONE, AVILA, SAYS, issued, world} from './helpers/trip-world.mjs';

const {plugs} = await import('../server/trip-plugs.ts');
const {checkOwnerTrips} = await import('../server/trips.ts');

const TABLES = ['trips', 'subscriptions', 'trip_message', 'alert_events', 'delivery_receipts', 'trip_remedy', 'job_state', 'safety_stop', 'safety_check'];
const YES = 'accepted', NO = 'failed', OPEN = 'open', THREE = [YES, NO, OPEN];
const one = THREE.map(a => [a]), two = [[YES, YES], [NO, YES], [YES, NO], [NO, NO], [OPEN, OPEN], [NO, OPEN]], three = THREE.flatMap((a, i) => THREE.map((b, j) => [a, b, THREE[(i + j) % 3]]));
/** `ways`: what a member has switched on, or how a free account is reached. `answers`: what each of them says at the check that is walked. */
const PEOPLE = {
  'one way: push': {ways: ['push'], answers: one}, 'one way: email': {ways: ['email'], answers: one}, 'one way: text': {ways: ['text'], answers: one},
  'two ways: push and email': {ways: ['push', 'email'], answers: two}, 'two ways: email and text': {ways: ['email', 'text'], answers: two}, 'three ways': {ways: ['push', 'email', 'text'], answers: three},
  'a way without a sender': {ways: ['push'], free: true, member: ['email'], answers: one}, 'a free account': {ways: ['push'], free: true, answers: one}, 'a free account without a phone': {ways: ['app'], free: true, answers: [[YES]]},
};
/** Until when all is well, how long nothing arrives after that, and the check that is walked. */
const MESSAGES = {
  'the first message': {at: pacific(FRI, 12)}, 'the day-before message': {from: pacific(FRI, 12), at: pacific(DAY, 18)},
  'the first message, again': {deaf: pacific(FRI, 12), at: pacific(FRI, 12, 30)}, 'the day-before message, again': {from: pacific(FRI, 12), deaf: pacific(DAY, 18), at: pacific(DAY, 18, 30)},
  'a text that waited for 5 am': {from: pacific(FRI, 21, 30), at: pacific(DAY, 5), text: true},
};
const POINTS = ['before', 'read', 'made', 'claimed', 'handed over', 'answered'], CUTS = [null, 'claimed', 'handed over'];
const READ = /^SELECT \*.* FROM trips /, CLAIM = /^INSERT OR IGNORE INTO (trip_message|delivery_receipts)/, ANSWER = /^UPDATE (trip_message SET push=CASE|delivery_receipts SET status)/, APP = /^UPDATE alert_events SET status=\?/;

async function walk(t, {ways, answers, free = false, member = null}, {from = null, deaf = null, at, text = false}, count) {
  const s = world(t, from ?? deaf ?? at, {}); let got = [], open = false, claimed = false, says = {}, act = async () => {};
  if (!free || member) s.people.pat = {channels: member ?? ways, anyHour: !text};
  s.boat('pat', {...AVILA, page_id: 'A'.repeat(16)}, [8, 14], SUN); if (ways[0] === 'app') s.sql.exec('DELETE FROM subscriptions');
  const hear = (way, status, words) => { if (status !== NO) got.push({way, status, words: `${SAYS.test(words) ? 'PROMISE ' : ''}${/Gale/.test(words) ? 'WARNING ' : ''}${/CALL WITHDRAWN/.test(words) ? 'BACK' : ''}`, late: SAYS.test(words) && claimed}); };
  const sender = way => ({send: async (env, m) => { const status = says[way] ?? YES; hear(way, status, m.body); return {status, id: `${way}-made-up-${s.now}`}; }});
  Object.assign(plugs, {text: sender('text'), email: member ? null : sender('email'), tellGraham: null});
  const push = s.pushes.push; s.pushes.push = function (p) { const n = push.call(this, p); if (p.said) hear('push', says.push ?? YES, p.said); return n; };
  const status = () => { s.pushStatus = {[YES]: 201, [NO]: 503, [OPEN]: 0}[says.push ?? YES]; };
  // What an account without a phone is shown, it was told.
  const shown = new Set(), app = () => { if (ways[0] === 'app') for (const e of s.sql.prepare("SELECT id,message FROM alert_events WHERE status='in-app' ORDER BY rowid").all()) if (!shown.has(e.id + e.message)) { shown.add(e.id + e.message); hear('app', YES, e.message); } };
  const run = async (query, go) => {
    if (CLAIM.test(query)) { await act('made'); const out = await go(); claimed = open; await act('claimed'); return out; }
    if (APP.test(query) && ways[0] === 'app') { await act('made'); claimed = open; const out = await go(); app(); await act('claimed'); return out; }
    if (ANSWER.test(query)) await act('handed over');
    const out = await go(); if (READ.test(query)) await act('read'); return out;
  };
  const env = {...s.env, DB: {prepare: q => { const p = s.env.DB.prepare(q); for (const way of ['run', 'first', 'all']) { const go = p[way].bind(p); p[way] = () => run(q, go); } return p; },
    batch: list => run(list.find(q => CLAIM.test(q.query) || APP.test(q.query) || ANSWER.test(q.query) || READ.test(q.query))?.query ?? '', () => s.env.DB.batch(list))}};
  const check = async now => { s.set(now); status(); await checkOwnerTrips(env, 'pat', now); };

  for (let now = from ?? at; now < (deaf ?? at); now += TICK) await check(now);
  if (deaf) { says = Object.fromEntries(ways.map(w => [w, NO])); for (let now = deaf; now < at; now += TICK) await check(now); }
  // The rows as they stand, to come back to.
  const reads = TABLES.map(name => s.sql.prepare(`SELECT rowid AS _row,* FROM ${name} ORDER BY rowid`)), wipes = TABLES.map(name => s.sql.prepare('DELETE FROM ' + name));
  const writes = TABLES.map(name => { const cols = s.sql.prepare(`PRAGMA table_info(${name})`).all().map(c => `"${c.name}"`); return s.sql.prepare(`INSERT INTO ${name}(rowid,${cols}) VALUES(?,${cols.map(() => '?')})`); });
  const rows = () => reads.map(q => q.all().map(r => Object.values(r)));
  const restore = stored => { s.sql.exec('BEGIN'); for (const [i, list] of stored.entries()) { wipes[i].run(); for (const r of list) writes[i].run(...r); } s.sql.exec('COMMIT'); s.queued.length = 0; s.later.length = 0; s.logs.length = 0; };
  const start = rows(), before = got, seen = new Set(shown), wrong = new Map(), done = new Map();
  const report = (what, path) => { const w = wrong.get(what) ?? {times: 0, path}; w.times++; wrong.set(what, w); };
  const stop = () => { open = true; s.stop(); }, last = () => got.at(-1) ?? {words: ''};
  const steps = path => {
    if (got.some(m => m.late)) report('1. a promise that was claimed while the stop stood', path);
    for (const way of ways) if (got.filter(m => m.way === way && m.status === YES && m.words === 'BACK').length > 1) report('2. the withdrawal twice by a way that had it', path);
  };

  const judge = async (way, warning, restart) => {
    const untold = () => warning && !got.some(m => m.status === YES && m.words.includes('WARNING')), kept = () => {
      if (restart) return false;
      const since = got.slice(got.findLastIndex(m => m.words.startsWith('PROMISE')) + 1); if (free || since.length === got.length) return last().words.startsWith('PROMISE');
      return (!since.length || since[0].words === 'BACK') && !ways.every(w => since.some(m => m.way === w && m.status === YES && m.words === 'BACK'));
    };
    if (free && (untold() || kept()) && at > pacific(DAY, 12)) { await check(pacific(SUN, 0)); count.checks++; steps(way); }
    if (kept()) report('3. a promise that is not taken back by each of his ways', way);
    if (untold()) report('4. a warning that he was not told of', way);
    if (restart && last().words === 'BACK') report('5. left with the withdrawal after the restart', way);
  };
  for (const answer of answers) for (const point of POINTS) for (const cut of CUTS) for (const warned of [false, true]) {
    restore(start); got = [...before]; shown.clear(); for (const id of seen) shown.add(id); open = claimed = false; says = Object.fromEntries(ways.map((w, i) => [w, answer[i]])); s.alerts = warned ? {[ZONE]: [issued('Gale Warning', at)]} : {};
    const path = [answer.join('+'), 'stop: ' + point, 'Worker: ' + (cut ?? 'goes on')]; let stopped = false;
    if (point === 'before') stop();
    act = async where => { if (where === point && !open) stop(); if (where === cut && !stopped) { stopped = true; throw Error('the Worker stopped'); } };
    await check(at).catch(error => { if (!stopped) throw error; }); act = async () => {}; count.checks++;
    // What a stopped Worker had handed over nobody knows.
    if (cut === 'handed over' && stopped) for (const m of got.slice(before.length)) m.status = OPEN;
    if (!open) stop();
    steps(path);
    // The hour after it. What two orders have in common is walked once: first nothing new, then a warning later or none, then a restart or none.
    const key = JSON.stringify([warned, rows(), got]); if (done.has(key)) { count.cases += done.get(key); continue; }
    const from = count.cases;
    const go = async (i, warning, restart) => {
      if (i > 5) { count.cases++; await judge([...path, warned ? 'a warning at once' : warning ? 'a warning later' : 'no warning', restart ? 'a restart' : 'no restart'], warned || warning, restart); return; }
      const stored = rows(), had = got, told = new Set(shown), alerts = s.alerts, turns = i === 2 && !warned ? [[false, restart], [true, restart]] : i === 3 && !warned ? [[warning, false], [warning, true]] : [[warning, restart]];
      for (const [w, r] of turns) {
        restore(stored); got = [...had]; shown.clear(); for (const id of told) shown.add(id); s.alerts = w && !warning ? {[ZONE]: [issued('Gale Warning', at + i * TICK)]} : alerts; open = !restart; claimed = false; says = {};
        if (r && !restart) { s.lift(); open = false; }
        await check(at + i * TICK); count.checks++; steps(path); await go(i + 1, w, r);
      }
    };
    await go(1, false, false); done.set(key, count.cases - from);
  }
  return wrong;
}

test('the safety stop in every order of one check', async t => {
  const began = performance.now(), count = {cases: 0, checks: 0}, all = [];
  for (const [who, person] of Object.entries(PEOPLE)) for (const [what, message] of Object.entries(MESSAGES)) {
    if (message.text && !person.ways.includes('text') || message.deaf && person.ways[0] === 'app') continue;
    await t.test(`${who}, ${what}`, async t => {
      const wrong = await walk(t, person, message, count);
      for (const [name, {times, path}] of wrong) { all.push(name); t.diagnostic(`WRONG ${times} times: ${name}. First: ${path.join(' > ')}`); }
      assert.deepEqual([...wrong.keys()], []);
    });
  }
  t.diagnostic(`${count.cases} orders, ${count.checks} checks, in ${((performance.now() - began) / 1000).toFixed(1)} s`);
  assert.ok(count.cases > 5000); assert.deepEqual(all, []);
});
