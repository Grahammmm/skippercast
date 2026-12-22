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

/** The seasons a feed row names past a gap ("Next season: 2027-03-01 to 2027-03-31.", scripts/advisor/import-rules.mjs season). */
const nextSeasons = (row: Pick<RuleRow, 'area_notes'>): {from: string; to: string}[] =>
  [...(row.area_notes ?? '').matchAll(/\bNext season: (\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})\./g)].map(m => ({from: m[1]!, to: m[2]!})).filter(s => isDate(s.from) && isDate(s.to));
/**
 * The row with the season that holds on this day, or the next one to come. Sheephead's Mar 1 to Dec 31, 2026 row names its March
 * 2027 season in words: from January 1 it carries that one, so it reads closed to February 28 and open on March 1 (duet-hermes #601).
 */
export function seasonNow<R extends Pick<RuleRow, 'season_open' | 'season_close' | 'area_notes'>>(row: R, day: string): R {
  if (!isDate(row.season_close) || day <= row.season_close) return row;
  const next = nextSeasons(row), s = next.find(n => day <= n.to) ?? next.at(-1);
  return s ? {...row, season_open: s.from, season_close: s.to} : row;
}
/** True for a day in the gap before the season seasonNow gave this row. */
export const beforeNextSeason = (row: Pick<RuleRow, 'season_open' | 'area_notes'>, day: string): boolean =>
  isDate(row.season_open) && day < row.season_open && nextSeasons(row).some(s => s.from === row.season_open);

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
/**
 * The recurring closure that binds a fish through another row than the one a reply quotes (AGE-915, duet-hermes #590). Copper,
 * canary and vermilion have a limit row of their own with no dates, and their Jan 1 to Mar 31 boat closure is on the rockfish
 * rows, so the limit row alone read "open all year" in January. A closure covering one of the days comes first; on other days
 * one is returned only when the quoted row names no season itself, because "open all year" is wrong for a boat then too.
 * Null when the quoted row names its own closed window, or is a no-take row.
 */
export function sharedClosure(rules: readonly Rule[], row: Rule, dates: readonly string[]): Rule | null {
  if (closedWindow(row) || row.bag_limit === 0) return null;
  const shut = rules.filter(r => r !== row && closedWindow(r) && (row.applies_as === 'species' || r.applies_as === 'group') && !dates.some(d => expired(r, d)));
  // "Nearshore rockfish" in the south is not every rockfish: that row's notes list the fish it covers.
  const partial = (r: Rule) => /\b(nearshore|shelf|slope)\b/i.test(r.species_label);
  const binds = (r: Rule) => r.applies_as === row.applies_as || !partial(r) || new RegExp(`[ :,]${row.species_key}\\b(?!-)`, 'i').test(r.area_notes ?? '');
  const own = shut.filter(binds), covers = own.find(r => dates.some(d => closedOn(r, d)));
  return covers ?? (row.season_open === null && row.season_close === null ? own.find(r => !partial(r)) ?? null : null);
}
/**
 * evidenceLapsed for a row read with its shared closure (or none). A current closure on the day is quoted as it stands; on
 * other days the row is due for a double-check when the rows of either level lapsed, so an April 2027 copper never reads "open".
 */
export function lapsedWith(rules: readonly Rule[], row: Rule, shared: Rule | null, date: string): boolean {
  if (shared && closedOn(shared, date)) return false;
  return evidenceLapsed(rules, row, date) || (shared !== null && rules.some(r => r.applies_as === shared.applies_as && outOfEvidenceYear(r, date)));
}
/**
 * The months a boat-only season row leaves out, when rows beside it give shore or dive anglers their own season (duet-hermes
 * #590: sheephead, boats Mar 1 to Dec 31, shore and divers all year). Null for any other row. Such a day is closed from a
 * boat, never simply closed. The end is given in a common year ("Feb 28").
 */
export function boatSeasonGap(rules: readonly Rule[], row: Rule): {from: string; to: string; boat: true} | null {
  const md = /^\d{2}-\d{2}$/, open = row.season_open ?? '', close = row.season_close ?? '';
  if (!md.test(open) || !md.test(close) || row.bag_limit === null || !/\bMode: boat\./.test(row.area_notes ?? '')) return null;
  if (!rules.some(r => r.applies_as === row.applies_as && r.bag_limit !== null && /\bMode: (shore|pier|dive_spear)\b/.test(r.area_notes ?? ''))) return null;
  const step = (d: string, by: number) => new Date(Date.parse(`2027-${d}T00:00:00Z`) + by * 864e5).toISOString().slice(5, 10);
  const from = step(close, 1), to = step(open, -1);
  return from === open ? null : {from, to, boat: true};
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/**
 * A ban on one kind of gear that the table keeps as a row of its own, with its end in the label: "Crab trap prohibition until
 * 8:01 a.m. Jan 2, 2027". It is not the fish's season, but it holds beside it. `until` is Pacific time, "2027-01-02T08:01".
 */
export function gearBan(row: Pick<Rule, 'species_label' | 'bag_limit' | 'season_open'>): {from: string; until: string} | null {
  const m = row.bag_limit === null ? /\bprohibition until (\d{1,2}):(\d{2}) ([ap])\.m\. ([A-Z][a-z]{2}) (\d{1,2}), (\d{4})/.exec(row.species_label ?? '') : null;
  if (!m) return null;
  const hour = Number(m[1]) % 12 + (m[3] === 'p' ? 12 : 0), two = (n: number | string) => String(n).padStart(2, '0');
  return {from: row.season_open ?? '', until: `${m[6]}-${two(MONTHS.indexOf(m[4]!) + 1)}-${two(m[5]!)}T${two(hour)}:${m[2]}`};
}
/** The gear bans in force at `at`: a Pacific time ("2027-01-02T08:00"), or a date for a trip whose hour is not known (any part of that day). */
export const gearBansAt = (rules: readonly Rule[], at: string): Rule[] => rules.filter(r => {
  const ban = gearBan(r);
  return ban && at.slice(0, 10) >= ban.from && at < (at.length === 10 ? ban.until.slice(0, 10) + 'Z' : ban.until);
});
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
 * True for a row whose words close part of its waters with no end date, between two latitudes the region reaches: the 2026
 * Dungeness row, "Closed for domoic acid from Reading Rock (41°17.6' N) to Cape Mendocino (40°10' N) until CDFW lifts it".
 * The row's season is not the answer there, so it reads as due for a double-check, never as open (duet-hermes #590). The published
 * feed says it the other way round: "From 41°17.6′ N south to Cape Mendocino (40°10′ N), ...: closed until CDFW lifts" (#601).
 */
const OPEN_CLOSURE = [/\bClosed for [^.]*?\((\d{2})°([\d.]+)['′] N\)[^.]*?\((\d{2})°([\d.]+)['′] N\) until CDFW lifts\b/, /\bFrom (\d{2})°([\d.]+)['′] N [^.]*?\((\d{2})°([\d.]+)['′] N\)[^.:]*: closed until CDFW lifts\b/];
function openClosure(row: Pick<RuleRow, 'area_notes'>, region: string): boolean {
  const said = OPEN_CLOSURE.map(words => words.exec(row.area_notes ?? '')).find(Boolean);
  const bounds = said ? (regionConfig(region) as {bounds?: unknown} | null)?.bounds : null;
  if (!said || !Array.isArray(bounds)) return false;
  const lat = [Number(said[1]) + Number(said[2]) / 60, Number(said[3]) + Number(said[4]) / 60];
  return Number(bounds[1]) < Math.max(...lat) && Number(bounds[3]) > Math.min(...lat);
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
  return rows.filter(row => coversRegion(row, args.region)).map(row => seasonNow(row, today)).map(({id: _id, updated_by: _by, updated_at: _at, ...row}) => ({...row, stale: isStale(row, today) || openClosure(row, args.region), applies_as: group.includes(row.species_key) ? 'group' : 'species'}));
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
