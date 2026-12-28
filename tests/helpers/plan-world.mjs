// The paid plans on the real Worker app (K-12): the clock, forecast, queue and push service of trip-clock.mjs, and the billing module's own small Stripe on this computer.
// Made-up people, made-up prices, made-up places. Nothing leaves the machine and no key exists: the fake makes one up for each run.
import assert from 'node:assert/strict';
import {withSessions} from '../fixtures/test-sessions.mjs';
const real = globalThis.fetch;
const {clock, HOUR, MINUTE, TICK} = await import('./trip-clock.mjs');
const {fakeStripe} = await import('./fake-stripe.ts');
const {app} = await import('../../server/app.ts');
const {plugs} = await import('../../server/trip-plugs.ts');
const {billingOf, stripe} = await import('../../server/plans.ts');
const {afterRestore} = await import('../../server/billing/billing.ts');
const {useBucket} = await import('../../server/feeds.ts');
const {UNDECIDED} = await import('../../server/sale.ts');

export {HOUR, MINUTE, TICK};
export const at = (date, hour, minute = 0, zone = '-08:00') => Date.parse(`${date}T00:00:00${zone}`) + hour * HOUR + minute * MINUTE;
export const FROM = '2027-02-01T00:00-08:00';
export const FOUNDING = {plan: 'founding', price: 77, ends: '2028-05-31', from: '2027-02-20', until: '2027-04-30'}, ANNUAL = {plan: 'annual', price: 88.5, ends: 'P12M', from: '2027-02-20', until: null}, PASS = {plan: 'pass', price: 11.05, ends: 'P90D', from: '2027-02-20', until: null};
export const SALE = {opens: '2027-02-20T09:00-08:00', seats: 3, tell_at: 2, full_refund_until: '2027-05-15', plans: [FOUNDING, ANNUAL, PASS]};
export const OWN = {region: 'morro-bay', travel_mode: 'boat', point: 'central', species: 'reef', start_hour: 6, end_hour: 13, launch_point: 'morro-bay-public-launch', boat_length_ft: 18, morning_hour: 4, wind_limit: 12, gust_limit: 18, sea_limit: 6, chop_limit: null};
export const saved = r => { assert.equal(r.status, 201, r.text); return r.json.id; };

/** `mornings`: every morning's check is green and Graham has tapped, so that alone never stops a sale. `undecided`: the sources nobody has decided on stay as they are, so nothing is on sale. Every other test sells as if that were done. */
export async function planWorld(t, start, {sale = SALE, limits = FROM, keys = true, undecided = false, mornings = true} = {}) {
  const s = clock(t, start), before = {...plugs}, bank = await fakeStripe(start), worker = withSessions({fetch: (request, env) => app.fetch(request, env)}), inner = globalThis.fetch;
  // Every call to Stripe, reads too.
  s.asked = []; /** Customers whose reads Stripe never answers. */ s.deafTo = new Set();
  t.mock.method(globalThis, 'fetch', (input, init) => { const url = String(input.url ?? input); if (!url.startsWith(bank.api)) return inner(input, init); s.asked.push(`${init?.method ?? 'GET'} ${url.slice(bank.api.length)}`); if ([...s.deafTo].some(id => url.includes('customer=' + id))) return Promise.reject(Error('no answer')); return real(input, init); });
  if (!undecided) { const open = {...UNDECIDED}; for (const id of Object.keys(open)) delete UNDECIDED[id]; t.after(() => { for (const [id, why] of Object.entries(open)) UNDECIDED[id] = why; }); }
  stripe.api = bank.api;
  t.after(() => { Object.assign(plugs, before); delete stripe.api; bank.close(); });
  useBucket(s.env);
  Object.assign(s.env, {IDENTITY_PROVIDER: 'skippercast'}, keys ? {STRIPE_SECRET_KEY: bank.key, STRIPE_WEBHOOK_SECRET: bank.secret} : {}, limits === null ? {} : {TRIP_LIMITS_FROM: limits}, sale === null ? {} : {TRIP_OFFER: typeof sale === 'string' ? sale : JSON.stringify(sale)});
  s.told = []; s.mail = [];
  Object.assign(plugs, {waitMs: 20, tellGraham: async (env, what) => { s.told.push(what.words); }});
  s.sender = {async send(env, message) { s.mail.push({at: s.now, ...message}); return {status: 'accepted', id: 'made-up-' + s.mail.length}; }};
  const day = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}), green = now => { if (!mornings) return; const time = new Date(now).toISOString();
    s.sql.prepare("INSERT INTO truth_checks(day,finished_at,answered,total,green,opened_at,opened_by) VALUES(?,?,100,100,1,?,'made-up') ON CONFLICT(day) DO NOTHING").run(day.format(now), time, time); };
  const set = s.set; s.set = now => { set(now); bank.at(now); green(now); };
  const tick = s.tick; s.tick = (now = s.now) => { bank.at(now); green(now); return tick(now); };
  green(start);
  s.bank = bank;
  s.person = (owner, created = '2027-02-15T12:00:00.000Z') => { s.sql.prepare('INSERT INTO users(id,created_at) VALUES(?,?)').run(owner, created); return owner; };
  s.call = async (owner, method, path, body, headers = {}) => {
    // The clock jumps over months: whose session has run out signs in again.
    s.sql.exec('DELETE FROM request_limits'); s.sql.prepare('DELETE FROM sessions WHERE expires_at<=?').run(Math.floor(s.now / 1000));
    const form = body instanceof URLSearchParams;
    const r = await worker.fetch(new Request('https://skippercast.com' + path, {method, redirect: 'manual', headers: {...owner ? {'x-test-owner': owner} : {}, Origin: 'https://skippercast.com', 'Sec-Fetch-Site': 'same-origin', ...body ? {'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json'} : {}, ...headers}, ...body ? {body: form ? String(body) : JSON.stringify(body)} : {}}), s.env);
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* a page */ }
    return {status: r.status, text, json, to: r.headers.get('Location'), headers: r.headers};
  };
  s.save = (owner, date, extra = {}, kind = OWN) => s.call(owner, 'POST', '/api/trips', {...kind, date, carries: 'first', ...extra});
  s.list = async owner => (await s.call(owner, 'GET', '/api/trips')).json;
  s.cover = async (owner, id) => (await s.list(owner)).trips.find(trip => trip.id === id)?.cover;
  /** A trip of his that the offer is for. */
  s.trip = async (owner, date) => { const known = s.sql.prepare('SELECT id FROM trips WHERE owner=? AND enabled=1').get(owner); return known?.id ?? saved(await s.save(owner, date)); };
  s.join = (owner, trip, plan = 'founding', lang = 'en') => s.call(owner, 'GET', `/plan/join?plan=${plan}&trip=${trip}&lang=${lang}`);
  s.pay = async (owner, trip, plan = 'founding', more = {}) => {
    const page = await s.join(owner, trip, plan), seen = /name="seen" value="([0-9a-f]+)"/.exec(page.text)?.[1];
    const r = seen ? await s.call(owner, 'POST', '/plan/pay?lang=en', new URLSearchParams({trip, plan, seen, agree: 'yes', new: 'yes', ...more})) : page;
    return {...r, url: /href="(https:\/\/checkout\.stripe\.test\/[^"]+)"/.exec(r.text)?.[1] ?? null};
  };
  s.hook = async (event, how) => { const {headers, body} = await (async r => ({headers: r.headers, body: await r.text()}))(bank.call(event, how)); return s.call(null, 'POST', '/api/stripe/webhook', null, {}).then(async () => { const r = await app.fetch(new Request('https://skippercast.com/api/stripe/webhook', {method: 'POST', headers, body}), s.env); return {status: r.status, text: await r.text()}; }); };
  /** Buys and pays, and Stripe says so. */
  s.member = async (owner, date, plan = 'founding') => { const trip = await s.trip(owner, date); if (plan === 'pass') s.sql.prepare("INSERT OR IGNORE INTO offer_answer(owner,trip_id,at) VALUES(?,?,'x')").run(owner, trip); const {url, text} = await s.pay(owner, trip, plan); assert.ok(url, text); const r = await s.hook(bank.finishPage(url)); assert.equal(r.status, 200, r.text); return {trip, order: s.order(owner)}; };
  // ---- the annual plan ----
  /** The renewal box can be offered: a sender that is on, and a log outside the database that takes what stops a renewal. */
  s.log = []; s.takesNotes = async (env, what) => { s.log.push(what); return true; };
  s.renewals = () => { plugs.email = s.sender; plugs.noteStop = s.takesNotes; };
  s.address = owner => s.sql.prepare('INSERT INTO account_email(user_id,email,verified_at) VALUES(?,?,?)').run(owner, owner + '@example.com', new Date(s.now).toISOString());
  /** Buys the annual plan and pays, with the box ticked or not. */
  s.buys = async (owner, {renew = true} = {}) => { const trip = await s.trip(owner, new Date(s.now + 3 * 24 * HOUR).toISOString().slice(0, 10)), {url, text} = await s.pay(owner, trip, 'annual', renew ? {renew: 'yes'} : {}); assert.ok(url, text); assert.equal(s.order(owner).renews, Number(renew)); const r = await s.hook(bank.finishPage(url)); assert.equal(r.status, 200, r.text); return trip; };
  /** From here on the database answers so many calls and then none. The function it returns puts it back and says whether it stopped anything. */
  s.stopAfter = calls => { const {prepare, batch} = s.env.DB; let used = 0; const going = () => { if (used++ >= calls) throw Error('stopped'); };
    s.env.DB.prepare = query => { const q = prepare(query); for (const how of ['first', 'all', 'run']) { const real = q[how]; q[how] = async function (...a) { going(); return real.apply(this, a); }; } return q; }; s.env.DB.batch = async list => { going(); return batch(list); };
    return () => { Object.assign(s.env.DB, {prepare, batch}); return used > calls; }; };
  /** The run that makes this statement next is held up right behind it until `what` is done. It goes on with what it knew before. */
  s.heldAfter = (pattern, what) => { const {prepare, batch} = s.env.DB; let armed = true; const then = async query => { if (armed && pattern.test(query)) { armed = false; await what(); } };
    s.env.DB.prepare = query => { const q = prepare(query); for (const how of ['first', 'all', 'run']) { const real = q[how]; q[how] = async function (...a) { const out = await real.apply(this, a); await then(query); return out; }; } return q; };
    s.env.DB.batch = async list => { const out = await batch(list); for (const q of list) await then(q.query); return out; };
    return () => { Object.assign(s.env.DB, {prepare, batch}); return !armed; }; };
  /** The run that makes this statement next is held up right before it, with its values bound, until `what` is done. */
  s.heldBefore = (pattern, what) => { const {prepare} = s.env.DB; let armed = true;
    s.env.DB.prepare = query => { const q = prepare(query), {run} = q; if (pattern.test(query)) q.run = async function (...a) { if (armed) { armed = false; await what(); } return run.apply(this, a); }; return q; };
    return () => { s.env.DB.prepare = prepare; return !armed; }; };
  /** A copy of the whole database as it is now. The function puts it back, as a restore does: everything since is gone, and Stripe keeps what it has. */
  s.copy = () => { const tables = s.sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name), rows = tables.map(name => s.sql.prepare(`SELECT * FROM ${name}`).all()), since = s.now;
    return () => { s.sql.exec('PRAGMA foreign_keys=OFF'); tables.forEach((name, i) => { s.sql.exec(`DELETE FROM ${name}`); for (const row of rows[i]) s.sql.prepare(`INSERT INTO ${name}(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`).run(...Object.values(row)); }); s.sql.exec('PRAGMA foreign_keys=ON'); return since; }; };
  /** The module's own step after a restore, called each minute until it is done. `first`: what is done while everything still stands still. */
  s.restored = async (since, first = async () => {}) => { const call = () => afterRestore(billingOf(s.env), since, s.now); assert.equal(await call(), null); await first(); for (let i = 0; i < 9; i++) { s.set(s.now + MINUTE); const strays = await call(); if (strays) return strays; } assert.fail('the restore never ended'); };
  s.order = owner => { const row = s.sql.prepare('SELECT * FROM plan_order WHERE account=? ORDER BY created_at DESC,rowid DESC').get(owner); return row && {...row}; };
  s.refund = owner => s.call(owner, 'POST', '/plan/refund', new URLSearchParams({order: s.order(owner)?.id ?? ''}));
  s.places = () => s.sql.prepare("SELECT COUNT(*) AS n FROM billing_item WHERE kind='pay' AND state='paid' AND given_back=0").get().n;
  s.back = () => bank.all('refund').map(r => r.amount);
  s.payment = owner => bank.get(s.sql.prepare("SELECT payment_id FROM billing_item WHERE order_id=? AND payment_id IS NOT NULL").get(s.order(owner).id).payment_id);
  s.notes = owner => s.sql.prepare('SELECT key,words FROM plan_message WHERE account=? ORDER BY at,rowid').all(owner).map(r => ({stage: r.key.split(':').at(-1), words: r.words}));
  s.ends = owner => s.sql.prepare("SELECT m.trip_id,m.kind,m.at,m.push,m.email,m.text FROM trip_message m WHERE m.owner=? AND m.kind='ended' ORDER BY m.at,m.rowid").all(owner).map(r => ({...r}));
  s.kinds = (owner, id) => s.sql.prepare('SELECT kind FROM trip_message WHERE owner=? AND trip_id=? ORDER BY at,rowid').all(owner, id).map(r => r.kind);
  return s;
}
