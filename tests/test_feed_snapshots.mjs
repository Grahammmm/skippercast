import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {createFeedReader, feedKey, readBucketJSON, RELEASE_CACHE_BYTES, RELEASE_CACHE_ENTRIES, RELEASE_LOAD_BYTES, RELEASE_LOAD_STALE_MS, RELEASE_LOADS, serveFeed, useBucket} from '../server/feeds.ts';
import {meter, readsToday, resetMeter} from '../server/cost-ceiling.ts';

const RAW = 'https://raw.githubusercontent.com/Grahammmm/skippercast/';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture() {
  const objects = new Map(), reads = [];
  function release(cycle, includeTile = true) {
    const files = {};
    for (const [path, value] of Object.entries({'m/manifest.json': {cycle, tiles: ['x']}, ...(includeTile ? {'m/tiles/x.json': {cycle}} : {})})) {
      const bytes = JSON.stringify(value), sha = hash(bytes);
      objects.set(`forecasts/.r2-objects/${sha}`, bytes); files[path] = sha;
    }
    const bytes = JSON.stringify({schema_version: 1, files}), generation = hash(bytes);
    objects.set(`forecasts/.r2-releases/${generation}.json`, bytes);
    objects.set('forecasts/.r2-current.json', JSON.stringify({schema_version: 1, generation}));
    return {generation, files};
  }
  const bucket = {async get(key) {
    reads.push(key); const bytes = objects.get(key);
    if (bytes === undefined) return null;
    return {json: async () => JSON.parse(bytes), arrayBuffer: async () => new TextEncoder().encode(bytes).buffer,
      size: Buffer.byteLength(bytes), httpEtag: `"${hash(bytes)}"`, body: new Response(bytes).body};
  }};
  return {objects, reads, release, bucket};
}

test('one request pins manifest and tile even during a concurrent promotion or rollback', async () => {
  const f = fixture(), old = f.release('old'); useBucket({FEEDS: f.bucket});
  try {
    const read = createFeedReader();
    assert.equal((await read(RAW + 'forecasts/m/manifest.json')).cycle, 'old');
    f.release('new');
    assert.equal((await read(RAW + 'forecasts/m/tiles/x.json')).cycle, 'old');
    const next = createFeedReader();
    assert.equal((await next(RAW + 'forecasts/m/manifest.json')).cycle, 'new');
    f.objects.set('forecasts/.r2-current.json', JSON.stringify({schema_version: 1, generation: old.generation}));
    assert.equal((await next(RAW + 'forecasts/m/tiles/x.json')).cycle, 'new');
    assert.equal((await createFeedReader()(RAW + 'forecasts/m/tiles/x.json')).cycle, 'old');
    assert.equal(f.reads.filter(k => k.endsWith('.r2-current.json')).length, 3);
  } finally { useBucket(null); }
});

test('removed and missing snapshot objects fail closed instead of mixing legacy/GitHub data', async () => {
  const f = fixture(); f.release('new', false);
  f.objects.set('forecasts/m/tiles/x.json', '{"cycle":"legacy"}'); useBucket({FEEDS: f.bucket});
  const priorFetch = globalThis.fetch; globalThis.fetch = async () => { throw Error('must not fall back'); };
  try {
    await assert.rejects(createFeedReader()(RAW + 'forecasts/m/tiles/x.json'), /absent from current/);
    assert.equal((await serveFeed(new Request('https://x/feeds/forecasts/m/tiles/x.json'), '/feeds/forecasts/m/tiles/x.json')).status, 404);
    const current = f.release('new'); f.objects.delete(`forecasts/.r2-objects/${current.files['m/tiles/x.json']}`);
    await assert.rejects(readBucketJSON(RAW + 'forecasts/m/tiles/x.json'), /object unavailable/);
    assert.equal((await serveFeed(new Request('https://x/feeds/forecasts/m/tiles/x.json'), '/feeds/forecasts/m/tiles/x.json')).status, 503);
  } finally { globalThis.fetch = priorFetch; useBucket(null); }
});

test('snapshot corruption and invalid pointer cannot silently fall back to mutable stable keys', async () => {
  const f = fixture(), release = f.release('old'); useBucket({FEEDS: f.bucket});
  try {
    f.objects.set(`forecasts/.r2-releases/${release.generation}.json`, '{}');
    await assert.rejects(createFeedReader()(RAW + 'forecasts/m/manifest.json'), /hash mismatch/);
    f.objects.set('forecasts/.r2-current.json', '{"schema_version":1,"generation":"../other"}');
    await assert.rejects(readBucketJSON(RAW + 'forecasts/m/manifest.json'), /pointer/);
  } finally { useBucket(null); }
});

test('ordinary feed URLs retain JSON/type/ETag and indicate their coherent generation', async () => {
  const f = fixture(), release = f.release('new'); useBucket({FEEDS: f.bucket});
  try {
    const r = await serveFeed(new Request('https://x/feeds/forecasts/m/manifest.json'), '/feeds/forecasts/m/manifest.json');
    assert.equal(r.status, 200); assert.equal(r.headers.get('Content-Type'), 'application/json');
    assert.equal(r.headers.get('X-Feed-Generation'), release.generation);
    assert.equal(r.headers.get('Cache-Control'), 'public, max-age=60');
    assert.equal((await r.json()).cycle, 'new');
    assert.equal(feedKey('/feeds/forecasts/.r2-current.json'), null);
    assert.equal(feedKey('/feeds/forecasts/.r2-objects/' + 'a'.repeat(64)), null);
  } finally { useBucket(null); }
});

// SCA-032: validated release tables are shared across operations; pointers are not.
const MANIFEST = RAW + 'forecasts/m/manifest.json', TILE = RAW + 'forecasts/m/tiles/x.json';
const serveTile = () => serveFeed(new Request('https://x/feeds/forecasts/m/tiles/x.json'), '/feeds/forecasts/m/tiles/x.json');
const tableReads = f => f.reads.filter(k => k.includes('/.r2-releases/')).length;
const pointerReads = f => f.reads.filter(k => k.endsWith('/.r2-current.json')).length;
const point = (f, generation, prefix = 'forecasts') => f.objects.set(`${prefix}/.r2-current.json`, JSON.stringify({schema_version: 1, generation}));

test('two same-generation misses do one table GET/hash, through a fresh cost meter per request', async () => {
  const f = fixture(), release = f.release('one');
  resetMeter();
  try {
    useBucket({FEEDS: meter(f.bucket)});  // request 1: its own metered wrapper
    assert.equal((await createFeedReader()(MANIFEST)).cycle, 'one');
    useBucket({FEEDS: meter(f.bucket)});  // request 2: a new wrapper around the same bucket
    const r = await serveTile();
    assert.equal(r.status, 200); assert.equal(r.headers.get('X-Feed-Generation'), release.generation);
    useBucket({FEEDS: meter(f.bucket)});  // two concurrent operations use the held table
    const [a, b] = await Promise.all([readBucketJSON(MANIFEST), readBucketJSON(TILE)]);
    assert.equal(a.cycle, 'one'); assert.equal(b.cycle, 'one');
    assert.equal(tableReads(f), 1, 'one release-table GET for four operations');
    assert.equal(pointerReads(f), 4, 'every operation still resolves the pointer');
    assert.equal(readsToday(), f.reads.length, 'every R2 read that does happen is still metered');
  } finally { useBucket(null); resetMeter(); }
});

test('rotation and rollback take effect on the next operation; one operation stays pinned', async () => {
  const f = fixture(), one = f.release('one'); useBucket({FEEDS: f.bucket});
  try {
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'one');
    const pinned = createFeedReader();
    assert.equal((await pinned(MANIFEST)).cycle, 'one');
    f.release('two');
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'two', 'rotation is immediate');
    assert.equal((await pinned(TILE)).cycle, 'one', 'an operation keeps its generation');
    point(f, one.generation);
    assert.equal((await readBucketJSON(TILE)).cycle, 'one', 'rollback is immediate');
    assert.equal(tableReads(f), 2, 'each verified generation was fetched once');
  } finally { useBucket(null); }
});

test('a bad table hash, bad pointer or missing table still fails closed and is never kept', async () => {
  const f = fixture(), one = f.release('one'); useBucket({FEEDS: f.bucket});
  const tableKey = `forecasts/.r2-releases/${one.generation}.json`, good = f.objects.get(tableKey);
  try {
    f.objects.set(tableKey, good.replace('"schema_version":1', '"schema_version":1 '));
    await assert.rejects(readBucketJSON(MANIFEST), /hash mismatch/);
    await assert.rejects(createFeedReader()(MANIFEST), /hash mismatch/);
    assert.equal(tableReads(f), 2, 'a failed check is retried, not remembered');
    f.objects.set(tableKey, good);
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'one');
    const two = f.release('two');  // a verified generation is cached; the next one is corrupt
    f.objects.set(`forecasts/.r2-releases/${two.generation}.json`, '{}');
    await assert.rejects(readBucketJSON(MANIFEST), /hash mismatch/, 'no fallback to the cached generation');
    f.objects.delete(`forecasts/.r2-releases/${two.generation}.json`);
    await assert.rejects(readBucketJSON(MANIFEST), /snapshot unavailable/);
    await assert.rejects(readBucketJSON(MANIFEST), /snapshot unavailable/);
    f.objects.set('forecasts/.r2-current.json', '{"schema_version":1,"generation":"../other"}');
    await assert.rejects(readBucketJSON(MANIFEST), /pointer/);
  } finally { useBucket(null); }
});

test('a cached table never hides a missing entry or a removed object', async () => {
  const f = fixture(), one = f.release('one', false); useBucket({FEEDS: f.bucket});
  f.objects.set('forecasts/m/tiles/x.json', '{"cycle":"legacy"}');
  try {
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'one');
    await assert.rejects(readBucketJSON(TILE), /absent from current/);
    assert.equal((await serveTile()).status, 404);
    assert.equal(tableReads(f), 1);
    f.objects.delete(`forecasts/.r2-objects/${one.files['m/manifest.json']}`);
    await assert.rejects(createFeedReader()(MANIFEST), /object unavailable/);
    assert.equal((await serveFeed(new Request('https://x/feeds/forecasts/m/manifest.json'), '/feeds/forecasts/m/manifest.json')).status, 503);
  } finally { useBucket(null); }
});

test('the cache is isolated by bucket and prefix, and an unbound bucket reads nothing', async () => {
  const a = fixture(), b = fixture(), one = a.release('one'); b.release('one');
  try {
    useBucket({FEEDS: a.bucket});
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'one');
    b.objects.delete(`forecasts/.r2-releases/${one.generation}.json`);  // same generation, but this bucket lacks it
    useBucket({FEEDS: b.bucket});
    await assert.rejects(readBucketJSON(MANIFEST), /snapshot unavailable/);
    useBucket({FEEDS: a.bucket});
    point(a, one.generation, 'data');  // same generation under another prefix, whose table is absent
    await assert.rejects(readBucketJSON(RAW + 'data/m/manifest.json'), /snapshot unavailable/);
    useBucket(null);  // past the cost ceiling or unbound: no read, no cached answer
    const before = a.reads.length;
    assert.equal(await readBucketJSON(MANIFEST), undefined);
    await assert.rejects(createFeedReader()(MANIFEST), /storage unavailable/);
    assert.equal((await serveTile()).status, 503);
    assert.equal(a.reads.length, before);
  } finally { useBucket(null); }
});

test('the cache is bounded by entries and bytes; a store that cannot be tagged reads uncached', async () => {
  const f = fixture(), first = f.release('g0'); useBucket({FEEDS: f.bucket});
  try {
    await readBucketJSON(MANIFEST);
    const gens = [first.generation];
    for (let i = 1; i <= RELEASE_CACHE_ENTRIES; i++) { gens.push(f.release('g' + i).generation); await readBucketJSON(MANIFEST); }
    assert.equal(tableReads(f), RELEASE_CACHE_ENTRIES + 1);
    await readBucketJSON(MANIFEST);
    assert.equal(tableReads(f), RELEASE_CACHE_ENTRIES + 1, 'the newest generation is held');
    point(f, first.generation);
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'g0');
    assert.equal(tableReads(f), RELEASE_CACHE_ENTRIES + 2, 'the oldest generation was evicted');
    // A table larger than the byte budget is checked and served but not kept, and does not evict the others.
    const files = {...first.files}, padding = Math.ceil((RELEASE_CACHE_BYTES + 1024 * 1024) / 80);
    for (let i = 0; i < padding; i++) files[`pad/${i}.json`] = hash(String(i));
    const bytes = JSON.stringify({schema_version: 1, files}), big = hash(bytes);
    assert.ok(Buffer.byteLength(bytes) > RELEASE_CACHE_BYTES);
    f.objects.set(`forecasts/.r2-releases/${big}.json`, bytes); point(f, big);
    const reads = tableReads(f);
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'g0');
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'g0');
    assert.equal(tableReads(f), reads + 2, 'the oversized table is fetched each time');
    point(f, first.generation); await readBucketJSON(MANIFEST);
    assert.equal(tableReads(f), reads + 2, 'held tables survive an oversized one');
    // The cache is full here (g2..g8 and g0): fetching the oversized table must not have evicted its least recently used entry.
    point(f, gens[2]); assert.equal((await readBucketJSON(MANIFEST)).cycle, 'g2');
    assert.equal(tableReads(f), reads + 2, 'a full cache keeps its least recently used table while an oversized one is fetched');
    const frozen = fixture(); frozen.release('cold'); useBucket({FEEDS: Object.freeze(frozen.bucket)});
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'cold');
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'cold');
    assert.equal(tableReads(frozen), 2);
  } finally { useBucket(null); }
});

// Contract: a table still being fetched is not a held table. Believable bug: counting the pending oversized fetch toward
// the entry bound, so a normal miss that resolves meanwhile evicts a second held table.
test('an oversized table in flight does not make a resolving miss evict an extra held table', async () => {
  const f = fixture(), gens = []; useBucket({FEEDS: f.bucket});
  try {
    for (let i = 0; i < RELEASE_CACHE_ENTRIES; i++) { gens.push(f.release('c' + i).generation); await readBucketJSON(MANIFEST); }
    const files = {}, padding = Math.ceil((RELEASE_CACHE_BYTES + 1024 * 1024) / 80);
    for (let i = 0; i < padding; i++) files[`pad/${i}.json`] = hash(String(i));
    const bytes = JSON.stringify({schema_version: 1, files}), big = hash(bytes);
    f.objects.set(`forecasts/.r2-releases/${big}.json`, bytes);
    let release, started; const gate = new Promise(r => release = r), begun = new Promise(r => started = r), get = f.bucket.get;
    f.bucket.get = async key => { if (key.endsWith(`${big}.json`)) { started(); await gate; } return get(key); };
    point(f, big); const pending = readBucketJSON(MANIFEST); await begun;  // the oversized fetch is now in flight
    gens.push(f.release('c-new').generation); await readBucketJSON(MANIFEST);  // a normal ninth table resolves meanwhile
    release(); await pending.catch(() => {});
    const reads = tableReads(f);
    point(f, gens[1]); assert.equal((await readBucketJSON(MANIFEST)).cycle, 'c1');
    assert.equal(tableReads(f), reads, 'only the oldest table was evicted for the ninth; the second oldest is still held');
    point(f, gens[0]); await readBucketJSON(MANIFEST);
    assert.equal(tableReads(f), reads + 1, 'the oldest table was evicted by the ninth');
  } finally { useBucket(null); }
});

// INC-300. A table read that has not answered must not hold up another request: workerd cancels a request that
// awaits another request's work (HTTP 500). Believable bug: sharing the pending load, or queueing behind it.
function heldReads(f) {
  const gates = [], get = f.bucket.get;
  let holding = true;
  f.bucket.get = async key => {
    if (holding && key.includes('/.r2-releases/')) await new Promise(open => gates.push(open));
    return get(key);
  };
  return {gates, open: () => { holding = false; for (const open of gates.splice(0)) open(); }, pass: () => { holding = false; }};
}
const turn = () => new Promise(resolve => setImmediate(resolve));
const within = (promise, ms = 500) => {
  let timer;
  return Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms, 'still waiting'); })]).finally(() => clearTimeout(timer));
};
const serveManifest = () => serveFeed(new Request('https://x/feeds/forecasts/m/manifest.json'), '/feeds/forecasts/m/manifest.json');
async function retryable(response, label) {
  assert.notEqual(response, 'still waiting', label);
  assert.equal(response.status, 503, label);
  assert.equal(response.headers.get('Cache-Control'), 'no-store', label);
  assert.equal(response.headers.get('Retry-After'), '1', label);
  assert.deepEqual(await response.json(), {error: 'Feed unavailable'}, label);
}

test('a request never waits on another request\'s table load, held or queued', async () => {
  const f = fixture(), {generation} = f.release('one'); useBucket({FEEDS: f.bucket});
  const held = heldReads(f), first = [];
  try {
    for (let i = 0; i < RELEASE_CACHE_ENTRIES; i++) first.push(readBucketJSON(MANIFEST));
    await turn();
    held.pass();  // the earlier reads stay unanswered; later ones answer at once
    const served = await within(serveManifest());
    assert.notEqual(served, 'still waiting', 'it awaited a load or a slot that belongs to another request');
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('X-Feed-Generation'), generation);
  } finally { held.open(); await Promise.allSettled(first); useBucket(null); }
});

test('table loads past the count bound fail at once with a retryable 503, and finishing one frees its slot', async () => {
  const f = fixture(); useBucket({FEEDS: f.bucket});
  const held = heldReads(f), loads = [];
  try {
    for (let i = 0; i < RELEASE_LOADS; i++) { f.release('n' + i); loads.push(readBucketJSON(MANIFEST)); await turn(); }
    assert.equal(held.gates.length, RELEASE_LOADS, 'every load up to the bound reads for itself');
    f.release('over');
    await retryable(await within(serveManifest()), 'the excess request');
    await assert.rejects(within(readBucketJSON(MANIFEST)), /loads busy/);
    assert.equal(held.gates.length, RELEASE_LOADS, 'a refused load never starts its table read');
    held.gates.shift()();
    await loads[0];
    held.pass();
    assert.equal((await serveManifest()).status, 200, 'the freed slot serves again');
  } finally { held.open(); await Promise.allSettled(loads); useBucket(null); }
});

test('table loads past the byte bound are refused before the body is read; one large table alone still loads', async () => {
  const f = fixture(), get = f.bucket.get, size = RELEASE_LOAD_BYTES - 1;
  let bodies = 0, open;
  const gate = new Promise(resolve => { open = resolve; });
  f.bucket.get = async key => {
    const object = await get(key);
    return key.includes('/.r2-releases/') ? {...object, size, arrayBuffer: async () => { bodies++; await gate; return object.arrayBuffer(); }} : object;
  };
  useBucket({FEEDS: f.bucket});
  let first;
  try {
    f.release('large'); first = readBucketJSON(MANIFEST);
    for (let i = 0; i < 5 && !bodies; i++) await turn();
    assert.equal(bodies, 1);
    f.release('second');
    await retryable(await within(serveManifest()), 'a second table that does not fit');
    assert.equal(bodies, 1, 'its body was never read');
    open();
    assert.equal((await first).cycle, 'large');
    assert.equal((await serveManifest()).status, 200, 'the bytes are given back');
  } finally { open(); await first?.catch(() => {}); useBucket(null); }
});

// A table whose size the store does not state is counted as the largest one that would be held, never as nothing.
test('a table of unstated size still counts against the byte bound', async () => {
  const f = fixture(), get = f.bucket.get, fit = Math.floor(RELEASE_LOAD_BYTES / RELEASE_CACHE_BYTES);
  let open;
  const gate = new Promise(resolve => { open = resolve; });
  f.bucket.get = async key => {
    const object = await get(key);
    return key.includes('/.r2-releases/') ? {...object, size: undefined, arrayBuffer: async () => { await gate; return object.arrayBuffer(); }} : object;
  };
  useBucket({FEEDS: f.bucket});
  const loads = [];
  try {
    for (let i = 0; i < fit; i++) { f.release('u' + i); loads.push(readBucketJSON(MANIFEST)); await turn(); }
    f.release('one-more');
    await assert.rejects(within(readBucketJSON(MANIFEST)), /loads busy/);
    open();
    await Promise.all(loads);
  } finally { open(); await Promise.allSettled(loads); useBucket(null); }
});

test('slots of requests the runtime cancelled mid-read are taken back after the stale time', async t => {
  t.mock.timers.enable({apis: ['Date'], now: Date.now()});
  const f = fixture(); useBucket({FEEDS: f.bucket});
  const held = heldReads(f), lost = [];
  try {
    for (let i = 0; i < RELEASE_LOADS; i++) { f.release('s' + i); lost.push(readBucketJSON(MANIFEST)); await turn(); }
    f.release('next');
    held.pass();
    t.mock.timers.tick(RELEASE_LOAD_STALE_MS - 1);
    await assert.rejects(readBucketJSON(MANIFEST), /loads busy/);
    t.mock.timers.tick(1);
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'next');
  } finally { held.open(); await Promise.allSettled(lost); useBucket(null); }
});

// middleware/error.ts rethrows outside /api/, so an exception escaping serveFeed is a bare HTTP 500.
for (const [name, part, rejection] of [
  ['release pointer', '/.r2-current.json', null],
  ['release table', '/.r2-releases/', undefined],
  ['file', '/.r2-objects/', Error('internal error (10001)')],
]) {
  test(`a failed ${name} read is a retryable 503, and the failure is not remembered`, async () => {
    const f = fixture(), get = f.bucket.get; f.release('flaky-' + name);
    let fail = true;
    f.bucket.get = async key => { if (fail && key.includes(part)) { fail = false; throw rejection; } return get(key); };
    useBucket({FEEDS: f.bucket});
    try {
      await retryable(await serveManifest(), name);
      assert.equal((await serveManifest()).status, 200);
    } finally { useBucket(null); }
  });
}

test('a failed re-read after a stale If-Range is a retryable 503', async () => {
  const f = fixture(), get = f.bucket.get; f.release('if-range');
  f.bucket.get = async (key, options) => {
    if (!key.includes('/.r2-objects/')) return get(key);
    if (options?.onlyIf?.get('If-Match')) throw null;
    return {...await get(key), range: {offset: 0, length: 1}};
  };
  useBucket({FEEDS: f.bucket});
  try {
    await retryable(await serveFeed(new Request('https://x/feeds/forecasts/m/manifest.json', {headers: {Range: 'bytes=0-0', 'If-Range': '"stale"'}}), '/feeds/forecasts/m/manifest.json'), 'whole-object re-read');
  } finally { useBucket(null); }
});

test('a legacy prefix is never remembered: its first release applies at once', async () => {
  const f = fixture(); f.objects.set('forecasts/m/manifest.json', '{"cycle":"legacy"}'); useBucket({FEEDS: f.bucket});
  try {
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'legacy');
    f.release('one');
    assert.equal((await readBucketJSON(MANIFEST)).cycle, 'one');
  } finally { useBucket(null); }
});

test('legacy bucket remains compatible and a reader captures its bucket instead of global reassignment', async () => {
  const f = fixture(); f.objects.set('forecasts/m/manifest.json', '{"cycle":"legacy"}'); useBucket({FEEDS: f.bucket});
  const read = createFeedReader();
  const other = fixture(); other.release('unrelated'); useBucket({FEEDS: other.bucket});
  try { assert.equal((await read(RAW + 'forecasts/m/manifest.json')).cycle, 'legacy'); }
  finally { useBucket(null); }
});
