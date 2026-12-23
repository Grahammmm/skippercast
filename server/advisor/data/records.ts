// SkipperCast data API (docs/advisor-data-api.md § Records): the published SkipperCast records
// the Friend's data tools read from D1 (skipper reports, verified boats, the rules table) and
// the built site's search plans through ASSETS. Each endpoint is the one query its caller ran
// before (same columns, filters and order), so nothing changes in behaviour; the callers keep
// their own shaping (an unverified boat is "a boat", counts parsing, staleness).
// Everything here is public on the site: published reports, verified boats, rules and
// published search plans. The Friend's own records (contacts, conversation, the daily answer
// cache) are not SkipperCast data and stay outside the door.
import type {Env} from '../../env.ts';
// TA-I1: only verified boats are listed (05 § Verification); pending and rejected ones never are.
import {VERIFIED} from '../intake/skippers.ts';
import {mayNameSql, textingPageSql} from '../../fleet/display.ts';

/** A published skipper report with its boat (advisor_reports joined to advisor_boats). */
export interface PublishedReportRow {
  id: string; version: number; report_date: string; trip_type: string | null; anglers: number | null; counts_json: string;
  verified: number; notes: string | null; published_at: string | null; boat_name: string; boat_slug: string;
  /** 1 while the boat has a page now (K-26); only then may its link go out. */
  has_page: number;
}

/**
 * A port's published skipper reports dated from..to (YYYY-MM-DD, inclusive), newest first, at
 * most `limit`. Ties on the date break by `order`: 'published' (newest published first,
 * get_port_report) or 'id' (the stable order the day's answer hashes, answers/reports.ts).
 */
export async function publishedReports(db: D1Database, args: {port: string; from: string; to: string; limit: number; order: 'published' | 'id'}): Promise<PublishedReportRow[]> {
  const tie = args.order === 'id' ? 'r.id' : 'r.published_at DESC';
  return (await db.prepare(`SELECT r.id,r.version,r.report_date,r.trip_type,r.anglers,r.counts_json,r.verified,r.notes,r.published_at,b.name AS boat_name,b.slug AS boat_slug,${textingPageSql()} AS has_page
      FROM advisor_reports r JOIN advisor_boats b ON b.id=r.boat_id WHERE r.port=? AND r.status='published' AND r.report_date>=? AND r.report_date<=? AND ${mayNameSql()}
      ORDER BY r.report_date DESC, ${tie} LIMIT ?`).bind(args.port, args.from, args.to, args.limit).all<PublishedReportRow>()).results;
}

/** A verified boat of a port with the date of its latest published report up to `today` (or null). */
export interface VerifiedBoatRow {id: string; slug: string; name: string; landing: string | null; booking_url: string | null; last_report: string | null; has_page: number}

/** A port's verified boats, most recent report first (never ranked), then by name, at most `limit`. */
export async function verifiedBoats(db: D1Database, args: {port: string; today: string; limit: number}): Promise<VerifiedBoatRow[]> {
  return (await db.prepare(`SELECT b.id,b.slug,b.name,b.landing,b.booking_url,${textingPageSql()} AS has_page,
      (SELECT MAX(r.report_date) FROM advisor_reports r WHERE r.boat_id=b.id AND r.status='published' AND r.report_date<=?) AS last_report
      FROM advisor_boats b WHERE b.port=? AND b.status=? AND ${mayNameSql()} ORDER BY last_report IS NULL, last_report DESC, b.name LIMIT ?`)
    .bind(args.today, args.port, VERIFIED, args.limit).all<VerifiedBoatRow>()).results;
}

/** How many verified boats a port has. */
export async function verifiedBoatCount(db: D1Database, port: string): Promise<number> {
  return (await db.prepare(`SELECT COUNT(*) AS n FROM advisor_boats b WHERE b.port=? AND b.status=? AND ${mayNameSql()}`).bind(port, VERIFIED).first<{n: number}>())?.n ?? 0;
}

/** The distinct trip types in these boats' published reports dated since..today, by trip type. */
export async function boatTripTypes(db: D1Database, args: {boatIds: string[]; since: string; today: string}): Promise<{boat_id: string; trip_type: string}[]> {
  if (!args.boatIds.length) return [];
  return (await db.prepare(`SELECT DISTINCT boat_id, trip_type FROM advisor_reports WHERE boat_id IN (${args.boatIds.map(() => '?').join(',')})
      AND status='published' AND report_date>=? AND report_date<=? AND trip_type IS NOT NULL ORDER BY trip_type`)
    .bind(...args.boatIds, args.since, args.today).all<{boat_id: string; trip_type: string}>()).results;
}

/** One advisor_rules row (scripts/advisor/import-rules.mjs, the operator console). */
export interface RuleRow {
  id: string; region: string; jurisdiction: string; species_key: string; species_label: string;
  size_min_in: number | null; size_max_in: number | null; bag_limit: number | null; bag_notes: string | null;
  season_open: string | null; season_close: string | null; depth_limit_ft: number | null; area_notes: string | null; gear_notes: string | null;
  source_name: string; source_url: string; reviewed_at: string; review_due: string; status: 'active' | 'review' | 'retired';
  updated_by: string; updated_at: string;
}

/**
 * The active and review rules (never retired) for these species keys in a region: the region's
 * own rows first, then its jurisdiction's '*' rows; by species key and label.
 */
export async function rulesFor(db: D1Database, args: {keys: string[]; region: string; jurisdiction: string | null}): Promise<RuleRow[]> {
  if (!args.keys.length) return [];
  const marks = args.keys.map(() => '?').join(',');
  return (await db.prepare(`SELECT * FROM advisor_rules WHERE species_key IN (${marks}) AND status IN ('active','review')
      AND (region=? OR (region='*' AND jurisdiction=?)) ORDER BY CASE WHEN region='*' THEN 1 ELSE 0 END, species_key, species_label`)
    .bind(...args.keys, args.region, args.jurisdiction ?? '').all<RuleRow>()).results;
}

/**
 * Write, not a read: put every active rule of a jurisdiction back into review (the rule-change
 * watch hook, TA-A4). No tool calls it and an MCP server would not expose it. Returns how many
 * rows changed.
 */
export async function markRulesForReview(db: D1Database, args: {jurisdiction: string; by: string; at: string}): Promise<number> {
  const result = await db.prepare("UPDATE advisor_rules SET status='review', updated_by=?, updated_at=? WHERE jurisdiction=? AND status='active'")
    .bind(args.by, args.at, args.jurisdiction).run();
  return Number(result.meta?.changes ?? 0);
}

/** A feature of a region's published search plans (dist/regions/<id>/search-plans.json). */
export interface SearchPlanFeature {properties?: {name?: unknown; species?: unknown}}

/** A region's published search-plan features, or [] when ASSETS is not bound, the id is malformed, or the file is missing, unreadable or has a missing feature. */
export async function searchPlans(env: Pick<Env, 'ASSETS'> | null | undefined, region: string): Promise<SearchPlanFeature[]> {
  const assets = env?.ASSETS;
  if (!assets || !/^[a-z0-9-]{1,64}$/.test(region)) return [];
  try {
    const response = await assets.fetch(new Request(`https://assets.local/regions/${region}/search-plans.json`));
    if (!response.ok) return [];
    const features = (await response.json() as {features?: unknown} | null)?.features ?? [];
    return Array.isArray(features) && !features.some(f => f == null) ? features as SearchPlanFeature[] : [];
  } catch { return []; }
}
