// K-12, part two: the annual plan. The year, the renewed one, its reminder and its charge, cancelling and refunds, on the real Worker app with a memory database and the billing
// module's fake Stripe. Made-up people, prices and places; nothing leaves the machine. The numbers are those of the decisions in the task.
import assert from 'node:assert/strict';
import test from 'node:test';
import {ANNUAL, at, FOUNDING, HOUR, MINUTE, PASS, planWorld, SALE} from './helpers/plan-world.mjs';
const {coverageOf, dayEnd, lastDayOf} = await import('../server/coverage.ts');
const {settlePlans, stopService} = await import('../server/plans.ts');
const {cancelRenewal} = await import('../server/renewal.ts');
const {plugs} = await import('../server/trip-plugs.ts');

const SUMMER = '-07:00', PRICE = 8850, YEARLY = {...SALE, plans: [ANNUAL, PASS]};
// Paid on Monday, April 5, 2027. By hand: the last day is April 5, 2028. Three days before it is April 2, the charge; 30 days before that March 3, the reminder; 15 times 24 hours before it 9 am on March 18.
const PAID = at('2027-04-05', 10, 0, SUMMER), REMIND = at('2028-03-03', 9), LIMIT = at('2028-03-18', 9, 0, SUMMER), TOO_LATE = LIMIT + MINUTE, CHARGE = at('2028-04-02', 9, 0, SUMMER), SECOND = at('2028-04-03', 9, 0, SUMMER);
const END = at('2028-04-06', 0, 0, SUMMER), GRACE = at('2028-04-09', 0, 0, SUMMER), NEXT_END = at('2029-04-06', 0, 0, SUMMER);
const cover = (s, owner = 'ann') => coverageOf(s.env, owner, s.now), last = async (s, owner) => (await cover(s, owner)).covered?.last;
const world = async (t, {renew = true, sale = YEARLY, start = PAID, who = ['ann']} = {}) => { const s = await planWorld(t, start, {sale}); s.renewals(); for (const one of who) { s.person(one); s.address(one); await s.buys(one, {renew}); } return s; };
/** The timer at the moments that matter, up to `to`. */
const through = async (s, to) => { for (const moment of [REMIND, CHARGE, SECOND, END, GRACE]) if (moment > s.now && moment <= to) await s.tick(moment); if (s.now < to) await s.tick(to); };
const reminders = s => s.mail.filter(m => /Your plan renews\./.test(m.body));

test('a sender installed but off for this deployment cannot offer renewal or send', async t => {
  const {mailOn, sendMail} = await import('../server/plans.ts');
  const s = await planWorld(t, PAID, {sale: YEARLY});
  s.renewals();
  s.sender.on = () => false;
  assert.equal(mailOn(s.env), false);
  await sendMail(s.env, {owner: 'ann', ref: 'off:1', subject: 'test', body: 'test'});
  assert.deepEqual(s.mail, []);
  s.sender.on = env => env === s.env;
  assert.equal(mailOn(s.env), true);
});
const stages = (s, owner = 'ann') => s.sql.prepare('SELECT key FROM plan_message WHERE account=? ORDER BY at,rowid').all(owner).map(r => r.key.split(':').slice(1).join(':').replace(/reminder:.*/, 'reminder'));
const charges = s => s.bank.all('payment_intent').filter(p => p.off_session), root = s => ({...s.sql.prepare("SELECT * FROM plan_order WHERE prior IS NULL AND account NOT LIKE 'closed-%'").get()});
const years = s => s.sql.prepare('SELECT * FROM plan_order WHERE prior IS NOT NULL ORDER BY created_at').all().map(r => ({...r}));

// ---- 2 ----------------------------------------------------------------------------------------------------------------------
test('messages for Graham that nobody can take yet hold up no member\'s, and reach him once somebody can', async t => {
  const s = await planWorld(t, at('2027-04-02', 10)), tell = plugs.tellGraham; plugs.tellGraham = null; s.person('ann'); s.phone('ann');
  for (let i = 0; i < 30; i++) s.sql.prepare("INSERT INTO plan_message(key,account,words,at) VALUES(?,NULL,'Made up.',?)").run('made-up:' + i, s.now - HOUR);
  s.sql.prepare("INSERT INTO plan_message(key,account,words,at) VALUES('made-up:ann','ann','Made up for Ann.',?)").run(s.now); await s.tick();
  assert.ok(s.sql.prepare("SELECT told_at FROM plan_message WHERE key='made-up:ann'").get().told_at); assert.equal(s.told.length, 0);
  plugs.tellGraham = tell; s.set(s.now + 15 * MINUTE); await s.tick(); assert.equal(s.told.length, 30);
});
test('2. twelve months by the calendar, to midnight Pacific, also from February 29 and over the changes of the clocks', async t => {
  const plan = {covers_day: null, covers_days: null, covers_months: 12, starts_at: null};
  for (const [paid, day] of [[at('2027-04-05', 0, 0, SUMMER), '2028-04-05'], [at('2027-04-05', 23, 59, SUMMER), '2028-04-05'], [at('2028-02-29', 12), '2029-02-28'], [at('2027-02-28', 12), '2028-02-28'], [at('2027-12-31', 23, 59), '2028-12-31'], [at('2027-03-14', 1, 59), '2028-03-14'], [at('2027-11-07', 0, 30, SUMMER), '2028-11-07']])
    assert.equal(lastDayOf(plan, paid), day);
  // The next year counts from the last day of the one before, whenever it was paid.
  for (const [before, day] of [['2028-04-05', '2029-04-05'], ['2029-02-28', '2030-02-28'], ['2028-02-29', '2029-02-28']]) assert.equal(lastDayOf({...plan, starts_at: dayEnd(before)}, 0), day);
  // The clocks change on March 14 and November 7, 2027, on March 12 and November 5, 2028.
  for (const [paid, end, day] of [[at('2027-04-05', 10, 0, SUMMER), END, '2028-04-05'], [at('2027-03-14', 1), at('2028-03-15', 0, 0, SUMMER), '2028-03-14'], [at('2027-11-07', 12), at('2028-11-08', 0), '2028-11-07'], [at('2028-02-29', 12), at('2029-03-01', 0), '2029-02-28']]) await t.test(new Date(paid).toISOString(), async t => {
    const s = await world(t, {start: paid, renew: false}); assert.deepEqual((await cover(s)).covered, {order: s.order('ann').id, plan: 'annual', from: paid, until: end, since: paid, last: day, stops: false, renews: false});
    s.set(end - 1); assert.ok((await cover(s)).covered); s.set(end); assert.deepEqual((await cover(s)).ended, {order: s.order('ann').id, plan: 'annual', at: end, why: 'end of the plan'});
  });
});

// ---- 4 and 5 ----------------------------------------------------------------------------------------------------------------
test('4 and 5. the charge is made once, three days before the last day; the new year begins where the old one ends, and the place is kept', async t => {
  const s = await world(t, {sale: {...YEARLY, seats: 1, tell_at: 1}}); await through(s, CHARGE - 15 * MINUTE); assert.equal(charges(s).length, 0); assert.equal(years(s).length, 0);
  await s.tick(CHARGE); assert.deepEqual(charges(s).map(p => p.amount), [PRICE]); const [year] = years(s);
  assert.deepEqual([year.starts_at, year.covers_until, year.prior, year.first_order, year.price], [END, NEXT_END, root(s).id, root(s).id, PRICE]);
  assert.deepEqual((await cover(s)).covered, {order: year.id, plan: 'annual', from: END, until: NEXT_END, since: PAID, last: '2029-04-05', stops: false, renews: true});
  assert.match(s.notes('ann').at(-1).words, /^Your plan was renewed\. You paid \$88\.50, .* through April 5, 2029\. Until May 2, 2028 a button .* The next charge is on April 2, 2029 or soon after\./);
  for (const now of [END - 1, END, END + 1, NEXT_END - 1]) { s.set(now); assert.equal((await cover(s)).covered.since, PAID, 'no gap'); }
  for (const now of [END, END + HOUR]) { await s.tick(now); assert.equal(s.places(), 1, 'the place stays taken'); }
  assert.equal(charges(s).length, 1); assert.equal(s.ends('ann').length, 0);
  // The year after: the same again, and after that one he has cancelled.
  await s.tick(at('2029-03-03', 9)); await s.tick(at('2029-04-02', 9, 0, SUMMER)); assert.equal(charges(s).length, 2); assert.equal(await last(s), '2030-04-05'); assert.equal(reminders(s).length, 2);
  await s.call('ann', 'POST', '/plan/cancel', new URLSearchParams({})); await s.tick(at('2030-03-03', 9)); await s.tick(at('2030-04-02', 9, 0, SUMMER)); await s.tick(at('2030-04-06', 0, 0, SUMMER)); assert.equal(charges(s).length, 2); assert.equal(await last(s), undefined); assert.equal(s.places(), 1, 'a message missed on the last evening could still bring days'); await s.tick(at('2030-04-07', 0, 0, SUMMER)); assert.equal(s.places(), 0);
});

test('4. declined: he is told at once with a link to buy again, one more try the next morning, and then none', async t => {
  await t.test('twice', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined', 'declined'); s.mail.length = 0; await s.tick(CHARGE); assert.equal(s.mail.length, 1);
    assert.match(s.mail[0].body, /^Your card was declined for the \$88\.50 of your next year\. We try once more on April 3, 2028 or soon after, as long as you're covered, and then not again\. .* through April 5, 2028\.[^]*https:\/\/skippercast\.com\/plan\/again$/); assert.equal(charges(s).length, 1); assert.match((await s.call('ann', 'GET', '/plan?lang=en')).text, /declined for your next year\. We try once more on April 3, 2028 or soon after, as long as you(&#39;|')re covered\./);
    for (const now of [CHARGE + HOUR, CHARGE + 12 * HOUR, SECOND - 15 * MINUTE]) { await s.tick(now); assert.equal(charges(s).length, 1); } assert.equal(await last(s), '2028-04-05');
    await s.tick(SECOND); assert.equal(charges(s).length, 2); assert.match(s.mail.at(-1).body, /^Your card was declined, so your plan doesn't renew\. .*don't try again.* through April 5, 2028\./); assert.equal((await cover(s)).covered.renews, false);
    await s.tick(SECOND + 24 * HOUR); assert.equal(charges(s).length, 2); assert.equal(s.places(), 1); await s.tick(END); assert.equal((await cover(s)).ended.at, END); assert.equal(s.places(), 1, 'a message missed on the last evening could still bring days'); await s.tick(END + 24 * HOUR); assert.equal(s.places(), 0); assert.equal(s.mail.length, 2);
    const again = await s.call('ann', 'GET', '/plan/again?lang=en'); assert.equal(again.status, 200); assert.match(again.text, /Save your next trip first/); await s.trip('ann', '2028-04-20'); assert.match((await s.call('ann', 'GET', '/plan/again?lang=en')).to, /^\/offer\?trip=/);
  });
  await t.test('once: the second try takes it', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); await s.tick(SECOND); assert.equal(await last(s), '2029-04-05'); assert.deepEqual(stages(s), ['receipt', 'reminder', 'declined:again', 'renewed']); });
  await t.test('and then no timer runs until after his last day: it ended on that day, and nothing more is tried', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); s.set(END + 5 * HOUR); assert.equal((await cover(s)).ended.at, END); await s.tick(END + 5 * HOUR); assert.equal((await cover(s)).ended.at, END); assert.equal(charges(s).length, 1); assert.equal(root(s).renew_ended_why, 'declined'); });
  await t.test('he cancels between the two', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); await s.call('ann', 'POST', '/plan/cancel', new URLSearchParams({})); await s.tick(SECOND); assert.equal(charges(s).length, 1); assert.equal(await last(s), '2028-04-05'); });
});

test('4. an answer that nobody has: his cover goes on for three days at most', async t => {
  await t.test('the hourly look finds that it was paid', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('taken, no answer'); await s.tick(CHARGE); assert.equal(years(s)[0].paid_at, null); assert.equal(await last(s), '2028-04-05');
    await s.tick(CHARGE + HOUR); assert.equal(await last(s), '2029-04-05'); assert.equal(charges(s).length, 1);
  });
  await t.test('it is found on the day after his last one: no gap, and nothing was said to have ended', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); await s.trip('ann', '2028-04-20'); s.bank.next('taken, no answer'); await s.tick(CHARGE); s.bank.down(true); await s.tick(END); await s.tick(END + 10 * HOUR); assert.ok((await cover(s)).covered); assert.equal(s.places(), 1); assert.equal(s.ends('ann').length, 0);
    s.bank.down(false); await s.tick(END + 11 * HOUR); assert.deepEqual([(await cover(s)).covered.since, await last(s)], [PAID, '2029-04-05']); assert.equal(years(s)[0].starts_at, END); assert.equal(s.ends('ann').length, 0);
  });
  await t.test('never: it ends, Graham is told, and money that turns up later goes back whole', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); await s.trip('ann', '2028-04-20'); s.bank.next('taken, no answer'); await s.tick(CHARGE); s.bank.down(true); await s.tick(END); await s.tick(GRACE - 15 * MINUTE); assert.ok((await cover(s)).covered);
    await s.tick(GRACE); assert.deepEqual((await cover(s)).ended.at, GRACE); assert.equal(s.places(), 0); assert.equal(s.ends('ann').length, 1); assert.equal(s.told.filter(w => /has not said for three days/.test(w)).length, 1); assert.match(s.notes('ann').at(-1).words, /all of it goes back to your card/);
    s.bank.down(false); await s.tick(GRACE + HOUR); await s.tick(GRACE + 2 * HOUR); assert.deepEqual(s.back(), [PRICE]); assert.equal((await cover(s)).ended.at, GRACE); assert.equal(years(s)[0].refused, 'renewal over'); assert.match(s.notes('ann').at(-1).words, /had already been stopped when the payment came/); assert.equal(s.ends('ann').length, 1);
  });
  await t.test('declined on the day after his last one: it ends then, and not before', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('slow, no answer'); await s.tick(CHARGE); await s.tick(END); assert.ok((await cover(s)).covered); s.sql.prepare("UPDATE billing_item SET state='failed',problem='card_declined' WHERE kind='charge'").run(); await s.tick(END + 5 * HOUR);
    assert.equal((await cover(s)).ended.at, END + 5 * HOUR); assert.equal(root(s).renew_ended_why, 'declined'); await s.tick(END + 30 * HOUR); assert.equal((await cover(s)).ended.at, END + 5 * HOUR);
  });
});

test('4. two runs at the same moment, and a run that stops anywhere: one row, one charge, one message of each kind', async t => {
  await t.test('two runs', async t => {
    const s = await world(t); await through(s, REMIND - MINUTE); for (const now of [REMIND, CHARGE]) { s.set(now); await Promise.all([settlePlans(s.env, now), settlePlans(s.env, now, 'ann'), settlePlans(s.env, now)]); }
    assert.equal(reminders(s).length, 1); assert.equal(charges(s).length, 1); assert.equal(years(s).length, 1); await s.tick(CHARGE + HOUR); assert.equal(await last(s), '2029-04-05'); assert.deepEqual(stages(s), ['receipt', 'reminder', 'renewed']);
  });
  let whole = false, stops = 0;
  for (let stop = 0; !whole && stop < 90; stop++) await t.test('stopped at call ' + stop, async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); const cut = s.stopAfter(stop); await settlePlans(s.env, s.now).catch(() => {}); whole = !cut(); stops++;
    for (const now of [CHARGE + 15 * MINUTE, CHARGE + HOUR, CHARGE + 2 * HOUR]) await s.tick(now);
    assert.equal(charges(s).length, 1); assert.equal(years(s).length, 1); assert.equal(await last(s), '2029-04-05'); assert.deepEqual(s.back(), []); assert.deepEqual(stages(s), ['receipt', 'reminder', 'renewed']);
  });
  t.diagnostic(`${stops} places to stop`); assert.ok(stops > 15);
});

test('4. Stripe turns the charge away, or there is no card: nothing is taken, and it is asked again once an hour until his last day', async t => {
  const wrong = s => s.sql.exec("UPDATE billing_item SET method_id='pm_gone' WHERE kind='pay'"), right = s => s.sql.prepare("UPDATE billing_item SET method_id=? WHERE kind='pay'").run(s.bank.all('payment_method')[0].id);
  await t.test('mended two hours later', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); wrong(s); await s.tick(CHARGE); const asked = () => s.bank.writes.filter(w => w.startsWith('/v1/payment_intents')).length; assert.equal(asked(), 1); await s.tick(CHARGE + 30 * MINUTE); assert.equal(asked(), 1); await s.tick(CHARGE + HOUR); assert.equal(asked(), 2); right(s); await s.tick(CHARGE + 2 * HOUR); assert.equal(charges(s).length, 1); assert.equal(await last(s), '2029-04-05'); assert.ok(!stages(s).includes('declined:again')); });
  await t.test('never mended', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); wrong(s); await through(s, END); assert.equal(charges(s).length, 0); assert.equal((await cover(s)).ended.at, END); assert.equal(root(s).renew_ended_why, 'not charged'); assert.equal(s.told.filter(w => /could not be asked for in time/.test(w)).length, 1); });
  await t.test('no card', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.sql.exec("UPDATE billing_item SET method_id=NULL WHERE kind='pay'"); await s.tick(CHARGE); assert.equal(root(s).renew_ended_why, 'no card'); assert.equal(s.told.filter(w => /no saved card/.test(w)).length, 1); assert.equal(await last(s), '2028-04-05'); await through(s, END); assert.equal((await cover(s)).ended.at, END); });
});

test('4. a database put back from before the charge: the same year is made again, and nothing is charged twice', async t => {
  const s = await world(t); await through(s, CHARGE); const [year] = years(s); s.sql.prepare('DELETE FROM plan_order WHERE id=?').run(year.id); s.sql.prepare("DELETE FROM plan_message WHERE key LIKE '%:renewed'").run();
  await s.tick(CHARGE + 15 * MINUTE); assert.equal(charges(s).length, 1); assert.equal(years(s)[0].id, year.id); assert.equal(await last(s), '2029-04-05'); assert.deepEqual(s.back(), []);
});

test('4. forty plans due in the same quarter hour: each is reminded and charged once, and no run asks the database too often', async t => {
  const who = Array.from({length: 40}, (_, i) => 'made-up-' + i), s = await world(t, {who, sale: {...YEARLY, seats: 50, tell_at: 50}}); for (const one of who) s.phone(one); s.runs.length = 0; await s.tick(REMIND); assert.equal(reminders(s).length, 40); await s.tick(CHARGE); await s.tick(CHARGE + 15 * MINUTE);
  assert.equal(charges(s).length, 40); for (const one of who) assert.equal(await last(s, one), '2029-04-05'); const most = Math.max(...s.runs.map(r => r.queries)); t.diagnostic(`${most} database calls at most`); assert.ok(most <= 45);
});

test('4. the event of a charge: lost, late, three times, and for an earlier try', async t => {
  const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); await s.tick(SECOND); const [good, bad] = charges(s), events = [s.bank.event('payment_intent.succeeded', good), s.bank.event('payment_intent.payment_failed', bad)];
  for (const event of [...events, events[0], ...events]) assert.equal((await s.hook(event)).status, 200); assert.equal(await last(s), '2029-04-05'); assert.equal(s.notes('ann').length, 4); assert.deepEqual(s.told, []); assert.equal(years(s).length, 1);
});

test('5. another price in the setting: he isn\'t charged, his plan ends on its last day, and Graham is told', async t => {
  for (const [name, when, mails] of [['before the reminder', PAID + HOUR, 0], ['between the reminder and the charge', REMIND + HOUR, 1]]) await t.test(name, async t => {
    const s = await world(t); await through(s, when); s.env.TRIP_OFFER = JSON.stringify({...YEARLY, plans: [{...ANNUAL, price: 99}]}); await through(s, END); assert.equal(charges(s).length, 0); assert.equal(reminders(s).length, mails); assert.equal((await cover(s)).ended.at, END);
    assert.equal(s.told.filter(w => /agreed to \$88\.50, and the setting has another price/.test(w)).length, 1); assert.match(s.notes('ann').at(-1).words, /price of our plan has changed/);
  });
  await t.test('no price that can be read: nobody is charged until there is one', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.env.TRIP_OFFER = '{'; await s.tick(CHARGE); assert.equal(charges(s).length, 0); assert.equal(s.told.filter(w => /no annual plan that can be read/.test(w)).length, 1); s.env.TRIP_OFFER = JSON.stringify(YEARLY); await s.tick(CHARGE + HOUR); assert.equal(charges(s).length, 1);
  });
  await t.test('and still none after his last day: it ends', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); delete s.env.TRIP_OFFER; await through(s, END + HOUR); s.env.TRIP_OFFER = JSON.stringify(YEARLY); await s.tick(END + 2 * HOUR); assert.equal(charges(s).length, 0); assert.equal((await cover(s)).ended.at, END); assert.equal(root(s).renew_ended_why, 'not charged'); });
});

// ---- 3 ----------------------------------------------------------------------------------------------------------------------
test('3. the reminder goes by email 30 days before the charge, with price, day and a link to cancel; without one nothing is charged', async t => {
  await t.test('what it says', async t => {
    const s = await world(t); s.phone('ann'); await s.tick(REMIND - 15 * MINUTE); assert.equal(reminders(s).length, 0); s.pushes.length = 0; await s.tick(REMIND); await s.tick(REMIND + 24 * HOUR); const [letter] = reminders(s); assert.equal(reminders(s).length, 1); assert.equal(s.pushes.length, 0, 'by email');
    assert.match(letter.body, /^Your plan renews\. On April 2, 2028, or in the days right after if something holds it up, we charge \$88\.50 to your card for another year, through April 5, 2029\. .*cancel before April 2, 2028\. .* through April 5, 2028, .*\n\nCancel the renewal here\. .*\nhttps:\/\/skippercast\.com\/plan\/cancel\/[0-9a-f]{64}$/);
    // Long after it was sent, and signed out: the link shows a button, and only the button cancels.
    s.set(CHARGE - HOUR); const path = new URL(letter.body.split('\n').at(-1)).pathname; assert.match((await s.call(null, 'GET', path)).text, /Yes, cancel the renewal/); assert.ok((await cover(s)).covered.renews); assert.equal((await s.call(null, 'POST', path)).status, 200); await through(s, END); assert.equal(charges(s).length, 0);
    const {words} = s.sql.prepare("SELECT words FROM plan_message WHERE key LIKE '%:reminder:%'").get(); assert.doesNotMatch(words, /cancel\/[0-9a-f]/, 'the token is only in the letter');
  });
  for (const [name, send, letters] of [['refused every time', () => ({status: 'failed'}), n => n > 30], ['the answer stays open: no second letter, and no charge', () => ({status: 'open', id: 'made-up-open'}), n => n === 1], ['it throws', () => { throw Error('x'); }, n => n === 1]]) await t.test(name, async t => {
    const s = await world(t); await s.tick(REMIND - MINUTE); const refs = []; plugs.email = {async send(env, m) { if (/Your plan renews\./.test(m.body)) refs.push(m.ref); return send(); }};
    for (let now = REMIND; now < TOO_LATE; now += 6 * HOUR) await s.tick(now); assert.ok(letters(refs.length), String(refs.length)); assert.equal(new Set(refs).size, refs.length, 'each try has a ref of its own'); assert.equal((await cover(s)).covered.renews, true);
    await s.tick(TOO_LATE); assert.equal((await cover(s)).covered.renews, false); assert.equal(s.told.filter(w => /no reminder was accepted 15 days before/.test(w)).length, 1); plugs.email = s.sender; await through(s, END); assert.equal(charges(s).length, 0); assert.equal((await cover(s)).ended.at, END); assert.ok(stages(s).includes('renewal:again'));
  });
  for (const [name, when, charged] of [['accepted at the last moment that counts', LIMIT, 1], ['accepted a minute too late', TOO_LATE, 0]]) await t.test(name, async t => { const s = await world(t); plugs.email = null; await s.tick(REMIND); s.set(when); plugs.email = s.sender; await s.tick(when); await through(s, CHARGE); assert.equal(charges(s).length, charged); });
});

// ---- 6 ----------------------------------------------------------------------------------------------------------------------
test('6. cancelling: two taps on his page, cover to the last day, one confirmation with that day', async t => {
  const s = await world(t); assert.match((await s.call('ann', 'GET', '/plan?lang=en')).text, /The next charge is \$88\.50 on April 2, 2028[^]*href="\/plan\/cancel/); const page = await s.call('ann', 'GET', '/plan/cancel?lang=en'); assert.match(page.text, /<form method="post" action="\/plan\/cancel/); assert.ok((await cover(s)).covered.renews, 'opening it cancels nothing');
  assert.equal((await s.call('ann', 'POST', '/plan/cancel', new URLSearchParams({}), {'Sec-Fetch-Site': 'cross-site', Origin: 'https://example.com'})).status, 403); assert.ok((await cover(s)).covered.renews); s.mail.length = 0;
  const [one, two] = await Promise.all([1, 2].map(() => s.call('ann', 'POST', '/plan/cancel?lang=en', new URLSearchParams({})))); assert.ok([one, two].some(r => /through April 5, 2028/.test(r.text)));
  assert.equal(s.mail.length, 1); assert.match(s.mail[0].body, /^You cancelled the renewal\. Nothing more is charged\. You're covered through April 5, 2028\./); assert.match((await s.call('ann', 'GET', '/plan?lang=en')).text, /It doesn&#39;t renew/); await through(s, END); assert.equal(charges(s).length, 0); assert.equal(reminders(s).length, 0); assert.equal((await cover(s)).ended.at, END); assert.equal(s.mail.length, 1);
});

test('6. somebody locked out: a page takes his address and always answers the same, a link in the letter, and only the button behind it cancels', async t => {
  const s = await world(t, {who: ['ann', 'pat']}); await s.call('pat', 'POST', '/plan/cancel', new URLSearchParams({})); s.person('kim'); s.address('kim'); s.mail.length = 0;
  const ask = (email, lang = 'en') => s.call(null, 'POST', '/plan/cancel/link?lang=' + lang, new URLSearchParams({email})), page = await s.call(null, 'GET', '/plan/cancel?lang=en'); assert.match(page.text, /type="email"/);
  const answers = []; for (const email of ['ann@example.com', 'pat@example.com', 'kim@example.com', 'nobody@example.com', ' ANN@example.com ']) answers.push(await ask(email)); assert.equal(new Set(answers.map(r => r.status + r.text)).size, 1); assert.equal(answers[0].status, 200);
  assert.deepEqual(s.mail.map(m => m.owner), ['ann', 'ann'], 'a letter only where a plan renews'); assert.equal((await ask('no address')).status, 400);
  const [path] = /\/plan\/cancel\/[0-9a-f]{64}/.exec(s.mail[0].body), stored = JSON.stringify(s.sql.prepare('SELECT * FROM plan_link').all()); assert.ok(!stored.includes(path.split('/').at(-1)), 'only its hash is stored');
  for (let i = 0; i < 3; i++) await s.call(null, 'GET', path); assert.ok((await cover(s)).covered.renews, 'opening it cancels nothing'); assert.equal((await s.call(null, 'POST', path, null, {'Sec-Fetch-Site': 'cross-site', Origin: 'https://example.com'})).status, 403); assert.ok((await cover(s)).covered.renews);
  assert.match((await s.call(null, 'POST', path)).text, /The renewal is cancelled/); assert.equal((await cover(s)).covered.renews, false); assert.match((await s.call(null, 'POST', path)).text, /Nothing to cancel/); assert.equal(stages(s).filter(x => x === 'renewal').length, 1);
  for (const wrong of ['0'.repeat(64), 'x', path.split('/').at(-1).slice(1)]) assert.equal((await s.call(null, 'POST', '/plan/cancel/' + wrong)).status, 404); s.set(PAID + 25 * HOUR); assert.equal((await s.call(null, 'GET', path)).status, 404); await s.tick(PAID + 26 * HOUR); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_link').get().n, 0);
});
test('6. limited like the sign-in link: three letters for an address, ten asks for a caller, and the same answer after that', async t => {
    const s = await world(t), {exec} = s.sql; s.mail.length = 0; s.sql.exec = sql => /DELETE FROM request_limits/.test(sql) ? undefined : exec.call(s.sql, sql); const said = []; for (let i = 0; i < 5; i++) said.push((await s.call(null, 'POST', '/plan/cancel/link', new URLSearchParams({email: 'ann@example.com'}))).text);
    assert.equal(s.mail.length, 3); assert.equal(new Set(said).size, 1); delete s.sql.exec;
});

test('6. he cancels while the charge is under way and it succeeds: refunded in full at once, and cover to the old last day', async t => {
  const s = await world(t); await through(s, CHARGE - MINUTE); s.mail.length = 0; s.bank.meanwhile(async () => { assert.equal(await cancelRenewal(s.env, root(s).id, s.now), true); }); s.set(CHARGE); await settlePlans(s.env, CHARGE); await s.tick(CHARGE + 30 * MINUTE);
  assert.equal(charges(s).length, 1); assert.deepEqual(s.back(), [PRICE]); assert.equal(years(s)[0].refused, 'renewal over'); assert.equal(await last(s), '2028-04-05'); assert.equal(s.places(), 1); assert.ok(s.mail.some(m => /You cancelled the renewal/.test(m.body))); assert.ok(s.mail.some(m => /We send your \$88\.50 back in full\. It was for another year/.test(m.body)));
  await s.tick(END); assert.equal((await cover(s)).ended.at, END); assert.equal(s.places(), 1, 'a message missed on the last evening could still bring days'); await s.tick(END + 24 * HOUR); assert.equal(s.places(), 0); assert.deepEqual(s.back(), [PRICE]);
});
test('6. nobody knows yet whether it was charged when he cancels, and it is found to be paid', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('taken, no answer'); await s.tick(CHARGE); await s.call('ann', 'POST', '/plan/cancel', new URLSearchParams({})); assert.match(s.notes('ann').at(-1).words, /already with Stripe\..* all of it back to your card\./); await s.tick(CHARGE + HOUR); assert.deepEqual(s.back(), [PRICE]); assert.equal(await last(s), '2028-04-05'); });

// ---- 7 ----------------------------------------------------------------------------------------------------------------------
test('7. each payment has its own 30 days for the full price, and a refunded year ends the cover where the year before ends', async t => {
  const press = (s, id) => s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: id}));
  await t.test('before the new year has begun', async t => {
    const s = await world(t); await through(s, CHARGE); const [year] = years(s); await press(s, root(s).id); assert.deepEqual(s.back(), [], 'the first payment is too old'); assert.match((await s.call('ann', 'GET', '/plan/refund?lang=en&order=' + year.id)).text, /stay covered through April 5, 2028/);
    await Promise.all([press(s, year.id), press(s, year.id)]); assert.deepEqual(s.back(), [PRICE]); assert.deepEqual([await last(s), (await cover(s)).covered.renews], ['2028-04-05', false]); assert.match(s.notes('ann').at(-1).words, /for the next year goes back.* through April 5, 2028\.$/); assert.equal(s.places(), 1); assert.equal(s.ends('ann').length, 0);
    await s.tick(END); assert.equal((await cover(s)).ended.at, END); assert.equal(s.places(), 1, 'a message missed on the last evening could still bring days'); await s.tick(END + 24 * HOUR); assert.equal(s.places(), 0); await s.tick(at('2029-04-02', 9, 0, SUMMER)); assert.equal(charges(s).length, 1);
  });
  await t.test('after it has begun: at once, until the 30th day', async t => {
    for (const [now, back] of [[at('2028-05-02', 23, 59, SUMMER), [PRICE]], [at('2028-05-03', 0, 0, SUMMER), []]]) await t.test(String(back.length), async t => { const s = await world(t); await through(s, CHARGE); await s.tick(END); s.set(now); await press(s, years(s)[0].id); assert.deepEqual(s.back(), back); assert.equal(Boolean((await cover(s)).covered), !back.length); assert.equal(s.places(), Number(!back.length)); });
  });
  await t.test('by hand in Stripe\'s dashboard', async t => { const s = await world(t); await through(s, CHARGE); await s.hook(s.bank.refundByHand(charges(s)[0], PRICE)); assert.equal(await last(s), '2028-04-05'); assert.equal((await cover(s)).covered.renews, false); assert.equal(s.places(), 1); });
  await t.test('the service ends in the first year: both payments are worked out, each from its own days', async t => {
    // By hand. Said on April 3, 2028 at once: the first year has 366 days (February 29, 2028 is in it), April 6, 2027 to April 5, 2028. April 3 isn't used, so April 3, 4 and 5 are left: 8850 × 3 ÷ 366 = 72.5…, up to 73.
    // The second year, April 6, 2028 to April 5, 2029, hasn't begun: all 365 of 365 are left, 8850.
    const s = await world(t); await through(s, CHARGE); s.set(at('2028-04-03', 12, 0, SUMMER)); await stopService(s.env, {lastDay: null, caseName: 'alerts missed', reason: 'made up', by: 'admin'}, s.now); await s.tick(s.now + 15 * 60000); assert.deepEqual(s.back().sort((a, b) => a - b), [73, PRICE]); assert.equal(await last(s), undefined);
  });
  await t.test('in the second one: only that payment', async t => {
    // The last day is June 30, 2028. Used from April 6: 25 + 31 + 30 = 86 days of 365, 279 left: 8850 × 279 ÷ 365 = 6764.7…, up to 6765.
    const s = await world(t); await through(s, CHARGE); await s.tick(at('2028-05-10', 9, 0, SUMMER)); assert.ok((await stopService(s.env, {lastDay: '2028-06-30', caseName: null, reason: 'made up', by: 'admin'}, s.now)).endsAt); assert.equal(s.notes('ann').at(-1).stage, 'notice'); await s.tick(at('2028-07-01', 0, 0, SUMMER)); assert.deepEqual(s.back(), [6765]);
  });
});

// ---- 1 ----------------------------------------------------------------------------------------------------------------------
test('1. the box is there only for somebody we can remind, it is unticked, and what stood beside it is stored', async t => {
  const s = await planWorld(t, PAID, {sale: YEARLY}); s.renewals(); s.person('ann'); const trip = await s.trip('ann', '2027-04-08'), consent = async () => (await s.join('ann', trip, 'annual')).text, BOX = /<input type="checkbox" name="renew"/;
  assert.doesNotMatch(await consent(), BOX, 'no address'); assert.match(await consent(), /It never renews\. Nothing is charged later\./); s.address('ann'); plugs.email = null; assert.doesNotMatch(await consent(), BOX, 'no sender'); plugs.email = s.sender; const log = plugs.noteStop; plugs.noteStop = null; assert.doesNotMatch(await consent(), BOX, 'no log outside the database'); plugs.noteStop = log;
  const page = await consent(); assert.match(page, BOX); assert.doesNotMatch(page, /<input[^>]*checked/); assert.doesNotMatch(page, /name="renew"[^>]*required/); assert.match(page, /Renew my plan each year, until I cancel\. You charge \$88\.50 three days before the last day I have paid for, or in the days right after if something holds it up\. It never comes earlier\. If I pay today, that is April 2, 2028\. If my last day moves later, the charge moves with it\. You email me 30 days before that day, with the day and the price\. If the email can(?:&#39;|')t be sent then, you try again\. If it can(?:&#39;|')t be sent by 15 days before, you charge nothing and my plan ends\. I can cancel any time/); assert.match(page, /12 months/);
  const agreed = () => ({...s.sql.prepare('SELECT words FROM plan_consent ORDER BY rowid DESC').get()}).words;
  assert.ok((await s.pay('ann', trip, 'annual')).url); assert.equal(root(s).renews, 0); assert.match(agreed(), /^\[ \] Renew my plan each year, until I cancel\./m);
  // He goes back and ticks it: a page of its own, and the first one is closed.
  const {url} = await s.pay('ann', trip, 'annual', {renew: 'yes'}); assert.match(agreed(), /^\[x\] Renew my plan each year, until I cancel\. You charge \$88\.50 three days before the last day I have paid for, or in the days right after if something holds it up\. It never comes earlier\. If I pay today, that is April 2, 2028\./m); assert.equal(s.order('ann').renews, 1); assert.deepEqual(s.bank.all('checkout.session').map(p => p.status).sort(), ['expired', 'open']); await s.hook(s.bank.finishPage(url)); assert.ok((await cover(s)).covered.renews);
  assert.match(s.notes('ann')[0].words, /It renews each year: the next charge is \$88\.50 on April 2, 2028/);
});
test('1. He sends the form in English, goes back and sends it in Spanish: a page of its own with the Spanish words, and the first one is closed', async t => {
  const s = await planWorld(t, PAID, {sale: YEARLY}); s.renewals(); s.person('ann'); s.address('ann'); const trip = await s.trip('ann', '2027-04-08'), pages = () => s.bank.all('checkout.session');
  const pay = async (lang, more = {renew: 'yes'}) => { const seen = /name="seen" value="([0-9a-f]+)"/.exec((await s.join('ann', trip, 'annual', lang)).text)[1]; await s.call('ann', 'POST', `/plan/pay?lang=${lang}`, new URLSearchParams({trip, plan: 'annual', seen, agree: 'yes', new: 'yes', ...more})); const open = pages().filter(p => p.status === 'open'); assert.equal(open.length, 1); return open[0]; };
  const en = await pay('en'), es = await pay('es'), agreed = s.sql.prepare('SELECT words FROM plan_consent ORDER BY rowid DESC').get().words; assert.notEqual(en.id, es.id); assert.notEqual(en.custom_text.submit.message, es.custom_text.submit.message); assert.ok(agreed.includes('[x] ' + es.custom_text.submit.message));
  assert.equal((await pay('es')).id, es.id, 'the same words: the same page'); assert.equal(pages().length, 2);
  // Without the box Stripe's page has no words of ours, so the language changes nothing there.
  const plain = await pay('en', {}); assert.equal((await pay('es', {})).id, plain.id);
});
test('1. He sends the form in English and in Spanish at the same moment: only the words that his page shows are kept as agreed', async t => {
  const s = await planWorld(t, PAID, {sale: YEARLY}); s.renewals(); s.person('ann'); s.address('ann'); const trip = await s.trip('ann', '2027-04-08'), seen = {};
  for (const lang of ['en', 'es']) seen[lang] = /name="seen" value="([0-9a-f]+)"/.exec((await s.join('ann', trip, 'annual', lang)).text)[1];
  const send = lang => s.call('ann', 'POST', `/plan/pay?lang=${lang}`, new URLSearchParams({trip, plan: 'annual', seen: seen[lang], agree: 'yes', new: 'yes', renew: 'yes'}));
  // The Spanish one has found no open page yet when the English one makes its own.
  let first; const free = s.heldAfter(/^SELECT o\.\*,\(SELECT c\.words/, async () => { first = await send('en'); }), second = await send('es'); assert.ok(free());
  assert.match(first.text, /checkout\.stripe\.test/); assert.doesNotMatch(second.text, /checkout\.stripe\.test/); assert.match(second.text, /Lo enviaste dos veces/); assert.match(second.text, /No se cobró nada/); assert.doesNotMatch(second.text, /Stripe/);
  const pages = s.bank.all('checkout.session'), agreed = s.sql.prepare('SELECT words FROM plan_consent').all(); assert.deepEqual([pages.length, agreed.length], [1, 1]); assert.ok(agreed[0].words.includes('[x] ' + pages[0].custom_text.submit.message));
});
for (const [name, other] of [['in the other language', {renew: 'yes'}], ['without the box', {}]]) test(`1. He sends the form, and once more ${name} before the first page is made: one page takes money, and it has an order`, async t => {
  const s = await planWorld(t, PAID, {sale: YEARLY}); s.renewals(); s.person('ann'); s.address('ann'); const trip = await s.trip('ann', '2027-04-08'), seen = {};
  for (const lang of ['en', 'es']) seen[lang] = /name="seen" value="([0-9a-f]+)"/.exec((await s.join('ann', trip, 'annual', lang)).text)[1];
  const send = (lang, more) => s.call('ann', 'POST', `/plan/pay?lang=${lang}`, new URLSearchParams({trip, plan: 'annual', seen: seen[lang], agree: 'yes', new: 'yes', ...more})), url = r => /href="(https:\/\/checkout\.stripe\.test\/[^"]+)"/.exec(r.text)?.[1];
  // The first one has its order and no page yet.
  let second; const free = s.heldAfter(/^INSERT INTO plan_consent/, async () => { second = await send('es', other); }), first = await send('en', {renew: 'yes'}); assert.ok(free());
  assert.equal(url(first), undefined); assert.match(first.text, /You sent this twice/); assert.match(first.text, /Nothing was charged/); assert.doesNotMatch(first.text, /reach Stripe/); assert.ok(url(second)); assert.deepEqual(s.bank.all('checkout.session').map(p => p.status).sort(), ['expired', 'open']);
  await s.hook(s.bank.finishPage(url(second))); assert.ok((await cover(s)).covered); assert.equal(s.places(), 1); assert.deepEqual(s.back(), []); assert.ok(!s.told.some(w => /an order we don't know/.test(w)));
});
// Stripe allows 1,200 characters beside its button: https://docs.stripe.com/api/checkout/sessions/create (custom_text.submit.message).
for (const lang of ['en', 'es']) test(`1. Stripe's page saves the card only for whoever ticked the box, beside the words he agreed to: ${lang}`, async t => {
  const s = await planWorld(t, PAID, {sale: YEARLY}); s.renewals(); s.person('ann'); s.address('ann'); const trip = await s.trip('ann', '2027-04-08');
  const pay = async more => { const seen = /name="seen" value="([0-9a-f]+)"/.exec((await s.join('ann', trip, 'annual', lang)).text)[1]; return /href="(https:\/\/checkout\.stripe\.test\/[^"]+)"/.exec((await s.call('ann', 'POST', `/plan/pay?lang=${lang}`, new URLSearchParams({trip, plan: 'annual', seen, agree: 'yes', new: 'yes', ...more}))).text)[1]; };
  const open = () => s.bank.all('checkout.session').find(p => p.status === 'open'), row = () => ({...s.sql.prepare("SELECT customer_id,method_id FROM billing_item WHERE kind='pay' ORDER BY rowid DESC").get()});
  await pay({}); assert.deepEqual([open().customer, open().custom_text, open().payment_intent_data.setup_future_usage], [undefined, undefined, undefined]); assert.deepEqual(row(), {customer_id: null, method_id: null}); assert.equal(s.bank.all('customer').length, 0, 'Stripe hears of no customer');
  const url = await pay({renew: 'yes'}), words = open().custom_text.submit.message, agreed = s.sql.prepare('SELECT words FROM plan_consent ORDER BY rowid DESC').get().words.split('\n');
  assert.ok(agreed.includes('[x] ' + words), words); assert.ok(words.length <= 1200, String(words.length)); assert.equal(open().payment_intent_data.setup_future_usage, 'off_session'); assert.equal(open().customer, row().customer_id); assert.equal(s.bank.all('customer').length, 1);
  assert.equal(row().method_id, null, 'nothing is saved before he has paid'); await s.hook(s.bank.finishPage(url)); const paid = s.bank.all('payment_intent')[0]; assert.equal(row().method_id, paid.payment_method);
  await through(s, CHARGE); assert.equal(charges(s).length, 1); assert.deepEqual([charges(s)[0].payment_method, charges(s)[0].customer], [paid.payment_method, paid.customer], 'the card he paid with');
});
test('1. unticked and paid: no card stays with us', async t => { const s = await world(t, {renew: false}); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM billing_item WHERE method_id IS NOT NULL OR customer_id IS NOT NULL').get().n, 0); });
test('1. Stripe gives no answer while the page is made: he presses again, and there is one page and one customer', async t => {
  for (const [name, troubles] of [['the customer', ['lost, no answer']], ['the customer, made all the same', ['taken, no answer']], ['the page', [undefined, 'lost, no answer']], ['the page, made all the same', [undefined, 'taken, no answer']]]) await t.test(name, async t => {
    const s = await planWorld(t, PAID, {sale: YEARLY}); s.renewals(); s.person('ann'); s.address('ann'); const trip = await s.trip('ann', '2027-04-08');
    s.bank.next(...troubles); assert.equal((await s.pay('ann', trip, 'annual', {renew: 'yes'})).url, null); s.set(s.now + MINUTE); const {url, text} = await s.pay('ann', trip, 'annual', {renew: 'yes'}); assert.ok(url, text);
    assert.equal(s.bank.all('customer').length, 1); assert.equal(s.bank.all('checkout.session').length, 1); await s.hook(s.bank.finishPage(url)); await through(s, CHARGE); assert.equal(charges(s).length, 1); assert.equal(years(s).length, 1);
  });
});
test('1. he paid after the copy that the database is put back from: his card comes back with the payment, and the next year is charged once', async t => {
  const s = await planWorld(t, PAID, {sale: YEARLY}); s.renewals(); s.person('ann'); s.address('ann'); const {url} = await s.pay('ann', await s.trip('ann', '2027-04-08'), 'annual', {renew: 'yes'}), back = s.copy();
  s.set(PAID + 5 * MINUTE); await s.hook(s.bank.finishPage(url)); s.set(PAID + HOUR); await s.restored(back()); await s.tick(); assert.equal(await last(s), '2028-04-05'); assert.equal((await cover(s)).covered.renews, true);
  await through(s, CHARGE); assert.equal(charges(s).length, 1); assert.equal(charges(s)[0].payment_method, s.bank.all('payment_intent')[0].payment_method); assert.equal(await last(s), '2029-04-05'); assert.deepEqual(s.back(), []);
});
test('1. he ticks the box before midnight and pays after it: his year ends a day later, and he is charged three days before its last day, as the box said', async t => {
  // April 5, 11:50 pm, and ten past midnight. By hand: the last day is April 6, 2028, and three days before it is April 3.
  const s = await planWorld(t, at('2027-04-05', 23, 50, SUMMER), {sale: YEARLY}); s.renewals(); s.person('ann'); s.address('ann'); const {url} = await s.pay('ann', await s.trip('ann', '2027-04-08'), 'annual', {renew: 'yes'}); assert.ok(url);
  assert.match(s.sql.prepare('SELECT words FROM plan_consent').get().words, /You charge \$88\.50 three days before the last day I have paid for, or in the days right after if something holds it up\. It never comes earlier\. If I pay today, that is April 2, 2028\. If my last day moves later, the charge moves with it/);
  s.set(at('2027-04-06', 0, 10, SUMMER)); await s.hook(s.bank.finishPage(url)); assert.equal(await last(s), '2028-04-06'); assert.match(s.notes('ann')[0].words, /the next charge is \$88\.50 on April 3, 2028/);
  await s.tick(at('2028-03-04', 10, 0)); assert.match(reminders(s)[0].body, /On April 3, 2028, or in the days right after if something holds it up, we charge \$88\.50/); await s.tick(at('2028-04-02', 23, 59, SUMMER)); assert.equal(charges(s).length, 0); await s.tick(at('2028-04-03', 9, 0, SUMMER)); assert.equal(charges(s).length, 1);
});
test('1. unticked: the same year at the same price, and it ends', async t => { const s = await world(t, {renew: false}); assert.equal(await last(s), '2028-04-05'); assert.match(s.notes('ann')[0].words, /You paid \$88\.50, .* It ends then, and nothing more is charged\./); await through(s, END); assert.equal(s.mail.filter(m => /renew/i.test(m.body)).length, 0); assert.equal(charges(s).length, 0); assert.equal((await cover(s)).ended.at, END); assert.equal((await s.call('ann', 'POST', '/plan/cancel?lang=en', new URLSearchParams({}))).status, 200); });
test('1. a tick that the page never offered counts for nothing', async t => { const s = await planWorld(t, PAID, {sale: {...SALE, plans: [ANNUAL, {...PASS}]}}); s.person('ann'); const trip = await s.trip('ann', '2027-04-08'); await s.pay('ann', trip, 'annual', {renew: 'yes'}); assert.equal(s.order('ann').renews, 0); });
test('1. nor does one for another plan', async t => { const other = await planWorld(t, PAID, {sale: {...SALE, plans: [{...FOUNDING}, ANNUAL]}}); other.renewals(); other.person('ann'); other.address('ann'); await other.pay('ann', await other.trip('ann', '2027-04-08'), 'founding', {renew: 'yes'}); assert.equal(other.order('ann').renews, 0); });

test('1. a trip after the last day of a plan that renews is saved without a warning; of one that ends it says so', async t => {
  for (const renew of [true, false]) await t.test(String(renew), async t => { const s = await world(t, {renew}); s.set(at('2028-02-20', 10)); const r = await s.save('ann', '2028-04-20', {carries: undefined}); assert.equal(r.status === 201, renew, r.text); });
});

// ---- 8 ----------------------------------------------------------------------------------------------------------------------
test('8. thirty days for a missed message move the last day, and with it the reminder and the charge', async t => {
  const missed = (s, id) => s.sql.prepare("INSERT INTO trip_remedy(id,owner,trip_id,remedy,created_at) VALUES(?,'ann',?,'renewal 30 days later',?)").run(id, 'trip-' + id, new Date(s.now).toISOString());
  await t.test('before the reminder', async t => {
    // April 5 and 30 days is May 5: charged on May 2, reminded on April 2.
    const s = await world(t); missed(s, 'a'); await through(s, REMIND); assert.equal(await last(s), '2028-05-05'); assert.equal(reminders(s).length, 0); await s.tick(CHARGE); assert.equal(charges(s).length, 0); assert.match(reminders(s)[0].body, /On May 2, 2028, or in the days right after if something holds it up, we charge/); await s.tick(at('2028-05-02', 9, 0, SUMMER)); assert.equal(charges(s).length, 1); assert.equal(await last(s), '2029-05-05');
  });
  await t.test('after it: not on the day it named, but 30 days later, with a reminder of its own', async t => { const s = await world(t); await through(s, REMIND + HOUR); missed(s, 'a'); await s.tick(REMIND + 2 * HOUR); await s.tick(CHARGE); assert.equal(charges(s).length, 0); assert.deepEqual(reminders(s).map(m => /On (\w+ \d+)/.exec(m.body)[1]), ['April 2', 'May 2']); await s.tick(at('2028-05-02', 9, 0, SUMMER)); assert.equal(charges(s).length, 1); });
  await t.test('after the charge: they come at the end of the new year', async t => { const s = await world(t); await through(s, CHARGE); missed(s, 'a'); await s.tick(CHARGE + HOUR); assert.equal(await last(s), '2029-05-05'); assert.equal(years(s)[0].starts_at, END); });
  await t.test('given to the old year at the moment the charge is taken: the new one begins later', async t => {
    const s = await world(t); await through(s, CHARGE); missed(s, 'a'); s.sql.prepare("UPDATE trip_remedy SET order_id=? WHERE id='a'").run(root(s).id); await s.tick(CHARGE + HOUR); await s.tick(CHARGE + 2 * HOUR); assert.equal(years(s)[0].starts_at, at('2028-05-06', 0, 0, SUMMER)); assert.equal(await last(s), '2029-05-05');
  });
});

// ---- 9 ----------------------------------------------------------------------------------------------------------------------
test('9. closing the account cancels the renewal, and a chargeback stops it for good', async t => {
  const close = async s => { const {closing} = (await s.call('ann', 'DELETE', '/api/privacy', {confirmed: true})).json; assert.equal((await s.call('ann', 'DELETE', '/api/privacy', {confirmed: true, closing: closing.yes})).status, 200); };
  await t.test('closed', async t => { const s = await world(t); await through(s, CHARGE - HOUR); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_link').get().n, 1); await close(s); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_link').get().n, 0); await through(s, END); assert.equal(charges(s).length, 0); assert.equal(s.places(), 0); assert.equal(s.sql.prepare('SELECT renew_ended_why AS w FROM plan_order').get().w, 'account closed'); });
  await t.test('closed while the charge is open, and it was paid', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('taken, no answer'); await s.tick(CHARGE); await close(s); await s.tick(CHARGE + HOUR); assert.deepEqual(s.back(), [PRICE]); });
  for (const won of [true, false]) await t.test('chargeback, ' + (won ? 'won' : 'open'), async t => {
    const s = await world(t); await s.tick(at('2027-06-01', 9, 0, SUMMER)); const said = s.bank.dispute(s.payment('ann'), 'needs_response'); await s.hook(said); if (won) { const d = s.bank.get(said.data.object.id); d.status = 'won'; await s.hook(s.bank.event('charge.dispute.closed', d)); assert.equal(await last(s), '2028-04-05'); assert.equal((await cover(s)).covered.renews, false); }
    await through(s, END); assert.equal(charges(s).length, 0); assert.equal(reminders(s).length, 0); assert.match(s.notes('ann').at(-1).words, /doesn't renew any more/);
  });
  await t.test('won before we heard of it at all', async t => { const s = await world(t), said = s.bank.dispute(s.payment('ann'), 'needs_response'), d = s.bank.get(said.data.object.id); d.status = 'won'; await s.tick(PAID + 2 * HOUR); assert.equal(await last(s), '2028-04-05'); assert.equal((await cover(s)).covered.renews, false); await through(s, END); assert.equal(charges(s).length, 0); });
  await t.test('a bank that only asks stops nothing', async t => { const s = await world(t); await s.hook(s.bank.dispute(s.payment('ann'), 'warning_needs_response')); await through(s, CHARGE); assert.equal(charges(s).length, 1); });
});

// ---- 10 ---------------------------------------------------------------------------------------------------------------------
test('10. from April 1, with founding over, the annual plan is the offer, and the pass after "Not now"; without the setting there is none', async t => {
  const plans = [{...FOUNDING, until: '2027-03-31'}, ANNUAL, PASS], s = await planWorld(t, at('2027-03-31', 23, 0, SUMMER), {sale: {...SALE, plans}}); s.person('ann'); const trip = await s.trip('ann', '2027-04-08'), offer = async () => (await s.call('ann', 'GET', `/offer?trip=${trip}&lang=en`)).text;
  assert.match(await offer(), /plan=founding/); assert.equal((await s.join('ann', trip, 'annual')).status, 404); s.set(at('2027-04-01', 0, 0, SUMMER)); assert.match(await offer(), /\$88\.50 a year\.<\/strong> It covers 12 months\. It renews only if you tick a box/); assert.match(await offer(), /plan=annual/); assert.equal((await s.join('ann', trip, 'annual')).status, 200); delete s.env.TRIP_OFFER; assert.equal((await s.join('ann', trip, 'annual')).status, 404);
});
