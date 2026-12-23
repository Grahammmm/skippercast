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
 * SQL condition on the operator `o`: he said yes in writing to a page, and has not taken it back (K-17, K-26). All of it must be on record,
 * and whatever is unclear is a no: the status, a scope that is a list with `profile` in it, `written_on` (a real day, not after the day it was
 * recorded, itself a real one), `written_how`, and who recorded it. Which boats he meant stands on the boats (hasPageSql). The admin form
 * (server/fleet/admin/operators.ts) writes them.
 */
const writtenYesSql = (o: string): string => { const day = `json_extract(${o}.consent_scope_json,'$.written_on')`, recorded = `substr(${o}.consent_recorded_at,1,10)`; return `${o}.consent_status IN (${listed(YES_STATUSES)}) AND ${o}.consent_revoked_at IS NULL
  AND trim(${o}.consent_recorded_by,' '||char(9,10,13))<>'' AND date(${recorded})=${recorded}
  AND CASE WHEN json_valid(${o}.consent_scope_json) THEN ${day} GLOB '20[0-9][0-9]-[01][0-9]-[0-3][0-9]' AND date(${day})=${day} AND ${day}<=${recorded}
    AND json_extract(${o}.consent_scope_json,'$.written_how') IN (${listed(WRITTEN_HOW)})
    AND json_type(${o}.consent_scope_json,'$.scope')='array' AND EXISTS (SELECT 1 FROM json_each(${o}.consent_scope_json,'$.scope') WHERE value='profile') END`; };

/**
 * SQL: this vessel `v` has a public page now. The one rule for it (K-26). The page, its form, its links, its pictures, the sitemap, the texts
 * and the admin's screens all ask this and decide nothing themselves. The boat may be shown, its owner's written yes stands, and that owner's
 * paper names this boat: `page_yes_operator_id` is the owner it has now. So a boat he gets later has no page, nor has one that he sells on.
 */
export const hasPageSql = (v = 'v'): string => `(${publicVesselSql(v)} AND EXISTS (SELECT 1 FROM fleet_operators o WHERE o.id=${v}.operator_id AND o.id=${v}.page_yes_operator_id AND ${writtenYesSql('o')}))`;

/** SQL for each write of `operator_id` to fleet_vessels: a boat that goes to another owner leaves the paper of the old one behind, also when it comes back. `next`: the new owner. */
export const yesAfterMoveSql = (next: string): string => `page_yes_operator_id=CASE WHEN ${next}<>fleet_vessels.page_yes_operator_id THEN NULL ELSE fleet_vessels.page_yes_operator_id END`;

/** True when this registry vessel has a public page now. */
export const hasPage = async (db: D1Database, vesselId: string): Promise<boolean> =>
  Boolean(await db.prepare(`SELECT 1 AS yes FROM fleet_vessels v WHERE v.id=? AND ${hasPageSql()}`).bind(vesselId).first());

/** SQL: the texting boat `b` (advisor_boats) has its page at its own address now. */
export const textingPageSql = (b = 'b'): string => `(${b}.status='verified' AND EXISTS (SELECT 1 FROM fleet_vessels v WHERE v.id=${b}.fleet_vessel_id AND ${hasPageSql()}))`;

/**
 * SQL: the texting boat `b` may be named in answers and posts. Its skipper texts us his reports for that, so it needs no page; but a boat that
 * we hid, or that somebody asked us to remove, is named nowhere.
 */
const CLOSED = "(v.profile_status='hidden' OR v.removal_requested_at IS NOT NULL)";
export const mayNameSql = (b = 'b'): string => `NOT EXISTS (SELECT 1 FROM fleet_vessels v WHERE v.id=${b}.fleet_vessel_id AND ${CLOSED})`;
/** Only the words of a text, without accents, capitals or signs. */
const plainWords = (text: string): string => ` ${text.replace(/\\[nrt]/g, ' ').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
/**
 * Asks whether words that were saved at `at` for a port or region name a boat of it that was hidden or removed since. Words made after that
 * don't count: they were made without it, and a boat can be called like a fish.
 */
export async function closedNames(db: D1Database): Promise<(words: string, at: string, place: {port?: string; region?: string}) => boolean> {
  const boats = (await db.prepare(`SELECT b.name,b.port,b.region,v.updated_at AS at FROM advisor_boats b JOIN fleet_vessels v ON v.id=b.fleet_vessel_id WHERE ${CLOSED}`).all<{name: string; port: string; region: string; at: string}>()).results
    .map(b => ({...b, name: plainWords(b.name), at: Date.parse(b.at)}));
  return (words, at, {port, region}) => {
    const near = boats.filter(b => (port === undefined || b.port === port) && (region === undefined || b.region === region) && b.name.trim() && !(b.at < Date.parse(at))), text = near.length ? plainWords(words) : '';
    return near.some(b => text.includes(b.name));
  };
}

/**
 * SQL: a picture of the texting boat with this id is not served. A boat that stands in the registry has its pictures shown while it has a page, or while
 * its owner's own yes to photos (by text, advisor/social) stands; neither when the boat may not be shown, or he said no or took a yes back. A page he gives up
 * for a narrower yes doesn't take the photos with it. A boat that is not in the registry never has a page; its pictures follow that yes alone,
 * as those of no boat do.
 */
export const pictureClosedSql = (boatId: string): string => `EXISTS (SELECT 1 FROM advisor_boats b WHERE b.id=${boatId} AND b.fleet_vessel_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM fleet_vessels v LEFT JOIN fleet_operators p ON p.id=v.operator_id WHERE v.id=b.fleet_vessel_id AND b.consent_revoked_at IS NULL AND (${hasPageSql()} OR ${publicVesselSql('v')}
    AND b.consent_photos_at IS NOT NULL AND p.consent_revoked_at IS NULL AND COALESCE(p.consent_status,'')<>'declined')))`;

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
