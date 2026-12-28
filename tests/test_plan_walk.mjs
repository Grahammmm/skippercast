// K-12: every order of events around one plan, against a rule written in words. After each step: places taken, who is covered, what went back, what he was told.
//
//   A place is held for 30 minutes from the opening of Stripe's page. Once it has been given back, a payment is late: all of it goes back, and it never covers.
//   A payment covers from the moment we hear of it, by the event, by the hourly look, or by whatever else Stripe says about it. Hearing it twice changes nothing.
//   Heard of only after the last day, it covered until then. The look doesn't go back to a page that Stripe has confirmed closed: nobody can pay there, and only an event could say so.
//   Cover ends with the button, unless a bank has the money, with a full refund in Stripe's dashboard, on the last day, and for as long as a bank has the money. Only the bank's word for us brings it back.
//   The place is his while he is covered, and while the bank has not decided. After that it is free, but not at once when his cover ran out by itself: a message
//   that we missed on the last evening is found the day after, and gives him more days. So it stays his for one day more,
//   also while the bank has not decided. A refund, or the bank's no, frees it at once.
//   Never more than the price goes back, and all of it when he pressed the button or got no place.
//   Each time his cover ends, the trip ahead gets one message, and no other time.
import assert from 'node:assert/strict';
import test from 'node:test';
import {ANNUAL, at, FOUNDING, HOUR, MINUTE, planWorld, SALE} from './helpers/plan-world.mjs';
const {coverageOf} = await import('../server/coverage.ts');

const START = at('2027-03-01', 10), TRIP = '2027-03-10', END = at('2027-03-09', 0), PRICE = 7700;
/** A plan that ends before the trip, so every end has a trip ahead. */
const SOON = {...SALE, tell_at: 1, plans: [{...FOUNDING, ends: '2027-03-08', until: '2027-03-05'}]};
const MAY = {
  wait: d => !d.has('wait'), pay: d => !d.has('pay'), event: d => d.has('pay') && !d.has('event'), look: d => d.has('pay') && !d.has('look'), button: d => d.has('pay') && !d.has('button'),
  'by hand': (d, m) => d.has('pay') && !d.has('by hand') && m.back === 0 && !m.bank, bank: (d, m) => d.has('pay') && !d.has('bank') && m.back === 0, won: (d, m) => m.bank === 'open', lost: (d, m) => m.bank === 'open', end: () => true,
};
/** The rule. `m` is changed in place. */
function rule(m, step) {
  const hear = () => { if (m.paid && !m.heard) { m.heard = true; if (m.gone) { m.late = true; m.back = PRICE; } } };
  if (step === 'pay') m.paid = true;
  // The timer finds a payment on a page whose half hour is over before it gives the place back.
  if (['wait', 'look', 'end'].includes(step) && !m.gone) { if (m.paid) { if (step === 'end' && !m.heard) m.was = true; hear(); } else m.gone = true; }
  if (step === 'event') hear();
  if (step === 'button' && m.heard && !m.late && !m.back && (!m.bank || m.bank === 'won') && !m.over) m.back = PRICE;
  if (step === 'by hand') { hear(); m.back = PRICE; }
  if (step === 'bank') { hear(); m.bank = m.bank ?? 'open'; }
  if (step === 'won' || step === 'lost') m.bank = step;
  if (step === 'end') m.over = true;
  m.covered = m.heard && !m.late && !m.back && (!m.bank || m.bank === 'won') && !m.over;
  m.place = !m.gone && !m.heard || m.covered || m.heard && !m.late && m.bank === 'open' && !m.back && !m.over
    || m.over && m.heard && !m.late && !m.back && m.bank !== 'lost';
  if (m.was && !m.covered) m.ends++;
  m.was = m.covered;
}
const fresh = () => ({paid: false, heard: false, gone: false, late: false, back: 0, bank: null, over: false, covered: false, was: false, place: true, ends: 0});
/** Every order the steps can come in, up to `most` of them, each with a payment in it. */
function orders(most) {
  const out = [], go = (path, m) => {
    if (path.length === most || path.at(-1) === 'end') { if (path.includes('pay')) out.push(path); return; }
    const done = new Set(path), next = Object.keys(MAY).filter(step => MAY[step](done, m)); let any = false;
    for (const step of next) { const after = {...m}; rule(after, step); any = true; go([...path, step], after); }
    if (!any && path.includes('pay')) out.push(path);
  };
  go([], fresh()); return out;
}

async function walk(t, path) {
  const s = await planWorld(t, START, {sale: SOON}), m = fresh(); s.person('ann'); s.phone('ann');
  const trip = await s.trip('ann', TRIP), {url} = await s.pay('ann', trip); assert.ok(url); let paid, event, dispute;
  for (const [i, step] of path.entries()) {
    const label = path.slice(0, i + 1).join(' > ');
    if (step === 'wait') await s.tick(s.now + 31 * MINUTE);
    if (step === 'pay') { event = s.bank.finishPage(url); paid = s.bank.get(event.data.object.payment_intent); }
    if (step === 'event') { await Promise.all([s.hook(event), s.hook(event)]); await s.hook(event); }
    if (step === 'look') await s.tick(Math.floor(s.now / HOUR + 1) * HOUR);
    if (step === 'button') await Promise.all([s.refund('ann'), s.refund('ann')]);
    if (step === 'by hand') await s.hook(s.bank.refundByHand(paid, PRICE));
    if (step === 'bank') { const said = s.bank.dispute(paid, 'needs_response'); dispute = s.bank.get(said.data.object.id); await s.hook(said); }
    if (step === 'won' || step === 'lost') { dispute.status = step; await s.hook(s.bank.event('charge.dispute.closed', dispute)); }
    if (step === 'end') await s.tick(END);
    await s.deliver(); s.set(s.now + MINUTE); rule(m, step);
    const {covered} = await coverageOf(s.env, 'ann', s.now), held = s.sql.prepare("SELECT COUNT(*) AS n FROM billing_item WHERE kind='pay' AND state IN ('asking','open','pending')").get().n;
    assert.equal(Boolean(covered), m.covered, `${label}: covered`);
    assert.equal(s.places() + held, Number(m.place), `${label}: places`);
    assert.equal(s.back().reduce((a, b) => a + b, 0), m.back, `${label}: went back`);
    assert.equal(s.ends('ann').length, m.ends, `${label}: messages that his cover has ended`);
    const notes = s.notes('ann').map(n => n.stage); assert.equal(new Set(notes).size, notes.length, `${label}: told twice`);
    if (m.covered) assert.ok(notes.includes('receipt'), `${label}: a receipt`);
    if (m.late) assert.equal(notes.length, 1, `${label}: told that he got no place`);
  }
}

test('every order of events around one plan agrees with the rule in words', async t => {
  // All orders of up to four steps, and every fourth of those with five.
  const paths = [...orders(4), ...orders(5).filter((path, i) => path.length === 5 && i % 4 === 0)], began = performance.now(), wrong = [];
  for (const path of paths) await t.test(path.join(' > '), t => walk(t, path)).catch(error => wrong.push(error.message));
  const seconds = (performance.now() - began) / 1000; t.diagnostic(`${paths.length} orders of one person's events in ${seconds.toFixed(1)} s`);
  assert.ok(paths.length > 150);
});

test('two people and the last place: every order', async t => {
  const steps = ['wait', 'pat opens', 'ann pays', 'pat pays', 'ann presses the button'], paths = [], began = performance.now();
  const go = (path, rest) => { if (!rest.length) paths.push(path); for (const step of rest) go([...path, step], rest.filter(r => r !== step)); }; go([], steps);
  const good = paths.filter(p => p.indexOf('pat opens') < p.indexOf('pat pays') && p.indexOf('ann pays') < p.indexOf('ann presses the button'));
  for (const path of good) await t.test(path.join(' > '), async t => {
    const s = await planWorld(t, START, {sale: {...SOON, seats: 1}}), urls = {}, paid = new Set(); for (const who of ['ann', 'pat']) s.person(who);
    const trips = {ann: await s.trip('ann', TRIP), pat: await s.trip('pat', TRIP)}; urls.ann = (await s.pay('ann', trips.ann)).url; let pressed = false;
    for (const step of path) {
      if (step === 'wait') await s.tick(s.now + 31 * MINUTE);
      if (step === 'pat opens') urls.pat = (await s.pay('pat', trips.pat)).url;
      for (const who of ['ann', 'pat']) if (step === who + ' pays' && urls[who]) { paid.add(who); await s.hook(s.bank.finishPage(urls[who])); }
      if (step === 'ann presses the button') { await s.refund('ann'); pressed = true; }
      await s.deliver();
      const label = path.slice(0, path.indexOf(step) + 1).join(' > '), covered = []; for (const who of ['ann', 'pat']) if ((await coverageOf(s.env, who, s.now)).covered) covered.push(who);
      assert.ok(covered.length <= 1, `${label}: two for one place`); assert.equal(s.places(), covered.length, `${label}: a place for whoever is covered`);
      assert.equal(s.back().length, [...paid].filter(who => !covered.includes(who)).length, `${label}: whoever paid and isn't covered has his money back`);
      assert.ok(s.back().every(amount => amount === PRICE)); if (pressed) assert.ok(!covered.includes('ann'));
    }
  });
  t.diagnostic(`${good.length} orders of two people's events in ${((performance.now() - began) / 1000).toFixed(1)} s`); assert.ok(good.length >= 30);
});

// ---- the annual plan, year by year -------------------------------------------------------------------------------------------
//   The year ends on its last day, or 30 days later for a message we missed, and with it the reminder and the charge are 30 days later.
//   While the renewal goes on he is reminded once, 30 days before the charge, and charged once, three days before the last day. Declined, he is told, and once more the next day.
//   If a message we missed moves the last day between the two, the second try moves too, and he is reminded of its new day.
//   A charge that went through brings a year that begins where the old one ends. One that is found after he cancelled, or after a bank took money back, or after it was given up, goes back whole.
//   While nobody knows, the old year goes on for three days at most.
//   It doesn't go on after a cancel, a refund, a chargeback, two declines or no answer. The button gives back the new year, for 30 days, and the first one no more.
//   A bank takes the cover of the year it was paid for, and of no other. The place is his until the last year that he has is over.
const DAY = 24 * HOUR, SUMMER = '-07:00', YEAR = 8850, BOUGHT = at('2027-04-05', 10, 0, SUMMER), FIRST = at('2028-04-06', 0, 0, SUMMER), SECOND = at('2029-04-06', 0, 0, SUMMER), CHARGE = at('2028-04-02', 9, 0, SUMMER);
const MOMENTS = [['reminder', at('2028-03-03', 9)], ['charge', CHARGE], ['look', CHARGE + HOUR], ['next day', CHARGE + DAY], ['last day over', FIRST], ['three days later', FIRST + 3 * DAY], ['Stripe is back', FIRST + 3 * DAY + HOUR]];
const DAYS = {[FIRST]: at('2028-05-06', 0, 0, SUMMER), [SECOND]: at('2029-05-06', 0, 0, SUMMER)};
/** What Stripe does with the first try and the second. */
const CHARGES = {taken: [], 'declined, then taken': ['declined'], 'declined twice': ['declined', 'declined'], 'no answer, found by the look': ['taken, no answer'], 'no answer for days': ['taken, no answer']};
const yearly = () => ({goes: true, end: FIRST, next: null, back: 0, charged: 0, said: new Set(['receipt']), later: [], bank: false, covered: true, ends: 0});
function yearRule(m, what, kind, now) {
  const over = reason => { if (m.goes) { m.goes = false; if (reason) m.said.add(reason); } }, paid = () => { m.next = {is: 'paid', end: SECOND, begins: m.end}; if (m.end !== FIRST) m.next.end = DAYS[SECOND]; m.said.add('renewed'); };
  const found = () => { if (m.goes) paid(); else { m.next = {is: 'refused'}; m.back += YEAR; m.said.add('refused'); } };
  if (what === 'reminder' && m.goes && m.end === FIRST) m.said.add('reminder');
  // The end is 30 days later by now, so the day of the old charge is the day of the new reminder, one of its own.
  if (what === 'charge' && m.goes && m.end !== FIRST) m.later = ['reminder'];
  if (what === 'charge' && m.goes && m.end === FIRST) { m.charged++; if (kind === 'taken') paid(); else m.next = {is: kind.startsWith('declined') ? 'declined' : 'open'}; if (m.next.is === 'declined') m.said.add('declined:again'); }
  if (what === 'look' && m.next?.is === 'open' && kind === 'no answer, found by the look') found();
  if (what === 'next day' && m.next?.is === 'declined' && m.goes && m.end === FIRST) { m.charged++; if (kind === 'declined, then taken') paid(); else over('renewal:again'); }
  if (what === 'three days later' && m.next?.is === 'open' && now >= m.end) { m.next.is = 'given up'; over('renewal:again'); }
  if (what === 'Stripe is back' && (m.next?.is === 'given up' || m.next?.is === 'open')) found();
  if (what === 'cancel') over('renewal');
  if (what === 'button' && m.next?.is === 'paid') { m.said.add(now < m.next.begins ? 'renewal refunded' : 'refund'); m.next.is = 'refunded'; m.back += YEAR; over(null); }
  if (what === 'bank' && now < FIRST + 100 * DAY) { m.bank = true; over('renewal'); }
  if (what === 'missed') { if (m.next?.is === 'declined' && m.goes) m.later = ['reminder']; if (m.next?.is === 'paid') m.next.end = DAYS[m.next.end]; else if (now < m.end || m.next?.is === 'open') m.end = DAYS[m.end]; }
  const first = !m.bank && (now < m.end || m.next?.is === 'open'), second = m.next?.is === 'paid' && now >= m.next.begins, was = m.covered;
  m.covered = first || second; m.last = m.next?.is === 'paid' && (second || first) ? m.next.end : first && now < m.end ? m.end : null; if (was && !m.covered) m.ends++;
  // The day more after the last one, as above.
  m.place = now < m.end + DAY || m.next?.is === 'open' || m.next?.is === 'paid';
}
async function walkYears(t, kind, events) {
  const s = await planWorld(t, BOUGHT, {sale: {...SALE, plans: [ANNUAL]}}), m = yearly(), label = []; s.renewals(); s.person('ann'); s.address('ann'); await s.buys('ann'); const first = s.order('ann').id;
  s.set(at('2028-02-20', 10)); assert.equal((await s.save('ann', '2028-04-20')).status, 201);
  const check = async () => { await s.deliver(); const {covered} = await coverageOf(s.env, 'ann', s.now), at = label.join(' > '), stages = s.sql.prepare("SELECT key FROM plan_message WHERE account='ann'").all().map(r => r.key.split(':').slice(1).join(':').replace(/^reminder:.*/, 'reminder')).filter(x => x !== 'notice');
    assert.equal(Boolean(covered), m.covered, `${at}: covered`); if (m.last) assert.equal(covered.until, m.last, `${at}: until`); if (covered) assert.equal(covered.renews, m.goes, `${at}: goes on`);
    assert.equal(s.places(), Number(m.place), `${at}: places`); assert.equal(s.back().reduce((a, b) => a + b, 0), m.back, `${at}: went back`); assert.equal(s.bank.all('payment_intent').filter(p => p.off_session).length, m.charged, `${at}: tries`);
    assert.deepEqual(stages.sort(), [...m.said, ...m.later].sort(), `${at}: told`); assert.equal(s.ends('ann').length, m.ends, `${at}: messages that his cover has ended`); };
  const order = [undefined, ...MOMENTS];
  for (const [i, moment] of order.entries()) {
    if (moment) {
      const [what, now] = moment; if (what === 'charge') s.bank.next(...CHARGES[kind]);
      if (what === 'Stripe is back') s.bank.down(false); await s.tick(now); if (what === 'charge' && kind === 'no answer for days') s.bank.down(true);
      label.push(what); yearRule(m, what, kind, now); await check();
    }
    for (const [where, event] of events) if (where === i) {
      s.set(s.now + 5 * MINUTE);
      if (event === 'cancel') await Promise.all([1, 2].map(() => s.call('ann', 'POST', '/plan/cancel', new URLSearchParams({}))));
      if (event === 'button') await Promise.all([first, s.sql.prepare('SELECT id FROM plan_order WHERE prior=?').get(first)?.id ?? 'none', first].map(id => s.call('ann', 'POST', '/plan/refund', new URLSearchParams({order: id}))));
      if (event === 'bank') { const payment = s.sql.prepare("SELECT payment_id AS id FROM billing_item WHERE kind='pay'").get().id; await s.hook(s.bank.dispute(s.bank.get(payment), 'needs_response')); }
      if (event === 'missed') { s.sql.prepare("INSERT INTO trip_remedy(id,owner,trip_id,remedy,created_at) VALUES('m','ann','x','renewal 30 days later',?)").run(new Date(s.now).toISOString()); const {settlePlans} = await import('../server/plans.ts'); await settlePlans(s.env, s.now); }
      label.push(event); yearRule(m, event, kind, s.now); await check();
    }
  }
}
test('the annual plan: every charge, with every event at every moment, agrees with the rule in words', async t => {
  const began = performance.now(), EVENTS = ['cancel', 'button', 'bank', 'missed'], cases = [];
  for (const kind of Object.keys(CHARGES)) { cases.push([kind, []]); for (const event of EVENTS) for (let i = 0; i < MOMENTS.length; i++) {
    // With Stripe out of reach its button and the bank's event have nothing to go by, and once his year is over nobody misses a message.
    // Before the charge it makes no difference what Stripe would do with it.
    if (kind !== 'taken' && i < 2) continue; if (kind === 'no answer for days' && ['button', 'bank'].includes(event)) continue; if (i > 4 && event === 'missed') continue;
    cases.push([kind, [[i, event]]]); } }
  // Two events, one behind the other.
  for (const [a, b] of [['cancel', 'button'], ['cancel', 'missed'], ['button', 'missed'], ['missed', 'cancel'], ['button', 'cancel'], ['bank', 'button']]) for (const [i, j] of [[0, 2], [1, 3], [2, 2], [2, 4], [3, 5]]) if (!(b === 'missed' && j > 4)) cases.push(['taken', [[i, a], [j, b]]]);
  for (const [kind, events] of cases) await t.test(`${kind}: ${events.map(([i, e]) => `${e} after ${i ? MOMENTS[i - 1][0] : 'nothing'}`).join(', ') || 'nothing else'}`, t => walkYears(t, kind, events));
  t.diagnostic(`${cases.length} orders of a year and the next in ${((performance.now() - began) / 1000).toFixed(1)} s`); assert.ok(cases.length > 100);
});
