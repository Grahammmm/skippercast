// AGE-915 (duet-hermes #596): one reading of a fish's season on one day, for the trip plan (planning.ts seasonFor) and the
// daily answer's facts (reports.ts dailyInputs). They read the rows in two ways, so on January 2 the plan named the
// rockfish boat closure while the daily answer was sent the limit row alone, with no closure and nothing to double-check.
import {boatSeasonGap, closedOn, closedWindow, gearBan, gearBansAt, lapsedWith, sharedClosure} from './rules.ts';
import type {Rule} from './rules.ts';
import {expired, pickRule} from './fishid.ts';

/** Is a season open on `date`? null when the row has no window (year-round). MM-DD or ISO bounds. */
export function seasonOpen(rule: {season_open: string | null; season_close: string | null; bag_limit: number | null}, date: string): boolean | null {
  if (rule.bag_limit === 0) return false; // no take, whatever dates the row carries
  if (!rule.season_open || !rule.season_close) return null;
  const md = (s: string) => s.length === 10 ? s : `${date.slice(0, 4)}-${s}`;
  const open = md(rule.season_open), close = md(rule.season_close);
  return open <= close ? date >= open && date <= close : date >= open || date <= close;
}

/**
 * How a row's named closed window (rules.ts closedWindow) binds on `date`: null outside it; 'limited' when it is boat-only or
 * another row of the same level reads open that day (the Southern Oct-Dec nearshore closure beside the offshore-only season,
 * AGE-915), so shore, dive or other fish may still be legal; 'full' otherwise. A limited closure is never reported as closed
 * nor as open.
 */
export function closureOn(rules: readonly Rule[], row: Rule, date: string): 'full' | 'limited' | null {
  if (!closedOn(row, date)) return null;
  if (closedWindow(row)!.boat) return 'limited';
  return rules.some(o => o !== row && o.applies_as === row.applies_as && !closedOn(o, date) && seasonOpen(o, date) === true) ? 'limited' : 'full';
}

/** A row for the whole year with no closure ("Leopard shark, bag 3, 2026 only.", or jacksmelt with no limit): past its year it
 * is due for a check, and nothing in it says the fish is closed. A closure-only row keeps its window, so it is not one of these. */
const openAllYear = (r: Rule): boolean => r.season_open === null && r.season_close === null && r.bag_limit !== 0 && !closedWindow(r) && !/\bclos(ed|ure)\b/i.test(r.area_notes ?? '');

/** `own`: the row that decides the day. `value`: false closed, 'limited' closed for part of the fish or one way of fishing, else open. */
export interface SeasonDay {own: Rule; stale: boolean; value: boolean | null | 'limited'}

/** The season on one day: the row that holds then (pickRule), with a closure another row carries and any gear ban. Null: no row. */
export function seasonDay(rules: readonly Rule[], d: string, fallback: Rule | null = null): SeasonDay | null {
  const own = pickRule(rules, [d]) ?? fallback;
  if (!own) return null;
  const shared = sharedClosure(rules, own, [d]), shut = shared && closedOn(shared, d) ? shared : own;
  const closure = closureOn(rules, shut, d), gone = shut === own && expired(own, d), open = seasonOpen(own, d);
  const value = closure === 'full' ? false : closure === 'limited' ? 'limited' as const : gone && !openAllYear(own) ? false : open === false && boatSeasonGap(rules, own) ? 'limited' as const : open;
  // A ban on one kind of gear leaves the season open for the others: limited, under the ban's own row and source.
  const ban = value === false || value === 'limited' ? undefined : gearBansAt(rules, d)[0];
  return {own: ban ?? shut, stale: gearBan(own) !== null || own.stale || shut.stale || gone || lapsedWith(rules, own, shared, d), value: ban ? 'limited' : value};
}
