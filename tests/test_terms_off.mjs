// The paid watch as it is live before the final terms are in: nobody is asked to accept the stand-in text, and nothing that rests on the terms is there.
// The other tests set TERMS_STAND_IN and see the site as it will be then.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {at, MINUTE, planWorld, saved} from './helpers/plan-world.mjs';
import {TRIP_TERMS} from '../web/trip-page-terms.ts';
import {tripVars} from '../scripts/wrangler_config.mjs';

const {termsOn} = await import('../server/terms.ts');
const START = at('2027-03-01', 10), DAY = '2027-03-04', NONE = {sale: null, keys: false, limits: null};
/** The tests' sign-in ticks for everybody, before each request. Here nobody has. */
function noTick(s) { const {prepare} = s.env.DB; s.env.DB.prepare = query => prepare(/^INSERT OR IGNORE INTO terms_acceptance/.test(query) ? 'SELECT ?,?,?,?,?,?' : query); }
/** As the live site: no limits, no key, no offer, no tick. */
async function live(t, more = {}) {
  const s = await planWorld(t, START, {...NONE, ...more}); s.env.TERMS_STAND_IN = ''; s.wind = () => 5; s.person('ann'); s.phone('ann');
  noTick(s); return s;
}
const count = (s, from) => s.sql.prepare('SELECT COUNT(*) AS n FROM ' + from).get().n;

test('the stand-in counts only where TERMS_STAND_IN says so, and a deploy refuses that, and the limits with it', () => {
  assert.equal(TRIP_TERMS.standIn, true, 'the final text is in: this file, and the deploy check with it, can go');
  assert.equal(termsOn({}), false); assert.equal(termsOn({TERMS_STAND_IN: 'false'}), false); assert.equal(termsOn({TERMS_STAND_IN: 'true'}), true);
  assert.throws(() => tripVars({TERMS_STAND_IN: 'true'}), /no lawyer has cleared/); assert.throws(() => tripVars({TRIP_LIMITS_FROM: '2027-02-01T00:00-08:00'}), /final terms/); assert.deepEqual(tripVars({}), {});
});
test('a trip is saved, changed, checked and shown with its result, by the app and by phone, and nobody is asked for anything', async t => {
  const s = await live(t), r = await s.save('ann', DAY), id = saved(r); assert.equal(r.json.cover, undefined);
  for (let now = START; now <= at('2027-03-03', 18, 30); now += 15 * MINUTE) await s.tick(now);
  const {json, text} = await s.call('ann', 'GET', '/api/trips'); assert.equal(json.terms_needed, undefined); assert.equal(json.records_stay, undefined); assert.equal(JSON.parse(json.trips[0].last_assessment).status, 'within limits'); assert.doesNotMatch(text, /Tick the terms|STAND-IN|\/t\//);
  assert.ok(s.pushes.length > 0); for (const push of s.pushes) assert.doesNotMatch(JSON.stringify(push), /Tick the terms|\/t\//);
  assert.equal((await s.call('ann', 'PATCH', '/api/trips', {id, status: 'planned'})).status, 200);
  assert.equal(count(s, 'trips WHERE terms_version IS NOT NULL'), 0); assert.equal(count(s, 'terms_acceptance'), 0);
});
test('the app names records that stay only where the server says that they do', () => {
  const app = readFileSync(new URL('../web/app/TripAlerts.tsx', import.meta.url), 'utf8');
  assert.match(app, /setRecordsStay\(answer\.records_stay === true\)/); assert.match(app, /\{stays \? <p class="small">\{EMAIL_COPY\[lang\]\.panel\.kept\}<\/p> : null\}/); assert.equal(app.split('panel.kept').length, 2, 'in one place');
});
test('no page of a trip, and no address where the terms could be accepted', async t => {
  const s = await live(t), id = saved(await s.save('ann', DAY)); const page = s.sql.prepare('SELECT page_id FROM trips WHERE id=?').get(id).page_id ?? '00000000-0000-4000-8000-000000000000';
  for (const [method, path, body] of [['GET', `/t/${page}`], ['GET', `/t/${page}/cancel`], ['POST', `/t/${page}/terms`, new URLSearchParams({terms: TRIP_TERMS.version})], ['POST', `/t/${page}/cancel`, new URLSearchParams({})]]) {
    const r = await s.call('ann', method, path, body); assert.equal(r.status, 404, `${method} ${path}`); assert.doesNotMatch(r.text, /STAND-IN|Morro Bay/);
  }
  assert.equal((await s.call('ann', 'GET', '/api/terms')).status, 404); assert.equal((await s.call('ann', 'POST', '/api/terms', {version: TRIP_TERMS.version, lang: 'en'})).status, 404); assert.equal(s.sql.prepare('SELECT enabled FROM trips WHERE id=?').get(id).enabled, 1, 'and nothing was cancelled');
});
test('a checked trip is deleted without a question and leaves no record, and so does the whole account', async t => {
  const s = await live(t), one = saved(await s.save('ann', DAY)), two = saved(await s.save('ann', '2027-03-03'));
  for (let now = START; now <= at('2027-03-02', 18, 30); now += 15 * MINUTE) await s.tick(now); assert.ok(count(s, 'trips WHERE last_assessment IS NOT NULL') > 0);
  assert.equal((await s.call('ann', 'DELETE', '/api/trips', {id: two})).status, 200); assert.equal(count(s, `trips WHERE id='${two}'`), 0); assert.equal(count(s, 'kept_records'), 0);
  const r = await s.call('ann', 'DELETE', '/api/privacy', {}); assert.ok(r.status < 300, r.text); assert.deepEqual([count(s, 'users'), count(s, `trips WHERE id='${one}'`), count(s, 'kept_records')], [0, 0, 0]);
});
test('a trip that nobody ticked for goes after 90 days, as before', async t => {
  const s = await live(t), id = saved(await s.save('ann', DAY)); for (let now = START; now <= at(DAY, 15); now += 60 * MINUTE) await s.tick(now);
  await s.tick(at('2027-05-30', 12)); assert.equal(count(s, `trips WHERE id='${id}'`), 1); await s.tick(at('2027-06-08', 12)); assert.equal(count(s, `trips WHERE id='${id}'`), 0); assert.equal(count(s, 'kept_records'), 0);
});
test('nothing can be bought without the tick, even with an offer, a key and the limits set', async t => {
  const s = await planWorld(t, START); s.env.TERMS_STAND_IN = ''; noTick(s); s.person('ann'); const trip = saved(await s.save('ann', DAY));
  const page = await s.join('ann', trip); assert.equal(page.status, 404); assert.doesNotMatch(page.text, /name="seen"/); assert.equal((await s.call('ann', 'POST', '/plan/pay?lang=en', new URLSearchParams({trip, plan: 'founding', seen: 'x', agree: 'yes', new: 'yes'}))).status, 404);
  assert.equal(s.asked.length, 0, 'Stripe is not asked'); assert.equal(count(s, 'plan_order'), 0);
});
test('no page about a plan while there are no plans, signed in or not', async t => {
  const s = await live(t);
  for (const who of ['ann', null]) for (const path of ['/plan', '/plan/back', '/plan/cancel', '/plan/done', '/plan/refund', '/plan/again', '/plan/cancel/' + '0'.repeat(64)]) {
    const r = await s.call(who, 'GET', path + '?lang=en'); assert.equal(r.status, 404, path); assert.doesNotMatch(r.text, /Your plan|Stripe|email|for free|<form/i, path);
  }
  const link = await s.call(null, 'POST', '/plan/cancel/link?lang=en', new URLSearchParams({email: 'ann@example.com'})); assert.equal(link.status, 404);
  s.env.STRIPE_SECRET_KEY = 'made-up'; assert.equal((await s.call('ann', 'GET', '/plan?lang=en')).status, 200, 'with the key the pages stay, also when nothing is on sale any more');
});
