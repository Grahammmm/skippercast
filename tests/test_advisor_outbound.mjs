// The guard on texts the advisor starts (server/advisor/outbound-guard.ts;
// docs/legal/threat-model.md § 9.3): web phone-link codes, crew invitations
// and admin skipper invites to a number the requester typed. Covers the
// limits (per number per day and per 7 days, per requester, per client
// address, the global ADVISOR_GLOBAL_DAILY_COLD for numbers that never texted
// us), stopped numbers, that nothing is counted when a text does not go out,
// and that the web visitor's answer never depends on the number. Offline:
// real migrations in node:sqlite, a recording channel, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const guard = await import('../server/advisor/outbound-guard.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const {consumeAdvisor, runInline, releaseHeld, ADVISOR_QUEUE_NAME} = await import('../server/advisor/consumer.ts');
const {RELAY_KEY} = await import('../server/advisor/relay.ts');
const {TOOL_BY_NAME} = await import('../server/advisor/tools/index.ts');
const {deriveKeys, phoneHash, encryptPhone} = await import('../server/advisor/contacts.ts');
const {linkKey} = await import('../server/advisor/tools/offer_text_link.ts');
const {readCrewInvite} = await import('../server/advisor/intake/skippers.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const T0 = Date.parse('2026-10-05T17:00:00Z');
const HOUR = 3600000, DAY = 24 * HOUR;
const KEY = Buffer.alloc(32, 7).toString('base64');
const iso = ms => new Date(ms).toISOString();
const settings = advisorSettings({ADVISOR_COLD_INVITES: 'true'});
const quiet = async fn => { const saved = {log: console.log, warn: console.warn, error: console.error}, lines = []; console.log = console.warn = console.error = (...a) => lines.push(a.join(' ')); try { return {value: await fn(), lines}; } finally { Object.assign(console, saved); } };
let uniq = 0;
function recorder() { const sent = []; return {sent, name: 'bluebubbles', async send(m) { sent.push(structuredClone(m)); return {providerId: `rec-${++uniq}`, status: 'sent'}; }}; }
const batchOf = id => ({queue: ADVISOR_QUEUE_NAME, messages: [{id: 'm', body: {message_id: id}, attempts: 1, ack() {}, retry() {}}], ackAll() {}, retryAll() {}});
const keys = await deriveKeys(KEY);
const number = n => `+1805555${String(n).padStart(4, '0')}`;
const hashOf = n => phoneHash(keys, number(n));

function setup(env = {}) {
  const {sql, db} = advisorDatabase();
  return {sql, db, env: {TEXT_ADVISOR_ENABLED: 'true', DB: db, ADVISOR_NUMBER: '+15555550199', ADVISOR_PHONE_KEY: KEY, ADVISOR_COLD_INVITES: 'true', ...env}};
}
function addContact(sql, c) {
  sql.prepare(`INSERT INTO advisor_contacts(id,phone_hash,phone_enc,web_session,channel,role,language,boat_id,status,last_seen_at,created_at,updated_at) VALUES(?,?,?,?,?,?,'en',?,?,?,?,?)`)
    .run(c.id, c.phone_hash ?? null, c.phone_enc ?? null, c.web_session ?? null, c.channel ?? 'imessage', c.role ?? 'angler', c.boat_id ?? null, c.status ?? 'active', iso(T0), iso(T0), iso(T0));
}
let seq = 0;
function inbound(sql, contact, at = T0, body = 'x', channel = 'imessage') {
  const id = `in${++seq}`;
  sql.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES(?,?,'in',?,?,'queued',?)`).run(id, contact, channel, body, iso(at));
  return id;
}
/** One message from `contact` whose turn returns `actions`, applied by the consumer; the texts the channel got. */
async function apply(env, sql, contact, actions, {at = T0, ipHash} = {}) {
  const ch = recorder(), id = inbound(sql, contact, at);
  await quiet(() => consumeAdvisor(batchOf(id), env, {channelFor: () => ch, channel: undefined, handler: async () => ({actions, intent: 'test'}), now: () => at, ...(ipHash ? {ipHash} : {})}));
  return ch.sent;
}
/** A web visitor (a fresh cookie each time) asking for a code to `n` through the real tool. */
async function webCode(env, sql, db, n, {at = T0, ipHash = 'ip-a', visitor} = {}) {
  const id = visitor ?? `web${++seq}`;
  if (!sql.prepare('SELECT 1 FROM advisor_contacts WHERE id=?').get(id)) addContact(sql, {id, web_session: `s-${id}`, channel: 'web'});
  const contact = sql.prepare('SELECT * FROM advisor_contacts WHERE id=?').get(id);
  const out = await TOOL_BY_NAME.get('offer_text_link').run({phone: number(n)}, {env, contact, message: {id: 'tool'}, deps: {random: () => 0.5}, db, language: 'en', settings: advisorSettings(env), now: at});
  const sent = out.actions ? await apply(env, sql, id, out.actions, {at, ipHash}) : [];
  return {result: out.result, sent, visitor: id};
}
const codes = sent => sent.filter(m => /^Your SkipperCast code is \d{6}/.test(m.text ?? '')).length;

// ---- the guard itself ---------------------------------------------------------------------------

dbTest('guard: 2 a day and 5 in any 7 days to one number, whoever asks; nothing is counted until commit', async () => {
  const {db} = setup();
  const h = await hashOf(100);
  const ask = (origin, now) => guard.checkOutbound(db, settings, {kind: 'link_code', recipientHash: h, origin, now});
  const first = await ask('a', T0);
  assert.equal(first.ok, true);
  assert.equal((await ask('b', T0)).ok, true, 'a check without commit counts nothing');
  await first.commit(); await (await ask('b', T0)).commit();
  assert.deepEqual(await ask('c', T0), {ok: false, reason: 'recipient'}, 'third the same day, from a third requester');
  // Days 2-4: one more each (5 in 7 days), then the 7-day limit holds on day 5 and lifts once day 1 leaves the window.
  for (const d of [1, 2, 3]) { const v = await ask(`d${d}`, T0 + d * DAY); assert.equal(v.ok, true, `day ${d}`); await v.commit(); }
  assert.deepEqual(await ask('e', T0 + 4 * DAY), {ok: false, reason: 'recipient'}, '5 in 7 days');
  assert.equal((await ask('f', T0 + 7 * DAY)).ok, true, 'the first day left the 7-day window');
});

dbTest('guard: stopped and blocked numbers are refused; the global cold cap counts only numbers that never texted us', async () => {
  const {sql, db} = setup();
  addContact(sql, {id: 's', phone_hash: await hashOf(1), status: 'stopped'});
  addContact(sql, {id: 'b', phone_hash: await hashOf(2), status: 'blocked'});
  addContact(sql, {id: 'warm', phone_hash: await hashOf(3)});
  inbound(sql, 'warm', T0 - DAY);
  for (const n of [1, 2]) assert.deepEqual(await guard.checkOutbound(db, settings, {kind: 'crew_invite', recipientHash: await hashOf(n), origin: 'x', now: T0}), {ok: false, reason: 'stopped'});
  const tight = {globalDailyCold: 1, coldInvites: true};
  const cold = await guard.checkOutbound(db, tight, {kind: 'admin_invite', recipientHash: await hashOf(4), origin: 'admin', now: T0});
  assert.equal(cold.cold, true); await cold.commit();
  assert.deepEqual(await guard.checkOutbound(db, tight, {kind: 'admin_invite', recipientHash: await hashOf(5), origin: 'admin', now: T0}), {ok: false, reason: 'global'});
  const warm = await guard.checkOutbound(db, tight, {kind: 'admin_invite', recipientHash: await hashOf(3), origin: 'admin', now: T0});
  assert.equal(warm.ok, true, 'a number that texted us is not cold'); assert.equal(warm.cold, false);
  await warm.commit();
  assert.equal(sql.prepare('SELECT count FROM request_limits WHERE id=?').get(guard.coldKey(Math.floor(T0 / DAY))).count, 1, 'only the cold text counts toward the cap');
  assert.equal(advisorSettings({}).globalDailyCold, 50);
  assert.equal(advisorSettings({ADVISOR_GLOBAL_DAILY_COLD: '7'}).globalDailyCold, 7);
});

dbTest('guard: per requester and per client address a day', async () => {
  const {db} = setup();
  let n = 200;
  for (let i = 0; i < guard.ORIGIN_PER_DAY.crew_invite; i++) await (await guard.checkOutbound(db, settings, {kind: 'crew_invite', recipientHash: await hashOf(n++), origin: 'skipper', now: T0})).commit();
  assert.deepEqual(await guard.checkOutbound(db, settings, {kind: 'crew_invite', recipientHash: await hashOf(n++), origin: 'skipper', now: T0}), {ok: false, reason: 'origin'});
  assert.equal((await guard.checkOutbound(db, settings, {kind: 'crew_invite', recipientHash: await hashOf(n++), origin: 'skipper', now: T0 + DAY})).ok, true, 'a new day');
  for (let i = 0; i < guard.IP_PER_DAY; i++) await (await guard.checkOutbound(db, settings, {kind: 'link_code', recipientHash: await hashOf(n++), origin: `visitor${i}`, ipHash: 'ip-1', now: T0})).commit();
  assert.deepEqual(await guard.checkOutbound(db, settings, {kind: 'link_code', recipientHash: await hashOf(n++), origin: 'visitor-new', ipHash: 'ip-1', now: T0}), {ok: false, reason: 'ip'});
  assert.equal((await guard.checkOutbound(db, settings, {kind: 'link_code', recipientHash: await hashOf(n++), origin: 'visitor-new', ipHash: 'ip-2', now: T0})).ok, true);
});

// AGE-6621: an invitation needs the person's own first text unless the owner turns cold invites on.
dbTest('cold invites are off by default: crew and skipper invites need an earlier text; a code the visitor asked for does not', async () => {
  const {inviteSkipper} = await import('../server/advisor/admin/skippers.ts');
  const {sql, db, env} = setup({ADVISOR_COLD_INVITES: undefined});
  const off = advisorSettings(env);
  const ask = async (kind, n) => guard.checkOutbound(db, off, {kind, recipientHash: await hashOf(n), origin: 'o', now: T0});
  // A contact row alone is not consent: a web visitor can create one by typing somebody's number.
  addContact(sql, {id: 'row-only', phone_hash: await hashOf(601)});
  // Nor is a web chat: linking a browser moves its messages to the number's contact.
  addContact(sql, {id: 'chatted', phone_hash: await hashOf(603)});
  inbound(sql, 'chatted', T0 - DAY, 'x', 'web');
  addContact(sql, {id: 'texted', phone_hash: await hashOf(602), phone_enc: await encryptPhone(keys, number(602))});
  inbound(sql, 'texted', T0 - DAY);
  for (const kind of ['crew_invite', 'admin_invite']) {
    for (const n of [600, 601, 603]) assert.deepEqual(await ask(kind, n), {ok: false, reason: 'cold'}, `${kind} ${n}`);
    assert.equal((await ask(kind, 602)).ok, true, `${kind}: they texted us`);
  }
  assert.equal((await ask('link_code', 600)).ok, true);
  // Through the real callers: nothing is texted or stored for the new number, and the admin hears why.
  const sent = [];
  const deps = {sendsEnabled: true, send: async (contact, _in, _index, text) => { sent.push([contact.id, text]); return 1; }};
  const invite = n => quiet(() => inviteSkipper(env, {phone: number(n), by: 'admin-1', now: T0}, deps));
  const before = sql.prepare('SELECT COUNT(*) n FROM advisor_contacts').get().n;
  const {value: refused, lines} = await invite(600);
  assert.equal(refused.status, 'conflict'); assert.match(refused.error, /never texted SkipperCast/);
  assert.ok(lines.some(l => l.includes('advisor_outbound_refused') && l.includes('cold')));
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM advisor_contacts').get().n, before);
  assert.deepEqual(sent, []);
  assert.equal((await invite(602)).value.status, 'ok');
  assert.deepEqual(sent.map(([id]) => id), ['texted']);
  // The consumer's crew path, from a verified boat's owner: silence for the new number, one invitation for the other.
  addContact(sql, {id: 'owner', phone_hash: 'h-owner', phone_enc: 'E-owner', role: 'skipper', boat_id: 'b1'});
  sql.prepare(`INSERT INTO advisor_boats(id,slug,name,port,region,owner_contact_id,status,created_at,updated_at) VALUES('b1','boat-b1','Test Boat','morro-bay','morro-bay','owner','verified',?,?)`).run(iso(T0), iso(T0));
  const crew = async n => apply(env, sql, 'owner', [{type: 'crew_add', boatId: 'b1', phoneHash: await hashOf(n), phoneEnc: await encryptPhone(keys, number(n))}]);
  assert.deepEqual(await crew(600), []);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM advisor_contacts WHERE phone_hash=?').get(await hashOf(600)).n, 0);
  assert.equal((await crew(602)).length, 1);
});

dbTest('cold invites off: an invitation held or failed while they were on is not sent later, nor one to a contact erased meanwhile; a refusal uses up no invite', async () => {
  const {inviteSkipper, INVITES_PER_DAY, INVITE_LIMIT_KEY} = await import('../server/advisor/admin/skippers.ts');
  const {forgetContact} = await import('../server/advisor/contacts.ts');
  const {teamSender} = await import('../server/advisor/consumer.ts');
  const relay = (sql, state) => sql.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(RELAY_KEY, JSON.stringify({state, failures: 0, checked_at: iso(T0), last_ok_at: null}), iso(T0));
  const invite = (env, n, ch) => quiet(() => inviteSkipper(env, {phone: number(n), by: 'admin-1', now: T0},
    {sendsEnabled: true, send: teamSender(env, {channelFor: () => ch, now: () => T0, sleep: async () => {}})})).then(x => x.value);
  const out = sql => sql.prepare("SELECT status,error FROM advisor_messages WHERE direction='out'").all().map(r => [r.status, r.error]);
  const used = sql => sql.prepare('SELECT SUM(count) n FROM request_limits WHERE id LIKE ?').get(`${INVITE_LIMIT_KEY}:%`).n;
  /** The admin presses Invite again the same day: refused with the reason and at no cost, or as before when the setting is still on. */
  const again = async (env, sql, n, ch, later, name) => {
    const before = used(sql), result = await invite({...env, ADVISOR_COLD_INVITES: later}, n, ch);
    assert.equal(result.status, later ? 'ok' : 'conflict', name);
    if (!later) assert.match(result.error, /never texted SkipperCast/, name);
    assert.equal(used(sql) - before, later ? 1 : 0, name);
  };
  for (const later of [undefined, 'true']) {
    const sent = later ? 1 : 0, label = later ? 'still on' : 'turned off';
    // Held while the relay was down.
    const held = setup(), one = recorder(), after = {...held.env, ADVISOR_COLD_INVITES: later};
    relay(held.sql, 'down');
    await invite(held.env, 620, one);
    assert.deepEqual(out(held.sql), [['held', 'relay-down']]);
    await again(held.env, held.sql, 620, one, later, `held, then ${label}`);
    assert.deepEqual([one.sent, out(held.sql)], [[], [['held', 'relay-down']]]);
    relay(held.sql, 'up');
    await quiet(() => releaseHeld(after, {channelFor: () => one, sleep: async () => {}}, T0 + 60000));
    assert.equal(one.sent.length, sent, `held, then ${label}`);
    if (!later) assert.deepEqual(out(held.sql), [['failed', 'cold']]);
    // Failed at the provider; the admin presses Invite again the same day.
    const failed = setup(), two = recorder();
    await invite(failed.env, 621, {name: 'bluebubbles', send: async () => ({providerId: null, status: 'failed', error: 'test'})});
    await again(failed.env, failed.sql, 621, two, later, `failed, then ${label}`);
    assert.equal(two.sent.length, sent, `failed, then ${label}`);
  }
  // "Forget me" commits after the guard found their text and before the invitation stores the contact again.
  const {sql, db, env} = setup({ADVISOR_COLD_INVITES: undefined}), ch = recorder();
  addContact(sql, {id: 'leaving', phone_hash: await hashOf(622), phone_enc: await encryptPhone(keys, number(622))});
  inbound(sql, 'leaving', T0 - DAY);
  let erased = false;
  env.DB = {...db, prepare(query) {
    const statement = db.prepare(query);
    if (erased || !/^INSERT INTO advisor_contacts/.test(query)) return statement;
    return {...statement, bind(...args) { const bound = statement.bind(...args); return {...bound, first: async () => { erased = true; await forgetContact(db, undefined, 'leaving', new Date(T0)); return bound.first(); }}; }};
  }};
  await invite(env, 622, ch);
  assert.ok(erased);
  assert.deepEqual(ch.sent, [], 'nothing after "forget me"');
  // A day of refusals leaves the admin's own limit untouched.
  const quota = setup({ADVISOR_COLD_INVITES: undefined}), warm = recorder();
  for (let i = 0; i < INVITES_PER_DAY; i++) assert.match((await invite(quota.env, 640 + i, warm)).error, /never texted/);
  addContact(quota.sql, {id: 'texted', phone_hash: await hashOf(639), phone_enc: await encryptPhone(keys, number(639))});
  inbound(quota.sql, 'texted', T0 - DAY);
  assert.equal((await invite(quota.env, 639, warm)).status, 'ok');
  assert.equal(warm.sent.length, 1);
});

test('ipHash: keyed, 32 hex characters, never the address', async () => {
  const a = await guard.ipHash(KEY, '203.0.113.7');
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, await guard.ipHash(Buffer.alloc(32, 8).toString('base64'), '203.0.113.7'), 'depends on the key');
  assert.notEqual(a, await guard.ipHash(KEY, '203.0.113.8'));
  assert.ok(!a.includes('203'));
});

// ---- web phone-link codes ------------------------------------------------------------------------

dbTest('web link codes: fresh cookies from one address stop after 5 codes; one number gets at most 2 a day; the visitor hears the same either way', async () => {
  const {sql, db, env} = setup();
  // One number, many fresh cookies on many addresses: two codes, then silence.
  const results = [];
  for (let i = 0; i < 4; i++) results.push(await webCode(env, sql, db, 300, {ipHash: `ip-${i}`}));
  assert.deepEqual(results.map(r => codes(r.sent)), [1, 1, 0, 0], 'at most 2 codes a day to one number');
  assert.ok(results.every(r => JSON.stringify(r.result) === JSON.stringify(results[0].result)), 'the answer never shows the refusal');
  assert.ok(results.every(r => r.sent.every(m => !/couldn't text/.test(m.text ?? ''))), 'no "couldn\'t text" either');
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM job_state WHERE key LIKE 'advisor.link.%'").get().n, 2, 'a refused code leaves no pending link');
  // One address, fresh cookies, many numbers: five codes, then silence.
  const many = [];
  for (let i = 0; i < 7; i++) many.push(await webCode(env, sql, db, 400 + i, {ipHash: 'ip-busy'}));
  assert.deepEqual(many.map(r => codes(r.sent)), [1, 1, 1, 1, 1, 0, 0]);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM advisor_contacts WHERE phone_hash=?').get(await hashOf(406)).n, 0, 'a refused number is not stored');
});

dbTest('web link codes: a stopped number gets nothing, the visitor hears what anyone hears, and no "couldn\'t text" reveals it', async () => {
  const {sql, db, env} = setup();
  addContact(sql, {id: 'stopped', phone_hash: await hashOf(500), phone_enc: await encryptPhone(keys, number(500)), status: 'stopped'});
  const stopped = await webCode(env, sql, db, 500);
  const fresh = await webCode(env, sql, db, 501);
  assert.deepEqual(stopped.result, fresh.result);
  assert.deepEqual(stopped.sent, [], 'nothing to the number and nothing to the visitor');
  assert.equal(codes(fresh.sent), 1);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM job_state WHERE key=?').get(linkKey(stopped.visitor)).n, 0);
});

dbTest('web link codes: ADVISOR_GLOBAL_DAILY_COLD caps codes to new numbers across every visitor', async () => {
  const {sql, db, env} = setup({ADVISOR_GLOBAL_DAILY_COLD: '2'});
  const sent = [];
  for (let i = 0; i < 4; i++) sent.push(codes((await webCode(env, sql, db, 600 + i, {ipHash: `ip-${i}`})).sent));
  assert.deepEqual(sent, [1, 1, 0, 0]);
  assert.equal(codes((await webCode(env, sql, db, 610, {ipHash: 'ip-x', at: T0 + DAY})).sent), 1, 'a new day');
});

// ---- crew invitations ----------------------------------------------------------------------------

dbTest('crew invitations: one number gets at most 2 a day from all boats; a skipper sends at most 10 a day', async () => {
  const {sql, db, env} = setup();
  for (const [boat, owner] of [['b1', 'o1'], ['b2', 'o2'], ['b3', 'o3']]) {
    addContact(sql, {id: owner, phone_hash: `h-${owner}`, phone_enc: `E-${owner}`, role: 'skipper', boat_id: boat});
    sql.prepare(`INSERT INTO advisor_boats(id,slug,name,port,region,owner_contact_id,status,created_at,updated_at) VALUES(?,?,?,'morro-bay','morro-bay',?,'verified',?,?)`).run(boat, `boat-${boat}`, `Test Boat ${boat}`, owner, iso(T0), iso(T0));
  }
  const crewAdd = async n => ({type: 'crew_add', boatId: 'b1', phoneHash: await hashOf(n), phoneEnc: await encryptPhone(keys, number(n))});
  const target = await hashOf(700), enc = await encryptPhone(keys, number(700));
  const fromBoat = (boat, owner) => apply(env, sql, owner, [{type: 'crew_add', boatId: boat, phoneHash: target, phoneEnc: enc}]);
  assert.equal((await fromBoat('b1', 'o1')).length, 1);
  assert.equal((await fromBoat('b2', 'o2')).length, 1);
  assert.deepEqual(await fromBoat('b3', 'o3'), [], 'a third invitation the same day is dropped');
  const contact = sql.prepare('SELECT id FROM advisor_contacts WHERE phone_hash=?').get(target);
  assert.equal((await readCrewInvite(db, contact.id)).boat_id, 'b2', 'the dropped one did not replace the pending invitation');
  let sent = 0;
  for (let n = 800; n < 812; n++) sent += (await apply(env, sql, 'o1', [await crewAdd(n)])).length;
  assert.equal(sent, guard.ORIGIN_PER_DAY.crew_invite - 1, 'ten a day per skipper (one went to the first number)');
});

// ---- racing requests: commit() counts and re-reads in one transaction --------------------------

/** The D1 batch as Cloudflare runs it: one transaction that returns every statement's rows; `before(sqls)` runs first. */
function d1(sql, db, before = () => {}) {
  const prepare = query => { const s = db.prepare(query); const q = {query, bind(...a) { s.bind(...a); return q; }, first: () => s.first(), all: () => s.all(), run: () => s.run()}; return q; };
  return {prepare, async batch(qs) {
    before(qs.map(q => q.query));
    sql.exec('BEGIN');
    try { const out = []; for (const q of qs) out.push(/^\s*SELECT/i.test(q.query) ? {...await q.all(), meta: {changes: 0}} : {results: [], ...await q.run()}); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  }};
}
const TODAY = Math.floor(T0 / DAY);
const rows = sql => Object.fromEntries(sql.prepare('SELECT id,count FROM request_limits ORDER BY id').all().map(r => [r.id, r.count]));
const countOf = (sql, id) => rows(sql)[id] ?? 0;
/** Every verdict first (all pass: nobody has counted yet), then every commit; the commits' answers. */
async function race(asks) {
  const verdicts = [];
  for (const ask of asks) verdicts.push(await ask());
  assert.ok(verdicts.every(v => v.ok), 'each check alone passes');
  const out = [];
  for (const v of verdicts) out.push(await v.commit());
  return out;
}

dbTest('race: five verdicts for one number before any commit start 2 texts; the day row ends at 2; losers change nothing', async () => {
  const {sql, db: raw} = setup(), db = d1(sql, raw);
  const h = await hashOf(900);
  const ask = i => () => guard.checkOutbound(db, settings, {kind: 'link_code', recipientHash: h, origin: `v${i}`, ipHash: `ip${i}`, now: T0});
  const verdicts = [];
  for (let i = 0; i < 5; i++) verdicts.push(await ask(i)());
  const answers = [];
  for (const v of verdicts.slice(0, 2)) answers.push(await v.commit());
  const before = rows(sql);
  for (const v of verdicts.slice(2)) answers.push(await v.commit());
  assert.deepEqual(answers, [true, true, false, false, false]);
  assert.equal(countOf(sql, guard.recipientKey(h, TODAY)), guard.RECIPIENT_PER_DAY);
  assert.deepEqual(rows(sql), {...before, ...Object.fromEntries([2, 3, 4].flatMap(i => [[`advisor-out:from:link_code:v${i}:${TODAY}`, 0], [`advisor-out:ip:ip${i}:${TODAY}`, 0]]))}, 'a loser takes back exactly its own counts');
  assert.ok(Object.values(rows(sql)).every(c => c >= 0), 'no count below zero');
});

dbTest('race: the 7-day cap holds (4 earlier days sum to 4: of 3 raced, 1 starts; the week ends at 5)', async () => {
  const {sql, db: raw} = setup(), db = d1(sql, raw);
  const h = await hashOf(901);
  for (const d of [1, 2, 3, 4]) sql.prepare('INSERT INTO request_limits(id,count,expires_at) VALUES(?,1,0)').run(guard.recipientKey(h, TODAY - d));
  const out = await race([0, 1, 2].map(i => () => guard.checkOutbound(db, settings, {kind: 'crew_invite', recipientHash: h, origin: `s${i}`, now: T0})));
  assert.deepEqual(out, [true, false, false]);
  assert.equal([0, 1, 2, 3, 4, 5, 6].reduce((sum, d) => sum + countOf(sql, guard.recipientKey(h, TODAY - d)), 0), guard.RECIPIENT_PER_WEEK);
});

dbTest('race: the per-visitor (link codes 3) and per-address (5) caps hold; counts end at the cap', async () => {
  const {sql, db: raw} = setup(), db = d1(sql, raw);
  const byVisitor = await race(await Promise.all([0, 1, 2, 3, 4].map(async i => { const h = await hashOf(910 + i); return () => guard.checkOutbound(db, settings, {kind: 'link_code', recipientHash: h, origin: 'one-visitor', ipHash: `addr${i}`, now: T0}); })));
  assert.deepEqual(byVisitor, [true, true, true, false, false]);
  assert.equal(countOf(sql, `advisor-out:from:link_code:one-visitor:${TODAY}`), guard.ORIGIN_PER_DAY.link_code);
  assert.equal(countOf(sql, guard.recipientKey(await hashOf(914), TODAY)), 0, "a loser's number keeps no count");
  const byAddress = await race(await Promise.all([0, 1, 2, 3, 4, 5, 6].map(async i => { const h = await hashOf(920 + i); return () => guard.checkOutbound(db, settings, {kind: 'link_code', recipientHash: h, origin: `w${i}`, ipHash: 'one-address', now: T0}); })));
  assert.deepEqual(byAddress, [true, true, true, true, true, false, false]);
  assert.equal(countOf(sql, `advisor-out:ip:one-address:${TODAY}`), guard.IP_PER_DAY);
});

dbTest('race: the cold cap (1) starts one text to new numbers; a warm number never touches the global row', async () => {
  const {sql, db: raw} = setup(), db = d1(sql, raw);
  const tight = {globalDailyCold: 1, coldInvites: true};
  addContact(sql, {id: 'warm', phone_hash: await hashOf(939)});
  inbound(sql, 'warm', T0 - DAY);
  const asks = await Promise.all([930, 931, 932].map(async n => { const h = await hashOf(n); return () => guard.checkOutbound(db, tight, {kind: 'admin_invite', recipientHash: h, origin: `a${n}`, now: T0}); }));
  assert.deepEqual(await race(asks), [true, false, false]);
  assert.equal(countOf(sql, guard.coldKey(TODAY)), 1);
  const warm = await guard.checkOutbound(db, tight, {kind: 'admin_invite', recipientHash: await hashOf(939), origin: 'a-warm', now: T0});
  assert.equal(warm.cold, false);
  assert.equal(await warm.commit(), true, 'the cold cap is full; a warm number still goes');
  assert.equal(countOf(sql, guard.coldKey(TODAY)), 1, 'and leaves the global row alone');
});

dbTest('race: a single request under every cap commits true and counts +1 on each of its keys only', async () => {
  const {sql, db: raw} = setup(), db = d1(sql, raw);
  const h = await hashOf(940);
  const v = await guard.checkOutbound(db, settings, {kind: 'link_code', recipientHash: h, origin: 'solo', ipHash: 'ip-solo', now: T0});
  assert.equal(await v.commit(), true);
  assert.deepEqual(rows(sql), {[guard.recipientKey(h, TODAY)]: 1, [`advisor-out:from:link_code:solo:${TODAY}`]: 1, [`advisor-out:ip:ip-solo:${TODAY}`]: 1, [guard.coldKey(TODAY)]: 1});
});

dbTest('race: a web link code whose commit loses sends nothing, stores no outbound message and logs reason race', async () => {
  const {sql, db: raw, env} = setup();
  const h = await hashOf(950), dayRow = guard.recipientKey(h, TODAY);
  // Two other requests for the same number commit between this one's check and its commit.
  let raced = false;
  env.DB = d1(sql, raw, queries => { if (!raced && queries.some(q => /INSERT INTO request_limits/.test(q))) { raced = true; sql.prepare('INSERT INTO request_limits(id,count,expires_at) VALUES(?,2,0)').run(dayRow); } });
  addContact(sql, {id: 'web-r', web_session: 's-web-r', channel: 'web'});
  const contact = sql.prepare('SELECT * FROM advisor_contacts WHERE id=?').get('web-r');
  const out = await TOOL_BY_NAME.get('offer_text_link').run({phone: number(950)}, {env, contact, message: {id: 'tool'}, deps: {random: () => 0.5}, db: env.DB, language: 'en', settings: advisorSettings(env), now: T0});
  const ch = recorder(), id = inbound(sql, 'web-r');
  const {lines} = await quiet(() => consumeAdvisor(batchOf(id), env, {channelFor: () => ch, channel: undefined, handler: async () => ({actions: out.actions, intent: 'test'}), now: () => T0, ipHash: 'ip-r'}));
  assert.ok(raced, 'the commit ran');
  assert.deepEqual(ch.sent, [], 'nothing to the number and nothing to the visitor');
  assert.ok(lines.some(l => { try { const j = JSON.parse(l); return j.event === 'advisor_outbound_refused' && j.reason === 'race' && j.kind === 'link_code'; } catch { return false; } }));
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM advisor_messages WHERE direction='out'").get().n, 0);
  assert.equal(countOf(sql, dayRow), 2, 'the loser took its count back');
});

// ---- fishing friend slice P2: nothing is texted while the private preview invite is set ----------

const INVITE = 'preview-invite-code-0001';
/**
 * One web chat turn as the route runs it (runInline with the per-request collector, named 'web'), whose handler
 * returns `actions`; every other adapter is a recording phone channel, as channelFor would give in production.
 */
async function webTurn(env, sql, visitor, actions, at = T0) {
  const collector = {sent: [], name: 'web', async send(m) { this.sent.push(structuredClone(m)); return {providerId: m.id, status: 'sent'}; }};
  const phone = recorder(), id = `in${++seq}`;
  sql.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES(?,?,'in','web','x','queued',?)`).run(id, visitor, iso(at));
  const {lines} = await quiet(() => runInline(env, id, {channel: collector, channelFor: () => phone, handler: async () => ({actions, intent: 'test'}), now: () => at, ipHash: 'ip-p2'}));
  return {web: collector.sent, phone: phone.sent, lines};
}

dbTest('P2: during the private preview offer_text_link refuses, a link_start action texts nothing and stores nothing; without the invite the code goes', async () => {
  const preview = setup({ADVISOR_WEB_INVITE: INVITE});
  addContact(preview.sql, {id: 'wp', web_session: 's-wp', channel: 'web'});
  const contact = preview.sql.prepare("SELECT * FROM advisor_contacts WHERE id='wp'").get();
  const tool = TOOL_BY_NAME.get('offer_text_link');
  const ctx = env => ({env, contact, message: {id: 'tool'}, deps: {random: () => 0.5}, db: preview.db, language: 'en', settings: advisorSettings(env), now: T0});
  assert.deepEqual(await tool.run({phone: number(700)}, ctx(preview.env)), {result: {sent: false, reason: 'texting is off in this private preview'}});
  // The action boundary: a link_start (made by the tool without the invite) applied by the consumer with the invite set.
  const {actions} = await tool.run({phone: number(700)}, ctx({...preview.env, ADVISOR_WEB_INVITE: undefined}));
  assert.equal(actions[0].type, 'link_start');
  const turn = await webTurn(preview.env, preview.sql, 'wp', [...actions, {type: 'send_text', text: 'ok, noted'}]);
  assert.deepEqual(turn.phone, [], 'nothing reaches any phone adapter');
  assert.deepEqual(turn.web.map(m => m.text), ['ok, noted'], 'the web reply still arrives');
  assert.equal(preview.sql.prepare('SELECT COUNT(*) AS n FROM advisor_contacts WHERE phone_hash IS NOT NULL').get().n, 0, 'no phone contact');
  assert.equal(preview.sql.prepare('SELECT COUNT(*) AS n FROM job_state WHERE key=?').get(linkKey('wp')).n, 0, 'no pending code');
  assert.ok(turn.lines.some(l => { try { const j = JSON.parse(l); return j.event === 'advisor_outbound_refused' && j.reason === 'private-preview'; } catch { return false; } }));
  // AGE-6621: texting open beside the private chat still texts no number typed on the web.
  const open = {...preview.env, ADVISOR_TEXTING_OPEN: 'true'};
  assert.equal((await tool.run({phone: number(700)}, ctx(open))).result.sent, false);
  assert.deepEqual((await webTurn(open, preview.sql, 'wp', actions)).phone, []);
  assert.equal(preview.sql.prepare('SELECT COUNT(*) AS n FROM advisor_contacts WHERE phone_hash IS NOT NULL').get().n, 0);
  // Nor a crew invitation, should one get past the tool list: the chat of a skipper who linked a phone.
  for (const [extra, texted] of [[{ADVISOR_WEB_INVITE: INVITE, ADVISOR_TEXTING_OPEN: 'true'}, 0], [{}, 1]]) {
    const s = setup(extra);
    addContact(s.sql, {id: 'o1', phone_hash: 'h-o1', phone_enc: 'E-o1', web_session: 's-o1', role: 'skipper', boat_id: 'b1'});
    s.sql.prepare("INSERT INTO advisor_boats(id,slug,name,port,region,owner_contact_id,status,created_at,updated_at) VALUES('b1','boat-b1','Test Boat','morro-bay','morro-bay','o1','verified',?,?)").run(iso(T0), iso(T0));
    const crew = [{type: 'crew_add', boatId: 'b1', phoneHash: await hashOf(700), phoneEnc: await encryptPhone(keys, number(700))}];
    assert.equal((await webTurn(s.env, s.sql, 'o1', crew)).phone.length, texted, `crew invitation from the web chat: ${JSON.stringify(extra)}`);
  }
  // Control: the same action without the invite (and with a blank one) texts the code to the number.
  for (const extra of [{}, {ADVISOR_WEB_INVITE: '  '}]) {
    const control = setup(extra);
    addContact(control.sql, {id: 'wp', web_session: 's-wp', channel: 'web'});
    const sent = await webTurn(control.env, control.sql, 'wp', actions);
    assert.equal(codes(sent.phone), 1, `control ${JSON.stringify(extra)}: the code is texted`);
  }
});

dbTest('P2: during the private preview no other adapter sends (the owner\'s notification text included); the web chat still gets its reply', async () => {
  const ADMIN = 'admin-1';
  for (const [extra, texted] of [[{ADVISOR_WEB_INVITE: INVITE}, 0], [{}, 1]]) {
    const {sql, env} = setup({ADVISOR_ADMIN_CONTACT_ID: ADMIN, ...extra});
    addContact(sql, {id: ADMIN, phone_hash: await hashOf(800), phone_enc: await encryptPhone(keys, number(800)), role: 'admin-test'});
    addContact(sql, {id: 'wq', web_session: 's-wq', channel: 'web'});
    const turn = await webTurn(env, sql, 'wq', [{type: 'send_text', text: 'thanks for the photo'}, {type: 'review_open', kind: 'media', refId: 'm1', reason: 'angler_photo'}]);
    assert.deepEqual(turn.web.map(m => m.text), ['thanks for the photo']);
    assert.equal(turn.phone.length, texted, extra.ADVISOR_WEB_INVITE ? 'preview: the owner is not texted' : 'control: the owner is texted');
    if (texted === 0) assert.equal(sql.prepare("SELECT error FROM advisor_messages WHERE direction='out' AND contact_id=?").get(ADMIN).error, 'private-preview', 'recorded as refused, never sent');
  }
});

dbTest('P2: with the relay down the preview refuses the owner\'s notification outright (never held), so a later public release texts nothing; without the invite it is held, then released', async () => {
  const ADMIN = 'admin-1';
  const relay = (sql, state) => {
    sql.prepare('DELETE FROM job_state WHERE key=?').run(RELAY_KEY);
    sql.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?)').run(RELAY_KEY, JSON.stringify({state, failures: state === 'down' ? 3 : 0, checked_at: iso(T0), last_ok_at: null}), iso(T0));
  };
  for (const [extra, preview] of [[{ADVISOR_WEB_INVITE: INVITE}, true], [{}, false], [{ADVISOR_WEB_INVITE: '  '}, false]]) {
    const label = JSON.stringify(extra);
    const {sql, env} = setup({ADVISOR_ADMIN_CONTACT_ID: ADMIN, ...extra});
    addContact(sql, {id: ADMIN, phone_hash: await hashOf(801), phone_enc: await encryptPhone(keys, number(801)), role: 'admin-test'});
    addContact(sql, {id: 'wr', web_session: 's-wr', channel: 'web'});
    relay(sql, 'down');
    const turn = await webTurn(env, sql, 'wr', [{type: 'send_text', text: 'thanks for the photo'}, {type: 'review_open', kind: 'media', refId: 'm2', reason: 'angler_photo'}]);
    assert.deepEqual(turn.web.map(m => m.text), ['thanks for the photo'], `${label}: the web reply still arrives`);
    assert.deepEqual(turn.phone, [], `${label}: nothing is texted while the relay is down`);
    const row = sql.prepare("SELECT status, error FROM advisor_messages WHERE direction='out' AND contact_id=?").get(ADMIN);
    assert.equal(row.status, preview ? 'failed' : 'held', `${label}: row status`);
    assert.equal(row.error, preview ? 'private-preview' : 'relay-down', `${label}: row reason`);
    // Later: the preview is off (public texting), the relay is back, and the release runs within the hold window.
    relay(sql, 'up');
    const later = recorder();
    const {value} = await quiet(() => releaseHeld({...env, ADVISOR_WEB_INVITE: undefined}, {channelFor: () => later, sleep: async () => {}}, T0 + 60000));
    assert.equal(later.sent.length, preview ? 0 : 1, preview ? 'preview: the refused notification is never texted later' : `${label}: the held notification is released`);
    assert.equal(value.released, preview ? 0 : 1);
  }
});
