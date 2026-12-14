// Fish Brain wave 2 ad (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice ad; DESIGN-BRAIN steps 2, 4 and 5): one line
// per day for the chosen area, fish and way of fishing, put together from the three blocks "For this trip" already shows:
// the area's rules table (ar/aw), the sea where a boat leaves from (rs) and the usual month (rf). The checks go in the
// DESIGN-BRAIN step 2 order: a closure first (do not target), then the sea (stay in), then any check that could not be
// made (can't tell); the month never decides the line. Area-wide, with no place checked, so the best it reads is "No trip
// call" with the reason, never a go. Pure display: no fetch of its own, no clock (the blocks carry their dates).
// Early, unproven.
import {AREA_RULES_COPY, ruleReading, type AreaRules, type RulesRead} from './fish-brain-area-rules.tsx';
import type {RegionSea} from './fish-brain-sea.tsx';

export type AreaDecision = 'do-not-target' | 'skip' | 'day-over' | 'cannot-recommend' | 'no-call';
export interface AreaDayRow {date: string; decision: AreaDecision; headline: string; tone: string; reasons: string[]}
type Sea = {kind: 'stay-in' | 'day-over' | 'open' | 'captain' | 'unknown'; text: string};

export const AREA_DAY_COPY = {
  heading: 'This area, today and tomorrow',
  headlines: {'do-not-target': 'Skip', skip: 'Skip', 'day-over': 'Day over', 'cannot-recommend': 'Can’t tell', 'no-call': 'No trip call'} as Record<AreaDecision, string>,
  days: ['Today', 'Tomorrow'],
  // `way` is '' (every way's rows) or ' from shore' / ' from a pier' / ' from a boat' (AREA_RULES_COPY.way).
  closed: (name: string, area: string, way: string) => `${name}${way} is closed in the ${area} rules table`,
  open: (name: string, way: string) => `${name}${way} is open in the rules table`,
  check: (name: string, way: string) => `${name}${way} is unconfirmed in the rules table (a row in review or rows that disagree): check the current CDFW rules`,
  noRow: (name: string, area: string, way: string) => `the ${area} rules table has no ${name} row${way ? ` for fishing${way}` : ''}: check the current CDFW rules`,
  noRules: (why: string) => `no rules reading (${why})`,
  rulesLoading: 'the rules table is still loading',
  rulesStale: 'the rules reading was for another day: reading the rules table again',
  rulesFailed: 'the rules table reading did not load',
  stayIn: (from: string[], why: string) => `stay in from ${from.join(' and ')} (${why})`,
  seaOpen: (from: string[]) => `sea open from ${from.join(' and ')}`,
  alsoIn: (from: string[]) => `stay in from ${from.join(' and ')}`,
  unread: (from: string[]) => `no sea reading from ${from.join(' and ')}`,
  seaOld: 'the sea reading is out of date (a fishing block ended, or it is over 15 minutes old): reading the sea again',
  noDays: 'No line yet: neither the rules table nor the sea has a current reading for the area’s today. Reading them again.',
  captain: (sea: string) => `the captain decides (boat sea from the harbor: ${sea})`,
  unchecked: 'the NWS alert check is missing or old',
  noSea: 'no sea reading for this area',
  noSeaDay: 'no sea call for this day',
  noSeaWay: 'no sea reading for this way of fishing',
  dayOver: 'the day is over',
  seaWords: {go: 'open', 'no-go': 'stay in', 'no-call': 'cannot say'} as Record<string, string>,
  month: (band: string | null) => `Usual month (RecFIN): ${band ?? 'not rated'}, for the whole district (more below). The month never decides this line.`,
  scope: 'Area-wide, from the blocks below: a closure leads, then the sea where a boat leaves from, then any check that could not be made. It names no place, so it is never a go.',
  label: 'Early, unproven.',
};
const D = AREA_DAY_COPY;
const toneOf = (d: AreaDecision): string => (d === 'skip' || d === 'do-not-target' ? 'is-rough' : 'is-caution');
const sentence = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** The sea for one date and way of fishing across the area's departures (rs). Every departure staying in is a stay-in;
 *  one open departure (with the alert check current) is open, naming the others that stay in or were not read; anything
 *  else is unknown. A departure with no forecast or no call for the date is unread, never left out: beside a stay-in it
 *  makes the area unknown, not a stay-in (review RETURN at c88dac66). */
function seaDay(sea: RegionSea | null, mode: string, date: string): Sea {
  if (!sea) return {kind: 'unknown', text: D.noSea};
  const angler = sea.modes[mode];
  if (angler === undefined) return {kind: 'unknown', text: D.noSeaWay};
  if (angler === null) return {kind: 'unknown', text: sea.not_cleared.spear};
  if (sea.missing) return {kind: 'unknown', text: sea.missing};
  const each = sea.departures.map(d => ({from: d.from, why: d.missing ?? D.noSeaDay,
    c: d.missing ? undefined : (d.calls[angler] ?? []).find(x => x.date === date)}));
  const calls = each.flatMap(x => (x.c ? [{from: x.from, c: x.c}] : []));
  const unread = each.filter(x => !x.c).map(x => `${x.from} (${x.why})`);
  if (!calls.length) return {kind: 'unknown', text: unread.length ? D.unread(unread) : D.noSeaDay};
  const of = (call: string) => calls.filter(x => x.c.call === call);
  const stay = of('no-go'), open = of('go');
  if (open.length && !sea.advisories_checked) return {kind: 'unknown', text: D.unchecked};
  if (open.length) {
    return {kind: 'open', text: [D.seaOpen(open.map(x => x.from)), stay.length ? D.alsoIn(stay.map(x => x.from)) : '',
      unread.length ? D.unread(unread) : ''].filter(Boolean).join('; ')};
  }
  if (unread.length) return {kind: 'unknown', text: [stay.length ? D.alsoIn(stay.map(x => x.from)) : '', D.unread(unread)].filter(Boolean).join('; ')};
  if (stay.length === calls.length) return {kind: 'stay-in', text: D.stayIn(calls.map(x => x.from), calls[0]!.c.why[0] ?? D.seaWords['no-go']!)};
  if (of('day-over').length === calls.length) return {kind: 'day-over', text: D.dayOver};
  if (of('captain-decides').length === calls.length) {
    return {kind: 'captain', text: D.captain(calls.map(x => `${x.from} ${D.seaWords[x.c.sea ?? 'no-call'] ?? x.c.sea}`).join(', '))};
  }
  const other = calls.find(x => x.c.call !== 'no-go' && x.c.call !== 'day-over');
  return {kind: 'unknown', text: other?.c.why[0] ?? D.noSeaDay};
}

/**
 * One row per date for one area, fish and way of fishing. The dates come from a block known to be for the area's today:
 * the rules read when it is ready (useAreaRules shows only a current one), else the sea while it is still in use. `seaOld`
 * is the trip's door read being out of date (useDoor: past a whole hour or SEA_FRESH_MS); an old sea, or one whose first
 * day is not the rules' first day, decides nothing and labels no day (review RETURN at c88dac66). `support` is the catalog
 * choice's support and reason (what still keeps a trip call away when nothing rules the day out).
 */
export function areaDay(input: {areaName: string; target: string; targetName: string; mode: string; read: RulesRead; sea: RegionSea | null;
    seaOld?: boolean; support: {support: string; why: string}}): AreaDayRow[] {
  const {areaName, target, targetName, mode, read, sea, seaOld = false, support} = input;
  const rules: AreaRules | null = read.state === 'ready' ? read.rules : null;
  const old = Boolean(sea) && (seaOld || (rules !== null && sea!.dates[0] !== rules.dates[0]));
  const dates = rules ? rules.dates : sea && !old ? sea.dates : [];
  const r = rules ? ruleReading(rules, target, mode) : null;
  const way = r?.way ? ` ${AREA_RULES_COPY.way[r.way]}` : '';
  return dates.map((date): AreaDayRow => {
    const i = rules ? rules.dates.indexOf(date) : -1;
    const day = r?.reading && r.reading.rows && i >= 0 ? r.reading.days[i] ?? null : null;
    const rulesText = read.state === 'loading' ? D.rulesLoading : read.state === 'stale' ? D.rulesStale
      : read.state === 'failed' || !rules ? D.rulesFailed
      : !rules.targets ? D.noRules(rules.missing ?? D.rulesFailed)
      : !r?.reading || !r.reading.rows ? D.noRow(targetName, areaName, way)
      : day === 'open' ? D.open(targetName, way) : day === 'closed' ? D.closed(targetName, areaName, way)
      : day === 'double-check' ? D.check(targetName, way) : D.noRules(`none for ${date}`);
    const s: Sea = old ? {kind: 'unknown', text: D.seaOld} : seaDay(sea, mode, date);
    const decision: AreaDecision = day === 'closed' ? 'do-not-target' : s.kind === 'stay-in' ? 'skip' : s.kind === 'day-over' ? 'day-over'
      : day !== 'open' || s.kind === 'unknown' ? 'cannot-recommend' : 'no-call';
    // The failed check leads (rules for a closure or an unread rules day, else the sea); the other part follows.
    const seaLeads = decision === 'skip' || decision === 'day-over' || (decision === 'cannot-recommend' && day === 'open');
    const reasons = (seaLeads ? [s.text, rulesText] : [rulesText, s.text]).concat(decision === 'no-call' ? [support.why] : []);
    return {date, decision, headline: D.headlines[decision], tone: toneOf(decision), reasons: reasons.map(sentence)};
  });
}

const dayName = (date: string, i: number): string =>
  `${D.days[i] ?? date}, ${new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC'})}`;

/** The area's day lines above the blocks they come from, with the month as context only. */
export function AreaDayLines({rows, fit}: {rows: AreaDayRow[]; fit?: {band: string | null; said: string}}) {
  return (
    <div class="fb-area-day">
      <h4>{D.heading}</h4>
      {rows.length ? <ul>{rows.map((x, i) => (
        <li key={x.date} class={x.tone}>{dayName(x.date, i)}: <strong>{x.headline}</strong> — {x.reasons.join('. ')}.</li>
      ))}</ul> : <p class="admin-hint">{D.noDays}</p>}
      {fit ? <p>{D.month(fit.band)}</p> : null}
      <p class="admin-meta">{D.scope} {D.label}</p>
    </div>
  );
}
