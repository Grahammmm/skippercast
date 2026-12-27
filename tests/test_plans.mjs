// K-12: paid plans, places, refunds and the end of cover, on the real Worker app with a memory database and the billing module's fake Stripe (tests/helpers/plan-world.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import {ANNUAL, at, FOUNDING, HOUR, MINUTE, OWN, PASS, planWorld, SALE, saved, TICK} from './helpers/plan-world.mjs';

const {plugs} = await import('../server/trip-plugs.ts');
const {coverageOf, dayEnd, unusedCents} = await import('../server/coverage.ts');
const {saleTerms} = await import('../server/sale.ts');
const {billingOf, onSale, stopService, takesKey} = await import('../server/plans.ts');
const {callStripe} = await import('../server/billing/stripe.ts');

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
    assert.match(s.notes('ann')[0].words, /couldn't give you a place.*full \$77\.00 goes back/); assert.equal(s.notes('ann').length, 1); assert.match(s.notes('pat')[0].words, /You're covered/);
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
  assert.deepEqual(s.back().sort((a, b) => a - b), [614, 7027]); assert.match(s.notes('ann').at(-1).words, /We send \$6\.14 back/); assert.match(s.notes('pat').at(-1).words, /\$70\.27/);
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

test('3. The free first trip goes on in full after a chargeback, and its message says so.', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.phone('ann'); s.wind = () => 5;
  const first = saved(await s.save('ann', THU)); await s.member('ann', THU); const next = saved(await s.save('ann', FRI)); await s.run(at(WED, 12));
  await s.hook(s.bank.dispute(s.payment('ann'), 'needs_response')); await s.deliver(); await s.run(at(WED, 13));
  const said = id => s.sql.prepare("SELECT message FROM alert_events WHERE kind='ended' AND trip_id=?").get(id).message;
  assert.match(said(first), /^Your plan no longer covers .*It goes on as your free first trip, and we still check it against your limits\. Any earlier call is withdrawn until our next message\.$/);
  assert.match(said(next), /^We're no longer checking your limits for /);
  // The next check brings the new call, also when the forecast is the same.
  assert.deepEqual(s.kinds('ann', first), ['first', 'ended', 'first']); await s.run(at(WED, 19)); assert.deepEqual(s.kinds('ann', first), ['first', 'ended', 'first', 'evening']);
  assert.match(s.sql.prepare('SELECT last_assessment AS a FROM trips WHERE id=?').get(first).a, /within/);
});

test('4. No price, key or date of sale is in the repository; without the setting nothing can be bought and nothing else changes.', async t => {
  const {readFileSync, readdirSync} = await import('node:fs'), root = new URL('../', import.meta.url);
  const files = [...readdirSync(new URL('server/', root)), ...readdirSync(new URL('server/routes/', root)).map(n => 'routes/' + n)].filter(n => /^(plan|sale|offer|cover|port-news|routes\/(plan|offer|full))/.test(n));
  assert.ok(files.length >= 10);
  for (const name of files) assert.doesNotMatch(readFileSync(new URL('server/' + name, root), 'utf8').replace(/\$\{/g, ''), /\$\d|\b(sk|rk|whsec)_(test|live)?_?[A-Za-z0-9]{8}|2027-0[2-9]-\d\d/, name);
  const policy = JSON.parse(readFileSync(new URL('deployments/production.json', root), 'utf8')); assert.equal(policy.source_use, 'noncommercial'); assert.equal(policy.monetization, 'none');
  const wrong = {none: null, 'before the moment': {...SALE, opens: '2027-03-01T10:01-08:00'}, 'no moment': {...SALE, opens: undefined}, 'a day for the moment': {...SALE, opens: '2027-02-20'}, 'no seats': {...SALE, seats: 0}, 'seats as text': {...SALE, seats: '3'}, 'half a seat': {...SALE, seats: 2.5}, 'seats missing': {...SALE, seats: undefined},
    'told past the seats': {...SALE, tell_at: 4}, 'tell_at missing': {...SALE, tell_at: undefined}, 'no refund day': {...SALE, full_refund_until: null}, 'no such day': {...SALE, full_refund_until: '2027-02-30'}, 'one key more': {...SALE, currency: 'usd'}, 'no plans': {...SALE, plans: []}, 'one wrong plan': {...SALE, plans: [FOUNDING, {...PASS, price: '11'}]},
    'not from today': {...SALE, plans: [{...FOUNDING, from: TUE}]}, 'cut off': JSON.stringify(SALE).slice(0, -1),
    // The pass has 90 days and the annual plan 12 months, and nothing else.
    ...Object.fromEntries(['P1D', 'P89D', 'P91D', 'P090D', 'p90d', 'P3M', 90].map(ends => [`a pass of ${ends}`, {...SALE, plans: [FOUNDING, {...PASS, ends}]}])), ...Object.fromEntries(['P1M', 'P11M', 'P24M', 'P1Y', 'P365D'].map(ends => [`an annual plan of ${ends}`, {...SALE, plans: [FOUNDING, {...ANNUAL, ends}]}]))};
  for (const [name, sale] of Object.entries(wrong)) await t.test(name, async t => {
    const s = await planWorld(t, at(MON, 10), {sale}); s.person('ann'); s.phone('ann'); const trip = await s.trip('ann', THU);
    assert.equal((await s.call('ann', 'GET', `/offer?trip=${trip}`)).status, 404); assert.equal((await s.join('ann', trip)).status, 404);
    const r = await s.call('ann', 'POST', '/plan/pay', new URLSearchParams({trip, plan: 'founding', seen: 'x', agree: 'yes', new: 'yes'})); assert.equal(r.status, 404);
    assert.equal(s.bank.writes.length, 0); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_order').get().n, 0);
    await s.run(at(WED, 19)); assert.deepEqual(s.kinds('ann', trip), ['first', 'evening'], 'his free trip is watched as before');
    // These two are on sale by Tuesday. With all the others Stripe isn't even read.
    if (!['before the moment', 'not from today'].includes(name)) assert.deepEqual(s.asked, []);
  });
  await t.test('without Stripe\'s secrets', async t => { const s = await planWorld(t, at(MON, 10), {keys: false}); s.person('ann'); assert.equal((await s.join('ann', await s.trip('ann', THU))).status, 404); assert.equal((await s.hook({})).status, 404); });
  await t.test('without the free limits', async t => { const s = await planWorld(t, at(MON, 10), {limits: null}); s.person('ann'); assert.equal((await s.join('ann', await s.trip('ann', THU))).status, 404); });
  await t.test('taken down after a sale: he stays a member, and the button works', async t => {
    const s = await planWorld(t, at(MON, 10)); s.person('ann'); await s.member('ann', THU); delete s.env.TRIP_OFFER;
    assert.ok(await covered(s, 'ann')); assert.equal((await s.list('ann')).next_trip.cover, 'member'); await s.refund('ann'); assert.deepEqual(s.back(), [7700]);
  });
});

// ---- cover --------------------------------------------------------------------------------------------------------------

test('cover runs from the payment to midnight Pacific at the end of the last day, also over the change of the clocks', async t => {
  for (const [plan, paid, end, last] of [
    // The clocks go forward on March 14, 2027 and back on November 7. 90 days after March 1 is May 30.
    ['pass', at(MON, 10), at('2027-05-31', 0, 0, '-07:00'), '2027-05-30'], ['pass', at('2027-03-13', 23, 59), at('2027-06-12', 0, 0, '-07:00'), '2027-06-11'], ['pass', at('2027-03-14', 0), at('2027-06-13', 0, 0, '-07:00'), '2027-06-12'],
    ['pass', at('2027-08-20', 12, 0, '-07:00'), at('2027-11-19', 0), '2027-11-18'], ['founding', at(MON, 10), at('2028-06-01', 0, 0, '-07:00'), '2028-05-31'], ['founding', at('2027-04-30', 23, 0, '-07:00'), at('2028-06-01', 0, 0, '-07:00'), '2028-05-31']])
    await t.test(`${plan}, ${new Date(paid).toISOString()}`, async t => {
      // The pass is offered beside the founding plan, so that one is on sale all year here.
      const s = await planWorld(t, paid, {sale: {...SALE, plans: [{...FOUNDING, until: '2027-12-31'}, PASS]}}); s.person('ann'); const {order} = await s.member('ann', last.startsWith('2028') ? new Date(paid + 3 * 24 * HOUR).toISOString().slice(0, 10) : new Date(paid + 2 * 24 * HOUR).toISOString().slice(0, 10), plan);
      const cover = now => coverageOf(s.env, 'ann', now);
      assert.equal((await cover(paid - 1)).covered, null); assert.deepEqual((await cover(paid)).covered, {order: order.id, plan, from: paid, until: end, since: paid, last, stops: false, renews: false});
      assert.ok((await cover(end - 1)).covered); assert.deepEqual(await cover(end), {covered: null, ended: {order: order.id, plan, at: end, why: 'end of the plan'}, breaks: []});
    });
  assert.equal(dayEnd('2027-03-14') - dayEnd('2027-03-13'), 23 * HOUR); assert.equal(dayEnd('2027-11-07') - dayEnd('2027-11-06'), 25 * HOUR);
});

test('the days that are paid back: a day that he had to its midnight is used, the day on which we stop is not', () => {
  const paidAt = at(MON, 10), given = {price: 1105, paidAt, last: '2027-05-30'};
  // Stopped at once on the day he paid: 90 of 90. At midnight after March 2: 89 of 90, 1092.7…, up. On March 2 at noon: that day isn't used. On the last day: one day. After it: nothing.
  for (const [endsAt, back] of [[at(MON, 15), 1105], [dayEnd(TUE), 1093], [at(TUE, 12), 1105], [at('2027-05-30', 12, 0, '-07:00'), 13], [dayEnd('2027-05-30'), 0]]) assert.equal(unusedCents({...given, endsAt}), back);
});

test('the free year of an account from before 2027 ends with its message, and it can buy nothing until then', async t => {
  const s = await planWorld(t, at('2027-12-30', 10), {sale: {...SALE, plans: [{...PASS}]}}); s.person('old', '2026-12-31T23:59:59-08:00'); s.phone('old');
  const [first, second] = [saved(await s.save('old', '2028-01-02', {carries: 'ends', last_day: '2027-12-31'})), saved(await s.save('old', '2028-01-03', {carries: 'ends', last_day: '2027-12-31'}))];
  assert.equal((await covered(s, 'old')).order, null); assert.equal((await s.join('old', first, 'pass')).status, 404);
  await s.run(at('2027-12-31', 23, 45)); assert.equal(s.ends('old').length, 0);
  await s.run(at('2028-01-01', 6)); assert.deepEqual(s.ends('old').map(r => r.trip_id), [first, second]); assert.equal(await covered(s, 'old'), null);
});

// ---- the browser and Stripe are not believed --------------------------------------------------------------------------------

test('plan, price and account come from us, whatever the browser sends', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.person('pat'); const trip = await s.trip('ann', THU), his = await s.trip('pat', THU);
  for (const [name, more, status] of [['the annual plan', {plan: 'annual'}, 404], ['the pass before "Not now"', {plan: 'pass'}, 404], ['no plan', {plan: 'constructor'}, 404], ['the trip of somebody else', {trip: his}, 404], ['a box not ticked', {agree: ''}, 400], ['the other box', {new: ''}, 400], ['a page from before a change', {seen: 'f'.repeat(24)}, 409]]) {
    const r = await s.pay('ann', trip, 'founding', more); assert.equal(r.status, status, name); assert.equal(r.url, null, name);
  }
  assert.equal((await s.call('ann', 'POST', '/plan/pay', new URLSearchParams({trip, plan: 'founding', seen: 'x', agree: 'yes', new: 'yes'}), {'Sec-Fetch-Site': 'cross-site', Origin: 'https://example.com'})).status, 403);
  assert.equal((await s.call(null, 'GET', `/plan/join?plan=founding&trip=${trip}`)).status, 401); assert.equal(s.bank.writes.length, 0);
  const page = await s.join('ann', trip); assert.doesNotMatch(page.text, /<input[^>]*checked/, 'the boxes are not ticked'); assert.match(page.text, /\$77/); assert.match(page.text, /never renews/); assert.match(page.text, /before January 1, 2027/);
  const r = await s.pay('ann', trip, 'founding', {price: '1', amount: '1', account: 'pat', seats: '99'}); assert.ok(r.url);
  assert.deepEqual(s.bank.all('checkout.session').map(p => p.amount_total), [7700]); assert.equal(s.order('ann').account, 'ann'); assert.equal(s.order('pat'), undefined);
  const agreed = {...s.sql.prepare('SELECT account,version,words,language,agreed_at,closed_at FROM plan_consent').get()}; assert.match(agreed.words, /You pay \$77 once[\s\S]*\[x\] No, I had no account before 2027/); assert.deepEqual([agreed.account, agreed.language, agreed.version, agreed.closed_at], ['ann', 'en', '2027-02', null]); assert.equal(Date.parse(agreed.agreed_at), s.now);
  await s.hook(s.bank.finishPage(r.url)); assert.ok(await covered(s, 'ann'));
  // The refund of somebody else, and his receipt.
  await s.call('pat', 'POST', '/plan/refund', new URLSearchParams({order: s.order('ann').id})); assert.deepEqual(s.back(), []); assert.equal((await s.call('pat', 'GET', `/plan/done?order=${s.order('ann').id}`)).status, 404); assert.doesNotMatch((await s.call('pat', 'GET', '/plan')).text, /\$77/);
  assert.equal((await s.pay('ann', trip)).status, 404, 'covered already: there is no offer');
});

test('Stripe\'s calls: forged, old, for the other product, for an order nobody knows, and lost', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); const {url} = await s.pay('ann', await s.trip('ann', THU)), event = s.bank.finishPage(url);
  for (const how of [{by: 'somebody else'}, {at: s.now - HOUR}, {signed: {other: true}}]) assert.equal((await s.hook(event, how)).status, 400);
  assert.equal(await covered(s, 'ann'), null);
  const other = s.bank.make('pi', 'payment_intent', {status: 'succeeded', amount: 5000, currency: 'usd', metadata: {product: 'another'}}); assert.equal((await s.hook(s.bank.event('payment_intent.succeeded', other))).status, 200); assert.deepEqual(s.told, [], 'not ours');
  // Its event never comes: the hourly look finds it, once.
  await s.tick(at(MON, 11)); assert.ok(await covered(s, 'ann')); assert.equal(s.notes('ann').length, 1); await s.hook(event); assert.equal(s.notes('ann').length, 1); assert.equal(s.places(), 1);
  // The bank takes the money back and that event is lost too: only the hourly look goes through what is paid.
  s.bank.dispute(s.payment('ann'), 'needs_response'); await s.tick(at(MON, 11, 45)); assert.ok(await covered(s, 'ann'), 'not known yet'); await s.tick(at(MON, 12)); assert.equal(await covered(s, 'ann'), null);
  // Our order is gone, as after a restore: Graham hears of the money, and nothing else happens.
  s.person('pat'); const his = await s.pay('pat', await s.trip('pat', THU)); s.sql.prepare("DELETE FROM plan_order WHERE account='pat'").run(); await s.hook(s.bank.finishPage(his.url)); await s.tick(at(MON, 12, 15));
  assert.equal(s.told.filter(w => /an order we don't know/.test(w)).length, 1); assert.deepEqual(s.back(), []); assert.equal(await covered(s, 'pat'), null);
});

test('a pass retried 16 minutes after consent shares one checkout with the paused tab', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); const trip = await s.trip('ann', THU);
  s.sql.prepare("INSERT INTO offer_answer(owner,trip_id,at) VALUES('ann',?,'x')").run(trip);
  let retry;
  const held = s.heldAfter(/^INSERT INTO plan_consent/, async () => {
    assert.equal(s.bank.all('checkout.session').length, 0);
    s.set(s.now + 16 * MINUTE); retry = await s.pay('ann', trip, 'pass');
  });
  const first = await s.pay('ann', trip, 'pass');
  assert.ok(held()); assert.ok(retry.url);
  assert.equal(s.bank.all('checkout.session').length, 1, 'one provider session even after the first tab resumes');
  assert.equal(first.url, retry.url);
  assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_order').get().n, 1);
  assert.equal(s.sql.prepare('SELECT COUNT(DISTINCT order_id) AS n FROM plan_consent').get().n, 1);
});

test('Stripe can\'t be reached: "try again in an hour", and nothing is charged twice', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); const trip = await s.trip('ann', THU);
  s.bank.down(true); const r = await s.pay('ann', trip); assert.equal(r.status, 503); assert.match(r.text, /Try again in an hour/);
  s.bank.down(false); s.set(at(MON, 11)); const {url, text} = await s.pay('ann', trip); assert.ok(url, text); assert.equal((await s.pay('ann', trip)).url, url, 'the same page again');
  await s.hook(s.bank.finishPage(url)); assert.equal(s.bank.all('payment_intent').length, 1); assert.equal(s.places(), 1); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_order').get().n, 1);
});

// ---- money back ---------------------------------------------------------------------------------------------------------------

test('the button: two taps are one refund, until the date in the setting or 30 days after he paid', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.person('pat'); await s.member('ann', THU); assert.equal(s.order('ann').refund_until, '2027-05-15');
  await Promise.all([s.refund('ann'), s.refund('ann'), s.refund('ann')]); assert.deepEqual(s.back(), [7700]); assert.equal(await covered(s, 'ann'), null); assert.equal(s.places(), 0); const after = (await s.call('ann', 'GET', '/plan')).text; assert.match(after, /You have no plan/); assert.doesNotMatch(after, /You&#39;re covered|a button on this page/, 'nothing there says that he is covered');
  s.set(at('2027-04-30', 12, 0, '-07:00')); await s.member('pat', '2027-05-02'); assert.equal(s.order('pat').refund_until, '2027-05-30');
  s.set(at('2027-05-31', 0, 0, '-07:00')); assert.match((await s.call('pat', 'GET', '/plan')).text, /time for a full refund is over/); await s.refund('pat'); assert.deepEqual(s.back(), [7700]); assert.ok(await covered(s, 'pat'));
  s.set(at('2027-05-30', 23, 59, '-07:00')); await s.refund('pat'); assert.deepEqual(s.back(), [7700, 7700]);
});

test('Stripe turns a refund down: for us he is refunded, and Graham is told that the money is owed', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); await s.member('ann', THU); await s.refund('ann'); assert.equal(await covered(s, 'ann'), null);
  const [refund] = s.bank.all('refund'); refund.status = 'failed'; refund.failure_reason = 'expired_or_canceled_card'; await s.hook(s.bank.event('refund.failed', refund)); await s.tick(at(MON, 10, 15));
  assert.equal(await covered(s, 'ann'), null); assert.equal(s.told.filter(w => /still owe the money: \$77\.00/.test(w)).length, 1); assert.equal(s.places(), 0);
});

test('an account that is exempt, or has a plan already, gets its money back at once and hears why', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); const {url} = await s.pay('ann', await s.trip('ann', THU));
  s.sql.prepare("UPDATE users SET created_at='2026-11-01T00:00:00.000Z' WHERE id='ann'").run(); await s.hook(s.bank.finishPage(url));
  assert.deepEqual(s.back(), [7700]); assert.match(s.notes('ann')[0].words, /from before January 1, 2027, so everything is free/); assert.equal((await covered(s, 'ann')).order, null, 'the free year goes on'); assert.equal(s.places(), 0); assert.equal(s.ends('ann').length, 0);
});

test('an account that closes: its place is free, the full price goes back while the button would give it, and what he agreed to stays without his name', async t => {
  const s = await planWorld(t, at(MON, 10)); for (const who of ['ann', 'pat', 'kim']) s.person(who); await s.member('ann', THU); const {url} = await s.pay('kim', await s.trip('kim', THU));
  const close = async who => { const asked = await s.call(who, 'DELETE', '/api/privacy', {confirmed: true}); return asked.status === 409 ? s.call(who, 'DELETE', '/api/privacy', {confirmed: true, closing: asked.json.closing.yes}) : asked; };
  for (const who of ['ann', 'kim']) assert.equal((await close(who)).status, 200);
  assert.deepEqual(s.back(), [7700]); assert.equal(s.places(), 0);
  const kept = s.sql.prepare('SELECT account,closed_at FROM plan_consent').all(); assert.equal(kept.length, 2); for (const row of kept) { assert.match(row.account, /^closed-/); assert.ok(row.closed_at); }
  assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM plan_message WHERE account IS NOT NULL").get().n, 0);
  // She had Stripe's page open, and pays on it all the same.
  await s.hook(s.bank.finishPage(url)); await s.tick(at(MON, 10, 45)); assert.deepEqual(s.back(), [7700, 7700]);
  s.set(at('2027-04-20', 10, 0, '-07:00')); await s.member('pat', '2027-04-22'); s.set(at('2027-06-01', 10, 0, '-07:00')); assert.equal((await close('pat')).status, 200); await s.tick(); assert.equal(s.back().length, 2, 'the time of the button is over: nothing goes back'); assert.equal(s.places(), 0);
});

test('we end the service: who may, and the two cases without notice', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.person('boss'); await s.member('ann', THU); s.set(at(TUE, 12));
  const end = (who, body) => s.call(who, 'POST', '/api/plans/end', body);
  assert.equal((await end('boss', {last_day: '2027-04-10', reason: 'made up'})).status, 404); s.sql.prepare("UPDATE users SET role='admin' WHERE id='boss'").run(); s.env.FLEET_ENABLED = 'true';
  assert.equal((await end('ann', {last_day: '2027-04-10', reason: 'made up'})).status, 404); assert.equal((await end(null, {last_day: '2027-04-10', reason: 'made up'})).status, 404);
  for (const body of [{reason: 'made up'}, {last_day: '2027-04-10'}, {last_day: '2027-04-10', reason: ' '}, {last_day: '2027-03-20', reason: 'made up'}, {last_day: '2027-02-31', reason: 'made up'}, {at_once: true, reason: 'made up'}, {at_once: true, case: 'tired', reason: 'made up'}, {last_day: '2027-04-10', at_once: true, case: 'alerts missed', reason: 'made up'}]) assert.equal((await end('boss', body)).status, 400, JSON.stringify(body));
  assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_stop').get().n, 0);
  const r = await end('boss', {at_once: true, case: 'alerts missed', reason: 'made up'}); assert.equal(r.status, 200, r.text); assert.equal(await covered(s, 'ann'), null);
  // Stopped on March 2 at noon, so that day isn't used: all 457 of the 457 days.
  assert.deepEqual(s.back(), [7700]); const row = s.sql.prepare('SELECT reason,case_name,by_admin FROM plan_stop').get(); assert.deepEqual({...row}, {reason: 'made up', case_name: 'alerts missed', by_admin: 'boss'});
});

// ---- the end of cover, trip by trip ------------------------------------------------------------------------------------------------

test('somebody without a phone, an email or a number finds it in the app', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); const {trip} = await s.member('ann', THU); await s.run(at(TUE, 10));
  const stored = () => s.sql.prepare('SELECT last_assessment AS a FROM trips WHERE id=?').get(trip).a; assert.match(stored(), /within/); await s.refund('ann'); await s.deliver(); assert.equal(stored(), null, 'the call is withdrawn there too');
  const list = await s.list('ann'); assert.equal(list.events.filter(e => e.trip_id === trip && /^Your plan no longer covers/.test(e.message)).length, 1); assert.equal(s.ends('ann').length, 0); assert.match((await s.call('ann', 'GET', '/plan')).text, /goes back to your card/);
});

test('two trips that overlap when cover ends: no apology and no remedy for what was due while the second had no turn, in both orders', async t => {
  for (const order of [['one', 'two'], ['two', 'one']]) await t.test(order.join(' before '), async t => {
    const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.phone('ann'); await s.member('ann', TUE); const ids = {}, hours = {one: [6, 13], two: [11, 17]};
    for (const which of order) { const [start_hour, end_hour] = hours[which]; ids[which] = saved(await s.save('ann', THU, {start_hour, end_hour})); }
    await s.run(at(WED, 12)); await s.refund('ann'); await s.deliver(); assert.deepEqual(s.ends('ann').map(r => r.trip_id), [ids.one, ids.two]);
    await s.run(at(FRI, 6));
    for (const id of Object.values(ids)) { const kinds = s.kinds('ann', id); assert.ok(!kinds.includes('missed'), `${kinds}`); assert.equal(kinds.filter(k => k === 'ended').length, 1); for (const once of ['evening', 'morning', 'first']) assert.ok(kinds.filter(k => k === once).length <= (once === 'first' ? 2 : 1), `${kinds}`); }
    assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE kind='missed-final'").get().n, 0); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM trip_remedy').get().n, 0);
  });
});

test('a Worker that stops anywhere in a refund leaves nothing undone and does nothing twice', async t => {
  let cases = 0;
  for (let stop = 1; stop <= 60; stop++) {
    let done = false;
    await t.test(`after ${stop} calls`, async t => {
      const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.phone('ann'); await s.member('ann', THU); saved(await s.save('ann', FRI)); s.set(at(TUE, 10));
      const {prepare, batch} = s.env.DB; let left = stop; const count = () => { if (--left < 0) throw Error('stopped'); };
      s.env.DB.batch = list => { count(); return batch(list); };
      s.env.DB.prepare = sql => { const q = prepare(sql); for (const name of ['first', 'all', 'run']) { const was = q[name]; q[name] = function () { count(); return was.call(this); }; } return q; };
      await s.refund('ann').catch(() => {}); done = left > 0; Object.assign(s.env.DB, {prepare, batch}); cases++;
      const pressed = s.order('ann').refund_all_at !== null; if (!pressed) await s.refund('ann');
      for (const minute of [15, 30, 45, 60]) await s.tick(at(TUE, 10, minute));
      assert.deepEqual(s.back(), [7700]); assert.equal(s.ends('ann').length, 2); assert.equal(s.notes('ann').filter(n => n.stage === 'refund').length, 1); assert.equal(s.places(), 0); assert.equal(await covered(s, 'ann'), null);
    });
    if (done) break;
  }
  t.diagnostic(`${cases} places to stop`); assert.ok(cases > 10);
});

test('"Full for now" says no number, takes an address only with a sender, and Graham hears once that places run out', async t => {
  const s = await planWorld(t, at(MON, 10), {sale: {...SALE, seats: 2, tell_at: 1}}); for (const who of ['ann', 'pat', 'kim']) s.person(who); await s.member('ann', THU); await s.tick(at(MON, 10, 15)); await s.member('pat', THU); await s.tick(at(MON, 10, 30));
  assert.deepEqual(s.told, ['1 of 2 places are taken. More places need your word: the number is in the setting.']);
  const trip = await s.trip('kim', THU); for (const r of [await s.join('kim', trip), await s.call('kim', 'GET', `/offer?trip=${trip}&lang=en`)]) { assert.match(r.text, /Full for now/); assert.doesNotMatch(r.text, /type="email"|\b2 (of|places)|\$/); }
  assert.equal((await s.call('kim', 'POST', '/plan/seat', new URLSearchParams({email: 'kim@example.com'}))).status, 404); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM port_news').get().n, 0);
  await s.refund('pat'); assert.ok((await s.pay('kim', trip)).url, 'his place is hers at once');
});

// ---- the first review of the whole ---------------------------------------------------------------------------------------------------

/** A Worker that stops where the end of cover would be written down: from there on nothing of this call works. */
const stopsBeforeTheEnds = async (s, run) => {
  const {prepare, batch} = s.env.DB; let stopped = false; const going = () => { if (stopped) throw Error('stopped'); };
  s.env.DB.prepare = sql => { stopped ||= /LEFT JOIN plan_lapse/.test(sql); going(); return prepare(sql); }; s.env.DB.batch = list => { going(); return batch(list); };
  await run().catch(() => {}); Object.assign(s.env.DB, {prepare, batch}); assert.ok(stopped);
};

test('a chargeback that is won before anybody was told: no message that cover ended, and the break excuses a missed message only where its end was written down', async t => {
  for (const [name, written, won, kinds, owed] of [
    ['an evening message was due meanwhile', false, at(WED, 20), ['first', 'missed', 'evening', 'morning'], 1],
    ['none was due meanwhile', false, at(WED, 16), ['first', 'evening', 'morning'], 0],
    ['its end was written down and told', true, at(WED, 20), null, 0]])
    await t.test(name, async t => {
      const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.phone('ann'); const {trip} = await s.member('ann', THU); await s.run(at(TUE, 12)); assert.deepEqual(s.kinds('ann', trip), ['first']);
      // The bank takes the money on Wednesday at 3 pm. After that no timer runs until the bank has decided for us.
      s.set(at(WED, 15)); const said = s.bank.dispute(s.payment('ann'), 'needs_response');
      if (written) { await s.hook(said); await s.deliver(); } else await stopsBeforeTheEnds(s, () => s.hook(said));
      assert.equal(await covered(s, 'ann'), null); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_lapse').get().n, Number(written));
      const dispute = s.bank.get(said.data.object.id); dispute.status = 'won'; s.set(won); await s.hook(s.bank.event('charge.dispute.closed', dispute)); assert.ok(await covered(s, 'ann'));
      await s.run(at(THU, 14)); if (kinds) assert.deepEqual(s.kinds('ann', trip), kinds); else assert.ok(!s.kinds('ann', trip).includes('missed')); assert.equal(s.ends('ann').length, Number(written));
      assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM trip_remedy WHERE remedy='renewal 30 days later'").get().n, owed);
    });
});

test('an evening message that was missed before cover ended is still owed, with the 30 days, whether cover comes back or not', async t => {
  for (const back of [true, false]) for (const free of [true, false]) await t.test(`${back ? 'it comes back' : 'it stays ended'}, ${free ? 'the free first trip' : 'another trip'}`, async t => {
    const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.phone('ann'); s.wind = () => 5; const {trip: first} = await s.member('ann', free ? THU : TUE), trip = free ? first : saved(await s.save('ann', THU));
    await s.run(at(WED, 12)); assert.deepEqual(s.kinds('ann', trip), ['first']);
    // No timer from 5 to 7:15 pm: the evening message is missed. Then the bank takes the money, and that is written down.
    s.set(at(WED, 19, 15)); const said = s.bank.dispute(s.payment('ann'), 'needs_response'); await s.hook(said); await s.deliver();
    if (back) { const dispute = s.bank.get(said.data.object.id); dispute.status = 'won'; s.set(at(WED, 21)); await s.hook(s.bank.event('charge.dispute.closed', dispute)); assert.ok(await covered(s, 'ann')); }
    await s.run(at(THU, 14)); assert.equal(s.kinds('ann', trip).filter(k => k === 'missed').length, 1, s.kinds('ann', trip).join());
    assert.deepEqual(s.sql.prepare('SELECT trip_id,remedy FROM trip_remedy').all().map(r => ({...r})), [{trip_id: trip, remedy: 'renewal 30 days later'}]);
  });
});

test('a morning message that was missed before cover ended is owed too, on a trip that carries warnings only after it', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.phone('ann'); s.wind = () => 5; await s.member('ann', TUE); const trip = saved(await s.save('ann', THU));
  await s.run(at(WED, 23)); assert.deepEqual(s.kinds('ann', trip), ['first', 'evening']);
  // No timer from 11 pm to 5:15 am: the message of 4 am is missed. Then the bank takes the money.
  s.set(at(THU, 5, 15)); await s.hook(s.bank.dispute(s.payment('ann'), 'needs_response')); await s.deliver(); await s.run(at(THU, 9)); assert.equal(await s.cover('ann', trip), 'free');
  assert.equal(s.kinds('ann', trip).filter(k => k === 'missed').length, 1, s.kinds('ann', trip).join()); assert.ok(!s.kinds('ann', trip).includes('morning'));
  assert.deepEqual(s.sql.prepare('SELECT trip_id,remedy FROM trip_remedy').all().map(r => ({...r})), [{trip_id: trip, remedy: 'renewal 30 days later'}]);
});

test('more than five hundred trips of one person: each is told when cover ends, for the second time too', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('zoe'); const {trip} = await s.member('zoe', THU), row = s.sql.prepare('SELECT * FROM trips WHERE id=?').get(trip), keys = Object.keys(row);
  const put = s.sql.prepare(`INSERT INTO trips(${keys}) VALUES(${keys.map(() => '?')})`); for (let i = 1; i < 1200; i++) put.run(...Object.values({...row, id: 'made-up-' + i, page_id: null}));
  const {noteEnds} = await import('../server/cover-end.ts'), told = () => s.sql.prepare("SELECT COUNT(DISTINCT trip_id) AS n FROM alert_events WHERE kind='ended'").get().n;
  for (const round of [0, 1]) {
    s.sql.exec("DELETE FROM alert_events; DELETE FROM job_state WHERE key LIKE 'plans.ends.%'"); s.sql.prepare("UPDATE plan_order SET ended_at=?,ended_why='refund'").run(s.now + HOUR + round);
    for (let runs = 0; runs < 8; runs++) await noteEnds(s.env, s.now + 2 * HOUR + runs * 15 * MINUTE, null); assert.equal(told(), 1200, 'round ' + round);
  }
});

test('nobody stays behind five hundred others when cover ends', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('zoe'); s.phone('zoe'); const {trip} = await s.member('zoe', THU), row = s.sql.prepare('SELECT * FROM trips WHERE id=?').get(trip), bought = s.sql.prepare('SELECT * FROM plan_order').get();
  const put = (table, r) => s.sql.prepare(`INSERT INTO ${table}(${Object.keys(r)}) VALUES(${Object.keys(r).map(() => '?')})`).run(...Object.values(r));
  // Fifty-one people whose cover ended long ago, with ten trips ahead each. For half of them that was written down.
  for (let i = 0; i < 51; i++) {
    const who = 'ann' + String(i).padStart(2, '0'); s.person(who); put('plan_order', {...bought, id: 'made-up-' + i, account: who, ended_at: s.now - HOUR, ended_why: 'refund'});
    for (let j = 0; j < 10; j++) { const id = `made-up-${i}-${j}`; put('trips', {...row, id, owner: who, page_id: null, created_at: new Date(s.now + HOUR).toISOString()}); if (i % 2) put('plan_lapse', {trip_id: id, owner: who, at: s.now - HOUR, seen: s.now - HOUR}); }
  }
  const {noteEnds} = await import('../server/cover-end.ts'), told = () => s.sql.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE owner='zoe' AND kind='ended'").get().n;
  for (const written of [false, true]) {
    // Her second end: the first one is written down already.
    if (written) { s.sql.exec("DELETE FROM alert_events WHERE owner='zoe'"); s.sql.prepare("UPDATE plan_lapse SET at=at-1 WHERE owner='zoe'").run(); }
    s.sql.prepare("UPDATE plan_order SET ended_at=?,ended_why='refund' WHERE account='zoe'").run(s.now + 2 * HOUR + Number(written));
    let runs = 0; for (; !told() && runs < 60; runs++) { let owners = 0; await noteEnds(s.env, s.now + 3 * HOUR + runs * 15 * MINUTE, null, () => ++owners <= 10); }
    assert.ok(told() === 1, `not after ${runs} runs`); assert.ok(runs <= 14, String(runs));
  }
});

test('the same for somebody who has only the app', async t => {
  for (const written of [false, true]) await t.test(written ? 'written down: no apology' : 'not written down: the app says that we missed it', async t => {
    const s = await planWorld(t, at(MON, 10)); s.person('ann'); await s.member('ann', THU); await s.run(at(TUE, 12)); s.set(at(WED, 15)); const said = s.bank.dispute(s.payment('ann'), 'needs_response');
    if (written) { await s.hook(said); await s.deliver(); } else await stopsBeforeTheEnds(s, () => s.hook(said));
    const dispute = s.bank.get(said.data.object.id); dispute.status = 'won'; s.set(at(THU, 5)); await s.hook(s.bank.event('charge.dispute.closed', dispute)); await s.run(at(THU, 14));
    const kinds = s.said('ann').map(e => e.kind); assert.equal(kinds.filter(k => k === 'missed-final').length, Number(!written), `${kinds}`); assert.equal(kinds.filter(k => k === 'ended').length, Number(written));
  });
});

test('a payment that we hear of late counts from when we heard of it, and never gives him a day less than the terms', async t => {
  // The refund day of the setting is over early here, so the 30 days count.
  const sale = {...SALE, full_refund_until: '2027-03-10'};
  for (const [name, opened, paid, heard, last, back] of [
    ['heard before midnight', at(MON, 23, 40), at(MON, 23, 50), at(MON, 23, 59), '2027-05-30', '2027-03-31'],
    ['paid before midnight, found by the look after it', at(MON, 23, 40), at(MON, 23, 50), at(TUE, 0), '2027-05-31', '2027-04-01'],
    ['paid after midnight', at(MON, 23, 40), at(TUE, 0, 5), at(TUE, 0, 6), '2027-05-31', '2027-04-01'],
    ['its page had to close before midnight, so he paid before it', at(MON, 22, 30), at(MON, 22, 40), at(TUE, 0), '2027-05-30', '2027-03-31']])
    await t.test(name, async t => {
      const s = await planWorld(t, opened, {sale}); s.person('ann'); const trip = await s.trip('ann', THU); s.sql.prepare("INSERT INTO offer_answer(owner,trip_id,at) VALUES('ann',?,'x')").run(trip);
      const {url} = await s.pay('ann', trip, 'pass'); s.set(paid); const event = s.bank.finishPage(url); s.set(heard); if (heard % HOUR) await s.hook(event); else await s.tick(heard);
      const order = s.order('ann'); assert.equal((await covered(s, 'ann')).last, last); assert.equal(order.refund_until, back); assert.ok(order.paid_at >= paid && order.paid_at <= heard);
    });
});

test('Stripe is called only while something is on sale or somebody has a payment, reads included', async t => {
  await t.test('nothing on sale and no payment: not one call', async t => {
    const s = await planWorld(t, at(MON, 10), {sale: null}); s.person('ann'); await s.trip('ann', THU); await s.run(at(MON, 12));
    const other = s.bank.make('re', 'refund', {status: 'succeeded', amount: 5000, currency: 'usd', payment_intent: 'pi_other'}); assert.equal((await s.hook(s.bank.event('refund.created', other))).status, 200, 'the other product\'s event');
    assert.deepEqual(s.asked, []);
    s.env.TRIP_OFFER = JSON.stringify(SALE); await s.tick(at(MON, 13)); assert.ok(s.asked.length, 'from the moment it is on sale');
  });
  await t.test('the setting is broken after a sale: what the bank and the dashboard did is still found', async t => {
    const s = await planWorld(t, at(MON, 10)); for (const who of ['ann', 'pat']) { s.person(who); await s.member(who, THU); } s.env.TRIP_OFFER = '{'; const [hers, his] = ['ann', 'pat'].map(who => s.payment(who));
    s.bank.dispute(hers, 'needs_response'); s.bank.refundByHand(his, 7700); await s.tick(at(MON, 11)); assert.equal(await covered(s, 'ann'), null); assert.equal(await covered(s, 'pat'), null);
    // A refund that Stripe turned away weeks later is told as well.
    const [refund] = s.bank.all('refund'); refund.status = 'failed'; await s.tick(at('2027-03-20', 11)); assert.equal(s.told.filter(w => /still owe the money/.test(w)).length, 1);
  });
  await t.test('the setting is broken while a page is open: it is closed, and then nobody asks any more', async t => {
    const s = await planWorld(t, at(MON, 10)); s.person('ann'); assert.ok((await s.pay('ann', await s.trip('ann', THU))).url); delete s.env.TRIP_OFFER;
    await s.tick(at(MON, 10, 45)); assert.equal(s.bank.all('checkout.session')[0].status, 'expired'); s.asked.length = 0; await s.tick(at(WED, 12)); await s.tick(at(WED, 13)); assert.deepEqual(s.asked, []);
  });
});

test('a key that the billing module refuses: nothing looks as if it were on sale', async t => {
  // Made up here, letter by letter; none of them is a key.
  const like = (...parts) => [...parts, 'x'.repeat(16)].join('_'), s = await planWorld(t, at(MON, 10)); s.person('ann'); const trip = await s.trip('ann', THU);
  for (const key of [like('sk', 'test'), like('rk', 'test'), like('sk', 'live'), like('rk', 'live'), like('pk', 'test'), like('x', 'sk', 'test'), 'x']) {
    s.env.STRIPE_SECRET_KEY = key; s.asked.length = 0; const answer = await takesKey(billingOf(s.env)); assert.deepEqual(s.asked, [], 'asking the module sends nothing');
    assert.equal(answer, await callStripe(billingOf(s.env), '/v1/refunds', {}).then(() => true, () => false), 'the module\'s own rule');
    assert.equal(await onSale(s.env, s.now) !== null, answer); assert.equal((await s.join('ann', trip)).status, answer ? 200 : 404); assert.equal((await s.call('ann', 'GET', `/offer?trip=${trip}`)).status, answer ? 200 : 404);
  }
  s.env.STRIPE_SECRET_KEY = like('sk', 'live'); s.asked.length = 0; assert.doesNotMatch(JSON.stringify(await s.list('ann')), /"offer"/); assert.equal((await s.pay('ann', trip)).status, 404); await s.tick(at(MON, 11)); assert.deepEqual(s.asked, []); assert.equal(s.order('ann'), undefined);
});

test('nothing is on sale while a source of the paid messages is undecided', async t => {
  const s = await planWorld(t, at(MON, 10), {undecided: true}); s.person('ann'); const trip = await s.trip('ann', THU);
  assert.ok(saleTerms(s.env), 'the setting is right'); assert.equal(await onSale(s.env, s.now), null); assert.equal((await s.join('ann', trip)).status, 404); assert.equal((await s.call('ann', 'GET', `/offer?trip=${trip}`)).status, 404); await s.tick(at(MON, 11)); assert.deepEqual(s.asked, []);
});

test('the end of cover is tried by every way he has on, at once; what failed beside one that arrived is not sent again', async t => {
  for (const [name, fails, again] of [['none fails', []], ['push fails', ['push']], ['email fails', ['email']], ['email and text fail', ['email', 'text'], ['email']]]) await t.test(name, async t => {
    const s = await planWorld(t, at(MON, 10)), sent = []; s.person('ann'); s.phone('ann'); const sender = way => ({async send() { sent.push(way); return fails.includes(way) ? {status: 'failed'} : {status: 'accepted', id: `made-up-${sent.length}`}; }});
    Object.assign(plugs, {email: sender('email'), text: sender('text'), waysOf: async () => ({channels: ['push', 'email', 'text'], anyHour: false})}); if (fails.includes('push')) s.pushStatus = 500;
    await s.member('ann', THU); s.set(at(MON, 11)); s.pushes.length = 0; sent.length = 0; await s.refund('ann'); await s.deliver();
    const [first] = s.ends('ann'), ways = row => ['push', 'email', 'text'].filter(way => row[way]); assert.equal(first.at, s.now); assert.deepEqual(ways(first), ['push', 'email', 'text'], 'every way was tried, in the first message'); for (const way of ways(first)) assert.equal(first[way], fails.includes(way) ? 'failed' : 'accepted');
    // K-08's rule for all bad news: once a way has it, it isn't sent again. Only a text that failed hands over, once, to a way that doesn't have it yet.
    await s.run(at(MON, 14)); assert.deepEqual(s.ends('ann').slice(1).map(ways), again ? [again] : []); assert.equal(s.sql.prepare("SELECT status FROM alert_events WHERE kind='ended'").get().status, 'delivered');
  });
});
