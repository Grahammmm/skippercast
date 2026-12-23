// K-10, records kept four years and honest deletion: the real Worker app on a memory database. Made-up people; nothing leaves the process.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import test from 'node:test';
import {getTableColumns, getTableName, is} from 'drizzle-orm';
import {SQLiteTable} from 'drizzle-orm/sqlite-core';
import {clock, HOUR} from './helpers/trip-clock.mjs';

const {app} = await import('../server/app.ts');
const {prune, checkTrips, ownersWithDueTrips} = await import('../server/trips.ts');
const {tripPageLink} = await import('../server/trip-page.ts');
const records = await import('../server/records.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');
const schema = await import('../db/schema.ts');

const ORIGIN = 'https://skippercast.com', DAY = '2027-04-03', FRIDAY = Date.parse('2027-04-02T19:00:00Z'), DAYS = 24 * HOUR;
const BOAT = 'Made-Up Marlin', NOTE = 'my secret ledge', at = (day, time = '12:00') => Date.parse(`${day}T${time}:00Z`);
const sha = (text, how = 'hex') => createHash('sha256').update(text).digest(how);
const tripBody = (extra = {}) => ({region: 'morro-bay', point: 'central', species: 'reef', date: DAY, start_hour: 6, end_hour: 13, wind_limit: 12, gust_limit: 18, sea_limit: 6, travel_mode: 'boat',
  boat: {name: BOAT, sea: 1.2, wind: 1.1, chop_period: 5}, plan: {spots: [{id: 's1', name: 'Hole nine', lat: 35.3, lon: -120.9, notes: NOTE}], window: {depart: '06:30', return_by: '12:45', hours: [7]}}, ...extra});

function world(t, start = FRIDAY) {
  const s = clock(t, start);
  Object.assign(s.env, {IDENTITY_PROVIDER: 'skippercast', FLEET_ENABLED: 'true', ASSETS: {fetch: async () => new Response('', {status: 404})}});
  s.rows = (table, where = '1=1', ...args) => s.sql.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY rowid`).all(...args).map(r => ({...r}));
  s.count = (...tables) => tables.map(table => s.rows(table).length);
  s.dump = (except = []) => JSON.stringify(s.sql.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().filter(({name}) => !except.includes(name)).map(({name}) => [name, s.rows(`"${name}"`)]));
  s.kept = source => s.rows('kept_records', 'source=?', source).map(r => ({...r, body: JSON.parse(r.body)}));
  /** A signed-in made-up person with an address. `ticked`: the terms. */
  s.person = (id, {role = null, ticked = !role} = {}) => {
    const token = sha('token ' + id, 'base64url');
    s.sql.prepare('INSERT INTO users(id,created_at,display_name,role) VALUES(?,?,?,?)').run(id, new Date(s.now).toISOString(), 'Name of ' + id, role);
    s.sql.prepare('INSERT INTO sessions(id,user_id,created_at,expires_at) VALUES(?,?,?,?)').run(sha(token), id, new Date(s.now).toISOString(), 4e9);
    s.sql.prepare('INSERT INTO account_email(user_id,email,verified_at) VALUES(?,?,?)').run(id, id + '@example.com', new Date(s.now).toISOString());
    const call = async (method, path, body) => {
      const response = await app.fetch(new Request(ORIGIN + path, {method, headers: {Cookie: '__Host-sc_session=' + token, Origin: ORIGIN, 'CF-Connecting-IP': '198.51.100.7', ...(body ? {'Content-Type': 'application/json'} : {})}, body: body && JSON.stringify(body)}), s.env);
      const text = await response.text(); let data = null; try { data = JSON.parse(text); } catch { /* a page */ }
      // The budget of 30 changes a minute is not what is tested here.
      s.sql.exec('DELETE FROM request_limits');
      return {status: response.status, text, data};
    };
    const p = {id, call, tick: () => call('POST', '/api/terms', {version: TRIP_TERMS.version, lang: 'en'}),
      save: async extra => { const r = await call('POST', '/api/trips', tripBody(extra)); assert.equal(r.status, 201, r.text); return r.data.id; },
      remove: async trip => assert.equal((await call('DELETE', '/api/trips', {id: trip})).status, 200), close: async () => assert.equal((await call('DELETE', '/api/privacy')).status, 200)};
    if (ticked) s.sql.prepare('INSERT INTO terms_acceptance(id,account,version,words,language,accepted_at) VALUES(?,?,?,?,?,?)').run(crypto.randomUUID(), id, TRIP_TERMS.version, 'box', 'en', new Date(s.now).toISOString());
    return p;
  };
  /** A person with a phone and one trip that was saved in the app and checked. */
  s.watched = async (id, extra, person) => { const p = s.person(id, person); if (!s.rows('subscriptions', 'owner=?', id).length) s.phone(id); p.trip = await p.save(extra); await s.tick(s.now + 15 * 60000); assert.ok(s.rows('alert_events', 'trip_id=?', p.trip).length); return p; };
  /** A trip from before the terms were stored with trips, checked, with one message and one receipt. */
  s.old = (id, date = DAY) => { const trip = 'old-' + id, on = new Date(at(date) - DAYS).toISOString();
    s.sql.prepare("INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,created_at,last_assessment) VALUES(?,?,'morro-bay','central','reef',?,6,13,12,18,6,?,'{}')").run(trip, id, date, on);
    s.sql.prepare("INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at,status) VALUES(?,?,?,'initial','told',?,'delivered')").run('e-' + trip, trip, id, on);
    s.sql.prepare("INSERT INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at,http_status) VALUES(?,?,'sub','accepted',?,201)").run('r-' + trip, 'e-' + trip, on);
    return trip; };
  return s;
}
const LIVE = ['trips', 'alert_events', 'delivery_receipts'];
const hold = async (admin, what, status = 201) => { const r = await admin.call('POST', '/api/admin/holds', {reason: 'made-up incident', ...what}); assert.equal(r.status, status, r.text); return r.data.hold; };
const lift = async (admin, h) => assert.equal((await admin.call('POST', `/api/admin/holds/${h.id}/lift`, {reason: 'closed'})).status, 200);

test('Running the cleanup with the clock 91 days ahead leaves every alert record of a trip saved under the terms; four years after the trip it goes', async t => {
  const s = world(t), p = await s.watched('pat');
  await p.call('POST', '/api/catch-log', {started_at: '2027-04-03T15:00:00Z', outcome: 'blank', trip_id: p.trip});
  assert.equal(s.rows('trips')[0].terms_version, TRIP_TERMS.version);
  const facts = () => s.rows('trips').map(({boat_name: _boat, plan: _plan, ...row}) => row), before = [facts(), s.rows('delivery_receipts'), s.rows('alert_events').map(e => ({...e, message: e.message.replace(BOAT, 'saved boat')}))];
  assert.ok(s.rows('alert_events')[0].message.includes(`Boat: ${BOAT} · `)); assert.ok(before[1].length);
  await prune(s.env, at(DAY) + 90 * DAYS); assert.ok(s.dump().includes(NOTE), 'until the 90 days are over nothing changes');
  for (const now of [at(DAY) + 91 * DAYS, at('2031-04-02'), at('2031-04-03', '23:59')]) {
    await prune(s.env, now);
    assert.deepEqual([facts(), s.rows('delivery_receipts'), s.rows('alert_events')], before, new Date(now).toISOString());
    // What is no record goes after 90 days, as it did.
    for (const secret of [BOAT, NOTE, 'Hole nine']) assert.ok(!s.dump().includes(secret), secret);
    assert.deepEqual(JSON.parse(s.rows('trips')[0].plan).window, {depart: '06:30', return_by: '12:45', hours: [7]});
  }
  assert.equal(s.rows('catch_log')[0].trip_id, p.trip);
  await prune(s.env, at('2031-04-04'));
  assert.deepEqual(s.count(...LIVE, 'kept_records'), [0, 0, 0, 0]);
  assert.deepEqual(s.rows('catch_log').map(r => r.trip_id), [null], 'his log stays, without the trip');
});

test('Deleting an account removes the profile, address, spots, logs and devices at once, and keeps the alert records and terms ticks under a random id that leads nowhere', async t => {
  const s = world(t), p = await s.watched('pat'), old = s.old('pat', '2027-03-20'), stay = await s.watched('stay', {date: DAY});
  const early = await p.save({date: '2027-04-20'}), gone = await p.save({date: DAY, start_hour: 7}); await s.tick(FRIDAY + HOUR); await p.remove(gone);
  await p.call('POST', '/api/spots', {lat: 35.31, lon: -120.91, name: 'Spot nine'}); await p.call('POST', '/api/comfort', {region: 'morro-bay', rating: 5, phase: 'fishing'});
  await p.call('POST', '/api/catch-log', {started_at: '2027-04-02T15:00:00Z', outcome: 'blank', trip_id: p.trip, note: 'log note'});
  await p.call('POST', '/api/email-link', {email: 'pat@example.com'});
  s.sql.prepare("INSERT INTO email_links(id,email,user_id,expires_at) VALUES('l','pat@example.com','pat',4000000000)").run();
  s.sql.prepare("INSERT INTO passkeys(id,user_id,public_key,created_at) VALUES('pk','pat','k','2027-01-01')").run(); s.sql.prepare("INSERT INTO auth_challenges(id,challenge,kind,user_id,expires_at) VALUES('c','c','add','pat',4000000000)").run();
  await tripPageLink(s.env, p.trip); const page = s.rows('trips', 'id=?', p.trip)[0].page_id, events = s.rows('alert_events', "owner='pat' AND trip_id=?", p.trip), push = s.rows('subscriptions', "owner='pat'")[0], receipts = s.rows('delivery_receipts', 'event_id=?', events[0].id);
  const others = () => JSON.stringify(LIVE.slice(0, 2).map(x => s.rows(x, "owner='stay'"))), theirs = others();
  assert.ok(receipts.length); s.logs.length = 0;
  await p.close();

  const left = s.dump(), secrets = ['"pat"', 'pat@example.com', 'Name of pat', BOAT.toUpperCase(), push.id, push.endpoint, page, old, early, 'Spot nine', 'log note', ...receipts.map(r => r.id)];
  for (const secret of secrets) assert.ok(!left.includes(secret) && !s.logs.join().includes(secret), secret);
  const mine = s.rows('kept_records'); for (const row of mine) for (const secret of [BOAT, NOTE, 'Hole nine']) assert.ok(!row.body.includes(secret), secret);
  for (const [table, column] of Object.entries(records.GOES_WITH_ACCOUNT)) assert.deepEqual(s.rows(table, `${column}='pat'`), [], table);
  assert.equal(others(), theirs, 'nobody else is touched');
  const ids = new Set([...mine.map(r => r.account), ...s.rows('terms_acceptance', "account<>'stay'").map(r => r.account)]);
  assert.equal(ids.size, 1, 'one id in every table'); assert.match([...ids][0], /^closed-[0-9a-f-]{36}$/);
  // The checked trips stay, the deleted one too; the one from before the terms and the one nobody checked are gone.
  const trips = s.kept('trips'); assert.deepEqual(trips.map(r => r.trip_id).sort(), [p.trip, gone].sort());
  const {trip, checks} = trips.find(r => r.trip_id === p.trip).body;
  assert.deepEqual(trip, {region: 'morro-bay', point: 'central', date: DAY, start_hour: 6, end_hour: 13, depart: '06:30', return_by: '12:45', wind_limit: 12, gust_limit: 18, sea_limit: 6, boat_sea: 1.2, boat_wind: 1.1, boat_chop_period: 5, boat_length_ft: null, travel_mode: 'boat'});
  assert.ok(JSON.parse(checks.last_assessment).status); assert.equal(checks.terms_version, TRIP_TERMS.version);
  const told = s.kept('alert_events').filter(r => r.trip_id === p.trip);
  assert.deepEqual(told.map(r => r.body), events.map(({id, kind, message, created_at, status, delivered_at}) => ({id, kind, message: message.replace(BOAT, 'saved boat'), created_at, status, delivered_at})));
  assert.deepEqual(s.kept('delivery_receipts').filter(r => r.trip_id === p.trip).map(r => r.body), receipts.map(r => ({event_id: r.event_id, status: r.status, attempt_at: r.attempt_at, http_status: r.http_status})));
  // Four years after the trip, and not before.
  await prune(s.env, at(DAY) + 91 * DAYS); assert.equal(s.rows('kept_records', 'account<>?', 'stay').length, mine.length);
  await prune(s.env, at('2031-04-03', '23:00')); assert.equal(s.rows('kept_records').length, mine.length);
  await prune(s.env, at('2031-04-04')); assert.deepEqual(s.rows('kept_records'), []);
});

test('An incident hold on a trip or an account blocks every deletion of its records until it is lifted', async t => {
  for (const kind of ['trip', 'account']) await t.test(`on ${kind === 'trip' ? 'a trip' : 'an account'}, of a trip from before the terms`, async t => {
    const s = world(t), admin = s.person('admin', {role: 'admin'}), p = s.person('pat'), trip = s.old('pat'), h = await hold(admin, {[kind]: kind === 'trip' ? trip : 'PAT@example.com'});
    assert.deepEqual([h.trip_id, h.account, h.set_by, h.reason, h.set_at, h.lifted_at], [kind === 'trip' ? trip : null, kind === 'trip' ? null : 'pat', 'admin', 'made-up incident', new Date(s.now).toISOString(), null]);
    await prune(s.env, at('2032-01-01')); assert.deepEqual(s.count(...LIVE), [1, 1, 1], 'the cleanup');
    assert.equal((await p.call('GET', '/api/trips')).data.trips[0].record_stays, true);
    await p.remove(trip); assert.deepEqual(s.count('trips', 'delivery_receipts', 'kept_records'), [0, 0, 3], 'the trip is deleted');
    await prune(s.env, at('2032-01-01')); assert.equal(s.count('kept_records')[0], 3);
    await p.close(); assert.equal(s.count('kept_records')[0], 4, 'the account is deleted; with the message that the watch ended');
    assert.ok(!s.dump().includes('"pat"'), 'the hold does not lead to him either'); assert.deepEqual(s.rows('users').map(r => r.id), ['admin']);
    const listed = (await admin.call('GET', '/api/admin/holds')).data.holds[0]; assert.deepEqual([listed.account, listed.account_closed], [null, kind === 'account']);
    await prune(s.env, at('2036-01-01')); assert.deepEqual(s.count('kept_records', 'terms_acceptance'), [4, 1], 'after four years, with the tick');
    await lift(admin, h); const lifted = s.rows('incident_holds')[0]; assert.deepEqual([lifted.lifted_by, lifted.lift_reason, lifted.lifted_at], ['admin', 'closed', new Date(s.now).toISOString()]);
    assert.equal((await admin.call('POST', `/api/admin/holds/${h.id}/lift`, {reason: 'again'})).status, 404);
    await prune(s.env, at('2036-01-01')); assert.deepEqual(s.count('kept_records', 'terms_acceptance'), [0, 0]);
    await prune(s.env, at('2036-01-01')); assert.deepEqual(s.rows('incident_holds'), [], 'a lifted hold goes with what it was about');
  });
  await t.test('set after the account closed, by the trip\'s id; two holds have to be lifted both', async t => {
    const s = world(t), admin = s.person('admin', {role: 'admin'}), p = await s.watched('pat'); await p.close();
    const n = s.count('kept_records')[0], one = await hold(admin, {trip: p.trip}), two = await hold(admin, {trip: p.trip}); assert.ok(n > 2);
    await prune(s.env, at('2032-01-01')); assert.deepEqual(s.count('kept_records', 'terms_acceptance'), [n, 1]);
    await lift(admin, one); await prune(s.env, at('2032-01-01')); assert.equal(s.count('kept_records')[0], n);
    await lift(admin, two); await prune(s.env, at('2032-01-01')); assert.deepEqual(s.count('kept_records'), [0]);
  });
  await t.test('a trip nobody checked stays too, and on the page\'s link', async t => {
    const s = world(t), admin = s.person('admin', {role: 'admin'}), p = s.person('pat'), trip = await p.save({date: '2027-04-20'});
    await hold(admin, {trip: await tripPageLink(s.env, trip)});
    await prune(s.env, at('2032-01-01')); for (const own of [BOAT, NOTE]) assert.ok(s.dump().includes(own), 'in his list it stays whole');
    await p.remove(trip); assert.deepEqual(s.kept('trips').map(r => [r.trip_id, r.keep_until]), [[trip, '2027-07-19']]);
  });
});

test('only an admin sets, sees and lifts a hold, with a reason, on something that is there', async t => {
  const s = world(t), admin = s.person('admin', {role: 'admin'}), p = await s.watched('pat');
  const h = await hold(admin, {trip: p.trip});
  for (const [method, path, body] of [['GET', '/api/admin/holds'], ['POST', '/api/admin/holds', {trip: p.trip, reason: 'x'}], ['POST', `/api/admin/holds/${h.id}/lift`, {reason: 'x'}]]) assert.equal((await p.call(method, path, body)).status, 404, path);
  assert.equal((await app.fetch(new Request(ORIGIN + '/api/admin/holds'), s.env)).status, 401);
  assert.equal(s.rows('incident_holds').length, 1); assert.equal(s.rows('incident_holds')[0].lifted_at, null);
  await hold(admin, {trip: 'nothing'}, 404); await hold(admin, {account: 'nobody'}, 404);
  for (const bad of [{trip: p.trip, reason: ' '}, {trip: p.trip, reason: 'x'.repeat(501)}, {reason: 'x'}, {trip: p.trip, account: 'pat'}, {trip: 7}]) await hold(admin, bad, 400);
  assert.equal((await admin.call('POST', `/api/admin/holds/${h.id}/lift`, {})).status, 400);
  await p.close(); const closed = s.rows('kept_records')[0].account;
  await hold(admin, {account: closed}, 404);
  assert.ok(!(await admin.call('GET', '/api/admin/holds')).text.includes('closed-'), 'no answer names the random id');
});

test('which trips: from before the terms 90 days, changed or cancelled after the tick four years, and the fact is stored, not worked out', async t => {
  const s = world(t), p = s.person('pat', {ticked: false}), untouched = s.old('pat');
  s.old('pat2'); s.sql.prepare("UPDATE trips SET owner='pat' WHERE id='old-pat2'").run(); s.sql.prepare("UPDATE alert_events SET owner='pat' WHERE id='e-old-pat2'").run();
  assert.equal((await p.call('PATCH', '/api/trips', {id: 'old-pat2', status: 'done'})).status, 428); assert.deepEqual(s.rows('trips').map(r => r.terms_version), [null, null]);
  await p.tick(); assert.deepEqual(s.rows('trips').map(r => r.terms_version), [null, null], 'a tick alone changes no trip');
  assert.equal((await p.call('PATCH', '/api/trips', {id: 'old-pat2', status: 'done'})).status, 200);
  assert.deepEqual(s.rows('trips').map(r => [r.id, r.terms_version]), [[untouched, null], ['old-pat2', TRIP_TERMS.version]]);
  s.sql.prepare("UPDATE terms_acceptance SET version='older'").run();
  await prune(s.env, at(DAY) + 90 * DAYS); assert.equal(s.count('trips')[0], 2, 'not on the 90th day');
  await prune(s.env, at(DAY) + 91 * DAYS); assert.deepEqual([s.rows('trips').map(r => r.id), s.rows('alert_events').map(r => r.trip_id), s.count('delivery_receipts')[0]], [['old-pat2'], ['old-pat2'], 1]);

  const page = await (async () => { const trip = s.old('pat3'); s.sql.prepare("UPDATE trips SET owner='pat' WHERE id=?").run(trip); return tripPageLink(s.env, trip); })();
  const {pageTrip, stopWatching} = await import('../server/trip-page.ts'); await stopWatching(s.env, (await pageTrip(s.env, page.split('/t/')[1], s.now)).trip, s.now);
  assert.deepEqual(s.rows('trips', "id='old-pat3'").map(r => [r.status, r.terms_version]), [['cancelled', 'older']], 'cancelled on its page');
});

test('never checked: gone after 90 days, and gone when it is deleted; checked: its record stays and the app says so', async t => {
  const s = world(t), p = await s.watched('pat'), early = await p.save({date: '2027-04-20'});
  assert.deepEqual((await p.call('GET', '/api/trips')).data.trips.map(r => [r.id, r.record_stays, 'terms_version' in r]), [[early, false, false], [p.trip, true, false]]);
  await p.remove(early);
  assert.deepEqual([s.rows('trips').map(r => r.id), s.rows('kept_records')], [[p.trip], []]);
  // PRODUCT 6.3: only the message that the watch ended is still to be sent.
  assert.deepEqual(s.rows('alert_events', 'trip_id=?', early).map(r => r.kind), ['stopped']);
  // Cancelled on its page before the first check: that message alone doesn't make it a checked trip.
  const off = await p.save({date: '2027-04-21'}), {stopWatching} = await import('../server/trip-page.ts'); await stopWatching(s.env, s.rows('trips', 'id=?', off)[0], s.now);
  assert.equal(s.rows('alert_events', 'trip_id=?', off).length, 1); await p.remove(off); assert.deepEqual([s.rows('kept_records'), s.rows('alert_events', 'trip_id=?', off)], [[], []]);
  const again = await p.save({date: '2027-04-20'}); s.sql.prepare('UPDATE trips SET enabled=0 WHERE id=?').run(again);
  await prune(s.env, at('2027-04-20') + 91 * DAYS); assert.deepEqual(s.rows('trips').map(r => r.id), [p.trip]);
  s.set(FRIDAY); const n = s.rows('alert_events', 'trip_id=?', p.trip).length;
  await p.remove(p.trip); s.pushes.length = 0; await s.tick(FRIDAY + HOUR);
  assert.deepEqual([s.count('trips')[0], s.pushes, s.kept('alert_events').length], [0, [], n], 'the watch stops at once');
  // The message that came with the deletion joins the record when the cleanup takes it out of the list of messages.
  assert.deepEqual(s.rows('alert_events').map(r => r.kind), ['stopped']);
  await prune(s.env, at(DAY) + 91 * DAYS); assert.deepEqual([s.count('alert_events')[0], s.kept('alert_events').map(r => r.body.kind).at(-1), new Set(s.rows('kept_records').map(r => r.keep_until))], [0, 'stopped', new Set(['2031-04-03'])]);
  await prune(s.env, at(DAY) + 91 * DAYS); assert.equal(s.kept('alert_events').length, n + 1, 'once');
});

test('February 29: four calendar years end on the next one', async t => {
  const s = world(t, Date.parse('2028-02-28T20:00:00Z')), p = await s.watched('pat', {date: '2028-02-29'}), q = await s.watched('quinn', {date: '2028-02-29'}); await q.close();
  await prune(s.env, at('2032-02-29', '23:59')); assert.equal(s.count('trips')[0], 1); assert.equal(s.kept('trips').length, 1);
  await prune(s.env, at('2032-03-01', '00:01')); assert.deepEqual(s.count('trips', 'kept_records'), [0, 0]); void p;
});

test('a message from late on the trip\'s day loses the boat\'s name too, whatever the hour of the cleanup is', async t => {
  const s = world(t), p = await s.watched('pat');
  // 10 pm Pacific is the next day in UTC: newer than 90 days when the trip is not.
  s.sql.prepare("INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at) VALUES('late',?,'pat','update',?,'2027-04-04T05:00:00.000Z')").run(p.trip, `Boat: ${BOAT} · chop limit 1.2 ft for this boat.`);
  await prune(s.env, at('2027-07-03', '00:05')); await prune(s.env, at('2027-07-04'));
  assert.equal(s.rows('alert_events', "id='late'")[0].message, 'Boat: saved boat · chop limit 1.2 ft for this boat.'); assert.ok(!s.dump().includes(BOAT));
});

test('two accounts closed on the same day stay apart, and one that comes back is a new person', async t => {
  const s = world(t), a = await s.watched('ann'), b = await s.watched('ben'); await a.close(); await b.close();
  const of = trip => new Set([...s.rows('kept_records', 'trip_id=?', trip).map(r => r.account)]); assert.equal(of(a.trip).size, 1); assert.equal(of(b.trip).size, 1); assert.notDeepEqual(of(a.trip), of(b.trip));
  assert.deepEqual(new Set(s.rows('terms_acceptance').map(r => r.account)), new Set([...of(a.trip), ...of(b.trip)]));
  const again = s.person('ann'); assert.deepEqual((await again.call('GET', '/api/privacy')).data.records, []);
});

test('a deletion that stops at any statement leaves everything', async t => {
  const s = world(t), p = await s.watched('pat'), before = s.dump(), {batch} = s.env.DB;
  for (const path of [['/api/privacy'], ['/api/trips', {id: p.trip}]]) {
    let size = 1;
    for (let stop = 0; stop < size; stop++) {
      s.env.DB.batch = list => { size = list.length; return batch(list.map((q, i) => i === stop ? {runNow() { throw Error('made-up failure'); }} : q)); };
      assert.equal((await p.call('DELETE', ...path)).status, 503, `${path[0]} at ${stop}`); assert.equal(s.dump(), before, `${path[0]} at ${stop}`);
    }
    assert.ok(size > 5);
  }
  s.env.DB.batch = batch; await p.close(); assert.ok(!s.dump().includes('"pat"'));
});

test('a trip saved while the account is being deleted is not stored', async t => {
  const s = world(t), p = s.person('pat'), {prepare} = s.env.DB; let closing;
  s.env.DB.prepare = q => { const statement = prepare(q); if (q.startsWith('INSERT INTO trips')) { const {run} = statement; statement.run = async function () { closing = records.deleteAccount({...s.env.DB, prepare}, 'pat'); await closing; return run.call(this); }; } return statement; };
  assert.equal((await p.call('POST', '/api/trips', tripBody())).status, 409); assert.ok(closing); assert.equal(s.count('trips')[0], 0);
});

test('no route, page, export of somebody else, count or job shows or uses a kept record', async t => {
  const s = world(t), p = await s.watched('pat'), admin = s.person('admin', {role: 'admin'}), other = s.person('other'), link = (await tripPageLink(s.env, p.trip)).slice(ORIGIN.length), event = s.rows('alert_events')[0].id;
  assert.equal((await p.call('GET', link)).status, 200);
  await p.remove(p.trip);
  assert.deepEqual((await p.call('GET', '/api/trips')).data, {trips: [], events: []}, 'his own list');
  assert.equal((await p.call('POST', '/api/catch-log', {started_at: '2027-04-02T15:00:00Z', outcome: 'blank', trip_id: p.trip})).status, 404);
  const own = (await p.call('GET', '/api/privacy')).data.records; assert.ok(own.some(r => r.source === 'trips' && r.trip.point === 'central') && own.some(r => r.source === 'alert_events' && r.message), 'his export holds it while he has the account');
  await p.close(); s.sql.exec('DELETE FROM alert_events'); s.pushes.length = 0; s.logs.length = 0;
  const kept = JSON.stringify(s.rows('kept_records')), secrets = [p.trip, event, s.rows('kept_records')[0].account], answers = [];
  assert.equal((await other.call('GET', link)).status, 404); assert.equal((await other.call('POST', '/api/events/ack', {id: event})).status, 404);
  for (const who of [other, admin]) for (const path of ['/api/trips', '/api/privacy', '/api/catch-log', '/api/session', '/api/comfort', '/api/admin/holds', '/api/health', '/api/admin/health', '/api/admin/funnel']) answers.push((await who.call('GET', path)).text);
  for (const secret of secrets) assert.ok(!answers.join().includes(secret), secret);
  assert.deepEqual(await ownersWithDueTrips(s.env), []); assert.equal((await checkTrips(s.env)).checked, 0); await s.run(FRIDAY + 20 * HOUR);
  assert.deepEqual(s.pushes, []); assert.equal(JSON.stringify(s.rows('kept_records')), kept, 'and nothing writes to it');
  for (const secret of secrets) assert.ok(!s.logs.join().includes(secret), 'log: ' + secret);
  // In the code: the table is named in these places only.
  const files = readdirSync(new URL('../server', import.meta.url), {recursive: true}).filter(f => f.endsWith('.ts') && /(?:FROM|INTO|UPDATE|JOIN) kept_records|keptRecords/.test(readFileSync(new URL('../server/' + f, import.meta.url), 'utf8')));
  assert.deepEqual(files.sort(), ['incident-holds.ts', 'records.ts']);
});

test('the export holds every record of an open account, and nothing of a push address', async t => {
  const s = world(t), p = await s.watched('pat'), {data, text} = await p.call('GET', '/api/privacy'), [e] = s.rows('alert_events'), [r] = s.rows('delivery_receipts'), push = s.rows('subscriptions')[0];
  assert.deepEqual(data.events[0], {id: e.id, trip_id: p.trip, kind: e.kind, message: e.message, created_at: e.created_at, status: e.status, delivered_at: e.delivered_at});
  assert.deepEqual(data.receipts, [{event_id: r.event_id, status: r.status, attempt_at: r.attempt_at, http_status: r.http_status}]);
  assert.deepEqual([data.trips.length, data.records], [1, []]); for (const secret of [push.id, r.id, push.endpoint]) assert.ok(!text.includes(secret));
});

test('every table with an account\'s or a trip\'s id is a record or goes with the account', () => {
  // Charter boats and their trips from public AIS data, an operator's business entry and the advisor's own contacts: nobody's account here.
  const NOT_AN_ACCOUNT = ['fleet_operators', 'fleet_segments', 'fleet_events', 'fleet_segment_labels', 'fleet_trip_reports'];
  const listed = [...records.OWN_RULES, ...records.TRIP_RECORDS.map(r => r.table), ...records.ACCOUNT_RECORDS.map(r => r.table), ...Object.keys(records.GOES_WITH_ACCOUNT)];
  assert.equal(new Set(listed).size, listed.length, 'a table is in one list');
  const tables = Object.values(schema).filter(x => is(x, SQLiteTable)).map(x => [getTableName(x), Object.values(getTableColumns(x)).map(c => c.name)]);
  const missing = list => list.filter(([name, columns]) => columns.some(c => ['owner', 'account', 'user_id', 'trip_id', 'event_id'].includes(c)) && !listed.includes(name) && !NOT_AN_ACCOUNT.includes(name)).map(([name]) => name);
  assert.deepEqual(missing(tables), [], 'add the table to a list in server/records.ts');
  assert.deepEqual(missing([...tables, ['trip_message', ['id', 'trip_id']], ['consent', ['id', 'account']]]), ['trip_message', 'consent'], 'a new one is noticed');
  for (const name of [...listed, ...NOT_AN_ACCOUNT]) assert.ok(tables.some(([table]) => table === name), name);
  assert.throws(() => records.object(Object.fromEntries(Array.from({length: 17}, (_, i) => ['c' + i, 'x']))), /16/, 'D1 allows 32 arguments');
});

test('the migration only adds: no row that was there changes, and none is kept longer for it', () => {
  const sql = readFileSync(new URL('../drizzle/0029_kept_records.sql', import.meta.url), 'utf8');
  for (const statement of sql.split('--> statement-breakpoint')) assert.match(statement.trim(), /^(?:CREATE TABLE|CREATE INDEX|ALTER TABLE `trips` ADD `terms_version` text;$)/);
});
