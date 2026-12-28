// K-11: what a saved trip is covered by, the free limits and the offer. The real Worker app, cron, queue and checks on a memory database (tests/helpers/trip-clock.mjs),
// with made-up people, made-up senders and made-up prices. Nothing leaves the process.
import assert from 'node:assert/strict';
import test from 'node:test';
import {bars, clock, HOUR, MINUTE, notice, TICK} from './helpers/trip-clock.mjs';
import {withSessions} from './fixtures/test-sessions.mjs';

const {app} = await import('../server/app.ts');
const {plugs} = await import('../server/trip-plugs.ts');
const {useBucket} = await import('../server/feeds.ts');
const {limitsFrom} = await import('../server/cover.ts');
const {offerTerms} = await import('../server/offer.ts');
const {prune, checkTrips, tripSpan} = await import('../server/trips.ts');

const at = (date, hour, minute = 0, zone = '-07:00') => Date.parse(`${date}T00:00:00${zone}`) + hour * HOUR + minute * MINUTE;
const FROM = '2027-02-01T00:00-08:00', THU = '2027-04-01', FRI = '2027-04-02', SAT = '2027-04-03', SUN = '2027-04-04', NEXT = '2027-04-10', ZONE = 'PZZ645';
const OWN = {region: 'morro-bay', travel_mode: 'boat', point: 'central', species: 'reef', start_hour: 6, end_hour: 13, launch_point: 'morro-bay-public-launch', boat_length_ft: 18, morning_hour: 4, wind_limit: 12, gust_limit: 18, sea_limit: 6, chop_limit: null};
const PLAIN = {...OWN, boat_length_ft: null, morning_hour: null, wind_limit: null, gust_limit: null, sea_limit: null};
const KINDS = {boat: OWN, 'boat, no limit': {...PLAIN, travel_mode: 'boat', boat_length_ft: 18}, ...Object.fromEntries(['kayak', 'shore', 'dive', 'charter'].map(travel_mode => [travel_mode, {...PLAIN, travel_mode, launch_point: null}]))};
// Made-up prices, and nothing else.
const TERMS = [{plan: 'founding', price: 77, ends: '2028-05-31', from: '2027-02-20', until: '2027-04-30'}, {plan: 'annual', price: 88.5, ends: 'P12M', from: '2027-05-01', until: null}, {plan: 'pass', price: 11, ends: 'P90D', from: '2027-04-02', until: null}];
/** The whole setting with these plans. `offerTerms` and the pages read nothing else. */
const setting = (plans, more = {}) => JSON.stringify({opens: '2027-02-01T09:00-08:00', seats: 7, tell_at: 6, full_refund_until: '2027-05-31', plans, ...more});
const RESULT = /within|above|close to|\bknots?\b|\b\d+(\.\d)? kt\b|can't call/i;

function world(t, start, {limits = FROM, offer = null, seats = true} = {}) {
  const s = clock(t, start), before = {...plugs}, worker = withSessions({fetch: (request, env) => app.fetch(request, env)});
  t.after(() => Object.assign(plugs, before));
  useBucket(s.env);
  Object.assign(s.env, {IDENTITY_PROVIDER: 'skippercast'}, limits === null ? {} : {TRIP_LIMITS_FROM: limits}, offer ? {TRIP_OFFER: setting(offer)} : {});
  Object.assign(plugs, {consent: offer ? {path: '/consent', seats: async () => seats} : null, waitMs: 20});
  s.mail = [];
  s.sender = {async send(env, message) { s.mail.push({at: s.now, ...message}); return {status: 'accepted', id: 'made-up-' + s.mail.length}; }};
  s.person = (owner, created = '2027-02-15T12:00:00.000Z') => { s.sql.prepare('INSERT INTO users(id,created_at) VALUES(?,?)').run(owner, created); return owner; };
  s.call = async (owner, method, path, body, headers = {}) => {
    const form = body instanceof URLSearchParams;
    const r = await worker.fetch(new Request('https://skippercast.com' + path, {method, redirect: 'manual', headers: {...owner ? {'x-test-owner': owner} : {}, Origin: 'https://skippercast.com', 'Sec-Fetch-Site': 'same-origin', ...body ? {'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json'} : {}, ...headers}, ...body ? {body: form ? String(body) : JSON.stringify(body)} : {}}), s.env);
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* a page */ }
    return {status: r.status, text, json, to: r.headers.get('Location')};
  };
  /** As the form does it: he was told of his free watched trip, unless `extra` says something else. `carries: undefined` is a save that says nothing, as the planner's. */
  s.save = (owner, date, extra = {}, kind = OWN) => s.call(owner, 'POST', '/api/trips', {...kind, date, carries: 'first', ...extra});
  s.patch = (owner, id, more) => s.call(owner, 'PATCH', '/api/trips', {id, ...more});
  /** Once, right before the batch with a statement like `which` is written: `act`. What the request has read by then is old. */
  s.midway = (which, act) => {
    const {DB} = s.env; let done = false;
    s.env.DB = {...DB, prepare: q => DB.prepare(q), batch: async list => { if (!done && list.some(one => which.test(one.query))) { done = true; await act(); } return DB.batch(list); }};
  };
  s.list = async owner => (await s.call(owner, 'GET', '/api/trips')).json;
  s.cover = async (owner, id) => (await s.list(owner)).trips.find(trip => trip.id === id)?.cover;
  /** The next `n` saves all read before any of them writes. */
  s.together = n => {
    const {DB} = s.env, waiting = [];
    s.env.DB = {...DB, prepare: q => DB.prepare(q), batch: async list => {
      if (list.some(one => /^INSERT INTO trips/.test(one.query)) && waiting.length < n) await new Promise(go => { waiting.push(go); if (waiting.length === n) waiting.forEach(one => one()); });
      return DB.batch(list);
    }};
  };
  s.remove = (owner, id) => s.call(owner, 'DELETE', '/api/trips', {id});
  s.first = owner => { const row = s.sql.prepare('SELECT * FROM free_trip WHERE owner=?').get(owner); return row && {...row}; };
  s.kinds = owner => s.sql.prepare('SELECT trip_id,kind,found FROM trip_message WHERE owner=? ORDER BY at,rowid').all(owner);
  return s;
}
const saved = r => { assert.equal(r.status, 201, r.text); return r.json.id; };
const KNOWS = {carries: 'warnings'}, KNOWS_END = last_day => ({carries: 'ends', last_day});

// ---- the spec's checks ---------------------------------------------------------------------------------------------------

test('1. The first trip of a new account is watched in full; the second carries only official warnings and "could not check", and says so before it is saved. Accounts from before January 1, 2027 keep everything through December 31, 2027.', async t => {
  await t.test('a new account, on the phone', async t => {
    const s = world(t, at(THU, 12)); s.person('pat'); s.phone('pat');
    assert.deepEqual((await s.list('pat')).next_trip, {cover: 'first free trip', in_the_way: []});
    const one = saved(await s.save('pat', SAT));
    assert.deepEqual((await s.list('pat')).next_trip, {cover: 'free', in_the_way: []}, 'said before the second one is saved');
    const silent = await s.save('pat', SUN);
    assert.equal(silent.status, 409); assert.equal(silent.json.carries, 'warnings'); assert.match(silent.json.error, /only official warnings/);
    assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM trips').get().n, 1, 'nothing is saved until he was told');
    const answer = await s.save('pat', SUN, KNOWS), two = saved(answer); assert.equal(answer.json.cover, 'free');
    s.wind = () => 9;
    await s.run(at(SUN, 14), now => {
      if (now >= at(SAT, 3)) s.wind = () => 17;                                             // over his limit: only the first trip hears it
      s.deaf = now >= at(SAT, 8) && now < at(SAT, 9) ? new Set([ZONE]) : new Set();         // the alerts can't be read
      s.alerts = now >= at(SAT, 15) ? {[ZONE]: [notice('Small Craft Advisory', ZONE, at(SUN, 7), at(SUN, 20))]} : {};
      s.bar = now >= at(SAT, 20) ? bars(at(SAT, 20), 'Restricted', '20 ft') : undefined;
    });
    const rows = s.kinds('pat'), of = id => rows.filter(r => r.trip_id === id).map(r => r.kind);
    assert.deepEqual(of(one).slice(0, 4), ['first', 'evening', 'worse', 'morning']);
    assert.deepEqual(of(two), ['first', 'could-not-check', 'resumed', 'warning', 'evening', 'restriction']);
    for (const r of rows) assert.equal(JSON.parse(r.found).warningsOnly === true, r.trip_id === two);
    assert.equal(s.said('pat').length, 0, 'the schedule alone speaks');
  });
  await t.test('an account of December 31, 2026, 11:59 pm Pacific, and one of midnight', async t => {
    const s = world(t, at(THU, 12)); s.person('old', '2027-01-01T07:59:59.999Z'); s.person('new', '2027-01-01T08:00:00.000Z');
    for (const date of [FRI, SAT, SUN]) { const r = await s.save('old', date); saved(r); assert.equal(r.json.cover, 'exempt'); }
    assert.equal(s.first('old'), undefined, 'and nothing free is used up');
    saved(await s.save('new', FRI)); assert.equal((await s.save('new', SAT)).status, 409);
  });
  await t.test('through December 31, 2027, Pacific', async t => {
    const s = world(t, at('2027-12-31', 23, 59, '-08:00')); s.person('old', '2026-11-05T00:00:00.000Z');
    const ids = []; for (const date of ['2028-01-02', '2028-01-03', '2028-01-04']) { assert.equal((await s.save('old', date)).status, 409, 'not before he was told'); ids.push(saved(await s.save('old', date, KNOWS_END('2027-12-31')))); }
    assert.deepEqual((await s.list('old')).next_trip, {cover: 'exempt', in_the_way: [], last_day: '2027-12-31'});
    assert.deepEqual((await s.list('old')).trips.map(trip => trip.cover), ['exempt', 'exempt', 'exempt']);
    s.set(at('2028-01-01', 0, 0, '-08:00'));
    const list = await s.list('old');
    assert.deepEqual(Object.fromEntries(list.trips.map(trip => [trip.date, trip.cover])), {'2028-01-02': 'free', '2028-01-03': 'unwatched', '2028-01-04': 'unwatched'}, 'his next trip on the free rules, the rest kept unwatched');
    assert.equal(list.next_trip.cover, 'first free trip', 'he never used his free trip');
  });
});

test('2. The offer never shows to a numbers-only rider, an exempt account or a member; "Not now" shows the pass from its first day of sale only.', async t => {
  // Every day of sale is in the setting; here made-up ones.
  const s = world(t, at(THU, 12), {offer: TERMS});
  const base = plugs.memberOf; plugs.memberOf = async (env, owner) => owner === 'member' ? {channels: ['push'], anyHour: false, plan: 'paying', since: 0} : null; t.after(() => { plugs.memberOf = base; });
  s.person('old', '2026-12-31T00:00:00.000Z'); for (const owner of ['member', 'pat', 'rider']) s.person(owner);
  for (const owner of ['old', 'member']) for (const date of [SAT, SUN]) {
    const r = await s.save(owner, date, KNOWS); saved(r); assert.equal(r.json.offer, undefined);
    const page = await s.call(owner, 'GET', `/offer?trip=${r.json.id}`); assert.equal(page.status, 404); assert.doesNotMatch(page.text, /\$/);
  }
  for (const [name, kind] of Object.entries(KINDS)) if (name !== 'boat') for (const owner of ['rider', 'pat', 'old', 'member']) {
    const r = await s.save(owner, NEXT, {}, kind); saved(r); assert.equal(r.json.offer, undefined, name);
    for (const path of ['/offer', '/offer/why', '/offer/pass']) assert.equal((await s.call(owner, 'GET', `${path}?trip=${r.json.id}`)).status, 404, `${owner}, ${name}`);
    assert.equal((await s.call(owner, 'POST', '/offer/not-now', new URLSearchParams({trip: r.json.id}))).status, 404);
  }
  const one = await s.save('pat', SAT); saved(one); assert.equal(one.json.offer, undefined, 'not at the first, free one');
  const two = await s.save('pat', SUN, KNOWS), id = saved(two); assert.equal(two.json.offer, id);
  const page = await s.call('pat', 'GET', `/offer?trip=${id}`); assert.equal(page.status, 200);
  assert.match(page.text, /\$77, once\./); assert.match(page.text, /through May 31, 2028\. It never renews/); assert.doesNotMatch(page.text, /\$11|the pass/i);
  assert.equal((await s.call('pat', 'GET', `/offer/pass?trip=${id}`)).to, `/offer?trip=${id}&lang=en`, 'the pass only after "Not now"');
  assert.equal((await s.call('pat', 'POST', '/offer/not-now', new URLSearchParams({trip: id}))).to, `/offer/why?trip=${id}&lang=en`);
  const before = await s.call('pat', 'GET', `/offer/pass?trip=${id}`); assert.match(before.text, /Your trip stays as it is/); assert.doesNotMatch(before.text, /\$/);
  s.set(at(FRI, 0)); assert.match((await s.call('pat', 'GET', `/offer/pass?trip=${id}`)).text, /\$11, once\.<\/strong> It covers 90 days\. It never renews/);
});

// ---- who gets what --------------------------------------------------------------------------------------------------------

test('every kind of person with every kind of trip', async t => {
  const s = world(t, at(THU, 12), {offer: TERMS});
  plugs.memberOf = async (env, owner) => owner.startsWith('member') ? {channels: ['push'], anyHour: false, plan: 'paying', since: 0} : null;
  const want = {'new': ['first free trip', false], 'used his free trip': ['free', true], exempt: ['exempt', false], member: ['member', false], 'cover ended': ['first free trip', false]};
  for (const [who, [cover, offered]] of Object.entries(want)) for (const [name, kind] of Object.entries(KINDS)) {
    const owner = `${who}, ${name}`; s.person(owner, who === 'exempt' ? '2026-10-01T00:00:00.000Z' : undefined);
    if (who === 'used his free trip') saved(await s.save(owner, FRI));
    const r = await s.save(owner, SAT, offered ? KNOWS : {}, kind); saved(r);
    assert.equal(r.json.cover, name === 'boat' ? cover : 'numbers only', owner);
    assert.equal(r.json.offer !== undefined, name === 'boat' && offered, owner);
    assert.equal(await s.cover(owner, r.json.id), r.json.cover, owner);
    if (name !== 'boat') assert.equal(s.first(owner)?.trip_id === r.json.id, false, 'a trip with numbers only uses up nothing');
  }
});

test('a claim from the browser changes nothing', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); saved(await s.save('pat', SAT));
  const forged = {membership: 'paying', cover: 'member', member: true, exempt: true, created_at: '2026-01-01T00:00:00.000Z', id: 'mine', owner: 'old', given: 1, began_at: null, free_trip: true};
  for (const carries of ['everything', 'first free trip', true, 1, null]) assert.equal((await s.save('pat', SUN, {...forged, carries})).status, 409);
  const r = await s.save('pat', SUN, {...forged, ...KNOWS}); assert.equal(r.json.cover, 'free'); assert.notEqual(r.json.id, 'mine');
  assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM trips WHERE owner=? AND created_at>?').get('pat', '2027').n, 2);
  for (const replace of ['x', [1], [''], {}, Array(21).fill('a')]) assert.equal((await s.save('pat', NEXT, {...KNOWS, replace})).status, 400);
});

// ---- the switch ------------------------------------------------------------------------------------------------------------

test('without the setting, before its moment, or with one that can\'t be read, everything is as it was', async t => {
  for (const limits of [null, '', ' ', '2027-04-01', '1 April 2027', '2027-13-01T00:00Z', '2027-02-01T00:00', 'true', '2027-04-01T12:01-07:00']) await t.test(String(limits), async t => {
    const s = world(t, at(THU, 12), {limits, offer: TERMS}); s.person('pat');
    for (const date of [SAT, SUN, NEXT]) { const r = await s.save('pat', date); saved(r); assert.deepEqual(Object.keys(r.json), ['id']); }
    const list = await s.list('pat'); assert.deepEqual(Object.keys(list).sort(), ['events', 'records_stay', 'trips']); assert.ok(list.trips.every(trip => !('cover' in trip)));
    assert.equal(s.first('pat'), undefined);
    assert.equal((await s.call('pat', 'GET', `/offer?trip=${list.trips[0].id}`)).status, 404);
    s.phone('pat'); await s.tick(at(THU, 12, 0)); assert.equal(s.kinds('pat').length, 0); assert.match(s.said('pat')[0].message, /Saved-trip assessment/);
  });
  assert.equal(limitsFrom({TRIP_LIMITS_FROM: '2027-02-01T00:00-08:00'}, at(THU, 1)), '2027-02-01T08:00:00.000Z');
});

test('a trip from before the switch keeps the checks it had until it is over, and is in nobody\'s way', async t => {
  const limits = '2027-04-01T12:00-07:00', s = world(t, at(THU, 11, 59), {limits}); s.person('pat'); s.phone('pat');
  const old = [saved(await s.save('pat', SAT)), saved(await s.save('pat', SAT, {start_hour: 8}))];
  s.set(at(THU, 12));
  const r = await s.save('pat', SAT, {start_hour: 9}); saved(r); assert.equal(r.json.cover, 'first free trip'); saved(await s.save('pat', SUN, KNOWS));
  for (const id of old) assert.equal(await s.cover('pat', id), 'as before');
  s.wind = () => 9; await s.run(at(SAT, 14));
  for (const id of old) {
    assert.equal(s.kinds('pat').filter(m => m.trip_id === id).length, 0);
    const said = s.sql.prepare('SELECT kind,message FROM alert_events WHERE trip_id=? ORDER BY created_at').all(id);
    assert.deepEqual(said.map(e => e.kind), ['initial', 'final']); assert.ok(said.every(e => /^within limits/m.test(e.message)), 'in full');
  }
  assert.ok(s.kinds('pat').some(m => m.trip_id === r.json.id));
});

// ---- the free first trip ---------------------------------------------------------------------------------------------------

test('the free trip comes back when its trip goes before the first check, and not after it', async t => {
  for (const [name, phone] of [['with a phone', true], ['in the app alone', false]]) await t.test(name, async t => {
    const s = world(t, at(THU, 5)); s.person('pat'); if (phone) s.phone('pat');
    const one = saved(await s.save('pat', NEXT)); await s.tick(at(THU, 5, 15));
    assert.equal(s.first('pat').began_at, null, 'more than 72 hours ahead nothing is checked');
    await s.remove('pat', one); assert.equal((await s.list('pat')).next_trip.cover, 'first free trip');
    const two = saved(await s.save('pat', SAT)); assert.equal(s.first('pat').trip_id, two);
    await s.tick(at(THU, 5, 30)); assert.ok(s.first('pat').began_at, 'not yet launch minus 72 hours: the check of a trip two days ahead has begun it');
    await s.remove('pat', two); await prune(s.env, at('2027-09-01', 0));
    assert.equal((await s.list('pat')).next_trip.cover, 'free'); assert.equal((await s.save('pat', SUN)).status, 409);
    assert.equal(s.first('pat').trip_id, two, 'the account keeps it, whatever is deleted');
  });
  await t.test('a watch that was stopped before its first check gives it back too', async t => {
    const s = world(t, at(THU, 5)); s.person('pat'); const id = saved(await s.save('pat', NEXT));
    s.sql.prepare("UPDATE trips SET enabled=0 WHERE id=?").run(id);
    assert.equal((await s.save('pat', SUN)).json.cover, 'first free trip');
  });
  await t.test('his other account data goes with the account', async t => {
    const s = world(t, at(THU, 5)); s.person('pat'); saved(await s.save('pat', SAT));
    assert.ok((await s.call('pat', 'GET', '/api/privacy')).json.free_trip.trip_id);
    const refused = await s.call('pat', 'DELETE', '/api/privacy');
    assert.equal(refused.status, 409); assert.equal(refused.json.record_stays, true); assert.ok(s.first('pat'));
    assert.equal((await s.call('pat', 'DELETE', '/api/privacy', {confirmed: true})).status, 200); assert.equal(s.first('pat'), undefined);
  });
});

test('two saves at once: one gets the free trip, and one the place after it', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); s.together(2);
  const both = await Promise.all([s.save('pat', SAT), s.save('pat', SUN)]);
  assert.deepEqual(both.map(r => r.status).sort(), [201, 409]);
  s.person('ann'); s.together(4); const all = await Promise.all([SAT, SUN, NEXT, FRI].map(date => s.save('ann', date)));
  assert.deepEqual(all.map(r => r.json.cover ?? r.status).sort(), [409, 409, 409, 'first free trip']);
  s.together(3); const more = await Promise.all([SAT, SUN, NEXT].map(date => s.save('ann', date, KNOWS))); assert.deepEqual(more.map(r => r.json.cover ?? r.status).sort(), [409, 409, 'free']);
  assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM trips WHERE owner='ann'").get().n, 2);
  assert.equal(all.find(r => r.json.cover === 'first free trip').json.id, s.first('ann').trip_id);
});

test('a second trip with warnings only is refused while the first is ahead; the answer names it and it can be replaced', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); s.person('ann'); const free = saved(await s.save('pat', FRI));
  const hers = saved(await s.save('ann', FRI)), one = saved(await s.save('pat', SAT, KNOWS));
  // A stale link under someone else's account must survive even if its trip id matches.
  const link = s.sql.prepare("INSERT INTO catch_log(id,owner,trip_id,started_at,outcome,created_at) VALUES(?,?,?,?,'blank',?)");
  for (const [id, owner, trip] of [['a', 'pat', one], ['b', 'ann', one], ['c', 'pat', free]]) link.run(id, owner, trip, SAT, SAT);
  const links = () => s.sql.prepare('SELECT trip_id FROM catch_log ORDER BY id').all().map(row => row.trip_id);
  const no = await s.save('pat', SUN, KNOWS); assert.equal(no.status, 409); assert.deepEqual(no.json.in_the_way, [one]);
  assert.deepEqual((await s.list('pat')).next_trip, {cover: 'free', in_the_way: [one]});
  // Not told, someone else's, or not in the way: nothing goes and nothing is saved.
  assert.equal((await s.save('pat', SUN, {replace: [one]})).status, 409); assert.equal((await s.save('pat', SUN, {...KNOWS, replace: [hers]})).status, 409);
  assert.equal(await s.cover('pat', one), 'free'); assert.equal(await s.cover('ann', hers), 'first free trip');
  assert.deepEqual(links(), [one, one, free], 'a refused replacement detaches nothing');
  const two = saved(await s.save('pat', SUN, {...KNOWS, replace: [one, hers, free]}));
  assert.deepEqual(links(), [null, one, free], 'only the replaced trip of this owner is detached');
  assert.equal(await s.cover('pat', free), 'first free trip', 'a trip that is in nobody\'s way stays, whatever the request names');
  assert.equal(await s.cover('pat', one), undefined); assert.equal(await s.cover('pat', two), 'free'); assert.ok(await s.cover('ann', hers));
  assert.equal(s.sql.prepare('SELECT COUNT(*) n FROM kept_records WHERE trip_id=?').get(one).n, 0, 'an unchecked replacement leaves no archive');
  assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE trip_id=? AND kind='stopped'").get(one).n, 1, 'he is told that the watch of the other one stopped');
  // Once it is over there is room again, to the minute. His free trip was checked meanwhile.
  await s.tick(at(THU, 12, 15));
  s.set(at(SUN, 13)); assert.equal((await s.save('pat', NEXT, KNOWS)).status, 409);
  s.set(at(SUN, 13, 1)); saved(await s.save('pat', NEXT, KNOWS));
});

test('P04: replacing a checked trip asks first and archives only with a successful save', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); s.phone('pat');
  saved(await s.save('pat', FRI)); await s.tick();
  const old = saved(await s.save('pat', SAT, KNOWS)); await s.tick(s.now + TICK);
  assert.equal((await s.list('pat')).trips.find(t => t.id === old).record_stays, true);
  const kept = () => s.sql.prepare("SELECT account,keep_until FROM kept_records WHERE trip_id=? AND source='trips'").all(old);
  const replace = [old, old];
  const no = await s.save('pat', SUN, {...KNOWS, replace});
  assert.equal(no.status, 409); assert.equal(no.json.record_stays, true);
  assert.equal((await s.list('pat')).trips.length, 2); assert.deepEqual(kept(), []);
  assert.equal((await s.save('pat', SUN, {replace, confirmed: true})).status, 409, 'missing warnings acknowledgement');
  assert.equal(await s.cover('pat', old), 'free'); assert.deepEqual(kept(), []);
  assert.equal(s.said('pat').filter(e => e.kind === 'stopped').length, 0);
  const next = saved(await s.save('pat', SUN, {...KNOWS, replace, confirmed: true}));
  assert.equal(await s.cover('pat', next), 'free'); assert.equal(await s.cover('pat', old), undefined);
  assert.deepEqual(kept().map(r => [r.account, r.keep_until]), [['pat', '2031-04-03']]);
  assert.equal(s.said('pat').filter(e => e.kind === 'stopped').length, 1);
});

test('P04: a check between reading and replacing a trip prevents an unconfirmed swap', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); saved(await s.save('pat', FRI));
  const old = saved(await s.save('pat', SAT, KNOWS));
  s.midway(/^INSERT INTO trips/, () => s.sql.prepare("UPDATE trips SET last_assessment='{}' WHERE id=?").run(old));
  const r = await s.save('pat', SUN, {...KNOWS, replace: [old], confirmed: 'true'});
  assert.equal(r.status, 409); assert.equal(r.json.record_stays, true);
  assert.equal(await s.cover('pat', old), 'free'); assert.equal((await s.list('pat')).trips.length, 2);
  assert.equal(s.sql.prepare('SELECT COUNT(*) n FROM kept_records WHERE trip_id=?').get(old).n, 0);
});

test('"free trip given again" gives one back, once, and only when the missed trip is over', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); s.phone('pat');
  const one = saved(await s.save('pat', SAT)), owed = trip => s.sql.prepare("INSERT INTO trip_remedy(id,owner,trip_id,remedy,created_at) VALUES(?,?,?,'free trip given again',?)").run('r-' + trip, 'pat', trip, new Date(s.now).toISOString());
  await s.tick(at(THU, 12, 15)); owed(one);
  assert.equal((await s.list('pat')).next_trip.cover, 'free', 'the first one is still watched in full');
  assert.equal(await s.cover('pat', one), 'first free trip');
  s.set(at(SAT, 14)); assert.equal((await s.list('pat')).next_trip.cover, 'first free trip');
  const two = saved(await s.save('pat', SUN)); assert.deepEqual({...s.first('pat')}, {owner: 'pat', trip_id: two, began_at: null, given: 1});
  assert.ok(s.sql.prepare('SELECT done_at FROM trip_remedy').get().done_at);
  await s.tick(at(SAT, 14, 15)); owed(two); s.set(at(SUN, 14));
  assert.equal((await s.list('pat')).next_trip.cover, 'free', 'not a second time');
});

test('an evening message that was missed gives the free trip again by itself, and the second time only an apology', async t => {
  const s = world(t, at(THU, 12)), rows = () => s.sql.prepare('SELECT remedy FROM trip_remedy').all().length; s.person('ann'); s.phone('ann');
  // The timer stands still over the evening before.
  const hers = saved(await s.save('ann', SUN)); await s.tick(at(SAT, 12)); assert.equal(rows(), 0); await s.tick(at(SAT, 20));
  assert.equal(rows(), 1); s.set(at(SUN, 14));
  const again = saved(await s.save('ann', NEXT)); assert.notEqual(again, hers); assert.equal(s.first('ann').given, 1);
  await s.tick(at('2027-04-09', 12)); await s.tick(at('2027-04-09', 20)); assert.equal(rows(), 1); assert.ok(s.kinds('ann').some(m => m.trip_id === again && m.kind === 'missed'));
});

test('a number that has had its free trip counts, when K-13 plugs it in', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); plugs.freeTripUsed = async (env, owner) => owner === 'pat';
  assert.equal((await s.list('pat')).next_trip.cover, 'free'); assert.equal((await s.save('pat', SAT)).status, 409);
  assert.equal((await s.save('pat', SAT, KNOWS)).json.cover, 'free'); assert.equal(s.first('pat'), undefined);
});

// ---- cover that ends before the trip ----------------------------------------------------------------------------------------

test('whoever has cover that ends before the trip is over is told the last day before he saves it, a member as well', async t => {
  const s = world(t, at(THU, 12)), until = {member: SAT, 'no end': null, old: SAT, 'old, paid longer': '2028-02-10'};
  plugs.memberOf = async (env, owner) => owner in until ? {channels: ['push'], anyHour: false, plan: 'paying', since: 0, until: until[owner]} : null;
  for (const owner of Object.keys(until)) s.person(owner, owner.startsWith('old') ? '2026-10-01T00:00:00.000Z' : undefined);
  const next = async owner => (await s.list(owner)).next_trip;
  assert.deepEqual(await next('member'), {cover: 'member', in_the_way: [], last_day: SAT}); assert.deepEqual(await next('no end'), {cover: 'member', in_the_way: []});
  assert.equal((await next('old')).last_day, '2027-12-31', 'he has the free year behind it'); assert.equal((await next('old, paid longer')).last_day, '2028-02-10');
  // On its last day all is as ever; after it, or overnight out of it, nothing is saved until he was told.
  saved(await s.save('member', SAT));
  for (const [date, extra] of [[SUN, {}], [SAT, {start_hour: 20, end_hour: 4, morning_hour: 18}]]) {
    for (const told of [{}, KNOWS, {carries: true}, {last_day: SAT}, {carries: 'all'}, {carries: 'ends'}, KNOWS_END(SUN), KNOWS_END(FRI), KNOWS_END([SAT]), KNOWS_END(null)]) { const no = await s.save('member', date, {...extra, ...told}); assert.equal(no.status, 409, no.text); assert.equal(no.json.carries, 'ends'); assert.equal(no.json.last_day, SAT); }
    const r = await s.save('member', date, {...extra, ...KNOWS_END(SAT)}); saved(r); assert.equal(r.json.cover, 'member');
  }
  assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM trips').get().n, 3);
  // Nothing changes for a trip with numbers only, for cover without an end, or for a trip before it.
  saved(await s.save('member', SUN, {}, KINDS.kayak)); saved(await s.save('no end', NEXT)); saved(await s.save('old', NEXT));
});

test('the form\'s words: what the trip carries after the last day, and nothing before it; the save says which stood there', async () => {
  const {carriedWords, toldOf} = await import('../web/cover-copy.ts'), trip = {date: SAT, travel_mode: 'boat', start_hour: 6, end_hour: 13}, day = date => '<' + date + '>';
  for (const cover of ['member', 'exempt']) for (const [lang, last, words] of [['en', FRI, /<2027-04-02>.*official warnings only, or nothing if another trip comes first/], ['es', FRI, /<2027-04-02>.*solo.*avisos oficiales.*nada/]]) {
    assert.match(carriedWords({cover, in_the_way: [], last_day: last}, trip, lang, day), words);
    assert.equal(carriedWords({cover, in_the_way: [], last_day: SAT}, trip, lang, day), null); assert.equal(carriedWords({cover, in_the_way: []}, trip, lang, day), null);
    assert.match(carriedWords({cover, in_the_way: [], last_day: SAT}, {...trip, start_hour: 20, end_hour: 4}, lang, day), /<2027-04-03>/, 'overnight out of the last day');
    assert.deepEqual(toldOf({cover, in_the_way: [], last_day: last}, trip), {carries: 'ends', last_day: last}); assert.deepEqual(toldOf({cover, in_the_way: [], last_day: SAT}, trip), {carries: 'all'});
  }
  assert.deepEqual(['free', 'first free trip', 'member'].map(cover => toldOf({cover, in_the_way: []}, trip).carries), ['warnings', 'first', 'all']);
  assert.deepEqual(toldOf(null, trip), {});
  assert.deepEqual(toldOf({cover: 'as before', in_the_way: []}, trip), {});
});

test('the day he was shown goes with his "I know": another one is refused with the right day, and so is a free trip used up that he was told nothing of', async t => {
  const s = world(t, at(THU, 12)); let until = SAT; s.person('member'); s.person('pat'); plugs.memberOf = async (env, owner) => owner === 'member' && until ? {channels: ['push'], anyHour: false, plan: 'paying', since: 0, until} : null;
  const shown = (await s.list('member')).next_trip.last_day; until = FRI;
  const no = await s.save('member', NEXT, KNOWS_END(shown)); assert.equal(no.status, 409); assert.deepEqual([no.json.carries, no.json.last_day], ['ends', FRI]); assert.match(no.json.error, /2027-04-02/);
  saved(await s.save('member', NEXT, KNOWS_END(no.json.last_day)));
  // His cover is gone since he was told of its end, or of nothing: the trip would use up his free one.
  until = null; for (const told of [KNOWS_END(FRI), {carries: 'all'}, KNOWS]) { const r = await s.save('member', SUN, told); assert.equal(r.status, 409, JSON.stringify(told)); assert.equal(r.json.carries, 'first'); }
  assert.equal(s.first('member'), undefined); assert.equal(saved(await s.save('member', SUN, {carries: 'first'})), s.first('member').trip_id);
  // Told of a free trip in full, and it is gone meanwhile: warnings only is less.
  saved(await s.save('pat', SAT)); for (const carries of ['first', 'all', 'ends']) { const r = await s.save('pat', SUN, {carries, last_day: SAT}); assert.equal(r.status, 409); assert.equal(r.json.carries, 'warnings'); }
  // More than he was told, and nothing used up for it: saved.
  until = '2027-12-31'; assert.equal((await s.save('member', SUN, KNOWS_END(FRI))).json.cover, 'member');
});

// ---- when a trip is over -------------------------------------------------------------------------------------------------------

test('a trip is ahead until its real return, to the minute, for the save, the free trip and the list: as tripSpan has it', async t => {
  const s = world(t, at('2027-03-01', 12, 0, '-08:00')), window = (depart, return_by) => ({plan: JSON.stringify({window: {depart, return_by, hours: []}})}), row = {...OWN, chop_limit: null};
  const hours = {day: [6, 13], 'to the last hour': [6, 23], 'over the hour the clocks change': [0, 2], 'back at one': [0, 1], 'back at three': [1, 3], overnight: [20, 4], 'back at midnight': [20, 0], 'overnight, back at one': [20, 1], 'overnight, back at two': [20, 2], 'overnight, back at three': [22, 3], 'round the clock': [6, 6]};
  const plans = {none: {}, 'back in the same hour': h => window(null, `${h}:45`), 'back later': h => window('05:30', `${String(Math.min(23, +h + 2)).padStart(2, '0')}:20`), 'back earlier': () => window('00:10', '00:40'), 'only a start': () => window('05:15', null), 'back before the start': () => window('09:00', '08:30'), unreadable: () => ({plan: '{'}), 'from before the question': () => ({travel_mode: null})};
  const over = async (owner, now) => {
    s.set(now); s.sql.exec('DELETE FROM request_limits'); const {next_trip: next} = await s.list(owner), day = new Date(now + 12 * 24 * HOUR).toISOString().slice(0, 10);
    const held = owner.startsWith('first'), r = await s.save(owner, day, held ? {carries: 'first'} : KNOWS), listed = held ? next.cover === 'first free trip' : !next.in_the_way.length;
    assert.equal(r.status === 201, listed, `${owner}: the save and the list say the same`);
    if (held && r.status === 201) s.sql.prepare('UPDATE free_trip SET trip_id=? WHERE owner=?').run('trip-' + owner, owner);
    if (r.status === 201) s.sql.prepare('DELETE FROM trips WHERE id=?').run(r.json.id);
    return listed;
  };
  let n = 0;
  for (const date of ['2027-03-13', '2027-03-14', SAT, '2027-11-06', '2027-11-07']) for (const [which, [start_hour, end_hour]] of Object.entries(hours)) for (const [plan, extra] of Object.entries(plans)) {
    if (plan === 'from before the question' && end_hour <= start_hour) continue;   // never saved so
    const trip = {...row, date, start_hour, end_hour, ...typeof extra === 'function' ? extra(String(end_hour).padStart(2, '0')) : extra}, {end} = tripSpan(trip, 'America/Los_Angeles'), {date: _date, start_hour: _start, end_hour: _end, ...rest} = trip;
    for (const kind of ['warnings', 'first']) {
      const owner = `${kind}, ${date}, ${which}, ${plan}`; s.set(at('2027-03-01', 12, 0, '-08:00')); s.person(owner); s.trip(owner, date, start_hour, end_hour, rest);
      s.sql.prepare('INSERT INTO free_trip(owner,trip_id,began_at,given) VALUES(?,?,?,0)').run(owner, kind === 'first' ? 'trip-' + owner : 'gone', kind === 'first' ? null : '2027-03-01T00:00:00.000Z');
      for (const minutes of [-1, 0, 1]) { assert.equal(await over(owner, end + minutes * MINUTE), minutes > 0, `${owner}, ${minutes} minutes after its return`); n++; }
    }
  }
  assert.ok(n > 2000);
  // And the clock itself, so that both can't be wrong together.
  const ends = (date, start_hour, end_hour, extra) => new Date(tripSpan({...row, date, start_hour, end_hour, ...extra}, 'America/Los_Angeles').end).toISOString();
  assert.equal(ends(SAT, 6, 13, window('06:00', '13:45')), '2027-04-03T20:45:00.000Z'); assert.equal(ends(SAT, 20, 4), '2027-04-04T11:00:00.000Z');
  assert.equal(ends('2027-11-07', 0, 1), '2027-11-07T09:00:00.000Z', 'the second one o\'clock'); assert.equal(ends('2027-03-13', 20, 2), '2027-03-14T10:00:00.000Z', 'two is three');
});

test('a planner\'s trip back at 13:45 is in the way until then', async t => {
  const s = world(t, at(THU, 12)), plan = {window: {depart: '06:00', return_by: '13:45', hours: []}}; s.person('pat'); saved(await s.save('pat', FRI)); await s.tick(at(THU, 12, 15));
  const one = saved(await s.save('pat', SAT, {...KNOWS, plan}));
  for (const minute of [1, 30, 45]) { s.set(at(SAT, 13, minute)); const no = await s.save('pat', NEXT, KNOWS); assert.equal(no.status, 409, `13:${minute}`); assert.deepEqual(no.json.in_the_way, [one]); }
  s.set(at(SAT, 13, 46)); saved(await s.save('pat', NEXT, KNOWS));
});

// ---- a trip that is over and is made longer again --------------------------------------------------------------------------------

const back = return_by => ({plan: {window: {depart: '06:00', return_by, hours: []}}});
/** His free trip is used up; `one` with warnings only was on Saturday until 1 pm, it is 2 pm, and `two` on Sunday is ahead. */
async function overAndAhead(t, two = true) {
  const s = world(t, at(THU, 12)); s.person('pat'); s.phone('pat'); saved(await s.save('pat', FRI)); await s.tick(at(THU, 12, 15));
  const one = saved(await s.save('pat', SAT, {...KNOWS, ...back('13:00')})); s.set(at(SAT, 14));
  s.row = id => ({...s.sql.prepare('SELECT * FROM trips WHERE id=?').get(id)});
  s.warned = async () => (await s.list('pat')).next_trip.in_the_way;
  return {s, one, two: two ? saved(await s.save('pat', SUN, KNOWS)) : null};
}

test('a trip that is over is not made longer again beside another one with warnings only: refused, with both by their day', async t => {
  const {s, one, two} = await overAndAhead(t), before = s.row(one);
  for (const until of ['14:00', '18:00', '23:59']) {
    const no = await s.patch('pat', one, back(until)); assert.equal(no.status, 409, no.text); assert.deepEqual(no.json.in_the_way, [two]);
    assert.match(no.json.error, /Nothing was changed\. Your trip on Sat, Apr 3, 6:00–13:00 is over.*Your trip on Sun, Apr 4, 6:00–13:00 is ahead too/);
  }
  assert.deepEqual(s.row(one), before, 'nothing of it is written'); assert.deepEqual(await s.warned(), [two]);
  // What doesn't bring it ahead is as free as ever.
  for (const more of [{status: 'done'}, back('13:59'), {targets: ['reef']}, {plan: null}]) assert.equal((await s.patch('pat', one, more)).status, 200, JSON.stringify(more));
  // The one that is ahead may be changed, and without it the other may come back.
  assert.equal((await s.patch('pat', two, back('18:00'))).status, 200); await s.remove('pat', two);
  assert.equal((await s.patch('pat', one, back('18:00'))).status, 200); assert.deepEqual(await s.warned(), [one]);
  assert.equal((await s.save('pat', NEXT, KNOWS)).status, 409, 'and now it is in the way');
  assert.equal((await s.patch('pat', 'nobody', back('18:00'))).status, 404);
});

test('nobody else is stopped: his free trip, numbers only, a stopped one, a member, an old account, and trips from before the limits', async t => {
  const cases = {
    'his free watched trip': async s => s.sql.prepare("UPDATE free_trip SET trip_id=(SELECT id FROM trips WHERE date=?)").run(SAT),
    'numbers only': async s => s.sql.prepare('UPDATE trips SET wind_limit=NULL,gust_limit=NULL,sea_limit=NULL WHERE date=?').run(SAT),
    'stopped': async s => s.sql.prepare('UPDATE trips SET enabled=0 WHERE date=?').run(SAT),
    'the other one is stopped': async s => s.sql.prepare('UPDATE trips SET enabled=0 WHERE date=?').run(SUN),
    'the other one has numbers only': async s => s.sql.prepare("UPDATE trips SET travel_mode='kayak' WHERE date=?").run(SUN),
    "the other one is somebody else's": async s => s.sql.prepare("UPDATE trips SET owner='ann' WHERE date=?").run(SUN),
    'a member': async () => { plugs.memberOf = async () => ({channels: ['push'], anyHour: false, plan: 'paying', since: 0}); },
    'an old account': async s => s.sql.prepare("UPDATE users SET created_at='2026-10-01T00:00:00.000Z'").run(),
    'from before the limits': async s => s.sql.prepare("UPDATE trips SET created_at='2027-01-15T00:00:00.000Z' WHERE date=?").run(SAT),
    'no limits': async s => { delete s.env.TRIP_LIMITS_FROM; },
  };
  for (const [name, change] of Object.entries(cases)) await t.test(name, async t => { const {s, one} = await overAndAhead(t); await change(s); const r = await s.patch('pat', one, back('18:00')); assert.equal(r.status, 200, r.text); });
});

test('two that are ahead already, since his cover ended, may both be changed: neither comes ahead by it', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); let paid = true; plugs.memberOf = async () => paid ? {channels: ['push'], anyHour: false, plan: 'paying', since: 0} : null;
  const ids = [saved(await s.save('pat', SAT)), saved(await s.save('pat', SUN))]; paid = false; assert.deepEqual((await s.list('pat')).trips.map(trip => trip.cover).sort(), ['free', 'unwatched']);
  for (const id of ids) assert.equal((await s.patch('pat', id, back('18:00'))).status, 200);
});

test('no order of a save and a longer return, at the same moment, leaves two trips with warnings only ahead', async t => {
  const two = async s => s.sql.prepare("SELECT COUNT(*) AS n FROM trips WHERE date IN (?,?)").get(SAT, SUN).n;
  await t.test('the save has read that it is over, then it is made longer', async t => {
    const {s, one} = await overAndAhead(t, false); s.midway(/^INSERT INTO trips/, async () => assert.equal((await s.patch('pat', one, back('18:00'))).status, 200));
    const no = await s.save('pat', SUN, KNOWS); assert.equal(no.status, 409, no.text); assert.deepEqual(no.json.in_the_way, [one]); assert.equal(await two(s), 1);
  });
  await t.test('it is over still, only changed: the save asks again', async t => {
    const {s, one} = await overAndAhead(t, false); s.midway(/^INSERT INTO trips/, async () => assert.equal((await s.patch('pat', one, {status: 'done'})).status, 200)); saved(await s.save('pat', SUN, KNOWS));
  });
  await t.test('the change has read that nothing is ahead, then the other is saved', async t => {
    const {s, one} = await overAndAhead(t, false); s.midway(/^UPDATE trips SET plan/, async () => saved(await s.save('pat', SUN, KNOWS)));
    assert.equal((await s.patch('pat', one, back('18:00'))).status, 409); assert.equal((await s.warned()).length, 1);
  });
  await t.test('it is made longer twice, with nothing else ahead: it is not in its own way', async t => {
    const {s, one} = await overAndAhead(t, false); s.midway(/^UPDATE trips SET plan/, async () => assert.equal((await s.patch('pat', one, back('16:00'))).status, 200)); assert.equal((await s.patch('pat', one, back('18:00'))).status, 200);
    assert.equal(JSON.parse(s.row(one).plan).window.return_by, '18:00');
  });
  await t.test('the slower edit cannot shorten a longer return or replace a new departure', async t => {
    for (const window of [{depart: '06:00', return_by: '19:00'}, {depart: '07:00', return_by: '16:00'}]) await t.test(`${window.depart} to ${window.return_by}`, async t => {
      const {s, one} = await overAndAhead(t, false);
      s.midway(/^UPDATE trips SET plan/, async () => assert.equal((await s.patch('pat', one, {plan: {window}})).status, 200));
      assert.equal((await s.patch('pat', one, back('18:00'))).status, 409);
      assert.deepEqual(JSON.parse(s.row(one).plan).window, {...window, hours: []});
    });
  });
  await t.test('both are over and both are made longer', async t => {
    const {s, one} = await overAndAhead(t, false), other = saved(await s.save('pat', SAT, {...KNOWS, start_hour: 14, end_hour: 15})); s.set(at(SAT, 16));
    s.midway(/^UPDATE trips SET plan/, async () => assert.equal((await s.patch('pat', other, back('19:00'))).status, 200));
    assert.equal((await s.patch('pat', one, back('18:00'))).status, 409); assert.deepEqual(await s.warned(), [other]);
  });
  await t.test('it was ahead when it was read, and is over by the time it is written', async t => {
    const {s, one} = await overAndAhead(t, false); assert.equal((await s.patch('pat', one, back('16:00'))).status, 200);
    s.midway(/^UPDATE trips SET plan/, async () => { assert.equal((await s.patch('pat', one, back('13:00'))).status, 200); saved(await s.save('pat', SUN, KNOWS)); });
    assert.equal((await s.patch('pat', one, back('18:00'))).status, 409); assert.equal((await s.warned()).length, 1);
  });
  await t.test('the free trip was never checked and is over: the next save may have it, but not while it is made longer', async t => {
    const s = world(t, at(THU, 12)); s.person('pat'); const one = saved(await s.save('pat', SAT, back('13:00'))); s.set(at(SAT, 14));
    s.midway(/^INSERT INTO trips/, async () => assert.equal((await s.patch('pat', one, back('18:00'))).status, 200));
    assert.equal((await s.save('pat', SUN)).status, 409); assert.equal(s.first('pat').trip_id, one); assert.equal((await s.save('pat', SUN, KNOWS)).json.cover, 'free');
  });
});

test('nothing else of a saved trip that could bring it ahead can be changed', async t => {
  const {s, one} = await overAndAhead(t), before = s.row(one);
  for (const more of [{enabled: 1}, {date: NEXT}, {start_hour: 5}, {end_hour: 20}, {wind_limit: 10}, {travel_mode: 'boat'}, {region: 'san-diego'}, {created_at: '2026-01-01'}, {owner: 'ann'}]) for (const with_ of [{}, back('12:00')]) assert.equal((await s.patch('pat', one, {...with_, ...more})).status, 400, JSON.stringify(more));
  assert.deepEqual(s.row(one), before);
});

// ---- a member in every region, and everybody without the limits ------------------------------------------------------------------

/** San Diego: a region that isn't active, with the same made-up forecast. */
async function southward(t, s) {
  const {readFileSync} = await import('node:fs'), {RAW} = await import('../server/feeds.ts'), region = JSON.parse(readFileSync(new URL('../regions/san-diego/region.json', import.meta.url), 'utf8')), {FEEDS} = s.env, here = globalThis.REGIONS['morro-bay'];
  assert.notEqual(region.status, 'active'); globalThis.REGIONS[region.id] = region; t.after(() => { delete globalThis.REGIONS[region.id]; });
  s.env.FEEDS = {get: async key => {
    if (RAW + key === region.daily_feed) return FEEDS.get(here.daily_feed.slice(RAW.length));
    if (RAW + key !== region.intelligence_feed) return FEEDS.get(key);
    const feed = await FEEDS.get(here.intelligence_feed.slice(RAW.length)), value = feed && await feed.json(); if (!value) return null;
    const {models} = value.forecast, points = region.forecast_points;
    return {json: async () => ({...value, region_id: region.id, forecast: {requested_points: points.map(p => [p.id, p.latitude, p.longitude]), models: Object.fromEntries(Object.entries(models).map(([id, m]) => [id, {...m, data: points.map(() => m.data[0])}]))}})};
  }};
  useBucket(s.env);
  return {region: region.id, point: region.forecast_points[0].id, species: region.species[0], launch_point: null};
}

test('a member keeps his schedule in every region, with and without the limits; only somebody else has the free alerts outside the active ones', async t => {
  for (const limits of [null, FROM]) await t.test(limits ? 'with the limits' : 'without', async t => {
    const s = world(t, at(THU, 12), {limits, offer: TERMS}), south = await southward(t, s); s.wind = () => 9;
    plugs.memberOf = async (env, owner) => owner.startsWith('member') ? {channels: ['push'], anyHour: false, plan: 'paying', since: 0, until: FRI} : null;
    const ids = {}; for (const who of ['member', 'member without a phone', 'pat']) for (const [where, there] of [['here', {}], ['south', south]]) {
      const owner = `${who}, ${where}`; s.person(owner); if (who !== 'member without a phone') s.phone(owner);
      const end = limits && where === 'here' && who !== 'pat' ? KNOWS_END(FRI) : {}, r = await s.save(owner, SAT, {...there, ...end}); ids[owner] = saved(r);   // in the south there is nothing to say
      if (limits) assert.equal(r.json.cover, who === 'pat' ? where === 'here' ? 'first free trip' : 'as before' : 'member');
    }
    await s.run(at(SAT, 14), now => { if (now >= at(FRI, 20)) s.wind = () => 17; });
    const kinds = owner => s.kinds(owner).map(m => m.kind), free = owner => s.said(owner).map(e => e.kind);
    for (const where of ['here', 'south']) {
      assert.deepEqual(kinds(`member, ${where}`), ['first', 'evening', 'worse', 'morning'], where); assert.deepEqual(free(`member, ${where}`), []);
      assert.deepEqual(kinds(`member without a phone, ${where}`), []); assert.deepEqual(free(`member without a phone, ${where}`), ['initial', 'final', 'retraction'], where);
    }
    assert.deepEqual(kinds('pat, south'), []); assert.deepEqual(free('pat, south'), ['initial', 'final', 'retraction']); assert.equal(s.first('pat, south'), undefined);
    for (const [owner, id] of Object.entries(ids)) if (owner !== 'pat, here') assert.equal((await s.call(owner, 'GET', `/offer?trip=${id}`)).status, 404, owner);
  });
});

test('without the limits nobody has to be a member or not for the list, the save and the trip\'s page: they work while that can\'t be found out', async t => {
  const s = world(t, at(THU, 12), {limits: null}); s.person('pat'); plugs.memberOf = async () => { throw Error('made up'); };
  const id = saved(await s.save('pat', SAT)); s.sql.prepare("UPDATE trips SET page_id='aaaaaaaaaaaaaaaa' WHERE id=?").run(id);
  assert.deepEqual((await s.list('pat')).trips.map(trip => trip.id), [id]); assert.equal((await s.call('pat', 'GET', '/t/aaaaaaaaaaaaaaaa')).status, 200);
});

// ---- what a warnings-only trip could not check -------------------------------------------------------------------------------

test('a trip with warnings only says what we could not check and that we can again, by email and in the app alone', async t => {
  for (const by of ['email', 'the app alone']) await t.test(by, async t => {
    const s = world(t, at(THU, 12)); s.person('pat'); if (by === 'email') { s.sql.prepare("INSERT INTO account_email(user_id,email,verified_at) VALUES('pat','pat@example.com','2027-03-01')").run(); plugs.email = s.sender; }
    s.sql.prepare("INSERT INTO free_trip(owner,trip_id,began_at,given) VALUES('pat','gone','2027-03-01T00:00:00.000Z',0)").run();
    const id = saved(await s.save('pat', SUN, KNOWS)), from = (now, day, a, b) => now >= at(day, a) && now < at(day, b); s.wind = () => 17;
    await s.run(at(SUN, 13), now => {
      s.readable = !(from(now, THU, 14, 17) || from(now, SAT, 20, 21) || from(now, SUN, 8, 9));     // the forecast: early, after the evening message, on the water
      s.deaf = from(now, THU, 15, 16) ? new Set([ZONE]) : new Set();                                 // the alerts too, while the forecast is gone
      s.bar = now >= at(THU, 18) && now < at(FRI, 20) ? null : undefined;                            // the entrance reports, for more than a day
    });
    const said = by === 'email' ? s.mail.map(m => m.body) : s.sql.prepare('SELECT message FROM alert_events WHERE trip_id=? ORDER BY created_at,rowid').all(id).map(e => e.message);
    for (const text of said) t.diagnostic(text.replaceAll('\n', ' | '));
    const COULD = what => new RegExp(`We could NOT check ${what} for Sun Apr 4`), AGAIN = /We can check again/, forecast = COULD('the forecast');
    const want = [/^Sun Apr 4/, forecast, COULD('official warnings or the forecast'), AGAIN, COULD('the Coast Guard entrance reports'), AGAIN, /^Sun Apr 4/, forecast, AGAIN, forecast, AGAIN];
    assert.equal(said.length, want.length); for (const [i, words] of want.entries()) assert.match(said[i], words);
    for (const text of said) { assert.doesNotMatch(text, RESULT); assert.doesNotMatch(text, /\b17\b|\b19\b/); }
    // Where only the forecast is missing, what we know of the warnings is still said.
    assert.match(said[1], /NWS has no warning or advisory/); assert.doesNotMatch(said[2], /NWS has no warning/);
    if (by !== 'email') assert.equal(JSON.parse((await s.list('pat')).trips[0].last_assessment).values.wind, null);
  });
});

// ---- the app alone ------------------------------------------------------------------------------------------------------------

test('without email or push the app shows today\'s alerts for a trip in full, and only their warnings for the one after it', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); s.wind = () => 9;
  const one = saved(await s.save('pat', SAT)), two = saved(await s.save('pat', SUN, KNOWS));
  await s.run(at(SUN, 14), now => {
    if (now >= at(FRI, 3)) s.wind = () => 17;
    s.deaf = now >= at(SAT, 8) && now < at(SAT, 9) ? new Set([ZONE]) : new Set();
    s.alerts = now >= at(SAT, 15) ? {[ZONE]: [notice('Small Craft Advisory', ZONE, at(SUN, 7), at(SUN, 20))]} : {};
    s.bar = now >= at(SAT, 20) ? bars(at(SAT, 20), 'Restricted', '20 ft') : undefined;
  });
  const said = id => s.sql.prepare('SELECT kind,message,created_at FROM alert_events WHERE trip_id=? ORDER BY created_at,rowid').all(id);
  assert.match(said(one)[0].message, /^within limits/m); assert.ok(said(one).some(e => /above/i.test(e.message)));
  const words = said(two).map(e => e.message); for (const text of words) t.diagnostic(text.replaceAll('\n', ' | '));
  assert.deepEqual(said(two).map(e => e.kind), ['initial', 'update', 'update', 'update', 'final', 'update']);
  for (const text of words) { assert.doesNotMatch(text, RESULT); assert.match(text, /We aren't checking your limits/); }
  assert.match(words[1], /could NOT check official warnings/); assert.match(words[2], /We can check again/); assert.match(words[3], /Small Craft Advisory/); assert.match(words[5], /RESTRICTS boats 20 ft or less/);
  assert.equal(s.kinds('pat').length, 0);
  // Nothing of a result in what the app gets of it, nor on its page.
  const trip = (await s.list('pat')).trips.find(row => row.id === two); assert.equal('forecast' in trip, false); assert.deepEqual(JSON.parse(trip.last_assessment).values, {wind: null, gust: null, sea: null, chop: null});
});

test('the schedule\'s own record of a warnings-only trip shows no result in the app or on the trip\'s page', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); s.phone('pat'); s.wind = () => 17; saved(await s.save('pat', FRI));
  const two = saved(await s.save('pat', SAT, KNOWS)); await s.tick(at(THU, 12, 15));
  const row = s.sql.prepare('SELECT last_assessment,page_id FROM trips WHERE id=?').get(two); assert.equal(JSON.parse(row.last_assessment).status, 'above limits');
  assert.equal(JSON.parse((await s.list('pat')).trips.find(trip => trip.id === two).last_assessment).status, 'warnings only');
  const page = await s.call('pat', 'GET', '/t/' + row.page_id); assert.match(page.text, /carries official warnings, entrance restrictions/); assert.doesNotMatch(page.text, /ABOVE|WITHIN|id="result"/);
});

test('a member whose cover ends goes on with his next trip on the free rules; the others are kept unwatched, then take its place', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); s.phone('pat'); s.sql.prepare("INSERT INTO free_trip(owner,trip_id,began_at,given) VALUES('pat','gone','2027-03-01T00:00:00.000Z',0)").run();
  let paid = true; plugs.memberOf = async () => paid ? {channels: ['push'], anyHour: false, plan: 'paying', since: s.now - HOUR} : null;
  const [one, two] = [saved(await s.save('pat', SAT)), saved(await s.save('pat', SUN))];
  await s.tick(at(THU, 12, 15)); assert.equal(s.kinds('pat').length >= 2, true);
  paid = false; const n = s.kinds('pat').length; s.wind = () => 17; s.alerts = {[ZONE]: [notice('Gale Warning', ZONE, at(SAT, 5), at(SUN, 20))]};
  assert.deepEqual([await s.cover('pat', one), await s.cover('pat', two)], ['free', 'unwatched']);
  await s.tick(at(THU, 12, 30)); const after = s.kinds('pat').slice(n);
  assert.ok(after.length && after.every(m => m.trip_id === one && JSON.parse(m.found).warningsOnly));
  s.set(at(SAT, 14)); assert.equal(await s.cover('pat', two), 'free'); await s.tick(at(SAT, 14, 15)); assert.ok(s.kinds('pat').some(m => m.trip_id === two && JSON.parse(m.found).warningsOnly));
});

test('the same in the app alone: the trip that is not watched gets nothing', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); let paid = true; plugs.memberOf = async () => paid ? {channels: ['push'], anyHour: false, plan: 'paying', since: s.now} : null;
  saved(await s.save('pat', SAT)); const two = saved(await s.save('pat', SAT, {start_hour: 8})); paid = false;
  await s.run(at(SAT, 5)); const said = s.sql.prepare('SELECT trip_id FROM alert_events').all(); assert.ok(said.length); assert.ok(said.every(e => e.trip_id !== two));
});

test('the manual job checks by the same rule', async t => {
  const s = world(t, at(THU, 12)); s.person('pat'); saved(await s.save('pat', FRI)); const two = saved(await s.save('pat', SAT, KNOWS));
  await checkTrips(s.env); assert.ok(s.first('pat').began_at);
  assert.doesNotMatch(s.sql.prepare('SELECT message FROM alert_events WHERE trip_id=?').get(two).message, RESULT);
});

// ---- the offer ---------------------------------------------------------------------------------------------------------------

test('every wrong form of the price setting means no offer anywhere, and nothing else breaks', async t => {
  const one = TERMS[0], wrong = {none: '', word: 'yes', empty: '[]', object: '{}', nothing: setting([null]), list: setting([[]]), 'no plan': setting([]), 'the list alone': JSON.stringify(TERMS), 'cut off': setting(TERMS).slice(0, -1), ...Object.fromEntries(Object.entries({
    'a wrong one beside a good one': [one, {...TERMS[2], price: '11'}], 'twice': [one, one], 'unknown plan': [{...one, plan: 'monthly'}], 'one key more': [{...one, seats: 50}], 'one key less': [Object.fromEntries(Object.entries(one).slice(1))],
    'price as text': [{...one, price: '77'}], 'price nothing': [{...one, price: 0}], 'price below nothing': [{...one, price: -5}], 'price too high': [{...one, price: 1000}], 'price in thirds': [{...one, price: 7.333}], 'price missing': [{...one, price: null}],
    'no such day': [{...one, from: '2027-02-30'}], 'day in words': [{...one, from: 'today'}], 'ends before it starts': [{...one, until: '2027-02-09'}], 'until missing': [{...one, until: undefined}], 'founding without a last day of sale': [{...one, until: null}], 'the same beside good ones': [{...one, until: null}, TERMS[1], TERMS[2]], 'covers less than its sale': [{...one, ends: '2027-04-30'}],
    'founding by months': [{...one, ends: 'P12M'}], 'annual by a day': [{...TERMS[1], ends: '2028-05-01'}], 'pass by months': [{...TERMS[2], ends: 'P3M'}], 'pass of no days': [{...TERMS[2], ends: 'P0D'}]}).map(([name, list]) => [name, setting(list)]))};
  const s = world(t, at(THU, 12), {offer: TERMS}); s.person('pat'); saved(await s.save('pat', SAT)); const id = saved(await s.save('pat', SUN, KNOWS));
  assert.equal((await s.call('pat', 'GET', `/offer?trip=${id}`)).status, 200); assert.equal(offerTerms(s.env).length, 3);
  s.env.TRIP_OFFER = setting([one]); assert.equal(offerTerms(s.env).length, 1, 'founding alone is right: the pass comes later'); assert.equal((await s.call('pat', 'GET', `/offer?trip=${id}`)).status, 200);
  for (const [name, text] of Object.entries(wrong)) {
    s.sql.exec('DELETE FROM request_limits'); s.env.TRIP_OFFER = text; assert.equal(offerTerms(s.env), null, name);
    for (const path of ['/offer', '/offer/why', '/offer/pass']) assert.equal((await s.call('pat', 'GET', `${path}?trip=${id}`)).status, 404, name);
    const r = await s.save('pat', SUN, {...KNOWS, start_hour: 7, replace: (await s.list('pat')).next_trip.in_the_way}); saved(r); assert.equal(r.json.offer, undefined, name);
  }
});

test('the offer at its three moments and at no other', async t => {
  const s = world(t, at(THU, 12), {offer: TERMS}); s.person('pat'); s.person('ann'); s.phone('pat');
  const one = saved(await s.save('pat', SAT)); const shown = async () => (await s.list('pat')).offer;
  await s.tick(at(THU, 12, 15)); assert.equal(await shown(), undefined);
  const page = () => s.sql.prepare('SELECT page_id FROM trips WHERE id=?').get(one).page_id, card = async who => /class="gap offer-card"/.test((await s.call(who, 'GET', '/t/' + page())).text);
  assert.equal(await card('pat'), false);
  await s.run(at(FRI, 17, 45)); assert.equal(await shown(), undefined);
  await s.tick(at(FRI, 18)); assert.equal(await shown(), one, 'behind the evening message'); assert.equal(await card('pat'), true);
  assert.equal(await card('ann'), false, 'not for somebody else'); assert.equal(await card(null), false, 'nor signed out');
  assert.equal((await s.call('ann', 'GET', `/offer?trip=${one}`)).status, 404); assert.equal((await s.call(null, 'GET', `/offer?trip=${one}`)).status, 401);
  s.set(at(SAT, 6)); assert.equal(await shown(), undefined, 'not on the water'); s.set(at(SAT, 23)); assert.equal(await shown(), undefined);
  s.set(at(SUN, 0)); assert.equal(await shown(), one, 'the day after'); assert.equal(await card('pat'), true); s.set(at(SUN, 24)); assert.equal(await shown(), undefined);
  // What is missing takes it away: the consent page, the seats, the sale.
  s.set(at(SUN, 9)); const consent = plugs.consent;
  for (const broken of [null, {path: 'https://example.com/buy', seats: async () => true}, {path: '//example.com', seats: async () => true}, {path: '/consent', seats: async () => { throw Error('made up'); }}]) { plugs.consent = broken; assert.equal(await shown(), undefined); assert.equal((await s.call('pat', 'GET', `/offer?trip=${one}`)).status, 404); }
  plugs.consent = {path: '/consent', seats: async () => false}; assert.equal(await shown(), undefined);
  const full = await s.call('pat', 'GET', `/offer?trip=${one}`); assert.match(full.text, /Full for now/); assert.doesNotMatch(full.text, /\$|\/consent/);
  plugs.consent = consent; s.env.TRIP_OFFER = setting([TERMS[2]]); assert.equal(await shown(), undefined, 'the pass alone is no offer');
});

test('the card of a save stays with the list that names the save, and goes with the first answer that has no offer', async t => {
  const s = world(t, at(THU, 12), {offer: TERMS}); s.person('pat'); s.person('ann'); saved(await s.save('pat', SAT)); const id = saved(await s.save('pat', SUN, KNOWS));
  const list = async (who, of) => (await s.call(who, 'GET', '/api/trips' + (of === undefined ? '' : '?saved=' + of))).json.offer;
  assert.equal(await list('pat'), undefined); assert.equal(await list('pat', id), id);
  for (const wrong of ['', 'x', s.first('pat').trip_id]) assert.equal(await list('pat', wrong), undefined); assert.equal(await list('ann', id), undefined);
  let paid = true; plugs.memberOf = async () => paid ? {channels: ['push'], anyHour: false, plan: 'paying', since: 0} : null; assert.equal(await list('pat', id), undefined, 'he has cover now'); paid = false; assert.equal(await list('pat', id), id);
  await s.call('pat', 'POST', '/offer/not-now', new URLSearchParams({trip: id})); assert.equal(await list('pat', id), undefined);
});

test('"Not now" is remembered for the trip, asks why once, and changes nothing by a link or from another site', async t => {
  const s = world(t, at(THU, 12), {offer: TERMS}); s.person('pat'); s.phone('pat'); const one = saved(await s.save('pat', SAT)), rows = () => s.sql.prepare('SELECT trip_id,why FROM offer_answer').all().map(r => ({...r}));
  const form = more => new URLSearchParams({trip: one, ...more});
  for (const path of ['/offer/not-now', '/offer/why']) assert.equal((await s.call('pat', 'POST', path, form(), {'Sec-Fetch-Site': 'cross-site'})).status, 403);
  await s.call('pat', 'GET', `/offer/not-now?trip=${one}`); await s.call('pat', 'HEAD', `/offer/not-now?trip=${one}`); assert.deepEqual(rows(), []);
  assert.equal((await s.call('pat', 'GET', `/offer/why?trip=${one}`)).to, `/offer?trip=${one}&lang=en`);
  await Promise.all([s.call('pat', 'POST', '/offer/not-now', form()), s.call('pat', 'POST', '/offer/not-now', form())]); assert.deepEqual(rows(), [{trip_id: one, why: null}]);
  const why = await s.call('pat', 'GET', `/offer/why?trip=${one}`); assert.equal((why.text.match(/type="radio"/g) ?? []).length, 5); assert.doesNotMatch(why.text, /checked/);
  assert.equal((await s.call('pat', 'POST', '/offer/why', form({why: 'my number is made up'}))).to, `/offer/pass?trip=${one}&lang=en`); assert.deepEqual(rows(), [{trip_id: one, why: null}], 'only one of our words');
  await s.call('pat', 'POST', '/offer/why', form({why: 'price'})); assert.deepEqual(rows(), [{trip_id: one, why: 'price'}]);
  await s.run(at(FRI, 18)); assert.equal((await s.list('pat')).offer, undefined, 'no second card for this trip'); s.set(at(SUN, 9)); assert.equal((await s.list('pat')).offer, undefined);
  assert.equal((await s.save('pat', NEXT, KNOWS)).json.offer !== undefined, true, 'another trip has its own');
});

test('the page says everything it has to in both languages, and nothing that presses', async t => {
  const s = world(t, at(THU, 12), {offer: TERMS}); s.person('pat'); const id = saved(await s.save('pat', SAT)), get = lang => s.call('pat', 'GET', `/offer?trip=${id}&lang=${lang}`);
  const en = (await get('en')).text, es = (await get('es')).text;
  for (const words of [/\$77, once/, /May 31, 2028/, /service may end early\. If it does, we refund the unused months/, /does not judge fog, trips offshore or inside San Luis Bay, or kayak, shore, dive and charter trips/, /Alerts start by phone notification/, /href="\/consent\?plan=founding&amp;trip=|href="\/consent\?plan=founding&trip=/]) assert.match(en, words);
  for (const words of [/\$77, una sola vez/, /31 de mayo de 2028/, /devolvemos el dinero de los meses no usados/, /niebla, los viajes mar adentro o dentro de la bahía de San Luis/, /<html lang="es">/]) assert.match(es, words);
  assert.match(en, /<h1 id="title">Have your trips watched</); assert.match(es, /<h1 id="title">Vigilamos tus viajes</);
  for (const text of [en, es]) assert.doesNotMatch(text, /every trip|each saved trip|todos tus viajes|cada viaje guardado/i, 'up to 20 at a time, and not all kinds');
  for (const text of [en, es]) assert.doesNotMatch(text, /checked|countdown|only \d+ |\d+ left|hurry|last chance|quedan \d|últim/i);
  plugs.email = s.sender; assert.match((await get('en')).text, /Alerts start by email and phone notification\. Texts are not on yet/);
  plugs.text = s.sender; assert.match((await get('en')).text, /Alerts come by text, email and phone notification/);
  // Once founding is over the annual plan is the offer, and it says that renewing is a choice.
  s.set(at('2027-05-01', 0)); const later = saved(await s.save('pat', '2027-05-03')), year = lang => s.call('pat', 'GET', `/offer?trip=${later}&lang=${lang}`);
  assert.match((await year('en')).text, /a year\.<\/strong> It covers 12 months\. It renews only if you tick a box for that\./); assert.match((await year('es')).text, /al año\.<\/strong> Cubre 12 meses\. Se renueva solo si marcas una casilla para eso\./);
});

test('the planner, which has no room to say what a trip carries, says that nothing was saved and where to go', async t => {
  const {postTrip} = await import('../web/planner-alerts.ts'), s = world(t, at(THU, 12)); s.person('pat'); const body = {...OWN, date: SUN};
  const send = async () => { const r = await s.call('pat', 'POST', '/api/trips', body); return new Response(r.text, {status: r.status}); }, count = () => s.sql.prepare('SELECT COUNT(*) AS n FROM trips').get().n;
  const first = await postTrip(body, send, new AbortController()); assert.deepEqual([first.ok, first.form, count(), s.first('pat')], [false, true, 0, undefined], 'his free trip is not used up unsaid'); assert.match(first.message, /^Nothing was saved: this would be your free watched trip/);
  saved(await s.save('pat', SAT));
  const {ok, message, form} = await postTrip(body, send, new AbortController()); assert.deepEqual([ok, form], [false, true]); assert.match(message, /^Nothing was saved: this trip would carry official warnings only/);
  plugs.memberOf = async () => ({channels: ['push'], anyHour: false, plan: 'paying', since: 0, until: SAT});
  const late = await postTrip(body, send, new AbortController()); assert.equal(late.ok, false); assert.match(late.message, /^Nothing was saved: your cover ends before this trip does/);
});

test('the planner\'s trip goes on in the form with all it had: its day, area, hours and own limits, and its stops and legs', async t => {
  const {plannedPrefill, withPlan} = await import('../web/app/brief-alert-prefill.ts'), {newDraft, tripRequest, draftProblem} = await import('../web/trip-form.ts'), region = globalThis.REGIONS['morro-bay'];
  const spot = (n, name) => ({id: `stop-${n}`, name, lat: 35.3, lon: -120.9, order: n - 1, notes: '', depth_ft: null}), legs = [{from: 'North Reef', to: 'Second Reef', nm: 2.5, minutes: 10, basis: 'straight', screen: {inside: false, screened: true}}];
  const sent = {region: 'morro-bay', species: 'reef', date: SAT, point: 'central', start_hour: 7, end_hour: 13, travel_mode: null, wind_limit: 11, gust_limit: 16, sea_limit: 4.5, launch_point: 'stop-2', targets: ['reef'], status: 'planned', plan: {spots: [spot(1, 'North Reef'), spot(2, 'Launch')], legs, window: {depart: '07:00', return_by: '13:00', hours: [7, 8, 9, 10, 11, 12]}, exports: []}};
  const {fields, date, notes} = plannedPrefill(sent, 'boat', region); assert.equal(date, SAT); assert.deepEqual(notes, []);
  assert.deepEqual(fields, {travel_mode: 'boat', point: 'central', start_hour: 7, end_hour: 13, wind_limit: 11, gust_limit: 16, sea_limit: 4.5});
  assert.deepEqual(plannedPrefill({...sent, wind_limit: null, gust_limit: null, sea_limit: null, point: 'nowhere'}, 'spear', region), {date: SAT, fields: {travel_mode: 'dive', point: '', start_hour: 7, end_hour: 13}, notes: ['alerts.prefill.area']});
  const s = world(t, at(THU, 12)); s.person('pat');
  const draft = (more = {}) => ({...newDraft(SAT, 'reef'), ...Object.fromEntries(Object.entries({...fields, launch_point: 'morro-bay-public-launch', boat_length_ft: 18, ...more}).map(([k, v]) => [k, String(v)]))});
  const save = async (more, told = {carries: 'first'}) => { assert.equal(draftProblem(draft(more), region, {min: THU, max: NEXT}), null); const id = saved(await s.call('pat', 'POST', '/api/trips', {...withPlan(tripRequest(draft(more), region), sent), ...told})); return (await s.list('pat')).trips.find(trip => trip.id === id); };
  const one = await save(); assert.equal(one.cover, 'first free trip'); assert.deepEqual(one.plan, sent.plan); assert.deepEqual([one.wind_limit, one.gust_limit, one.sea_limit, one.launch_point], [11, 16, 4.5, 'morro-bay-public-launch']);
  // Other hours in the form are the trip's hours: the plan's old ones don't hold beside them.
  await s.remove('pat', one.id); const two = await save({start_hour: 5, end_hour: 9}); assert.deepEqual(two.plan.window, {depart: '05:00', return_by: '09:00', hours: [5, 6, 7, 8]}); assert.equal(two.plan.spots.length, 2);
  await s.remove('pat', two.id); const night = await save({start_hour: 20, end_hour: 4, morning_hour: 18}); assert.deepEqual(night.plan.window, {depart: null, return_by: null, hours: []}); assert.equal(tripSpan({...night, plan: JSON.stringify(night.plan)}, 'America/Los_Angeles').end, at(SUN, 4));
  const plain = tripRequest(draft(), region); assert.equal(withPlan(plain, null), plain, 'and without the planner nothing is added');
});

// ---- the home page's button -------------------------------------------------------------------------------------------------

test('the home page is told which way a message goes out, and only where the free limits count', async t => {
  const s = world(t, at(THU, 12)), by = async () => (await s.call(null, 'GET', '/api/session')).json.watch_by;
  assert.equal(await by(), 'push'); plugs.email = s.sender; assert.equal(await by(), 'email'); plugs.text = s.sender; assert.equal(await by(), 'text');
  for (const limits of ['', 'soon', '2027-04-01T12:01-07:00']) { s.env.TRIP_LIMITS_FROM = limits; assert.equal(await by(), undefined); }
});

test('a trip begun on the home page is carried to the form, for a day, and nothing that is not ours', async () => {
  const {dropWatch, keepWatch, keptWatch, resumeWatch, watchFields, watchPorts, watchURL, WATCH_KEY} = await import('../web/watch-draft.ts');
  const {readFileSync} = await import('node:fs'), {ports} = JSON.parse(readFileSync(new URL('../dist/data/home-ports.json', import.meta.url), 'utf8'));
  const active = id => JSON.parse(readFileSync(new URL(`../regions/${id}/region.json`, import.meta.url), 'utf8')).status === 'active';
  assert.deepEqual(watchPorts(ports).map(p => p.id), ['morro-bay', 'port-san-luis']); for (const port of ports) assert.equal(port.status === 'active', active(port.region), port.id);
  const map = new Map(), store = {getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k)}, now = at(THU, 12);
  const draft = {region: 'morro-bay', port: 'port-san-luis', point: 'avila', date: SAT, start: 6, end: 13, how: 'boat'};
  assert.equal(keepWatch(draft, now, store), true); assert.deepEqual({...keptWatch(now + 23 * HOUR, store), at: 0}, {...draft, at: 0});
  assert.equal(resumeWatch(now, store), '/map?region=morro-bay&port=port-san-luis&profile=boat#alerts'); assert.equal(resumeWatch(now, store), null, 'once'); assert.ok(keptWatch(now, store), 'and the form still has it');
  assert.equal(keptWatch(now + 24 * HOUR, store), null); assert.equal(map.size, 0, 'an old one goes');
  assert.deepEqual(watchFields(draft), {travel_mode: 'boat', point: 'avila', start_hour: 6, end_hour: 13, launch_point: 'port-san-luis-launch'});
  assert.deepEqual([['morro-bay', 'boat'], ['morro-bay', 'kayak'], ['port-san-luis', 'kayak'], ['port-san-luis', 'shore']].map(([port, how]) => watchFields({...draft, port, how}).launch_point), ['morro-bay-public-launch', 'morro-bay-public-launch', 'elsewhere', undefined]);
  assert.match(watchURL({...draft, how: 'dive'}), /profile=spear#alerts$/);
  for (const wrong of [{date: '2027-03-31'}, {date: '2027-02-30'}, {date: '2028-01-01'}, {start: 24}, {start: 6.5}, {end: 6}, {how: 'plane'}, {port: '../x'}, {region: ''}, {point: '<b>'}]) assert.equal(keepWatch({...draft, ...wrong}, now, store), false, JSON.stringify(wrong));
  for (const text of ['{', '1', '[]', JSON.stringify({...draft, at: now + 1}), JSON.stringify({...draft, at: now, how: 'plane'}), JSON.stringify(draft)]) { map.set(WATCH_KEY, text); assert.equal(keptWatch(now, store), null, text); }
  keepWatch(draft, now, store); dropWatch(store); assert.equal(map.size, 0);
  const shut = {getItem() { throw Error('blocked'); }, setItem() { throw Error('blocked'); }, removeItem() { throw Error('blocked'); }};
  assert.equal(keepWatch(draft, now, shut), false); assert.equal(keptWatch(now, shut), null); assert.equal(resumeWatch(now, shut), null); dropWatch(shut);
});

// ---- ports that aren't covered yet ------------------------------------------------------------------------------------------

const letters = s => { const mails = []; plugs.letters = {send: async mail => { mails.push(mail); }}; return mails; };
const linkOf = mail => /https:\/\/skippercast\.com(\/port-news\/[0-9a-f]{64})/.exec(mail.text)[1];
const news = s => s.sql.prepare('SELECT email,port,confirmed_at FROM port_news ORDER BY rowid').all().map(r => ({...r}));
const PAT = 'pat@example.com';

test('"Tell me when this covers [port]" is off and stores nothing without a sender', async t => {
  const s = world(t, at(THU, 12)), dump = () => JSON.stringify(['port_news', 'request_limits'].map(table => s.sql.prepare(`SELECT * FROM ${table}`).all())), before = dump();
  const r = await s.call(null, 'POST', '/api/port-news', {email: PAT, port: 'san-diego'}); assert.equal(r.status, 404); assert.equal(dump(), before);
  assert.equal((await s.call(null, 'GET', '/port-news/' + 'a'.repeat(64))).status, 404);
});

test('the same while the free limits don\'t count, whatever the sender: no form, nothing asked, nothing stored; the links that were sent go on working', async t => {
  const s = world(t, at(THU, 12)), mails = letters(s), ask = port => s.call(null, 'POST', '/api/port-news', {email: PAT, port}), tap = path => s.call(null, 'POST', path, new URLSearchParams()), session = async () => (await s.call(null, 'GET', '/api/session')).json;
  assert.equal((await session()).watch_by, 'push'); for (const port of ['san-diego', 'monterey', 'santa-cruz']) assert.equal((await ask(port)).status, 202, port);
  const [one, two] = mails.map(linkOf), dump = () => JSON.stringify(['port_news', 'request_limits'].map(table => s.sql.prepare(`SELECT * FROM ${table}`).all()));
  for (const limits of [undefined, '', 'soon', '2027-04-01T12:01-07:00']) {
    s.env.TRIP_LIMITS_FROM = limits; const before = dump(), r = await ask('half-moon-bay'); assert.deepEqual([r.status, r.json.available], [404, false], String(limits)); assert.equal(dump(), before); assert.equal(mails.length, 3);
    const {watch_by, email_link} = await session(); assert.deepEqual([watch_by, email_link], [undefined, true], 'the home page shows neither');
  }
  assert.match((await s.call(null, 'GET', one)).text, /\/confirm"/); assert.equal((await tap(one + '/confirm')).to, one); assert.ok(news(s)[0].confirmed_at, 'asked for while they counted: it can still be confirmed');
  for (const path of [one, two]) assert.equal((await tap(path + '/remove')).status, 200); assert.equal(news(s).length, 1);
});

test('an address for a port counts once its link was confirmed, and the same link removes it', async t => {
  const s = world(t, at(THU, 12)), mails = letters(s), ask = (body, headers) => s.call(null, 'POST', '/api/port-news', {email: PAT, port: 'san-diego', ...body}, headers), tap = (path, headers) => s.call(null, 'POST', path, new URLSearchParams(), headers);
  for (const wrong of [{port: 'morro-bay'}, {port: 'port-san-luis'}, {port: 'nowhere'}, {port: ['san-diego']}, {port: undefined}, {email: 'pat'}, {email: ''}]) assert.equal((await ask(wrong)).status, 400, JSON.stringify(wrong));
  const foreign = await ask({}, {Origin: 'https://example.com', 'Sec-Fetch-Site': 'cross-site'}); assert.equal(foreign.status, 400); assert.match(foreign.text, /origin/i); assert.deepEqual([news(s), mails], [[], []]);
  assert.equal((await ask({email: ' Pat@Example.com ', date: SAT, start_hour: 6})).status, 202); assert.deepEqual(news(s), [{email: PAT, port: 'san-diego', confirmed_at: null}]);
  assert.deepEqual(s.sql.prepare('PRAGMA table_info(port_news)').all().map(c => c.name), ['id', 'email', 'port', 'asked_at', 'confirmed_at'], 'address, port and time only'); assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM trips').get().n, 0);
  const path = linkOf(mails[0]); assert.match(mails[0].subject, /San Diego/); assert.match(mails[0].text, /takes you off the list at any time/);
  // A scanner opens it: nothing happens.
  for (const method of ['GET', 'HEAD']) for (const p of [path, path + '/confirm', path + '/remove']) await s.call(null, method, p); assert.equal(news(s)[0].confirmed_at, null);
  for (const step of ['/confirm', '/remove']) assert.equal((await tap(path + step, {'Sec-Fetch-Site': 'cross-site', Origin: 'https://example.com'})).status, 403); assert.equal(news(s).length, 1);
  assert.match((await s.call(null, 'GET', path)).text, /p…@example\.com/);
  assert.equal((await tap(path + '/confirm')).to, path); const first = news(s)[0].confirmed_at; assert.ok(first);
  s.set(at(FRI, 12)); await tap(path + '/confirm'); assert.equal(news(s)[0].confirmed_at, first);
  // Asked again: the same answer, the same row and the same link; the letter in Spanish.
  assert.equal((await ask({lang: 'es'})).status, 202); assert.equal(news(s).length, 1); assert.equal(news(s)[0].confirmed_at, first); assert.equal(linkOf(mails[1]), path); assert.match(mails[1].text, /te quita de la lista/);
  await prune(s.env, at('2028-01-01', 0)); assert.equal(news(s).length, 1, 'a confirmed one stays');
  assert.match((await tap(path + '/remove')).text, /Your address is removed/); assert.deepEqual(news(s), []); assert.equal((await s.call(null, 'GET', path)).status, 404); assert.equal((await tap(path + '/confirm')).status, 404);
});

test('the link of a letter that was sent opens its page and removes the address, also without a sender', async t => {
  const s = world(t, at(THU, 12)), mails = letters(s); for (const port of ['san-diego', 'monterey']) await s.call(null, 'POST', '/api/port-news', {email: PAT, port});
  const [one, two] = mails.map(linkOf), tap = path => s.call(null, 'POST', path, new URLSearchParams()); await tap(one + '/confirm'); assert.match((await s.call(null, 'GET', two)).text, /\/confirm"/);
  plugs.letters = null;
  for (const lang of ['', '?lang=es']) for (const path of [one, two]) { const page = await s.call(null, 'GET', path + lang); assert.equal(page.status, 200); assert.match(page.text, /\/remove/); assert.doesNotMatch(page.text, /\/confirm/); assert.match(page.text, /p…@example\.com/); }
  assert.doesNotMatch((await s.call(null, 'GET', two)).text, /Shall we write/); assert.equal((await tap(two + '/confirm')).status, 404); assert.equal(news(s)[1].confirmed_at, null);
  assert.equal((await s.call(null, 'POST', '/api/port-news', {email: PAT, port: 'san-diego'})).status, 404);
  // Too old to confirm, and not deleted yet: it still opens, to remove.
  mails.length = 0; plugs.letters = {send: async () => {}}; s.set(at(THU, 12) + 7 * 24 * HOUR); const old = await s.call(null, 'GET', two); assert.equal(old.status, 200); assert.doesNotMatch(old.text, /\/confirm/);
  for (const path of [one, two]) assert.equal((await tap(path + '/remove')).status, 200); assert.deepEqual(news(s), []); assert.equal((await s.call(null, 'GET', one)).status, 404);
});

test('3. A port that isn\'t covered takes an email, never a trip watch.', async t => {
  // The live Worker knows every region (scripts/build-worker.mjs); the clock of these tests only Morro Bay.
  const {readFileSync} = await import('node:fs'), read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')), {ports} = read('../dist/data/home-ports.json'), others = ports.filter(p => p.status !== 'active'); assert.ok(others.length > 5);
  for (const {region} of others) globalThis.REGIONS[region] ??= read(`../regions/${region}/region.json`);
  t.after(() => { for (const {region} of others) delete globalThis.REGIONS[region]; });
  const s = world(t, at(THU, 12), {offer: TERMS}), mails = letters(s); s.phone('pat'); s.person('pat'); s.person('old', '2026-10-01T00:00:00.000Z');
  let paid = false;
  plugs.memberOf = async () => paid ? {channels: ['push'], anyHour: false, plan: 'paying', since: 0} : null;
  for (const [i, port] of others.entries()) {
    s.set(at(THU, 12) + i * 16 * MINUTE);
    const elsewhere = {region: port.region, point: port.forecast_point, species: globalThis.REGIONS[port.region].species[0], launch_point: null}, owner = `skipper ${i}`; s.person(owner);
    // Free: the alerts it always had, no free trip used, no offer. A member has his schedule there too.
    for (paid of [false, true]) { const r = await s.save(owner, SAT, elsewhere); saved(r); assert.deepEqual(r.json, {id: r.json.id, cover: paid ? 'member' : 'as before'}, port.id); assert.equal((await s.call(owner, 'GET', `/offer?trip=${r.json.id}`)).status, 404); }
    paid = false; assert.equal(s.first(owner), undefined); assert.deepEqual((await s.list(owner)).next_trip, {cover: 'first free trip', in_the_way: []}, 'and it is in nobody\'s way');
    assert.equal((await s.call(null, 'POST', '/api/port-news', {email: PAT, port: port.id})).status, 202, port.id); s.sql.exec('DELETE FROM request_limits');
  }
  assert.equal(news(s).length, others.length); assert.equal(mails.length, others.length);
  // Beside a warnings-only trip at Morro Bay it takes no place either.
  s.set(at(THU, 23)); saved(await s.save('pat', FRI)); const south = ports.find(p => p.id === 'san-diego'), there = {region: south.region, point: south.forecast_point, species: globalThis.REGIONS[south.region].species[0], launch_point: null};
  saved(await s.save('pat', SAT, there)); assert.equal((await s.save('pat', SUN, KNOWS)).json.cover, 'free'); saved(await s.save('pat', SUN, there)); assert.equal((await s.list('pat')).next_trip.in_the_way.length, 1);
});

test('an address nobody confirmed goes after seven days; one address gets three letters in 15 minutes', async t => {
  const s = world(t, at(THU, 12)), mails = letters(s);
  for (let i = 0; i < 5; i++) assert.equal((await s.call(null, 'POST', '/api/port-news', {email: PAT, port: 'san-diego'})).status, 202, 'the answer tells nothing'); assert.equal(mails.length, 3);
  const path = linkOf(mails[0]); s.set(at(THU, 12) + 7 * 24 * HOUR); assert.equal((await s.call(null, 'POST', path + '/confirm', new URLSearchParams())).status, 404); await prune(s.env, s.now); assert.deepEqual(news(s), []);
});

test('the address goes at once with the account that has it, and nobody else\'s does', async t => {
  const s = world(t, at(THU, 12)), mails = letters(s); s.person('pat');
  s.sql.prepare("INSERT INTO account_email(user_id,email,verified_at) VALUES('pat',?,'2027-03-01')").run(PAT);
  for (const [email, port] of [[PAT, 'san-diego'], [PAT, 'monterey'], ['ann@example.com', 'san-diego']]) assert.equal((await s.call(null, 'POST', '/api/port-news', {email, port})).status, 202);
  await s.call(null, 'POST', linkOf(mails[0]) + '/confirm', new URLSearchParams());
  assert.deepEqual((await s.call('pat', 'GET', '/api/privacy')).json.port_news.map(r => r.port).sort(), ['monterey', 'san-diego']);
  const before = news(s), refused = await s.call('pat', 'DELETE', '/api/privacy');
  assert.equal(refused.status, 409); assert.equal(refused.json.record_stays, true); assert.deepEqual(news(s), before);
  assert.equal((await s.call('pat', 'DELETE', '/api/privacy', {confirmed: true})).status, 200); assert.deepEqual(news(s).map(r => r.email), ['ann@example.com']);
});
