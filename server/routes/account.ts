// The session probe (public) and the signed-in person's own data: export and
// complete deletion.
import {limitsFrom} from '../cover.ts';
import {emailOf,plugs} from '../trip-plugs.ts';
import {Hono} from 'hono';
import {exportAccount, clearCookie} from '../auth.ts';
import {emailSender} from '../email.ts';
import {exportEmail} from '../email-sign-in.ts';
import {deleteAccount, exportRecords} from '../records.ts';
import {exportNews} from '../port-news.ts';
import {WEEKEND_EXPORT} from '../weekend.ts';
import {closePages, closingOf, exportPlans, planChanged} from '../plans.ts';
import {waitUntil} from './util.ts';
import {json, body, db} from '../http.ts';
import {RECORD_STAYS} from './trips.ts';
import {signInPath} from '../middleware/context.ts';
import {advisorPublicOn} from '../advisor/gate.ts';
// TA-W2: is_admin (02 § users: the role is never exposed beyond this boolean).
import {isAdminUser} from '../middleware/admin.ts';
import type {AppEnv} from '../env.ts';

export const session = new Hono<AppEnv>();
session.get('/api/session', async c => {
  const who = await c.var.identify(), owner = who?.id || null, signIn = signInPath(c.var.identityProvider);
  const is_admin = owner ? await isAdminUser(c.env.DB, owner) : false;
  // SC0452-02: the same decision server/advisor/gate.ts makes for /chat.html, so the masthead needs no HEAD probe.
  // A visibility hint only: the gate stays the authority.
  return json({signedIn: !!owner, publicKey: c.env.VAPID_PUBLIC_KEY || null, signIn, user: owner ? {id: owner, display_name: who!.display_name ?? null} : null, is_admin, advisor: advisorPublicOn(c.env),
    // Only where a sender exists (server/email.ts): the account panel then offers email sign-in.
    ...(signIn && emailSender(c.env) ? {email_link: true} : {}),
    // K-11: the way a trip's messages go out, for the home page's button; only where the free limits count.
    ...(signIn && limitsFrom(c.env, Date.now()) !== null ? {watch_by: plugs.text ? 'text' : emailOf(c.env) ? 'email' : 'push'} : {})});
});

// SC1537-08: a notification device is exported as its push service host and created date only;
// the endpoint path, its hash id, p256dh and auth never leave the database.
export function deviceRow(r: {endpoint: unknown; created_at: unknown}): {push_service: string; created_at: string | null} {
  let push_service = 'unknown';
  try { if (typeof r.endpoint === 'string') push_service = new URL(r.endpoint).hostname.toLowerCase() || 'unknown'; } catch { /* legacy garbage */ }
  return {push_service, created_at: typeof r.created_at === 'string' ? r.created_at : null};
}

export const privacy = new Hono<AppEnv>();
privacy.get('/api/privacy', async c => {
  const owner = c.var.owner, d = db(c.env);
  const devices = (await d.prepare('SELECT endpoint, created_at FROM subscriptions WHERE owner=? ORDER BY created_at DESC').bind(owner).all<{endpoint: unknown; created_at: unknown}>()).results.map(deviceRow);
  const plans = await exportPlans(d, owner), news = await exportNews(d, owner);
  const {weekend, ...first} = (await d.prepare(`SELECT ${WEEKEND_EXPORT} AS weekend,f.trip_id,f.began_at,f.given FROM (SELECT ? AS owner) o LEFT JOIN free_trip f ON f.owner=o.owner`).bind(owner).first<{weekend: string; trip_id: string | null}>())!;
  const letter = JSON.parse(weekend), free = first.trip_id === null ? null : first, answers = (await d.prepare('SELECT trip_id,why,at FROM offer_answer WHERE owner=? ORDER BY at').bind(owner).all()).results;
  return json({account: {...await exportAccount(d, owner), ...await exportEmail(d, owner), terms: (await d.prepare('SELECT version,words,language,accepted_at FROM terms_acceptance WHERE account=? ORDER BY accepted_at').bind(owner).all()).results}, trips: (await d.prepare('SELECT * FROM trips WHERE owner=?').bind(owner).all()).results, feedback: (await d.prepare('SELECT * FROM comfort_feedback WHERE owner=?').bind(owner).all()).results, events: (await d.prepare('SELECT id,trip_id,kind,message,created_at,status,delivered_at FROM alert_events WHERE owner=?').bind(owner).all()).results, devices,
    // K-11: the free first trip of the account and what was said to the offer, once there is any.
    ...(free ? {free_trip: free} : {}), ...(answers.length ? {offer_answers: answers} : {}), ...(news.length ? {port_news: news} : {}),
    // K-12: what he bought or set out to buy, and what he agreed to for it.
    ...(plans.orders.length ? {plans} : {}),
    // K-19: each tick of the weekend letter's box, and the weeks a letter went out.
    ...(letter.agreed.length ? {weekend_email: letter} : {}),
    // BF-catch-log: the private effort log, coordinates included, as the person entered it.
    catch_log: (await d.prepare('SELECT * FROM catch_log WHERE owner=? ORDER BY started_at, id').bind(owner).all()).results,
    // BF-saved-spots: the private saved places and their notes, as entered.
    saved_spots: (await d.prepare('SELECT * FROM saved_spots WHERE owner=? ORDER BY created_at, id').bind(owner).all()).results,
    // K-10: the receipts, and the records of trips the person deleted.
    ...await exportRecords(d, owner)});
});
privacy.delete('/api/privacy', async c => {
  const owner = c.var.owner, d = db(c.env), closed = 'closed-' + crypto.randomUUID();
  // The record notice and the exact terms for ending a plan are independent.
  const request = await body(c.req.raw, 1024).catch(() => null);
  for (let tries = 0; ; tries++) {
    const now = Date.now(), {closing, same} = await closingOf(c.env, owner, now);
    if (closing && request?.closing !== closing.yes) return json({error: closing.en, closing}, 409);
    try {
      const removed = await deleteAccount(d, owner, request?.confirmed === true, {closed, same, now});
      if (!removed) return json(RECORD_STAYS, 409);
      break;
    } catch (error) { if (tries >= 2 || !planChanged(error)) throw error; }
  }
  // Settle only this account and only after the guarded batch committed.
  const settle = closePages(c.env, Date.now(), closed), context = waitUntil(c);
  if (context) context.waitUntil(settle); else await settle;
  const done = json({deleted: true, signedIn: false}); done.headers.append('Set-Cookie', clearCookie()); return done;
});
