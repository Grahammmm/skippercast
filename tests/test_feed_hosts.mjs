// The two computers that build the forecast feeds (server/feed-lease.ts, feed-host-auth.ts, routes/feed-hosts.ts): signed calls, the lease, the
// handover on a set clock, and what may go live. Two made-up hosts, a made-up store with the same conditional writes, throwaway keys.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {advisorDatabase} from './_advisor_d1.mjs';
import {feedStore, goLive, live, pointerKey, upload} from './fixtures/feed-store.mjs';
import {withSessions} from './fixtures/test-sessions.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../server/index.ts');
const {commit, decide, feedHostTimer, missedBuilds, moveLease, olderRun, readLease, report, setStoreLimit} = await import('../server/feed-lease.ts');
const {feedPlugs} = await import('../server/feed-plugs.ts');
const {assessTrip} = await import('../server/alert-policy.ts');

const MINUTE = 60000, HOUR = 60 * MINUTE, KEYS = {FEED_HOST_KEY_ALPHA: 'made-up-for-tests-made-up-for-tests-0001', FEED_HOST_KEY_BRAVO: 'made-up-for-tests-made-up-for-tests-0002'};
const T0 = Date.parse('2027-01-12T10:00:00Z'), RUN = T0 / 1000 - 6 * 3600;
const quiet = {log: console.log, warn: console.warn, error: console.error}, lines = [];
test.before(() => { console.log = console.warn = console.error = (...a) => lines.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')); });
test.after(() => { Object.assign(console, quiet); setStoreLimit(); });

const {sql, db} = advisorDatabase();
/** An empty database and a store with one live release of each feed, as GitHub's build left it. */
function fresh(run = RUN) {
  sql.exec('DELETE FROM feed_lease; DELETE FROM feed_hosts; DELETE FROM feed_host_calls');
  lines.length = 0;
  const FEEDS = feedStore(), o = FEEDS.objects;
  const first = {conditions: goLive(o, 'conditions', release(o, 'conditions', 'first', run)), forecasts: goLive(o, 'forecasts', release(o, 'forecasts', 'first', run))};
  return {env: {DB: db, FEEDS, ...KEYS}, objects: o, first};
}
const MODELS = ['gfs_global', 'ecmwf_ifs025'];
const release = (objects, prefix, text, run = RUN) => upload(objects, prefix, {[prefix === 'conditions' ? 'latest.json' : 'index.json']: JSON.stringify({text})}, Object.fromEntries(MODELS.map(m => [m, run])));
const generation = (objects, prefix = 'conditions') => live(objects, prefix).generation;

// ---- signed calls ----------------------------------------------------------------------------------------------------------------------------

let numbers = 0;
function signed(path, body, {host = 'alpha', key = KEYS.FEED_HOST_KEY_ALPHA, at = T0, number = (++numbers).toString(16).padStart(32, '0'), method = 'POST', send = {}} = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body), time = String(Math.floor(at / 1000));
  const signature = createHmac('sha256', key).update([method, path, time, number, createHash('sha256').update(text).digest('hex')].join('\n')).digest('hex');
  const sent = send.body ?? text;
  return new Request('https://skippercast.com' + (send.path ?? path), {method: 'POST', body: sent, headers: {'Content-Length': String(Buffer.byteLength(sent)), 'X-Feed-Host': send.host ?? host, 'X-Feed-Time': send.time ?? time,
    'X-Feed-Number': send.number ?? number, 'X-Feed-Signature': send.signature ?? signature}});
}
/** Run `work` with the Worker's clock at `at`. */
async function clockAt(at, work) { const real = Date.now; Date.now = () => at; try { return await work(); } finally { Date.now = real; } }
const post = (env, request, at = T0) => clockAt(at, () => worker.fetch(request, env));
const REPORT = '/api/feed-hosts/report', COMMIT = '/api/feed-hosts/commit';

test('a good call is answered once; the same call again, an old one, a changed one and an unknown host are refused', async () => {
  const {env} = fresh(), body = {state: 'waiting'};
  const call = signed(REPORT, body), again = call.clone(), answer = await post(env, call);
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), {holder: true, lease: 1});
  assert.equal((await post(env, again)).status, 401, 'the same number a second time');
  assert.equal((await post(env, signed(REPORT, body), T0 + 120000)).status, 200, 'two minutes');
  for (const [what, request, at = T0] of [
    ['too old', signed(REPORT, body), T0 + 121000], ['from the future', signed(REPORT, body, {at: T0 + 121000})],
    ['another body', signed(REPORT, body, {send: {body: '{"state":"building"}'}})], ['another path', signed(REPORT, body, {send: {path: COMMIT}})],
    ['with a query', signed(REPORT, body, {send: {path: REPORT + '?x=1'}})], ['signed for another method', signed(REPORT, body, {method: 'GET'})],
    ['another time', signed(REPORT, body, {send: {time: String(T0 / 1000 + 1)}})], ['another number', signed(REPORT, body, {send: {number: 'f'.repeat(32)}})],
    ['the key of another host', signed(REPORT, body, {send: {host: 'bravo'}})], ['an unknown host', signed(REPORT, body, {host: 'charlie'})],
    ['no signature', signed(REPORT, body, {send: {signature: ''}})], ['a long body', signed(REPORT, 'x'.repeat(3000))],
  ]) assert.equal((await post(env, request, at)).status, 401, what);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM feed_host_calls").get().n, 2, 'only a good call is remembered');
});

test('without a key the whole path is off, and a short key is none', async () => {
  const {env} = fresh(), {FEED_HOST_KEY_ALPHA: _a, FEED_HOST_KEY_BRAVO: _b, ...none} = env;
  for (const off of [none, {...none, FEED_HOST_KEY_ALPHA: 'short'}]) {
    assert.equal((await post(off, signed(REPORT, {}, {key: 'short'}))).status, 404);
    assert.equal(await feedHostTimer(off, 0, T0), 'off');
  }
  assert.equal(await readLease(env), null);
});

test('both sides sign the same text', async () => {
  const c = read('./fixtures/feed-host-call.json'), at = Number(c.time) * 1000;
  const {env} = fresh();
  const request = new Request('https://skippercast.com' + c.path, {method: c.method, body: c.body, headers: {'Content-Length': String(c.body.length), 'X-Feed-Host': c.host, 'X-Feed-Time': c.time, 'X-Feed-Number': c.number, 'X-Feed-Signature': c.signature}});
  assert.equal((await post({...env, FEED_HOST_KEY_ALPHA: c.key}, request, at)).status, 200);
});

// ---- what may go live --------------------------------------------------------------------------------------------------------------------------

test('a release goes live only from the holder, with its number, whole, and on what it was built on', async () => {
  const {env, objects, first} = fresh();
  assert.deepEqual(await report(env, 'alpha', 'waiting', T0), {holder: true, lease: 1});
  assert.deepEqual(await report(env, 'bravo', 'waiting', T0), {holder: false, lease: null});
  const next = release(objects, 'conditions', 'second'), good = {prefix: 'conditions', generation: next, base: first.conditions, lease: 1};
  const refused = async (why, host, change) => { assert.equal((await commit(env, host, {...good, ...change}, T0)).why, why, JSON.stringify(change)); assert.equal(generation(objects), first.conditions); };
  await refused('lease', 'bravo', {});
  await refused('lease', 'alpha', {lease: 2});
  await refused('lease', 'alpha', {lease: 0});
  await refused('moved', 'alpha', {base: 'a'.repeat(64)});
  await refused('moved', 'alpha', {base: ''});
  await refused('list', 'alpha', {generation: 'b'.repeat(64)});
  await refused('list', 'alpha', {generation: upload(objects, 'conditions', {'latest.json': '{}'})});         // names no model runs
  await refused('list', 'alpha', {generation: upload(objects, 'conditions', {'other.json': '{}'}, {})});     // no feed in it
  const cut = release(objects, 'conditions', 'cut short'), key = `conditions/.r2-releases/${cut}.json`;
  objects.set(key, objects.get(key).subarray(0, 60));
  await refused('list', 'alpha', {generation: cut});
  assert.equal((await readLease(env)).published_at, null);
  assert.deepEqual(await commit(env, 'alpha', good, T0 + MINUTE), {ok: true});
  assert.deepEqual(live(objects, 'conditions'), {schema_version: 1, generation: next, lease: 1});
  assert.equal((await readLease(env)).published_at, T0 + MINUTE);
  // The answer was lost, and it asks again.
  assert.deepEqual(await commit(env, 'alpha', good, T0 + 2 * MINUTE), {ok: true});
});

test('through the signed route: 200, 409 with the reason, 400 for nonsense', async () => {
  const {env, objects, first} = fresh();
  await post(env, signed(REPORT, {state: 'waiting'}));
  const next = release(objects, 'forecasts', 'second'), good = {prefix: 'forecasts', generation: next, base: first.forecasts, lease: 1};
  const lost = await post(env, signed(COMMIT, {...good, lease: 9}));
  assert.deepEqual([lost.status, (await lost.json()).why], [409, 'lease']);
  for (const bad of [{prefix: 'data'}, {prefix: 'tiles'}, {generation: '../x'}, {base: 'x'}, {lease: '1'}, {lease: null}]) assert.equal((await post(env, signed(COMMIT, {...good, ...bad}))).status, 400, JSON.stringify(bad));
  assert.equal((await post(env, signed(COMMIT, good))).status, 200);
  assert.equal(generation(objects, 'forecasts'), next);
});

test('an older model run never replaces a newer one, nor does a release that lost a model', async () => {
  const {env, objects, first} = fresh();
  await report(env, 'alpha', 'waiting', T0);
  const ask = (text, runs) => commit(env, 'alpha', {prefix: 'forecasts', generation: upload(objects, 'forecasts', {'index.json': JSON.stringify({text})}, runs), base: generation(objects, 'forecasts'), lease: 1}, T0);
  for (const runs of [{gfs_global: RUN - 21600, ecmwf_ifs025: RUN}, {gfs_global: RUN + 21600, ecmwf_ifs025: RUN - 1}, {gfs_global: RUN}, {}]) {
    const out = await ask('older', runs);
    assert.equal(out.why, 'older', JSON.stringify(runs));
    assert.match(lines.at(-1), /feed_release_refused.*older.*(gfs_global|ecmwf_ifs025): /);
    assert.equal(generation(objects, 'forecasts'), first.forecasts);
  }
  assert.deepEqual(await ask('the same runs', {gfs_global: RUN, ecmwf_ifs025: RUN}), {ok: true});
  assert.deepEqual(await ask('newer, and one more', {gfs_global: RUN + 21600, ecmwf_ifs025: RUN, ncep_gfswave016: RUN}), {ok: true});
  // A live run from the future is a mistake; it must not keep every good one out.
  assert.equal(olderRun({a: T0 / 1000 + 7200}, {a: RUN}, T0), null);
  assert.match(olderRun({a: T0 / 1000 + 3000}, {a: RUN}, T0), /^a: /);
});

test('a store that is late or silent leaves the live release alone, and the next try finds out what happened', async () => {
  setStoreLimit(15);
  try {
    for (const [action, key] of [['get', pointerKey('conditions')], ['get', '.r2-releases/'], ['get', '.r2-objects/'], ['put', pointerKey('conditions')]]) {
      const {env, objects, first} = fresh();
      await report(env, 'alpha', 'waiting', T0);
      const next = release(objects, 'conditions', 'second'), ask = {prefix: 'conditions', generation: next, base: first.conditions, lease: 1};
      const stuck = {...env, FEEDS: env.FEEDS.as((what, name) => what === action && name.includes(key) ? new Promise(() => {}) : Promise.resolve())};
      await assert.rejects(commit(stuck, 'alpha', ask, T0), /in time/, action + key);
      assert.equal(generation(objects), first.conditions);
      assert.equal((await readLease(env)).published_at, null);
      assert.deepEqual(await commit(env, 'alpha', ask, T0), {ok: true});
    }
    // The write lands, but nobody hears of it.
    const {env, objects, first} = fresh();
    await report(env, 'alpha', 'waiting', T0);
    const ask = {prefix: 'conditions', generation: release(objects, 'conditions', 'second'), base: first.conditions, lease: 1};
    let puts = 0;
    const deaf = {...env, FEEDS: env.FEEDS.as(what => { if (what === 'put') puts++; return what === 'get' && puts ? new Promise(() => {}) : Promise.resolve(); })};
    await assert.rejects(commit(deaf, 'alpha', ask, T0), /in time/);
    assert.equal(generation(objects), ask.generation);
    assert.deepEqual(await commit(env, 'alpha', ask, T0), {ok: true});
    // Through the route it is a 503, never a yes.
    const dead = {...env, FEEDS: env.FEEDS.as(() => new Promise(() => {}))};
    assert.equal((await post(dead, signed(COMMIT, {...ask, base: ask.generation}))).status, 503);
  } finally { setStoreLimit(); }
});

test('while the store is down nobody gets the lease, and it is finished as soon as it answers', async () => {
  const {env, objects} = fresh();
  await report(env, 'alpha', 'waiting', T0);
  await report(env, 'bravo', 'waiting', T0 + 44 * MINUTE);
  const down = {...env, FEEDS: env.FEEDS.as(async () => { throw Error('down'); })};
  assert.equal(await feedHostTimer(down, T0, T0 + 45 * MINUTE), 'handover: silent');
  assert.deepEqual(await report(down, 'bravo', 'waiting', T0 + 46 * MINUTE), {holder: false, lease: null});
  assert.equal(live(objects, 'conditions').lease, 1);
  assert.equal((await commit(env, 'bravo', {prefix: 'conditions', generation: release(objects, 'conditions', 'x'), base: generation(objects), lease: 2}, T0 + 46 * MINUTE)).why, 'lease', 'not before the lease is ready');
  assert.equal(await feedHostTimer(down, T0, T0 + 60 * MINUTE), 'not ready');
  assert.equal(await feedHostTimer(env, T0, T0 + 60 * MINUTE), 'none');
  assert.deepEqual([live(objects, 'conditions').lease, live(objects, 'forecasts').lease], [2, 2]);
  assert.deepEqual(await report(env, 'bravo', 'waiting', T0 + 61 * MINUTE), {holder: true, lease: 2});
});

test('a database put back to an earlier day does not lock everybody out', async () => {
  const {env, objects} = fresh();
  await report(env, 'alpha', 'waiting', T0);
  for (const prefix of ['conditions', 'forecasts']) objects.set(pointerKey(prefix), Buffer.from(JSON.stringify({schema_version: 1, generation: generation(objects, prefix), lease: 8})));
  await report(env, 'bravo', 'waiting', T0);
  assert.equal(await moveLease(env, 'bravo', 1, T0), 'moved');
  assert.deepEqual(await report(env, 'bravo', 'waiting', T0 + MINUTE), {holder: true, lease: 9});
});

// ---- every order of two hosts ------------------------------------------------------------------------------------------------------------------

/**
 * Walk every order in which the steps of some actors can follow each other. A step is everything up to the actor's next call that matters: a write
 * to the store, a pointer read, a write to feed_lease; with `all` every call to the store. `make` starts the actors anew; `check` runs after every step. Returns how many orders there were.
 */
async function walk(make) {
  let orders = 0, path = [];
  for (;;) {
    const world = make(), actors = world.actors.map(run => {
      const actor = {done: false}, gate = () => new Promise(go => { actor.go = go; actor.arrived(); });
      const seen = () => new Promise(resolve => { actor.arrived = resolve; });
      actor.step = async () => { const next = seen(); actor.go(); await next; };
      actor.ready = seen();
      const DB = {prepare(query) { const s = db.prepare(query), wait = /^\s*(UPDATE|INSERT INTO) feed_lease/.test(query); let args = [];
        return {bind(...a) { args = a; s.bind(...a); return this; }, first: () => s.first(), all: () => s.all(), run: async () => { if (wait) await gate(); s.bind(...args); return s.run(); }}; }};
      const FEEDS = world.env.FEEDS.as(async (what, key) => { if (what === 'put' || world.all || key.endsWith('.r2-current.json') && !actor.wrote) await gate(); actor.wrote = what === 'put'; });
      actor.end = run({...world.env, DB, FEEDS}).then(() => { actor.done = true; actor.arrived(); }, error => { actor.done = true; actor.error = error; actor.arrived(); });
      return actor;
    });
    await Promise.all(actors.map(a => a.ready));
    for (let at = 0; ; at++) {
      for (const a of actors) if (a.error) throw a.error;
      world.check();
      const open = actors.filter(a => !a.done);
      if (!open.length) break;
      path[at] ??= {choice: 0, of: open.length};
      await open[path[at].choice].step();
    }
    world.end();
    orders++;
    while (path.length && path.at(-1).choice + 1 === path.at(-1).of) path.pop();
    if (!path.length) return orders;
    path.at(-1).choice++;
  }
}

/** Alpha holds the lease and is in the middle of publishing; the lease moves to bravo, which publishes. What must hold at every moment. */
function twoHosts(prefix, slow, {killAt = Infinity, all = false} = {}) {
  const {env, objects, first} = fresh(), now = T0 + 45 * MINUTE;
  sql.exec(`INSERT INTO feed_lease VALUES(1,'alpha',1,${T0},${T0},NULL,1); INSERT INTO feed_hosts VALUES('alpha',${T0},'building',NULL),('bravo',${now},'waiting',NULL)`);
  for (const p of ['conditions', 'forecasts']) objects.set(pointerKey(p), Buffer.from(JSON.stringify({schema_version: 1, generation: first[p], lease: 1})));
  const own = {alpha: new Set(), bravo: new Set()}, make = (host, text, run) => { const g = release(objects, prefix, host + text, run); own[host].add(g); return g; };
  let told = null, done = null, last = first[prefix];
  const timer = async e => {
    let left = killAt;  // the Worker is stopped at this call of the handover
    const dying = {...e, DB: {prepare: q => { const s = e.DB.prepare(q); return {bind(...a) { s.bind(...a); return this; }, first: () => s.first(), all: () => s.all(), run: async () => { if (/feed_lease/.test(q) && --left < 0) throw Error('stopped'); return s.run(); }}; }},
      FEEDS: {...e.FEEDS, put: async (...a) => { if (--left < 0) throw Error('stopped'); return e.FEEDS.put(...a); }}};
    // By an admin: the timer itself stands back when alpha is heard of in between, and tries a quarter hour later.
    const move = async by => { while (await moveLease(by, 'bravo', 1, now) === 'changed' && (await readLease(e)).number === 1); };
    if (killAt !== Infinity) await move(dying).catch(error => { if (error.message !== 'stopped') throw error; });
    if ((await readLease(e)).number === 1) await move(e);
    for (let tries = 0; tries < 3 && !told; tries++) { const a = await report(e, 'bravo', 'waiting', now + MINUTE); if (a.holder) told = {lease: a.lease, live: generation(objects, prefix)}; }
    assert.ok(told, 'bravo is told');
    const ask = {prefix, generation: make('bravo', '', RUN + 1), base: generation(objects, prefix), lease: told.lease};
    assert.deepEqual(await commit(e, 'bravo', ask, now + 16 * MINUTE), {ok: true}, 'bravo publishes, whatever alpha does');
    done = ask.generation;
  };
  const alpha = async e => {
    for (const [i, what] of slow.entries()) {
      if (what === 'report') await report(e, 'alpha', 'building', now + 2 * MINUTE);
      else await commit(e, 'alpha', {prefix, generation: make('alpha', i, RUN + (what === 'newer' ? 9 : 0)), base: generation(objects, prefix), lease: 1}, now + 2 * MINUTE)
        .catch(error => assert.match(error.message, /not read back/));  // live, and the handover rewrote the pointer right after: alpha gets no yes
    }
  };
  return {env, all, actors: [alpha, timer], check() {
    const g = generation(objects, prefix);
    if (g !== last) { assert.ok(!told || own.bravo.has(g), 'after bravo was told it holds the lease, nothing of alpha goes live'); last = g; }
    if (done) assert.equal(g, done, 'the release of bravo stays');
  }, end() { assert.equal(generation(objects, prefix), done); assert.equal(live(objects, prefix).lease, 2); }};
}

test('every order of two hosts, one of them slow, stopped at each point and back later', async () => {
  const from = Date.now(), counts = {};
  counts['a slow publication'] = await walk(() => twoHosts('conditions', ['commit'], {all: true}));
  counts['the same for the tiles'] = await walk(() => twoHosts('forecasts', ['commit']));
  counts['it reports, then publishes'] = await walk(() => twoHosts('conditions', ['report', 'commit']));
  counts['it publishes twice'] = await walk(() => twoHosts('conditions', ['commit', 'commit']));
  counts['it publishes, then reports'] = await walk(() => twoHosts('forecasts', ['commit', 'report']));
  counts['the Worker stops in the handover'] = 0;
  for (let killAt = 0; killAt < 4; killAt++) counts['the Worker stops in the handover'] += await walk(() => twoHosts('conditions', ['commit'], {killAt}));
  const all = Object.values(counts).reduce((a, b) => a + b);
  quiet.log(`# ${all} orders in ${((Date.now() - from) / 1000).toFixed(1)} s: ${JSON.stringify(counts)}`);
  assert.ok(all > 2000 && Object.values(counts).every(n => n > 50), JSON.stringify(counts));
});

// ---- the set clock -----------------------------------------------------------------------------------------------------------------------------

/** One made-up host with the rhythm of src/skippercast/feed_host.py: reports every five minutes, builds with a new lease and at :07 and :37.
 *  `layers`: the minutes its slow map layers take after the readings are out, with a new lease and then about hourly; they are published on their own. */
class Host {
  constructor(name, phase, build, layers) { Object.assign(this, {name, phase, build, layers, layered: -Infinity, readings: true, stopped: Infinity, lease: null, built: null, until: null, slot: false, broken: false}); }
  async minute(world, now) {
    if (now > this.stopped) return;
    if (this.until !== null && now >= this.until) {
      const next = release(world.objects, 'conditions', this.name + now, RUN), base = generation(world.objects);
      this.until = null;
      if (!this.broken && (await commit(world.env, this.name, {prefix: 'conditions', generation: next, base, lease: this.building}, now)).ok) world.published.push([this.name, now]);
      if (this.layers && this.readings && now - this.layered >= 55 * MINUTE) { this.readings = false; this.until = now + this.layers * MINUTE; }
      else { if (!this.readings) this.layered = now; this.readings = true; }
    }
    if ((now / MINUTE - this.phase) % 5 === 0) { const a = await report(world.env, this.name, this.until === null ? 'waiting' : 'building', now); this.lease = a.holder ? a.lease : null; }
    if ([7, 37].includes(now / MINUTE % 60)) this.slot = true;
    if (this.until === null && this.lease !== null && (this.lease !== this.built || this.slot)) { this.built = this.building = this.lease; this.slot = false; this.until = now + this.build * MINUTE; }
  }
}
/** Two hosts from `start` on. `late`: how many minutes late Cloudflare's timer runs. `change(world, minute)` may stop or break one. */
async function run(start, minutes, {phases = [0, 0], build = 15, layers = 0, late = 0, change = () => {}} = {}) {
  const {env, objects} = fresh(), world = {env, objects, published: [], hosts: [new Host('alpha', phases[0], build, layers), new Host('bravo', phases[1], build, layers)], moves: []};
  let lease = null;
  for (let m = 0; m <= minutes; m++) {
    const now = start + m * MINUTE;
    for (const host of world.hosts) await host.minute(world, now);
    if ((m - late) % 15 === 0) await feedHostTimer(env, world.published.at(-1)?.[1] ?? start, now);
    const at = await readLease(env);
    if (lease && at.number !== lease) world.moves.push([m, at.holder]);
    lease = at?.number ?? null;
    change(world, m);
    if (world.stop) break;
  }
  return world;
}

const worst = {};
/** Alpha stops in minute `stop` of the third hour, right after whatever it did in that minute: how long until bravo has published? */
async function outage(start, stop, options) {
  const from = 120 + stop, world = await run(start, from + 90, {...options, change(w, m) {
    if (m === from) w.hosts[0].stopped = start + m * MINUTE;
    w.stop = m > from && w.published.at(-1)?.[0] === 'bravo';
  }});
  const [name, at] = world.published.at(-1);
  assert.equal(name, 'bravo', `stop ${stop}: bravo publishes`);
  return (at - start) / MINUTE - from;
}

test('whatever minute the holder stops, the other one has published within the hour', async () => {
  for (const late of [0, 1]) {
    const table = [];
    for (let stop = 0; stop < 60; stop++) {
      let most = 0;
      for (let a = 0; a < 5; a++) for (let b = 0; b < 5; b++) most = Math.max(most, await outage(T0, stop, {phases: [a, b], late}));
      table.push(most);
    }
    worst[late] = table;
    quiet.log(`# minutes from the stop to the new publication, by the minute of the stop, timer ${late} min late: ${table.join(' ')}; worst ${Math.max(...table)}`);
    assert.ok(Math.max(...table) < 60, table.join(' '));
  }
});

test('the hours in which the clocks change are like any other', async () => {
  for (const start of ['2026-11-01T06:00:00Z', '2027-03-14T07:00:00Z']) {
    for (let stop = 0; stop < 60; stop++) assert.equal(await outage(Date.parse(start), stop, {phases: [stop % 5, stop % 5]}), await outage(T0, stop, {phases: [stop % 5, stop % 5]}), `${start} + ${stop}`);
  }
  assert.equal(missedBuilds(T0, T0 + 24 * HOUR), 48);
});

test('a holder that reports but publishes nothing loses the lease after two builds, and it does not swing back', async () => {
  const world = await run(T0, 12 * 60, {change(w, m) { if (m === 125) w.hosts[0].broken = true; }});
  assert.deepEqual(world.moves.map(([, to]) => to), ['bravo']);
  assert.equal(world.moves[0][0], 180, 'the builds of :07 and :37 are missing, and the last publication was an hour ago');
  // Alpha is well again, and bravo keeps the lease until it fails itself.
  const back = await run(T0, 12 * 60, {change(w, m) { if (m === 60) w.hosts[0].stopped = T0 + m * MINUTE; if (m === 200) w.hosts[0].stopped = Infinity; if (m === 500) w.hosts[1].stopped = T0 + m * MINUTE; }});
  assert.deepEqual(back.moves.map(([, to]) => to), ['bravo', 'alpha']);
  assert.ok(back.moves[1][0] > 500);
});

test('map layers that take 45 minutes don\'t cost a healthy holder its lease, whenever it took over', async () => {
  // Measured on a real run: the readings are out after 16 minutes, the layers of all regions take about 45 more.
  for (let stop = 0; stop < 60; stop += 3) {
    const world = await run(T0, 9 * 60, {build: 16, layers: 45, change(w, m) { if (m === 120 + stop) w.hosts[0].stopped = T0 + m * MINUTE; if (m === 180 + stop) w.hosts[0].stopped = Infinity; }});
    assert.deepEqual(world.moves.map(([, to]) => to), ['bravo'], `stop ${stop}: ${JSON.stringify(world.moves)}`);
  }
});

test('the holder keeps the lease when the other one is not there, and through a slow build', async () => {
  const alone = await run(T0, 6 * 60, {change(w, m) { if (m === 60) for (const host of w.hosts) host.stopped = T0 + m * MINUTE; }});
  assert.deepEqual(alone.moves, []);
  const slow = await run(T0, 6 * 60, {build: 34});
  assert.deepEqual(slow.moves, []);
  assert.ok(slow.published.length >= 9);
});

test('what decides: silence with a late build, two missing builds, an old feed, and only a host that is there', () => {
  const now = T0 + 45 * MINUTE, lease = {holder: 'alpha', number: 1, since: T0 - 9 * HOUR, renewed_at: now, published_at: now - 20 * MINUTE, ready: 1}, there = [{host: 'alpha', reported_at: now}, {host: 'bravo', reported_at: now - 10 * MINUTE}];
  const say = (change, feedAt = now, hosts = there, at = now) => decide({...lease, ...change}, hosts, feedAt, at)?.why ?? null;
  assert.equal(say({}), null);
  assert.equal(say({renewed_at: now - 15 * MINUTE}), 'silent');
  assert.equal(say({renewed_at: now - 15 * MINUTE + 1}), null);
  assert.equal(say({renewed_at: now - 15 * MINUTE, published_at: now - 7 * MINUTE}), null, 'silent, but no build is due');
  assert.equal(say({renewed_at: now - MINUTE - 15 * MINUTE}, now, there, now - MINUTE), null, 'a build is late by 7 minutes');
  assert.equal(say({published_at: now - 59 * MINUTE}), null, 'the map layers may still be on their way');
  assert.equal(say({published_at: now - 60 * MINUTE}), 'missed builds');
  assert.equal(say({published_at: now - 61 * MINUTE}, now, there, now - MINUTE), null, 'only one build is late by 8 minutes');
  assert.equal(say({}, now - 90 * MINUTE), null);
  assert.equal(say({}, now - 90 * MINUTE - 1), 'old feed');
  assert.equal(say({}, NaN), 'old feed', 'a feed that cannot be read');
  assert.equal(say({since: now - 5 * MINUTE, published_at: now - 3 * HOUR}, now - 3 * HOUR), null, 'a new holder gets its time');
  assert.equal(say({}, 0, [there[0], {host: 'bravo', reported_at: now - 10 * MINUTE - 1}]), null, 'the other one is not there');
  assert.equal(say({}, 0, [there[0]]), null);
});

test('a holder that reports, or publishes, while the timer decides keeps its lease', async () => {
  for (const [what, act] of [['report', env => report(env, 'alpha', 'building', T0 + 45 * MINUTE)],
    ['publication', (env, objects) => commit(env, 'alpha', {prefix: 'conditions', generation: release(objects, 'conditions', 'just now'), base: generation(objects), lease: 1}, T0 + 45 * MINUTE)]]) {
    const {env, objects} = fresh();
    await report(env, 'alpha', 'waiting', T0);
    await report(env, 'bravo', 'waiting', T0 + 45 * MINUTE);
    let acted = false;
    const raced = {...env, DB: {prepare(q) { let args = []; return {bind(...a) { args = a; return this; }, first: () => db.prepare(q).bind(...args).first(), all: () => db.prepare(q).bind(...args).all(),
      run: async () => { if (q.includes('number=number+1') && !acted) { acted = true; await act(env, objects); } return db.prepare(q).bind(...args).run(); }}; }}};
    assert.equal(await feedHostTimer(raced, T0 + 40 * MINUTE, T0 + 45 * MINUTE), 'none', what);
    assert.ok(acted);
    assert.equal((await readLease(env)).holder, 'alpha');
  }
});

test('both hosts stopped: once the forecast is older than three hours every trip reads "could not check"', () => {
  const region = REGIONS['morro-bay'], now = Date.parse('2027-01-12T18:00:00Z'), hour = Math.floor(now / HOUR) * 3600, times = Array.from({length: 72}, (_, i) => hour + (i - 12) * 3600);
  const units = {time: 'unixtime', wind_speed_10m: 'kn', wind_gusts_10m: 'kn', wind_direction_10m: '°', visibility: 'm', weather_code: 'wmo code', wave_height: 'ft', wave_period: 's', swell_wave_height: 'ft', swell_wave_period: 's', wind_wave_height: 'ft'};
  const model = values => ({error: null, meta: {last_run_initialisation_time: hour - 6 * 3600, data_end_time: times.at(-1)}, data: region.forecast_points.map(() => ({hourly_units: units, hourly: {time: times, ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, times.map(() => v)]))}}))});
  const wind = model({wind_speed_10m: 5, wind_gusts_10m: 6, wind_direction_10m: 300, visibility: 20000, weather_code: 0}), sea = model({wave_height: 2, wave_period: 12, swell_wave_height: 2, swell_wave_period: 12, wind_wave_height: 1});
  const stamp = ms => new Date(ms).toISOString(), models = {gfs_global: wind, ecmwf_ifs025: wind, ncep_gfswave016: sea, ecmwf_wam: sea};
  const feed = (built, asked = {}) => ({region_id: region.id, completed_at: stamp(built), sources: Object.fromEntries(Object.keys(models).map(m => ['model-' + m, {status: 'ok', ...(asked[m] === undefined ? {} : {input_at: stamp(asked[m])})}])),
    forecast: {requested_points: region.forecast_points.map(p => [p.id, p.latitude, p.longitude]), models}});
  const trip = {id: 't', region: region.id, point: region.forecast_points[0].id, species: 'reef', date: '2027-01-12', start_hour: 11, end_hour: 13, wind_limit: 15, gust_limit: 20, sea_limit: 6};
  const wave = intel => { const v = assessTrip(trip, region, intel, null, null, now).values; return [v.wind, v.sea]; };
  assert.deepEqual(wave(feed(now - 3 * HOUR)), [5, 2]);
  assert.deepEqual(wave(feed(now - 3 * HOUR - 1)), [null, null], 'nothing was published for three hours');
  // The host publishes every half hour, but its providers don't answer: the copy keeps the time they last did.
  const old = now - 3 * HOUR - 1, all = Object.fromEntries(Object.keys(models).map(m => [m, old]));
  assert.deepEqual(wave(feed(now, Object.fromEntries(Object.keys(models).map(m => [m, now - 3 * HOUR])))), [5, 2]);
  assert.deepEqual(wave(feed(now, all)), [null, null], 'only saved input for three hours');
  assert.deepEqual(wave(feed(now, {...all, ecmwf_ifs025: now, ecmwf_wam: now})), [5, 2], 'one provider is enough');
  assert.deepEqual(wave(feed(now, {...all, ecmwf_ifs025: now})), [5, null], 'and only for what it gives');
});

// ---- the timer, the admin and the plug -----------------------------------------------------------------------------------------------------------

test('the timer of the Worker does the handover and starts no build', async () => {
  const {env} = fresh(), now = T0 + 45 * MINUTE, fetched = [], realFetch = globalThis.fetch;
  await report(env, 'alpha', 'waiting', T0);
  await report(env, 'bravo', 'waiting', now);
  globalThis.fetch = async url => { fetched.push(String(url)); return new Response('{}'); };
  try { await clockAt(now, () => worker.scheduled({cron: '*/15 * * * *', scheduledTime: now}, env, {waitUntil() {}})); } finally { globalThis.fetch = realFetch; }
  assert.equal((await readLease(env)).holder, 'bravo');
  assert.deepEqual(fetched.filter(url => /github/.test(url)), []);
});

test('a silent host is told of once through the plug, again only after it was back, and with no plug nothing happens', async () => {
  const {env} = fresh(), told = [];
  await report(env, 'alpha', 'waiting', T0);
  await feedHostTimer(env, T0, T0 + 20 * MINUTE);
  assert.equal(sql.prepare('SELECT told_at FROM feed_hosts').get().told_at, null);
  let fail = true;
  feedPlugs.tellGraham = async (_env, silence) => { if (fail) throw Error('no line'); told.push(silence.words); };
  try {
    await feedHostTimer(env, T0, T0 + 20 * MINUTE); fail = false;
    for (const m of [14, 35, 50, 65]) await feedHostTimer(env, T0, T0 + m * MINUTE);
    assert.deepEqual(told, ['The forecast computer "alpha" has not reported for 35 minutes.']);
    await report(env, 'alpha', 'waiting', T0 + 70 * MINUTE);
    await feedHostTimer(env, T0, T0 + 84 * MINUTE);
    assert.equal(told.length, 1);
    await feedHostTimer(env, T0, T0 + 85 * MINUTE);
    assert.equal(told.length, 2);
  } finally { feedPlugs.tellGraham = null; }
});

test('an admin sees both hosts and moves the lease; nobody else finds the page', async () => {
  const {env, objects} = fresh(), app = withSessions(worker), site = {...env, IDENTITY_PROVIDER: 'skippercast'};
  sql.exec("INSERT OR IGNORE INTO users(id,created_at,role) VALUES('boss','2027-01-01T00:00:00Z','admin')");
  const ask = (owner, path = '', body) => clockAt(T0 + MINUTE, () => app.fetch(new Request('https://skippercast.com/api/admin/feed-hosts' + path, {method: body ? 'POST' : 'GET', headers: {'Content-Type': 'application/json', Origin: 'https://skippercast.com', ...(owner ? {'x-test-owner': owner} : {})}, body: body && JSON.stringify(body)}), site));
  await clockAt(T0, async () => { await report(env, 'alpha', 'building', T0); });
  // Sessions expire by the real clock of the test helper, far enough after the set one.
  assert.equal((await ask(null)).status, 401);
  assert.equal((await ask('somebody')).status, 404);
  assert.equal((await ask('somebody', '/move', {to: 'bravo', lease: 1})).status, 404);
  const page = await (await ask('boss')).json();
  assert.deepEqual(page.hosts, [{host: 'alpha', reported_at: T0, building: true}, {host: 'bravo', reported_at: null, building: false}]);
  assert.deepEqual(page.lease, {number: 1, holder: 'alpha', since: T0, ready: true});
  const refused = async (body, words) => { const r = await ask('boss', '/move', body); assert.equal(r.status, 409); assert.match((await r.json()).error, words); };
  await refused({to: 'bravo', lease: 1}, /not reported/);
  await report(env, 'bravo', 'waiting', T0);
  await refused({to: 'bravo', lease: 7}, /changed/);
  await refused({to: 'alpha', lease: 1}, /already/);
  assert.equal((await ask('boss', '/move', {to: 'bravo'})).status, 400);
  const moved = await ask('boss', '/move', {to: 'bravo', lease: 1});
  assert.equal(moved.status, 200);
  assert.deepEqual((await moved.json()).lease, {number: 2, holder: 'bravo', since: T0 + MINUTE, ready: true});
  assert.equal((await commit(env, 'alpha', {prefix: 'conditions', generation: release(objects, 'conditions', 'late'), base: generation(objects), lease: 1}, T0 + MINUTE)).why, 'lease');
  const {FEED_HOST_KEY_ALPHA: _a, FEED_HOST_KEY_BRAVO: _b, ...none} = site;
  assert.equal((await clockAt(T0, () => app.fetch(new Request('https://skippercast.com/api/admin/feed-hosts', {headers: {'x-test-owner': 'boss'}}), none))).status, 404);
});
