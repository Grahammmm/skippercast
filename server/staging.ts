// The staging copy (docs/staging.md): the production Worker, unchanged, behind this wrapper. Only
// scripts/staging/entry.mjs imports it, so nothing here is in the production bundle.
//
//   - it hands the Worker only the bindings, variables and secrets named below, so a push, text or social
//     key added by hand in the dashboard is never seen: staging can't send anything to anyone;
//   - it reads the live public feeds over https (GET, no credentials). Staging's own bucket counts only while
//     TEST_FEEDS is in it: so R2 is read about once a minute, and every other forecast is surely the live one;
//   - a private bucket of its own, bound as the live site's ADVISOR_MEDIA: an erase keeps the copy of its list there (fleet/erase.ts). The advisor stays off;
//   - three paths of its own for the job that plays our computer in the erase proof (staging-door.ts);
//   - every page says it is a test copy, every answer tells search engines to stay away, and VERSION_PATH
//     answers with the commit that is running.
import type {Env} from './env.ts';
import {door, DOOR} from './staging-door.ts';
import type {Handlers} from './staging-door.ts';
import {MAIL_SETTINGS, outside} from './staging-outside.ts';
import type {StagingMailBindings} from './staging-outside.ts';

/** The live site: read over https only, never bound. */
export const LIVE_SITE = 'https://skippercast.com';
export const VERSION_PATH = '/deploy.json';
export const STAGING_BINDINGS = Object.freeze(['ASSETS', 'DB', 'FEEDS', 'ADVISOR_MEDIA', 'TRIP_QUEUE', 'PUBLIC_LIMITER', 'FEED_LIMITER'] as const);
export const STAGING_VARS = Object.freeze(['IDENTITY_PROVIDER', 'BOAT_LOOKUP_ENABLED', 'BOAT_LOOKUP_GLOBAL_DAILY_LIMIT',
  'COST_CEILING_R2_READS_PER_DAY', 'STAGING_COMMIT', 'TERMS_STAND_IN', 'TRIP_LIMITS_FROM', 'FLEET_ENABLED', 'PUBLIC_PAGES_ENABLED'] as const);
/** The Worker's own keys, stored in the repository as BP_TEST_<name>. */
export const STAGING_SECRETS = Object.freeze(['PHONE_HASH_KEY', 'LINK_SIGNING_KEY', 'SESSION_SIGNING_KEY', 'TEST_CALLER_KEY'] as const);

type Bucket = R2Bucket;
type Fetcher_ = (url: string, init: RequestInit) => Promise<Response>;

// The public feed keys (server/feeds.ts SAFE), without the publisher's own .r2- files, which the live site never serves.
const PUBLIC_FEED = /^(?:conditions|data|forecasts|tiles)\/(?!\.r2-|.*(?:\.\.|\/\.r2-))[A-Za-z0-9._/-]{1,300}$/;
const FORWARDED = ['Range', 'If-None-Match', 'If-Modified-Since', 'If-Match', 'If-Unmodified-Since', 'If-Range'];

// Where a feed file came from is part of its ETag: "live-..." or "test-...". So every answer built from it says it
// itself, also one from the edge cache or from another Worker instance, and the read-back needs no second request.
const named = (tag: string, from: 'live' | 'test'): string => tag.replace('"', `"${from}-`);
/** The conditional headers as the store that holds the file knows them, without that mark. */
function copied(out: Headers, source: Headers): Headers {
  for (const name of FORWARDED) if (source.has(name)) out.set(name, source.get(name)!.replace(/"(?:live|test)-/g, '"'));
  return out;
}
function forwarded(...sources: unknown[]): Headers {
  const out = new Headers({'Accept-Encoding': 'identity', 'User-Agent': 'SkipperCast-staging'});
  for (const source of sources) if (source instanceof Headers) copied(out, source);
  return out;
}

/** A made-up file from staging's own bucket, marked as one. */
async function testObject(own: Bucket, key: string, options?: R2GetOptions): Promise<R2Object | R2ObjectBody | null> {
  const onlyIf = options?.onlyIf instanceof Headers ? copied(new Headers(), options.onlyIf) : options?.onlyIf;
  return testMarked(await own.get(key, {...options, onlyIf} as R2GetOptions));
}
function testMarked(object: R2Object | R2ObjectBody | null): R2Object | R2ObjectBody | null {
  if (!object) return null;
  const {key, version, size, etag, uploaded, httpMetadata, customMetadata, checksums, storageClass, range} = object;
  const out = {key, version, size, etag, uploaded, httpMetadata, customMetadata, checksums, storageClass, range,
    httpEtag: named(object.httpEtag, 'test'), writeHttpMetadata: (headers: Headers) => object.writeHttpMetadata(headers)};
  if (!('body' in object)) return out as unknown as R2Object;
  return {...out, body: object.body, get bodyUsed() { return object.bodyUsed; },
    arrayBuffer: () => object.arrayBuffer(), text: () => object.text(), json: () => object.json(), blob: () => object.blob()} as unknown as R2ObjectBody;
}

/** One live feed file as the R2 object the Worker expects, or null when the live site has none. */
async function liveObject(key: string, method: 'GET' | 'HEAD', options: R2GetOptions | undefined, fetcher: Fetcher_): Promise<R2Object | R2ObjectBody | null> {
  if (!PUBLIC_FEED.test(key)) return null;
  const response = await fetcher(`${LIVE_SITE}/feeds/${key}`, {method, headers: forwarded(options?.range, options?.onlyIf), redirect: 'manual', signal: AbortSignal.timeout(15000)});
  if (response.status === 404) { await response.body?.cancel(); return null; }
  const unchanged = response.status === 304 || response.status === 412;
  if (!unchanged && response.status !== 200 && response.status !== 206) { await response.body?.cancel(); throw Error(`live feed answered ${response.status}`); }
  const part = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '');
  // A length is trusted only when the bytes came as stored; otherwise the body is read to count it.
  const stated = response.headers.has('Content-Encoding') ? NaN : Number(response.headers.get('Content-Length') ?? NaN);
  const whole = method === 'GET' && !unchanged && !part && !Number.isFinite(stated) ? await response.arrayBuffer() : null;
  const size = part ? Number(part[3]) : whole ? whole.byteLength : Number.isFinite(stated) ? stated : 0;
  const etag = response.headers.get('ETag') ?? '';
  const object = {
    key, size, httpEtag: named(etag, 'live'), etag: etag.replaceAll('"', ''), version: etag, uploaded: new Date(response.headers.get('Last-Modified') ?? Date.now()),
    httpMetadata: {}, customMetadata: {}, checksums: {}, storageClass: 'Standard', writeHttpMetadata() {},
    ...(part ? {range: {offset: Number(part[1]), length: Number(part[2]) - Number(part[1]) + 1}} : {}),
  };
  if (method === 'HEAD' || unchanged) return object as unknown as R2Object;
  const body = whole ? new Response(whole) : response;
  return {...object, body: body.body, get bodyUsed() { return body.bodyUsed; },
    arrayBuffer: () => body.arrayBuffer(), text: () => body.text(), json: () => body.json(), blob: () => body.blob()} as unknown as R2ObjectBody;
}

/** The switch for made-up feeds: while an object with this name is in staging's bucket, a file there is read before the live one. */
export const TEST_FEEDS = 'staging/test-feeds-on';
const SWITCH_MS = 60_000;
const seen = new WeakMap<object, {at: number; on: Promise<boolean>}>();
/** Whether the switch is on: looked at once a minute for each bucket and Worker instance. When R2 doesn't answer, it is off. */
export function testFeeds(own: Bucket, now = Date.now()): Promise<boolean> {
  const last = seen.get(own);
  if (last && now - last.at < SWITCH_MS && now >= last.at) return last.on;
  const on = own.head(TEST_FEEDS).then(Boolean, () => false);
  seen.set(own, {at: now, on});
  return on;
}

/** What the app sees as its bucket: the live public feeds, or made-up ones while the switch is on. The app itself writes and lists nothing in R2. */
export function stagingFeeds(own: Bucket, fetcher: Fetcher_ = (url, init) => fetch(url, init)): Bucket {
  return new Proxy(own, {get(target, name) {
    if (name === 'get') return async (key: string, options?: R2GetOptions) => (await testFeeds(target) ? await testObject(target, key, options) : null) ?? liveObject(key, 'GET', options, fetcher);
    if (name === 'head') return async (key: string) => (await testFeeds(target) ? testMarked(await target.head(key)) : null) ?? liveObject(key, 'HEAD', undefined, fetcher);
    if (typeof name === 'string' && ['put', 'delete', 'list', 'createMultipartUpload', 'resumeMultipartUpload'].includes(name)) return async () => { throw Error(`Staging's app may not ${name} in R2`); };
    return Reflect.get(target, name, target);
  }});
}

/** What the production code may see: the names above and nothing else. */
export function stagingEnv(env: Env, origin = '', fetcher?: Fetcher_): Env {
  const out: Record<string, unknown> = {};
  for (const name of [...STAGING_BINDINGS, ...STAGING_VARS, ...STAGING_SECRETS]) {
    const value = (env as Record<string, unknown>)[name];
    if (value !== undefined) out[name] = value;
  }
  if (env.FEEDS) out.FEEDS = stagingFeeds(env.FEEDS, fetcher);
  Object.assign(out, MAIL_SETTINGS);   // made up: letters go no further than staging-outside.ts
  if (origin) out.EXTRA_ORIGINS = origin;   // sign-in and saves from this address; Cloudflare routes only our own host here
  return out as Env;
}

export const BANNER = '<div role="note" data-staging style="position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:2147483647;'
  + 'pointer-events:none;padding:2px 10px;border-radius:0 0 8px 8px;background:#b3261e;color:#fff;font:700 12px/16px system-ui,sans-serif;'
  + 'white-space:nowrap">Test copy. Not for trip planning.</div>';

/** The answer with the search-engine header and, on a page, the test-copy line and title. */
export async function marked(response: Response, method: string, origin: string): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  const location = headers.get('Location');
  if (location?.startsWith(LIVE_SITE + '/')) headers.set('Location', origin + location.slice(LIVE_SITE.length));
  const page = /^text\/html\b/i.test(headers.get('Content-Type') ?? '');
  // The page's bytes change here, so its stored validators and length no longer describe it.
  if (page) for (const name of ['ETag', 'Last-Modified', 'Content-Length']) headers.delete(name);
  const init = {status: response.status, statusText: response.statusText, headers};
  if (!page || method === 'HEAD' || !response.body) {
    // Feed bytes that are already compressed (server/feeds.ts, survey tiles) are passed on as they are.
    return new Response(response.body, headers.has('Content-Encoding') ? {...init, encodeBody: 'manual'} as ResponseInit : init);
  }
  const html = await response.text();
  const body = /<body\b[^>]*>/i;
  const lined = body.test(html) ? html.replace(body, tag => tag + BANNER) : BANNER + html;
  return new Response(lined.replace(/<title>/i, '<title>TEST COPY · '), init);
}

// The front door (release/rebuild-a/server/worker/front-door.mjs) serves the current app to the live site's own
// address only. For reads of its pages staging asks in that name, so testers see the app members see. Accounts and
// saves keep staging's own address: a passkey belongs to the address it was made on.
const frontDoor = (path: string): boolean => path === '/' || path === '/terms' || path === '/licenses' || path.startsWith('/rebuild-a/');

export interface ProductionWorker {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response>;
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void>;
  queue(batch: MessageBatch<never>, env: Env): Promise<void>;
}

interface OwnersBody {owners?: unknown[]; owner?: unknown; slot?: unknown}
const ownersOf = (body: unknown): unknown[] => { const {owners, owner} = (body ?? {}) as OwnersBody; return Array.isArray(owners) ? owners : [owner]; };
/**
 * Production's consumer, watched from outside, for one made-up person with one trip: the quarter hour is written down
 * when the message with his name was acknowledged and he wasn't sent on or sent again. The app leaves a trip out by
 * itself only outside its watch, so scripts/staging/seed.sql counts no row outside those 72 hours. Never a reason for a check to fail.
 */
const CLOCK = 'staging-clock';
async function watchedQueue(production: ProductionWorker, batch: MessageBatch<never>, env: Env): Promise<void> {
  const checked: {owner: unknown; slot: unknown}[] = [], again = new Set<unknown>(), queue = env.TRIP_QUEUE as Queue<unknown> | undefined;
  const sending = queue && {send: (body: unknown, options?: QueueSendOptions) => queue.send(body, options),
    sendBatch: (list: MessageSendRequest<unknown>[], options?: QueueSendBatchOptions) => { for (const {body} of list) for (const owner of ownersOf(body)) again.add(owner); return queue.sendBatch(list, options); }};
  const messages = batch.messages.map(message => ({id: message.id, timestamp: message.timestamp, body: message.body, attempts: message.attempts, retry: (options?: QueueRetryOptions) => message.retry(options),
    ack: () => { for (const owner of ownersOf(message.body)) checked.push({owner, slot: (message.body as OwnersBody | undefined)?.slot}); message.ack(); }}));
  // The consumer tells its two queues apart by production's names (server/trip-queue.ts).
  await production.queue({queue: batch.queue.replace(/-staging$/, ''), messages, metadata: batch.metadata,
    ackAll: () => batch.ackAll(), retryAll: (options?: QueueRetryOptions) => batch.retryAll(options)} as unknown as MessageBatch<never>, {...env, ...sending && {TRIP_QUEUE: sending}} as Env);
  const rows = checked.filter(row => row.owner === CLOCK && !again.has(CLOCK) && typeof row.slot === 'string');
  // The dead-letter queue is acknowledged too, and nobody was checked there.
  if (rows.length && env.DB && !batch.queue.includes('-dlq')) await env.DB.prepare("INSERT OR IGNORE INTO staging_checks(owner,slot,at) SELECT json_extract(value,'$.owner'),json_extract(value,'$.slot'),? FROM json_each(?)")
    .bind(new Date().toISOString(), JSON.stringify(rows)).run().catch(() => console.error('A trip check was not counted'));
}

export function stagingWorker(production: ProductionWorker, fetcher?: Fetcher_, jobs?: Handlers) {
  const live = fetcher ?? ((url: string, init: RequestInit) => fetch(url, init));
  let bindings: StagingMailBindings | undefined;   // the same bindings for every event of this Worker
  return {
    /** What entry.mjs puts in the place of `fetch`. */
    outside: (real: Parameters<typeof outside>[1]) => outside(() => bindings, real),
    async fetch(request: Request, env: Env & StagingMailBindings, ctx: ExecutionContext): Promise<Response> {
      bindings = env;
      const url = new URL(request.url), read = request.method === 'GET' || request.method === 'HEAD';
      const own = (body: string, type: string) => marked(new Response(request.method === 'HEAD' ? null : body, {headers: {'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}}), request.method, url.origin);
      if (read && url.pathname === VERSION_PATH) return own(JSON.stringify({service: 'SkipperCast test copy', staging: true, commit: env.STAGING_COMMIT ?? null, test_feeds: env.FEEDS ? await testFeeds(env.FEEDS) : false}) + '\n', 'application/json');
      if (read && url.pathname === '/robots.txt') return own('User-agent: *\nDisallow: /\n', 'text/plain; charset=utf-8');
      if (url.pathname.startsWith(DOOR)) return marked(await door(request, stagingEnv(env, url.origin, fetcher), env.TEST_CALLER_KEY, jobs), request.method, url.origin);
      // Map tiles are large files read in pieces: passed straight through from the live site.
      const tile = url.pathname.slice('/feeds/'.length);
      if (read && url.pathname.startsWith('/feeds/tiles/') && PUBLIC_FEED.test(tile)) {
        return marked(await live(LIVE_SITE + url.pathname, {method: request.method, headers: forwarded(request.headers), redirect: 'manual', signal: request.signal}), request.method, url.origin);
      }
      const asked = read && frontDoor(url.pathname) ? new Request(LIVE_SITE + url.pathname + url.search, request) : request;
      return marked(await production.fetch(asked, stagingEnv(env, url.origin, fetcher), ctx), request.method, url.origin);
    },
    async scheduled(controller: ScheduledController, env: Env & StagingMailBindings, ctx: ExecutionContext): Promise<void> {
      bindings = env;
      await production.scheduled(controller, stagingEnv(env, '', fetcher), ctx);
    },
    async queue(batch: MessageBatch<never>, env: Env & StagingMailBindings): Promise<void> {
      bindings = env;
      await watchedQueue(production, batch, stagingEnv(env, '', fetcher));
    },
  };
}
