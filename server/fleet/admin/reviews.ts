// The fleet review queue for the admin (docs/plans/charter-fleet/design.md § 5, § 7,
// § 12, § 13; CF-30). Mounted in routes/admin.ts behind requireUser and requireAdmin;
// the FLEET_ENABLED gate (routes/fleet.ts) runs first.
//
//   GET  /api/admin/fleet/reviews       ?region= &status=open|decided|dismissed|all &kind= &cursor=   newest first, 50 a page
//   POST /api/admin/fleet/reviews/:id   {action, vessel_id?, mmsi?, vessel_class?, status?, note?}
//
// A decision closes an open review (status 'decided', or 'dismissed' for `dismiss`)
// and records decision_json, decided_by and decided_at; the job snapshot returns it,
// so the resolver assigns that candidate as decided and never re-asks (§ 7 step 2).
// decision_json is canonical JSON {action, vessel_id?, boat_id?, mmsi?, vessel_class?,
// status?, note?, fact_ids?}. Actions, and the kinds they decide:
//
//   same-vessel   merge, advisor-link   the candidate is vessel_id. For advisor-link the
//                                       review's subject_id is the advisor boat, and the
//                                       decision sets advisor_boats.fleet_vessel_id (D5).
//   new-vessel    merge                 the candidate is a vessel of its own
//   set-mmsi      mmsi                  admin fact + pin for mmsi on vessel_id
//   reject-mmsi   mmsi                  the proposed MMSI is not this vessel's (decision only)
//   set-class     class                 admin fact + pin for vessel_class
//   set-status    vanished, scope, change   admin fact + pin for status (mark vanished:
//                                       inactive; mark active: active; out of scope: excluded)
//   confirm       acknowledge a change or fact conflict, or approve one exact profile for later import
//   dismiss       every kind            status 'dismissed'
//
// vessel_id defaults to proposal_json.vessel_id, then (except advisor-link) the review's
// subject_id; mmsi to candidate_json.mmsi; vessel_class to proposal_json.vessel_class.
// Fact writes require the stored decision. Advisor links run first while the review
// is open, and the decision then requires the requested link in the same batch.
// Repeating the stored decision answers {review, repeated: true}; a different one on a
// closed review is a conflict.
import {canonicalJson} from '../ids.ts';
import type {JsonValue} from '../ids.ts';
import {FLEET_ENUMS} from '../registry.ts';
import type {AdminOutcome} from '../../advisor/admin/skippers.ts';
import {adminFactId, editStatements, linkStatements, readablePins, vesselRow} from './vessels.ts';
import type {Guard} from './vessels.ts';

type SqlValue = string | number | null;
const HEX32 = /^[0-9a-f]{32}$/;
const REGION = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const REVIEW_PAGE = 50;
export const FLEET_REVIEW_STATUSES = ['open', 'decided', 'dismissed'] as const;
export const FLEET_ACTIONS = ['same-vessel', 'new-vessel', 'set-mmsi', 'reject-mmsi', 'set-class', 'set-status', 'confirm', 'dismiss'] as const;
export type FleetAction = typeof FLEET_ACTIONS[number];
/** The actions each review kind accepts (dismiss: every kind). */
export const ACTIONS_BY_KIND: Record<string, readonly FleetAction[]> = {
  'merge': ['same-vessel', 'new-vessel', 'dismiss'],
  'advisor-link': ['same-vessel', 'dismiss'],
  'mmsi': ['set-mmsi', 'reject-mmsi', 'dismiss'],
  'class': ['set-class', 'dismiss'],
  'vanished': ['set-status', 'dismiss'],
  'scope': ['set-status', 'dismiss'],
  'change': ['confirm', 'set-status', 'dismiss'],
  'fact-conflict': ['confirm', 'dismiss'],
  'profile-import': ['confirm', 'dismiss'],
};
const MAX_NOTE = 2000;

interface ReviewRow {id: string; region: string; kind: string; subject_id: string | null; candidate_json: string | null; proposal_json: string | null;
  score: number | null; status: string; decision_json: string | null; decided_by: string | null; decided_at: string | null; opened_at: string; run_id: string | null}

const parse = (text: string | null): unknown => { if (text === null) return null; try { return JSON.parse(text); } catch { return null; } };
const view = <T extends ReviewRow>({candidate_json, proposal_json, decision_json, ...r}: T) =>
  ({...r, candidate: parse(candidate_json), proposal: parse(proposal_json), decision: parse(decision_json)});

// ---- list -------------------------------------------------------------------------
const CURSOR = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)\|([0-9a-f]{32})$/;

/** GET /api/admin/fleet/reviews: newest first, with the subject vessel's name and slug where the subject is a vessel. */
export async function listFleetReviews(db: D1Database, q: {region?: string; status?: string; kind?: string; cursor?: string},
  kinds?: readonly string[]): Promise<{reviews: unknown[]; next: string | null} | {error: string}> {
  const where: string[] = [], args: SqlValue[] = [], status = q.status || 'open';
  if (status !== 'all') {
    if (!(FLEET_REVIEW_STATUSES as readonly string[]).includes(status)) return {error: 'unknown status'};
    where.push('r.status=?'); args.push(status);
  }
  if (q.kind) { if (!(FLEET_ENUMS.reviewKind as readonly string[]).includes(q.kind)) return {error: 'unknown kind'}; where.push('r.kind=?'); args.push(q.kind); }
  if (kinds) { where.push(`r.kind IN (${kinds.map(() => '?').join(',')})`); args.push(...kinds); }   // kinds: never empty
  if (q.region) { if (!REGION.test(q.region)) return {error: 'invalid region'}; where.push('r.region=?'); args.push(q.region); }
  if (q.cursor) {
    const m = CURSOR.exec(q.cursor);
    if (!m) return {error: 'invalid cursor'};
    where.push('(r.opened_at<? OR (r.opened_at=? AND r.id>?))'); args.push(m[1]!, m[1]!, m[2]!);
  }
  const rows = (await db.prepare(`SELECT r.*, v.name AS subject_name, v.slug AS subject_slug FROM fleet_reviews r
    LEFT JOIN fleet_vessels v ON v.id=r.subject_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY r.opened_at DESC, r.id LIMIT ?`).bind(...args, REVIEW_PAGE + 1).all<ReviewRow & {subject_name: string | null; subject_slug: string | null}>()).results;
  const page = rows.slice(0, REVIEW_PAGE), last = page[page.length - 1];
  return {
    reviews: page.map(r => ({...view(r), actions: r.status === 'open' ? ACTIONS_BY_KIND[r.kind] ?? ['dismiss'] : []})),
    next: rows.length > REVIEW_PAGE && last ? `${last.opened_at}|${last.id}` : null,
  };
}

// ---- decide -----------------------------------------------------------------------
export interface DecisionInput {action?: unknown; vessel_id?: unknown; mmsi?: unknown; vessel_class?: unknown; status?: unknown; note?: unknown}
const INPUT_KEYS = ['action', 'vessel_id', 'mmsi', 'vessel_class', 'status', 'note'];
const field = (json: unknown, key: string): unknown => json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>)[key] : undefined;

/** How a decision may touch its vessel. `unlisted`: only while the vessel is not profile_status 'listed' (agent decisions).
 * `explicit`: the decision names every vessel_id, mmsi and vessel_class it uses (undefined or null is not a name, and
 * no fallback is evaluated); none is filled from the review's
 * proposal, candidate or subject (agent decisions: the reviewer approved exactly the decision it saw). */
export interface DecideOptions {unlisted?: true; explicit?: true}
const LISTED_IS_ADMIN = 'a decision on a listed vessel is decided by an admin only (it can change a public profile)';
const NAMED = (key: string) => `${key}: an agent decision names it; nothing is taken from the review's proposal`;

/** POST /api/admin/fleet/reviews/:id. */
export async function decideFleetReview(db: D1Database, id: string, input: DecisionInput, by: string, now: string,
  options: DecideOptions = {}): Promise<AdminOutcome<{review: unknown; repeated?: true}>> {
  if (!HEX32.test(id)) return {status: 'not-found'};
  const review = await db.prepare('SELECT * FROM fleet_reviews WHERE id=?').bind(id).first<ReviewRow>();
  if (!review) return {status: 'not-found'};
  for (const key of Object.keys(input)) if (!INPUT_KEYS.includes(key)) return {status: 'invalid', error: `unknown field: ${key}`};
  const action = input.action as FleetAction;
  if (!(FLEET_ACTIONS as readonly unknown[]).includes(action)) return {status: 'invalid', error: `action must be one of ${FLEET_ACTIONS.join(', ')}`};
  if (!(ACTIONS_BY_KIND[review.kind] ?? ['dismiss']).includes(action)) return {status: 'invalid', error: `${action} does not decide a ${review.kind} review`};
  if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > MAX_NOTE)) return {status: 'invalid', error: 'note: at most 2000 characters'};
  if (!ISO.test(now)) throw Error('now must be Date#toISOString');

  const candidate = parse(review.candidate_json), proposal = parse(review.proposal_json);
  const decision: Record<string, JsonValue> = {action};
  const needsVessel = ['same-vessel', 'set-mmsi', 'set-class', 'set-status'].includes(action) || (action === 'reject-mmsi' && review.subject_id !== null);
  let vesselId: string | null = null, vesselPins: string | null = null;
  if (needsVessel) {
    if (options.explicit && input.vessel_id == null) return {status: 'invalid', error: NAMED('vessel_id')};
    const given = options.explicit ? input.vessel_id
      : input.vessel_id ?? field(proposal, 'vessel_id') ?? (review.kind !== 'advisor-link' ? review.subject_id : undefined);
    if (typeof given !== 'string' || !HEX32.test(given)) return {status: 'invalid', error: 'vessel_id: missing or invalid'};
    const vessel = await vesselRow(db, given);
    if (!vessel || vessel.region !== review.region) return {status: 'invalid', error: 'vessel_id: unknown vessel in this region'};
    if (options.unlisted && action !== 'reject-mmsi' && vessel.profile_status === 'listed') return {status: 'invalid', error: LISTED_IS_ADMIN};
    vesselId = given; vesselPins = vessel.pinned_json; decision.vessel_id = given;
  } else if (input.vessel_id !== undefined) return {status: 'invalid', error: `vessel_id: not used by ${action}`};

  const cols: Record<string, SqlValue> = {};
  if (action === 'set-mmsi' || action === 'reject-mmsi') {
    if (options.explicit && input.mmsi == null) return {status: 'invalid', error: NAMED('mmsi')};
    const mmsi = options.explicit ? input.mmsi : input.mmsi ?? field(candidate, 'mmsi');
    if (typeof mmsi !== 'string' || !/^\d{9}$/.test(mmsi)) return {status: 'invalid', error: 'mmsi: missing or not 9 digits'};
    decision.mmsi = mmsi;
    if (action === 'set-mmsi') cols.mmsi = mmsi;
  } else if (input.mmsi !== undefined) return {status: 'invalid', error: `mmsi: not used by ${action}`};
  if (action === 'set-class') {
    if (options.explicit && input.vessel_class == null) return {status: 'invalid', error: NAMED('vessel_class')};
    const cls = options.explicit ? input.vessel_class : input.vessel_class ?? field(proposal, 'vessel_class');
    if (typeof cls !== 'string' || !(FLEET_ENUMS.vesselClass as readonly string[]).includes(cls)) return {status: 'invalid', error: `vessel_class: not one of ${FLEET_ENUMS.vesselClass.join(', ')}`};
    decision.vessel_class = cls; cols.vessel_class = cls;
  } else if (input.vessel_class !== undefined) return {status: 'invalid', error: `vessel_class: not used by ${action}`};
  if (action === 'set-status') {
    if (typeof input.status !== 'string' || !(FLEET_ENUMS.vesselStatus as readonly string[]).includes(input.status)) return {status: 'invalid', error: `status: not one of ${FLEET_ENUMS.vesselStatus.join(', ')}`};
    decision.status = input.status; cols.status = input.status;
  } else if (input.status !== undefined) return {status: 'invalid', error: `status: not used by ${action}`};
  let boatId: string | null = null;
  if (review.kind === 'advisor-link' && action === 'same-vessel') { boatId = review.subject_id; decision.boat_id = boatId; }
  if (input.note) decision.note = input.note as string;

  // A closed review: the same decision again is a repeat, anything else a conflict.
  const essence = (d: unknown) => { const {note: _n, fact_ids: _f, ...rest} = (d ?? {}) as Record<string, JsonValue>; return canonicalJson(rest); };
  if (review.status !== 'open') {
    if (essence(parse(review.decision_json)) === essence(decision)) return {status: 'ok', value: {review: view(review), repeated: true}};
    return {status: 'conflict', error: `review already ${review.status}`};
  }

  if (Object.keys(cols).length && !readablePins(vesselPins!)) return {status: 'conflict', error: 'pinned_json is unreadable; repair it before deciding'};
  // Every write after the review update runs only if this exact decision is the stored one (same admin, time and
  // decision_json), so two different decisions made at the same instant cannot both apply. The fact ids are
  // deterministic, so the decision names them before anything is written.
  if (Object.keys(cols).length)
    decision.fact_ids = await Promise.all(Object.keys(cols).map(col => adminFactId(vesselId!, col, cols[col] as JsonValue, by)));
  const decisionJson = canonicalJson(decision);
  const guard: Guard = {sql: 'EXISTS (SELECT 1 FROM fleet_reviews WHERE id=? AND decided_by=? AND decided_at=? AND decision_json=?)', args: [id, by, now, decisionJson]};
  const writes: D1PreparedStatement[] = [];
  if (Object.keys(cols).length) writes.push(...(await editStatements(db, vesselId!, cols, cols as Record<string, JsonValue>, by, now, guard)).statements);
  const linkWrites: D1PreparedStatement[] = [];
  let linkRequired = '';
  const linkArgs: SqlValue[] = [];
  if (review.kind === 'advisor-link' && action === 'same-vessel') {
    const open: Guard = {sql: "EXISTS (SELECT 1 FROM fleet_reviews WHERE id=? AND status='open')", args: [id]};
    const link = await linkStatements(db, vesselId!, boatId, false, now, open);
    if ('status' in link) return link.status === 'not-found' ? {status: 'not-found'} : {status: link.status, error: link.error};
    linkWrites.push(...link.statements);
    // A zero-row link write is fine only when the requested pair is already linked.
    linkRequired = ' AND EXISTS (SELECT 1 FROM advisor_boats WHERE id=? AND fleet_vessel_id=?)';
    linkArgs.push(boatId, vesselId);
  }
  // An unlisted-only decision applies only if its vessel is still not listed when the review row is written (every
  // other write of the decision is guarded by that row), so a listing made meanwhile cannot be changed by it.
  const unlistedRequired = options.unlisted && vesselId !== null && action !== 'reject-mmsi'
    ? " AND NOT EXISTS (SELECT 1 FROM fleet_vessels WHERE id=? AND profile_status='listed')" : '';
  if (unlistedRequired) linkArgs.push(vesselId);
  const status = action === 'dismiss' ? 'dismissed' : 'decided';
  const results = await db.batch([
    ...linkWrites,
    db.prepare(`UPDATE fleet_reviews SET status=?,decision_json=?,decided_by=?,decided_at=? WHERE id=? AND status='open'${linkRequired}${unlistedRequired}`)
      .bind(status, decisionJson, by, now, id, ...linkArgs),
    ...writes,
  ]);
  if (!(results[linkWrites.length]?.meta.changes)) {
    const stored = await db.prepare('SELECT * FROM fleet_reviews WHERE id=?').bind(id).first<ReviewRow>();
    if (stored && essence(parse(stored.decision_json)) === essence(decision)) return {status: 'ok', value: {review: view(stored), repeated: true}};
    if (unlistedRequired && stored?.status === 'open') return {status: 'invalid', error: LISTED_IS_ADMIN};
    if (linkRequired && stored?.status === 'open') return {status: 'conflict', error: 'the link changed while saving; reload and retry'};
    return {status: 'conflict', error: `review already ${stored?.status ?? 'closed'}`};
  }
  const stored = await db.prepare('SELECT * FROM fleet_reviews WHERE id=?').bind(id).first<ReviewRow>();
  return {status: 'ok', value: {review: view(stored!)}};
}

// ---- agent decisions (G delegated 2026-11-28; public #3879) ----------------------------
/** The kinds a reviewer agent may decide through the job route. advisor-link (and anything not listed) stays
 * the admin's; consent, listing, removal and outreach are not decisions of this queue at all. */
export const AGENT_REVIEW_KINDS: readonly string[] = ['merge', 'mmsi', 'class', 'fact-conflict', 'change', 'vanished', 'scope'];
/** decided_by (and the admin-fact provenance) of an agent decision: `<tag>:agent:<approver>`. */
export const AGENT_DECIDED_BY = 'agent (G delegated 2026-11-28)';
const AGENT = /^agent:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const AGENT_KEYS = ['id', 'proposer', 'approver', 'decision'];

/**
 * GET /api/fleet/jobs/reviews/open?region=<id>[&cursor=] (the private registry data jobs, routes/fleet.ts): the
 * region's OPEN reviews of the AGENT_REVIEW_KINDS only, in the admin list's shape and order, so a proposing agent
 * can prepare decisions for independent review. Profile imports and advisor links stay with admins. The
 * region is required: one region's queue at a time.
 */
export async function listAgentFleetReviews(db: D1Database, region: string | undefined, cursor: string | undefined):
  Promise<{reviews: unknown[]; next: string | null} | {error: string}> {
  if (!region) return {error: 'region is required'};
  return listFleetReviews(db, {region, status: 'open', cursor}, AGENT_REVIEW_KINDS);
}

/**
 * POST /api/fleet/jobs/reviews/decide (the review-decision job only, routes/fleet.ts): `{id, proposer:
 * "agent:<name>", approver: "agent:<other>", decision: {action, vessel_id?, mmsi?, vessel_class?, status?,
 * note?}}`. Refuses an agent deciding its own proposal and every kind outside AGENT_REVIEW_KINDS before any
 * write, then decides through decideFleetReview itself (same validation, same guarded writes), recorded as
 * decided_by `agent (G delegated 2026-11-28):agent:<approver>`, so each one is distinguishable and an admin can
 * reverse it like any decision. set-mmsi pins the MMSI only; promotion to WATCHED keeps its own gate.
 * A decision that writes to or merges into a vessel whose profile is listed (same-vessel, set-mmsi, set-class,
 * set-status) is refused: its status and class are part of the public profile, so those stay the admin's.
 * The decision names every vessel_id, mmsi and vessel_class it uses (`explicit`): nothing is filled from the
 * review's proposal, candidate or subject, so the stored decision is exactly the one the reviewer approved. A
 * reject-mmsi on a review without a subject vessel stays vessel-less.
 */
export async function decideAgentFleetReview(db: D1Database, input: Record<string, unknown>, now: string):
  Promise<AdminOutcome<{review: unknown; repeated?: true}>> {
  for (const key of Object.keys(input)) if (!AGENT_KEYS.includes(key)) return {status: 'invalid', error: `unknown field: ${key}`};
  const {id, proposer, approver, decision} = input;
  if (!(typeof proposer === 'string' && AGENT.test(proposer) && typeof approver === 'string' && AGENT.test(approver)))
    return {status: 'invalid', error: 'proposer and approver must be agent:<name>'};
  if (proposer === approver) return {status: 'invalid', error: 'the approver must be a different agent from the proposer'};
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return {status: 'invalid', error: 'decision must be an object'};
  if (typeof id !== 'string' || !HEX32.test(id)) return {status: 'not-found'};
  const review = await db.prepare('SELECT kind FROM fleet_reviews WHERE id=?').bind(id).first<{kind: string}>();
  if (!review) return {status: 'not-found'};
  if (!AGENT_REVIEW_KINDS.includes(review.kind)) return {status: 'invalid', error: `a ${review.kind} review is decided by an admin only`};
  return decideFleetReview(db, id, decision as DecisionInput, `${AGENT_DECIDED_BY}:${approver}`, now, {unlisted: true, explicit: true});
}
