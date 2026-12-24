// K-12: an account that closes while its plan covers it. The server asks back with what ends and what money comes back, and deletes nothing before his yes to those words.
// How both places of the app show it: e2e/v2-close-covered.spec.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import {at, planWorld} from './helpers/plan-world.mjs';
const {coverageOf} = await import('../server/coverage.ts');

const MON = '2027-03-01', THU = '2027-03-04', covered = async (s, owner) => (await coverageOf(s.env, owner, s.now)).covered;

test('closing the account while covered: he reads until when he is covered and what comes back, and nothing is deleted before his yes to that', async t => {
  const s = await planWorld(t, at(MON, 10)), close = (who, body = {}) => s.call(who, 'DELETE', '/api/privacy', body), there = who => s.sql.prepare('SELECT COUNT(*) AS n FROM trips t JOIN users u ON u.id=t.owner WHERE u.id=?').get(who).n;
  for (const who of ['ann', 'pat', 'kim']) { s.person(who); if (who !== 'kim') await s.member(who, THU); } s.person('old', '2026-11-01T00:00:00.000Z'); await s.trip('kim', THU);
  const first = await close('ann'); assert.equal(first.status, 409); assert.equal(first.headers.get('Set-Cookie'), null); assert.equal(first.json.error, first.json.closing.en);
  assert.equal(first.json.closing.en, "You're covered through May 31, 2028. Closing your account ends that at once: we stop checking your trips against your limits. We send your $77.00 back to your card. It can take 5 to 10 days.");
  assert.match(first.json.closing.es, /hasta el 31 de mayo de 2028, incluido.*Te devolvemos tus \$77\.00/);
  for (const closing of ['', 'yes', true, null, first.json.closing.yes + '0']) assert.equal((await close('ann', {closing})).status, 409); assert.equal(there('ann'), 1); assert.ok(await covered(s, 'ann')); assert.deepEqual(s.back(), []);
  assert.equal((await close('ann', {closing: first.json.closing.yes})).status, 200); assert.equal(there('ann'), 0); assert.deepEqual(s.back(), [7700]);
  // His yes to one sentence is no yes to another: the time of the full refund ends meanwhile.
  s.set(at('2027-05-15', 23, 59, '-07:00')); const before = (await close('pat')).json.closing; assert.match(before.en, /\$77\.00 back/); s.set(at('2027-05-16', 0, 0, '-07:00'));
  const after = await close('pat', {closing: before.yes}); assert.equal(after.status, 409); assert.match(after.json.closing.en, /through May 31, 2028\..*No money comes back: the time for a full refund is over\.$/); assert.match(after.json.closing.es, /No se devuelve dinero/); assert.equal(there('pat'), 1);
  assert.equal((await close('pat', {closing: after.json.closing.yes})).status, 200); await s.tick(); assert.deepEqual(s.back(), [7700]); assert.equal(s.places(), 0);
  // Whoever has no plan isn't asked: no plan, or the free year.
  for (const who of ['kim', 'old']) assert.equal((await close(who)).status, 200);
});
