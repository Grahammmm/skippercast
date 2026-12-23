// The session probe (public) and the signed-in person's own data: export and
// complete deletion.
import {Hono} from 'hono';
import {exportAccount, clearCookie} from '../auth.ts';
import {emailSender} from '../email.ts';
import {exportEmail} from '../email-sign-in.ts';
import {deleteAccount, exportRecords} from '../records.ts';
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
    ...(signIn && emailSender(c.env) ? {email_link: true} : {})});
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
  return json({account: {...await exportAccount(d, owner), ...await exportEmail(d, owner), terms: (await d.prepare('SELECT version,words,language,accepted_at FROM terms_acceptance WHERE account=? ORDER BY accepted_at').bind(owner).all()).results}, trips: (await d.prepare('SELECT * FROM trips WHERE owner=?').bind(owner).all()).results, feedback: (await d.prepare('SELECT * FROM comfort_feedback WHERE owner=?').bind(owner).all()).results, events: (await d.prepare('SELECT id,trip_id,kind,message,created_at,status,delivered_at FROM alert_events WHERE owner=?').bind(owner).all()).results, devices,
    // BF-catch-log: the private effort log, coordinates included, as the person entered it.
    catch_log: (await d.prepare('SELECT * FROM catch_log WHERE owner=? ORDER BY started_at, id').bind(owner).all()).results,
    // BF-saved-spots: the private saved places and their notes, as entered.
    saved_spots: (await d.prepare('SELECT * FROM saved_spots WHERE owner=? ORDER BY created_at, id').bind(owner).all()).results,
    // K-10: the receipts, and the records of trips the person deleted.
    ...await exportRecords(d, owner)});
});
privacy.delete('/api/privacy', async c => {
  // Deletes the account too: its passkeys, sessions, address, open email links and user row. What stays, under a random id: server/records.ts.
  // Unless nothing does, only with `confirmed: true`: he has read it.
  const {confirmed} = await body(c.req.raw).catch(() => ({confirmed: false}));
  if (!await deleteAccount(db(c.env), c.var.owner, confirmed === true)) return json(RECORD_STAYS, 409);
  const done = json({deleted: true, signedIn: false}); done.headers.append('Set-Cookie', clearCookie()); return done;
});
