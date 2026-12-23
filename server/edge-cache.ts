// Edge caching and per-IP rate limits for the anonymous read endpoints
// (/api/om, /api/forecast, /api/intelligence, /api/habitat and R2 /feeds/).
//
// Both are optional: without the shared default cache or a Rate Limiting
// binding (local tests, a bare wrangler dev) each quietly does nothing. A cache or
// limiter failure must never take a public feed down: lookups, writes and
// limit checks fail open.

/** The Workers shared cache, or null where it is unavailable. */
export function edgeCache(): Cache | null {
  try { return (globalThis as {caches?: CacheStorage}).caches?.default ?? null; } catch { return null; }
}

/**
 * Cache key for a public GET: same origin and path, only the named query
 * parameters (all of them when `params` is omitted), in stable name order, plus
 * the build id so a deploy never serves output computed by older code. Values of
 * a repeated name keep their request order: the producer reads the first one, so
 * `a=1&a=3` and `a=3&a=1` are different requests.
 */
export interface CacheKeyOptions {params?: string[]; build?: string; headers?: Headers}
export function cacheKey(url: URL | string, {params, build = 'dev', headers}: CacheKeyOptions = {}): Request {
  const source = new URL(url), key = new URL(source.origin + source.pathname);
  const entries = [...source.searchParams].filter(([name]) => !params || params.includes(name))
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  for (const [name, value] of entries) key.searchParams.append(name, value);
  key.searchParams.set('sc-build', build);
  return new Request(key.href, headers ? {headers} : undefined);
}

/**
 * Internal header holding a stored copy's own Cache-Control ('' when it had none).
 * cache.match() returns a copy whose browser max-age the zone's Browser Cache TTL
 * (4 hours by default) has raised, so tagged() puts the Worker's policy back on a
 * hit and drops this header. Edge lifetime still comes from the stored Cache-Control.
 */
export const STORED_CACHE_CONTROL = 'X-SC-Stored-Cache-Control';

/** A copy of the response marked X-SC-Cache: hit|miss, with a stored copy's own Cache-Control restored. */
export function tagged(response: Response, state: 'hit' | 'miss'): Response {
  const out = new Response(response.body, response);
  const policy = out.headers.get(STORED_CACHE_CONTROL);
  if (policy !== null) {
    if (policy) out.headers.set('Cache-Control', policy); else out.headers.delete('Cache-Control');
    out.headers.delete(STORED_CACHE_CONTROL);
  }
  out.headers.set('X-SC-Cache', state);
  return out;
}

/** Store a 200 response under key, after the reply when ctx.waitUntil exists. */
/** The part of ExecutionContext the Worker uses; absent in direct test calls. */
export type WaitUntil = {waitUntil(promise: Promise<unknown>): void} | undefined;

export async function store(cache: Cache | null, key: Request, response: Response, ctx: WaitUntil): Promise<void> {
  if (!cache || response.status !== 200) return;
  const warn = () => console.warn('Edge cache write unavailable');
  // The write is optional: a put() that throws before returning a promise is
  // as harmless as one that rejects, and so is a context that cannot register it.
  let write: Promise<void>;
  try {
    const copy = new Response(response.body, response);
    copy.headers.set(STORED_CACHE_CONTROL, response.headers.get('Cache-Control') ?? '');
    write = Promise.resolve(cache.put(key, copy)).catch(warn);
  } catch { warn(); return; }
  try { if (ctx?.waitUntil) { ctx.waitUntil(write); return; } } catch { warn(); }
  await write;
}

/**
 * Serve key from the edge cache, or produce() it and store 200s.
 * `extra` responses produced alongside (same upstream read) are stored too.
 */
export interface Produced {response: Response; extra?: [Request, Response][]; /** false: answer with it, but leave the stored copy alone. */ keep?: boolean}
export async function cached(key: Request, ctx: WaitUntil, produce: () => Promise<Produced>,
  onMiss?: () => Promise<Response | null>): Promise<Response> {
  const cache = edgeCache();
  if (cache) {
    try { const hit = await cache.match(key); if (hit) return tagged(hit, 'hit'); }
    catch { /* fall through to the origin */ }
  }
  // A gate that applies only to work the cache could not answer (a per-IP
  // limit on origin reads, say); a response from it is returned as is.
  const refused = onMiss ? await onMiss() : null;
  if (refused) return refused;
  const {response, extra = [], keep = true} = await produce();
  if (cache && keep && response.status === 200) {
    await store(cache, key, response.clone(), ctx);
    for (const [otherKey, other] of extra) await store(cache, otherKey, other, ctx);
  }
  return tagged(response, 'miss');
}

// ---- rate limits -------------------------------------------------------------

export const RETRY_AFTER_SECONDS = 60;

/** True when the Rate Limiting binding says this key is over its limit. */
export async function overLimit(limiter: RateLimit | undefined, key: string): Promise<boolean> {
  if (typeof limiter?.limit !== 'function') return false;
  try { return (await limiter.limit({key}))?.success === false; }
  catch { return false; }
}

/**
 * The client's identity for per-address limits: the IPv4 address, or the IPv6
 * /64 network. One subscriber or host holds a whole /64 and can send from any
 * address in it, so a per-address IPv6 key would give one client 2^64 budgets.
 */
export function clientIP(request: Request): string {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  return ip.includes(':') ? ipv6Network(ip) ?? ip : ip;
}

/** `2001:db8:0:1::/64` for any address in that /64, or null when `ip` is not a plain IPv6 address. */
function ipv6Network(ip: string): string | null {
  const halves = ip.toLowerCase().split('::');
  if (halves.length > 2) return null;
  const split = (half: string | undefined): string[] => !half ? [] : half.split(':');
  const head = split(halves[0]), tail = split(halves[1]), last = halves.length === 1 ? head : tail;
  const low = last.at(-1) ?? '';
  if (low.includes('.')) {   // embedded IPv4: the low 32 bits, as four decimal octets without leading zeroes (RFC 3986 dec-octet)
    const octets = low.split('.');
    if (octets.length !== 4 || !octets.every(o => o.length >= 1 && o.length <= 3 && (o.length === 1 || o[0] !== '0') && [...o].every(ch => ch >= '0' && ch <= '9') && Number(o) <= 255)) return null;
    last.splice(-1, 1, '0', '0');
  }
  const given = [...head, ...tail];
  if (!given.every(g => g.length >= 1 && g.length <= 4 && [...g].every(ch => '0123456789abcdef'.includes(ch)))) return null;
  if (halves.length === 1 ? given.length !== 8 : given.length > 7) return null;
  const full = halves.length === 1 ? given : [...head, ...Array<string>(8 - given.length).fill('0'), ...tail];
  return full.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':') + '::/64';
}

export function tooManyRequests(): Response {
  return new Response(JSON.stringify({error: 'Too many requests; try again in a minute.'}), {status: 429,
    headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': String(RETRY_AFTER_SECONDS)}});
}
