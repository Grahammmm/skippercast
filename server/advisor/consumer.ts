// Text Advisor queue consumer (docs/plans/text-advisor/01-architecture.md
// § request flow, steps 5-7, and § Idempotency and failure rules).
//
//   ADVISOR_QUEUE {message_id} -> load the stored inbound row -> mark processing
//   -> handler (the engine, engine.ts; warmUpHandler when none is passed) -> apply its
//   actions in order -> mark done -> ack.
//
// Every write is idempotent, so a re-delivered message repeats nothing it
// already did: outbound rows have deterministic ids (ids.ts outboundId), are
// written as 'sending' before the send and never sent again once 'sent'; a row
// left 'sending' may have been delivered, so a retry leaves it alone, and the
// cron marks it 'unknown' once its sender's time is up (BlueBubbles'
// updated-message webhook confirms it as sent when the relay reports delivery;
// the cron-side reconciliation by provider query in 01 is not built yet).
// Review items use reviewId's deterministic id with the same UPSERT as
// forgetContact. A handler that throws is retried with backoff; after
// max_retries (scripts/wrangler_config.mjs ADVISOR_QUEUES) Cloudflare moves the
// message to the dead-letter queue, whose consumer marks it failed and sends
// the contact an apology, one for all texts that came before it.
//
// AGE-6621: whoever writes a row 'sending' holds its claim (send_until) and may
// hand the text to the provider for SEND_MS, no longer: channels/claim.ts checks
// the time right before every provider call. Only that sender clears the claim.
// So a STOP confirmation, which waits for the claims of others, is the last text
// the person gets, even when a worker stalls.
//
// Outbound goes through deps.channelFor(env, contact) (channels/index.ts, wired
// in server/index.ts). A text longer than the channel allows is split
// (splitForChannel) and sent as one row per chunk, 300 ms apart. While the
// Mac relay is down (job_state advisor.relay, cron.ts) a BlueBubbles send is
// written as 'held' and not attempted; releaseHeld, run by the cron, sends the
// held rows once the relay is back and fails those older than 6 hours.
//
// TA-C4: before the handler, every placeholder media row of the message is
// downloaded through the receiving adapter's fetchMediaByRef, sniffed, stripped
// and stored (media.ts ingestInboundMedia). A failed download retries the
// message (at most MEDIA_RETRIES extra attempts); after that the handler runs
// with that media rejected and the inbound row's error 'fetch-failed'.
//
// TA-E1: the engine (engine.ts) is the handler; it owns STOP/blocked and the
// daily caps (its stage 0). The appliers for its new actions sit in the
// "TA-E1" block of applyActions: set_status (applyStop/applyStart), forget
// (the confirmation text, then forgetContact), export (exportContact to R2 and
// a signed 24 h link), send_file (an attachment on BlueBubbles, the link
// elsewhere), link_start/link_merge (the web phone link, 03 § web) and
// admin_review (the text admin fallback, 08); review_open also texts the admin
// contact about new skipper and media items (notifyAdmin).
//
// TA-I1: skipper registration, consent and crew (05). boat_create inserts the
// pending boat and makes the contact its skipper; flow_set writes or clears
// job_state advisor.flow.<contact_id>; consent records consent_photos_at with
// the message id, or consent_revoked_at; post_revoke rejects the boat's draft
// and approved posts (TA-S1);
// crew_add (hardening) finds or creates the contact, records a pending
// invitation and texts it through its own channel; crew_accept (its YES within
// 72 h) makes the link, crew_decline (NO) silences the boat for 30 days;
// crew_remove sets removed_at and clears the boat. Verifying
// or rejecting a new_skipper review by text now also texts the boat's owner.
//
// TA-I2: skipper reports (05). report_draft inserts the pending report (a
// same-day one becomes an edit), report_publish / report_withdraw / report_edit
// run intake/reports.ts (edits rows, version, clean_reports, the pages version
// and the port's daily answer), auto_publish toggles SC-5, media_queue puts a
// consented photo in the feed queue, boat_instagram stores the handle asked
// once, mark_once records a one-time line. Each re-checks that the contact
// posts for the boat.
//
// TA-M1: an image a vision provider cannot take as stored (over 4.5 MB, or
// HEIC) waits for the advisor-media job's public.jpg: the consumer dispatches
// the job and re-queues the message (retry, 30 s) on its first DERIVED_WAITS
// attempts; the vision chain then reads public.jpg. On the last attempt the
// handler runs anyway and a photo still too large gets the upload link. A
// media review approved by text, and a photo put in the feed queue, start the
// job too (thumb.jpg and public.jpg for the admin queue and the pages).
//
// TA-I3: angler photos (06 § Angler photos). share_state writes or clears the
// AC-1 offer (job_state advisor.share.<contact_id>); angler_share queues the
// angler's own photo for review and stores the credit they gave.
//
// TA-W2: the text admin's decision runs admin/decisions.ts decideReview, the
// same code the admin queue uses; teamSender is how either sends the texts a
// decision owes (created_by set for the admin queue's).
//
// TA-S6: Instagram (09 § Inbox). An Instagram contact's address is its IGSID and
// its channel the Instagram adapter (channels/index.ts channelFor); comment_reply
// answers a comment once, privately or publicly (channels/instagram.ts commentChannel).
//
// TA-S1: social drafts (09 § Drafts). media_queue also makes the photo's post
// draft and its `post` review (social/drafts.ts ensureMediaDraft: consent
// re-checked, one model call for the caption line through deps.engine.fetcher);
// post_draft drafts a photo already queued (propose_post); post_revoke rejects
// the boat's draft and approved posts.
import {body, json} from '../http.ts';
import {advisorSettings} from './settings.ts';
import {reviewId, applyStop, applyStart, eraseMinor, forgetContact, exportContact, deriveKeys, encryptPhone, contactStateWrite} from './contacts.ts';
// TA-E1: the engine's export link, the web phone link's code channel and the admin notifications.
import {exportKey, exportLink, mintExportToken} from './exports.ts';
import {channelFor as defaultChannelFor} from './channels/index.ts';
import {textingHeld, webInviteOn} from './channels/web.ts';
import {linkKey} from './tools/offer_text_link.ts';
import {noAnswer, t} from './strings.ts';
import {parseCommand, parseSourceMarker} from './intents.ts';
import {alarmFor, alarmUnread, awaitsTerms} from './engine.ts';
import {besidesEmergency} from './safety.ts';
import {cleanDisplayName} from './display-name.ts';
import {localClock} from './cron.ts';
import {outboundId, randomId} from './ids.ts';
import {advisorLog, redact} from './log.ts';
import {recordAdvisorTurn} from './analytics.ts';
import {relayState} from './relay.ts';
import {splitForChannel, ChannelNotImplemented, CHUNK_GAP_MS} from './channels/index.ts';
import {HANDOFF_MS, MARK_HANDOFF} from './channels/claim.ts';
import type {AdapterName, InboundMessage} from './channels/index.ts';
// TA-S6: an Instagram comment's private or public reply.
import {commentChannel} from './channels/instagram.ts';
// TA-C4: media intake before the handler.
import {ingestInboundMedia} from './media.ts';
// TA-M1: waiting for the media job's derived image.
import {awaitingDerived, requestMediaJob} from './media.ts';
import {fetchMediaByRef as adapterFetchMediaByRef} from './channels/index.ts';
// TA-I1: the skipper flow's state key and the crew invite.
import {flowKey, isVerified, crewDeclined, readCrewInvite, crewInviteKey, crewDeclineKey, ownedBoat, revokeConsent, revokePhotos, CREW_INVITE_TTL_MS} from './intake/skippers.ts';
import type {CrewInvite} from './intake/skippers.ts';
import {MAX_CREW} from './tools/add_crew.ts';
// Hardening: the guard on texts we start to numbers that did not text us first.
import {checkOutbound, hasTexted} from './outbound-guard.ts';
// TA-I2: reports, the media queue and the one-time lines.
import {insertDraft, publishReport, withdrawReport, applyEdit, postsFor, ONCE_PREFIX} from './intake/reports.ts';
// TA-I3: the AC-1 offer state and the angler's shared photo.
import {shareKey, CREDIT_MAX} from './intake/anglers.ts';
// TA-W2: admin decisions, shared by the text admin and the admin queue.
import {decideReview} from './admin/decisions.ts';
import type {TeamSend} from './admin/decisions.ts';
// TA-S1: social drafts.
import {ensureMediaDraft, revokeBoatPosts} from './social/drafts.ts';
import {recordTrip} from './outcomes.ts';
import {MODE_IDS} from './answers/audience.ts';
import type {Env} from '../env.ts';
import type {Action, AdvisorContactRow, AdvisorMessage, AdvisorMessageRow, ConsumerDeps, ContactFields, EngineResult, Handler, OutboundChannel, OutboundMessage, ReviewKind, SendResult} from './types.ts';

// Must match scripts/wrangler_config.mjs ADVISOR_QUEUES (tests/test_advisor_consumer.mjs checks).
export const ADVISOR_QUEUE_NAME = 'skippercast-advisor';
export const ADVISOR_DLQ_NAME = 'skippercast-advisor-dlq';

export const TURN_TIMEOUT_MS = 45000;          // 01 § request flow: hard stop per message
export const TIMEOUT_RETRY_SECONDS = 20;
export const MAX_BODY = 4000;                  // 02 § advisor_messages.body
// TA-A6: the consumer's own texts come from catalog/advisor/strings.json in the contact's language; these are the English ones.
export const WARM_UP_TEXT = t('en', 'warming_up');
export const STILL_WORKING_TEXT = t('en', 'still_working');
export const APOLOGY_TEXT = t('en', 'apology');
export const HOLD_MAX_MS = 6 * 3600000;        // 01: held outbound older than this becomes failed
export const TERMS_WAIT_MS = 24 * 3600000;    // AGE-6621: a question older than this is not answered after a late YES
export const RELEASE_BATCH = 50;               // held rows sent per cron tick
// AGE-6621: how long a sender may take to hand one text to the provider. One provider call ends within 15 s (TIMEOUT_MS in
// channels/twilio.ts and bluebubbles.ts); the relay may need three for one text.
export const SEND_MS = 45000;
export const SEND_SKEW_MS = 5000;              // another worker's clock may be this far off
export const STOP_POLL_MS = 500;
const DANGER_TRIES = 3;                       // a refused 911 text, tried again before the answer
const DANGER_RETRY_MS = 2000;
const NOT_OUT = '911-not-out';
export const MEDIA_RETRIES = 2;                // TA-C4: extra attempts after a failed media download
// TA-M1: attempts that may wait for public.jpg. The queue's max_retries is 3 (scripts/wrangler_config.mjs
// ADVISOR_QUEUES), so the fourth delivery is the last: it always runs the handler.
export const DERIVED_WAITS = 3;
export const DERIVED_RETRY_SECONDS = 30;

const ID = /^[\w-]{1,64}$/;
const CODE = /^[a-z][\w.:-]{0,47}$/i;
const REVIEW_KINDS: readonly ReviewKind[] = ['media', 'report', 'post', 'skipper', 'conversation', 'rule'];
const ROLES = ['angler', 'skipper', 'crew', 'admin-test'];
// Contact columns an action may set; every other column belongs to contacts.ts or the admin.
const CONTACT_FIELDS: readonly (keyof ContactFields)[] = ['role', 'boat_id', 'display_name', 'language', 'home_port', 'targets_json', 'source', 'fishing_mode'];

/**
 * The stub handler until the engine lands (TA-E1): one warm-up text, and
 * nothing for a stopped or blocked contact (STOP means no outbound of any kind,
 * 02 § Retention and deletion; the engine's stage 0/1 owns that from TA-E1 on).
 */
export const warmUpHandler: Handler = async ({contact}) => contact?.status === 'active'
  ? {actions: [{type: 'send_text', text: t(contact.language, 'warming_up')}], intent: 'stub'}
  : {actions: [], intent: 'stub'};

/** A short reason for the error column and logs: redacted, at most 200 characters, never a payload. */
export const reason = (error: unknown): string => String(redact(String((error as Error)?.message ?? error))).slice(0, 200);

export interface AdvisorConsumeResult {messages: number; done: number; held: number; dropped: number; retried: number; invalid: number; failed: number; sends: number}

type QueueMessage = Message<AdvisorMessage>;
const clock = (deps: ConsumerDeps): number => (deps.now ?? Date.now)();
const isoAt = (ms: number): string => new Date(ms).toISOString();
const iso = (deps: ConsumerDeps): string => isoAt(clock(deps));

async function inbound(db: D1Database, id: string): Promise<AdvisorMessageRow | null> {
  return db.prepare("SELECT * FROM advisor_messages WHERE id=? AND direction='in'").bind(id).first<AdvisorMessageRow>();
}
async function setStatus(db: D1Database, id: string, status: string, from: string[], error: string | null = null): Promise<boolean> {
  const r = await db.prepare(`UPDATE advisor_messages SET status=?,error=? WHERE id=? AND status IN (${from.map(() => '?').join(',')})`).bind(status, error, id, ...from).run();
  return (r.meta.changes ?? 0) > 0;
}

/** Where a channel sends: the encrypted number (decrypted only inside the adapter), the web session hash, or (TA-S6) the IGSID. */
const address = (contact: AdvisorContactRow): string | null => contact.phone_enc ?? contact.web_session ?? contact.ig_sid ?? null;
/** The adapter for this contact: a fixed test channel, else channelFor, else none. */
const channelOf = (env: Env, deps: ConsumerDeps, contact: AdvisorContactRow): OutboundChannel | null => deps.channel ?? deps.channelFor?.(env, contact) ?? null;
const hint = (channel: string): OutboundMessage['channelHint'] => channel === 'imessage' || channel === 'sms' ? channel : undefined;
const sleep = (deps: ConsumerDeps, ms: number): Promise<void> => (deps.sleep ?? (n => new Promise<void>(resolve => setTimeout(resolve, n))))(ms);

/**
 * Fishing friend slice P2: while the private preview invite (ADVISOR_WEB_INVITE) is set, the web chat's
 * per-request collector is the only way out. Every other adapter (texts, iMessage, DMs, the owner's
 * notification texts, phone-link codes, held rows) is refused here, whatever channel secrets exist,
 * unless ADVISOR_TEXTING_OPEN lets texting run beside the private chat (AGE-6621). Phone-link codes and Instagram stay off.
 */
const previewBlocks = (env: Env, adapter: OutboundChannel | null): boolean => adapter?.name !== 'web' && (textingHeld(env) || (webInviteOn(env) && adapter?.name === 'instagram'));

/** True while the relay watchdog says the Mac is down and this adapter is BlueBubbles (01 § idempotency). */
async function relayHold(env: Env, adapter: OutboundChannel | null): Promise<boolean> {
  return adapter?.name === 'bluebubbles' && (await relayState(env))?.state === 'down';
}

// AGE-6621: an apology covers every text the person sent before it. Each message has an apology row of its own, so a held one asks here,
// in the statement that claims it, for the others: two workers, or a worker and the cron, cannot both find none. One that was refused or
// may be lost covers nothing.
const OTHER_APOLOGY = "SELECT 1 FROM advisor_messages o WHERE o.contact_id=advisor_messages.contact_id AND o.intent='apology'";
const COVERED = `EXISTS (${OTHER_APOLOGY} AND o.status='sent' AND o.sent_at>=(SELECT i.created_at FROM advisor_messages i WHERE i.id=advisor_messages.in_reply_to))`;

/** `w`, a person's welcome, is not out yet: held, or being sent by somebody whose time (the parameter) is not over. */
const WELCOME_DUE = "SELECT 1 FROM advisor_messages w WHERE w.contact_id=advisor_messages.contact_id AND w.intent='welcome' AND (w.status='held' OR (w.status='sending' AND w.send_until>=?))";

/**
 * Claim an existing row for another try, until `until`, with this try's text and media if it has other ones. False when its status moved on or an earlier sender may still be sending it.
 * A held apology also waits while another one is on its way to the same person, and is `dropped` once one covers it. Any other held
 * text waits for a welcome that comes before it (releaseHeld's order): two workers claim two rows, so the claim itself has to ask.
 * The welcome keeps the place it was first stored in, before every answer that followed it, so refused or held again it still counts.
 */
async function claimRow(db: D1Database, deps: ConsumerDeps, id: string, from: 'failed' | 'held', until: number, content: (string | null)[] = []): Promise<boolean> {
  const over = isoAt(clock(deps) - SEND_SKEW_MS), alone = from === 'held';
  const r = await db.prepare(`UPDATE advisor_messages SET status='sending',error=NULL,send_until=?${content.length ? ',body=?,media_json=?' : ''} WHERE id=? AND status=? AND (send_until IS NULL OR send_until<?)
    ${alone ? `AND CASE WHEN intent IS 'apology' THEN NOT (${COVERED} OR EXISTS (${OTHER_APOLOGY} AND o.status='sending' AND o.send_until>=?))
      ELSE NOT EXISTS (${WELCOME_DUE} AND (w.created_at<advisor_messages.created_at OR (w.created_at=advisor_messages.created_at AND w.rowid<advisor_messages.rowid))) END` : ''}`)
    .bind(isoAt(until), ...content, id, from, over, ...(alone ? [over, over] : [])).run();
  if (r.meta.changes) return true;
  if (alone) await db.prepare(`UPDATE advisor_messages SET status='dropped',error='covered' WHERE id=? AND status='held' AND intent='apology' AND ${COVERED}`).bind(id).run();
  return false;
}

/**
 * Wait until nobody else can still text this contact (AGE-6621), so the STOP confirmation is the last one they get. Every
 * send claims its row before deliver() reads the status. So once 'stopped' is saved, another text either reads it and is
 * refused, or its claim is found here and ends when its sender is done or out of time. The loop outlasts any claim made
 * before the stop.
 */
async function othersSent(db: D1Database, deps: ConsumerDeps, contactId: string): Promise<void> {
  for (let waited = 0; waited < SEND_MS + SEND_SKEW_MS; waited += STOP_POLL_MS) {
    if (!await db.prepare('SELECT 1 AS x FROM advisor_messages WHERE contact_id=? AND send_until>? LIMIT 1').bind(contactId, isoAt(clock(deps) - SEND_SKEW_MS)).first()) return;
    await sleep(deps, STOP_POLL_MS);
  }
}

const isStop = (row: AdvisorMessageRow): boolean => row.intent === 'stop' || (row.channel !== 'instagram_comment' && parseCommand(row.body ?? '') === 'stop');

/**
 * The photo work of a REVOKE that gets no turn (AGE-6621): replies, the advisor or its channel are switched off, or every try
 * failed. The opt-out and the withdrawn consent were saved with the text (inbound.ts); this rejects the boat's drafts.
 */
async function finishRevoke(env: Env, deps: ConsumerDeps, row: AdvisorMessageRow): Promise<void> {
  const work = isStop(row) ? revokePhotos(row.body ?? '') : [];
  const contact = work.length ? await env.DB!.prepare('SELECT * FROM advisor_contacts WHERE id=?').bind(row.contact_id).first<AdvisorContactRow>() : null;
  if (contact) await applyActions(env, deps, contact, row, work);
}

/**
 * Send a claimed row through the adapter, if the contact still is as this turn read it, and normalise the outcome. A throw is
 * 'unknown' (the provider may have accepted it), except a stub adapter's. `code`: the web phone-link code, the one text a number
 * may get before it has ever texted us.
 */
async function deliver(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, adapter: OutboundChannel | null, message: Omit<OutboundMessage, 'to'>, until: number, code = false): Promise<SendResult> {
  const to = address(contact);
  if (contact.status === 'blocked') return {providerId: null, status: 'failed', error: 'blocked'};
  if (previewBlocks(env, adapter)) return {providerId: null, status: 'failed', error: 'private-preview'};
  if (!to) return {providerId: null, status: 'failed', error: 'no-address'};
  if (!adapter) return {providerId: null, status: 'failed', error: 'no-channel'};
  // Every text passes here, so an invitation held or failed while ADVISOR_COLD_INVITES was on is not sent once it is off, nor
  // one to a contact that "forget me" erased and the invitation stored again (AGE-6621).
  if (!code && contact.phone_enc && adapter.name !== 'web' && !advisorSettings(env).coldInvites) {
    const texted = await hasTexted(env.DB!, contact.id).catch(() => null);
    if (!texted) return {providerId: null, status: 'failed', error: texted === null ? 'status-unread' : 'cold'};
  }
  // STOP, a block or "forget me" may have landed since this turn read the contact: a model turn takes seconds and turns
  // overlap (AGE-6621). A STOP is in the status as soon as it is stored (inbound.ts), and claim.ts asks `left` again right
  // before every provider call: it marks the text as being handed over, only while the status still is the one in hand, and
  // no STOP is stored while that mark is live. A status that cannot be read, a mark that took too long, or an opt-out that
  // waits to be stored sends nothing yet: the next try finds out.
  // The turn that confirms the stop has 'stopped' in hand, so its one text still goes out.
  let current: string = contact.status;
  const look = async (): Promise<number> => {
    try { current = (await env.DB!.prepare('SELECT status FROM advisor_contacts WHERE id=?').bind(contact.id).first<{status: string}>())?.status ?? 'no-contact'; }
    catch { current = 'status-unread'; }
    return current === contact.status ? until - clock(deps) : 0;
  };
  const left = async (): Promise<number> => {
    const asked = clock(deps);
    try {
      const mark = await env.DB!.prepare(MARK_HANDOFF).bind(message.id, isoAt(until), contact.id, contact.status).run();
      if (!mark.meta.changes) { if (await look() > 0) current = 'status-unread'; return 0; }   // `current` says why
    } catch { current = 'status-unread'; return 0; }
    if (clock(deps) - asked >= HANDOFF_MS) { current = 'status-unread'; return 0; }
    return until - clock(deps);
  };
  if (await look() <= 0) return {providerId: null, status: 'failed', error: current === contact.status ? 'send-expired' : current};
  const outbound: OutboundMessage = {...message, to, ...(hint(contact.channel) ? {channelHint: hint(contact.channel)} : {})};
  const result: SendResult = await adapter.send(outbound, env, left).catch((error: unknown) => error instanceof ChannelNotImplemented
    ? {providerId: null, status: 'failed' as const, error: reason(error)}
    : {providerId: null, status: 'unknown' as const, error: reason(error)});
  return result.error === 'send-expired' && current !== contact.status ? {...result, error: current} : result;
}

/** The outcome on the row, and the claim released, unless a later sender has claimed the row since. */
async function recordResult(db: D1Database, deps: ConsumerDeps, id: string, result: SendResult, until: number): Promise<boolean> {
  const status = ['sent', 'failed', 'unknown'].includes(result.status) ? result.status : 'unknown';
  await db.prepare('UPDATE advisor_messages SET status=?,provider_id=?,sent_at=?,error=?,send_until=NULL WHERE id=? AND send_until=?')
    .bind(status, result.providerId ?? null, status === 'sent' ? iso(deps) : null, result.error ? String(redact(result.error)).slice(0, 200) : null, id, isoAt(until)).run();
  if (status !== 'sent') advisorLog('warn', 'advisor_send_not_sent', {status, error: result.error ? String(result.error).slice(0, 200) : null});
  return status === 'sent';
}

/**
 * Send one outbound message at most once. `key` is the action index (or a
 * fixed word for the consumer's own texts). Returns true when this call sent it.
 *   none -> 'sending' -> send -> 'sent' | 'failed' | 'unknown'
 *   none -> 'held' while the relay is down, or while the 911 text of the same message is not out (AGE-6621), whatever the caller
 *           knew: sent later by releaseHeld, after that text; never for a send the private preview refuses
 *   'sent' / 'unknown' / 'held' -> skipped; 'sending' (another delivery is sending it, or died doing so) -> skipped;
 *   'failed' -> sent again, or 'held' like a new one, with this try's text.
 * media_json on an outbound row holds the R2 keys it attaches, so a held row can be sent later.
 * `shared`: an apology that others may cover (claimRow). It is written 'held' and claimed from there, so when it has to wait for
 * another one, or this worker dies, releaseHeld decides. So is every text after the welcome of its turn (`deps.greeted`); it waits
 * here for a welcome that somebody is sending. `link`: what a file is sent as when it has to wait, a held row keeps no bytes.
 * `inId` is the contact's own id for a text a person gets once ever (the first welcome); `replyTo` then names the message. Held with
 * an earlier message, it goes out now if the relay is back and no 911 text waits: an answer comes after it.
 * `insteadUntil`: this text names 911 itself and has reserved the message's 911 text until then (reserveDanger), its own time limit too.
 * A turn that finds another one sending the text waits for it, so an answer does not go out before the welcome (AGE-6621). Not
 * with `insteadUntil`: it would wait for the claim it holds itself.
 */
async function sendOnce(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, inId: string, key: number | string,
  content: {text?: string; mediaKeys?: string[]; files?: OutboundMessage['files']; createdBy?: string | null; insteadUntil?: number; shared?: boolean; link?: string; replyTo?: string}, adapterOverride?: OutboundChannel | null): Promise<boolean> {
  const db = env.DB!, id = await outboundId(inId, key), replyTo = content.replyTo ?? inId;
  const another = async (): Promise<false> => { if (!content.insteadUntil) await othersSent(db, deps, contact.id); return false; };
  // Only the turn that confirms a STOP sends with 'stopped' in hand: its text goes last.
  if (contact.status === 'stopped') await othersSent(db, deps, contact.id);
  const at = iso(deps);
  let until = content.insteadUntil || clock(deps) + SEND_MS;
  const body = content.text == null ? null : content.text.slice(0, MAX_BODY), media = content.mediaKeys?.length ? JSON.stringify(content.mediaKeys) : null;
  const adapter = adapterOverride !== undefined ? adapterOverride : channelOf(env, deps, contact);
  const existing = await db.prepare('SELECT status,in_reply_to FROM advisor_messages WHERE id=?').bind(id).first<{status: string; in_reply_to: string | null}>();
  const welcome = key === 'welcome' && inId === contact.id, owed = existing?.status === 'held' && inId === contact.id;
  if (existing && existing.status !== 'failed' && !owed) return another();
  // Slice P2: a send the private preview refuses is never held (releaseHeld would send it later); deliver() records it refused.
  const held = previewBlocks(env, adapter) ? null : await relayHold(env, adapter) ? 'relay-down'
    : !content.insteadUntil && !String(key).startsWith('danger') && (await dangerWaits(db, replyTo) || (owed && await dangerWaits(db, existing.in_reply_to ?? replyTo))) ? '911-first' : null;
  const waits = held ?? (content.shared ? 'apology-first' : deps.greeted ? 'welcome-first' : null), stored = waits ? content.link ?? body : body;
  if (owed) {
    if (held || !await claimRow(db, deps, id, 'held', until, [body, media])) return another();
  } else if (existing) {
    // Refused before: a second delivery may send it again while the cron is still sending the 911 text. Held, it belongs to this
    // message: a welcome refused with an earlier one waits for the 911 text of this one. It keeps its place before the answers that
    // were held since (claimRow); any other text is as old as this try (HOLD_MAX_MS).
    if (waits) await db.prepare("UPDATE advisor_messages SET status='held',error=?,body=?,media_json=?,in_reply_to=?,created_at=CASE WHEN intent IS 'welcome' THEN created_at ELSE ? END WHERE id=? AND status='failed'").bind(waits, stored, media, replyTo, at, id).run();
    else if (!await claimRow(db, deps, id, 'failed', until, [body, media])) return another();
  } else {
    // TA-W2: created_by is the admin's users.id for a text sent from the admin queue (02 § advisor_messages).
    // Only while the contact exists: a "forget me" may have erased it since this turn read it (AGE-6621).
    const r = await db.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,body,media_json,intent,status,error,in_reply_to,created_by,created_at,send_until)
      SELECT ?,?,'out',?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM advisor_contacts WHERE id=?) ON CONFLICT(id) DO NOTHING`)
      .bind(id, contact.id, contact.channel, stored, media, key === 'error' ? 'apology' : welcome ? 'welcome' : null, waits ? 'held' : 'sending', waits, replyTo, content.createdBy ?? null, at, waits ? null : isoAt(until), contact.id).run();
    if (!r.meta.changes) return another();   // a concurrent delivery got there first, or the contact is gone
  }
  let mine = !held && (!waits || owed || await claimRow(db, deps, id, 'held', until, [body, media]));
  if (!mine && !held && !content.shared) {   // the welcome is on its way, or the cron took this one
    await othersSent(db, deps, contact.id);
    until = clock(deps) + SEND_MS;
    mine = await claimRow(db, deps, id, 'held', until, [body, media]);
  }
  if (!mine) { advisorLog('warn', 'advisor_send_held', {reason: waits}); return false; }
  const result = await deliver(env, deps, contact, adapter, {id, ...(content.text != null ? {text: content.text} : {}), ...(content.mediaKeys ? {mediaKeys: content.mediaKeys} : {}),
    ...(content.files?.length ? {files: content.files} : {})}, until);
  const sent = await recordResult(db, deps, id, result, until);
  if (result.error === 'status-unread') throw Error('status-unread');   // nothing went out: the retried turn sends the 'failed' row
  return sent;
}

/**
 * A send_text action: split for the contact's channel and sent one row per
 * chunk, in order, 300 ms apart. Chunk 0 keeps the action's key, so an
 * unsplit text has the same outbound id as before; chunk n is "<key>.<n>".
 */
async function sendText(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, inId: string, key: number | string, text: string, adapterOverride?: OutboundChannel | null, createdBy: string | null = null, replyTo?: string): Promise<number> {
  const adapter = adapterOverride !== undefined ? adapterOverride : channelOf(env, deps, contact);
  const chunks = adapter?.name ? splitForChannel(text, {name: adapter.name as AdapterName}, contact.channel) : [text];
  let sends = 0;
  for (const [n, chunk] of chunks.entries()) {
    if (n > 0) await sleep(deps, CHUNK_GAP_MS);
    sends += Number(await sendOnce(env, deps, contact, inId, n === 0 ? key : `${key}.${n}`, {text: chunk, ...(createdBy ? {createdBy} : {}), ...(replyTo ? {replyTo} : {})}, adapterOverride));
  }
  return sends;
}

function contactPatch(fields: ContactFields): [string, string | null][] {
  const out: [string, string | null][] = [];
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (!(CONTACT_FIELDS as readonly string[]).includes(key)) { advisorLog('warn', 'advisor_contact_field_rejected', {field: String(key).slice(0, 40)}); continue; }
    if (value !== null && typeof value !== 'string') continue;
    let v = value === null ? null : value.trim();
    if (key === 'role' && (v === null || !ROLES.includes(v))) continue;
    if (key === 'language' && v !== 'en' && v !== 'es') continue;
    if (key === 'fishing_mode' && v !== null && !MODE_IDS.includes(v)) continue;
    if (key === 'display_name' && v !== null) v = cleanDisplayName(v);
    if (v !== null && v.length > 2000) continue;
    out.push([key, v]);
  }
  return out;
}

/** What a retry may leave out: saved the first time, or the AI answered differently. */
const UNNUMBERED: ReadonlySet<string> = new Set(['contact_update', 'share_state', 'flow_set', 'review_open']);

const ownKey = (action: Action): string | undefined => action?.type === 'send_text' || action?.type === 'send_file' ? action.key : undefined;
/**
 * A text's number is part of its id, which stops a retry from sending it twice. So nothing a retry may leave out takes a
 * number (AGE-6621): not a text with its own key (the welcome), nor the UNNUMBERED ones, except a review that sends a receipt.
 */
function numbersOf(actions: Action[]): number[] {
  let next = 0;
  return actions.map(action => ownKey(action) || (UNNUMBERED.has(action?.type) && !(action.type === 'review_open' && action.acknowledge)) ? next : next++);
}

/** The 911 text's keys: the next one only when nobody knows whether the last one arrived. */
const DANGER_KEYS = ['danger', 'danger-again', 'danger-last'] as const;
const dangerIds = (inId: string): Promise<string[]> => Promise.all(DANGER_KEYS.map(key => outboundId(inId, key)));

/** Out, or not needed any more: `dropped` when the apology, which names 911 too, went in its place. */
const settled = (status: string | undefined): boolean => status === 'sent' || status === 'dropped';

/** This message has a 911 text that is not out: none is settled, and fewer than three may have arrived. */
async function dangerWaits(db: D1Database, inId: string): Promise<boolean> {
  const {results} = await db.prepare('SELECT status FROM advisor_messages WHERE id IN (?,?,?)').bind(...await dangerIds(inId)).all<{status: string}>();
  return results.length > 0 && !results.some(row => settled(row.status)) && results.filter(row => row.status === 'unknown').length < DANGER_KEYS.length;
}

/** A 911 text that was refused: `held`, so that the next cron tick tries it again. */
async function holdRefused(db: D1Database, inId: string): Promise<void> {
  await db.prepare("UPDATE advisor_messages SET status='held' WHERE id IN (?,?,?) AND status='failed'").bind(...await dangerIds(inId)).run();
}

/**
 * Before another text goes ahead of a refused 911 text: take that text's claim, so that no cron tick or other delivery sends it
 * until then. Returns that time, or 0 when somebody is sending it right now. Its status stays, so if this worker dies the claim
 * runs out and the 911 text is where it was.
 */
async function reserveDanger(db: D1Database, deps: ConsumerDeps, inId: string): Promise<number> {
  const until = clock(deps) + SEND_MS;
  const r = await db.prepare("UPDATE advisor_messages SET send_until=? WHERE id IN (?,?,?) AND status IN ('failed','held') AND (send_until IS NULL OR send_until<?)")
    .bind(isoAt(until), ...await dangerIds(inId), isoAt(clock(deps) - SEND_SKEW_MS)).run();
  return r.meta.changes ? until : 0;
}

/**
 * `out`: the apology is out in its place, so the 911 text never comes after it. If not, or if nobody knows, the 911 text is free
 * again: twice is better than never.
 */
async function endReserve(db: D1Database, inId: string, until: number, out: boolean): Promise<void> {
  await db.prepare(`UPDATE advisor_messages SET send_until=NULL${out ? ",status='dropped'" : ''} WHERE id IN (?,?,?) AND send_until=?`).bind(...await dangerIds(inId), isoAt(until)).run();
}

/**
 * AGE-6621: the 911 text is out before any answer. It is always a text of its own, never part of an answer, so its row
 * decides who sends it, also when two deliveries of one message run at the same time:
 *   sent, or the apology went instead     -> done.
 *   held while the relay is down          -> `held`: everything else is held too (sendOnce), and releaseHeld sends this first.
 *   being sent by another delivery        -> wait for the outcome, 50 s at most.
 *   refused                               -> again, DANGER_TRIES times. On the relay it is then held, for the cron: another
 *                                            delivery may have ended the turn while it was held, and then no try follows.
 *   may have arrived (a 5xx, or its sender ran out of time) -> once more under the next key: twice is better than never.
 * Throws when it is not out after that: the queue tries the message again, and after its last try the apology names 911.
 */
async function sayDanger(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, inId: string, help: string): Promise<{sends: number; held: boolean}> {
  const db = env.DB!;
  let sends = 0, refused = 0, waited = 0;
  for (const key of DANGER_KEYS) {
    const id = await outboundId(inId, key);
    for (;;) {
      sends += await sendText(env, deps, contact, inId, key, help);   // nothing, unless it is new or was refused
      const status = (await db.prepare('SELECT status FROM advisor_messages WHERE id=?').bind(id).first<{status: string}>())?.status;
      if (settled(status)) return {sends, held: false};
      if (status === 'unknown') break;
      if (status === 'held') {
        if (await relayHold(env, channelOf(env, deps, contact))) return {sends, held: true};
        // The relay is back: send it now.
        await db.prepare("UPDATE advisor_messages SET status='failed' WHERE id=? AND status='held'").bind(id).run();
      } else if (status === 'sending') {
        const dead = await db.prepare("UPDATE advisor_messages SET status='unknown',error='interrupted',sent_at=NULL,send_until=NULL WHERE id=? AND status='sending' AND send_until<?").bind(id, isoAt(clock(deps) - SEND_SKEW_MS)).run();
        if (dead.meta.changes) break;
        if (waited > SEND_MS + SEND_SKEW_MS) throw Error(NOT_OUT);   // yet another delivery is sending it
        waited += STOP_POLL_MS;
        await sleep(deps, STOP_POLL_MS);
      } else {
        if (!status || ++refused >= DANGER_TRIES) {   // no row: the contact is gone
          if (channelOf(env, deps, contact)?.name === 'bluebubbles') await holdRefused(db, inId);
          throw Error(NOT_OUT);
        }
        await sleep(deps, DANGER_RETRY_MS);
      }
    }
  }
  throw Error(NOT_OUT);
}

/** Apply the engine's actions in order. Returns the number of texts actually sent by this call. */
async function applyActions(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, message: AdvisorMessageRow, actions: Action[]): Promise<number> {
  const db = env.DB!;
  let sends = 0;
  const numbers = numbersOf(actions);
  for (const [n, action] of actions.entries()) {
    const own = ownKey(action), index = numbers[n]!;
    switch (action?.type) {
      case 'send_text':
        if (typeof action.text === 'string' && action.text.trim()) sends += await sendText(env, deps, contact, action.perContact ? contact.id : message.id, own ?? index, action.text, undefined, null, message.id);
        if (own === 'welcome' && action.perContact) deps = {...deps, greeted: true};
        break;
      case 'send_media':
        if (typeof action.r2Key === 'string' && action.r2Key) sends += Number(await sendOnce(env, deps, contact, message.id, index, {text: action.caption, mediaKeys: [action.r2Key]}));
        break;
      case 'contact_update': {
        const patch = contactPatch(action.fields);
        if (!patch.length) break;
        await db.prepare(`UPDATE advisor_contacts SET ${patch.map(([k]) => `${k}=?`).join(',')},updated_at=? WHERE id=?`)
          .bind(...patch.map(([, v]) => v), iso(deps), contact.id).run();
        break;
      }
      case 'review_open':
        if (!REVIEW_KINDS.includes(action.kind) || !ID.test(String(action.refId)) || !CODE.test(String(action.reason))) { advisorLog('warn', 'advisor_review_rejected', {kind: String(action.kind).slice(0, 20)}); break; }
      {
        const id = await reviewId(action.kind, action.refId, action.reason);
        const wasOpen = await db.prepare("SELECT 1 AS x FROM advisor_reviews WHERE id=? AND status='open'").bind(id).first();
        const saved = await db.prepare(`INSERT INTO advisor_reviews(id,kind,ref_id,reason,status,opened_at) VALUES(?,?,?,?,'open',?)
          ON CONFLICT(id) DO UPDATE SET status='open',opened_at=excluded.opened_at,decided_at=NULL,decided_by=NULL`)
          .bind(id, action.kind, action.refId, action.reason, iso(deps)).run();
        if (action.acknowledge && action.kind === 'conversation' && action.refId === message.id && saved.meta.changes === 1) {
          sends += await sendText(env, deps, contact, message.id, index, t(action.acknowledge, 'escalated'));
        }
        // TA-E1: the owner hears about a new skipper or media item by text (08 § text-based admin).
        if (!wasOpen) sends += Number(await notifyAdmin(env, {id, kind: action.kind, reason: action.reason}, deps, message.id));
        break;
      }
      case 'log':
        advisorLog('info', CODE.test(String(action.event)) ? action.event : 'advisor_action_log', action.fields ?? {});
        break;
      // ---- TA-E1: the engine's actions ----
      case 'set_status': {
        const changed = action.status === 'stopped' ? await applyStop(db, contact.id, new Date(clock(deps)), message.id) : action.status === 'active' ? await applyStart(db, contact.id, message.id, new Date(clock(deps))) : false;
        if (changed) contact.status = action.status;
        else if (action.status === 'active') return sends;   // a STOP sent after this START holds: no welcome either
        break;
      }
      case 'agree':
        sends += await applyAgree(env, deps, contact, message, action.language, action.more);
        break;
      case 'forget': {
        // The confirmation goes out first: the send needs the number, which the delete removes (02 § forget me).
        // None to a stopped contact: STOP means no outbound of any kind, and Twilio would refuse it (21610).
        if (contact.status === 'active') sends += await sendText(env, deps, contact, message.id, index, t(action.language, 'forget_done'));
        const removed = await forgetContact(db, env.ADVISOR_MEDIA, contact.id, new Date(clock(deps)));
        advisorLog('info', 'advisor_forget', {...removed});
        break;
      }
      case 'export':
        sends += await applyExport(env, deps, contact, message.id, index, action.language);
        break;
      case 'send_file':
        sends += await applySendFile(env, deps, contact, action.perContact ? contact.id : message.id, own ?? index, action, message.id);
        break;
      case 'link_start':
        sends += await applyLinkStart(env, deps, contact, message.id, index, action);
        break;
      case 'link_merge':
        await applyLinkMerge(env, deps, contact, action.phoneContactId);
        break;
      case 'admin_review':
        sends += await applyAdminReview(env, deps, contact, message.id, index, action.reviewId, action.decision);
        break;
      // ---- TA-I1: skipper registration, consent and crew ----
      case 'boat_create':
        await applyBoatCreate(env, deps, contact, action.boat);
        break;
      case 'flow_set':
        await applyFlowSet(env, deps, contact, action.state);
        break;
      case 'consent':
        await applyConsent(env, deps, contact, message, action.boatId, action.decision);
        break;
      case 'photos_revoke': {
        const boat = await ownedBoat(db, contact);
        if (boat) await applyActions(env, deps, contact, message, revokeConsent(boat.id, clock(deps)));
        break;
      }
      case 'post_revoke':
        // 05 § Consent: every draft or approved post of the boat is rejected; posted ones stay.
        if (await ownsBoat(db, contact.id, action.boatId)) advisorLog('info', 'advisor_post_revoke', {rejected: await revokeBoatPosts(db, action.boatId, clock(deps))});
        break;
      case 'crew_add':
        // The private chat texts no number typed in it: the tool is not offered there, and an action that gets this far is refused (AGE-6621).
        if (webInviteOn(env) && message.channel === 'web') advisorLog('warn', 'advisor_outbound_refused', {kind: 'crew_invite', reason: 'private-preview'});
        else sends += await applyCrewAdd(env, deps, contact, message.id, index, action);
        break;
      case 'crew_remove':
        await applyCrewRemove(env, deps, contact, action.boatId, action.contactId);
        break;
      case 'crew_accept':
        sends += await applyCrewAccept(env, deps, contact, message.id, index, action);
        break;
      case 'crew_decline':
        sends += await applyCrewDecline(env, deps, contact, message.id, index, action);
        break;
      // ---- TA-I2: reports, the media queue, auto-publish ----
      case 'report_draft':
        if (ID.test(String(action.report?.id)) && ID.test(String(action.report?.boat_id))) await insertDraft(db, contact, message.id, action.report, action.publish === true, clock(deps), String(index));
        break;
      case 'report_publish':
        if (ID.test(String(action.reportId))) await publishReport(db, contact, action.reportId, clock(deps));
        break;
      case 'report_withdraw':
        if (ID.test(String(action.reportId))) await withdrawReport(db, contact, action.reportId, clock(deps));
        break;
      case 'report_edit':
        if (ID.test(String(action.reportId)) && action.fields && typeof action.fields === 'object')
          await applyEdit(db, contact, message.id, String(index), action.reportId, action.fields, {reopen: action.reopen === true, publish: action.publish === true}, clock(deps));
        break;
      case 'auto_publish':
        if (await ownsBoat(db, contact.id, action.boatId)) await db.prepare('UPDATE advisor_boats SET auto_publish=?,updated_at=? WHERE id=?').bind(action.on ? 1 : 0, iso(deps), action.boatId).run();
        break;
      case 'media_queue':
        await applyMediaQueue(env, deps, contact, action.mediaId, action.hint);
        break;
      case 'post_draft':
        await applyPostDraft(env, deps, contact, action.mediaId, action.hint);
        break;
      case 'boat_instagram':
        if (/^[a-z0-9._]{1,30}$/.test(String(action.instagram)) && await ownsBoat(db, contact.id, action.boatId))
          await db.prepare('UPDATE advisor_boats SET instagram=?,updated_at=? WHERE id=? AND instagram IS NULL').bind(action.instagram, iso(deps), action.boatId).run();
        break;
      case 'mark_once':
        if (/^[a-z]{1,20}\.[\w-]{1,64}$/.test(String(action.key)))
          // A re-said line (the weekly no-consent line) moves its time; the others are only marked when not yet said. Only
          // while the contact still exists: forgetContact erases its home-port marker (contactStateWrite).
          await db.prepare(`INSERT INTO job_state(key,value,updated_at) SELECT ?,'1',? WHERE EXISTS (SELECT 1 FROM advisor_contacts WHERE id=?)
            ON CONFLICT(key) DO UPDATE SET updated_at=excluded.updated_at`).bind(ONCE_PREFIX + action.key, iso(deps), contact.id).run();
        break;
      case 'trip_record':
        if (!await recordTrip(db, contact.id, action, iso(deps))) advisorLog('info', 'advisor_trip_known', {count: 1});
        break;
      // ---- TA-I3: angler photos (AC-1) ----
      case 'share_state':
        await applyShareState(env, deps, contact, action.state);
        break;
      case 'angler_share':
        await applyAnglerShare(env, contact, action.mediaId, action.credit);
        break;
      // ---- TA-S6: an Instagram comment's answer (09 § Inbox) ----
      case 'comment_reply':
        sends += await applyCommentReply(env, deps, contact, message, action);
        break;
      default:
        advisorLog('warn', 'advisor_action_unknown', {index, type: String((action as {type?: unknown})?.type).slice(0, 40)});
    }
  }
  return sends;
}

// ---- TA-E1: appliers for the engine's actions -------------------------------------

/** Hand a stored message to the queue again, or run it here when there is none (local dev). */
async function requeue(env: Env, deps: ConsumerDeps, id: string): Promise<void> {
  if (env.ADVISOR_QUEUE) await env.ADVISOR_QUEUE.send({message_id: id}); else await runInline(env, id, deps);
}

/**
 * Their YES to 18+ and the terms (AGE-6621): when, and which text said it, saved together with the texts that waited for it going
 * back to the queue (intent 'terms.wait' until their turn is done, so a retry finds the ones still to send). Each then gets its
 * own turn, photos included, as if they had agreed before. With nothing waiting, and no photo beside the YES (`more`), they
 * hear that they can ask.
 */
async function applyAgree(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, message: AdvisorMessageRow, language: string, more: boolean): Promise<number> {
  const db = env.DB!, waiting = "contact_id=? AND direction='in' AND intent='terms.wait' AND created_at>=?", since = isoAt(Date.parse(message.created_at) - TERMS_WAIT_MS);   // from the YES, so a retry finds the same ones
  await db.batch([
    db.prepare('UPDATE advisor_contacts SET terms_agreed_at=?,terms_message_id=?,updated_at=? WHERE id=? AND terms_agreed_at IS NULL AND terms_minor_at IS NULL').bind(message.created_at, message.id, iso(deps), contact.id),
    db.prepare(`UPDATE advisor_messages SET status='queued' WHERE ${waiting} AND status='done'
      AND EXISTS (SELECT 1 FROM advisor_contacts c WHERE c.id=contact_id AND c.terms_agreed_at IS NOT NULL)`).bind(contact.id, since),
  ]);
  // Not saved when a text that says they are under 18 came in since this turn began: its own turn tells them.
  contact.terms_agreed_at = (await db.prepare('SELECT terms_agreed_at FROM advisor_contacts WHERE id=?').bind(contact.id).first<{terms_agreed_at: string | null}>())?.terms_agreed_at ?? null;
  if (!contact.terms_agreed_at) return 0;
  const rows = (await db.prepare(`SELECT id FROM advisor_messages WHERE ${waiting} AND status='queued' ORDER BY created_at,rowid`).bind(contact.id, since).all<{id: string}>()).results;
  for (const row of rows) await requeue(env, deps, row.id);
  return rows.length || more ? 0 : sendText(env, deps, contact, message.id, 'agreed', t(lang(language), 'terms_agreed'));
}

const LANGS = new Set(['en', 'es']);
const lang = (value: string): 'en' | 'es' => LANGS.has(value) ? value as 'en' | 'es' : 'en';

/** "Send me my data": the export JSON to R2 (advisor/exports/<id>/<local date>.json) and a signed 24 h link by text. */
async function applyExport(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, inId: string, index: number, language: string): Promise<number> {
  const l = lang(language);
  if (!env.ADVISOR_MEDIA || !env.ADVISOR_PHONE_KEY) return sendText(env, deps, contact, inId, index, t(l, 'export_unavailable'));
  const data = await exportContact(env.DB!, contact.id);
  if (!data) return 0;
  const key = exportKey(contact.id, localClock(clock(deps)).date);
  await env.ADVISOR_MEDIA.put(key, JSON.stringify({exported_at: iso(deps), ...data}, null, 2), {httpMetadata: {contentType: 'application/json'}});
  const token = await mintExportToken(await deriveKeys(env.ADVISOR_PHONE_KEY), contact.id, key, clock(deps));
  return sendText(env, deps, contact, inId, index, t(l, 'export_ready', {link: exportLink(advisorSettings(env).publicBase, token)}));
}

/** A file: attached on BlueBubbles (inline bytes, or an R2 object), otherwise its caption and fallback link as text. */
async function applySendFile(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, inId: string, index: number | string, action: Extract<Action, {type: 'send_file'}>, replyTo: string): Promise<number> {
  const adapter = channelOf(env, deps, contact);
  const caption = typeof action.caption === 'string' ? action.caption : '', text = [caption, action.fallbackUrl].filter(Boolean).join(' ');
  if (adapter?.name === 'bluebubbles' && !await relayHold(env, adapter) && !await dangerWaits(env.DB!, replyTo)) {   // a held row cannot keep inline bytes
    if (action.inlineBytes && /^[A-Za-z0-9+/=]{1,200000}$/.test(action.inlineBytes)) {
      return Number(await sendOnce(env, deps, contact, inId, index, {text: caption || undefined, files: [{name: String(action.name).slice(0, 80), mime: String(action.mime).slice(0, 80), base64: action.inlineBytes}], link: text, replyTo}));
    }
    if (action.r2Key) return Number(await sendOnce(env, deps, contact, inId, index, {text: caption || undefined, mediaKeys: [action.r2Key], replyTo}));
  }
  return text ? sendText(env, deps, contact, inId, index, text, undefined, null, replyTo) : 0;
}

/**
 * The web phone link, step 1 (03 § web): the phone contact found or created by
 * hash (an existing one keeps its channel), the pending code stored as its
 * SHA-256 in job_state advisor.link.<web contact id>, and the code texted to
 * the number through its own channel (never the web collector). The outbound
 * row stores the text without the code.
 */
async function applyLinkStart(env: Env, deps: ConsumerDeps, web: AdvisorContactRow, inId: string, index: number, action: Extract<Action, {type: 'link_start'}>): Promise<number> {
  const db = env.DB!, at = iso(deps);
  // Slice P2: no phone linking during the private preview: no phone contact, no pending code, no text.
  if (webInviteOn(env)) { advisorLog('warn', 'advisor_outbound_refused', {kind: 'link_code', reason: 'private-preview'}); return 0; }
  if (!/^[0-9a-f]{64}$/.test(action.phoneHash) || !/^[0-9a-f]{64}$/.test(action.codeHash) || !/^\d{6}$/.test(action.codeText)) return 0;
  const id = await outboundId(inId, `${index}.code`);
  if (await db.prepare('SELECT 1 AS x FROM advisor_messages WHERE id=?').bind(id).first()) return 0;   // a retry: the code went (or was tried) already
  // Hardening (outbound-guard.ts): a stopped number, the per-number, per-visitor, per-address and global limits. A refusal
  // is silent: the visitor was told a code goes out if the number can take one, so nothing says whether the number is known.
  const verdict = await checkOutbound(db, advisorSettings(env), {kind: 'link_code', recipientHash: action.phoneHash, origin: web.id, ipHash: deps.ipHash ?? null, now: clock(deps)});
  if (!verdict.ok) { advisorLog('warn', 'advisor_outbound_refused', {kind: 'link_code', reason: verdict.reason}); return 0; }
  // A new phone contact's last channel is 'web' (where it came from), so BlueBubbles checks iMessage availability for the code text.
  const phone = await db.prepare(`INSERT INTO advisor_contacts(id,phone_hash,phone_enc,channel,language,source,last_seen_at,created_at,updated_at) VALUES(?,?,?,'web',?,'web',?,?,?)
    ON CONFLICT(phone_hash) DO UPDATE SET updated_at=advisor_contacts.updated_at RETURNING *`)
    .bind(randomId(), action.phoneHash, action.phoneEnc, web.language, at, at, at).first<AdvisorContactRow>();
  if (!phone || phone.status !== 'active') return 0;
  // Written only while both contacts still exist (contactStateWrite): a "forget me" of either that committed after the
  // read above leaves no pending link naming them, and no code goes out.
  const linked = await contactStateWrite(db, linkKey(web.id), JSON.stringify({code_hash: action.codeHash, expires_at: action.expiresAt, phone_contact_hash: action.phoneHash, phone_contact_id: phone.id}), at, [web.id, phone.id]).run();
  if (!linked.meta.changes) { advisorLog('warn', 'advisor_outbound_refused', {kind: 'link_code', reason: 'forgotten'}); return 0; }
  const adapter = (deps.channelFor ?? defaultChannelFor)(env, phone);
  if (await relayHold(env, adapter)) return sendText(env, deps, web, inId, `${index}.failed`, t(web.language, 'link_failed'));
  if (!await verdict.commit()) { advisorLog('warn', 'advisor_outbound_refused', {kind: 'link_code', reason: 'race'}); return 0; }
  // The code's row, too, only while the phone contact exists: a "forget me" after the link write leaves no row naming it.
  const until = clock(deps) + SEND_MS;
  const inserted = await db.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,in_reply_to,created_at,send_until)
    SELECT ?,?,'out',?,?,'sending',?,?,? WHERE EXISTS (SELECT 1 FROM advisor_contacts WHERE id=?) ON CONFLICT(id) DO NOTHING`)
    .bind(id, phone.id, phone.channel, t(phone.language, 'link_code_text', {code: '······'}), inId, at, isoAt(until), phone.id).run();
  if (!inserted.meta.changes) return 0;
  const result = await deliver(env, deps, phone, adapter, {id, text: t(phone.language, 'link_code_text', {code: action.codeText})}, until, true);
  if (await recordResult(db, deps, id, result, until)) return 1;
  return sendText(env, deps, web, inId, `${index}.failed`, t(web.language, 'link_failed'));
}

/**
 * The web phone link, step 2: the web contact's messages, media and reviews
 * move to the phone contact, its session cookie moves too (so the web chat
 * keeps talking as the phone contact), and the web contact is deleted.
 */
async function applyLinkMerge(env: Env, deps: ConsumerDeps, web: AdvisorContactRow, phoneContactId: string): Promise<void> {
  const db = env.DB!, at = iso(deps);
  if (!ID.test(phoneContactId) || phoneContactId === web.id || web.phone_enc) return;
  const phone = await db.prepare('SELECT id,web_session FROM advisor_contacts WHERE id=?').bind(phoneContactId).first<{id: string; web_session: string | null}>();
  if (!phone) return;
  await db.batch([
    db.prepare('UPDATE advisor_messages SET contact_id=? WHERE contact_id=?').bind(phone.id, web.id),
    db.prepare('UPDATE advisor_media SET contact_id=? WHERE contact_id=?').bind(phone.id, web.id),
    // Slice 8: the web trips move too. A day the phone contact already has for that port stays one row (the phone's): it
    // takes the web answer when only the web row was answered; when both were answered the phone's answer stays.
    db.prepare(`UPDATE advisor_trip_outcomes AS p SET result=w.result,answered_at=w.answered_at FROM advisor_trip_outcomes AS w
      WHERE p.contact_id=? AND p.result IS NULL AND w.contact_id=? AND w.port=p.port AND w.trip_date=p.trip_date AND w.result IS NOT NULL`).bind(phone.id, web.id),
    db.prepare('UPDATE OR IGNORE advisor_trip_outcomes SET contact_id=? WHERE contact_id=?').bind(phone.id, web.id),
    db.prepare('DELETE FROM advisor_trip_outcomes WHERE contact_id=?').bind(web.id),
    db.prepare('UPDATE advisor_reviews SET ref_id=? WHERE ref_id=?').bind(phone.id, web.id),
    db.prepare('UPDATE advisor_contacts SET web_session=NULL WHERE id=?').bind(web.id),
    db.prepare('UPDATE advisor_contacts SET web_session=?,updated_at=? WHERE id=? AND web_session IS NULL').bind(web.web_session, at, phone.id),
    db.prepare('DELETE FROM advisor_contacts WHERE id=?').bind(web.id),
    db.prepare('DELETE FROM job_state WHERE key=?').bind(linkKey(web.id)),
  ]);
  advisorLog('info', 'advisor_web_linked', {count: 1});
}

/**
 * The text admin fallback (08): the engine already checked the contact; this
 * re-checks it and applies the decision to one open skipper or media review
 * through the decision code the admin queue uses (admin/decisions.ts, TA-W2):
 * skipper/new_skipper verifies (or rejects) the boat and texts its owner;
 * media sets publish_state. The decider is a contact, so verified_by and
 * decided_by stay null and the review's note is 'text admin'.
 */
async function applyAdminReview(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, inId: string, index: number, id: string, decision: string): Promise<number> {
  const settings = advisorSettings(env);
  if (contact.id !== settings.adminContactId || contact.role !== 'admin-test' || !/^[0-9a-f]{32}$/.test(id) || !['approved', 'rejected'].includes(decision)) return 0;
  const outcome = await decideReview(env, {reviewId: id, decision: decision === 'approved' ? 'approve' : 'reject', note: 'text admin', by: null, kinds: ['skipper', 'media'], inId, key: String(index)},
    {now: clock(deps), send: teamSender(env, deps), ...(deps.dispatchWorkflow ? {dispatch: deps.dispatchWorkflow} : {}), ...(deps.engine?.fetcher ? {fetcher: deps.engine.fetcher} : {})});
  if (outcome.status !== 'applied') return 0;
  advisorLog('info', 'advisor_text_admin', {kind: outcome.review.kind, decision});
  return outcome.sends;
}

/**
 * TA-W2: how a decision texts someone (the skipper's verification, "reply as
 * team"): through the contact's own channel, at most once per (inId, key),
 * held while the relay is down, with created_by set to the admin's users.id
 * when an admin sent it from the queue. Shared by the text admin and the
 * admin queue (server/routes/admin.ts).
 */
export function teamSender(env: Env, deps: ConsumerDeps = {}): TeamSend {
  return (contact, inId, key, text, createdBy) => sendText(env, deps, contact, inId, key, text, (deps.channelFor ?? defaultChannelFor)(env, contact), createdBy);
}

// ---- TA-I1: skipper registration, consent and crew (05) ---------------------------------

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const ownsBoat = async (db: D1Database, contactId: string, boatId: string): Promise<boolean> =>
  ID.test(String(boatId)) && Boolean(await db.prepare('SELECT 1 AS x FROM advisor_boats WHERE id=? AND owner_contact_id=?').bind(boatId, contactId).first());

/**
 * boat.create (05 § Becoming a skipper): the boat row with status 'pending',
 * the contact its owner and skipper (an admin-test contact keeps its role, so
 * the owner can try registration from the admin phone), and the contact's home
 * port when it has none (FC-2). Idempotent on the boat id; a slug taken in a
 * race throws, and the retried turn picks the next free one.
 */
async function applyBoatCreate(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, boat: Extract<Action, {type: 'boat_create'}>['boat']): Promise<void> {
  const db = env.DB!, at = iso(deps);
  if (!ID.test(String(boat?.id)) || !SLUG_RE.test(String(boat.slug)) || typeof boat.name !== 'string' || !boat.name.trim() || boat.name.length > 60
    || !ID.test(String(boat.port)) || !ID.test(String(boat.region))) { advisorLog('warn', 'advisor_boat_rejected', {}); return; }
  if (await db.prepare('SELECT 1 AS x FROM advisor_boats WHERE owner_contact_id=? AND id<>?').bind(contact.id, boat.id).first()) { advisorLog('warn', 'advisor_boat_duplicate_owner', {}); return; }
  const text = (v: string | null, max: number) => typeof v === 'string' && v.length <= max ? v : null;
  await db.batch([
    db.prepare(`INSERT INTO advisor_boats(id,slug,name,landing,port,region,instagram,booking_url,phone_public,owner_contact_id,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?) ON CONFLICT(id) DO NOTHING`)
      .bind(boat.id, boat.slug, boat.name.trim(), text(boat.landing, 60), boat.port, boat.region, text(boat.instagram, 30),
        boat.booking_url && /^https:\/\//.test(boat.booking_url) ? text(boat.booking_url, 300) : null, text(boat.phone_public, 16), contact.id, at, at),
    // A crew member who registers a boat of their own leaves the crew (05 § Crew: one boat per contact), and a pending invitation goes.
    db.prepare('UPDATE advisor_crew SET removed_at=? WHERE contact_id=? AND removed_at IS NULL').bind(at, contact.id),
    db.prepare('DELETE FROM job_state WHERE key=?').bind(crewInviteKey(contact.id)),
    db.prepare(`UPDATE advisor_contacts SET role=CASE WHEN role='admin-test' THEN role ELSE 'skipper' END,boat_id=?,home_port=COALESCE(home_port,?),updated_at=? WHERE id=?`)
      .bind(boat.id, boat.port, at, contact.id),
  ]);
  contact.boat_id = boat.id;
  if (contact.role !== 'admin-test') contact.role = 'skipper';
  advisorLog('info', 'advisor_boat_created', {port: boat.port});
}

/** job_state advisor.flow.<contact_id>: the skipper flow's pending question (intake/skippers.ts), or deleted. */
async function applyFlowSet(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, state: Extract<Action, {type: 'flow_set'}>['state']): Promise<void> {
  const db = env.DB!;
  if (state === null) { await db.prepare('DELETE FROM job_state WHERE key=?').bind(flowKey(contact.id)).run(); return; }
  if (!state || !['register', 'consent'].includes(state.flow)) return;
  const value = JSON.stringify(state);
  if (value.length > 4000) return;
  await contactStateWrite(db, flowKey(contact.id), value, iso(deps), [contact.id]).run();
}

/**
 * Photo consent (05 § Consent, SK-2), only from the boat's owner: yes records
 * consent_photos_at and the message that said it (and clears an earlier
 * revocation); revoke sets consent_revoked_at and keeps the original consent
 * for the record.
 */
async function applyConsent(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, message: AdvisorMessageRow, boatId: string, decision: string): Promise<void> {
  const db = env.DB!, at = iso(deps);
  if (!await ownsBoat(db, contact.id, boatId)) return;
  if (decision === 'yes') await db.prepare('UPDATE advisor_boats SET consent_photos_at=?,consent_message_id=?,consent_revoked_at=NULL,updated_at=? WHERE id=?').bind(at, message.id, at, boatId).run();
  else if (decision === 'revoke') await db.prepare('UPDATE advisor_boats SET consent_revoked_at=?,updated_at=? WHERE id=?').bind(at, at, boatId).run();
  else return;
  advisorLog('info', 'advisor_consent', {decision});
}

/**
 * add_crew (05 § Crew, SK-3; hardening): an invitation, not a link. Only the
 * owner of a verified boat. The contact by phone hash (an existing one keeps
 * its channel, language and history; a new one starts as an SMS contact in the
 * skipper's language with source 'skipper-invite'); nothing is invited when it
 * is stopped or blocked, owns a boat, is already crew on this boat or said NO
 * to this boat in the last 30 days. Otherwise the pending invitation is
 * written (job_state advisor.crewinvite.<id>, 72 h; a newer one replaces it)
 * and texted through the contact's own channel. Its role, boat_id and any crew
 * link to another boat are untouched until crew_accept.
 */
async function applyCrewAdd(env: Env, deps: ConsumerDeps, skipper: AdvisorContactRow, inId: string, index: number, action: Extract<Action, {type: 'crew_add'}>): Promise<number> {
  const db = env.DB!, at = iso(deps), now = clock(deps);
  if (!/^[0-9a-f]{64}$/.test(action.phoneHash) || typeof action.phoneEnc !== 'string' || !action.phoneEnc || !await ownsBoat(db, skipper.id, action.boatId)) return 0;
  const boat = await db.prepare('SELECT name,status FROM advisor_boats WHERE id=?').bind(action.boatId).first<{name: string; status: string}>();
  if (!boat || !isVerified(boat.status)) return 0;
  const invite = await outboundId(inId, `${index}.invite`);
  // A retried message finds its invitation already handled (sendOnce skips a sent row).
  const retry = Boolean(await db.prepare('SELECT 1 AS x FROM advisor_messages WHERE id=?').bind(invite).first());
  // Every refusal is checked on the existing contact (if any) before a new one is stored, so a refused number leaves nothing behind.
  const known = await db.prepare('SELECT id,status FROM advisor_contacts WHERE phone_hash=?').bind(action.phoneHash).first<{id: string; status: string}>();
  if (known) {
    if (known.id === skipper.id || known.status !== 'active') return 0;
    if (await db.prepare('SELECT 1 AS x FROM advisor_boats WHERE owner_contact_id=?').bind(known.id).first()) return 0;
    if (await db.prepare('SELECT 1 AS x FROM advisor_crew WHERE boat_id=? AND contact_id=? AND removed_at IS NULL').bind(action.boatId, known.id).first()) return 0;
    if (await crewDeclined(db, action.boatId, known.id, now)) { advisorLog('info', 'advisor_crew_invite_suppressed', {count: 1}); return 0; }
  }
  // Hardening (outbound-guard.ts): the per-number, per-skipper and global limits on texts we start.
  const verdict = retry ? null : await checkOutbound(db, advisorSettings(env), {kind: 'crew_invite', recipientHash: action.phoneHash, origin: skipper.id, now});
  if (verdict && !verdict.ok) { advisorLog('warn', 'advisor_outbound_refused', {kind: 'crew_invite', reason: verdict.reason}); return 0; }
  const crew = await db.prepare(`INSERT INTO advisor_contacts(id,phone_hash,phone_enc,channel,language,source,last_seen_at,created_at,updated_at) VALUES(?,?,?,'sms',?,'skipper-invite',?,?,?)
    ON CONFLICT(phone_hash) DO UPDATE SET updated_at=advisor_contacts.updated_at RETURNING *`)
    .bind(randomId(), action.phoneHash, action.phoneEnc, lang(skipper.language), at, at, at).first<AdvisorContactRow>();
  if (!crew || crew.id === skipper.id || crew.status !== 'active') return 0;
  if (verdict?.ok) {
    if (!await verdict.commit()) { advisorLog('warn', 'advisor_outbound_refused', {kind: 'crew_invite', reason: 'race'}); return 0; }
    const pending: CrewInvite = {boat_id: action.boatId, added_by: skipper.id, invited_at: at, expires_at: now + CREW_INVITE_TTL_MS};
    if (!(await contactStateWrite(db, crewInviteKey(crew.id), JSON.stringify(pending), at, [crew.id]).run()).meta.changes) return 0;   // forgotten meanwhile
  }
  const l = lang(crew.language);
  const text = t(l, 'crew_invite', {skipper: skipper.display_name || t(l, 'crew_invite_skipper'), boat: boat.name});
  advisorLog('info', 'advisor_crew_invited', {count: 1});
  return sendText(env, deps, crew, inId, `${index}.invite`, text, (deps.channelFor ?? defaultChannelFor)(env, crew));
}

/**
 * crew_accept (the invitee's YES within 72 h): the invitation must still be
 * pending for this boat, the boat still verified with an owner, the contact
 * still own no boat, and the boat under MAX_CREW. Then any other crew link
 * ends, advisor_crew is upserted with the inviter as added_by, the contact
 * becomes crew on the boat, and the invitation goes. The outcome is texted.
 */
async function applyCrewAccept(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, inId: string, index: number, action: Extract<Action, {type: 'crew_accept'}>): Promise<number> {
  const db = env.DB!, at = iso(deps), now = clock(deps), l = lang(action.language ?? contact.language);
  if (!ID.test(String(action.boatId))) return 0;
  const invite = await readCrewInvite(db, contact.id);
  const boat = await db.prepare('SELECT name,status,owner_contact_id FROM advisor_boats WHERE id=?').bind(action.boatId).first<{name: string; status: string; owner_contact_id: string | null}>();
  const crewCount = await db.prepare('SELECT COUNT(*) AS n FROM advisor_crew WHERE boat_id=? AND removed_at IS NULL AND contact_id<>?').bind(action.boatId, contact.id).first<{n: number}>();
  const ownsOne = await db.prepare('SELECT 1 AS x FROM advisor_boats WHERE owner_contact_id=?').bind(contact.id).first();
  if (!invite || invite.boat_id !== action.boatId || !(invite.expires_at > now) || !boat || !isVerified(boat.status) || !boat.owner_contact_id
    || ownsOne || (crewCount?.n ?? 0) >= MAX_CREW || contact.status !== 'active') {
    await db.prepare('DELETE FROM job_state WHERE key=?').bind(crewInviteKey(contact.id)).run();
    return sendText(env, deps, contact, inId, index, t(l, 'crew_invite_expired'));
  }
  await db.batch([
    db.prepare('UPDATE advisor_crew SET removed_at=? WHERE contact_id=? AND boat_id<>? AND removed_at IS NULL').bind(at, contact.id, action.boatId),
    db.prepare(`INSERT INTO advisor_crew(boat_id,contact_id,added_by,added_at) VALUES(?,?,?,?)
      ON CONFLICT(boat_id,contact_id) DO UPDATE SET added_by=excluded.added_by,added_at=excluded.added_at,removed_at=NULL`).bind(action.boatId, contact.id, invite.added_by, at),
    db.prepare(`UPDATE advisor_contacts SET role=CASE WHEN role='admin-test' THEN role ELSE 'crew' END,boat_id=?,updated_at=? WHERE id=?`).bind(action.boatId, at, contact.id),
    db.prepare('DELETE FROM job_state WHERE key=? OR key=?').bind(crewInviteKey(contact.id), crewDeclineKey(action.boatId, contact.id)),
  ]);
  contact.boat_id = action.boatId;
  if (contact.role !== 'admin-test') contact.role = 'crew';
  advisorLog('info', 'advisor_crew_added', {count: 1});
  return sendText(env, deps, contact, inId, index, t(l, 'crew_joined', {boat: boat.name}));
}

/** crew_decline: NO clears the invitation and silences that boat's invitations for 30 days; an expired one is only cleared. */
async function applyCrewDecline(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, inId: string, index: number, action: Extract<Action, {type: 'crew_decline'}>): Promise<number> {
  const db = env.DB!, at = iso(deps);
  if (!ID.test(String(action.boatId))) return 0;
  const invite = await readCrewInvite(db, contact.id);
  if (!invite || invite.boat_id !== action.boatId) return 0;
  if (action.expired) { await db.prepare('DELETE FROM job_state WHERE key=?').bind(crewInviteKey(contact.id)).run(); return 0; }
  const boat = await db.prepare('SELECT name FROM advisor_boats WHERE id=?').bind(action.boatId).first<{name: string}>();
  await db.batch([
    db.prepare('DELETE FROM job_state WHERE key=?').bind(crewInviteKey(contact.id)),
    contactStateWrite(db, crewDeclineKey(action.boatId, contact.id), '1', at, [contact.id]),
  ]);
  advisorLog('info', 'advisor_crew_declined', {count: 1});
  return sendText(env, deps, contact, inId, index, t(lang(action.language ?? contact.language), 'crew_declined', {boat: boat?.name ?? ''}));
}

/** remove_crew (05 § Crew): removed_at on the crew row (kept for audit); the contact loses the boat and is an angler again. */
async function applyCrewRemove(env: Env, deps: ConsumerDeps, skipper: AdvisorContactRow, boatId: string, contactId: string): Promise<void> {
  const db = env.DB!, at = iso(deps);
  if (!ID.test(String(contactId)) || !await ownsBoat(db, skipper.id, boatId)) return;
  await db.batch([
    db.prepare('UPDATE advisor_crew SET removed_at=? WHERE boat_id=? AND contact_id=? AND removed_at IS NULL').bind(at, boatId, contactId),
    db.prepare(`UPDATE advisor_contacts SET boat_id=NULL,role=CASE WHEN role='crew' THEN 'angler' ELSE role END,updated_at=? WHERE id=? AND boat_id=?`).bind(at, contactId, boatId),
  ]);
  advisorLog('info', 'advisor_crew_removed', {count: 1});
}

/**
 * TA-I2 (05 § catch and action photos): a skipper's or crew's photo, video or
 * count board goes to the feed queue (publish_state 'queued', credited to the
 * boat); TA-S1 adds the post draft. Only the contact's own media, only for a
 * boat it posts for and whose photo consent is active, only from 'private'.
 */
async function applyMediaQueue(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, mediaId: string, hint?: string): Promise<void> {
  const db = env.DB!;
  if (!ID.test(String(mediaId))) return;
  // A retry finds the photo already queued: the draft below is still made if the first try stopped before it.
  const media = await db.prepare("SELECT boat_id,publish_state FROM advisor_media WHERE id=? AND contact_id=? AND publish_state IN ('private','queued')").bind(mediaId, contact.id).first<{boat_id: string | null; publish_state: string}>();
  if (!media?.boat_id || !await postsFor(db, contact.id, media.boat_id)) return;
  const boat = await db.prepare('SELECT name,consent_photos_at,consent_revoked_at FROM advisor_boats WHERE id=?').bind(media.boat_id).first<{name: string; consent_photos_at: string | null; consent_revoked_at: string | null}>();
  if (!boat?.consent_photos_at || (boat.consent_revoked_at && boat.consent_revoked_at >= boat.consent_photos_at)) return;
  if (media.publish_state === 'private') {
    const queued = await db.prepare("UPDATE advisor_media SET publish_state='queued',credit=? WHERE id=? AND publish_state='private'").bind(boat.name.slice(0, 80), mediaId).run();
    advisorLog('info', 'advisor_media_queued', {count: 1});
    // TA-M1: thumb.jpg for the admin queue, public.jpg and story.jpg for posting.
    if (queued.meta.changes) await requestMediaJob(env, clock(deps), deps.dispatchWorkflow ? {dispatch: deps.dispatchWorkflow} : {});
  }
  // TA-S1 (05 § catch photos, SC-3): the post draft and its review; has_person holds its approval, not the draft.
  await draftFor(env, deps, mediaId, hint);
}

/** ensureMediaDraft with the engine's Messages API fetcher (tests) and the hint, at most 200 characters. */
async function draftFor(env: Env, deps: ConsumerDeps, mediaId: string, hint?: string): Promise<void> {
  const clean = typeof hint === 'string' ? hint.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) : '';
  const outcome = await ensureMediaDraft(env, mediaId, {now: clock(deps), ...(deps.engine?.fetcher ? {fetcher: deps.engine.fetcher} : {}), ...(clean ? {hint: clean} : {})});
  if (outcome.status === 'skipped') advisorLog('info', 'advisor_post_draft_skipped', {reason: outcome.reason});
}

/**
 * TA-S1 (propose_post): the draft of a photo or video already in the feed
 * queue, for a contact who posts for its boat. ensureMediaDraft re-checks the
 * boat's consent.
 */
async function applyPostDraft(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, mediaId: string, hint?: string): Promise<void> {
  const db = env.DB!;
  if (!ID.test(String(mediaId))) return;
  const media = await db.prepare("SELECT boat_id FROM advisor_media WHERE id=? AND contact_id=? AND publish_state IN ('queued','approved')").bind(mediaId, contact.id).first<{boat_id: string | null}>();
  if (!media?.boat_id || !await postsFor(db, contact.id, media.boat_id)) return;
  await draftFor(env, deps, mediaId, hint);
}

/**
 * TA-I3 (06 § Angler photos): the AC-1 offer state, job_state
 * advisor.share.<contact_id>; null deletes it. Only for the contact's own
 * media.
 */
async function applyShareState(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, state: Extract<Action, {type: 'share_state'}>['state']): Promise<void> {
  const db = env.DB!;
  if (state === null) { await db.prepare('DELETE FROM job_state WHERE key=?').bind(shareKey(contact.id)).run(); return; }
  if (!state || (state.step !== 'offered' && state.step !== 'credit') || !ID.test(String(state.media_id))) return;
  if (!await db.prepare('SELECT 1 AS x FROM advisor_media WHERE id=? AND contact_id=?').bind(state.media_id, contact.id).first()) return;
  const value = JSON.stringify({step: state.step, media_id: state.media_id, asked_at: String(state.asked_at), ...(state.id_offered ? {id_offered: true} : {})});
  await contactStateWrite(db, shareKey(contact.id), value, iso(deps), [contact.id]).run();
}

/**
 * TA-I3 (06 § Angler photos, AC-1): an angler's yes. Their own photo (no boat)
 * goes from 'private' to 'queued' for the team's review; a credit (a name or
 * 'anonymous', at most 40 characters) is stored on advisor_media.credit, also
 * on a photo already queued (the credit reply comes a text later). The
 * angler_photo review is a separate review_open action.
 */
async function applyAnglerShare(env: Env, contact: AdvisorContactRow, mediaId: string, credit: string | null | undefined): Promise<void> {
  const db = env.DB!;
  if (!ID.test(String(mediaId))) return;
  const clean = typeof credit === 'string' ? credit.replace(/\s+/g, ' ').trim().slice(0, CREDIT_MAX) : '';
  const r = await db.prepare(`UPDATE advisor_media SET publish_state=CASE WHEN publish_state='private' THEN 'queued' ELSE publish_state END${clean ? ',credit=?' : ''}
    WHERE id=? AND contact_id=? AND boat_id IS NULL AND publish_state IN ('private','queued')`).bind(...(clean ? [clean] : []), mediaId, contact.id).run();
  if (r.meta.changes) advisorLog('info', 'advisor_angler_photo_queued', {credit: clean ? (clean === 'anonymous' ? 'anonymous' : 'name') : 'none'});
}

/**
 * TA-S6 (09 § Inbox): the answer to an Instagram comment, only on a comment's
 * own inbound row. The outbound key is fixed per mode ('comment:private',
 * 'comment:public'), so with the inbound row unique per comment id there is at
 * most one private reply per comment however often the turn is retried, as
 * Meta allows; the channel itself refuses a second send in the same turn.
 */
async function applyCommentReply(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, message: AdvisorMessageRow, action: Extract<Action, {type: 'comment_reply'}>): Promise<number> {
  if (message.channel !== 'instagram_comment' || !message.provider_id || (action.mode !== 'private' && action.mode !== 'public') || typeof action.text !== 'string' || !action.text.trim()) return 0;
  const channel = commentChannel(env, {providerId: message.provider_id, receivedAt: message.created_at}, action.mode, deps.instagram ?? {});
  return Number(await sendOnce(env, deps, contact, message.id, `comment:${action.mode}`, {text: action.text}, channel));
}

/**
 * Text the owner's admin-test contact (ADVISOR_ADMIN_CONTACT_ID) about a new
 * skipper or media review, with the 6-character code `ok`/`no` takes (08).
 * Returns true when a text was sent. Nothing for other kinds, without the
 * setting, or when that contact is not an active admin-test contact.
 */
export async function notifyAdmin(env: Env, review: {id: string; kind: string; reason: string}, deps: ConsumerDeps = {}, inId = review.id): Promise<boolean> {
  const settings = advisorSettings(env);
  if (!env.DB || !settings.adminContactId || !['skipper', 'media'].includes(review.kind)) return false;
  const admin = await env.DB.prepare("SELECT * FROM advisor_contacts WHERE id=? AND role='admin-test' AND status='active'").bind(settings.adminContactId).first<AdvisorContactRow>();
  if (!admin) return false;
  const code = review.id.slice(0, 6);
  const text = t(admin.language, 'admin_notify', {kind: review.kind, reason: review.reason, code});
  return sendOnce(env, deps, admin, inId, `notify:${review.id}`, {text}, (deps.channelFor ?? defaultChannelFor)(env, admin));
}

const TIMED_OUT = Symbol('timed out');
/** Run the handler under the hard stop: the signal aborts and the race resolves TIMED_OUT after `ms`. */
async function underHardStop(run: (signal: AbortSignal) => Promise<EngineResult>, ms: number): Promise<EngineResult | typeof TIMED_OUT> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = new Promise<typeof TIMED_OUT>(resolve => { timer = setTimeout(() => { controller.abort(Error('advisor turn timed out')); resolve(TIMED_OUT); }, ms); });
  try { return await Promise.race([run(controller.signal), stop]); } finally { if (timer !== undefined) clearTimeout(timer); }
}

function turn(env: Env, started: number, deps: ConsumerDeps, message: QueueMessage, intent: string, outcome: string, actions = 0, sends = 0): void {
  recordAdvisorTurn(env, {intent, outcome, ms: clock(deps) - started, actions, sends, retries: Math.max(0, (message.attempts ?? 1) - 1)});
}

/**
 * The 911 text of a message, before its turn. Held by an earlier try, also for danger that only the model saw: the relay may be back by
 * now, and the cron comes only every 15 minutes.
 */
async function sendAlarm(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, id: string, alarm: string | null): Promise<number> {
  const waits = contact.status === 'active' && await env.DB!.prepare("SELECT 1 AS x FROM advisor_messages WHERE id IN (?,?,?) AND status='held'").bind(...await dangerIds(id)).first();
  if (waits) return (await dangerFirst(env, deps, contact, id)).sends;
  return alarm ? sendText(env, deps, contact, id, 'danger', alarm) : 0;
}

/**
 * AGE-7726: the 911 text of messages whose turn has to wait for the list of erased boats (fleet/erase.ts). It names no boat, so it does not
 * wait. It has the keys it has in a turn, so the turn that comes later does not send it again. One that an earlier try left held or refused is
 * tried again. Never throws: the message waits on as it would without it.
 */
export async function alarmUnchecked(env: Env, deps: ConsumerDeps, ids: readonly unknown[]): Promise<number> {
  const settings = advisorSettings(env);
  let sends = 0;
  if (!env.DB || !settings.enabled || !settings.repliesEnabled) return sends;
  for (const id of ids) {
    try {
      const row = typeof id === 'string' && ID.test(id) ? await inbound(env.DB, id) : null;
      const contact = row ? await env.DB.prepare('SELECT * FROM advisor_contacts WHERE id=?').bind(row.contact_id).first<AdvisorContactRow>() : null;
      if (!row || contact?.status !== 'active' || previewBlocks(env, channelOf(env, deps, contact))) continue;
      const alarm = ['queued', 'processing'].includes(row.status) ? await alarmFor({env, contact, message: row, now: clock(deps)}) : null;
      if (alarm) sends += await sendAlarm(env, deps, contact, row.id, alarm);
      sends += (await dangerFirst(env, deps, contact, row.id)).sends;
    } catch (error) { advisorLog('error', 'advisor_alarm_failed', {reason: reason(error)}); }
  }
  return sends;
}

const unstored = new Set<string>();   // messages of this isolate that had their 911 text without the database
/**
 * AGE-7726: the 911 text for a message that could not be stored, because the database is down: straight to the provider, with no row to say
 * so. The provider delivers the message again until it is stored, and another isolate, or the turn then, may send it once more: twice is
 * better than never. Never throws.
 */
export async function alarmUnstored(env: Env, message: InboundMessage, deps: ConsumerDeps = {}): Promise<boolean> {
  try {
    const help = alarmUnread(env, {text: parseSourceMarker(message.text).text, channel: message.channel}), key = `${message.channel} ${message.providerId}`;
    if (!help || unstored.has(key)) return false;
    const phone = message.channel === 'sms' || message.channel === 'imessage';
    if (phone && !env.ADVISOR_PHONE_KEY) return false;
    const contact = {phone_enc: phone ? await encryptPhone(await deriveKeys(env.ADVISOR_PHONE_KEY!), message.from) : null, web_session: message.channel === 'web' ? message.from : null, ig_sid: message.channel === 'instagram_dm' ? message.from : null} as AdvisorContactRow;
    const adapter = channelOf(env, {channelFor: defaultChannelFor, ...deps}, contact), to = address(contact), until = clock(deps) + SEND_MS;
    if (!adapter || !to || previewBlocks(env, adapter)) return false;
    const result = await adapter.send({id: await outboundId(message.providerId, 'danger'), to, text: help, ...(hint(message.channel) ? {channelHint: hint(message.channel)} : {})}, env, () => until - clock(deps));
    advisorLog('warn', 'advisor_alarm_unstored', {status: result.status});
    if (result.status === 'sent') { if (unstored.size > 1000) unstored.clear(); unstored.add(key); }
    return result.status === 'sent';
  } catch (error) { advisorLog('error', 'advisor_alarm_failed', {reason: reason(error)}); return false; }
}

/** The same in the web chat, whose answer is the response itself: while the check fails or the database is down the chat is closed (503), but not for this text. */
export async function alarmWeb(env: Env, request: Request): Promise<Response | null> {
  if (request.method !== 'POST' || new URL(request.url).pathname !== '/api/advisor/web/message') return null;
  try {
    const {text} = await body(request.clone(), 64 * 1024), help = typeof text === 'string' ? alarmUnread(env, {text, channel: 'web'}) : null;
    return help ? json({replies: [{id: randomId(), text: help, links: [], media: []}], contact: {language: 'en', linked: false}}) : null;
  } catch { return null; }
}

async function consumeOne(message: QueueMessage, env: Env, deps: ConsumerDeps, out: AdvisorConsumeResult): Promise<void> {
  const db = env.DB!, started = clock(deps), id = message.body?.message_id;
  if (typeof id !== 'string' || !ID.test(id)) { out.invalid++; message.ack(); return; }
  const row = await inbound(db, id);
  if (!row || !['queued', 'processing'].includes(row.status)) { out.invalid++; message.ack(); return; }
  if (!advisorSettings(env).repliesEnabled) {
    // The soft switch (04 stage 0): stored and acked, nothing sent, no model call.
    await finishRevoke(env, deps, row);
    await setStatus(db, id, 'held', ['queued', 'processing']);
    out.held++; message.ack(); turn(env, started, deps, message, 'held', 'held'); return;
  }
  await setStatus(db, id, 'processing', ['queued', 'processing']);
  const contact = await db.prepare('SELECT * FROM advisor_contacts WHERE id=?').bind(row.contact_id).first<AdvisorContactRow>();
  if (!contact) { await setStatus(db, id, 'dropped', ['processing'], 'no-contact'); out.dropped++; message.ack(); return; }
  // Slice P2: queued work from any other channel is dropped unanswered during the private preview (no model call).
  if (previewBlocks(env, channelOf(env, deps, contact))) { await finishRevoke(env, deps, row); await setStatus(db, id, 'dropped', ['processing'], 'private-preview'); out.dropped++; message.ack(); return; }

  // AGE-6621: someone may be in danger. The 911 text waits for no photo, cap or model; the turn then goes on as usual.
  const alarm = await alarmFor({env, contact, message: row, now: clock(deps)});
  // Held by an earlier try, also for danger that only the model saw: the relay may be back by now, and the cron comes only every 15 minutes.
  const waits = contact.status === 'active' && await db.prepare("SELECT 1 AS x FROM advisor_messages WHERE id IN (?,?,?) AND status='held'").bind(...await dangerIds(id)).first();
  if (waits) out.sends += (await dangerFirst(env, deps, contact, id)).sends;
  else out.sends += await sendAlarm(env, deps, contact, id, alarm);

  // TA-C4: download, strip and store the message's media before the handler sees it. A photo sent with STOP is not fetched, so
  // nothing holds up its confirmation, nor one from somebody who has not agreed to the terms yet (AGE-6621).
  let mediaError: string | null = null;
  if (row.media_json && !isStop(row) && !awaitsTerms(contact, row)) {
    const media = await ingestInboundMedia(env, row, deps.fetchMediaByRef ?? adapterFetchMediaByRef,
      {attempt: message.attempts ?? 1, retries: deps.mediaRetries ?? MEDIA_RETRIES, now: clock(deps)});
    if (media.retry) {
      await setStatus(db, id, 'queued', ['processing'], 'media-fetch');
      message.retry({delaySeconds: Math.min(300, 20 * Math.max(1, message.attempts ?? 1))});
      out.retried++; turn(env, started, deps, message, 'media', 'retried'); return;
    }
    mediaError = media.error;
    // TA-M1: a photo vision cannot read as stored waits for the media job's public.jpg.
    if ((message.attempts ?? 1) <= (deps.derivedWaits ?? DERIVED_WAITS) && env.GITHUB_TOKEN && await awaitingDerived(db, row.media_json)) {
      const job = await requestMediaJob(env, clock(deps), deps.dispatchWorkflow ? {dispatch: deps.dispatchWorkflow} : {});
      await setStatus(db, id, 'queued', ['processing'], 'media-derive');
      advisorLog('info', 'advisor_media_wait_derived', {attempt: message.attempts ?? 1, job});
      message.retry({delaySeconds: DERIVED_RETRY_SECONDS});
      out.retried++; turn(env, started, deps, message, 'media', 'waiting'); return;
    }
  }

  // A try failed, and the model may be down for minutes: say so now, once, and where to go in danger (AGE-6621). Not when no
  // other try follows (runInline, so in the web chat), in public, or to someone who opted out.
  // `answered`: an answer is there and only the 911 text is not out. Once that is, this text has nothing to add.
  const stillWorking = async (answered = false): Promise<void> => {
    if (deps.redelivers === false || contact.status !== 'active' || isStop(row) || row.channel === 'instagram_comment') return;
    const danger = await dangerOrClaim(env, deps, contact, id);
    out.sends += danger.sends;
    // This text is worth nothing later, so it does not wait: not behind the relay, nor behind somebody who is sending the 911 text.
    if (danger.state === 'held' || (danger.state === 'refused' && !danger.until)) return;
    if (answered && danger.state === 'out' && danger.sends) return;
    // Refused once more, it goes first, for it names 911 too. The 911 text is still tried again after it.
    try { out.sends += Number(await sendOnce(env, deps, contact, id, 'still-working', {text: t(contact.language, 'still_working'), insteadUntil: danger.until})); }
    finally { if (danger.until) await endReserve(db, id, danger.until, false); }
  };
  const handler = deps.handler ?? warmUpHandler;
  let result: EngineResult | typeof TIMED_OUT;
  try {
    result = await underHardStop(signal => handler({env, contact, message: row, now: clock(deps), deps, signal}), deps.turnTimeoutMs ?? TURN_TIMEOUT_MS);
  } catch (error) {
    const why = reason(error);
    await setStatus(db, id, 'queued', ['processing'], why);
    await stillWorking();
    advisorLog('error', 'advisor_turn_failed', {attempt: message.attempts, reason: why});
    message.retry({delaySeconds: Math.min(300, 20 * Math.max(1, message.attempts ?? 1))});
    out.retried++; turn(env, started, deps, message, 'error', 'retried'); return;
  }
  if (result === TIMED_OUT) {
    if ((message.attempts ?? 1) <= 1) {
      // First attempt over the hard stop: tell the person, retry once (01 § request flow).
      await setStatus(db, id, 'queued', ['processing'], 'timeout');
      await stillWorking();
      advisorLog('warn', 'advisor_turn_timeout', {attempt: message.attempts});
      message.retry({delaySeconds: TIMEOUT_RETRY_SECONDS});
      out.retried++; turn(env, started, deps, message, 'timeout', 'timeout'); return;
    }
    // The one retry also ran out of time: give up as the dead-letter path would.
    await setStatus(db, id, 'failed', ['processing'], 'timeout');
    out.sends += Number(await apologise(env, deps, contact, row));
    advisorLog('error', 'advisor_turn_timeout', {attempt: message.attempts, final: true});
    message.ack(); out.failed++; turn(env, started, deps, message, 'timeout', 'failed'); return;
  }
  const actions = Array.isArray(result?.actions) ? result.actions : [];
  const intent = typeof result?.intent === 'string' && CODE.test(result.intent) ? result.intent : 'unknown';
  let sends: number;
  try {
    // The person has the 911 text by now, so the answer keeps only what it adds: the model is told to start with that text. An emptied
    // text keeps its place, so a retry finds the others under the same id.
    // The model may see danger that the words miss (engine.ts). Another try of this message may not say so again, so its row counts too,
    // unless a STOP came in between: with 'stopped' in hand it would pass for the confirmation (deliver).
    const help = alarm ?? actions.flatMap(action => action?.type === 'send_text' && action.key === 'danger' ? [action.text] : [])[0]
      ?? (contact.status === 'active' ? (await db.prepare('SELECT body FROM advisor_messages WHERE id=?').bind(await outboundId(id, 'danger')).first<{body: string | null}>())?.body : null);
    sends = help ? (await sayDanger(env, deps, contact, id, help)).sends : 0;
    sends += await applyActions(env, deps, contact, row, help ? actions.map(action => action?.type === 'send_text' && !action.key && typeof action.text === 'string' ? {...action, text: besidesEmergency(action.text)} : action) : actions);
  }
  catch (error) {
    // Partway through: every applied action is idempotent, so the retry resumes safely.
    const why = reason(error);
    await setStatus(db, id, 'queued', ['processing'], why);
    if (why === NOT_OUT) await stillWorking(true);   // nothing of the answer is out: it waits for the 911 text
    advisorLog('error', 'advisor_apply_failed', {attempt: message.attempts, reason: why});
    message.retry({delaySeconds: Math.min(300, 20 * Math.max(1, message.attempts ?? 1))});
    out.retried++; turn(env, started, deps, message, intent, 'retried', actions.length); return;
  }
  const usage = result.usage ?? {};
  // An opt-out stays one, also when a slower copy of this turn read the text differently: a late START goes by it (contacts.ts applyStart).
  // Their YES may be handled while this turn asks for it, and then did not see this text waiting: it is answered now (AGE-6621).
  const [, missed] = await db.batch([
    db.prepare("UPDATE advisor_messages SET status='done',intent=CASE WHEN intent='stop' OR (? AND EXISTS (SELECT 1 FROM advisor_contacts c WHERE c.id=contact_id AND c.terms_minor_at IS NOT NULL)) THEN 'stop' ELSE ? END,error=?,tokens_in=?,tokens_out=? WHERE id=?")
      .bind(isStop(row) ? 1 : 0, intent, mediaError, usage.input_tokens ?? null, usage.output_tokens ?? null, id),   // TA-C4: mediaError, else NULL
    ...(intent === 'terms.wait' ? [db.prepare(`UPDATE advisor_messages SET status='queued' WHERE id=?
      AND EXISTS (SELECT 1 FROM advisor_contacts c WHERE c.id=contact_id AND c.terms_agreed_at IS NOT NULL)`).bind(id)] : []),
    // Whatever this turn was about: safety advice, a limit, a command. A STOP keeps that it was one, for a late START;
    // both writes ask the database, because the text that says it may have come in during this turn.
    ...(awaitsTerms(contact, row) ? eraseMinor(db, contact.id, id) : []),
  ]);
  if (intent === 'terms.wait' && missed?.meta.changes) await requeue(env, deps, id);
  message.ack();
  out.done++; out.sends += sends;
  turn(env, started, deps, message, intent, 'done', actions.length, sends);
}

/**
 * Queue consumer for ADVISOR_QUEUE. Acks a message that is malformed, already
 * handled or whose row is gone; retries one whose handler threw (backoff
 * 20 s x attempts, at most 300 s). With TEXT_ADVISOR_ENABLED off it acks every
 * message and marks the stored row dropped; without D1 it acks and logs (there
 * is nothing to process against).
 */
export async function consumeAdvisor(batch: MessageBatch<AdvisorMessage>, env: Env, deps: ConsumerDeps = {}): Promise<AdvisorConsumeResult> {
  const out: AdvisorConsumeResult = {messages: batch.messages.length, done: 0, held: 0, dropped: 0, retried: 0, invalid: 0, failed: 0, sends: 0};
  if (!env.DB) { advisorLog('error', 'advisor_no_db', {messages: batch.messages.length}); batch.ackAll(); out.dropped = out.messages; return out; }
  if (!advisorSettings(env).enabled) {
    for (const message of batch.messages) {
      const id = message.body?.message_id;
      try {
        const row = typeof id === 'string' && ID.test(id) ? await inbound(env.DB, id) : null;
        if (row && ['queued', 'processing'].includes(row.status)) { await finishRevoke(env, deps, row); await setStatus(env.DB, row.id, 'dropped', ['queued', 'processing'], 'disabled'); }
      } catch (error) { advisorLog('error', 'advisor_drop_failed', {reason: reason(error)}); }
      message.ack();
    }
    out.dropped = out.messages;
    return out;
  }
  for (const message of batch.messages) {
    try { await consumeOne(message, env, deps, out); }
    catch (error) {
      // D1 itself failed before the handler ran: retry the whole message.
      out.retried++;
      advisorLog('error', 'advisor_consume_failed', {attempt: message.attempts, reason: reason(error)});
      message.retry({delaySeconds: Math.min(300, 20 * Math.max(1, message.attempts ?? 1))});
    }
  }
  advisorLog('info', 'advisor_batch', {queue: batch.queue, ...out});
  return out;
}

/**
 * The apology text, unless one that went out since this message came in
 * covers it, or one on its way will (`shared`, claimRow; AGE-6621). Sent
 * through the same idempotent outbound row (key 'error'). Never to a stopped
 * or blocked contact, and not while replies are switched off. The message's
 * own 911 text goes first; when that is refused once more, the apology goes in
 * its place, for it names 911 too, whatever others say. In the web chat each
 * request shows its own.
 */
async function apologise(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, row: AdvisorMessageRow): Promise<boolean> {
  const settings = advisorSettings(env);
  if (!settings.enabled || !settings.repliesEnabled || contact.status !== 'active') return false;
  const adapter = channelOf(env, deps, contact);
  if (previewBlocks(env, adapter)) return false;   // slice P2: only the web chat hears an apology
  const db = env.DB!, danger = await dangerOrClaim(env, deps, contact, row.id);
  let sent = false;
  try {
    sent = await sendOnce(env, deps, contact, row.id, 'error', {text: noAnswer(contact.language, 'apology', row.channel), insteadUntil: danger.until, shared: !danger.until && adapter?.name !== 'web'});
  } finally { if (danger.until) await endReserve(db, row.id, danger.until, sent); }
  return sent;
}

/** AGE-7726: the error on a stored text whose turn could not start because the list of erased boats could not be checked (fleet/erase.ts). */
export const UNCHECKED = 'list-unchecked';
/** The same, and its sender has had the apology for the delay. */
export const UNCHECKED_TOLD = 'list-unchecked-told';
/** Such a text is answered when the check works again, however long that takes. After this time its sender gets one apology, and the text goes on waiting. */
export const UNCHECKED_MAX_MS = 60 * 60000;
/** It is in the queue again and no turn has begun: that turn says what comes next. */
export const REQUEUED = 'list-requeued';
// While it is sent again the note is `<note>:<try>`, a value no other run and no later failure writes.
const WAITS = `(error IN ('${UNCHECKED}','${UNCHECKED_TOLD}') OR error LIKE '${UNCHECKED}:%' OR error LIKE '${UNCHECKED_TOLD}:%')`;

/** Note that these stored texts wait for the check. Their status stays; the next turn that starts clears the note. */
export async function leaveUnchecked(env: Env, ids: readonly unknown[]): Promise<void> {
  await env.DB!.prepare("UPDATE advisor_messages SET error=? WHERE direction='in' AND status IN ('queued','processing') AND id IN (SELECT value FROM json_each(?))")
    .bind(UNCHECKED, JSON.stringify(ids.filter(id => typeof id === 'string' && ID.test(id)))).run();
}

/**
 * The texts that wait for the check: from the cron, and after a dead letter. With `works` each goes to the queue again (or gets its
 * turn here when there is no queue). Its note first gets a value of this try alone, then it is sent, then exactly that value is cleared:
 * a stop in between sends it twice, never not at all, and a note that a newer failure wrote meanwhile stays. The turn itself answers once. The sender of one older than an hour gets the apology, also while the check still fails: it names no boat. The
 * text keeps waiting: only its note changes, and only after the apology, which goes out once for a text and covers the person's earlier ones (claimRow).
 */
export async function resumeUnchecked(env: Env, deps: ConsumerDeps, works: boolean, now: number = clock(deps)): Promise<{again: number; late: number}> {
  const out = {again: 0, late: 0};
  if (!env.DB || !env.ADVISOR_MEDIA) return out;   // without the bucket there is no check
  const db = env.DB, noted = `direction='in' AND status IN ('queued','processing') AND ${WAITS}`;
  // The 911 text names no boat and does not wait: also one that a turn left held before the check failed (releaseHeld does not run then).
  if (!works) await alarmUnchecked(env, deps, (await db.prepare(`SELECT id FROM (SELECT id,created_at FROM advisor_messages WHERE ${noted} UNION SELECT in_reply_to,created_at FROM advisor_messages WHERE direction='out' AND status='held' AND in_reply_to IS NOT NULL)
    GROUP BY id ORDER BY MAX(created_at) DESC LIMIT 100`).all<{id: string}>()).results.map(r => r.id));
  /** Change the note only while it still is the one that was read. */
  const note = async (id: string, was: string, error: string): Promise<boolean> => ((await db.prepare(`UPDATE advisor_messages SET error=? WHERE id=? AND error=? AND ${noted}`).bind(error, id, was).run()).meta.changes ?? 0) > 0;
  const late = (await db.prepare(`SELECT * FROM advisor_messages WHERE ${noted} AND (error=? OR error LIKE '${UNCHECKED}:%') AND created_at<? ORDER BY created_at,id LIMIT 100`).bind(UNCHECKED, new Date(now - UNCHECKED_MAX_MS).toISOString()).all<AdvisorMessageRow>()).results;
  for (const row of late) {
    try {
      const contact = await db.prepare('SELECT * FROM advisor_contacts WHERE id=?').bind(row.contact_id).first<AdvisorContactRow>();
      if (contact && !isStop(row) && await apologise(env, deps, contact, row)) out.late++;
      await note(row.id, row.error!, UNCHECKED_TOLD);
    } catch (error) { advisorLog('error', 'advisor_unchecked_apology_failed', {reason: reason(error)}); }   // the next run tries again
  }
  const rows = works ? (await db.prepare(`SELECT id,error FROM advisor_messages WHERE ${noted} ORDER BY created_at,id LIMIT 100`).all<{id: string; error: string}>()).results : [];
  for (const {id, error} of rows) {
    const mine = `${error.split(':')[0]}:${randomId()}`;
    if (!await note(id, error, mine)) continue;   // its turn has begun, or another run is at it
    if (env.ADVISOR_QUEUE) { await env.ADVISOR_QUEUE.send({message_id: id}); await note(id, mine, REQUEUED); }
    else await runInline(env, id, deps);   // the turn writes its own end
    out.again++;
  }
  if (late.length || rows.length) advisorLog('info', 'advisor_unchecked', {...out});
  return out;
}

/**
 * Dead-letter consumer: a message lands here after max_retries failed turns.
 * Every message is acknowledged; its inbound row is marked failed and the
 * contact gets the apology, but not for a STOP. Counts are logged, never ids.
 * One that only waits for the do-not-collect check stays as it is (resumeUnchecked). So does one that was sent again after that and whose
 * new turn has not begun: this dead letter is an older copy, and the text waits again.
 */
export async function consumeAdvisorDeadLetters(batch: MessageBatch<AdvisorMessage>, env: Env, deps: ConsumerDeps = {}): Promise<{dead: number; failed: number; apologies: number}> {
  let failed = 0, apologies = 0;
  if (env.DB) for (const message of batch.messages) {
    try {
      const id = message.body?.message_id;
      if (typeof id !== 'string' || !ID.test(id)) continue;
      const row = await inbound(env.DB, id);
      if (!row || !['queued', 'processing'].includes(row.status)) continue;
      await env.DB.prepare('UPDATE advisor_messages SET error=? WHERE id=? AND error=?').bind(UNCHECKED, id, REQUEUED).run();
      if (await env.DB.prepare(`SELECT 1 AS x FROM advisor_messages WHERE id=? AND ${WAITS}`).bind(id).first()) continue;
      await finishRevoke(env, deps, row);
      // Not when a turn has noted meanwhile that the text waits.
      if (!(await env.DB.prepare(`UPDATE advisor_messages SET status='failed',error=? WHERE id=? AND status IN ('queued','processing') AND (error IS NULL OR NOT (${WAITS} OR error='${REQUEUED}'))`).bind(row.error ?? 'dead-letter', id).run()).meta.changes) continue;
      failed++;
      const contact = await env.DB.prepare('SELECT * FROM advisor_contacts WHERE id=?').bind(row.contact_id).first<AdvisorContactRow>();
      if (contact && !isStop(row) && await apologise(env, deps, contact, row)) apologies++;
    } catch (error) { advisorLog('error', 'advisor_dead_letter_failed', {reason: reason(error)}); }
  }
  batch.ackAll();
  advisorLog('error', 'advisor_dead_letter', {queue: batch.queue, messages: batch.messages.length, failed, apologies});
  return {dead: batch.messages.length, failed, apologies};
}

/**
 * For deployments without ADVISOR_QUEUE (local dev, ENABLE_ADVISOR off): run
 * one stored message through the consumer in a synthetic batch. Nothing
 * retries it, so a turn that asks for a retry (handler error or the hard stop)
 * goes straight to the dead-letter handling: marked failed, apology sent.
 * The caller wraps this in waitUntil.
 */
export async function runInline(env: Env, messageId: string, deps: ConsumerDeps = {}): Promise<AdvisorConsumeResult> {
  let retried = false;
  const message = {id: `inline-${messageId}`, timestamp: new Date(clock(deps)), body: {message_id: messageId}, attempts: 1,
    ack() {}, retry() { retried = true; }} as unknown as QueueMessage;
  const batch = {queue: ADVISOR_QUEUE_NAME, messages: [message], ackAll() {}, retryAll() { retried = true; }} as unknown as MessageBatch<AdvisorMessage>;
  // TA-C4: nothing re-delivers an inline message, so a failed download is final at once.
  // TA-M1: nor can it wait for the media job's public.jpg (derivedWaits 0).
  const result = await consumeAdvisor(batch, env, {mediaRetries: 0, derivedWaits: 0, redelivers: false, ...deps});
  if (retried) {
    const dead = await consumeAdvisorDeadLetters({...batch, queue: ADVISOR_DLQ_NAME} as MessageBatch<AdvisorMessage>, env, deps);
    result.failed += dead.failed; result.sends += dead.apologies;
  }
  return result;
}

/**
 * AGE-6621: before any other text about this message to the same person, its 911 text. `none`: it has none. `out`: the other text
 * may go, also when three such texts may have arrived. `held`: the relay is down. `refused`: tried just now, and not out.
 */
async function dangerFirst(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, inId: string): Promise<{sends: number; state: 'none' | 'out' | 'held' | 'refused'}> {
  const db = env.DB!;
  const help = await db.prepare('SELECT body FROM advisor_messages WHERE id=? AND contact_id=?').bind(await outboundId(inId, DANGER_KEYS[0]), contact.id).first<{body: string}>();
  if (!help) return {sends: 0, state: 'none'};
  try { const said = await sayDanger(env, deps, contact, inId, help.body); return {sends: said.sends, state: said.held ? 'held' : 'out'}; }
  catch (error) {
    advisorLog('error', 'advisor_danger_not_out', {reason: reason(error)});
    return {sends: 0, state: await dangerWaits(db, inId) ? 'refused' : 'out'};
  }
}

/**
 * Before a text that names 911 itself: the message's 911 text. Refused, its claim, held until `until`, and that text may go. If a
 * cron tick or another delivery is sending the 911 text by then, that decides. `refused` without a claim: it is still being sent.
 */
async function dangerOrClaim(env: Env, deps: ConsumerDeps, contact: AdvisorContactRow, inId: string): Promise<{sends: number; state: 'none' | 'out' | 'held' | 'refused'; until: number}> {
  let danger = await dangerFirst(env, deps, contact, inId), sends = danger.sends, until = 0;
  for (let n = 0; n < DANGER_TRIES && danger.state === 'refused' && !(until = await reserveDanger(env.DB!, deps, inId)); n++) {
    danger = await dangerFirst(env, deps, contact, inId);
    sends += danger.sends;
  }
  return {sends, state: danger.state, until};
}

export interface ReleaseResult {released: number; failed: number; aged: number; skipped: string | null}

/**
 * Held outbound messages (01 § idempotency): run by the cron on every tick.
 * Rows held for more than 6 hours become 'failed' first (the welcome only once
 * the person has no newer message either: an answer may wait behind it), and rows still
 * 'sending' after their sender's time ran out 'unknown'. Then, unless the
 * relay is still down and outbound still goes through BlueBubbles, or
 * ADVISOR_REPLIES_ENABLED is off, up to 50
 * held rows are sent, oldest first, through the contact's current adapter
 * (so after the owner sets ADVISOR_CHANNEL=twilio they go through Twilio; the
 * switch is never automatic). Each row is claimed held -> sending first, so
 * two ticks never send one twice. A stopped or blocked contact's rows fail.
 * The 911 text goes before the other rows of its message (dangerFirst), and
 * the welcome before every later row of its person: while another worker is
 * sending it this one waits, and claimRow refuses a row that would pass it.
 */
export async function releaseHeld(env: Env, deps: ConsumerDeps = {}, now: number = clock(deps)): Promise<ReleaseResult> {
  const out: ReleaseResult = {released: 0, failed: 0, aged: 0, skipped: null};
  if (!env.DB) { out.skipped = 'no-db'; return out; }
  const db = env.DB, cutoff = new Date(now - HOLD_MAX_MS).toISOString();
  const aged = await db.prepare(`UPDATE advisor_messages SET status='failed',error='held-expired' WHERE direction='out' AND status='held' AND created_at<?
    AND NOT (intent IS 'welcome' AND EXISTS (SELECT 1 FROM advisor_messages o WHERE o.contact_id=advisor_messages.contact_id AND o.created_at>=?))`).bind(cutoff, cutoff).run();
  out.aged = aged.meta.changes ?? 0;
  if (out.aged) advisorLog('warn', 'advisor_held_expired', {count: out.aged});
  // Its sent_at is the mark of a handover nobody finished (channels/claim.ts), not a time it was sent.
  await db.prepare("UPDATE advisor_messages SET status='unknown',error='interrupted',sent_at=NULL WHERE direction='out' AND status='sending' AND (send_until IS NULL OR send_until<?)")
    .bind(isoAt(now - SEND_SKEW_MS)).run();
  if (textingHeld(env)) { out.skipped = 'private-preview'; return out; }   // slice P2: held texts wait (and age out) during the preview
  if (!advisorSettings(env).repliesEnabled) { out.skipped = 'replies-off'; return out; }   // the soft switch stops these too (AGE-6621)
  if (advisorSettings(env).channel === 'bluebubbles' && (await relayState(env))?.state === 'down') { out.skipped = 'relay-down'; return out; }
  const rows = (await db.prepare("SELECT * FROM advisor_messages WHERE direction='out' AND status='held' ORDER BY created_at,rowid LIMIT ?").bind(RELEASE_BATCH).all<AdvisorMessageRow>()).results;
  const runDeps: ConsumerDeps = {...deps, now: () => now};
  const waiting = new Set<string>();   // messages whose 911 text is not out after this tick's tries
  let first = true;
  for (const row of rows) {
    const contact = await db.prepare('SELECT * FROM advisor_contacts WHERE id=?').bind(row.contact_id).first<AdvisorContactRow>();
    if (contact?.status === 'active' && row.in_reply_to) {
      const message = `${contact.id} ${row.in_reply_to}`;
      if (waiting.has(message)) continue;
      const said = await dangerFirst(env, deps, contact, row.in_reply_to);
      out.released += said.sends;
      if (said.sends) first = false;
      if (said.state === 'refused') await holdRefused(db, row.in_reply_to);   // also when texts go through Twilio by now
      if (said.state === 'held' || said.state === 'refused') { waiting.add(message); continue; }
      await othersSent(db, deps, contact.id);
    }
    const until = clock(deps) + SEND_MS;
    if (!await claimRow(db, deps, row.id, 'held', until)) continue;     // another tick took it, it is the 911 text, just sent, another apology covers it, or the welcome is not out
    if (!contact || contact.status !== 'active') {
      await recordResult(db, runDeps, row.id, {providerId: null, status: 'failed', error: contact ? contact.status : 'no-contact'}, until); out.failed++; continue;
    }
    if (!first) await sleep(deps, CHUNK_GAP_MS);
    first = false;
    let mediaKeys: string[] | undefined;
    try { const keys = row.media_json ? JSON.parse(row.media_json) : null; if (Array.isArray(keys)) mediaKeys = keys.filter((k): k is string => typeof k === 'string'); } catch { mediaKeys = undefined; }
    const result = await deliver(env, deps, contact, channelOf(env, deps, contact), {id: row.id, ...(row.body != null ? {text: row.body} : {}), ...(mediaKeys?.length ? {mediaKeys} : {})}, until);
    if (result.status === 'failed' && result.error === 'status-unread') {   // nothing went out and no turn tries it again: the next tick does
      await db.prepare("UPDATE advisor_messages SET status='held',error=?,sent_at=NULL,send_until=NULL WHERE id=? AND send_until=?").bind(result.error, row.id, isoAt(until)).run();
      continue;
    }
    if (await recordResult(db, runDeps, row.id, result, until)) out.released++; else out.failed++;
  }
  if (rows.length || out.aged) advisorLog('info', 'advisor_held_release', {...out});
  return out;
}
