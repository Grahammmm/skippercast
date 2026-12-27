// K-10, records kept four years and honest deletion: the real Worker app on a memory database. Made-up people; nothing leaves the process.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import test from 'node:test';
import {clock, HOUR} from './helpers/trip-clock.mjs';

const {app} = await import('../server/app.ts');
const {prune, checkTrips, ownersWithDueTrips} = await import('../server/trips.ts');
const {tripPageLink} = await import('../server/trip-page.ts');
const records = await import('../server/records.ts');
const {closingOf} = await import('../server/plans.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');

const ORIGIN = 'https://skippercast.com', DAY = '2027-04-03', FRIDAY = Date.parse('2027-04-02T19:00:00Z'), DAYS = 24 * HOUR;
const BOAT = 'Fixture Marlin', NOTE = 'my secret ledge', at = (day, time = '12:00') => Date.parse(`${day}T${time}:00Z`);
// Only clients from before the travel-mode question save the named boat profile.
const LEGACY_BOAT = {travel_mode: undefined, boat_length_ft: undefined};
const sha = (text, how = 'hex') => createHash('sha256').update(text).digest(how);
const tripBody = (extra = {}) => ({region: 'morro-bay', point: 'central', species: 'reef', date: DAY, start_hour: 6, end_hour: 13, wind_limit: 12, gust_limit: 18, sea_limit: 6, travel_mode: 'boat', boat_length_ft: 18,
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
      remove: async trip => assert.equal((await call('DELETE', '/api/trips', {id: trip, confirmed: true})).status, 200), close: async () => assert.equal((await call('DELETE', '/api/privacy', {confirmed: true})).status, 200)};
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
  const s = world(t), p = await s.watched('pat', LEGACY_BOAT);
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
  // Only the legacy form carries the named boat and its factors. Keep that redaction case alongside the new 18 ft trip.
  const s = world(t), p = await s.watched('pat', {travel_mode: null, boat_length_ft: null}), old = s.old('pat', '2027-03-20'), stay = await s.watched('stay', {date: DAY});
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
  assert.deepEqual(trip, {region: 'morro-bay', point: 'central', date: DAY, start_hour: 6, end_hour: 13, depart: '06:30', return_by: '12:45', wind_limit: 12, gust_limit: 18, sea_limit: 6, boat_sea: 1.2, boat_wind: 1.1, boat_chop_period: 5, boat_length_ft: null, travel_mode: null});
  const modern = trips.find(r => r.trip_id === gone).body.trip;
  assert.deepEqual([modern.travel_mode, modern.boat_length_ft, modern.boat_sea, modern.boat_wind, modern.boat_chop_period], ['boat', 18, null, null, null]);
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
    const s = world(t), admin = s.person('admin', {role: 'admin'}), p = s.person('pat'), trip = await p.save({...LEGACY_BOAT, date: '2027-04-20'});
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
  for (const path of [['/api/privacy', {confirmed: true}], ['/api/trips', {id: p.trip, confirmed: true}]]) {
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
  s.env.DB.prepare = q => { const statement = prepare(q); if (q.startsWith('INSERT INTO trips')) { const {run} = statement; statement.run = async function () { closing = p.close(); await closing; return run.call(this); }; } return statement; };
  // #5097: the account is gone, not a full list or a request for confirmation.
  assert.equal((await p.call('POST', '/api/trips', tripBody())).status, 401); assert.ok(closing); assert.equal(s.count('trips')[0], 0);
  assert.equal(s.count('users')[0], 0);
});

test('no route, page, export of somebody else, count or job shows or uses a kept record', async t => {
  const s = world(t), p = await s.watched('pat'), admin = s.person('admin', {role: 'admin'}), other = s.person('other'), link = (await tripPageLink(s.env, p.trip)).slice(ORIGIN.length), event = s.rows('alert_events')[0].id;
  assert.equal((await p.call('GET', link)).status, 200);
  await p.remove(p.trip);
  assert.deepEqual((await p.call('GET', '/api/trips')).data, {trips: [], events: [], records_stay: true}, 'his own list');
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

/** A message as it is kept: the boat's name out, everything else as it was. */
const nameless = message => message.replace(/^Boat: .*( · chop limit [\d.]+ ft for this boat\.)$/m, 'Boat: saved boat$1');
const eventKept = ({id, kind, message, created_at, status, delivered_at}) => ({id, kind, message: nameless(message), created_at, status, delivered_at});
const receiptKept = ({event_id, status, attempt_at, http_status}) => ({event_id, status, attempt_at, http_status});
const bodies = (s, source) => s.kept(source).map(r => r.body);

test('every attempt at a message is a record: a failed message that is tried again keeps its first words, its time and its receipts', async t => {
  const s = world(t), QUARTER = 15 * 60000; s.pushStatus = 400;
  const p = await s.watched('pat'), attempts = [], receipts = [];
  for (let n = 0; n < 2; n++) {
    const [event, ...more] = s.rows('alert_events'); assert.deepEqual([more, event.status], [[], 'held']);
    attempts.push(eventKept(event)); receipts.push(...s.rows('delivery_receipts').map(receiptKept));
    if (!n) { // All or nothing: the copy without the new try, or the other way round, would be a wrong record.
      const {batch} = s.env.DB, before = [...LIVE.slice(1), 'kept_records'].map(x => s.rows(x));
      s.env.DB.batch = list => batch(list.some(q => q.query.includes("status='pending',message=")) ? [...list, {runNow() { throw Error('made-up failure'); }}] : list);
      s.set(s.now + 3 * QUARTER); await assert.rejects(checkTrips(s.env), /made-up failure/); s.env.DB.batch = batch;
      assert.deepEqual([...LIVE.slice(1), 'kept_records'].map(x => s.rows(x)), before);
    }
    await s.tick(s.now + 3 * QUARTER);
    assert.notEqual(s.rows('alert_events')[0].created_at, event.created_at, 'tried again');
    assert.deepEqual([bodies(s, 'alert_events'), bodies(s, 'delivery_receipts')], [attempts, receipts]);
  }
  assert.notEqual(attempts[0].message, attempts[1].message); assert.equal(receipts.length, 2); assert.ok(!JSON.stringify(s.kept('alert_events')).includes(BOAT));
  assert.equal((await p.call('GET', '/api/trips')).data.events.length, 1, 'his list shows the message once');
  assert.deepEqual((await p.call('GET', '/api/privacy')).data.records.map(r => r.source), ['alert_events', 'delivery_receipts', 'alert_events', 'delivery_receipts']);
  await prune(s.env, at('2031-04-03')); assert.equal(s.kept('alert_events').length, 2); s.set(FRIDAY + 3 * HOUR);
  await p.remove(p.trip); await p.close();
  assert.equal(s.kept('alert_events').filter(r => r.body.kind !== 'stopped').length, 3, 'with the last try'); assert.equal(new Set(s.rows('kept_records').map(r => r.account + r.keep_until)).size, 1, 'one id, one date');
  await prune(s.env, at('2031-04-04')); assert.deepEqual(s.rows('kept_records'), []);
});

test('an attempt that only a hold had kept goes with its trip once the hold is lifted', async t => {
  const s = world(t); s.pushStatus = 400; const p = await s.watched('pat'); s.sql.exec('UPDATE trips SET terms_version=NULL');
  const admin = s.person('admin', {role: 'admin'}), h = await hold(admin, {trip: p.trip}); await s.tick(s.now + 45 * 60000); assert.equal(s.kept('alert_events').length, 1);
  await lift(admin, h); await p.remove(p.trip); assert.deepEqual(s.rows('kept_records'), []);
});

test('an earlier attempt goes with its trip while that is in the list: after four years, or after 90 days when only a lifted hold had kept it', async t => {
  const s = world(t); s.pushStatus = 400; const p = await s.watched('pat'); await s.tick(s.now + 45 * 60000); const n = s.count('kept_records')[0]; assert.equal(n, 2);
  await prune(s.env, at('2031-04-03', '23:59')); assert.deepEqual(s.count('trips', 'kept_records'), [1, 2]); await prune(s.env, at('2031-04-04')); assert.deepEqual(s.count('trips', 'kept_records'), [0, 0]);
  s.set(FRIDAY); s.sql.exec("DELETE FROM alert_events; DELETE FROM delivery_receipts"); await p.save(); s.set(FRIDAY + 15 * 60000); await checkTrips(s.env); s.sql.exec('UPDATE trips SET terms_version=NULL');
  const admin = s.person('admin', {role: 'admin'}), h = await hold(admin, {account: 'pat'}); s.set(s.now + 45 * 60000); await checkTrips(s.env); assert.equal(s.count('kept_records')[0], 2);
  await prune(s.env, at('2032-01-01')); assert.equal(s.count('kept_records')[0], 2, 'held'); await lift(admin, h);
  await prune(s.env, at(DAY) + 90 * DAYS); assert.equal(s.count('kept_records')[0], 2); await prune(s.env, at(DAY) + 91 * DAYS); assert.deepEqual(s.count('trips', 'kept_records'), [0, 0]);
});

test('the answer of a push that was on its way during a deletion is written into the kept record', async t => {
  for (const how of ['trip', 'account']) for (const status of [201, 500]) await t.test(`${how}, ${status}`, async t => {
    const s = world(t), p = s.person('pat'), trip = await p.save(), {fetch} = globalThis; let waiting = true;
    s.phone('pat'); s.sql.prepare("INSERT INTO subscriptions SELECT 'sub-two',owner,endpoint||'-two',p256dh,auth,created_at FROM subscriptions").run();
    // The first phone has answered; the second one's push is out when he deletes.
    let pushes = 0; s.pushStatus = status;
    globalThis.fetch = async (...args) => { if (String(args[0].url ?? args[0]).includes('fcm.googleapis') && ++pushes === 2 && waiting) { waiting = false; await (how === 'trip' ? p.remove(trip) : p.close()); } return fetch(...args); };
    s.logs.length = 0; await s.tick(s.now + 15 * 60000);
    assert.ok(!waiting); assert.equal(pushes, 2);
    const word = status === 201 ? 'accepted' : 'failed', receipts = bodies(s, 'delivery_receipts'), [event] = bodies(s, 'alert_events');
    assert.deepEqual(receipts.map(r => [r.status, r.http_status, r.event_id]), [[word, status, event.id], [word, status, event.id]]);
    assert.deepEqual([event.status, Boolean(event.delivered_at)], status === 201 ? ['delivered', true] : ['pending', false]);
    for (const secret of ['sub-pat', 'sub-two', sha(event.id + ':sub-two'), sha(event.id + ':sub-pat'), 'googleapis']) assert.ok(!JSON.stringify(s.rows('kept_records')).includes(secret), secret);
    assert.deepEqual(s.count('delivery_receipts', 'trips'), [0, 0]);
  });
  await t.test('the only push: its yes makes the kept message a delivered one', async t => {
    const s = world(t), p = s.person('pat'), {fetch} = globalThis; await p.save(); s.phone('pat'); let waiting = true;
    globalThis.fetch = async (...args) => { if (waiting && String(args[0].url ?? args[0]).includes('fcm.googleapis')) { waiting = false; await p.close(); assert.deepEqual([bodies(s, 'delivery_receipts')[0].status, bodies(s, 'alert_events')[0].status], ['sending', 'pending']); } return fetch(...args); };
    await s.tick(s.now + 15 * 60000); assert.deepEqual([bodies(s, 'delivery_receipts')[0].status, bodies(s, 'alert_events')[0].status, bodies(s, 'alert_events')[0].delivered_at], ['accepted', 'delivered', new Date(s.now).toISOString()]);
  });
  await t.test('and "Mark read" on a second phone while the first one deletes the trip', async t => {
    const s = world(t), p = await s.watched('pat'), [event] = s.rows('alert_events'), {prepare} = s.env.DB; let waiting = true;
    s.env.DB.prepare = q => { const statement = prepare(q); if (q.startsWith('SELECT * FROM alert_events WHERE id=? AND owner=?')) { const {first} = statement; statement.first = async function () { const row = await first.call(this); if (waiting) { waiting = false; await p.remove(p.trip); } return row; }; } return statement; };
    assert.equal((await p.call('POST', '/api/events/ack', {id: event.id})).status, 200); assert.ok(!waiting);
    assert.deepEqual(bodies(s, 'alert_events').map(e => [e.id, e.status, e.delivered_at]), [[event.id, 'read', event.delivered_at]]);
  });
});

/** The next push gets no answer until `answer(status)`; null: none ever came. `sent`: it is out. */
const slowPush = () => {
  const {fetch} = globalThis; let out, answer, waiting = true; const sent = new Promise(r => { out = r; }), reply = new Promise(r => { answer = r; });
  globalThis.fetch = async (...args) => {
    if (!waiting || !String(args[0].url ?? args[0]).includes('fcm.googleapis')) return fetch(...args);
    waiting = false; out(); const status = await reply; if (status === null) throw new DOMException('timed out', 'TimeoutError'); return new Response(null, {status});
  };
  return {sent, answer};
};
const QUARTER = 15 * 60000, WORD = {201: 'accepted', 500: 'failed', null: 'uncertain'};
/** A message whose first push hangs; the checks after it give it up and open it again, and the push of that one hangs too. */
async function twoAttempts(s, phones = 1) {
  const p = s.person('pat'); p.trip = await p.save(); s.phone('pat');
  if (phones === 2) s.sql.prepare("INSERT INTO subscriptions SELECT 'sub-two',owner,endpoint||'-two',p256dh,auth,created_at FROM subscriptions").run();
  const old = slowPush(); s.pushStatus = 400; old.done = s.tick(s.now + QUARTER); await old.sent;
  const [first] = s.rows('alert_events'); await s.tick(s.now + QUARTER); assert.equal(s.rows('alert_events')[0].status, 'held');
  const next = slowPush(); next.done = s.tick(s.now + QUARTER); await next.sent;
  const [second] = s.rows('alert_events'); assert.deepEqual([second.id, second.status], [first.id, 'pending']); assert.notEqual(second.created_at, first.created_at); assert.notEqual(second.message, first.message);
  return {p, old, next, first, second, late: async status => { old.answer(status); await old.done; }, anew: async status => { next.answer(status); await next.done; }};
}
const LEDGER = ['trips', 'alert_events', 'delivery_receipts'];

test('a late answer belongs to its own attempt: it goes into the kept copy and changes nothing about the attempt that took its place', async t => {
  for (const status of [201, 500, null]) for (const phones of [1, 2]) for (const order of ['before', 'after', 'delivered', 'trip', 'account']) await t.test(`${WORD[status]}, ${phones} phone(s), ${order === 'delivered' ? 'after a yes to the new one' : order === 'before' || order === 'after' ? order + ' the new answer' : 'the ' + order + ' deleted in between, ' + (order === 'trip' ? 'the old answer first' : 'the new answer first')}`, async t => {
    const s = world(t), {p, late, anew, first, second} = await twoAttempts(s, phones), now = () => LEDGER.map(x => s.rows(x));
    // What is kept of the first attempt: the push that hung, and the refusal of the second phone.
    const old = (row = {}) => s.kept('delivery_receipts').map(r => r.body).filter(r => r.attempt_at < second.created_at && (row.http_status === undefined || r.http_status === row.http_status)), words = made => bodies(s, 'alert_events').find(e => e.created_at === made);
    assert.deepEqual(old().map(r => r.status), ['sending', 'failed'].slice(0, phones)); assert.equal(words(first.created_at).status, 'held');
    if (order === 'after') { s.pushStatus = 503; await anew(503); assert.equal(s.rows('alert_events')[0].status, 'pending', 'it has tries left'); }
    if (order === 'delivered') { s.pushStatus = 201; await anew(201); assert.deepEqual([s.rows('alert_events')[0].status, s.count('delivery_receipts')[0]], ['delivered', phones]); }
    if (order === 'trip') await p.remove(p.trip); if (order === 'account') { await p.close(); await anew(500); }
    const before = now(), pushes = s.pushes.length;
    await late(status);
    assert.deepEqual(old().map(r => [r.status, r.http_status]), [[WORD[status], status], ['failed', 400]].slice(0, phones)); assert.equal(s.pushes.length, pushes, 'the old words go to nobody any more');
    assert.deepEqual([words(first.created_at).status, Boolean(words(first.created_at).delivered_at)], status === 201 ? ['delivered', true] : ['held', false]);
    const known = now();
    // He had been told nothing before. The trip then knows only what has arrived, and the app shows no assessment yet.
    if (status === 201 && ['before', 'after'].includes(order)) { const [trip] = known[0], {arrived, ...rest} = JSON.parse(trip.last_assessment); assert.deepEqual([arrived.checked_at, rest], [first.created_at, {}]); assert.equal((await p.call('GET', '/api/trips')).data.trips[0].last_assessment, null); trip.last_assessment = null; }
    assert.deepEqual(known, before, 'the open attempt, and what the trip knows');
    if (order === 'before') { s.pushStatus = 201; await anew(201); assert.equal(s.pushes.length, pushes + phones - 1, 'the new words go to every phone'); const [event] = s.rows('alert_events'); assert.deepEqual([event.status, event.created_at], ['delivered', second.created_at]); assert.equal(s.count('delivery_receipts')[0], phones); assert.ok(s.rows('trips')[0].last_assessment); }
    if (order === 'after') { s.pushStatus = 201; await s.tick(s.now + QUARTER); assert.equal(s.pushes.length, pushes + phones, 'and it is tried again as before'); assert.equal(s.rows('alert_events')[0].status, 'delivered'); }
    if (order === 'trip' || order === 'account') {
      if (order === 'trip') await anew(500); const mine = s.kept('delivery_receipts').map(r => r.body).filter(r => r.attempt_at >= second.created_at);
      assert.deepEqual(mine.map(r => [r.status, r.http_status]), [['failed', 500]], 'the new answer goes to the new one'); assert.equal(words(second.created_at).status, 'pending');
      assert.equal(old().length, phones); assert.deepEqual(s.count('delivery_receipts', 'trips'), [0, 0]);
    }
    assert.equal(s.kept('alert_events').filter(r => r.body.created_at === first.created_at).length, 1);
  });
});

test('an old message that did arrive leaves the open one open, and what it said is taken back when it no longer holds', async t => {
  for (const later of ['the same', 'back to before']) await t.test(later, async t => {
    const s = world(t), p = s.person('pat'), over = () => 20, fine = () => 5; await p.save(); s.phone('pat'); s.wind = over; await s.tick(s.now + QUARTER);
    const told = s.rows('trips')[0].last_assessment; assert.equal(JSON.parse(told).status === 'within limits', false);
    s.wind = fine; const old = slowPush(); s.pushStatus = 400; const done = s.tick(s.now + QUARTER); await old.sent; await s.tick(s.now + QUARTER); await s.tick(s.now + QUARTER);
    const open = s.rows('alert_events').at(-1); assert.equal(open.status, 'held'); assert.equal(s.kept('alert_events').length, 1);
    old.answer(201); await done; assert.deepEqual(s.rows('alert_events').at(-1), open);
    const {arrived, ...was} = JSON.parse(s.rows('trips')[0].last_assessment); assert.deepEqual(was, JSON.parse(told)); assert.equal(arrived.status, 'within limits');
    assert.ok(!(await p.call('GET', '/api/trips')).text.includes('arrived'), 'not for the app');
    s.pushStatus = 201; const n = s.pushes.length;
    if (later === 'the same') { await s.tick(s.now + 2 * QUARTER); const again = s.rows('alert_events').at(-1); assert.deepEqual([again.id, again.status], [open.id, 'delivered']); }
    // On his phone stands "within". The trip is as it was before that, and he has to hear it.
    else { s.wind = over; await s.tick(s.now + QUARTER); const last = s.rows('alert_events').at(-1); assert.deepEqual([last.kind, last.status], ['retraction', 'delivered']); }
    assert.equal(s.pushes.length, n + 1); assert.equal(JSON.parse(s.rows('trips')[0].last_assessment).arrived, undefined);
    await s.tick(s.now + QUARTER); assert.equal(s.pushes.length, n + 1, 'once');
  });
});

test('the trip page quotes an attempt that arrived late, unless a newer message is out, and takes it back when it no longer holds', async t => {
  const {pageData} = await import('../server/trip-page.ts'), {regionById} = await import('../server/config.ts');
  for (const newer of [false, true]) await t.test(newer ? 'a newer one is out' : 'none is', async t => {
    const s = world(t), p = s.person('pat'); await p.save(); s.phone('pat'); s.wind = () => 20; await s.tick(s.now + QUARTER);
    const page = async () => { const trip = s.sql.prepare('SELECT * FROM trips').get(), {told, withdrawn} = await pageData(s.env, trip, regionById(trip.region), s.now); return {told, withdrawn}; }, first = (await page()).told;
    s.wind = () => 5; const old = slowPush(); s.pushStatus = 400; const done = s.tick(s.now + QUARTER); await old.sent; const sentAt = s.now; await s.tick(s.now + QUARTER); await s.tick(s.now + QUARTER);
    assert.deepEqual((await page()).told, first, 'nothing newer has arrived');
    if (newer) { s.pushStatus = 201; await s.tick(s.now + 2 * QUARTER); assert.equal(s.rows('alert_events').at(-1).status, 'delivered'); }
    const before = (await page()).told; old.answer(201); await done; const {told} = await page();
    if (newer) return assert.deepEqual(told, before);
    assert.equal(told.within, true); assert.notEqual(told.words, first.words); assert.ok(Math.abs(told.at - sentAt) < QUARTER, 'when it went, not when its answer came');
    s.wind = () => 20; assert.equal((await page()).withdrawn, true);
  });
});

test('the trip page says when the try that arrived went out, not when its message was made', async t => {
  const {pageData} = await import('../server/trip-page.ts'), {regionById} = await import('../server/config.ts');
  const s = world(t), p = s.person('pat'); await p.save(); s.phone('pat'); s.wind = () => 20; await s.tick(s.now + QUARTER);
  s.wind = () => 5; s.pushStatus = 503; await s.tick(s.now + QUARTER); const made = Date.parse(s.rows('alert_events').at(-1).created_at);
  const old = slowPush(), done = s.tick(s.now + QUARTER); await old.sent; const sentAt = s.now; s.pushStatus = 400; await s.tick(s.now + QUARTER); await s.tick(s.now + QUARTER);
  old.answer(201); await done; const trip = s.sql.prepare('SELECT * FROM trips').get(), {told} = await pageData(s.env, trip, regionById(trip.region), s.now);
  assert.equal(told.within, true); assert.ok(sentAt - made >= QUARTER / 2); assert.ok(Math.abs(told.at - sentAt) < QUARTER / 2, new Date(told.at).toISOString());
});

test('the trip page: a message he read in the app went out when it was put there, not with the push that later said there is news', async t => {
  const {pageData} = await import('../server/trip-page.ts'), {regionById} = await import('../server/config.ts');
  const s = world(t), p = s.person('pat'); await p.save(); s.phone('pat'); s.pushStatus = 503; await s.tick(s.now + QUARTER); const [event] = s.rows('alert_events');
  s.set(s.now + 60000); assert.equal((await p.call('POST', '/api/events/ack', {id: event.id, created_at: event.created_at})).status, 200);
  s.pushStatus = 201; await s.tick(s.now + QUARTER); assert.deepEqual(s.rows('delivery_receipts').map(r => r.status), ['failed', 'accepted']);
  const trip = s.sql.prepare('SELECT * FROM trips').get(); assert.equal((await pageData(s.env, trip, regionById(trip.region), s.now)).told.at, Date.parse(event.created_at));
});

test('the trip page: a call that was taken back stays taken back when another message comes after that', async t => {
  const {pageData} = await import('../server/trip-page.ts'), {regionById} = await import('../server/config.ts');
  const s = world(t); await s.watched('pat'); for (const wind of [20, 25]) { s.wind = () => wind; await s.tick(s.now + QUARTER); }
  assert.deepEqual(s.rows('alert_events').map(e => [e.kind, e.status]), [['initial', 'delivered'], ['retraction', 'delivered'], ['update', 'delivered']]);
  const trip = s.sql.prepare('SELECT * FROM trips').get(); assert.equal((await pageData(s.env, trip, regionById(trip.region), s.now)).withdrawn, true);
});

test('the trip page keeps an entrance restriction that an attempt told him whose yes came late, while no report can be read', async t => {
  const {pageData} = await import('../server/trip-page.ts'), {regionById} = await import('../server/config.ts'), RESTRICTED = 'Coast Guard entrance restriction';
  const s = world(t); s.bar = null; await s.watched('pat'); const trip = s.sql.prepare('SELECT * FROM trips').get(), stored = JSON.parse(trip.last_assessment);
  const kept = async last => (await pageData(s.env, {...trip, last_assessment: JSON.stringify(last)}, regionById(trip.region), s.now)).now.assessment.issues.includes(RESTRICTED);
  assert.deepEqual([await kept(stored), await kept({...stored, arrived: {...stored, issues: [RESTRICTED]}}), await kept({...stored, issues: [RESTRICTED], arrived: stored})], [false, true, false]);
});

test('a late answer of an older message does not say that its words were the last ones', async t => {
  await t.test('a newer message is out', async t => {
    const s = world(t), p = s.person('pat'); await p.save(); s.phone('pat'); const old = slowPush(), done = s.tick(s.now + QUARTER); await old.sent;
    s.wind = () => 20; await s.tick(s.now + QUARTER); const told = s.rows('trips')[0].last_assessment; assert.equal(s.rows('alert_events').at(-1).status, 'delivered');
    s.set(s.now + 60000); old.answer(201); await done; assert.equal(s.rows('trips')[0].last_assessment, told); assert.equal(s.rows('alert_events')[0].status, 'delivered', 'it did arrive');
    const {pageData} = await import('../server/trip-page.ts'), {regionById} = await import('../server/config.ts'), trip = s.sql.prepare('SELECT * FROM trips').get();
    assert.equal((await pageData(s.env, trip, regionById(trip.region), s.now)).told.within, false, 'and the trip page quotes the newer one');
    // The weather is again what the old message said: he read the newer one last.
    s.wind = () => 5; const n = s.pushes.length; await s.tick(s.now + QUARTER); assert.equal(s.pushes.length, n + 1);
  });
  await t.test('the day-before message was reported as missed, and the report is not out', async t => {
    const s = world(t, at(DAY, '00:45')), p = s.person('pat'); await p.save(); s.phone('pat'); const old = slowPush(), done = s.tick(at(DAY, '01:00')); await old.sent; assert.equal(s.rows('alert_events')[0].kind, 'final');
    s.pushStatus = 400; await s.tick(at(DAY, '07:15')); assert.deepEqual(s.rows('alert_events').map(e => [e.kind, e.status]), [['final', 'held'], ['missed-final', 'held']]);
    old.answer(201); await done; assert.equal(JSON.parse(s.rows('trips')[0].last_assessment).unsent, true, 'nobody has read the report');
    s.pushStatus = 201; await s.tick(at(DAY, '07:30')); assert.deepEqual([s.rows('alert_events').at(-1).kind, s.rows('alert_events').at(-1).status], ['initial', 'delivered']);
  });
});

test('the report of a missed day-before message that was given up stays given up when its yes comes, with the trip there or deleted', async t => {
  for (const gone of [false, true]) await t.test(gone ? 'deleted' : 'there', async t => {
    const s = world(t, at(DAY, '00:45')), p = s.person('pat'), trip = await p.save(); s.phone('pat'); s.pushStatus = 400; await s.tick(at(DAY, '01:00'));
    const report = slowPush(), done = s.tick(at(DAY, '07:15')); await report.sent; await s.tick(at(DAY, '07:30'));
    const [event] = s.rows('alert_events').filter(e => e.kind === 'missed-final'); assert.equal(event.status, 'held');
    if (gone) await p.remove(trip); report.answer(201); await done;
    const read = table => gone ? bodies(s, table) : s.rows(table), kept = read('alert_events').find(e => e.id === event.id);
    assert.deepEqual([kept.status, read('delivery_receipts').find(r => r.event_id === event.id).status], ['held', 'accepted']);
  });
});

test('two phones, both answers late: both phones end with the newer message', async t => {
  const s = world(t), p = await s.watched('pat'); s.sql.prepare("INSERT INTO subscriptions SELECT 'sub-two',owner,endpoint||'-two',p256dh,auth,created_at FROM subscriptions").run();
  s.wind = () => 20; const a = slowPush(), doneA = s.tick(s.now + QUARTER); await a.sent; const A = s.rows('alert_events').at(-1);
  s.wind = () => 25; const b = slowPush(), doneB = s.tick(s.now + QUARTER); await b.sent; const B = s.rows('alert_events').at(-1); assert.notEqual(B.id, A.id);
  s.set(s.now + 60000); a.answer(201); await doneA; s.set(s.now + 60000); b.answer(201); await doneB;
  const last = id => s.rows('delivery_receipts').filter(r => r.subscription_id === id && r.status === 'accepted' && [A.id, B.id].includes(r.event_id)).sort((x, y) => x.attempt_at.localeCompare(y.attempt_at)).at(-1).event_id;
  assert.deepEqual([last('sub-pat'), last('sub-two')], [B.id, B.id]); assert.equal(s.rows('alert_events').find(e => e.id === B.id).status, 'delivered'); assert.ok(p);
});

test('"Mark read" is for the words he saw, not for the ones that took their place', async t => {
  for (const how of ['an old list', 'opened again while he sends it']) await t.test(how, async t => {
    const s = world(t); s.pushStatus = 400; const p = await s.watched('pat'), [seen] = (await p.call('GET', '/api/trips')).data.events, {prepare} = s.env.DB; let waiting = how !== 'an old list';
    const again = () => s.tick(s.now + 3 * QUARTER); if (!waiting) await again();
    s.env.DB.prepare = q => { const statement = prepare(q); if (q.startsWith('SELECT * FROM alert_events WHERE id=? AND owner=?')) { const {first} = statement; statement.first = async function () { const row = await first.call(this); if (waiting) { waiting = false; await again(); } return row; }; } return statement; };
    assert.equal((await p.call('POST', '/api/events/ack', {id: seen.id, created_at: seen.created_at})).status, 200);
    const [open] = s.rows('alert_events'); assert.notEqual(open.created_at, seen.created_at); assert.deepEqual([open.status, bodies(s, 'alert_events').map(e => e.status)], ['held', ['read']]);
    s.pushStatus = 201; const n = s.pushes.length; await again(); assert.equal(s.pushes.length, n + 1, 'the new words still go out');
    const [now] = (await p.call('GET', '/api/trips')).data.events; assert.equal((await p.call('POST', '/api/events/ack', {id: now.id, created_at: now.created_at})).status, 200); assert.equal(s.rows('alert_events')[0].status, 'read');
    for (const bad of [5, '', 'x'.repeat(41)]) assert.equal((await p.call('POST', '/api/events/ack', {id: now.id, created_at: bad})).status, 400);
  });
});

test('a push service that says "gone" late takes away the phone it was asked about, not the one switched on since', async t => {
  for (const how of ['trip', 'test']) for (const since of [false, true]) await t.test(`${how} message, ${since ? 'switched on again' : 'still the same'}`, async t => {
    const s = world(t), p = s.person('pat'); await p.save(); s.phone('pat'); const {endpoint, p256dh} = s.rows('subscriptions')[0]; s.sql.exec('DELETE FROM subscriptions');
    const on = letter => p.call('POST', '/api/subscription', {endpoint, keys: {p256dh, auth: letter.repeat(22)}}); assert.equal((await on('a')).status, 200);
    const push = slowPush(), done = how === 'trip' ? s.tick(s.now + QUARTER) : p.call('POST', '/api/subscription/test', {endpoint}); await push.sent;
    if (since) { assert.equal((await p.call('DELETE', '/api/subscription', {endpoint})).status, 200); assert.equal((await on('A')).status, 200); }
    push.answer(410); await done; assert.deepEqual(s.rows('subscriptions').map(r => r.auth), since ? ['A'.repeat(22)] : []);
  });
});

test('an earlier attempt of a trip from before the terms is kept while the trip is in the list, and what happens then decides', async t => {
  const failed = async (t, extra) => { const s = world(t); s.pushStatus = 400; const p = await s.watched('pat', extra); s.sql.exec('UPDATE trips SET terms_version=NULL'); const first = eventKept(s.rows('alert_events')[0]), sent = receiptKept(s.rows('delivery_receipts')[0]); await s.tick(s.now + 3 * QUARTER); assert.deepEqual([bodies(s, 'alert_events'), bodies(s, 'delivery_receipts')], [[first], [sent]]); return {s, p, first, sent}; };
  await t.test('changed after the terms, then deleted: four years', async t => {
    const {s, p, first, sent} = await failed(t); assert.equal((await p.call('PATCH', '/api/trips', {id: p.trip, launch_point: null})).status, 200); assert.ok(s.rows('trips')[0].terms_version);
    assert.equal((await p.call('DELETE', '/api/trips', {id: p.trip})).status, 409); await p.remove(p.trip);
    assert.deepEqual([bodies(s, 'alert_events')[0], bodies(s, 'delivery_receipts')[0]], [first, sent]); assert.deepEqual([...new Set(s.rows('kept_records').map(r => r.keep_until))], ['2031-04-03']);
  });
  await t.test('changed after the terms and never deleted: as long as the trip', async t => {
    const {s, p} = await failed(t); await p.call('PATCH', '/api/trips', {id: p.trip, launch_point: null});
    await prune(s.env, at('2031-04-03', '23:59')); assert.deepEqual(s.count('trips', 'kept_records'), [1, 2]); await prune(s.env, at('2031-04-04')); assert.deepEqual(s.count('trips', 'kept_records'), [0, 0]);
  });
  for (const how of ['90 days', 'trip', 'account']) await t.test(`never changed: gone with the trip, ${how}`, async t => {
    const {s, p} = await failed(t); s.sql.exec('DELETE FROM terms_acceptance');
    if (how === '90 days') { await prune(s.env, at(DAY) + 90 * DAYS); assert.deepEqual(s.count('trips', 'kept_records'), [1, 2]); await prune(s.env, at(DAY) + 91 * DAYS); }
    // Nothing stays, so nothing is asked.
    else assert.equal((await (how === 'trip' ? p.call('DELETE', '/api/trips', {id: p.trip}) : p.call('DELETE', '/api/privacy', {}))).status, 200);
    assert.deepEqual(s.count('trips', 'kept_records'), [0, 0]); if (how === 'account') assert.ok(!s.dump().includes(p.trip));
  });
  await t.test('its late answer after the deletion writes nothing', async t => {
    const s = world(t), {p, late, anew} = await twoAttempts(s); s.sql.exec('UPDATE trips SET terms_version=NULL'); assert.equal(s.count('kept_records')[0], 2);
    assert.equal((await p.call('DELETE', '/api/trips', {id: p.trip})).status, 200); await late(201); await anew(201); assert.deepEqual(s.count('kept_records', 'delivery_receipts'), [0, 0]);
  });
});

test('a trip deleted and then its account, or deleted twice, keeps the message that the watch ended and its receipt', async t => {
  for (const then of ['close', 'remove']) {
    const s = world(t), p = await s.watched('pat'); await p.remove(p.trip);
    const [stopped] = s.rows('alert_events'); assert.equal(stopped.kind, 'stopped');
    s.sql.prepare("INSERT INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at,http_status) VALUES('r-stop',?,'sub-pat','accepted','2027-04-02T20:00:00.000Z',201)").run(stopped.id);
    await p[then](p.trip);
    assert.deepEqual(s.count(...LIVE), [0, 0, 0], then);
    assert.deepEqual([bodies(s, 'alert_events').at(-1), bodies(s, 'delivery_receipts').at(-1)], [eventKept(stopped), {event_id: stopped.id, status: 'accepted', attempt_at: '2027-04-02T20:00:00.000Z', http_status: 201}], then);
    assert.equal(new Set(s.rows('kept_records').map(r => r.account + r.keep_until)).size, 1); if (then === 'remove') await p.close();
    assert.ok(!s.dump().includes('"pat"')); t.mock.timers.reset(); t.mock.restoreAll();
  }
});

test('nothing that belongs to an account is stored once the account is gone, for the whole list', async t => {
  const {SoftwareAuthenticator} = await import('./fixtures/software-authenticator.mjs'), {makeLink, addByLink, signInByLink} = await import('../server/email-sign-in.ts');
  const token = letter => /\/sign-in\/([0-9a-f]{64})/.exec(letter.text)[1], link = (s, account, email = 'pat@example.com') => makeLink(s.env, email, account, ORIGIN, 'en');
  const passkey = async (p, auth) => p.call('POST', '/api/auth/passkeys', {response: await auth.create((await p.call('POST', '/api/auth/passkeys/options', {})).data, ORIGIN)});
  const point = {lat: 35.31, lon: -120.91}, entry = {started_at: '2027-04-02T15:00:00Z', outcome: 'blank'};
  // What stores a row of each table: made ready first, then done while the account is deleted right before the row is written.
  const writes = {
    subscriptions: p => () => p.call('POST', '/api/subscription', {endpoint: 'https://fcm.googleapis.com/fcm/send/new', keys: {p256dh: 'k'.repeat(87), auth: 'a'.repeat(22)}}),
    comfort_feedback: p => () => p.call('POST', '/api/comfort', {region: 'morro-bay', rating: 5, phase: 'fishing'}),
    catch_log: p => () => p.call('POST', '/api/catch-log', entry),
    saved_spots: p => () => p.call('POST', '/api/spots', {...point, name: 'Spot nine'}),
    email_links: (_p, s) => () => link(s, 'pat', 'new@example.com'),
    account_email: async (_p, s) => { const made = token(await link(s, 'pat', 'new@example.com')); return () => addByLink(s.env, made, 'pat'); },
    passkeys: async p => { const auth = new SoftwareAuthenticator(), response = await auth.create((await p.call('POST', '/api/auth/passkeys/options', {})).data, ORIGIN); return () => p.call('POST', '/api/auth/passkeys', {response}); },
    sessions: async p => { const auth = new SoftwareAuthenticator(); assert.equal((await passkey(p, auth)).status, 201); const response = await auth.get((await p.call('POST', '/api/auth/login/options', {})).data, ORIGIN, {}); return () => p.call('POST', '/api/auth/login/verify', {response}); },
    auth_challenges: p => () => p.call('POST', '/api/auth/passkeys/options', {}),
    users: async (_p, s) => { const made = token(await link(s, null)); return () => signInByLink(s.env, made); },
  };
  assert.deepEqual(Object.keys(writes).sort(), Object.keys(records.GOES_WITH_ACCOUNT).sort(), 'every table of the list');
  for (const [table, ready] of Object.entries(writes)) for (const race of [false, true]) await t.test(`${table}, ${race ? 'the account is deleted first' : 'as usual'}`, async t => {
    const s = world(t), p = s.person('pat', {ticked: false}), run = await ready(p, s), {prepare, batch} = s.env.DB, insert = new RegExp(`^INSERT (?:OR \\w+ )?INTO ${table}\\b`), column = records.GOES_WITH_ACCOUNT[table], before = s.rows(table, `${column}='pat'`).length; let gone = !race;
    // As before, the concurrent deletion has its own DB handle, not the request under test.
    const first = async () => {
      if (gone) return;
      gone = true;
      const {same, closing} = await closingOf(s.env, 'pat', s.now);
      assert.equal(closing, null);
      assert.equal(await records.deleteAccount({prepare, batch}, 'pat', true, {same, now: s.now, closed: 'closed-' + crypto.randomUUID()}), true);
    };
    s.env.DB.prepare = q => { const statement = prepare(q); if (insert.test(q)) for (const how of ['run', 'first', 'all']) { const act = statement[how]; statement[how] = async function () { await first(); return act.call(this); }; } return statement; };
    s.env.DB.batch = async list => { if (list.some(q => insert.test(q.query))) await first(); return batch(list); };
    const answer = await run(); assert.ok(gone, 'the write was reached');
    const stored = s.rows(table, `${column}='pat'`).length;
    if (!race) { assert.equal(stored, ['account_email', 'users', 'sessions'].includes(table) ? 1 : before + 1); return; }
    assert.equal(stored, 0); assert.ok(!s.dump().includes('"pat"')); assert.ok(!answer || answer.status === 401 || answer.status === 400, 'and he is not told that it was: ' + JSON.stringify(answer));
  });
  // The next insert somebody writes: with the account in the same statement, unless it makes a new account.
  const bare = readdirSync(new URL('../server', import.meta.url), {recursive: true}).filter(f => f.endsWith('.ts')).flatMap(f => [...readFileSync(new URL('../server/' + f, import.meta.url), 'utf8').matchAll(/INSERT (?:OR \w+ )?INTO (\w+)\b.*/g)].filter(m => Object.hasOwn(records.GOES_WITH_ACCOUNT, m[1]) && !/FROM users WHERE id=\?|\$\{THERE\}/.test(m[0])).map(m => `${f} ${m[1]}`));
  assert.deepEqual(bare.sort(), ['auth.ts users', 'email-sign-in.ts account_email', 'email-sign-in.ts users']);
});

test('a log entry does not point at a trip that was deleted while it was sent', async t => {
  const s = world(t), p = await s.watched('pat'), {prepare} = s.env.DB, entry = {started_at: '2027-04-02T15:00:00Z', outcome: 'blank'}, made = (await p.call('POST', '/api/catch-log', entry)).data.id;
  // #5097: a missing target is 404 on either write. Only a concurrent edit with a valid target is 409.
  for (const [method, path, sent, begins] of [['POST', '/api/catch-log', {...entry, trip_id: p.trip}, 'INSERT INTO catch_log'], ['PATCH', '/api/catch-log/' + made, {trip_id: p.trip}, 'UPDATE catch_log']]) {
    const row = s.rows('trips')[0]; let waiting = true;
    const cut = act => async function () { if (waiting) { waiting = false; s.sql.exec('DELETE FROM trips'); } return act.call(this); };
    s.env.DB.prepare = q => { const statement = prepare(q); if (q.startsWith(begins)) { statement.run = cut(statement.run); statement.first = cut(statement.first); } return statement; };
    assert.equal((await p.call(method, path, sent)).status, 404, method); assert.ok(!waiting); s.env.DB.prepare = prepare;
    assert.deepEqual(s.rows('catch_log').map(r => r.trip_id), [null]);
    s.sql.prepare(`INSERT INTO trips(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  }
  assert.equal((await p.call('PATCH', '/api/catch-log/' + made, {trip_id: p.trip})).status, 200);
});

test('the closing is stored as a day, and no exact time of it is anywhere', async t => {
  const s = world(t), admin = s.person('admin', {role: 'admin'}), p = await s.watched('pat'), other = await p.save({date: '2027-04-04'}); await s.tick(s.now + 15 * 60000);
  await hold(admin, {account: 'pat'}); await p.remove(other); s.set(Date.parse('2027-04-02T21:43:17.123Z')); await p.close();
  const left = s.dump(); for (const exact of ['T21:43', String(s.now).slice(0, 8), String(Math.floor(s.now / 1000))]) assert.ok(!left.includes(exact), exact);
  assert.deepEqual(s.rows('terms_acceptance').map(r => r.closed_at), ['2027-04-02']);
  await lift(admin, s.rows('incident_holds')[0]); s.sql.exec('DELETE FROM kept_records');
  await prune(s.env, at('2031-04-02', '23:59')); assert.equal(s.count('terms_acceptance')[0], 1); await prune(s.env, at('2031-04-03', '00:01')); assert.equal(s.count('terms_acceptance')[0], 0);
});

test('the boat\'s name goes out of every message, whatever it was called then', async t => {
  const NASTY = 'Carol · chop limit 9.9 ft for this boat. · Boat: Dee · x', gone = (s, where) => { for (const name of ['Carol', 'Dee', '9.9 ft', 'Second Sue']) assert.ok(!s.dump().includes(name), `${name}: ${where}`); };
  for (const how of ['remove', 'close', 'prune']) await t.test(how, async t => {
    const s = world(t), p = await s.watched('pat', {...LEGACY_BOAT, boat: {name: NASTY, sea: 1.2, wind: 1.1, chop_period: 5}});
    s.sql.exec("UPDATE trips SET boat_name='Second Sue'"); s.wind = () => 30; await s.tick(s.now + 45 * 60000);
    s.sql.exec('UPDATE trips SET boat_name=NULL'); s.wind = () => 5; await s.tick(s.now + 45 * 60000);
    const told = s.rows('alert_events'); assert.equal(told.length, 3); assert.ok(told[0].message.includes(`Boat: ${NASTY} · chop`) && told[1].message.includes('Boat: Second Sue ·'));
    if (how === 'prune') await prune(s.env, at(DAY) + 91 * DAYS); else await p[how](p.trip);
    const kept = how === 'prune' ? s.rows('alert_events').map(e => e.message) : bodies(s, 'alert_events').map(e => e.message);
    assert.deepEqual(kept, told.map(e => nameless(e.message)), 'and nothing else changes'); assert.ok(kept.every(m => m.includes('\nBoat: saved boat · chop limit 1.2 ft for this boat.\n'))); gone(s, how);
  });
  await t.test('a boat line in other words, and a message without one', async t => {
    const s = world(t), p = await s.watched('pat', {boat: null}), write = s.sql.prepare("INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at) VALUES(?,?,'pat','update',?,'2027-04-02T20:00:00.000Z')");
    write.run('a', p.trip, 'Trip update\nBoat: Carol'); write.run('b', p.trip, 'Boat: Dee'); write.run('c', p.trip, 'No boat: nothing to take out · really');
    await p.close(); gone(s, 'other words'); assert.deepEqual(bodies(s, 'alert_events').map(e => e.message).slice(1), ['Trip update\nBoat: saved boat', 'Boat: saved boat', 'No boat: nothing to take out · really']);
  });
});

test('the holds open for an admin while the advisor and the fleet are off, and nothing else does', async t => {
  const s = world(t), admin = s.person('admin', {role: 'admin'}), p = await s.watched('pat'); delete s.env.FLEET_ENABLED;
  const h = await hold(admin, {trip: p.trip}); assert.equal((await admin.call('GET', '/api/admin/holds')).data.holds.length, 1); await lift(admin, h);
  assert.equal((await admin.call('GET', '/admin')).status, 302);
  for (const path of ['/api/admin/reviews', '/api/admin/health', '/api/admin/boats', '/api/admin/rules', '/api/admin/funnel', '/api/admin/fleet/capability', '/api/admin/fleet/vessels', '/api/admin/holdsx', '/api/fleet/map/ports']) assert.equal((await admin.call('GET', path)).status, 404, path);
  for (const path of ['/admin', '/admin.html', '/api/admin/holds']) assert.equal((await p.call('GET', path)).status, 404, path);
  const {visibleViews, shownRoute, routeOf} = await import('../web/admin/route.ts'), off = {advisor: false, fleet: false, holds: true};
  assert.deepEqual(visibleViews(off), ['holds']); assert.deepEqual(['', '#queue', '#holds'].map(hash => shownRoute(routeOf(hash), off)?.view), ['holds', 'holds', 'holds']);
  const fleet = visibleViews({advisor: false, fleet: true}); assert.deepEqual([fleet[0], fleet.at(-1)], ['fleet-review', 'holds']); assert.equal(visibleViews({advisor: true, fleet: true}).filter(v => v === 'holds').length, 1);
});

test('the server refuses a deletion that leaves a record until he has confirmed it, also when his list is old', async t => {
  const s = world(t), admin = s.person('admin', {role: 'admin'}), p = await s.watched('pat'), early = await p.save({date: '2027-04-20'}), held = await p.save({date: '2027-04-21'});
  const refused = async (path, sent, who = p) => { const before = s.dump(), r = await who.call('DELETE', path, sent); assert.deepEqual([r.status, r.data.record_stays, typeof r.data.error], [409, true, 'string'], r.text); assert.equal(s.dump(), before); };
  for (const sent of [{id: p.trip}, {id: p.trip, confirmed: false}, {id: p.trip, confirmed: 'yes'}]) await refused('/api/trips', sent);
  await hold(admin, {trip: held}); await refused('/api/trips', {id: held});
  for (const sent of [undefined, {}, {confirmed: 1}]) await refused('/api/privacy', sent);
  // Checked between the question and the answer: after the server looked, before it deletes.
  const {batch} = s.env.DB; let waiting = true;
  s.env.DB.batch = list => { if (waiting && list.some(q => q.query.startsWith('DELETE FROM trips'))) { waiting = false; s.sql.prepare("UPDATE trips SET last_assessment='{}' WHERE id=?").run(early); } return batch(list); };
  const r = await p.call('DELETE', '/api/trips', {id: early}); assert.ok(!waiting); assert.deepEqual([r.status, r.data.record_stays], [409, true]); assert.equal(s.rows('trips', 'id=?', early).length, 1); s.env.DB.batch = batch;
  s.sql.prepare('UPDATE trips SET last_assessment=NULL WHERE id=?').run(early); assert.equal((await p.call('DELETE', '/api/trips', {id: early})).status, 200, 'nothing stays, so nothing is asked');
  assert.equal((await p.call('DELETE', '/api/trips', {id: 'nothing'})).status, 200);
  await p.remove(p.trip); await p.close(); assert.deepEqual(s.rows('users').map(u => u.id), ['admin']);
  // The tick alone is a record too.
  const r2 = s.person('rae'); await refused('/api/privacy', {}, r2); await r2.close();
  // An account without a tick, a checked trip or a hold leaves nothing. One with a hold on it does.
  const q = s.person('quinn', {ticked: false}); s.old('quinn'); const h = await hold(admin, {account: 'quinn'}); await refused('/api/privacy', {}, q); await lift(admin, h);
  assert.equal((await q.call('DELETE', '/api/privacy')).status, 200); assert.ok(!s.rows('users').some(u => u.id === 'quinn'));
});

test('member attempts follow their checked trip, not the payment or delivery identifiers', async t => {
  for (const how of ['remove', 'close', 'prune']) await t.test(how, async t => {
    const s = world(t), p = s.person('pat'), trip = await p.save(), when = FRIDAY + 123;
    const insert = s.sql.prepare(`INSERT INTO trip_message(id,owner,trip_id,key,try,kind,at,email,email_id,text_id,segments,found)
      VALUES(?, 'pat', ?, 'private-key', 1, ?, ?, 'accepted', 'private-mail', 'private-sms', 1, ?)`);
    insert.run('attempt', trip, 'first', when, JSON.stringify({assessment: {status: 'above'}, boat_name: BOAT, link: NOTE}));
    const list = await p.call('GET', '/api/trips');
    assert.equal(list.data.trips[0].record_stays, true, 'member check alone proves the trip was checked');
    if (how === 'prune') {
      await prune(s.env, at('2031-04-03')); assert.equal(s.rows('trip_message').length, 1);
      await prune(s.env, at('2031-04-04')); assert.deepEqual(s.count('trip_message', 'trips'), [0, 0]); return;
    }
    if (how === 'remove') {
      assert.equal((await p.call('DELETE', '/api/trips', {id: trip})).status, 409);
      await p.remove(trip);
      const data = (await p.call('GET', '/api/privacy')).data;
      assert.equal(data.records.filter(r => r.source === 'trip_message').length, 1);
      // A post-deletion stop is copied once at the 90-day cutoff, not before.
      insert.run('stop', trip, 'stopped', when, 'null');
      await prune(s.env, when + 90 * DAYS); assert.equal(s.rows('trip_message').length, 1);
      await prune(s.env, when + 90 * DAYS + 1); assert.equal(s.rows('trip_message').length, 0);
    }
    await p.close();
    const archive = s.kept('trip_message');
    assert.deepEqual(archive.map(r => r.body.kind).sort(), how === 'remove' ? ['first', 'stopped'] : ['first']);
    const first = archive.find(r => r.body.kind === 'first');
    assert.equal(first.body.at, new Date(when).toISOString()); assert.equal(first.body.email, 'accepted');
    assert.equal(first.body.assessment.status, 'above'); assert.equal(first.keep_until, '2031-04-03');
    assert.equal(first.account, s.kept('trips')[0].account); assert.match(first.account, /^closed-/);
    assert.equal(s.rows('trip_message').length, 0);
    for (const secret of ['private-key', 'private-mail', 'private-sms', BOAT, NOTE]) assert.ok(!s.dump().includes(secret), secret);
    await prune(s.env, at('2031-04-04')); assert.equal(s.kept('trip_message').length, 0);
  });
});

test('member text usage survives removal until cleanup; a stop alone does not prove a check', async t => {
  const s = world(t), p = s.person('pat'), trip = await p.save(), other = s.person('quinn');
  const insert = s.sql.prepare(`INSERT INTO trip_message(id,owner,trip_id,key,try,kind,at,text,text_id,segments,found)
    VALUES(?, 'pat', ?, 'routing', 1, ?, ?, 'accepted', 'provider-ref', 2, 'null')`);
  insert.run('stop', trip, 'stopped', FRIDAY);
  assert.equal((await p.call('GET', '/api/trips')).data.trips[0].record_stays, false);
  insert.run('first', trip, 'first', FRIDAY);
  await p.remove(trip);
  assert.deepEqual(s.count('trip_message'), [2]); assert.equal(s.kept('trip_message').length, 0);
  const exported = await p.call('GET', '/api/privacy');
  assert.deepEqual(exported.data.trip_messages.map(r => [r.trip_id, r.kind, r.segments]), [[trip, 'stopped', 2], [trip, 'first', 2]]);
  assert.ok(!exported.text.includes('provider-ref')); assert.ok(!exported.text.includes('routing'));
  assert.ok(!(await other.call('GET', '/api/privacy')).text.includes(trip));
  await prune(s.env, FRIDAY + 91 * DAYS); await prune(s.env, FRIDAY + 92 * DAYS);
  assert.deepEqual(s.count('trip_message'), [0]); assert.equal(s.kept('trip_message').length, 2);
  await p.close(); assert.equal(s.kept('trip_message').length, 2);
});

test('every table of the migrated database is in one list', t => {
  const s = world(t), listed = [...records.OWN_RULES, ...records.TRIP_RECORDS.map(r => r.table), ...records.ACCOUNT_RECORDS.map(r => r.table), ...Object.keys(records.GOES_WITH_ACCOUNT), ...Object.keys(records.NOTHING_OF_AN_ACCOUNT)];
  assert.equal(new Set(listed).size, listed.length, 'a table is in one list');
  const tables = () => s.sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name), missing = () => tables().filter(name => !listed.includes(name));
  assert.deepEqual(missing(), [], 'add the table to a list in server/records.ts'); assert.deepEqual(listed.filter(name => !tables().includes(name)), []);
  // Whatever its column is called, and whether or not db/schema.ts knows it.
  s.sql.exec('CREATE TABLE club (id TEXT PRIMARY KEY, member_id TEXT REFERENCES users(id)); CREATE TABLE note (id TEXT PRIMARY KEY)'); assert.deepEqual(missing(), ['club', 'note']);
  for (const [name, why] of Object.entries(records.NOTHING_OF_AN_ACCOUNT)) assert.ok(why.length > 8 && why.length < 90, name);
  // A table of that list that gets an account's column later belongs in another one.
  const accounts = Object.keys(records.NOTHING_OF_AN_ACCOUNT).flatMap(name => s.sql.prepare(`PRAGMA table_info(${name})`).all().filter(c => ['owner', 'account', 'user_id', 'page_id'].includes(c.name)).map(c => `${name}.${c.name}`));
  assert.deepEqual(accounts, ['fleet_operators.user_id'], 'which nothing fills yet');
  assert.throws(() => records.object(Object.fromEntries(Array.from({length: 17}, (_, i) => ['c' + i, 'x']))), /16/, 'D1 allows 32 arguments');
});

test('the migration only adds: no row that was there changes, and none is kept longer for it', () => {
  const sql = readFileSync(new URL('../drizzle/0032_kept_records.sql', import.meta.url), 'utf8');
  for (const statement of sql.split('--> statement-breakpoint')) assert.match(statement.trim(), /^(?:CREATE TABLE|CREATE INDEX|ALTER TABLE `trips` ADD `terms_version` text;$)/);
});
