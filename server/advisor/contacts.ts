// Text Advisor contacts: phone identity, STOP/START, "forget me" and "send me my
// data" (docs/plans/text-advisor/02-data-model.md § advisor_contacts and
// § Retention and deletion). No phone number is stored or returned in clear:
// phone_hash = HMAC-SHA256(K_hash, e164) finds a contact, phone_enc =
// base64(iv ‖ AES-GCM(K_enc, e164)) is decrypted only by a channel's send().
// K_hash and K_enc come from ADVISOR_PHONE_KEY through HKDF-SHA256 (empty salt,
// info 'hash' / 'enc'), so one secret serves both and neither subkey is stored.
// A third subkey (info 'upload', TA-C4) signs upload-link tokens (media.ts).
// Storage is raw D1 statements, like server/auth.ts.
import type {AdvisorContactRow, PhoneKeys} from './types.ts';
import {hex, sha256, randomId} from './ids.ts';
import {parseCommand} from './intents.ts';

const encoder = new TextEncoder(), decoder = new TextDecoder();
const E164 = /^\+[1-9]\d{6,14}$/;
const ID = /^[\w-]{1,64}$/;

const toBase64 = (bytes: Uint8Array): string => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const clean = text.trim().replaceAll('-', '+').replaceAll('_', '/').replace(/=+$/, '');
  if (!/^[A-Za-z0-9+/]*$/.test(clean) || clean.length % 4 === 1) throw Error('invalid base64');
  return Uint8Array.from(atob(clean + '='.repeat((4 - clean.length % 4) % 4)), c => c.charCodeAt(0));
}
function requireE164(value: string): string { if (typeof value !== 'string' || !E164.test(value)) throw Error('not an E.164 number'); return value; }
function requireId(value: string): string { if (typeof value !== 'string' || !ID.test(value)) throw Error('invalid contact id'); return value; }

/** The subkeys (hash, enc, upload) from the base64 32-byte master key ADVISOR_PHONE_KEY. Throws on any other length. */
export async function deriveKeys(masterB64: string): Promise<PhoneKeys> {
  const master = fromBase64(masterB64);
  if (master.length !== 32) throw Error('ADVISOR_PHONE_KEY must be 32 bytes, base64');
  const base = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  const params = (info: string) => ({name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: encoder.encode(info)});
  const [hashKey, encKey, uploadKey] = await Promise.all([
    crypto.subtle.deriveKey(params('hash'), base, {name: 'HMAC', hash: 'SHA-256', length: 256}, false, ['sign']),
    crypto.subtle.deriveKey(params('enc'), base, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']),
    crypto.subtle.deriveKey(params('upload'), base, {name: 'HMAC', hash: 'SHA-256', length: 256}, false, ['sign', 'verify']),
  ]);
  return {hashKey, encKey, uploadKey};
}

/** HMAC-SHA256(K_hash, e164) as lowercase hex: the lookup key in advisor_contacts.phone_hash. */
export async function phoneHash(keys: PhoneKeys, e164: string): Promise<string> {
  return hex(await crypto.subtle.sign('HMAC', keys.hashKey, encoder.encode(requireE164(e164))));
}

/** base64(iv ‖ AES-GCM ciphertext+tag) with a fresh 12-byte iv; `iv` is injectable for tests only. */
export async function encryptPhone(keys: PhoneKeys, e164: string, iv: () => Uint8Array = () => crypto.getRandomValues(new Uint8Array(12))): Promise<string> {
  const nonce = iv();
  if (nonce.length !== 12) throw Error('AES-GCM iv must be 12 bytes');
  const sealed = new Uint8Array(await crypto.subtle.encrypt({name: 'AES-GCM', iv: nonce as Uint8Array<ArrayBuffer>}, keys.encKey, encoder.encode(requireE164(e164))));
  const out = new Uint8Array(12 + sealed.length); out.set(nonce); out.set(sealed, 12);
  return toBase64(out);
}

/** The number in a phone_enc blob. Throws if the blob was altered or sealed under another key. */
export async function decryptPhone(keys: PhoneKeys, blob: string): Promise<string> {
  const bytes = fromBase64(blob);
  if (bytes.length < 12 + 16 + 1) throw Error('invalid phone_enc');
  const plain = await crypto.subtle.decrypt({name: 'AES-GCM', iv: bytes.slice(0, 12)}, keys.encKey, bytes.slice(12));
  return requireE164(decoder.decode(plain));
}

/**
 * A North American number in E.164 (+1NXXNXXXXXX), or null. Accepts the usual
 * ways people write one: "(805) 555-0100", "805.555.0100", "1 805 555 0100",
 * "+1 805-555-0100". Rejects letters, short codes, other lengths and any other
 * country code: the advisor's number is US-only (00 § D1), so a non-NANP sender
 * cannot be texted back. `defaultCountry` exists for the interface; only 'US'.
 */
export function e164(input: unknown, defaultCountry: 'US' = 'US'): string | null {
  if (defaultCountry !== 'US' || typeof input !== 'string' || input.length > 32) return null;
  const text = input.trim();
  if (!/^\+?[\d\s().-]+$/.test(text)) return null;          // letters, extensions, anything else
  const plus = text.startsWith('+'), digits = text.replace(/\D/g, '');
  let national: string;
  if (digits.length === 11 && digits.startsWith('1')) national = digits.slice(1);
  else if (digits.length === 10 && !plus) national = digits;
  else return null;
  // NANP: area code and exchange both start 2-9.
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(national) ? '+1' + national : null;
}

/**
 * Area codes that parse like a US number under e164() but are not one we start a text to: the 18 Caribbean and
 * Atlantic countries and territories that share +1 (NANPA country/territory map; a text there is an international
 * message, and these routes are where SMS pumping fraud concentrates), and the non-geographic 456, 500, 600, 700
 * and 900 service codes. US territories (340, 670, 671, 684, 787, 939) and Canada stay textable.
 */
export const NOT_TEXTABLE_NPA: ReadonlySet<string> = new Set([
  '242', '246', '264', '268', '284', '345', '441', '473', '649', '658', '664', '721', '758', '767', '784', '809', '829',
  '849', '868', '869', '876',
  '456', '500', '600', '700', '900',
]);

/**
 * A number someone typed for us to text first (web link code, crew invite, admin invite), or null: e164() minus
 * NOT_TEXTABLE_NPA. Inbound senders keep using e164(), so a reply still reaches whoever texted us.
 */
export function textableNumber(input: unknown): string | null {
  const number = e164(input);
  return number && !NOT_TEXTABLE_NPA.has(number.slice(2, 5)) ? number : null;
}

/**
 * Who a message is from: a phone number (E.164), a web visitor's sc_adv cookie
 * value (hashed here) or, TA-S6, an Instagram-scoped user id (IGSID, stored as
 * advisor_contacts.ig_sid: Meta's id for the person on our account only, not
 * their username).
 */
export interface ContactIdentity {e164?: string; webSession?: string; igSid?: string; channel?: string}
/** TA-S6: an Instagram-scoped user id as Meta sends it (digits; a little slack for the format). */
export const IG_SID = /^[\w-]{1,64}$/;

/**
 * The contact for this number or web session, created on first contact. One
 * UPSERT on the unique phone_hash / web_session, so concurrent first messages
 * cannot create two rows. Sets last_seen_at, updated_at and the last channel.
 * Channel defaults to 'sms' for a number and 'web' for a session.
 */
// TA-C3: `keys` may be null for a web session, which needs no phone key.
// TA-S6: or for an Instagram contact (`igSid`, channel 'instagram_dm' by default), found by the unique ig_sid.
export async function findOrCreateContact(db: D1Database, keys: PhoneKeys | null, who: ContactIdentity, now: Date = new Date()): Promise<AdvisorContactRow> {
  const at = now.toISOString();
  if ([who.e164, who.webSession, who.igSid].filter(v => v != null).length !== 1) throw Error('exactly one of e164, webSession or igSid');
  if (who.igSid != null) {
    if (typeof who.igSid !== 'string' || !IG_SID.test(who.igSid)) throw Error('invalid instagram id');
    const row = await db.prepare(`INSERT INTO advisor_contacts(id,ig_sid,channel,last_seen_at,created_at,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(ig_sid) DO UPDATE SET last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at,channel=excluded.channel RETURNING *`)
      .bind(randomId(), who.igSid, who.channel || 'instagram_dm', at, at, at).first<AdvisorContactRow>();
    return row!;
  }
  if (who.e164 != null) {
    if (!keys) throw Error('phone keys are required for a number');
    const number = requireE164(who.e164), channel = who.channel || 'sms';
    const row = await db.prepare(`INSERT INTO advisor_contacts(id,phone_hash,phone_enc,channel,last_seen_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(phone_hash) DO UPDATE SET last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at,channel=excluded.channel RETURNING *`)
      .bind(randomId(), await phoneHash(keys, number), await encryptPhone(keys, number), channel, at, at, at).first<AdvisorContactRow>();
    return row!;
  }
  const cookie = who.webSession!;
  if (typeof cookie !== 'string' || !/^[\w-]{16,128}$/.test(cookie)) throw Error('invalid web session');
  const row = await db.prepare(`INSERT INTO advisor_contacts(id,web_session,channel,last_seen_at,created_at,updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(web_session) DO UPDATE SET last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at,channel=excluded.channel RETURNING *`)
    .bind(randomId(), await sha256(cookie), who.channel || 'web', at, at, at).first<AdvisorContactRow>();
  return row!;
}

/**
 * What a STOP writes, for one batch: an admin may lift a block at this moment, and the STOP must be in the status or in what
 * unblocking restores (admin/skippers.ts setBlocked). `messageId`: only if that text was stored (inbound.ts).
 */
export function stopWrites(db: D1Database, contactId: string, at: string, messageId: string | null = null): D1PreparedStatement[] {
  const id = requireId(contactId), stored = '(? IS NULL OR EXISTS (SELECT 1 FROM advisor_messages WHERE id=?))';
  return [
    db.prepare(`UPDATE advisor_contacts SET status='stopped',updated_at=? WHERE id=? AND status='active' AND ${stored}`).bind(at, id, messageId, messageId),
    db.prepare(`UPDATE job_state SET value='stopped',updated_at=? WHERE key=? AND ${stored}`).bind(at, `advisor.block.${id}`, messageId, messageId),
  ];
}
/**
 * STOP (FC-4): no outbound of any kind from now on. A blocked contact stays blocked, and is stopped once unblocked. True if it
 * changed. `messageId`: the text that asked is marked in the same batch. When only the model could read it as an opt-out
 * (tools/stop_texts.ts), that mark is what a retry and a late START go by.
 */
export async function applyStop(db: D1Database, contactId: string, now: Date = new Date(), messageId: string | null = null): Promise<boolean> {
  const [stopped] = await db.batch([...stopWrites(db, contactId, now.toISOString()),
    ...(messageId ? [db.prepare("UPDATE advisor_messages SET intent='stop' WHERE id=? AND contact_id=? AND direction='in'").bind(messageId, contactId)] : [])]);
  return (stopped!.meta.changes ?? 0) > 0;
}
/**
 * START reactivates a stopped contact, unless they sent a STOP after it. The queue does not keep order, so the START `messageId`
 * (or a YES that counts as one) can be handled after a STOP sent later (AGE-6621). Their later texts are read, because a STOP
 * from someone who had stopped already has no saved intent; the intent counts too, for an opt-out only the model could read.
 * The update looks at those texts again, so one that arrives, or is marked, in between counts too. It never lifts an admin block.
 * True if it changed.
 */
export async function applyStart(db: D1Database, contactId: string, messageId: string, now: Date = new Date()): Promise<boolean> {
  const id = requireId(contactId);
  const later = `FROM advisor_messages WHERE contact_id=? AND direction='in' AND channel<>'instagram_comment'
    AND (created_at,rowid)>(SELECT created_at,rowid FROM advisor_messages WHERE id=?)`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const texts = (await db.prepare(`SELECT body,intent ${later}`).bind(id, messageId).all<{body: string | null; intent: string | null}>()).results;
    if (texts.some(m => m.intent === 'stop' || parseCommand(m.body ?? '') === 'stop')) return false;
    const r = await db.prepare(`UPDATE advisor_contacts SET status='active',updated_at=? WHERE id=? AND status='stopped' AND (SELECT COUNT(*) ${later})=?
        AND NOT EXISTS (SELECT 1 ${later} AND intent='stop')`).bind(now.toISOString(), id, id, messageId, texts.length, id, messageId).run();
    if (r.meta.changes) return true;
    if (!await db.prepare("SELECT 1 AS x FROM advisor_contacts WHERE id=? AND status='stopped'").bind(id).first()) return false;
  }
  throw Error('texts kept arriving while START was saved');   // the queue delivers the START again
}

/**
 * What somebody under 18 sent, erased (AGE-6621), for the batch that ends the turn of `messageId`; nothing for anybody else. The rows stay,
 * for the daily limit. A text not handled yet keeps its words, they may be a call for help, and its own turn erases them. While they are
 * stopped, so does another one that may be a STOP with no saved intent, also one whose turn failed: a late START still has to read it
 * (applyStart). retention.ts erases what is left.
 * No photo is fetched before a YES, so a media row holds only the provider's reference.
 */
export function eraseMinor(db: D1Database, contactId: string, messageId: string): D1PreparedStatement[] {
  const minor = 'EXISTS (SELECT 1 FROM advisor_contacts c WHERE c.id=contact_id AND c.terms_minor_at IS NOT NULL)';
  return [
    db.prepare(`UPDATE advisor_messages SET body=NULL,media_json=NULL WHERE contact_id=? AND direction='in' AND status NOT IN ('queued','processing')
      AND (id=? OR COALESCE(intent,'stopped')<>'stopped' OR EXISTS (SELECT 1 FROM advisor_contacts c WHERE c.id=contact_id AND c.status='active')) AND ${minor}`).bind(contactId, messageId),
    db.prepare(`DELETE FROM advisor_media WHERE contact_id=? AND r2_key='' AND message_id IN (SELECT id FROM advisor_messages WHERE contact_id=? AND media_json IS NULL) AND ${minor}`).bind(contactId, contactId),
  ];
}

/** The deterministic advisor_reviews id: sha256(kind:ref_id:reason)[:32] (02 § advisor_reviews). */
export const reviewId = async (kind: string, refId: string, reason: string): Promise<string> => (await sha256(`${kind}:${refId}:${reason}`)).slice(0, 32);

/** What "forget me" removed: counts only, never ids or content. */
export interface ForgetResult {
  contact: number; messages: number; media: number; reviews: number; reportEdits: number; crew: number;
  reportsDetached: number; boatsOrphaned: number; r2Objects: number;
  posts: number;   // TA-S1: unposted social posts of the contact's photos, deleted
}

async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<number> {
  let deleted = 0, cursor: string | undefined;
  do {
    const page = await bucket.list({prefix, cursor, limit: 1000});
    const keys = page.objects.map(o => o.key);
    if (keys.length) { await bucket.delete(keys); deleted += keys.length; }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return deleted;
}

/**
 * "Forget me" (02 § Retention and deletion, FC-4). R2 first, so a failure
 * leaves the D1 rows in place and the whole call can be retried: the contact's
 * originals (advisor/media/<id>/), the derived files of each of its media rows
 * and any data export. Then one D1 batch: reviews about its messages, media or
 * itself, report edits, crew rows, media and messages are deleted; its reports
 * stay as the boat's record with contact_id (and a count-board media_id that is
 * being deleted) set to null; a boat it owns keeps its page but loses
 * owner_contact_id, and the admin queue gets a 'skipper' review 'owner_forgotten'.
 * TA-S1: social posts of its photos that never went out are deleted with their
 * reviews and cached caption lines (a posted one stays: the record of what was
 * published). The contact row goes last; a stopped number's row is emptied instead
 * (AGE-6621): under a new id it keeps the encrypted number, its keyed hash and
 * 'stopped', nothing else, so an erase does not undo the STOP, and a new
 * ADVISOR_PHONE_KEY carries it over like any contact (scripts/advisor/rekey-phones.mjs).
 * A STOP still waiting in the queue, or being handled, counts too (eraseBatch). The job_state keys named by its id (flow, web phone link, block,
 * share, crew invitation) and any web visitor's pending link to its number go in the same batch. The
 * caller sends the confirmation text before this (none to a stopped contact).
 */
export async function forgetContact(db: D1Database, bucket: R2Bucket | undefined, contactId: string, now: Date = new Date()): Promise<ForgetResult> {
  const id = requireId(contactId), at = now.toISOString();
  const mediaIds = (await db.prepare('SELECT id FROM advisor_media WHERE contact_id=?').bind(id).all<{id: string}>()).results.map(r => r.id);
  const boats = (await db.prepare('SELECT id FROM advisor_boats WHERE owner_contact_id=?').bind(id).all<{id: string}>()).results.map(r => r.id);
  let r2Objects = 0;
  if (bucket) {
    r2Objects += await deletePrefix(bucket, `advisor/media/${id}/`);
    r2Objects += await deletePrefix(bucket, `advisor/exports/${id}/`);
    for (const media of mediaIds) if (ID.test(media)) r2Objects += await deletePrefix(bucket, `advisor/derived/${media}/`);
  }
  const statements = [
    db.prepare(`DELETE FROM advisor_reviews WHERE ref_id=? OR ref_id IN (SELECT id FROM advisor_messages WHERE contact_id=?) OR ref_id IN (SELECT id FROM advisor_media WHERE contact_id=?)`).bind(id, id, id),
    db.prepare('DELETE FROM advisor_report_edits WHERE contact_id=?').bind(id),
    db.prepare('DELETE FROM advisor_crew WHERE contact_id=?').bind(id),
    db.prepare('UPDATE advisor_reports SET media_id=NULL,updated_at=? WHERE media_id IN (SELECT id FROM advisor_media WHERE contact_id=?)').bind(at, id),
    db.prepare('DELETE FROM advisor_media WHERE contact_id=?').bind(id),
    db.prepare('DELETE FROM advisor_messages WHERE contact_id=?').bind(id),
    db.prepare('UPDATE advisor_reports SET contact_id=NULL,updated_at=? WHERE contact_id=?').bind(at, id),
    db.prepare('UPDATE advisor_boats SET owner_contact_id=NULL,updated_at=? WHERE owner_contact_id=?').bind(at, id),
    db.prepare("DELETE FROM advisor_contacts WHERE id=? AND NOT (status='stopped' AND phone_hash IS NOT NULL)").bind(id),
    // TA-I3: the AC-1 share offer names one of the contact's photos (intake/anglers.ts shareKey).
    db.prepare('DELETE FROM job_state WHERE key=?').bind(`advisor.share.${id}`),
    // TA-A1: the one-time home-port question after a daily answer (answers/reports.ts homePortOnceKey).
    db.prepare('DELETE FROM job_state WHERE key=?').bind(`advisor.once.homeport.${id}`),
  ];
  // TA-S1: social posts of the contact's photos that never went out (drafts, approved, rejected, failed) go with them,
  // with their reviews and cached caption lines; a posted one stays as the record of what was published (09).
  const postIds = mediaIds.length ? (await db.prepare(`SELECT p.id FROM advisor_posts p WHERE p.status NOT IN ('posted','partial','publishing')
      AND EXISTS (SELECT 1 FROM json_each(p.media_json) j WHERE j.value IN (SELECT id FROM advisor_media WHERE contact_id=?))`).bind(id).all<{id: string}>()).results.map(r => r.id) : [];
  if (postIds.length) {
    const marks = postIds.map(() => '?').join(',');
    statements.push(db.prepare(`DELETE FROM advisor_reviews WHERE kind='post' AND ref_id IN (${marks})`).bind(...postIds),
      db.prepare(`DELETE FROM advisor_posts WHERE id IN (${marks})`).bind(...postIds));
  }
  if (mediaIds.length) statements.push(db.prepare(`DELETE FROM job_state WHERE key IN (${mediaIds.map(() => '?').join(',')})`).bind(...mediaIds.map(m => `advisor.caption.${m}`)));
  for (const boat of boats) {
    statements.push(db.prepare(`INSERT INTO advisor_reviews(id,kind,ref_id,reason,status,opened_at) VALUES(?,'skipper',?,'owner_forgotten','open',?)
      ON CONFLICT(id) DO UPDATE SET status='open',opened_at=excluded.opened_at,decided_at=NULL,decided_by=NULL`).bind(await reviewId('skipper', boat, 'owner_forgotten'), boat, at));
  }
  // Hardening: a pending crew invitation and the record of declined ones (intake/skippers.ts crewInviteKey, crewDeclineKey).
  statements.push(db.prepare('DELETE FROM job_state WHERE key=?').bind(`advisor.crewinvite.${id}`),
    db.prepare("DELETE FROM job_state WHERE key LIKE 'advisor.crewdecline.%' AND substr(key, -length(?))=?").bind(`.${id}`, `.${id}`));
  // Slice 8: the person's trips and how'd-it-go answers (last, so the counts above keep their positions).
  statements.push(db.prepare('DELETE FROM advisor_trip_outcomes WHERE contact_id=?').bind(id));
  // The other job_state keys named by the contact's id, which the 30-day age rule would otherwise keep: a pending
  // skipper flow and what it has typed so far (intake/skippers.ts flowKey), its own pending web phone link
  // (tools/offer_text_link.ts linkKey) and an admin block's saved status (admin/skippers.ts BLOCK_PREFIX). An opt-out
  // that waits to be stored (channels/claim.ts stopWaitKey) finds the contact gone and starts again. Then any
  // web visitor's pending link to this contact's number: that row holds the number's hash and this contact's id.
  statements.push(db.prepare('DELETE FROM job_state WHERE key IN (?,?,?)').bind(`advisor.flow.${id}`, `advisor.link.${id}`, `advisor.block.${id}`),
    db.prepare('DELETE FROM job_state WHERE key>? AND key<?').bind(`advisor.stopwait.${id}.`, `advisor.stopwait.${id}/`),
    db.prepare(`DELETE FROM job_state WHERE key LIKE 'advisor.link.%'
      AND (CASE WHEN json_valid(value) THEN json_extract(value, '$.phone_contact_id') END)=?`).bind(id));
  // Last, and only when the delete above left the row: the opt-out record of a stopped number. Read in the batch, so a STOP
  // that landed after the caller read the contact still counts.
  statements.push(db.prepare(`UPDATE advisor_contacts SET id=?,web_session=NULL,ig_sid=NULL,channel='sms',role='angler',boat_id=NULL,display_name=NULL,
    language='en',home_port=NULL,targets_json=NULL,source=NULL,source_post_id=NULL,fishing_mode=NULL,terms_agreed_at=NULL,terms_message_id=NULL,terms_minor_at=NULL,messages_today=0,messages_day=NULL,last_error_notice_at=NULL,last_seen_at=?,created_at=?,updated_at=?
    WHERE id=?`).bind(randomId(), at, at, at, id));
  const changes = await eraseBatch(db, id, statements);
  const n = (i: number) => changes[i] ?? 0;
  return {reviews: n(0), reportEdits: n(1), crew: n(2), media: n(4), messages: n(5), reportsDetached: n(6), boatsOrphaned: n(7), contact: n(8) + n(changes.length - 1), posts: postIds.length ? n(12) : 0, r2Objects};
}

/** The contact's texts not handled yet. */
const WAITING = "m.contact_id=? AND m.direction='in' AND m.channel<>'instagram_comment' AND m.status IN ('queued','processing')";
const ERASE_TRIES = 5;

/**
 * Runs the erase as one batch and returns the changes of each statement. A STOP not handled yet would be deleted with the
 * messages, so parseCommand reads every waiting text first, and one that is STOP marks the contact stopped. A text can still
 * arrive between that read and the batch. SQL cannot judge it, so the batch then fails and undoes itself (`status` may
 * not be null), and the texts are read again: nothing is erased, and nobody is opted out, on a text the parser has not read.
 */
async function eraseBatch(db: D1Database, id: string, statements: D1PreparedStatement[]): Promise<number[]> {
  const waiting = async () => (await db.prepare(`SELECT m.id,m.body FROM advisor_messages m WHERE ${WAITING}`).bind(id).all<{id: string; body: string | null}>()).results;
  let texts = await waiting();
  for (let attempt = 1; ; attempt++) {
    const read = new Set(texts.map(m => m.id)), stops = texts.filter(m => parseCommand(m.body ?? '') === 'stop').map(m => m.id);
    try {
      const results = await db.batch([
        db.prepare(`UPDATE advisor_contacts SET status=NULL WHERE id=? AND EXISTS (SELECT 1 FROM advisor_messages m WHERE ${WAITING} AND m.id NOT IN (SELECT value FROM json_each(?)))`).bind(id, id, JSON.stringify([...read])),
        db.prepare(`UPDATE advisor_contacts SET status='stopped' WHERE id=? AND status='active' AND EXISTS (SELECT 1 FROM advisor_messages m WHERE ${WAITING} AND m.id IN (SELECT value FROM json_each(?)))`).bind(id, id, JSON.stringify(stops)),
        ...statements]);
      return results.slice(2).map(r => r.meta.changes ?? 0);
    } catch (error) {
      texts = await waiting();
      // Any other failure is the caller's: the queue delivers the message again.
      if (attempt >= ERASE_TRIES || texts.every(m => read.has(m.id))) throw error;
    }
  }
}

/**
 * The job_state upsert for a key forgetContact erases, written only while every
 * named contact still exists. A writer that read its contact before a "forget
 * me" committed cannot put the key (and the id or number hash in it) back
 * afterwards: the check and the write are one statement. meta.changes is 0 when
 * a contact is gone.
 */
export function contactStateWrite(db: D1Database, key: string, value: string, at: string, contactIds: string[]): D1PreparedStatement {
  const ids = contactIds.map(requireId);
  if (!ids.length) throw Error('contactStateWrite needs a contact id');
  const live = ids.map(() => 'EXISTS (SELECT 1 FROM advisor_contacts WHERE id=?)').join(' AND ');
  return db.prepare(`INSERT INTO job_state(key,value,updated_at) SELECT ?,?,? WHERE ${live}
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).bind(key, value, at, ...ids);
}

/**
 * "Send me my data": every row about the contact, or null if there is none.
 * The number itself is never included (phone_enc is omitted and not decrypted);
 * the contact shows only the first 8 hex characters of its phone_hash, and
 * whether it has a web session, not the session hash.
 */
export async function exportContact(db: D1Database, contactId: string) {
  const id = requireId(contactId);
  const contact = await db.prepare('SELECT * FROM advisor_contacts WHERE id=?').bind(id).first<AdvisorContactRow>();
  if (!contact) return null;
  const {phone_enc: _enc, phone_hash, web_session, ...rest} = contact;
  const all = async (sql: string) => (await db.prepare(sql).bind(id).all()).results;
  return {
    contact: {...rest, phone_hash_prefix: phone_hash ? phone_hash.slice(0, 8) : null, web_session: web_session != null},
    messages: await all('SELECT id,direction,channel,body,media_json,intent,status,in_reply_to,created_at,sent_at FROM advisor_messages WHERE contact_id=? ORDER BY created_at'),
    media: await all('SELECT id,message_id,boat_id,kind,mime,bytes,width,height,publish_state,credit,created_at FROM advisor_media WHERE contact_id=? ORDER BY created_at'),
    reports: await all('SELECT id,boat_id,region,port,report_date,trip_type,anglers,counts_json,source,status,notes,version,confirmed_at,published_at,created_at,updated_at FROM advisor_reports WHERE contact_id=? ORDER BY report_date'),
    report_edits: await all('SELECT id,report_id,message_id,patch_json,created_at FROM advisor_report_edits WHERE contact_id=? ORDER BY created_at'),
    crew: await all('SELECT boat_id,added_at,removed_at FROM advisor_crew WHERE contact_id=?'),
    // Hardening: a pending crew invitation (the boat and when; not who sent it).
    crew_invitation: (await db.prepare('SELECT value FROM job_state WHERE key=?').bind(`advisor.crewinvite.${id}`).all<{value: string}>()).results
      .map(r => { try { const v = JSON.parse(r.value); return {boat_id: String(v.boat_id), invited_at: String(v.invited_at), expires_at: new Date(Number(v.expires_at)).toISOString()}; } catch { return null; } })
      .filter(Boolean),
    boats: await all('SELECT id,slug,name,landing,port,region,instagram,booking_url,phone_public,status,verified_at,consent_photos_at,consent_revoked_at,auto_publish,created_at,updated_at FROM advisor_boats WHERE owner_contact_id=?'),
    // Slice 8: the person's trip days and how'd-it-go answers.
    trips: await all('SELECT port,trip_date,angler,result,created_at,answered_at FROM advisor_trip_outcomes WHERE contact_id=? ORDER BY trip_date'),
  };
}
