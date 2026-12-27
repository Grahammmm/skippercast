// "Is it legal?" for the fishing friend (slice 6a, issue #3845; G 2026-11-28 ~13:4x: the legal check is a core v1 answer,
// dated and exact). Pure: it reads only rule rows the rules table already returned (answers/rules.ts lookupRules, the one
// place the advisor reads a regulation from) and says, for each trip day, whether that table has the species open, closed
// or to double-check. It never adds a rule of its own and never guesses: no row, a row in review or past its review date, a
// day after the row's review date, or season bounds that are not real calendar dates is "double-check" with the source,
// never "open" and never "closed" (06-angler-answers.md: stale -> "double-check"). Which days get no best bet is a separate,
// conservative answer (seasonShut): a day outside the table's season gets no best bet even when the row is stale.
import type {Rule} from '../answers/rules.ts';
import {noteOnlyWindow} from './closed-window.ts';

/** The reef fish best bets are made for, in the order the friend answers them. */
export const REEF_SPECIES = ['rockfish', 'lingcod'] as const;

export type DayStatus = 'open' | 'closed' | 'double_check';
export interface SpeciesLegal {
  species: string;
  /** The date a person last checked the species' row; null without a row. Season, limits and source come from get_rules. */
  checked: string | null;
  /**
   * The trip days that are not open, in the trip's day order, each list left out when empty; every other trip day (the
   * result's `dates`) is open. Open days and empty lists are left out so the whole get_best_bets result stays inside the
   * engine's tool-result limit with its first call (the calm charter week had about 120 characters to spare before this block).
   */
  closed?: string[]; double_check?: string[];
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/, MONTH_DAY = /^(\d{2})-(\d{2})$/;

/** A real calendar day YYYY-MM-DD (2026-11-31 and 2026-02-29 are not). */
export function isDate(value: string | null | undefined): value is string {
  const m = DATE.exec(value ?? '');
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!));
  return d.getUTCFullYear() === +m[1]! && d.getUTCMonth() === +m[2]! - 1 && d.getUTCDate() === +m[3]!;
}

/** A real day of the year MM-DD in any year (02-29 counts: it is a day in leap years). */
function isMonthDay(value: string | null | undefined): value is string {
  const m = MONTH_DAY.exec(value ?? '');
  return !!m && isDate(`2024-${m[1]}-${m[2]}`);
}

/**
 * Whether a trip day is inside a row's season, or null when the bounds cannot be read. The rules table's forms
 * (02-data-model.md § advisor_rules, admin/rules.ts ruleFields): both empty = year-round; YYYY-MM-DD = dated bounds, which
 * must be real dates with the open on or before the close; MM-DD = every year, wrapping the new year when the close is
 * before the open (Nov 1 - Mar 31). Mixed forms, impossible dates and reversed dated bounds are not read.
 */
export function inSeason(open: string | null, close: string | null, date: string): boolean | null {
  if (!isDate(date)) return null;
  if (open === null && close === null) return true;
  if (isDate(open) && isDate(close)) return open <= close ? date >= open && date <= close : null;
  if (isMonthDay(open) && isMonthDay(close)) {
    const day = date.slice(5);
    return open <= close ? day >= open && day <= close : day >= open || day <= close;
  }
  return null;
}

/**
 * A fish with a gap between reviewed windows has one row per run of windows. The later row says "Later season from
 * YYYY-MM-DD." and the one before it "Next season from YYYY-MM-DD.", so for any date one of them speaks: the earlier row up
 * to that day (through the gap, as ended), the later row from it on.
 */
export const isLaterSeason = (row: Pick<Rule, 'area_notes'>): boolean => /\bLater season from \d{4}-\d{2}-\d{2}\./.test(row.area_notes ?? '');
export function silentOn(row: Pick<Rule, 'area_notes'>, date: string): boolean {
  const day = (marker: string): string | undefined => row.area_notes?.match(new RegExp(`\\b${marker} season from (\\d{4}-\\d{2}-\\d{2})\\.`))?.[1];
  const from = day('Later'), until = day('Next');
  return (from !== undefined && date < from) || (until !== undefined && date >= until);
}

/** The importer writes a species closed all year as no bounds and a 0 bag ("Closed: ..."); no bounds with a bag is year-round. */
const closedAllYear = (row: Rule) => row.season_open === null && row.season_close === null && row.bag_limit === 0;

/**
 * Whether the row was reviewed and is still in date for this trip day: only then can the friend say open or closed.
 * AGE-915 (#4545 RETURN): also only from the day it was checked (reviewed_at's date, the `checked` day the answer shows), so
 * a replay of an earlier day never reads open or closed on evidence checked after that day; and a row the table marks
 * "<year> only." (the 2026 rules dataset's rows with no season bounds) only for trip days in that year, even after an
 * approval moves its review_due on.
 */
const current = (row: Rule, date: string) => !row.stale && isDate(row.review_due) && date <= row.review_due &&
  checkedBy(row, date) && inEvidenceYear(row, date);
const checkedBy = (row: Pick<Rule, 'reviewed_at'>, date: string) => {
  const day = String(row.reviewed_at ?? '').slice(0, 10);
  return isDate(day) && date >= day;
};
const inEvidenceYear = (row: Pick<Rule, 'area_notes'>, date: string) => {
  const year = /\b(\d{4}) only\./.exec(row.area_notes ?? '')?.[1];
  return !year || date.slice(0, 4) === year;
};

/** One trip day for one rule row (or none), as the friend says it. */
export function dayStatus(row: Rule | null, date: string): DayStatus {
  if (!row || !isDate(date) || !current(row, date)) return 'double_check';
  if (closedAllYear(row)) return 'closed';
  const season = inSeason(row.season_open, row.season_close, date);
  return season === null ? 'double_check' : season ? 'open' : 'closed';
}

/**
 * Whether the table's season leaves this trip day out, whatever the row's review state: the conservative test for best
 * bets only (a day the table has out of season is never suggested, even while the row is due for a check). It is not a
 * legal answer: on a stale row the friend still says "double-check" (dayStatus).
 */
export function seasonShut(row: Rule | null, date: string): boolean {
  if (!row || !isDate(date) || silentOn(row, date)) return false;
  const window = noteOnlyWindow(row);
  if (window) return inEvidenceYear(row, date) && !isSubRule(row) && inSeason(window.from, window.to, date) === true;
  return closedAllYear(row) || inSeason(row.season_open, row.season_close, date) === false;
}

/** The species' own row (lookupRules returns region-specific rows first), or null. */
export function speciesRow(rules: readonly Rule[], species: string): Rule | null {
  return rules.find(r => r.species_key === species && r.applies_as === 'species') ?? null;
}

/** The species' status for each trip day from its own row. */
export function speciesLegal(rules: readonly Rule[], species: string, dates: readonly string[]): SpeciesLegal {
  const row = speciesRow(rules, species);
  const closed: string[] = [], double_check: string[] = [];
  for (const date of dates) { const status = dayStatus(row, date); if (status !== 'open') (status === 'closed' ? closed : double_check).push(date); }
  return {species, checked: row ? row.reviewed_at.slice(0, 10) : null, ...(closed.length ? {closed} : {}), ...(double_check.length ? {double_check} : {})};
}

/** The ways of fishing the rules table's area notes name ("Mode: boat.", "Mode: shore, pier."). A kayak is boat-based. */
export type RuleMode = 'boat' | 'shore' | 'pier';
export const RULE_MODES: readonly RuleMode[] = ['shore', 'pier', 'boat'];
/**
 * Wave 2 sp: every way the table's "Mode:" notes name, diving and spearfishing too ("Mode: dive_spear.", the divers'
 * groundfish, sheephead and lobster rows). Only the area rules line reads 'dive_spear'; the spot and week gates have no
 * diving trip and keep RULE_MODES.
 */
export type TableWay = RuleMode | 'dive_spear';
export const TABLE_WAYS: readonly TableWay[] = [...RULE_MODES, 'dive_spear'];
const RULE_MODE_WORDS = new Set(['all', 'boat', 'shore', 'pier', 'dive_spear']);

/** Whether a row binds an angler fishing this way: false only when its "Mode:" names known ways and not this one or all. */
export function appliesTo(row: Pick<Rule, 'area_notes'>, mode: TableWay): boolean {
  const m = /Mode: ([a-z_]+(?:, [a-z_]+)*)\./.exec(row.area_notes ?? '');
  if (!m) return true;
  const ways = m[1]!.split(', ');
  return !ways.every(w => RULE_MODE_WORDS.has(w)) || ways.includes('all') || ways.includes(mode);
}

/**
 * Wave 2 ln: the 2026 table files the shared groundfish season rows (the boat closure, the boat season, the shore and dive
 * rows) under rockfish only, and their label names the other fish they bind ("Rockfish, lingcod, cabezon, greenlings",
 * "Shelf/slope rockfish and lingcod (offshore only)", "Rockfish, Cabezon, Greenling (RCG) complex"). The fish below have one
 * statewide row of their own with no season, so without these rows a boat lingcod read open through the central Jan-Mar
 * closure. A host-key row binds the fish only when its label names it as a word.
 */
export const NAMED_IN_LABEL: Readonly<Record<string, {host: string; name: RegExp}>> = Object.freeze({
  lingcod: {host: 'rockfish', name: /\blingcod\b/i},
  cabezon: {host: 'rockfish', name: /\bcabezon\b/i},
  'kelp-greenling': {host: 'rockfish', name: /\bgreenlings?\b/i},
  'rock-greenling': {host: 'rockfish', name: /\bgreenlings?\b/i},
});

/** Whether a row is one of the species' own rules: its own key, or a host row whose label names it (NAMED_IN_LABEL). A
 *  parent group's row (applies_as 'group') never is. */
export function bindsSpecies(row: Pick<Rule, 'species_key' | 'species_label' | 'applies_as'>, species: string): boolean {
  if (row.applies_as !== 'species') return false;
  if (row.species_key === species) return true;
  const named = NAMED_IN_LABEL[species];
  return !!named && row.species_key === named.host && named.name.test(row.species_label ?? '');
}

/**
 * Wave 2 ar (AGE-2378): a row the table marks as a sub-rule of another rule. Its bounds are when a different limit applies,
 * not a season: the 2026 table's southern white seabass row is the spring 1-fish limit (03-15 to 06-15, "Seasonal sub-rule of
 * the statewide 3-fish rule"), with no statewide row beside it for that area, so read as a season it said closed the rest of
 * the year.
 */
export const isSubRule = (row: Pick<Rule, 'area_notes'>): boolean => /\bsub-rule\b/i.test(row.area_notes ?? '');

/**
 * A species' rule status per day from every one of its own rows, not the first by label.
 * The table can hold several rows under one key (surfperch: family, redtail and shiner rows; rockfish: closures, gear and
 * mode rows), and lookupRules orders them by label, so the first is not the season row. A day is open only when the species
 * has a row and every row is reviewed, in date and open that day; closed only when every row says closed; otherwise
 * double-check, so an unapproved row or two rows that disagree (a boat closure beside a shore exemption) never read open.
 * `checked` is the oldest row's review day.
 * Wave 2 rm: with a way of fishing, a row whose area notes name only other ways ("Mode: boat.") is not that angler's rule,
 * so a shore trip in the central boat closure reads the shore rows alone. A row with no mode, "Mode: all", or a word
 * the gate does not know still applies.
 * Wave 2 ln: the species' own rows include a host row whose label names it (bindsSpecies), when the reader passed one
 * (lookupGateRules). Adding a row never makes a day open that was not: open needs every row open.
 * Wave 2 ar: a sub-rule row (isSubRule) never decides a day alone. Outside its window it does not apply; a day with no other
 * row reads double-check, never open or closed.
 */
export function everyRowLegal(rules: readonly Rule[], species: string, dates: readonly string[], mode?: TableWay): SpeciesLegal {
  const rows = rules.filter(r => bindsSpecies(r, species) && (!mode || appliesTo(r, mode)));
  return rowsLegal(rows, species, dates, dayStatus);
}

/** The legal summary has no angler mode: never turn a mode-specific note into an unqualified closure or open season. */
export function reefSpeciesLegal(rules: readonly Rule[], species: string, dates: readonly string[]): SpeciesLegal {
  return rowsLegal(rules.filter(r => bindsSpecies(r, species)), species, dates, (row, date) => {
    const window = noteOnlyWindow(row);
    if (!window) return dayStatus(row, date);
    return !isSubRule(row) && TABLE_WAYS.every(mode => appliesTo(row, mode)) && current(row, date) &&
      inSeason(window.from, window.to, date) === true ? 'closed' : 'double_check';
  });
}

function rowsLegal(rows: readonly Rule[], species: string, dates: readonly string[], statusFor: (row: Rule, date: string) => DayStatus): SpeciesLegal {
  const closed: string[] = [], double_check: string[] = [];
  for (const date of dates) {
    const live = rows.filter(row => !silentOn(row, date) && (!isSubRule(row) || inSeason(row.season_open, row.season_close, date) !== false));
    const seen = new Set(live.map(row => statusFor(row, date)));
    const status: DayStatus = seen.size === 1 && live.some(row => !isSubRule(row)) ? [...seen][0]! : 'double_check';
    if (status !== 'open') (status === 'closed' ? closed : double_check).push(date);
  }
  const checked = rows.map(r => r.reviewed_at.slice(0, 10)).sort()[0] ?? null;
  return {species, checked, ...(closed.length ? {closed} : {}), ...(double_check.length ? {double_check} : {})};
}

/**
 * The trip days on which the table's season leaves out every reef species (each species' rules): no best bet those days.
 * A species is out on a day when any one of its own rows leaves the day out (the central boat season row beside year-round
 * gear and shore rows), not only its first row by label (wave 2, AGE-2378). A species with no row keeps every day. Its own
 * rows include a host row whose label names it (bindsSpecies, wave 2 ln): the central boat season row shuts lingcod too.
 */
export function shutDays(rulesBySpecies: readonly (readonly Rule[])[], species: readonly string[], dates: readonly string[]): Set<string> {
  if (!species.length) return new Set();
  const rows = species.map((s, i) => (rulesBySpecies[i] ?? []).filter(r => bindsSpecies(r, s)));
  return new Set(dates.filter(date => rows.every(own => own.some(row => seasonShut(row, date)))));
}
