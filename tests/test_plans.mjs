// K-12: paid plans, places, refunds and the end of cover, on the real Worker app with a memory database and the billing module's fake Stripe (tests/helpers/plan-world.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import {ANNUAL, at, FOUNDING, HOUR, MINUTE, OWN, PASS, planWorld, SALE, saved, TICK} from './helpers/plan-world.mjs';

const {plugs} = await import('../server/trip-plugs.ts');
const {coverageOf, dayEnd, unusedCents} = await import('../server/coverage.ts');
const {saleTerms} = await import('../server/sale.ts');
const {stopService, settlePlans} = await import('../server/plans.ts');
const {toldNow} = await import('../server/trip-members.ts');

const MON = '2027-03-01', TUE = '2027-03-02', WED = '2027-03-03', THU = '2027-03-04', FRI = '2027-03-05', KNOWS = {carries: 'warnings'};
const covered = async (s, owner) => (await coverageOf(s.env, owner, s.now)).covered;

// ---- the spec's checks ---------------------------------------------------------------------------------------------------

test('1. Two buyers racing for the last seat, on a set clock: one is a member, the other is refunded in full at once and told so.', async t => {
  await t.test('both open the page, one after the other\'s hold has run out', async t => {
    const s = await planWorld(t, at(MON, 10), {sale: {...SALE, seats: 1, tell_at: 1}}); for (const who of ['ann', 'pat']) { s.person(who); s.phone(who); }
    const hers = await s.pay('ann', await s.trip('ann', THU)); assert.ok(hers.url);
    assert.match((await s.pay('pat', await s.trip('pat', THU))).text, /Full for now/, 'her page holds the last place');
    s.set(at(MON, 10, 31)); const his = await s.pay('pat', await s.trip('pat', THU)); assert.ok(his.url, 'her 30 minutes are over');
    // She pays all the same, on the page she still has open; he pays too.
    const late = s.bank.finishPage(hers.url), good = s.bank.finishPage(his.url);
    await Promise.all([s.hook(late), s.hook(good)]);
    assert.equal(await covered(s, 'ann'), null); assert.equal((await covered(s, 'pat')).order, s.order('pat').id);
    assert.deepEqual(s.back(), [7700], 'the full price, once'); assert.equal(s.places(), 1);
    assert.match(s.notes('ann')[0].words, /couldn't give you a place.*full \$77\.00 is on its way back/); assert.equal(s.notes('ann').length, 1); assert.match(s.notes('pat')[0].words, /You're covered/);
    await s.tick(at(MON, 10, 45)); assert.deepEqual(s.back(), [7700]); assert.ok(s.pushes.some(p => p.owner === 'ann'), 'told on her phone');
    assert.match((await s.call('ann', 'GET', `/plan/done?order=${s.order('ann').id}`)).text, /couldn&#39;t give you a place/);
  });
  await t.test('both press at the same moment: one gets the page', async t => {
    const s = await planWorld(t, at(MON, 10), {sale: {...SALE, seats: 1, tell_at: 1}}); const trips = {}; for (const who of ['ann', 'pat', 'kim']) { s.person(who); trips[who] = await s.trip(who, THU); }
    const got = await Promise.all(Object.entries(trips).map(([who, trip]) => s.pay(who, trip)));
    assert.equal(got.filter(r => r.url).length, 1); assert.equal(got.filter(r => /Full for now/.test(r.text)).length, 2);
    assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_order').get().n, 1, 'nothing stays of the others');
  });
});

test('2. The prorated refund when we end the service matches a hand-worked example to the cent.', async t => {
  // By hand. The pass: $11.05, 90 days, paid on Monday, March 1. The days bought are March 2 to May 30: 90. We say on March 2 that the last day is April 10, so
  // March 2 to April 10 are used, 30 + 10 = 40 days, and 50 are left. 1105 × 50 ÷ 90 = 613.88…, up to 614 cents.
  // The founding plan: $77, paid on March 1, through May 31, 2028. From March 2, 2027 to March 1, 2028 are 366 days (2028 has a February 29), then 91 to May 31: 457.
  // Left after April 10: 457 − 40 = 417. 7700 × 417 ÷ 457 = 7026.03…, up to 7027 cents.
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.person('pat'); s.phone('ann');
  await s.member('ann', THU, 'pass'); await s.member('pat', THU); s.set(at(TUE, 9));
  assert.deepEqual(await stopService(s.env, {lastDay: '2027-03-31', caseName: null, reason: 'made up', by: 'admin'}, s.now), {error: 'the last day has to be 30 days ahead or more'});
  assert.deepEqual(await stopService(s.env, {lastDay: '2027-04-10', caseName: null, reason: 'made up', by: 'admin'}, s.now), {endsAt: at('2027-04-11', 0, 0, '-07:00')});
  assert.equal((await s.join('ann', await s.trip('ann', THU))).status, 404, 'nothing is sold from now on'); assert.deepEqual(s.back(), []);
  assert.deepEqual(s.notes('ann').map(n => n.stage), ['receipt', 'notice']); assert.match(s.notes('ann')[1].words, /through April 10, 2027/);
  await s.tick(at('2027-04-10', 23, 45, '-07:00')); assert.ok(await covered(s, 'ann')); assert.deepEqual(s.back(), []);
  await s.tick(at('2027-04-11', 0, 0, '-07:00')); assert.equal(await covered(s, 'ann'), null); assert.equal(await covered(s, 'pat'), null);
  assert.deepEqual(s.back().sort((a, b) => a - b), [614, 7027]); assert.match(s.notes('ann').at(-1).words, /sending \$6\.14 back/); assert.match(s.notes('pat').at(-1).words, /\$70\.27/);
  await s.tick(at('2027-04-11', 1, 0, '-07:00')); assert.equal(s.back().length, 2, 'once');
});

test('3. A chargeback tells the member about every trip still ahead that it is no longer watched, once.', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.phone('ann'); s.wind = () => 5;
  await s.member('ann', TUE); const [over] = (await s.list('ann')).trips, ahead = []; for (const date of [THU, FRI, '2027-03-20']) ahead.push(saved(await s.save('ann', date)));
  await s.run(at(WED, 12)); assert.equal(s.ends('ann').length, 0); assert.ok(s.kinds('ann', ahead[0]).includes('first'));
  assert.match(s.sql.prepare('SELECT last_assessment AS a FROM trips WHERE id=?').get(ahead[0]).a, /within/);
  const event = s.bank.dispute(s.payment('ann'), 'needs_response');
  await Promise.all([s.hook(event), s.hook(event)]); await s.hook(event); await s.deliver();
  assert.deepEqual(s.ends('ann').map(r => r.trip_id), ahead, 'each trip ahead, and not the one that is over'); assert.ok(!ahead.includes(over.id));
  const said = s.sql.prepare("SELECT message FROM alert_events WHERE kind='ended' ORDER BY rowid").all().map(r => r.message);
  for (const words of said) assert.match(words, /^We're no longer checking your limits for \w+, Mar \d+, off Estero Bay, 6am-1pm\. Any earlier call is withdrawn\. /);
  assert.match(said[0], /You still get official warnings/); assert.match(said[1], /No more messages will come about this trip/);
  assert.equal(s.sql.prepare('SELECT last_assessment AS a FROM trips WHERE id=?').get(ahead[0]).a, null, 'what he was told is withdrawn');
  await s.run(at(THU, 14)); assert.equal(s.ends('ann').length, 3); assert.equal(s.places(), 1, 'the bank may still decide for us, so the place is kept');
  assert.equal(s.told.filter(w => /A bank has taken/.test(w)).length, 1);
});

test('4. No price, key or date of sale is in the repository; without the setting nothing can be bought and nothing else changes.', async t => {
  const {readFileSync, readdirSync} = await import('node:fs'), root = new URL('../', import.meta.url);
  const files = [...readdirSync(new URL('server/', root)), ...readdirSync(new URL('server/routes/', root)).map(n => 'routes/' + n)].filter(n => /^(plan|sale|offer|cover|port-news|routes\/(plan|offer|full))/.test(n));
  assert.ok(files.length >= 10);
  for (const name of files) assert.doesNotMatch(readFileSync(new URL('server/' + name, root), 'utf8').replace(/\$\{/g, ''), /\$\d|\b(sk|rk|whsec)_(test|live)?_?[A-Za-z0-9]{8}|2027-0[2-9]-\d\d/, name);
  const policy = JSON.parse(readFileSync(new URL('deployments/production.json', root), 'utf8')); assert.equal(policy.source_use, 'noncommercial'); assert.equal(policy.monetization, 'none');
  const wrong = {none: null, 'before the moment': {...SALE, opens: '2027-03-01T10:01-08:00'}, 'no moment': {...SALE, opens: undefined}, 'a day for the moment': {...SALE, opens: '2027-02-20'}, 'no seats': {...SALE, seats: 0}, 'seats as text': {...SALE, seats: '3'}, 'half a seat': {...SALE, seats: 2.5}, 'seats missing': {...SALE, seats: undefined},
    'told past the seats': {...SALE, tell_at: 4}, 'tell_at missing': {...SALE, tell_at: undefined}, 'no refund day': {...SALE, full_refund_until: null}, 'no such day': {...SALE, full_refund_until: '2027-02-30'}, 'one key more': {...SALE, currency: 'usd'}, 'no plans': {...SALE, plans: []}, 'one wrong plan': {...SALE, plans: [FOUNDING, {...PASS, price: '11'}]},
    'the annual plan alone': {...SALE, plans: [ANNUAL]}, 'not from today': {...SALE, plans: [{...FOUNDING, from: TUE}]}, 'cut off': JSON.stringify(SALE).slice(0, -1)};
  for (const [name, sale] of Object.entries(wrong)) await t.test(name, async t => {
    const s = await planWorld(t, at(MON, 10), {sale}); s.person('ann'); s.phone('ann'); const trip = await s.trip('ann', THU);
    assert.equal((await s.call('ann', 'GET', `/offer?trip=${trip}`)).status, 404); assert.equal((await s.join('ann', trip)).status, 404);
    const r = await s.call('ann', 'POST', '/plan/pay', new URLSearchParams({trip, plan: 'founding', seen: 'x', agree: 'yes', new: 'yes'})); assert.equal(r.status, 404);
    assert.equal(s.bank.writes.length, 0); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_order').get().n, 0);
    await s.run(at(WED, 19)); assert.deepEqual(s.kinds('ann', trip), ['first', 'evening'], 'his free trip is watched as before');
  });
  await t.test('without Stripe\'s secrets', async t => { const s = await planWorld(t, at(MON, 10), {keys: false}); s.person('ann'); assert.equal((await s.join('ann', await s.trip('ann', THU))).status, 404); assert.equal((await s.hook({})).status, 404); });
  await t.test('without the free limits', async t => { const s = await planWorld(t, at(MON, 10), {limits: null}); s.person('ann'); assert.equal((await s.join('ann', await s.trip('ann', THU))).status, 404); });
  await t.test('taken down after a sale: he stays a member, and the button works', async t => {
    const s = await planWorld(t, at(MON, 10)); s.person('ann'); await s.member('ann', THU); delete s.env.TRIP_OFFER;
    assert.ok(await covered(s, 'ann')); assert.equal((await s.list('ann')).next_trip.cover, 'member'); await s.refund('ann'); assert.deepEqual(s.back(), [7700]);
  });
});
