// The session probe (public) and the signed-in person's own data: export and
// complete deletion.
import {limitsFrom} from '../cover.ts';
import {plugs} from '../trip-plugs.ts';
import {Hono} from 'hono';
import {exportAccount, deleteAccountStatements, clearCookie} from '../auth.ts';
import {emailSender} from '../email.ts';
import {exportEmail, forgetEmail} from '../email-sign-in.ts';
import {exportNews, forgetNews} from '../port-news.ts';
import {closeTerms} from '../terms.ts';
import {closePages, closePlans, closingOf, exportPlans, planChanged} from '../plans.ts';
import {noteClosing} from '../renewal.ts';
import {waitUntil} from './util.ts';
import {body, json, db} from '../http.ts';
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
    ...(signIn && limitsFrom(c.env, Date.now()) !== null ? {watch_by: plugs.text ? 'text' : plugs.email ? 'email' : 'push'} : {})});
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
  const plans = await exportPlans(d, owner), news = await exportNews(d, owner), free = await d.prepare('SELECT trip_id,began_at,given FROM free_trip WHERE owner=?').bind(owner).first(), answers = (await d.prepare('SELECT trip_id,why,at FROM offer_answer WHERE owner=? ORDER BY at').bind(owner).all()).results;
  return json({account: {...await exportAccount(d, owner), ...await exportEmail(d, owner), terms: (await d.prepare('SELECT version,words,language,accepted_at FROM terms_acceptance WHERE account=? ORDER BY accepted_at').bind(owner).all()).results}, trips: (await d.prepare('SELECT * FROM trips WHERE owner=?').bind(owner).all()).results, feedback: (await d.prepare('SELECT * FROM comfort_feedback WHERE owner=?').bind(owner).all()).results, events: (await d.prepare('SELECT message,created_at,status FROM alert_events WHERE owner=?').bind(owner).all()).results, devices,
    // K-11: the free first trip of the account and what was said to the offer, once there is any.
    ...(free ? {free_trip: free} : {}), ...(answers.length ? {offer_answers: answers} : {}), ...(news.length ? {port_news: news} : {}),
    // K-12: what he bought or set out to buy, and what he agreed to for it.
    ...(plans.orders.length ? {plans} : {}),
    // BF-catch-log: the private effort log, coordinates included, as the person entered it.
    catch_log: (await d.prepare('SELECT * FROM catch_log WHERE owner=? ORDER BY started_at, id').bind(owner).all()).results,
    // BF-saved-spots: the private saved places and their notes, as entered.
    saved_spots: (await d.prepare('SELECT * FROM saved_spots WHERE owner=? ORDER BY created_at, id').bind(owner).all()).results});
});
privacy.delete('/api/privacy', async c => {
  const owner = c.var.owner, d = db(c.env), now = Date.now();
  // K-12: with a paid plan he reads first until when it covers him, that this ends it, and what comes back. Only his yes to those very words deletes anything.
  const told = (await body(c.req.raw, 1024).catch(() => ({} as Record<string, unknown>))).closing;
  let noted: string | null = null; const closed = 'closed-' + crypto.randomUUID();
  for (let tries = 0; ; tries++) {
    const {closing: plan, same} = await closingOf(c.env, owner, now);
    if (plan && told !== plan.yes) return json({error: plan.en, closing: plan}, 409);
    // A renewal ends with the account, and a restore must not bring it back.
    noted ??= await noteClosing(c.env, owner, now);
    // Deleting records deletes the account too: its passkeys, sessions, address, open email links and user row. Its terms ticks stay, under a random id.
    try {
      await d.batch([same, d.prepare('DELETE FROM delivery_receipts WHERE event_id IN (SELECT id FROM alert_events WHERE owner=?)').bind(owner), ...['trips', 'subscriptions', 'alert_events', 'trip_message', 'trip_remedy', 'free_trip', 'offer_answer', 'comfort_feedback', 'catch_log', 'saved_spots'].map(t => d.prepare(`DELETE FROM ${t} WHERE owner=?`).bind(owner)), forgetNews(d, owner), ...closePlans(d, owner, now, noted, closed), ...forgetEmail(d, owner), closeTerms(d, owner), ...deleteAccountStatements(d, owner)]);
      break;
    } catch (error) { if (tries > 1 || !planChanged(error)) throw error; }   // a payment came in between: asked again from the start
  }
  // A page of Stripe's that is still open is closed, and a refund that is owed goes out.
  const closing = closePages(c.env, Date.now(), closed), context = waitUntil(c);
  if (context) context.waitUntil(closing); else await closing;
  const done = json({deleted: true, signedIn: false}); done.headers.append('Set-Cookie', clearCookie()); return done;
});
