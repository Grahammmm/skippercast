// The computers that build the forecast feeds (server/feed-lease.ts). Two signed calls (server/feed-host-auth.ts), and the admin's view of them:
//   POST /api/feed-hosts/report   {state: building|waiting}                 -> {holder, lease}
//   POST /api/feed-hosts/commit   {prefix, generation, base, lease}         -> {ok: true}, or 409 {ok: false, why}
//   GET  /api/admin/feed-hosts                                              -> the computers, the lease and the age of the feed
//   POST /api/admin/feed-hosts/move   {to, lease}                           -> the same, after the move
// Without a key none of them exists.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {PREFIXES, commit, moveLease, readHosts, readLease, report} from '../feed-lease.ts';
import type {Prefix} from '../feed-lease.ts';
import {hostNames, signedHost} from '../feed-host-auth.ts';
import {clientIP, overLimit, tooManyRequests} from '../edge-cache.ts';
import {NOT_FOUND} from '../middleware/admin.ts';
import {feedAgeMinutes, liveFeed} from '../watchdog.ts';
import {body, json} from '../http.ts';
import type {AppEnv} from '../env.ts';
import type {ExternalJSON} from '../types.ts';

const MAX_BODY = 2048, HASH = /^[a-f0-9]{64}$/;
export const feedHosts = new Hono<AppEnv>();

/** The host that signed the call and what it sent, or the answer that refuses it. */
async function signed(c: Context<AppEnv>, now: number): Promise<{host: string; input: ExternalJSON} | Response> {
  if (!hostNames(c.env).length) return NOT_FOUND();
  if (await overLimit(c.env.FEED_LIMITER, 'feed-host:' + clientIP(c.req.raw))) return tooManyRequests();
  if (!(Number(c.req.header('content-length')) <= MAX_BODY)) return json({error: 'Unauthorized'}, 401);
  const text = await c.req.text(), host = await signedHost(c.env, c.req.raw, text, now);
  if (!host) return json({error: 'Unauthorized'}, 401);
  try { return {host, input: JSON.parse(text)}; } catch { return json({error: 'invalid JSON body'}, 400); }
}

feedHosts.post('/api/feed-hosts/report', async c => {
  const now = Date.now(), call = await signed(c, now);
  if (call instanceof Response) return call;
  return json(await report(c.env, call.host, call.input?.state === 'building' ? 'building' : 'waiting', now));
});

feedHosts.post('/api/feed-hosts/commit', async c => {
  const now = Date.now(), call = await signed(c, now);
  if (call instanceof Response) return call;
  const {prefix, generation, base, lease} = call.input ?? {};
  if (!PREFIXES.includes(prefix as Prefix) || typeof generation !== 'string' || !HASH.test(generation) || typeof base !== 'string' || base && !HASH.test(base) || !Number.isSafeInteger(lease)) return json({error: 'invalid release'}, 400);
  try {
    const result = await commit(c.env, call.host, {prefix, generation, base, lease}, now);
    return json(result, result.ok ? 200 : 409);
  } catch (error) {
    console.error('Feed release not confirmed', {prefix, reason: String((error as Error).message).slice(0, 200)});
    return json({error: 'not confirmed'}, 503);
  }
});

/** What the admin page shows. Mounted behind requireAdmin. */
async function overview(c: Context<AppEnv>, now: number): Promise<Response> {
  const [rows, lease, feed] = await Promise.all([readHosts(c.env), readLease(c.env), liveFeed()]), age = feedAgeMinutes(feed, now);
  return json({now, feed_age_minutes: Number.isFinite(age) ? Math.round(age) : null, lease: lease && {number: lease.number, holder: lease.holder, since: lease.since, ready: !!lease.ready},
    hosts: hostNames(c.env).map(host => { const row = rows.find(r => r.host === host); return {host, reported_at: row?.reported_at ?? null, building: row?.state === 'building'}; })});
}
const REFUSED = {changed: 'The lease changed in the meantime. Look again before you move it.', holder: 'This computer already builds the forecasts.',
  silent: 'This computer has not reported in the last 10 minutes, so it can’t take over.'} as const;
export function feedHostAdmin(admin: Hono<AppEnv>): void {
  admin.use('/api/admin/feed-hosts/*', async (c, next) => { if (!hostNames(c.env).length) return NOT_FOUND(); await next(); });
  admin.get('/api/admin/feed-hosts', c => overview(c, Date.now()));
  admin.post('/api/admin/feed-hosts/move', async c => {
    const {to, lease} = await body(c.req.raw, 1024), now = Date.now();
    if (typeof to !== 'string' || !Number.isSafeInteger(lease)) return json({error: 'to and lease are required'}, 400);
    const result = await moveLease(c.env, to, lease, now);
    return result === 'moved' ? overview(c, now) : json({error: REFUSED[result]}, 409);
  });
}
