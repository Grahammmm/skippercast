// K-12: what a paid plan promises at its edges. The faults that AGE-9074 found before anything was on sale, each played through once.
import assert from 'node:assert/strict';
import test from 'node:test';
import {at, MINUTE, planWorld, SALE, saved} from './helpers/plan-world.mjs';

const {coverageOf} = await import('../server/coverage.ts');
const {stopWatching} = await import('../server/trip-page.ts');
const {settlePlans} = await import('../server/plans.ts');
const START = at('2027-03-01', 10), summer = (date, h, m = 0) => at(date, h, m, '-07:00'), NUMBERS = {wind_limit: null, gust_limit: null, sea_limit: null};
const covered = async (s, who) => Boolean((await coverageOf(s.env, who, s.now)).covered);
const count = (s, from) => s.sql.prepare('SELECT COUNT(*) AS n FROM ' + from).get().n;

// Ann has the only place. The evening message for May 31 was due on May 30, her last day, and nobody was there to send it.
async function lastEvening(t) {
  const s = await planWorld(t, START, {sale: {...SALE, seats: 1, tell_at: 1}}); for (const who of ['ann', 'pat']) s.person(who); s.phone('ann'); s.wind = () => 5;
  await s.member('ann', '2027-03-03', 'pass'); s.set(summer('2027-05-26', 10));
  const trip = saved(await s.save('ann', '2027-05-31', {carries: 'ends', last_day: '2027-05-30'})), end = s.order('ann').covers_until; assert.equal(end, summer('2027-05-31', 0));
  await s.tick(summer('2027-05-30', 12)); return {s, trip, end};
}
test('a message missed on the last evening is found after the plan ran out: she gets her 30 days, and her place was not sold meanwhile', async t => {
  const {s, end} = await lastEvening(t);
  s.set(end + MINUTE); assert.equal(await covered(s, 'ann'), false); assert.equal(count(s, "trip_remedy WHERE remedy='renewal 30 days later'"), 0, 'nobody knows of it yet');
  assert.match((await s.pay('pat', await s.trip('pat', '2027-06-02'), 'annual')).text, /Full for now/);
  await s.tick(end + 15 * MINUTE); await s.tick(end + 30 * MINUTE);
  assert.ok(s.order('ann').covers_until > end); assert.deepEqual([await covered(s, 'ann'), await covered(s, 'pat')], [true, false]); assert.equal(s.places(), 1);
});
test('a plan that ran out and is owed nothing gives its place back a day later; one that is refunded does at once', async t => {
  const s = await planWorld(t, START, {sale: {...SALE, seats: 1, tell_at: 1}}); for (const who of ['ann', 'pat', 'kim']) s.person(who);
  await s.member('ann', '2027-03-03', 'pass'); const end = s.order('ann').covers_until, day = '2027-06-05';
  s.set(end + 23 * 60 * MINUTE); const trip = await s.trip('pat', day); assert.match((await s.pay('pat', trip, 'annual')).text, /Full for now/);
  s.set(end + 24 * 60 * MINUTE + MINUTE); const {url, text} = await s.pay('pat', trip, 'annual'); assert.ok(url, text); await s.hook(s.bank.finishPage(url)); assert.ok(await covered(s, 'pat'));
  await s.refund('pat'); assert.ok((await s.pay('kim', await s.trip('kim', day), 'annual')).url);
});
test('twenty watched trips are twenty until each is over, also after their evening messages', async t => {
  const s = await planWorld(t, START), day = '2027-03-02'; s.person('ann'); s.phone('ann'); s.wind = () => 5; await s.member('ann', day);
  for (let i = 1; i < 20; i++) assert.equal((await s.save('ann', day)).status, 201);
  assert.equal((await s.save('ann', day)).status, 409); await s.tick(at('2027-03-01', 12)); await s.tick(at('2027-03-01', 18, 15));
  assert.ok(count(s, 'trips WHERE final_delivered_at IS NOT NULL') > 0); const more = await s.save('ann', day); assert.equal(more.status, 409); assert.match(more.json.error, /Limit of 20/);
  s.set(at('2027-03-03', 6)); assert.equal((await s.save('ann', '2027-03-06')).status, 201, 'they are over');
});
test('a trip that is replaced makes room for one trip and no more', async t => {
  const s = await planWorld(t, START); s.person('ann'); s.phone('ann'); s.wind = () => 5;
  saved(await s.save('ann', '2027-03-04')); await s.tick(); const old = saved(await s.save('ann', '2027-03-03', {carries: 'warnings'}));
  await s.tick(at('2027-03-02', 12)); await s.tick(at('2027-03-02', 18, 15)); while ((await s.save('ann', '2027-03-06', NUMBERS)).status === 201);
  assert.equal(count(s, 'trips WHERE enabled=1'), 20);
  assert.equal((await s.save('ann', '2027-03-05', {carries: 'warnings', replace: [old], confirmed: true})).status, 201); assert.equal(count(s, 'trips WHERE enabled=1'), 20);
});
const JUNE = ['2027-06-02', {carries: 'ends', last_day: '2027-05-30'}];
for (const [name, during, last, trip] of [['a refund comes in', s => s.refund('ann'), false, ['2027-03-06']], ['his cover runs out', s => s.set(s.order('ann').covers_until), true, JUNE]]) test(`${name} while he saves a trip: nothing is saved as watched, and he is told to look again`, async t => {
  const s = await planWorld(t, START); s.person('ann'); await s.member('ann', '2027-03-04', 'pass'); if (last) s.set(s.order('ann').covers_until - 1); const before = count(s, 'trips');
  const held = s.heldBefore(/^INSERT INTO trips\(/, () => during(s)), r = await s.save('ann', ...trip); assert.ok(held());
  assert.equal(r.status, 409); assert.match(r.json.error, /Your cover has changed/); assert.equal(count(s, 'trips'), before);
});
test('in the last moment of his cover he can still save a trip', async t => {
  const s = await planWorld(t, START); s.person('ann'); await s.member('ann', '2027-03-04', 'pass'); s.set(s.order('ann').covers_until - 1);
  const r = await s.save('ann', ...JUNE); assert.deepEqual([r.status, r.json.cover], [201, 'member']);
});
test('she stops the watch on her last evening and removes the trip after midnight, while the limits are not set: she still hears that it stopped', async t => {
  const {s, trip, end} = await lastEvening(t); s.set(end - MINUTE); await stopWatching(s.env, s.sql.prepare('SELECT * FROM trips WHERE id=?').get(trip), s.now);
  const limits = s.env.TRIP_LIMITS_FROM; s.set(end + MINUTE); delete s.env.TRIP_LIMITS_FROM;
  assert.equal((await s.call('ann', 'DELETE', '/api/trips', {id: trip, confirmed: true})).status, 200); s.env.TRIP_LIMITS_FROM = limits;
  await s.tick(end + 15 * MINUTE); assert.equal(count(s, "trip_message WHERE kind='stopped'"), 1);
});
test('a part of the price went back by hand: the button and the page behind it name the same amount', async t => {
  const s = await planWorld(t, START); s.person('ann'); await s.member('ann', '2027-03-04'); await s.hook(s.bank.refundByHand(s.payment('ann'), 100));
  const button = /Get my (\$[\d.]+) back/.exec((await s.call('ann', 'GET', '/plan?lang=en')).text)?.[1], page = /We send (\$[\d.]+) back/.exec((await s.call('ann', 'GET', `/plan/refund?order=${s.order('ann').id}&lang=en`)).text)?.[1];
  assert.deepEqual([button, page], ['$76', '$76']);
});
// The timer was away for longer than the day that her place waits, and Pat has bought it meanwhile.
test('days that are found after her place was sold are hers all the same, and nobody new gets a place while both are covered', async t => {
  const {s, end} = await lastEvening(t), day = '2027-06-12'; s.person('kim'); s.set(end + 25 * 60 * MINUTE);
  const {url, text} = await s.pay('pat', await s.trip('pat', '2027-06-05'), 'annual'); assert.ok(url, text); await s.hook(s.bank.finishPage(url)); assert.equal(s.places(), 1);
  s.sql.prepare("INSERT INTO trip_remedy(id,owner,trip_id,remedy,created_at) VALUES('late','ann','made-up','renewal 30 days later',?)").run(new Date(s.now).toISOString());
  await s.tick(end + 25 * 60 * MINUTE + 15 * MINUTE); assert.deepEqual([await covered(s, 'ann'), await covered(s, 'pat'), s.places()], [true, true, 2]);
  await s.refund('pat'); await s.tick(end + 26 * 60 * MINUTE); assert.equal(s.places(), 1); assert.match((await s.pay('kim', await s.trip('kim', day), 'annual')).text, /Full for now/);
  s.set(s.order('ann').covers_until + 25 * 60 * MINUTE); await s.tick(s.now); assert.equal(s.places(), 0, 'and it is free again a day after her new end');
});
// Whoever gives her place back is held up right before that write. Meanwhile the timer finds the days that she is owed.
for (const [name, first] of [['a buyer', s => s.trip('pat', '2027-06-05').then(trip => s.pay('pat', trip, 'annual'))], ['the timer', s => settlePlans(s.env, s.now)]]) test(`${name} is about to give her place back when her days are found: she keeps it, and it is not sold`, async t => {
  const {s, end} = await lastEvening(t); await s.trip('pat', '2027-06-05'); s.set(end + 25 * 60 * MINUTE);
  const held = s.heldBefore(/^UPDATE billing_item SET given_back ?= ?1/, async () => {
    s.sql.prepare("INSERT INTO trip_remedy(id,owner,trip_id,remedy,created_at) VALUES('late','ann','made-up','renewal 30 days later',?)").run(new Date(s.now).toISOString());
    await settlePlans(s.env, s.now); assert.ok(await covered(s, 'ann'));
  });
  await first(s); assert.ok(held()); assert.equal(s.places(), 1);
  assert.match((await s.pay('pat', await s.trip('pat', '2027-06-05'), 'annual')).text, /Full for now/); assert.deepEqual([await covered(s, 'ann'), await covered(s, 'pat')], [true, false]);
});

// The phones of a message to a member, as they are when it goes.
const morning = async t => { const s = await planWorld(t, START); s.person('ann'); s.phone('ann'); s.wind = () => 5; await s.member('ann', '2027-03-03'); s.pushes.length = 0; return s; };
test('a phone that she switches off after a check has read it gets no message', async t => {
  const s = await morning(t), hit = s.heldAfter(/^SELECT \* FROM subscriptions WHERE owner=\?/, async () => assert.equal((await s.call('ann', 'DELETE', '/api/subscription', {all: true})).status, 200));
  await s.tick(); assert.ok(hit()); assert.equal(s.pushes.length, 0);
  s.phone('ann'); await s.tick(s.now + 30 * MINUTE); assert.equal(s.pushes.length, 1, 'switched on again, she gets it at the next try');
});
test('a phone that is registered anew while its old address is refused stays; one that is not is removed', async t => {
  for (const anew of [true, false]) await t.test(anew ? 'anew' : 'as it was', async t => {
    const s = await morning(t), fake = globalThis.fetch; s.pushStatus = 410; let once = false;
    t.mock.method(globalThis, 'fetch', async (...args) => {
      const answer = await fake(...args);
      if (answer.status === 410 && !once) { once = true; if (anew) s.sql.prepare('UPDATE subscriptions SET auth=?').run('b'.repeat(22)); }
      return answer;
    });
    await s.tick(); assert.ok(once); assert.equal(count(s, 'subscriptions'), Number(anew));
    if (!anew) return;
    s.pushStatus = 201; s.pushes.length = 0; await s.tick(s.now + 30 * MINUTE); assert.equal(s.pushes.length, 1, 'and it is tried again there');
  });
});
