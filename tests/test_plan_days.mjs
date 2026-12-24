// A message that we missed moves the end of his plan 30 days later (PRODUCT 6.5). Made-up people, prices and places; nothing leaves the machine.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {at, FOUNDING, planWorld, SALE} from './helpers/plan-world.mjs';
const {plugs} = await import('../server/trip-plugs.ts');
const {coverageOf} = await import('../server/coverage.ts');
const {closingOf, settlePlans, stopService} = await import('../server/plans.ts');

const MON = '2027-03-01', TUE = '2027-03-02', WED = '2027-03-03', THU = '2027-03-04', SUMMER = '-07:00';
const last = async (s, owner) => (await coverageOf(s.env, owner, s.now)).covered?.last;
/** We owe him this for a message, as the check of a trip writes it down. */
const missed = (s, owner, id, remedy = 'renewal 30 days later') => s.sql.prepare('INSERT INTO trip_remedy(id,owner,trip_id,remedy,created_at) VALUES(?,?,?,?,?)').run(id, owner, 'trip-of-' + id, remedy, new Date(s.now).toISOString());
/** He has a phone and an address, and no timer runs from Wednesday noon to 7:45 pm: the evening message is missed. Returns the words of what came after that. */
const missEvening = async (s, owner) => {
  s.phone(owner); s.sql.prepare('INSERT INTO account_email(user_id,email,verified_at) VALUES(?,?,?)').run(owner, owner + '@example.com', new Date(s.now).toISOString()); plugs.email = s.sender;
  await s.run(at(WED, 12)); const before = s.mail.length; s.set(at(WED, 19, 45)); await s.run(at(WED, 23)); return s.mail.slice(before).map(m => m.body).join('\n');
};
const rows = s => s.sql.prepare('SELECT id,order_id,done_at FROM trip_remedy ORDER BY id').all().map(r => ({...r}));

test('two missed messages: the apology says so, the end moves 30 days for each, and his page shows it', async t => {
  // By hand: the founding plan covers through May 31, 2028. 30 days later is June 30, and 30 more July 30.
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.wind = () => 5; const {trip} = await s.member('ann', THU);
  assert.equal(await last(s, 'ann'), '2028-05-31'); assert.doesNotMatch((await s.call('ann', 'GET', '/plan?lang=en')).text, /extra days/);
  const words = await missEvening(s, 'ann'); assert.equal(s.kinds('ann', trip).filter(k => k === 'missed').length, 1); assert.equal(await last(s, 'ann'), '2028-06-30');
  assert.match(words, /We missed your evening message for [^]*We're sorry\.\s+Your end or renewal date moves 30 days later\.\s+Treat this trip as unchecked/);
  assert.match((await s.call('ann', 'GET', '/plan?lang=en')).text, /covered through June 30, 2028\. That includes 30 extra days for a message we missed\./);
  missed(s, 'ann', 'second'); await s.tick(at(THU, 0, 45)); await s.tick(at(THU, 1, 0)); assert.equal(await last(s, 'ann'), '2028-07-30');
  assert.match((await s.call('ann', 'GET', '/plan?lang=es')).text, /30 de julio de 2028, incluido\. Eso incluye 60 días más por 2 mensajes/);
  assert.ok(rows(s).every(r => r.order_id === s.order('ann').id && r.done_at));
});

test('over the change of the clocks he has his last day to its midnight', async t => {
  // Through October 20, and 30 more through November 19. The clocks change on November 7.
  const s = await planWorld(t, at(MON, 10), {sale: {...SALE, plans: [{...FOUNDING, ends: '2027-10-20'}]}}); s.person('ann'); await s.member('ann', THU); assert.equal(s.order('ann').covers_until, at('2027-10-21', 0, 0, SUMMER));
  missed(s, 'ann', 'one'); await settlePlans(s.env, s.now); assert.equal(s.order('ann').covers_until, at('2027-11-20', 0));
});

test('a run that stops anywhere, two at once, and one more message meanwhile: each message counts once', async t => {
  let whole = false; for (let stop = 0; !whole; stop++) await t.test('stopped after ' + stop, async t => {
    const s = await planWorld(t, at(MON, 10)); s.person('ann'); await s.member('ann', THU, 'pass'); missed(s, 'ann', 'one'); missed(s, 'ann', 'two');
    const {prepare, batch} = s.env.DB; let calls = 0; const going = () => { if (calls++ >= stop) throw Error('stopped'); };
    s.env.DB.batch = async list => { going(); return batch(list); }; await settlePlans(s.env, s.now, 'ann').catch(() => {}); Object.assign(s.env.DB, {prepare, batch});
    whole = calls <= stop; await Promise.all([settlePlans(s.env, s.now, 'ann'), settlePlans(s.env, s.now)]);
    assert.equal(await last(s, 'ann'), '2027-07-29');
  });
  await t.test('another one comes between the read and the write', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); await s.member('ann', THU, 'pass'); missed(s, 'ann', 'one'); const {batch} = s.env.DB; let between = true;
  s.env.DB.batch = async list => { if (between && list.some(q => /UPDATE plan_order SET covers_until/.test(q.query))) { between = false; missed(s, 'ann', 'two'); s.sql.prepare("UPDATE trip_remedy SET order_id=? WHERE id='two'").run(s.order('ann').id); } return batch(list); };
  await settlePlans(s.env, s.now); assert.equal(between, false); assert.equal(await last(s, 'ann'), '2027-05-30'); await settlePlans(s.env, s.now); assert.equal(await last(s, 'ann'), '2027-07-29');
  });
});

test('a bank that looks at the payment takes no days from him; after a refund there is nothing to move, and a later plan gets none of it', async t => {
  const s = await planWorld(t, at(MON, 10)); for (const who of ['ann', 'pat', 'kim']) s.person(who, who === 'kim' ? '2026-05-01T12:00:00.000Z' : undefined);
  await s.member('ann', THU); await s.member('pat', THU, 'pass'); const said = s.bank.dispute(s.payment('ann'), 'needs_response'); await s.hook(said); missed(s, 'ann', 'ann'); await settlePlans(s.env, s.now);
  assert.equal(await last(s, 'ann'), undefined); const dispute = s.bank.get(said.data.object.id); dispute.status = 'won'; await s.hook(s.bank.event('charge.dispute.closed', dispute)); assert.equal(await last(s, 'ann'), '2028-06-30');
  assert.equal((await s.refund('pat')).status, 303); missed(s, 'pat', 'pat'); missed(s, 'kim', 'free', 'free trip given again'); await settlePlans(s.env, s.now);
  const [, free, pat] = rows(s); assert.deepEqual([pat.order_id, !!pat.done_at, free.order_id, free.done_at], [null, true, null, null]);
  s.set(at(TUE, 10)); await s.member('pat', THU, 'pass'); await settlePlans(s.env, s.now); assert.equal(await last(s, 'pat'), '2027-05-31');
});

test('money that a bank took back for good gets no days: they go to the later plan, or nowhere', async t => {
  const s = await planWorld(t, at(MON, 10)); for (const who of ['ann', 'pat']) { s.person(who); await s.member(who, THU);
    const said = s.bank.dispute(s.payment(who), 'needs_response'); await s.hook(said); const dispute = s.bank.get(said.data.object.id); dispute.status = 'lost'; await s.hook(s.bank.event('charge.dispute.closed', dispute)); assert.equal(await last(s, who), undefined); }
  s.set(at(TUE, 10)); await s.member('ann', THU, 'pass'); missed(s, 'ann', 'ann'); missed(s, 'pat', 'pat'); await settlePlans(s.env, s.now);
  assert.equal(await last(s, 'ann'), '2027-06-30'); const [ann, pat] = rows(s); assert.deepEqual([ann.order_id, pat.order_id, !!pat.done_at], [s.order('ann').id, null, true]);
});

test('more people than one round takes: the same run goes on, and one without room says that there are more', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); await s.member('ann', THU, 'pass'); const row = s.order('ann'), keys = Object.keys(row), put = s.sql.prepare(`INSERT INTO plan_order(${keys}) VALUES(${keys.map(() => '?')})`);
  for (let i = 0; i < 205; i++) { put.run(...Object.values({...row, id: 'order-' + i, account: 'made-up-' + i})); missed(s, 'made-up-' + i, 'm-' + i); }
  const moved = () => s.sql.prepare("SELECT COUNT(*) AS n FROM plan_order WHERE id LIKE 'order-%' AND covers_until=?").get(at('2027-06-30', 0, 0, SUMMER)).n;
  let left = 2; assert.equal(await settlePlans(s.env, s.now, null, () => left-- > 0), true); assert.equal(moved(), 100);
  await settlePlans(s.env, s.now); assert.equal(moved(), 205); assert.ok(rows(s).every(r => r.done_at));
});

test('his cover ends, or the end of the service is said, while the apology is being written: no days are promised', async t => {
  for (const [name, meanwhile] of [['a refund', s => s.sql.exec(`UPDATE plan_order SET ended_at=${s.now},ended_why='refund',refund_all_at=${s.now}`)], ['the end of the service', s => s.sql.exec(`INSERT INTO plan_stop(id,at,ends_at,reason,by_admin) VALUES('made-up',${s.now},${s.now + 40 * 86400000},'made up','admin')`)]])
    await t.test(name, async t => {
      const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.wind = () => 5; await s.member('ann', THU); const {batch} = s.env.DB; let between = true;
      s.env.DB.batch = async list => { if (between && list.some(q => /INTO trip_remedy/.test(q.query))) { between = false; meanwhile(s); } return batch(list); };
      const words = await missEvening(s, 'ann'); assert.equal(between, false); assert.doesNotMatch(words, /30 days later/); assert.match(words, /We missed your evening message/);
    });
});

test('an apology that failed and is tried again promises no days either once his cover has ended', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.wind = () => 5; const {trip} = await s.member('ann', THU); await s.run(at(WED, 12)); s.set(at(WED, 19, 45));
  s.sql.prepare("INSERT INTO account_email(user_id,email,verified_at) VALUES('ann','ann@example.com','2027-03-01')").run();
  const words = []; let down = true; plugs.email = {async send(env, message) { words.push(message.body); return down ? {status: 'failed'} : {status: 'accepted', id: 'made-up-' + words.length}; }};
  await s.tick(); assert.equal(s.kinds('ann', trip).filter(k => k === 'missed').length, 1); assert.match(words.splice(0).join(), /moves 30 days later/); down = false;
  // The refund is written between the read and the row of the second try.
  const {batch} = s.env.DB; let between = true;
  s.env.DB.batch = async list => { if (between && list.some(q => /INTO trip_message/.test(q.query))) { between = false; s.sql.exec(`UPDATE plan_order SET ended_at=${s.now},ended_why='refund',refund_all_at=${s.now}`); } return batch(list); };
  await s.run(at(WED, 21)); assert.equal(between, false); assert.match(words.join(), /We missed your evening message/); assert.doesNotMatch(words.join(), /30 days later/);
});

test('the days we gave bring no money: not when the service ends, and no word says so', async t => {
  // By hand: the pass, $11.05 for 90 days, paid on March 1. Without the missed message the last day is May 30; with it June 29.
  const world = async (t, lastDay) => { const s = await planWorld(t, at(MON, 10)); s.person('ann'); await s.member('ann', THU, 'pass'); missed(s, 'ann', 'one'); await settlePlans(s.env, s.now); assert.equal(await last(s, 'ann'), '2027-06-29');
    s.set(at(TUE, 9)); assert.ok((await stopService(s.env, {lastDay, caseName: null, reason: 'made up', by: 'admin'}, s.now)).endsAt); return s; };
  // It ends on April 10, as in the worked example of test_plans.mjs: 614 cents, no more for the 30 days.
  await t.test('before the last day he bought', async t => { const s = await world(t, '2027-04-10'); assert.match(s.notes('ann')[1].words, /After that day we send back/); await s.tick(at('2027-04-11', 0, 0, SUMMER)); assert.deepEqual(s.back(), [614]); });
  // It ends on June 10: he had every day that he bought.
  await t.test('in the days we gave', async t => { const s = await world(t, '2027-06-10'); assert.match(s.notes('ann')[1].words, /through June 10, 2027\. You will have had all the days you paid for, so no money comes back\./);
  assert.match((await s.call('ann', 'GET', '/plan?lang=en')).text, /Your cover lasts through June 10, 2027\.</); s.set(at('2027-05-20', 9, 0, SUMMER));
  const {closing} = await closingOf(s.env, 'ann', s.now); assert.match(closing.en, /No money comes back/); assert.doesNotMatch(closing.en, /pay back the days/);
  await s.tick(at('2027-06-11', 0, 0, SUMMER)); assert.deepEqual(s.back(), []); assert.match(s.notes('ann').at(-1).words, /^The trip watch has ended\. You had all the days you paid for, so no money comes back\./); assert.doesNotMatch(s.notes('ann').at(-1).words, /\$/); });
  // It ends on July 31, after his plan: the notice names his own last day.
  await t.test('after his plan', async t => { const s = await world(t, '2027-07-31'); assert.match(s.notes('ann')[1].words, /We check your trips through June 29, 2027\./); assert.doesNotMatch((await s.call('ann', 'GET', '/plan?lang=en')).text, /ending the trip watch\. Your cover/); });
});

test('once we have said that the service ends, the apology promises no days', async t => {
  const s = await planWorld(t, at(MON, 10)); s.person('ann'); s.wind = () => 5; await s.member('ann', THU); assert.ok((await stopService(s.env, {lastDay: '2027-04-10', caseName: null, reason: 'made up', by: 'admin'}, s.now)).endsAt);
  const words = await missEvening(s, 'ann'); assert.match(words, /We're sorry\.\s+Treat this trip as unchecked/); assert.doesNotMatch(words, /30 days/); assert.equal(rows(s).length, 1);
});
