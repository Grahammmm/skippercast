// Texts we start (docs/legal/threat-model.md § 9.3, hardening): the web
// phone-link code, a crew invitation and the admin's skipper invite go to a
// number the requester typed. Every one passes this guard first, so the
// advisor cannot be used to text strangers in bulk (spam reports put the
// number and its Apple Account at risk, § 9.9):
//
//   refused  a stopped or blocked contact (STOP means no outbound of any kind)
//   cold     an invitation to a number that has never texted us, unless ADVISOR_COLD_INVITES is "true":
//            nobody but the person can agree to be texted. A link code is asked for by the visitor.
//            consumer.ts deliver() checks it again for every text, right before the send.
//   recipient  at most 2 a day and 5 in any 7 days to one number (by phone_hash), whoever asks
//   origin   per requester a day: 3 link codes per web visitor, 10 crew invitations per
//            skipper, 20 skipper invites per admin
//   ip       per client address a day (web only, hashed): 5
//   global   ADVISOR_GLOBAL_DAILY_COLD (default 50) a day to numbers that have never
//            texted us (hasTexted)
//
// Before this guard, each entry point accepts only contacts.ts textableNumber():
// no Caribbean or Atlantic +1 country and no non-geographic service code.
//
// Counts live in request_limits (the routes/boat.ts idiom) as one row per key
// and UTC day; the 7-day count sums the last seven. checkOutbound reads only;
// the caller commits the counts right before it sends, so a refusal later in
// its own checks spends nothing. commit() counts and re-reads in one batch (one
// transaction) and, if requests raced past the check and ours went over a cap,
// takes its counts back and returns false (no text). A request that reads while
// a loser has not yet taken its counts back is refused too: it fails closed.
// Callers never tell the requester why a text
// did not go out, so the answer never says whether a number is known to us.
import type {AdvisorSettings} from './types.ts';

export type OutboundKind = 'link_code' | 'crew_invite' | 'admin_invite';
export const RECIPIENT_PER_DAY = 2;
export const RECIPIENT_PER_WEEK = 5;
export const ORIGIN_PER_DAY: Readonly<Record<OutboundKind, number>> = Object.freeze({link_code: 3, crew_invite: 10, admin_invite: 20});
export const IP_PER_DAY = 5;
const DAY = 86400000;
const KEEP_DAYS = 8;     // request_limits rows outlive the 7-day window

export interface OutboundRequest {
  kind: OutboundKind;
  recipientHash: string;            // advisor_contacts.phone_hash of the number
  origin: string;                   // who asked: the web contact, the skipper's contact or the admin's users.id
  ipHash?: string | null;           // the web visitor's hashed address (web only)
  now: number;
}
export type OutboundRefusal = 'stopped' | 'cold' | 'recipient' | 'origin' | 'ip' | 'global' | 'race';
export type OutboundVerdict = {ok: false; reason: OutboundRefusal} | {ok: true; cold: boolean; commit: () => Promise<boolean>};

const day = (now: number): number => Math.floor(now / DAY);
export const recipientKey = (hash: string, d: number): string => `advisor-out:to:${hash}:${d}`;
const originKey = (kind: OutboundKind, origin: string, d: number): string => `advisor-out:from:${kind}:${origin}:${d}`;
const ipKey = (ipHash: string, d: number): string => `advisor-out:ip:${ipHash}:${d}`;
export const coldKey = (d: number): string => `global:advisor-cold:${d}`;

async function counts(db: D1Database, ids: string[]): Promise<Map<string, number>> {
  const rows = (await db.prepare(`SELECT id,count FROM request_limits WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all<{id: string; count: number}>()).results;
  return new Map(rows.map(r => [r.id, r.count]));
}

/**
 * Whether this person has ever texted us. A stored contact does not show it: a web visitor makes one by typing a number, and
 * linking a browser moves its chat messages to it (AGE-6621). The rows outlive retention, which clears only their text.
 */
export const hasTexted = async (db: D1Database, contactId: string): Promise<boolean> =>
  Boolean(await db.prepare("SELECT 1 AS x FROM advisor_messages WHERE contact_id=? AND direction='in' AND channel IN ('sms','imessage') LIMIT 1").bind(contactId).first());

/** May we start a text to this number now? Reads only; `commit()` counts it. */
export async function checkOutbound(db: D1Database, settings: Pick<AdvisorSettings, 'globalDailyCold' | 'coldInvites'>, request: OutboundRequest): Promise<OutboundVerdict> {
  const contact = await db.prepare('SELECT id,status FROM advisor_contacts WHERE phone_hash=?').bind(request.recipientHash).first<{id: string; status: string}>();
  if (contact && contact.status !== 'active') return {ok: false, reason: 'stopped'};
  const cold = !contact || !await hasTexted(db, contact.id);
  if (cold && request.kind !== 'link_code' && !settings.coldInvites) return {ok: false, reason: 'cold'};
  const today = day(request.now);
  const week = Array.from({length: 7}, (_, i) => recipientKey(request.recipientHash, today - i));
  const origin = originKey(request.kind, request.origin, today), ip = request.ipHash ? ipKey(request.ipHash, today) : null, global = coldKey(today);
  // `extra` 1: would one more text pass (the check)? 0: did ours, already counted, stay within every cap (the commit)?
  const refusal = (seen: Map<string, number>, extra: number): OutboundRefusal | null => {
    const n = (id: string | null): number => id ? seen.get(id) ?? 0 : 0;
    const over = (count: number, cap: number): boolean => count + extra > cap;
    if (over(n(week[0]!), RECIPIENT_PER_DAY) || over(week.reduce((sum, id) => sum + n(id), 0), RECIPIENT_PER_WEEK)) return 'recipient';
    if (over(n(origin), ORIGIN_PER_DAY[request.kind])) return 'origin';
    if (ip && over(n(ip), IP_PER_DAY)) return 'ip';
    if (cold && over(n(global), settings.globalDailyCold)) return 'global';
    return null;
  };
  const read = [...week, origin, ...(ip ? [ip] : []), global];
  const reason = refusal(await counts(db, read), 1);
  if (reason) return {ok: false, reason};
  const expires = (today + KEEP_DAYS) * 86400;
  const commit = async (): Promise<boolean> => {
    const ids = [week[0]!, origin, ...(ip ? [ip] : []), ...(cold ? [global] : [])];
    const results = await db.batch([...ids.map(id => db.prepare('INSERT INTO request_limits(id,count,expires_at) VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET count=count+1').bind(id, expires)),
      db.prepare(`SELECT id,count FROM request_limits WHERE id IN (${read.map(() => '?').join(',')})`).bind(...read)]);
    const rows = (results.at(-1)?.results ?? []) as {id: string; count: number}[];   // D1 returns the rows; an adapter without them reads as none
    if (!refusal(new Map(rows.map(r => [r.id, r.count])), 0)) return true;
    await db.batch(ids.map(id => db.prepare('UPDATE request_limits SET count=count-1 WHERE id=? AND count>0').bind(id)));
    return false;
  };
  return {ok: true, cold, commit};
}

/**
 * A client address as the guard and the web budget key it: SHA-256 of the
 * address under ADVISOR_PHONE_KEY (so the stored key cannot be reversed by
 * trying every IPv4 address), 32 hex characters. Never logged.
 */
export async function ipHash(secret: string | undefined, ip: string): Promise<string> {
  const bytes = new TextEncoder().encode(`advisor-ip|${secret ?? ''}|${ip}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('');
}
