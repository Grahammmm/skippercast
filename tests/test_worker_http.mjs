// HTTP-level coverage for Worker routes that were only unit-tested before:
// the model API through worker.fetch, the per-owner request budget,
// push subscriptions, delivery pruning, page shells, typed errors and health.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html', '/index.html': '/index.0123456789.html', '/landing.html': '/landing.0123456789.html', '/app.html': '/app.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
import {withSessions} from './fixtures/test-sessions.mjs';
import {feedBucket} from './fixtures/feed-bucket.mjs';
const {default: deployed, checkTrips, ClientError} = await import('../server/index.ts');
// Private routes are reached through real session cookies (fixtures/test-sessions.mjs).
const worker = withSessions(deployed);

function database() {
  const sql = new DatabaseSync(':memory:'), journal = read('../drizzle/meta/_journal.json');
  for (const {tag} of [...journal.entries].sort((a, b) => a.idx - b.idx)) sql.exec(readFileSync(new URL(`../drizzle/${tag}.sql`, import.meta.url), 'utf8'));
  // Test-only hook: awaited just before a subscriptions INSERT executes (either VALUES or SELECT form).
  const hooks = {beforeSubscriptionWrite: null};
  const adapter = {prepare(query) { let args = []; const statement = sql.prepare(query); return {bind(...a) { args = a; return this; }, async first() { return statement.get(...args) || null; }, async all() { return {results: statement.all(...args)}; }, async run() { if (hooks.beforeSubscriptionWrite && /^\s*INSERT INTO subscriptions\b/i.test(query)) await hooks.beforeSubscriptionWrite(args); const info = statement.run(...args); return {meta: {changes: Number(info.changes)}}; }}; },
    async batch(queries) { sql.exec('BEGIN'); try { const out = []; for (const q of queries) out.push(await q.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } }};
  return {sql, adapter, hooks};
}
const origin = 'https://skippercast.com';
function request(path, {owner, method = 'GET', body} = {}) {
  const headers = {'Content-Type': 'application/json'};
  if (owner) headers['x-test-owner'] = owner;
  if (method !== 'GET') headers.Origin = origin;
  return new Request(origin + path, {method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)});
}
// JSON error bodies carry the request id from the X-Request-Id header; the rest
// of the body is compared exactly.
async function errorBody(response) {
  const {request_id, ...rest} = await response.json();
  assert.match(request_id, /^[\w-]{8,64}$/);
  assert.equal(request_id, response.headers.get('X-Request-Id'));
  return rest;
}
const b64url = bytes => Buffer.from(bytes).toString('base64url');
async function pushKeys() {
  const client = await crypto.subtle.generateKey({name: 'ECDH', namedCurve: 'P-256'}, true, ['deriveBits']);
  return {p256dh: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', client.publicKey))), auth: b64url(crypto.getRandomValues(new Uint8Array(16)))};
}
async function vapid() {
  const pair = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, true, ['sign', 'verify']);
  return {VAPID_PUBLIC_KEY: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))), VAPID_PRIVATE_KEY: (await crypto.subtle.exportKey('jwk', pair.privateKey)).d};
}

// A 2x2 wind tile at (35, -121) whose first step is "now", so the answer has values.
function windTile(start) {
  const q16 = values => Buffer.from(new Int16Array(values.map(v => Math.round(v / 0.01))).buffer).toString('base64');
  const field = value => ({scale: 0.01, data: q16(Array(2 * 4).fill(value))});
  return {schema_version: 1, model: 'gfs_global', key: '35_-121', times: [start, start + 3600], lat0: 35, lon0: -121, dlat: 0.25, dlon: 0.25, nlat: 2, nlon: 2,
    sea: Buffer.from([0xf0]).toString('base64'), fields: {u10: field(0), v10: field(-5), gust: field(8)}};
}

test('/api/om answers an Open-Meteo-style query through worker.fetch from the published tiles', async () => {
  const original = globalThis.fetch, requested = [];
  const start = Math.floor(Date.now() / 3600000) * 3600;
  globalThis.fetch = async () => { throw new Error('The forecast API must read the bound feed store'); };
  const bucket = {async get(key) {
    if (key === 'forecasts/.r2-current.json') return null;
    requested.push(key);
    if (key.endsWith('/manifest.json')) return {json: async () => ({model: 'gfs_global', tiles: ['35_-121'], meta: {last_run_initialisation_time: start, data_end_time: start + 3600}})};
    if (key.endsWith('/tiles/35_-121.json')) return {json: async () => windTile(start)};
    return null;
  }};
  try {
    const response = await worker.fetch(request('/api/om/v1/forecast?latitude=35.1&longitude=-120.9&models=gfs_global&hourly=wind_speed_10m,wind_gusts_10m&wind_speed_unit=kn&timezone=UTC&timeformat=unixtime&forecast_days=1'), {FEEDS: bucket});
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=300, s-maxage=300');
    const data = await response.json();
    assert.equal(data.hourly_units.wind_speed_10m, 'kn');
    const now = data.hourly.time.indexOf(start);
    assert.ok(now >= 0);assert.equal(data.hourly.wind_speed_10m[now], 9.7);assert.equal(data.hourly.wind_gusts_10m[now], 15.6);
    assert.deepEqual(requested, ['forecasts/gfs_global/manifest.json', 'forecasts/gfs_global/tiles/35_-121.json']);
    const bad = await worker.fetch(request('/api/om/v1/forecast?latitude=north&longitude=-120.9'), {FEEDS: feedBucket()});
    assert.equal(bad.status, 400);assert.equal((await bad.json()).error, true);
    assert.equal((await worker.fetch(request('/api/om/data/not_a_model/static/meta.json'), {FEEDS: feedBucket()})).status, 400);
    assert.equal((await worker.fetch(request('/api/om/v1/other'), {FEEDS: feedBucket()})).status, 401, 'unknown om paths fall through to the private routes');
  } finally { globalThis.fetch = original; }
});

test('/api/om pins a real sampled tile while the release changes after manifest read', async () => {
  const start = Math.floor(Date.now() / 3600000) * 3600, objects = new Map(), reads = [];
  const hash = value => createHash('sha256').update(value).digest('hex');
  function release(cycle, speed) {
    const tile = windTile(start);
    tile.fields.v10.data = Buffer.from(new Int16Array(Array(8).fill(-speed * 100)).buffer).toString('base64');
    const rows = {'gfs_global/manifest.json': {cycle, tiles: ['35_-121']}, 'gfs_global/tiles/35_-121.json': tile}, files = {};
    for (const [path, row] of Object.entries(rows)) { const bytes = JSON.stringify(row), sha = hash(bytes); files[path] = sha; objects.set('forecasts/.r2-objects/' + sha, bytes); }
    const snapshot = JSON.stringify({schema_version: 1, files}), generation = hash(snapshot);
    objects.set(`forecasts/.r2-releases/${generation}.json`, snapshot);
    return {pointer: JSON.stringify({schema_version: 1, generation}), manifestKey: 'forecasts/.r2-objects/' + files['gfs_global/manifest.json']};
  }
  const old = release('old', 5), next = release('new', 10);
  objects.set('forecasts/.r2-current.json', old.pointer);
  const bucket = {async get(key) {
    reads.push(key); const bytes = objects.get(key); if (!bytes) return null;
    return {arrayBuffer: async () => new TextEncoder().encode(bytes).buffer, json: async () => {
      if (key === old.manifestKey) objects.set('forecasts/.r2-current.json', next.pointer);
      return JSON.parse(bytes);
    }};
  }};
  const query = '/api/om/v1/forecast?latitude=35.1&longitude=-120.9&models=gfs_global&hourly=wind_speed_10m&wind_speed_unit=ms&timezone=UTC&timeformat=unixtime&forecast_days=1';
  const r = await worker.fetch(request(query), {FEEDS: bucket}); assert.equal(r.status, 200);
  const row = await r.json(), i = row.hourly.time.indexOf(start); assert.ok(i >= 0);
  assert.equal(row.hourly.wind_speed_10m[i], 5, 'first request samples its old snapshot despite promotion');
  assert.equal(reads.filter(key => key.endsWith('.r2-current.json')).length, 1);
  const updated = await (await worker.fetch(request(query), {FEEDS: bucket})).json();
  assert.equal(updated.hourly.wind_speed_10m[i], 10, 'next request observes the complete new release');
});

test('the per-owner budget allows 30 writes a minute, then answers 429', async () => {
  const {sql, adapter} = database(), realNow = Date.now, fixed = Date.now();
  Date.now = () => fixed;  // keep all requests inside one budget minute
  try {
    const body = {region: 'morro-bay', rating: 7, phase: 'fishing'};
    for (let i = 0; i < 30; i++) assert.equal((await worker.fetch(request('/api/comfort', {owner: 'alice', method: 'POST', body}), {DB: adapter})).status, 201);
    const limited = await worker.fetch(request('/api/comfort', {owner: 'alice', method: 'POST', body}), {DB: adapter});
    assert.equal(limited.status, 429);assert.deepEqual(await errorBody(limited), {error: 'Please try again shortly'});
    assert.equal((await worker.fetch(request('/api/comfort', {owner: 'bob', method: 'POST', body}), {DB: adapter})).status, 201, 'budgets are per owner');
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM comfort_feedback').get().n, 31);
  } finally { Date.now = realNow; sql.close(); }
});

test('push subscriptions: create, ownership, device cap, bad endpoints and delete over HTTP', async () => {
  const {sql, adapter} = database(), env = {DB: adapter};
  try {
    const keys = await pushKeys(), sub = n => ({endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`, keys});
    const created = await worker.fetch(request('/api/subscription', {owner: 'alice', method: 'POST', body: sub(1)}), env);
    assert.equal(created.status, 200);assert.deepEqual(await created.json(), {enabled: true});
    assert.equal((await worker.fetch(request('/api/subscription', {owner: 'alice', method: 'POST', body: sub(1)}), env)).status, 200, 're-subscribing is idempotent');
    assert.equal((await worker.fetch(request('/api/subscription', {owner: 'bob', method: 'POST', body: sub(1)}), env)).status, 409);
    for (let n = 2; n <= 5; n++) assert.equal((await worker.fetch(request('/api/subscription', {owner: 'alice', method: 'POST', body: sub(n)}), env)).status, 200);
    assert.equal((await worker.fetch(request('/api/subscription', {owner: 'alice', method: 'POST', body: sub(6)}), env)).status, 409, 'five devices at most');
    for (const endpoint of ['not a url', 'https://attacker.test/push', 42]) {
      const rejected = await worker.fetch(request('/api/subscription', {owner: 'alice', method: 'POST', body: {endpoint, keys}}), env);
      assert.equal(rejected.status, 400, String(endpoint));assert.match((await rejected.json()).error, /push endpoint rejected|subscription missing/);
    }
    assert.equal((await worker.fetch(request('/api/subscription', {owner: 'bob', method: 'POST', body: sub(9)}), env)).status, 200);
    const removed = await worker.fetch(request('/api/subscription', {owner: 'alice', method: 'DELETE', body: {all: true}}), env);
    assert.deepEqual(await removed.json(), {enabled: false});
    assert.deepEqual(sql.prepare('SELECT owner FROM subscriptions').all().map(r => r.owner), ['bob'], 'delete removes only the caller\'s devices');
  } finally { sql.close(); }
});

test('delivery to an expired push endpoint (410) prunes the subscription and holds the event in-app', async () => {
  const {sql, adapter} = database(), original = globalThis.fetch, keys = await pushKeys(), env = {DB: adapter, ...await vapid()};
  const date = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(new Date(Date.now() + 2 * 86400000));
  sql.prepare('INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('trip-1', 'alice', 'morro-bay', 'north', 'reef', date, 7, 13, 8, 12, 3, new Date().toISOString());
  sql.prepare('INSERT INTO subscriptions(id,owner,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)').run('s1', 'alice', 'https://fcm.googleapis.com/fcm/send/gone', keys.p256dh, keys.auth, new Date().toISOString());
  const pushes = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://fcm.googleapis.com/')) { pushes.push({url, init}); return new Response(null, {status: 410}); }
    return new Response('{}', {status: 503});  // feeds unavailable: the assessment is "unverified"
  };
  try {
    const result = await checkTrips(env);
    assert.equal(result.changes, 1);assert.equal(pushes.length, 1);
    assert.equal(pushes[0].init.redirect, 'manual');assert.match(pushes[0].init.headers.authorization || pushes[0].init.headers.Authorization, /^vapid /);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM subscriptions').get().n, 0, 'the 410 endpoint was pruned');
    assert.equal(sql.prepare('SELECT status FROM delivery_receipts').get().status, 'expired');
    assert.equal(sql.prepare('SELECT status FROM alert_events').get().status, 'held');
  } finally { globalThis.fetch = original; sql.close(); }
});

test('page shells are served from their fingerprinted file with no-store; other assets pass through', async () => {
  const requested = [];
  const ASSETS = {fetch: async req => { const path = new URL(req.url).pathname; requested.push([path, new URL(req.url).search]);
    return new Response('page', {headers: {'Content-Type': path.includes('.') ? 'text/javascript' : 'text/html', 'Cache-Control': 'public, max-age=31536000'}}); }};
  const shell = await worker.fetch(new Request(origin + '/?region=morro-bay'), {ASSETS});
  assert.equal(shell.status, 200);assert.equal(shell.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(requested[0], ['/app.0123456789', ''], 'hashed file, without .html or the visitor query');
  const asset = await worker.fetch(new Request(origin + '/app.0123456789.js'), {ASSETS});
  assert.equal(asset.headers.get('Cache-Control'), 'public, max-age=31536000', 'hashed assets keep their long cache');
  assert.equal((await worker.fetch(new Request(origin + '/'), {})).status, 404, 'no asset binding, no page');
});

test('a page path missing from SHELLS is fetched directly and still served no-store', async () => {
  const requested = [], saved = globalThis.SHELLS['/landing.html'];
  const ASSETS = {fetch: async req => { requested.push(new URL(req.url).pathname + new URL(req.url).search);
    return new Response('page', {headers: {'Content-Type': 'text/html', 'Cache-Control': 'public, max-age=31536000'}}); }};
  delete globalThis.SHELLS['/landing.html'];
  try {
    const shell = await worker.fetch(new Request(origin + '/?utm=x'), {ASSETS});
    assert.equal(shell.status, 200);assert.equal(shell.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(requested, ['/landing'], 'the page path itself, without .html or the visitor query');
  } finally { globalThis.SHELLS['/landing.html'] = saved; }
});

test('only typed client errors answer 400 with their message; dependency errors stay generic', async () => {
  const failing = {prepare() { throw Error('D1_ERROR: invalid column owner_x: SQLITE_ERROR'); }, async batch() { throw Error('invalid'); }};
  const response = await worker.fetch(request('/api/trips', {owner: 'alice'}), {DB: failing});
  assert.equal(response.status, 503, 'a storage error mentioning "invalid" is not a client error');
  assert.doesNotMatch((await response.json()).error, /D1|SQLITE|column/);
  const {sql, adapter} = database();
  try {
    const bad = await worker.fetch(request('/api/trips', {owner: 'alice', method: 'POST', body: '{"region":'}), {DB: adapter});
    assert.equal(bad.status, 400);assert.deepEqual(await errorBody(bad), {error: 'invalid JSON body'});
    const proto = await worker.fetch(request('/api/trips', {owner: 'alice', method: 'POST', body: {region: '__proto__', point: 'x', species: 'y'}}), {DB: adapter});
    assert.equal(proto.status, 400);assert.deepEqual(await errorBody(proto), {error: 'unknown area or species'});
    assert.equal((await worker.fetch(request('/api/intelligence?region=constructor'), {})).status, 404);
    assert.ok(new ClientError('x') instanceof Error);
  } finally { sql.close(); }
});

test('alert acknowledgement binds only a well-formed event id and only the caller\'s event', async () => {
  const {sql, adapter} = database(), env = {DB: adapter}, id = 'a'.repeat(64);
  sql.prepare('INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at) VALUES(?,?,?,?,?,?)').run(id, 't', 'alice', 'final', 'm', new Date().toISOString());
  sql.prepare('INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('t', 'alice', 'morro-bay', 'north', 'reef', '2026-10-01', 7, 13, 8, 12, 3, new Date().toISOString());
  try {
    for (const bad of [{id: {}}, {id: ['x']}, {id: 7}, {}, {id: 'short'}, {id: 'A'.repeat(64)}]) {
      const response = await worker.fetch(request('/api/events/ack', {owner: 'alice', method: 'POST', body: bad}), env);
      assert.equal(response.status, 400, JSON.stringify(bad));assert.deepEqual(await errorBody(response), {error: 'event id required'});
    }
    assert.equal((await worker.fetch(request('/api/events/ack', {owner: 'bob', method: 'POST', body: {id}}), env)).status, 404);
    assert.deepEqual(await (await worker.fetch(request('/api/events/ack', {owner: 'alice', method: 'POST', body: {id}}), env)).json(), {read: true});
    assert.equal(sql.prepare('SELECT status FROM alert_events').get().status, 'read');
    assert.ok(sql.prepare('SELECT final_delivered_at FROM trips').get().final_delivered_at, 'a final alert closes the trip');
  } finally { sql.close(); }
});

test('a repeated ack keeps the first read time; a trip final_delivered_at is set once, never moved', async t => {
  const {sql, adapter} = database(), env = {DB: adapter}, start = Date.parse('2026-11-01T12:00:00.000Z');
  t.mock.timers.enable({apis: ['Date'], now: start});
  const iso = ms => new Date(ms).toISOString(), push = iso(start - 60_000), hex = c => c.repeat(64);
  const tick = () => { t.mock.timers.setTime(Date.now() + 3_600_000); return iso(Date.now()); };
  const trip = (id, final = null) => sql.prepare('INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,created_at,final_delivered_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, 'alice', 'morro-bay', 'north', 'reef', '2026-11-02', 7, 13, 8, 12, 3, push, final);
  const event = (id, tripId, kind, status = 'pending', delivered = null) => sql.prepare('INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at,status,delivered_at) VALUES(?,?,?,?,?,?,?,?)').run(id, tripId, 'alice', kind, 'm', push, status, delivered);
  const ack = async (id, owner = 'alice') => { const r = await worker.fetch(request('/api/events/ack', {owner, method: 'POST', body: {id}}), env); return [r.status, await r.json()]; };
  const ev = id => sql.prepare('SELECT status,delivered_at FROM alert_events WHERE id=?').get(id);
  const fin = id => sql.prepare('SELECT final_delivered_at FROM trips WHERE id=?').get(id).final_delivered_at;
  const snap = () => JSON.stringify([sql.prepare('SELECT * FROM alert_events ORDER BY id').all(), sql.prepare('SELECT * FROM trips ORDER BY id').all()]);
  for (const id of ['t1', 't2', 't3', 't4']) trip(id);
  trip('t5', push);
  event(hex('b'), 't1', 'update'); event(hex('c'), 't1', 'update', 'delivered', push);
  event(hex('d'), 't2', 'final');
  event(hex('3'), 't3', 'final');
  event(hex('f'), 't3', 'missed-final'); event(hex('1'), 't4', 'final', 'delivered', push); event(hex('2'), 't5', 'final');
  try {
    // Another owner's id and a malformed id change nothing.
    let before = snap();
    assert.equal((await ack(hex('d'), 'bob'))[0], 404);
    assert.equal((await ack(hex('A')))[0], 400);
    assert.equal(snap(), before);
    // Pending non-final event: first ack sets the read time; a later ack keeps it; the trip row is untouched.
    const t1 = sql.prepare('SELECT * FROM trips WHERE id=?').get('t1'), first = tick();
    assert.deepEqual(await ack(hex('b')), [200, {read: true}]);
    assert.equal(ev(hex('b')).status, 'read'); assert.equal(ev(hex('b')).delivered_at, first);
    tick(); before = snap();
    assert.deepEqual(await ack(hex('b')), [200, {read: true}]);
    assert.equal(ev(hex('b')).delivered_at, first); assert.equal(snap(), before, 'a repeated ack writes nothing');
    // Delivered event keeps the push delivery time.
    assert.deepEqual(await ack(hex('c')), [200, {read: true}]);
    assert.equal(ev(hex('c')).status, 'read'); assert.equal(ev(hex('c')).delivered_at, push);
    assert.equal(JSON.stringify(sql.prepare('SELECT * FROM trips WHERE id=?').get('t1')), JSON.stringify(t1), 'non-final events leave the trip alone');
    // Final event acked twice: the trip keeps the first ack time; a later missed-final ack on the same trip does not move it.
    const closed = tick();
    assert.deepEqual(await ack(hex('d')), [200, {read: true}]);
    assert.equal(fin('t2'), closed);
    tick(); assert.deepEqual(await ack(hex('d')), [200, {read: true}]); assert.equal(fin('t2'), closed);
    event(hex('e'), 't2', 'missed-final');
    tick(); assert.deepEqual(await ack(hex('e')), [200, {read: true}]); assert.equal(fin('t2'), closed);
    // If already reported missed, reading the original final cannot close the trip for the report.
    const superseded = tick();
    assert.deepEqual(await ack(hex('3')), [200, {read: true}]);
    assert.equal(ev(hex('3')).delivered_at, superseded); assert.equal(fin('t3'), null);
    // Missed-final acked twice keeps the first time too.
    const missed = tick();
    assert.deepEqual(await ack(hex('f')), [200, {read: true}]); assert.equal(fin('t3'), missed);
    tick(); assert.deepEqual(await ack(hex('f')), [200, {read: true}]); assert.equal(fin('t3'), missed);
    // A trip closed by push delivery keeps that time when its final event is acked.
    tick(); assert.deepEqual(await ack(hex('2')), [200, {read: true}]); assert.equal(fin('t5'), push);
    // A delivered final event on an open trip: the event keeps its push time, the trip gets the ack time.
    const late = tick(); assert.deepEqual(await ack(hex('1')), [200, {read: true}]);
    assert.equal(ev(hex('1')).delivered_at, push); assert.equal(fin('t4'), late);
  } finally { sql.close(); }
});

test('the 20-active-trips limit is carried by the insert: parallel saves never exceed it, only active rows of this owner count', async () => {
  const {sql, adapter} = database(), env = {DB: adapter};
  // Yesterday by calendar day, not now minus 24 h: on the 25-hour DST-end day that is still today.
  const day = ms => new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(new Date(ms)), today = day(Date.now()), yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const seed = (owner, n, {date = today, enabled = 1, final = null} = {}) => { for (let i = 0; i < n; i++) sql.prepare('INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,enabled,created_at,final_delivered_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`${owner}-${date}-${enabled}-${final}-${i}`, owner, 'morro-bay', 'north', 'reef', date, 7, 13, 8, 12, 3, enabled, new Date().toISOString(), final); };
  const trip = (over = {}) => ({region: 'morro-bay', point: 'north', species: 'reef', date: today, start_hour: 7, end_hour: 13, wind_limit: 8, gust_limit: 12, sea_limit: 3, ...over});
  const save = (owner, over) => worker.fetch(request('/api/trips', {owner, method: 'POST', body: trip(over)}), env);
  const count = owner => sql.prepare('SELECT COUNT(*) AS n FROM trips WHERE owner=?').get(owner).n;
  const active = owner => sql.prepare('SELECT COUNT(*) AS n FROM trips WHERE owner=? AND enabled=1 AND final_delivered_at IS NULL AND date>=?').get(owner, today).n;
  try {
    // 19 active, then five saves at once over a DB whose every call yields (as D1 does): exactly one fits.
    seed('alice', 19);
    const later = f => async () => { await new Promise(r => setTimeout(r, 30)); return f(); };
    const slow = {DB: {prepare(q) { const s = adapter.prepare(q); return {bind(...a) { s.bind(...a); return this; }, first: later(() => s.first()), all: later(() => s.all()), run: later(() => s.run())}; }}};
    const parallel = await Promise.all(Array.from({length: 5}, () => worker.fetch(request('/api/trips', {owner: 'alice', method: 'POST', body: trip()}), slow)));
    assert.deepEqual(parallel.map(r => r.status).sort(), [201, 409, 409, 409, 409]);
    for (const r of parallel.filter(r => r.status === 409)) assert.deepEqual(await errorBody(r), {error: 'Limit of 20 active trips'});
    assert.equal(active('alice'), 20); assert.equal(count('alice'), 20);
    // At the limit: 409 with today's text, nothing written.
    const full = await save('alice');
    assert.equal(full.status, 409); assert.deepEqual(await errorBody(full), {error: 'Limit of 20 active trips'}); assert.equal(count('alice'), 20);
    // Another owner at the limit does not block this owner; rows that do not count do not block.
    seed('carol', 7, {enabled: 0}); seed('carol', 7, {final: new Date().toISOString()}); seed('carol', 6, {date: yesterday});
    const first = await save('carol');
    assert.equal(first.status, 201); assert.equal(count('carol'), 21); assert.equal(active('carol'), 1);
    // An invalid body is a 400 before any SQL.
    const bad = await save('dave', {sea_limit: 99});
    assert.equal(bad.status, 400); assert.deepEqual(await errorBody(bad), {error: 'invalid sea_limit'}); assert.equal(count('dave'), 0);
    // A saved row carries every posted field, as the old INSERT bound them.
    const boat = {name: 'Skiff', sea: 1.2, wind: 0.9, chop_period: 6}, plan = {spots: [], legs: [], window: {depart: '06:00', return_by: '15:00', hours: [6, 7]}, exports: []};
    const withBoat = await (await save('dave', {boat, plan, launch_point: 'harbor', targets: ['reef', 'halibut'], status: 'draft'})).json();
    const plain = await (await save('dave', {point: 'central', start_hour: 6, end_hour: 9, wind_limit: 10, gust_limit: 15, sea_limit: 4})).json();
    const rows = (await (await worker.fetch(request('/api/trips', {owner: 'dave'}), env)).json()).trips, byId = id => rows.find(r => r.id === id);
    const a = byId(withBoat.id), b = byId(plain.id);
    assert.equal(rows.length, 2);
    assert.deepEqual([a.owner, a.region, a.point, a.species, a.date, a.start_hour, a.end_hour, a.wind_limit, a.gust_limit, a.sea_limit, a.enabled], ['dave', 'morro-bay', 'north', 'reef', today, 7, 13, 8, 12, 3, 1]);
    assert.deepEqual([a.boat_name, a.boat_sea, a.boat_wind, a.boat_chop_period, a.launch_point, a.status], ['Skiff', 1.2, 0.9, 6, 'harbor', 'draft']);
    assert.deepEqual(a.targets, ['reef', 'halibut']); assert.deepEqual(a.plan, plan); assert.equal(a.created_at, a.updated_at); assert.ok(a.created_at);
    assert.deepEqual([b.point, b.start_hour, b.end_hour, b.wind_limit, b.gust_limit, b.sea_limit, b.enabled, b.status], ['central', 6, 9, 10, 15, 4, 1, 'planned']);
    assert.deepEqual([b.boat_name, b.boat_sea, b.boat_wind, b.boat_chop_period, b.launch_point, b.plan], [null, null, null, null, null, null]);
    assert.deepEqual(b.targets, ['reef']); assert.equal(b.created_at, b.updated_at);
  } finally { sql.close(); }
});

test('public health is minimal: no binding or secret presence is disclosed', async () => {
  const response = await worker.fetch(request('/api/health'), {DB: {}, FEEDS: {}, VAPID_PUBLIC_KEY: 'k', VAPID_PRIVATE_KEY: 'k', ANTHROPIC_API_KEY: 'k'});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {service: 'SkipperCast', version: read('../package.json').version, build: 'build-test', revision: null, revision_dirty: null});
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

// --- Notification-device admission: concurrent writes must hold the five-device cap and endpoint ownership ---
const subscriptionId = endpoint => createHash('sha256').update(endpoint).digest('hex');
const deviceEndpoint = n => `https://fcm.googleapis.com/fcm/send/race-device-${n}`;
const SEEDED_AT = '2026-01-01T00:00:00.000Z', LIMIT_MESSAGE = 'Limit of five notification devices. Stop notifications on another device to free a slot, or use Stop on all devices here.', OWNER_MESSAGE = 'Subscription belongs to another signed-in user';
function seedDevices(sql, owner, count, keys, first = 1) {
  for (let n = first; n < first + count; n++) sql.prepare('INSERT INTO subscriptions(id,owner,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)').run(subscriptionId(deviceEndpoint(`${owner}-${n}`)), owner, deviceEndpoint(`${owner}-${n}`), keys.p256dh, keys.auth, SEEDED_AT);
}
const storedDevices = sql => sql.prepare('SELECT id,owner,endpoint,p256dh,auth,created_at FROM subscriptions ORDER BY endpoint').all().map(row => ({...row}));
const post = (env, owner, body) => worker.fetch(request('/api/subscription', {owner, method: 'POST', body}), env);
// Holds every subscriptions write at the real SQL boundary until the test lets it through, in a chosen order.
async function raceSubscriptions({hooks}, env, calls, order) {
  const held = [];
  let arrived, timer;
  const ready = new Promise((resolve, reject) => { arrived = resolve; timer = setTimeout(() => reject(new Error('subscription writes never reached the barrier')), 3000); });
  hooks.beforeSubscriptionWrite = args => new Promise(resolve => { held.push({owner: args[1], endpoint: args[2], resolve}); if (held.length === calls.length) arrived(); });
  try {
    const pending = calls.map(c => post(env, c.owner, c.body));
    await ready;
    const responses = new Array(calls.length);
    for (const i of order) { for (const h of held) if (h.owner === calls[i].owner && h.endpoint === calls[i].body.endpoint) h.resolve(); responses[i] = await pending[i]; }
    return responses;
  } finally { clearTimeout(timer); hooks.beforeSubscriptionWrite = null; for (const h of held) h.resolve(); }
}

test('subscription_last_slot_is_atomic', async () => {
  for (const order of [[0, 1], [1, 0]]) {
    const db = database(), env = {DB: db.adapter};
    try {
      const keys = await pushKeys(), a = await pushKeys(), b = await pushKeys();
      seedDevices(db.sql, 'alice', 4, keys);
      const calls = [{owner: 'alice', body: {endpoint: deviceEndpoint('new-a'), keys: a}}, {owner: 'alice', body: {endpoint: deviceEndpoint('new-b'), keys: b}}];
      const responses = await raceSubscriptions(db, env, calls, order);
      assert.deepEqual(responses.map(r => r.status).sort(), [200, 409], `order ${order}`);
      const [winner, loser] = order;
      assert.deepEqual(await responses[winner].json(), {enabled: true});
      assert.deepEqual(await errorBody(responses[loser]), {error: LIMIT_MESSAGE});
      const rows = storedDevices(db.sql);
      assert.equal(rows.length, 5);
      assert.equal(rows.filter(r => r.endpoint === calls[loser].body.endpoint).length, 0, 'the refused endpoint is not stored');
      const kept = rows.find(r => r.endpoint === calls[winner].body.endpoint);
      assert.deepEqual([kept.owner, kept.p256dh, kept.auth], ['alice', calls[winner].body.keys.p256dh, calls[winner].body.keys.auth]);
    } finally { db.sql.close(); }
  }
  const db = database(), env = {DB: db.adapter};
  try {
    seedDevices(db.sql, 'alice', 3, await pushKeys());
    const calls = [{owner: 'alice', body: {endpoint: deviceEndpoint('new-a'), keys: await pushKeys()}}, {owner: 'alice', body: {endpoint: deviceEndpoint('new-b'), keys: await pushKeys()}}];
    const responses = await raceSubscriptions(db, env, calls, [0, 1]);
    assert.deepEqual(responses.map(r => r.status), [200, 200], 'three devices leave room for both');
    assert.equal(storedDevices(db.sql).length, 5);
  } finally { db.sql.close(); }
});

test('subscription_concurrent_claim_preserves_winning_owner_keys', async () => {
  for (const order of [[0, 1], [1, 0]]) {
    const db = database(), env = {DB: db.adapter};
    try {
      const endpoint = deviceEndpoint('claimed'), calls = [{owner: 'alice', body: {endpoint, keys: await pushKeys()}}, {owner: 'bob', body: {endpoint, keys: await pushKeys()}}];
      const responses = await raceSubscriptions(db, env, calls, order);
      const [winner, loser] = order;
      assert.deepEqual(responses.map(r => r.status).sort(), [200, 409], `order ${order}`);
      assert.deepEqual(await responses[winner].json(), {enabled: true});
      assert.deepEqual(await errorBody(responses[loser]), {error: OWNER_MESSAGE});
      const rows = storedDevices(db.sql);
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0].owner, rows[0].p256dh, rows[0].auth], [calls[winner].owner, calls[winner].body.keys.p256dh, calls[winner].body.keys.auth], 'owner and both keys come from the same winning request');
    } finally { db.sql.close(); }
  }
});

test('subscription_refresh_at_cap_changes_only_owned_keys', async () => {
  const db = database(), env = {DB: db.adapter};
  try {
    const old = await pushKeys(), fresh = await pushKeys();
    seedDevices(db.sql, 'alice', 5, old);
    const target = deviceEndpoint('alice-3'), before = storedDevices(db.sql).find(r => r.endpoint === target);
    for (const pass of ['new keys', 'identical keys']) {
      const response = await post(env, 'alice', {endpoint: target, keys: fresh});
      assert.equal(response.status, 200, pass);assert.deepEqual(await response.json(), {enabled: true});
      const rows = storedDevices(db.sql), after = rows.find(r => r.endpoint === target);
      assert.equal(rows.length, 5, pass);
      assert.deepEqual({...after, p256dh: before.p256dh, auth: before.auth}, before, 'id, owner, endpoint and created_at are unchanged');
      assert.deepEqual([after.p256dh, after.auth], [fresh.p256dh, fresh.auth]);
    }
    assert.equal(storedDevices(db.sql).filter(r => r.p256dh === old.p256dh).length, 4, 'other devices keep their keys');
  } finally { db.sql.close(); }
  const racing = database();
  try {
    seedDevices(racing.sql, 'alice', 4, await pushKeys());
    const keys = await pushKeys(), body = {endpoint: deviceEndpoint('same'), keys};
    const responses = await raceSubscriptions(racing, {DB: racing.adapter}, [{owner: 'alice', body}, {owner: 'alice', body}], [0, 1]);
    assert.deepEqual(responses.map(r => r.status), [200, 200], 'one device registered twice at once is not a second device');
    const rows = storedDevices(racing.sql);
    assert.equal(rows.length, 5);assert.equal(rows.filter(r => r.endpoint === body.endpoint).length, 1);
  } finally { racing.sql.close(); }
});

test('subscription_foreign_endpoint_is_unchanged_at_any_capacity', async () => {
  const db = database(), env = {DB: db.adapter};
  try {
    seedDevices(db.sql, 'bob', 1, await pushKeys());
    seedDevices(db.sql, 'alice', 2, await pushKeys());
    seedDevices(db.sql, 'carol', 5, await pushKeys());
    const target = deviceEndpoint('bob-1'), before = storedDevices(db.sql);
    for (const owner of ['alice', 'carol']) {
      const response = await post(env, owner, {endpoint: target, keys: await pushKeys()});
      assert.equal(response.status, 409, owner);assert.deepEqual(await errorBody(response), {error: OWNER_MESSAGE}, 'ownership wins over the capacity message');
    }
    assert.deepEqual(storedDevices(db.sql), before, 'every row is unchanged');
    // Independent owners each fill their own fifth slot.
    seedDevices(db.sql, 'dave', 4, await pushKeys());
    seedDevices(db.sql, 'erin', 4, await pushKeys());
    const calls = [{owner: 'dave', body: {endpoint: deviceEndpoint('dave-new'), keys: await pushKeys()}}, {owner: 'erin', body: {endpoint: deviceEndpoint('erin-new'), keys: await pushKeys()}}];
    assert.deepEqual((await raceSubscriptions(db, env, calls, [0, 1])).map(r => r.status), [200, 200]);
    assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM subscriptions WHERE owner IN ('dave','erin')").get().n, 10);
  } finally { db.sql.close(); }
  const over = database(), overEnv = {DB: over.adapter};
  try {
    seedDevices(over.sql, 'frank', 6, await pushKeys());
    const fresh = await pushKeys(), refused = await post(overEnv, 'frank', {endpoint: deviceEndpoint('frank-extra'), keys: fresh});
    assert.equal(refused.status, 409);assert.deepEqual(await errorBody(refused), {error: LIMIT_MESSAGE});
    assert.equal((await post(overEnv, 'frank', {endpoint: deviceEndpoint('frank-2'), keys: fresh})).status, 200, 'an over-limit owner may still refresh a device it owns');
    assert.equal(storedDevices(over.sql).length, 6, 'no row is added or deleted');
  } finally { over.sql.close(); }
});

test('subscription_post_bad_key_types_are_400_before_write', async () => {
  const db = database(), env = {DB: db.adapter}, keys = await pushKeys(), realError = console.error;
  console.error = () => {};
  try {
    seedDevices(db.sql, 'alice', 1, keys);
    seedDevices(db.sql, 'bob', 1, keys);
    const before = JSON.stringify(storedDevices(db.sql));
    let writes = 0;
    db.hooks.beforeSubscriptionWrite = () => { writes++; };
    const own = deviceEndpoint('alice-1'), foreign = deviceEndpoint('bob-1');
    const cases = [{p256dh: [keys.p256dh]}, {auth: [keys.auth]}, {p256dh: [keys.p256dh], auth: [keys.auth]}, {p256dh: {toString: null}}, {auth: {}}, {auth: 7}, {p256dh: null}];
    for (const endpoint of [own, foreign, deviceEndpoint('fresh')]) for (const bad of cases) {
      const response = await post(env, 'alice', {endpoint, keys: {...keys, ...bad}});
      assert.equal(response.status, 400);assert.deepEqual(await errorBody(response), {error: 'push keys invalid'});
    }
    assert.equal(writes, 0, 'no subscription write was attempted');
    assert.equal(JSON.stringify(storedDevices(db.sql)), before, 'rows are byte-identical');
    // Valid string keys and real dependency failures keep their statuses.
    assert.equal((await post(env, 'alice', {endpoint: own, keys})).status, 200);
    assert.equal((await post(env, 'alice', {endpoint: foreign, keys})).status, 409);
    db.hooks.beforeSubscriptionWrite = () => { throw Error('D1_ERROR: SQLITE_ERROR'); };
    assert.equal((await post(env, 'alice', {endpoint: deviceEndpoint('fresh'), keys})).status, 503);
  } finally { console.error = realError; db.sql.close(); }
});

test('subscription_refusals_and_storage_errors_do_not_claim_success', async () => {
  const db = database(), env = {DB: db.adapter}, keys = await pushKeys(), realError = console.error;
  console.error = () => {};
  try {
    const good = {endpoint: deviceEndpoint('plain'), keys};
    const malformed = await post(env, 'alice', '{"endpoint":');
    assert.equal(malformed.status, 400);assert.deepEqual(await errorBody(malformed), {error: 'invalid JSON body'});
    const oversized = await post(env, 'alice', JSON.stringify({...good, padding: 'x'.repeat(9000)}));
    assert.equal(oversized.status, 400);assert.deepEqual(await errorBody(oversized), {error: 'body too large'});
    assert.equal((await worker.fetch(request('/api/subscription', {method: 'POST', body: good}), env)).status, 401, 'anonymous callers are refused');
    const badOrigin = new Request(origin + '/api/subscription', {method: 'POST', headers: {'Content-Type': 'application/json', Origin: 'https://attacker.test', 'x-test-owner': 'alice'}, body: JSON.stringify(good)});
    const refusedOrigin = await worker.fetch(badOrigin, env);
    assert.notEqual(refusedOrigin.status, 200);assert.equal(storedDevices(db.sql).length, 0, 'nothing was stored by any refused request');
    // A failing write or classification read is a generic dependency error, never a success or a capacity claim.
    db.hooks.beforeSubscriptionWrite = () => { throw Error(`D1_ERROR: SQLITE_ERROR near subscriptions ${keys.auth}`); };
    const failed = await post(env, 'alice', good), failedText = await failed.text();
    db.hooks.beforeSubscriptionWrite = null;
    assert.equal(failed.status, 503);assert.doesNotMatch(failedText, /D1|SQLITE|subscriptions|enabled|Limit/);assert.ok(!failedText.includes(keys.auth) && !failedText.includes(keys.p256dh));
    assert.equal(storedDevices(db.sql).length, 0);
    seedDevices(db.sql, 'alice', 5, keys);
    const flaky = {prepare(query) { const statement = db.adapter.prepare(query); return /^SELECT owner FROM subscriptions/.test(query) ? {bind() { return this; }, async first() { throw Error('D1_ERROR: SQLITE_ERROR classification read'); }} : statement; }, batch: db.adapter.batch};
    const classified = await post({DB: flaky}, 'alice', {endpoint: deviceEndpoint('sixth'), keys}), classifiedText = await classified.text();
    assert.equal(classified.status, 503);assert.doesNotMatch(classifiedText, /D1|SQLITE|enabled|Limit/);
    assert.equal(storedDevices(db.sql).length, 5);
    // DELETE removes only the caller's devices and frees capacity for a later registration.
    seedDevices(db.sql, 'bob', 1, keys);
    assert.equal((await post(env, 'alice', {endpoint: deviceEndpoint('sixth'), keys})).status, 409);
    assert.deepEqual(await (await worker.fetch(request('/api/subscription', {owner: 'alice', method: 'DELETE', body: {all: true}}), env)).json(), {enabled: false});
    assert.deepEqual(storedDevices(db.sql).map(r => r.owner), ['bob']);
    assert.equal((await post(env, 'alice', {endpoint: deviceEndpoint('sixth'), keys})).status, 200, 'deleting frees the slots');
  } finally { console.error = realError; db.sql.close(); }
});

// --- Stopping notifications names its scope: one device by endpoint, or every device with all: true ---
const del = (env, owner, body) => worker.fetch(request('/api/subscription', {owner, method: 'DELETE', body}), env);
const deviceKey = owner => n => deviceEndpoint(`${owner}-${n}`);

test('delete_one_of_two_devices', async () => {
  const db = database(), env = {DB: db.adapter};
  try {
    const keys = await pushKeys();
    seedDevices(db.sql, 'alice', 2, keys);seedDevices(db.sql, 'bob', 1, keys);
    const before = storedDevices(db.sql), laptop = deviceKey('alice')(1), phone = deviceKey('alice')(2);
    const response = await del(env, 'alice', {endpoint: laptop});
    assert.equal(response.status, 200);assert.deepEqual(await response.json(), {enabled: false});
    const after = storedDevices(db.sql);
    assert.deepEqual(after.map(r => r.endpoint), before.filter(r => r.endpoint !== laptop).map(r => r.endpoint), 'only the named device is gone');
    assert.ok(after.every(r => before.some(b => b.id === r.id && b.p256dh === r.p256dh && b.auth === r.auth && b.owner === r.owner)), 'the other rows are unchanged');
    assert.ok(after.some(r => r.endpoint === phone));
    // Stopping the same device again finds nothing and changes nothing.
    assert.equal((await del(env, 'alice', {endpoint: laptop})).status, 404);
    assert.equal(storedDevices(db.sql).length, 2);
  } finally { db.sql.close(); }
});

test('delete_all_is_explicit_and_owner_scoped', async () => {
  const db = database(), env = {DB: db.adapter};
  try {
    const keys = await pushKeys();
    seedDevices(db.sql, 'alice', 5, keys);seedDevices(db.sql, 'bob', 2, keys);
    assert.equal((await post(env, 'alice', {endpoint: deviceEndpoint('sixth'), keys})).status, 409);
    for (const pass of ['first', 'repeat with no devices left']) {
      const response = await del(env, 'alice', {all: true});
      assert.equal(response.status, 200, pass);assert.deepEqual(await response.json(), {enabled: false}, pass);
      assert.deepEqual(storedDevices(db.sql).map(r => r.owner), ['bob', 'bob'], pass);
    }
    assert.equal((await post(env, 'alice', {endpoint: deviceEndpoint('sixth'), keys})).status, 200, 'the slots are free again');
  } finally { db.sql.close(); }
});

test('delete_foreign_matches_missing', async () => {
  const db = database(), env = {DB: db.adapter};
  try {
    const keys = await pushKeys();
    seedDevices(db.sql, 'alice', 1, keys);seedDevices(db.sql, 'bob', 1, keys);
    const before = storedDevices(db.sql);
    const foreign = await del(env, 'alice', {endpoint: deviceKey('bob')(1)}), absent = await del(env, 'alice', {endpoint: deviceEndpoint('nobody')});
    assert.equal(foreign.status, 404);assert.equal(absent.status, 404);
    const [a, b] = [await errorBody(foreign), await errorBody(absent)];
    assert.deepEqual(a, {error: 'Not found'});assert.deepEqual(a, b, 'a foreign endpoint answers exactly as a missing one');
    assert.deepEqual(storedDevices(db.sql), before, 'no row changed');
  } finally { db.sql.close(); }
});

test('delete_no_body_never_clears_account', async () => {
  const db = database(), env = {DB: db.adapter};
  try {
    const keys = await pushKeys();
    seedDevices(db.sql, 'alice', 3, keys);seedDevices(db.sql, 'bob', 1, keys);
    const before = storedDevices(db.sql), endpoint = deviceKey('alice')(1);
    const SCOPE = "Send this device's endpoint or all: true. Update this page before stopping notifications.";
    const cases = [
      ['no body', undefined, 'invalid JSON body'], ['zero-byte body', '', 'invalid JSON body'], ['malformed JSON', '{"endpoint":', 'invalid JSON body'],
      ['null', 'null', 'invalid JSON body'], ['array', [], 'invalid JSON body'], ['empty object', {}, SCOPE], ['other key only', {device: endpoint}, 'Only endpoint or all can be sent.'],
      ['mixed endpoint and all', {endpoint, all: true}, "Send this device's endpoint or all: true, not both."], ['unknown key beside endpoint', {endpoint, extra: 1}, 'Only endpoint or all can be sent.'],
      ['all false', {all: false}, 'all must be true'], ['all as string', {all: 'true'}, 'all must be true'],
      ['empty endpoint', {endpoint: ''}, 'invalid endpoint'], ['non-string endpoint', {endpoint: 7}, 'invalid endpoint'], ['overlong endpoint', {endpoint: 'https://fcm.googleapis.com/' + 'x'.repeat(2000)}, 'invalid endpoint'],
    ];
    for (const [name, body, message] of cases) {
      const response = await del(env, 'alice', body);
      assert.equal(response.status, 400, name);assert.deepEqual(await errorBody(response), {error: message}, name);
      assert.deepEqual(storedDevices(db.sql), before, `${name}: every row is preserved`);
    }
    assert.equal((await worker.fetch(request('/api/subscription', {method: 'DELETE', body: {all: true}}), env)).status, 401, 'signed-out callers are refused');
    const badOrigin = new Request(origin + '/api/subscription', {method: 'DELETE', headers: {'Content-Type': 'application/json', Origin: 'https://attacker.test', 'x-test-owner': 'alice'}, body: JSON.stringify({all: true})});
    assert.notEqual((await worker.fetch(badOrigin, env)).status, 200);
    assert.deepEqual(storedDevices(db.sql), before, 'refused callers deleted nothing');
  } finally { db.sql.close(); }
});

test('device_cap_explains_recovery', async () => {
  const db = database(), env = {DB: db.adapter};
  try {
    const keys = await pushKeys();
    seedDevices(db.sql, 'alice', 5, keys);seedDevices(db.sql, 'bob', 1, keys);
    const refused = await post(env, 'alice', {endpoint: deviceEndpoint('sixth'), keys});
    assert.equal(refused.status, 409);assert.deepEqual(await errorBody(refused), {error: LIMIT_MESSAGE});
    assert.match(LIMIT_MESSAGE, /Stop notifications on another device to free a slot/);
    assert.equal((await post(env, 'alice', {endpoint: deviceKey('alice')(3), keys})).status, 200, 'an owned device still refreshes at five');
    assert.equal((await post(env, 'alice', {endpoint: deviceKey('bob')(1), keys})).status, 409, 'a foreign endpoint keeps the ownership refusal');
    assert.equal((await del(env, 'alice', {endpoint: deviceKey('alice')(5)})).status, 200);
    assert.equal((await post(env, 'alice', {endpoint: deviceEndpoint('sixth'), keys})).status, 200, 'removing one device frees exactly one slot');
    assert.equal((await post(env, 'alice', {endpoint: deviceEndpoint('seventh'), keys})).status, 409);
  } finally { db.sql.close(); }
});
