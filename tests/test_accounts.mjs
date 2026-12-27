// SkipperCast accounts end to end through worker.fetch: passkey registration and
// sign-in with a software authenticator (real WebAuthn bytes, real verifier),
// session cookies, passkey management and account deletion.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {SoftwareAuthenticator} from './fixtures/software-authenticator.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../server/index.ts');
const {SESSION_SECONDS, COOKIE} = await import('../server/auth.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');

function database() {
  const sql = new DatabaseSync(':memory:'), journal = read('../drizzle/meta/_journal.json');
  for (const {tag} of [...journal.entries].sort((a, b) => a.idx - b.idx)) sql.exec(readFileSync(new URL(`../drizzle/${tag}.sql`, import.meta.url), 'utf8'));
  const adapter = {prepare(query) { let args = []; const statement = sql.prepare(query); return {bind(...a) { args = a; return this; }, async first() { return statement.get(...args) || null; }, async all() { return {results: statement.all(...args)}; }, async run() { const info = statement.run(...args); return {meta: {changes: Number(info.changes)}}; }}; },
    async batch(queries) { sql.exec('BEGIN'); try { const out = []; for (const q of queries) out.push(await q.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } }};
  return {sql, adapter};
}

const ORIGIN = 'https://skippercast.com';
const now = () => Math.floor(Date.now() / 1000);
let ipCounter = 0;
function client(adapter, {host = ORIGIN, provider = 'skippercast', extra} = {}) {
  const ip = '203.0.113.' + (++ipCounter);   // a fresh auth budget per client
  const env = {DB: adapter, TERMS_STAND_IN: 'true', ...(provider === null ? {} : {IDENTITY_PROVIDER: provider}), ...(extra ? {EXTRA_ORIGINS: extra} : {})};
  const jar = {cookie: null};
  async function call(path, {method = 'GET', body, origin = host, headers = {}} = {}) {
    const h = {'Content-Type': 'application/json', 'CF-Connecting-IP': ip, 'User-Agent': 'Mozilla/5.0 (test) Safari', ...headers};
    if (method !== 'GET') h.Origin = origin;
    if (jar.cookie) h.Cookie = `${COOKIE}=${jar.cookie}`;
    const response = await worker.fetch(new Request(host + path, {method, headers: h, body: body === undefined ? undefined : JSON.stringify(body)}), env);
    const set = response.headers.get('Set-Cookie');
    if (set) { const m = set.match(new RegExp(`^${COOKIE}=([^;]*)`)); jar.cookie = m[1] || null; }
    const data = await response.json().catch(() => null);
    return {status: response.status, data, setCookie: set, headers: response.headers};
  }
  return {call, jar, env};
}
async function register(c, auth, name = 'Skipper', origin = ORIGIN) {
  const options = await c.call('/api/auth/register/options', {method: 'POST', body: {display_name: name}});
  assert.equal(options.status, 200, JSON.stringify(options.data));
  const response = await auth.create(options.data, origin);
  return {options: options.data, response, result: await c.call('/api/auth/register/verify', {method: 'POST', body: {response, display_name: name}})};
}
async function login(c, auth, opts = {}) {
  const options = await c.call('/api/auth/login/options', {method: 'POST', body: {}});
  assert.equal(options.status, 200);
  const response = await auth.get(options.data, opts.origin || ORIGIN, opts);
  return {response, result: await c.call('/api/auth/login/verify', {method: 'POST', body: {response}})};
}
const trip = () => ({region: 'morro-bay', point: 'north', species: 'reef', date: new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles'}).format(new Date(Date.now() + 86400000)), start_hour: 7, end_hour: 13, wind_limit: 8, gust_limit: 12, sea_limit: 3});
// The per-IP budget counts in fixed wall-clock minutes (server/http.ts budget); a burst that straddles :00 would be split across two
// counters and never reach the limit. Start such a burst only when the current minute has time left.
const withinOneMinute = async () => { const left = 60000 - (Date.now() % 60000); if (left < 5000) await new Promise(r => setTimeout(r, left + 50)); };
/** Saving a trip asks for the terms first (tests/test_email_sign_in.mjs). */
const acceptTerms = async c => assert.equal((await c.call('/api/terms', {method: 'POST', body: {version: TRIP_TERMS.version}})).status, 201);
const count = (sql, table) => sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test('comfort_delete_is_owner_scoped_and_unknown_is_indistinguishable', async () => {
  const {sql, adapter} = database(), a = client(adapter), b = client(adapter);
  const aid = (await register(a, new SoftwareAuthenticator())).result.data.user.id;
  const bid = (await register(b, new SoftwareAuthenticator())).result.data.user.id;
  const seed = sql.prepare('INSERT INTO comfort_feedback(id,owner,region,observed_at,rating,context) VALUES(?,?,?,?,?,?)');
  for (const [id, owner] of [['own', aid], ['keep', aid], ['foreign', bid]]) seed.run(id, owner, 'morro-bay', '2026-11-01T12:00:00Z', 2, '{}');
  const remaining = JSON.stringify(sql.prepare("SELECT * FROM comfort_feedback WHERE id!='own' ORDER BY id").all());
  const del = (id, extra = {}) => a.call('/api/comfort/' + encodeURIComponent(id), {method: 'DELETE', headers: {'X-Request-Id': 'comfort-test'}, ...extra});
  const own = await del('own', {body: {owner: bid}});
  assert.equal(own.status, 200); assert.equal(own.data.deleted, true);
  const unknown = await del('missing');
  assert.equal(unknown.status, 404);
  for (const id of ['foreign', 'own', "x' OR 1=1 --", 'encoded/opaque%id']) {
    const r = await del(id);
    assert.equal(r.status, unknown.status);
    assert.equal(JSON.stringify(r.data), JSON.stringify(unknown.data));
    assert.equal(JSON.stringify([...r.headers]), JSON.stringify([...unknown.headers]));
  }
  assert.equal(JSON.stringify(sql.prepare('SELECT * FROM comfort_feedback ORDER BY id').all()), remaining);
  assert.equal((await a.call('/api/comfort')).data.feedback.map(f => f.id).join(), 'keep');
  const exported = (await a.call('/api/privacy')).data;
  assert.ok(!JSON.stringify(exported).includes('"id":"own"'));
  sql.close();
});

test('comfort_get_stays_latest_100_after_removal', async () => {
  const {sql, adapter} = database(), a = client(adapter);
  const owner = (await register(a, new SoftwareAuthenticator())).result.data.user.id;
  const seed = sql.prepare('INSERT INTO comfort_feedback(id,owner,region,observed_at,rating,context) VALUES(?,?,?,?,?,?)');
  for (let i = 0; i < 140; i++) seed.run('r' + i, owner, 'morro-bay', new Date(Date.UTC(2026, 9, 1) + i * 60000).toISOString(), 2, '{}');
  seed.run('other', 'another-owner', 'morro-bay', '2026-12-01T00:00:00Z', 9, '{}');
  const before = (await a.call('/api/comfort')).data.feedback;
  assert.equal(before.length, 100); assert.equal(before[0].id, 'r139'); assert.equal(before.at(-1).id, 'r40');
  assert.equal((await a.call('/api/comfort/r139', {method: 'DELETE'})).status, 200);
  const after = (await a.call('/api/comfort')).data.feedback;
  assert.equal(after.length, 100); assert.equal(after[0].id, 'r138'); assert.equal(after.at(-1).id, 'r39');
  assert.equal(count(sql, 'comfort_feedback'), 140);
  assert.equal(sql.prepare("SELECT rating FROM comfort_feedback WHERE id='other'").get().rating, 9);
  sql.close();
});

test('comfort_delete_respects_session_origin_budget_and_storage', async () => {
  const {sql, adapter} = database(), a = client(adapter);
  const owner = (await register(a, new SoftwareAuthenticator())).result.data.user.id;
  sql.prepare('INSERT INTO comfort_feedback VALUES(?,?,?,?,?,?)').run('keep', owner, 'morro-bay', '2026-11-01T00:00:00Z', 2, '{}');
  const path = '/api/comfort/keep', mutation = {method: 'DELETE'};
  assert.equal((await client(adapter).call(path, mutation)).status, 401);
  for (const origin of ['', 'https://evil.example']) assert.equal((await a.call(path, {...mutation, origin})).status, 400);
  const expired = client(adapter); expired.jar.cookie = 'expired-token'; seedSession(sql, owner, expired.jar.cookie, {expires: now() - 1});
  assert.equal((await expired.call(path, mutation)).status, 401);
  a.env.FEED_LIMITER = {limit: async () => ({success: false})};
  assert.equal((await a.call(path, mutation)).status, 429); delete a.env.FEED_LIMITER;
  const oldDB = a.env.DB;
  a.env.DB = {prepare(query) { if (query.startsWith('DELETE FROM comfort_feedback')) throw Error('private-row-canary'); return adapter.prepare(query); }};
  const failed = await a.call(path, mutation);
  assert.equal(failed.status, 503); assert.doesNotMatch(JSON.stringify(failed.data), /private-row-canary|keep/);
  a.env.DB = oldDB;
  await withinOneMinute();
  sql.prepare('DELETE FROM request_limits').run();
  for (let i = 0; i < 30; i++) assert.equal((await a.call('/api/comfort/absent', mutation)).status, 404);
  assert.equal((await a.call(path, mutation)).status, 429);
  assert.equal(count(sql, 'comfort_feedback'), 1);
  sql.close();
});

test('privacy_documents_per_report_retention_without_extension', () => {
  const html = readFileSync(new URL('../dist/privacy.html', import.meta.url), 'utf8');
  const row = html.match(/<th scope="row">Comfort ratings<\/th>[\s\S]*?<\/tr>/)?.[0];
  assert.ok(row.includes('Deleted 365 days after the rating, when you remove the report, or when you delete your account records.'));
  const doc = readFileSync(new URL('../docs/engineering/api-reference.md', import.meta.url), 'utf8');
  assert.equal((doc.match(/`DELETE \/api\/comfort\/:id`/g) ?? []).length, 1);
  assert.match(doc, /latest 100.*no total.*no cursor/);
});

test('register → session → private trip → sign out → 401 → sign in again', async () => {
  const {sql, adapter} = database(), c = client(adapter), auth = new SoftwareAuthenticator();
  assert.deepEqual((await c.call('/api/session')).data, {signedIn: false, publicKey: null, signIn: '/#account', user: null, is_admin: false, advisor: false});
  assert.equal((await c.call('/api/trips')).status, 401);

  const {options, result} = await register(c, auth, 'Graham');
  assert.equal(options.rp.id, 'skippercast.com');
  assert.equal(options.authenticatorSelection.residentKey, 'required');
  assert.equal(options.authenticatorSelection.userVerification, 'required');
  assert.equal(options.attestation, 'none');
  assert.equal(result.status, 201, JSON.stringify(result.data));
  const userId = result.data.user.id;
  assert.equal(result.data.user.display_name, 'Graham');
  assert.equal(options.user.id, userId, 'the passkey user handle is the account id');

  const session = (await c.call('/api/session')).data;
  assert.deepEqual([session.signedIn, session.signIn, session.user], [true, '/#account', {id: userId, display_name: 'Graham'}]);
  assert.equal(session.is_admin, false, 'TA-W2: an account is not an admin until grant-admin.mjs sets the role');
  await acceptTerms(c);
  const created = await c.call('/api/trips', {method: 'POST', body: trip()});
  assert.equal(created.status, 201);
  assert.equal(sql.prepare('SELECT owner FROM trips').get().owner, userId, 'owner is users.id');

  // Only sha256(token) is stored.
  const token = c.jar.cookie;
  assert.match(token, /^[\w-]{43}$/);
  const stored = sql.prepare('SELECT id,user_agent,expires_at FROM sessions').get();
  assert.equal(stored.id, createHash('sha256').update(token).digest('hex'));
  assert.ok(!JSON.stringify(sql.prepare('SELECT * FROM sessions').all()).includes(token));
  assert.equal(stored.user_agent, 'Mozilla/5.0 (test) Safari');
  assert.ok(Math.abs(stored.expires_at - (now() + SESSION_SECONDS)) < 5);

  const out = await c.call('/api/auth/logout', {method: 'POST', body: {}});
  assert.equal(out.status, 200);
  assert.match(out.setCookie, /Max-Age=0/);
  assert.equal(count(sql, 'sessions'), 0);
  assert.equal((await c.call('/api/trips')).status, 401);
  // The old token no longer works even if a client kept it.
  c.jar.cookie = token;
  assert.equal((await c.call('/api/trips')).status, 401);
  c.jar.cookie = null;

  const again = await login(c, auth);
  assert.equal(again.result.status, 200, JSON.stringify(again.result.data));
  assert.equal(again.result.data.user.id, userId);
  const trips = await c.call('/api/trips');
  assert.equal(trips.status, 200);
  assert.equal(trips.data.trips.length, 1);
  assert.ok(sql.prepare('SELECT last_used_at FROM passkeys').get().last_used_at);
  assert.equal(sql.prepare('SELECT counter FROM passkeys').get().counter, 1);
  sql.close();
});

test('signing in again from a signed-in browser replaces its session', async () => {
  const {sql, adapter} = database(), c = client(adapter), auth = new SoftwareAuthenticator();
  await register(c, auth);
  const before = c.jar.cookie;
  assert.equal((await login(c, auth)).result.status, 200);
  assert.notEqual(c.jar.cookie, before);
  assert.deepEqual(sql.prepare('SELECT id FROM sessions').all().map(r => r.id), [createHash('sha256').update(c.jar.cookie).digest('hex')]);
  sql.close();
});

test('the session cookie is __Host-, HttpOnly, Secure, SameSite=Lax, Path=/ and 30 days', async () => {
  const {sql, adapter} = database(), c = client(adapter);
  const {result} = await register(c, new SoftwareAuthenticator());
  const parts = result.setCookie.split(';').map(s => s.trim());
  assert.match(parts[0], /^__Host-sc_session=[\w-]{43}$/);
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', `Max-Age=${30 * 86400}`]) assert.ok(parts.includes(flag), flag);
  assert.ok(!parts.some(p => /^domain=/i.test(p)), '__Host- cookies carry no Domain');
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  sql.close();
});

test('challenges are single use and expire after five minutes', async () => {
  const {sql, adapter} = database(), c = client(adapter), auth = new SoftwareAuthenticator();
  const first = await register(c, auth);
  assert.equal(first.result.status, 201);
  // Replaying the same registration response: the challenge is gone.
  const replay = await c.call('/api/auth/register/verify', {method: 'POST', body: {response: first.response}});
  assert.equal(replay.status, 400);
  assert.equal(count(sql, 'users'), 1);

  await c.call('/api/auth/logout', {method: 'POST', body: {}});
  const signIn = await login(c, auth);
  assert.equal(signIn.result.status, 200);
  await c.call('/api/auth/logout', {method: 'POST', body: {}});
  const replayed = await c.call('/api/auth/login/verify', {method: 'POST', body: {response: signIn.response}});
  assert.equal(replayed.status, 400, 'an assertion cannot be replayed');
  assert.equal(c.jar.cookie, null);

  // A challenge older than five minutes is refused (and removed).
  const options = await c.call('/api/auth/login/options', {method: 'POST', body: {}});
  const row = sql.prepare('SELECT expires_at FROM auth_challenges WHERE challenge=?').get(options.data.challenge);
  assert.ok(Math.abs(row.expires_at - (now() + 300)) < 5);
  sql.prepare('UPDATE auth_challenges SET expires_at=? WHERE challenge=?').run(now() - 1, options.data.challenge);
  const late = await c.call('/api/auth/login/verify', {method: 'POST', body: {response: await auth.get(options.data, ORIGIN)}});
  assert.equal(late.status, 400);
  assert.match(late.data.error, /expired/);
  assert.equal(count(sql, 'auth_challenges'), 0);

  // A login challenge cannot be used to register, and vice versa.
  const loginOptions = await c.call('/api/auth/login/options', {method: 'POST', body: {}});
  const forged = await auth.create({...loginOptions.data, rp: {id: 'skippercast.com'}, user: {id: 'AAAA'}}, ORIGIN);
  assert.equal((await c.call('/api/auth/register/verify', {method: 'POST', body: {response: forged}})).status, 400);
  // An invented challenge is refused.
  const made = await auth.create({challenge: 'aW52ZW50ZWQ', rp: {id: 'skippercast.com'}, user: {id: 'AAAA'}}, ORIGIN);
  assert.equal((await c.call('/api/auth/register/verify', {method: 'POST', body: {response: made}})).status, 400);
  assert.equal(count(sql, 'users'), 1);
  sql.close();
});

test('wrong origin, wrong RP ID, unlisted host and missing user verification are rejected', async () => {
  const {sql, adapter} = database(), c = client(adapter);
  // clientDataJSON from another site.
  assert.equal((await register(c, new SoftwareAuthenticator(), 'x', 'https://evil.example')).result.status, 400);
  // Authenticator scoped to another RP ID.
  const options = await c.call('/api/auth/register/options', {method: 'POST', body: {}});
  const wrongRp = await new SoftwareAuthenticator().create(options.data, ORIGIN, {rpId: 'evil.example'});
  assert.equal((await c.call('/api/auth/register/verify', {method: 'POST', body: {response: wrongRp}})).status, 400);
  // No user verification (no Face ID / PIN).
  assert.equal((await register(c, new SoftwareAuthenticator({userVerified: false}))).result.status, 400);
  // The request itself from another Origin.
  const cross = await c.call('/api/auth/register/options', {method: 'POST', body: {}, origin: 'https://attacker.example'});
  assert.equal(cross.status, 400);
  assert.equal(cross.data.error, 'origin rejected');
  // A host this deployment does not list cannot mint passkeys for itself.
  const other = client(adapter, {host: 'https://skippercast.example'});
  const refused = await other.call('/api/auth/register/options', {method: 'POST', body: {}, origin: ORIGIN});
  assert.equal(refused.status, 400);
  assert.equal(count(sql, 'users'), 0);

  // A listed staging host uses its own RP ID; a passkey made there does not sign in on the apex.
  const staging = client(adapter, {host: 'https://skippercast.g4651.workers.dev', extra: 'https://skippercast.g4651.workers.dev'});
  const stagingAuth = new SoftwareAuthenticator();
  const made = await register(staging, stagingAuth, 's', 'https://skippercast.g4651.workers.dev');
  assert.equal(made.options.rp.id, 'skippercast.g4651.workers.dev');
  assert.equal(made.result.status, 201);
  const apex = client(adapter);
  const opts = await apex.call('/api/auth/login/options', {method: 'POST', body: {}});
  const crossRp = await stagingAuth.get(opts.data, ORIGIN, {rpId: 'skippercast.g4651.workers.dev'});
  assert.equal((await apex.call('/api/auth/login/verify', {method: 'POST', body: {response: crossRp}})).status, 400);
  sql.close();
});

test('a cloned authenticator (counter going backwards) is refused', async () => {
  const {sql, adapter} = database(), c = client(adapter), auth = new SoftwareAuthenticator();
  await register(c, auth);
  await c.call('/api/auth/logout', {method: 'POST', body: {}});
  assert.equal((await login(c, auth, {counter: 5})).result.status, 200);
  await c.call('/api/auth/logout', {method: 'POST', body: {}});
  assert.equal((await login(c, auth, {counter: 3})).result.status, 400);
  sql.close();
});

test('sessions expire after 30 days and renew when fewer than 15 days remain', async () => {
  const {sql, adapter} = database(), c = client(adapter);
  await register(c, new SoftwareAuthenticator());
  const token = c.jar.cookie;
  // 20 days left: no renewal.
  sql.prepare('UPDATE sessions SET expires_at=?').run(now() + 20 * 86400);
  const fresh = await c.call('/api/session');
  assert.equal(fresh.data.signedIn, true);
  assert.equal(fresh.setCookie, null);
  // 10 days left: renewed to 30 days, same token.
  sql.prepare('UPDATE sessions SET expires_at=?').run(now() + 10 * 86400);
  const renewed = await c.call('/api/trips');
  assert.equal(renewed.status, 200);
  assert.match(renewed.setCookie, new RegExp(`^${COOKIE}=${token}; Max-Age=${30 * 86400}; Path=/; Secure; HttpOnly; SameSite=Lax$`));
  assert.ok(Math.abs(sql.prepare('SELECT expires_at FROM sessions').get().expires_at - (now() + SESSION_SECONDS)) < 5);
  // Expired: signed out, and the row is removed.
  sql.prepare('UPDATE sessions SET expires_at=?').run(now() - 1);
  assert.equal((await c.call('/api/trips')).status, 401);
  assert.equal((await c.call('/api/session')).data.signedIn, false);
  assert.equal(count(sql, 'sessions'), 0);
  // Garbage cookies are ignored.
  c.jar.cookie = 'not-a-token';
  assert.equal((await c.call('/api/session')).data.signedIn, false);
  sql.close();
});

test('passkeys: add a second, list, remove; the last one cannot be removed', async () => {
  const {sql, adapter} = database(), c = client(adapter), phone = new SoftwareAuthenticator(), laptop = new SoftwareAuthenticator();
  const {result} = await register(c, phone, 'Graham');
  const userId = result.data.user.id;
  const list = async () => (await c.call('/api/auth/passkeys')).data.passkeys;
  const [only] = await list();
  assert.deepEqual(Object.keys(only).sort(), ['created_at', 'id', 'last_used_at', 'transports']);
  const last = await c.call('/api/auth/passkeys', {method: 'DELETE', body: {id: only.id}});
  assert.equal(last.status, 409);
  assert.match(last.data.error, /only passkey/);

  const options = await c.call('/api/auth/passkeys/options', {method: 'POST', body: {}});
  assert.equal(options.status, 200);
  assert.equal(options.data.user.id, userId);
  assert.deepEqual(options.data.excludeCredentials.map(x => x.id), [only.id], 'the same authenticator is not registered twice');
  const added = await c.call('/api/auth/passkeys', {method: 'POST', body: {response: await laptop.create(options.data, ORIGIN)}});
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.equal((await list()).length, 2);

  // Another account cannot remove or see these passkeys.
  const stranger = client(adapter);
  await register(stranger, new SoftwareAuthenticator());
  assert.equal((await stranger.call('/api/auth/passkeys', {method: 'DELETE', body: {id: only.id}})).status, 404);
  assert.equal((await stranger.call('/api/auth/passkeys')).data.passkeys.length, 1);

  assert.equal((await c.call('/api/auth/passkeys', {method: 'DELETE', body: {id: only.id}})).status, 200);
  assert.equal((await list()).length, 1);
  // The removed passkey no longer signs in; the remaining one does.
  await c.call('/api/auth/logout', {method: 'POST', body: {}});
  assert.equal((await login(c, phone)).result.status, 400);
  assert.equal((await login(c, laptop)).result.data.user.id, userId);
  // Signed out: managing passkeys needs a session.
  await c.call('/api/auth/logout', {method: 'POST', body: {}});
  assert.equal((await c.call('/api/auth/passkeys')).status, 401);
  assert.equal((await c.call('/api/auth/passkeys/options', {method: 'POST', body: {}})).status, 401);
  sql.close();
});

test('two parallel removals cannot delete the last passkey', async () => {
  const {sql, adapter} = database(), c = client(adapter);
  await register(c, new SoftwareAuthenticator());
  const options = await c.call('/api/auth/passkeys/options', {method: 'POST', body: {}});
  assert.equal((await c.call('/api/auth/passkeys', {method: 'POST', body: {response: await new SoftwareAuthenticator().create(options.data, ORIGIN)}})).status, 201);
  const ids = sql.prepare('SELECT id FROM passkeys').all().map(r => r.id);
  const results = await Promise.all(ids.map(id => c.call('/api/auth/passkeys', {method: 'DELETE', body: {id}})));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(count(sql, 'passkeys'), 1);
  sql.close();
});

test('export includes the account; deleting records deletes the account, passkeys and sessions', async () => {
  const {sql, adapter} = database(), c = client(adapter), other = client(adapter);
  const {result} = await register(c, new SoftwareAuthenticator(), 'Graham');
  await register(other, new SoftwareAuthenticator(), 'Other');
  const userId = result.data.user.id;
  await acceptTerms(c);
  await c.call('/api/trips', {method: 'POST', body: trip()});
  assert.equal((await c.call('/api/comfort', {method: 'POST', body: {region: 'morro-bay', rating: 7, phase: 'fishing'}})).status, 201);
  sql.prepare('INSERT INTO subscriptions(id,owner,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)').run('s1', userId, 'https://fcm.googleapis.com/x', 'k', 'a', 'x');
  sql.prepare('INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at) VALUES(?,?,?,?,?,?)').run('e1', 't', userId, 'change', 'm', new Date().toISOString());
  sql.prepare('INSERT INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at) VALUES(?,?,?,?,?)').run('r1', 'e1', 's1', 'sent', 'x');
  assert.equal((await c.call('/api/auth/passkeys/options', {method: 'POST', body: {}})).status, 200);   // a pending challenge tied to the account
  const exported = (await c.call('/api/privacy')).data;
  assert.equal(exported.account.user.id, userId);
  assert.equal(exported.account.user.display_name, 'Graham');
  assert.equal(exported.account.passkeys.length, 1);
  assert.ok(!('public_key' in exported.account.passkeys[0]));
  assert.equal(exported.account.sessions.length, 1);
  assert.equal(exported.trips.length, 1);

  const deleted = await c.call('/api/privacy', {method: 'DELETE', body: {confirmed: true}});
  assert.equal(deleted.status, 200);
  assert.match(deleted.setCookie, /Max-Age=0/);
  for (const [table, column] of [['users', 'id'], ['passkeys', 'user_id'], ['sessions', 'user_id'], ['auth_challenges', 'user_id'], ['trips', 'owner'], ['comfort_feedback', 'owner'], ['subscriptions', 'owner'], ['alert_events', 'owner']])
    assert.equal(sql.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column}=?`).get(userId).n, 0, table);
  assert.equal(count(sql, 'delivery_receipts'), 0);
  assert.equal((await c.call('/api/session')).data.signedIn, false);
  assert.equal(count(sql, 'users'), 1, 'the other account is untouched');
  assert.equal((await other.call('/api/session')).data.user.display_name, 'Other');
  sql.close();
});

test('forged identity headers and cookies never authenticate; provider none disables accounts', async () => {
  const {sql, adapter} = database(), c = client(adapter);
  const {result} = await register(c, new SoftwareAuthenticator());
  const userId = result.data.user.id;
  const forged = {'oai-authenticated-user-id': userId, 'oai-authenticated-user-email': 'a@example.test', 'x-test-owner': userId};
  const anon = client(adapter);
  assert.equal((await anon.call('/api/trips', {headers: forged})).status, 401);
  assert.equal((await anon.call('/api/session', {headers: forged})).data.signedIn, false);
  anon.jar.cookie = userId.padEnd(43, 'A');
  assert.equal((await anon.call('/api/trips')).status, 401, 'a cookie that is not a session token');

  // With IDENTITY_PROVIDER absent or none, even a valid session is ignored.
  for (const provider of [null, 'none', '', 'chatgpt-sites', 'constructor']) {
    const off = client(adapter, {provider});
    off.jar.cookie = c.jar.cookie;
    assert.equal((await off.call('/api/trips')).status, 401);
    const session = (await off.call('/api/session')).data;
    assert.equal(session.signedIn, false);
    assert.equal(session.signIn, null);
    assert.equal((await off.call('/api/auth/login/options', {method: 'POST', body: {}})).status, 404);
  }
  sql.close();
});

test('auth endpoints are rate-limited per IP', async () => {
  const {sql, adapter} = database(), c = client(adapter);
  await withinOneMinute();
  for (let i = 0; i < 20; i++) assert.equal((await c.call('/api/auth/login/options', {method: 'POST', body: {}})).status, 200);
  const limited = await c.call('/api/auth/login/options', {method: 'POST', body: {}});
  assert.equal(limited.status, 429);
  assert.equal((await client(adapter).call('/api/auth/login/options', {method: 'POST', body: {}})).status, 200, 'another IP is unaffected');
  sql.close();
});

test('the auth budget counts an IPv6 /64 once, whichever address in it sends', async () => {
  const {sql, adapter} = database(), c = client(adapter);
  const options = ip => c.call('/api/auth/login/options', {method: 'POST', body: {}, headers: {'CF-Connecting-IP': ip}});
  await withinOneMinute();
  for (let i = 1; i <= 20; i++) assert.equal((await options(`2001:db8:5:6::${i.toString(16)}`)).status, 200);
  assert.equal((await options('2001:db8:5:6:abcd:ef01:2345:6789')).status, 429, 'a fresh address in the same /64 is over the budget');
  assert.equal((await options('2001:db8:5:7::1')).status, 200, 'another /64 is unaffected');
  assert.equal(count(sql, 'auth_challenges'), 21);
  sql.close();
});

test('the cron prunes expired sessions and challenges', async () => {
  const {sql, adapter} = database();
  sql.prepare('INSERT INTO sessions(id,user_id,created_at,expires_at) VALUES(?,?,?,?),(?,?,?,?)').run('old', 'u', 'x', now() - 10, 'live', 'u', 'x', now() + 600);
  sql.prepare('INSERT INTO auth_challenges(id,challenge,kind,expires_at) VALUES(?,?,?,?),(?,?,?,?)').run('c1', 'a', 'login', now() - 10, 'c2', 'b', 'login', now() + 60);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({completed_at: new Date().toISOString()});
  try {
    const pending = [];
    await worker.scheduled({}, {DB: adapter}, {waitUntil: p => pending.push(p)});
    await Promise.all(pending);
  } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(sql.prepare('SELECT id FROM sessions').all().map(r => r.id), ['live']);
  assert.deepEqual(sql.prepare('SELECT id FROM auth_challenges').all().map(r => r.id), ['c2']);
  sql.close();
});

test('client: sign-in links stay in the page, and passkey errors read plainly', async () => {
  const {passkeyMessage, signInHref} = await import('../dist/account.js');
  // Sign-in links stay in the page (a full load of "/" would drop the region and view).
  assert.equal(signInHref('/#account'), '#account');
  for (const bad of [null, '', 'https://evil.example/#account', '//evil.example', 'javascript:alert(1)']) assert.equal(signInHref(bad), '', String(bad));
  const {hasAreaLink} = await import('../dist/home-port.js');
  assert.equal(hasAreaLink('https://skippercast.com/#account'), true, 'a direct #account link is not replaced by the port chooser');
  assert.match(passkeyMessage({name: 'NotAllowedError'}), /cancelled or timed out/);
  assert.match(passkeyMessage({name: 'InvalidStateError'}), /already has a passkey/);
  assert.match(passkeyMessage({status: 429, message: 'please try again shortly'}), /Too many attempts/);
  assert.equal(passkeyMessage({message: 'that passkey is not recognised here'}), 'That passkey is not recognised here.');
  const html = readFileSync(new URL('../dist/app.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /simplewebauthn/i, 'the map page does not load the passkey library; account.js adds it when a ceremony starts (SC0452-01)');
  // Destructive actions confirm in the page; window.confirm blocks the page and automation.
  for (const file of ['../dist/account.js', '../web/alerts.ts', '../web/app/TripAlerts.tsx']) assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /(^|[^.\w])confirm\(/, file);
  for (const file of ['../web/app/TripAlerts.tsx', '../dist/boat-profile.js']) assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /coming soon|chatgpt/i, file);
});

// SC0452-02: /api/session carries the advisor gate's own decision (server/advisor/gate.ts), so the masthead sends no HEAD /chat.html.
test('session_advisor_matches_gate: the session flag follows the gate that answers /chat.html, whoever asks', async () => {
  const {sql, adapter} = database();
  globalThis.SHELLS ??= {'/': '/index.0123456789.html'};
  const ASSETS = {fetch: async () => new Response('chat page', {status: 299})};
  const ask = (path, env, method = 'GET', cookie) => worker.fetch(new Request(ORIGIN + path, {method, headers: {'User-Agent': 'Mozilla/5.0 (test) Safari', ...(cookie ? {Cookie: `${COOKIE}=${cookie}`} : {})}}), {DB: adapter, ASSETS, ...env});
  const cases = [[{}, false], [{TEXT_ADVISOR_ENABLED: 'false'}, false], [{TEXT_ADVISOR_ENABLED: 'true'}, true], [{TEXT_ADVISOR_ENABLED: ' TRUE '}, true], [{TEXT_ADVISOR_ENABLED: 'yes'}, false], [{TEXT_ADVISOR_ENABLED: '1'}, false], [{TEXT_ADVISOR_ENABLED: ''}, false]];
  const auth = new SoftwareAuthenticator(), c = client(adapter);
  assert.equal((await register(c, auth, 'Graham')).result.status, 201);
  const cookie = c.jar.cookie;
  for (const provider of ['skippercast', null]) for (const [flags, expected] of cases) {
    const env = {...(provider === null ? {} : {IDENTITY_PROVIDER: provider}), ...flags};
    const chat = await ask('/chat.html', env, 'HEAD');
    assert.equal(chat.status === 404, !expected, `the gate: ${JSON.stringify(env)}`);
    for (const who of [undefined, cookie]) {
      const answer = await ask('/api/session', env, 'GET', who);
      assert.equal(answer.status, 200);
      const body = await answer.json();
      assert.equal(body.advisor, expected, `session flag ${JSON.stringify(env)} ${who ? 'signed in' : 'signed out'}`);
      assert.equal(typeof body.advisor, 'boolean');
      for (const key of ['signedIn', 'publicKey', 'signIn', 'user', 'is_admin']) assert.ok(key in body, key);
    }
  }
  sql.close();
});

// SC1822-01: the deletion copy names every record DELETE /api/privacy removes and the retention of the ones with no age limit.
test('delete_confirmation_names_all_private_record_categories', () => {
  const src = readFileSync(new URL('../web/app/TripAlerts.tsx', import.meta.url), 'utf8');
  // Only the plan notice is conditional; the catalogue question must always follow it.
  assert.ok(src.includes(`<p id={id}>{closing ? <strong>{closing[lang]} </strong> : null}{t('alerts.confirm', lang)}</p>`), 'ConfirmDelete paragraph');
  const sentence = JSON.parse(readFileSync(new URL('../catalog/app/strings.json', import.meta.url), 'utf8')).strings['alerts.confirm'].en;
  for (const word of ['account', 'passkeys', 'sign-in sessions', 'pending sign-in requests', 'saved trips', 'notification subscriptions', 'assessments', 'notification delivery records', 'comfort feedback', 'catch log', 'saved spots', 'This cannot be undone.']) assert.ok(sentence.includes(word), word);
  assert.match(src, /role="alertdialog"[\s\S]*alerts\.cancel[\s\S]*alerts\.confirmYes/);
  const strings = JSON.parse(readFileSync(new URL('../catalog/app/strings.json', import.meta.url), 'utf8')).strings;
  assert.equal(strings['alerts.cancel'].en, 'Cancel');
  assert.equal(strings['alerts.confirmYes'].en, 'Yes, delete my account', 'not "everything": the records stay');
  assert.ok(strings['alerts.confirm'].es.includes('Esto no se puede deshacer.'), 'the Spanish keeps the irreversibility');
});

test('privacy_copy_distinguishes_retained_log_and_spots', () => {
  const src = readFileSync(new URL('../web/app/TripAlerts.tsx', import.meta.url), 'utf8');
  assert.match(src, /<p>\{t\('alerts\.privacy\.body', lang\)\}<\/p>/, 'privacy paragraph');
  const para = JSON.parse(readFileSync(new URL('../catalog/app/strings.json', import.meta.url), 'utf8')).strings['alerts.privacy.body'].en;
  assert.ok(para.includes('catch-log entries and saved spots are stored privately'));
  assert.ok(para.includes('Comfort feedback is retained for one year; trips and assessments for 90 days, or four years if we checked the trip and you saved it after accepting the terms.'));
  assert.ok(para.includes('Catch-log entries and saved spots are kept until you delete them or delete your account.'));
  assert.doesNotMatch(para, /(catch|spots)[^.]*(90 days|one year)/i);
});

test('account_fine_print_names_log_and_spots', () => {
  // SC0922-14: the account copy lives in the catalogue (English values here; dist/account.js reads them as its defaults).
  const src = Object.values(JSON.parse(readFileSync(new URL('../catalog/app/strings.json', import.meta.url), 'utf8')).strings).map(e => e.en).join('\n');
  assert.ok(src.includes('SkipperCast stores only its public key. Saved trips, alerts, boat comfort feedback, catch-log entries and saved spots belong to your account, and you can delete the account at any time.'));
  assert.ok(src.includes('Delete your SkipperCast account and all saved trips, alerts, notification devices, catch log, saved spots and comfort feedback?'));
});

// --- session list and end-others (SC2252-01) ---
const sha = t => createHash('sha256').update(t).digest('hex');
const seedSession = (sql, userId, token, {ua = null, expires = now() + 1000, created = new Date().toISOString()} = {}) =>
  sql.prepare('INSERT INTO sessions(id,user_id,created_at,expires_at,user_agent) VALUES(?,?,?,?,?)').run(sha(token), userId, created, expires, ua);
const userId = sql => sql.prepare('SELECT id FROM users ORDER BY created_at LIMIT 1').get().id;
const withToken = (c, token) => { c.jar.cookie = token; };

test('sessions_list_is_active_owner_only_and_current_marked', async () => {
  const {sql, adapter} = database(), a = client(adapter), b = client(adapter);
  await register(a, new SoftwareAuthenticator(), 'A');
  await register(b, new SoftwareAuthenticator(), 'B');
  const [ua, ub] = sql.prepare('SELECT id FROM users ORDER BY created_at, id').all().map(r => r.id);
  const aid = sql.prepare('SELECT user_id FROM sessions WHERE id=?').get(sha(a.jar.cookie)).user_id;
  const other = aid === ua ? ub : ua;
  seedSession(sql, aid, 'canary-token-one', {ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Version/17.0 Mobile Safari/604.1', created: '2020-01-01T00:00:00.000Z'});
  seedSession(sql, aid, 'canary-token-expired', {expires: now(), ua: 'Firefox/1 Windows'});
  seedSession(sql, other, 'canary-token-foreign', {ua: 'Firefox/1 Windows'});
  const r = await a.call('/api/auth/sessions');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.data), ['sessions']);
  assert.equal(r.data.sessions.length, 2);
  for (const s of r.data.sessions) assert.deepEqual(Object.keys(s), ['current', 'created_at', 'expires_at', 'device']);
  assert.equal(r.data.sessions[0].created_at, '2020-01-01T00:00:00.000Z');
  assert.equal(r.data.sessions[0].device, 'Safari on iPhone');
  assert.equal(r.data.sessions[0].current, false);
  assert.equal(r.data.sessions[1].current, true);
  assert.equal(typeof r.data.sessions[1].expires_at, 'number');
  const text = JSON.stringify(r.data);
  for (const leak of [aid, other, sha(a.jar.cookie), sha('canary-token-one'), 'canary-token', 'Mozilla', '17_0', 'CPU']) assert.ok(!text.includes(leak), leak);
  sql.close();
});

test('sessions_device_fixed_table_and_unknown', async () => {
  const {deviceLabel} = await import('../server/auth.ts');
  const rows = [
    ['Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537 Edg/120', 'Edge on Windows'],
    ['Mozilla/5.0 (Windows NT 10.0; rv:1) Firefox/120', 'Firefox on Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X) Firefox/120', 'Firefox on Mac'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:1) Firefox/120', 'Firefox on Linux'],
    ['Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537', 'Chrome on Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/120 Safari/537', 'Chrome on Mac'],
    ['Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537', 'Chrome on Android'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Version/17.0 Mobile Safari/604.1', 'Safari on iPhone'],
    ['Mozilla/5.0 (iPad; CPU OS 17_0) Version/17.0 Mobile Safari/604.1', 'Safari on iPad'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X) Version/17.0 Safari/605.1', 'Safari on Mac'],
    // Precedence and fallbacks.
    ['Mozilla/5.0 (Linux; Android 14) Safari/537 Version/4', 'Unknown browser'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) CriOS/120 Mobile Safari/604.1', 'Unknown browser'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) FxiOS/120 Version/17 Mobile Safari/604.1', 'Unknown browser'],
    ['Mozilla/5.0 (X11; Linux x86_64) Chrome/120 Safari/537', 'Unknown browser'],
    ['Mozilla/5.0 (Macintosh) Edg/120 Chrome/120', 'Unknown browser'],
    ['Mozilla/5.0 (Linux; Android 14) Chrome/120 EdgA/120', 'Unknown browser'],
    ['curl/8.0 <script>alert(1)</script>', 'Unknown browser'],
    ['Mozilla/5.0 (Windows NT 10', 'Unknown browser'],
    ['', 'Unknown browser'], [null, 'Unknown browser'], [undefined, 'Unknown browser']];
  for (const [ua, want] of rows) assert.equal(deviceLabel(ua), want, String(ua));
});

test('sessions_end_others_counts_actual_rows_and_preserves_current_and_other_owner', async () => {
  const {sql, adapter} = database(), a = client(adapter), b = client(adapter);
  await register(a, new SoftwareAuthenticator(), 'A');
  await register(b, new SoftwareAuthenticator(), 'B');
  const aid = sql.prepare('SELECT user_id FROM sessions WHERE id=?').get(sha(a.jar.cookie)).user_id;
  const bid = sql.prepare('SELECT user_id FROM sessions WHERE id=?').get(sha(b.jar.cookie)).user_id;
  assert.equal((await a.call('/api/auth/sessions/end-others', {method: 'POST'})).data.ended, 0);
  const PHONE = 'p'.repeat(43); seedSession(sql, aid, PHONE); seedSession(sql, aid, 'old', {expires: now() - 5});
  await acceptTerms(a);
  const trips = await a.call('/api/trips', {method: 'POST', body: trip()});
  assert.ok(trips.status < 300, JSON.stringify(trips.data));
  const phone = client(adapter); withToken(phone, PHONE);
  assert.equal((await phone.call('/api/trips')).status, 200);
  const currentBefore = sql.prepare('SELECT * FROM sessions WHERE id=?').get(sha(a.jar.cookie));
  const foreignBefore = JSON.stringify(sql.prepare('SELECT * FROM sessions WHERE user_id=?').all(bid));
  const passkeysBefore = count(sql, 'passkeys'), tripsBefore = count(sql, 'trips');
  const r = await a.call('/api/auth/sessions/end-others', {method: 'POST'});
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, {ended: 2});
  assert.equal(r.setCookie, null);
  assert.deepEqual(sql.prepare('SELECT * FROM sessions WHERE id=?').get(sha(a.jar.cookie)), currentBefore);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id=?').get(aid).n, 1);
  assert.equal(JSON.stringify(sql.prepare('SELECT * FROM sessions WHERE user_id=?').all(bid)), foreignBefore);
  assert.equal(count(sql, 'passkeys'), passkeysBefore);
  assert.equal(count(sql, 'trips'), tripsBefore);
  assert.equal((await phone.call('/api/trips')).status, 401);
  assert.equal((await a.call('/api/trips')).status, 200);
  assert.equal((await b.call('/api/trips')).status, 200);
  assert.deepEqual((await a.call('/api/auth/sessions/end-others', {method: 'POST'})).data, {ended: 0});
  sql.close();
});

test('sessions_need_auth_and_keep_existing_request_gates', async () => {
  const {sql, adapter} = database(), c = client(adapter);
  for (const [path, method] of [['/api/auth/sessions', 'GET'], ['/api/auth/sessions/end-others', 'POST']]) {
    for (const cookie of [null, 'not-a-token', 'unknown-token']) {
      withToken(c, cookie);
      const r = await c.call(path, {method});
      assert.equal(r.status, 401);
      assert.equal(r.data.error, 'Sign in to manage sessions');
      assert.equal(r.data.signIn, '/#account');
      assert.match(r.headers.get('Cache-Control'), /no-store/);
    }
  }
  const real = client(adapter); await register(real, new SoftwareAuthenticator());
  const uid = sql.prepare('SELECT user_id FROM sessions').get().user_id;
  seedSession(sql, uid, 'other-dev');
  assert.equal((await real.call('/api/auth/sessions/end-others', {method: 'POST', origin: 'https://evil.example'})).status, 400);
  assert.equal(count(sql, 'sessions'), 2);
  sql.prepare('UPDATE sessions SET expires_at=? WHERE id=?').run(now() - 1, sha(real.jar.cookie));
  assert.equal((await real.call('/api/auth/sessions')).status, 401);
  assert.equal((await real.call('/api/auth/sessions', {method: 'POST'})).status, 404);
  assert.equal((await real.call('/api/auth/sessions/end-others')).status, 404);
  const off = client(adapter, {provider: 'none'});
  assert.equal((await off.call('/api/auth/sessions')).status, 404);
  const limited = client(adapter);
  await withinOneMinute();
  for (let i = 0; i < 20; i++) await limited.call('/api/auth/sessions');
  assert.equal((await limited.call('/api/auth/sessions')).status, 429);
  sql.close();
});

test('sessions_keep_normal_sliding_renewal_and_privacy_export', async () => {
  const {sql, adapter} = database(), c = client(adapter);
  await register(c, new SoftwareAuthenticator());
  const token = c.jar.cookie;
  assert.equal((await c.call('/api/auth/sessions')).setCookie, null);
  assert.equal((await c.call('/api/auth/sessions/end-others', {method: 'POST'})).setCookie, null);
  sql.prepare('UPDATE sessions SET expires_at=?').run(now() + 10 * 86400);
  const r = await c.call('/api/auth/sessions');
  assert.match(r.setCookie, new RegExp(`^${COOKIE}=${token};`));
  assert.equal(c.jar.cookie, token);
  assert.equal((await c.call('/api/trips')).status, 200);
  const exported = await c.call('/api/privacy');
  assert.deepEqual(Object.keys(exported.data.account.sessions[0]), ['created_at', 'expires_at', 'user_agent']);
  sql.close();
});
