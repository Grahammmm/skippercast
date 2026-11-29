// "Is it legal?" for the fishing friend (slice 6a, issue #3845; G 2026-11-28 ~13:4x: the legal check is a core v1 answer,
// dated and exact). Pure: it reads only rule rows the rules table already returned (answers/rules.ts lookupRules, the one
// place the advisor reads a regulation from) and says, for each trip day, whether that table has the species open, closed
// or to double-check. It never adds a rule of its own and never guesses: no row, a row in review or past its review date, a
// day after the row's review date, or season bounds that are not dates is "double-check" with the source, never "open".
import type {Rule} from '../answers/rules.ts';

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

const DATE = /^\d{4}-\d{2}-\d{2}$/, MONTH_DAY = /^\d{2}-\d{2}$/;

/**
 * Whether a trip day is inside a row's season, or null when the bounds cannot be read. The rules table's forms
 * (02-data-model.md § advisor_rules, admin/rules.ts ruleFields): both empty = year-round; YYYY-MM-DD = dated bounds;
 * MM-DD = every year, wrapping the new year when the close is before the open (Nov 1 - Mar 31). Mixed forms are not read.
 */
export function inSeason(open: string | null, close: string | null, date: string): boolean | null {
  if (open === null && close === null) return true;
  if (DATE.test(open ?? '') && DATE.test(close ?? '')) return date >= open! && date <= close!;
  if (MONTH_DAY.test(open ?? '') && MONTH_DAY.test(close ?? '')) {
    const day = date.slice(5);
    return open! <= close! ? day >= open! && day <= close! : day >= open! || day <= close!;
  }
  return null;
}

/** One trip day for one rule row (or none). */
export function dayStatus(row: Rule | null, date: string): DayStatus {
  if (!row || !DATE.test(date)) return 'double_check';
  // The importer writes a species closed all year as no bounds and a 0 bag ("Closed: ..."); no bounds with a bag is year-round.
  if (row.season_open === null && row.season_close === null && row.bag_limit === 0) return 'closed';
  const season = inSeason(row.season_open, row.season_close, date);
  if (season === null) return 'double_check';
  // Outside the season is closed even on a row still in review: a closed day is never a best bet (the friend says double-check).
  if (!season) return 'closed';
  return !row.stale && DATE.test(row.review_due) && date <= row.review_due ? 'open' : 'double_check';
}

/** The species' own row (lookupRules returns region-specific rows first) and each trip day's status. */
export function speciesLegal(rules: readonly Rule[], species: string, dates: readonly string[]): SpeciesLegal {
  const row = rules.find(r => r.species_key === species && r.applies_as === 'species') ?? null;
  const closed: string[] = [], double_check: string[] = [];
  for (const date of dates) { const status = dayStatus(row, date); if (status !== 'open') (status === 'closed' ? closed : double_check).push(date); }
  return {species, checked: row ? row.reviewed_at.slice(0, 10) : null, ...(closed.length ? {closed} : {}), ...(double_check.length ? {double_check} : {})};
}

/** The days on which every reef species is closed by the table: no best bet is made for those days. */
export function closedDays(legal: readonly SpeciesLegal[]): Set<string> {
  if (!legal.length) return new Set();
  return new Set((legal[0]!.closed ?? []).filter(date => legal.every(s => s.closed?.includes(date))));
}
