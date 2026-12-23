// dist/sw.js is a classic worker script. It is loaded here, unchanged, in a
// node:vm context with a fake `self`, Cache Storage and network, so the tests
// exercise the exact file browsers run.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {saveCoastalSnapshot} from '../dist/coastal-offline-core.js';
import {tileKey, tileURL, ENC_WMS, basemapRangeKey} from '../dist/offline-core.js';
import {WITHHELD_BOAT_ASSETS, WITHHELD_CATCH_ASSETS} from '../server/catch-boundary.ts';
import {regionalCurrentsStatus} from '../web/map/currents.ts';
import {regionalCurrents, regionalSST} from '../web/map/habitat-feed.ts';
import {TILES_NOT_SAVED} from '../web/map/offline.ts';
import {regionalStatus} from '../web/map/sst.ts';
import {sstFeed} from './helpers/sst-feed.mjs';
import {wcofsFeed} from './helpers/wcofs-feed.mjs';

const SOURCE = readFileSync(new URL('../dist/sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://skippercast.test';

class FakeCache {
  constructor(storage) { this.entries = new Map(); this.storage = storage; }
  static url(key) { return new URL(typeof key === 'string' ? key : key.url, ORIGIN).href; }
  async match(key, {ignoreSearch = false} = {}) {
    const want = FakeCache.url(key), strip = u => u.split('?')[0];
    for (const [url, response] of this.entries) if (url === want || (ignoreSearch && strip(url) === strip(want))) return response.clone();
    return undefined;
  }
  async put(key, response) { this.entries.set(FakeCache.url(key), response.clone()); }
  async delete(key) { return this.entries.delete(FakeCache.url(key)); }
  async keys() { return [...this.entries.keys()].map(u => new Request(u)); }
  async addAll(requests) {
    const responses = [];
    for (const request of requests) {
      const response = await this.storage.fetch(request);
      if (!response.ok) throw new TypeError('addAll: bad response');
      responses.push([request, response]);
    }
    for (const [request, response] of responses) await this.put(request, response);
  }
}

class FakeStorage {
  constructor(fetchImpl) { this.map = new Map(); this.fetch = fetchImpl; }
  async open(name) { if (!this.map.has(name)) this.map.set(name, new FakeCache(this)); return this.map.get(name); }
  async keys() { return [...this.map.keys()]; }
  async has(name) { return this.map.has(name); }
  async delete(name) { return this.map.delete(name); }
}

// In a worker, relative URLs resolve against the worker's location.
class WorkerRequest extends Request {
  constructor(input, init) { super(typeof input === 'string' ? new URL(input, ORIGIN) : input, init); }
}

/** A fresh worker. `network(request)` answers fetches; throw to simulate offline. */
function loadWorker({network = () => { throw new TypeError('offline'); }, locks} = {}) {
  const listeners = {}, messages = [];
  const calls = [];
  const fetchImpl = async (input, init) => {
    const request = input instanceof Request ? input : new Request(new URL(input.url || input, ORIGIN), init);
    calls.push(request.url);
    return network(request);
  };
  const storage = new FakeStorage(fetchImpl);
  const client = {id: 'page-1', postMessage: m => messages.push(m)};
  const self = {
    location: new URL(ORIGIN + '/sw.js'), navigator:{locks},
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    clients: {get: async id => (id === client.id ? client : undefined), claim: async () => {}, matchAll: async () => []},
    registration: {showNotification: async () => {}},
    skipWaiting: async () => {},
  };
  const context = vm.createContext({self, caches: storage, clients: self.clients, fetch: fetchImpl, console: {warn() {}, log() {}},
    URL, Request: WorkerRequest, Response, Headers, Map, Set, Promise, Date, Math, Number, String, JSON, Error, TypeError, Array, TextDecoder, Uint8Array, setTimeout, clearTimeout});
  vm.runInContext(SOURCE, context, {filename: 'sw.js'});
  return {context, listeners, storage, messages, calls, client};
}

/** Dispatch a fetch event; resolves to the response or rejects like respondWith would. */
async function dispatch(worker, request) {
  let responded = null;
  const waits = [];
  const event = {request, clientId: worker.client.id, respondWith: p => { responded = p; }, waitUntil: p => waits.push(p)};
  worker.listeners.fetch.forEach(fn => fn(event));
  if (!responded) return null;
  const response = await responded;
  await Promise.all(waits);
  return response;
}

// undici's Request refuses mode 'navigate', so a navigation is a plain request-like object.
const nav = path => ({url: ORIGIN + path, method: 'GET', mode: 'navigate', headers: new Headers()});
const get = url => new Request(new URL(url, ORIGIN));
const chartTile = (z, x, y, layers = '0,1,2,6') => {
  // The GetMap URL v1's 2D map library built for its WMS tile layer (version 1.3.0, 512 px tiles).
  const half = 20037508.342789244, span = 2 * half / 2 ** (z - 1);
  const bbox = [-half + x * span, half - (y + 1) * span, -half + (x + 1) * span, half - y * span].join(',');
  return `${ENC_WMS}?service=WMS&request=GetMap&layers=${layers}&styles=&format=image%2Fpng&transparent=false&version=1.3.0&width=512&height=512&crs=EPSG%3A3857&bbox=${bbox}`;
};

test('routing: shell, fingerprinted assets, public data and tiles; private and OSM requests are left alone', () => {
  const {context} = loadWorker();
  const route = (request) => context.routeFor(request, ORIGIN);
  assert.equal(route(nav('/')), 'shell');
  assert.equal(route(get('/app.0123456789.js')), 'immutable');
  assert.equal(route(get('/vendor/simplewebauthn-browser-14.0.0/index.umd.min.js')), 'static');
  for (const path of ['/api/forecast?region=morro-bay', '/api/intelligence?region=x', '/api/daily?region=morro-bay&part=regulations', '/api/om/v1/marine?a=1', '/feeds/conditions/x.json', '/regions/index.json', '/data/regulations.json'])
    assert.equal(route(get(path)), 'data', path);
  for (const path of ['/api/session', '/api/trips', '/api/subscription', '/api/boat/lookup', '/sw.js', '/precache.json',
    '/feeds/tiles/seafloor/manifest-morro-bay.json', '/feeds/tiles/seafloor/seafloor-morro-bay.pmtiles'])
    assert.equal(route(get(path)), null, path);
  assert.equal(route(new Request(ORIGIN + '/api/forecast', {method: 'POST', body: '{}'})), null);
  assert.equal(route(get('https://tile.openstreetmap.org/10/100/200.png')), null, 'OSM tiles are never cached');
  assert.equal(route(get('https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=predictions')), 'data');
  assert.equal(route(get(chartTile(11, 330, 800))), 'tile');
  assert.equal(route(get('https://example.com/x.json')), null);
});

// The old static and navigation strategies could return a saved GPX instead
// of leaving the request to the server's planner redirect.
test('legacy GPX requests bypass the worker even with saved responses', async () => {
  const worker = loadWorker();
  const shell = await worker.storage.open('sc-shell-dev');
  const data = await worker.storage.open('sc-data');
  const pack = await worker.storage.open('sc-pack-test');
  await pack.put('/__skippercast-pack.json', Response.json({schema_version: 1}));
  for (const path of ['/downloads/complete.gpx', '/downloads/targets/SC26-001.gpx?old=1']) {
    for (const cache of [shell, data, pack]) await cache.put(path, new Response('stale GPX'));
    assert.equal(await dispatch(worker, get(path)), null, path);
    assert.equal(await dispatch(worker, nav(path)), null, path);
  }
  assert.deepEqual(worker.calls, [], 'the worker never intercepted');
});

test('a chart tile and the trip pack\'s own tile URL share one cache key', () => {
  const {context} = loadWorker();
  for (const [z, x, y] of [[8, 20, 50], [12, 330, 800]]) {
    const key = tileKey('0,1,2,6', z, x, y);
    assert.equal(context.encTileKey(chartTile(z, x, y)), key);
    assert.equal(context.encTileKey(tileURL({z, x, y}, '0,1,2,6')), key);
  }
  assert.equal(context.encTileKey(ENC_WMS + '?request=GetCapabilities'), null);
  assert.equal(context.encTileKey(chartTile(10, 1, 1).replace('EPSG%3A3857', 'EPSG%3A4326')), null);
});

test('data is network-first: stored with its saved time online, served marked offline when the network fails', async () => {
  let online = true;
  const worker = loadWorker({network: request => {
    if (!online) throw new TypeError('Failed to fetch');
    return Response.json({region_id: 'morro-bay', url: request.url});
  }});
  const live = await dispatch(worker, get('/api/forecast?region=morro-bay'));
  assert.equal(live.headers.get('X-SC-Offline'), null, 'a live answer is not marked');
  const stored = await (await worker.storage.open('sc-data')).match(ORIGIN + '/api/forecast?region=morro-bay');
  const savedAt = stored.headers.get('X-SC-Saved-At');
  assert.ok(Date.parse(savedAt) > 0);
  online = false;
  const saved = await dispatch(worker, get('/api/forecast?region=morro-bay'));
  assert.equal(saved.headers.get('X-SC-Offline'), savedAt);
  assert.equal((await saved.json()).region_id, 'morro-bay');
  assert.deepEqual(JSON.parse(JSON.stringify(worker.messages.at(-1))), {type: 'skippercast-offline', savedAt, url: ORIGIN + '/api/forecast?region=morro-bay'});
  await assert.rejects(dispatch(worker, get('/api/forecast?region=other')), /Failed to fetch/, 'nothing saved: the failure is not hidden');
});

test('a daily-feed part is saved online and answers offline, so the rules badge keeps its last check', async () => {
  let online = true;
  const path = '/api/daily?region=morro-bay&part=regulations';
  const worker = loadWorker({network: () => { if (!online) throw new TypeError('Failed to fetch'); return Response.json({part: 'regulations', region_id: 'morro-bay'}); }});
  await dispatch(worker, get(path));
  online = false;
  const saved = await dispatch(worker, get(path));
  assert.ok(saved.headers.get('X-SC-Offline'));
  assert.equal((await saved.json()).part, 'regulations');
});

test('private and error responses are never stored', async () => {
  const worker = loadWorker({network: request => new URL(request.url).pathname === '/api/intelligence' ? new Response('x', {status: 503}) : Response.json({ok: 1})});
  assert.equal(await dispatch(worker, get('/api/trips')), null);
  await dispatch(worker, get('/api/intelligence?region=x'));
  const stored = await worker.storage.has('sc-data') ? (await (await worker.storage.open('sc-data')).keys()).length : 0;
  assert.equal(stored, 0);
});

test('the newest copy across the recent-data cache and trip packs wins', async () => {
  const worker = loadWorker();
  const put = async (name, url, at, body) => (await worker.storage.open(name)).put(url, new Response(body, {headers: {'X-SC-Saved-At': at}}));
  await commit(worker, 'sc-pack-morro-bay-1', 'morro-bay');
  await put('sc-data', ORIGIN + '/data/regulations.json', '2026-09-01T00:00:00.000Z', 'old');
  await put('sc-pack-morro-bay-1', ORIGIN + '/data/regulations.json', '2026-09-20T00:00:00.000Z', 'new');
  const response = await dispatch(worker, get('/data/regulations.json?v=3'));
  assert.equal(await response.text(), 'new');
  assert.equal(response.headers.get('X-SC-Offline'), '2026-09-20T00:00:00.000Z');
});

test('a saved tide prediction answers the next day\'s dated request for the same station', async () => {
  const worker = loadWorker();
  const tides = (begin, end) => `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=predictions&application=SkipperCast&station=9412110&begin_date=${begin}&end_date=${end}&datum=MLLW&time_zone=gmt&interval=hilo&units=english&format=json`;
  await commit(worker, 'sc-pack-morro-bay-1', 'morro-bay');
  await (await worker.storage.open('sc-pack-morro-bay-1')).put(tides('20260928', '20261007'), new Response('{"predictions":[]}', {headers: {'X-SC-Saved-At': '2026-09-29T00:00:00.000Z'}}));
  const response = await dispatch(worker, get(tides('20260929', '20261008')));
  assert.equal(response.headers.get('X-SC-Offline'), '2026-09-29T00:00:00.000Z');
  await assert.rejects(dispatch(worker, get(tides('20260929', '20261008').replace('9412110', '9410000'))));
  await assert.rejects(dispatch(worker, get(tides('20260929', '20261008').replace('interval=hilo', 'interval=6'))));
});

test('chart tiles come from a trip pack offline, marked with their saved time', async () => {
  const worker = loadWorker();
  await commit(worker, 'sc-pack-morro-bay-1', 'morro-bay');
  await (await worker.storage.open('sc-pack-morro-bay-1')).put(tileKey('0,1,2,6', 11, 330, 800), new Response('png', {headers: {'X-SC-Saved-At': '2026-09-29T01:00:00.000Z'}}));
  const response = await dispatch(worker, new Request(chartTile(11, 330, 800), {mode: 'no-cors'}));
  assert.equal(await response.text(), 'png');
  assert.equal(response.headers.get('X-SC-Offline'), '2026-09-29T01:00:00.000Z');
  await assert.rejects(dispatch(worker, get(chartTile(11, 331, 800))));
});

test('install precaches the build manifest; navigation falls back to the cached shell offline', async () => {
  let online = true;
  const manifest = {schema_version: 1, build: 'dev', shells: ['/'], assets: ['/app.0123456789.js'], static: ['/manifest.webmanifest']};
  const worker = loadWorker({network: request => {
    if (!online) throw new TypeError('offline');
    const url = new URL(request.url);
    if (url.pathname === '/precache.json') return Response.json(manifest);
    return new Response(`body of ${url.pathname}${url.search}`);
  }});
  const waits = [];
  worker.listeners.install.forEach(fn => fn({waitUntil: p => waits.push(p)}));
  await Promise.all(waits);
  const shell = await worker.storage.open('sc-shell-dev');
  assert.deepEqual((await shell.keys()).map(r => { const u = new URL(r.url); return u.pathname + u.search; }).sort(), ['/', '/app.0123456789.js', '/manifest.webmanifest']);
  online = false;
  assert.equal(await (await dispatch(worker, nav('/?region=morro-bay'))).text(), 'body of /');
  assert.equal(await (await dispatch(worker, get('/app.0123456789.js'))).text(), 'body of /app.0123456789.js');
  await assert.rejects(dispatch(worker, nav('/sources.html')), 'only the app shell has an offline fallback');
});

// #497: '/' stores the landing. FE-61 removed the v1 shell: ?ui=v1 and /index.html open the landing too.
test('offline / opens the landing and its first paint, and so do ?ui=v1 and /index.html', async () => {
  let online = true;
  const manifest = {schema_version: 1, build: 'dev', shells: ['/'], assets: ['/assets/landing.1111111111.js'], static: []};
  const worker = loadWorker({network: request => {
    if (!online) throw new TypeError('offline');
    const url = new URL(request.url);
    if (url.pathname === '/precache.json') return Response.json(manifest);
    if (url.pathname === '/') return new Response('landing');
    return new Response(`body of ${url.pathname}`);
  }});
  const waits = [];
  worker.listeners.install.forEach(fn => fn({waitUntil: p => waits.push(p)}));
  await Promise.all(waits);
  online = false;
  assert.equal(await (await dispatch(worker, nav('/'))).text(), 'landing');
  assert.equal(await (await dispatch(worker, nav('/?ui=v2'))).text(), 'landing');
  assert.equal(await (await dispatch(worker, get('/assets/landing.1111111111.js'))).text(), 'body of /assets/landing.1111111111.js', 'the landing paints offline');
  assert.equal(await (await dispatch(worker, nav('/?ui=v1&region=morro-bay'))).text(), 'landing');
  assert.equal(await (await dispatch(worker, nav('/index.html'))).text(), 'landing');
  await assert.rejects(dispatch(worker, nav('/map?region=morro-bay')), /offline/, 'the app opens offline only from a pack');
  await assert.rejects(dispatch(worker, get('/assets/maplibre.2222222222.js')), /offline/, 'MapLibre is never installed');
});

test('a failed precache does not fail the install (push must still work)', async () => {
  const worker = loadWorker({network: () => new Response('no', {status: 500})});
  const waits = [];
  worker.listeners.install.forEach(fn => fn({waitUntil: p => waits.push(p)}));
  await assert.doesNotReject(Promise.all(waits));
  assert.equal((await (await worker.storage.open('sc-shell-dev')).keys()).length, 0);
});

test('activate removes older shells and keeps saved data and trip packs', async () => {
  const worker = loadWorker();
  for (const name of ['sc-shell-old1234567', 'sc-data', 'sc-pack-morro-bay-1']) await worker.storage.open(name);
  await (await worker.storage.open('sc-shell-dev')).put(ORIGIN + '/', new Response('complete landing'));
  const waits = [];
  worker.listeners.activate.forEach(fn => fn({waitUntil: p => waits.push(p)}));
  await Promise.all(waits);
  assert.deepEqual((await worker.storage.keys()).sort(), ['sc-data', 'sc-pack-morro-bay-1', 'sc-shell-dev']);
});

// SCP3-08: an interrupted update keeps the last complete offline landing.
const runLifecycle = async (worker, type) => { const waits = []; worker.listeners[type].forEach(fn => fn({waitUntil: p => waits.push(p)})); await Promise.all(waits); };
const seedOldShell = async (worker, name = 'sc-shell-old1234567') => {
  const old = await worker.storage.open(name);
  await old.put(ORIGIN + '/', new Response('old landing'));
  await old.put(ORIGIN + '/assets/landing.1111111111.js', new Response('old code'));
};

test('a failed new precache keeps the last complete landing and its hashed asset offline; push install, /map, data and packs unaffected', async () => {
  const worker = loadWorker({network: () => new Response('no', {status: 500})});
  await seedOldShell(worker);
  for (const name of ['sc-data', 'sc-pack-morro-bay-1']) await worker.storage.open(name);
  await assert.doesNotReject(runLifecycle(worker, 'install'), 'push-worker install still succeeds');
  await runLifecycle(worker, 'activate');
  assert.deepEqual((await worker.storage.keys()).sort(), ['sc-data', 'sc-pack-morro-bay-1', 'sc-shell-dev', 'sc-shell-old1234567']);
  worker.context.fetch = async () => { throw new TypeError('offline'); };
  assert.equal(await (await dispatch(worker, nav('/?region=morro-bay'))).text(), 'old landing');
  assert.equal(await (await dispatch(worker, get('/assets/landing.1111111111.js'))).text(), 'old code');
  await assert.rejects(dispatch(worker, nav('/map')), /offline/, 'the landing cache never opens /map');
  await assert.rejects(dispatch(worker, get('/assets/other.2222222222.js')), /offline/);
});

test('a partial new cache cannot replace the complete old shell; a complete one does and prunes it', async () => {
  const worker = loadWorker();
  await seedOldShell(worker);
  await (await worker.storage.open('sc-shell-dev')).put(ORIGIN + '/assets/landing.3333333333.js', new Response('stray new code'));
  await runLifecycle(worker, 'activate');
  assert.ok((await worker.storage.keys()).includes('sc-shell-old1234567'), 'old shell kept while the new one has no landing');
  assert.equal(await (await dispatch(worker, nav('/'))).text(), 'old landing');
  await (await worker.storage.open('sc-shell-dev')).put(ORIGIN + '/', new Response('new landing'));
  await runLifecycle(worker, 'activate');
  assert.ok(!(await worker.storage.keys()).includes('sc-shell-old1234567'), 'pruned once the new shell is complete');
  assert.equal(await (await dispatch(worker, nav('/'))).text(), 'new landing');
});

test('a later successful precache (page message) prunes the retained shell', async () => {
  let online = false;
  const manifest = {schema_version: 1, build: 'dev', shells: ['/'], assets: [], static: []};
  const worker = loadWorker({network: request => { if (!online) throw new TypeError('offline'); return new URL(request.url).pathname === '/precache.json' ? Response.json(manifest) : new Response('new landing'); }});
  await seedOldShell(worker);
  const send = async () => { const waits = []; worker.listeners.message.forEach(fn => fn({data: {type: 'skippercast-offline-status'}, source: worker.client, waitUntil: p => waits.push(p)})); await Promise.all(waits); };
  await send();
  assert.ok((await worker.storage.keys()).includes('sc-shell-old1234567'), 'offline precache fails: old shell kept');
  online = true;
  await send();
  assert.ok(!(await worker.storage.keys()).includes('sc-shell-old1234567'));
  assert.equal(worker.messages.at(-1).ready, true);
});

test('precacheList accepts only same-origin paths from a valid manifest', () => {
  const {context} = loadWorker();
  assert.deepEqual([...context.precacheList({shells: ['/'], assets: ['/a.0123456789.js', '//evil.test/x.js', 'https://evil.test/y.js'], static: ['/icon.png']})],
    ['/', '/a.0123456789.js', '/icon.png']);
  assert.throws(() => context.precacheList({assets: []}), /invalid precache manifest/);
});

test('push delivery and notification clicks are still handled', async () => {
  const worker = loadWorker();
  assert.equal(worker.listeners.push?.length, 1);
  assert.equal(worker.listeners.notificationclick?.length, 1);
  const shown = [];
  worker.context.self.registration.showNotification = async (title, options) => shown.push([title, options.tag]);
  const waits = [];
  worker.listeners.push[0]({data: {json: () => ({eventId: 'e1', body: 'Wind rising', title: 'Trip'})}, waitUntil: p => waits.push(p)});
  await Promise.all(waits);
  assert.deepEqual(shown, [['Trip', 'e1']]);
});

const coastalPaths=['/api/coast/report','/api/coast/ocean','/api/coast/history'];
async function seedCoastal(worker){
 const base={schemaVersion:1,countyId:'slo',generatedAt:'2026-01-01T00:00:00.000Z'};
 return saveCoastalSnapshot({origin:ORIGIN,caches:worker.storage,fetcher:async url=>{const path=new URL(url).pathname;return Response.json({...base,...(path.endsWith('/report')?{forecasts:[],observations:[],tides:[],tideEvents:[],alerts:[],sources:[],catches:[],visibility:{}}:path.endsWith('/ocean')?{currents:[],sources:[]}:{stations:[],recentWindowDays:7})});}});
}
test('coastal snapshots serve exact original complete products only after network failure',async()=>{
 const acquired=[];const worker=loadWorker({locks:{request:async(name,options,read)=>{acquired.push([name,options.mode]);return read();}}});
 const meta=await seedCoastal(worker);
 for(const path of coastalPaths){const response=await dispatch(worker,get(path));const original=await (await worker.storage.open(meta.cache)).match(path);assert.equal(await response.text(),await original.text());assert.equal(response.headers.get('X-SC-Offline'),meta.saved_at);}
 assert.equal(acquired.length,3);assert.ok(acquired.every(([name,mode])=>name==='skippercast-coastal-snapshot:'+ORIGIN&&mode==='shared'));
 assert.equal(worker.messages.length,3);
});
test('coastal online reads never save automatically or hide HTTP errors',async()=>{
 // The report is a catch key (read by content), so its 200 body here is a catch-free JSON answer.
 let status=200;const worker=loadWorker({network:()=>new Response(status===200?'{"catches":[]}':'live',{status})});
 await dispatch(worker,get(coastalPaths[0]));assert.deepEqual(await worker.storage.keys(),[]);
 await seedCoastal(worker);
 for(status of [403,404,503]){const response=await dispatch(worker,get(coastalPaths[0]));assert.equal(response.status,status);assert.equal(response.headers.get('X-SC-Offline'),null);}
});
test('coastal fallback excludes save requests, private variants, HEAD and Range',()=>{
 const {context}=loadWorker();const route=request=>context.routeFor(request,ORIGIN);
 for(const path of coastalPaths){assert.equal(route(get(path)),'coastal');assert.equal(route(get(path+'?x=1')),null);assert.equal(route(get('https://other.test'+path)),null);
 for(const headers of [{Authorization:'Bearer x'},{Cookie:'x=y'},{Range:'bytes=0-1'},{'X-SC-Offline-Save':'1'}])assert.equal(route(new Request(ORIGIN+path,{headers})),null);
 assert.equal(route(new Request(ORIGIN+path,{method:'HEAD'})),null);}
});
test('coastal fallback rejects missing or damaged members before serving any product',async()=>{
 for(const corruption of ['missing','shape','length','clock','metadata']){
 const worker=loadWorker(),meta=await seedCoastal(worker),cache=await worker.storage.open(meta.cache);
 if(corruption==='missing')await cache.delete(coastalPaths[2]);
 else if(corruption==='metadata')await cache.put('/__skippercast-coastal.json',new Response(JSON.stringify(meta),{status:201,headers:{'X-SC-Saved-At':meta.saved_at}}));
 else {const original=await cache.match(coastalPaths[2]),body=await original.json();if(corruption==='shape')delete body.stations;if(corruption==='length')body.extra='corrupt';if(corruption==='clock')body.generatedAt='2025-01-01T00:00:00.000Z';await cache.put(coastalPaths[2],Response.json(body,{headers:{'X-SC-Saved-At':meta.saved_at}}));}
 await assert.rejects(dispatch(worker,get(coastalPaths[0])),/offline/,corruption);
 }
});
// #3871: charter catch rows are internal-only; a copy saved before the Worker withheld them never answers offline with them.
test('a coast snapshot saved before catch withholding answers offline without its catch rows; ocean and history as saved',async()=>{
 const base={schemaVersion:1,countyId:'slo',generatedAt:'2026-01-01T00:00:00.000Z'};
 const report=extra=>({...base,forecasts:[{id:'f1'}],observations:[],tides:[{t:'2026-01-01T00:00Z',v:3.1}],tideEvents:[{type:'high'}],alerts:[],sources:[{id:'noaa-tides'}],catches:[],visibility:{},...extra});
 const ocean={...base,currents:[{id:'c1'}],sources:[{id:'wcofs'}]},history={...base,stations:[{id:'s1'}],recentWindowDays:7};
 const seed=(worker,body)=>saveCoastalSnapshot({origin:ORIGIN,caches:worker.storage,fetcher:async url=>{const path=new URL(url).pathname;return Response.json(path.endsWith('/report')?body:path.endsWith('/ocean')?ocean:history);}});
 // Old pack -> new worker, no network: the pack was saved (by the page, before withholding) into the same Cache Storage
 // the updated worker then reads with every fetch failing.
 const before=[{catches:[{boat:'Fixture Before',fish:12}],catchStatus:'Fixture trips listed'},{catchContext:{trips:1}},{sources:[{id:'noaa-tides'},{id:'landing-reports'}]},{sources:[{id:'catches-morro-bay'},{id:'noaa-tides'}]},
  {catches:[{boat:'Fixture Before'}],catchContext:{trips:1},sources:[{id:'landing-reports'},{id:'noaa-tides'},{id:'catches-avila'}]}];
 for(const extra of before){const label=JSON.stringify(extra),old=loadWorker(),meta=await seed(old,report(extra));
  const worker=loadWorker();worker.context.caches=old.storage;worker.storage=old.storage;
  const answer=await dispatch(worker,get('/api/coast/report')),body=await answer.json();
  assert.equal(answer.headers.get('X-SC-Offline'),meta.saved_at,label);
  assert.deepEqual(body.catches,[],label);assert.equal('catchContext' in body,false,label);
  assert.deepEqual(body.sources,[{id:'noaa-tides'}],label);assert.equal(body.catchStatus,'No local charter reports are available for this area.',label);
  assert.deepEqual(body.tides,[{t:'2026-01-01T00:00Z',v:3.1}],label);assert.deepEqual(body.tideEvents,[{type:'high'}],label);assert.deepEqual(body.forecasts,[{id:'f1'}],label);
  assert.equal(body.generatedAt,base.generatedAt,label);assert.ok(!JSON.stringify(body).includes('Fixture Before'),label);
  const o=await dispatch(worker,get('/api/coast/ocean'));assert.equal(o.headers.get('X-SC-Offline'),meta.saved_at,label);assert.deepEqual(await o.json(),ocean,label);
  const h=await dispatch(worker,get('/api/coast/history'));assert.equal(h.headers.get('X-SC-Offline'),meta.saved_at,label);assert.deepEqual(await h.json(),history,label);
  // The stored bytes are not rewritten: the saved report still verifies against its recorded size on the next read.
  const again=await (await dispatch(worker,get('/api/coast/report'))).json();assert.deepEqual(again,body,label);
 }
 // A report whose catch material is not removable (trip rows under another name) refuses only the report.
 {const worker=loadWorker();await seed(worker,report({reports:[{boat:'Fixture Before'}]}));
  await assert.rejects(dispatch(worker,get('/api/coast/report')),/offline/);
  assert.deepEqual(await (await dispatch(worker,get('/api/coast/ocean'))).json(),ocean);assert.deepEqual(await (await dispatch(worker,get('/api/coast/history'))).json(),history);}
 const worker=loadWorker(),meta=await seed(worker,report({catchStatus:'No local charter reports are available for this area.'}));
 const response=await dispatch(worker,get('/api/coast/report')),body=await response.json();
 assert.equal(response.headers.get('X-SC-Offline'),meta.saved_at);assert.deepEqual(body.tides,[{t:'2026-01-01T00:00Z',v:3.1}]);assert.deepEqual(body.forecasts,[{id:'f1'}]);assert.deepEqual(body.catches,[]);
});
test('saved daily feeds, daily brief and region coast reports holding catch rows never answer offline, from sc-data or a pack',async()=>{
 const T='2026-11-27T12:00:00.000Z';
 const tainted={
  '/feeds/data/latest.json':{reports:[{boat:'Fixture Before'}],report_ports:['Morro Bay'],tides:{ok:true}},
  '/feeds/data/regions/morro-bay/history/2026-11-27.json':{reports:[],charter_reports:{stale:false},sources:{'catches-morro-bay':{}}},
  '/feeds/data/regions/morro-bay/latest.json':{reports:[],sources:{tides:{},grounds:{kind:'charter-reports'}}},
  '/feeds/conditions/regions/morro-bay/coast-report.json':{catches:[{boat:'Fixture Before'}],tides:[1]},
  '/api/daily?region=morro-bay&part=brief':{reports:[{boat:'Fixture Before'}]},
 };
 for(const cacheName of ['sc-data','sc-pack-morro-bay']){
  const worker=loadWorker(),cache=await worker.storage.open(cacheName);
  if(cacheName!=='sc-data')await cache.put(ORIGIN+'/__skippercast-pack.json',Response.json({schema_version:1,region_id:'morro-bay'}));
  for(const [path,body] of Object.entries(tainted)){await cache.put(ORIGIN+path,new Response(JSON.stringify(body),{headers:{'X-SC-Saved-At':T}}));
   await assert.rejects(dispatch(worker,get(path)),/offline/,cacheName+' '+path);}
  await cache.put(ORIGIN+'/feeds/data/latest.json',new Response('not json',{headers:{'X-SC-Saved-At':T}}));
  await assert.rejects(dispatch(worker,get('/feeds/data/latest.json')),/offline/,'unreadable copy at a catch key');
 }
 // Controls: the withheld shapes answer offline with their other data, and a non-catch key is not read by content.
 const worker=loadWorker(),cache=await worker.storage.open('sc-data');
 const withheld={
  '/feeds/data/regions/morro-bay/latest.json':{reports:[],report_ports:[],sources:{tides:{}},tides:{ok:true}},
  '/feeds/conditions/regions/morro-bay/coast-report.json':{catches:[],catchStatus:'No local charter reports are available for this area.',tides:[1],sources:[{id:'noaa-tides'}]},
  '/api/daily?region=morro-bay&part=brief':{reports:[],headline:'Calm'},
  '/feeds/conditions/morro-bay.json':{reports:[{note:'not a catch key'}]},
 };
 for(const [path,body] of Object.entries(withheld)){await cache.put(ORIGIN+path,new Response(JSON.stringify(body),{headers:{'X-SC-Saved-At':T}}));
  const response=await dispatch(worker,get(path));assert.equal(response.headers.get('X-SC-Offline'),T,path);assert.deepEqual(await response.json(),body,path);}
});
// AGE-5688: the files the site stopped shipping (boat names, charter catch reports). A phone that saved one earlier keeps
// its copy; a page saved with it (an old /map) still asks for it.
test('a boat or catch file saved before it was withheld is answered as not found, online and offline; the saved copy and other files stay',async()=>{
 const T='2026-11-27T12:00:00.000Z',files=[...WITHHELD_BOAT_ASSETS,...WITHHELD_CATCH_ASSETS].map(path=>'/'+path),pack='sc-pack-morro-bay-1';
 assert.deepEqual(files,['/data/ais-evidence.json','/data/commercial-ais-effort.geojson','/data/commercial-ais-metadata.json','/commercial-ais.html','/commercial-ais','/data/charter-grounds.json','/data/daily-evidence.json']);
 const old=loadWorker();
 await keep(old,pack,'/__skippercast-pack.json',T,{schema_version:1,region_id:'morro-bay',saved_at:T});
 for(const name of ['sc-data',pack])for(const path of [...files,files[0]+'?v=1','/data/regulations.json','/data/coasts.json'])await keep(old,name,path,T,'Fixture Boat '+path);
 const saved=async()=>Promise.all(['sc-data',pack].map(async name=>(await (await old.storage.open(name)).keys()).map(r=>r.url))),before=await saved();
 for(const [label,network] of [['offline',undefined],['online, a stale 200',()=>new Response('Fixture Boat')],['online, gone',()=>new Response('',{status:404})]]){
  const worker=loadWorker({network});worker.context.caches=old.storage;worker.storage=old.storage;
  // The page's own read, the address opened in a tab, and a part of the file: the browser's HTTP cache can hold it for all three.
  for(const path of files)for(const url of [path,path+'?v=1',path+'?v=2'])for(const request of [get(url),nav(url),ranged(ORIGIN+url,'bytes=0-9')]){
   const answer=await dispatch(worker,request),what=`${label} ${url} ${request.mode} ${request.headers.get('range')}`;
   assert.equal(answer?.status,404,what);assert.equal(await answer.text(),'',what);
  }
  assert.deepEqual(worker.calls,[],`${label}: nothing is fetched`);
  assert.deepEqual(worker.messages,[],`${label}: the page is not told saved data is on screen`);
 }
 assert.deepEqual(await saved(),before,'nothing saved is removed or added');
 // Controls: the unnamed files beside them still answer from the same pack, and a longer name is another file.
 const worker=loadWorker();worker.context.caches=old.storage;worker.storage=old.storage;
 for(const path of ['/data/regulations.json','/data/coasts.json']){const answer=await dispatch(worker,get(path));
  assert.equal(await answer.text(),'Fixture Boat '+path);assert.equal(answer.headers.get('X-SC-Offline'),T);}
 await assert.rejects(dispatch(worker,get(files[0]+'.bak')),/offline/);
});
test('a catch key skips the browser HTTP cache, and a network answer still holding catch rows never reaches the page or the offline store',async()=>{
 // The browser HTTP cache is modelled by the stub: a default fetch gets the copy fetched before withholding (still fresh
 // under max-age=300), a no-store fetch reaches the Worker, which withholds.
 const before={catches:[{boat:'Fixture Before'}],tides:[1]},after={catches:[],catchStatus:'No local charter reports are available for this area.',tides:[1]};
 const keys=['/feeds/conditions/regions/morro-bay/coast-report.json','/feeds/data/latest.json','/feeds/data/regions/morro-bay/history/2026-11-27.json','/api/daily'];
 const seen=[];
 const worker=loadWorker({network:request=>{seen.push([new URL(request.url).pathname,request.cache]);return Response.json(request.cache==='no-store'?after:before);}});
 for(const path of keys){const response=await dispatch(worker,get(path));assert.deepEqual(await response.json(),after,path);}
 assert.deepEqual(seen.map(([,mode])=>mode),keys.map(()=>'no-store'));
 const cache=await worker.storage.open('sc-data');
 for(const path of keys){const saved=await cache.match(ORIGIN+path);assert.ok(saved,path);assert.deepEqual(await saved.json(),after,path);}
 // A network answer that still holds catch rows (an intermediary copy) never reaches the caller: with no saved copy the
 // fetch fails; with a saved catch-free copy that copy answers. Neither case saves the catch-bearing answer.
 const rows=body=>(Array.isArray(body.catches)?body.catches.length:0)+(Array.isArray(body.reports)?body.reports.length:0);
 for(const path of keys){
  const tainted=loadWorker({network:()=>Response.json({...before,reports:[{boat:'Fixture Before'}]})});
  await assert.rejects(dispatch(tainted,get(path)),/Catch rows withheld/,path);
  assert.equal(await (await tainted.storage.open('sc-data')).match(ORIGIN+path),undefined,'a catch-bearing answer is not saved: '+path);
  const T='2026-11-28T12:00:00.000Z',fallback=loadWorker({network:()=>Response.json(before)});
  await (await fallback.storage.open('sc-data')).put(ORIGIN+path,new Response(JSON.stringify(after),{headers:{'X-SC-Saved-At':T}}));
  const answer=await dispatch(fallback,get(path)),body=await answer.json();
  assert.equal(rows(body),0,path);assert.deepEqual(body,after,path);assert.equal(answer.headers.get('X-SC-Offline'),T,path);
  assert.deepEqual(await (await (await fallback.storage.open('sc-data')).match(ORIGIN+path)).json(),after,'saved copy kept: '+path);
 }
 // The coast report API: no browser HTTP cache, and a catch-bearing answer is refused (no snapshot saved -> the fetch fails).
 const coastSeen=[];const coast=loadWorker({network:request=>{coastSeen.push(request.cache);return Response.json(request.cache==='no-store'?{...after,schemaVersion:1}:before);}});
 assert.equal(rows(await (await dispatch(coast,get('/api/coast/report'))).json()),0);assert.deepEqual(coastSeen,['no-store']);
 await assert.rejects(dispatch(loadWorker({network:()=>Response.json(before)}),get('/api/coast/report')),/Catch rows withheld/);
 // Error answers keep their status (a missing history date stays a 404, not a failed fetch).
 const missing=await dispatch(loadWorker({network:()=>Response.json({error:'not found'},{status:404})}),get(keys[2]));assert.equal(missing.status,404);
 // Control: a non-catch data key keeps the default fetch and is saved as before.
 const control=[];const plain=loadWorker({network:request=>{control.push(request.cache);return Response.json({tides:[1],reports:[{note:'not a catch key'}]});}});
 await dispatch(plain,get('/feeds/conditions/morro-bay.json'));
 assert.deepEqual(control,['default']);assert.ok(await (await plain.storage.open('sc-data')).match(ORIGIN+'/feeds/conditions/morro-bay.json'));
});

// FE-51: a pack saved from the v2 app also holds the app's page, its hashed files and the basemap byte ranges.
const ARCHIVE = ORIGIN + '/feeds/tiles/basemap/ca-coast-20261008.pmtiles';
const ranged = (url, range) => new Request(url, {headers: {Range: range}});
async function v2Pack(worker) {
  await commit(worker, 'sc-pack-morro-bay-2', 'morro-bay');
  const pack = await worker.storage.open('sc-pack-morro-bay-2'), at = {'X-SC-Saved-At': '2026-10-09T01:00:00.000Z'};
  await pack.put(ORIGIN + '/map', new Response('v2 page', {headers: {...at, 'Content-Type': 'text/html'}}));
  await pack.put(ORIGIN + '/assets/app.0123456789.js', new Response('v2 code', {headers: at}));
  await pack.put(ORIGIN + '/basemap/glyphs/dm-sans-medium/0-255.pbf', new Response('glyphs', {headers: at}));
  await pack.put(basemapRangeKey(ARCHIVE, 'bytes=0-16383'), new Response('header', {headers: {...at, 'Content-Range': 'bytes 0-16383/189085436', ETag: '"e"'}}));
}

test('basemap byte ranges route by archive and Range header only; the page and the worker derive one key', () => {
  const {context} = loadWorker();
  const route = request => context.routeFor(request, ORIGIN);
  assert.equal(route(ranged(ARCHIVE, 'bytes=0-16383')), 'basemap');
  assert.equal(context.basemapKey(ranged(ARCHIVE, 'bytes=16384-20000')), basemapRangeKey(ARCHIVE, 'bytes=16384-20000'));
  for (const request of [ranged(ARCHIVE + '?v=1', 'bytes=0-1'), ranged(ARCHIVE, 'bytes=0-'), ranged(ORIGIN + '/feeds/tiles/seafloor/seafloor-morro-bay.pmtiles', 'bytes=0-1'),
    ranged('https://other.test/feeds/tiles/basemap/ca-coast-20261008.pmtiles', 'bytes=0-1'), new Request(ARCHIVE, {method: 'HEAD', headers: {Range: 'bytes=0-1'}})])
    assert.equal(route(request), null, request.url);
});

test('offline, a v2 pack opens the app: its page at /map, hashed files, glyphs and basemap ranges, marked with the saved time', async () => {
  let online = true;
  const worker = loadWorker({network: request => { if (!online) throw new TypeError('offline'); return new Response('live', {status: request.headers.has('range') ? 206 : 200}); }});
  await v2Pack(worker);
  assert.equal(await (await dispatch(worker, ranged(ARCHIVE, 'bytes=0-16383'))).text(), 'live', 'network first');
  online = false;
  const page = await dispatch(worker, nav('/map?ui=v2&region=morro-bay#export'));
  assert.equal(await page.text(), 'v2 page');
  assert.equal(page.headers.get('X-SC-Offline'), '2026-10-09T01:00:00.000Z');
  assert.equal(await (await dispatch(worker, get('/assets/app.0123456789.js'))).text(), 'v2 code');
  assert.equal(await (await dispatch(worker, get('/basemap/glyphs/dm-sans-medium/0-255.pbf'))).text(), 'glyphs');
  const range = await dispatch(worker, ranged(ARCHIVE, 'bytes=0-16383'));
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('Content-Range'), 'bytes 0-16383/189085436');
  assert.equal(range.headers.get('ETag'), '"e"');
  assert.equal(await range.text(), 'header');
  await assert.rejects(dispatch(worker, ranged(ARCHIVE, 'bytes=16384-20000')), /offline/, 'an unsaved range still fails');
  await assert.rejects(dispatch(worker, get('/assets/other.0123456789.js')), /offline/);
});

test('offline_conditions_uses_committed_map_pack: the Conditions shortcut opens from a saved /map page by path, query ignored (SC2252-15)', async () => {
  const worker = loadWorker();
  // Unsaved, and saved but never committed: the shortcut refuses as /map does.
  await assert.rejects(dispatch(worker, nav('/map?view=conditions')), /offline/);
  await (await worker.storage.open('sc-pack-morro-bay-1')).put(ORIGIN + '/map', new Response('unfinished page', {headers: {'X-SC-Saved-At': T0}}));
  await assert.rejects(dispatch(worker, nav('/map?view=conditions')), /offline/, 'an unfinished pack never answers');
  await v2Pack(worker);
  // A browser never sends the fragment, so the planner shortcut's navigation is plain /map.
  for (const path of ['/map?view=conditions', '/map?view=conditions&region=morro-bay&port=morro-bay', '/map']) {
    const page = await dispatch(worker, nav(path));
    assert.equal(await page.text(), 'v2 page', path);
    assert.equal(page.headers.get('X-SC-Offline'), '2026-10-09T01:00:00.000Z', `${path}: marked with the saved time`);
  }
});

test('without a v2 pack the v1 offline answers are unchanged: /map and unsaved files fail, / opens the v1 shell', async () => {
  const worker = loadWorker();
  await (await worker.storage.open('sc-shell-dev')).put(ORIGIN + '/', new Response('v1 shell'));
  await assert.rejects(dispatch(worker, nav('/map?ui=v2')), /offline/);
  await assert.rejects(dispatch(worker, get('/basemap/glyphs/dm-sans-medium/0-255.pbf')), /offline/);
  assert.equal(await (await dispatch(worker, nav('/?region=morro-bay'))).text(), 'v1 shell');
  await v2Pack(worker);
  assert.equal(await (await dispatch(worker, nav('/?region=morro-bay'))).text(), 'v1 shell', 'a v2 pack never answers for the v1 shell');
});

// SC1938-01 (plan docs/plans/offline-ocean-coverage.md D8; tests 11, 13, 20): offline, a region's habitat manifest comes from
// its committed pack unless a newer sc-data copy is complete for every layer the pack saved. Manifests and caches are synthetic.
const REGION = 'test-coast', FEED = '/feeds/conditions/regions/', MANIFEST = `${FEED}${REGION}/habitat-dynamics.json`;
const SST = 'sst-analysis', WCOFS = 'wcofs-surface-forecast';
const T0 = '2026-10-19T10:00:00.000Z', T1 = '2026-10-20T10:00:00.000Z', T2 = '2026-10-21T10:00:00.000Z';
const tileName = (layer, tag, k) => `habitat-tiles/${layer}-${tag}-${k}.json`;
/** A manifest in the pipeline's shape (only what the worker reads): `layers` maps a layer id to its tile count. */
const manifestBody = (tag, layers, {status = 'ok', pad = 0} = {}) => ({schema_version: 1, region_id: REGION, tag, pad: 'x'.repeat(pad),
  layers: Object.fromEntries(Object.entries(layers).map(([id, n]) => [id, {id, status, tiles: Array.from({length: n}, (_, k) => ({path: tileName(id, tag, k)}))}]))});
const keep = (worker, cache, path, at, body) => worker.storage.open(cache).then(c => c.put(ORIGIN + path, new Response(typeof body === 'string' ? body : JSON.stringify(body), {headers: {'X-SC-Saved-At': at}})));
const commit = (worker, cache, region = REGION) => keep(worker, cache, '/__skippercast-pack.json', T1, {schema_version: 1, region_id: region});
async function keepTiles(worker, cache, tag, layers, at, region = REGION) {
  for (const [id, n] of Object.entries(layers)) for (let k = 0; k < n; k++) await keep(worker, cache, `${FEED}${region}/${tileName(id, tag, k)}`, at, `tile ${id} ${k}`);
}
/**
 * Offline manifest request with a committed pack (manifest `pack`, its tiles `packTiles`) and sc-data (manifest `data`, its tiles
 * `dataTiles`), each saved at the given time. Resolves to the tag of the manifest the worker answered with, or null for a failure.
 */
async function answer({pack, data, packTiles = pack, dataTiles = {}, packAt = T1, dataAt = T2, packBody = null, dataBody = null, packOptions, dataOptions, setup} = {}) {
  const worker = loadWorker();
  if (pack || packBody) { await commit(worker, 'sc-pack-test-coast-1'); await keep(worker, 'sc-pack-test-coast-1', MANIFEST, packAt, packBody ?? manifestBody('pack', pack, packOptions)); await keepTiles(worker, 'sc-pack-test-coast-1', 'pack', packTiles || {}, packAt); }
  if (data || dataBody) { await keep(worker, 'sc-data', MANIFEST, dataAt, dataBody ?? manifestBody('data', data, dataOptions)); await keepTiles(worker, 'sc-data', 'data', dataTiles, dataAt); }
  await setup?.(worker);
  const response = await dispatch(worker, get(MANIFEST)).catch(() => null);
  if (!response) return null;
  const saved = await response.text(), tag = saved.startsWith('{') ? JSON.parse(saved).tag : saved;
  assert.equal(response.headers.get('X-SC-Offline'), tag === 'pack' ? packAt : dataAt, 'marked with the saved time of the copy it answers with');
  return tag;
}
const BOTH = {[SST]: 2, [WCOFS]: 2};

test('isOceanKey: the worker\'s copy and the module\'s agree on every URL', async () => {
  const {isOceanKey} = await import('../dist/offline-core.js');
  const {context} = loadWorker(), region = `${ORIGIN}${FEED}a`;
  const table = [[`${region}/habitat-dynamics.json`, true], [`${region}/habitat-dynamics.json?v=3`, true], [`${region}/habitat-tiles/sst-analysis-0-0-0123456789abcdef.json`, true],
    [`${region}/habitat-tiles/x`, true], [`${region}/habitat-tiles/`, false], [`${region}/habitat-tiles`, false], [`${region}/habitat-tiles/a/b.json`, false],
    [`${region}/habitat-tiles/../habitat-dynamics.json`, true], [`${region}/habitat-tiles/../../b/habitat-tiles/x`, true], [`${region}/../../../x.json`, false],
    [`${ORIGIN}${FEED}A/habitat-dynamics.json`, false], [`${ORIGIN}${FEED}${'a'.repeat(65)}/habitat-dynamics.json`, false], [`${region}/habitat-dynamics.json.bak`, false],
    [`${ORIGIN}/regions/x/habitat-dynamics.json`, false], [`https://other.test${FEED}a/habitat-dynamics.json`, false], [`${ORIGIN}/feeds/tiles/seafloor/x.pmtiles`, false],
    [`${ORIGIN}/api/habitat?region=a`, false], ['not a url', false], ['', false]];
  for (const [url, want] of table) {
    assert.equal(isOceanKey(url, ORIGIN), want, `module: ${url}`);
    assert.equal(context.isOceanKey(url, ORIGIN), want, `worker: ${url}`);
  }
  assert.equal(context.isOceanKey(`${region}/habitat-dynamics.json`, 'https://other.test'), false, 'the origin must match the one given');
  assert.equal(isOceanKey(`${region}/habitat-dynamics.json`, undefined), false);
  assert.equal(context.isOceanKey(`${region}/habitat-dynamics.json`, undefined), false);
});

test('D8 (a): a pack that saved both layers beats a newer sc-data manifest whose tiles were never cached', async () => {
  assert.equal(await answer({pack: BOTH, data: BOTH}), 'pack');
  assert.equal(await answer({pack: BOTH, data: BOTH, dataTiles: {[SST]: 2}}), 'pack', 'a layer with only some tiles cached is not complete');
});

test('D8 (b): a newer sc-data copy complete for every layer the pack saved replaces it', async () => {
  assert.equal(await answer({pack: {[SST]: 2}, data: BOTH, dataTiles: BOTH}), 'data');
  assert.equal(await answer({pack: BOTH, data: BOTH, packTiles: {[SST]: 2}, dataTiles: BOTH}), 'data', 'a layer the pack failed to save does not hold it back');
  assert.equal(await answer({pack: BOTH, data: BOTH, dataTiles: BOTH}), 'data', 'equal coverage, newer copy');
  assert.equal(await answer({pack: BOTH, data: {[SST]: 2, [WCOFS]: 2}, dataTiles: BOTH, dataOptions: {status: 'retained'}}), 'data', 'retained counts as ok');
});

test('D8 (c): when the sets do not contain each other the pack wins', async () => {
  assert.equal(await answer({pack: {[SST]: 2, [WCOFS]: 2}, packTiles: {[SST]: 2}, data: BOTH, dataTiles: {[WCOFS]: 2}}), 'pack');
});

test('D8 (d): a pack that saved no layer gives way to any newer sc-data copy (today\'s newest-wins)', async () => {
  assert.equal(await answer({pack: BOTH, packTiles: {}, data: BOTH}), 'data');
  assert.equal(await answer({pack: BOTH, packTiles: {}, data: {}}), 'data');
  assert.equal(await answer({pack: {[SST]: 0}, data: BOTH}), 'data', 'a layer that lists no tile is not saved');
});

test('D8 (e): an older or equally old sc-data copy never replaces the pack', async () => {
  assert.equal(await answer({pack: BOTH, data: BOTH, dataTiles: BOTH, dataAt: T0}), 'pack');
  assert.equal(await answer({pack: BOTH, data: BOTH, dataTiles: BOTH, dataAt: T1}), 'pack');
  assert.equal(await answer({pack: BOTH, packTiles: {}, data: BOTH, dataAt: T0}), 'pack', 'even when the pack saved no layer');
});

test('D8 (f): a pack cache without PACK_META (a save in progress) is not a candidate, and its tiles count for nothing', async () => {
  const unfinished = async worker => { await keep(worker, 'sc-pack-test-coast-2', MANIFEST, '2026-10-22T10:00:00.000Z', manifestBody('half', BOTH)); await keepTiles(worker, 'sc-pack-test-coast-2', 'half', BOTH, T2); };
  assert.equal(await answer({pack: BOTH, setup: unfinished}), 'pack', 'the committed pack answers, not the newer unfinished one');
  assert.equal(await answer({data: BOTH, setup: unfinished}), 'data', 'only sc-data is a candidate');
  assert.equal(await answer({setup: unfinished}), null, 'nothing else is saved: the failure is not hidden');
  const tilesOnlyThere = async worker => { await keepTiles(worker, 'sc-pack-test-coast-2', 'data', BOTH, T2); };
  assert.equal(await answer({pack: BOTH, data: BOTH, setup: tilesOnlyThere}), 'pack', 'sc-data tiles held only by an unfinished pack are missing');
  const committed = async worker => { await commit(worker, 'sc-pack-test-coast-2'); await keepTiles(worker, 'sc-pack-test-coast-2', 'data', BOTH, T2); };
  assert.equal(await answer({pack: BOTH, data: BOTH, setup: committed}), 'data', 'the same tiles in a committed pack do count');
  const garbage = async worker => { await keep(worker, 'sc-pack-test-coast-2', '/__skippercast-pack.json', T1, 'not json'); await keep(worker, 'sc-pack-test-coast-2', MANIFEST, T2, manifestBody('junk', BOTH)); };
  assert.equal(await answer({pack: BOTH, setup: garbage}), 'pack', 'a meta that does not parse commits nothing');
});

test('D8 (g): an unparsable, over-1-MiB or wrongly shaped candidate counts as no layers', async () => {
  const pad = 1024 * 1024;
  assert.equal(await answer({pack: {[SST]: 2}, data: BOTH, dataTiles: BOTH, dataBody: 'not json'}), 'pack', 'unparsable sc-data copy');
  assert.equal(await answer({pack: {[SST]: 2}, data: BOTH, dataTiles: BOTH, dataBody: '{"layers":null}'}), 'pack', 'no layers object');
  assert.equal(await answer({pack: {[SST]: 2}, data: BOTH, dataTiles: BOTH, dataOptions: {pad}}), 'pack', 'over 1 MiB');
  assert.equal(await answer({pack: BOTH, data: BOTH, dataTiles: BOTH, packOptions: {pad}}), 'data', 'an over-1-MiB pack copy saved nothing');
  assert.equal(await answer({packBody: 'not json', data: BOTH, dataTiles: BOTH}), 'data', 'an unparsable pack copy saved nothing');
  assert.equal(await answer({pack: BOTH, data: BOTH, dataTiles: BOTH, dataOptions: {status: 'stale'}}), 'pack', 'a layer that is not ok or retained is not complete');
  const under = await answer({pack: {[SST]: 2}, data: BOTH, dataTiles: BOTH, dataOptions: {pad: pad - 1000}});
  assert.equal(under, 'data', 'a manifest under the limit is read');
});

test('D8: a manifest tile path that leaves the region folder counts as missing, never present', async () => {
  const escape = path => async worker => {
    const copy = manifestBody('data', {[SST]: 1});
    copy.layers[SST].tiles = [{path}];
    await keep(worker, 'sc-data', MANIFEST, T2, copy);
    let target = null;
    try { target = new URL(path, ORIGIN + MANIFEST); } catch {}
    // Whatever the path points at is stored, in sc-data and the pack, so only the folder rule can refuse it.
    if (target && target.pathname !== MANIFEST) for (const cache of ['sc-data', 'sc-pack-test-coast-1']) await (await worker.storage.open(cache)).put(target.href, new Response('present', {headers: {'X-SC-Saved-At': T2}}));
  };
  for (const path of ['../other/habitat-tiles/x.json', 'habitat-tiles/../../other/habitat-tiles/x.json', '/feeds/conditions/regions/other/habitat-tiles/x.json', 'https://evil.test/feeds/conditions/regions/test-coast/habitat-tiles/x.json',
    'habitat-tiles/x.json?v=2', '../test-coast/habitat-dynamics.json', 'habitat-tiles/sub/x.json', 'habitat-tiles/', 'http://[bad', ''])
    assert.equal(await answer({pack: {[SST]: 2}, setup: escape(path)}), 'pack', path);
  const sound = async worker => { const copy = manifestBody('data', {[SST]: 1}); await keep(worker, 'sc-data', MANIFEST, T2, copy); await keepTiles(worker, 'sc-data', 'data', {[SST]: 1}, T2); };
  assert.equal(await answer({pack: {[SST]: 2}, setup: sound}), 'data', 'the same shape with a path inside the folder is complete');
  const missingPath = async worker => { const copy = manifestBody('data', {[SST]: 1}); copy.layers[SST].tiles = [{}, null, 7]; await keep(worker, 'sc-data', MANIFEST, T2, copy); };
  assert.equal(await answer({pack: {[SST]: 2}, setup: missingPath}), 'pack', 'tile records without a path');
});

test('D8: only the requested region\'s committed pack is a candidate', async () => {
  const worker = loadWorker();
  await commit(worker, 'sc-pack-test-coast-1');
  await keep(worker, 'sc-pack-test-coast-1', MANIFEST, T0, manifestBody('mine', BOTH));
  await commit(worker, 'sc-pack-test-coast-extra-1', 'test-coast-extra');
  await keep(worker, 'sc-pack-test-coast-extra-1', MANIFEST, T1, manifestBody('other', BOTH));
  const response = await dispatch(worker, get(MANIFEST));
  assert.equal((await response.json()).tag, 'mine', 'a newer copy in another region\'s pack is ignored, though its cache name starts with this region\'s');
  assert.equal(response.headers.get('X-SC-Offline'), T0);
  const other = loadWorker();
  await commit(other, 'sc-pack-test-coast-extra-1', 'test-coast-extra');
  await keep(other, 'sc-pack-test-coast-extra-1', MANIFEST, T1, manifestBody('other', BOTH));
  await assert.rejects(dispatch(other, get(MANIFEST)), /offline/, 'another region\'s pack alone answers nothing');
  await keep(other, 'sc-data', MANIFEST, T0, manifestBody('data', BOTH));
  assert.equal((await (await dispatch(other, get(MANIFEST))).json()).tag, 'data', 'an older sc-data copy is still the only candidate');
});

test('D8: of two committed packs of one region, the newer copy is the pack candidate', async () => {
  const worker = loadWorker();
  for (const [name, tag, at] of [['sc-pack-test-coast-1', 'old', T0], ['sc-pack-test-coast-2', 'new', T1]]) { await commit(worker, name); await keep(worker, name, MANIFEST, at, manifestBody(tag, BOTH)); }
  assert.equal((await (await dispatch(worker, get(MANIFEST))).json()).tag, 'new');
});

// RF1920-14: pack metadata is admitted only with numeric schema_version 1 and a truthy region owner, checked on every lookup.
const META = '/__skippercast-pack.json', PACK1 = 'sc-pack-test-coast-1', PACK2 = 'sc-pack-test-coast-2';
const setMeta = (worker, cache, body) => keep(worker, cache, META, T1, body);
const UNSUPPORTED = [['empty', ''], ['malformed', '{"region_id":'], ['null', 'null'], ['{}', {}], ['no version', {region_id: REGION}], ['schema 2', {schema_version: 2, region_id: REGION}],
  ['schema "1"', {schema_version: '1', region_id: REGION}], ['schema true', {schema_version: true, region_id: REGION}], ['schema 0', {schema_version: 0, region_id: REGION}],
  ['schema 1 without owner', {schema_version: 1}], ['schema 1 empty owner', {schema_version: 1, region_id: ''}]];

test('habitat_pack_requires_numeric_schema_one', async () => {
  for (const [label, body] of UNSUPPORTED) {
    const bad = worker => setMeta(worker, PACK1, body);
    assert.equal(await answer({pack: BOTH, setup: bad}), null, `${label}: the pack alone answers nothing`);
    assert.equal(await answer({pack: BOTH, data: {}, dataAt: T0, setup: bad}), 'data', `${label}: only sc-data answers`);
  }
  assert.equal(await answer({pack: BOTH, setup: worker => setMeta(worker, PACK1, {schema_version: 1, region_id: REGION})}), 'pack', 'control: schema 1 answers with its saved-at time');
});

test('invalid_habitat_pack_cannot_shadow_valid_candidates', async () => {
  for (const [label, body] of UNSUPPORTED) {
    const newerInvalid = async worker => { await commit(worker, PACK2); await keep(worker, PACK2, MANIFEST, T2, manifestBody('invalid', BOTH)); await setMeta(worker, PACK2, body); };
    assert.equal(await answer({pack: BOTH, setup: newerInvalid}), 'pack', `${label}: a newer invalid pack does not replace the valid one`);
  }
  const wrongRegion = async worker => { await commit(worker, PACK2, 'test-coast-extra'); await keep(worker, PACK2, MANIFEST, T2, manifestBody('other', BOTH)); };
  assert.equal(await answer({pack: BOTH, setup: wrongRegion}), 'pack', 'valid wrong-region metadata still supplies nothing');
});

test('invalid_pack_tiles_do_not_complete_newer_habitat_data', async () => {
  for (const [label, body] of UNSUPPORTED) {
    const tilesInInvalid = async worker => { await keepTiles(worker, PACK2, 'data', BOTH, T2); await setMeta(worker, PACK2, body); };
    assert.equal(await answer({pack: BOTH, data: BOTH, setup: tilesInInvalid}), 'pack', `${label}: tiles held by an invalid pack are missing`);
  }
  const otherRegion = schema_version => async worker => { await keepTiles(worker, PACK2, 'data', BOTH, T2); await setMeta(worker, PACK2, {schema_version, region_id: 'test-coast-extra'}); };
  assert.equal(await answer({pack: BOTH, data: BOTH, setup: otherRegion(2)}), 'pack', 'invalid other-region pack tiles are missing');
  assert.equal(await answer({pack: BOTH, data: BOTH, setup: otherRegion(1)}), 'data', 'valid other-region pack tiles still count (existing cross-pack policy)');
});

test('habitat_pack_commit_admission_is_rechecked', async () => {
  const worker = loadWorker();
  await commit(worker, PACK1);
  await keep(worker, PACK1, MANIFEST, T0, manifestBody('old', BOTH)); await keepTiles(worker, PACK1, 'old', BOTH, T0);
  await keep(worker, 'sc-data', MANIFEST, T2, manifestBody('data', BOTH));
  await keepTiles(worker, PACK2, 'data', BOTH, T2); await setMeta(worker, PACK2, {schema_version: 2, region_id: REGION});
  const seen = async () => { const r = await dispatch(worker, get(MANIFEST)); return `${(await r.json()).tag} ${r.headers.get('X-SC-Offline')}`; };
  assert.equal(await seen(), `old ${T0}`, 'invalid: its tiles do not complete the newer data');
  await setMeta(worker, PACK2, {schema_version: 1, region_id: REGION});
  assert.equal(await seen(), `data ${T2}`, 'valid: takes effect on the next fetch');
  await setMeta(worker, PACK2, {schema_version: '1', region_id: REGION});
  assert.equal(await seen(), `old ${T0}`, 'revoked: takes effect immediately');
  await setMeta(worker, PACK1, {schema_version: 2, region_id: REGION});
  assert.equal(await seen(), `data ${T2}`, 'the old pack itself, once invalid, no longer holds the data back');
});

test('plan test 13: with no pack, offline manifests, tiles and failures are as before', async () => {
  let online = true;
  const worker = loadWorker({network: request => { if (!online) throw new TypeError('Failed to fetch'); return new URL(request.url).pathname.endsWith('.json') && request.url.includes('habitat-dynamics') ? Response.json(manifestBody('live', BOTH)) : new Response('tile'); }});
  assert.equal((await (await dispatch(worker, get(MANIFEST))).json()).tag, 'live');
  assert.equal(await (await dispatch(worker, get(`${FEED}${REGION}/${tileName(SST, 'live', 0)}`))).text(), 'tile');
  online = false;
  const manifest = await dispatch(worker, get(MANIFEST));
  assert.equal((await manifest.json()).tag, 'live', 'sc-data alone answers, with no tiles required');
  assert.ok(manifest.headers.get('X-SC-Offline'));
  assert.equal(await (await dispatch(worker, get(`${FEED}${REGION}/${tileName(SST, 'live', 0)}`))).text(), 'tile');
  await assert.rejects(dispatch(worker, get(`${FEED}other/habitat-dynamics.json`)), /Failed to fetch/, 'nothing saved: the failure is not hidden');
  await assert.rejects(dispatch(worker, get(`${FEED}${REGION}/${tileName(SST, 'live', 9)}`)), /Failed to fetch/);
  assert.deepEqual(JSON.parse(JSON.stringify(worker.messages.at(-1))).type, 'skippercast-offline');
});

// Plan test 12, read side (docs/plans/offline-ocean-coverage-status.md R3): the worker's offline manifest answer goes through the
// real layer readers. A committed pack saved Water temp (SST bodies present) and listed eligible WCOFS without its bodies; online,
// a newer publication's manifest then reached sc-data with none of its tiles. Bug caught: a worker that answers the manifest
// newest-wins hands the readers SST tile keys nobody saved, so Water temp reads as "not saved for offline" although the pack
// holds a drawable analysis; and Currents must not draw from tiles that were never saved.
const OCEAN_NOW = new Date('2026-10-16T12:00:00Z'), OCEAN_TZ = 'America/Los_Angeles';
/** One publication's manifest of a drawable SST analysis and an eligible WCOFS forecast (bodies in `sst.tiles` only). */
function ocean({sampleAt = '2026-10-15T12:00:00Z', hours = 0} = {}) {
  const sst = sstFeed({region: REGION, sampleAt}), shift = t => new Date(Date.parse(t) + hours * 3_600_000).toISOString();
  const currents = wcofsFeed({region: REGION, times: ['2026-10-16T09:00:00Z', '2026-10-16T12:00:00Z', '2026-10-16T15:00:00Z'].map(t => Date.parse(shift(t)) / 1000),
    grids: [{bounds: [-121.02, 35.0, -120.86, 35.2], cells: [[35.1, -120.94]]}], flow: () => [0.3, -0.4],
    issuedAt: shift('2026-10-16T03:00:00Z'), retrievedAt: shift('2026-10-16T11:50:00Z')});
  return {sst, manifest: {...sst.manifest, layers: {...sst.manifest.layers, ...currents.manifest.layers}, sources: {...sst.manifest.sources, ...currents.manifest.sources}}};
}
const tilePaths = manifest => Object.values(manifest.layers).flatMap(l => l.tiles.map(t => t.path));

/** Online, the worker sees `newer`'s manifest (only that request); then offline the real readers fetch through the worker. */
async function readOfflineAfter(newer, pack) {
  let online = true;
  const worker = loadWorker({network: () => { if (!online) throw new TypeError('Failed to fetch'); return Response.json(newer.manifest); }});
  if (pack) {
    await commit(worker, 'sc-pack-test-coast-1');
    await keep(worker, 'sc-pack-test-coast-1', MANIFEST, T1, pack.manifest);
    // The exact tile bytes the manifest pins, so the readers' length and SHA-256 checks still decide.
    for (const t of pack.sst.tiles) await keep(worker, 'sc-pack-test-coast-1', `${FEED}${REGION}/${t.record.path}`, T1, t.bytes.toString('utf8'));
  }
  await dispatch(worker, get(MANIFEST));
  const recent = await worker.storage.open('sc-data');
  assert.deepEqual(worker.calls, [ORIGIN + MANIFEST], 'online, only the newer manifest was fetched');
  assert.deepEqual((await recent.keys()).map(r => r.url), [ORIGIN + MANIFEST], 'none of the newer tiles is in recent data');
  const recentAt = (await recent.match(MANIFEST)).headers.get('X-SC-Saved-At');
  assert.ok(recentAt > T1, 'the recent copy is newer than the pack');
  online = false;
  const stamps = new Map();
  const fetchFn = async url => { const response = await dispatch(worker, get(url)); stamps.set(url, response.headers.get('X-SC-Offline')); return response; };
  const options = {fetchFn, page: ORIGIN + '/map', now: OCEAN_NOW};
  return {recentAt, stamps, sst: await regionalSST(REGION, options), currents: await regionalCurrents(REGION, options)};
}

test('plan test 12 (read side): offline after a newer incomplete manifest, the pack\'s Water temp draws and Currents shows not saved', async () => {
  const pack = ocean(), newer = ocean({sampleAt: '2026-10-16T12:00:00Z', hours: 6});
  assert.ok(tilePaths(newer.manifest).every(p => !tilePaths(pack.manifest).includes(p)), 'the newer publication names other tile keys');

  const got = await readOfflineAfter(newer, pack);
  assert.equal(got.sst.state, 'ready', 'Water temp reads the pack\'s saved analysis');
  const water = regionalStatus(true, got.sst, OCEAN_NOW, OCEAN_NOW, OCEAN_TZ, true);
  assert.ok(water.drawn, 'Water temp draws');
  assert.equal(water.note, 'analysis Oct 15 · 24 h old');
  assert.equal(water.drawn.sst.analysedAt, '2026-10-15T12:00:00.000Z', 'the pack\'s analysis, not the newer one');
  assert.equal(got.stamps.get(ORIGIN + MANIFEST), T1, 'the readers got the pack\'s manifest, marked with its saved time');
  for (const t of pack.sst.tiles) assert.equal(got.stamps.get(`${ORIGIN}${FEED}${REGION}/${t.record.path}`), T1, 'each SST tile came from the pack');
  assert.deepEqual(got.currents, {state: 'error', network: true});
  const currents = regionalCurrentsStatus('wcofs', got.currents, OCEAN_NOW, OCEAN_NOW, OCEAN_TZ, true);
  assert.deepEqual([currents.note, currents.reason, currents.drawn], ['not saved for offline', TILES_NOT_SAVED, null]);

  // What newest-wins would serve: the recent copy alone (no pack) gives the readers tile keys that were never saved.
  const alone = await readOfflineAfter(newer, null);
  assert.equal(alone.stamps.get(ORIGIN + MANIFEST), alone.recentAt);
  assert.deepEqual(alone.sst, {state: 'error', network: true});
  const missing = regionalStatus(true, alone.sst, OCEAN_NOW, OCEAN_NOW, OCEAN_TZ, true);
  assert.deepEqual([missing.note, missing.drawn], ['not saved for offline', null]);
});

test('a pre-update tab cannot prune a verified pack by saving with the old writer', async () => {
  const path = '/regions/' + REGION + '/region.json', key = '/__skippercast-pack.json';
  const old = {credentials: 'omit', cache: 'no-cache'};
  let answer = {id: REGION, chart_files: ['depth-contours.geojson', 'depth-contours-overview.geojson']};
  const w = loadWorker({network: () => Response.json(answer)});
  const read = (init, url = path) => dispatch(w, new Request(ORIGIN + url, init));
  assert.equal((await read(old)).status, 200);
  const pack = 'sc-pack-test-coast-1';
  await keep(w, pack, key, T1, {schema_version: 1, region_id: REGION, saved_at: T1, v2: {chart_generation: 'a'.repeat(64)}});
  // Save in an old tab, even if the server is still sending its old list.
  assert.equal((await read(old)).status, 409);
  assert.equal((await read(old, '/regions/other/region.json')).status, 200);
  assert.equal((await read(old, '/regions/' + REGION + '/forecast.json')).status, 200);
  await (await w.storage.open(pack)).delete(ORIGIN + key);
  answer = {...answer, contour_reference: {}};
  assert.equal((await read(old)).status, 409, 'first pair after the writer update');
  for (const init of [{}, {cache: 'no-cache'}, {credentials: 'omit'}, {...old, headers: {'X-SC-Chart-Save': '1'}}]) {
    const res = await read(init);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), answer);
  }
});

test('an interrupted refresh cannot shadow a saved pair with a mixture of other chart versions', async () => {
  const w = loadWorker(), root = '/regions/' + REGION + '/', pack = 'sc-pack-test-coast-1';
  const keys = ['region.json', 'depth-contours.geojson', 'depth-contours-overview.geojson',
    'depth-reference.geojson', 'depth-reference-overview.geojson'].map(name => root + name);
  keys.push('/catalog/relief/' + REGION + '.json');
  const side = [root + 'shoreline.geojson', root + 'depth-contours-extra.geojson', '/regions/other/region.json'];
  const mark = (name, saved_at, region_id, pair) => keep(w, name, '/__skippercast-pack.json', saved_at,
    {schema_version: 1, region_id, saved_at, v2: pair ? {chart_generation: 'b'.repeat(64)} : {}});
  const read = async path => (await dispatch(w, get(path))).text();
  for (const key of [...keys, ...side]) {
    await keep(w, pack, key, T1, 'verified');
    await keep(w, 'sc-pack-test-coast-2', key, T2, 'unfinished');
    await keep(w, 'sc-data', key, T2, 'partial refresh');
  }
  await mark(pack, T1, REGION, true);
  await mark('sc-pack-other-1', T2, 'other-coast', true);
  for (const key of keys) assert.equal(await read(key), 'verified', key);
  assert.equal(await read(keys[0] + '?v=2'), 'verified');
  await (await w.storage.open(pack)).delete(ORIGIN + keys[1]);
  await assert.rejects(read(keys[1]), /offline/);
  for (const key of side) assert.equal(await read(key), 'partial refresh', key);
  // A rollback that left its older cache behind must still win.
  await keep(w, 'sc-data', keys[0], T1, 'earlier data');
  await keep(w, 'sc-pack-test-coast-2', keys[0], T2, 'rollback');
  await mark('sc-pack-test-coast-2', T2, REGION, false);
  assert.equal(await read(keys[0]), 'rollback');
});

test('ocean tiles and other data keep plain newest-wins, pack or not', async () => {
  const worker = loadWorker(), tile = `${FEED}${REGION}/${tileName(SST, 'x', 0)}`;
  await commit(worker, 'sc-pack-test-coast-1');
  await keep(worker, 'sc-pack-test-coast-1', tile, T1, 'pack tile');
  await keep(worker, 'sc-data', tile, T2, 'data tile');
  assert.equal(await (await dispatch(worker, get(tile))).text(), 'data tile');
  await keep(worker, 'sc-pack-test-coast-1', '/data/regulations.json', T2, 'pack rules');
  await keep(worker, 'sc-data', '/data/regulations.json', T1, 'data rules');
  assert.equal(await (await dispatch(worker, get('/data/regulations.json'))).text(), 'pack rules');
  await keep(worker, 'sc-pack-test-coast-1', '/api/habitat?region=test-coast', T1, 'pack api');
  await keep(worker, 'sc-data', '/api/habitat?region=test-coast', T2, 'data api');
  assert.equal(await (await dispatch(worker, get('/api/habitat?region=test-coast'))).text(), 'data api', 'the Worker\'s JSON copy is not an ocean key');
});

test('plan test 20: the coastal route ignores pack contents, and a manifest read never opens coastal caches', async () => {
  const worker = loadWorker();
  await commit(worker, 'sc-pack-test-coast-1');
  for (const path of coastalPaths) await keep(worker, 'sc-pack-test-coast-1', path, T2, JSON.stringify({generatedAt: '2026-01-01T00:00:00.000Z'}));
  for (const path of coastalPaths) await assert.rejects(dispatch(worker, get(path)), /offline/, 'a pack copy never answers the coastal route');
  const before = JSON.stringify((await worker.storage.keys()).sort());
  const meta = await seedCoastal(worker);
  const coastalBefore = await Promise.all([meta.cache, 'sc-coastal-index'].map(async n => JSON.stringify((await (await worker.storage.open(n)).keys()).map(r => r.url))));
  await keep(worker, 'sc-pack-test-coast-1', MANIFEST, T1, manifestBody('pack', BOTH));
  await keepTiles(worker, 'sc-pack-test-coast-1', 'pack', BOTH, T1);
  await keep(worker, 'sc-data', MANIFEST, T2, manifestBody('data', BOTH));
  const opened = [], open = worker.storage.open.bind(worker.storage);
  worker.storage.open = async name => { opened.push(name); return open(name); };
  assert.equal((await (await dispatch(worker, get(MANIFEST))).json()).tag, 'pack');
  assert.deepEqual([...new Set(opened)].sort(), ['sc-data', 'sc-pack-test-coast-1'], 'only the data cache and committed packs are opened');
  assert.ok(opened.every(n => !n.startsWith('sc-coastal-')));
  const coastalAfter = await Promise.all([meta.cache, 'sc-coastal-index'].map(async n => JSON.stringify((await (await worker.storage.open(n)).keys()).map(r => r.url))));
  assert.deepEqual(coastalAfter, coastalBefore, 'the coastal caches are untouched');
  assert.ok(JSON.parse(before).includes('sc-pack-test-coast-1'));
  for (const path of coastalPaths) assert.equal((await dispatch(worker, get(path))).headers.get('X-SC-Offline'), meta.saved_at, 'the coastal snapshot still answers from its own caches');
});

// SC1952-03: the land-water index and lines and both depth-contour files a pack saved answer offline, marked with the saved time.
test('offline, a pack\'s saved land-water and depth-contour files answer, also with a ?v= tag; an unsaved one fails', async () => {
  const worker = loadWorker(), at = '2026-10-09T01:00:00.000Z';
  await commit(worker, 'sc-pack-morro-bay-3', 'morro-bay');
  const pack = await worker.storage.open('sc-pack-morro-bay-3');
  const files = ['land-water.json', 'land-water-lines.json', 'depth-contours.geojson', 'depth-contours-overview.geojson'];
  for (const name of files) await pack.put(`${ORIGIN}/regions/morro-bay/${name}`, new Response(`saved ${name}`, {headers: {'X-SC-Saved-At': at}}));
  for (const name of files) {
    const plain = await dispatch(worker, get(`/regions/morro-bay/${name}`));
    assert.equal(await plain.text(), `saved ${name}`);
    assert.equal(plain.headers.get('X-SC-Offline'), at, name);
    const tagged = await dispatch(worker, get(`/regions/morro-bay/${name}?v=3`));
    assert.equal(await tagged.text(), `saved ${name}`, `${name} with a version tag`);
    assert.equal(tagged.headers.get('X-SC-Offline'), at);
  }
  await assert.rejects(dispatch(worker, get('/regions/morro-bay/shoreline.geojson')), /offline/, 'a file the pack did not save stays unavailable');
  await assert.rejects(dispatch(worker, get('/regions/cambria-san-simeon/land-water.json')), /offline/, 'another region\'s file is not answered from this pack');
});

// RF1540-4: a pack answers only once its PACK_META commit record exists and parses with schema_version 1.
test('RF1540-4: an unfinished pack never answers /map, data or a basemap range; committing it makes it win on the next request', async () => {
  const worker = loadWorker(), old = '2026-10-01T00:00:00.000Z', fresh = '2026-10-02T00:00:00.000Z';
  const stamp = at => ({'X-SC-Saved-At': at});
  const DATA = ORIGIN + '/data/regulations.json';
  const range = {...stamp(fresh), 'Content-Range': 'bytes 0-3/9'};
  await commit(worker, 'sc-pack-morro-bay-1', 'morro-bay');
  const olderPack = await worker.storage.open('sc-pack-morro-bay-1'), staged = await worker.storage.open('sc-pack-morro-bay-2');
  await olderPack.put(ORIGIN + '/map', new Response('old', {headers: stamp(old)}));
  await olderPack.put(DATA, new Response('old', {headers: stamp(old)}));
  await olderPack.put(basemapRangeKey(ARCHIVE, 'bytes=0-3'), new Response('old', {status: 206, headers: {...stamp(old), 'Content-Range': 'bytes 0-3/8'}}));
  await staged.put(ORIGIN + '/map', new Response('new', {headers: stamp(fresh)}));
  await staged.put(DATA, new Response('new', {headers: stamp(fresh)}));
  await staged.put(basemapRangeKey(ARCHIVE, 'bytes=0-3'), new Response('new', {status: 206, headers: range}));
  const asks = () => [dispatch(worker, nav('/map?region=morro-bay')), dispatch(worker, get('/data/regulations.json')), dispatch(worker, ranged(ARCHIVE, 'bytes=0-3'))];
  for (const r of await Promise.all(asks())) { assert.equal(await r.text(), 'old'); assert.equal(r.headers.get('X-SC-Offline'), old); }
  assert.equal((await dispatch(worker, ranged(ARCHIVE, 'bytes=0-3'))).status, 206);
  assert.equal((await dispatch(worker, ranged(ARCHIVE, 'bytes=0-3'))).headers.get('Content-Range'), 'bytes 0-3/8');
  assert.equal(await staged.match(ORIGIN + '/__skippercast-pack.json'), undefined, 'the reader adds no metadata');
  assert.ok(await worker.storage.has('sc-pack-morro-bay-2'), 'the reader deletes nothing');
  await commit(worker, 'sc-pack-morro-bay-2', 'morro-bay');
  for (const r of await Promise.all(asks())) { assert.equal(await r.text(), 'new'); assert.equal(r.headers.get('X-SC-Offline'), fresh); }
  assert.equal((await dispatch(worker, ranged(ARCHIVE, 'bytes=0-3'))).headers.get('Content-Range'), 'bytes 0-3/9');
});

test('RF1540-4: with only an unfinished (orphaned) pack every fallback fails offline', async () => {
  const worker = loadWorker(), at = {'X-SC-Saved-At': '2026-10-02T00:00:00.000Z'};
  const orphan = await worker.storage.open('sc-pack-morro-bay-9');
  await orphan.put(ORIGIN + '/map', new Response('new', {headers: at}));
  await orphan.put(ORIGIN + '/data/regulations.json', new Response('new', {headers: at}));
  await orphan.put(basemapRangeKey(ARCHIVE, 'bytes=0-3'), new Response('new', {status: 206, headers: at}));
  await assert.rejects(dispatch(worker, nav('/map?region=morro-bay')), /offline/);
  await assert.rejects(dispatch(worker, get('/data/regulations.json')), /offline/);
  await assert.rejects(dispatch(worker, ranged(ARCHIVE, 'bytes=0-3')), /offline/);
});

test('RF1540-4: empty, malformed, null and wrong-schema metadata skip that pack; sc-data needs no metadata', async () => {
  for (const meta of ['', '{not json', 'null', '{"schema_version":2}', '{}', '[]']) {
    const worker = loadWorker(), put = (name, path, at, body) => keep(worker, name, path, at, body);
    await put('sc-pack-morro-bay-2', '/data/regulations.json', T2, 'bad pack');
    await put('sc-pack-morro-bay-2', '/__skippercast-pack.json', T2, meta);
    await assert.rejects(dispatch(worker, get('/data/regulations.json')), /offline/, `meta ${JSON.stringify(meta)} alone`);
    await commit(worker, 'sc-pack-morro-bay-1', 'morro-bay');
    await put('sc-pack-morro-bay-1', '/data/regulations.json', T0, 'good pack');
    assert.equal(await (await dispatch(worker, get('/data/regulations.json'))).text(), 'good pack', `meta ${JSON.stringify(meta)} beside a committed pack`);
    await put('sc-data', '/data/regulations.json', T1, 'data');
    assert.equal(await (await dispatch(worker, get('/data/regulations.json'))).text(), 'data', 'sc-data without metadata still beats an older pack');
  }
});

// SCA-005: an explicit saved-map opening (/map with a committed pack that saved it) waits on a hung network only
// SAVED_MAP_WAIT_MS (1.5 s); an answer that arrives first wins; nothing else claims saved coverage. Synthetic fixtures only.
const deferred = () => { let resolve, reject; const promise = new Promise((y, n) => { resolve = y; reject = n; }); return {promise, resolve, reject}; };
const watch = promise => { const state = {done: false}; promise.then(value => Object.assign(state, {done: true, value}), error => Object.assign(state, {done: true, error})); return state; };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const SAVED_PAGE_AT = '2026-10-09T01:00:00.000Z';

test('SCA-005: a 6 s network stall opens the committed saved /map within 2 s, marked with its saved time', async () => {
  const timers = [];
  const stall = () => new Promise(resolve => { timers.push(setTimeout(() => resolve(new Response('late live')), 6000)); });
  const worker = loadWorker({network: stall});
  await v2Pack(worker);
  try {
    for (const path of ['/map?region=morro-bay', '/map?view=conditions']) {
      const started = performance.now();
      const page = await dispatch(worker, nav(path));
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 2000, `${path}: answered in ${Math.round(elapsed)} ms`);
      assert.ok(elapsed >= 1400, `${path}: the network had its ${Math.round(elapsed)} ms first`);
      assert.equal(await page.text(), 'v2 page', path);
      assert.equal(page.headers.get('X-SC-Offline'), SAVED_PAGE_AT, `${path}: marked with the saved time, never as live`);
    }
  } finally { timers.forEach(clearTimeout); }
  assert.equal(vm.runInContext('SAVED_MAP_WAIT_MS', worker.context), 1500);
});

test('SCA-005: a fast network answer wins over the saved /map, including denials and HTTP errors', async () => {
  for (const status of [200, 403, 404, 503]) {
    const worker = loadWorker({network: () => pause(50).then(() => new Response(`live ${status}`, {status}))});
    await v2Pack(worker);
    const started = performance.now();
    const page = await dispatch(worker, nav('/map?region=morro-bay'));
    assert.ok(performance.now() - started < 1000, `${status}: not held for the bound`);
    assert.equal(page.status, status);
    assert.equal(await page.text(), `live ${status}`, `${status}: the network answer is never replaced with the saved page`);
    assert.equal(page.headers.get('X-SC-Offline'), null);
  }
  const failed = loadWorker();
  await v2Pack(failed);
  const page = await dispatch(failed, nav('/map'));
  assert.equal(await page.text(), 'v2 page', 'a fast failure still opens the saved page at once');
  assert.equal(page.headers.get('X-SC-Offline'), SAVED_PAGE_AT);
});

test('SCA-005: a denial arriving after the timer wins while the saved lookup is pending', async () => {
  const network = deferred(), lookup = deferred();
  const worker = loadWorker({network: () => network.promise});
  await v2Pack(worker);
  const keys = worker.storage.keys.bind(worker.storage);
  worker.storage.keys = async () => { await lookup.promise; return keys(); };
  const opening = watch(dispatch(worker, nav('/map')));
  try {
    await pause(1600);
    network.resolve(new Response('denied', {status: 403}));
    await pause(50);
    assert.equal(opening.done, true, 'network denial answers without waiting for the saved lookup');
    assert.equal(opening.value.status, 403);
    assert.equal(await opening.value.text(), 'denied');
    assert.equal(opening.value.headers.get('X-SC-Offline'), null);
  } finally { lookup.resolve(); }
});

test('SCA-005: no pack, an unfinished pack, a pack without /map or its saved time, an online visit and the landing claim nothing during a stall', async () => {
  const stamp = {'X-SC-Saved-At': T1};
  const cases = {
    'no pack': async () => {},
    'unfinished pack': async w => { await (await w.storage.open('sc-pack-morro-bay-2')).put(ORIGIN + '/map', new Response('unfinished page', {headers: stamp})); },
    'committed pack without /map': async w => { await commit(w, 'sc-pack-morro-bay-2', 'morro-bay'); await keep(w, 'sc-pack-morro-bay-2', '/data/regulations.json', T1, 'rules'); },
    'saved page without its saved time': async w => { await commit(w, 'sc-pack-morro-bay-2', 'morro-bay'); await (await w.storage.open('sc-pack-morro-bay-2')).put(ORIGIN + '/map', new Response('undated page')); },
    'prior online visit (sc-data only)': async w => { await keep(w, 'sc-data', '/map', T1, 'visited page'); },
    'landing /': async w => { await (await w.storage.open('sc-shell-dev')).put(ORIGIN + '/', new Response('landing')); await v2Pack(w); },
  };
  const runs = await Promise.all(Object.entries(cases).map(async ([label, setup]) => {
    const network = deferred(), worker = loadWorker({network: () => network.promise});
    await setup(worker);
    const state = watch(dispatch(worker, nav(label === 'landing /' ? '/' : '/map?region=morro-bay')));
    return {label, network, state};
  }));
  await pause(1900);
  for (const {label, state} of runs) assert.equal(state.done, false, `${label}: still waiting for the network past the bound`);
  for (const {network} of runs) network.resolve(new Response('late live'));
  await pause(20);
  for (const {label, state} of runs) {
    assert.ok(state.done && !state.error, label);
    assert.equal(await state.value.text(), 'late live', `${label}: the late network answer is served`);
    assert.equal(state.value.headers.get('X-SC-Offline'), null, label);
  }
});

test('SCA-005: a stall that ends in failure falls back as before: no pack fails, a committed pack still opens', async () => {
  const none = deferred(), bare = loadWorker({network: () => none.promise});
  const failing = watch(dispatch(bare, nav('/map')));
  await pause(1700);
  assert.equal(failing.done, false);
  none.reject(new TypeError('offline'));
  await pause(20);
  assert.match(String(failing.error), /offline/, 'nothing saved: the failure is not hidden');
  const late = deferred(), worker = loadWorker({network: () => late.promise});
  const opening = watch(dispatch(worker, nav('/map')));
  await pause(1700);
  assert.equal(opening.done, false, 'no saved page at the bound: still waiting');
  await v2Pack(worker); // committed while the network still hangs
  late.reject(new TypeError('offline'));
  await pause(20);
  assert.equal(await opening.value.text(), 'v2 page', 'the failure fallback checks the packs again');
  assert.equal(opening.value.headers.get('X-SC-Offline'), SAVED_PAGE_AT);
});
