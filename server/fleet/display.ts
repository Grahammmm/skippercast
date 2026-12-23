// What of the charter fleet registry may be shown in public (docs/plans/charter-fleet/
// design.md § 13, § 17). One place for the rules every public surface shares, so the
// profile (/boats/<slug>), /go/<slug> and later the directory and planner cannot drift:
//
//   - a vessel is public only while `status='active' AND profile_status='listed'` and no
//     removal was ever requested (removal_requested_at stays set when an admin unhides it);
//   - a fact is displayable only when its rights allow display (never `internal-only` or
//     `noaa-planning-only`), its confidence is at least 0.6, it is current (not
//     superseded) and it did not come from AIS (no AIS data on any public page);
//   - a stored link is displayable only when it is a plain https URL (safeTarget) and a
//     displayable fact for that field carries exactly that value (displayableLink; /go/
//     applies it too, so a link whose supporting fact was superseded stops redirecting).
// safeTarget lives here, not in go.ts, so go.ts imports display.ts one way (no import cycle);
// go.ts re-exports it for its other callers.
const MAX_URL = 2048;

/** The stored URL as a redirect target: https, a host, no credentials, bounded; else null. */
export function safeTarget(stored: unknown): URL | null {
  if (typeof stored !== 'string' || !stored || stored.length > MAX_URL) return null;
  const candidate = stored.trim();
  if (/[\u0000-\u001f\u007f]/.test(candidate)) return null;
  let url: URL;
  try { url = new URL(candidate); } catch { return null; }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
  return url;
}

/** Rights compatible with public display; `internal-only` and `noaa-planning-only` are not. */
export const DISPLAY_RIGHTS: readonly string[] = Object.freeze(['public-domain', 'facts-only', 'public-record', 'api-terms']);
export const MIN_DISPLAY_CONFIDENCE = 0.6;
/** Google rating and review count: shown only while the fact is this fresh (design § 5 Retention). */
export const GOOGLE_WINDOW_DAYS = 30;

/** SQL condition on fleet_vessels (columns qualified by `alias` when given) for a vessel that may appear in public. */
export const publicVesselSql = (alias = ''): string => {
  const p = alias ? `${alias}.` : '';
  return `${p}status='active' AND ${p}profile_status='listed' AND ${p}removal_requested_at IS NULL`;
};

/** How a yes can be given in writing. A yes by phone is a note, not one of these. */
export const WRITTEN_HOW = ['letter', 'email', 'text message', 'signed paper'] as const;
/** The consent statuses that are a yes. */
export const YES_STATUSES = ['content-sharing', 'partner'] as const;
const listed = (values: readonly string[]): string => values.map(v => `'${v}'`).join(',');

/**
 * SQL condition on the operator `o`: the owner said yes in writing to a page for the boat, and has not taken it back (K-17, K-26). All of it
 * must be on record: the status, `profile` in the scope, `written_on` (a real day, not after the day it was recorded), `written_how`, and who
 * recorded it. The admin form (server/fleet/admin/operators.ts) writes them.
 */
export const writtenYesSql = (o = 'o'): string => { const day = `json_extract(${o}.consent_scope_json,'$.written_on')`; return `${o}.consent_status IN (${listed(YES_STATUSES)}) AND ${o}.consent_revoked_at IS NULL AND ${o}.consent_recorded_by IS NOT NULL
  AND CASE WHEN json_valid(${o}.consent_scope_json) THEN ${day} GLOB '20[0-9][0-9]-[01][0-9]-[0-3][0-9]' AND date(${day})=${day} AND ${day}<=substr(${o}.consent_recorded_at,1,10)
    AND json_extract(${o}.consent_scope_json,'$.written_how') IN (${listed(WRITTEN_HOW)}) AND EXISTS (SELECT 1 FROM json_each(${o}.consent_scope_json,'$.scope') WHERE value='profile') END`; };

/** SQL: this vessel `v` has a public page now. */
export const hasPageSql = (v = 'v'): string => `(${publicVesselSql(v)} AND EXISTS (SELECT 1 FROM fleet_operators o WHERE o.id=${v}.operator_id AND ${writtenYesSql()}))`;

/** True when the owner of a public registry vessel said yes in writing to its page. For an advisor boat, ask about the vessel it is linked to. */
export async function writtenYes(db: D1Database, vesselId: string | null): Promise<boolean> {
  return vesselId !== null && Boolean(await db.prepare(`SELECT 1 AS yes FROM fleet_vessels v WHERE v.id=? AND ${hasPageSql()}`).bind(vesselId).first());
}

/** SQL: the owner of the texting boat with this id took his yes back, or asked for the page to come down. Then its pictures are not served either. */
export const takenBackSql = (boatId: string): string => `EXISTS (SELECT 1 FROM advisor_boats b JOIN fleet_vessels v ON v.id=b.fleet_vessel_id LEFT JOIN fleet_operators o ON o.id=v.operator_id
  WHERE b.id=${boatId} AND (v.removal_requested_at IS NOT NULL OR o.consent_revoked_at IS NOT NULL))`;

/** Moves with every change to a boat or its owner's yes, so a saved site map never lists a page that has come down. */
export const boatsVersion = async (db: D1Database): Promise<string> =>
  (await db.prepare("SELECT coalesce((SELECT MAX(updated_at) FROM fleet_operators),'')||coalesce((SELECT MAX(updated_at) FROM fleet_vessels),'') AS v").first<{v: string}>())!.v;

/** A fleet vessel slug (fleet_vessels.slug, as /go/ accepts it). */
export const FLEET_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/;

export interface FactRow {
  id: string; field: string; value_json: string; source_url: string; method: string;
  confidence: number; rights: string; retrieved_at: string; superseded_at?: string | null;
}

/** The shared predicate: rights compatible with display, confidence ≥ 0.6, current, not from AIS. */
export function displayableFact(fact: Pick<FactRow, 'rights' | 'confidence' | 'method'> & {superseded_at?: string | null}): boolean {
  return DISPLAY_RIGHTS.includes(fact.rights) && typeof fact.confidence === 'number' && fact.confidence >= MIN_DISPLAY_CONFIDENCE
    && fact.method !== 'ais' && !fact.superseded_at;
}

/** The fact's value, or undefined when value_json does not parse. */
export function factValue(fact: Pick<FactRow, 'value_json'>): unknown {
  try { return JSON.parse(fact.value_json); } catch { return undefined; }
}

/**
 * The shared "displayable link" predicate: `stored` (a fleet_vessels column such as
 * website or booking_url) as a redirect target when it is plain https and a displayable
 * fact for `field` carries the same URL; else null. The profile page and /go/ both use it.
 */
export function displayableLink(stored: unknown, field: string, facts: readonly FactRow[]): URL | null {
  const url = safeTarget(stored);
  if (!url || typeof stored !== 'string') return null;
  return facts.some(f => f.field === field && displayableFact(f) && factValue(f) === stored) ? url : null;
}

/** True while `retrievedAt` is within GOOGLE_WINDOW_DAYS before `now` (and not in the future). */
export function withinGoogleWindow(retrievedAt: string, now: number): boolean {
  const t = Date.parse(retrievedAt);
  return Number.isFinite(t) && t <= now + 5 * 60_000 && now - t <= GOOGLE_WINDOW_DAYS * 86_400_000;
}

/** A claim as the client receives it: rung, count, caveat and, for report claims, the polygons as reported. Nothing else. */
export interface ClaimView {rung: string; count: number; caveat: string; areas: readonly unknown[]}

/** The claims a public surface may carry: report rungs only (no AIS data on any public page). Admin views take every rung. */
export const publicClaims = (claims: readonly ClaimView[]): ClaimView[] =>
  claims.filter(c => c.rung === 'named-report' || c.rung === 'repeated-report')
    .map(({rung, count, caveat, areas}) => ({rung, count, caveat, areas}));
