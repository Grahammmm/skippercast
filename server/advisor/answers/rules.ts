// The rules table (docs/plans/text-advisor/02-data-model.md § advisor_rules,
// 06 § fish ID step 3, OP-6, principle 4). The only place the advisor reads a
// regulation from. A row is returned when it is 'active' or 'review' (never
// 'retired'); it is `stale` when it is in review or past its review_due date,
// and the prompt makes the model say "double-check" for a stale row. Rows are
// stored per jurisdiction (region '*', from scripts/advisor/import-rules.mjs)
// or for one region; a region-specific row comes first.
import {jurisdictionFor, regionConfig} from '../data/regions.ts';
import {markRulesForReview, rulesFor, type RuleRow} from '../data/records.ts';
import {localDate} from './time.ts';
import {speciesExtra as extra, targets} from '../data/catalog.ts';
import {bindsSpecies, everyRowLegal, isDate, NAMED_IN_LABEL, REEF_SPECIES, shutDays, type SpeciesLegal} from '../score/legal.ts';

export type {RuleRow};
/** A rule as the advisor may quote it. `applies_as: 'group'` marks the parent group's rule (rockfish for a vermilion). */
export interface Rule extends Omit<RuleRow, 'updated_by' | 'updated_at' | 'id'> {stale: boolean; applies_as: 'species' | 'group'}

type Extra = {key: string; parent: string | null; same_as_parent?: boolean};
const EXTRA = extra.species as Extra[];
const SYNONYM = new Map(EXTRA.filter(e => e.same_as_parent && e.parent).map(e => [e.key, e.parent!] as const));
const PARENT = new Map(EXTRA.filter(e => e.parent && !e.same_as_parent).map(e => [e.key, e.parent!] as const));
const GROUPS = targets.targets as Record<string, {source_species: string[]}>;

/** The keys a question about `speciesKey` covers: itself, its catalog parent, or a target group's species. */
export function ruleKeys(speciesKey: string): {species: string[]; group: string[]} {
  const raw = String(speciesKey ?? '').toLowerCase(), key = SYNONYM.get(raw) ?? raw;
  const parent = PARENT.get(key);
  if (parent) return {species: [key], group: [parent]};
  if (GROUPS[key] && !GROUPS[key]!.source_species.includes(key)) return {species: [...GROUPS[key]!.source_species], group: []};
  return {species: [key], group: []};
}

type Dated = Pick<RuleRow, 'season_open' | 'season_close' | 'bag_limit' | 'area_notes'>;

/**
 * Stale: in review, past its review_due date (YYYY-MM-DD, Pacific today), or about an earlier year (AGE-915: approved in
 * December 2026 a "2026 only." row stays inside its 90-day review date until March, so from Jan 1, 2027 the species pages
 * printed it as the current rule).
 */
export const isStale = (row: Pick<RuleRow, 'status' | 'review_due'> & Dated, today: string): boolean =>
  row.status !== 'active' || !(row.review_due >= today) || yearEnded(row, today);

/**
 * The closed window a row names only in words (area_notes "Closed window: MM-DD to MM-DD." or with full dates, written by
 * scripts/advisor/ca-rules-catalog.mjs), and whether the row is boat-only ("Mode: boat."). Null when it names none.
 */
export function closedWindow(row: Pick<RuleRow, 'area_notes'>): {from: string; to: string; boat: boolean} | null {
  const notes = row.area_notes ?? '';
  const m = /Closed window: (\d{2}-\d{2}|\d{4}-\d{2}-\d{2}) to (\d{2}-\d{2}|\d{4}-\d{2}-\d{2})\./.exec(notes);
  return m && m[1]!.length === m[2]!.length ? {from: m[1]!, to: m[2]!, boat: /\bMode: boat\./.test(notes)} : null;
}

/** True when `date` (YYYY-MM-DD) falls in the row's named closed window; a recurring window may wrap the year end. */
export function closedOn(row: Pick<RuleRow, 'area_notes'>, date: string): boolean {
  const w = closedWindow(row);
  if (!w) return false;
  const d = w.from.length === 10 ? date : date.slice(5);
  return w.from <= w.to ? d >= w.from && d <= w.to : d >= w.from || d <= w.to;
}

/**
 * Whether a row's dated bounds (YYYY-MM-DD) ended before this day: the published feed's white seabass row is dated
 * 2026-01-01 to 2026-12-31, so on a 2027 day it has expired and says nothing about that day's season (#4544). Such a row
 * is read only when no row states a season for the day, and then as due for a double-check (stale), never as a plain
 * closure. A dated row whose season has not opened yet still reads closed; recurring (MM-DD) and unbounded rows never expire.
 * A row with no bounds and no bag whose one statement is a dated closed window (closedWindow: the 2026 table's salmon
 * closures, "Closed window: 2026-05-01 to 2026-05-15.") expires after that window too: it says nothing about a later day,
 * so read as an unbounded row it made a 2027 salmon trip "show open" (AGE-915). A row marked "<year> only." expires
 * outside that year, whatever its bounds.
 */
export function expired(r: Pick<RuleRow, 'season_open' | 'season_close' | 'bag_limit' | 'area_notes'>, date: string): boolean {
  if (!isDate(date)) return false;
  if (outOfEvidenceYear(r, date)) return true;
  if (isDate(r.season_open) && isDate(r.season_close)) return date > r.season_close;
  const w = r.season_open === null && r.season_close === null && r.bag_limit === null ? closedWindow(r) : null;
  return Boolean(w && isDate(w.to) && date > w.to);
}
/**
 * Whether a row's evidence ended before this day (expired) and says nothing about it. The one expired row this leaves out
 * is a dated season later in the year it closed: "closed since Nov 15" is still that year's rule on Dec 20, not on Jan 1.
 */
export function yearEnded(r: Dated, date: string): boolean {
  if (!expired(r, date)) return false;
  return outOfEvidenceYear(r, date) || !isDate(r.season_close) || date.slice(0, 4) > r.season_close.slice(0, 4);
}
/**
 * AGE-915 (#4676 RETURN): a row the table marks "<year> only." (the 2026 boat groundfish seasons, whose 2027 state text is
 * not published) states nothing about a day in another year, as score/legal.ts inEvidenceYear reads it.
 */
export function outOfEvidenceYear(r: Pick<RuleRow, 'area_notes'>, date: string): boolean {
  const year = evidenceYear(r);
  return Boolean(year && isDate(date) && date.slice(0, 4) !== year);
}
/** The one year a row's evidence holds for ("<year> only." in area_notes), or null when the row names none. */
export const evidenceYear = (r: Pick<RuleRow, 'area_notes'>): string | null => /\b(\d{4}) only\./.exec(r.area_notes ?? '')?.[1] ?? null;
/**
 * Whether the rows of this level include one that lapsed on this day ("<year> only." in another year): the season the table
 * reviewed for the fish no longer holds, so a row that reads open or year-round is due for a double-check, not quoted as
 * the day's rule. A current closure on the day (closedOn, not expired) is still quoted as it stands.
 */
export function evidenceLapsed(rules: readonly Rule[], row: Rule, date: string): boolean {
  if (closedOn(row, date) && !expired(row, date)) return false;
  return rules.some(r => r.applies_as === row.applies_as && outOfEvidenceYear(r, date));
}
/** Point Sur as the regions' bounds draw it (monterey-point-sur starts there). */
const POINT_SUR = 36.3;
/**
 * False for a row whose own words cover only waters the region is not in (AGE-3341). The Central halibut card is 5 fish, "This card
 * covers waters south of Point Sur"; Monterey and Santa Cruz are in the Central area too, but north of it, where the limit is 2
 * (14 CCR 28.15(a)(1)) and the table has a row of their own for each.
 */
function coversRegion(row: Pick<RuleRow, 'area_notes'>, region: string): boolean {
  const side = /\bcovers waters (north|south) of Point Sur\b/.exec(row.area_notes ?? '')?.[1];
  const bounds = side ? (regionConfig(region) as {bounds?: unknown} | null)?.bounds : null;
  if (!Array.isArray(bounds) || typeof bounds[1] !== 'number' || typeof bounds[3] !== 'number') return true;
  return side === 'south' ? bounds[1] < POINT_SUR : bounds[3] > POINT_SUR;
}

/**
 * Active and review rows for a species in a region (and the jurisdiction's
 * '*' rows), never retired. A sub-species also gets its parent group's rows,
 * marked applies_as 'group'. Region-specific rows first.
 */
export async function lookupRules(db: D1Database, args: {region: string; speciesKey: string; now?: number}): Promise<Rule[]> {
  const {species, group} = ruleKeys(args.speciesKey);
  const keys = [...species, ...group];
  if (!keys.length) return [];
  const today = localDate(args.now ?? Date.now());
  const rows = await rulesFor(db, {keys, region: args.region, jurisdiction: jurisdictionFor(args.region)});
  return rows.filter(row => coversRegion(row, args.region)).map(({id: _id, updated_by: _by, updated_at: _at, ...row}) => ({...row, stale: isStale(row, today), applies_as: group.includes(row.species_key) ? 'group' : 'species'}));
}

/**
 * The read for best bets, photo ID and the planning season: lookupRules, plus for a fish the table binds through a host row's
 * label (score/legal.ts NAMED_IN_LABEL: lingcod, cabezon and greenlings under the rockfish groundfish rows) the host
 * rows that name it. get_rules reads them too (AGE-3341), without the host's limits where the fish has its own (OWN_LIMIT).
 */
export async function lookupGateRules(db: D1Database, args: {region: string; speciesKey: string; now?: number}): Promise<Rule[]> {
  const own = await lookupRules(db, args), named = NAMED_IN_LABEL[args.speciesKey];
  if (!named) return own;
  const host = await lookupRules(db, {...args, speciesKey: named.host});
  return [...own, ...host.filter(r => bindsSpecies(r, args.speciesKey))];
}

export type ReefLegal = {legal: SpeciesLegal[]; shut: Set<string>};
export type ReefRules = (db: D1Database | null | undefined, region: string, dates: readonly string[], now: number) => Promise<ReefLegal | null>;
/**
 * Each reef fish's rule status per trip day and the days its seasons leave out every reef fish, or null when the table
 * cannot be read (get_best_bets). Every one of the fish's own rows counts (everyRowLegal), not the first by label: the
 * first central rockfish row is a gear rule with no season, which read open through the Jan-Mar boat closure.
 */
export const reefLegal: ReefRules = async (db, region, dates, now) => {
  if (!db) return null;
  try {
    const rules = await Promise.all(REEF_SPECIES.map(speciesKey => lookupGateRules(db, {region, speciesKey, now})));
    return {legal: REEF_SPECIES.map((species, i) => everyRowLegal(rules[i]!, species, dates)), shut: shutDays(rules, REEF_SPECIES, dates)};
  } catch { return null; }
};

/**
 * Put every active row of a jurisdiction back into review (the rule-change
 * watch hook, TA-A4): from then on each is quoted only with "double-check"
 * until an admin re-confirms it. Returns how many rows changed.
 */
export const markJurisdictionForReview = (db: D1Database, jurisdiction: string, now: number = Date.now(), by = 'rule-watch'): Promise<number> =>
  markRulesForReview(db, {jurisdiction, by, at: new Date(now).toISOString()});
