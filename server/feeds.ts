// Feed storage for the Worker. Published feeds (conditions, data, forecasts,
// tiles) are read only from the R2 bucket bound as FEEDS; map tiles may also
// come from the bundled site assets. A feed key is never fetched from GitHub:
// with no bucket bound (or past the cost ceiling) a feed is unavailable.
// RAW below is only the logical name region files use for a feed.
// Snapshot-backed feeds keep these logical URLs while bytes live at immutable
// keys; legacy keys remain readable until first migration.
import {edgeCache, cacheKey, store, tagged} from './edge-cache.ts';
import type {WaitUntil} from './edge-cache.ts';
import type {ExternalJSON} from './types.ts';
import {withholdsCatch, withoutCatchAt} from './catch-boundary.ts';
export const RAW = 'https://raw.githubusercontent.com/Grahammmm/skippercast/';
const BRANCHES = new Set(['conditions', 'data', 'forecasts', 'tiles']);
const SAFE = /^(conditions|data|forecasts|tiles)\/(?!.*\.\.)[A-Za-z0-9._\/-]{1,300}$/;

let bucket: R2Bucket | null = null;
export function useBucket(env: {FEEDS?: R2Bucket} | null | undefined): void { bucket = env?.FEEDS || null; }

/** R2 key for a published-feed URL or /feeds/ path, or null when it is not one. */
export function feedKey(value: unknown): string | null {
  let key: string | null = null;
  if (typeof value !== 'string') return null;
  if (value.startsWith(RAW)) key = value.slice(RAW.length);
  else if (value.startsWith('/feeds/')) key = value.slice('/feeds/'.length);
  return key && SAFE.test(key) && BRANCHES.has(key.split('/')[0]!) && !key.split('/').some(p => p.startsWith('.r2-')) ? key : null;
}

type Snapshot = {generation: string; files: Record<string, string>};
const SNAPSHOTS = new Set(['conditions', 'data', 'forecasts']);
const HASH = /^[a-f0-9]{64}$/;

// The release-table loads in flight are bounded by count and by table bytes, and a load past either bound fails at
// once (serveFeed answers a retryable 503) instead of waiting. A request the runtime cancels mid-read never reaches
// its `finally`, so a slot older than RELEASE_LOAD_STALE_MS is taken back.
export const RELEASE_LOADS = 32;
export const RELEASE_LOAD_BYTES = 24 * 1024 * 1024;
export const RELEASE_LOAD_STALE_MS = 30_000;
const inFlight = new Set<{started: number; bytes: number}>();
const busy = () => Error('Feed release loads busy');

/** Fetch, hash-check and parse one release table. Throws on a missing, corrupt or malformed table, or past a load bound. */
async function loadRelease(selected: Pick<R2Bucket, 'get'>, prefix: string, generation: string): Promise<Snapshot & {bytes: number}> {
  const slot = {started: Date.now(), bytes: 0};
  for (const other of inFlight) if (slot.started - other.started >= RELEASE_LOAD_STALE_MS) inFlight.delete(other);
  if (inFlight.size >= RELEASE_LOADS) throw busy();
  inFlight.add(slot);
  try {
    const object = await selected.get(`${prefix}/.r2-releases/${generation}.json`);
    if (!object) throw Error('Feed release snapshot unavailable');
    // R2 states the size before the body is read. One load alone is always allowed, however large its table.
    let held = 0;
    for (const other of inFlight) held += other.bytes;
    const size = Number.isFinite(object.size) ? object.size : RELEASE_CACHE_BYTES;
    if (held > 0 && held + size > RELEASE_LOAD_BYTES) { await object.body?.cancel().catch(() => {}); throw busy(); }
    slot.bytes = size;
    const bytes = await object.arrayBuffer();
    const actual = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
    if (actual !== generation) throw Error('Feed release snapshot hash mismatch');
    const snapshot = JSON.parse(new TextDecoder().decode(bytes));
    if (snapshot?.schema_version !== 1 || !snapshot.files || typeof snapshot.files !== 'object' || Array.isArray(snapshot.files)) throw Error('Invalid feed release snapshot');
    return {generation, files: Object.freeze(snapshot.files), bytes: bytes.byteLength};
  } finally { inFlight.delete(slot); }
}

/**
 * SCA-032: validated release tables shared across requests in this isolate. A table is named by its generation
 * (the SHA-256 of its bytes), so a held copy is exactly what a refetch would return. Only the table is shared:
 * the release pointer is still read per operation (rotation and rollback apply at once), every file object is
 * still read from R2 (a removed object still fails closed), and a file absent from the table is still missing.
 * Only a table that passed its hash and schema checks is kept; a failure is never kept. Keys carry the bucket's
 * namespace, the prefix and the generation; a bucket that cannot hold a namespace tag is read uncached.
 * Bounded by entry count and by total table bytes. Set RELEASE_CACHE_ENTRIES to 0 to roll back (no sharing).
 */
export const RELEASE_CACHE_ENTRIES = 8;
export const RELEASE_CACHE_BYTES = 8 * 1024 * 1024;
// INC-300: a request never awaits a load or a slot that another request started. workerd cancels such a request as
// hung (error 1101, HTTP 500), so a table not already held is read by the request that needs it.
const releases = new Map<string, {table: Snapshot; bytes: number}>();  // held: verified, sized, counted against both bounds
// The per-request cost meter (cost-ceiling.ts) wraps the bound bucket in a fresh Proxy with only a `get` trap, so
// own-property definition and lookup reach the bucket itself: the tag names the bucket, not the wrapper.
const NAMESPACE = Symbol('skippercast.feedReleaseNamespace');
let namespaces = 0;
function namespaceOf(selected: object): number | null {
  try {
    if (!Object.hasOwn(selected, NAMESPACE)) Object.defineProperty(selected, NAMESPACE, {value: ++namespaces});
    const id: unknown = Object.getOwnPropertyDescriptor(selected, NAMESPACE)?.value;
    return typeof id === 'number' ? id : null;
  } catch { return null; }  // frozen or exotic store: no sharing, same reads as before
}
function trimReleases(): void {
  let total = 0;
  for (const held of releases.values()) total += held.bytes;
  for (const [name, held] of releases) {  // oldest (least recently used) first
    if (releases.size <= RELEASE_CACHE_ENTRIES && total <= RELEASE_CACHE_BYTES) break;
    releases.delete(name); total -= held.bytes;
  }
}
function releaseTable(selected: Pick<R2Bucket, 'get'>, prefix: string, generation: string): Promise<Snapshot> {
  const id = RELEASE_CACHE_ENTRIES > 0 ? namespaceOf(selected) : null;
  const name = id === null ? null : `${id}/${prefix}/${generation}`, held = name === null ? undefined : releases.get(name);
  if (held) { releases.delete(name!); releases.set(name!, held); return Promise.resolve(held.table); }
  return loadRelease(selected, prefix, generation).then(({bytes, ...table}) => {
    // Held only once verified and sized; an oversized table is served but never held and evicts nothing.
    if (name !== null && bytes <= RELEASE_CACHE_BYTES && !releases.has(name)) { releases.set(name, {table, bytes}); trimReleases(); }
    return table;
  });
}

/** Capture the bucket and pin each prefix once for a multi-file operation. */
function resolver(selected: Pick<R2Bucket, 'get'> | null) {
  const snapshots = new Map<string, Promise<Snapshot | null>>();
  return async (key: string): Promise<{key: string; generation?: string; missing?: boolean}> => {
    const [prefix, ...parts] = key.split('/');
    if (!selected || !SNAPSHOTS.has(prefix!)) return {key};
    if (!snapshots.has(prefix!)) snapshots.set(prefix!, (async () => {
      const pointer = await selected.get(`${prefix}/.r2-current.json`);
      if (!pointer) return null; // compatible legacy layout, until the first snapshot
      const current = await pointer.json() as ExternalJSON;
      if (current?.schema_version !== 1 || !HASH.test(current?.generation || '')) throw Error('Invalid feed release pointer');
      return releaseTable(selected, prefix!, current.generation);
    })());
    const snapshot = await snapshots.get(prefix!)!;
    if (!snapshot) return {key};
    const path = parts.join('/');
    const sha = Object.hasOwn(snapshot.files, path) ? snapshot.files[path] : undefined;
    if (sha === undefined) return {key, generation: snapshot.generation, missing: true};
    if (typeof sha !== 'string' || !HASH.test(sha)) throw Error('Invalid feed object hash');
    return {key: `${prefix}/.r2-objects/${sha}`, generation: snapshot.generation};
  };
}

/** Where a published feed's bytes live now: its object in the current release, or the same key before the first release.
 *  `missing` means the current release does not hold the file. A broken release pointer throws. */
export const releaseKey = (store: Pick<R2Bucket, 'get'>, key: string) => resolver(store)(key);

/** Request-scoped reader: manifest and tiles stay in one release during publication.
 *  A published-feed URL is read from R2 only; any other URL (api.weather.gov) is fetched. */
export const createFeedReader = (): (url: string) => Promise<ExternalJSON> => pinnedFeeds().read;

/** The same reader, which also tells by which digest a feed is published now, without reading the feed: its SHA-256 in the release or, in a store
 *  without releases (the older layout, and the live site as staging reads it), its ETag. Throws when the feed is not there or nothing tells. */
export function pinnedFeeds(): {read: (url: string) => Promise<ExternalJSON>; digest: (url: string) => Promise<string>} {
  const selected = bucket, resolve = resolver(selected);
  const digest = async (url: string) => {
    const key = feedKey(url), target = key ? await resolve(key) : null;
    if (!target || target.missing) throw Error('Feed absent from current release');
    if (target.generation) return target.key.split('/').at(-1)!;
    // Weak when it was compressed on the way: still the digest of the same file.
    const tag = /^(?:W\/)?((?:pc-)?[a-f0-9]{32})$/.exec((await selected?.head(target.key))?.etag ?? '')?.[1];
    if (!tag) throw Error('Feed has no digest');
    return tag;
  };
  const read = async (url: string) => {
    const key = feedKey(url);
    if (!key) return readUpstreamFeed(url);
    if (!selected) throw Error('Feed storage unavailable');
    const target = await resolve(key);
    if (target.missing) throw Error('Feed absent from current release');
    const object = await selected.get(target.key);
    if (object) return withholdsCatch(key) ? withoutCatchAt(key, await object.json()) : object.json();
    throw Error(target.generation ? 'Feed release object unavailable' : 'Feed unavailable');
  };
  return {read, digest};
}

/** Parsed JSON from R2, or undefined for an unbound/absent legacy feed. */
export async function readBucketJSON(url: string): Promise<ExternalJSON | undefined> {
  const selected = bucket, key = feedKey(url);
  if (!selected || !key) return undefined;
  const target = await resolver(selected)(key);
  if (target.missing) throw Error('Feed absent from current release');
  const object = await selected.get(target.key);
  if (object) return withholdsCatch(key) ? withoutCatchAt(key, await object.json()) : object.json();
  if (target.generation) throw Error('Feed release object unavailable');
  return undefined;
}

const contentType = (key: string): string => key.endsWith('.geojson.gz') ? 'application/gzip' : key.endsWith('.json') || key.endsWith('.geojson') ? 'application/json'
  : key.endsWith('.pmtiles') ? 'application/octet-stream' : key.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'application/octet-stream';
// Feeds named latest/index/manifest change in place; tiles are replaced per model cycle.
const cacheFor = (key: string): number => /(^|\/)(latest|index|manifest|status|health|intelligence|habitat-dynamics)[^/]*\.json$/.test(key) ? 60 : 300;
// R4-SC-08: a basemap archive named by its content (scripts/basemap/regions.py content_key: the first 16 hex of its
// SHA-256, published once, never overwritten) never changes bytes, so browsers keep it a year. A date-only name
// (ca-coast-YYYYMMDD.pmtiles, published before content names) may get new bytes and keeps cacheFor's lifetime.
export const CONTENT_NAMED_BASEMAP = /^tiles\/basemap\/ca-coast-\d{8}-[a-f0-9]{16}\.pmtiles$/;
export const IMMUTABLE = 'public, max-age=31536000, immutable';

function parseRange(header: string | null, size: number): {start: number; end: number} | 'invalid' | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!match || (match[1] === '' && match[2] === '')) return null;
  let start: number, end: number;
  if (match[1] === '') { const suffix = Number(match[2]); start = Math.max(0, size - suffix); end = size - 1; }
  else { start = Number(match[1]); end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1); }
  return start <= end && start < size ? {start, end} : 'invalid';
}

/** If-Range (RFC 9110 13.1.5): true when Range may be honored. A strong entity-tag must equal the strong current ETag; an HTTP-date must
 *  equal the modification time to the second and only counts when that time is known. Weak, malformed or stale validators fail. */
const ETAG_ONE = /^(W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/;
function ifRangeHolds(value: string | null, etag: string | null | undefined, modified: number | undefined): boolean {
  if (value === null) return true;
  if (ETAG_ONE.test(value)) return !value.startsWith('W/') && !!etag && !etag.startsWith('W/') && value === etag;
  const date = parseHttpDate(value);
  return Number.isFinite(date) && modified !== undefined && Number.isFinite(modified) && Math.floor(date / 1000) === Math.floor(modified / 1000);
}

/** Serve bytes with HTTP Range support (PMTiles reads by range). A failed If-Range ignores Range: whole 200, no Content-Range. */
export function rangeResponse(bytes: Uint8Array, request: Request, headers: Headers): Response {
  const size = bytes.byteLength, held = ifRangeHolds(request.headers.get('If-Range'), headers.get('ETag'), parseHttpDate(headers.get('Last-Modified') ?? ''));
  const range = held ? parseRange(request.headers.get('Range'), size) : null;
  headers.set('Accept-Ranges', 'bytes');
  if (range === 'invalid') { headers.set('Content-Range', `bytes */${size}`); return new Response(null, {status: 416, headers}); }
  if (!range) { headers.set('Content-Length', String(size)); return new Response(bytes, {status: 200, headers}); }
  headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  headers.set('Content-Length', String(range.end - range.start + 1));
  return new Response(bytes.slice(range.start, range.end + 1), {status: 206, headers});
}

// R2 objects up to this size are kept whole in the edge cache.
export const EDGE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const CONDITIONAL = ['Range', 'If-None-Match', 'If-Modified-Since', 'If-Match', 'If-Unmodified-Since', 'If-Range'];

/**
 * Edge cache for R2 feeds. The whole object is cached once (as a 200 with
 * Content-Length and ETag); the Workers Cache API answers Range and
 * conditional requests from it (206/304), so every PMTiles byte range comes
 * from one consistent object version. A Range miss is answered from R2 with
 * that range and fills the cache with the whole object after the reply.
 * Entries are keyed by the logical feed path, so a hit needs no R2 read (not
 * even the release pointer); a new release shows once max-age expires.
 */
type Fill = (object: {size: number; range?: R2Range; httpEtag?: string; body?: ReadableStream}) => Promise<void>;
const edgeKey = (request: Request, logicalKey: string, build: string | undefined, headers?: Headers): Request =>
  cacheKey(new URL('/feeds/' + logicalKey, request.url), {params: [], build, headers});
async function edgeLookup(request: Request, logicalKey: string, build: string | undefined): Promise<{cache: Cache | null; hit?: Response}> {
  const cache = edgeCache();
  if (!cache) return {cache: null};
  const conditional = new Headers();
  for (const name of CONDITIONAL) if (request.headers.has(name)) conditional.set(name, request.headers.get(name)!);
  try {
    const hit = await cache.match(edgeKey(request, logicalKey, build, conditional));
    if (hit) return {cache, hit: tagged(hit, 'hit')};
  } catch { /* fall through to R2 */ }
  return {cache};
}
function edgeFill(cache: Cache, request: Request, key: string, logicalKey: string, headers: Headers, ctx: WaitUntil, build: string | undefined, selected: R2Bucket): Fill {
  const whole = edgeKey(request, logicalKey, build);
  const snapshot = new Headers(headers);  // before the reply adds range/ETag headers; keeps X-Feed-Generation
  return async object => {
    if (!object || object.size > EDGE_CACHE_MAX_BYTES) return;
    const full = object.body && !object.range ? object as {size: number; httpEtag: string; body: ReadableStream} : await selected.get(key);
    if (!full?.body) return;
    const copy = new Headers(snapshot);
    copy.set('ETag', full.httpEtag); copy.set('X-Feed-Source', 'r2'); copy.set('Accept-Ranges', 'bytes');
    copy.set('Content-Length', String(full.size));
    await store(cache, whole, new Response(full.body, {status: 200, headers: copy}), ctx);
  };
}

const POSITIVE = ['If-Match', 'If-Unmodified-Since'];
// RFC 9110 entity-tag: optional W/, then a quoted run of etagc (no space, no inner quote, no control byte).
const ETAG_LIST = /[ \t]*(W\/)?("[\x21\x23-\x7e\x80-\xff]*")[ \t]*(?:,|$)/y;
// The trailing OWS [, OWS] is one whitespace run then an optional comma group: two adjacent runs made a long
// whitespace If-Match take quadratic time (seconds at 128 KB) before it failed.
const ETAG_VALID = /^[ \t]*(?:\*|(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"(?:[ \t]*,[ \t]*(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*")*[ \t]*(?:,[ \t]*)?)$/;
/** If-Match precondition over a strong ETag: `*` or a legal list holding an equal strong tag. Malformed lists fail. */
function ifMatchHolds(header: string, httpEtag: string | undefined): boolean {
  if (header.trim() === '*') return true;
  if (!httpEtag || httpEtag.startsWith('W/')) return false;
  let found = false, end = 0;
  ETAG_LIST.lastIndex = 0;
  for (let m = ETAG_LIST.exec(header); m; m = ETAG_LIST.exec(header)) {
    end = ETAG_LIST.lastIndex;
    if (!m[1] && m[2] === httpEtag) found = true;
    if (end >= header.length) break;
  }
  return end === header.length && found;
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY3 = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)', MON3 = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)', TIME = '(\\d{2}):(\\d{2}):(\\d{2})';
const HTTP_DATES: {re: RegExp; at: [day: number, month: number, year: number, time: number]}[] = [
  {re: new RegExp(`^${DAY3}, (\\d{2}) ${MON3} (\\d{4}) ${TIME} GMT$`), at: [1, 2, 3, 4]}, // IMF-fixdate
  {re: new RegExp(`^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\\d{2})-${MON3}-(\\d{2}) ${TIME} GMT$`), at: [1, 2, 3, 4]}, // obsolete RFC 850
  {re: new RegExp(`^${DAY3} ${MON3} ([ \\d]\\d) ${TIME} (\\d{4})$`), at: [2, 1, 6, 3]}, // obsolete asctime
];
/** Milliseconds for a syntactically valid HTTP-date (IMF-fixdate, RFC 850, asctime) naming a real calendar instant; NaN otherwise. */
function parseHttpDate(value: string): number {
  for (const {re, at} of HTTP_DATES) {
    const m = re.exec(value);
    if (!m) continue;
    const group = (index: number) => m[index] ?? '';
    const day = Number(group(at[0])), month = MONTHS.indexOf(group(at[1]));
    let year = Number(group(at[2]));
    if (group(at[2]).length === 2) { // RFC 850 two-digit year: more than 50 years ahead means the past century
      year += 2000;
      if (year > new Date().getUTCFullYear() + 50) year -= 100;
    }
    const hour = Number(group(at[3])), minute = Number(group(at[3] + 1)), second = Number(group(at[3] + 2));
    if (hour > 23 || minute > 59 || second > 59) return NaN;
    const date = new Date(Date.UTC(year, month, day, hour, minute, second));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) return NaN;
    return date.getTime();
  }
  return NaN;
}
/** Conditional headers for the one R2 get: standard precedence; an invalid If-Match list or If-Unmodified-Since date is not forwarded (judged here). */
function conditionalHeaders(request: Request): Headers {
  const out = new Headers(), get = (name: string) => request.headers.get(name);
  const match = get('If-Match'), unmodified = get('If-Unmodified-Since'), none = get('If-None-Match'), modified = get('If-Modified-Since');
  if (match !== null) { if (ETAG_VALID.test(match)) out.set('If-Match', match); }
  else if (unmodified !== null && Number.isFinite(parseHttpDate(unmodified))) out.set('If-Unmodified-Since', unmodified);
  if (none !== null) out.set('If-None-Match', none);
  else if (modified !== null) out.set('If-Modified-Since', modified);
  return out;
}
/** True when If-Match (or, without it, a valid If-Unmodified-Since) fails against the object R2 returned. */
function positiveFails(request: Request, object: {httpEtag?: string; uploaded?: Date}): boolean {
  const match = request.headers.get('If-Match'), unmodified = request.headers.get('If-Unmodified-Since');
  if (match !== null) return !ifMatchHolds(match, object.httpEtag);
  if (unmodified === null || !(object.uploaded instanceof Date)) return false;
  const since = parseHttpDate(unmodified);
  return Number.isFinite(since) && Math.floor(object.uploaded.getTime() / 1000) > Math.floor(since / 1000);
}

/**
 * GET /feeds/<branch>/<path>: from R2 (edge-cached, with Range and ETag); map
 * tiles R2 does not hold come from the bundled assets. Nothing is fetched from
 * GitHub. Returns null when the path is not a feed.
 */
export async function serveFeed(request: Request, path: string, assets: Fetcher | undefined, {ctx, build}: {ctx?: WaitUntil; build?: string} = {}): Promise<Response | null> {
  const logicalKey = feedKey(path);
  if (!logicalKey) return null;
  const survey = /^tiles\/relief\/[a-z0-9-]+\/[a-f0-9]{64}\/survey\/[a-f0-9]{64}\.geojson\.br$/.test(logicalKey);
  const selected = bucket;
  // A non-seafloor edge-cache hit answers before any R2 read; seafloor stays resolve-first and uncached.
  // If-Match / If-Unmodified-Since need the current object's metadata, so they never use the edge cache.
  const positive = POSITIVE.some(name => request.headers.has(name));
  // A daily data feed is never answered from stored bytes (they may hold withheld catch rows): no edge-cache hit.
  const withheld = withholdsCatch(logicalKey);
  const edge: {cache: Cache | null; hit?: Response} = selected && !survey && !positive && !withheld && !logicalKey.startsWith('tiles/seafloor/') ? await edgeLookup(request, logicalKey, build) : {cache: null};
  if (edge.hit) return edge.hit;
  // INC-300: outside /api/ an escaped exception is a bare 500 (middleware/error.ts), so a failed storage read or a
  // busy isolate answers a 503 the reader can retry.
  const unreadable = (error: unknown) => {
    const reason = error instanceof Error && typeof error.message === 'string' ? error.message.slice(0, 200) : 'unknown storage error';
    console.error('Feed storage unavailable', {key: logicalKey, reason});
    return new Response(JSON.stringify({error: 'Feed unavailable'}), {status: 503, headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '1'}});
  };
  let target: Awaited<ReturnType<ReturnType<typeof resolver>>>;
  try { target = await resolver(selected)(logicalKey); } catch (error) { return unreadable(error); }
  if (target.missing) return new Response('Not found', {status: 404, headers: {'Cache-Control': 'no-store'}});
  const key = target.key;
  // Seafloor source/cache/review prefixes are never feeds. Public archives
  // require a current publication receipt, even when old R2 bytes still exist.
  const seafloor = key.startsWith('tiles/seafloor/');
  let publication: ExternalJSON = null;
  let expectedHash: string | undefined;
  if (seafloor && (key.endsWith('.pmtiles') || key.endsWith('.geojson') || key.endsWith('.geojson.gz'))) {
    const exporting = !key.endsWith('.pmtiles');
    const slim = /\/habitat-slim-[a-f0-9]{16}\.geojson\.gz$/.test(key);   // SC-PERF-REEFDIET-1: the brief's slim reef file (content-addressed name), gated on the same manifest
    const match = exporting
      ? /^tiles\/seafloor\/regions\/([a-z0-9-]+)\/(?:habitat-export\.geojson(?:\.gz)?|habitat-slim-[a-f0-9]{16}\.geojson\.gz)$/.exec(key)
      : /^tiles\/seafloor\/seafloor-([a-z0-9-]+)\.pmtiles$/.exec(key);
    if (!match || !bucket) return new Response('Not found', {status: 404});
    let manifest: ExternalJSON;
    try { manifest = await (await bucket.get(`tiles/seafloor/manifest-${match[1]}.json`))?.json(); }
    catch { manifest = null; }
    publication = manifest;
    expectedHash = slim ? manifest?.slim_sha256 : exporting ? manifest?.export_sha256 : manifest?.archive_sha256;
    const expires = Date.parse(manifest?.expires_at);
    if (manifest?.status !== 'ready' || manifest?.region !== match[1] || (exporting && (slim ? manifest?.slim_file : manifest?.export_file) !== key.split('/').at(-1)) || !Number.isFinite(expires) || expires <= Date.now() || !/^[a-f0-9]{64}$/.test(expectedHash || '')) {
      return new Response('Seafloor screening unavailable or expired', {status: 503, headers: {'Cache-Control': 'no-store'}});
    }
  }
  const cacheControl = seafloor ? 'no-store' : CONTENT_NAMED_BASEMAP.test(logicalKey) ? IMMUTABLE : `public, max-age=${cacheFor(logicalKey)}`;
  const headers = new Headers({'Content-Type': contentType(logicalKey),
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'ETag, Content-Range, Content-Length, Accept-Ranges, X-Feed-Generation'});
  if (target.generation) headers.set('X-Feed-Generation', target.generation);
  if (withheld) {
    // Parsed, catch rows removed and re-encoded; validators name the served bytes, never the stored ones.
    // Every outcome ends here: stored bytes and stored validators are never served for a withheld key.
    const unavailable = (status: number) => new Response(JSON.stringify({error: 'Feed unavailable'}), {status, headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}});
    if (!selected) return unavailable(503);
    let bytes: Uint8Array;
    try {
      const object = await selected.get(key);
      if (!object) return unavailable(target.generation ? 503 : 404);
      bytes = new TextEncoder().encode(JSON.stringify(withoutCatchAt(logicalKey, await object.json())));
    } catch { return unavailable(503); }
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
    const etag = `"pc-${digest.slice(0, 32)}"`;
    headers.set('ETag', etag);
    headers.set('X-Feed-Source', 'r2');
    const none = request.headers.get('If-None-Match');
    if (none !== null && (none.trim() === '*' || none.split(',').some(tag => tag.trim().replace(/^W\//, '') === etag))) return new Response(null, {status: 304, headers});
    if (request.headers.has('If-Match') && !ifMatchHolds(request.headers.get('If-Match')!, etag)) {
      headers.set('Cache-Control', 'no-store');
      return new Response(null, {status: 412, headers});
    }
    return rangeResponse(bytes, request, headers);
  }
  if (selected) {
    // Seafloor archives are gated on a live publication receipt and never cached.
    const fill = edge.cache && !seafloor ? edgeFill(edge.cache, request, key, logicalKey, headers, ctx, build, selected) : undefined;
    const conditional = conditionalHeaders(request);
    let object: R2Object | R2ObjectBody | null;
    try { object = await selected.get(key, {range: request.headers, onlyIf: conditional}) as R2Object | R2ObjectBody | null; }
    catch (error) { return unreadable(error); }
    if (object) {
      if (publication && object.customMetadata?.sha256 !== expectedHash) {
        return new Response('Seafloor archive revision unavailable', {status: 503, headers});
      }
      headers.set('ETag', object.httpEtag);
      headers.set('X-Feed-Source', 'r2');
      headers.set('Accept-Ranges', 'bytes');
      if (positiveFails(request, object)) {
        // A failed If-Match / If-Unmodified-Since is 412, never 304 (the caller's copy is not "current"); never cached.
        if ('body' in object) await (object.body as ReadableStream | null)?.cancel().catch(() => {});
        headers.set('Cache-Control', 'no-store');
        return new Response(null, {status: 412, headers});
      }
      if (edge.cache) headers.set('X-SC-Cache', 'miss');
      if (!('body' in object)) return new Response(null, {status: 304, headers});
      if (object.range && request.headers.has('Range') && !ifRangeHolds(request.headers.get('If-Range'), object.httpEtag, object.uploaded instanceof Date ? object.uploaded.getTime() : undefined)) {
        // If-Range failed: ignore Range and send the whole file, read only at the ETag just checked so no two versions are joined.
        await (object.body as ReadableStream | null)?.cancel().catch(() => {});
        let whole: R2Object | R2ObjectBody | null;
        try { whole = await selected.get(key, {onlyIf: new Headers({'If-Match': object.httpEtag})}) as R2Object | R2ObjectBody | null; }
        catch (error) { return unreadable(error); }
        if (!whole || !('body' in whole) || whole.httpEtag !== object.httpEtag) {
          if (whole && 'body' in whole) await (whole.body as ReadableStream | null)?.cancel().catch(() => {});
          return new Response('Feed object changed; retry', {status: 503, headers: {'Cache-Control': 'no-store', 'Retry-After': '1'}});
        }
        object = whole;
      }
      // These bytes are already encoded. Only successful R2 bodies get representation headers.
      const representation: ResponseInit = {};
      if (survey) {
        headers.set('Content-Type', 'application/geo+json');
        headers.set('Content-Encoding', 'br');
        representation.encodeBody = 'manual';
      }
      if (object.range && request.headers.has('Range')) {
        // The Workers runtime reports every R2Range key, unset ones as undefined ({offset, length, suffix: undefined}),
        // so test the suffix value, not the key: `'suffix' in range` labelled every cold offset read "bytes NaN-NaN".
        const range = object.range as {offset?: number | null; length?: number | null; suffix?: number | null};
        const suffix = typeof range.suffix === 'number';
        const offset = suffix ? Math.max(0, object.size - range.suffix!) : range.offset ?? 0;
        const length = suffix ? object.size - offset : range.length ?? object.size - offset;
        headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
        headers.set('Content-Length', String(length));
        if (fill) { const filled = fill({size: object.size, range: object.range}).catch(() => {}); if (ctx?.waitUntil) ctx.waitUntil(filled); else await filled; }
        return new Response((object as R2ObjectBody).body, {status: 206, headers, ...representation});
      }
      headers.set('Content-Length', String(object.size));
      if (fill && object.size <= EDGE_CACHE_MAX_BYTES) {
        const [reply, keep] = ((object as R2ObjectBody).body as ReadableStream).tee();
        await fill({size: object.size, httpEtag: object.httpEtag, body: keep});
        return new Response(reply, {status: 200, headers});
      }
      return new Response((object as R2ObjectBody).body, {status: 200, headers, ...representation});
    }
  }
  if (target.generation) return new Response('Feed release object unavailable', {status: 503, headers: {'Cache-Control': 'no-store'}});
  // Only a successful archive response keeps the year-long immutable policy: every miss or error is no-store,
  // so a request during a temporary outage can never pin "Not found" for the content-named archive.
  headers.set('Cache-Control', 'no-store');
  if (seafloor || survey) return new Response('Not found', {status: 404, headers});
  if (key.startsWith('tiles/')) {  // map tiles ship with the site until R2 is connected
    const response = assets ? await assets.fetch(new Request(new URL('/' + key, request.url))) : null;
    if (!response?.ok) return new Response('Not found', {status: 404, headers});
    headers.set('Cache-Control', cacheControl);
    headers.set('X-Feed-Source', 'assets');
    for (const name of ['ETag', 'Last-Modified']) if (response.headers.has(name)) headers.set(name, response.headers.get(name)!);  // If-Range validators from the same bytes
    return rangeResponse(new Uint8Array(await response.arrayBuffer()), request, headers);
  }
  // No bucket bound (local dev, or past the cost ceiling): the feed is unavailable, never fetched elsewhere.
  if (!selected) return new Response(JSON.stringify({error: 'Feed unavailable'}), {status: 503, headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}});
  return new Response(JSON.stringify({error: 'Feed unavailable'}), {status: 404, headers});
}

/**
 * A published regional feed as parsed JSON from R2 (see createFeedReader); any
 * other URL through the named cache, then the network. Throws when unavailable.
 */
export async function readFeed(url: string): Promise<ExternalJSON> { return createFeedReader()(url); }

// api.weather.gov requires an identifying User-Agent; sent to that exact https host only.
export const NWS_HEADERS = Object.freeze({'User-Agent': 'SkipperCast-worker (+https://skippercast.com)', Accept: 'application/geo+json'});

const NWS_MAX_AGE = 10 * 60_000, NWS_CLOCK_SKEW = 60_000;
const NWS_RECEIVED = 'X-SC-NWS-Received', NWS_DATE = 'X-SC-NWS-Date', NWS_AGE = 'X-SC-NWS-Age';

function checkNwsTransport(response: Response, now: number, cached: boolean): void {
  const headers = response.headers;
  if(response.status!==200 || headers.has('Content-Range') || headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase()!=='application/geo+json') {
    throw Error('Invalid NWS active-alert response');
  }
  // Cache API can set its own Date/Age. Use the original HTTP evidence and add time spent in our cache.
  // `updated` dates the bulletin content; it can stay old in quiet zones even on a fresh HTTP response.
  const received = cached ? Number(headers.get(NWS_RECEIVED)) : now;
  const date = parseHttpDate(headers.get(cached ? NWS_DATE : 'Date') ?? '');
  const age = headers.get(cached ? NWS_AGE : 'Age');
  const ageMs = age === null ? 0 : /^\d+$/.test(age) ? Number(age) * 1000 : NaN;
  if(!Number.isSafeInteger(received) || received<=0 || received>now+NWS_CLOCK_SKEW ||
     !Number.isFinite(date) || date>received+NWS_CLOCK_SKEW || !Number.isSafeInteger(ageMs) ||
     Math.max(0, received-date, ageMs)+Math.max(0, now-received)>NWS_MAX_AGE) {
    throw Error('Invalid or stale NWS active-alert HTTP age');
  }
}

function decodeNwsBulletin(text: string): ExternalJSON {
  let value: ExternalJSON;
  // JSON.parse errors can include a slice of the response body.
  try { value=JSON.parse(text); } catch { throw Error('Invalid NWS active-alert JSON'); }
  if(value?.type!=='FeatureCollection' || !Array.isArray(value.features)) throw Error('Invalid NWS active-alert collection');
  const page = value.pagination;
  if(page!=null && (typeof page!=='object' || Array.isArray(page) || page.next!=null)) {
    // Never a reading. What it does list applies all the same: trip-zones.ts takes that from here.
    throw Object.assign(Error('Incomplete NWS active-alert collection'),{partial:value.features});
  }
  return value;
}

async function readUpstreamFeed(url: string): Promise<ExternalJSON> {
  let stage='r2';
  try{
    // Never a published feed (those are R2 only); NWS alerts and other reviewed public URLs.
    stage='cache';
    const key=new Request(url),target=new URL(url),nws=target.protocol==='https:'&&target.hostname==='api.weather.gov';
    const active=nws&&target.pathname==='/alerts/active';
    let cache:Cache|null|undefined,cached:Response|undefined;
    // The named cache is optional; a cache failure must never disable public feeds.
    try{cache=await (globalThis as {caches?:CacheStorage}).caches?.open('skippercast-public-feeds-v1');cached=await cache?.match(key);}catch{cache=null;}
    if(cached){
      if(!active)return cached.json();
      // Old entries stored only generic JSON and lost the source HTTP headers. Read the usual URL instead.
      if(cached.headers.has(NWS_RECEIVED) || cached.headers.get('Content-Type')!=='application/json'){
        checkNwsTransport(cached,Date.now(),true);
        return decodeNwsBulletin(await cached.text());
      }
    }
    // Workers supports manual redirects; response.ok rejects every 3xx below.
    stage='fetch';const response=await fetch(url,{signal:AbortSignal.timeout(18000),redirect:'manual',...(nws?{headers:NWS_HEADERS}:{})});
    if(!response.ok)throw Error('feed HTTP '+response.status);
    stage='decode';const received=Date.now();if(active)checkNwsTransport(response,received,false);
    const text=await response.text();if(text.length>15000000)throw Error('feed too large');const value=active?decodeNwsBulletin(text):JSON.parse(text);
    stage='cache-write';if(cache)try{
      const headers=new Headers({'Content-Type':'application/json','Cache-Control':'public,max-age=300'});
      if(active){
        headers.set('Content-Type',response.headers.get('Content-Type')!);
        headers.set(NWS_RECEIVED,String(received));headers.set(NWS_DATE,response.headers.get('Date')!);
        const age=response.headers.get('Age');if(age!==null)headers.set(NWS_AGE,age);
      }
      await cache.put(key,new Response(text,{headers}));
    }catch{console.warn('Public feed cache write unavailable');}return value;
  }catch(error){
    // Only reviewed, public feed URLs reach here. Never include request headers.
    console.error('Regional feed unavailable',{stage,host:new URL(url).host,reason:String((error as Error).message).slice(0,200)});throw error;
  }
}
