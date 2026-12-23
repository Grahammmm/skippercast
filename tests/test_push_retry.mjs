// Push delivery retries (server/trips.ts deliver/retryable): a receipt that failed with 429 or 5xx
// is sent again on later checks, at most 3 attempts in all, while the event stays 'pending'.
// 'uncertain' (network error/timeout), 'sending' (crash), 'accepted', 'expired' and other failures are final.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
const {checkOwnerTrips, checkTrips, retryable} = await import('../server/trips.ts');
const {hash} = await import('../server/http.ts');

function database() {
  const sql = new DatabaseSync(':memory:'), journal = read('../drizzle/meta/_journal.json');
  for (const {tag} of [...journal.entries].sort((a, b) => a.idx - b.idx)) sql.exec(readFileSync(new URL(`../drizzle/${tag}.sql`, import.meta.url), 'utf8'));
  const adapter = {prepare(query) { let args = []; const statement = sql.prepare(query); return {bind(...a) { args = a; return this; }, async first() { return statement.get(...args) || null; }, async all() { return {results: statement.all(...args)}; }, async run() { if (/^SELECT/.test(query)) return {results: statement.all(...args), meta: {changes: 0}}; const info = statement.run(...args); return {meta: {changes: Number(info.changes)}}; }}; },
    async batch(queries) { sql.exec('BEGIN'); try { const out = []; for (const q of queries) out.push(await q.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } }};
  return {sql, adapter};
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

// Trip on 2026-11-12, saved two days before; 03:00Z is 19:00 PST the evening before, so each check is the day-before final.
const DAY = '2026-11-12', SAVED = '2026-11-10T20:00:00.000Z', EVENING = Date.parse('2026-11-12T03:00:00Z');
const PUSH = 'https://fcm.googleapis.com/fcm/send/';

// `replies[sub]` lists what the push service answers to each send to that subscription:
// a status number (or a promise of one, to hold the send open), or 'timeout' for a network error. Feeds are unavailable (503).
async function scenario(replies, run) {
  const {sql, adapter} = database(), original = globalThis.fetch, env = {DB: adapter, ...await vapid()}, pushes = [];
  sql.prepare('INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('trip-1', 'alice', 'morro-bay', 'north', 'reef', DAY, 7, 13, 8, 12, 3, SAVED);
  for (const sub of Object.keys(replies)) {
    const keys = await pushKeys();
    sql.prepare('INSERT INTO subscriptions(id,owner,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)').run(sub, 'alice', PUSH + sub, keys.p256dh, keys.auth, SAVED);
  }
  globalThis.fetch = async url => {
    if (!String(url).startsWith(PUSH)) return new Response('{}', {status: 503});
    const sub = String(url).slice(PUSH.length), reply = replies[sub][pushes.filter(p => p === sub).length];
    pushes.push(sub);
    if (reply === 'timeout' || reply === undefined) throw new DOMException('timed out', 'TimeoutError');
    return new Response(null, {status: await reply});
  };
  const eventId = await hash('trip-1:final');
  const receipt = async (sub, n) => sql.prepare('SELECT status,http_status FROM delivery_receipts WHERE id=?').get(await hash(eventId + ':' + sub + (n > 1 ? ':' + n : ''))) || null;
  const ctx = {sql, env, eventId, pushes, receipt,
    check: () => checkOwnerTrips(env, 'alice', EVENING, new Map()),
    event: () => sql.prepare('SELECT status FROM alert_events WHERE id=?').get(eventId)?.status,
    receipts: () => sql.prepare('SELECT COUNT(*) AS n FROM delivery_receipts').get().n,
    finalAt: () => sql.prepare('SELECT final_delivered_at FROM trips WHERE id=?').get('trip-1').final_delivered_at};
  try { await run(ctx); } finally { globalThis.fetch = original; sql.close(); }
}

test('retryable: only failed 429/5xx with fewer than 3 attempts', () => {
  assert.equal(retryable('failed', 429, 1), true);
  assert.equal(retryable('failed', 503, 2), true);
  assert.equal(retryable('failed', 500, 1), true);
  assert.equal(retryable('failed', 599, 2), true);
  assert.equal(retryable('failed', 503, 3), false, 'three attempts used');
  assert.equal(retryable('failed', 429, 3), false, 'three attempts used');
  for (const code of [400, 401, 403, 404, 413, 600, null]) assert.equal(retryable('failed', code, 1), false, String(code));
  assert.equal(retryable('uncertain', null, 1), false);
  assert.equal(retryable('accepted', 201, 1), false);
  for (const status of ['sending', 'expired']) assert.equal(retryable(status, 503, 1), false, status);
});

test('503, 503, then 201 on three checks: receipts failed, failed, accepted; event delivered; final recorded', () => scenario({'sub-1': [503, 503, 201]}, async ({pushes, receipt, check, event, receipts, finalAt}) => {
  const first = await check();
  assert.equal(first.held, 1);assert.equal(event(), 'pending', 'still retryable');assert.equal(finalAt(), null);
  await check();
  assert.equal(event(), 'pending');
  const third = await check();
  assert.equal(third.delivered, 1);assert.equal(event(), 'delivered');assert.ok(finalAt(), 'final_delivered_at set');
  assert.deepEqual([await receipt('sub-1', 1), await receipt('sub-1', 2), await receipt('sub-1', 3)].map(r => ({...r})),
    [{status: 'failed', http_status: 503}, {status: 'failed', http_status: 503}, {status: 'accepted', http_status: 201}]);
  assert.equal(receipts(), 3);assert.equal(pushes.length, 3);
  await check();assert.equal(pushes.length, 3, 'a delivered final is never resent');
}));

test('429 three times: exactly 3 pushes, then held; a 4th check sends nothing', () => scenario({'sub-1': [429, 429, 429, 201]}, async ({pushes, check, event, receipts, finalAt}) => {
  await check();await check();
  assert.equal(event(), 'pending');assert.equal(pushes.length, 2);
  const third = await check();
  assert.equal(third.held, 1);assert.equal(event(), 'held');assert.equal(pushes.length, 3);
  await check();await check();
  assert.equal(pushes.length, 3, 'no fourth attempt');assert.equal(receipts(), 3);assert.equal(finalAt(), null);
}));

for (const code of [400, 401, 403, 413, 418]) {
  test(`a ${code} is final: one push ever, event held`, () => scenario({'sub-1': [code, 201]}, async ({pushes, receipt, check, event, receipts}) => {
    await check();await check();await check();
    assert.equal(pushes.length, 1);assert.equal(event(), 'held');assert.equal(receipts(), 1);
    assert.equal((await receipt('sub-1', 1)).status, 'failed');
  }));
}

test('a network error or timeout (uncertain) is never resent; event held', () => scenario({'sub-1': ['timeout', 201]}, async ({pushes, receipt, check, event, receipts}) => {
  await check();await check();
  assert.equal(pushes.length, 1);assert.equal(event(), 'held');assert.equal(receipts(), 1);
  assert.equal((await receipt('sub-1', 1)).status, 'uncertain');
}));

test('a timeout on the retry ends the retries: 503 then timeout, then nothing', () => scenario({'sub-1': [503, 'timeout', 201]}, async ({pushes, receipt, check, event}) => {
  await check();await check();await check();
  assert.equal(pushes.length, 2);assert.equal(event(), 'held');
  assert.equal((await receipt('sub-1', 2)).status, 'uncertain');assert.equal(await receipt('sub-1', 3), null);
}));

test('a receipt left sending by a crash is never resent', () => scenario({'sub-1': [201]}, async ({sql, eventId, pushes, check, event}) => {
  sql.prepare('INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at) VALUES(?,?,?,?,?,?)').run(eventId, 'trip-1', 'alice', 'final', 'x', SAVED);
  sql.prepare('INSERT INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at) VALUES(?,?,?,?,?)').run(await hash(eventId + ':sub-1'), eventId, 'sub-1', 'sending', SAVED);
  await check();await check();
  assert.equal(pushes.length, 0);assert.equal(event(), 'held');
}));

test('a retry left sending by a crash (attempt 2) is never resent', () => scenario({'sub-1': [503, 201]}, async ({sql, eventId, pushes, check, event}) => {
  await check();assert.equal(pushes.length, 1);
  sql.prepare('INSERT INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at) VALUES(?,?,?,?,?)').run(await hash(eventId + ':sub-1:2'), eventId, 'sub-1', 'sending', SAVED);
  await check();await check();
  assert.equal(pushes.length, 1);assert.equal(event(), 'held');
}));

test('two subscriptions, one 400 and one 503: pending while one can retry, held once both are final', () => scenario({'sub-a': [400, 201], 'sub-b': [503, 503, 503, 201]}, async ({pushes, check, event}) => {
  await check();assert.equal(event(), 'pending');assert.equal(pushes.length, 2);
  await check();assert.equal(event(), 'pending');assert.deepEqual(pushes.slice(2), ['sub-b'], 'only the retryable subscription is resent');
  await check();assert.equal(event(), 'held');assert.equal(pushes.length, 4);
  await check();assert.equal(pushes.length, 4);
}));

// The manual job (checkTrips) and the queue consumer (checkOwnerTrips) can check one trip at the same time. Fixed order:
// A claims the receipt and its push stays open; B, three minutes on, takes that claim for a crash and stops just before
// its own write to the event; A's push is accepted and A finishes; `between` runs; B goes on. Returns [A's, B's result].
/** Resolves once a caller holds an open claim. */
async function claimed(env) {
  const open = () => env.DB.prepare("SELECT COUNT(*) AS n FROM delivery_receipts WHERE status='sending'").first();
  while (!(await open()).n) await new Promise(setImmediate);
}
async function overlap({t, env, now, accept, between = () => {}}) {
  t.mock.timers.enable({apis: ['Date'], now});   // checkTrips reads the clock itself
  const arrived = Promise.withResolvers(), resume = Promise.withResolvers();
  const paused = {...env.DB, prepare(query) {
    const statement = env.DB.prepare(query);
    if (!query.startsWith('UPDATE alert_events')) return statement;
    const run = statement.run;
    statement.run = async function () { arrived.resolve(); await resume.promise; return run.call(this); };
    return statement;
  }};
  const a = checkTrips(env);
  await claimed(env);
  t.mock.timers.setTime(now + 180000);
  const b = checkOwnerTrips({...env, DB: paused}, 'alice', now, new Map());
  await arrived.promise;
  accept(201);
  const first = await a;
  await between();
  resume.resolve();
  return [first, await b];
}

for (const [name, final] of [['delivered', 'delivered'], ['delivered and then read', 'read']]) {
  test(`overlapping checks: an alert ${name} is not put back to held by the caller that lost the claim`, async t => {
    const push = Promise.withResolvers();
    await scenario({'sub-1': [push.promise]}, async ({sql, env, eventId, pushes, event, receipts, finalAt}) => {
      const [a, b] = await overlap({t, env, now: EVENING, accept: push.resolve, between: () => {
        assert.equal(event(), 'delivered');
        if (final === 'read') sql.prepare("UPDATE alert_events SET status='read' WHERE id=?").run(eventId);
      }});
      assert.equal(event(), final);
      assert.deepEqual([a.delivered, a.held], [1, 0]);
      assert.deepEqual([b.delivered, b.held], [1, 0], 'the late caller reports what happened, not a failure');
      assert.equal(pushes.length, 1);assert.equal(receipts(), 1);assert.ok(finalAt());
    });
  });
}

test('overlapping checks on the trip date: a final another caller delivered is not reported as missed', async t => {
  const push = Promise.withResolvers();
  await scenario({'sub-1': [push.promise, 201]}, async ({sql, env, eventId, pushes, event, finalAt}) => {
    sql.prepare('INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at) VALUES(?,?,?,?,?,?)').run(eventId, 'trip-1', 'alice', 'final', 'x', SAVED);
    const [, b] = await overlap({t, env, now: Date.parse('2026-11-12T17:00:00Z'), accept: push.resolve});
    assert.equal(event(), 'delivered');
    assert.equal(b.delivered, 1);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM alert_events').get().n, 1, 'no missed-final alert');
    assert.equal(pushes.length, 1);assert.ok(finalAt());
  });
});

test('an alert the angler reads while its push is still open stays read once the push is accepted', async () => {
  const push = Promise.withResolvers();
  await scenario({'sub-1': [push.promise]}, async ({sql, eventId, pushes, check, event}) => {
    const checking = check();
    while (!pushes.length) await new Promise(setImmediate);
    sql.prepare("UPDATE alert_events SET status='read' WHERE id=?").run(eventId);
    push.resolve(201);
    assert.equal((await checking).delivered, 1);
    assert.equal(event(), 'read');
  });
});

// The opposite order: B runs from start to finish while A's push is still open. B must leave the alert to A.
const NOON = Date.parse('2026-11-12T17:00:00Z');   // 9 am PST on the trip date
for (const [when, now] of [['the evening before', EVENING], ['on the trip date', NOON]]) {
  for (const [reply, after] of [[503, 'pending'], [429, 'pending'], [201, 'delivered'], [400, 'held']]) {
    test(`a check that finishes while another caller's push is open leaves the alert alone: ${when}, then ${reply}`, async t => {
      const push = Promise.withResolvers();
      await scenario({'sub-1': [push.promise, 201, 201]}, async ({sql, env, eventId, pushes, event, finalAt}) => {
        t.mock.timers.enable({apis: ['Date'], now});
        if (now === NOON) sql.prepare('INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at) VALUES(?,?,?,?,?,?)').run(eventId, 'trip-1', 'alice', 'final', 'x', SAVED);
        const kinds = () => sql.prepare('SELECT kind FROM alert_events ORDER BY kind').all().map(e => e.kind);
        const a = checkTrips(env);
        while (!pushes.length) await new Promise(setImmediate);
        const b = await checkOwnerTrips(env, 'alice', now, new Map());
        assert.deepEqual([b.checked, b.delivered, b.held, b.in_app], [1, 0, 0, 0]);
        assert.equal(event(), 'pending', 'B decides nothing');
        assert.deepEqual(kinds(), ['final'], 'no missed-final alert from B');
        assert.equal(pushes.length, 1);assert.equal(finalAt(), null);
        push.resolve(reply);
        await a;
        // A final reported as missed is held, so no later check sends it after that report.
        assert.equal(event(), now === NOON && after === 'pending' ? 'held' : after);
        // On the trip date the caller that made the attempt reports a failed final itself, once.
        assert.deepEqual(kinds(), now === NOON && after !== 'delivered' ? ['final', 'missed-final'] : ['final']);
        if (now === EVENING && after === 'pending') {
          await checkOwnerTrips(env, 'alice', now, new Map());
          assert.equal(event(), 'delivered', 'a transient failure is still tried again');
        }
      });
    });
  }
}

/** env.DB as one caller sees it: `before(k, query)` runs ahead of its k-th database call (a batch is one call; 'KEEP' is the one that only keeps the numbers for the trip page, 'READ' one that only reads). */
function watched(env, before) {
  let k = 0;
  const step = query => before(k++, query);
  return {...env.DB,
    prepare(query) {
      const statement = env.DB.prepare(query), raw = {...statement};
      statement.keeps = /page_kept/.test(query); statement.reads = /^SELECT/.test(query);
      for (const name of ['first', 'all', 'run']) statement[name] = async function () { if (!statement.batched) await step(query); return raw[name].call(statement); };
      return statement;
    },
    async batch(queries) { await step(queries.some(q => q.keeps) ? 'KEEP' : queries.every(q => q.reads) ? 'READ' : 'BATCH'); for (const q of queries) q.batched = true; return env.DB.batch(queries); }};
}
const addFinal = (sql, eventId) => sql.prepare('INSERT INTO alert_events(id,trip_id,owner,kind,message,created_at) VALUES(?,?,?,?,?,?)').run(eventId, 'trip-1', 'alice', 'final', 'x', SAVED);
const missedCount = sql => sql.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE kind='missed-final'").get().n;

test('a second caller that claims the next attempt just before the missed decision keeps it from being reported', async t => {
  const second = Promise.withResolvers();
  await scenario({'sub-1': [503, second.promise, 201]}, async ({sql, env, eventId, pushes, event, receipt, finalAt}) => {
    t.mock.timers.enable({apis: ['Date'], now: NOON});
    addFinal(sql, eventId);
    let b;
    // A has its 503 and has seen the final neither delivered nor in flight; B's push opens before A's write.
    const seen = watched(env, async (_, query) => {
      if (query !== 'BATCH' || b) return;
      b = checkTrips(env);
      while (pushes.length < 2) await new Promise(setImmediate);
      assert.equal((await receipt('sub-1', 2)).status, 'sending');
    });
    const a = await checkOwnerTrips({...env, DB: seen}, 'alice', NOON, new Map());
    assert.ok(b, 'the decision was reached');
    assert.deepEqual([a.checked, a.changes, a.delivered, a.held], [1, 0, 0, 0]);
    assert.deepEqual([event(), missedCount(sql), finalAt()], ['pending', 0, null], 'A leaves the final to B');
    second.resolve(201);
    assert.equal((await b).delivered, 1);
    assert.deepEqual([event(), missedCount(sql), pushes.length], ['delivered', 0, 2]);
    assert.ok(finalAt());
  });
});

test('whenever a second caller starts, the angler gets the final or the missed report, never both and never neither', async t => {
  t.mock.timers.enable({apis: ['Date'], now: NOON});
  let points = 0, finals = 0, reports = 0;
  for (let at = 0; ; at++) {
    let started = false;
    const second = Promise.withResolvers();
    await scenario({'sub-1': [503, second.promise, 201, 201]}, async ({sql, env, eventId, pushes}) => {
      addFinal(sql, eventId);
      let b, done = false;
      const seen = watched(env, async k => {
        if (k !== at) return;
        started = true;
        b = checkTrips(env).then(result => { done = true; return result; });
        const from = pushes.length;
        while (!done && pushes.length === from) await new Promise(setImmediate);   // B is sending, or had nothing to do
      });
      const a = checkOwnerTrips({...env, DB: seen}, 'alice', NOON, new Map());
      // Let A run as far as it can while B's push is open, then answer that push.
      let settled = false; void a.finally(() => { settled = true; });
      for (let i = 0; i < 500 && !settled; i++) await new Promise(setImmediate);
      second.resolve(201);
      await a; await b;
      for (let i = 0; i < 3; i++) await checkTrips(env);   // the checks after it
      const accepted = kind => sql.prepare("SELECT COUNT(*) AS n FROM delivery_receipts r JOIN alert_events e ON e.id=r.event_id WHERE r.status='accepted' AND e.kind=?").get(kind).n;
      assert.equal(accepted('final') + accepted('missed-final'), 1, `B started before A's database call ${at}`);
      assert.equal(missedCount(sql), accepted('missed-final'), 'a report that was not sent is not listed either');
      finals += accepted('final'); reports += accepted('missed-final');
    });
    if (!started) break;
    points++;
  }
  assert.ok(points > 15 && finals > 0 && reports > 0, JSON.stringify({points, finals, reports}));
});

test('wherever the second caller stops, the first one deciding meanwhile never sends both', async t => {
  t.mock.timers.enable({apis: ['Date'], now: NOON});
  let runs = 0, finals = 0, reports = 0;
  // B starts just before A's missed decision, its push is accepted at once, and it stops ahead of its `stop`-th database call
  // until A has finished: between the claim and the push, and between the push and each write after it.
  for (let stop = 0; ; stop++) {
    let stopped = false;
    await scenario({'sub-1': [503, 201, 201, 201]}, async ({sql, env, eventId, event, finalAt}) => {
      addFinal(sql, eventId);
      const resume = Promise.withResolvers();
      let b;
      const first = watched(env, async (_, query) => {
        if (query !== 'BATCH' || b) return;
        const arrived = Promise.withResolvers();
        const second = watched(env, async k => { if (k === stop) { stopped = true; arrived.resolve(); await resume.promise; } });
        b = checkOwnerTrips({...env, DB: second}, 'alice', NOON, new Map());
        await Promise.race([arrived.promise, b]);
      });
      await checkOwnerTrips({...env, DB: first}, 'alice', NOON, new Map());
      resume.resolve();
      await b;
      for (let i = 0; i < 3; i++) await checkTrips(env);
      const accepted = kind => sql.prepare("SELECT COUNT(*) AS n FROM delivery_receipts r JOIN alert_events e ON e.id=r.event_id WHERE r.status='accepted' AND e.kind=?").get(kind).n;
      assert.equal(accepted('final') + accepted('missed-final'), 1, `B stopped before its database call ${stop}`);
      assert.equal(missedCount(sql), accepted('missed-final'));
      assert.equal(event(), accepted('final') ? 'delivered' : 'held', `the final's own state, stop ${stop}`);
      assert.ok(finalAt());
      finals += accepted('final'); reports += accepted('missed-final');
    });
    if (!stopped) break;
    runs++;
  }
  assert.ok(runs > 7 && finals > 0 && reports > 0, JSON.stringify({runs, finals, reports}));
});

test('an accepted push and its delivered event are written together', async t => {
  t.mock.timers.enable({apis: ['Date'], now: NOON});
  await scenario({'sub-1': [201]}, async ({sql, env, eventId, event, receipt, finalAt}) => {
    addFinal(sql, eventId);
    const states = new Set();
    const seen = watched(env, async () => { const r = await receipt('sub-1', 1); if (r?.status === 'accepted') states.add(event() + ' ' + Boolean(finalAt())); });
    await checkOwnerTrips({...env, DB: seen}, 'alice', NOON, new Map());
    assert.deepEqual([...states], ['delivered true'], 'no database call saw an accepted push on a pending event or an open trip');
  });
});

test('an accepted push whose caller stopped before the event was updated is delivered, not missed', async t => {
  t.mock.timers.enable({apis: ['Date'], now: NOON});
  await scenario({'sub-1': [503]}, async ({sql, env, eventId, pushes, event, finalAt}) => {
    addFinal(sql, eventId);
    // The accepted receipt appears after this caller's own 503 and before its missed decision, as from an earlier release.
    const seen = watched(env, async (_, query) => {
      if (query === 'BATCH' && !sql.prepare("SELECT 1 FROM delivery_receipts WHERE status='accepted'").get())
        sql.prepare('INSERT INTO delivery_receipts(id,event_id,subscription_id,status,http_status,attempt_at) VALUES(?,?,?,?,?,?)')
          .run(await hash(eventId + ':sub-1:2'), eventId, 'sub-1', 'accepted', 201, new Date(NOON).toISOString());
    });
    await checkOwnerTrips({...env, DB: seen}, 'alice', NOON, new Map());
    assert.deepEqual([event(), missedCount(sql)], ['pending', 0]);
    await checkTrips(env);
    assert.deepEqual([event(), missedCount(sql), pushes.length], ['delivered', 0, 1]);
    assert.ok(finalAt());
  });
});

test('a push accepted long after its final was reported as missed does not undo that report', async t => {
  const late = Promise.withResolvers();
  await scenario({'sub-1': [late.promise, 201]}, async ({sql, env, pushes, eventId, event}) => {
    t.mock.timers.enable({apis: ['Date'], now: NOON});
    addFinal(sql, eventId);
    const stuck = checkTrips(env);
    while (!pushes.length) await new Promise(setImmediate);
    t.mock.timers.setTime(NOON + 180000);   // far past the 12 s push limit: taken for a crash
    await checkTrips(env);
    assert.deepEqual([event(), missedCount(sql)], ['held', 1]);
    late.resolve(201);
    await stuck;
    assert.deepEqual([event(), missedCount(sql)], ['held', 1], 'the stored state stays the one the angler was told');
  });
});

const MIDNIGHT = Date.parse('2026-11-12T08:00:00Z');   // 00:00 PST on the trip date
const accepted = (sql, kind) => sql.prepare("SELECT COUNT(*) AS n FROM delivery_receipts r JOIN alert_events e ON e.id=r.event_id WHERE r.status='accepted' AND e.kind=?").get(kind).n;

test('a final about to be created just before midnight is dropped once a caller after midnight has reported it missed', async t => {
  t.mock.timers.enable({apis: ['Date'], now: MIDNIGHT});
  let reports = 0, finals = 0;
  // The evening caller stops ahead of each of its database calls in turn while the morning caller runs to its end.
  for (let stop = 0; ; stop++) {
    let stopped = false;
    await scenario({'sub-1': [201, 201]}, async ({sql, env, pushes}) => {
      const evening = watched(env, async k => {
        if (k !== stop) return;
        stopped = true;
        await checkOwnerTrips(env, 'alice', MIDNIGHT + 1000, new Map());
      });
      await checkOwnerTrips({...env, DB: evening}, 'alice', MIDNIGHT - 1000, new Map());
      await checkTrips(env);
      assert.equal(accepted(sql, 'final') + accepted(sql, 'missed-final'), 1, `evening caller stopped before its database call ${stop}`);
      assert.equal(pushes.length, 1);
      assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE kind IN ('final','missed-final')").get().n, 1, 'only one of the two exists');
      finals += accepted(sql, 'final'); reports += accepted(sql, 'missed-final');
    });
    if (!stopped) break;
  }
  assert.ok(finals > 0 && reports > 0, JSON.stringify({finals, reports}));
});

test('a final reported as missed is not pushed after the angler reads it in the app', async t => {
  t.mock.timers.enable({apis: ['Date'], now: NOON});
  await scenario({'sub-1': [503, 201, 201]}, async ({sql, env, eventId, pushes, event}) => {
    addFinal(sql, eventId);
    // B has read the pending final and its failed first attempt, and stops just before it claims the second.
    let done = false;
    await checkOwnerTrips(env, 'alice', EVENING, new Map());
    assert.deepEqual([event(), pushes.length], ['pending', 1]);
    const late = watched(env, async (_, query) => {
      if (done || !query.startsWith('INSERT OR IGNORE INTO delivery_receipts')) return;
      done = true;
      sql.prepare("INSERT INTO alert_events(id,trip_id,owner,kind,message,status,created_at) VALUES('m','trip-1','alice','missed-final','x','delivered',?)").run(SAVED);
      sql.prepare("UPDATE alert_events SET status='read' WHERE id=?").run(eventId);
    });
    await checkOwnerTrips({...env, DB: late}, 'alice', NOON, new Map());
    assert.ok(done, 'B reached its claim');
    assert.deepEqual([event(), pushes.length, accepted(sql, 'final')], ['read', 1, 0]);
  });
});

test('a held final is not claimed, and one with an accepted push is not reported', async t => {
  t.mock.timers.enable({apis: ['Date'], now: NOON});
  await scenario({'sub-1': [503, 201]}, async ({sql, env, eventId, pushes}) => {
    addFinal(sql, eventId);
    await checkOwnerTrips(env, 'alice', EVENING, new Map());
    let done = false;
    const late = watched(env, async (_, query) => {
      if (done || !query.startsWith('INSERT OR IGNORE INTO delivery_receipts')) return;
      done = true;
      sql.prepare("UPDATE alert_events SET status='held' WHERE id=?").run(eventId);
    });
    await checkOwnerTrips({...env, DB: late}, 'alice', EVENING, new Map());
    assert.ok(done);
    assert.deepEqual([pushes.length, accepted(sql, 'final')], [1, 0]);
  });
  await scenario({'sub-1': []}, async ({sql, env, eventId, pushes}) => {
    addFinal(sql, eventId);
    sql.prepare("UPDATE alert_events SET status='held' WHERE id=?").run(eventId);
    sql.prepare('INSERT INTO delivery_receipts(id,event_id,subscription_id,status,http_status,attempt_at) VALUES(?,?,?,?,?,?)').run('r', eventId, 'sub-1', 'accepted', 201, SAVED);
    await checkTrips(env);
    assert.deepEqual([missedCount(sql), pushes.length], [0, 0]);
  });
});

test('a final read, or a trip deleted, just before the missed decision leaves nothing to report', async t => {
  t.mock.timers.enable({apis: ['Date'], now: NOON});
  for (const [name, change] of [
    ['read', (sql, id) => sql.prepare("UPDATE alert_events SET status='read' WHERE id=?").run(id)],
    ['delivered on the trip only', sql => sql.prepare("UPDATE trips SET final_delivered_at='2026-11-12T19:00:00.000Z'").run()],
    ['deleted', sql => sql.exec('DELETE FROM delivery_receipts; DELETE FROM alert_events; DELETE FROM trips')],
  ]) await scenario({'sub-1': [503]}, async ({sql, env, eventId, pushes}) => {
    addFinal(sql, eventId);
    let changed = false;
    const seen = watched(env, async (_, query) => { if (query === 'BATCH' && !changed) { changed = true; change(sql, eventId); } });
    await checkOwnerTrips({...env, DB: seen}, 'alice', NOON, new Map());
    assert.ok(changed, name);
    assert.deepEqual([missedCount(sql), pushes.length], [0, 1], name);
  });
});

test('a slower caller never clears or moves the time the final was delivered', async t => {
  t.mock.timers.enable({apis: ['Date'], now: EVENING});
  const at = '2026-11-12T02:59:00.000Z';
  await scenario({'sub-1': [201]}, async ({sql, env, finalAt}) => {
    // An ordinary alert, sent before the evening slot, while another caller records the final.
    const seen = watched(env, async (_, query) => { if (query === 'BATCH') sql.prepare('UPDATE trips SET final_delivered_at=?').run(at); });
    await checkOwnerTrips({...env, DB: seen}, 'alice', Date.parse('2026-11-11T18:00:00Z'), new Map());
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE kind NOT IN ('final','missed-final')").get().n, 1);
    assert.equal(finalAt(), at);
  });
});

test('a claim older than the push timeout, but younger than two minutes, is still another caller\'s', async t => {
  await scenario({'sub-1': [201]}, async ({sql, env, eventId, pushes, event}) => {
    t.mock.timers.enable({apis: ['Date'], now: NOON});
    addFinal(sql, eventId);
    sql.prepare('INSERT INTO delivery_receipts(id,event_id,subscription_id,status,attempt_at) VALUES(?,?,?,?,?)')
      .run(await hash(eventId + ':sub-1'), eventId, 'sub-1', 'sending', new Date(NOON - 13000).toISOString());
    await checkTrips(env);
    assert.deepEqual([event(), missedCount(sql), pushes.length], ['pending', 0, 0]);
    t.mock.timers.setTime(NOON + 180000);   // left by a crash: now the final is missed
    await checkTrips(env);
    assert.deepEqual([event(), missedCount(sql), pushes.length], ['held', 1, 1]);
  });
});
