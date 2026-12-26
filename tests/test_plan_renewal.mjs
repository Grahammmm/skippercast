// K-12, part two: what must never go wrong with the charge of a renewal. The time between reminder and charge, nine in the morning on every day, a stop between two steps, a database
// put back to an earlier day, and many charges that nobody has an answer for. On the real Worker app with a memory database and the billing module's fake Stripe. Made-up people and prices.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {MESSAGES} from '../server/plan-copy.ts';
import {ANNUAL, at, HOUR, MINUTE, PASS, planWorld, SALE} from './helpers/plan-world.mjs';
const {coverageOf} = await import('../server/coverage.ts');
const {settlePlans, stopService} = await import('../server/plans.ts');
const renewal = await import('../server/renewal.ts');
const {plugs} = await import('../server/trip-plugs.ts');
const {consumeTripChecks} = await import('../server/trip-queue.ts');

const SUMMER = '-07:00', DAY = 24 * HOUR, PRICE = 8850, YEARLY = {...SALE, plans: [ANNUAL, PASS]};
// Paid on April 5, 2027: reminded on March 3, 2028, charged on April 2 and once more on April 3, over with April 5.
const PAID = at('2027-04-05', 10, 0, SUMMER), REMIND = at('2028-03-03', 9), CHARGE = at('2028-04-02', 9, 0, SUMMER), SECOND = CHARGE + DAY, END = at('2028-04-06', 0, 0, SUMMER), GRACE = END + 3 * DAY;
const cover = (s, owner = 'ann') => coverageOf(s.env, owner, s.now), last = async (s, owner) => (await cover(s, owner)).covered?.last;
const world = async (t, {sale = YEARLY, start = PAID, who = ['ann']} = {}) => { const s = await planWorld(t, start, {sale}); s.renewals(); for (const one of who) { s.person(one); s.address(one); await s.buys(one); } return s; };
const through = async (s, to) => { for (const moment of [REMIND, CHARGE, SECOND, END, GRACE]) if (moment > s.now && moment <= to) await s.tick(moment); if (s.now < to) await s.tick(to); };
const charges = s => s.bank.all('payment_intent').filter(p => p.off_session), years = s => s.sql.prepare('SELECT * FROM plan_order WHERE prior IS NOT NULL ORDER BY created_at').all().map(r => ({...r}));
const root = s => ({...s.sql.prepare('SELECT * FROM plan_order WHERE prior IS NULL').get()}), told = (s, words) => s.told.filter(w => words.test(w)).length;
const close = async s => { const {closing} = (await s.call('ann', 'DELETE', '/api/privacy', {})).json; assert.equal((await s.call('ann', 'DELETE', '/api/privacy', {closing: closing.yes})).status, 200); };
const paidFirst = s => s.bank.get(s.sql.prepare("SELECT payment_id AS id FROM billing_item WHERE kind='pay'").get().id);
const press = s => s.call('ann', 'POST', '/plan/cancel?lang=en', new URLSearchParams({}));
/** `what` happens while the next call is at Stripe. The function says whether it did. */
const during = (s, what) => { let done = false; s.bank.meanwhile(async () => { await what(); done = true; }); return () => done; };

// ---- fifteen days -----------------------------------------------------------------------------------------------------------
test('fifteen days are 15 times 24 hours between the accepted reminder and the charge', async t => {
  // By hand: 15 × 24 hours before 9 am on April 2 is 9 am on March 18. Charged on March 20 it is 8 am on March 5: the clocks went forward on March 12.
  const other = at('2027-03-23', 10, 0, SUMMER), then = at('2028-03-20', 9, 0, SUMMER);
  for (const [name, start, charge, limit] of [['no change of the clocks', PAID, CHARGE, at('2028-03-18', 9, 0, SUMMER)], ['over the change of the clocks', other, then, at('2028-03-05', 8)]])
    for (const [when, charged] of [[limit - MINUTE, 1], [limit, 1], [limit + 1, 0], [limit + 14 * HOUR, 0]]) await t.test(`${name}, ${(when - limit) / MINUTE} minutes`, async t => {
      const s = await world(t, {start}); plugs.email = null; await s.tick(charge - 30 * DAY); s.set(when); plugs.email = s.sender; await s.tick(when); await s.tick(charge); assert.equal(charges(s).length, charged);
    });
  await t.test('sent in time and accepted too late', async t => { const s = await world(t), limit = CHARGE - 15 * DAY; plugs.email = null; await s.tick(REMIND); plugs.email = {async send(env, message) { s.set(limit + MINUTE); return s.sender.send(env, message); }}; await s.tick(limit - MINUTE); assert.equal(s.mail.filter(m => /Your plan renews/.test(m.body)).length, 1); await through(s, CHARGE); assert.equal(charges(s).length, 0); });
});

// ---- nine in the morning ----------------------------------------------------------------------------------------------------
test('the charge and the second try are made at nine by the clock in California, also on the days it changes', async t => {
  for (const [name, paid, zone, nine] of [['spring, the charge', '2027-03-15', SUMMER, '2028-03-12'], ['autumn, the charge', '2027-11-08', '-08:00', '2028-11-05'], ['spring, the second try', '2027-03-14', SUMMER, '2028-03-12'], ['autumn, the second try', '2027-11-07', '-08:00', '2028-11-05']]) await t.test(name, async t => {
    const s = await world(t, {start: at(paid, 12, 0, zone)}), moment = at(nine, 9, 0, zone), before = Number(/second/.test(name)); await s.tick(moment - 30 * DAY + 2 * HOUR);
    if (before) { await s.tick(moment - DAY - 2 * HOUR); assert.equal(charges(s).length, 0); s.bank.next('declined'); await s.tick(moment - DAY + 2 * HOUR); }
    assert.equal(charges(s).length, before); await s.tick(moment - 1); assert.equal(charges(s).length, before, 'not before nine'); await s.tick(moment); assert.equal(charges(s).length, before + 1, 'at nine'); assert.ok((await cover(s)).covered.renews);
  });
});

// ---- a stop between two steps -----------------------------------------------------------------------------------------------
const STOPS = {
  'he cancels': s => renewal.cancelRenewal(s.env, root(s).id, s.now), 'we end the service': s => stopService(s.env, {lastDay: '2028-06-30', caseName: null, reason: 'made up', by: 'admin'}, s.now),
  'a bank takes the first payment back': s => s.hook(s.bank.dispute(paidFirst(s), 'needs_response')), 'the first payment is refunded in Stripe': s => s.hook(s.bank.refundByHand(paidFirst(s), PRICE)), 'he closes his account': close,
};
test('a run that is held up before it calls the module charges nothing when the renewal has been stopped meanwhile', async t => {
  for (const [name, stop] of Object.entries(STOPS)) {
    await t.test(`the first charge: ${name}`, async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); const free = s.heldAfter(/^INSERT INTO plan_order\(id,account,plan,price,covers_months,refund_until/, () => stop(s)); await settlePlans(s.env, CHARGE); assert.ok(free(), 'it was held up'); await through(s, GRACE); assert.equal(charges(s).length, 0); assert.equal(years(s).filter(y => y.paid_at !== null).length, 0); });
    await t.test(`the second try: ${name}`, async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); s.set(SECOND); const free = s.heldAfter(/FROM plan_message WHERE key IN/, () => stop(s)); await settlePlans(s.env, SECOND); assert.ok(free(), 'it was held up'); await through(s, GRACE); assert.equal(charges(s).length, 1); });
  }
  await t.test('Stripe turned the first one away, and he cancels before it is asked again', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.sql.exec("UPDATE billing_item SET method_id='pm_gone' WHERE kind='pay'"); await s.tick(CHARGE); s.sql.prepare("UPDATE billing_item SET method_id=? WHERE kind='pay'").run(s.bank.all('payment_method')[0].id); s.set(CHARGE + HOUR); const free = s.heldAfter(/FROM plan_message WHERE key IN/, () => STOPS['he cancels'](s)); await settlePlans(s.env, s.now); assert.ok(free()); await through(s, GRACE); assert.equal(charges(s).length, 0); });
  await t.test('nobody had an answer, and he cancels before we look for it', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('lost, no answer'); await s.tick(CHARGE); s.set(CHARGE + 15 * MINUTE); const free = s.heldAfter(/FROM plan_message WHERE key IN/, () => STOPS['he cancels'](s)); await settlePlans(s.env, s.now); assert.ok(free()); assert.equal(charges(s).length, 0); });
  for (const [name, setting, words] of [['another price', JSON.stringify({...YEARLY, plans: [{...ANNUAL, price: 99}]}), /the setting has another price/], ['no price that can be read', '{', /no annual plan that can be read/]]) await t.test(`the setting has ${name} by the second try`, async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); s.env.TRIP_OFFER = setting; await through(s, END); assert.equal(charges(s).length, 1); assert.equal(told(s, words), 1); assert.equal((await cover(s)).ended.at, END); });
});
test('a request that got no answer is not sent again after the cancel: he reads that it can still go through until that is certain, and nothing is charged', async t => {
  const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('lost, no answer'); await s.tick(CHARGE); assert.equal(charges(s).length, 0); s.set(CHARGE + 20 * MINUTE); const page = await press(s);
  for (const words of [page.text, s.notes('ann').at(-1).words]) { assert.match(words, /payment for the next year is already with Stripe\. It can still go through\. If it does, we send all of it back to your card\./); assert.doesNotMatch(words, /Nothing more is charged/); }
  // Every page that he can open until then says it too, and before his account closes he reads it.
  const letter = /\/plan\/cancel\/[0-9a-f]{64}/.exec(s.mail.find(m => /Your plan renews/.test(m.body)).body)[0], paths = ['/plan', '/plan/cancel', letter], STILL = {en: /renews?\. A payment for the next year is already with Stripe\. It can still go through/, es: /renueva\. Un pago del próximo año ya está en Stripe\. Todavía puede hacerse/}, SURE = {en: /Nothing more is charged/, es: /No se cobra nada más/};
  for (const path of paths) for (const lang of ['en', 'es']) { const {text} = await s.call('ann', 'GET', `${path}?lang=${lang}`); assert.match(text, STILL[lang], path); assert.doesNotMatch(text, SURE[lang], path); }
  for (const text of [(await press(s)).text, (await s.call(null, 'POST', letter + '?lang=en', new URLSearchParams({}))).text]) { assert.match(text, STILL.en); assert.doesNotMatch(text, SURE.en); }
  const {closing} = (await s.call('ann', 'DELETE', '/api/privacy', {})).json; assert.match(closing.en, /already with Stripe\. It can still go through\. If it does, we send all of it back to your card\.$/); assert.match(closing.es, /ya está en Stripe/);
  // Nobody sends it again, the module's own look neither. Stripe is asked for 20 hours, and two hours later no call can be on its way.
  await s.call('ann', 'GET', `/plan/done?order=${root(s).id}`); await s.tick(CHARGE + 45 * MINUTE); assert.equal(charges(s).length, 0);
  await s.tick(CHARGE + HOUR); await s.tick(CHARGE + 21 * HOUR); for (const path of paths) assert.match((await s.call('ann', 'GET', path + '?lang=en')).text, STILL.en, path); assert.equal(told(s, /has not said for 20 hours whether a yearly charge/), 1);
  await s.tick(CHARGE + 22 * HOUR + MINUTE); for (const path of paths) for (const lang of ['en', 'es']) { const {text} = await s.call('ann', 'GET', `${path}?lang=${lang}`); assert.doesNotMatch(text, STILL[lang], path); }
  assert.match((await press(s)).text, SURE.en); assert.equal(await last(s), '2028-04-05'); await through(s, GRACE); assert.equal((await cover(s)).ended.at, END); assert.equal(charges(s).length, 0); assert.deepEqual(s.back(), []);
});
test('the module could not be told of his cancel in that moment: the timer does it before anything is sent again', async t => {
  const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('lost, no answer'); await s.tick(CHARGE); s.set(CHARGE + 20 * MINUTE); const {prepare} = s.env.DB, off = () => s.sql.prepare('SELECT COUNT(*) AS n FROM billing_off').get().n;
  s.env.DB.prepare = query => { if (/^INSERT INTO billing_off/.test(query)) throw Error('stopped'); return prepare(query); }; const {status, text} = await press(s); s.env.DB.prepare = prepare; assert.equal(status, 200); assert.match(text, /can still go through/); assert.notEqual(root(s).renew_ended_at, null); assert.equal(off(), 0);
  await s.tick(CHARGE + HOUR); assert.equal(off(), 1); await through(s, GRACE); assert.equal(charges(s).length, 0); assert.deepEqual(s.back(), []);
});
test('the database is put back to when a request had no answer, and he has cancelled since: the module hears of it during its stop, and nothing is charged', async t => {
  const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('lost, no answer'); await s.tick(CHARGE); s.person('boss'); s.sql.prepare("UPDATE users SET role='admin' WHERE id='boss'").run(); s.env.FLEET_ENABLED = 'true'; const back = s.copy(), to = new Date(s.now).toISOString(); s.set(CHARGE + 5 * MINUTE); await press(s); const notes = s.log.map(({who, at}) => ({who, at})); s.set(CHARGE + 20 * MINUTE); back();
  const r = await s.call('boss', 'POST', '/api/plans/restored', {restored_to: to, notes}); assert.equal(r.status, 200, r.text); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM billing_stop').get().n, 1); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM billing_off').get().n, 1);
  for (let i = 0; i < 5; i++) { s.set(s.now + MINUTE); await s.call('boss', 'POST', '/api/plans/restored', {restored_to: to, read: true}); } assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM billing_stop').get().n, 0); await through(s, GRACE); assert.equal(charges(s).length, 0); assert.deepEqual(s.back(), []);
});
test('a bank has the money of the new year before he was told of it: nothing says that he is covered by it, and he hears it if we win', async t => {
  const RENEWED = /Your plan was renewed/, year = s => s.bank.get(charges(s)[0].id), wins = async (s, said) => { const d = s.bank.get(said.data.object.id); d.status = 'won'; await s.hook(s.bank.event('charge.dispute.closed', d)); };
  await t.test('the run stopped before it wrote the message', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); let left = true; const free = s.heldAfter(/^UPDATE plan_order AS o SET paid_at/, () => { left = false; }); await settlePlans(s.env, s.now, null, () => left); assert.ok(free()); assert.ok(years(s)[0].paid_at); assert.ok(!s.notes('ann').some(n => RENEWED.test(n.words)));
    s.set(CHARGE + 10 * MINUTE); const said = s.bank.dispute(year(s), 'needs_response'); await s.hook(said); await s.tick(CHARGE + HOUR); assert.ok(!s.notes('ann').some(n => RENEWED.test(n.words))); assert.ok(!s.mail.some(m => RENEWED.test(m.body))); assert.equal(await last(s), '2028-04-05');
    await wins(s, said); await s.tick(CHARGE + 2 * HOUR); assert.equal(s.mail.filter(m => RENEWED.test(m.body)).length, 1); assert.equal(await last(s), '2029-04-05');
  });
  await t.test('it happens between reading and writing', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); let said; const free = s.heldAfter(/^SELECT o\.\*,CASE WHEN o\.refused/, async () => { said = s.bank.dispute(year(s), 'needs_response'); assert.equal((await s.hook(said)).status, 200); }); s.set(CHARGE); await settlePlans(s.env, CHARGE); assert.ok(free()); assert.ok(years(s)[0].paid_at); assert.ok(!s.notes('ann').some(n => RENEWED.test(n.words)));
    await wins(s, said); await s.tick(CHARGE + HOUR); assert.equal(s.mail.filter(m => RENEWED.test(m.body)).length, 1);
  });
  await t.test('it was written, and waited for his mail service', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); plugs.email = null; await s.tick(CHARGE); assert.ok(s.notes('ann').some(n => RENEWED.test(n.words))); s.set(CHARGE + 10 * MINUTE); const said = s.bank.dispute(year(s), 'needs_response'); await s.hook(said); plugs.email = s.sender;
    await s.tick(CHARGE + HOUR); await s.tick(CHARGE + 2 * HOUR); assert.ok(!s.mail.some(m => RENEWED.test(m.body))); assert.ok(s.mail.some(m => /Your bank asked for a payment of your plan back/.test(m.body)), 'and it holds up no other'); await wins(s, said); await s.tick(CHARGE + 3 * HOUR); assert.equal(s.mail.filter(m => RENEWED.test(m.body)).length, 1);
  });
});
test('he has paid the next year, and a bank takes the money of this one: nothing says that his trips are checked before the next one begins', async t => {
  const RENEWED = /Your plan was renewed/, NOTICE = /We check your trips through/, mails = (s, words) => s.mail.filter(m => words.test(m.body)).length, notes = (s, words) => s.notes('ann').filter(n => words.test(n.words)).length, taken = s => s.hook(s.bank.dispute(paidFirst(s), 'needs_response'));
  await t.test('written before, and waiting for his mail service', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); plugs.email = null; await s.tick(CHARGE); assert.equal(notes(s, RENEWED), 1); s.set(CHARGE + HOUR); await taken(s); plugs.email = s.sender; await s.tick(CHARGE + 2 * HOUR); assert.equal((await cover(s)).covered, null); assert.equal(mails(s, RENEWED), 0); await s.tick(END + HOUR); assert.equal(await last(s), '2029-04-05'); assert.equal(mails(s, RENEWED), 1); });
  await t.test('not written yet', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); let left = true; const free = s.heldAfter(/^UPDATE plan_order AS o SET paid_at/, () => { left = false; }); await settlePlans(s.env, s.now, null, () => left); assert.ok(free()); assert.ok(years(s)[0].paid_at); s.set(CHARGE + HOUR); await taken(s); await s.tick(CHARGE + 2 * HOUR); assert.equal(notes(s, RENEWED), 0); await s.tick(END + HOUR); assert.equal(notes(s, RENEWED), 1); });
  await t.test('the notice that the service ends', async t => { const s = await world(t); await through(s, CHARGE); s.set(CHARGE + HOUR); await taken(s); assert.ok((await stopService(s.env, {lastDay: '2028-06-30', caseName: null, reason: 'made up', by: 'admin'}, s.now)).endsAt); await s.tick(CHARGE + 2 * HOUR); assert.equal(notes(s, NOTICE), 0); await s.tick(END + HOUR); assert.equal(notes(s, NOTICE), 1); assert.equal(await last(s), '2028-06-30'); });
});
test('a message that comes after the day until which a button gives the money back doesn\'t name it, and a payment that came too late says nothing of his other plans', async t => {
  const s = await world(t); await through(s, CHARGE - MINUTE); plugs.email = null; await s.tick(CHARGE); const renewed = () => s.notes('ann').find(n => n.stage === 'renewed').words; assert.match(renewed(), /Until May 2, 2028 a button on this page/); const said = s.bank.dispute(s.bank.get(charges(s)[0].id), 'needs_response'); await s.hook(said); s.set(at('2028-05-10', 12, 0, SUMMER));
  const d = s.bank.get(said.data.object.id); d.status = 'won'; await s.hook(s.bank.event('charge.dispute.closed', d)); assert.match(renewed(), /Your plan was renewed\. You paid \$88\.50/); assert.doesNotMatch(renewed(), /a button/); for (const copy of Object.values(MESSAGES)) assert.doesNotMatch(copy.late('$88.50'), /member|miembro/);
});
test('the day until which a button gives the money back is over: no message goes out with it, however it was held up', async t => {
  const RENEWED = /Your plan was renewed/, OVER = at('2028-05-03', 0, 0, SUMMER), sent = s => s.mail.filter(m => RENEWED.test(m.body)).map(m => m.body), waits = async t => { const s = await world(t); await through(s, CHARGE - MINUTE); plugs.email = null; await s.tick(CHARGE); assert.match(s.notes('ann').find(n => n.stage === 'renewed').words, /Until May 2, 2028 a button/); return s; };
  const others = (s, count) => { const {id: _, account: __, ...row} = root(s), keys = Object.keys(row); for (let i = 0; i < count; i++) { s.sql.prepare('INSERT INTO users(id,created_at) VALUES(?,?)').run('o' + i, '2027-02-15T12:00:00.000Z'); s.sql.prepare(`INSERT INTO plan_order(id,account,${keys}) VALUES(?,?,${keys.map(() => '?')})`).run(crypto.randomUUID(), 'o' + i, ...Object.values({...row, renews: 0, covers_until: OVER + 100 * DAY})); } };
  await t.test('while the list is read', async t => { const s = await waits(t); plugs.email = s.sender; s.set(OVER - 10 * MINUTE); const free = s.heldAfter(/^SELECT key,account,at FROM plan_message/, () => s.set(OVER + MINUTE)); await settlePlans(s.env, OVER - 10 * MINUTE); assert.ok(free()); assert.equal(sent(s).length, 1); assert.doesNotMatch(sent(s)[0], /a button/); });
  await t.test('while another one is being sent', async t => {
    const s = await waits(t); others(s, 1); await s.tick(OVER - DAY); s.sql.prepare("UPDATE plan_message SET at=0 WHERE account='o0'").run(); plugs.email = s.sender; s.set(OVER - 10 * MINUTE);
    const free = s.heldAfter(/^UPDATE plan_message SET tries=tries\+1/, () => s.set(OVER + MINUTE)); await settlePlans(s.env, OVER - 10 * MINUTE); assert.ok(free()); assert.equal(sent(s).length, 1); assert.doesNotMatch(sent(s)[0], /a button/);
  });
  await t.test('while it is being written', async t => { const s = await waits(t); s.sql.prepare("DELETE FROM plan_message WHERE key LIKE '%:renewed'").run(); s.set(OVER - 10 * MINUTE); const free = s.heldAfter(/^SELECT o\.\*,CASE WHEN o\.refused/, () => s.set(OVER - 1000)); await settlePlans(s.env, OVER - 10 * MINUTE); assert.ok(free()); assert.doesNotMatch(s.notes('ann').find(n => n.stage === 'renewed').words, /a button/); });
  await t.test('and the room of a run is over when it gets to them: one goes, and another run is asked for', async t => {
    const s = await waits(t); others(s, 1); plugs.email = s.sender; s.set(OVER + HOUR); let left = true; const free = s.heldAfter(/^SELECT key,account,at FROM plan_message/, () => { left = false; }); assert.equal(await settlePlans(s.env, s.now, null, () => left), true); assert.ok(free()); assert.equal(sent(s).length, 1); assert.doesNotMatch(sent(s)[0], /a button/); assert.equal(s.sql.prepare("SELECT tries FROM plan_message WHERE account='o0'").get().tries, 0);
  });
  await t.test('behind 1500 others, with the room that a run of the timer has', async t => {
    const s = await waits(t), wrote = () => s.sql.prepare("SELECT COUNT(*) AS n FROM plan_message WHERE account LIKE 'o%'").get().n, tried = () => s.sql.prepare("SELECT COUNT(*) AS n FROM plan_message WHERE account LIKE 'o%' AND tries>0").get().n; others(s, 1500);
    plugs.email = s.sender; s.set(OVER + HOUR); const asked = []; s.env.TRIP_QUEUE = {sendBatch: async list => { asked.push(...list); }};
    const run = async () => { await consumeTripChecks({messages: [{body: {plans: 2, slot: 'made up'}, attempts: 1, ack() {}, retry() { assert.fail('retry'); }}]}, s.env, s.now); };
    // The first run of an hour asks Stripe, which takes its room.
    await run(); assert.equal(asked.length, 1, 'another run is asked for'); await run(); assert.equal(sent(s).length, 1, 'the oldest goes first'); assert.doesNotMatch(sent(s)[0], /a button/);
    for (let i = 0, was = [wrote(), tried()]; i < 20; i++) { await run(); const now = [wrote(), tried()]; assert.ok(now[0] > was[0] || now[0] === 1500, 'more are written'); assert.ok(now[1] > was[1], 'more are sent'); was = now; }
    assert.equal(wrote(), 1500);
  });
});
test('nothing takes a message for days: it comes late, once, and holds up nobody', async t => {
  const FAILS = {send: async () => ({status: 'failed'})}, OFF = /You cancelled the renewal/, row = (s, like) => s.sql.prepare('SELECT * FROM plan_message WHERE key LIKE ?').get(like), days = async (s, count) => { for (let i = 0; i < 48 * count; i++) await s.tick(s.now + 30 * MINUTE); };
  for (const [name, email] of [['his mail service refuses it', FAILS], ['there is no way to him', null]]) await t.test(name, async t => {
    const s = await world(t); s.set(PAID + DAY); s.mail.length = 0; plugs.email = email; await renewal.cancelRenewal(s.env, root(s).id, s.now); await days(s, 3); const m = row(s, '%:renewal'); assert.match(m.words, OFF); assert.equal(m.told_at, null); assert.ok(m.tries >= 48 + 6 && m.tries <= 48 + 8, String(m.tries)); assert.equal(s.mail.length, 0);
    plugs.email = s.sender; await s.tick(s.now + 7 * HOUR); await days(s, 1); assert.equal(s.mail.filter(l => l.body.includes(m.words)).length, 1); assert.ok(row(s, '%:renewal').told_at);
  });
  await t.test('money that goes back', async t => { const s = await world(t); await through(s, CHARGE); const {id} = years(s)[0]; s.set(CHARGE + HOUR); plugs.email = FAILS; await s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: id})); await days(s, 2); const {words} = row(s, id + ':renewal refunded'); s.mail.length = 0; plugs.email = s.sender; await s.tick(s.now + 7 * HOUR); assert.equal(s.mail.filter(l => l.body.includes(words)).length, 1); });
  await t.test('a letter without an answer is not sent again, and given up after a day', async t => { const s = await world(t); s.set(PAID + DAY); let asked = 0; plugs.email = {send: async (env, m) => { if (OFF.test(m.body)) asked++; return {status: 'open'}; }}; await renewal.cancelRenewal(s.env, root(s).id, s.now); await days(s, 3); assert.equal(asked, 1); assert.equal(row(s, '%:renewal').tries, 48); });
  await t.test('thirty old ones wait, and a new one goes first', async t => {
    const s = await world(t); s.set(PAID + DAY); await s.tick(s.now); const put = s.sql.prepare("INSERT INTO plan_message(key,account,words,at,tries,tried_at) VALUES(?,'ann','made up',0,48,0)"); for (let i = 0; i < 30; i++) put.run('made-up-' + i); s.mail.length = 0;
    await renewal.cancelRenewal(s.env, root(s).id, s.now); let calls = 0; await settlePlans(s.env, s.now, null, () => ++calls < 40 && !s.mail.length); assert.equal(s.mail.length, 1); assert.match(s.mail[0].body, OFF);
  });
});
test('what he hears about the end of his renewal is true when it goes, however long it waited', async t => {
  const FAILS = {send: async () => ({status: 'failed'})}, ENDED = /You cancelled the renewal/, COVERED = /You're covered through/, row = s => s.sql.prepare("SELECT * FROM plan_message WHERE key LIKE '%:renewal'").get(), letters = s => s.mail.filter(m => ENDED.test(m.body)).map(m => m.body);
  const cancelled = async t => { const s = await world(t); s.set(PAID + DAY); await s.tick(s.now); plugs.email = FAILS; await renewal.cancelRenewal(s.env, root(s).id, s.now); await s.tick(s.now); assert.match(row(s).words, COVERED); return s; }, back = s => s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: root(s).id}));
  for (const [name, halves] of [['right after its first try', 0], ['right after a try on the third day', 100]]) await t.test('the money of his only year goes back ' + name, async t => {
    const s = await cancelled(t); let was = row(s).tries; for (let i = 0; i < halves || halves && row(s).tries === was; i++) { was = row(s).tries; await s.tick(s.now + 30 * MINUTE); } assert.equal(row(s).tried_at, s.now); s.set(s.now + MINUTE); await back(s); assert.ok(root(s).refund_all_at); assert.match(row(s).words, COVERED, 'it was just tried, so it keeps its words for now');
    plugs.email = s.sender; await s.tick(s.now + 7 * HOUR); assert.equal(letters(s).length, 1); assert.doesNotMatch(letters(s)[0], COVERED); assert.doesNotMatch(row(s).words, COVERED);
  });
  await t.test('it goes back while the words are put together', async t => { const s = await cancelled(t); plugs.email = s.sender; s.set(s.now + HOUR); const free = s.heldAfter(/^SELECT o\.\*,.* AS paying,[^]*ELSE o\.id=substr/, () => back(s)); await settlePlans(s.env, s.now); assert.ok(free()); assert.ok(letters(s).every(b => !COVERED.test(b))); await s.tick(s.now + HOUR); assert.equal(letters(s).length, 1); assert.doesNotMatch(letters(s)[0], COVERED); });
  await t.test('nobody knows whether the letter with the old words arrived: no other way brings them', async t => { const s = await cancelled(t); s.sql.prepare("UPDATE plan_message SET mail='open' WHERE key LIKE '%:renewal'").run(); s.set(s.now + MINUTE); await back(s); plugs.email = s.sender; await s.tick(s.now + HOUR); assert.equal(row(s).tries, 48); assert.equal(row(s).told_at, null); assert.deepEqual(letters(s), []); assert.ok(s.mail.some(m => /goes back to your card/.test(m.body)), 'the refund has its own'); });
});
test('the money goes back after he cancelled the renewal: the letters about both arrive once, also when the first try fails', async t => {
  // `before`: other messages that wait for him. They take calls too, so the letter's turn comes at another place each time.
  for (const fails of [false, true]) for (const before of [0, 1, 2]) for (const phone of [false, true]) await t.test(`${fails} ${before} ${phone}`, async t => {
    const s = await world(t); if (phone) s.phone('ann'); s.set(PAID + DAY); await s.tick(s.now); await renewal.cancelRenewal(s.env, root(s).id, s.now); s.mail.length = 0; if (fails) plugs.email = {send: async () => ({status: 'failed'})};
    for (let i = 0; i < before; i++) s.sql.prepare("INSERT INTO plan_message(key,account,words,at) VALUES(?,'ann','A made-up line.',?)").run('made-up-' + i, s.now - 1000);
    // One call more than this request has, or a letter begun with too few left, and nobody would ever send it.
    s.set(s.now + MINUTE); const free = s.stopAfter(50); assert.equal((await s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: root(s).id}))).status, 303); assert.equal(free(), false, '50 database calls are enough');
    assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM plan_message WHERE mail='open'").get().n, 0, 'no letter was left halfway');
    plugs.email = s.sender; for (let i = 1; i <= 4; i++) await s.tick(s.now + 15 * MINUTE); assert.equal(s.mail.filter(m => /goes back to your card/.test(m.body)).length, 1);
  });
});
test('a message that is no longer what happened to the order is not sent, and the right one is', async t => {
  // The second year runs, and its money goes back. Then the days we gave him move the year before past that moment, so it was a year that hadn't begun.
  const FAILS = {send: async () => ({status: 'failed'})}, WRONG = /has ended|no longer check/, rows = s => s.sql.prepare("SELECT key,words,tries,told_at FROM plan_message WHERE key LIKE '%refund%' ORDER BY key").all();
  const moved = async t => { const s = await world(t); await through(s, END + DAY); const {id} = years(s)[0]; plugs.email = FAILS; await s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: id})); assert.deepEqual(rows(s).map(r => r.key), [id + ':refund']); assert.match(rows(s)[0].words, WRONG); s.mail.length = 0; missed(s, 'a'); return {s, id}; };
  await t.test('nobody has it yet', async t => { const {s, id} = await moved(t); plugs.email = s.sender; await s.tick(s.now + HOUR); assert.equal(await last(s), '2028-05-05'); assert.ok(s.mail.every(m => !WRONG.test(m.body))); assert.equal(s.mail.filter(m => /for next year goes back|goes back to your card/.test(m.body)).length, 1); assert.deepEqual(rows(s).map(r => [r.key, r.told_at !== null]), [[id + ':renewal refunded', true]]); await s.tick(s.now + HOUR); assert.equal(s.mail.filter(m => /goes back to your card/.test(m.body)).length, 1); });
  for (const [name, lastDay, receipts] of [['goes out beside the notice that the service ends', '2028-07-31', 1], ['does not, when the service ends before the day in it', '2028-01-31', 0]]) await t.test('a receipt that waits ' + name, async t => {
    const s = await world(t); s.sql.prepare("DELETE FROM plan_message").run(); s.set(PAID + DAY); s.mail.length = 0; plugs.email = FAILS; await s.tick(s.now); assert.match(s.notes('ann')[0].words, /You paid \$88\.50/); assert.ok((await stopService(s.env, {lastDay, caseName: null, reason: 'made up', by: 'admin'}, s.now)).endsAt);
    await s.tick(s.now + HOUR); plugs.email = s.sender; await s.tick(s.now + HOUR); const got = like => s.mail.filter(m => like.test(m.body)); assert.equal(got(/We're ending the trip watch|We are ending the trip watch/).length, 1, lastDay); assert.equal(got(/You paid \$88\.50/).length, receipts, lastDay); assert.equal(got(/we charge|renews/).length, 0);
  });
  await t.test('a letter with it may have arrived: no other way brings it', async t => { const {s, id} = await moved(t); s.sql.prepare("UPDATE plan_message SET mail='open' WHERE key=?").run(id + ':refund'); plugs.email = s.sender; await s.tick(s.now + HOUR); assert.ok(s.mail.every(m => !WRONG.test(m.body))); assert.deepEqual(rows(s).map(r => [r.key, r.told_at !== null]), [[id + ':refund', false], [id + ':renewal refunded', true]]); assert.equal(rows(s)[0].tries, 48); });
});
test('news that waited until it is over is neither written nor sent', async t => {
  const RENEWED = /Your plan was renewed/, LATER = at('2029-04-06', 0, 30, SUMMER);
  await t.test('sent: the last day of the year is over', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); plugs.email = null; await s.tick(CHARGE); assert.ok(s.notes('ann').some(n => RENEWED.test(n.words))); await press(s); plugs.email = s.sender; await s.tick(LATER); await s.tick(LATER + HOUR); assert.equal((await cover(s)).covered, null); assert.ok(!s.mail.some(m => RENEWED.test(m.body))); });
  await t.test('sent: the run is held up over that midnight', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); plugs.email = null; await s.tick(CHARGE); await press(s); plugs.email = s.sender; s.set(LATER - HOUR); const free = s.heldAfter(/^SELECT key,account,at FROM plan_message/, () => s.set(LATER)); await settlePlans(s.env, LATER - HOUR); assert.ok(free()); assert.ok(!s.mail.some(m => RENEWED.test(m.body))); });
  await t.test('written: no run came before', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); let left = true; const free = s.heldAfter(/^UPDATE plan_order AS o SET paid_at/, () => { left = false; }); await settlePlans(s.env, s.now, null, () => left); assert.ok(free()); await renewal.cancelRenewal(s.env, root(s).id, s.now); await s.tick(LATER); assert.ok(!s.notes('ann').some(n => RENEWED.test(n.words))); });
  await t.test('we have said since that the service ends sooner', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); plugs.email = null; await s.tick(CHARGE); assert.ok((await stopService(s.env, {lastDay: '2028-06-30', caseName: null, reason: 'made up', by: 'admin'}, s.now)).endsAt); plugs.email = s.sender; await s.tick(CHARGE + HOUR); assert.ok(!s.mail.some(m => RENEWED.test(m.body))); assert.ok(s.mail.some(m => /We check your trips through June 30, 2028/.test(m.body))); });
});
test('he cancels, or a bank takes the money, while a run is about to write to him: it writes nothing that is over', async t => {
  await t.test('the reminder', async t => { const s = await world(t); s.set(REMIND); const free = s.heldAfter(/FROM plan_message WHERE key IN/, () => press(s)); await settlePlans(s.env, REMIND); assert.ok(free()); assert.ok(!s.notes('ann').some(n => /Your plan renews\./.test(n.words))); assert.ok(s.notes('ann').some(n => /You cancelled the renewal/.test(n.words))); });
  await t.test('the second try', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); s.sql.prepare("DELETE FROM plan_message WHERE key LIKE '%:declined:again'").run(); s.set(CHARGE + HOUR); const free = s.heldAfter(/FROM plan_message WHERE key IN/, () => press(s)); await settlePlans(s.env, s.now); assert.ok(free()); assert.ok(!s.notes('ann').some(n => /We try once more/.test(n.words))); });
  await t.test('the end of the renewal, with the last day in it', async t => { const s = await world(t); s.set(PAID + DAY); await renewal.cancelRenewal(s.env, root(s).id, s.now); const free = s.heldAfter(/^SELECT \* FROM \(WITH stopped/, () => { s.sql.prepare("INSERT INTO billing_dispute(id,item_id,amount,status) SELECT 'du_made_up',id,amount,'needs_response' FROM billing_item WHERE kind='pay'").run(); }); await settlePlans(s.env, s.now, 'ann'); assert.ok(free()); await settlePlans(s.env, s.now + HOUR); const over = s.notes('ann').filter(n => /You cancelled the renewal/.test(n.words)); assert.equal(over.length, 1); assert.doesNotMatch(over[0].words, /covered through/); });
});
test('the payment for his next year goes to the module while his account is closing: he reads first that it can still go through', async t => {
  const s = await world(t); await through(s, CHARGE - MINUTE); const {closing} = (await s.call('ann', 'DELETE', '/api/privacy', {})).json; assert.doesNotMatch(closing.en, /already with Stripe/); s.set(CHARGE); s.bank.next('taken, no answer');
  const free = s.heldAfter(/^SELECT EXISTS \(SELECT 1 FROM plan_order o WHERE o\.account=\? AND/, () => settlePlans(s.env, CHARGE)), r = await s.call('ann', 'DELETE', '/api/privacy', {closing: closing.yes}); assert.ok(free()); assert.equal(r.status, 409, r.text); assert.match(r.json.closing.en, /already with Stripe\. It can still go through/); assert.match(r.json.closing.es, /ya está en Stripe/);
  assert.equal((await s.call('ann', 'DELETE', '/api/privacy', {closing: r.json.closing.yes})).status, 200); await s.tick(CHARGE + HOUR); assert.deepEqual(s.back(), [PRICE]);
});
test('anything about his plans changes between reading and writing: no words of before are written, and the next run writes the right ones', async t => {
  const RECEIPT = /You're covered\. You paid/, receipt = s => s.notes('ann').find(n => RECEIPT.test(n.words))?.words, bare = s => s.sql.prepare("DELETE FROM plan_message").run();
  await t.test('the receipt, and he cancels', async t => { const s = await world(t); bare(s); s.set(PAID + HOUR); const free = s.heldAfter(/^SELECT o\.\*,CASE WHEN o\.refused/, () => renewal.cancelRenewal(s.env, root(s).id, s.now)); await settlePlans(s.env, s.now, 'ann'); assert.ok(free()); assert.equal(receipt(s), undefined); await settlePlans(s.env, s.now, 'ann'); assert.match(receipt(s), /It ends then, and nothing more is charged/); });
  await t.test('the receipt, and his last day moves', async t => { const s = await world(t); bare(s); s.set(PAID + HOUR); const free = s.heldAfter(/^SELECT o\.\*,CASE WHEN o\.refused/, async () => { missed(s, 'a'); await s.sql.prepare('UPDATE plan_order SET covers_until=covers_until+?').run(30 * DAY); }); await settlePlans(s.env, s.now, 'ann'); assert.ok(free()); assert.equal(receipt(s), undefined); });
  await t.test('the end of the renewal, and a bank takes the money of the year that he had paid already', async t => {
    const s = await world(t); await through(s, CHARGE); assert.equal(await last(s), '2029-04-05'); s.set(CHARGE + HOUR); await renewal.cancelRenewal(s.env, root(s).id, s.now); const over = () => s.notes('ann').find(n => /You cancelled the renewal/.test(n.words))?.words;
    const free = s.heldAfter(/^SELECT \* FROM \(WITH stopped/, () => { s.sql.prepare("INSERT INTO billing_dispute(id,item_id,amount,status) SELECT 'du_made_up',id,amount,'needs_response' FROM billing_item WHERE kind='charge'").run(); }); await settlePlans(s.env, s.now, 'ann'); assert.ok(free()); assert.equal(over(), undefined); await settlePlans(s.env, s.now + MINUTE, 'ann'); assert.match(over(), /covered through April 5, 2028/);
  });
  await t.test('the second try has just been made', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); s.sql.prepare("DELETE FROM plan_message WHERE key LIKE '%:declined:again'").run(); s.set(SECOND - MINUTE); s.bank.next('declined');
    const free = s.heldAfter(/FROM plan_message WHERE key IN/, async () => { s.set(SECOND); await settlePlans(s.env, SECOND, 'ann'); s.sql.prepare("DELETE FROM plan_message WHERE key LIKE '%:declined:again'").run(); }); await settlePlans(s.env, SECOND - MINUTE); assert.ok(free()); assert.equal(charges(s).length, 2); assert.ok(!s.notes('ann').some(n => /We try once more/.test(n.words)));
  });
  await t.test('a receipt that waited for his mail service, and he has cancelled since', async t => { const s = await world(t); bare(s); plugs.email = null; await s.tick(PAID + HOUR); assert.match(receipt(s), /It renews each year/); s.set(PAID + 2 * HOUR); await press(s); assert.match(receipt(s), /It ends then, and nothing more is charged/); plugs.email = s.sender; s.mail.length = 0; await s.tick(PAID + 3 * HOUR); assert.equal(s.mail.filter(m => RECEIPT.test(m.body)).length, 1); assert.ok(!s.mail.some(m => /It renews each year/.test(m.body))); });
  await t.test('in the last minute before his last day is over nothing says how long he is covered', async t => { const s = await world(t); await renewal.cancelRenewal(s.env, root(s).id, s.now); bare(s); s.set(END - 30000); await settlePlans(s.env, s.now); assert.ok(!s.notes('ann').some(n => /covered through|limits through/.test(n.words))); assert.ok(s.notes('ann').some(n => /You cancelled the renewal\. Nothing more is charged\.$/.test(n.words))); });
});
test('the money of the paid next year goes back while a bank has the money of this one: nothing says that he is covered', async t => {
  const give = (s, id, lang = 'en') => s.call('ann', 'GET', `/plan/refund?order=${id}&lang=${lang}`);
  for (const taken of [true, false]) await t.test(taken ? 'a bank has it' : 'no bank has it', async t => {
    const s = await world(t); await through(s, CHARGE); s.set(CHARGE + HOUR); if (taken) await s.hook(s.bank.dispute(paidFirst(s), 'needs_response')); assert.equal((await cover(s)).covered?.last, taken ? undefined : '2029-04-05'); const {id} = years(s)[0], en = (await give(s, id)).text, es = (await give(s, id, 'es')).text;
    assert.equal(/stay covered through April 5, 2028/.test(en), !taken); assert.equal(/sigues cubierto/.test(es), !taken); await s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: id})); assert.deepEqual(s.back(), [PRICE]);
    const {words} = s.notes('ann').find(n => n.stage === 'renewal refunded'); assert.match(words, /Your plan doesn't renew any more/); assert.equal(/we check your trips through April 5, 2028/.test(words), !taken);
  });
  await t.test('we hear of it only after this year is over', async t => { const s = await world(t); await through(s, CHARGE); const {id} = years(s)[0]; s.sql.prepare("UPDATE plan_order SET refund_all_at=?,ended_at=?,ended_why='refund' WHERE id=?").run(s.now, s.now, id); await s.tick(END + HOUR); assert.doesNotMatch(s.notes('ann').find(n => n.stage === 'renewal refunded').words, /we check your trips/); });
  await t.test('the first year is given back by hand while the second one runs', async t => { const s = await world(t); await through(s, END + DAY); await s.hook(s.bank.refundByHand(paidFirst(s), PRICE)); const {words} = s.notes('ann').find(n => n.stage === 'refund'); assert.match(words, /Your other payment still covers you: we check your trips through April 5, 2029/); assert.doesNotMatch(words, /has ended|no longer/); assert.equal(await last(s), '2029-04-05'); });
});
test('what did not happen is not in the log outside the database', async t => {
  await t.test('his account does not close after all', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); const {closing} = (await s.call('ann', 'DELETE', '/api/privacy', {})).json; s.log.length = 0; s.set(CHARGE); s.bank.next('lost, no answer');
    const free = s.heldAfter(/^SELECT EXISTS \(SELECT 1 FROM plan_order o WHERE o\.account=\? AND/, () => settlePlans(s.env, CHARGE)), r = await s.call('ann', 'DELETE', '/api/privacy', {closing: closing.yes}); assert.ok(free()); assert.equal(r.status, 409, r.text); assert.deepEqual(s.log, []); await s.tick(CHARGE + HOUR); assert.deepEqual(s.log, []); assert.equal(root(s).renew_ended_at, null);
    await close(s); assert.deepEqual(s.log.map(l => l.who), ['plan:' + root(s).id]); assert.ok(root(s).renew_noted_at);
  });
  await t.test('it closes, and the log does not answer: the timer notes it', async t => { const s = await world(t); s.set(PAID + DAY); plugs.noteStop = async () => { throw Error('gone'); }; await close(s); assert.equal(root(s).renew_noted_at, null); plugs.noteStop = s.takesNotes; await s.tick(PAID + DAY + HOUR); assert.deepEqual(s.log.map(l => l.who), ['plan:' + root(s).id]); });
  await t.test('the end of the service is not written down', async t => { const s = await world(t), {prepare} = s.env.DB; s.env.DB.prepare = query => { if (/^INSERT INTO plan_stop/.test(query)) throw Error('stopped'); return prepare(query); }; await assert.rejects(stopService(s.env, {lastDay: '2027-07-15', caseName: null, reason: 'made up', by: 'admin'}, s.now)); s.env.DB.prepare = prepare; assert.deepEqual(s.log, []); });
});
test('his account is closing, and the payment for his next year has come: he reads what of it goes back', async t => {
  const ask = async s => (await s.call('ann', 'DELETE', '/api/privacy', {})).json.closing, yes = (s, closing) => s.call('ann', 'DELETE', '/api/privacy', {closing: closing.yes});
  // The run that had it charged stopped before our row took the payment.
  const halfway = async s => { s.set(CHARGE); const {prepare} = s.env.DB; s.env.DB.prepare = query => { if (/^UPDATE plan_order AS o SET paid_at/.test(query)) throw Error('stopped'); return prepare(query); }; await settlePlans(s.env, CHARGE, null, () => !charges(s).length).catch(() => {}); s.env.DB.prepare = prepare; assert.equal(charges(s).length, 1); assert.equal(years(s)[0].paid_at, null); };
  await t.test('between his yes and the deletion', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); const closing = await ask(s); assert.match(closing.en, /No money comes back/); let done = false; const free = s.heldAfter(/^SELECT EXISTS \(SELECT 1 FROM plan_order o WHERE o\.account=\? AND/, async () => { await halfway(s); done = true; }), r = await yes(s, closing); free(); assert.ok(done); assert.equal(r.status, 409, r.text); assert.match(r.json.closing.en, /We send your \$88\.50 back to your card/); assert.equal((await yes(s, r.json.closing)).status, 200); await s.tick(CHARGE + HOUR); assert.deepEqual(s.back(), [PRICE]); });
  await t.test('while a bank has the money of the year before', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('lost, no answer'); await s.tick(CHARGE); await s.hook(s.bank.dispute(paidFirst(s), 'needs_response')); const closing = await ask(s); assert.match(closing.en, /^Your bank is looking at your payment.* already with Stripe\. It can still go through/); assert.match(closing.es, /ya está en Stripe/); });
});
test('the news that we try his card once more waited for his mail service, and he has cancelled since: it isn\'t sent', async t => {
  const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); plugs.email = null; await s.tick(CHARGE); assert.ok(s.notes('ann').some(n => /We try once more/.test(n.words))); await press(s); plugs.email = s.sender; await s.tick(CHARGE + HOUR); await s.tick(CHARGE + 2 * HOUR);
  assert.ok(!s.mail.some(m => /We try once more/.test(m.body))); assert.ok(s.mail.some(m => /You cancelled the renewal\. Nothing more is charged/.test(m.body)));
});
test('a run has just gone to the module when he opens the cancel page: he reads before he confirms that a payment can still go through, and all of it goes back', async t => {
  const PAYING = /payment for the next year is already with Stripe\. It can still go through\. If it does, we send all of it back/, NOTHING = /Nothing more is charged|isn(&#39;|')t charged any more/;
  const WHILE = /payment for the next year is already with Stripe\. It can still go through\. If that happens after your cancellation reaches us, we send all of it back/;
  const GOES = /^UPDATE plan_order AS n SET open_until/, link = s => /\/plan\/cancel\/[0-9a-f]{64}/.exec(s.mail.find(m => /Your plan renews/.test(m.body)).body)[0];
  for (const [way, path] of [['signed in', () => '/plan/cancel'], ['by the link', link]]) for (const [which, moment] of [['the first charge', CHARGE], ['the second try', SECOND]]) await t.test(`${way}, ${which}`, async t => {
    const s = await world(t), who = way === 'signed in' ? 'ann' : null; await through(s, CHARGE - MINUTE); if (moment === SECOND) { s.bank.next('declined'); await s.tick(CHARGE); } s.set(moment); const had = charges(s).length, read = [];
    const free = during(s, async () => { read.push((await s.call(who, 'GET', path(s) + '?lang=en')).text, (await s.call(who, 'POST', path(s) + '?lang=en', new URLSearchParams({}))).text); }); await settlePlans(s.env, moment); assert.ok(free()); read.push(s.notes('ann').find(n => /You cancelled the renewal/.test(n.words)).words);
    assert.match(read[0], WHILE); for (const words of read.slice(1)) assert.match(words, PAYING); for (const words of read) assert.doesNotMatch(words, NOTHING);
    await through(s, GRACE); assert.equal(charges(s).length, had + 1); assert.deepEqual(s.back(), [PRICE]); assert.equal((await cover(s)).ended.at, END);
  });
  await t.test('a run that stopped there: after a quarter hour it is certain that nothing is charged', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); const free = s.heldAfter(GOES, () => { throw Error('the Worker has stopped'); }); await settlePlans(s.env, CHARGE).catch(() => {}); assert.ok(free());
    s.set(CHARGE + 5 * MINUTE); assert.match((await s.call('ann', 'GET', '/plan/cancel?lang=en')).text, WHILE); s.set(CHARGE + 16 * MINUTE); assert.match((await s.call('ann', 'GET', '/plan/cancel?lang=en')).text, /After this we start no more charges/); assert.match((await press(s)).text, NOTHING); await through(s, GRACE); assert.equal(charges(s).length, 0);
  });
});
test('he opens the cancel page while the payment is open, and it goes through before he presses the button: the year is his, and no page had said that it goes back', async t => {
  const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('taken, no answer'); await s.tick(CHARGE); s.set(CHARGE + 10 * MINUTE); const pages = []; for (const lang of ['en', 'es']) pages.push((await s.call('ann', 'GET', '/plan/cancel?lang=' + lang)).text);
  assert.match(pages[0], /If that happens after your cancellation reaches us, we send all of it back/); assert.match(pages[1], /Si se hace después de que nos llegue tu cancelación, te lo devolvemos completo/); for (const page of pages) assert.doesNotMatch(page, /If it does, we send|Si se hace, te lo devolvemos/);
  await s.tick(CHARGE + HOUR); assert.notEqual(years(s)[0].paid_at, null); assert.match((await press(s)).text, /Nothing more is charged\. You(&#39;|')re covered through April 5, 2029/); await s.tick(CHARGE + 2 * HOUR); assert.deepEqual(s.back(), []); assert.equal(await last(s), '2029-04-05');
});
test('he opens the cancel page before a run starts, and presses the button while it is at the module: the page had told him what happens to such a payment', async t => {
  const link = s => /\/plan\/cancel\/[0-9a-f]{64}/.exec(s.mail.find(m => /Your plan renews/.test(m.body)).body)[0], SAYS = {en: /already on its way when your cancellation reaches us, it can still go through\. Then we send all of it back to your card\./, es: /ya está en camino cuando nos llega tu cancelación, todavía puede hacerse\. Entonces te lo devolvemos completo a tu tarjeta\./};
  for (const [way, path] of [['signed in', () => '/plan/cancel'], ['by the link', link]]) await t.test(way, async t => {
    const s = await world(t), who = way === 'signed in' ? 'ann' : null; await through(s, CHARGE - MINUTE); for (const lang of ['en', 'es']) { const {text} = await s.call(who, 'GET', path(s) + '?lang=' + lang); assert.match(text, SAYS[lang]); assert.doesNotMatch(text, /isn(&#39;|')t charged any more|Ya no se cobra/); }
    s.set(CHARGE); const free = during(s, () => s.call(who, 'POST', path(s) + '?lang=en', new URLSearchParams({}))); await settlePlans(s.env, CHARGE); assert.ok(free()); await through(s, GRACE); assert.equal(charges(s).length, 1); assert.deepEqual(s.back(), [PRICE]); assert.equal((await cover(s)).ended.at, END);
  });
  for (const [which, moment] of [['the first charge', CHARGE], ['the second try', SECOND]]) await t.test(`a moment before the call, ${which}: nothing is charged, and he reads that`, async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); if (moment === SECOND) { s.bank.next('declined'); await s.tick(CHARGE); } s.set(moment); const had = charges(s).length; let page;
    const free = s.heldAfter(/^UPDATE plan_order AS n SET open_until/, async () => { page = (await press(s)).text; }); await settlePlans(s.env, moment); assert.ok(free()); assert.match(page, /Nothing more is charged/); assert.doesNotMatch(page, /can still go through/); await through(s, GRACE); assert.equal(charges(s).length, had); assert.deepEqual(s.back(), []); assert.equal((await cover(s)).ended.at, END);
  });
});
const yearsMoney = s => s.sql.prepare("SELECT COALESCE(SUM(r.amount),0) AS n FROM billing_refund r JOIN billing_item i ON i.id=r.item_id WHERE i.kind='charge'").get().n;
test('something stops the renewal after the run began: before the call nothing is charged, and during it the payment never covers and all of it goes back', async t => {
  const GOES = /^UPDATE plan_order AS n SET open_until/;
  for (const [name, stop] of Object.entries(STOPS)) for (const [which, moment] of [['the first charge', CHARGE], ['the second try', SECOND]]) for (const later of [1, 1000, 14 * MINUTE]) await t.test(`${name}, before the call, ${which}, ${later} ms`, async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); if (moment === SECOND) { s.bank.next('declined'); await s.tick(CHARGE); } s.set(moment);
    const free = s.heldAfter(GOES, async () => { s.set(moment + later); await stop(s); s.set(s.now + 1); }); await settlePlans(s.env, moment); assert.ok(free()); await s.tick(moment + HOUR); await s.tick(moment + 2 * HOUR); await through(s, GRACE);
    assert.equal(charges(s).filter(p => p.status === 'succeeded').length, 0); assert.equal(yearsMoney(s), 0); assert.notEqual((await cover(s)).covered?.last, '2029-04-05');
  });
  for (const [name, stop] of Object.entries(STOPS)) for (const [which, moment] of [['the first charge', CHARGE], ['the second try', SECOND], ['the look for an open one', CHARGE + 15 * MINUTE]]) for (const later of [1, 1000, 14 * MINUTE]) await t.test(`${name}, ${which}, ${later} ms`, async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); if (moment !== CHARGE) { s.bank.next(moment === SECOND ? 'declined' : 'taken, no answer'); await s.tick(CHARGE); } s.set(moment);
    const free = (moment === CHARGE || moment === SECOND ? during : (s, what) => s.heldAfter(GOES, what))(s, async () => { s.set(moment + later); await stop(s); s.set(s.now + 1); }); await settlePlans(s.env, moment); assert.ok(free()); await s.tick(moment + HOUR); await s.tick(moment + 2 * HOUR);
    const paid = charges(s).filter(p => p.status === 'succeeded'); assert.equal(paid.length, 1); const [year] = years(s); assert.ok(year.refused, 'never his'); assert.equal(yearsMoney(s), PRICE); assert.notEqual((await cover(s)).covered?.last, '2029-04-05'); await through(s, GRACE); assert.equal(yearsMoney(s), PRICE);
  });
});
test('the year is paid, and he cancels before we have written that down: it stays his, as if he had cancelled a moment later', async t => {
  const READS = /^SELECT p\.covers_until,\(SELECT MIN\(at\)/, his = async s => { await s.tick(CHARGE + HOUR); await s.tick(CHARGE + 2 * HOUR); const {covered} = await cover(s); assert.deepEqual([charges(s).length, s.back(), covered.last, covered.renews, s.places()], [1, [], '2029-04-05', false, 1]); };
  await t.test('while the run is held up', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); const free = s.heldAfter(READS, async () => { s.set(CHARGE + 1000); await press(s); }); await settlePlans(s.env, CHARGE); assert.ok(free()); await his(s); });
  await t.test('after the run stopped there', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); const free = s.heldAfter(READS, () => { throw Error('the Worker has stopped'); }); await settlePlans(s.env, CHARGE).catch(() => {}); assert.ok(free()); assert.equal(years(s)[0].paid_at, null); s.set(CHARGE + 5 * MINUTE); const {text} = await press(s); assert.match(text, /Nothing more is charged\. You(&#39;|')re covered through April 5, 2029/); await his(s); });
  await t.test('the run stops, he cancels, and that run stops too', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); const READ = () => s.heldAfter(READS, () => { throw Error('the Worker has stopped'); }); let free = READ(); await settlePlans(s.env, CHARGE).catch(() => {}); assert.ok(free()); s.set(CHARGE + 5 * MINUTE); free = READ(); await press(s); assert.ok(free()); assert.equal(years(s)[0].paid_at, null); await his(s); });
  await t.test('a moment later', async t => { const s = await world(t); await through(s, CHARGE); s.set(CHARGE + 1000); await press(s); await his(s); });
});
test('the year is paid, the run stops before we have written that down, and he cancels: what else sends a year back still does', async t => {
  const READS = /^SELECT p\.covers_until,\(SELECT MIN\(at\)/, dead = s => s.heldAfter(READS, () => { throw Error('the Worker has stopped'); });
  // The module has the year as paid; his cancel has marked it, and the run that would have taken it has stopped too.
  const marked = async s => { let free = dead(s); await settlePlans(s.env, s.now).catch(() => {}); assert.ok(free()); s.set(s.now + 1000); free = dead(s); await press(s); assert.ok(free()); assert.deepEqual([years(s)[0].paid_at, years(s)[0].kept], [null, 1]); };
  for (const [name, stop] of Object.entries(STOPS)) if (name !== 'he cancels') await t.test(name, async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); await marked(s); s.set(CHARGE + 5 * MINUTE); const free = stop === close ? () => {} : dead(s); await Promise.resolve(stop(s)).catch(error => { if (stop === close) throw error; }); free(); await s.tick(CHARGE + HOUR); await s.tick(CHARGE + 2 * HOUR); assert.ok(years(s)[0].refused || years(s)[0].ended_why === 'account closed', 'not his'); assert.equal(yearsMoney(s), PRICE); assert.notEqual((await cover(s)).covered?.last, '2029-04-05'); });
  await t.test('we hear of the payment only after the days in which it could be taken', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('taken, no answer'); await s.tick(CHARGE); const {tried_at} = s.sql.prepare("SELECT tried_at FROM billing_item WHERE kind='charge'").get(); s.set(GRACE + MINUTE);
    // As the module writes it when it hears so late; the cancel comes before our own look at it.
    s.sql.prepare("UPDATE billing_item SET state='paid',payment_id=? WHERE kind='charge'").run(charges(s)[0].id); s.sql.prepare("INSERT INTO billing_news(key,row_id,what,at) SELECT id||':paid',id,'paid',? FROM billing_item WHERE kind='charge'").run(s.now); assert.ok(tried_at); await marked(s); await s.tick(s.now + HOUR); await s.tick(s.now + HOUR); assert.equal(years(s)[0].refused, 'renewal over'); assert.equal(yearsMoney(s), PRICE); });
});
test('the module has a refund of the first payment, and we have not written it down yet: it counts already', async t => {
  // One run is past the place that writes refunds down. Then the refund comes, and the run that brings it stops right behind the module's rows.
  const BY_HAND = /^UPDATE plan_order AS o SET ended_at=/, READS = /^SELECT p\.covers_until,\(SELECT MIN\(at\)/, dead = (s, where) => s.heldAfter(where, () => { throw Error('the Worker has stopped'); });
  const refund = async s => { const free = dead(s, /INSERT INTO billing_refund/); await s.hook(s.bank.refundByHand(paidFirst(s), PRICE)).catch(() => {}); assert.ok(free()); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM billing_refund').get().n, 1); assert.equal(root(s).ended_at, null); };
  for (const cancels of [true, false]) await t.test(`the next year is paid already${cancels ? ', and he has cancelled' : ''}`, async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); let free = dead(s, READS); await settlePlans(s.env, CHARGE).catch(() => {}); assert.ok(free()); if (cancels) { s.set(CHARGE + MINUTE); free = dead(s, READS); await press(s); assert.ok(free()); assert.equal(years(s)[0].kept, 1); }
    s.set(CHARGE + 5 * MINUTE); free = s.heldAfter(BY_HAND, () => refund(s)); await settlePlans(s.env, s.now); assert.ok(free()); assert.equal(years(s)[0].refused, 'renewal over'); await s.tick(CHARGE + HOUR); await s.tick(CHARGE + 2 * HOUR); assert.equal(yearsMoney(s), PRICE); assert.equal((await cover(s)).covered, null); assert.equal(root(s).renew_ended_why, cancels ? 'cancelled' : 'refund');
  });
  await t.test('the next year is due: it is not charged', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); const free = s.heldAfter(BY_HAND, () => refund(s)); await settlePlans(s.env, CHARGE); assert.ok(free()); assert.equal(root(s).renew_ended_why, 'refund'); await through(s, GRACE); assert.equal(charges(s).length, 0); assert.equal(s.notes('ann').filter(n => /Your bank/.test(n.words)).length, 0);
  });
  await t.test('the run has read its rows: it asks again before it charges', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); const free = s.heldAfter(/^INSERT INTO plan_order\(id,account,plan,price,covers_months,refund_until/, () => refund(s)); await settlePlans(s.env, CHARGE); assert.ok(free()); await through(s, GRACE); assert.equal(charges(s).length, 0);
  });
});
test('the payment comes while his cancel is being noted outside the database: it came after the cancel, and all of it goes back', async t => {
  for (const [which, moment] of [['the first charge', CHARGE], ['the second try', SECOND]]) await t.test(which, async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); if (moment === SECOND) { s.bank.next('declined'); await s.tick(CHARGE); } s.set(moment);
    // The run is at Stripe. He cancels, and the payment goes through while the log takes its time.
    let go, noting; const paid = new Promise(done => { go = done; }), waits = new Promise(done => { noting = done; }); plugs.noteStop = async (env, what) => { noting(); await paid; return s.takesNotes(env, what); }; let pressed;
    const free = during(s, async () => { s.set(moment + 1000); pressed = press(s); await waits; }); await settlePlans(s.env, moment); assert.ok(free()); assert.equal(charges(s).filter(c => c.status === 'succeeded').length, 1); go(); await pressed;
    await s.tick(moment + HOUR); await s.tick(moment + 2 * HOUR); assert.equal(years(s)[0].refused, 'renewal over'); assert.equal(yearsMoney(s), PRICE); assert.equal(await last(s), '2028-04-05'); // On a busy machine the log is past its time limit, and the timer notes the same again.
    assert.deepEqual([...new Set(s.log.map(l => `${l.who} ${l.at}`))], [`plan:${root(s).id} ${root(s).renew_ended_at}`]);
  });
});
test('a stop long after the payment, which we write down only then, leaves him the year', async t => {
  for (const name of ['a bank takes the first payment back', 'the first payment is refunded in Stripe']) await t.test(name, async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); const free = s.heldAfter(/^SELECT p\.covers_until,\(SELECT MIN\(at\)/, async () => { s.set(CHARGE + 16 * MINUTE); await STOPS[name](s); }); await settlePlans(s.env, CHARGE); assert.ok(free()); assert.equal(years(s)[0].refused, null); assert.equal(yearsMoney(s), 0); });
});

// ---- a payment that is there after a restore, while its year is gone --------------------------------------------------------
test('the database is put back from before the reminder, and the year was paid since', async t => {
  await t.test('it is made again and covers, and the renewal goes on', async t => {
    const s = await world(t); await s.tick(PAID + DAY); const back = s.copy(); await through(s, CHARGE + 2 * HOUR); const [before] = years(s); await s.restored(back(), () => s.tick()); await s.tick();
    assert.equal(charges(s).length, 1); assert.deepEqual(s.back(), []); const [year] = years(s); for (const key of ['id', 'paid_at', 'starts_at', 'covers_until', 'refund_until', 'price', 'first_order', 'prior']) assert.equal(year[key], before[key], key); assert.equal(year.refused, null);
    assert.equal(await last(s), '2029-04-05'); assert.equal((await cover(s)).covered.renews, true); assert.equal(told(s, /missing|renew/), 0); await s.tick(END); assert.equal((await cover(s)).covered.since, PAID); assert.equal(s.places(), 1);
    await s.tick(at('2029-03-03', 9)); await s.tick(at('2029-04-02', 9, 0, SUMMER)); assert.equal(charges(s).length, 2); assert.equal(await last(s), '2030-04-05');
  });
  await t.test('three years were paid since', async t => { const s = await world(t); await s.tick(PAID + DAY); const back = s.copy(); await through(s, CHARGE); await s.tick(at('2029-03-03', 9)); await s.tick(at('2029-04-02', 9, 0, SUMMER)); await s.tick(at('2030-03-03', 9)); await s.tick(at('2030-04-02', 9, 0, SUMMER)); await s.restored(back()); await s.tick(); assert.equal(charges(s).length, 3); assert.equal(years(s).length, 3); assert.equal(await last(s), '2031-04-05'); assert.equal((await cover(s)).covered.renews, true); assert.deepEqual(s.back(), []); });
  await t.test('he cancelled after it was paid: that year stays his, and it is the last one', async t => {
    const s = await world(t); await s.tick(PAID + DAY); const back = s.copy(); await through(s, CHARGE + HOUR); await press(s); assert.equal(await last(s), '2029-04-05'); s.set(CHARGE + 2 * HOUR);
    await s.restored(back(), async () => { for (const {who, at} of [...s.log, ...s.log]) await renewal.stopAgain(s.env, who, at); }); await s.tick(); assert.equal(await last(s), '2029-04-05'); assert.equal((await cover(s)).covered.renews, false); assert.deepEqual(s.back(), []); await s.tick(at('2029-03-03', 9)); await s.tick(at('2029-04-02', 9, 0, SUMMER)); assert.equal(charges(s).length, 1);
  });
  await t.test('he cancelled before it was paid: all of it goes back', async t => {
    const s = await world(t); await s.tick(PAID + DAY); const back = s.copy(); await through(s, CHARGE - MINUTE); s.bank.next('taken, no answer'); await s.tick(CHARGE); s.set(CHARGE + 10 * MINUTE); await press(s); assert.equal(charges(s).length, 1); assert.deepEqual(s.back(), []); s.set(CHARGE + 2 * HOUR);
    await s.restored(back(), async () => { for (const {who, at} of s.log) await renewal.stopAgain(s.env, who, at); }); await s.tick(); assert.deepEqual(s.back(), [PRICE]); assert.equal(await last(s), '2028-04-05'); assert.equal(years(s)[0].refused, 'renewal over'); await through(s, END); assert.equal(charges(s).length, 1); assert.deepEqual(s.back(), [PRICE]); assert.equal((await cover(s)).ended.at, END);
  });
  await t.test('he cancelled in the second in which it was paid, and Stripe gives whole seconds: all of it goes back', async t => {
    const s = await world(t); await s.tick(PAID + DAY); const back = s.copy(); await through(s, CHARGE - MINUTE); s.set(CHARGE + 50); const free = s.heldAfter(/^UPDATE plan_order AS n SET open_until/, () => { throw Error('the Worker has stopped'); }); await settlePlans(s.env, s.now).catch(() => {}); assert.ok(free());
    // He cancels while the request is on its way: Stripe has it, and the module knows, but the refund hasn't gone out.
    s.bank.meanwhile(async () => { s.set(CHARGE + 100); await renewal.cancelRenewal(s.env, root(s).id, s.now); s.set(CHARGE + 900); });
    const {charge} = await import('../server/billing/billing.ts'), {billingOf} = await import('../server/plans.ts'), [year] = years(s); assert.equal((await charge({...billingOf(s.env), happened: async () => { throw Error('not told'); }}, {row: year.id, order: root(s).id, attempt: 1, amount: PRICE, currency: 'usd', description: 'made up'}, s.now)).state, 'paid'); assert.deepEqual(s.back(), []);
    s.set(CHARGE + MINUTE); await s.restored(back(), async () => { for (const {who, at} of s.log) await renewal.stopAgain(s.env, who, at); }); await s.tick(); await s.tick(); assert.equal(charges(s).length, 1); assert.equal(years(s)[0].refused, 'renewal over'); assert.deepEqual(s.back(), [PRICE]); assert.equal(await last(s), '2028-04-05');
  });
  await t.test('a bank took the first payment back before it was paid: all of it goes back', async t => {
    const s = await world(t); await s.tick(PAID + DAY); const back = s.copy(); await through(s, CHARGE - MINUTE); s.bank.next('taken, no answer'); await s.tick(CHARGE); s.set(CHARGE + 10 * MINUTE); await STOPS['a bank takes the first payment back'](s); assert.equal(charges(s).length, 1); assert.deepEqual(s.back(), []); s.set(CHARGE + 2 * HOUR);
    await s.restored(back()); await s.tick(); await s.tick(); assert.deepEqual(s.back(), [PRICE]); assert.equal(years(s)[0].refused, 'renewal over'); await through(s, END); assert.equal(charges(s).length, 1); assert.deepEqual(s.back(), [PRICE]); assert.equal((await cover(s)).covered, null);
  });
  await t.test('he had it refunded since: it doesn\'t cover, and nothing goes back twice', async t => { const s = await world(t); await s.tick(PAID + DAY); const back = s.copy(); await through(s, CHARGE + HOUR); await s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: years(s)[0].id})); assert.deepEqual(s.back(), [PRICE]); await s.restored(back()); await s.tick(); await s.tick(); assert.equal(await last(s), '2028-04-05'); assert.equal((await cover(s)).covered.renews, false); assert.deepEqual(s.back(), [PRICE]); });
  await t.test('declined since: nothing is taken any more', async t => { const s = await world(t); await s.tick(PAID + DAY); const back = s.copy(); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); await s.restored(back()); await through(s, END); assert.equal(charges(s).length, 1); assert.equal((await cover(s)).ended.at, END); });
  await t.test('a run that stops anywhere on the way', async t => {
    let whole = false, stops = 0; for (let stop = 0; !whole && stop < 60; stop++) await t.test('at call ' + stop, async t => { const s = await world(t); await s.tick(PAID + DAY); const back = s.copy(); await through(s, CHARGE + 2 * HOUR); const cut = {}; await s.restored(back(), async () => {}); s.sql.exec('DELETE FROM plan_order WHERE prior IS NOT NULL'); cut.off = s.stopAfter(stop); await settlePlans(s.env, s.now).catch(() => {}); whole = !cut.off(); stops++; await s.tick(s.now + 15 * MINUTE); assert.equal(await last(s), '2029-04-05'); assert.deepEqual(s.back(), []); }); assert.ok(stops > 3);
  });
});

test('copied at every moment and put back at the next one and long after, with and without a stop: one payment at most, and it covers or goes back whole, never neither', async t => {
  const MOMENTS = [PAID + DAY, REMIND + HOUR, CHARGE, CHARGE + 2 * HOUR, SECOND + HOUR, END + HOUR], CARDS = {taken: [], 'declined, then taken': ['declined'], 'taken, no answer': ['taken, no answer']}, EVENTS = {nothing: null, cancel: press, bank: STOPS['a bank takes the first payment back'], button: s => { const [year] = years(s); return year?.paid_at ? s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: year.id})) : null; }}; let cases = 0;
  for (const [card, answers] of Object.entries(CARDS)) for (const [event, what] of Object.entries(EVENTS)) for (let from = 0; from < 5; from++) for (const to of new Set([from + 1, 5])) { if (['bank', 'button'].includes(event) && card !== 'taken') continue; cases++; await t.test(`${card}, ${event}, copied at ${from}, put back at ${to}`, async t => {
    const s = await world(t); let back, stopped = null; const went = [REMIND, CHARGE, CHARGE + HOUR, SECOND, END]; let told = false;
    for (let i = 0; i <= to; i++) { for (const moment of went) if (moment > s.now && moment <= MOMENTS[i]) { if (moment === CHARGE && !told) { told = true; s.bank.next(...answers); } await s.tick(moment); } if (s.now < MOMENTS[i]) await s.tick(MOMENTS[i]); if (i === from) back = s.copy(); if (i === from && what) { s.set(s.now + 5 * MINUTE); const before = root(s).renew_ended_at; await what(s); if (before === null && root(s).renew_ended_at !== null) stopped = s.now; } }
    const money = () => charges(s).filter(p => p.status === 'succeeded'), had = money().length; await s.restored(back(), async () => { for (const {who, at} of s.log) await renewal.stopAgain(s.env, who, at); });
    for (const moment of [...went, GRACE, GRACE + HOUR]) if (moment > s.now) await s.tick(moment); else await s.tick(); await s.tick(GRACE + 2 * HOUR);
    assert.ok(money().length <= 1, 'one payment at most'); if (stopped !== null) assert.equal(money().length, had, 'nothing after the stop');
    const whole = s.back().reduce((a, b) => a + b, 0) === PRICE, year = years(s).find(y => y.paid_at !== null && y.refused === null && y.ended_at === null), covers = Boolean(year) && (await cover(s)).covered?.order === year.id; if (money().length) assert.notEqual(whole, covers, 'it covers or it went back'); else { assert.ok(!covers); assert.deepEqual(s.back(), []); }
    if (event === 'nothing') assert.equal(covers, money().length === 1, 'and without a stop it covers'); assert.equal(s.places(), Number(covers));
  }); } t.diagnostic(`${cases} restores`);
});

// ---- a stop that a restore would undo ---------------------------------------------------------------------------------------
test('without a log outside the database nobody is offered the box, and no renewal is charged', async t => {
  await t.test('the box', async t => { const s = await planWorld(t, PAID, {sale: YEARLY}); s.renewals(); s.person('ann'); s.address('ann'); const trip = await s.trip('ann', '2027-04-08'), BOX = /name="renew"/; assert.match((await s.join('ann', trip, 'annual')).text, BOX); plugs.noteStop = null; assert.doesNotMatch((await s.join('ann', trip, 'annual')).text, BOX); });
  await t.test('the charge, and it goes on once there is one', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); plugs.noteStop = null; await s.tick(CHARGE); await s.tick(CHARGE + HOUR); assert.equal(charges(s).length, 0); assert.equal(told(s, /no log outside the database/), 1); assert.equal((await cover(s)).covered.renews, true); plugs.noteStop = s.takesNotes; await s.tick(CHARGE + 2 * HOUR); assert.equal(charges(s).length, 1); });
  await t.test('nor the second try', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); plugs.noteStop = null; await through(s, GRACE); assert.equal(charges(s).length, 1); assert.equal((await cover(s)).ended.at, END); });
});
test('what stops a renewal is noted outside the database, once it stands in the database, with nothing but our own order id', async t => {
  for (const [name, stop, who] of [['he cancels', press, s => 'plan:' + root(s).id], ['he closes his account', close, s => 'plan:' + root(s).id], ['we end the service', STOPS['we end the service'], () => 'service:' + at('2028-07-01', 0, 0, SUMMER)]]) await t.test(name, async t => {
    const s = await world(t); await through(s, REMIND + HOUR); const standing = []; plugs.noteStop = async (env, what) => { standing.push(root(s).renew_ended_at === null && s.sql.prepare('SELECT COUNT(*) AS n FROM plan_stop').get().n === 0); return s.takesNotes(env, what); };
    const order = who(s); await stop(s); assert.deepEqual(standing, [false], 'the database first'); assert.deepEqual(s.log, [{who: order, at: REMIND + HOUR}]); await s.tick(REMIND + 2 * HOUR); assert.equal(s.log.length, 1, 'once'); await through(s, END); assert.equal(charges(s).length, 0);
  });
});
test('the log doesn\'t take it: it counts all the same, the timer tries again, and Graham is told once', async t => {
  for (const [how, plug] of [['it says no', async () => false], ['it throws', async () => { throw Error('x'); }], ['it never answers', () => new Promise(() => {})]]) await t.test(how, async t => {
    const s = await world(t); await through(s, REMIND + HOUR); plugs.noteStop = plug; assert.match((await press(s)).text, /The renewal is cancelled/); assert.equal((await cover(s)).covered.renews, false); for (let i = 0; i < 3; i++) await s.tick(s.now + 15 * MINUTE); assert.equal(told(s, /could not be noted outside the database/), 1);
    plugs.noteStop = s.takesNotes; await s.tick(s.now + 15 * MINUTE); await s.tick(s.now + 15 * MINUTE); assert.deepEqual(s.log, [{who: 'plan:' + root(s).id, at: REMIND + HOUR}]); assert.equal(told(s, /could not be noted/), 1); await through(s, END); assert.equal(charges(s).length, 0);
  });
  await t.test('the end of the service', async t => { const s = await world(t); await through(s, REMIND + HOUR); plugs.noteStop = async () => false; await STOPS['we end the service'](s); await s.tick(s.now + 15 * MINUTE); assert.equal(told(s, /could not be noted outside the database/), 1); plugs.noteStop = s.takesNotes; await s.tick(s.now + 15 * MINUTE); await s.tick(s.now + 15 * MINUTE); assert.deepEqual(s.log, [{who: 'service:' + at('2028-07-01', 0, 0, SUMMER), at: REMIND + HOUR}]); await through(s, END); assert.equal(charges(s).length, 0); });
  await t.test('one that the log never takes holds up no other', async t => { const s = await world(t, {who: ['ann', 'pat'], sale: YEARLY}); const ids = {}; for (const who of ['ann', 'pat']) ids[who] = s.order(who).id; plugs.noteStop = async () => false; for (const who of ['ann', 'pat']) await s.call(who, 'POST', '/plan/cancel', new URLSearchParams({})); plugs.noteStop = async (env, what) => what.who !== 'plan:' + ids.ann && s.takesNotes(env, what); await s.tick(s.now + 15 * MINUTE); assert.deepEqual(s.log.map(l => l.who), ['plan:' + ids.pat]); });
});
test('a stop since the copy was made holds after the restore too', async t => {
  for (const [name, stop] of [['he cancelled', press], ['he closed his account', close], ['we ended the service', STOPS['we end the service']]]) await t.test(name, async t => {
    const s = await world(t); await through(s, REMIND + HOUR); const back = s.copy(); await stop(s); assert.equal(s.log.length, 1); s.set(REMIND + 2 * HOUR); await s.restored(back(), async () => { for (const {who, at} of [...s.log, ...s.log]) await renewal.stopAgain(s.env, who, at); }); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM plan_stop').get().n, Number(/service/.test(name)));
    if ((await cover(s)).covered) assert.equal((await cover(s)).covered.renews, false); await through(s, END); assert.equal(charges(s).length, 0); assert.equal(years(s).length, 0); assert.equal(s.log.length, 1, 'it is noted already');
  });
  await t.test('a note that isn\'t ours', async t => { const s = await world(t); for (const who of ['ann', 'plan:', 'service:x', 'person:1']) await assert.rejects(renewal.stopAgain(s.env, who, s.now), who); assert.ok((await cover(s)).covered.renews); await renewal.stopAgain(s.env, 'plan:00000000-0000-4000-8000-000000000000', s.now); });
  // These two come back from Stripe.
  for (const [name, stop] of [['refunded with the button', s => s.refund('ann')], ['refunded in Stripe', STOPS['the first payment is refunded in Stripe']], ['a chargeback', STOPS['a bank takes the first payment back']]]) await t.test(name, async t => { const s = await world(t); await s.tick(PAID + DAY); const back = s.copy(); await stop(s); s.set(PAID + 2 * DAY); await s.restored(back()); await s.tick(); await through(s, END); assert.equal(charges(s).length, 0); assert.equal(years(s).length, 0); assert.equal(s.mail.filter(m => /Your plan renews/.test(m.body)).length, 0); });
});

// ---- many charges without an answer -----------------------------------------------------------------------------------------
test('one charge that Stripe never answers for doesn\'t hold up another member\'s', async t => {
  const s = await world(t, {who: ['ann', 'pat']}); await through(s, CHARGE - MINUTE); s.bank.next('taken, no answer', 'taken, no answer'); await s.tick(CHARGE); assert.equal(charges(s).length, 2);
  const [first] = s.sql.prepare("SELECT order_id,customer_id FROM billing_item WHERE kind='charge' ORDER BY rowid").all(), stuck = ['ann', 'pat'].find(who => s.order(who).id === first.order_id || s.order(who).first_order === first.order_id), other = stuck === 'ann' ? 'pat' : 'ann'; s.deafTo.add(first.customer_id);
  await s.tick(CHARGE + HOUR); assert.equal(await last(s, other), '2029-04-05'); assert.equal(await last(s, stuck), '2028-04-05'); await through(s, GRACE); assert.equal((await cover(s, stuck)).ended.at, GRACE); assert.equal(await last(s, other), '2029-04-05'); s.deafTo.clear(); await s.tick(GRACE + HOUR); assert.deepEqual(s.back(), [PRICE]);
});
test('three charges that never reached Stripe and were called off keep nobody waiting, and a run stays below its limit', async t => {
  const who = ['ann', 'pat', 'kim', 'lee', 'sam', 'joe', 'max'], s = await world(t, {who, sale: {...YEARLY, seats: 9, tell_at: 9}}); await through(s, CHARGE - MINUTE); s.bank.next(...[1, 2, 3].map(() => 'lost, no answer')); await s.tick(CHARGE); assert.equal(charges(s).length, 0);
  const lost = s.sql.prepare("SELECT o.account,o.first_order FROM billing_item i JOIN plan_order o ON o.id=i.id WHERE i.kind='charge'").all(); assert.equal(lost.length, 3); s.set(CHARGE + 10 * MINUTE); for (const one of lost) await renewal.cancelRenewal(s.env, one.first_order, s.now);
  s.runs.length = 0; for (let i = 1; i <= 4; i++) await s.tick(CHARGE + i * 15 * MINUTE); const most = Math.max(...s.runs.map(r => r.queries)); t.diagnostic(`${most} database calls at most, ${charges(s).length} charges`); assert.ok(most <= 50);
  for (const one of who.filter(w => !lost.some(l => l.account === w))) assert.equal(await last(s, one), '2029-04-05', one); assert.equal(charges(s).length, 4); assert.deepEqual(s.back(), []);
});
test('three charges that stay open for good keep the fourth member waiting for a day, not beyond his last one', async t => {
  const who = ['ann', 'pat', 'kim', 'lee'], s = await world(t, {who, sale: {...YEARLY, seats: 9, tell_at: 9}}); await through(s, CHARGE - MINUTE); s.bank.next(...[1, 2, 3].map(() => 'slow, no answer')); await s.tick(CHARGE); assert.equal(charges(s).length, 0); assert.equal(years(s).length, 3, 'three at most at the same time'); assert.equal(s.mail.filter(m => /On April 2, 2028, or in the days right after if something holds it up, we charge/.test(m.body)).length, 4);
  for (let i = 1; i <= 26; i++) await s.tick(CHARGE + i * HOUR); assert.equal(charges(s).length, 1); let paid = 0; for (const one of who) paid += Number(await last(s, one) === '2029-04-05'); assert.equal(paid, 1); assert.ok(s.now < END - DAY);
});
test('a first charge that is held up comes at the latest the day before the last one, so that a card that is declined has its second try', async t => {
  // The last day is April 5: the timer stands still from the reminder on.
  await t.test('late on the day before', async t => {
    const s = await world(t); await through(s, REMIND); s.bank.next('declined'); await s.tick(at('2028-04-04', 23, 0, SUMMER)); assert.equal(charges(s).length, 1); assert.match(s.notes('ann').at(-1).words, /We try once more on April 5, 2028 or soon after, as long as you're covered, and then not again/);
    await s.tick(at('2028-04-05', 8, 59, SUMMER)); assert.equal(charges(s).length, 1); await s.tick(at('2028-04-05', 9, 0, SUMMER)); assert.equal(charges(s).length, 2); assert.equal(await last(s), '2029-04-05');
  });
  await t.test('at eight on the last day: none either', async t => { const s = await world(t); await through(s, REMIND); await s.tick(at('2028-04-05', 0, 0, SUMMER)); await s.tick(at('2028-04-05', 8, 0, SUMMER)); assert.equal(charges(s).length, 0); assert.match(s.notes('ann').at(-1).words, /nothing was charged for another year/); });
  for (const [name, where] of [['its row was just made', /^INSERT INTO plan_order\(id,account,plan,price,covers_months,refund_until/], ['its row was there already', /FROM plan_message WHERE key IN/]]) await t.test(`a run that began before midnight and is held up until after it, ${name}`, async t => {
    const s = await world(t), LATE = at('2028-04-04', 23, 58, SUMMER); await through(s, REMIND); if (/already/.test(name)) { s.set(at('2028-04-04', 12, 0, SUMMER)); const stop = s.heldAfter(/^INSERT INTO plan_order\(id,account,plan,price,covers_months,refund_until/, () => { throw Error('the Worker has stopped'); }); await settlePlans(s.env, s.now).catch(() => {}); assert.ok(stop()); assert.equal(years(s).length, 1); }
    s.set(LATE); const free = s.heldAfter(where, () => s.set(LATE + 3 * MINUTE)); await settlePlans(s.env, LATE); assert.ok(free()); assert.equal(charges(s).length, 0); await s.tick(LATE + 30 * MINUTE); assert.equal(charges(s).length, 0); assert.equal(root(s).renew_ended_why, 'not charged'); await s.tick(END); assert.equal((await cover(s)).ended.at, END);
  });
  await t.test('on the last day: none, and he is told', async t => { const s = await world(t); await through(s, REMIND); await s.tick(at('2028-04-05', 9, 0, SUMMER)); assert.equal(charges(s).length, 0); assert.equal(years(s).length, 0); assert.match(s.notes('ann').at(-1).words, /doesn't renew, and nothing was charged for another year/); await s.tick(END); assert.equal((await cover(s)).ended.at, END); assert.equal(charges(s).length, 0); });
  await t.test('its row was made, and the run stopped before it came to the module', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); const free = s.heldAfter(/^INSERT INTO plan_order\(id,account,plan,price,covers_months,refund_until/, () => { throw Error('the Worker has stopped'); }); await settlePlans(s.env, CHARGE).catch(() => {}); assert.ok(free()); assert.equal(years(s).length, 1);
    await s.tick(at('2028-04-05', 9, 0, SUMMER)); assert.equal(charges(s).length, 0); assert.equal(years(s)[0].ended_why, 'not charged'); await s.tick(END); assert.equal((await cover(s)).ended.at, END);
  });
  await t.test('an answer that comes late: he reads no day that has passed', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('slow, no answer'); await s.tick(CHARGE); s.sql.prepare("UPDATE billing_item SET state='failed' WHERE kind='charge'").run(); s.set(at('2028-04-04', 8, 0, SUMMER)); assert.match((await s.call('ann', 'GET', '/plan?lang=en')).text, /We try once more on April 4, 2028/); });
});
const missed = (s, id, owner = 'ann') => s.sql.prepare("INSERT INTO trip_remedy(id,owner,trip_id,remedy,created_at) VALUES(?,?,?,'renewal 30 days later',?)").run(id, owner, 'trip-' + id, new Date(s.now).toISOString());
const letters = s => s.mail.filter(m => /Your plan renews\./.test(m.body)).map(m => /On (\w+ \d+), 2028/.exec(m.body)[1]);
test('a message we missed moves the last day while the next year is open and unpaid: the charge moves with it, and waits for a reminder of its own', async t => {
  // By hand: April 5 and 30 days is May 5; three days before it is May 2; 15 times 24 hours before that is April 17, 9 am.
  const MAY = at('2028-05-02', 9, 0, SUMMER);
  await t.test('after the first try was declined', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); s.set(CHARGE + HOUR); missed(s, 'a'); await s.tick(CHARGE + HOUR); assert.equal(await last(s), '2028-05-05'); await s.tick(CHARGE + 2 * HOUR); assert.deepEqual(letters(s), ['April 2', 'May 2']);
    assert.match((await s.call('ann', 'GET', '/plan?lang=en')).text, /We try once more on May 2, 2028/); for (const now of [SECOND, END, GRACE, MAY - MINUTE]) { await s.tick(now); assert.equal(charges(s).length, 1); } assert.equal(await last(s), '2028-05-05'); await s.tick(MAY); assert.equal(charges(s).length, 2); assert.equal(await last(s), '2029-05-05'); assert.deepEqual(s.back(), []); assert.equal(letters(s).length, 2);
  });
  await t.test('he has read April 3 already: the new reminder says that May 2 replaces it', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); assert.match(s.mail.at(-1).body, /once more on April 3, 2028/); missed(s, 'a'); await s.tick(CHARGE + HOUR); assert.match(s.mail.at(-1).body, /because we missed a message to you\. So the charge comes later too: May 2, 2028 replaces the day we named before\./); assert.doesNotMatch(s.mail.find(m => /Your plan renews\./.test(m.body)).body, /replaces/); });
  await t.test('his mail service had not taken the news of April 3 yet: it goes out with May 2', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); plugs.email = null; await s.tick(CHARGE); missed(s, 'a'); await s.tick(CHARGE + HOUR); plugs.email = s.sender; await s.tick(CHARGE + 2 * HOUR); await s.tick(CHARGE + 8 * HOUR); const told = s.mail.filter(m => /Your card was declined/.test(m.body)); assert.ok(told.length <= 1); assert.match(s.notes('ann').find(n => /was declined/.test(n.words)).words, /once more on May 2, 2028/); for (const m of told) assert.match(m.body, /once more on May 2, 2028/); });
  await t.test('while an older run is about to put another day into the news that has not gone out: the moved day stays', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); plugs.email = null; await s.tick(CHARGE); const words = () => s.notes('ann').find(n => /was declined/.test(n.words)).words; assert.match(words(), /once more on April 3, 2028/);
    s.set(at('2028-04-04', 8, 0, SUMMER)); const free = s.heldAfter(/FROM plan_message WHERE key IN/, async () => { missed(s, 'a'); await settlePlans(s.env, s.now, 'ann'); assert.match(words(), /once more on May 2, 2028/); }); await settlePlans(s.env, s.now); assert.ok(free()); assert.match(words(), /once more on May 2, 2028/);
  });
  for (const [name, where, day] of [['has read which messages are owed', /^SELECT key,account,.*FROM plan_message WHERE plan_message\.told_at IS NULL/, 'May 2'], ['has just taken the news to send it', /^UPDATE plan_message SET tries=tries\+1/, 'April 3']]) await t.test(`while a run ${name}: what he gets is what stands on his page`, async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); plugs.email = null; await s.tick(CHARGE); plugs.email = s.sender; s.set(CHARGE + HOUR); let left = true;
    // The other run moves the day, and has no room left to send anything.
    const free = s.heldAfter(where, async () => { missed(s, 'a'); const stop = s.heldAfter(/^UPDATE plan_message SET words=/, () => { left = false; }); await settlePlans(s.env, s.now, 'ann', () => left); stop(); }); await settlePlans(s.env, s.now); assert.ok(free());
    await s.tick(CHARGE + 2 * HOUR); const told = s.mail.filter(m => /Your card was declined/.test(m.body)), words = s.notes('ann').find(n => /was declined/.test(n.words)).words; assert.equal(told.length, 1); assert.ok(told[0].body.startsWith(words)); assert.match(words, new RegExp(`once more on ${day}, 2028`)); assert.ok(s.mail.some(m => /May 2, 2028 replaces the day we named before/.test(m.body)));
  });
  await t.test('while a run is about to end the renewal, because the old last day is over: it ends nothing', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); s.set(END + HOUR); const free = s.heldAfter(/FROM plan_message WHERE key IN/, async () => { missed(s, 'a'); await settlePlans(s.env, s.now, 'ann'); }); await settlePlans(s.env, s.now); assert.ok(free());
    assert.equal(years(s)[0].ended_at, null); assert.equal(root(s).renew_ended_at, null); await s.tick(END + 2 * HOUR); await s.tick(MAY); assert.equal(charges(s).length, 2); assert.equal(await last(s), '2029-05-05');
  });
  await t.test('and its second try is declined too: none after it', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined', 'declined'); await s.tick(CHARGE); missed(s, 'a'); await s.tick(CHARGE + HOUR); await s.tick(MAY); await s.tick(MAY + DAY); await s.tick(MAY + 2 * DAY); assert.equal(charges(s).length, 2); assert.equal(root(s).renew_ended_why, 'declined'); await s.tick(at('2028-05-06', 0, 0, SUMMER)); assert.equal((await cover(s)).ended.at, at('2028-05-06', 0, 0, SUMMER)); });
  await t.test('and no reminder is accepted in time: nothing more is charged', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('declined'); await s.tick(CHARGE); missed(s, 'a'); plugs.email = null; await s.tick(CHARGE + HOUR); await s.tick(at('2028-04-17', 9, 15, SUMMER)); plugs.email = s.sender; await s.tick(MAY); await s.tick(MAY + DAY); assert.equal(charges(s).length, 1); assert.equal(root(s).renew_ended_why, 'no reminder'); assert.equal(await last(s), '2028-05-05'); });
  await t.test('between its row and the call to the module', async t => {
    const s = await world(t); await through(s, CHARGE - MINUTE); s.set(CHARGE); const free = s.heldAfter(/^INSERT INTO plan_order\(id,account,plan,price,covers_months,refund_until/, async () => { missed(s, 'a'); await settlePlans(s.env, s.now, 'ann'); }); await settlePlans(s.env, CHARGE); assert.ok(free()); assert.equal(charges(s).length, 0); assert.equal(await last(s), '2028-05-05');
    await s.tick(CHARGE + HOUR); assert.ok(years(s)[0].open_until <= s.now, 'it keeps no place meanwhile'); assert.match((await s.call('ann', 'GET', '/plan?lang=en')).text, /The next charge is \$88\.50 on May 2, 2028/); await s.tick(CHARGE + 2 * HOUR); assert.deepEqual(letters(s), ['April 2', 'May 2']); for (const now of [SECOND, END, GRACE, MAY - MINUTE]) await s.tick(now); assert.equal(charges(s).length, 0); await s.tick(MAY); assert.equal(charges(s).length, 1); assert.equal(await last(s), '2029-05-05');
  });
  await t.test('while the request is at Stripe: it was made for the day it named, and the new year begins later', async t => { const s = await world(t); await through(s, CHARGE - MINUTE); s.bank.next('taken, no answer'); await s.tick(CHARGE); missed(s, 'a'); await settlePlans(s.env, s.now, 'ann'); assert.equal(await last(s), '2028-05-05'); await s.tick(CHARGE + HOUR); await s.tick(CHARGE + 2 * HOUR); assert.equal(charges(s).length, 1); assert.equal(years(s)[0].starts_at, at('2028-05-06', 0, 0, SUMMER)); assert.equal(await last(s), '2029-05-05'); });
});
test('a second run that has read the declined charge closes nothing while the first one is on its way with the second try', async t => {
  // Declined on April 4, once more on the last day. Stripe takes it and gives no answer; we hear of it after midnight, within the three open days.
  const s = await world(t), NINE = at('2028-04-05', 9, 0, SUMMER); await through(s, REMIND); s.bank.next('declined'); await s.tick(at('2028-04-04', 10, 0, SUMMER)); assert.equal(charges(s).length, 1); s.sql.prepare('UPDATE plan_order SET open_until=? WHERE prior IS NOT NULL').run(GRACE);
  let go, reached, first; const paused = new Promise(done => { go = done; }), there = new Promise(done => { reached = done; }); s.bank.next('taken, no answer'); s.set(NINE);
  const free = s.heldAfter(/FROM plan_message WHERE key IN/, async () => { s.heldAfter(/^UPDATE plan_order AS n SET open_until/, async () => { reached(); await paused; }); first = settlePlans(s.env, NINE); await there; });
  await settlePlans(s.env, NINE - MINUTE); go(); await first; assert.ok(free()); assert.equal(charges(s).length, 2); assert.equal(years(s)[0].open_until, GRACE); await s.tick(END + HOUR); assert.equal(years(s)[0].refused, null); assert.equal(await last(s), '2029-04-05'); assert.deepEqual(s.back(), []);
});
test('the end of the service has come, and somebody closes his account: that request ends no plan but his', async t => {
  const s = await world(t, {who: ['ann', 'pat', 'kim'], sale: {...YEARLY, seats: 20, tell_at: 20}}); await s.tick(at('2027-06-01', 9, 0, SUMMER)); assert.ok((await stopService(s.env, {lastDay: '2027-07-15', caseName: null, reason: 'made up', by: 'admin'}, s.now)).endsAt); s.set(at('2027-07-16', 1, 0, SUMMER));
  const ended = () => s.sql.prepare("SELECT COUNT(*) AS n FROM plan_order WHERE account IN ('pat','kim') AND ended_at IS NOT NULL").get().n; const r = await s.call('ann', 'DELETE', '/api/privacy', {}); if (r.json.closing) await s.call('ann', 'DELETE', '/api/privacy', {closing: r.json.closing.yes}); assert.equal(ended(), 0); await s.tick(s.now + 15 * MINUTE); assert.equal(ended(), 2);
});
test('we end the service while many pages of Stripe are open: fifty database calls are enough, and the timer closes the rest', async t => {
  const s = await planWorld(t, PAID, {sale: {...SALE, seats: 40, tell_at: 40}}), open = () => s.sql.prepare("SELECT COUNT(*) AS n FROM billing_item WHERE kind='pay' AND state IN ('asking','open')").get().n;
  for (let i = 0; i < 24; i++) { const one = 'm' + i; s.person(one); assert.ok((await s.pay(one, await s.trip(one, '2027-04-08'), 'founding')).url); } assert.equal(open(), 24);
  const free = s.stopAfter(50); assert.ok((await stopService(s.env, {lastDay: '2027-05-31', caseName: null, reason: 'made up', by: 'admin'}, s.now)).endsAt); assert.equal(free(), false); assert.ok(open() < 24); for (let i = 1; i < 12 && open(); i++) await s.tick(PAID + i * MINUTE); assert.equal(open(), 0);
});
/** Words for money that has left us already. */
const GONE = /We sent your|sent back|is on its way back|are sending|van de regreso|devolvimos|devueltos/;
test('no message and no line of the page says that a refund has left: it may still wait at the module', () => {
  const about = {price: '$88.50', last: '2028-04-05', refundUntil: '2027-05-05', back: '$40.00', ends: '2027-07-15', left: true, charge: null, until: '2028-04-05'};
  for (const copy of Object.values(MESSAGES)) { const all = [copy.late('$88.50')]; for (const plan of ['founding', 'annual', 'pass']) for (const refused of [null, 'renewal over', 'exempt', 'covered already', 'stopped']) for (const say of Object.values(copy.of)) all.push(say({...about, plan, refused})); for (const words of all) assert.doesNotMatch(words, GONE); assert.ok(all.length > 50); }
  assert.doesNotMatch(readFileSync(new URL('../server/plan-copy.ts', import.meta.url), 'utf8').replace(/^ *(\/\/|\/?\*).*$/gm, ''), GONE);
});
test('many refunds of others wait at the module: whoever cancels, closes his account or ends the service has fifty database calls, and his own page', async t => {
  const who = ['ann', ...Array.from({length: 20}, (_, i) => 'm' + i)], refunds = s => s.sql.prepare("SELECT COUNT(*) AS n FROM billing_refund WHERE state<>'done'").get().n;
  const waits = async (t, first = async () => {}) => { const s = await world(t, {who, sale: {...YEARLY, seats: 40, tell_at: 40}}); s.set(PAID + DAY); await first(s); for (const one of who.slice(1)) { const {id} = s.order(one); s.sql.prepare("UPDATE plan_order SET refund_all_at=?,ended_at=?,ended_why='refund' WHERE id=?").run(s.now, s.now, id); s.sql.prepare("INSERT INTO billing_refund(id,item_id,amount,state) SELECT 'all-'||?,id,?,'waiting' FROM billing_item WHERE order_id=? AND kind='pay'").run(id, PRICE, id); } assert.equal(refunds(s), 20); return s; };
  const rest = async s => { for (let i = 1; i < 30 && refunds(s); i++) await s.tick(PAID + DAY + i * HOUR); assert.equal(refunds(s), 0, 'the timer sends the rest'); assert.equal(s.back().filter(a => a === PRICE).length >= 20, true); assert.equal(new Set(s.sql.prepare('SELECT refund_id FROM billing_refund').all().map(r => r.refund_id)).size, s.back().length, 'each once'); };
  await t.test('and with nobody else waiting, all of a refund is done in the request: the money, the place, both messages', async t => { const s = await world(t); s.set(PAID + DAY); s.mail.length = 0; const free = s.stopAfter(50); await s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: root(s).id})); assert.equal(free(), false); assert.deepEqual(s.back(), [PRICE]); assert.equal(s.places(), 0); assert.ok(s.mail.some(m => /Your plan has ended, and your \$88\.50 goes back/.test(m.body))); });
  await t.test('gives a year back while Stripe does not answer: nothing says that the money has left', async t => {
    const s = await waits(t); s.bank.down(true); await s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: s.order('ann').id})); const mine = () => s.sql.prepare("SELECT r.state FROM billing_refund r JOIN billing_item i ON i.id=r.item_id WHERE i.order_id=?").get(s.order('ann').id).state;
    assert.equal(mine(), 'waiting'); const page = (await s.call('ann', 'GET', '/plan')).text; assert.match(page, /\$88\.50 goes back to your card\./); for (const words of [page, s.notes('ann').at(-1).words]) assert.doesNotMatch(words, GONE); assert.match(s.notes('ann').at(-1).words, /Your plan has ended, and your \$88\.50 goes back to your card\./); s.bank.down(false); await rest(s); assert.equal(mine(), 'done');
  });
  await t.test('gives a year back', async t => { const s = await waits(t), free = s.stopAfter(50); await s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: s.order('ann').id})); assert.equal(free(), false); assert.notEqual(s.order('ann').ended_at, null); await rest(s); });
  await t.test('cancels', async t => { const s = await waits(t), free = s.stopAfter(50), page = await press(s); assert.equal(free(), false); assert.equal(page.status, 200); assert.match(page.text, /covered through April 5, 2028/); assert.equal(root(s).renew_ended_why ?? s.order('ann').renew_ended_why, 'cancelled'); await rest(s); });
  await t.test('closes his account', async t => { const s = await waits(t), {closing} = (await s.call('ann', 'DELETE', '/api/privacy', {})).json, free = s.stopAfter(50); assert.equal((await s.call('ann', 'DELETE', '/api/privacy', {closing: closing.yes})).status, 200); assert.equal(free(), false); await rest(s); });
  await t.test('ends the service, with a page of Stripe open', async t => { const s = await waits(t, async s => { s.person('new'); assert.ok((await s.pay('new', await s.trip('new', '2027-04-10'), 'annual')).url); }); const free = s.stopAfter(50); assert.ok((await stopService(s.env, {lastDay: '2027-05-31', caseName: null, reason: 'made up', by: 'admin'}, s.now)).endsAt); assert.equal(free(), false); await rest(s); });
});
test('somebody closes his account, or we end the service, while the renewals of others are due: that request charges nobody else', async t => {
  const others = ['pat', 'kim', 'lee', 'sam', 'joe', 'max'], who = ['ann', ...others], s = await world(t, {who, sale: {...YEARLY, seats: 20, tell_at: 20}}); await through(s, CHARGE - MINUTE); s.set(CHARGE); s.bank.next(...others.map(() => 'declined'));
  const free = s.stopAfter(50); await close(s); assert.equal(free(), false, '50 database calls are enough'); assert.equal(charges(s).length, 0); assert.equal(s.places(), others.length, 'and his place is free'); for (let i = 0; i < 4; i++) await s.tick(CHARGE + i * 15 * MINUTE); assert.equal(charges(s).length, others.length);
});
test('three runs that stop before they come to the module keep no place: those three and the others are charged', async t => {
  const who = ['ann', 'pat', 'kim', 'lee'], s = await world(t, {who, sale: {...YEARLY, seats: 9, tell_at: 9}}); await through(s, CHARGE - MINUTE); s.set(CHARGE);
  for (const one of who.slice(0, 3)) { const free = s.heldAfter(/^INSERT INTO plan_order\(id,account,plan,price,covers_months,refund_until/, () => { throw Error('the Worker has stopped'); }); await settlePlans(s.env, CHARGE, one).catch(() => {}); assert.ok(free(), 'it stopped there'); }
  assert.equal(years(s).length, 3); assert.equal(charges(s).length, 0); await s.tick(CHARGE + 15 * MINUTE); await s.tick(CHARGE + 30 * MINUTE); assert.equal(charges(s).length, 4); for (const one of who) assert.equal(await last(s, one), '2029-04-05', one);
});
test('the module\'s hourly look has room for every charge that may be open at once', async t => {
  const who = ['ann', 'pat', 'kim', 'lee', 'joe'], s = await world(t, {who, sale: {...YEARLY, seats: 9, tell_at: 9}}); await through(s, CHARGE - HOUR - MINUTE); s.bank.next(...[1, 2, 3].map(() => 'lost, no answer')); await s.tick(CHARGE); assert.equal(charges(s).length, 0);
  // The worst case: none of them is found, each is sent again and paid. The look stops while there is still room for its largest step, and the next run goes on.
  s.runs.length = 0; s.logs.length = 0; await s.tick(CHARGE + HOUR); const most = Math.max(...s.runs.map(r => r.queries)); t.diagnostic(`${most} database calls at most`); assert.ok(most <= 50); for (const one of who) assert.equal(await last(s, one), '2029-04-05'); assert.ok(!s.logs.some(l => /plan_\w+_failed/.test(l)));
});
test('forty charges are due while Stripe doesn\'t answer: no run asks the database too often, the first to end go first, and all are renewed before their last day', async t => {
  const who = Array.from({length: 40}, (_, i) => 'made-up-' + i), s = await world(t, {who, sale: {...YEARLY, seats: 50, tell_at: 50}}); await s.tick(REMIND); s.runs.length = 0; const open = () => s.sql.prepare("SELECT COUNT(*) AS n FROM billing_item WHERE kind='charge' AND state IN ('asking','pending','unknown')").get().n;
  // His plan ends a day before the others'.
  const soon = s.order(who[39]).id; s.sql.prepare('UPDATE plan_order SET covers_until=covers_until-3600000 WHERE id=?').run(soon); s.bank.down(true); await s.tick(CHARGE); assert.ok(open() > 0 && open() <= 3, String(open())); assert.ok(s.sql.prepare("SELECT 1 AS x FROM billing_item WHERE kind='charge' AND order_id=?").get(soon), 'the first to end goes first');
  for (let i = 1; i <= 8; i++) await s.tick(CHARGE + i * 15 * MINUTE); assert.ok(open() <= 3); assert.ok(s.runs.length < 40, `${s.runs.length} runs: nobody goes round in circles`);
  // Stripe is back for reads, and the first answers get lost again.
  s.bank.down(false); s.bank.next('taken, no answer', 'taken, no answer', 'taken, no answer'); for (let i = 1; i <= 8; i++) await s.tick(CHARGE + 2 * HOUR + i * 15 * MINUTE);
  assert.equal(charges(s).length, 40); for (const one of who) assert.match(await last(s, one), /^2029-04-0/, one); const most = Math.max(...s.runs.map(r => r.queries)); t.diagnostic(`${most} database calls at most`); assert.ok(most <= 50); assert.ok(!s.logs.some(l => /plan_\w+_failed/.test(l)), s.logs.filter(l => /plan_/.test(l)).join());
});
test('charges whose cards are declined take no place of the others', async t => { const who = Array.from({length: 8}, (_, i) => 'made-up-' + i), s = await world(t, {who, sale: {...YEARLY, seats: 50, tell_at: 50}}); await s.tick(REMIND); s.bank.next(...who.map(() => 'declined')); s.set(CHARGE); await settlePlans(s.env, CHARGE); assert.equal(charges(s).length, 8, 'in one run'); await s.tick(CHARGE + 15 * MINUTE); await s.tick(SECOND); assert.equal(charges(s).length, 16); for (const one of who) assert.equal(await last(s, one), '2029-04-05'); });
