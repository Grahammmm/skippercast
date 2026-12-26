// SkipperCast service worker: trip-alert notifications and the offline trip pack.
//
// A classic script, not a module: web/alerts.ts and web/trip.ts register the
// same stable '/sw.js' without {type:'module'} (the type is part of a
// registration, and classic workers run on every browser that has web push).
// The logic is plain top-level functions so tests/test_sw.mjs loads this exact
// file in node:vm with a fake `self`, rather than testing an exported copy.
//
// Caches (Cache Storage; nothing here uses localStorage):
//   sc-shell-<build>  the shell '/' (the landing, whose first paint is listed
//                     too: #497) and this build's fingerprinted assets, listed
//                     by the build in /precache.json. Older builds are deleted
//                     on activate.
//   sc-data           the latest public data responses seen online (bounded).
//   sc-pack-<region>  an explicit "Save for offline" trip pack (offline-pack.js).
//                     A pack saved from the v2 app (web/trip.ts, FE-51) also
//                     holds that app's page, its hashed files and the basemap
//                     byte ranges for the region at zoom 8–12; they answer
//                     only when the network fails.
// Data is network-first. A response answered from a cache always carries
// X-SC-Offline: <saved-at ISO> and the page is told, so saved data is never
// shown as if it were live.

// Replaced with the build id by scripts/precache.mjs, so every deploy changes
// these bytes and the browser installs the new worker and its precache.
const BUILD = 'dev';
const SHELL_PREFIX = 'sc-shell-';
const SHELL_CACHE = SHELL_PREFIX + BUILD;
const DATA_CACHE = 'sc-data';
const PACK_PREFIX = 'sc-pack-';
const DATA_LIMIT = 150;
const COASTAL_PREFIX='sc-coastal-snapshot-',COASTAL_INDEX='sc-coastal-index',COASTAL_META='/__skippercast-coastal.json';
const COASTAL_LIMITS={'/api/coast/report':8*1024*1024,'/api/coast/ocean':8*1024*1024,'/api/coast/history':16*1024*1024};
const SAVED_HEADER = 'X-SC-Saved-At';
const OFFLINE_HEADER = 'X-SC-Offline';
// NOAA ENC chart display (chart-map.js). OSM street tiles are never stored:
// the OSM tile policy forbids bulk download and prefetching for offline use.
const ENC_ORIGIN = 'https://gis.charttools.noaa.gov';
const ENC_PATH = '/arcgis/rest/services/MCS/NOAAChartDisplay/MapServer/exts/MaritimeChartService/WMSServer';
const MERCATOR_HALF = 20037508.342789244;
// Public data, identical for everyone. Private routes (session, trips,
// subscriptions, boat lookup) are never cached.
const PUBLIC_API = /^\/api\/(?:forecast|intelligence|habitat|daily|om\/)/;
const DATA_PATH = /^\/(?:feeds|regions|data)\//;
// Public government data the page fetches directly (tides, NWS alerts).
const DATA_HOSTS = new Set(['api.tidesandcurrents.noaa.gov', 'api.weather.gov']);
const FINGERPRINTED = /\.[0-9a-f]{10}\.(?:js|css)$/;
// FE-51: the v2 app's page as a pack saves it, and its basemap archive (offline-core.js BASEMAP_ARCHIVE).
const V2_SHELL = '/map';
const BASEMAP_ARCHIVE = /^\/feeds\/tiles\/basemap\/[A-Za-z0-9._-]{1,120}\.pmtiles$/;
// Ocean keys (offline-core.js isOceanKey, identical): a region's habitat manifest and its tiles.
const OCEAN_KEY = [/^\/feeds\/conditions\/regions\/[a-z0-9-]{1,64}\/habitat-dynamics\.json$/, /^\/feeds\/conditions\/regions\/[a-z0-9-]{1,64}\/habitat-tiles\/[A-Za-z0-9._-]{1,120}$/];
const OCEAN_LAYERS = ['sst-analysis', 'wcofs-surface-forecast'];
const PACK_META = '/__skippercast-pack.json'; // offline-core.js PACK_META: a committed pack holds it
function isOceanKey(url, origin) {
  try { const u = new URL(url); return u.origin === origin && OCEAN_KEY.some(p => p.test(u.pathname)); } catch { return false; }
}
// Charter catch rows are internal-only (server/catch-boundary.ts, same flag): the Worker withholds them, so a copy saved
// before that is never answered offline. The daily feeds, the daily brief API and a region's coast report are read by
// content; a saved copy that still holds trip rows, their context or a catch source is refused, never rewritten. An
// explicit coastal snapshot is the exception: its report answers without those parts (readCoastalSnapshot), so a
// snapshot saved before withholding keeps its tides, forecasts, ocean and history offline.
const HIDE_RESTRICTED_CATCH = true;
const CATCH_KEY = [/^\/feeds\/data\/(?:regions\/[a-z0-9-]+\/)?(?:latest|history\/\d{4}-\d{2}-\d{2})\.json$/,
  /^\/feeds\/conditions\/regions\/[a-z0-9-]+\/coast-report\.json$/, /^\/api\/daily$/];
function isCatchKey(url, origin) {
  try { const u = new URL(url); return HIDE_RESTRICTED_CATCH && u.origin === origin && CATCH_KEY.some(p => p.test(u.pathname)); } catch { return false; }
}
// Files the site no longer ships (server/catch-boundary.ts, same lists): vessel tracking (AGE-5688 and K-17, apart from the flag as
// there) and charter catch reports. A copy saved earlier stays on the phone, but the worker answers "not found" itself, online or
// not, so neither that copy nor the browser's HTTP cache brings it back.
const WITHHELD_FILES = new Set(['/data/ais-evidence.json', '/data/commercial-ais-effort.geojson', '/data/commercial-ais-metadata.json',
  '/commercial-ais.html', '/commercial-ais', ...(HIDE_RESTRICTED_CATCH ? ['/data/charter-grounds.json', '/data/daily-evidence.json'] : [])]);
const isWithheldFile = (url, origin) => { const u = new URL(url); return u.origin === origin && WITHHELD_FILES.has(u.pathname); };
/** True for a JSON object that carries no charter catch rows, catch context or catch source. */
function catchFree(body) {
  const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const empty = value => value === undefined || (Array.isArray(value) && value.length === 0);
  const restricted = (id, value) => (typeof id === 'string' && (id === 'landing-reports' || id.startsWith('catches-')))
    || (record(value) && value.kind === 'charter-reports');
  if (!record(body) || !empty(body.reports) || !empty(body.catches) || 'charter_reports' in body || 'catchContext' in body) return false;
  const sources = body.sources;
  if (Array.isArray(sources)) return !sources.some(s => record(s) && restricted(s.id, s));
  return !record(sources) || !Object.entries(sources).some(([id, value]) => restricted(id, value));
}
async function savedCatchFree(saved) {
  try { return catchFree(await saved.clone().json()); } catch { return false; }
}
/** A saved coast report as the Worker now serves it (server/catch-boundary.ts withoutReportCatch): no trip rows, no
 *  catch context, no landing-reports or catches-* source; tides, forecasts and every other part kept. */
function reportWithoutCatch(report) {
  const restricted = s => !!s && typeof s === 'object' && typeof s.id === 'string' && (s.id === 'landing-reports' || s.id.startsWith('catches-'));
  const out = {...report, catches: [], catchStatus: 'No local charter reports are available for this area.'};
  delete out.catchContext;
  if (Array.isArray(report.sources)) out.sources = report.sources.filter(s => !restricted(s));
  return out;
}

/** Which strategy answers this request, or null to leave it to the network. */
function routeFor(request, origin) {
  if (isWithheldFile(request.url, origin)) return 'withheld';
  if (request.method === 'GET' && new URL(request.url).origin === origin && basemapKey(request)) return 'basemap';
  if (request.method !== 'GET' || request.headers.has('range')) return null;
  const url = new URL(request.url);
  if (url.origin !== origin) {
    if (url.origin === ENC_ORIGIN && url.pathname === ENC_PATH) return encTileKey(url) ? 'tile' : null;
    return url.protocol === 'https:' && DATA_HOSTS.has(url.hostname) ? 'data' : null;
  }
  // SCA-091: the server handles legacy GPX links; never replay an older saved file.
  if (url.pathname.startsWith('/downloads/') && url.pathname.endsWith('.gpx')) return null;
  if (request.mode === 'navigate') return 'shell';
  if (url.pathname === '/sw.js' || url.pathname === '/precache.json') return null;
  if(Object.hasOwn(COASTAL_LIMITS,url.pathname)){return !request.headers.has('X-SC-Offline-Save')&&!url.search&&!url.hash&&!request.headers.has('authorization')&&!request.headers.has('cookie')?'coastal':null;}
  if (url.pathname.startsWith('/api/')) return PUBLIC_API.test(url.pathname) ? 'data' : null;
  // Seafloor habitat is shown only while its screening manifest is current; a
  // saved copy would outlive the Worker's expiry gate, so it is never cached.
  if (url.pathname.startsWith('/feeds/tiles/seafloor/')) return null;
  if (DATA_PATH.test(url.pathname)) return 'data';
  if (FINGERPRINTED.test(url.pathname)) return 'immutable';
  return 'static';
}

/**
 * Stable cache key for a WMS tile of the ENC chart: layer set, tile size and
 * Web Mercator tile index. A WMS tile layer and offline-pack.js write the GetMap query
 * differently (parameter order, float digits), so neither URL is the key.
 * Null for anything that is not a square EPSG:3857 tile on the tile grid.
 */
function encTileKey(input) {
  const url = new URL(input);
  const p = new Map([...url.searchParams].map(([k, v]) => [k.toLowerCase(), v]));
  if (String(p.get('request')).toLowerCase() !== 'getmap') return null;
  const crs = p.get('crs') || p.get('srs');
  const size = Number(p.get('width')), layers = p.get('layers');
  const box = String(p.get('bbox') || '').split(',').map(Number);
  if (crs !== 'EPSG:3857' || !layers || !/^[0-9,]+$/.test(layers) || !(size >= 256) || Number(p.get('height')) !== size) return null;
  if (box.length !== 4 || box.some(v => !Number.isFinite(v))) return null;
  const span = box[2] - box[0];
  if (!(span > 0) || Math.abs((box[3] - box[1]) - span) > span * 1e-6) return null;
  const perAxis = Math.round((2 * MERCATOR_HALF) / span);
  const zoom = Math.log2(perAxis) + Math.log2(size / 256);
  if (!Number.isInteger(zoom) || Math.abs(perAxis * span - 2 * MERCATOR_HALF) > span * 1e-6) return null;
  const x = Math.round((box[0] + MERCATOR_HALF) / span), y = Math.round((MERCATOR_HALF - box[3]) / span);
  return `${ENC_ORIGIN}/__skippercast-tile/${layers}/${size}/${zoom}/${x}/${y}`;
}

/** The pack key of a basemap byte-range request (offline-core.js basemapRangeKey derives the same); null otherwise. */
function basemapKey(request) {
  const url = new URL(request.url), m = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') || '');
  return m && !url.search && BASEMAP_ARCHIVE.test(url.pathname) ? `${url.origin}${url.pathname}?sc-range=${m[1]}-${m[2]}` : null;
}

/** A copy of a stored response that says, in a header, when it was saved. */
function offlineResponse(cached) {
  const headers = new Headers(cached.headers);
  const savedAt = headers.get(SAVED_HEADER) || new Date(0).toISOString();
  headers.set(OFFLINE_HEADER, savedAt);
  return new Response(cached.body, {status: cached.status, statusText: cached.statusText, headers});
}

/** A copy of a network response stamped with the time it was stored. */
function stamped(response, now = new Date()) {
  const headers = new Headers(response.headers);
  headers.set(SAVED_HEADER, now.toISOString());
  return new Response(response.body, {status: response.status, statusText: response.statusText, headers});
}

/** Only complete, readable answers are kept (no opaque, partial or error responses). */
function storable(response) {
  return !!response && response.status === 200 && ['basic', 'cors', 'default'].includes(response.type);
}

/**
 * A dated request whose saved answer still serves a later day: NOAA tide
 * predictions are requested for "yesterday to +8 days", so the URL changes
 * daily while a saved range still covers the trip. Null for anything else.
 */
function datasetKey(input) {
  const url = new URL(input);
  if (url.hostname !== 'api.tidesandcurrents.noaa.gov' || url.searchParams.get('product') !== 'predictions') return null;
  const p = url.searchParams;
  return ['tides', p.get('station'), p.get('interval'), p.get('datum'), p.get('units'), p.get('time_zone')].join('|');
}

// A successful save validates the offered kit files with their region and
// eligibility pointer before committing v2.chart_generation.
// An interrupted refresh can put only a subset, even a stale HTTP 200, in sc-data.
function chartRegion(url) {
  if (url.origin !== self.location.origin) return null;
  return /^\/regions\/([a-z0-9-]+)\/(?:region\.json|depth-(?:contours|reference)(?:-overview)?\.geojson)$/.exec(url.pathname)?.[1]
    || /^\/catalog\/relief\/([a-z0-9-]+)\.json$/.exec(url.pathname)?.[1];
}

/** The newest saved copy, except that a committed chart answers as a unit. */
async function newestSaved(request, key = request, packsOnly = false) {
  const names = (await caches.keys()).filter(n => (!packsOnly && n === DATA_CACHE) || n.startsWith(PACK_PREFIX));
  const url = new URL(typeof key === 'string' ? key : key.url);
  // Static region files are sometimes requested with a ?v= tag; APIs and feeds are matched exactly.
  const loose = url.origin === self.location.origin && /^\/(?:regions|data)\//.test(url.pathname);
  const dataset = datasetKey(url), region = chartRegion(url);
  let best = null, bestAt = '', chart = null;
  for (const name of names) {
    const cache = await caches.open(name);
    // A pack answers only once its final PACK_META commit record exists; checked per lookup, never remembered.
    let meta;
    if (name !== DATA_CACHE) {
      try { meta = await (await cache.match(PACK_META))?.json(); } catch { /* unreadable: not a candidate */ }
      if (meta?.schema_version !== 1) continue;
    }
    let hit = await cache.match(key, {ignoreVary: true}) || (loose ? await cache.match(key, {ignoreVary: true, ignoreSearch: true}) : undefined);
    // Select by the pack's time even if an older pack survived cleanup.
    // A missing member of the selected chart must fail closed.
    if (region && meta?.region_id === region && typeof meta.saved_at === 'string' && (!chart || meta.saved_at > chart.at)) {
      chart = {at: meta.saved_at, checked: /^[a-f0-9]{64}$/.test(meta.v2?.chart_generation), hit};
    }
    if (!hit && dataset) {
      for (const saved of await cache.keys()) {
        if (datasetKey(saved.url) !== dataset) continue;
        const candidate = await cache.match(saved, {ignoreVary: true});
        if (candidate && (!hit || (candidate.headers.get(SAVED_HEADER) || '') > (hit.headers.get(SAVED_HEADER) || ''))) hit = candidate;
      }
    }
    const at = hit?.headers.get(SAVED_HEADER) || '';
    if (hit && (!best || at > bestAt)) { best = hit; bestAt = at; }
  }
  return chart?.checked ? chart.hit : best;
}

/** The layers of a saved habitat manifest whose every tile is saved (plan D8): presence only, no hashes or ages. */
async function oceanComplete(hit, manifestURL, stores) {
  const done = new Set();
  try {
    const bytes = await hit.clone().arrayBuffer();
    if (bytes.byteLength > 1048576) return done;
    const layers = JSON.parse(new TextDecoder().decode(bytes)).layers, folder = new URL('habitat-tiles/', manifestURL);
    // A tile is saved only inside this region's habitat-tiles folder (as habitatTileURL resolves it), in sc-data or a committed pack.
    const saved = async t => {
      try {
        const u = new URL(t.path, manifestURL);
        if (u.search || u.hash || !isOceanKey(u.href, self.location.origin) || !u.pathname.startsWith(folder.pathname)) return false;
        for (const cache of stores) if (await cache.match(u.href, {ignoreVary: true})) return true;
      } catch {}
      return false;
    };
    for (const id of OCEAN_LAYERS) {
      const layer = layers[id];
      if (!['ok', 'retained'].includes(layer?.status) || !Array.isArray(layer.tiles) || !layer.tiles.length) continue;
      let all = true;
      for (const t of layer.tiles) all = all && await saved(t);
      if (all) done.add(id);
    }
  } catch { return new Set(); }
  return done;
}

/** After a network failure on a habitat manifest: the committed pack's copy, unless a newer sc-data copy is complete for every layer the pack saved. */
async function manifestOffline(request) {
  const region = /^\/feeds\/conditions\/regions\/([a-z0-9-]+)\//.exec(new URL(request.url).pathname)[1];
  const names = await caches.keys(), packs = [], at = r => r.headers.get(SAVED_HEADER) || '';
  for (const name of names.filter(n => n.startsWith(PACK_PREFIX))) {
    const cache = await caches.open(name), meta = await cache.match(PACK_META);
    const owner = meta ? await meta.json().then(m => m?.schema_version === 1 ? m.region_id : null, () => null) : null;
    if (owner) packs.push({cache, owner});
  }
  const data = names.includes(DATA_CACHE) ? await caches.open(DATA_CACHE) : null, stores = [...(data ? [data] : []), ...packs.map(p => p.cache)];
  const fromData = data ? await data.match(request, {ignoreVary: true}) : undefined;
  let fromPack;
  for (const p of packs) {
    const hit = p.owner === region ? await p.cache.match(request, {ignoreVary: true}) : undefined;
    if (hit && (!fromPack || at(hit) > at(fromPack))) fromPack = hit;
  }
  if (!fromData || !fromPack) return fromData || fromPack || null;
  if (at(fromData) <= at(fromPack)) return fromPack;
  const wanted = await oceanComplete(fromPack, request.url, stores), have = await oceanComplete(fromData, request.url, stores);
  return [...wanted].every(id => have.has(id)) ? fromData : fromPack;
}

async function trimCache(name, limit) {
  const cache = await caches.open(name), keys = await cache.keys();
  for (const key of keys.slice(0, Math.max(0, keys.length - limit))) await cache.delete(key);
}

// Per page (client id): the oldest saved-at it has been shown. offline-pack.js asks
// for it once it loads, because messages sent before it listens are lost.
const servedFromCache = new Map();
async function tellClient(clientId, savedAt, url) {
  if (!clientId) return;
  const prior = servedFromCache.get(clientId);
  if (!prior || savedAt < prior) servedFromCache.set(clientId, savedAt);
  const client = await self.clients.get(clientId);
  client?.postMessage({type: 'skippercast-offline', savedAt: servedFromCache.get(clientId), url});
}

// clients.claim() can put this worker in front of a tab still running the
// old pack writer. Its one mandatory region read precedes PACK_META and
// pruning. Refuse that save before it can replace a checked chart with
// copies missing the pointer. Ordinary page reads do not use this request.
async function incompleteChartSave(request, response) {
  if (request.credentials !== 'omit' || request.cache !== 'no-cache' ||
      request.headers.get('X-SC-Chart-Save') === '1') return false;
  const url = new URL(request.url);
  const id = url.origin === self.location.origin && /^\/regions\/([a-z0-9-]+)\/region\.json$/.exec(url.pathname)?.[1];
  if (!id) return false;
  const config = await response.clone().json();
  if (config?.contour_reference !== undefined) return true;
  for (const name of await caches.keys()) {
    if (!name.startsWith(PACK_PREFIX)) continue;
    const hit = await (await caches.open(name)).match(PACK_META);
    const meta = await hit?.json().catch(() => null);
    if (meta?.schema_version === 1 && meta.region_id === id && /^[a-f0-9]{64}$/.test(meta.v2?.chart_generation)) return true;
  }
  return false;
}

async function networkFirstData(event) {
  const {request} = event;
  // A catch key never answers from the browser's HTTP cache (a copy fetched before withholding may still be fresh
  // there). A successful network answer there that still holds catch rows (an intermediary copy) never reaches the
  // page: it is treated like a failed fetch, so only a saved catch-free copy answers, otherwise the fetch fails.
  const catchKey = isCatchKey(request.url, self.location.origin);
  try {
    const response = await fetch(catchKey ? new Request(request, {cache: 'no-store'}) : request);
    if (catchKey && response.ok && !await savedCatchFree(response)) throw new TypeError('Catch rows withheld');
    if (response.ok && await incompleteChartSave(request, response))
      return new Response('Reload the map before saving this region.', {status: 409});
    if (storable(response)) {
      const copy = stamped(response.clone());
      event.waitUntil(caches.open(DATA_CACHE).then(c => c.put(request, copy)).then(() => trimCache(DATA_CACHE, DATA_LIMIT)).catch(() => {}));
    }
    return response;
  } catch (error) {
    const manifest = isOceanKey(request.url, self.location.origin) && new URL(request.url).pathname.endsWith('habitat-dynamics.json');
    const saved = await (manifest ? manifestOffline(request) : newestSaved(request));
    if (!saved || (catchKey && !await savedCatchFree(saved))) throw error;
    const response = offlineResponse(saved);
    event.waitUntil(tellClient(event.clientId, response.headers.get(OFFLINE_HEADER), request.url));
    return response;
  }
}

/** Explicit, completed public snapshot only. Ordinary browsing never saves it. */
async function coastalSnapshot(request){
 const manager=self.navigator?.locks??globalThis.navigator?.locks;const read=()=>readCoastalSnapshot(request);return manager?.request?manager.request('skippercast-coastal-snapshot:'+self.location.origin,{mode:'shared'},read):read();
}
function coastalProduct(path,body){
 const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
 if(!object(body)||body.schemaVersion!==1||body.countyId!=='slo'||typeof body.generatedAt!=='string'||!Number.isFinite(Date.parse(body.generatedAt))||Date.parse(body.generatedAt)>Date.now())return false;
 // A report saved before the Worker withheld charter catch rows still checks whole; readCoastalSnapshot answers it without them.
 if(path==='/api/coast/report')return ['forecasts','observations','tides','tideEvents','alerts','sources','catches'].every(name=>Array.isArray(body[name]))&&object(body.visibility);
 if(path==='/api/coast/ocean')return Array.isArray(body.currents)&&Array.isArray(body.sources);
 return path==='/api/coast/history'&&Array.isArray(body.stations)&&Number.isFinite(body.recentWindowDays)&&body.recentWindowDays>0;
}
async function coastalBytes(response,limit){
 const reader=response.body.getReader(),parts=[];let size=0,timedOut=false;const timer=setTimeout(()=>{timedOut=true;void reader.cancel().catch(()=>{});},20000);
 try{while(true){const {done,value}=await reader.read();if(timedOut)throw Error('Snapshot read timeout');if(done)break;size+=value.byteLength;if(size>limit)throw Error('Snapshot byte limit');parts.push(value);}const bytes=new Uint8Array(size);let at=0;for(const part of parts){bytes.set(part,at);at+=part.byteLength;}return bytes;}catch(error){void reader.cancel().catch(()=>{});throw error;}finally{clearTimeout(timer);reader.releaseLock();}
}
async function readCoastalSnapshot(request){
 try{
  if(!await caches.has(COASTAL_INDEX))return null;const index=await caches.open(COASTAL_INDEX),pointer=await index.match(COASTAL_META);if(!pointer||pointer.status!==200)return null;
  const meta=await pointer.json();if(pointer.headers.get(SAVED_HEADER)!==meta?.saved_at)return null;if(meta?.schema_version!==1||typeof meta.cache!=='string'||!meta.cache.startsWith(COASTAL_PREFIX)||meta.cache.length>160||!/^[a-z0-9-]+$/.test(meta.cache)||!Number.isFinite(Date.parse(meta.saved_at))||Date.parse(meta.saved_at)>Date.now()||!Array.isArray(meta.products)||meta.products.length!==3)return null;
  const paths=new Set();let bytes=0;for(const product of meta.products){if(!product||!Object.hasOwn(COASTAL_LIMITS,product.path)||paths.has(product.path)||!Number.isFinite(Date.parse(product.generated_at))||Date.parse(product.generated_at)>Date.now()||!Number.isInteger(product.bytes)||product.bytes<1||product.bytes>COASTAL_LIMITS[product.path])return null;paths.add(product.path);bytes+=product.bytes;}if(bytes!==meta.bytes||bytes>32*1024*1024)return null;
  if(!await caches.has(meta.cache))return null;const cache=await caches.open(meta.cache),record=await cache.match(COASTAL_META);if(!record||record.status!==200||record.headers.get(SAVED_HEADER)!==meta.saved_at)return null;const complete=await record.json();if(JSON.stringify(complete)!==JSON.stringify(meta))return null;
  let report=null;
  for(const product of meta.products){
   const stored=await cache.match(product.path);if(!stored||!storable(stored)||stored.headers.get(SAVED_HEADER)!==meta.saved_at||stored.headers.has(OFFLINE_HEADER)||!/^application\/json(?:\s*;|$)/i.test(stored.headers.get('content-type')||''))return null;
   const raw=await coastalBytes(stored,COASTAL_LIMITS[product.path]);if(raw.byteLength!==product.bytes)return null;const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));if(!coastalProduct(product.path,body)||body.generatedAt!==product.generated_at)return null;
   if(product.path==='/api/coast/report')report=body;
  }
  // #3871: a report saved before catch withholding answers as the Worker now serves it (stored bytes unchanged; ocean and
  // history answer as saved). If it still holds catch material after that, only the report is refused.
  if(HIDE_RESTRICTED_CATCH&&new URL(request.url).pathname==='/api/coast/report'&&!catchFree(report)){
   const clean=reportWithoutCatch(report);if(!catchFree(clean))return null;
   const stored=await cache.match(request),headers=new Headers(stored.headers);headers.delete('content-length');
   return new Response(JSON.stringify(clean),{status:stored.status,statusText:stored.statusText,headers});
  }
  return await cache.match(request);
 }catch{return null;}
}
async function networkFirstCoastal(event){
 // The coast report is a catch key too: no browser HTTP cache, and a catch-bearing answer is a failed fetch.
 const catchKey=HIDE_RESTRICTED_CATCH&&new URL(event.request.url).pathname==='/api/coast/report';
 try{const response=await fetch(catchKey?new Request(event.request,{cache:'no-store'}):event.request);
  if(catchKey&&response.ok&&!await savedCatchFree(response))throw new TypeError('Catch rows withheld');return response;}catch(error){
  const saved=await coastalSnapshot(event.request);if(!saved)throw error;const response=offlineResponse(saved);
  event.waitUntil(tellClient(event.clientId,response.headers.get(OFFLINE_HEADER),event.request.url));return response;
 }
}

// SCA-005: how long an explicit saved-map opening (/map with a committed pack that saved it) waits on a hung
// network before the saved page answers. A network answer that arrives first, of any status, always wins.
// The v2 app opens offline only from a pack that saved it (FE-51); the landing '/' keeps waiting for the network.
const SAVED_MAP_WAIT_MS = 1500;

/** The committed pack's saved /map page if it carries its saved time, else null. sc-data and unfinished packs never count. */
async function savedMapPage(request) {
  const saved = await newestSaved(request, self.location.origin + V2_SHELL, true).catch(() => null);
  return saved && saved.status === 200 && Number.isFinite(Date.parse(saved.headers.get(SAVED_HEADER) || '')) ? saved : null;
}

/** /map: the network, unless it stalls past SAVED_MAP_WAIT_MS while a committed pack holds the page; a failure falls back as before. */
async function savedMapShell(event) {
  const network = fetch(event.request), saved = savedMapPage(event.request);
  let timer;
  const stalled = new Promise(resolve => { timer = setTimeout(resolve, SAVED_MAP_WAIT_MS, 'stalled'); });
  try {
    const first = await Promise.race([network.then(response => ({response}), error => ({error})), stalled]);
    if (first !== 'stalled') {
      if (!('error' in first)) return first.response;
      return fromPack(event.request, first.error, self.location.origin + V2_SHELL);
    }
    const next = await Promise.race([
      network.then(response => ({response}), error => ({error})),
      saved.then(copy => ({copy})),
    ]);
    if ('response' in next) return next.response;
    if ('error' in next) return fromPack(event.request, next.error, self.location.origin + V2_SHELL);
    if (next.copy) return offlineResponse(next.copy);
    // No eligible saved page: nothing claims coverage; keep waiting for the network as before.
    try { return await network; } catch (error) { return fromPack(event.request, error, self.location.origin + V2_SHELL); }
  } finally { clearTimeout(timer); }
}

async function shell(event) {
  if (new URL(event.request.url).pathname === V2_SHELL) return savedMapShell(event);
  try {
    return await fetch(event.request);
  } catch (error) {
    const path = new URL(event.request.url).pathname;
    if (!/^\/(?:index\.html)?$/.test(path)) throw error;
    const name = await servingShell();
    const saved = name && await (await caches.open(name)).match('/');
    if (!saved) throw error;
    return saved;
  }
}

/** The shell cache that answers offline: this build's if complete, else the newest retained complete one (never a partial cache). */
async function servingShell() {
  const names = await caches.keys();
  const order = [SHELL_CACHE, ...names.filter(n => n.startsWith(SHELL_PREFIX) && n !== SHELL_CACHE).reverse()];
  for (const name of order) if (await (await caches.open(name)).match('/')) return name;
  return null;
}

/** After a network failure, a request's copy in a retained complete shell (the one serving the landing), or undefined. */
async function retained(request) {
  const name = await servingShell();
  return name && name !== SHELL_CACHE ? (await caches.open(name)).match(request, {ignoreSearch: true}) : undefined;
}

async function cacheFirst(request) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(request, {ignoreSearch: true});
  if (hit) return hit;
  let response;
  try { response = await fetch(request); } catch (error) { return await retained(request) || fromPack(request, error); }
  // A fingerprinted name never changes content, so it can join this build's cache.
  if (storable(response) && FINGERPRINTED.test(new URL(request.url).pathname)) cache.put(request, response.clone()).catch(() => {});
  return response;
}

async function tile(event) {
  try {
    return await fetch(event.request);
  } catch (error) {
    const saved = await newestSaved(event.request, encTileKey(event.request.url));
    if (!saved) throw error;
    return offlineResponse(saved);
  }
}

async function precached(request) {
  const hit = await (await caches.open(SHELL_CACHE)).match(request, {ignoreSearch: true});
  if (hit) return hit;
  try { return await fetch(request); } catch (error) { return await retained(request) || fromPack(request, error); }
}

/** After a network failure: the newest pack copy (a v2 pack's page, hashed files and glyphs), marked offline, or the failure. */
async function fromPack(request, error, key = request) {
  const saved = await newestSaved(request, key);
  if (!saved) throw error;
  return offlineResponse(saved);
}

/** A basemap byte range: network first, then the saved range, as the 206 the reader asked for. */
async function basemap(event) {
  try {
    return await fetch(event.request);
  } catch (error) {
    const saved = await fromPack(event.request, error, basemapKey(event.request));
    return new Response(saved.body, {status: 206, headers: saved.headers});
  }
}

function handleFetch(event, origin = self.location.origin) {
  const route = routeFor(event.request, origin);
  if (!route) return null;
  event.respondWith(route === 'withheld' ? new Response(null, {status: 404})
    : route === 'coastal' ? networkFirstCoastal(event) : route === 'data' ? networkFirstData(event)
    : route === 'basemap' ? basemap(event)
    : route === 'shell' ? shell(event)
    : route === 'tile' ? tile(event)
    : route === 'immutable' ? cacheFirst(event.request)
    : precached(event.request));
  return route;
}

/** The same-origin URLs to precache for a build, from its /precache.json. */
function precacheList(manifest) {
  if (!manifest || !Array.isArray(manifest.assets) || !Array.isArray(manifest.shells)) throw new Error('invalid precache manifest');
  return [...new Set([...manifest.shells, ...manifest.assets, ...(manifest.static || [])])]
    .filter(u => typeof u === 'string' && u.startsWith('/') && !u.startsWith('//'));
}

async function precacheShell() {
  const response = await fetch('/precache.json', {cache: 'no-cache'});
  if (!response.ok) throw new Error('precache manifest unavailable');
  const urls = precacheList(await response.json());
  // All or nothing (addAll): a partial shell would open offline and then fail.
  await (await caches.open(SHELL_CACHE)).addAll(urls.map(u => new Request(u, {cache: 'reload'})));
}

/** True when this build's shell is stored (addAll writes all of it or none). */
async function shellReady() {
  return !!(await (await caches.open(SHELL_CACHE)).match('/'));
}

async function install() {
  // Push must keep working even if the precache cannot be fetched right now, so a
  // failed precache does not fail the install; offline-pack.js asks again on the next load.
  try { await precacheShell(); } catch (error) { console.warn('SkipperCast offline shell not stored:', error?.message || error); }
}

/** Drop superseded shells, but only once this build's shell is complete: until then the last complete one stays. */
async function pruneShells() {
  if (!(await shellReady())) return;
  for (const name of await caches.keys()) if (name.startsWith(SHELL_PREFIX) && name !== SHELL_CACHE) await caches.delete(name);
}

async function activate() {
  await pruneShells();
  await self.clients.claim();
}

self.addEventListener('install', event => { event.waitUntil(install().then(() => self.skipWaiting())); });
self.addEventListener('activate', event => { event.waitUntil(activate()); });
self.addEventListener('fetch', event => { handleFetch(event); });
self.addEventListener('message', event => {
  const type = event.data?.type;
  if (type === 'skippercast-offline-status' && event.source) {
    event.source.postMessage({type: 'skippercast-offline', savedAt: servedFromCache.get(event.source.id) || null});
    event.waitUntil(shellReady().then(ready => ready || precacheShell().then(shellReady)).catch(() => false)
      .then(async ready => { if (ready) await pruneShells().catch(() => {}); return ready; })
      .then(ready => event.source.postMessage({type: 'skippercast-shell', ready, build: BUILD})));
  }
});

// Notification delivery for trip alerts. A tap opens the v2 map's saved-trip
// alerts dialog (web/account.ts followAlertsHash). Of the payload's url only the page
// of one trip (server/trip-page.ts) is taken; that opens instead.
const ALERTS_URL = '/map#alerts';
const TRIP_PAGE = /^\/t\/[A-Za-z0-9_-]{16}$/;
/** Where a tap sends a window: an open map keeps its ?region=… and gets #alerts; anything else opens /map#alerts. */
function alertsTarget(windowUrl, origin) {
  let url; try { url = new URL(windowUrl); } catch { return ALERTS_URL; }
  return url.origin === origin && url.pathname === V2_SHELL ? url.pathname + url.search + '#alerts' : ALERTS_URL;
}
self.addEventListener('push',event=>{
  let data;try{data=event.data?.json();}catch{return;}
  if(!data?.eventId||!data.body)return;
  event.waitUntil(self.registration.showNotification(data.title||'SkipperCast',{body:data.body,tag:data.eventId,renotify:false,data:{url:typeof data.url==='string'&&TRIP_PAGE.test(data.url)?data.url:ALERTS_URL},icon:'/app-icon.svg'}));
});
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil((async()=>{
    const origin=self.location.origin,page=event.notification.data?.url,windows=await clients.matchAll({type:'window',includeUncontrolled:true});
    if(TRIP_PAGE.test(page)){
      const shown=windows.find(w=>{const url=new URL(w.url);return url.origin===origin&&url.pathname===page;});
      return shown?shown.focus():clients.openWindow(page);
    }
    for(const open of windows){
      if(new URL(open.url).origin!==origin)continue;
      // Another page is another window object: the one from before navigate() is gone by then.
      try{const shown=await open.navigate(alertsTarget(open.url,origin));return (shown??open).focus();}
      catch{/* The front page has its own worker. Browsers refuse to let this one steer that window. */}
    }
    return clients.openWindow(ALERTS_URL);
  })());
});
