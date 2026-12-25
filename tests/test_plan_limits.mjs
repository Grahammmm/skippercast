// K-12: a Worker run has 50 database calls. What the paid plans do with much to do at once, and which key the billing module takes. Real Worker app, fake Stripe (tests/helpers/plan-world.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import {at, FOUNDING, MINUTE, planWorld, SALE} from './helpers/plan-world.mjs';

const {coverageOf} = await import('../server/coverage.ts');
const {billingOf, stopService, takesKey} = await import('../server/plans.ts');
const {plugs} = await import('../server/trip-plugs.ts');
const MON = '2027-03-01', THU = '2027-03-04';
const many = n => Array.from({length: n}, (_, i) => 'made-up-' + i);
const world = async (t, who) => { const s = await planWorld(t, at(MON, 10), {sale: {...SALE, seats: 40, tell_at: 40}}); for (const one of who) { s.person(one); s.phone(one); await s.member(one, THU); } return s; };
const covered = async (s, owner) => (await coverageOf(s.env, owner, s.now)).covered;
const states = s => s.sql.prepare('SELECT state,COUNT(*) AS n FROM billing_refund GROUP BY state').all().map(r => ({...r}));

test('twenty refunds fail at the bank in the same hour: no run asks the database too often, and Graham hears of each once', async t => {
  const who = many(20), s = await world(t, who); for (const one of who) await s.refund(one);
  await s.tick(at(MON, 10, 45)); assert.deepEqual(states(s), [{state: 'done', n: 20}]); assert.equal(s.back().length, 20);
  for (const refund of s.bank.all('refund')) refund.status = 'failed';
  s.told.length = 0; s.runs.length = 0; s.logs.length = 0; await s.tick(at(MON, 11));
  const most = Math.max(...s.runs.map(r => r.queries)); t.diagnostic(`${most} database calls at most, ${s.runs.length} runs`);
  assert.ok(most <= 50, String(most)); assert.ok(s.runs.length < 60, 'nobody goes round in circles'); assert.ok(!s.logs.some(l => /plan_\w+_failed/.test(l)), s.logs.filter(l => /plan_/.test(l)).join());
  assert.deepEqual(states(s), [{state: 'owed', n: 20}], 'all of them in this quarter hour, not one part in each hour');
  for (let i = 1; i <= 4; i++) await s.tick(at(MON, 11, 15 * i)); assert.equal(s.told.filter(w => /still owe the money/.test(w)).length, 20);
});

// By hand: the look at Stripe with nothing new takes 14 calls (server/billing/), however many refunds there are.
for (const n of [1, 20]) test(`an hour in which nothing changed, with ${n} refunds: two runs, one for the look and one for what is owed`, async t => {
  const who = many(n), s = await world(t, who); for (const one of who) await s.refund(one); for (let i = 0; i < 5; i++) await s.tick(at(MON, 10, 30 + 15 * i));
  s.asked.length = 0; const plans = []; s.runs.length = 0; const deliver = s.env.TRIP_QUEUE.sendBatch.bind(s.env.TRIP_QUEUE); s.env.TRIP_QUEUE.sendBatch = async list => { for (const m of list) if (m.body.plans) plans.push(m.body.again ?? 'cron'); return deliver(list); };
  await s.tick(at(MON, 12)); assert.ok(plans.length <= 2, plans.join()); assert.ok(s.asked.length && s.asked.every(call => /^GET \/v1\/(refunds|disputes)\?/.test(call)), 'the two lists, and nothing for each refund');
});

test('thirty refunds stay under way at the bank for days: each is looked at, and nobody goes round in circles', async t => {
  const who = many(30), s = await world(t, who); for (const one of who) await s.refund(one); await s.tick(at(MON, 10, 45));
  s.sql.exec("UPDATE billing_refund SET state='pending'"); for (const refund of s.bank.all('refund')) refund.status = 'pending';
  s.runs.length = 0; await s.tick(at(MON, 11)); assert.ok(s.runs.length < 40, `${s.runs.length} runs`); assert.ok(Math.max(...s.runs.map(r => r.queries)) <= 50);
  for (const refund of s.bank.all('refund')) refund.status = 'succeeded'; await s.tick(at(MON, 12)); await s.tick(at(MON, 13)); assert.deepEqual(states(s), [{state: 'done', n: 30}]);
});

test('twenty people whose cover has ended have trips ahead: the messages have their turn, and a quarter hour in which nothing happens takes few runs', async t => {
  const who = many(20), s = await world(t, who); for (const one of who) await s.refund(one); for (let i = 1; i <= 4; i++) await s.tick(at(MON, 10, 15 * i));
  s.sql.prepare("INSERT INTO plan_message(key,account,words,at) VALUES('made-up',NULL,'A made-up line for Graham.',?)").run(s.now); s.told.length = 0;
  for (let i = 1; i <= 2; i++) { s.runs.length = 0; await s.tick(at(MON, 11, 15 * i)); assert.ok(s.runs.length < 12, `${s.runs.length} runs`); }
  assert.deepEqual(s.told, ['A made-up line for Graham.']);
});

test('the cover of thirty people ends at the same midnight, with trips ahead: each hears it within a quarter hour, once', async t => {
  const who = many(30), s = await planWorld(t, at(MON, 10), {sale: {...SALE, seats: 40, tell_at: 40, full_refund_until: '2027-03-03', plans: [{...FOUNDING, until: '2027-03-02', ends: THU}]}}), n = sql => s.sql.prepare(sql).get().n, FRI = '2027-03-05';
  for (const one of who) { s.person(one); s.phone(one); await s.member(one, THU); } s.sql.exec("UPDATE trips SET date='2027-03-08'");
  await s.tick(at(THU, 23, 45)); assert.equal(n('SELECT COUNT(*) AS n FROM plan_lapse'), 0); s.runs.length = 0;
  await s.tick(at(FRI, 0)); await s.tick(at(FRI, 0, 15)); assert.equal(n('SELECT COUNT(*) AS n FROM plan_lapse'), 30); assert.ok(Math.max(...s.runs.map(r => r.queries)) <= 50);
  await s.tick(at(FRI, 0, 30)); assert.equal(n("SELECT COUNT(*) AS n FROM alert_events WHERE kind='ended'"), 30);
});

test('a hundred and twenty former members plan another trip on the free alerts: whose cover ends then hears it in the same quarter hour', async t => {
  const who = many(120), s = await planWorld(t, at(MON, 10), {sale: {...SALE, seats: 200, tell_at: 200}}); for (const one of [...who, 'new']) { s.person(one); s.phone(one); await s.member(one, THU); }
  // Their cover ended before they made these trips, so nothing is ever written for them, and they are looked at in each round.
  s.sql.exec("UPDATE plan_order SET ended_at=paid_at+1,ended_why='refund by hand' WHERE account<>'new'"); s.sql.exec("UPDATE trips SET created_at='2027-03-01T19:00:00.000Z',date='2027-03-20' WHERE owner<>'new'");
  for (let i = 1; i <= 8; i++) await s.tick(at(MON, 11, 15 * i)); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_lapse').get().n, 0);
  s.set(at(MON, 13, 5)); s.sql.prepare("UPDATE plan_order SET ended_at=?,ended_why='refund by hand' WHERE account='new'").run(s.now); s.runs.length = 0; await s.tick(at(MON, 13, 15));
  assert.deepEqual(s.sql.prepare("SELECT owner FROM alert_events WHERE kind='ended'").all().map(r => r.owner), ['new']); assert.ok(Math.max(...s.runs.map(r => r.queries)) <= 50); assert.ok(s.runs.length < 45, `${s.runs.length} runs`);
});

test('the timer sends a refund while news about others waits: what follows from that news is not done inside the same run', async t => {
  for (const how of ['by hand', 'dispute']) await t.test(how, async t => {
    const who = many(6), s = await world(t, who); await s.tick(at(MON, 10, 15)); const [owed, ...others] = who;
    for (const one of others) { if (how === 'dispute') s.bank.dispute(s.payment(one), 'needs_response'); else s.bank.refundByHand(s.payment(one), 7700); for (let i = 0; i < 3; i++) s.sql.prepare("INSERT INTO plan_message(key,account,words,at) VALUES(?,?,'A made-up line.',?)").run(`${one}-${i}`, one, s.now); }
    // Written down, and the request ended before the module had it.
    s.sql.prepare("UPDATE plan_order SET refund_all_at=?,ended_at=?,ended_why='refund' WHERE account=?").run(s.now, s.now, owed);
    s.runs.length = 0; await s.tick(at(MON, 11)); const most = Math.max(...s.runs.map(r => r.queries)); t.diagnostic(`${most} database calls at most, ${s.runs.length} runs`); assert.ok(most <= 40, String(most));
    for (const one of who) assert.equal((await covered(s, one)), null, one); assert.equal(s.back().length, how === 'dispute' ? 1 : 6);
  });
});

test('the page behind Stripe\'s is asked before Stripe\'s call has come, with much waiting for him: it stays below the limit and says that he is covered', async t => {
  for (const lines of [0, 6, 25]) await t.test(String(lines), async t => {
    const s = await world(t, []); plugs.email = s.sender; s.person('ann'); s.phone('ann'); s.address('ann'); const {url} = await s.pay('ann', await s.trip('ann', THU)); s.bank.finishPage(url);
    for (let i = 0; i < lines; i++) s.sql.prepare("INSERT INTO plan_message(key,account,words,at) VALUES(?,'ann','A made-up line.',?)").run('made-up-' + i, s.now);
    const free = s.stopAfter(50), r = await s.call('ann', 'GET', '/plan/done?order=' + s.order('ann').id); assert.equal(free(), false, '50 database calls are enough'); assert.equal(r.status, 200); assert.ok(s.order('ann').paid_at);
  });
});

test('without a queue: a chargeback whose event was lost is found, also behind thirty refunds that stay under way at the bank', async t => {
  const who = many(30), s = await world(t, [...who, 'zed']); for (const one of who) await s.refund(one); await s.tick(at(MON, 10, 15));
  s.sql.exec("UPDATE billing_refund SET state='pending'"); for (const refund of s.bank.all('refund')) refund.status = 'pending'; s.bank.dispute(s.payment('zed'), 'needs_response'); delete s.env.TRIP_QUEUE;
  const seen = () => s.sql.prepare('SELECT COUNT(*) AS n FROM billing_dispute').get().n; let hours = 0; s.runs.length = 0;
  for (; !seen() && hours < 12; hours++) for (const minute of [0, 15, 30, 45]) await s.tick(at(MON, 11 + hours, minute)); t.diagnostic(`found after ${hours} hours`); assert.equal(seen(), 1); assert.equal(await covered(s, 'zed'), null);
});

test('Stripe says that somebody paid while twelve refunds wait: that call has enough of the database, he is covered, and each refund goes out once', async t => {
  const who = many(12), s = await world(t, who); s.bank.next(...who.map(() => 'lost, no answer')); for (const one of who) await s.refund(one); assert.equal(s.back().length, 0);
  s.person('new'); const {url} = await s.pay('new', await s.trip('new', THU)); assert.ok(url); const paid = s.bank.finishPage(url);
  // As if the runs that made them had ended before they were sent.
  s.sql.exec("UPDATE billing_refund SET state='waiting'"); assert.deepEqual(states(s), [{state: 'waiting', n: 12}]);
  s.set(s.now + MINUTE); const free = s.stopAfter(50), r = await s.hook(paid); assert.equal(free(), false, '50 database calls are enough'); assert.equal(r.status, 200, r.text);
  s.runs.length = 0; for (let i = 1; i <= 4; i++) await s.tick(at(MON, 10, 15 * i)); assert.ok(Math.max(...s.runs.map(r => r.queries)) <= 50);
  assert.ok(s.order('new').paid_at); assert.match(s.notes('new')[0].words, /You're covered/); assert.deepEqual(states(s), [{state: 'done', n: 12}]); assert.equal(s.back().length, 12);
});

test('we end the service for thirty people: every run stays below the limit, each has his money back once, and hears it once', async t => {
  const who = many(30), s = await world(t, who); s.set(at(MON, 11)); s.runs.length = 0;
  const free = s.stopAfter(50); await stopService(s.env, {lastDay: null, caseName: 'alerts missed', reason: 'made up', by: 'admin'}, s.now); assert.equal(free(), false, '50 database calls are enough');
  for (let i = 1; i <= 4; i++) await s.tick(at(MON, 11, 15 * i)); const most = Math.max(...s.runs.map(r => r.queries)); t.diagnostic(`${most} database calls at most, ${s.runs.length} runs`); assert.ok(most <= 50);
  assert.deepEqual(states(s), [{state: 'done', n: 30}]); assert.equal(s.back().length, 30); for (const one of who) assert.equal(s.notes(one).filter(m => m.stage === 'service ended').length, 1, one);
});

test('a payment comes in while others wait for the same call: no letter is left halfway, and his receipt arrives once', async t => {
  // Each refund that waits takes calls first, so his letters begin at another place each time. A letter that is begun and can't be ended would never be sent again.
  for (let n = 0; n <= 5; n++) for (const more of [0, 1, 2]) await t.test(`${n} refunds and ${more} messages of his`, async t => {
    const who = many(n), s = await world(t, who); plugs.email = s.sender; s.bank.next(...who.map(() => 'lost, no answer')); for (const one of who) await s.refund(one);
    s.person('new'); s.address('new'); const {url} = await s.pay('new', await s.trip('new', THU)); assert.ok(url); const paid = s.bank.finishPage(url); s.sql.exec("UPDATE billing_refund SET state='waiting'");
    for (let i = 0; i < more; i++) s.sql.prepare("INSERT INTO plan_message(key,account,words,at) VALUES(?,'new','A made-up line.',?)").run('made-up-' + i, s.now);
    s.set(s.now + MINUTE); s.mail.length = 0; const free = s.stopAfter(50); assert.equal((await s.hook(paid)).status, 200); assert.equal(free(), false, '50 database calls are enough');
    assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM plan_message WHERE mail='open'").get().n, 0, 'no letter is left halfway');
    for (let i = 1; i <= 4; i++) await s.tick(at(MON, 10, 15 * i)); assert.equal(s.mail.filter(m => /You're covered/.test(m.body)).length, 1); assert.equal(s.mail.filter(m => /A made-up line/.test(m.body)).length, more);
  });
});

test('real money only where the setting says so, and then no key of test mode', async t => {
  // Made up here, letter by letter; none of them is a key.
  const like = (...parts) => [...parts, 'x'.repeat(16)].join('_'), s = await planWorld(t, at(MON, 10)), takes = (key, live) => { s.env.STRIPE_SECRET_KEY = key; if (live === undefined) delete s.env.STRIPE_LIVE; else s.env.STRIPE_LIVE = live; return takesKey(billingOf(s.env)); };
  s.asked.length = 0;
  for (const kind of ['sk', 'rk']) {
    assert.equal(await takes(like(kind, 'live'), 'true'), true); assert.equal(await takes(like(kind, 'test'), 'true'), false);
    for (const not of [undefined, '', 'false', 'TRUE', '1']) { assert.equal(await takes(like(kind, 'live'), not), false, String(not)); assert.equal(await takes(like(kind, 'test'), not), true, String(not)); }
  }
  assert.deepEqual(s.asked, [], 'asking the module sends nothing');
});
