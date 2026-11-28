// Read-only bridge to the owner's reviewed Fish public service during the
// product merge. Original bytes/clocks and publication gates remain upstream;
// this is not an arbitrary proxy or a new source/rights approval. Asset groups
// copied to R2 by scripts/coast/publish_assets.py are served from there instead,
// each object hashed against its manifest entry before any byte leaves.
import {json} from './http.ts';
import {releaseKey} from './feeds.ts';
import {HIDE_RESTRICTED_CATCH, withoutReportCatch} from './catch-boundary.ts';
import type {WaitUntil} from './edge-cache.ts';
import {sourceFreshness, startupAdmission, startupDeadline} from '../web/landing/region-warm.ts';
import catalog from '../catalog/sources.json' with {type: 'json'};
import health from '../catalog/feed-health.json' with {type: 'json'};

const ORIGIN = 'https://fish-report.g4651.workers.dev';
const MB = 1024 * 1024;
const SLO_REGIONS = new Set(['morro-bay', 'cambria-san-simeon']);
const SNAPSHOTS = new Set(['report', 'ocean', 'history']);
const DATA_FILES = new Set([
  '/data/slo-shore-habitat.geojson', '/data/slo-shoreline.geojson', '/data/coast3d/chart-model.json',
]);
const RESPONSE_HEADERS = ['Content-Type', 'ETag', 'Last-Modified', 'Content-Range', 'Accept-Ranges',
  'X-Fish-Habitat-Release', 'X-Fish-Habitat-Source', 'X-Fish-Bathymetry-Source'];

/** Strict raw paths: percent escapes, traversal, private prefixes and URLs are never forwarded. */
export function coastTarget(input: URL): {url: URL; max: number; snapshot: string | null; asset: string | null; release: string | null} | null {
  const path = input.pathname;
  if (/%|\\|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) return null;
  let upstream: string, max = 8 * MB, snapshot: string | null = null, asset: string | null = null;
  const params = new URLSearchParams();
  if (path.startsWith('/api/coast/')) {
    const name = path.slice('/api/coast/'.length);
    if (SNAPSHOTS.has(name)) {
      if ((input.searchParams.has('county') && input.searchParams.get('county') !== 'slo') ||
          (input.searchParams.has('region') && !SLO_REGIONS.has(input.searchParams.get('region')!))) return null;
      if ([...input.searchParams.keys()].some(k => !['county', 'region'].includes(k))) return null;
      upstream = '/api/' + name; snapshot = name; max = name === 'history' ? 16 * MB : 8 * MB;
    } else return null;
  } else if (path.startsWith('/coast-data/')) {
    upstream = path.slice('/coast-data'.length);
    const terrain = /^\/data\/(?:coast-wide|coast3d)\/[a-zA-Z0-9_.-]+\.(?:json|bin|png|jpg)$/.test(upstream);
    if (!terrain && !DATA_FILES.has(upstream)) return null;
    asset = upstream;
    const release = input.searchParams.get('release');
    if (release !== null && !/^[a-f0-9]{64}$/.test(release)) return null;
    if ([...input.searchParams.keys()].some(k => k !== 'release')) return null;
    if (release) params.set('release', release);
  } else return null;
  for (const key of new Set(input.searchParams.keys())) if (input.searchParams.getAll(key).length !== 1) return null;
  const url = new URL(upstream, ORIGIN); url.search = params.toString();
  return {url, max, snapshot, asset, release: params.get('release')};
}

// R2 layout written by scripts/coast/publish_assets.py: content-addressed objects, a
// manifest whose SHA-256 is its release id, and a pointer written last.
type Entry = {sha256: string; bytes: number; contentType: string; habitatRelease?: string; expiresAt?: string};
type Release = {groups: string[]; objects: Record<string, Entry>};
export type CoastStore = Pick<R2Bucket, 'get' | 'head'>;
type VerificationContext = {binding: object; ctx: WaitUntil};
const SHA = /^[a-f0-9]{64}$/, VERIFY_MAX = 32 * MB;
const releases = new Map<string, Release>(); // immutable: keyed by the manifest digest
// Sixteen cold whole-object reads per binding, each at most 32 MiB; same-key ranges join.
// A viewer overlaps four tiles and three evidence assets: allow two such viewers
// plus two spare keys without an unbounded waiting queue.
// Abort-ignoring storage retains admission until settled, rather than building a hidden queue.
const verification = new WeakMap<object, {
  pool: ReturnType<typeof startupAdmission<Uint8Array<ArrayBuffer>>>;
  verified: Map<string, string>; // object key -> R2 etag whose full bytes matched in this binding
}>();
const hex = async (bytes: Uint8Array<ArrayBuffer>) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
/** Same grouping as publish_assets.py group_of: a group is served from R2 only once it is published; null stays on the bridge. */
export const assetGroup = (asset: string) => /^\/(?:api\/habitat\/|data\/skippercast-|data\/coast-wide\/reef-context\.)/.test(asset) ? 'habitat'
  : /^\/data\/(?:coast-wide|coast3d)\//.test(asset) ? 'terrain' : null;
const validEntry = (e: Entry | undefined): e is Entry => !!e && typeof e === 'object' && SHA.test(e.sha256) && Number.isSafeInteger(e.bytes) && e.bytes > 0 &&
  e.bytes <= VERIFY_MAX && /^[a-z]+\/[a-z0-9.+-]+$/.test(e.contentType) && (e.habitatRelease === undefined || SHA.test(e.habitatRelease)) &&
  (e.expiresAt === undefined || Number.isFinite(Date.parse(e.expiresAt)));

async function small(store: CoastStore, key: string, max: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
  signal.throwIfAborted();
  const object = await store.get(key);
  if (signal.aborted) { void object?.body.cancel().catch(() => {}); signal.throwIfAborted(); }
  if (!object) return null;
  if (object.size > max) { await object.body.cancel(); throw Error('Byte limit'); }
  return r2Bytes(object, signal, max);
}

async function r2Bytes(object: R2ObjectBody, signal: AbortSignal, max = VERIFY_MAX): Promise<Uint8Array<ArrayBuffer>> {
  // Own the reader: cancelling a body locked by arrayBuffer() cannot stop a stalled read.
  return bounded(new Response(object.body), max, signal);
}

/** The verified current release, or null when nothing is published (the bridge stays the source). */
async function currentRelease(store: CoastStore, signal: AbortSignal): Promise<Release | null> {
  const raw = await small(store, 'coast/current.json', 4096, signal); if (!raw) return null;
  const pointer = JSON.parse(new TextDecoder().decode(raw)) as {schemaVersion?: number; status?: string; releaseId?: string};
  if (pointer.schemaVersion !== 1 || pointer.status !== 'ready' || !SHA.test(pointer.releaseId ?? '')) throw Error('Coast release held');
  let release = releases.get(pointer.releaseId!);
  if (!release) {
    const bytes = await small(store, `coast/releases/${pointer.releaseId}.json`, 4 * MB, signal);
    if (!bytes || await hex(bytes) !== pointer.releaseId) throw Error('Coast manifest identity');
    const data = JSON.parse(new TextDecoder().decode(bytes)) as Release & {schemaVersion: number; kind: string};
    if (data.schemaVersion !== 1 || data.kind !== 'skippercast-coast-assets' || !Array.isArray(data.groups) || !data.objects || typeof data.objects !== 'object') throw Error('Coast manifest shape');
    release = {groups: data.groups, objects: data.objects}; releases.clear(); releases.set(pointer.releaseId!, release);
  }
  return release;
}

/** Whole-object digest once per R2 object version; later reads pin that version's etag. */
async function verifiedRead(store: CoastStore, entry: Entry, method: string, range: {start: number; end: number} | null,
  signal: AbortSignal, context?: VerificationContext): Promise<Uint8Array<ArrayBuffer> | null> {
  const identity = context?.binding ?? store;
  let state = verification.get(identity);
  if (!state) { state = {pool: startupAdmission(16, 20000), verified: new Map()}; verification.set(identity, state); }
  const {pool, verified} = state;
  const key = 'coast/objects/' + entry.sha256, etag = verified.get(key);
  if (etag !== undefined) {
    if (method === 'HEAD') { const head = await store.head(key); if (head?.etag === etag && head.size === entry.bytes) return null; }
    else {
      const object = await store.get(key, {onlyIf: {etagMatches: etag}, ...(range ? {range: {offset: range.start, length: range.end - range.start + 1}} : {})});
      if (object && 'body' in object && object.etag === etag && object.size === entry.bytes) return r2Bytes(object, signal);
      if (object && 'body' in object) await object.body.cancel();
    }
    verified.delete(key);
  }
  signal.throwIfAborted();
  const bytes = await pool.read(key, coldSignal => {
    const work = (async () => {
      const object = await store.get(key);
      if (!object || object.size !== entry.bytes) { await object?.body.cancel(); throw Error('Coast object identity'); }
      const bytes = await r2Bytes(object, coldSignal);
      if (bytes.byteLength !== entry.bytes || await hex(bytes) !== entry.sha256) throw Error('Coast object digest');
      coldSignal.throwIfAborted();
      if (verified.size > 20000) verified.clear();
      verified.set(key, object.etag);
      return bytes;
    })();
    // Keep the initiating Worker request's storage I/O alive for joiners even
    // if that request disconnects. Other requests share only the verified bytes.
    context?.ctx?.waitUntil?.(work.catch(() => {}));
    return work;
  });
  signal.throwIfAborted();
  if (bytes.byteLength !== entry.bytes) throw Error('Coast object identity');
  return method === 'HEAD' ? null : range ? bytes.slice(range.start, range.end + 1) : bytes.slice();
}

async function fromStore(store: CoastStore, target: {asset: string; release: string | null; max: number}, method: string,
  range: {start: number; end: number} | null, signal: AbortSignal, now: number, context?: VerificationContext): Promise<Response | undefined> {
  const group = assetGroup(target.asset); if (!group) return undefined;
  const release = await currentRelease(store, signal);
  if (!release || !release.groups.includes(group)) return undefined;
  const entry = Object.hasOwn(release.objects, target.asset) ? release.objects[target.asset] : undefined;
  if (!validEntry(entry)) return json({error: 'Unknown coast dataset'}, 404);
  if (target.release !== null && target.release !== entry.habitatRelease) return json({error: 'Unknown coast release'}, 404);
  if (entry.expiresAt !== undefined && !(Date.parse(entry.expiresAt) > now)) return json({error: 'Coast release expired'}, 503);
  if (range && range.end >= entry.bytes) return new Response(null, {status: 416, headers: {'Content-Range': `bytes */${entry.bytes}`, 'Cache-Control': 'no-store'}});
  if (!range && method === 'GET' && entry.bytes > target.max) return json({error: 'Coast source unavailable'}, 503);
  const bytes = await verifiedRead(store, entry, method, range, signal, context);
  const out = new Headers({'Cache-Control': 'no-store', 'Content-Type': entry.contentType, ETag: `"sha256-${entry.sha256}"`, 'Accept-Ranges': 'bytes',
    'Content-Length': String(range ? range.end - range.start + 1 : entry.bytes), 'X-Content-Type-Options': 'nosniff'});
  if (entry.habitatRelease) out.set('X-Fish-Habitat-Release', entry.habitatRelease);
  if (range) out.set('Content-Range', `bytes ${range.start}-${range.end}/${entry.bytes}`);
  if (bytes && bytes.byteLength !== (range ? range.end - range.start + 1 : entry.bytes)) throw Error('Invalid returned range');
  return new Response(bytes, {status: range ? 206 : 200, headers: out});
}

// FE-84: snapshot sources from SkipperCast's own published feeds, switched one by one with the
// COAST_FEEDS var. A switched feed is used only while it is present, valid and inside its age
// limit; otherwise that source comes from the Fish Worker exactly as before. That fallback is dated:
// it goes when FE-62 retires the bridge. Values keep their original clocks and outcomes.
// FE-87: `report` is the report's base (forecasts, buoys, tides, alerts, catches, spatial layers).
export type CoastFeed = 'nearshore' | 'water-quality' | 'ocean' | 'history' | 'report';
type Json = Record<string, any>;
const HOUR = 3_600_000;
const clock = (v: unknown) => typeof v === 'string' ? Date.parse(v) : NaN;
const isClock = (v: unknown) => Number.isFinite(clock(v));
const rows = (v: unknown): v is Json[] => Array.isArray(v) && v.every(x => !!x && typeof x === 'object' && !Array.isArray(x));
const reported = (s: Json) => typeof s.id === 'string' && ['ok', 'error', 'pending'].includes(s.outcome) && isClock(s.fetchedAt);
// SLO's feeds are published under the Morro Bay region: FE-40, FE-41, coast_snapshots.py and coast_report.py (live cycle) and FE-42 (weekly).
// Age limits (but report's) come from catalog/feed-health.json coast, which the status page reads too.
export const FEEDS: Record<CoastFeed, {key: string; max: number; maxAge: number; generated: string; valid: (d: Json) => boolean}> = {
  nearshore: {key: 'conditions/regions/morro-bay/nearshore.json', max: MB, maxAge: health.coast.nearshore.max_age_hours * HOUR, generated: 'generated_at',
    valid: d => d.schema_version === 1 && d.region_id === 'morro-bay' && rows(d.nearshore) && rows(d.sources) &&
      d.nearshore.every(s => typeof s.id === 'string' && typeof s.areaId === 'string' && ['available', 'error'].includes(s.availability) &&
        ['current', 'stale', 'unknown'].includes(s.freshness) && Array.isArray(s.hours) && isClock(s.fetchedAt) && (s.issuedAt === null || isClock(s.issuedAt))) &&
      d.sources.every(s => reported(s) && s.id.startsWith('cdip-'))},
  'water-quality': {key: 'conditions/regions/morro-bay/beach-health.json', max: MB, maxAge: health.coast['water-quality'].max_age_hours * HOUR, generated: 'generatedAt',
    valid: d => d.schemaVersion === 1 && d.countyId === 'slo' && d.regionId === 'morro-bay' && rows(d.waterQuality) && rows(d.sources) && d.sources.length > 0 &&
      d.waterQuality.every(s => typeof s.id === 'string' && typeof s.status === 'string' && isClock(s.fetchedAt)) &&
      d.sources.every(s => reported(s) && s.id === 'slo-beach-water-quality')},
  ocean: {key: 'conditions/regions/morro-bay/coast-ocean.json', max: 8 * MB, maxAge: health.coast.ocean.max_age_hours * HOUR, generated: 'generatedAt',
    valid: d => d.schemaVersion === 1 && d.countyId === 'slo' && rows(d.currents) && (d.cloud === null || (!!d.cloud && typeof d.cloud === 'object')) &&
      rows(d.sources) && d.sources.every(s => typeof s.id === 'string' && ['ok', 'error'].includes(s.status) && isClock(s.fetchedAt))},
  history: {key: 'data/regions/morro-bay/history.json', max: 16 * MB, maxAge: health.coast.history.max_age_hours * HOUR, generated: 'generatedAt',
    valid: d => d.schemaVersion === 1 && d.countyId === 'slo' && rows(d.stations) && Number.isFinite(d.recentWindowDays) && d.recentWindowDays > 0 &&
      d.stations.every(s => typeof s.stationId === 'string' && !!s.recent && typeof s.recent === 'object' && !!s.baseline && Array.isArray(s.sources))},
  report: {key: 'conditions/regions/morro-bay/coast-report.json', max: 8 * MB, maxAge: 2 * HOUR, generated: 'generatedAt',
    valid: d => d.schemaVersion === 1 && d.countyId === 'slo' && ['forecasts', 'observations', 'tides', 'tideEvents', 'alerts', 'catches'].every(k => rows(d[k])) &&
      rows(d.sources) && d.sources.every(reported) && typeof d.catchStatus === 'string' && !!d.visibility && typeof d.visibility === 'object'},
};
const SNAPSHOT_FEEDS: Record<string, CoastFeed[]> = {report: ['report', 'nearshore', 'water-quality'], ocean: ['ocean'], history: ['history']};
// The catalog rows behind each feed. A name is honoured only while none of them is refused by the rights register.
export const FEED_SOURCES: Record<CoastFeed, string[]> = {nearshore: ['cdip-mop'], 'water-quality': ['slo-beach-water-quality'],
  ocean: ['noaa-wcofs', 'noaa-hfr-thredds', 'noaa-goes-nowcoast'], history: ['ndbc-history'],
  report: ['nws-weather', 'ndbc-buoys', 'noaa-tides', 'landing-reports', 'noaa-blended-sst', 'cdfw-mpas']};
type CatalogRow = {id: string; review_status?: string; rights?: {commercial_use?: string}};
const refused = (row: CatalogRow | undefined) => !row || ['restricted', 'unavailable'].includes(row.review_status ?? '') ||
  ['prohibited', 'permission-required'].includes(row.rights?.commercial_use ?? '');

/** The sources COAST_FEEDS moves to SkipperCast feeds. Unset, unknown or rights-refused names: none, so those snapshots stay Fish's. */
export function coastFeeds(value: string | undefined, sources: readonly CatalogRow[] = catalog.sources): Set<CoastFeed> {
  const byId = new Map(sources.map(s => [s.id, s]));
  return new Set((value ?? '').split(',').map(s => s.trim().toLowerCase()).filter((s): s is CoastFeed =>
    Object.hasOwn(FEEDS, s) && !FEED_SOURCES[s as CoastFeed].some(id => refused(byId.get(id)))));
}

/** A published feed, or why it is not used: missing, unreadable, invalid or stale (its own clock against this request's). */
async function ownFeed(store: CoastStore | null, name: CoastFeed, now: number, signal: AbortSignal): Promise<Json | string> {
  if (!store) return 'unbound';
  const feed = FEEDS[name];
  try {
    // Feeds are published as releases since #631; the plain key is the frozen pre-release copy, so reading it is always stale.
    const target = await releaseKey(store, feed.key); if (target.missing) return 'missing';
    const bytes = await small(store, target.key, feed.max, signal); if (!bytes) return 'missing';
    const data = JSON.parse(new TextDecoder().decode(bytes)) as Json;
    if (!data || typeof data !== 'object' || !feed.valid(data) || !isClock(data[feed.generated])) return 'invalid';
    return sourceFreshness(data[feed.generated], feed.maxAge, () => now).state === 'current' ? data : 'stale';
  } catch { signal.throwIfAborted(); return 'unreadable'; }
}

/** Freshness against this request's clock: a model issue 48 h old or more is never current, whatever the collector said. */
const nearshoreNow = (s: Json, now: number) => s.freshness === 'current' && !(now - clock(s.issuedAt) < 48 * HOUR) ? {...s, freshness: 'stale'} : s;
/** A recorded series whose last observation is over 3 h old is stale now, though it was current when published (weekly). */
const historyNow = (d: Json, now: number) => ({...d, stations: d.stations.map((s: Json) =>
  ({...s, recent: {...s.recent, stale: s.recent.stale === true || !(now - clock(s.recent.lastObservedAt) <= 3 * HOUR)}}))});
/** Fish's report with the switched enrichment rows and their source statuses replaced by SkipperCast's. */
function overlay(report: Json, own: Partial<Record<CoastFeed, Json>>, now: number): Json {
  let out: Json = {...report, sources: Array.isArray(report.sources) ? report.sources : []};
  const nearshore = own.nearshore, water = own['water-quality'];
  if (nearshore) out = {...out, nearshore: nearshore.nearshore.map((s: Json) => nearshoreNow(s, now)),
    sources: [...out.sources.filter((s: Json) => !String(s?.id).startsWith('cdip-')), ...nearshore.sources]};
  if (water) out = {...out, waterQuality: water.waterQuality,
    sources: [...out.sources.filter((s: Json) => s?.id !== 'slo-beach-water-quality'), ...water.sources]};
  return out;
}
/** Fish's nearshore and beach rows and statuses, kept in SkipperCast's report where their own feeds are not used. */
function fishEnrichment(report: Json, fish: Json | null): Json {
  if (!fish) return report;
  const enrichment = (s: Json) => String(s?.id).startsWith('cdip-') || s?.id === 'slo-beach-water-quality' || s?.id === 'enrichment-processing';
  return {...report, nearshore: Array.isArray(fish.nearshore) ? fish.nearshore : [], waterQuality: Array.isArray(fish.waterQuality) ? fish.waterQuality : [],
    sources: [...report.sources, ...(Array.isArray(fish.sources) ? fish.sources.filter(enrichment) : [])]};
}
/** The Fish report as JSON for its enrichment rows, or null when it is unavailable or not the SLO snapshot. */
async function fishReport(fetcher: typeof fetch, url: URL, signal: AbortSignal): Promise<Json | null> {
  try {
    const upstream = await fetcher(new Request(url, {method: 'GET', redirect: 'manual', signal}));
    if (upstream.status !== 200 || !/^application\/json\b/i.test(upstream.headers.get('Content-Type') ?? '')) { await upstream.body?.cancel(); return null; }
    const data = JSON.parse(new TextDecoder().decode(await bounded(upstream, 8 * MB, signal))) as Json;
    return data?.schemaVersion === 1 && data.countyId === 'slo' && isClock(data.generatedAt) && Array.isArray(data.sources) ? data : null;
  } catch { return null; }
}
/**
 * SCB-11: the report without its copy of the protected-area geometry (`spatial.protectedAreas`). Nothing SkipperCast serves reads
 * that copy (the map draws its region's own snapshot, region.json `assets.protected_areas`, and screens with it), yet it is about
 * 70% of the report's bytes, and the brief's first verdict waits for the whole report. Its source row in `sources` stays.
 */
export function leanReport(report: Json): Json {
  const spatial = report.spatial;
  if (!spatial || typeof spatial !== 'object' || Array.isArray(spatial) || !Object.hasOwn(spatial, 'protectedAreas')) return report;
  const {protectedAreas: _unread, ...kept} = spatial as Json;
  return {...report, spatial: kept};
}
/** What the route serves of a report, from either source: lean, and without the internal-only charter catch rows. */
const publicReport = (report: Json): Json => HIDE_RESTRICTED_CATCH ? withoutReportCatch(leanReport(report)) as Json : leanReport(report);
/** A SkipperCast packet, re-checked against the route's byte limit after any merge (as the service worker does). */
function ownResponse(data: Json, method: string, upstream: string, max: number): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  if (bytes.byteLength > max) return json({error: 'Coast source unavailable'}, 503);
  return new Response(method === 'HEAD' ? null : bytes, {status: 200, headers: {'Cache-Control': 'no-store', 'Content-Type': 'application/json',
    'Content-Length': String(bytes.byteLength), 'X-Content-Type-Options': 'nosniff', 'X-Coast-Upstream': upstream}});
}

async function bounded(response: Response, max: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const length = response.headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > max)) { await response.body?.cancel(); throw Error('Byte limit'); }
  const reader = response.body?.getReader(); if (!reader) throw Error('Missing data');
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, {once: true});
  const parts: Uint8Array[] = []; let size = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const {done, value} = await reader.read(); signal.throwIfAborted(); if (done) break;
      size += value.byteLength; if (size > max) throw Error('Byte limit');
      parts.push(value);
    }
  } catch (error) { cancel(); throw error; }
  finally { signal.removeEventListener('abort', cancel); reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  return bytes;
}

/** Cookie/identity/auth headers never leave SkipperCast. Only bounded public GET/HEAD requests.
 * `feeds` (COAST_FEEDS) moves snapshot sources to SkipperCast's feeds; empty keeps every path as before FE-84. */
export async function serveCoastData(request: Request, fetcher: typeof fetch = fetch, store: CoastStore | null = null,
  feeds: ReadonlySet<CoastFeed> = new Set(), options: {timeoutMs?: number; now?: () => number; verification?: VerificationContext} = {}): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 20000, deadlineAt = performance.now() + timeoutMs;
  try {
    return await startupDeadline(signal => serveCoastRequest(request, fetcher, store, feeds, signal, (options.now ?? Date.now)(), deadlineAt, options.verification),
      timeoutMs, request.signal);
  } catch { return json({error: 'Coast source unavailable'}, 503); }
}

async function serveCoastRequest(request: Request, fetcher: typeof fetch, store: CoastStore | null,
  feeds: ReadonlySet<CoastFeed>, signal: AbortSignal, now: number, deadlineAt: number, context?: VerificationContext): Promise<Response> {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', {status: 405, headers: {Allow: 'GET, HEAD'}});
  const path = new URL(request.url).pathname;
  if (path.startsWith('/api/coast/habitat/') || path.startsWith('/coast-data/data/skippercast-')) {
    const body = JSON.stringify({status: 'retired', error: 'Fish habitat bridge retired', replacement: '/feeds/tiles/seafloor/'});
    return new Response(request.method === 'HEAD' ? null : body, {status: 410, headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}});
  }
  const target = coastTarget(new URL(request.url)); if (!target) return json({error: 'Unknown coast dataset'}, 404);
  const headers = new Headers();
  const range = request.headers.get('Range');
  if (range) {
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!match || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2])) ||
        Number(match[2]) < Number(match[1]) || Number(match[2]) - Number(match[1]) + 1 > target.max || target.snapshot) return json({error: 'Invalid coast range'}, 416);
    headers.set('Range', range);
  }
  if (store && target.asset) {
    try {
      const wanted = range ? /^bytes=(\d+)-(\d+)$/.exec(range)! : null;
      const local = await fromStore(store, {asset: target.asset, release: target.release, max: target.max}, request.method,
        wanted ? {start: Number(wanted[1]), end: Number(wanted[2])} : null, signal, now, context);
      if (local) return local;
    } catch { return json({error: 'Coast source unavailable'}, 503); }
  }
  // FE-84: switched snapshot sources from SkipperCast's feeds; the rest of a report stays on the bridge.
  const own: Partial<Record<CoastFeed, Json>> = {}, notes: string[] = [];
  if (target.snapshot) {
    for (const name of SNAPSHOT_FEEDS[target.snapshot]!.filter(n => feeds.has(n))) {
      const result = await ownFeed(store, name, now, signal);
      if (typeof result === 'string') notes.push(`${name}=fish (${result})`);
      else { own[name] = result; notes.push(`${name}=skippercast`); }
    }
    if (own.ocean) return ownResponse(own.ocean, request.method, notes.join(', '), target.max);
    if (own.history) return ownResponse(historyNow(own.history, now), request.method, notes.join(', '), target.max);
    if (own.report) {  // FE-87: an enrichment source not taken from its own feed still comes from Fish's report
      // Fish is optional enrichment, not a prerequisite for the fresh owned report.
      // Reserve half the remaining (monotonic) budget for degrading and serializing;
      // the nested race also bounds adapters that ignore abort, including bodies.
      const fish = own.nearshore && own['water-quality'] ? null : await startupDeadline(
        child => fishReport(fetcher, target.url, child), Math.max(0, (deadlineAt - performance.now()) / 2), signal).catch(() => null);
      if (!fish && !(own.nearshore && own['water-quality'])) notes.push('fish=unavailable');
      return ownResponse(publicReport(overlay(fishEnrichment(own.report, fish), own, now)), request.method, notes.join(', '), target.max);
    }
  }
  signal.throwIfAborted();
  const overlaid = Object.keys(own).length > 0;
  // SCB-11: the report is re-written without its unread protected-area copy (leanReport), so its length is not Fish's either.
  const rewritten = overlaid || target.snapshot === 'report';
  // Do not forward client cookies, Origin, Referer, Authorization or arbitrary headers.
  try {
    const upstream = await fetcher(new Request(target.url, {method: request.method, headers,
      redirect: 'manual', signal}));
    if (![200, 206].includes(upstream.status)) {
      await upstream.body?.cancel();
      return json({error: 'Coast source unavailable'}, upstream.status === 404 ? 404 : 503);
    }
    if (upstream.status !== (range ? 206 : 200)) { await upstream.body?.cancel(); return json({error: 'Coast range unavailable'}, 503); }
    let rangeLength: number | null = null;
    if (range) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(upstream.headers.get('Content-Range') ?? '');
      const wanted = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      if (!match || match[1] !== wanted[1] || match[2] !== wanted[2] || !Number.isSafeInteger(Number(match[3])) || Number(match[3]) <= Number(match[2])) {
        await upstream.body?.cancel(); return json({error: 'Coast range unavailable'}, 503);
      }
      rangeLength = Number(match[2]) - Number(match[1]) + 1;
    }
    const out = new Headers({'Cache-Control': 'no-store'});
    for (const key of RESPONSE_HEADERS) { const value = upstream.headers.get(key); if (value !== null) out.set(key, value); }
    if (notes.length) out.set('X-Coast-Upstream', notes.join(', '));
    if (request.method === 'HEAD') {
      const size = upstream.headers.get('Content-Length');
      if (size !== null) {
        if (!/^\d+$/.test(size) || !Number.isSafeInteger(Number(size)) || (rangeLength !== null && Number(size) !== rangeLength)) {
          await upstream.body?.cancel(); return json({error: 'Coast range unavailable'}, 503);
        }
        if (!rewritten) out.set('Content-Length', size);  // an overlaid or lean report's length differs from Fish's
      }
      await upstream.body?.cancel();
      return new Response(null, {status: upstream.status, headers: out});
    }
    let bytes: Uint8Array = await bounded(upstream, target.max, signal);
    if (target.snapshot) {
      if (!/^application\/json\b/i.test(upstream.headers.get('Content-Type') ?? '')) throw Error('Unexpected format');
      const data = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
      if (!data || data.schemaVersion !== 1 || data.countyId !== 'slo' || typeof data.generatedAt !== 'string' || !Number.isFinite(Date.parse(data.generatedAt))) throw Error('Wrong snapshot identity');
      const merged = overlaid ? overlay(data, own, now) : data, lean = target.snapshot === 'report' ? publicReport(merged) : merged;
      if (lean !== data) bytes = new TextEncoder().encode(JSON.stringify(lean));
      if (bytes.byteLength > target.max) throw Error('Byte limit');  // merged rows can outgrow Fish's bytes
    }
    if (rangeLength !== null && bytes.byteLength !== rangeLength) throw Error('Invalid returned range');
    out.set('Content-Length', String(bytes.byteLength));
    return new Response(bytes, {status: upstream.status, headers: out});
  } catch { return json({error: 'Coast source unavailable'}, 503); }
}
