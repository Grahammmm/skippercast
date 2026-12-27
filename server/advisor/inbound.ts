// Inbound store-and-dispatch (docs/plans/text-advisor/01-architecture.md
// § request flow, steps 2-4), shared by every way a message arrives: the
// provider webhooks and the upload link (TA-C4 moved it here from
// server/routes/advisor.ts so both use one path).
import {deriveKeys, findOrCreateContact, stopWrites} from './contacts.ts';
import {alarmUnchecked, alarmUnstored, leaveUnchecked, runInline, MAX_BODY} from './consumer.ts';
import {channelFor} from './channels/index.ts';
import {HANDOFF_LIVE, NOTE_STOP_WAITS, STOP_WAITED, stopWaitKey} from './channels/claim.ts';
import {engineHandler} from './engine.ts';
import type {InboundMessage} from './channels/index.ts';
import {advisorLog} from './log.ts';
import {randomId} from './ids.ts';
// TA-C6: the deep link's source marker is stripped from the stored body.
import {parseCommand, parseSourceMarker} from './intents.ts';
import {revokePhotos} from './intake/skippers.ts';
import {saysUnder18} from './terms.ts';
import {restoredGuard} from '../fleet/erase.ts';
import type {Env} from '../env.ts';
import type {AdvisorContactRow} from './types.ts';

export {alarmUnstored};   // for the webhook, when storeInbound fails

// AGE-6621: how often an opt-out that waits for a text being handed to the provider tries again. The wait is four seconds at
// most (channels/claim.ts); Twilio gives the webhook 15, its retries included (docs/operations/runbooks/advisor-port-to-twilio.md, step 5).
const STOP_POLL_MS = 100;

const MEDIA_KIND = (mime: string | null): 'image' | 'video' | 'audio' => mime?.startsWith('video/') ? 'video' : mime?.startsWith('audio/') ? 'audio' : 'image';

/**
 * Store one normalized inbound message (01 § request flow, steps 2-3): the
 * contact (created on first contact), the advisor_messages row ('queued') and
 * one placeholder advisor_media row per attachment (r2_key '' and the
 * provider's reference in provider_ref until the consumer downloads it). The
 * message and its media go in one batch; a second delivery of the same
 * provider id changes nothing. Returns the new message id, or null for a duplicate.
 *
 * TA-C6: a trailing `[via <source>]` marker (the /text deep link's, 03 § contact
 * card and deep links) is removed from the stored body, and its source becomes
 * advisor_contacts.source when this is the contact's first inbound message and
 * no source is set yet; a later marker never replaces the first value.
 *
 * TA-C3: a web chat message (channel 'web', `from` the sc_adv cookie value)
 * finds its contact by session, needs no phone key, records source 'web' when
 * it has no marker, and attaches `mediaIds` (stored uploads of that contact
 * not yet used by a message) to the new message.
 *
 * TA-S6: an Instagram DM or comment (`from` the IGSID) finds its contact by
 * ig_sid and records source 'igdm' or 'igcomment' on a first message.
 *
 * AGE-6621: an opt-out takes effect here, in the batch that stores it, not when its turn comes: the queue may be slow, out of
 * order or lose the message, and every text we send looks at the contact first (consumer.ts deliver). So does the photo
 * consent a boat owner's REVOKE withdraws. The row that stopped the texts keeps intent 'stop' while it waits: its turn owes
 * the one confirmation (engine.ts). An opt-out is not stored while a text to that person is being handed to the provider
 * (channels/claim.ts), so every text either sees it or left before it.
 *
 * Likewise a text that says its sender is under 18, before they agreed to the terms: it is saved on the contact here, so every turn
 * goes by it, whatever else that text asks for and in whatever order the queue brings them.
 */
export async function storeInbound(env: Env, message: InboundMessage, now: Date = new Date()): Promise<string | null> {
  const db = env.DB!;
  const seen = await db.prepare('SELECT id FROM advisor_messages WHERE channel=? AND provider_id=?').bind(message.channel, message.providerId).first<{id: string}>();
  if (seen) return null;
  // TA-C3: a web chat message is from a session cookie, not a number, and needs no phone key.
  const web = message.channel === 'web';
  // TA-S6: an Instagram DM or comment is from an IGSID (advisor_contacts.ig_sid), and needs no phone key either.
  const instagram = message.channel === 'instagram_dm' || message.channel === 'instagram_comment';
  if (!web && !instagram && !env.ADVISOR_PHONE_KEY) throw Error('ADVISOR_PHONE_KEY is not set');
  const keys = web || instagram ? null : await deriveKeys(env.ADVISOR_PHONE_KEY!);
  const who = web ? {webSession: message.from, channel: 'web'} : instagram ? {igSid: message.from, channel: message.channel} : {e164: message.from, channel: message.channel};
  // AGE-6621: a "forget me" can commit between finding the contact and storing the message. Then nothing is stored under
  // the erased id; the contact is found (or created) again. A throw answers 503, and Twilio then sends the message again
  // because its webhook address asks for that (docs/operations/runbooks/advisor-port-to-twilio.md, step 5).
  for (let attempt = 0; attempt < 3; attempt++) {
    const contact = await findOrCreateContact(db, keys, who, now);
    const id = await storeFor(db, contact, message, now);
    if (id || await db.prepare('SELECT 1 AS x FROM advisor_contacts WHERE id=?').bind(contact.id).first()) return id;
  }
  throw Error('the contact kept changing while a message was stored');
}

/** The message and its media for this contact, in one batch, only while the contact exists. The new id, or null when nothing was stored. */
async function storeFor(db: D1Database, contact: AdvisorContactRow, message: InboundMessage, now: Date): Promise<string | null> {
  const web = message.channel === 'web';
  const id = randomId(), at = now.toISOString();
  const media = message.media.map(m => ({id: randomId(), ...m}));
  // TA-C3: already stored media (web uploads) are attached by id, after the media placeholders.
  const attached = [...new Set(message.mediaIds ?? [])];
  const mediaIds = [...media.map(m => m.id), ...attached];
  const marker = parseSourceMarker(message.text);
  // TA-C3: a web chat contact without a marker started from the site ('web', 02 § advisor_contacts).
  // TA-S6: an Instagram contact started from a DM ('igdm') or a comment ('igcomment').
  const source = marker.source ?? (web ? 'web' : message.channel === 'instagram_dm' ? 'igdm' : message.channel === 'instagram_comment' ? 'igcomment' : null);
  const body = marker.text.slice(0, MAX_BODY) || null;
  const stop = message.channel !== 'instagram_comment' && parseCommand(body ?? '') === 'stop';
  const first = [
    // TA-C6: first-touch attribution, before the message row so "first inbound" excludes this one.
    // TA-S7: with the post a per-post link named (`[via ig:<post_id>]`), kept in source_post_id for the post's "chats started".
    ...(source && !contact.source ? [db.prepare(`UPDATE advisor_contacts SET source=?,source_post_id=? WHERE id=? AND source IS NULL
      AND NOT EXISTS (SELECT 1 FROM advisor_messages WHERE contact_id=? AND direction='in')`).bind(source, marker.postId ?? null, contact.id, contact.id)] : []),
  ];
  // An opt-out is noted as waiting (NOTE_STOP_WAITS), and no longer once it is stored, by this call or by a second copy of it.
  const stored = 'EXISTS (SELECT 1 FROM advisor_messages WHERE channel=? AND provider_id=?)', note = stopWaitKey(contact.id, message.providerId);
  const insert = db.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,provider_id,body,media_json,status,intent,created_at)
      SELECT ?,id,'in',?,?,?,?,'queued',CASE WHEN ? AND status='active' THEN 'stop' END,? FROM advisor_contacts WHERE id=?${stop ? ` AND (NOT ${HANDOFF_LIVE} OR ${STOP_WAITED})` : ''} ON CONFLICT DO NOTHING`)
    .bind(id, message.channel, message.providerId, body, mediaIds.length ? JSON.stringify(mediaIds) : null, stop ? 1 : 0, at, contact.id, ...(stop ? [contact.id, note] : []));
  const rest = [
    // Only if this call's message row exists, i.e. it was not a concurrent duplicate.
    ...media.map(m => db.prepare(`INSERT INTO advisor_media(id,contact_id,message_id,boat_id,kind,mime,bytes,width,height,r2_key,sha256,publish_state,provider_ref,created_at)
      SELECT ?,?,?,?,?,?,?,?,?,'','','private',?,? WHERE EXISTS (SELECT 1 FROM advisor_messages WHERE id=?)`)
      .bind(m.id, contact.id, id, contact.boat_id, MEDIA_KIND(m.mime), m.mime ?? 'application/octet-stream', m.bytes ?? 0, m.width ?? null, m.height ?? null, m.providerRef, at, id)),
    // TA-C3: only this contact's media that no message has claimed yet.
    ...attached.map(mediaId => db.prepare('UPDATE advisor_media SET message_id=? WHERE id=? AND contact_id=? AND message_id IS NULL AND EXISTS (SELECT 1 FROM advisor_messages WHERE id=?)')
      .bind(id, mediaId, contact.id, id)),
    ...(stop ? [...stopWrites(db, contact.id, at, id),
      db.prepare(NOTE_STOP_WAITS).bind(note, contact.id),
      db.prepare(`DELETE FROM job_state WHERE key=? AND ${stored}`).bind(note, message.channel, message.providerId)] : []),
    ...(!web && message.channel !== 'instagram_dm' && message.channel !== 'instagram_comment' && saysUnder18(body ?? '') ? [db.prepare(`UPDATE advisor_contacts SET terms_minor_at=?,updated_at=?
      WHERE id=? AND terms_agreed_at IS NULL AND terms_minor_at IS NULL AND EXISTS (SELECT 1 FROM advisor_messages WHERE id=?)`).bind(at, at, contact.id, id)] : []),
    ...(stop && revokePhotos(body ?? '').length ? [db.prepare(`UPDATE advisor_boats SET consent_revoked_at=?,updated_at=? WHERE owner_contact_id=?
      AND id=(SELECT boat_id FROM advisor_contacts WHERE id=?) AND EXISTS (SELECT 1 FROM advisor_messages WHERE id=?)`).bind(at, at, contact.id, contact.id, id)] : []),
  ];
  // An opt-out that finds a text being handed over is not stored, only noted as waiting, and tries again. The database alone
  // judges the wait, in the write that ends it, so a webhook that stalls cannot store it too early.
  for (;;) {
    if ((await db.batch([...first, insert, ...rest]))[first.length]?.meta.changes) return id;
    if (!stop || await db.prepare(`SELECT 1 AS x WHERE ${stored} OR NOT EXISTS (SELECT 1 FROM advisor_contacts WHERE id=?)`)
      .bind(message.channel, message.providerId, contact.id).first()) return null;
    await new Promise(resolve => setTimeout(resolve, STOP_POLL_MS));
  }
}

/**
 * Hand a stored inbound message to ADVISOR_QUEUE, or run it inline when there
 * is no queue (or the send fails): under `waitUntil` when the caller has an
 * execution context, otherwise awaited before returning (tests).
 */
export async function dispatchInbound(env: Env, id: string, waitUntil?: (promise: Promise<unknown>) => void): Promise<void> {
  if (env.ADVISOR_QUEUE) {
    try { await env.ADVISOR_QUEUE.send({message_id: id}); return; }
    catch (error) { advisorLog('error', 'advisor_enqueue_failed', {reason: String((error as Error)?.message).slice(0, 200)}); }
  }
  // TA-E1: the engine handles the inline turn, as it does the queued one. AGE-7726: a webhook passes without the do-not-collect check
  // (fleet/erase.ts TAKES_IN), so the turn makes it here. When it fails the text waits, and the cron gives it its turn (consumer.ts resumeUnchecked). The 911 text does not wait.
  const run = restoredGuard(env, '/api/advisor').then(async refused => { if (refused) { await alarmUnchecked(env, {channelFor}, [id]); await leaveUnchecked(env, [id]); } else await runInline(env, id, {channelFor, handler: engineHandler}); }).catch(error => { advisorLog('error', 'advisor_inline_failed', {reason: String((error as Error)?.message).slice(0, 200)}); });
  if (waitUntil) waitUntil(run); else await run;
}

/**
 * TA-C4: the synthetic inbound message for a file that came through the upload
 * link (03 § Uploads for compressed channels): body '', media_json [media_id],
 * the contact's channel, provider_id 'upload:<media_id>' (so one upload is one
 * message), and the media row attached to it. Returns the message id, or null
 * when that upload already has its message.
 */
export async function storeUpload(env: Env, contact: {id: string; channel: string}, mediaId: string, now: Date = new Date()): Promise<string | null> {
  const db = env.DB!, id = randomId(), at = now.toISOString();
  const [inserted] = await db.batch([
    db.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,provider_id,body,media_json,status,created_at) VALUES(?,?,'in',?,?,'',?,'queued',?) ON CONFLICT DO NOTHING`)
      .bind(id, contact.id, contact.channel, `upload:${mediaId}`, JSON.stringify([mediaId]), at),
    db.prepare('UPDATE advisor_media SET message_id=? WHERE id=? AND message_id IS NULL AND EXISTS (SELECT 1 FROM advisor_messages WHERE id=?)').bind(id, mediaId, id),
  ]);
  return inserted?.meta.changes ? id : null;
}
