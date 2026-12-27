// K-12: an account that closes while its plan covers it. The server asks back with what ends and what money comes back, and deletes nothing before his yes to those words.
// How both places of the app show it: e2e/v2-close-covered.spec.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import {at, planWorld} from './helpers/plan-world.mjs';
const {coverageOf} = await import('../server/coverage.ts');

const MON = '2027-03-01', THU = '2027-03-04', covered = async (s, owner) => (await coverageOf(s.env, owner, s.now)).covered;

test('closing the account while covered: he reads until when he is covered and what comes back, and nothing is deleted before his yes to that', async t => {
  const s = await planWorld(t, at(MON, 10)), close = (who, body = {}) => s.call(who, 'DELETE', '/api/privacy', {confirmed: true, ...body}), there = who => s.sql.prepare('SELECT COUNT(*) AS n FROM trips t JOIN users u ON u.id=t.owner WHERE u.id=?').get(who).n;
  for (const who of ['ann', 'pat', 'kim']) { s.person(who); if (who !== 'kim') await s.member(who, THU); } s.person('old', '2026-11-01T00:00:00.000Z'); await s.trip('kim', THU);
  const first = await close('ann'); assert.equal(first.status, 409); assert.equal(first.headers.get('Set-Cookie'), null); assert.equal(first.json.error, first.json.closing.en);
  assert.equal(first.json.closing.en, "You're covered through May 31, 2028. Closing your account ends that at once: we stop checking your trips against your limits. We send your $77.00 back to your card. It can take 5 to 10 days.");
  assert.match(first.json.closing.es, /hasta el 31 de mayo de 2028, incluido.*Te devolvemos tus \$77\.00/);
  // These accounts have accepted trip terms. A correct plan answer alone cannot acknowledge that record.
  const onlyPlan = await s.call('ann', 'DELETE', '/api/privacy', {closing: first.json.closing.yes});
  assert.equal(onlyPlan.status, 409); assert.equal(onlyPlan.json.record_stays, true); assert.equal(onlyPlan.headers.get('Set-Cookie'), null);
  assert.equal(there('ann'), 1); assert.ok(await covered(s, 'ann')); assert.deepEqual(s.back(), []);
  for (const closing of ['', 'yes', true, null, first.json.closing.yes + '0']) assert.equal((await close('ann', {closing})).status, 409); assert.equal(there('ann'), 1); assert.ok(await covered(s, 'ann')); assert.deepEqual(s.back(), []);
  assert.equal((await close('ann', {closing: first.json.closing.yes})).status, 200); assert.equal(there('ann'), 0); assert.deepEqual(s.back(), [7700]);
  // His yes to one sentence is no yes to another: the time of the full refund ends meanwhile.
  s.set(at('2027-05-15', 23, 59, '-07:00')); const before = (await close('pat')).json.closing; assert.match(before.en, /\$77\.00 back/); s.set(at('2027-05-16', 0, 0, '-07:00'));
  const after = await close('pat', {closing: before.yes}); assert.equal(after.status, 409); assert.match(after.json.closing.en, /through May 31, 2028\..*No money comes back: the time for a full refund is over\.$/); assert.match(after.json.closing.es, /No se devuelve dinero/); assert.equal(there('pat'), 1);
  assert.equal((await close('pat', {closing: after.json.closing.yes})).status, 200); await s.tick(); assert.deepEqual(s.back(), [7700]); assert.equal(s.places(), 0);
  // Whoever has no plan isn't asked: no plan, or the free year.
  for (const who of ['kim', 'old']) assert.equal((await close(who)).status, 200);
});

test('closing while a bank has the money: he reads what that ends, and what comes back if the bank decides for us', async t => {
  for (const [name, late, words, es, back] of [
    ['in the time of the full refund', false, /^Your bank is looking at your payment of \$77\.00\. If you close your account now, your plan ends for good, whatever the bank decides\. If it decides for us, we send your \$77\.00 back to your card\.$/, /Si nos da la razón, te devolvemos tus \$77\.00/, [7700]],
    ['after it', true, /whatever the bank decides\. If it decides for us, no money comes back\.$/, /no se devuelve dinero\.$/, []]]) await t.test(name, async t => {
    const s = await planWorld(t, at(MON, 10)), close = (body = {}) => s.call('ann', 'DELETE', '/api/privacy', {confirmed: true, ...body}); s.person('ann'); await s.member('ann', THU); const payment = s.payment('ann');
    if (late) s.set(at('2027-06-01', 10, 0, '-07:00'));
    const said = s.bank.dispute(payment, 'needs_response'); await s.hook(said); assert.equal(await covered(s, 'ann'), null);
    const asked = await close(); assert.equal(asked.status, 409); assert.match(asked.json.closing.en, words); assert.match(asked.json.closing.es, es); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
    assert.equal((await close({closing: asked.json.closing.yes})).status, 200); await s.tick(); assert.deepEqual(s.back(), []);
    const dispute = s.bank.get(said.data.object.id); dispute.status = 'won'; await s.hook(s.bank.event('charge.dispute.closed', dispute)); await s.tick(s.now + 15 * 60000); assert.deepEqual(s.back(), back);
  });
  await t.test('decided for the bank: nothing is left to end, and he is not asked', async t => {
    const s = await planWorld(t, at(MON, 10)); s.person('ann'); await s.member('ann', THU); const said = s.bank.dispute(s.payment('ann'), 'needs_response'); await s.hook(said);
    const dispute = s.bank.get(said.data.object.id); dispute.status = 'lost'; await s.hook(s.bank.event('charge.dispute.closed', dispute)); assert.equal((await s.call('ann', 'DELETE', '/api/privacy', {confirmed: true})).status, 200);
  });
});

test('a payment that comes in while the account is being deleted: nothing is deleted, and he is asked', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); const {url} = await s.pay('ann', await s.trip('ann', THU)), {batch} = s.env.DB; let paid = false;
  s.env.DB.batch = async list => { if (!paid && list.some(q => /DELETE FROM delivery_receipts/.test(q.query))) { paid = true; await s.hook(s.bank.finishPage(url)); } return batch(list); };
  const r = await s.call('ann', 'DELETE', '/api/privacy', {confirmed: true}); assert.ok(paid); assert.equal(r.status, 409, r.text); assert.match(r.json.closing.en, /^You're covered through May 31, 2028\./);
  assert.ok(await covered(s, 'ann')); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM trips').get().n, 1);
  assert.equal((await s.call('ann', 'DELETE', '/api/privacy', {confirmed: true, closing: r.json.closing.yes})).status, 200); assert.deepEqual(s.back(), [7700]);
});

test('we say that the service ends while the account is being deleted: nothing is deleted, and he reads that waiting would bring money', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); await s.member('ann', THU); s.set(at('2027-06-01', 10, 0, '-07:00')); const {stopService} = await import('../server/plans.ts');
  const close = closing => s.call('ann', 'DELETE', '/api/privacy', {confirmed: true, closing}), asked = (await close('')).json.closing; assert.match(asked.en, /the time for a full refund is over\.$/);
  const {batch} = s.env.DB; let said = false; s.env.DB.batch = async list => { if (!said && list.some(q => /DELETE FROM delivery_receipts/.test(q.query))) { said = true; await stopService(s.env, {lastDay: '2027-07-31', caseName: null, reason: 'made up', by: 'test'}, s.now); } return batch(list); };
  const r = await close(asked.yes); assert.ok(said); assert.equal(r.status, 409, r.text); assert.match(r.json.closing.en, /If you keep your account, we pay back the days/); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
});

test('closing after we said that the service ends: he reads that waiting would bring money', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); await s.member('ann', THU); s.set(at('2027-06-01', 10, 0, '-07:00'));
  const {stopService} = await import('../server/plans.ts'); assert.ok((await stopService(s.env, {lastDay: '2027-07-31', caseName: null, reason: 'made up', by: 'test'}, s.now)).endsAt);
  const {closing} = (await s.call('ann', 'DELETE', '/api/privacy', {})).json; assert.match(closing.en, /covered through July 31, 2027\..*No money comes back if you close it now\. If you keep your account, we pay back the days you didn't use after July 31, 2027\.$/); assert.match(closing.es, /después del 31 de julio de 2027 te devolvemos los días que no usaste\.$/);
});
