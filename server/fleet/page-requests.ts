// "Fix or remove" on a boat's page (K-26; PRODUCT-skippercast-paid 15.3, WORKFLOWS S8). The owner asks for a change, or for the page to
// come down; either makes a task due in 24 hours.
//
//   GET|POST /boats/<slug>/fix             on the public page (routes/advisor.ts)
//   GET|POST /admin/drafts/<vessel id>/fix on the draft an admin shows him (routes/advisor.ts)
//   GET  /api/admin/fleet/page-requests            open ones first, the next deadline at the top
//   POST /api/admin/fleet/page-requests/:id        {done} closes one and says what was done
//   POST /api/admin/fleet/vessels/:id/put-back     {why} the page may show again
//
// "Remove" takes the page down in the same batch that opens the task, before anybody has looked: it sets removal_requested_at, which
// every public surface checks (display.ts publicVesselSql). Nothing here sets it back but putBack. It erases nothing (erase.ts does).
//
// Anybody can press it. So a sender has SENDER_DAY requests a day, and the admin sees the town and country and which request of that
// sender's day it was. The network address itself is never stored: the counter's key is a hash with a random value that is replaced
// each day, so a past day's counter can't be tied to an address any more.
import {randomId} from '../advisor/ids.ts';
import {hash} from '../http.ts';
import {hasPageSql} from './display.ts';
import {VESSEL_COLUMNS} from './published.ts';
import type {FleetVesselRow} from './published.ts';
import type {AdminOutcome} from '../advisor/admin/skippers.ts';

const HOUR = 3600e3, DAY = 24 * HOUR;
export const DUE_HOURS = 24, KEEP_DAYS = 90, SENDER_DAY = 5;
export const MAX_WHAT = 2000, MAX_REACH = 200;
const LIST_LIMIT = 200;
const SALT = 'fleet.page-requests.salt';
export const KINDS = ['fix', 'remove'] as const;
export type Kind = typeof KINDS[number];
export interface PageRequest {kind: Kind; what: string; reach: string}
/** What a form still lacks: which choice, what to change, or a text that is too long. */
export type FormFault = 'kind' | 'what' | 'long';
export interface Origin {source: 'page' | 'draft'; place: string | null; sender: number | null}

/** A vessel whether it has a page or not: for the admin's draft alone. */
export const anyVessel = (db: D1Database, id: string): Promise<FleetVesselRow | null> =>
  db.prepare(`SELECT ${VESSEL_COLUMNS} FROM fleet_vessels WHERE id=?`).bind(id).first<FleetVesselRow>();

/** The form as sent, with its first fault. */
export function readForm(fields: URLSearchParams): {form: Omit<PageRequest, 'kind'> & {kind: Kind | null}; fault: FormFault | null} {
  const text = (name: string): string => (fields.get(name) ?? '').trim();
  const asked = text('kind'), kind = KINDS.find(k => k === asked) ?? null, what = text('what'), reach = text('reach');
  const fault = !kind ? 'kind' : what.length > MAX_WHAT || reach.length > MAX_REACH ? 'long' : kind === 'fix' && !what ? 'what' : null;
  return {form: {kind, what, reach}, fault};
}

/** Counts one request of this sender and says which of the day it is. */
export async function countSender(db: D1Database, ip: string, now: number): Promise<number> {
  const day = new Date(now).toISOString().slice(0, 10), fresh = `${day}:${randomId()}`;
  await db.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE substr(job_state.value,1,10)<>?')
    .bind(SALT, fresh, new Date(now).toISOString(), day).run();
  const salt = (await db.prepare('SELECT value FROM job_state WHERE key=?').bind(SALT).first<{value: string}>())!.value;
  const row = await db.prepare('INSERT INTO request_limits(id,count,expires_at) VALUES(?,1,?) ON CONFLICT(id) DO UPDATE SET count=count+1 RETURNING count')
    .bind(await hash(`fleet-page:${salt}:${ip}`), Math.floor((now + DAY) / 1000)).first<{count: number}>();
  return row!.count;
}

/** Opens the task; "remove" also takes the page down, in the same batch. The same request sent twice is one task. From the public page it counts only while there is one: false when it has just gone, and then nothing changes. */
export async function addRequest(db: D1Database, vesselId: string, {kind, what, reach}: PageRequest, {source, place, sender}: Origin, now: number): Promise<boolean> {
  const at = new Date(now).toISOString(), boat = `EXISTS (SELECT 1 FROM fleet_vessels v WHERE v.id=?${source === 'page' ? ` AND ${hasPageSql()}` : ''})`, row = [vesselId, kind, what || null, reach || null];
  const [counts] = await db.batch([
    // Changes nothing: that it finds the boat says the request counts, in the same transaction.
    db.prepare(`UPDATE fleet_vessels SET updated_at=updated_at WHERE id=? AND ${boat}`).bind(vesselId, vesselId),
    db.prepare(`INSERT INTO fleet_page_requests(id,vessel_id,kind,what,reach,source,place,sender_n,created_at,due_at) SELECT ?,?,?,?,?,?,?,?,?,?
      WHERE ${boat} AND NOT EXISTS (SELECT 1 FROM fleet_page_requests WHERE vessel_id=? AND kind=? AND what IS ? AND reach IS ? AND closed_at IS NULL)`)
      .bind(randomId(), ...row, source, place, sender, at, new Date(now + DUE_HOURS * HOUR).toISOString(), vesselId, ...row),
    ...(kind === 'remove' ? [db.prepare(`UPDATE fleet_vessels SET removal_requested_at=COALESCE(removal_requested_at,?),updated_at=? WHERE id=? AND ${boat}`).bind(at, at, vesselId, vesselId)] : []),
  ]);
  return counts!.meta.changes > 0;
}

/** GET /api/admin/fleet/page-requests. `late`: not answered within the 24 hours. */
export async function listRequests(db: D1Database, now: string): Promise<{requests: Record<string, unknown>[]}> {
  const rows = (await db.prepare(`SELECT r.*,v.name,v.operator_id,v.removal_requested_at IS NOT NULL AS page_down,${hasPageSql()} AS has_page FROM fleet_page_requests r JOIN fleet_vessels v ON v.id=r.vessel_id
    ORDER BY r.closed_at IS NOT NULL,CASE WHEN r.closed_at IS NULL THEN r.due_at END,r.closed_at DESC,r.id LIMIT ?`).bind(LIST_LIMIT).all<{due_at: string; closed_at: string | null; page_down: number; has_page: number}>()).results;
  return {requests: rows.map(r => ({...r, page_down: !!r.page_down, has_page: !!r.has_page, late: (r.closed_at ?? now) >= r.due_at}))};
}

const said = (value: unknown): string | null => typeof value === 'string' && value.trim() && value.trim().length <= MAX_WHAT ? value.trim() : null;

/** POST /api/admin/fleet/page-requests/:id {done}. */
export async function closeRequest(db: D1Database, id: string, input: Record<string, unknown>, by: string, now: string): Promise<AdminOutcome<Record<string, unknown>>> {
  const done = said(input.done);
  if (!done || Object.keys(input).length !== 1) return {status: 'invalid', error: `done: say what was done (1-${MAX_WHAT} characters)`};
  const {meta} = await db.prepare('UPDATE fleet_page_requests SET closed_at=?,closed_by=?,outcome=? WHERE id=? AND closed_at IS NULL').bind(now, by, done, id).run();
  if (meta.changes) return {status: 'ok', value: await listRequests(db, now)};
  return await db.prepare('SELECT 1 AS x FROM fleet_page_requests WHERE id=?').bind(id).first() ? {status: 'conflict', error: 'this request is closed already'} : {status: 'not-found'};
}

/** POST /api/admin/fleet/vessels/:id/put-back {why}: the page may show again, if its owner's written yes still stands. */
export async function putBack(db: D1Database, id: string, input: Record<string, unknown>, by: string, now: string): Promise<AdminOutcome<Record<string, unknown>>> {
  const why = said(input.why);
  if (!why || Object.keys(input).length !== 1) return {status: 'invalid', error: `why: say why the page may come back (1-${MAX_WHAT} characters)`};
  const boat = await db.prepare(`SELECT name,operator_id,profile_status,removal_requested_at,EXISTS(SELECT 1 FROM fleet_page_requests r WHERE r.vessel_id=v.id AND r.kind='remove' AND r.closed_at IS NULL) AS asked,
    EXISTS(SELECT 1 FROM fleet_legal_holds h WHERE h.vessel_id=v.id AND h.released_at IS NULL) AS held FROM fleet_vessels v WHERE id=?`).bind(id)
    .first<{name: string; operator_id: string | null; profile_status: string; removal_requested_at: string | null; asked: number; held: number}>();
  if (!boat) return {status: 'not-found'};
  if (!boat.removal_requested_at) return {status: 'conflict', error: 'nobody asked for this page to come down'};
  if (boat.asked) return {status: 'conflict', error: 'a request to remove this page is still open: close it first'};
  if (boat.held || boat.profile_status !== 'listed') return {status: 'conflict', error: 'this boat is hidden for another reason; see its own page here'};
  // Asked again in the write: a legal demand, a hide or a new request can come in between.
  const still = `EXISTS (SELECT 1 FROM fleet_vessels v WHERE v.id=? AND v.removal_requested_at=? AND v.profile_status='listed' AND NOT EXISTS (SELECT 1 FROM fleet_page_requests r WHERE r.vessel_id=v.id AND r.kind='remove' AND r.closed_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM fleet_legal_holds h WHERE h.vessel_id=v.id AND h.released_at IS NULL))`, was = [id, boat.removal_requested_at];
  const done = (await db.batch([
    ...(boat.operator_id ? [db.prepare(`INSERT INTO fleet_outreach(id,operator_id,kind,channel,body,status,created_by,created_at) SELECT ?,?,'note',NULL,?,'logged',?,? WHERE ${still}`)
      .bind(randomId(), boat.operator_id, `${boat.name}: page put back by hand. ${why}`, by, now, ...was)] : []),
    db.prepare(`UPDATE fleet_vessels SET removal_requested_at=NULL,updated_at=? WHERE id=? AND ${still}`).bind(now, id, ...was),
  ])).at(-1)!;
  if (!done.meta.changes) return {status: 'conflict', error: 'something about this boat changed just now: look at it again'};
  return {status: 'ok', value: await listRequests(db, now)};
}

/** The cron: what an owner wrote goes KEEP_DAYS after his request was closed; while a legal demand is on his boat, nothing goes. */
export async function clearClosed(db: D1Database, now: number): Promise<void> {
  await db.prepare('DELETE FROM fleet_page_requests WHERE closed_at<? AND vessel_id NOT IN (SELECT vessel_id FROM fleet_legal_holds WHERE released_at IS NULL)').bind(new Date(now - KEEP_DAYS * DAY).toISOString()).run();
}
