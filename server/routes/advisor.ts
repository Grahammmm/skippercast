// Text Advisor public routes (docs/plans/text-advisor/). Mounted before the
// private gate; every path the advisor owns passes through `gate` first, so it
// all answers 404 until TEXT_ADVISOR_ENABLED=true is deployed. The prefixes are
// reserved here, ahead of their routes, so later tasks inherit the gate and a
// path such as /ports/x never falls through to the static site while dark.
import {Hono} from 'hono';
import type {Context} from 'hono';
import {gate, boatsGate, pagesGate, speciesPagesGate, advisorPublicOn, advisorTextingOn} from '../advisor/gate.ts'; import {publicPagesSettings} from '../pages-settings.ts';
import {fleetSettings} from '../fleet/settings.ts';
import {advisorSettings} from '../advisor/settings.ts';
import {relayState} from '../advisor/relay.ts';
import {ADAPTERS} from '../advisor/channels/index.ts';
// TA-C2: the Twilio status callback and its empty TwiML reply.
import {statusCallback as twilioStatusCallback, TWIML_EMPTY} from '../advisor/channels/twilio.ts';
import type {ChannelAdapter} from '../advisor/channels/index.ts';
import {advisorLog} from '../advisor/log.ts';
// TA-C4: shared inbound path, media intake, upload links and media serving.
import {storeInbound, dispatchInbound, storeUpload, alarmUnstored} from '../advisor/inbound.ts';
import {deriveKeys} from '../advisor/contacts.ts';
import {ingestMedia, verifyUploadToken, readUploadToken, derivedKey, derivedKeys, derivedVideoKey, MAX_MEDIA_BYTES, LEGACY_LINK_GONE_MS} from '../advisor/media.ts';
import {firstFile} from '../advisor/multipart.ts';
import {shellResponse} from './assets.ts';
import {waitUntil} from './util.ts';
import {overLimit, clientIP, tooManyRequests} from '../edge-cache.ts';
// The cost ceiling (docs/operations/cost-ceiling.md) counts R2 reads of the media bucket on public routes too.
import {meter, degradedUnavailable} from '../cost-ceiling.ts';
import {json} from '../http.ts';
import {ClientError} from '../errors.ts';
import type {AppEnv, Env} from '../env.ts';
// TA-C6: contact card, the text deep link and its QR code.
import {contactCard} from '../advisor/pages/contact-card.ts';
import {qrSvg} from '../advisor/pages/qr.ts';
import {SOURCE_PATTERN} from '../advisor/intents.ts';
// TA-C3: the web chat channel and its inline turn.
import {normalizeWeb, createWebCollector, newWebSession, webSessionOf, webSessionCookie} from '../advisor/channels/web.ts';
// Fishing friend slice P1: the private preview invite.
import {webAdmitted, webAdmitCookie, webAdmitValue, webInviteMatches, webInviteOn, WEB_INVITE_CHARS} from '../advisor/channels/web.ts';
import type {InboundMessage} from '../advisor/channels/index.ts';
import {runInline} from '../advisor/consumer.ts';
import {findOrCreateContact} from '../advisor/contacts.ts';
import {rejectMedia, sniffMime} from '../advisor/media.ts';
import {randomId, sha256} from '../advisor/ids.ts';
import {requireOrigin} from '../http.ts';
import type {Handler} from '../advisor/types.ts';
// TA-E1: the engine is the inline handler, and "send me my data" links here.
import {engineHandler, countToday} from '../advisor/engine.ts';
import {verifyExportToken, readExportToken, EXPORT_PAGE} from '../advisor/exports.ts';
// Hardening: the hashed client address for the per-address limits.
import {ipHash} from '../advisor/outbound-guard.ts';
import {pendingFollowUp, recordOutcome} from '../advisor/outcomes.ts';
import {localDate} from '../advisor/answers/time.ts';
// TA-M1: the advisor-media runner job's two endpoints, behind a GitHub Actions identity.
import {verifyJobToken} from '../job-auth.ts';
import type {JobClaims, JobScope} from '../job-auth.ts';
import {deployment, build} from '../config.ts';
import {body, budget, formBody} from '../http.ts';
import {mediaJobWork, mediaJobDone} from '../advisor/media.ts';
// TA-S6: Meta's webhook (the inbox).
import {handshake, readRawBody, verifyMetaSignature, parseMetaWebhook, classifyComment, inboxReady} from '../advisor/social/inbox.ts';
import type {MetaPayload} from '../advisor/social/inbox.ts';
// TA-S4: generated post graphics for Meta's fetch.
import {GRAPHIC_NAME, GRAPHIC_PUBLIC_STATUSES, servableGraphic} from '../advisor/social/graphics.ts';
// TA-W1: the public pages, their cache key and the sitemap.
import {cacheKey, cached, edgeCache, store, tagged} from '../edge-cache.ts';
import {nextPageHour, pageLanguage, pageResponse} from '../advisor/pages/render.ts';
import {pagesVersion, notFoundPage} from '../advisor/pages/data.ts';
import type {PageDeps} from '../advisor/pages/data.ts';
import {launchablePort, indexablePortIds, portPage, portPageKey, PORT_MAX_AGE} from '../advisor/pages/port.ts';
import {speciesPage, speciesPageKey, SPECIES_MAX_AGE} from '../advisor/pages/species.ts';
import {speciesIndexPage, portsIndexPage} from '../advisor/pages/index-pages.ts';
import {IN_SEASON, inSeasonPage} from '../advisor/pages/season-status.ts';
import {watchedChanges} from '../advisor/admin/rules.ts';
import {boatPage, draftBoat, fixPage} from '../advisor/pages/boat.ts';
import type {FixView} from '../advisor/pages/boat.ts';
import {addRequest, countSender, readForm, SENDER_DAY} from '../fleet/page-requests.ts';
import {hasPage, pictureClosedSql, postPhotosSql} from '../fleet/display.ts';
import {publishedBoat} from '../fleet/published.ts';
import type {BoatPlace} from '../fleet/published.ts';
import {PAGES_COPY} from '../../web/advisor/copy.ts';
import {adminUser} from '../middleware/admin.ts';
import {sitemapXml, robotsTxt, SITEMAP_PATH, SITEMAP_MAX_AGE} from '../advisor/pages/sitemap.ts';
import {closedPosts} from '../fleet/erase.ts';
import type {PageLanguage} from '../../web/advisor/copy.ts';

export const advisorPublic = new Hono<AppEnv>();

// Webhooks, web chat and APIs; public pages; media; upload links; contact card; the text deep link; its QR code (TA-C6).
// TA-C3: the web chat page (dist/chat.html) stays dark with the rest; when on, it falls through to its page shell.
// Hardening: '/u' and '/my-data' are the upload and export pages (the token in the fragment).
// CF-33: '/boats/*' passes when either the advisor or the charter fleet is on (boatsGate).
export const ADVISOR_PATHS = ['/api/advisor/*', '/ports/*', '/species/*', '/media/*', '/u', '/u/*', '/my-data', '/contact.vcf', '/text', '/qr/*', '/chat.html'] as const;
for (const path of ADVISOR_PATHS) advisorPublic.use(path, path === '/ports/*' ? pagesGate : path === '/species/*' ? speciesPagesGate : gate);
advisorPublic.use('/boats/*', boatsGate);

// Liveness and configuration shape only: never a secret, the number or the relay URL.
advisorPublic.get('/api/advisor/health', async c => {
  const settings = advisorSettings(c.env);
  const relay = await relayState(c.env).catch(() => null);
  return json({enabled: true, channel: settings.channel, providers: settings.visionProviders, relay: relay ? {state: relay.state, checked_at: relay.checked_at} : null});
});

const encoder = new TextEncoder();
/** Constant-time string equality: both sides are hashed first, so length and content leak nothing. */
export async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([given, expected].map(s => crypto.subtle.digest('SHA-256', encoder.encode(s))));
  const x = new Uint8Array(a!), y = new Uint8Array(b!);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0 && expected.length > 0;
}

// TA-C4: storing and dispatching moved to server/advisor/inbound.ts, shared with the upload link.
export {storeInbound};

/** Hand a stored message to the queue, or run it inline (under waitUntil when there is an execution context). */
async function dispatch(c: Context<AppEnv>, id: string): Promise<void> {
  const ctx = waitUntil(c);
  await dispatchInbound(c.env, id, ctx ? p => ctx.waitUntil(p) : undefined);
}

/** One provider webhook: token, rate limit, normalize, store each message, dispatch, 200 {} (or the adapter's `accepted` reply). */
// TA-C2: `accepted` lets Twilio's webhook answer TwiML instead of {}.
async function inboundWebhook(c: Context<AppEnv>, adapter: ChannelAdapter, token: string, accepted: () => Response = () => json({})): Promise<Response> {
  const env = c.env;
  if (await overLimit(env.PUBLIC_LIMITER, 'advisor-inbound:' + clientIP(c.req.raw))) return tooManyRequests();
  if (!await sameSecret(token, env.ADVISOR_WEBHOOK_TOKEN ?? '')) {
    advisorLog('warn', 'advisor_webhook_unauthorized', {channel: adapter.name, count: 1, configured: Boolean(env.ADVISOR_WEBHOOK_TOKEN)});
    return json({error: 'Unauthorized'}, 401);
  }
  // Errors are answered here, not by the shared onError: its log line carries the
  // request path, and this path carries the webhook token.
  try {
    const result = await adapter.normalize(c.req.raw, env);
    if (result === 'unauthorized') { advisorLog('warn', 'advisor_webhook_unauthorized', {channel: adapter.name, count: 1}); return json({error: 'Unauthorized'}, 401); }
    if (result === 'ignore') { if (!env.DB) throw Error('storage unavailable'); return accepted(); }
    let duplicates = 0;
    for (const [n, message] of result.entries()) {
      // AGE-7726: with the database down nothing can be stored or answered but the 911 text. The 503 makes the provider send the message again.
      const id = await storeInbound(env, message).catch(async error => { for (const m of result.slice(n)) await alarmUnstored(env, m); throw error; });
      if (!id) { duplicates++; continue; }
      await dispatch(c, id);
    }
    if (duplicates) advisorLog('info', 'advisor_webhook_duplicate', {channel: adapter.name, count: duplicates});
    return accepted();
  } catch (error) {
    const client = error instanceof ClientError;
    advisorLog(client ? 'warn' : 'error', 'advisor_webhook_failed', {channel: adapter.name, type: client ? 'validation' : 'dependency', reason: String((error as Error)?.message).slice(0, 200)});
    return client ? json({error: (error as Error).message}, 400) : json({error: 'This service is temporarily unavailable.'}, 503);
  }
}

// BlueBubbles sends no signature: the path carries ADVISOR_WEBHOOK_TOKEN (03 § owner checklist step 6).
advisorPublic.post('/api/advisor/inbound/bluebubbles/:token', c => inboundWebhook(c, ADAPTERS.bluebubbles, c.req.param('token')));

// TA-C2: Twilio webhooks (03 § Twilio adapter). Both carry ADVISOR_WEBHOOK_TOKEN in
// the path like BlueBubbles' and are also signed (X-Twilio-Signature over
// ADVISOR_PUBLIC_BASE + path + sorted form params); the adapter checks the signature.
const twiml = (): Response => new Response(TWIML_EMPTY, {status: 200, headers: {'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}});
advisorPublic.post('/api/advisor/inbound/twilio/:token', c => inboundWebhook(c, ADAPTERS.twilio, c.req.param('token'), twiml));

// Delivery status for a message we sent: our outbound row by provider_id becomes sent or failed. 204.
advisorPublic.post('/api/advisor/inbound/twilio-status/:token', async c => {
  const env = c.env;
  if (await overLimit(env.PUBLIC_LIMITER, 'advisor-inbound:' + clientIP(c.req.raw))) return tooManyRequests();
  if (!await sameSecret(c.req.param('token'), env.ADVISOR_WEBHOOK_TOKEN ?? '')) {
    advisorLog('warn', 'advisor_webhook_unauthorized', {channel: 'twilio-status', count: 1, configured: Boolean(env.ADVISOR_WEBHOOK_TOKEN)});
    return json({error: 'Unauthorized'}, 401);
  }
  // Answered here, not by the shared onError: the path carries the token.
  try {
    if (!env.DB) throw Error('storage unavailable');
    if (await twilioStatusCallback(c.req.raw, env) === 'unauthorized') {
      advisorLog('warn', 'advisor_webhook_unauthorized', {channel: 'twilio-status', count: 1});
      return json({error: 'Unauthorized'}, 401);
    }
    return new Response(null, {status: 204});
  } catch (error) {
    const client = error instanceof ClientError;
    advisorLog(client ? 'warn' : 'error', 'advisor_webhook_failed', {channel: 'twilio-status', type: client ? 'validation' : 'dependency', reason: String((error as Error)?.message).slice(0, 200)});
    return client ? json({error: (error as Error).message}, 400) : json({error: 'This service is temporarily unavailable.'}, 503);
  }
});
// TA-C2 end.

// ---- TA-S6: Meta's webhook for Instagram DMs and comments (09 § Inbox) -------------
// GET is the subscription handshake (META_VERIFY_TOKEN); POST carries
// X-Hub-Signature-256 over the raw body (META_APP_SECRET), checked before
// anything is parsed. With ADVISOR_INBOX_ENABLED off a signed delivery is
// acknowledged and nothing is written. Meta retries a delivery that is not
// answered 200, so a dependency failure answers 503 and the retry is
// deduplicated by message or comment id.
const plainText = (body: string, status: number): Response => new Response(body, {status, headers: {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}});
advisorPublic.get('/api/advisor/inbound/meta', async c => {
  if (await overLimit(c.env.PUBLIC_LIMITER, 'advisor-inbound:' + clientIP(c.req.raw))) return tooManyRequests();
  const answer = await handshake(new URL(c.req.url).searchParams, c.env.META_VERIFY_TOKEN);
  if (answer.status !== 200) advisorLog('warn', 'advisor_webhook_unauthorized', {channel: 'meta-handshake', count: 1, configured: Boolean(c.env.META_VERIFY_TOKEN)});
  return plainText(answer.body, answer.status);
});
advisorPublic.post('/api/advisor/inbound/meta', async c => {
  const env = c.env;
  if (await overLimit(env.PUBLIC_LIMITER, 'advisor-inbound:' + clientIP(c.req.raw))) return tooManyRequests();
  try {
    const raw = await readRawBody(c.req.raw);
    if (!await verifyMetaSignature(env.META_APP_SECRET, raw, c.req.header('X-Hub-Signature-256') ?? null)) {
      advisorLog('warn', 'advisor_webhook_unauthorized', {channel: 'meta', count: 1, configured: Boolean(env.META_APP_SECRET)});
      return json({error: 'Unauthorized'}, 401);
    }
    const settings = advisorSettings(env);
    if (!inboxReady(env, settings)) return json({});   // dark: verified, acknowledged, nothing written
    if (!env.DB) throw Error('storage unavailable');
    let payload: unknown;
    try { payload = JSON.parse(new TextDecoder().decode(raw)); } catch { throw new ClientError('invalid JSON'); }
    const events = parseMetaWebhook(payload as MetaPayload, env.META_IG_USER_ID!);
    // A comment is kept only when it needs an answer (a keyword, or a question with public replies on).
    const comments = events.comments.filter(m => classifyComment(m.text, settings));
    let stored = 0, duplicates = 0;
    const ignored = events.skipped + events.comments.length - comments.length;
    for (const message of [...events.dms, ...comments]) {
      const id = await storeInbound(env, message);
      if (!id) { duplicates++; continue; }
      stored++;
      await dispatch(c, id);
    }
    if (stored || duplicates || ignored) advisorLog('info', 'advisor_meta_webhook', {stored, duplicates, ignored});
    return json({});
  } catch (error) {
    const client = error instanceof ClientError;
    advisorLog(client ? 'warn' : 'error', 'advisor_webhook_failed', {channel: 'meta', type: client ? 'validation' : 'dependency', reason: String((error as Error)?.message).slice(0, 200)});
    return client ? json({error: (error as Error).message}, 400) : json({error: 'This service is temporarily unavailable.'}, 503);
  }
});
// TA-S6 end.

// ---- TA-C4: upload link and media serving ----------------------------------------
// (03 § Uploads for compressed channels, 02 § R2, 09 § Media that Meta fetches.)

const NOT_FOUND = (): Response => json({error: 'Not found'}, 404);   // the gate's body: a bad token looks like a missing page
const PUBLIC_STATES = new Set(['approved', 'posted']);

/** The contact an upload token was minted for, or null (bad, expired or tampered token, no key, unknown contact). */
async function uploadContact(env: Env, token: string, now = Date.now()): Promise<{id: string; channel: string; boat_id: string | null; status: string} | null> {
  if (!env.ADVISOR_PHONE_KEY || !env.DB) return null;
  let contactId: string | null = null;
  try { contactId = await verifyUploadToken(await deriveKeys(env.ADVISOR_PHONE_KEY), token, now); } catch { return null; }
  if (!contactId) return null;
  return env.DB.prepare('SELECT id,channel,boat_id,status FROM advisor_contacts WHERE id=?').bind(contactId).first();
}

// Hardening (threat model § 9.3): the token never travels in a URL. The link is /u#<token>: the page is the same for
// everyone, reads the token from location.hash (never sent to the server) and sends it in the X-Upload-Token header.
const UPLOAD_TOKEN_HEADER = 'X-Upload-Token';
const pageHeaders = {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex'};

/** A page shell (dist/<page>) at another path, with no token check (the token is in the fragment). */
async function tokenPage(c: Context<AppEnv>, page: string, failure: string): Promise<Response> {
  if (await overLimit(c.env.PUBLIC_LIMITER, 'advisor-upload:' + clientIP(c.req.raw))) return tooManyRequests();
  try {
    const shell = await shellResponse(c, page);
    if (!shell.ok) return NOT_FOUND();
    // Its hashed assets are linked relative to the site root.
    const html = (await shell.text()).replace(/<head>/i, '<head><base href="/">');
    return new Response(html, {status: 200, headers: pageHeaders});
  } catch (error) {
    advisorLog('error', failure, {reason: String((error as Error)?.message).slice(0, 200)});
    return json({error: 'This service is temporarily unavailable.'}, 503);
  }
}

// The upload page: the dist/upload.html shell.
advisorPublic.get('/u', c => tokenPage(c, '/upload.html', 'advisor_upload_page_failed'));

/** What an old-form link says (410). */
export const LEGACY_GONE = Object.freeze({
  upload: 'This upload link has been replaced. Text LINK to SkipperCast for a new one.',
  export: 'This data link has been replaced. Text SEND ME MY DATA to SkipperCast for a new one.',
});

/**
 * Links already sent in the old form (/u/<token>, /api/advisor/upload/<token>,
 * /api/advisor/export/<token>) answer 410 Gone, without serving anything, for 7
 * days after their token expired (so for about 8 days after they were sent);
 * anything else, or later, is the gate's 404. Answered here, never logged with the path.
 */
async function legacyTokenRoute(c: Context<AppEnv>, kind: 'upload' | 'export', page: boolean): Promise<Response> {
  const env = c.env;
  if (await overLimit(env.PUBLIC_LIMITER, `advisor-${kind}:` + clientIP(c.req.raw))) return tooManyRequests();
  try {
    if (!env.ADVISOR_PHONE_KEY) return NOT_FOUND();
    const keys = await deriveKeys(env.ADVISOR_PHONE_KEY), token = c.req.param('token') ?? '';
    const read = kind === 'upload' ? await readUploadToken(keys, token) : await readExportToken(keys, token);
    if (!read || read.expiresAt + LEGACY_LINK_GONE_MS <= Date.now()) return NOT_FOUND();
    const text = LEGACY_GONE[kind];
    return page ? new Response(`${text}\n`, {status: 410, headers: {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff'}})
      : json({error: text}, 410);
  } catch (error) {
    advisorLog('error', 'advisor_legacy_link_failed', {kind, reason: String((error as Error)?.message).slice(0, 200)});
    return json({error: 'This service is temporarily unavailable.'}, 503);
  }
}
advisorPublic.get('/u/:token', c => legacyTokenRoute(c, 'upload', true));
advisorPublic.post('/api/advisor/upload/:token', c => legacyTokenRoute(c, 'upload', false));

// Storage spend (threat model § 9.4): uploads are counted per UTC day, per sender and in total, before any byte is
// read, so the per-minute PUBLIC_LIMITER is not the only bound on what R2 stores (and bills) for 90 days. The sender
// is checked first, so a capped sender does not spend the day's total.
export const UPLOAD_CAPS = Object.freeze({
  webPerAddress: 30, webPerDay: 500,      // web chat: 8 MB images, so at most 4 GB a day
  linkPerContact: 30, linkPerDay: 200,    // upload link: a texting contact's files, up to 300 MB each
});
const UPLOAD_LIMITED = (): Response => new Response(JSON.stringify({error: 'That is the most uploads for today. Try again tomorrow.'}), {status: 429,
  headers: {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}});

/** True when this upload passes the sender's daily cap and then the day's total; each check counts the attempt. */
async function uploadAllowed(db: D1Database, sender: string, senderCap: number, total: string, totalCap: number, now = Date.now()): Promise<boolean> {
  if (await countToday(db, sender, now) > senderCap) return false;
  if (await countToday(db, total, now) > totalCap) { advisorLog('warn', 'advisor_upload_global_cap', {limit: totalCap, kind: total}); return false; }
  return true;
}

// One file (multipart, at most 300 MB) through ingestMedia, then a synthetic inbound message dispatched like a webhook's.
advisorPublic.post('/api/advisor/upload', async c => {
  const env = c.env;
  if (await overLimit(env.PUBLIC_LIMITER, 'advisor-upload:' + clientIP(c.req.raw))) return tooManyRequests();
  // Errors are answered here, not by the shared onError, so no log line ever sits next to the request.
  try {
    const contact = await uploadContact(env, c.req.header(UPLOAD_TOKEN_HEADER) ?? '');
    if (!contact || contact.status === 'blocked') return NOT_FOUND();
    if (!env.DB || !env.ADVISOR_MEDIA) return json({error: 'This service is temporarily unavailable.'}, 503);
    if (Number(c.req.header('content-length')) > MAX_MEDIA_BYTES + 64 * 1024) return json({error: 'That file is too large.'}, 413);
    if (!await uploadAllowed(env.DB, `advisor-link-upload:${contact.id}`, UPLOAD_CAPS.linkPerContact, 'global:advisor-link-upload', UPLOAD_CAPS.linkPerDay)) return UPLOAD_LIMITED();
    const file = await firstFile(c.req.raw);
    const result = await ingestMedia(env, {contactId: contact.id, messageId: null, boatId: contact.boat_id, providerRef: null,
      fetchBytes: async () => new Response(file.body), claimedMime: file.type, name: file.name});
    if (result.status === 'rejected') return result.reason === 'too-large' ? json({error: 'That file is too large.'}, 413) : json({error: 'That file type is not supported.'}, 415);
    const id = await storeUpload(env, {id: contact.id, channel: contact.channel}, result.id);
    if (id) await dispatch(c, id);
    return json({ok: true});
  } catch (error) {
    const client = error instanceof ClientError;
    advisorLog(client ? 'warn' : 'error', 'advisor_upload_failed', {type: client ? 'validation' : 'dependency', reason: String((error as Error)?.message).slice(0, 200)});
    return client ? json({error: (error as Error).message}, 400) : json({error: 'This service is temporarily unavailable.'}, 503);
  }
});

const MEDIA_FILE = /^([\w-]{1,64})(\.story)?\.(jpg|png|mp4)$/;
/**
 * ADVISOR_MEDIA for an anonymous read: every get and head counted under the cost ceiling with the FEEDS
 * reads, or null once the day is past it (the route then answers the degraded 503, never an R2 read).
 */
const publicMedia = (c: Context<AppEnv>, bucket: R2Bucket): R2Bucket | null => c.var.degraded ? null : meter(bucket);
const EXT_MIME: Record<string, string> = {jpg: 'image/jpeg', png: 'image/png'};
// Approval can be withdrawn, so every request must reach the current permission check.
const MEDIA_HEADERS = {'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff'};

/**
 * One `Range: bytes=` header against an object of `size` bytes (a single range:
 * `a-b`, `a-` or `-n`). null when absent or not a single bytes range (served
 * whole); 'unsatisfiable' when it starts past the end.
 */
export function byteRange(header: string | null | undefined, size: number): {offset: number; length: number} | 'unsatisfiable' | null {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (!n) return 'unsatisfiable';
    const length = Math.min(n, size);
    return {offset: size - length, length};
  }
  const start = Number(m[1]), end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (start >= size || end < start) return 'unsatisfiable';
  return {offset: start, length: end - start + 1};
}

/**
 * A public image: advisor/derived/<id>/public.jpg once the media job has made
 * it, else the metadata-stripped original, only for publish_state approved or
 * posted. Originals that were not stripped (HEIC, GIF, WebP, audio) are
 * never served, nor a stripped JPEG whose EXIF orientation was 2-8 (its pixels
 * are sideways without the tag; the media job's upright public.jpg is served
 * once it exists). Anything else is the same 404 as a missing id.
 *
 * TA-S2 (09 § Media that Meta fetches): <id>.story.jpg is the job's 1080 x 1920
 * story.jpg (no fallback), and <id>.mp4 is an approved or posted video with
 * single-range support (206 / 416), which Meta's video fetchers use.
 *
 * Video privacy (00 principle 7): <id>.mp4 is only ever the media job's
 * stripped copy, advisor/derived/<id>/video.mp4 (no container metadata, no
 * location atoms), served as video/mp4. The original is never served: until the
 * copy exists, or when stripping failed, the answer is the same 404.
 */
advisorPublic.get('/media/:file', async c => {
  const env = c.env, match = MEDIA_FILE.exec(c.req.param('file'));
  if (!match || !env.DB || !env.ADVISOR_MEDIA) return NOT_FOUND();
  const media = publicMedia(c, env.ADVISOR_MEDIA);
  if (!media) return degradedUnavailable();
  const [, id, story, ext] = match as unknown as [string, string, string | undefined, string];
  if (story && ext !== 'jpg') return NOT_FOUND();
  const row = await env.DB.prepare(`SELECT kind,mime,r2_key,exif_stripped,publish_state,orientation,derived_at,derived_error FROM advisor_media WHERE id=? AND NOT ${pictureClosedSql('advisor_media.boat_id')}`).bind(id)
    .first<{kind: string; mime: string; r2_key: string; exif_stripped: number; publish_state: string; orientation: number | null; derived_at: string | null; derived_error: string | null}>();
  if (!row || !PUBLIC_STATES.has(row.publish_state)) return NOT_FOUND();
  if (ext === 'mp4') {
    if (row.kind !== 'video' || !row.r2_key || !row.derived_at || row.derived_error) return NOT_FOUND();
    const key = derivedVideoKey(id);
    const head = await media.head(key);
    if (!head) return NOT_FOUND();
    const range = byteRange(c.req.header('range'), head.size);
    if (range === 'unsatisfiable') return new Response(null, {status: 416, headers: {...MEDIA_HEADERS, 'Content-Range': `bytes */${head.size}`, 'Accept-Ranges': 'bytes'}});
    const object = await media.get(key, range ? {range} : {});
    if (!object) return NOT_FOUND();
    const headers: Record<string, string> = {...MEDIA_HEADERS, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': String(range ? range.length : head.size)};
    if (range) headers['Content-Range'] = `bytes ${range.offset}-${range.offset + range.length - 1}/${head.size}`;
    return new Response(object.body, {status: range ? 206 : 200, headers});
  }
  if (row.kind !== 'image') return NOT_FOUND();
  let object: R2ObjectBody | null = null, type = row.mime;
  if (story) { object = await media.get(derivedKeys(id).story); if (object) type = 'image/jpeg'; }
  else {
    if (ext === 'jpg') { object = await media.get(derivedKey(id)); if (object) type = 'image/jpeg'; }
    const upright = (row.orientation ?? 1) === 1;
    if (!object && upright && row.r2_key && row.exif_stripped === 1 && row.mime === EXT_MIME[ext]) object = await media.get(row.r2_key);
  }
  if (!object) return NOT_FOUND();
  return new Response(object.body, {status: 200, headers: {...MEDIA_HEADERS, 'Content-Type': type, 'Content-Length': String(object.size)}});
});

/**
 * TA-S4 (09 § Media that Meta fetches): a post's generated graphic, the media
 * job's advisor/posts/<post>/<name> (the daily card, the roundup's cover and
 * slides, a Story card), only for an approved post or one being or already
 * published, and only a name the graphic's done state lists. Anything else is
 * the same 404 as a missing id.
 */
advisorPublic.get('/media/post/:post/:name', async c => {
  const env = c.env, id = c.req.param('post'), name = c.req.param('name');
  if (!/^[\w-]{1,64}$/.test(id) || !GRAPHIC_NAME.test(name) || !env.DB || !env.ADVISOR_MEDIA) return NOT_FOUND();
  const media = publicMedia(c, env.ADVISOR_MEDIA);
  if (!media) return degradedUnavailable();
  const post = await env.DB.prepare(`SELECT status FROM advisor_posts WHERE id=? AND NOT ${pictureClosedSql('advisor_posts.boat_id')}
    AND NOT EXISTS (SELECT 1 FROM advisor_media m WHERE m.id IN ${postPhotosSql('advisor_posts')} AND ${pictureClosedSql('m.boat_id')})`).bind(id).first<{status: string}>();
  if (!post || !GRAPHIC_PUBLIC_STATUSES.includes(post.status) || (await closedPosts(env.DB, id)).includes(id)) return NOT_FOUND();
  const key = await servableGraphic(env.DB, id, name);
  const object = key ? await media.get(key) : null;
  if (!object) return NOT_FOUND();
  return new Response(object.body, {status: 200, headers: {...MEDIA_HEADERS, 'Content-Type': 'image/jpeg', 'Content-Length': String(object.size)}});
});

// ---- TA-C6: contact card, text deep link and QR ----------------------------------
// (03 § Contact card and deep links, FC-3, FC-5.) All three are gated; /contact.vcf
// and /text answer 503 until ADVISOR_NUMBER is set, since there is nothing to save or text.

const NO_NUMBER = (): Response => new Response('SkipperCast texting is not set up yet.\n', {status: 503,
  headers: {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}});
export const TEXT_DEFAULT_MESSAGE = 'Hi SkipperCast';
export const TEXT_MAX_MESSAGE = 140;

advisorPublic.get('/contact.vcf', c => {
  const settings = advisorSettings(c.env);
  if (!settings.number) return NO_NUMBER();
  return new Response(contactCard({number: settings.number, publicBase: settings.publicBase}), {status: 200, headers: {
    'Content-Type': 'text/vcard; charset=utf-8', 'Content-Disposition': 'attachment; filename="SkipperCast.vcf"',
    'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff'}});
});

/**
 * The pre-filled text body for /text: `m` (control characters removed, trimmed,
 * at most 140 characters; default "Hi SkipperCast") plus " [via <s>]" when `s`
 * is a valid source (^[a-z0-9:_-]{1,32}$); any other `s` is dropped.
 * TA-S7: with `s=ig` and a post id `p` (^[\w-]{1,64}$, the per-post link
 * /text?s=ig&p=<post_id>, 09 § Insights) the marker is " [via ig:<p>]"; a bad `p` is dropped.
 */
export const POST_PARAM = /^[\w-]{1,64}$/;
export function textBody(message: string | null | undefined, source: string | null | undefined, post?: string | null): string {
  const clean = Array.from(String(message ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim()).slice(0, TEXT_MAX_MESSAGE).join('').trim();
  const valid = typeof source === 'string' && SOURCE_PATTERN.test(source) ? source : null;
  const marker = valid === 'ig' && typeof post === 'string' && POST_PARAM.test(post) ? `ig:${post}` : valid;
  return `${clean || TEXT_DEFAULT_MESSAGE}${marker ? ` [via ${marker}]` : ''}`;
}

// The `?&body=` form is the one iOS and Android both open with the body filled in (03).
advisorPublic.get('/text', c => {
  const settings = advisorSettings(c.env);
  if (!settings.number) return NO_NUMBER();
  const body = textBody(c.req.query('m'), c.req.query('s'), c.req.query('p'));
  return new Response(null, {status: 302, headers: {Location: `sms:${settings.number}?&body=${encodeURIComponent(body)}`, 'Cache-Control': 'no-store'}});
});

// The printable QR code of <ADVISOR_PUBLIC_BASE>/text?s=qr. Needs no number: it encodes the deep link, which does.
advisorPublic.get('/qr/text.svg', c => new Response(qrSvg(`${advisorSettings(c.env).publicBase}/text?s=qr`), {status: 200, headers: {
  'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff'}}));
// TA-C6 end.

// ---- TA-C3: web chat --------------------------------------------------------------
// (03 § Web adapter, 08 § Web chat, 01 § Request flow: web chat.) First-party
// JSON endpoints for the chat island: the same Origin check as private
// mutations, the per-IP PUBLIC_LIMITER, and the sc_adv cookie issued on the
// first call. The turn runs inline (no queue) with a per-request collector as
// the outbound channel, so the replies come back in the response.

/**
 * Test seams: the handler the inline turn runs (default: the engine, TA-E1)
 * and the server-side wait before answering `pending` (08: 40 s).
 */
export const webChat: {handler?: Handler; timeoutMs: number} = {timeoutMs: 40000};
export const WEB_UPLOAD_BYTES = 8 * 1024 * 1024;     // 08: multipart, 8 MB, images only

/** The visitor's session: the cookie's, or a new one and the Set-Cookie to send with the answer. */
function webSession(c: Context<AppEnv>): {session: string; cookie: string | null} {
  const existing = webSessionOf(c.req.raw);
  if (existing) return {session: existing, cookie: null};
  const session = newWebSession();
  return {session, cookie: webSessionCookie(session)};
}
const withCookie = (response: Response, cookie: string | null): Response => { if (cookie) response.headers.append('Set-Cookie', cookie); return response; };
/** A derived public image key (advisor/derived/<id>/public.jpg) as its /media URL; other keys are not public. */
const mediaUrl = (key: string): string | null => { const m = /^advisor\/derived\/([\w-]{1,64})\/public\.jpg$/.exec(key); return m ? `/media/${m[1]}.jpg` : null; };

// Fishing friend slice P1 (ADVISOR_WEB_INVITE set): only a browser admitted with the invite code may chat; the others get this and nothing is stored.
const PRIVATE_PREVIEW = (): Response => json({error: 'This chat is a private preview right now.'}, 403);

/** The invite link's one call: the right code admits this browser (session + admit cookie), a wrong one is refused. */
advisorPublic.post('/api/advisor/web/admit', async c => {
  const env = c.env;
  requireOrigin(c.req.raw, c.var.extraOrigins);
  if (await overLimit(env.PUBLIC_LIMITER, 'advisor-admit:' + clientIP(c.req.raw))) return tooManyRequests();
  if (!webInviteOn(env)) return json({admitted: true});
  const input = await body(c.req.raw, WEB_INVITE_CHARS + 64);
  if (!await webInviteMatches(env, typeof input.code === 'string' ? input.code : '')) {
    advisorLog('warn', 'advisor_web_admit_refused', {count: 1});
    return PRIVATE_PREVIEW();
  }
  const {session, cookie} = webSession(c);
  const response = withCookie(json({admitted: true}), cookie);
  response.headers.append('Set-Cookie', webAdmitCookie(await webAdmitValue(env.ADVISOR_WEB_INVITE!, session)));
  advisorLog('info', 'advisor_web_admitted', {count: 1});
  return response;
});

advisorPublic.post('/api/advisor/web/message', async c => {
  const env = c.env;
  requireOrigin(c.req.raw, c.var.extraOrigins);
  if (await overLimit(env.PUBLIC_LIMITER, 'advisor-web:' + clientIP(c.req.raw))) return tooManyRequests();
  if (!await webAdmitted(env, c.req.raw)) return PRIVATE_PREVIEW();
  if (!env.DB) return json({error: 'This service is temporarily unavailable.'}, 503);
  const {session, cookie} = webSession(c);
  const [message] = await normalizeWeb(c.req.raw, env, session) as InboundMessage[];
  const id = await storeInbound(env, message!);
  if (!id) throw Error('web message not stored');
  const collector = createWebCollector();
  // Hardening: the client address, hashed, keys the per-address limits (outbound guard, web model budget).
  const run = runInline(env, id, {channel: collector, handler: webChat.handler ?? engineHandler, ipHash: await ipHash(env.ADVISOR_PHONE_KEY, clientIP(c.req.raw))});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    run.then(() => 'done' as const),
    new Promise<'pending'>(resolve => {
      timer = setTimeout(() => { collector.close(); resolve('pending'); }, webChat.timeoutMs);
    }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  const replies = collector.replies.map(r => ({id: r.id, text: r.text, links: [] as string[], media: r.mediaKeys.map(mediaUrl).filter((u): u is string => u !== null)}));
  if (outcome === 'pending') {
    // Return what the collector accepted before the deadline, without waiting for the rest.
    const ctx = waitUntil(c), rest = run.catch(error => advisorLog('error', 'advisor_web_turn_failed', {reason: String((error as Error)?.message).slice(0, 200)}));
    if (ctx) ctx.waitUntil(rest);
    advisorLog('warn', 'advisor_web_pending', {count: 1});
    return withCookie(json({replies, pending: true}), cookie);
  }
  // TA-E1: `linked` is true once the session belongs to a phone contact (the web phone link merged it).
  const contact = await env.DB.prepare('SELECT language,phone_hash FROM advisor_contacts WHERE web_session=?').bind(await sha256(session)).first<{language: string; phone_hash: string | null}>();
  return withCookie(json({replies, contact: {language: contact?.language ?? 'en', linked: Boolean(contact?.phone_hash)}}), cookie);
});

// Slice 8, "how'd it go?" (ADVISOR_HOWD_IT_GO): the question waiting for this web visitor, and their one-tap answer.
// Only the visitor's own trips (by the session cookie); no cookie or the switch off -> nothing to ask. A GET never sets a cookie.
const webContactId = async (env: Env, session: string | null): Promise<string | null> => !session || !env.DB ? null
  : (await env.DB.prepare('SELECT id FROM advisor_contacts WHERE web_session=?').bind(await sha256(session)).first<{id: string}>())?.id ?? null;

advisorPublic.get('/api/advisor/web/followup', async c => {
  const env = c.env;
  if (!advisorSettings(env).howdItGo || !await webAdmitted(env, c.req.raw)) return json({follow_up: null});
  const contactId = await webContactId(env, webSessionOf(c.req.raw));
  return json({follow_up: contactId ? await pendingFollowUp(env.DB!, contactId, localDate(Date.now())) : null});
});

advisorPublic.post('/api/advisor/web/outcome', async c => {
  const env = c.env;
  requireOrigin(c.req.raw, c.var.extraOrigins);
  if (!advisorSettings(env).howdItGo) return json({error: 'Not found.'}, 404);
  if (await overLimit(env.PUBLIC_LIMITER, 'advisor-outcome:' + clientIP(c.req.raw))) return tooManyRequests();
  if (!await webAdmitted(env, c.req.raw)) return PRIVATE_PREVIEW();
  const contactId = await webContactId(env, webSessionOf(c.req.raw));
  if (!contactId) return json({error: 'Not found.'}, 404);
  const input = await body(c.req.raw, 512);
  const stored = await recordOutcome(env.DB!, contactId, String(input.id ?? ''), String(input.result ?? ''), new Date().toISOString());
  return stored ? json({ok: true}) : json({error: 'Not found.'}, 404);
});

/** The upload body as a stream that errors past `limit` bytes or when its first bytes are not an image. */
function imageOnly(body: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
  let size = 0, head = new Uint8Array(0), checked = false;
  const check = (final: boolean): void => {
    if (checked || (!final && head.length < 64)) return;
    checked = true;
    if (sniffMime(head)?.kind !== 'image') throw new UploadRefused('unsupported');
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.length;
      if (size > limit) throw new UploadRefused('too-large');
      if (!checked) { const next = new Uint8Array(head.length + chunk.length); next.set(head); next.set(chunk, head.length); head = next; }
      check(false);
      controller.enqueue(chunk);
    },
    flush() { check(true); },
  }));
}
class UploadRefused extends Error {
  readonly reason: 'too-large' | 'unsupported';
  constructor(reason: 'too-large' | 'unsupported') { super(reason); this.reason = reason; this.name = 'UploadRefused'; }
}

advisorPublic.post('/api/advisor/web/upload', async c => {
  const env = c.env;
  requireOrigin(c.req.raw, c.var.extraOrigins);
  if (await overLimit(env.PUBLIC_LIMITER, 'advisor-web:' + clientIP(c.req.raw))) return tooManyRequests();
  if (!await webAdmitted(env, c.req.raw)) return PRIVATE_PREVIEW();
  if (!env.DB || !env.ADVISOR_MEDIA) return json({error: 'This service is temporarily unavailable.'}, 503);
  if (Number(c.req.header('content-length')) > WEB_UPLOAD_BYTES + 64 * 1024) return json({error: 'That photo is too large.'}, 413);
  if (!await uploadAllowed(env.DB, `advisor-web-upload-ip:${await ipHash(env.ADVISOR_PHONE_KEY, clientIP(c.req.raw))}`, UPLOAD_CAPS.webPerAddress,
    'global:advisor-web-upload', UPLOAD_CAPS.webPerDay)) return UPLOAD_LIMITED();
  const {session, cookie} = webSession(c);
  const contact = await findOrCreateContact(env.DB, null, {webSession: session, channel: 'web'});
  if (contact.status === 'blocked') return NOT_FOUND();
  const file = await firstFile(c.req.raw);
  const mediaId = randomId();
  let result;
  try {
    result = await ingestMedia(env, {mediaId, contactId: contact.id, messageId: null, boatId: contact.boat_id, providerRef: null,
      fetchBytes: async () => new Response(imageOnly(file.body, WEB_UPLOAD_BYTES)), claimedMime: file.type, name: file.name});
  } catch (error) {
    if (!(error instanceof UploadRefused)) throw error;
    await rejectMedia(env.DB, mediaId, error.reason);
    result = {status: 'rejected' as const, reason: error.reason};
  }
  if (result.status === 'rejected') return withCookie(result.reason === 'too-large' ? json({error: 'That photo is too large.'}, 413) : json({error: 'Send a photo: JPEG, PNG, HEIC, GIF or WebP.'}, 415), cookie);
  return withCookie(json({media_id: mediaId}), cookie);
});
// TA-C3 end.

// ---- TA-E1: "send me my data" -------------------------------------------------------
// (02 § Retention and deletion.) The export the engine wrote to
// advisor/exports/<contact_id>/<date>.json, behind a signed 24-hour token
// (server/advisor/exports.ts). A bad, tampered or expired token, a deleted
// contact or a missing object is the gate's 404. Errors are answered here.
// Hardening: the link is /my-data#<token>; the page POSTs the token in the
// X-Export-Token header, so it is in no request URL (and no Workers Logs line).
advisorPublic.get(EXPORT_PAGE, c => tokenPage(c, '/my-data.html', 'advisor_export_page_failed'));
advisorPublic.get('/api/advisor/export/:token', c => legacyTokenRoute(c, 'export', false));
advisorPublic.post('/api/advisor/export', async c => {
  const env = c.env;
  if (await overLimit(env.PUBLIC_LIMITER, 'advisor-export:' + clientIP(c.req.raw))) return tooManyRequests();
  try {
    if (!env.ADVISOR_PHONE_KEY || !env.DB || !env.ADVISOR_MEDIA) return NOT_FOUND();
    const valid = await verifyExportToken(await deriveKeys(env.ADVISOR_PHONE_KEY), c.req.header('X-Export-Token') ?? '');
    if (!valid) return NOT_FOUND();
    const contact = await env.DB.prepare('SELECT id FROM advisor_contacts WHERE id=?').bind(valid.contactId).first<{id: string}>();
    if (!contact) return NOT_FOUND();
    const object = await meter(env.ADVISOR_MEDIA).get(valid.key);   // counted, never withheld: a person's own data
    if (!object) return NOT_FOUND();
    return new Response(object.body, {status: 200, headers: {'Content-Type': 'application/json; charset=utf-8', 'Content-Length': String(object.size),
      'Content-Disposition': 'attachment; filename="skippercast-data.json"', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'X-Content-Type-Options': 'nosniff'}});
  } catch (error) {
    advisorLog('error', 'advisor_export_failed', {reason: String((error as Error)?.message).slice(0, 200)});
    return json({error: 'This service is temporarily unavailable.'}, 503);
  }
});
// TA-E1 end.

// ---- TA-M1: the advisor-media runner job ------------------------------------------
// (09 § Derived images and graphics.) .github/workflows/advisor-media.yml asks
// for its work and reports each item, authorised like the trip check
// (server/job-auth.ts) by a short-lived GitHub Actions OIDC token, here
// requested for the audience <public_origin>/api/advisor/jobs and accepted only
// from advisor-media.yml (deployments/production.json scheduler.workflows). The
// gate applies: dark until TEXT_ADVISOR_ENABLED. 240 requests a minute per run.

export const ADVISOR_JOB_SCOPE: JobScope = {audiencePath: '/api/advisor/jobs', workflows: ['advisor-media.yml']};
/** Test seam: the token check (default: verifyJobToken with ADVISOR_JOB_SCOPE). */
export const advisorJobs: {verify: (token: string | undefined) => Promise<JobClaims | false>} = {
  verify: token => verifyJobToken(token, deployment, ADVISOR_JOB_SCOPE),
};
const JOB_BUDGET = 240;

async function jobClaims(c: Context<AppEnv>): Promise<JobClaims | null> {
  const token = c.req.header('Authorization')?.replace(/^Bearer /, '');
  const claims = await advisorJobs.verify(token);
  if (!claims) return null;
  await budget(c.env, 'advisor-job:' + claims.jti, JOB_BUDGET);
  return claims;
}

advisorPublic.get('/api/advisor/jobs/media', async c => {
  if (!await jobClaims(c)) return json({error: 'Unauthorized'}, 401);
  if (!c.env.DB) return json({error: 'This service is temporarily unavailable.'}, 503);
  return json(await mediaJobWork(c.env.DB));
});

advisorPublic.post('/api/advisor/jobs/media-done', async c => {
  if (!await jobClaims(c)) return json({error: 'Unauthorized'}, 401);
  if (!c.env.DB) return json({error: 'This service is temporarily unavailable.'}, 503);
  const result = await mediaJobDone(c.env, await body(c.req.raw));
  if (!result.ok) return result.error === 'not-found' ? NOT_FOUND() : json({error: 'invalid media-done report'}, 400);
  return json(result);
});
// TA-M1 end.

// ---- TA-W1: public port, species and boat pages, the sitemap and robots.txt ------------
// (08 § Public pages, 05 § The boat page.) Server-rendered HTML in English or
// Spanish (?lang=es, else Accept-Language), cached at the edge under the build
// and the job_state pages version (one D1 read per request), so a publish, an
// edit, a verification or a photo decision is the purge. The per-IP limit
// applies only to renders the cache could not answer.

/** Test seam: the feed reader and clock the page reads use (the engine's EngineDeps shape). */
export const pagesDeps: PageDeps = {};
advisorPublic.use(SITEMAP_PATH, pagesGate);

type Render = (env: Env, language: PageLanguage, settings: ReturnType<typeof advisorSettings>) => Promise<string | {body: string; expiresAt: number} | null>;

/** The cache key of a page: path, the resolved language, the build and the pages version. */
export const pageCacheKey = (url: URL, language: PageLanguage, version: string): Request =>
  cacheKey(`${url.origin}${url.pathname}?lang=${language}`, {params: ['lang'], build: `${build()}:${version}`});

/** AGE-6621: the number the pages offer: only while texting is open and replies are on, so nobody is invited to text one that does not answer. */
function offeredNumber(env: Env): string | null {
  const settings = advisorSettings(env);
  return advisorTextingOn(env) && settings.repliesEnabled ? settings.number : null;
}

/**
 * CF-33: the pages version with the flags that change a page's content, so flipping
 * FLEET_ENABLED (or the advisor while the fleet is on) is a cache miss. Unchanged while the
 * fleet is off, so the advisor's keys stay as they were. Texting beside a private web chat
 * (AGE-6621) shows boats without the chat. The number a page offers is part of its key, so a page rendered just before
 * the number or the replies switch changed is never served after it, however late it is stored.
 */
export const flagsVersion = (env: Env, version: string): string =>
  (fleetSettings(env).enabled ? `${version}:fleet${advisorPublicOn(env) ? '' : '-solo'}` : version) + (publicPagesSettings(env).enabled ? `:public-pages${advisorPublicOn(env) ? '-advisor' : ''}` : '')
  + (advisorTextingOn(env) && !advisorPublicOn(env) ? ':texting' : '') + (offeredNumber(env) ? `:${offeredNumber(env)}` : '');

const pageSettings = (env: Env) => ({...advisorSettings(env), enabled: advisorPublicOn(env), number: offeredNumber(env)});

async function servePage(c: Context<AppEnv>, maxAge: number, render: Render): Promise<Response> {
  const env = c.env, url = new URL(c.req.url);
  const language = pageLanguage(url, c.req.header('accept-language'));
  // P2: during the private preview the pages render as with the advisor off (no chat or text call to action).
  // AGE-6621: with ADVISOR_TEXTING_OPEN they offer the number while someone answers it, still without the chat.
  const settings = pageSettings(env);
  // A browser asks again each time, so its copy cannot hide a number that was switched on since, or show one that was switched off
  // or changed. Only the edge keeps a page: its key names the number.
  const toBrowser = (response: Response): Response => {
    if (response.headers.get('Cache-Control') !== 'no-store') response.headers.set('Cache-Control', 'no-cache');
    return response;
  };
  try {
    if (!env.DB) return json({error: 'This service is temporarily unavailable.'}, 503);
    const version = flagsVersion(env, await pagesVersion(env.DB));
    // A cached port window or a dated rule cannot outlive its clock hour.
    // Include the boundary in the edge key.
    const clock = pagesDeps.clock ?? Date.now;
    const boundary = /^\/(ports|species)\//.test(url.pathname) ? nextPageHour(clock()) : null;
    const lifetime = (until = Infinity) => Math.min(maxAge, Math.floor((Math.min(boundary ?? Infinity, until) - clock()) / 1000));
    const key = pageCacheKey(url, language, boundary === null ? version : `${version}:until${boundary}`);
    const cache = edgeCache();
    try {
      const hit = await cache?.match(key);
      // Keep the original tide/daylight cutoff when serving an edge hit.
      const expires = hit?.headers.get('Expires');
      const until = expires ? Date.parse(expires) : Infinity;
      if (hit && clock() < Math.min(boundary ?? Infinity, until)) {
        const out = tagged(hit, 'hit');
        if (lifetime(until) <= 0) out.headers.set('Cache-Control', 'no-store');
        return toBrowser(out);
      }
    } catch { /* fail open */ }
    if (await overLimit(env.PUBLIC_LIMITER, 'advisor-page:' + clientIP(c.req.raw))) return tooManyRequests();
    const rendered = await render(env, language, settings);
    const until = rendered && typeof rendered === 'object' ? rendered.expiresAt : undefined;
    const response = rendered === null ? pageResponse(notFoundPage(language, settings, url.pathname.startsWith('/ports/') ? '/ports' : url.pathname, settings.enabled), {status: 404, language})
      : pageResponse(typeof rendered === 'string' ? rendered : rendered.body, {maxAge: lifetime(until), language});
    if (response.status === 200 && response.headers.get('Cache-Control') !== 'no-store') {
      if (until) response.headers.set('Expires', new Date(until).toUTCString());
      await store(cache, key, response.clone(), waitUntil(c));
    }
    return toBrowser(tagged(response, 'miss'));
  } catch (error) {
    advisorLog('error', 'advisor_page_failed', {reason: String((error as Error)?.message).slice(0, 200)});
    return json({error: 'This service is temporarily unavailable.'}, 503);
  }
}

const portRoute = (c: Context<AppEnv>): Promise<Response> => {
  const segment = c.req.param('id') ?? '', found = portPageKey(segment);
  if (found && !advisorPublicOn(c.env) && !launchablePort(found)) return Promise.resolve(json({error: 'Not found'}, 404));
  const key = found;
  if (key && (key !== segment || new URL(c.req.url).pathname.endsWith('/'))) return Promise.resolve(new Response(null, {status: 301, headers: {Location: `/ports/${key}${new URL(c.req.url).search}`, 'Cache-Control': 'public, max-age=86400'}}));
  return servePage(c, PORT_MAX_AGE, (env, language, settings) => key ? portPage(env, key, language, settings, pagesDeps) : Promise.resolve(null));
};
advisorPublic.get('/ports/:id', portRoute); advisorPublic.get('/ports/:id/', portRoute); advisorPublic.get('/ports/', c => servePage(c, PORT_MAX_AGE, () => Promise.resolve(null)));

// The two lists the page trails lead to.
advisorPublic.get('/ports', c => servePage(c, SPECIES_MAX_AGE, (env, language, settings) => Promise.resolve(portsIndexPage(language, settings, advisorPublicOn(env), publicPagesSettings(env).enabled))));
advisorPublic.get('/species', c => servePage(c, SPECIES_MAX_AGE, (_env, language, settings) => Promise.resolve(speciesIndexPage(language, settings))));
advisorPublic.get('/species/:key', async c => {
  const segment = c.req.param('key'), key = speciesPageKey(segment);
  if (segment === IN_SEASON) return servePage(c, SPECIES_MAX_AGE, async (env, language, settings) => inSeasonPage(language, settings, pagesDeps.clock, await watchedChanges(env.DB!)));
  // A synonym or another spelling of a page key (california-halibut, Lingcod) moves to the page's own address.
  if (key && key !== segment) return new Response(null, {status: 301, headers: {Location: `/species/${key}${new URL(c.req.url).search}`, 'Cache-Control': 'public, max-age=86400'}});
  return servePage(c, SPECIES_MAX_AGE, (env, language, settings) => key ? speciesPage(env, key, language, settings, pagesDeps) : Promise.resolve(null));
});

// K-26: a boat's page is made anew for each request and no cache keeps it, so a yes that is taken back, or a "remove", works from the next one on.
advisorPublic.get('/boats/:slug', c => servePage(c, 0, async (env, language, settings) => {
  const place = await publishedBoat(env, c.req.param('slug'));
  return place && boatPage(env, place, language, settings, pagesDeps);
}));

/** One answer for a second tap on "remove", for a page that has just gone, and for an address that nobody ever had: it says nothing of a boat, and no task is made. */
function fixGone(c: Context<AppEnv>): Response {
  const language = pageLanguage(new URL(c.req.url), c.req.header('accept-language')), settings = pageSettings(c.env);
  return pageResponse(notFoundPage(language, settings, new URL(c.req.url).pathname, settings.enabled, PAGES_COPY[language].fix.gone), {status: 404, language});
}
/** "Fix or remove" (fleet/page-requests.ts): the form, and what it sends. */
async function answerFix(c: Context<AppEnv>, place: BoatPlace): Promise<Response> {
  const env = c.env, language = pageLanguage(new URL(c.req.url), c.req.header('accept-language'));
  const show = (view: FixView, status = 200): Response => { c.set('ownForm', true); return pageResponse(fixPage(place, view, language, pageSettings(env)), {status, language}); };
  if (c.req.method !== 'POST') return show({show: 'form'});
  try { requireOrigin(c.req.raw, c.var.extraOrigins); } catch { return json({error: 'origin rejected'}, 403); }
  let fields: URLSearchParams;
  try { fields = await formBody(c.req.raw, 32768); } catch (error) { return show({show: 'form', fault: 'long'}, (error as Error).message === 'body too large' ? 413 : 400); }
  const {form, fault} = readForm(fields), {kind} = form;
  if (fault || !kind) return show({show: 'form', ...form, fault}, 400);
  const now = Date.now(), sender = place.draft ? null : await countSender(env.DB!, clientIP(c.req.raw), now);
  if (sender !== null && sender > SENDER_DAY) return show({show: 'enough'}, 429);
  const cf = (c.req.raw as {cf?: Record<string, unknown>}).cf ?? {};
  const from = [cf.city, cf.region, cf.country].filter(v => typeof v === 'string' && v).join(', ').slice(0, 120) || null;
  return await addRequest(env.DB!, place.vessel.id, {...form, kind}, {source: place.draft ? 'draft' : 'page', place: from, sender}, now) ? show({show: kind}) : fixGone(c);
}
advisorPublic.on(['GET', 'POST'], '/boats/:slug/fix', async c => {
  const env = c.env, slug = c.req.param('slug');
  if (!env.DB) return json({error: 'This service is temporarily unavailable.'}, 503);
  if (await overLimit(env.PUBLIC_LIMITER, 'advisor-page:' + clientIP(c.req.raw))) return tooManyRequests();
  const place = await publishedBoat(env, slug);
  return place ? answerFix(c, place) : fixGone(c);
});

// The draft of a boat's page, for the admin's own phone. Anybody else goes on to what an address that does not exist answers.
advisorPublic.on(['GET', 'POST'], ['/admin/drafts/:id', '/admin/drafts/:id/fix'], async (c, next) => {
  const env = c.env, fix = c.req.path.endsWith('/fix');
  if (!fleetSettings(env).enabled || !env.DB || !await adminUser(c)) return next();
  const place = await draftBoat(env, c.req.param('id'));
  if (!place || (!fix && c.req.method !== 'GET')) return next();
  if (fix) return answerFix(c, place);
  // Published already: that page is the one to show.
  if (await hasPage(env.DB, place.vessel.id)) return new Response(null, {status: 302, headers: {Location: `/boats/${place.vessel.slug}`, 'Cache-Control': 'no-store'}});
  const language = pageLanguage(new URL(c.req.url), c.req.header('accept-language'));
  return pageResponse(await boatPage(env, place, language, pageSettings(env), pagesDeps), {language});
});

advisorPublic.get(SITEMAP_PATH, async c => {
  const env = c.env;
  if (!env.DB) return json({error: 'This service is temporarily unavailable.'}, 503);
  const switchedOn = publicPagesSettings(env).enabled, fleet = fleetSettings(env).enabled;
  const render = async () => new Response(await sitemapXml(env.DB!, advisorSettings(env).publicBase, {
    fleet, advisor: advisorTextingOn(env), species: advisorPublicOn(env),
    places: switchedOn,
    portIds: switchedOn ? await indexablePortIds(pagesDeps) : [],
  }), {headers: {'Content-Type': 'application/xml; charset=utf-8', 'X-Content-Type-Options': 'nosniff',
    // Neither a forecast-dependent port nor a fleet listing can wait an hour for a refresh.
    'Cache-Control': switchedOn || fleet ? 'no-store' : `public, max-age=${SITEMAP_MAX_AGE}`}});
  if (fleet) return await overLimit(env.PUBLIC_LIMITER, 'advisor-page:' + clientIP(c.req.raw)) ? tooManyRequests() : render();
  if (switchedOn) return render();
  const key = cacheKey(new URL(SITEMAP_PATH, c.req.url), {params: [], build: `${build()}:${flagsVersion(env, await pagesVersion(env.DB))}`});
  return cached(key, waitUntil(c), async () => ({response: await render()}));
});

advisorPublic.get('/llms.txt', async (c, next) => {
  await next();
  if (!publicPagesSettings(c.env).enabled || c.res.status !== 200 || c.req.method !== 'GET') return;
  const marker = '- [Methodology](', response = c.res, body = await response.clone().text();
  if (!body.includes(marker)) return;
  const headers = new Headers(response.headers);
  for (const name of ['Content-Length', 'ETag', 'Last-Modified']) headers.delete(name);
  c.res = new Response(body.replace(marker, `- [Fishing ports](${advisorSettings(c.env).publicBase}/ports): wind, swell, tides and seasons by port\n${marker}`), {headers});
});

// While the advisor and the public pages are both dark the request falls through to the
// static site exactly as before; when either is on, the Worker answers with the sitemap line.
advisorPublic.get('/robots.txt', async (c, next) => {
  // Slice P2: the same predicate as the advisor sitemap's gate, so robots.txt never names a sitemap that answers 404.
  if (!advisorPublicOn(c.env) && !publicPagesSettings(c.env).enabled) { await next(); return; }
  return new Response(robotsTxt(advisorSettings(c.env).publicBase), {status: 200, headers: {'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600'}});
});
// TA-W1 end.
