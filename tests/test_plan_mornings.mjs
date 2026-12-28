// Nothing is sold without a green morning and Graham's tap (K-06), nor while a safety stop stands (K-20): not offered, not on the page, not in the payment.
import assert from 'node:assert/strict';
import test from 'node:test';
import {at, planWorld} from './helpers/plan-world.mjs';
const START = at('2027-03-01', 10), DAY = '2027-03-04';
const row = (s, day, green, tapped) => s.sql.prepare("INSERT INTO truth_checks(day,finished_at,answered,total,green,opened_at,opened_by) VALUES(?,?,?,100,?,?,?) ON CONFLICT(day) DO UPDATE SET green=excluded.green,answered=excluded.answered,opened_at=excluded.opened_at")
  .run(day, day + 'T13:05:00.000Z', green ? 100 : 60, Number(green), tapped ? day + 'T14:00:00.000Z' : null, tapped ? 'graham' : null);
/** Every way to a purchase: the card in the app, the offer, the page before the payment, and the payment itself with the page he had open. */
async function closed(s, trip, seen) {
  const asked = s.asked.length, page = await s.join('ann', trip); assert.equal(page.status, 404); assert.doesNotMatch(page.text, /name="seen"/);
  const pay = await s.call('ann', 'POST', '/plan/pay?lang=en', new URLSearchParams({trip, plan: 'founding', seen, agree: 'yes', new: 'yes'})); assert.notEqual(pay.status, 200); assert.doesNotMatch(pay.text, /checkout\.stripe/);
  assert.equal(s.asked.length, asked, 'Stripe is not asked'); assert.equal(s.order('ann'), undefined);
}
async function open(t) {
  const s = await planWorld(t, START, {mornings: false}); s.person('ann'); row(s, '2027-03-01', true, true);
  const trip = await s.trip('ann', DAY), page = await s.join('ann', trip), seen = /name="seen" value="([0-9a-f]+)"/.exec(page.text)?.[1]; assert.ok(seen, page.text); return {s, trip, seen};
}
test('a red morning, one without a result, and a green one without his tap', async t => {
  const {s, trip, seen} = await open(t);
  row(s, '2027-03-01', false, false); await closed(s, trip, seen);
  s.sql.exec('DELETE FROM truth_checks'); await closed(s, trip, seen);
  row(s, '2027-03-01', true, false); await closed(s, trip, seen);
  row(s, '2027-03-01', true, true); assert.ok((await s.pay('ann', trip)).url, 'and with it he can buy');
});
test('while a safety stop stands, and when the stop or the mornings cannot be read', async t => {
  const {s, trip, seen} = await open(t);
  s.sql.prepare("INSERT INTO safety_stop(id,kind,open,at,seen,told) VALUES('stop-1','stopped','stopped',?,'{}',1)").run(START); await closed(s, trip, seen);
  s.sql.exec('UPDATE safety_stop SET open=NULL');
  for (const table of ['safety_stop', 'truth_checks']) { const {prepare} = s.env.DB; s.env.DB.prepare = query => { if (query.includes('FROM ' + table)) throw Error('made-up: no answer'); return prepare(query); }; await closed(s, trip, seen); s.env.DB.prepare = prepare; }
  assert.ok((await s.pay('ann', trip)).url);
});
test('who has paid keeps his page, his refund and his cover while sales are stopped', async t => {
  const {s} = await open(t); await s.member('ann', DAY); row(s, '2027-03-01', false, false);
  assert.match((await s.call('ann', 'GET', '/plan?lang=en')).text, /\$77/); await s.refund('ann'); assert.deepEqual(s.back(), [7700]);
});
test('what he agreed to goes four years after his account closed, and not while a hold is open', async t => {
  const {s} = await open(t); await s.member('ann', DAY); const left = () => s.sql.prepare('SELECT COUNT(*) AS n FROM plan_consent').get().n, {prune} = await import('../server/trips.ts');
  s.sql.prepare("UPDATE plan_consent SET account='gone',closed_at='2027-03-02T10:00:00.000Z'").run();
  s.set(at('2031-03-01', 12)); await prune(s.env, s.now); assert.equal(left(), 1, 'a day before');
  s.sql.exec("INSERT INTO incident_holds(id,account,reason,set_at,set_by) VALUES('h','gone','made up','x','made-up')"); s.set(at('2031-03-04', 12)); await prune(s.env, s.now); assert.equal(left(), 1, 'held');
  s.sql.exec("UPDATE incident_holds SET lifted_at='2031-03-04T00:00:00.000Z'"); await prune(s.env, s.now); assert.equal(left(), 0);
});
const STOP = "INSERT INTO safety_stop(id,kind,open,at,seen,told) VALUES('stop-1','stopped','stopped',?,'{}',1)";
const ends = s => s.sql.prepare("INSERT INTO plan_stop(id,ends_at,reason,at,by_admin) VALUES('end',?,'made up',?,'made-up')").run(s.now + 30 * 24 * 3600000, s.now);
const halts = {'a safety stop': s => s.sql.prepare(STOP).run(s.now), 'a red morning': s => row(s, '2027-03-01', false, false)};
test('sales stop while his payment is being made ready: he does not get the page, and it is closed', async t => {
  for (const [name, halt] of Object.entries({...halts, 'the end of the service': ends})) await t.test(name, async t => {
    const {s, trip, seen} = await open(t), free = s.heldAfter(/INSERT INTO plan_order/, () => halt(s));
    const r = await s.call('ann', 'POST', '/plan/pay?lang=en', new URLSearchParams({trip, plan: 'founding', seen, agree: 'yes', new: 'yes'}));
    assert.ok(free(), 'it stopped in between'); assert.doesNotMatch(r.text, /checkout\.stripe/); assert.deepEqual(s.bank.all('checkout.session').map(p => p.status), ['expired']);
  });
});
test('sales stop while his page is open: the timer closes it, and leaves it open otherwise', async t => {
  for (const [name, halt] of Object.entries({...halts, nothing: () => {}})) await t.test(name, async t => {
    const {s, trip} = await open(t); assert.ok((await s.pay('ann', trip)).url); halt(s); await s.tick(at('2027-03-01', 10, 15));
    assert.deepEqual(s.bank.all('checkout.session').map(p => p.status), [name === 'nothing' ? 'open' : 'expired']);
  });
});
test('he pays on his open page just after the stop: he is covered, once, and can have his money back', async t => {
  for (const [name, halt] of Object.entries(halts)) await t.test(name, async t => {
    const {s, trip} = await open(t), {url} = await s.pay('ann', trip); halt(s); assert.equal((await s.hook(s.bank.finishPage(url))).status, 200); await s.tick(at('2027-03-01', 10, 15));
    const {paid_at, refused} = s.order('ann'); assert.ok(paid_at); assert.equal(refused, null); assert.deepEqual(s.back(), []); await s.refund('ann'); assert.deepEqual(s.back(), [7700]);
  });
});
