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
  const most = Math.max(...s.runs.map(r => r.queries));
  t.diagnostic(`${most} database calls at most across ${s.runs.length} runs without a queue`);
  assert.ok(most <= 50, String(most));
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

test('somebody buys while twenty-five refunds of others wait: his request does only his own, and the timer sends each once', async t => {
  const who = many(25), s = await world(t, who); s.bank.next(...who.map(() => 'lost, no answer')); for (const one of who) await s.refund(one); s.sql.exec("UPDATE billing_refund SET state='waiting'");
  s.person('new'); const trip = await s.trip('new', THU); s.asked.length = 0; 
  // Each request has its own 50.
  let free = s.stopAfter(50); const page = await s.join('new', trip), seen = /name="seen" value="([0-9a-f]+)"/.exec(page.text)[1]; assert.equal(free(), false, 'the page before the payment');
  free = s.stopAfter(50); const r = await s.call('new', 'POST', '/plan/pay?lang=en', new URLSearchParams({trip, plan: 'founding', seen, agree: 'yes', new: 'yes'})); assert.equal(free(), false, 'the payment'); assert.match(r.text, /checkout\.stripe\.test/);
  assert.deepEqual(s.asked, ['POST /v1/checkout/sessions']); assert.deepEqual(states(s), [{state: 'waiting', n: 25}]);
  for (let i = 1; i <= 4; i++) await s.tick(at(MON, 10, 15 * i)); assert.deepEqual(states(s), [{state: 'done', n: 25}]); assert.equal(s.back().length, 25);
});
test('he changes from one plan to another while refunds of others wait: the first page is closed, and if he has paid it he is covered by it', async t => {
  const who = many(12); for (const paid of [false, true]) await t.test(paid ? 'paid' : 'not paid', async t => {
    const s = await world(t, who); s.bank.next(...who.map(() => 'lost, no answer')); for (const one of who) await s.refund(one); s.sql.exec("UPDATE billing_refund SET state='waiting'");
    s.person('new'); const trip = await s.trip('new', THU); s.sql.prepare("INSERT OR IGNORE INTO offer_answer(owner,trip_id,at) VALUES('new',?,'x')").run(trip); const first = await s.pay('new', trip, 'founding'); assert.ok(first.url); const event = paid ? s.bank.finishPage(first.url) : null;
    const page = await s.join('new', trip, 'pass'), seen = /name="seen" value="([0-9a-f]+)"/.exec(page.text)[1], free = s.stopAfter(50), r = await s.call('new', 'POST', '/plan/pay?lang=en', new URLSearchParams({trip, plan: 'pass', seen, agree: 'yes', new: 'yes'})); assert.equal(free(), false);
    assert.deepEqual(states(s), [{state: 'waiting', n: 12}]); const pages = s.bank.all('checkout.session').slice(0, -12).map(p => p.status).reverse();   // the newest comes first
    if (!paid) { assert.match(r.text, /checkout\.stripe\.test/); assert.deepEqual(pages, ['expired', 'open']); return; }
    assert.deepEqual(pages, ['complete']); assert.ok(r.to, 'to the page that looks at it'); assert.equal((await s.call('new', 'GET', r.to)).status, 200); assert.equal((await s.hook(event)).status, 200);
    // The refunds that wait go first in Stripe's call, so his confirmation may be the timer's.
    await s.tick(at(MON, 10, 15)); assert.equal((await coverageOf(s.env, 'new', s.now)).covered.plan, 'founding'); assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM plan_order WHERE account='new' AND paid_at IS NOT NULL").get().n, 1);
  });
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

test('a run that has made most of its calls to other services begins nothing more, and the next one goes on', async t => {
  const who = many(6), s = await world(t, who); for (const one of who) await s.refund(one); await s.tick(at(MON, 10, 45)); for (const refund of s.bank.all('refund')) refund.status = 'failed';
  // Each message to Graham costs 35 of the 50 calls here, made through the way that the billing module gets.
  const runs = new Map(); plugs.waitMs = 5000; plugs.tellGraham = async (env, {words}) => { runs.set(s.runs.length, [...runs.get(s.runs.length) ?? [], words]); for (let i = 0; i < 35; i++) await billingOf(env).fetch(s.bank.api + '/v1/refunds?limit=1'); };
  await s.tick(at(MON, 11)); const told = [...runs.values()].flat().filter(w => /still owe the money/.test(w));
  assert.equal(told.length, 6, 'all in the same quarter hour'); assert.equal(new Set(told).size, 6); assert.ok([...runs.values()].every(one => one.length === 1), 'one in a run');
});

// ---- a restore, asked for by an admin ------------------------------------------------------------------------------------------------
const restoring = async (t, n) => {
  const who = many(n), s = await planWorld(t, at(MON, 10), {sale: {...SALE, seats: 40, tell_at: 40}}); s.bank.wholePages();
  s.person('boss'); s.sql.prepare("UPDATE users SET role='admin' WHERE id='boss'").run(); s.env.FLEET_ENABLED = 'true';
  const urls = []; for (const one of who) { s.person(one); s.phone(one); urls.push((await s.pay(one, await s.trip(one, THU))).url); }
  const to = new Date(s.now).toISOString(), back = s.copy();
  /** One call as an admin makes it. It has 50 database calls like every request. */
  s.step = async (body, by = 'boss') => { const over = s.stopAfter(50), r = await s.call(by, 'POST', '/api/plans/restored', {restored_to: to, ...body}); assert.equal(over(), false, 'below the limit of a run'); return r; };
  s.stopped = () => s.sql.prepare('SELECT COUNT(*) AS n FROM billing_stop').get().n;
  return Object.assign(s, {who, urls, to, putBack: back});
};

// With one or two people a call has room to spare, so nothing but the rule keeps a message from being written. Fourteen don't fit one call.
for (const n of [1, 2, 14]) test(`after a restore an admin has Stripe read back, call after call, for ${n}: who paid since is covered, who had his money back is not, and nobody pays or hears of it twice`, async t => {
  const s = await restoring(t, n); s.set(s.now + 5 * MINUTE); for (const url of s.urls) assert.equal((await s.hook(s.bank.finishPage(url))).status, 200);
  await s.refund(s.who[0]); await s.tick(at(MON, 10, 30)); assert.equal(s.places(), n - 1); assert.deepEqual(s.back(), [7700]);
  s.set(at(MON, 11)); s.putBack(); assert.equal(s.places(), 0); const pushes = s.pushes.length, writes = s.bank.writes.length;
  assert.equal((await s.step({read: true})).status, 409, 'not before the first step'); assert.equal(s.stopped(), 0);
  assert.deepEqual((await s.step({notes: []})).json, {done: false, unmatched: []}); assert.equal(s.stopped(), 1);
  // More notes come later. However long that takes, it doesn't begin to read.
  s.set(s.now + 5 * MINUTE); s.asked.length = 0; assert.equal((await s.step({notes: []})).status, 200); assert.deepEqual(s.asked, []);
  let calls = 0; for (let r; !r?.json.done; calls++) { assert.ok(calls < 40, 'it ends'); s.asked.length = 0; r = await s.step({read: true}); assert.equal(r.status, 200, r.text); assert.deepEqual(r.json.unmatched, []); assert.ok(s.asked.length <= 50 && s.asked.every(call => call.startsWith('GET ')), 'it only reads'); }
  t.diagnostic(`${calls} calls`); if (n > 2) assert.ok(calls > 1, 'one was not enough'); assert.equal(s.stopped(), 0); assert.equal(s.bank.writes.length, writes); assert.equal(s.pushes.length, pushes, 'nobody hears of anything yet'); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_message WHERE account IS NOT NULL').get().n, 0, 'and nothing is written to anybody');
  // One call too many stops nothing again.
  assert.equal((await s.step({read: true})).status, 409); assert.equal(s.stopped(), 0);
  await s.tick(at(MON, 11, 15)); assert.equal(s.places(), n - 1); assert.deepEqual(s.back(), [7700]); assert.equal(await covered(s, s.who[0]), null); for (const one of s.who.slice(1)) assert.ok(await covered(s, one), one);
});

test('after a restore: who may ask for it, what a call must say, and the end of the service from the log', async t => {
  const s = await restoring(t, 1), ends = at('2027-05-01', 0, 0, '-07:00'); s.set(s.now + MINUTE); s.putBack();
  for (const by of [null, s.who[0]]) assert.equal((await s.step({notes: []}, by)).status, 404);
  const note = {who: 'service:' + ends, at: s.now};
  for (const body of [{}, {read: false}, {read: true, notes: []}, {notes: null}, {notes: [{who: 1, at: 1}]}, {notes: [{who: 'x'}]}, {notes: Array(21).fill(note)}, {notes: [], restored_to: 'yesterday'}, {notes: [], restored_to: new Date(s.now + MINUTE).toISOString()}]) assert.equal((await s.step(body)).status, 400, JSON.stringify(body));
  const wrong = await s.step({notes: [note, {who: 'made-up-0', at: s.now}]}); assert.equal(wrong.status, 400); assert.match(wrong.json.error, /^note 2 .*made-up-0/); assert.equal(s.stopped(), 0); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_stop').get().n, 0, 'nothing of that call was done');
  for (let i = 0; i < 2; i++) assert.equal((await s.step({notes: Array(20).fill(note)})).status, 200); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_stop WHERE ends_at=?').get(ends).n, 1);
});

test('after a restore: the first step never reads, whatever point it names, and the last note counts', async t => {
  const s = await restoring(t, 1), ends = at('2027-05-01', 0, 0, '-07:00'), notes = Array(20).fill(null).map((_, i) => ({who: 'service:' + (ends + i), at: s.now})), row = () => ({...s.sql.prepare('SELECT restored_to,stopped_at FROM billing_stop').get()}), point = Date.parse(s.to);
  s.set(point + 5 * MINUTE); await s.hook(s.bank.finishPage(s.urls[0])); s.set(point + 20 * MINUTE); s.putBack(); s.asked.length = 0;
  // The restore that this copy was made in the middle of: its stop came back with the database, and this one stops anew.
  s.sql.prepare('INSERT INTO billing_stop(id,restored_to,stopped_at,run) VALUES(1,?,?,0)').run(point - 120 * MINUTE, point - 60 * MINUTE); assert.equal((await s.step({notes: []})).status, 200); assert.deepEqual(row(), {restored_to: point - 120 * MINUTE, stopped_at: s.now}); s.sql.exec('DELETE FROM billing_stop');
  // The point was named too late, and is put right five minutes on.
  assert.equal((await s.step({notes: [], restored_to: new Date(point + 10 * MINUTE).toISOString()})).status, 200); s.set(s.now + 5 * MINUTE);
  const r = await s.step({notes}); assert.deepEqual([r.status, r.json], [200, {done: false, unmatched: []}], r.text); assert.deepEqual(s.asked, [], 'Stripe is not read'); assert.equal(row().restored_to, point); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_stop').get().n, 20);
  // Now it is, from the earlier point.
  let done = false; for (let i = 0; i < 9 && !done; i++) done = (await s.step({read: true})).json.done; assert.equal(done, true); assert.equal(s.stopped(), 0);
});

test('after a restore: of two calls that read at the same time, the later one doesn\'t stop everything again', async t => {
  const s = await restoring(t, 1); s.set(s.now + MINUTE); s.putBack(); await s.step({notes: []}); s.set(s.now + 5 * MINUTE);
  const read = async () => (await s.call('boss', 'POST', '/api/plans/restored', {restored_to: s.to, read: true})).json;
  const held = s.heldAfter(/^SELECT 1 AS x WHERE EXISTS \(SELECT 1 FROM billing_stop/, async () => { for (let i = 0; i < 9 && !(await read()).done; i++); assert.equal(s.stopped(), 0); });
  assert.equal((await read()).done, false); assert.ok(held()); assert.equal(s.stopped(), 0);
});

test('a restore that is not read to its end within an hour: Graham hears of it once', async t => {
  const s = await restoring(t, 1), hangs = () => s.told.filter(w => /put back over an hour ago/.test(w)).length; s.set(s.now + MINUTE); s.putBack(); await s.step({notes: []});
  for (const minute of [15, 30, 45, 60]) await s.tick(at(MON, 10, minute)); assert.equal(hangs(), 0); for (const minute of [75, 90, 150]) await s.tick(at(MON, 10, minute)); assert.equal(hangs(), 1);
});

// Every place is held, and other people's refunds wait. The one who asks pays for none of them with his own request.
async function fullSale(t, {refunds, old}) {
  const who = Array.from({length: 7}, (_, i) => 'm' + i), sale = {...SALE, seats: 7 + old + 1, tell_at: 7 + old + 1}, s = await planWorld(t, at('2027-04-05', 10), {sale}), day = '2027-04-08';
  for (const one of who) { s.person(one); await s.member(one, day); }
  for (let i = 0; i < old; i++) { s.person('h' + i); assert.ok((await s.pay('h' + i, await s.trip('h' + i, day))).url); }
  const back = who.slice(0, refunds); s.bank.next(...back.map(() => 'lost, no answer')); for (const one of back) await s.refund(one); s.sql.exec("UPDATE billing_refund SET state='waiting'");
  s.person('new'); const trip = await s.trip('new', day), seen = /name="seen" value="([0-9a-f]+)"/.exec((await s.join('new', trip)).text)[1];
  const press = async () => { const free = s.stopAfter(50), r = await s.call('new', 'POST', '/plan/pay?lang=en', new URLSearchParams({trip, plan: 'founding', seen, agree: 'yes', new: 'yes'})); assert.equal(free(), false, '50 database calls are enough'); return r; };
  return {s, press, seats: n => { s.env.TRIP_OFFER = JSON.stringify({...sale, seats: n, tell_at: n}); }, waiting: () => s.sql.prepare("SELECT COUNT(*) AS n FROM billing_refund WHERE state='waiting'").get().n};
}
for (const refunds of [0, 1, 3, 6]) test(`a full sale, ${refunds} refunds of others wait: "Full for now" within one request's calls, and the refunds stay the timer's`, async t => {
  const {s, press, seats, waiting} = await fullSale(t, {refunds, old: 1}); seats(8 - refunds);
  assert.match((await press()).text, /Full for now/); assert.equal(waiting(), refunds);
  await s.tick(s.now + MINUTE); await s.tick(s.now + MINUTE); if (refunds) assert.ok(waiting() < refunds, 'the timer sends them');
});
for (const refunds of [0, 3]) for (const old of [1, 3]) test(`a full sale, ${old} pages whose time is up, ${refunds} refunds wait: he gets the place, and only as many pages close as it takes`, async t => {
  const {s, press, seats, waiting} = await fullSale(t, {refunds, old}); seats(7 + old - refunds); s.set(s.now + 31 * MINUTE);
  assert.match((await press()).text, /Your place is held/); assert.equal(waiting(), refunds);
  assert.equal(s.bank.all('checkout.session').filter(p => p.status === 'expired').length, 1);
});
