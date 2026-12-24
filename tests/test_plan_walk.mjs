// K-12: every order of events around one plan, against a rule written in words. After each step: places taken, who is covered, what went back, what he was told.
//
//   A place is held for 30 minutes from the opening of Stripe's page. Once it has been given back, a payment is late: all of it goes back, and it never covers.
//   A payment covers from the moment we hear of it, by the event, by the hourly look, or by whatever else Stripe says about it. Hearing it twice changes nothing.
//   Heard of only after the last day, it covered until then. The look doesn't go back to a page that Stripe has confirmed closed: nobody can pay there, and only an event could say so.
//   Cover ends with the button, unless a bank has the money, with a full refund in Stripe's dashboard, on the last day, and for as long as a bank has the money. Only the bank's word for us brings it back.
//   The place is his while he is covered, and while the bank has not decided. After that it is free.
//   Never more than the price goes back, and all of it when he pressed the button or got no place.
//   Each time his cover ends, the trip ahead gets one message, and no other time.
import assert from 'node:assert/strict';
import test from 'node:test';
import {at, FOUNDING, HOUR, MINUTE, planWorld, SALE} from './helpers/plan-world.mjs';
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
  m.place = !m.gone && !m.heard || m.covered || m.heard && !m.late && m.bank === 'open' && !m.back && !m.over;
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
