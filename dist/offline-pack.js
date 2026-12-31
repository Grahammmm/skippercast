// "Save for offline": stores the current region's data, rules, forecast and
// NOAA chart tiles in Cache Storage (sc-pack-v2:<region>:<time>-<uuid>), where dist/sw.js
// answers from them when the network is unavailable. Nothing goes to
// localStorage. Every stored response carries its saved-at time, and the
// service worker marks anything it answers from here as offline data.
import {getRegion, getRegionDirectory, localContext} from './region.js';
import {chartLayers} from './chart-map.js';
import {track} from '../web/optional-telemetry.ts';
import {WITHHELD_BOAT_ASSETS} from '../server/catch-boundary.ts';
import {PACK_PREFIX, PACK_META, SHARED_FILES, planTiles, tileURL, tileKey, packRequests, stampedHeaders, isOceanKey} from './offline-core.js';

const CONCURRENCY = 4;

/** Saved packs, newest first: [{cache, meta}]. */
export async function listPacks() {
  if (typeof caches === 'undefined') return [];
  const out = [];
  for (const name of (await caches.keys()).filter(n => n.startsWith(PACK_PREFIX))) {
    const hit = await (await caches.open(name)).match(PACK_META);
    const meta = hit ? await hit.json().catch(() => null) : null;
    if (meta?.schema_version === 1) out.push({cache: name, meta});
  }
  return out.sort((a, b) => b.meta.saved_at.localeCompare(a.meta.saved_at));
}

async function regionConfig(id) {
  let directory = getRegionDirectory();
  if (!directory?.length) directory = (await (await fetch('regions/index.json')).json()).regions;
  return directory.find(r => r.id === id)?.config || null;
}

/** The Conditions view's own requests: forecast models, tides, alerts. */
async function conditionsRequests(region) {
  try {
    const {MODELS, modelURL, tideURL} = await import('./marine-data.js');
    const contexts = region.contexts ? Object.values(region.contexts) : [localContext()];
    const now = Date.now(), urls = [];
    for (const m of MODELS) urls.push(modelURL(m), m.meta);
    for (const ctx of contexts) {
      urls.push(tideURL(now, '6', ctx.stations.tide), tideURL(now, 'hilo', ctx.stations.tide));
      urls.push(`https://api.weather.gov/alerts/active?zone=${ctx.marine_zones.coastal}`, `https://api.weather.gov/alerts/active?zone=${ctx.marine_zones.offshore}`);
    }
    return urls;
  } catch { return []; }
}

/**
 * The last hour both the saved wind and the saved wave models cover: per kind the newest `data_end_time` (unix seconds) in the pack's
 * own saved meta responses, then the earlier of the two kinds, as an ISO time. null (no guess) when a kind has none or none is finite.
 */
export async function forecastEnd(cache, models) {
  const newest = {};
  for (const m of models) {
    let end = NaN;
    try { const hit = await cache.match(m.meta); end = hit ? Number((await hit.json())?.data_end_time) : NaN; } catch { /* unreadable: no end */ }
    if (Number.isFinite(end) && end > 0 && !(end <= newest[m.kind])) newest[m.kind] = end;
  }
  if (!Number.isFinite(newest.wind) || !Number.isFinite(newest.wave)) return null;
  return new Date(Math.min(newest.wind, newest.wave) * 1000).toISOString();
}

async function pool(items, worker, signal) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(CONCURRENCY, items.length)}, async () => {
    while (next < items.length) { if (signal.aborted) return; await worker(items[next++]); }
  }));
}

/**
 * Copy what this page loaded since it opened from the recent-data cache into the candidate pack. Ocean keys
 * (a region's habitat manifest and tiles) stay in `recent`, where the service worker still answers from them;
 * only the ocean phase may put ocean data into a pack, so they are skipped before the cache lookup and body read.
 */
export async function copyRecent({recent, cache, sessionStart, origin, signal, chartRegion}) {
  let copied = 0, bytes = 0;
  for (const request of await recent.keys()) {
    if (signal.aborted) break;
    if (isOceanKey(request.url, origin)) continue;
    // The v2 chart phase stores the declared files and verifies the pointer.
    // Session copies could otherwise reintroduce an unlisted file on rollback.
    if (chartRegion) {
      const {origin: host, pathname} = new URL(request.url);
      const file = /^\/regions\/([^/]+)\/depth-(?:contours|reference)(?:-overview)?\.geojson$/.exec(pathname);
      if (host === origin && (file?.[1] === chartRegion || pathname === `/catalog/relief/${chartRegion}.json`)) continue;
    }
    if (await cache.match(request)) continue;
    const hit = await recent.match(request);
    const at = Date.parse(hit?.headers.get('X-SC-Saved-At') || '');
    if (!hit || !(at >= sessionStart)) continue;
    const body = await hit.blob();
    bytes += body.size; copied++;
    await cache.put(request, new Response(body, {status: hit.status, headers: hit.headers}));
  }
  return {copied, bytes};
}

/**
 * Save the current region. `progress({phase, done, total, bytes})` reports as
 * it goes; `signal` cancels (the partial pack is deleted). Resolves to meta.
 * `more` (FE-51, web/trip.ts) adds the v2 app's shell and basemap tiles to the
 * same pack before it is committed; its answer is the meta's `v2` record.
 */
export async function savePack({signal, progress = () => {}, sessionStart = 0, more = null} = {}) {
  const region = getRegion(), origin = location.origin;
  // Readers discover packs by PACK_PREFIX and metadata. A tab opened
  // before rollout can still delete everything under the old region
  // prefix, even after the new worker takes control. Keep new saves
  // outside that prefix and distinct across tabs in the same millisecond.
  const previous = `${PACK_PREFIX}${region.id}-`, prefix = `${PACK_PREFIX}v2:${region.id}:`;
  const name = `${prefix}${Date.now()}-${crypto.randomUUID()}`, cache = await caches.open(name);
  const started = new Date();
  let bytes = 0;
  const missing = [];
  async function store(url, key = url, init = {}, misses = missing) {
    try {
      const response = await fetch(url, {cache: 'no-cache', credentials: 'omit', signal, ...init});
      // An answer the service worker served from an older save is not new data:
      // storing it would give old data a new saved time.
      if (!response.ok || response.headers.has('X-SC-Offline')) { misses.push(url); return false; }
      const body = await response.blob();
      // Replacing a key already in the pack (a recent copy of the same file) must count its final body once.
      const before = await cache.match(key), replaced = before ? (await before.blob()).size : 0;
      await cache.put(key, new Response(body, {status: 200, headers: stampedHeaders(response.headers)}));
      bytes += body.size - replaced;
      return true;
    } catch (error) {
      if (signal.aborted) throw error;
      misses.push(url); return false;
    }
  }
  try {
    const config = await regionConfig(region.id).catch(() => null) || `regions/${region.id}/region.json`;
    const configURL = new URL(config, origin + '/').href;
    // Only the ocean phase writes ocean keys (a region's habitat manifest, routed to /feeds/ by withFeeds, is one), so the files phase skips them.
    // The site no longer ships files that name boats, so asking for one would only report a missing item.
    const withheld = WITHHELD_BOAT_ASSETS.map(path => new URL(path, origin + '/').href);
    const urls = packRequests({origin, region, config, shared: SHARED_FILES, extra: await conditionsRequests(region)}).filter(url => !isOceanKey(url, origin) && !withheld.includes(url));
    let done = 0;
    progress({phase: 'files', done, total: urls.length, bytes});
    await pool(urls, async url => {
      // Let a worker controlling both old and new tabs identify a writer
      // that verifies the chart before replacing a saved trip.
      const chartSave = more && url === configURL && new URL(url).origin === origin;
      await store(url, url, chartSave ? {headers: {'X-SC-Chart-Save': '1'}} : {});
      progress({phase: 'files', done: ++done, total: urls.length, bytes});
    }, signal);
    // Without the region's own config the pack cannot open offline: keep the older pack instead.
    if (missing.includes(configURL)) throw new Error('the region could not be downloaded. Check your connection; saved regions are unchanged.');
    // Also keep what this page has already loaded since it opened (exact forecast,
    // tide and layer requests), copied from the service worker's recent-data cache.
    let copied = 0;
    if (await caches.has('sc-data')) {
      const result = await copyRecent({recent: await caches.open('sc-data'), cache, sessionStart, origin, signal,
        chartRegion: more ? encodeURIComponent(region.id) : undefined});
      bytes += result.bytes; copied = result.copied;
    }
    const layers = chartLayers(document.getElementById('base-map')?.value === 'nautical' ? 'nautical' : 'fishing');
    const plan = planTiles(region.bounds);
    let tilesSaved = 0, tilesDone = 0;
    const tileMisses = [];
    progress({phase: 'tiles', done: 0, total: plan.tiles.length, bytes});
    await pool(plan.tiles, async t => {
      if (await store(tileURL(t, layers), tileKey(layers, t.z, t.x, t.y), {cache: 'default', mode: 'cors'}, tileMisses)) tilesSaved++;
      progress({phase: 'tiles', done: ++tilesDone, total: plan.tiles.length, bytes});
    }, signal);
    const put = async (key, body, headers) => { bytes += body.byteLength; await cache.put(key, new Response(body, {status: 200, headers: stampedHeaders(headers)})); };
    // The open tab can predate the release just stored. Give the Chart that exact config,
    // read from this uncommitted pack, without asking the network for a third version.
    const staged = (key = configURL) => cache.match(key);
    // A stale tab might know neither the pair nor its rollback target. Only
    // an already committed pack of the same region may supply that evidence.
    const previousV2 = async () => (await listPacks()).find(p => p.meta.region_id === region.id)?.meta.v2;
    const answer = more && !signal.aborted ? await more({store, put, signal, staged, previousV2,
      progress: (phase, done, total) => progress({phase, done, total, bytes})}) : null;
    if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    // The ocean record (web/trip.ts) is the meta's own, beside `v2`, not inside it.
    const {ocean, ...v2} = answer ?? {};
    const forecast_end = await forecastEnd(cache, (await import('./marine-data.js').catch(() => ({MODELS: []}))).MODELS);
    const meta = {
      schema_version: 1, region_id: region.id, region_name: region.name, saved_at: started.toISOString(), bytes,
      files: {saved: urls.length - missing.length, requested: urls.length, from_session: copied},
      missing: missing.slice(0, 50),
      tiles: {saved: tilesSaved, planned: plan.tiles.length, min_zoom: plan.minZoom, max_zoom: plan.maxZoom, requested_max_zoom: plan.requestedMaxZoom, layers},
      ...(answer ? {v2} : {}), ...(ocean ? {ocean} : {}), ...(forecast_end ? {forecast_end} : {}),
    };
    // An open Cache still accepts writes after another tab has removed its
    // name. Do not report a save into an unreachable staging area.
    if (!await caches.has(name)) throw new Error('A newer save replaced this download.');
    await cache.put(PACK_META, new Response(JSON.stringify(meta), {headers: {'Content-Type': 'application/json'}}));
    // PACK_META is written: the pack is committed. Tidying older packs of the same region and analytics are best-effort
    // and never reach the catch below, which would delete the new pack. A pack that cannot be deleted is left for the next save.
    try {
      // CacheStorage.keys() is in creation order. Never prune a later
      // tab's pack. If that tab already retired ours, prune nothing.
      const names = await caches.keys();
      for (const old of names.slice(0, Math.max(0, names.indexOf(name)))) {
        const legacy = old.startsWith(previous) && /^\d+$/.test(old.slice(previous.length));
        const current = old.startsWith(prefix) && /^\d+-[a-f0-9-]{36}$/.test(old.slice(prefix.length));
        if (!legacy && !current) continue;
        try { await caches.delete(old); } catch { /* left for the next save */ }
      }
    } catch { /* the committed pack stands */ }
    try { track('offline_saved', {region: region.id}); } catch { /* analytics never undoes a save */ }
    return meta;
  } catch (error) {
    await caches.delete(name);
    throw error;
  }
}
