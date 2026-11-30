// G86 / INC-300 acceptance: /feeds/ must never produce a runtime 500.
// Usage: node --test tests/test_inc300_cross_request.mjs
//
// Emulated workerd rule (Cloudflare docs "The script will never generate a response", error 1101):
// a request that is still waiting while it has NO pending I/O of its own is cancelled as hung -> HTTP 500.
// Each request runs in its own AsyncLocalStorage context; the fake R2 counts pending I/O per creating context.
// An exception escaping serveFeed is also a runtime 500 (middleware/error.ts rethrows outside /api/).
import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {serveFeed, useBucket, RELEASE_CACHE_ENTRIES} from '../server/feeds.ts';
const hash = b => createHash('sha256').update(b).digest('hex');
const turn = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const settle = async () => { await new Promise(r => setTimeout(r, 60)); await turn(20); };  // every ungated async step (R2 fake, crypto.subtle) finishes

function world() {
  const als = new AsyncLocalStorage();
  const objects = new Map(), pending = new Map(), gets = [], gates = new Map();
  let failNext = null;  // predicate(key) -> throw an R2 transient error once
  const own = () => als.getStore() ?? 'none';
  const release = (prefix, cycle, file) => {
    const bytes = JSON.stringify({cycle}), sha = hash(bytes);
    objects.set(`${prefix}/.r2-objects/${sha}`, bytes);
    const table = JSON.stringify({schema_version: 1, files: {[file]: sha}, pad: cycle}), generation = hash(table);
    objects.set(`${prefix}/.r2-releases/${generation}.json`, table);
    objects.set(`${prefix}/.r2-current.json`, JSON.stringify({schema_version: 1, generation}));
    return generation;
  };
  const bucket = {get(key) {
    const ctx = own(); gets.push({ctx, key});
    pending.set(ctx, (pending.get(ctx) || 0) + 1);
    const done = () => pending.set(ctx, pending.get(ctx) - 1);
    return (async () => {
      try {
        if (failNext && failNext(key)) { failNext = null; throw Error('We encountered an internal error. Please try again. (10001)'); }
        if (key.includes('/.r2-releases/') && gates.has(key)) await gates.get(key).wait;
        else await new Promise(r => setImmediate(r));
        const bytes = objects.get(key);
        if (bytes === undefined) return null;
        return {json: async () => JSON.parse(bytes), arrayBuffer: async () => new TextEncoder().encode(bytes).buffer,
          size: Buffer.byteLength(bytes), httpEtag: `"${hash(bytes)}"`, body: new Response(bytes).body, customMetadata: {}};
      } finally { done(); }
    })();
  }};
  const gate = key => { let open; const wait = new Promise(r => open = r); gates.set(key, {wait, open}); };
  const requests = new Map();
  const start = (id, url) => als.run(id, () => {
    const u = new URL(url), rec = {state: 'running'};
    rec.p = serveFeed(new Request(url), u.pathname).then(r => { rec.state = 'done'; rec.res = r; return r; },
      e => { rec.state = 'threw'; rec.err = e; });
    requests.set(id, rec); return rec;
  });
  // workerd verdict per request: hung (cancelled -> 500), threw (-> 500), or the served status.
  const verdict = id => {
    const r = requests.get(id);
    if (r.state === 'running' && !(pending.get(id) > 0)) return 'HUNG-1101';
    if (r.state === 'threw') return 'THREW-500';
    return r.state === 'done' ? r.res.status : 'running';
  };
  return {objects, release, bucket, gate, gates, gets, start, verdict, requests, set failNext(f) { failNext = f; }};
}
const URL_F = 'https://x/feeds/forecasts/m/manifest.json';
const URL_D = 'https://x/feeds/data/regions/morro-bay/latest.json';

test('T1 two concurrent cold requests for one generation: the second never awaits the first\'s in-flight load', async () => {
  const w = world(), g = w.release('forecasts', 't1', 'm/manifest.json');
  w.gate(`forecasts/.r2-releases/${g}.json`); useBucket({FEEDS: w.bucket});
  try {
    w.start('A', URL_F); await turn(); w.start('B', URL_F); await settle();
    const vB = w.verdict('B');
    w.gates.get(`forecasts/.r2-releases/${g}.json`).open(); await settle();
    assert.notEqual(vB, 'HUNG-1101', 'B awaited A\'s pending table load: workerd cancels B (INC-300 500)');
    assert.equal(w.verdict('A'), 200); assert.equal(w.verdict('B'), 200);
    assert.equal(w.requests.get('B').res.headers.get('X-Feed-Generation'), g);
  } finally { useBucket(null); }
});

test('T2 with every slot busy, a new generation starts its own read at once (no cross-request slot handoff)', async () => {
  const w = world(); useBucket({FEEDS: w.bucket});
  const prefixes = [];
  try {
    for (let i = 0; i < RELEASE_CACHE_ENTRIES; i++) {
      // distinct generations under one prefix, each request pinned to its own pointer before the next
      const g = w.release('forecasts', 's' + i, 'm/manifest.json'); w.gate(`forecasts/.r2-releases/${g}.json`); prefixes.push(g);
      w.start('A' + i, URL_F); await turn(2);
    }
    const g = w.release('forecasts', 'late', 'm/manifest.json');
    w.start('B', URL_F); await settle();
    const vB = w.verdict('B');
    for (const {open} of w.gates.values()) open(); await settle();
    assert.notEqual(vB, 'HUNG-1101', 'B waited for a slot only another request can hand over: workerd cancels B');
    assert.equal(w.verdict('B'), 200);
    assert.ok(w.gets.some(x => x.ctx === 'B' && x.key === `forecasts/.r2-releases/${g}.json`));
  } finally { useBucket(null); }
});

for (const [name, url, which] of [
  ['T3a pointer read error on a daily feed (withheld route)', URL_D, k => k.endsWith('/.r2-current.json')],
  ['T3b release table read error', URL_F, k => k.includes('/.r2-releases/')],
  ['T3c object read error on an ordinary feed', URL_F, k => k.includes('/.r2-objects/')],
]) test(name + ' is a 503 no-store, never a runtime 500', async () => {
  const w = world(); w.release('forecasts', 't3', 'm/manifest.json'); w.release('data', 't3', 'regions/morro-bay/latest.json');
  // a fresh generation name per case so no earlier test's held table hides the failing read
  w.objects.set('forecasts/.r2-releases/x', '');
  w.failNext = which; useBucket({FEEDS: w.bucket});
  try {
    w.start('A', url); await settle();
    assert.equal(w.verdict('A'), 503, `got ${w.verdict('A')}`);
    const r = w.requests.get('A').res;
    assert.match(r.headers.get('Cache-Control') || '', /no-store/);
    assert.equal(r.headers.get('Retry-After'), '1');
    assert.equal(r.headers.get('Content-Type'), 'application/json');
    assert.deepEqual(await r.json(), {error: 'Feed unavailable'});
    w.start('B', url); await settle();
    assert.equal(w.verdict('B'), 200, 'the failure is not remembered');
  } finally { useBucket(null); }
});

test('T4 control: a FULFILLED table is still shared (no extra table read) and every request reads the pointer', async () => {
  const w = world(), g = w.release('forecasts', 't4', 'm/manifest.json'); useBucket({FEEDS: w.bucket});
  try {
    w.start('A', URL_F); await settle(); assert.equal(w.verdict('A'), 200);
    const before = w.gets.filter(x => x.key.includes('/.r2-releases/')).length;
    w.start('C', URL_F); await settle(); assert.equal(w.verdict('C'), 200);
    assert.equal(w.gets.filter(x => x.key.includes('/.r2-releases/')).length, before, 'held table reused');
    assert.ok(w.gets.some(x => x.ctx === 'C' && x.key === 'forecasts/.r2-current.json'), 'pointer still read per request');
    assert.equal(w.requests.get('C').res.headers.get('X-Feed-Generation'), g);
  } finally { useBucket(null); }
});
