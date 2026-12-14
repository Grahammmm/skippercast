// A Cloudflare zone's Browser Cache TTL (4 hours unless set to "Respect Existing
// Headers") raises a lower browser max-age on what cache.match() returns, and
// inserts one when the stored copy had no Cache-Control. A hit must still carry
// the policy the Worker chose for that response (60 s live conditions, 300 s
// feed APIs), or a returning visitor's browser keeps marine advisories and
// conditions for 4 hours without asking again.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as edge from '../server/edge-cache.ts';
import {useBucket} from '../server/feeds.ts';
import {feedBucket} from './fixtures/feed-bucket.mjs';

const {cacheKey, cached, store, tagged} = edge;
// Read through the namespace so this file loads (and fails on behaviour) against code without the export.
const STORED_CACHE_CONTROL = edge.STORED_CACHE_CONTROL ?? 'X-SC-Stored-Cache-Control';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {};
globalThis.BUILD_ID = 'b1';
const {default: worker} = await import('../server/index.ts');

const ZONE_BROWSER_TTL = 14400;

/** What the zone does to a matched copy: a lower or missing browser max-age becomes the zone TTL; s-maxage is kept. */
function zoneRewrite(headers) {
  const value = headers.get('Cache-Control');
  if (value === null) { headers.set('Cache-Control', `max-age=${ZONE_BROWSER_TTL}`); return; }
  const parts = value.split(',').map(part => part.trim());
  const at = parts.findIndex(part => /^max-age=\d+$/i.test(part));
  if (at < 0) parts.push(`max-age=${ZONE_BROWSER_TTL}`);
  else if (Number(parts[at].split('=')[1]) < ZONE_BROWSER_TTL) parts[at] = `max-age=${ZONE_BROWSER_TTL}`;
  headers.set('Cache-Control', parts.join(', '));
}

// caches.default as the Worker sees it on a zone with the default Browser Cache TTL.
class ZoneCache {
  constructor() { this.entries = new Map(); }
  async put(request, response) {
    if (/no-store|private/.test(response.headers.get('Cache-Control') || '')) { await response.arrayBuffer(); return; }
    this.entries.set(request.url, {status: response.status, headers: [...response.headers], body: new Uint8Array(await response.arrayBuffer())});
  }
  async match(request) {
    const entry = this.entries.get(request.url);
    if (!entry) return undefined;
    const headers = new Headers(entry.headers);
    zoneRewrite(headers);
    headers.set('CF-Cache-Status', 'HIT');
    return new Response(entry.body, {status: entry.status, headers});
  }
}

async function withZone(fn) {
  const cache = new ZoneCache(), originalCaches = globalThis.caches, originalFetch = globalThis.fetch;
  globalThis.caches = {default: cache, async open() { throw Error('named caches unavailable'); }};
  try { return await fn(cache); } finally { globalThis.caches = originalCaches; globalThis.fetch = originalFetch; useBucket({}); }
}
const ctx = () => { const pending = []; return {waitUntil: p => pending.push(p), settle: () => Promise.all(pending)}; };
const get = path => new Request('https://skippercast.com' + path, {headers: {'cf-connecting-ip': '203.0.113.9'}});

test('the stand-in rewrites a matched copy the way the zone does', () => {
  const headers = new Headers({'Cache-Control': 'public, max-age=60, s-maxage=60'});
  zoneRewrite(headers);
  assert.equal(headers.get('Cache-Control'), 'public, max-age=14400, s-maxage=60');
  const long = new Headers({'Cache-Control': 'public, max-age=31536000, immutable'});
  zoneRewrite(long);
  assert.equal(long.get('Cache-Control'), 'public, max-age=31536000, immutable');
});

test('feed API hits keep the browser lifetime the Worker set (60 s intelligence, 300 s forecast)', () => withZone(async () => {
  globalThis.fetch = async () => Response.json({region_id: 'morro-bay', schema_version: 1, forecast: {points: {}}, sources: {}});
  const env = {FEEDS: feedBucket()}, c = ctx();
  const forecast = await worker.fetch(get('/api/forecast?region=morro-bay'), env, c); await c.settle();
  assert.equal(forecast.headers.get('X-SC-Cache'), 'miss');
  const forecastPolicy = forecast.headers.get('Cache-Control');
  assert.match(forecastPolicy, /max-age=300\b/);
  const intelligence = await worker.fetch(get('/api/intelligence?region=morro-bay'), env, ctx());
  assert.equal(intelligence.headers.get('X-SC-Cache'), 'hit');
  assert.equal(intelligence.headers.get('Cache-Control'), 'public, max-age=60, s-maxage=60');
  const again = await worker.fetch(get('/api/forecast?region=morro-bay'), env, ctx());
  assert.equal(again.headers.get('X-SC-Cache'), 'hit');
  assert.equal(again.headers.get('Cache-Control'), forecastPolicy);
  for (const response of [forecast, intelligence, again]) assert.equal(response.headers.get(STORED_CACHE_CONTROL), null, 'internal header never sent');
}));

test('the daily brief hit keeps its own lifetime', () => withZone(async () => {
  const feed = {schema_version: 1, region_id: 'morro-bay', generated_at: '2026-12-13T11:00:00Z', health: {ok: 1}, reports: [],
    catch_probability: null, bite_score: null, regulations: {}, sources: {}};
  globalThis.fetch = async () => Response.json(feed);
  const env = {FEEDS: feedBucket()}, c = ctx();
  const miss = await worker.fetch(get('/api/daily?region=morro-bay&part=brief'), env, c); await c.settle();
  assert.equal(miss.status, 200);
  const hit = await worker.fetch(get('/api/daily?region=morro-bay&part=brief'), env, ctx());
  assert.equal(hit.headers.get('X-SC-Cache'), 'hit');
  assert.equal(hit.headers.get('Cache-Control'), miss.headers.get('Cache-Control'));
  assert.equal(hit.headers.get(STORED_CACHE_CONTROL), null);
}));

test('an R2 feed hit keeps its own lifetime', () => withZone(async () => {
  const FEEDS = {async get(key) {
    if (key !== 'conditions/latest.json') return null;
    const bytes = new TextEncoder().encode('{"ok":true}');
    return {size: bytes.length, httpEtag: '"v1"', body: new Blob([bytes]).stream(), json: async () => ({ok: true}), arrayBuffer: async () => bytes.buffer};
  }};
  const env = {FEEDS}, c = ctx();
  const miss = await worker.fetch(get('/feeds/conditions/latest.json'), env, c); await c.settle();
  assert.equal(miss.headers.get('X-SC-Cache'), 'miss');
  const hit = await worker.fetch(get('/feeds/conditions/latest.json'), env, ctx());
  assert.equal(hit.headers.get('X-SC-Cache'), 'hit');
  assert.equal(hit.headers.get('Cache-Control'), miss.headers.get('Cache-Control'));
  assert.match(hit.headers.get('Cache-Control'), /max-age=60\b/);
  assert.deepEqual(await hit.json(), {ok: true});
}));

test('store and tagged: a copy stored without Cache-Control is served without the inserted one', () => withZone(async cache => {
  const key = cacheKey('https://skippercast.com/api/x');
  await store(cache, key, new Response('body', {status: 200, headers: {'Content-Type': 'text/plain'}}), undefined);
  const matched = await cache.match(key);
  assert.equal(matched.headers.get('Cache-Control'), `max-age=${ZONE_BROWSER_TTL}`, 'the zone inserted one');
  const out = tagged(matched, 'hit');
  assert.equal(out.headers.get('Cache-Control'), null);
  assert.equal(out.headers.get(STORED_CACHE_CONTROL), null);
  assert.equal(await out.text(), 'body');
}));

test('cached(): the miss is untouched and the hit matches it', () => withZone(async () => {
  let produced = 0;
  const produce = async () => { produced++; return {response: new Response('v', {status: 200, headers: {'Cache-Control': 'public, max-age=120, s-maxage=300'}})}; };
  const key = cacheKey('https://skippercast.com/api/y'), c = ctx();
  const miss = await cached(key, c, produce); await c.settle();
  assert.equal(miss.headers.get('Cache-Control'), 'public, max-age=120, s-maxage=300');
  assert.equal(miss.headers.get(STORED_CACHE_CONTROL), null);
  const hit = await cached(key, ctx(), produce);
  assert.equal(hit.headers.get('X-SC-Cache'), 'hit');
  assert.equal(hit.headers.get('Cache-Control'), 'public, max-age=120, s-maxage=300');
  assert.equal(produced, 1);
}));
