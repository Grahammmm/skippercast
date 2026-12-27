// AGE-5688 (Duet task Grahammmm/duet-hermes#317): one test through the whole saved-trip alert path, from trigger to the
// notification a phone would show, with fake providers only (no real message, no sign-in, no network):
//
//   1. a signed-in angler registers a Web Push subscription  (POST /api/subscription, the Worker as deployed)
//   2. and saves a trip with limits                           (POST /api/trips)
//   3. the scheduler calls the trip check                     (POST /api/jobs/check with a GitHub Actions OIDC token,
//                                                              signed here by a test key the fake issuer publishes)
//   4. the Worker reads the published conditions feed (FEEDS) and NWS alerts, assesses the trip, records the alert
//      event and sends Web Push to the subscription's push service (a fake that records the request)
//   5. the push request is real RFC 8291 aes128gcm with a VAPID JWT: the test decrypts it with the subscription's
//      private key, checks the VAPID signature and claims, and hands the payload to the real dist/sw.js `push`
//      handler, which shows the notification
//   6. the alert is listed in the app (GET /api/trips events) and can be marked read (POST /api/events/ack)
//
// The first check produces and delivers the first assessment; a later feed whose wind is over the saved limit produces
// and delivers a change alert; a repeat check with the same feed sends nothing. Steps no test here covers are listed in
// the PR (a real push service and browser, the live GitHub token, the Cloudflare queue path).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import vm from 'node:vm';
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS ??= {};
globalThis.REGIONS['morro-bay'] ??= read('../regions/morro-bay/region.json');
globalThis.DEPLOYMENT ??= read('../deployments/production.json');
import {withSessions} from './fixtures/test-sessions.mjs';
import {feedBucket} from './fixtures/feed-bucket.mjs';
const {default: deployed} = await import('../server/index.ts');
const {windowInstants, alertDecision, assessTrip} = await import('../server/alert-policy.ts');
const {checkOwnerTrips} = await import('../server/trips.ts');
const {resetJwksCacheForTests} = await import('../server/job-auth.ts');
const worker = withSessions(deployed);

const ORIGIN = DEPLOYMENT.public_origin, REGION = REGIONS['morro-bay'];
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/e2e-device';
const OIDC = 'https://token.actions.githubusercontent.com';
const b64 = bytes => Buffer.from(bytes).toString('base64url');
const unb64 = text => new Uint8Array(Buffer.from(text, 'base64url'));

function database() {
  const sql = new DatabaseSync(':memory:'), journal = read('../drizzle/meta/_journal.json');
  for (const {tag} of [...journal.entries].sort((a, b) => a.idx - b.idx)) sql.exec(readFileSync(new URL(`../drizzle/${tag}.sql`, import.meta.url), 'utf8'));
  const adapter = {prepare(query) { let args = []; const statement = sql.prepare(query); return {bind(...a) { args = a; return this; }, async first() { return statement.get(...args) || null; }, async all() { return {results: statement.all(...args)}; }, async run() { if (/^SELECT/.test(query)) return {results: statement.all(...args), meta: {changes: 0}}; const info = statement.run(...args); return {meta: {changes: Number(info.changes)}}; }}; },
    async batch(queries) { sql.exec('BEGIN'); try { const out = []; for (const q of queries) out.push(await q.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } }};
  return {sql, adapter};
}

/** A published intelligence feed for every Morro Bay point: all four models, every hour of the trip day, at `wind` kn. */
function intelligence(date, wind, now) {
  const time = windowInstants(date, REGION.timezone, 0, 23), models = {}, sources = {};
  for (const id of ['gfs_global', 'ecmwf_ifs025', 'ncep_gfswave016', 'ecmwf_wam']) {
    const point = {hourly_units: {time: 'unixtime', wind_speed_10m: 'kn', wind_gusts_10m: 'kn', visibility: 'm', weather_code: 'wmo code', wave_height: 'ft', wave_period: 's', wind_wave_height: 'ft'},
      hourly: {time, wind_speed_10m: time.map(() => wind), wind_gusts_10m: time.map(() => wind + 2), visibility: time.map(() => 10000), weather_code: time.map(() => 0),
        wave_height: time.map(() => 2), wave_period: time.map(() => 10), wind_wave_height: time.map(() => .5)}};
    models[id] = {meta: {last_run_initialisation_time: now / 1000, data_end_time: time.at(-1)}, data: REGION.forecast_points.map(() => point)};
    sources['model-' + id] = {status: 'ok'};
  }
  return {region_id: REGION.id, completed_at: new Date(now).toISOString(),
    forecast: {requested_points: REGION.forecast_points.map(p => [p.id, p.latitude, p.longitude]), models}, sources};
}

// Suspend a feed read, receipt claim or fake response. Never suspend inside a D1 transaction.
function pause() {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  return {async stop() { entered.resolve(); await resume.promise; }, async during(check, change) {
    try {
      await Promise.race([entered.promise, check.then(() => assert.fail('check missed the pause'))]);
      await change();
    } finally { resume.resolve(); await check; }
  }};
}

async function race(t) {
  const {sql, adapter} = database();
  t.after(() => sql.close());
  const now = Date.now(), date = new Intl.DateTimeFormat('en-CA', {timeZone: REGION.timezone}).format(now + 2 * 86400000);
  const vapid = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, true, ['sign', 'verify']);
  const env = {DB: adapter, VAPID_PUBLIC_KEY: b64(await crypto.subtle.exportKey('raw', vapid.publicKey)),
    VAPID_PRIVATE_KEY: (await crypto.subtle.exportKey('jwk', vapid.privateKey)).d};
  const owner = 'fixture', offers = [], replies = [];
  t.mock.method(globalThis, 'fetch', async url => {
    offers.push(String(url));
    const {reply, status = 201} = replies.shift() ?? {};
    if (reply) await reply.stop();
    return new Response(null, {status});
  });
  const call = async (method, path, body, on = env) => {
    const response = await worker.fetch(new Request(`${ORIGIN}/api/${path}`, {method, body: JSON.stringify(body),
      headers: {Origin: ORIGIN, 'Content-Type': 'application/json', 'x-test-owner': owner}}), on);
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response.json();
  };
  const register = async () => {
    const device = await crypto.subtle.generateKey({name: 'ECDH', namedCurve: 'P-256'}, true, ['deriveBits']);
    return call('POST', 'subscription', {endpoint: ENDPOINT, keys: {
      p256dh: b64(await crypto.subtle.exportKey('raw', device.publicKey)), auth: b64(crypto.getRandomValues(new Uint8Array(16)))}});
  };
  await register();
  // From Port San Luis: no bar report is asked for.
  const trip = {region: REGION.id, point: 'north', species: 'reef', date, start_hour: 7, end_hour: 13,
    wind_limit: 15, gust_limit: 30, sea_limit: 5, launch_point: 'port-san-luis-launch'};
  const {id} = await call('POST', 'trips', trip);
  const check = (wind, step = 0, {feed, claim, write, make, before = 'INSERT OR IGNORE INTO alert_events', silent, lose, calls} = {}) => {
    let making = false;
    const at = now + step * 60000;
    // What a check run has read, by its address. The forecast can be held up; the bar report and the safety stop come from the database.
    const feeds = new Map([[REGION.daily_feed, Promise.resolve({})], ...Object.values(REGION.marine_zones).map(zone => ['marine:' + zone, Promise.resolve({alerts: [], unread: false, now: true})]),
      [REGION.intelligence_feed, (async () => { if (feed) await feed.stop(); return intelligence(date, wind, at); })()]]);
    const DB = {async batch(statements) {
      if (calls) calls.n++;
      if (write) await write.stop();
      if (make && making) await make.stop();
      const out = await adapter.batch(statements);
      return silent ? undefined : out;
    }, prepare(query) {
      const statement = adapter.prepare(query);
      making ||= query.startsWith(before);
      // Only for one check by itself: this database takes one transaction at a time, and the wrapper lets overlapping ones meet.
      if (calls) for (const way of ['first', 'all', 'run']) { const go = statement[way]; statement[way] = async (...a) => { calls.n++; if (way === 'run' && lose && query.startsWith('INSERT OR IGNORE INTO alert_events')) lose(); return go(...a); }; }
      if (claim && query.startsWith('INSERT OR IGNORE INTO delivery_receipts')) {
        const run = statement.run;
        statement.run = async () => { await claim.stop(); return run(); };
      }
      return statement;
    }};
    return checkOwnerTrips({...env, DB}, owner, at, feeds);
  };
  // Minutes from now to 7 pm on the evening before the trip.
  const evening = Math.round((windowInstants(new Date(Date.parse(date) - 86400000).toISOString().slice(0, 10), REGION.timezone, 19, 19)[0] * 1000 - now) / 60000);
  return {sql, offers, replies, check, register, evening, at: step => new Date(now + step * 60000).toISOString(), name: point => REGION.forecast_points.find(p => p.id === point).name, stop: () => call('DELETE', 'subscription', {endpoint: ENDPOINT}),
    edit: fields => call('PATCH', 'trips', {id, ...fields}),
    remove: () => call('DELETE', 'trips', {id, confirmed: true}), ack: (event, gate) => call('POST', 'events/ack', {id: event}, gate ? {...env, DB: {...adapter, async batch(list) { await gate.stop(); return adapter.batch(list); }}} : env),
    assessment: wind => assessTrip(trip, REGION, intelligence(date, wind, now), undefined, [], now, {}),
    saved: () => JSON.parse(sql.prepare('SELECT last_assessment FROM trips').get().last_assessment),
    // `stopped` is the record that a deletion leaves (server/trip-page.ts), no alert.
    kinds: () => sql.prepare("SELECT kind FROM alert_events WHERE kind<>'stopped' ORDER BY rowid").all().map(e => e.kind),
    receipts: () => sql.prepare('SELECT status FROM delivery_receipts ORDER BY rowid').all().map(r => r.status)};
}

for (const action of ['stop', 'register', 'remove']) {
  test(`trip race: ${action} immediately before the receipt write prevents an obsolete send`, async t => {
    const f = await race(t), claim = pause();
    await claim.during(f.check(6, 0, {claim}), f[action]);
    assert.deepEqual(f.receipts(), []);
    assert.deepEqual(f.offers, []);
    if (action === 'remove') assert.deepEqual(f.kinds(), []);
    if (action === 'register') {
      await f.check(6, 1);
      assert.deepEqual(f.receipts(), ['accepted'], 'the next check can use the refreshed device');
    }
  });
}

for (const at of ['feed', 'write']) {
  test(`trip race: deletion at ${at} leaves no event or attempt`, async t => {
    const f = await race(t), gate = pause();
    await gate.during(f.check(6, 0, {[at]: gate}), f.remove);
    assert.deepEqual([f.kinds(), f.receipts(), f.offers], [[], [], []]);
  });
}

test('trip race: losing the assessment write re-evaluates newer news against the winner', async t => {
  const f = await race(t), write = pause();
  await f.check(6);
  await write.during(f.check(23, 2, {write}), () => f.check(18, 1));
  assert.deepEqual(f.kinds(), ['initial', 'retraction', 'update']);
  assert.equal(f.saved().values.wind, 23);
});

test('trip race: acknowledging a pending event before claim stops the first push and preserves read state', async t => {
  const f = await race(t), claim = pause();
  await claim.during(f.check(6, 0, {claim}), () => f.ack(f.sql.prepare('SELECT id FROM alert_events').get().id));
  assert.deepEqual(f.receipts(), []);
  assert.deepEqual(f.offers, []);
  assert.equal(f.sql.prepare('SELECT status FROM alert_events').get().status, 'read');
});

test('trip race: a failed update does not lose an overlapping accepted warning or split its retry', async t => {
  const f = await race(t), reply = pause();
  await f.check(6);
  f.replies.push({reply}, {status: 503});
  await reply.during(f.check(18, 1), () => f.check(23, 2));
  assert.equal(f.saved().values.wind, 18);
  await f.check(23, 3);
  assert.deepEqual(f.kinds(), ['initial', 'retraction', 'update']);
  assert.deepEqual(f.receipts(), ['accepted', 'accepted', 'failed', 'accepted']);
  assert.equal(f.saved().values.wind, 23);
});

test('trip race: a trip that he edits before the claim gets no push for the old state, and the next check sends', async t => {
  const f = await race(t), claim = pause();
  await claim.during(f.check(6, 0, {claim}), () => { f.sql.exec("UPDATE trips SET updated_at='2099-01-01T00:00:00.000Z'"); });
  assert.deepEqual([f.receipts(), f.offers], [[], []]);
  await f.check(6, 15); assert.deepEqual(f.receipts(), ['accepted']);
});

for (const [wind, kind] of [[6, 'update'], [18, 'retraction']]) test(`trip race: a watch edited with a push already out gets one current ${kind}`, async t => {
  const f = await race(t), reply = pause();
  f.replies.push({reply});
  await reply.during(f.check(6), () => f.edit({plan: {window: {return_by: '13:30'}}}));
  assert.deepEqual(f.receipts(), ['accepted'], 'the provider already had the first push');
  assert.equal(f.saved().status, undefined, 'the old assessment is not a result for the new watch');
  assert.equal(f.saved().arrived.checked_at, f.at(0), 'the next check can still retract those words');
  await f.check(wind, 15);
  assert.deepEqual(f.kinds(), ['initial', kind]);
  assert.equal(f.saved().checked_at, f.at(15));
  await f.check(wind, 30);
  assert.deepEqual(f.receipts(), ['accepted', 'accepted']);
});

// The evening message has one id, so what was made for the trip before he changed it is still there afterwards.
for (const [at, where] of [['make', 'writing'], ['claim', 'sending']]) {
  test(`trip race: he changes the trip right before the ${where} of its evening message: it goes out with the words for the trip as it is`, async t => {
    const f = await race(t), gate = pause(), evening = (wind, step = 0, how) => f.check(wind, f.evening + step, how);
    await gate.during(evening(6, 0, {[at]: gate}), () => { f.sql.exec("UPDATE trips SET point='south',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','+3 days')"); });
    assert.deepEqual(f.offers, []);
    // His change was made between the two checks.
    f.sql.prepare('UPDATE trips SET updated_at=?').run(f.at(f.evening + 5)); await evening(6, 15);
    const {message, status, kind} = f.sql.prepare("SELECT message,status,kind FROM alert_events WHERE kind='final'").get();
    assert.deepEqual([kind, status, f.offers.length], ['final', 'delivered', 1]); assert.ok(message.includes(f.name('south')), message); assert.ok(!message.includes(f.name('north')), message);
  });
}

// The day-before message and its missed report keep their id when they get new words. An answer to the old words must not pass for one to the new.
for (const [kind, later] of [['final', 0], ['missed-final', 360]]) for (const answer of ['his reading', 'a late delivery']) {
  test(`trip race: ${answer} of the old words of a ${kind} leaves its new words to be sent`, async t => {
    const f = await race(t), gate = pause(), start = f.evening + later;
    const row = () => f.sql.prepare("SELECT e.id,e.kind,e.status,e.message,t.final_delivered_at AS told,json_extract(t.last_assessment,'$.unsent') AS unsent FROM alert_events e JOIN trips t ON t.id=e.trip_id").get();
    const reworded = async () => {
      // Two minutes pass without an answer, he changes the trip, and the next check cannot reach the phone.
      f.sql.exec("UPDATE delivery_receipts SET attempt_at='2020-01-01T00:00:00.000Z'");
      f.sql.prepare("UPDATE trips SET point='south',updated_at=?").run(f.at(start + 5));
      f.replies.push({status: 503}); await f.check(6, start + 15);
      assert.ok(row().message.includes(f.name('south')), row().message);
    };
    if (answer === 'his reading') {
      f.replies.push({status: 503}); await f.check(6, start);
      await gate.during(f.ack(row().id, gate), reworded);
    } else {
      f.replies.push({reply: gate}); await gate.during(f.check(6, start), reworded);
    }
    assert.deepEqual([row().kind, row().status, row().told, row().unsent], [kind, 'pending', null, 1]);
    const before = f.offers.length;
    await f.check(6, start + 30); assert.equal(f.offers.length, before + 1, 'the new words go out');
    assert.deepEqual([row().status, Boolean(row().told), row().unsent], ['delivered', true, null]);
    await f.check(6, start + 45); assert.equal(f.offers.length, before + 1, 'once');
  });
}

// Once the evening message was reported as missed, only the report closes it.
for (const [answer, edited] of [['a late delivery', true], ['a late delivery', false], ['his reading', true], ['his reading', false]]) {
  test(`trip race: ${answer} of an evening message that was reported as missed${edited ? ', of a trip he changed,' : ''} does not replace the report`, async t => {
    const f = await race(t), gate = pause(), day = f.evening + 360;
    const told = () => f.sql.prepare('SELECT final_delivered_at AS at FROM trips').get().at, event = kind => f.sql.prepare('SELECT id,status FROM alert_events WHERE kind=?').get(kind);
    const reported = async () => {
      f.sql.exec("UPDATE delivery_receipts SET attempt_at='2020-01-01T00:00:00.000Z'");
      if (edited) f.sql.prepare('UPDATE trips SET updated_at=?').run(f.at(f.evening + 5));
      // The evening message said "within", so it is not tried again after midnight.
      f.replies.push({status: 503}); await f.check(6, day);
      assert.equal(f.replies.length, 0);
      assert.deepEqual([event('final').status, event('missed-final')?.status, told()], ['held', 'pending', null]);
    };
    if (answer === 'his reading') {
      f.replies.push({status: 503}); await f.check(6, f.evening); await reported(); await f.ack(event('final').id);
    } else {
      f.replies.push({reply: gate}); await gate.during(f.check(6, f.evening), reported);
    }
    assert.deepEqual([event('missed-final').status, told()], ['pending', null]);
    const before = f.offers.length;
    await f.check(6, day + 15); assert.deepEqual([f.offers.length, event('missed-final').status, Boolean(told())], [before + 1, 'delivered', true]);
    await f.check(6, day + 30); assert.equal(f.offers.length, before + 1, 'once');
  });
}

test('trip race: a check that keeps losing against others compares again twice, then leaves it to the next, within the database budget', async t => {
  const f = await race(t); await f.check(6);
  // Another check always stores something else right before this one writes its warning.
  let lost = 0; const calls = {n: 0}, state = wind => JSON.stringify({...f.assessment(wind), checked_at: f.at(1 + lost / 60)});
  const lose = () => { lost++; f.sql.prepare('UPDATE trips SET last_assessment=?').run(state(6 + lost / 10)); };
  await f.check(23, 15, {lose, calls});
  assert.deepEqual([lost, f.offers.length], [3, 1]); assert.ok(calls.n <= 40, `${calls.n} database calls`);
  await f.check(23, 30); assert.equal(f.offers.length, 2, 'the next check sends it');
});

// A check that read the trip before he changed it writes nothing about it any more, also when its clock is ahead of the change.
const moved = (f, step) => f.sql.prepare("UPDATE trips SET point='south',updated_at=?").run(f.at(step));
const last = f => f.sql.prepare('SELECT kind,status,message FROM alert_events ORDER BY rowid DESC LIMIT 1').get();
test('trip race: a safety stop does not put the words for the old trip into the report of a missed evening message', async t => {
  const f = await race(t), gate = pause(), day = f.evening + 360;
  f.replies.push({status: 503}); await f.check(6, day); const before = last(f); assert.deepEqual([before.kind, before.status], ['missed-final', 'pending']);
  f.sql.prepare("INSERT INTO safety_stop(id,kind,open,at,seen) VALUES('s','by hand','open',?,'{}')").run(Date.parse(f.at(day + 10)));
  const stored = () => f.sql.prepare('SELECT last_assessment FROM trips').get().last_assessment, was = stored();
  // Right before the batch that writes the new words.
  await gate.during(f.check(6, day + 15, {make: gate, before: "UPDATE alert_events SET status='pending'"}), () => { moved(f, day + 14); });
  assert.deepEqual([last(f).message, stored()], [before.message, was], 'neither the report nor what is stored is touched by the old check'); assert.equal(f.offers.length, 1);
  f.sql.prepare('UPDATE trips SET updated_at=?').run(f.at(day + 16)); await f.check(6, day + 30);
  assert.equal(f.offers.length, 2); assert.equal(last(f).status, 'delivered'); assert.ok(last(f).message.includes(f.name('south')), last(f).message);
});
test('trip race: an alert that could not be sent goes out with the words for the trip as he changed it', async t => {
  for (const [status, later] of [[503, 15], [400, 15], [400, 45]]) await t.test(`refused with ${status}, ${later} minutes later`, async t => {
    const f = await race(t); f.replies.push({status}); await f.check(6); assert.equal(last(f).status, status === 503 ? 'pending' : 'held');
    moved(f, 5); await f.check(6, later);
    assert.equal(f.offers.length, 2); assert.equal(last(f).status, 'delivered'); assert.ok(last(f).message.includes(f.name('south')), last(f).message);
    await f.check(6, later + 15); assert.equal(f.offers.length, 2, 'once');
  });
});
test('trip race: he changes the trip before every try: each has the words of its moment, and one arrives', async t => {
  const f = await race(t); f.replies.push({status: 503}, {status: 400}, {status: 503}); await f.check(6);
  for (const [step, point] of [[15, 'south'], [30, 'central'], [45, 'south']]) {
    f.sql.prepare('UPDATE trips SET point=?,updated_at=?').run(point, f.at(step - 1)); await f.check(6, step);
    assert.ok(last(f).message.includes(f.name(point)), last(f).message);
  }
  assert.deepEqual([f.offers.length, last(f).status, f.kinds()], [4, 'delivered', ['initial']]);
  await f.check(6, 60); assert.equal(f.offers.length, 4, 'and it stays one');
});
test('trip race: a held alert is not opened again by a check of the old trip', async t => {
  const f = await race(t), gate = pause(); f.replies.push({status: 400}); await f.check(6); const before = last(f);
  await gate.during(f.check(6, 45, {make: gate}), () => { moved(f, 44); });
  assert.deepEqual([last(f), f.offers.length], [before, 1]);
});
test('trip race: without a phone, the app does not get the words for the old trip as the last word', async t => {
  const f = await race(t), gate = pause(); await f.stop();
  await gate.during(f.check(6, 0, {make: gate}), () => { moved(f, 1); });
  assert.equal(last(f).status, 'pending'); await f.check(6, 15);
  assert.equal(last(f).status, 'in-app'); assert.ok(last(f).message.includes(f.name('south')), last(f).message);
});

test('trip race: an evening message in a batch that is stored without an answer for each statement still goes out, once', async t => {
  const f = await race(t), silent = {silent: true};
  await f.check(6, f.evening, silent); await f.check(6, f.evening + 15, silent);
  assert.deepEqual([f.kinds(), f.receipts(), f.offers.length], [['final'], ['accepted'], 1]);
});

for (const refresh of [true, false]) {
  test(`trip race: late 410 prunes only the original registration (refresh: ${refresh})`, async t => {
    const f = await race(t), reply = pause();
    f.replies.push({reply, status: 410});
    await reply.during(f.check(6), refresh ? f.register : () => {});
    assert.deepEqual(f.receipts(), ['expired']);
    assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM subscriptions').get().n, Number(refresh));
  });
}

for (const [old, current] of [[12, 18], [18, 18.2], [18, 18]]) {
  test(`trip race: late wind ${old} cannot undo ${current} or repeat its retraction`, async t => {
    const f = await race(t), feed = pause();
    await f.check(6);
    assert.equal(alertDecision(f.saved(), f.assessment(current)), 'retraction');
    if (old === 18) assert.equal(alertDecision(f.assessment(old), f.assessment(current)), null);
    let newest;
    await feed.during(f.check(old, 1, {feed}), async () => { await f.check(current, 2); newest = f.saved(); });
    assert.equal(newest.values.wind, current);
    assert.deepEqual(f.saved(), newest);
    await f.check(current, 3);
    assert.deepEqual(f.kinds(), ['initial', 'retraction']);
    assert.deepEqual(f.offers, [ENDPOINT, ENDPOINT]);
  });
}

for (const [old, current, kinds] of [[12, 18, ['initial', 'update', 'retraction']], [18, 18.2, ['initial', 'retraction']],
  [18, 23, ['initial', 'retraction', 'update']]]) {
  test(`trip race: open response for ${old} does not block or duplicate necessary news at ${current}`, async t => {
    const f = await race(t), reply = pause();
    await f.check(6);
    f.replies.push({reply});
    await reply.during(f.check(old, 1), async () => {
      const event = f.sql.prepare('SELECT id FROM alert_events ORDER BY rowid DESC LIMIT 1').get();
      await f.check(current, 2);
      await f.ack(event.id);
    });
    await f.check(current, 3);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE status='read'").get().n, 1);
    assert.deepEqual(f.kinds(), kinds);
    assert.equal(f.offers.length, kinds.length);
    assert.equal(alertDecision(f.saved(), f.assessment(current)), null);
  });
}

/** RFC 8291 (aes128gcm) decryption of one Web Push body with the subscription's private key and auth secret. */
async function decryptPush(body, client, auth) {
  const salt = body.slice(0, 16), idlen = body[20], server = body.slice(21, 21 + idlen), cipher = body.slice(21 + idlen);
  const serverKey = await crypto.subtle.importKey('raw', server, {name: 'ECDH', namedCurve: 'P-256'}, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({name: 'ECDH', public: serverKey}, client.privateKey, 256));
  const clientPublic = new Uint8Array(await crypto.subtle.exportKey('raw', client.publicKey));
  const hkdf = async (saltBytes, ikm, info, bits) => new Uint8Array(await crypto.subtle.deriveBits({name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info},
    await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), bits));
  const text = s => new TextEncoder().encode(s);
  const ikm = await hkdf(auth, shared, new Uint8Array([...text('WebPush: info\0'), ...clientPublic, ...server]), 256);
  const cek = await hkdf(salt, ikm, text('Content-Encoding: aes128gcm\0'), 128), nonce = await hkdf(salt, ikm, text('Content-Encoding: nonce\0'), 96);
  const plain = new Uint8Array(await crypto.subtle.decrypt({name: 'AES-GCM', iv: nonce},
    await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), cipher));
  let end = plain.length - 1; while (end > 0 && plain[end] === 0) end--;
  assert.equal(plain[end], 2, 'last-record padding delimiter');
  return JSON.parse(new TextDecoder().decode(plain.slice(0, end)));
}

/** The VAPID `Authorization: vapid t=<jwt>, k=<key>` header: ES256 over the push service origin, signed by the Worker's pair. */
async function checkVapid(header, publicKey) {
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header) ?? [];
  assert.ok(jwt, header);
  assert.equal(k, publicKey);
  const [h, c, s] = jwt.split('.'), claims = JSON.parse(Buffer.from(c, 'base64url'));
  assert.equal(claims.aud, new URL(ENDPOINT).origin);
  assert.equal(claims.sub, ORIGIN);
  assert.ok(claims.exp > Date.now() / 1000);
  const key = await crypto.subtle.importKey('raw', unb64(publicKey), {name: 'ECDSA', namedCurve: 'P-256'}, false, ['verify']);
  assert.ok(await crypto.subtle.verify({name: 'ECDSA', hash: 'SHA-256'}, key, unb64(s), new TextEncoder().encode(h + '.' + c)), 'VAPID signature');
}

/** Run the deployed service worker's `push` handler on a payload, returning the notifications it shows. */
async function serviceWorkerShows(payload) {
  const handlers = {}, shown = [];
  const self = {addEventListener: (type, fn) => { handlers[type] = fn; }, location: {origin: ORIGIN},
    registration: {showNotification: async (title, options) => { shown.push({title, options}); }}, skipWaiting() {}};
  const context = vm.createContext({self, clients: {}, caches: {}, fetch: () => { throw Error('no network'); }, URL, Response, Request, Headers,
    console, setTimeout, clearTimeout, Promise, location: self.location});
  vm.runInContext(readFileSync(new URL('../dist/sw.js', import.meta.url), 'utf8'), context);
  let waited;
  handlers.push({data: {json: () => payload}, waitUntil: p => { waited = p; }});
  await waited;
  return shown;
}

test('a saved-trip alert is produced, pushed, shown and listed in the app, end to end with fake providers', async () => {
  const {sql, adapter} = database(), original = globalThis.fetch;
  const vapidPair = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, true, ['sign', 'verify']);
  const VAPID_PUBLIC_KEY = b64(new Uint8Array(await crypto.subtle.exportKey('raw', vapidPair.publicKey)));
  const env = {DB: adapter, FEEDS: feedBucket(), VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY: (await crypto.subtle.exportKey('jwk', vapidPair.privateKey)).d};
  // The phone: a push subscription key pair and auth secret, as a browser's PushManager would make.
  const device = await crypto.subtle.generateKey({name: 'ECDH', namedCurve: 'P-256'}, true, ['deriveBits']);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  // The scheduler: GitHub Actions' OIDC issuer, faked with a local signing key.
  const signer = await crypto.subtle.generateKey({name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'}, true, ['sign', 'verify']);
  const jwk = {...await crypto.subtle.exportKey('jwk', signer.publicKey), kid: 'e2e', alg: 'RS256', use: 'sig'};
  const s = DEPLOYMENT.scheduler;
  const jobToken = async jti => {
    const now = Math.floor(Date.now() / 1000), enc = x => Buffer.from(JSON.stringify(x)).toString('base64url');
    const body = enc({alg: 'RS256', typ: 'JWT', kid: 'e2e'}) + '.' + enc({iss: OIDC, aud: ORIGIN + '/api/jobs/check', sub: `repo:${s.repository}:ref:${s.ref}`,
      repository: s.repository, repository_id: s.repository_id, repository_owner_id: s.owner_id, ref: s.ref,
      workflow_ref: `${s.repository}/${s.workflow}@${s.ref}`, event_name: 'schedule', iat: now, nbf: now, exp: now + 300, jti});
    return body + '.' + b64(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signer.privateKey, new TextEncoder().encode(body))));
  };
  // The trip day: two days ahead in Pacific time, so no check here is the day-before final.
  const date = new Intl.DateTimeFormat('en-CA', {timeZone: REGION.timezone}).format(new Date(Date.now() + 2 * 86400000));
  let wind = 4;
  const pushes = [], unexpected = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u === OIDC + '/.well-known/jwks') return Response.json({keys: [jwk]});
    if (u === REGION.intelligence_feed) return Response.json(intelligence(date, wind, Date.now()));
    if (u === REGION.daily_feed) return Response.json({});
    // The small files a check looks for first (server/trip-feed.ts): not published here.
    if ([REGION.intelligence_feed, REGION.daily_feed].some(whole => u === whole.replace('.json', '-trips.json'))) return new Response(null, {status: 404});
    if (u.startsWith('https://api.weather.gov/alerts/active?zone=')) return Response.json({features: []});
    if (u === ENDPOINT) { pushes.push({headers: new Headers(init.headers), body: new Uint8Array(await new Response(init.body).arrayBuffer())}); return new Response(null, {status: 201}); }
    if (u === 'https://www.weather.gov/source/pqr/barcams/AllBars.xml') return new Response('no', {status: 503}); // the Coast Guard's file is not there: the trip is checked all the same
    unexpected.push(u);
    return new Response('{}', {status: 404});
  };
  const call = (path, {owner, method = 'GET', body, token} = {}) => {
    const headers = {'Content-Type': 'application/json'};
    if (owner) headers['x-test-owner'] = owner;
    if (method !== 'GET') headers.Origin = ORIGIN;
    if (token) headers.Authorization = 'Bearer ' + token;
    return worker.fetch(new Request(ORIGIN + '/api/' + path, {method, headers, body: body === undefined ? undefined : JSON.stringify(body)}), env);
  };
  try {
    resetJwksCacheForTests();
    // 1. Subscribe the device, 2. save the trip (wind limit 8 kn, gusts 12 kn, seas 3 ft).
    const subscribed = await call('subscription', {owner: 'alice', method: 'POST', body: {endpoint: ENDPOINT, expirationTime: null,
      keys: {p256dh: b64(new Uint8Array(await crypto.subtle.exportKey('raw', device.publicKey))), auth: b64(auth)}}});
    assert.ok(subscribed.ok, `subscribe: ${subscribed.status} ${await subscribed.clone().text()}`);
    // Someone else's phone: alice's alerts must never reach it (a request there would be listed in `unexpected`).
    const other = await crypto.subtle.generateKey({name: 'ECDH', namedCurve: 'P-256'}, true, ['deriveBits']);
    assert.ok((await call('subscription', {owner: 'bob', method: 'POST', body: {endpoint: 'https://fcm.googleapis.com/fcm/send/bob-device', expirationTime: null,
      keys: {p256dh: b64(new Uint8Array(await crypto.subtle.exportKey('raw', other.publicKey))), auth: b64(crypto.getRandomValues(new Uint8Array(16)))}}})).ok);
    const saved = await call('trips', {owner: 'alice', method: 'POST', body: {region: 'morro-bay', point: 'north', species: 'reef', date,
      start_hour: 7, end_hour: 13, wind_limit: 8, gust_limit: 12, sea_limit: 3}});
    assert.equal(saved.status, 201, await saved.clone().text());
    const {id: tripId} = await saved.json();

    // 3. The scheduler without a valid token is refused; with one, the check runs.
    assert.equal((await call('jobs/check', {method: 'POST', body: {}})).status, 401);
    const check = async jti => { const r = await call('jobs/check', {method: 'POST', body: {}, token: await jobToken(jti)}); assert.equal(r.status, 200, await r.clone().text()); return r.json(); };

    // 4-5. First assessment: calm (4 kn), within limits. Produced and delivered.
    const first = await check('e2e-run-1');
    assert.deepEqual(first, {checked: 1, changes: 1, delivered: 1, held: 0, in_app: 0, next_cursor: null});
    assert.equal(pushes.length, 1);
    const push1 = pushes[0];
    assert.equal(push1.headers.get('Content-Encoding'), 'aes128gcm');
    assert.equal(push1.headers.get('TTL'), '3600');
    await checkVapid(push1.headers.get('Authorization'), VAPID_PUBLIC_KEY);
    const payload1 = await decryptPush(push1.body, device, auth);
    assert.equal(payload1.title, 'SkipperCast trip update');
    // The message is the assessment (the empty daily feed has no trip-date rules, so the trip reads unverified).
    assert.match(payload1.body, new RegExp(`^Saved-trip assessment · ${date} · Point Estero`), payload1.body);
    assert.match(payload1.body, /Wind 4\.0 kt; gust 6\.0 kt; seas 2\.0 ft/, payload1.body);
    const event1 = sql.prepare('SELECT * FROM alert_events WHERE trip_id=?').get(tripId);
    assert.equal(payload1.eventId, event1.id);
    assert.equal(payload1.body, event1.message);
    assert.equal(event1.status, 'delivered');
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM delivery_receipts WHERE status='accepted'").get().n, 1);
    // The phone's service worker shows it.
    const shown = await serviceWorkerShows(payload1);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].title, 'SkipperCast trip update');
    assert.equal(shown[0].options.body, event1.message);
    assert.equal(shown[0].options.tag, event1.id);

    // The same feed again: nothing new is produced or sent.
    const repeat = await check('e2e-run-2');
    assert.equal(repeat.changes, 0);
    assert.equal(pushes.length, 1);

    // The forecast changes: 20 kn wind, over the 8 kn limit. A change alert is produced and delivered.
    wind = 20;
    const changed = await check('e2e-run-3');
    assert.equal(changed.changes, 1);
    assert.equal(changed.delivered, 1);
    assert.equal(pushes.length, 2);
    const payload2 = await decryptPush(pushes[1].body, device, auth);
    const event2 = sql.prepare('SELECT * FROM alert_events WHERE id=?').get(payload2.eventId);
    assert.ok(event2 && event2.id !== event1.id);
    assert.equal(payload2.body, event2.message);
    assert.match(event2.message, /Wind 20\.0 kt; gust 22\.0 kt/, event2.message);
    assert.doesNotMatch(event2.message, /within limits/i, 'a change over the limit never reads as within limits');

    // The same run's token pages through again (scripts/check_saved_trips.py reuses one token for 25 pages or five minutes):
    // the event ids are stable, so nothing is produced or sent twice.
    const again = await check('e2e-run-3');
    assert.equal(again.changes, 0);
    assert.equal(pushes.length, 2);

    // 6. In the app: both alerts are listed for alice only, and one can be marked read.
    const listed = await (await call('trips', {owner: 'alice'})).json();
    assert.deepEqual(new Set(listed.events.map(e => e.id)), new Set([event1.id, event2.id]));
    assert.equal((await (await call('trips', {owner: 'bob'})).json()).events.length, 0);
    const ack = await call('events/ack', {owner: 'alice', method: 'POST', body: {id: event2.id}});
    assert.ok(ack.ok, await ack.clone().text());
    assert.equal(sql.prepare('SELECT status FROM alert_events WHERE id=?').get(event2.id).status, 'read');
    assert.deepEqual(unexpected, [], 'no other network call');
  } finally {
    globalThis.fetch = original;
    resetJwksCacheForTests();
    sql.close();
  }
});

// The evening message is tried again later. By then its "within" may no longer be true: it goes out with what is known now, or not at all.
const WITHIN = /^within limits/m;
for (const [answer, was] of [[503, 'pending'], [400, 'held']]) test(`trip race: an evening all-clear that did not get out (${answer}) goes out with the new wind`, async t => {
  const f = await race(t); f.replies.push({status: answer}); await f.check(6, f.evening);
  assert.deepEqual([last(f).kind, last(f).status], ['final', was]); assert.match(last(f).message, WITHIN);
  await f.check(23, f.evening + 15);
  assert.deepEqual([f.offers.length, last(f).kind, last(f).status, f.saved().values.wind], [2, 'final', 'delivered', 23]); assert.doesNotMatch(last(f).message, WITHIN);
  await f.check(23, f.evening + 30); assert.deepEqual([f.offers.length, f.kinds()], [2, ['final']], 'once');
});
test('trip race: a check that knows of the wind while an all-clear is being pushed sends none of the old words, and the next one tells every phone', async t => {
  const f = await race(t), reply = pause();
  f.sql.exec("INSERT INTO subscriptions(id,owner,endpoint,p256dh,auth,created_at) SELECT 'zz-second',owner,endpoint||'-2',p256dh,auth,created_at FROM subscriptions");
  f.replies.push({reply});
  await reply.during(f.check(6, f.evening), async () => { await f.check(23, f.evening + 15); assert.equal(f.offers.length, 1, 'only the push that was out already'); });
  const before = f.offers.length;
  await f.check(23, f.evening + 30); assert.deepEqual([f.offers.length, last(f).kind, last(f).status], [before + 2, 'retraction', 'delivered']); assert.doesNotMatch(last(f).message, WITHIN);
  await f.check(23, f.evening + 45); assert.equal(f.offers.length, before + 2, 'once');
});
test('trip race: the wind goes over the limit and back between the tries of an evening message: each try has the words of its moment', async t => {
  const f = await race(t); f.replies.push({status: 503}, {status: 503}, {status: 503}, {status: 503});
  for (const [step, wind] of [[0, 6], [15, 23], [30, 6], [45, 23]]) { await f.check(wind, f.evening + step); assert.equal(WITHIN.test(last(f).message), wind === 6, `after ${step} minutes`); }
  await f.check(6, f.evening + 60); assert.deepEqual([f.offers.length, f.kinds(), last(f).status, f.saved().values.wind], [5, ['final'], 'delivered', 6]); assert.match(last(f).message, WITHIN);
  await f.check(6, f.evening + 75); assert.equal(f.offers.length, 5, 'once');
});
for (const [now, wind] of [['still true', 6], ['no longer true', 23]]) test(`trip race: after midnight an evening all-clear is not sent, only the report with the words of now (${now})`, async t => {
  const f = await race(t), day = f.evening + 360, event = kind => f.sql.prepare('SELECT status,message FROM alert_events WHERE kind=?').get(kind);
  f.replies.push({status: 503}); await f.check(6, f.evening); await f.check(wind, day);
  assert.deepEqual([f.offers.length, event('final').status, event('missed-final').status], [2, 'held', 'delivered']);
  assert.equal(WITHIN.test(event('missed-final').message), wind === 6); assert.equal(f.saved().values.wind, wind);
  await f.check(wind, day + 15); assert.equal(f.offers.length, 2, 'once');
});

// A check can hang on its forecast while a later one runs from start to end. It knows less, so it leaves the later one's words alone, and sends none of its own.
for (const [kind, start] of [['final', 0], ['missed-final', 360]]) for (const [older, newer] of [[6, 23], [23, 6]]) for (const first of [false, true]) {
  test(`trip race: a check from before (wind ${older}) does not replace the ${kind} of a later one (wind ${newer})${first ? ', which it had made itself' : ''}`, async t => {
    const f = await race(t), feed = pause(), at = f.evening + start, words = () => [last(f).kind, last(f).status, last(f).message, f.saved().values.wind];
    if (first) { f.replies.push({status: 503}); await f.check(older, at); }
    const before = f.offers.length; let later;
    f.replies.push({status: 503});
    await feed.during(f.check(older, at + 5, {feed}), async () => { await f.check(newer, at + 15); later = words(); });
    assert.deepEqual(later.toSpliced(2, 1), [kind, 'pending', newer]); assert.equal(WITHIN.test(later[2]), newer === 6);
    assert.deepEqual([words(), f.offers.length], [later, before + 1]);
    await f.check(newer, at + 30); assert.deepEqual([last(f).kind, last(f).status, f.saved().values.wind, f.offers.length], [kind, 'delivered', newer, before + 2]);
    await f.check(newer, at + 45); assert.equal(f.offers.length, before + 2, 'once');
  });
}
