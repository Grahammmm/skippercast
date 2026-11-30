import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import v8 from 'node:v8';
import vm from 'node:vm';
import catalog from '../catalog/sources.json' with {type: 'json'};
// F56: a gc() usable under plain `node --test` (no --expose-gc needed)
const forceGc = typeof global.gc === 'function' ? global.gc : (() => { v8.setFlagsFromString('--expose-gc'); return vm.runInNewContext('gc'); })();
globalThis.REGIONS = {};
globalThis.DEPLOYMENT = {allowed_origins:['https://skippercast.com']};
const {coastTarget, coastFeeds: registerFeeds, serveCoastData} = await import('../server/coast-data.ts');
// #3871: the checked-in register refuses the report feed while landing-reports is internal-only (see the COAST_FEEDS
// test and test_report_rights_readiness.mjs). The switching tests here judge feed mechanics, so by default they read a
// register with that one row cleared; tests that pass their own register are unchanged.
const cleared = catalog.sources.map(s => s.id === 'landing-reports' ? {...s, review_status: 'approved', rights: {...s.rights, commercial_use: 'allowed'}} : s);
const coastFeeds = (value, sources = cleared) => registerFeeds(value, sources);

const request = (path, init) => new Request('https://skippercast.com' + path, init);
const snapshot = {schemaVersion:1, countyId:'slo', generatedAt:'2026-10-06T12:00:00Z', observations:[]};
const response = (data = snapshot) => new Response(JSON.stringify(data), {headers:{'Content-Type':'application/json'}});

// The bridge cases run with no R2 binding and with an empty one: nothing published keeps the bridge.
// FE-84: and with every snapshot source switched to SkipperCast feeds that are not published, which must fall back to the same bridge.
for (const [label, store, feeds] of [['no R2', null, undefined], ['empty R2', fakeStore({}), undefined],
  ['all feeds switched, none published', fakeStore({}), coastFeeds('nearshore,water-quality,ocean,history,report')]]) {
  const serve = (req, fetcher) => serveCoastData(req, fetcher, store, feeds);
  test(`${label}: bridge reads only explicit public datasets on the fixed owned host`, () => {
    for (const path of ['/api/coast/report', '/api/coast/ocean', '/api/coast/history?county=slo', '/coast-data/data/coast-wide/range.bin', '/coast-data/data/coast-wide/c--122880--155648-32.bin', '/coast-data/data/coast3d/chart-model.json']) {
      assert.equal(coastTarget(new URL(request(path).url)).url.origin, 'https://fish-report.g4651.workers.dev', path);
    }
    for (const path of ['/api/coast/report?county=monterey', '/api/coast/report?region=monterey-point-sur', '/api/coast/report?region=constructor', '/api/coast/report?region=morro-bay&region=monterey-point-sur', '/api/coast/trips', '/api/coast/admin', '/api/coast/habitat/tiles?region=constructor', '/coast-data/data/government-habitat/private.bin', '/coast-data/data/habitat-government/private.bin', '/coast-data/artifacts/private.json', '/coast-data/data/%67overnment-habitat/private.bin', '/coast-data/data/coast-wide/%2e%2e/private.json', '/coast-data/data/coast-wide/escape%252fprivate.bin', '/coast-data/data/coast-wide/a.bin?url=https://other.test/', '/coast-data/data/coast-wide/a.bin?release=bad']) assert.equal(coastTarget(new URL(request(path).url)), null, path);
  });

  test(`${label}: public snapshot bytes and original clock remain unchanged; identity headers are discarded`, async () => {
    let seen;
    const raw = JSON.stringify(snapshot);
    const r = await serve(request('/api/coast/report', {headers:{Cookie:'session=private', Authorization:'Bearer secret', Origin:'https://skippercast.com', 'X-User':'private'}}), async req => {seen=req; return response();});
    assert.equal(r.status, 200); assert.equal(await r.text(), raw);
    assert.deepEqual([...seen.headers], []);
    assert.equal(r.headers.get('Cache-Control'), 'no-store');
    assert.equal(seen.redirect, 'manual');
  });

  test(`${label}: missing, wrong-county, malformed, HTML and oversized snapshots are withheld`, async () => {
    const bad = [() => new Response('missing', {status:503}), () => response({...snapshot,countyId:'monterey'}),
      () => response({...snapshot,generatedAt:'not-a-clock'}), () => new Response('<html>wrong product</html>',{headers:{'Content-Type':'text/html'}}),
      () => new Response('broken',{headers:{'Content-Type':'application/json'}}),
      () => new Response('{}',{headers:{'Content-Length':String(17*1024*1024),'Content-Type':'application/json'}})];
    for (const make of bad) assert.equal((await serve(request('/api/coast/history'), async () => make())).status, 503);
  });

  test(`${label}: range responses retain exact bytes, ETag and original habitat release receipt`, async () => {
    const r = await serve(request('/coast-data/data/coast-wide/range.bin', {headers:{Range:'bytes=2-4'}}), async req => {
      assert.equal(req.headers.get('Range'), 'bytes=2-4');
      return new Response(new Uint8Array([3,4,5]), {status:206,headers:{'Content-Range':'bytes 2-4/10',ETag:'"original"','X-Fish-Habitat-Release':'a'.repeat(64), 'Set-Cookie':'private=1'}});
    });
    assert.equal(r.status,206); assert.deepEqual([...new Uint8Array(await r.arrayBuffer())],[3,4,5]);
    assert.equal(r.headers.get('ETag'),'"original"'); assert.equal(r.headers.get('X-Fish-Habitat-Release'),'a'.repeat(64));
    assert.equal(r.headers.get('Set-Cookie'),null);
    for (const range of ['bytes=0-', 'bytes=-8', 'bytes=4-2', 'bytes=0-99999999999999999999', 'bytes=0-8388608']) {
      assert.equal((await serve(request('/coast-data/data/coast-wide/range.bin',{headers:{Range:range}}), async()=>{throw Error('Must not fetch');})).status,416);
    }
  });

  test(`${label}: range downgrade, changed offsets and wrong lengths are refused`, async () => {
    for (const [status, range, bytes] of [[200,'bytes 2-4/10',[3,4,5]],[206,'bytes 1-3/10',[3,4,5]],[206,'bytes 2-4/10',[3,4]]]) {
      const r = await serve(request('/coast-data/data/coast-wide/range.bin',{headers:{Range:'bytes=2-4'}}), async()=>new Response(new Uint8Array(bytes),{status,headers:{'Content-Range':range}}));
      assert.equal(r.status,503);
    }
  });

  test(`${label}: HEAD preserves archive identity without a body; writes and private paths never fetch`, async () => {
    const r=await serve(request('/coast-data/data/coast-wide/range.bin',{method:'HEAD'}),async req=>{
      assert.equal(req.method,'HEAD'); return new Response(null,{headers:{'Content-Length':'12000000',ETag:'"archive"'}});
    });
    assert.equal(r.status,200); assert.equal(r.headers.get('Content-Length'),'12000000'); assert.equal(await r.text(),'');
    assert.equal((await serve(request('/api/coast/report',{method:'POST'}),async()=>{throw Error('Must not fetch');})).status,405);
    assert.equal((await serve(request('/api/coast/trips'),async()=>{throw Error('Must not fetch');})).status,404);
  });

  test(`${label}: HEAD rejects inexact ranges and unsafe totals; unsolicited partial responses are unavailable`, async () => {
    for (const [range,size] of [['bytes 99-101/200','3'],['bytes 2-4/10','500'],['bytes 2-4/99999999999999999999','3']]) {
      const r = await serve(request('/coast-data/data/coast-wide/range.bin',{method:'HEAD',headers:{Range:'bytes=2-4'}}),async()=>new Response(null,{status:206,headers:{'Content-Range':range,'Content-Length':size}}));
      assert.equal(r.status,503);
    }
    const r = await serve(request('/coast-data/data/coast-wide/a.bin'),async()=>new Response(new Uint8Array([1]),{status:206,headers:{'Content-Range':'bytes 0-0/10'}}));
    assert.equal(r.status,503);
  });

  test(`${label}: declared oversize, malformed lengths and streaming overflow cancel the upstream body`, async () => {
    for (const length of ['99999999', 'malformed', null]) {
      let cancelled=false;
      const stream=new ReadableStream({start(controller){if(length===null)controller.enqueue(new Uint8Array(8*1024*1024+1));},cancel(){cancelled=true;}});
      const headers={}; if(length!==null)headers['Content-Length']=length;
      const r=await serve(request('/coast-data/data/coast-wide/a.bin'),async()=>new Response(stream,{headers}));
      assert.equal(r.status,503); assert.equal(cancelled,true,String(length));
    }
  });
  test(`${label}: upstream redirects are rejected without following a foreign destination`,async()=>{
   let calls=0;
   const response=await serve(new Request('https://skippercast.com/api/coast/report'),async request=>{calls++;assert.equal(request.redirect,'manual');return new Response(null,{status:302,headers:{Location:'https://foreign.example/private'}});});
   assert.equal(response.status,503);assert.equal(calls,1);
  });
}

// FE-85: assets copied to R2 by scripts/coast/publish_assets.py (synthetic fixture bytes).
const sha = async bytes => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
const noBridge = async () => { throw Error('Must not reach the bridge'); };
const tile = new Uint8Array(64).map((_, i) => i), habitatRelease = 'b'.repeat(64);
function fakeStore(objects) {
  const reads = [];
  const meta = async key => ({size: objects[key].byteLength, etag: (await sha(objects[key])).slice(0, 32)});
  return {reads, objects,
    async head(key) { reads.push(key); return key in objects ? meta(key) : null; },
    async get(key, options = {}) {
      reads.push(key); if (!(key in objects)) return null;
      const m = await meta(key);
      if (options.onlyIf?.etagMatches && options.onlyIf.etagMatches !== m.etag) return m;
      const r = options.range, bytes = r ? objects[key].slice(r.offset, r.offset + r.length) : objects[key].slice();
      return {...m, body: new Response(bytes).body, arrayBuffer: async () => bytes.buffer};
    }};
}
async function published(files, {groups = ['terrain', 'habitat'], pointer} = {}) {
  const objects = {}, entries = {};
  for (const [path, {bytes, ...extra}] of Object.entries(files)) {
    const digest = await sha(bytes); objects['coast/objects/' + digest] = bytes;
    entries[path] = {sha256: digest, bytes: bytes.byteLength, contentType: 'application/octet-stream', ...extra};
  }
  const manifest = new TextEncoder().encode(JSON.stringify({schemaVersion: 1, kind: 'skippercast-coast-assets', groups, objects: entries}));
  const id = await sha(manifest); objects[`coast/releases/${id}.json`] = manifest;
  objects['coast/current.json'] = new TextEncoder().encode(JSON.stringify(pointer ?? {schemaVersion: 1, status: 'ready', releaseId: id}));
  return {store: fakeStore(objects), entries};
}
const fixture = () => published({'/data/coast-wide/a.bin': {bytes: tile},
  '/data/coast-wide/range.bin': {bytes: tile.map(v => 255 - v), habitatRelease, expiresAt: '2099-01-01T00:00:00Z'}});

test('R2 assets are served only after their manifest SHA-256 matches, with exact ranges and receipts', async () => {
  const {store, entries} = await fixture();
  const whole = await serveCoastData(request('/coast-data/data/coast-wide/a.bin'), noBridge, store);
  assert.equal(whole.status, 200); assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), tile);
  assert.equal(whole.headers.get('ETag'), `"sha256-${entries['/data/coast-wide/a.bin'].sha256}"`);
  for (let i = 0; i < 2; i++) {  // the second read uses the verified version's etag
    const part = await serveCoastData(request(`/coast-data/data/coast-wide/range.bin?release=${habitatRelease}`, {headers: {Range: 'bytes=2-4'}}), noBridge, store);
    assert.equal(part.status, 206); assert.deepEqual([...new Uint8Array(await part.arrayBuffer())], [253, 252, 251]);
    assert.equal(part.headers.get('Content-Range'), 'bytes 2-4/64'); assert.equal(part.headers.get('X-Fish-Habitat-Release'), habitatRelease);
  }
  const head = await serveCoastData(request('/coast-data/data/coast-wide/range.bin', {method: 'HEAD'}), noBridge, store);
  assert.equal(head.status, 200); assert.equal(head.headers.get('Content-Length'), '64'); assert.equal(await head.text(), '');
});

test('an altered byte or an object missing from the manifest is refused before any byte is served', async () => {
  const {store, entries} = await fixture();
  const key = 'coast/objects/' + entries['/data/coast-wide/a.bin'].sha256;
  assert.equal((await serveCoastData(request('/coast-data/data/coast-wide/a.bin'), noBridge, store)).status, 200);
  store.objects[key] = tile.slice(); store.objects[key][10] ^= 1;  // tampered after an earlier verified read
  for (const init of [undefined, {headers: {Range: 'bytes=0-3'}}, {method: 'HEAD'}]) {
    const r = await serveCoastData(request('/coast-data/data/coast-wide/a.bin', init), noBridge, store);
    assert.equal(r.status, 503); assert.equal(r.headers.get('ETag'), null);
  }
  const fresh = await published({'/data/coast-wide/a.bin': {bytes: tile.map(v => v ^ 3)}});
  const altered = 'coast/objects/' + Object.values(fresh.entries)[0].sha256;
  fresh.store.objects[altered] = fresh.store.objects[altered].slice(); fresh.store.objects[altered][0] ^= 1;  // altered before any read
  assert.equal((await serveCoastData(request('/coast-data/data/coast-wide/a.bin'), noBridge, fresh.store)).status, 503);
  assert.equal((await serveCoastData(request('/coast-data/data/coast-wide/b.bin'), noBridge, store)).status, 404);
  assert.equal((await serveCoastData(request('/coast-data/data/coast3d/chart-model.json'), noBridge, store)).status, 404);
});

test('wrong ranges, unknown releases and expired entries are refused; encoded private paths never read R2', async () => {
  const {store} = await fixture();
  assert.equal((await serveCoastData(request('/coast-data/data/coast-wide/a.bin', {headers: {Range: 'bytes=60-70'}}), noBridge, store)).status, 416);
  assert.equal((await serveCoastData(request('/coast-data/data/coast-wide/a.bin', {headers: {Range: 'bytes=4-'}}), noBridge, store)).status, 416);
  for (const path of [`/coast-data/data/coast-wide/range.bin?release=${'c'.repeat(64)}`, `/coast-data/data/coast-wide/a.bin?release=${habitatRelease}`])
    assert.equal((await serveCoastData(request(path), noBridge, store)).status, 404, path);
  store.reads.length = 0;
  for (const path of ['/coast-data/data/%67overnment-habitat/private.bin', '/coast-data/data/coast-wide/%2e%2e/private.json', '/coast-data/data/coast-wide/escape%252fprivate.bin', '/coast-data/data/habitat-government/current.json', '/coast-data/coast/current.json'])
    assert.equal((await serveCoastData(request(path), noBridge, store)).status, 404, path);
  assert.deepEqual(store.reads, []);
  const expired = await published({'/data/coast-wide/range.bin': {bytes: tile, habitatRelease, expiresAt: '2020-01-01T00:00:00Z'}});
  assert.equal((await serveCoastData(request('/coast-data/data/coast-wide/range.bin', {method: 'HEAD'}), noBridge, expired.store)).status, 503);
});

test('unpublished groups keep the bridge; held or mismatched releases fail closed', async () => {
  const bridged = async () => new Response(new Uint8Array([7]), {status: 200});
  const empty = fakeStore({});
  assert.deepEqual([...new Uint8Array(await (await serveCoastData(request('/coast-data/data/coast-wide/a.bin'), bridged, empty)).arrayBuffer())], [7]);
  const {store} = await published({'/data/coast-wide/a.bin': {bytes: tile}}, {groups: ['terrain']});
  assert.equal((await serveCoastData(request('/coast-data/data/slo-shoreline.geojson'), bridged, store)).status, 200);
  assert.equal((await serveCoastData(request('/api/coast/report'), async () => response(), store)).status, 200);
  for (const pointer of [{schemaVersion: 1, status: 'held', releaseId: 'd'.repeat(64)}, {schemaVersion: 1, status: 'ready', releaseId: 'd'.repeat(64)}]) {
    const held = await published({'/data/coast-wide/a.bin': {bytes: tile}}, {pointer});
    assert.equal((await serveCoastData(request('/coast-data/data/coast-wide/a.bin'), noBridge, held.store)).status, 503);
  }
});

test('held releases affect only published groups; the reef context travels with habitat', async () => {
  const bridged = async () => new Response(new Uint8Array([7]), {status: 200});
  const held = await published({'/data/coast-wide/a.bin': {bytes: tile}}, {pointer: {schemaVersion: 1, status: 'held', releaseId: 'd'.repeat(64)}});
  assert.equal((await serveCoastData(request('/coast-data/data/slo-shoreline.geojson'), bridged, held.store)).status, 200);
  const {store} = await published({'/data/coast-wide/a.bin': {bytes: tile}}, {groups: ['terrain']});
  const reef = await serveCoastData(request('/coast-data/data/coast-wide/reef-context.json'), bridged, store);
  assert.deepEqual([...new Uint8Array(await reef.arrayBuffer())], [7]);
});

test('concurrent first reads of one object hash it once', async () => {
  const cold = tile.map(v => v * 3);  // bytes no earlier test verified
  const {store, entries} = await published({'/data/coast-wide/range.bin': {bytes: cold, habitatRelease, expiresAt: '2099-01-01T00:00:00Z'}});
  const key = 'coast/objects/' + entries['/data/coast-wide/range.bin'].sha256;
  // Only an unpinned whole read hashes; a request that arrives after the hash has finished reads its pinned etag instead.
  const get = store.get.bind(store), whole = [];
  store.get = (k, options = {}) => { if (k === key && !options.onlyIf && !options.range) whole.push(k); return get(k, options); };
  const parts = await Promise.all([0, 8, 16, 24].map(start => serveCoastData(request('/coast-data/data/coast-wide/range.bin',
    {headers: {Range: `bytes=${start}-${start + 7}`}}), noBridge, store)));
  assert.deepEqual(parts.map(r => r.status), [206, 206, 206, 206]);
  assert.deepEqual(new Uint8Array(await parts[1].arrayBuffer()), cold.slice(8, 16));
  assert.equal(whole.length, 1, 'one unpinned whole-object read hashes it');
});

// Hold cold object bodies independently; pointer reads stay promise-only so one
// event-loop checkpoint can drain same-key joiners after the manifest is warm.
async function gatedAssets(t, files) {
  const {store, entries} = await published(files);
  const get = store.get.bind(store), pointer = await get('coast/current.json');
  const pointerBytes = await pointer.arrayBuffer();
  const gates = new Map(), jobs = [], counts = new Map();
  let closed = false, active = 0, peak = 0, bridgeCalls = 0;
  const fetcher = async () => { bridgeCalls++; throw Error('Must not reach the bridge'); };
  const send = (path, init) => {
    const job = serveCoastData(request(path, init), fetcher, store);
    jobs.push(job); return job;
  };
  // Cache only the release, not an asset's verified etag.
  assert.equal((await send('/coast-data/data/coast-wide/gate-absent.bin')).status, 404);
  store.get = async (key, options) => {
    if (key === 'coast/current.json') return {...pointer,
      body: new Response(pointerBytes).body, arrayBuffer: async () => pointerBytes};
    const gate = gates.get(key);
    if (!gate) return get(key, options);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const object = await get(key, options);
    return {...object, body: new ReadableStream({
      async start(controller) {
        active++; peak = Math.max(peak, active); gate.entered.resolve();
        try { await gate.body.promise; controller.enqueue(new Uint8Array(await object.arrayBuffer())); controller.close(); }
        catch (error) { controller.error(error); }
        finally { active--; }
      },
    })};
  };
  t.after(async () => {
    closed = true;
    for (const gate of gates.values()) gate.body.resolve();
    for (const result of await Promise.allSettled(jobs)) {
      if (result.status === 'fulfilled' && !result.value.bodyUsed) await result.value.body?.cancel();
    }
    store.get = get;
  });
  const arm = path => {
    const key = 'coast/objects/' + entries[path].sha256;
    const gate = {key, entered: Promise.withResolvers(), body: Promise.withResolvers()};
    if (closed) gate.body.resolve();
    gates.set(key, gate); return gate;
  };
  return {send, arm, counts, entries, stats: () => ({active, peak, bridgeCalls})};
}

test('distinct cold R2 keys overlap while same-key ranges share a read', {timeout: 5000}, async t => {
  // Two is a control population, not an accepted global concurrency limit.
  const a = '/data/coast-wide/gate-overlap-a.bin', b = '/data/coast-wide/gate-overlap-b.bin';
  const bytesA = new TextEncoder().encode('synthetic overlap asset A'), bytesB = new TextEncoder().encode('synthetic overlap asset B');
  const f = await gatedAssets(t, {[a]: {bytes: bytesA}, [b]: {bytes: bytesB}});
  const ga = f.arm(a), gb = f.arm(b);
  const first = f.send('/coast-data' + a, {headers: {Range: 'bytes=0-7'}});
  const shared = f.send('/coast-data' + a, {headers: {Range: 'bytes=8-15'}});
  const other = f.send('/coast-data' + b);
  await Promise.all([ga.entered.promise, gb.entered.promise]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.stats(), {active: 2, peak: 2, bridgeCalls: 0});
  assert.equal(f.counts.get(ga.key), 1); assert.equal(f.counts.get(gb.key), 1);
  // B finishes while A is still held: distinct keys have independent progress.
  gb.body.resolve();
  const otherResponse = await other;
  assert.equal(otherResponse.status, 200);
  assert.equal(otherResponse.headers.get('ETag'), `"sha256-${f.entries[b].sha256}"`);
  assert.deepEqual(new Uint8Array(await otherResponse.arrayBuffer()), bytesB);
  assert.equal(f.stats().active, 1);
  ga.body.resolve();
  const parts = await Promise.all([first, shared]);
  for (const [i, part] of parts.entries()) {
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('Content-Range'), `bytes ${i * 8}-${i * 8 + 7}/${bytesA.length}`);
    assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytesA.slice(i * 8, i * 8 + 8));
  }
  assert.equal(f.counts.get(ga.key), 1);
  assert.deepEqual(f.stats(), {active: 0, peak: 2, bridgeCalls: 0});
});

test('a shared R2 read rejection fails closed, leaves another key running and permits retry', {timeout: 5000}, async t => {
  const a = '/data/coast-wide/gate-retry-a.bin', b = '/data/coast-wide/gate-retry-b.bin';
  const bytesA = new TextEncoder().encode('synthetic retry asset A'), bytesB = new TextEncoder().encode('synthetic retry asset B');
  const f = await gatedAssets(t, {[a]: {bytes: bytesA}, [b]: {bytes: bytesB}});
  const ga = f.arm(a), gb = f.arm(b);
  const first = f.send('/coast-data' + a), shared = f.send('/coast-data' + a, {method: 'HEAD'});
  const other = f.send('/coast-data' + b);
  await Promise.all([ga.entered.promise, gb.entered.promise]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.counts.get(ga.key), 1);
  assert.deepEqual(f.stats(), {active: 2, peak: 2, bridgeCalls: 0});
  ga.body.reject(Error('synthetic R2 body failure'));
  for (const failed of await Promise.all([first, shared])) {
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get('ETag'), null);
    assert.deepEqual(await failed.json(), {error: 'Coast source unavailable'});
  }
  assert.equal(f.counts.get(ga.key), 1, 'both failed callers shared the rejected read');
  assert.deepEqual(f.stats(), {active: 1, peak: 2, bridgeCalls: 0});
  const retryGate = f.arm(a), retry = f.send('/coast-data' + a);
  await retryGate.entered.promise;
  assert.equal(f.counts.get(ga.key), 2, 'rejection removed the pending entry');
  retryGate.body.resolve();
  const recovered = await retry;
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get('ETag'), `"sha256-${f.entries[a].sha256}"`);
  assert.deepEqual(new Uint8Array(await recovered.arrayBuffer()), bytesA);
  assert.equal(f.stats().active, 1, 'retry did not wait for or cancel the other key');
  gb.body.resolve();
  const unaffected = await other;
  assert.equal(unaffected.status, 200);
  assert.deepEqual(new Uint8Array(await unaffected.arrayBuffer()), bytesB);
  assert.equal(f.counts.get(gb.key), 1);
  assert.deepEqual(f.stats(), {active: 0, peak: 2, bridgeCalls: 0});
});

test("the renderer verifies terrain assets but cannot restore retired Fish habitat", async () => {
  const {verifiedAsset} = await import('../packages/coast/src/coast3d/regional.ts');
  const {validateHabitatHeads} = await import('../packages/coast/src/map/habitat-lifecycle.ts');
  const {coastPath} = await import('../packages/coast/src/transport.ts');
  const {store, entries} = await fixture();
  const serve = (path, init) => serveCoastData(request(coastPath(path), init), noBridge, store);
  const original = globalThis.fetch; globalThis.fetch = (path, init) => serveCoastData(request(path, init), noBridge, store);
  try {
    const asset = {url: '/data/coast-wide/a.bin', ...entries['/data/coast-wide/a.bin']};
    assert.deepEqual(new Uint8Array(await verifiedAsset(asset)), tile);
    const archive = entries['/data/coast-wide/range.bin'];
    const region = {regionId: 'morro-bay', ready: true, commercialArchivePermitted: true, license: 'public-domain-us-gov', expiresAt: '2099-01-01T00:00:00Z',
      archiveSha256: archive.sha256, archiveETag: `"sha256-${archive.sha256}"`, archiveBytes: archive.bytes};
    const manifest = {ready: true, expiresAt: '2099-01-01T00:00:00Z', releaseId: habitatRelease, consumerContract: 'fish-habitat-v1', regions: [region]};
    await assert.rejects(validateHabitatHeads(manifest, serve), /publication changed/, 'retired Fish habitat cannot be restored from old R2 bytes');
    store.objects['coast/objects/' + asset.sha256] = tile.map(v => v ^ 1);
    await assert.rejects(verifiedAsset(asset), /Asset unavailable/);
    await assert.rejects(validateHabitatHeads({...manifest, regions: [{...region, regionId: 'cambria-san-simeon'}]}, serve), /publication changed/);
  } finally { globalThis.fetch = original; }
});

test('W10A: two viewers can each overlap four tiles and three evidence reads cold', {timeout: 1000}, async t => {
  const paths = Array.from({length: 14}, (_, i) => `/data/coast-wide/w10a-viewer-${i}.bin`);
  const files = Object.fromEntries(paths.map((p, i) => [p, {bytes: new TextEncoder().encode(`synthetic viewer cold asset ${i}`)}]));
  const f = await gatedAssets(t, files), gates = paths.map(p => f.arm(p));
  const running = paths.map(p => f.send('/coast-data' + p));
  await Promise.all(gates.map(g => g.entered.promise));
  assert.equal(f.stats().active, 14);
  for (const gate of gates) gate.body.resolve();
  const responses = await Promise.all(running);
  assert.deepEqual(responses.map(r => r.status), paths.map(() => 200));
  assert.equal(f.stats().peak, 14, 'four tiles + three evidence reads per viewer overlap');
  for (const [i, r] of responses.entries()) {
    assert.deepEqual(new Uint8Array(await r.arrayBuffer()), files[paths[i]].bytes);
    assert.equal(f.counts.get(gates[i].key), 1);
  }
  assert.equal(f.stats().bridgeCalls, 0);
});

// Drive GC from the test body after a macrotask hop, never from the fake fetcher scope:
// the allocating job keeps WeakRef targets alive, and a fetcher-local closure can pin req.
test('W10A: stalled abort-honouring Fish enrichment preserves the owned report', {timeout: 1000}, async () => {
  const owned = reportFeed();
  let aborted = false;
  let held;
  const stalled = req => { held = req; return new Promise((_resolve, reject) => {
    req.signal.addEventListener('abort', () => { aborted = true; reject(req.signal.reason); }, {once: true});
  }); };
  const result = await serveCoastData(request('/api/coast/report'), stalled,
    feedStore({[REPORT]: owned}), coastFeeds('report'), {timeoutMs: 200});
  assert.equal(result.status, 200);
  assert.equal(aborted, true);
  assert.equal(result.headers.get('X-Coast-Upstream'), 'report=skippercast, fish=unavailable');
  assert.deepEqual(await result.json(), served(owned));
  assert.ok(held);
});

test('W10A: stalled abort-honouring Fish enrichment survives a GC during the stall', {timeout: 1000}, async () => {
  const owned = reportFeed();
  let aborted = false, entered;
  const enteredAt = new Promise(r => { entered = r; });
  let held;
  const stalled = req => { held = req; return new Promise((_resolve, reject) => {
    req.signal.addEventListener('abort', () => { aborted = true; reject(req.signal.reason); }, {once: true});
    entered();
  }); };
  const pending = serveCoastData(request('/api/coast/report'), stalled,
    feedStore({[REPORT]: owned}), coastFeeds('report'), {timeoutMs: 200});
  await enteredAt; await new Promise(r => setTimeout(r, 0)); // F56: leave the job that built the Request (ClearKeptObjects)
  forceGc(); forceGc(); // F56: collect the unreferenced undici Request -> WeakRef(ac) follow drops
  const result = await pending;
  assert.equal(result.status, 200);
  assert.equal(aborted, true);
  assert.equal(result.headers.get('X-Coast-Upstream'), 'report=skippercast, fish=unavailable');
  assert.deepEqual(await result.json(), served(owned));
  assert.ok(held);
});

test('W10A: cold-key saturation refuses promptly while an admitted key can still join', {timeout: 1000}, async t => {
  const paths = Array.from({length: 17}, (_, i) => `/data/coast-wide/w10a-saturation-${i}.bin`);
  const files = Object.fromEntries(paths.map((p, i) => [p, {bytes: new TextEncoder().encode(`synthetic bounded cold asset ${i}`)}]));
  const f = await gatedAssets(t, files), gates = paths.map(p => f.arm(p));
  const running = paths.slice(0, 16).map(p => f.send('/coast-data' + p));
  await Promise.all(gates.slice(0, 16).map(g => g.entered.promise));
  const refused = await f.send('/coast-data' + paths[16]);
  assert.equal(refused.status, 503);
  assert.equal(f.counts.get(gates[16].key), undefined, 'no storage read for refused work');
  const join = f.send('/coast-data' + paths[0], {headers: {Range: 'bytes=0-3'}});
  gates[0].body.resolve();
  assert.equal((await join).status, 206);
  assert.equal(f.counts.get(gates[0].key), 1);
  const retry = f.send('/coast-data' + paths[16]);
  await gates[16].entered.promise;
  for (const gate of gates) gate.body.resolve();
  assert.ok((await Promise.all([...running, retry])).every(r => r.status === 200));
  assert.equal(f.stats().bridgeCalls, 0);
});

test('W10A: stalled cold bodies time out, cancel, and cannot later seed verification', async t => {
  const path = '/data/coast-wide/w10a-stalled-body.bin';
  const {store, entries} = await published({[path]: {bytes: new TextEncoder().encode('synthetic stalled cold body')}});
  const key = 'coast/objects/' + entries[path].sha256, get = store.get.bind(store);
  let cancelled = false, entered = Promise.withResolvers();
  store.get = async (k, options) => {
    const object = await get(k, options);
    if (k !== key) return object;
    return {...object, body: new ReadableStream({start() { entered.resolve(); }, cancel() { cancelled = true; }})};
  };
  t.mock.timers.enable({apis: ['setTimeout']});
  const first = serveCoastData(request('/coast-data' + path), noBridge, store);
  await entered.promise;
  // Let body-reading continuations register before advancing the deadline.
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(20001);
  assert.equal((await first).status, 503);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, true);
  store.get = get;
  const recovered = await serveCoastData(request('/coast-data' + path), noBridge, store);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get('ETag'), `"sha256-${entries[path].sha256}"`);
});

// FE-84: snapshot sources from SkipperCast's own feeds (synthetic packets in the FE-40, FE-41, FE-42 and coast_snapshots.py shapes).
const ago = hours => new Date(Date.now() - hours * 3_600_000).toISOString();
const site = (id, areaId, extra = {}) => ({id, name: `Site ${id}`, areaId, lat: 35.37, lon: -120.88, sourceId: `cdip-${id}`, issuedAt: ago(5), fetchedAt: ago(0.5),
  hours: [{at: ago(-1), waveFt: 4.2, periodS: 13, directionDeg: 290, qualityFlag: 1, secondaryFlag: 0}], url: `https://cdip.ucsd.edu/mops/?mop=${id}`, kind: 'forecast',
  availability: 'available', freshness: 'current', temporalResolutionMinutes: 180, waterDepthM: 10, depthDatum: 'NAVD88', directionConvention: 'from degrees true',
  modelInputCycleAt: null, validThrough: ago(-60), ...extra});
const nearshoreFeed = (generated = ago(0.5), sites = [site('SL345', 'central')]) => ({schema_version: 1, region_id: 'morro-bay', generated_at: generated,
  nearshore: sites, sources: sites.map(s => ({id: s.sourceId, label: `CDIP nearshore · ${s.name}`, url: s.url, kind: 'forecast', outcome: 'ok', fetchedAt: s.fetchedAt, issuedAt: s.issuedAt}))});
const beachFeed = (generated = ago(0.2), outcome = 'ok') => ({schemaVersion: 1, countyId: 'slo', regionId: 'morro-bay', generatedAt: generated,
  waterQuality: outcome === 'ok' ? [{id: 'b1', name: 'Synthetic Beach', lat: 35.37, lon: -120.86, status: 'Beach Open', advisory: null, sampledAt: null, fetchedAt: generated,
    sourceId: 'slo-beach-water-quality', url: 'https://www.slocounty.ca.gov/', areaId: 'central', stationCode: 'SB1', sampleDateAvailable: false}] : [],
  sources: [{id: 'slo-beach-water-quality', label: 'SLO County beach water-contact status', url: 'https://services6.arcgis.com/', kind: 'observation', outcome, fetchedAt: generated}]});
const oceanFeed = (generated = ago(0.3)) => ({schemaVersion: 1, countyId: 'slo', generatedAt: generated, currents: [], cloud: null,
  sources: [{id: 'skippercast-noaa-ocean', url: 'https://raw.githubusercontent.com/', fetchedAt: ago(0.4), status: 'error', error: 'No fresh reviewed current fields'}]});
const historyFeed = (generated = ago(30)) => ({schemaVersion: 1, countyId: 'slo', generatedAt: generated, recentWindowDays: 45, stations: [
  {stationId: '46215', recent: {lastObservedAt: ago(30.5), stale: false}, baseline: {months: []}, sources: []},
  {stationId: '46028', recent: {lastObservedAt: ago(1), stale: false}, baseline: {months: []}, sources: []}]});
const fishReport = {...snapshot, observations: [{stationId: '46215'}], forecasts: [], tides: [], tideEvents: [], alerts: [], catches: [],
  nearshore: [site('SL345', 'central', {fetchedAt: ago(2), sourceId: 'cdip-SL345'})], waterQuality: [],
  sources: [{id: 'nws-alerts', outcome: 'ok', fetchedAt: ago(1)}, {id: 'cdip-SL345', outcome: 'ok', fetchedAt: ago(2)}, {id: 'slo-beach-water-quality', outcome: 'error', fetchedAt: ago(1)}]};
const fish = async () => response(fishReport);
const feedStore = files => fakeStore(Object.fromEntries(Object.entries(files).map(([key, value]) => [key, new TextEncoder().encode(JSON.stringify(value))])));
const NEARSHORE = 'conditions/regions/morro-bay/nearshore.json', BEACH = 'conditions/regions/morro-bay/beach-health.json';
const OCEAN = 'conditions/regions/morro-bay/coast-ocean.json', HISTORY = 'data/regions/morro-bay/history.json';
const REPORT = 'conditions/regions/morro-bay/coast-report.json';
const all = coastFeeds('nearshore,water-quality,ocean,history');
// FE-87: coast_report.py's assembled fixture (tests/unit/test_coast_report.py), re-dated only for the Worker's age check.
const skippercastReport = JSON.parse(readFileSync(new URL('./fixtures/coast/skippercast-report.json', import.meta.url), 'utf8'));
const reportFeed = (generated = ago(0.4)) => ({...skippercastReport, generatedAt: generated});
// SCB-11 + #3871: what the route serves of a report: everything but the unread protected-area copy under spatial
// and the internal-only charter catch rows (trips, their context and the landing-reports source row).
const served = report => {
  const {protectedAreas: _unread, ...spatial} = report.spatial, {catchContext: _held, ...rest} = report;
  return {...rest, spatial, catches: [], catchStatus: 'No local charter reports are available for this area.', sources: report.sources.filter(s => s.id !== 'landing-reports')};
};
const every = coastFeeds('report,nearshore,water-quality,ocean,history');

test('COAST_FEEDS names the switched sources; unset, empty and unknown names switch nothing', () => {
  assert.deepEqual([...coastFeeds(' Nearshore, bogus ,history,')], ['nearshore', 'history']);
  for (const value of [undefined, '', 'fish,reports']) assert.equal(coastFeeds(value).size, 0);
  assert.deepEqual([...registerFeeds('report,nearshore,water-quality,ocean,history')], ['nearshore', 'water-quality', 'ocean', 'history'],
    'the committed register refuses only the report feed today: landing-reports is internal-only (#3871)');
});

test('a feed name is honoured only while no catalog source behind it is refused by the rights register', async () => {
  const held = (id, change) => catalog.sources.map(s => s.id === id ? {...s, ...change} : s);
  assert.deepEqual([...coastFeeds('report,ocean', held('landing-reports', {rights: {commercial_use: 'prohibited'}}))], ['ocean']);
  assert.deepEqual([...coastFeeds('water-quality', held('slo-beach-water-quality', {rights: {commercial_use: 'permission-required'}}))], []);
  assert.deepEqual([...coastFeeds('nearshore', held('cdip-mop', {review_status: 'restricted'}))], []);
  assert.deepEqual([...coastFeeds('history', catalog.sources.filter(s => s.id !== 'ndbc-history'))], [], 'a source with no catalog row');
  assert.deepEqual([...coastFeeds('water-quality', held('slo-beach-water-quality', {review_status: 'candidate'}))], ['water-quality'], 'pending is not refused');
  const store = feedStore({[OCEAN]: oceanFeed()});
  const r = await serveCoastData(request('/api/coast/ocean'), fish, store, coastFeeds('ocean', held('noaa-goes-nowcoast', {review_status: 'restricted'})));
  assert.equal(await r.text(), JSON.stringify(fishReport)); assert.deepEqual(store.reads, [], 'a refused feed is never read');
});

test('with the switch off, published SkipperCast feeds are never read and Fish bytes pass unchanged', async () => {
  const store = feedStore({[NEARSHORE]: nearshoreFeed(), [BEACH]: beachFeed(), [OCEAN]: oceanFeed(), [HISTORY]: historyFeed(), [REPORT]: reportFeed()});
  for (const name of ['report', 'ocean', 'history']) {
    const r = await serveCoastData(request('/api/coast/' + name), fish, store);
    assert.equal(await r.text(), JSON.stringify(fishReport)); assert.equal(r.headers.get('X-Coast-Upstream'), null);
  }
  assert.deepEqual(store.reads, []);
});

test('the report takes switched nearshore and beach rows from SkipperCast with their own clocks; the rest stays Fish', async () => {
  const near = nearshoreFeed(), beach = beachFeed();
  const r = await serveCoastData(request('/api/coast/report?region=morro-bay'), fish, feedStore({[NEARSHORE]: near, [BEACH]: beach}), all);
  assert.equal(r.status, 200); assert.equal(r.headers.get('X-Coast-Upstream'), 'nearshore=skippercast, water-quality=skippercast');
  const report = await r.json();
  assert.deepEqual(report.nearshore, near.nearshore); assert.deepEqual(report.waterQuality, beach.waterQuality);
  assert.deepEqual(report.sources, [fishReport.sources[0], ...near.sources, ...beach.sources]);
  for (const key of ['generatedAt', 'observations', 'forecasts', 'tides', 'alerts', 'catches']) assert.deepEqual(report[key], fishReport[key], key);
  const {freshNearshore} = await import('../packages/coast/src/presentation.ts');
  assert.deepEqual(freshNearshore(report, 'central', new Date()).map(s => s.fetchedAt), [near.nearshore[0].fetchedAt]);
  // A switched beach feed that failed keeps its error outcome and no rows: never read as open beaches.
  const failed = await (await serveCoastData(request('/api/coast/report'), fish, feedStore({[BEACH]: beachFeed(ago(0.2), 'error')}), coastFeeds('water-quality'))).json();
  assert.deepEqual(failed.waterQuality, []); assert.equal(failed.sources.at(-1).outcome, 'error');
  assert.deepEqual(failed.nearshore, fishReport.nearshore, 'an unswitched source stays Fish');
});

test('a stale, future, foreign or malformed feed falls back to Fish; the server checks nearshore generated_at itself', async () => {
  // A region-wide CDIP failure re-publishes the last nearshore.json, whose sites still say "current".
  for (const [feed, reason] of [[nearshoreFeed(ago(3.1)), 'stale'], [nearshoreFeed(ago(-0.5)), 'stale'], [{...nearshoreFeed(), region_id: 'monterey-point-sur'}, 'invalid'],
    [{...nearshoreFeed(), generated_at: 'yesterday'}, 'invalid'], [nearshoreFeed(ago(0.5), [{...site('SL345', 'central'), availability: 'ok'}]), 'invalid']]) {
    const r = await serveCoastData(request('/api/coast/report'), fish, feedStore({[NEARSHORE]: feed}), coastFeeds('nearshore'));
    assert.equal(r.headers.get('X-Coast-Upstream'), `nearshore=fish (${reason})`);
    assert.equal(await r.text(), JSON.stringify(fishReport));
  }
  const r = await serveCoastData(request('/api/coast/report'), fish, feedStore({[BEACH]: beachFeed(ago(3.5))}), coastFeeds('water-quality'));
  assert.equal(r.headers.get('X-Coast-Upstream'), 'water-quality=fish (stale)');
  const broken = fakeStore({[NEARSHORE]: new TextEncoder().encode('{')});
  assert.equal((await serveCoastData(request('/api/coast/report'), fish, broken, coastFeeds('nearshore'))).headers.get('X-Coast-Upstream'), 'nearshore=fish (unreadable)');
  assert.equal((await serveCoastData(request('/api/coast/report'), fish, null, coastFeeds('nearshore'))).headers.get('X-Coast-Upstream'), 'nearshore=fish (unbound)');
});

test('a site whose model issue reached 48 h is served stale, never current, with its clocks unchanged', async () => {
  const old = site('SL552', 'north', {issuedAt: ago(48.2)}), feed = nearshoreFeed(ago(0.5), [site('SL345', 'central'), old]);
  const report = await (await serveCoastData(request('/api/coast/report'), fish, feedStore({[NEARSHORE]: feed}), coastFeeds('nearshore'))).json();
  assert.deepEqual(report.nearshore.map(s => s.freshness), ['current', 'stale']);
  assert.equal(report.nearshore[1].issuedAt, old.issuedAt); assert.equal(report.nearshore[1].fetchedAt, old.fetchedAt);
});

test('switched ocean and history packets are served from R2 without the bridge; stale ones fall back', async () => {
  const ocean = oceanFeed(), history = historyFeed(), store = feedStore({[OCEAN]: ocean, [HISTORY]: history});
  const o = await serveCoastData(request('/api/coast/ocean'), noBridge, store, all);
  assert.equal(o.status, 200); assert.deepEqual(await o.json(), ocean); assert.equal(o.headers.get('X-Coast-Upstream'), 'ocean=skippercast');
  assert.equal(o.headers.get('Cache-Control'), 'no-store');
  const h = await (await serveCoastData(request('/api/coast/history?county=slo'), noBridge, store, all)).json();
  // Published weekly: a series last observed over 3 h ago is stale now, whatever it was at publication.
  assert.deepEqual(h.stations.map(s => s.recent.stale), [true, false]);
  assert.deepEqual(h.stations.map(s => s.recent.lastObservedAt), history.stations.map(s => s.recent.lastObservedAt));
  assert.equal(h.generatedAt, history.generatedAt);
  const head = await serveCoastData(request('/api/coast/ocean', {method: 'HEAD'}), noBridge, store, all);
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  const stale = feedStore({[OCEAN]: oceanFeed(ago(3.2)), [HISTORY]: historyFeed(ago(8 * 24 + 1))});
  for (const name of ['ocean', 'history']) {
    const r = await serveCoastData(request('/api/coast/' + name), fish, stale, all);
    assert.equal(r.headers.get('X-Coast-Upstream'), `${name}=fish (stale)`); assert.equal(await r.text(), JSON.stringify(fishReport));
  }
});

test('W10A: repeated own-feed reads use the injected clock without renewing source age', async () => {
  const generatedAt = '2026-10-29T12:00:00Z', start = Date.parse(generatedAt);
  const ocean = oceanFeed(generatedAt), store = feedStore({[OCEAN]: ocean});
  let now = start + 3_600_000;
  const send = () => serveCoastData(request('/api/coast/ocean'), fish, store, coastFeeds('ocean'), {now: () => now});
  const first = await send();
  assert.equal(first.headers.get('X-Coast-Upstream'), 'ocean=skippercast');
  assert.equal((await first.json()).generatedAt, generatedAt);
  now = start + 3 * 3_600_000;
  const expired = await send();
  assert.equal(expired.headers.get('X-Coast-Upstream'), 'ocean=fish (stale)');
  assert.deepEqual(await expired.json(), fishReport);
  assert.equal(ocean.generatedAt, generatedAt);
});

test('the report still needs the bridge: a Fish failure is unavailable even with fresh SkipperCast rows', async () => {
  const store = feedStore({[NEARSHORE]: nearshoreFeed(), [BEACH]: beachFeed()});
  assert.equal((await serveCoastData(request('/api/coast/report'), async () => new Response('down', {status: 503}), store, all)).status, 503);
  assert.equal((await serveCoastData(request('/api/coast/report'), async () => response({...fishReport, countyId: 'monterey'}), store, all)).status, 503);
  const head = await serveCoastData(request('/api/coast/report', {method: 'HEAD'}), async () => new Response(null, {headers: {'Content-Length': '99'}}), store, all);
  assert.equal(head.status, 200); assert.equal(head.headers.get('Content-Length'), null, "an overlaid report's length is not Fish's");
});

// FE-87: the report's base from coast_report.py, with the FE-84 overlays on SkipperCast's own report.
test('the fixture report passes packages/coast readiness in every county area', async () => {
  const {slo} = await import('../packages/coast/src/counties.ts');
  const {freshForecast, freshObservation, assess} = await import('../packages/coast/src/assessment.ts');
  const {availableDays, buildDaily} = await import('../packages/coast/src/daily.ts');
  const {createState} = await import('../packages/coast/src/state/experience.ts');
  const {recentCatchTrips} = await import('../packages/coast/src/ui/catches.ts');
  const report = skippercastReport, now = new Date(Date.parse(report.generatedAt) + 10 * 60_000);
  for (const area of slo.areas) {
    assert.equal(freshForecast(report, area, now)?.sourceId, `nws-${area.id}`, area.id);
    const days = availableDays(report, slo, area, now);
    assert.equal(days.length, 3, area.id);
    for (const mode of ['boat', 'shore']) {
      const brief = buildDaily(report, slo, area, mode, days[0].date, now);
      // Shore also lists its offshore surf estimate (the fixture carries no nearshore model) and, for Avila and Pismo, the
      // missing shoreline bearing (#542).
      const shore = ['Breaking surf, beach access and water quality need a local check', 'Surf is an offshore estimate where no fresh nearshore model covers the hour',
        ...(area.id === 'south' ? ['Wind side unknown for this stretch of coast; wind judged on speed only'] : [])];
      // Boat at Morro Bay (central) also lists the bar check's offshore swell estimate (#542).
      const boat = ['Harbor entrance and full return route need a separate check',
        ...(area.id === 'central' ? ['Bar swell is an offshore estimate where no fresh nearshore model covers the hour'] : [])];
      assert.deepEqual(brief.missing, mode === 'boat' ? boat : shore, area.id);
      assert.ok(brief.hours.length && brief.tides.length && brief.tideEvents.length && brief.tempObservation, area.id);
    }
    assert.equal(assess(report, area, 'boat', now, slo.timezone).status, 'Caution', 'the active advisory, not missing data');
  }
  assert.ok(report.observations.some(o => o.stationId === slo.temperatureStationId && freshObservation(o.observedAt, now)));
  assert.deepEqual(recentCatchTrips(createState(report, slo, 'boat', 'central', undefined, undefined, now)).map(t => t.boat), ['Fixture Vessel']);
});

test('with every source switched and published, the snapshots make no Fish request and keep each source\'s clocks', async () => {
  let calls = 0;
  const counting = async () => { calls++; throw Error('Must not reach the bridge'); };
  const own = reportFeed(), near = nearshoreFeed(), beach = beachFeed();
  const store = feedStore({[REPORT]: own, [NEARSHORE]: near, [BEACH]: beach, [OCEAN]: oceanFeed(), [HISTORY]: historyFeed()});
  for (const name of ['report', 'ocean', 'history']) for (const method of ['GET', 'HEAD'])
    assert.equal((await serveCoastData(request('/api/coast/' + name, {method}), counting, store, every)).status, 200, `${method} ${name}`);
  assert.equal(calls, 0);
  const r = await serveCoastData(request('/api/coast/report?region=morro-bay'), counting, store, every);
  assert.equal(r.headers.get('X-Coast-Upstream'), 'report=skippercast, nearshore=skippercast, water-quality=skippercast');
  const report = await r.json();
  for (const key of ['generatedAt', 'forecasts', 'observations', 'tides', 'tideEvents', 'alerts', 'catches', 'catchContext', 'catchStatus', 'spatial', 'visibility'])
    assert.deepEqual(report[key], served(own)[key], key);
  assert.deepEqual(report.sources, [...served(own).sources, ...near.sources, ...beach.sources]);
  assert.deepEqual([report.nearshore, report.waterQuality], [near.nearshore, beach.waterQuality]);
  assert.equal(calls, 0);
});

test('a SkipperCast report keeps Fish nearshore and beach rows only for the sources not served from their own feeds', async () => {
  const own = reportFeed(), beach = beachFeed(), store = feedStore({[REPORT]: own, [BEACH]: beach});
  const r = await serveCoastData(request('/api/coast/report'), fish, store, coastFeeds('report,nearshore,water-quality'));
  assert.equal(r.headers.get('X-Coast-Upstream'), 'report=skippercast, nearshore=fish (missing), water-quality=skippercast');
  const report = await r.json();
  assert.deepEqual([report.nearshore, report.waterQuality, report.forecasts], [fishReport.nearshore, beach.waterQuality, own.forecasts]);
  assert.deepEqual(report.sources, [...served(own).sources, fishReport.sources[1], ...beach.sources]);
  // Fish down: still SkipperCast's report, without rows it cannot vouch for.
  const down = await serveCoastData(request('/api/coast/report'), async () => new Response('down', {status: 503}), store, coastFeeds('report'));
  assert.equal(down.status, 200); assert.equal(down.headers.get('X-Coast-Upstream'), 'report=skippercast, fish=unavailable');
  const alone = await down.json();
  assert.deepEqual([alone.nearshore, alone.waterQuality, alone.sources], [undefined, undefined, served(own).sources]);
});

test('Fish enrichment preserves processing failure provenance with successful and failed source rows', async () => {
  const own = reportFeed(), store = feedStore({[REPORT]: own});
  const processing = {id: 'enrichment-processing', outcome: 'error', fetchedAt: ago(1), error: 'Synthetic enrichment processing failure'};
  for (const outcome of ['ok', 'error']) {
    const sources = [
      {id: 'cdip-SL345', outcome, fetchedAt: ago(2)},
      {id: 'slo-beach-water-quality', outcome, fetchedAt: ago(1)},
      processing,
    ];
    const packet = {...fishReport, sources: [fishReport.sources[0], null, ...sources],
      nearshore: outcome === 'ok' ? fishReport.nearshore : null, waterQuality: null};
    const r = await serveCoastData(request('/api/coast/report'), async () => response(packet), store, coastFeeds('report'));
    assert.equal(r.status, 200);
    const report = await r.json();
    assert.deepEqual(report.sources, [...served(own).sources, ...sources]);
    assert.deepEqual(report.nearshore, outcome === 'ok' ? fishReport.nearshore : []);
    assert.deepEqual(report.waterQuality, []);
  }
  // An unavailable Fish packet leaves the original report intact.
  const r = await serveCoastData(request('/api/coast/report'), async () => response(null), store, coastFeeds('report'));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), served(own));
});

test('SCB-11: the report route leaves out the unread protected-area copy and keeps every other part and source row', async () => {
  const own = reportFeed();
  assert.ok(own.spatial.protectedAreas && own.spatial.surfaceTemperature, 'the fixture carries both spatial layers');
  const fishWith = {...fishReport, spatial: own.spatial};
  for (const [name, fetcher, store, feeds] of [['Fish', async () => response(fishWith), null, new Set()],
    ['SkipperCast', fish, feedStore({[REPORT]: own}), coastFeeds('report')]]) {
    const r = await serveCoastData(request('/api/coast/report'), fetcher, store, feeds);
    assert.equal(r.status, 200, name);
    const report = await r.json(), source = name === 'Fish' ? fishWith : own, expected = name === 'Fish' ? fishWith : served(own);
    assert.equal(Object.hasOwn(report.spatial, 'protectedAreas'), false, name);
    assert.deepEqual(report.spatial.surfaceTemperature, own.spatial.surfaceTemperature, name);
    assert.equal(r.headers.get('Content-Length'), String(new TextEncoder().encode(JSON.stringify(report)).byteLength), name);
    const enriched = name === 'Fish' ? ['spatial', 'sources'] : ['spatial', 'sources', 'nearshore', 'waterQuality'];
    for (const key of Object.keys(source).filter(k => !enriched.includes(k))) assert.deepEqual(report[key], expected[key], `${name} ${key}`);
    if (name === 'Fish') assert.deepEqual(report.sources, fishWith.sources);
  }
  // A report with no protected-area copy, and every other snapshot, pass through byte for byte; HEAD names no length it would not send.
  assert.equal(await (await serveCoastData(request('/api/coast/report'), fish)).text(), JSON.stringify(fishReport));
  const head = await serveCoastData(request('/api/coast/report', {method: 'HEAD'}), async () => new Response(null, {headers: {'Content-Type': 'application/json', 'Content-Length': '999'}}));
  assert.equal(head.status, 200); assert.equal(head.headers.get('Content-Length'), null);
  assert.equal(await (await serveCoastData(request('/api/coast/ocean'), async () => response(fishWith))).text(), JSON.stringify(fishWith));
});

test('a stale, future or malformed report feed falls back to the Fish report exactly as before', async () => {
  for (const [feed, reason] of [[reportFeed(ago(2.1)), 'stale'], [reportFeed(ago(-0.5)), 'stale'], [{...reportFeed(), countyId: 'monterey'}, 'invalid'],
    [{...reportFeed(), sources: [{id: 'nws-alerts', outcome: 'partial', fetchedAt: ago(0)}]}, 'invalid'], [{...reportFeed(), tides: null}, 'invalid']]) {
    const r = await serveCoastData(request('/api/coast/report'), fish, feedStore({[REPORT]: feed}), coastFeeds('report'));
    assert.equal(r.headers.get('X-Coast-Upstream'), `report=fish (${reason})`); assert.equal(await r.text(), JSON.stringify(fishReport));
  }
});

test('#422: history needs a positive recentWindowDays; a merged report over 8 MB is refused, not truncated', async () => {
  for (const days of [undefined, 0, '45']) {
    const r = await serveCoastData(request('/api/coast/history'), fish, feedStore({[HISTORY]: {...historyFeed(), recentWindowDays: days}}), coastFeeds('history'));
    assert.equal(r.headers.get('X-Coast-Upstream'), 'history=fish (invalid)', String(days));
  }
  const pad = (data, size) => ({...data, padding: 'x'.repeat(size - new TextEncoder().encode(JSON.stringify(data)).byteLength - 20)});
  const big = pad(fishReport, 8 * 1024 * 1024), many = nearshoreFeed(ago(0.5), Array.from({length: 150}, (_, i) => site(`SL${i}`, 'central')));
  assert.equal((await serveCoastData(request('/api/coast/report'), async () => response(big), feedStore({}), coastFeeds('nearshore'))).status, 200);
  assert.equal((await serveCoastData(request('/api/coast/report'), async () => response(big), feedStore({[NEARSHORE]: many}), coastFeeds('nearshore'))).status, 503);
  // SkipperCast's own report is read (just under its limit), merged, then refused without a bridge call.
  // It carries no charter catch rows, so withholding them (#3871) does not shrink it back under the limit.
  let calls = 0;
  const counting = async () => { calls++; throw Error('Must not reach the bridge'); };
  const {catchContext: _held, ...noCatch} = {...reportFeed(), catches: [], sources: reportFeed().sources.filter(s => s.id !== 'landing-reports')};
  const store = feedStore({[REPORT]: pad(noCatch, 8 * 1024 * 1024), [NEARSHORE]: many, [BEACH]: beachFeed()});
  assert.equal((await serveCoastData(request('/api/coast/report'), counting, store, every)).status, 503);
  assert.equal((await serveCoastData(request('/api/coast/report'), counting, store, coastFeeds('report,water-quality'))).status, 503, 'merged with the beach rows alone');
  assert.equal(calls, 1, 'only the second call asks Fish, for its nearshore rows');
  const fits = feedStore({[REPORT]: pad(noCatch, 8 * 1024 * 1024), [BEACH]: beachFeed()});
  assert.equal((await serveCoastData(request('/api/coast/report'), counting, fits, coastFeeds('report'))).status, 200, 'the unmerged packet fits');
});

// The switched feeds must be read through the current R2 release (publish_r2.py, #631), not the frozen legacy key.
async function releasedStore(files, legacy = {}) {
  const enc = v => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
  const objects = Object.fromEntries(Object.entries(legacy).map(([k, v]) => [k, enc(v)])), byPrefix = {};
  for (const [key, value] of Object.entries(files)) {
    const bytes = enc(value), digest = await sha(bytes), [prefix, ...rest] = key.split('/');
    objects[`${prefix}/.r2-objects/${digest}`] = bytes; (byPrefix[prefix] ??= {})[rest.join('/')] = digest;
  }
  for (const [prefix, listed] of Object.entries(byPrefix)) {
    const release = enc({schema_version: 1, files: listed}), generation = await sha(release);
    objects[`${prefix}/.r2-releases/${generation}.json`] = release;
    objects[`${prefix}/.r2-current.json`] = enc({schema_version: 1, generation});
  }
  const store = fakeStore(objects), get = store.get.bind(store);
  store.get = async (key, options) => { const o = await get(key, options); return o && {...o, json: async () => JSON.parse(new TextDecoder().decode(objects[key]))}; };
  return store;
}

test('switched feeds are read from the current R2 release, not the frozen legacy key', async () => {
  const ocean = oceanFeed(), history = historyFeed();
  // The legacy keys still hold the last copy written before releases began; it is weeks old.
  const store = await releasedStore({[OCEAN]: ocean, [HISTORY]: history}, {[OCEAN]: oceanFeed(ago(700)), [HISTORY]: historyFeed(ago(700))});
  const o = await serveCoastData(request('/api/coast/ocean'), noBridge, store, all);
  assert.equal(o.headers.get('X-Coast-Upstream'), 'ocean=skippercast'); assert.deepEqual(await o.json(), ocean);
  const h = await serveCoastData(request('/api/coast/history?county=slo'), noBridge, store, all);
  assert.equal(h.headers.get('X-Coast-Upstream'), 'history=skippercast'); assert.equal((await h.json()).generatedAt, history.generatedAt);
});

test('a feed absent from the current release, or a broken release pointer, falls back to the bridge', async () => {
  const fishOcean = async () => response({...oceanFeed(), generatedAt: ago(0.1)});
  // The release holds other files but not the ocean packet; a legacy copy must not be used in its place.
  const absent = await releasedStore({[NEARSHORE]: nearshoreFeed()}, {[OCEAN]: oceanFeed()});
  assert.equal((await serveCoastData(request('/api/coast/ocean'), fishOcean, absent, all)).headers.get('X-Coast-Upstream'), 'ocean=fish (missing)');
  const broken = await releasedStore({[OCEAN]: oceanFeed()});
  broken.objects['conditions/.r2-current.json'] = new TextEncoder().encode('{"schema_version":1,"generation":"nope"}');
  assert.equal((await serveCoastData(request('/api/coast/ocean'), fishOcean, broken, all)).headers.get('X-Coast-Upstream'), 'ocean=fish (unreadable)');
});



test('SCB-07-C: retired Fish habitat routes never read storage or upstream, including old release queries and ranges', async () => {
  const {store} = await published({'/data/skippercast-habitat.geojson': {bytes: tile, habitatRelease}});
  store.reads.length = 0;
  for (const path of ['/api/coast/habitat/release', '/api/coast/habitat/tiles?region=morro-bay', '/api/coast/habitat/unknown',
    '/coast-data/data/skippercast-manifest.json', '/coast-data/data/skippercast-habitat.geojson?release=' + habitatRelease, '/coast-data/data/skippercast-species.json']) {
    assert.equal(coastTarget(new URL(request(path).url)), null);
    for (const method of ['GET', 'HEAD']) {
      const r = await serveCoastData(request(path, {method, headers: {Range: 'bytes=0-1'}}), noBridge, store);
      assert.equal(r.status, 410); assert.equal(r.headers.get('Cache-Control'), 'no-store');
      if (method === 'HEAD') assert.equal(await r.text(), '');
      else assert.equal((await r.json()).status, 'retired');
    }
  }
  assert.deepEqual(store.reads, []);
});
