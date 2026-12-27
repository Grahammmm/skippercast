// Reports view data (FE-52, docs/plans/front-end/design.md § 6): what v1's
// Forecast and Guide panels show as dated evidence, gathered for the v2
// Reports page (web/app/views/Reports.tsx). Each section keeps v1's own rules
// by calling v1's modules, never a copy of them:
// - discussions: dist/recent-discussions.js `recentDiscussionState` over
//   /feeds/data/recent-intel.json (unreviewed links, at most four, 30 days);
// - recent evidence: dist/bite-evidence.js `validFeed` and `reportEvidence`
//   over the region's daily evidence feed (the `data` branch, the feed v1's
//   Forecast panel reads), with its Insufficient / Low / Moderate rule;
// - seasonal watch: dist/coasts.js `loadCoasts`, `coastForPackage`,
//   `loadCoastalStatus` and `sourceFresh`, as `seasonalMarkup` reads them.
// Catch cards are packages/coast `catchSheet`, mounted by the view through
// CoastMarkup. This module is loaded with a dynamic import when the view
// first opens, so none of these v1 modules joins the app entry.
//
// Nothing here ranks places or predicts catches: rows are dated records with
// their source links, ordered by date. A failed source gives that section an
// unavailable state; the others still show.
import {validFeed, reportEvidence} from '../dist/bite-evidence.js';
import {coastForPackage, loadCoastalStatus, loadCoasts, sourceFresh} from '../dist/coasts.js';
import {recentDiscussionState} from '../dist/recent-discussions.js';
import {matchesTargetSpecies} from '../dist/target-groups.js';
import {t} from './i18n.ts';

export const DISCUSSIONS_FEED = '/feeds/data/recent-intel.json';
/** The region's daily evidence feed (region.json `daily_feed`, routed through /feeds/). */
export const evidenceFeed = (region: string): string => `/feeds/data/regions/${encodeURIComponent(region)}/latest.json`;

const https = (value: unknown): string | null => {
  try { const url = new URL(String(value)); return url.protocol === 'https:' && !url.username && !url.password ? url.href : null; } catch { return null; }
};

export interface Discussion {readonly url: string; readonly title: string; readonly source: string; readonly published_at: string; readonly location_basis?: string}
/** `recentDiscussionState`'s result, typed. */
export interface Discussions {
  readonly status: 'unavailable' | 'stale' | 'current' | 'degraded'; readonly candidates: readonly Discussion[];
  readonly checkedQueries: number; readonly totalQueries: number; readonly generatedAt?: string;
}

/** SC0922-13: the raw facts behind an evidence row's English text, so the page can write it in another language without parsing English. */
export interface CatchItem {readonly count: number; readonly label: string; readonly released: boolean}
export interface EvidenceRow {
  readonly date: string; readonly boat: string; readonly catches: string; readonly where: string; readonly url: string | null;
  readonly items?: readonly CatchItem[]; readonly ground?: string | null; readonly port?: string | null;
}
/** Which of reportEvidence's five reasons applies, from its own flags and counts (the same precedence), never from its English text. */
export type ReasonKind = 'stale' | 'coverage' | 'none' | 'strong' | 'thin';
export interface Evidence {
  readonly confidence: string; readonly reason: string; readonly start: string; readonly end: string;
  readonly boats: number; readonly days: number; readonly trips: number; readonly generatedAt: string; readonly rows: readonly EvidenceRow[];
  /** Presentation metadata; an object without it (an older producer) is shown with its English reason. */
  readonly fresh?: boolean; readonly coverage?: number; readonly reasonKind?: ReasonKind;
}

/** No trip facts, and never a count of zero: the feed marked its charter-report section not available (source stale), or
 *  `notCovered` - no publisher reports this region's landings at all (a fresh feed, so no "has not updated" wording). */
export interface EvidenceNotAvailable {readonly notAvailable: true; readonly lastSourceDay: string | null; readonly notCovered?: true}

type FeedCatch = {species?: unknown; label?: unknown; count?: unknown; disposition?: unknown};
type FeedReport = {date: string; boat: string; port?: string; ground?: string; anglers?: number | null; source_url?: string; catches?: FeedCatch[]};

/** v1's evidence for `species` over the daily feed, its five latest trips as rows; null when the feed is not this region's or fails v1's schema check. */
export function evidenceFrom(data: unknown, region: string, species: string, now = Date.now()): Evidence | EvidenceNotAvailable | null {
  const feed = data as {region_id?: string; generated_at: string} | null;
  if (!validFeed(data) || feed?.region_id !== region) return null;
  // The collector marks a stale charter source not available: show that, never an evidence row of zero trips.
  const section = (data as {charter_reports?: {status?: unknown; last_source_day?: unknown}}).charter_reports;
  if (section?.status === 'not_available') return {notAvailable: true, lastSourceDay: typeof section.last_source_day === 'string' ? section.last_source_day : null};
  // `report_ports: []` = no publisher reports this region's landings: not available, not zero trips (and not stale).
  // A covered port with no trips keeps its evidence row; a feed without the field (older producer) is unchanged.
  const ports = (data as {report_ports?: unknown}).report_ports;
  if (Array.isArray(ports) && ports.length === 0) return {notAvailable: true, lastSourceDay: null, notCovered: true};
  const e = reportEvidence(data, species, now);
  const rows = (e.reports as FeedReport[]).slice(0, 5).map(r => {
    const items = (r.catches ?? []).filter(c => matchesTargetSpecies(c.species, species) && Number(c.count) > 0)
      .map(c => ({count: Number(c.count), label: String(c.label ?? c.species), released: c.disposition === 'released'}));
    return {
      date: r.date, boat: r.boat, url: https(r.source_url),
      catches: items.map(c => t(c.released ? 'reports.catch.released' : 'reports.catch.reported', 'en', {n: c.count, species: c.label})).join(' · '),
      where: r.ground ? t('reports.where.ground', 'en', {ground: r.ground}) : t('reports.where.port', 'en', {port: r.port ?? t('reports.where.portFallback', 'en')}),
      items, ground: r.ground ? r.ground : null, port: r.port ?? null,
    };
  });
  const reasonKind: ReasonKind = !e.fresh ? 'stale' : e.coverage < 7 ? 'coverage' : !e.reports.length ? 'none' : e.confidence === 'Moderate' ? 'strong' : 'thin';
  return {confidence: e.confidence, reason: e.reason, start: e.start, end: e.end ?? e.start, boats: e.boats, days: e.days, trips: e.reports.length, generatedAt: feed.generated_at, rows,
    fresh: !!e.fresh, coverage: e.coverage, reasonKind};
}

export interface WatchItem {readonly name: string; readonly located: boolean; readonly links: readonly {date: string; publisher: string; url: string}[]}
export interface Watch {readonly coast: string; readonly items: readonly WatchItem[]; readonly checked: boolean}

type Catalog = {regions: unknown[]; target_names: Record<string, string>};
type Coast = {id: string; name: string; watch: string[]};
type Status = {completed_at?: string; regions?: Record<string, {watch?: {target: string; status: string; evidence?: {url: string; date: string; publisher: string}[]}[]}>} | null;

/** The seasonal watch `seasonalMarkup` lists: located-report links only while the status snapshot is fresh. */
export function watchFrom(catalog: Catalog, coast: Coast, status: Status, now = Date.now()): Watch {
  const fresh = !!status && sourceFresh({status: 'ok', data_retrieved_at: status.completed_at}, 36, now);
  const watch = status?.regions?.[coast.id]?.watch ?? coast.watch.map(target => ({target, status: 'watch-only', evidence: []}));
  return {coast: coast.name, checked: !!status, items: watch.map(w => {
    const located = fresh && w.status === 'recent-located-reports';
    const links = located ? (w.evidence ?? []).flatMap(e => { const url = https(e.url); return url ? [{date: String(e.date), publisher: String(e.publisher), url}] : []; }) : [];
    return {name: catalog.target_names[w.target] ?? w.target, located, links};
  })};
}

export interface ReportsData {
  readonly discussions: Discussions; readonly evidence: Evidence | EvidenceNotAvailable | null; readonly watch: Watch | null;
}
export interface ReportsInput {readonly region: string; readonly species: string; readonly now?: number}

const json = async (fetchFn: typeof fetch, url: string): Promise<unknown> => {
  const response = await fetchFn(url, {cache: 'no-cache', signal: AbortSignal.timeout(15000)});
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response.json();
};

/** Load every section for `region` and `species`; each failure is that section's alone. */
export async function loadReports({region, species, now = Date.now()}: ReportsInput, fetchFn: typeof fetch = fetch): Promise<ReportsData> {
  const [intel, daily, watch] = await Promise.all([
    json(fetchFn, DISCUSSIONS_FEED).catch(() => null),
    json(fetchFn, evidenceFeed(region)).catch(() => null),
    (async () => {
      const catalog = await loadCoasts() as Catalog;
      const coast = coastForPackage(region, catalog) as Coast | null;
      return coast ? watchFrom(catalog, coast, await loadCoastalStatus(catalog) as Status, now) : null;
    })().catch(() => null),
  ]);
  return {
    discussions: recentDiscussionState(intel, region, now) as Discussions,
    evidence: evidenceFrom(daily, region, species, now),
    watch,
  };
}
