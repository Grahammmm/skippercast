// Fishing-friend v1 answer 1, "can I go?" (slice 5, issue #3845; G 2026-11-28 ~13:4x: a safety go/no-go per angler type is core).
// One call per day from the score file's gates, never from habitat, for the port the person leaves from:
//  - small_boat: the shared comfort model's reference boat (a mid-size center console). A ground's block is open only when
//    the ground's own forecast point AND the departure port's forecast point are open in that same block (Comfortable or
//    Bumpy, current alert check, every hour rated). 'go' names each open ground with its comfort and hours, so a go is never
//    borrowed from another point's seas; 'no-go' when every block is closed (marine advisory, or Rough seas at the grounds or
//    on the departure coast); otherwise 'no-call' (old or incomplete alert check, missing forecast hours, unknown comfort, or
//    no forecast for the departure coast). The harbor bar is not judged here (get_best_bets adds the standing bar line).
//  - charter: 'captain-decides'. The skipper makes the go/no-go call; the boat reading rides along as `sea` so the friend can
//    say "it looks rough, boats may cancel".
//  - kayak, shore: 'cannot-clear'. No cited kayak/shore thresholds exist yet (V2-GAPS), so nothing here clears one. A boat
//    'no-go' is also a kayak 'no-go' (a kayak tolerates less than the reference boat; the call only ever gets stricter);
//    shore gets none, because offshore boat seas are not shore or bay conditions.
// Pure: no I/O, no clock, no model call.
import {BLOCKS, type ScoreFile, type ScoreRow} from './best-bets.ts';
import {windowEpochs} from '../answers/conditions.ts';
import {FORECAST_HELD} from '../answers/forecast-clock.ts';

export const ANGLER_TYPES = Object.freeze(['small_boat', 'charter', 'kayak', 'shore'] as const);
export type AnglerType = typeof ANGLER_TYPES[number];
export type BoatCall = 'go' | 'no-go' | 'no-call';
export type SafetyCall = BoatCall | 'captain-decides' | 'cannot-clear' | 'day-over';
export interface SafetyDay {date: string; call: SafetyCall; why: string[]; sea?: BoatCall}

/** A day whose fishing blocks have all ended (best-bets.ts drops ended blocks): reported, never silently dropped (Fable F05b). */
export const DAY_OVER = `today's fishing hours (${String(BLOCKS[0]!.start).padStart(2, '0')}:00-${String(BLOCKS[BLOCKS.length - 1]!.end).padStart(2, '0')}:00) have passed`;

export const NO_THRESHOLDS = 'no checked safety limits for kayak or shore fishing yet, so this is not a go';
export const CAPTAIN_DECIDES = 'the charter captain makes the go/no-go call';
export const SHORE_NOT_BOAT = 'boat sea readings are for offshore, not the beach, rocks or bay';
export const UNRATED = 'not enough forecast to rate the sea';
export const NO_DEPARTURE = 'no rated forecast for the coast you leave from';
export const ROUGH_DEPARTURE = 'rough seas on the coast you leave from';

const open = (r: ScoreRow) => r.gate === 'pass' && r.conditions.value !== null;
const closed = (r: ScoreRow) => r.gate === 'advisory' || r.gate === 'rough';
const uniq = <T>(xs: T[]) => [...new Set(xs)];
const hhmm = (h: number) => `${String(h).padStart(2, '0')}:00`;
const BLOCK = new Map(BLOCKS.map((b, i) => [b.id as string, {start: b.start, end: b.end, i}] as const));

/** Blocks as clock hours in day order, back-to-back blocks joined: morning + midday + evening -> "06:00-12:00, 15:00-18:00". */
export function hoursOf(blocks: readonly string[]): string {
  const runs: {start: number; end: number}[] = [];
  for (const b of uniq(blocks.filter(id => BLOCK.has(id))).map(id => BLOCK.get(id)!).sort((x, y) => x.i - y.i)) {
    const last = runs[runs.length - 1];
    if (last && last.end + 1 === b.start) last.end = b.end; else runs.push({start: b.start, end: b.end});
  }
  return runs.map(r => `${hhmm(r.start)}-${hhmm(r.end + 1)}`).join(', ');
}

/** "date|block" for every block whose departure-coast forecast is open: the only blocks a boat can leave in. */
export function departureOpen(rows: readonly ScoreRow[], departure: string | null): Set<string> {
  return new Set(rows.filter(r => r.point === departure && open(r)).map(r => `${r.date}|${r.block}`));
}

/**
 * The reference-boat call for one day's rows (every ground x remaining block), leaving from `departure` (the port's forecast
 * point). Null when no block of the day is left. A ground's open block counts only with the departure coast's same block open.
 */
export function boatCall(rows: readonly ScoreRow[], departure: string | null): {call: BoatCall; why: string[]} | null {
  if (!rows.length) return null;
  const leave = departureOpen(rows, departure);
  const go = rows.filter(r => open(r) && leave.has(`${r.date}|${r.block}`));
  if (go.length) {
    // Per ground, its comfort words with their hours in day order; grounds that read the same share one line:
    // "Pecho Rock, Diablo coast: comfortable 06:00-12:00" / "Morro Bay coast: comfortable 06:00-09:00; bumpy 09:00-12:00".
    const byArea = new Map<string, Map<string, string[]>>();
    for (const r of go) {
      const comforts = byArea.get(r.area) ?? new Map<string, string[]>();
      comforts.set(r.conditions.comfort, [...comforts.get(r.conditions.comfort) ?? [], r.block]);
      byArea.set(r.area, comforts);
    }
    const lines = new Map<string, string[]>();
    for (const [area, comforts] of byArea) {
      const reading = [...comforts].map(([comfort, blocks]) => `${comfort} ${hoursOf(blocks)}`).join('; ');
      lines.set(reading, [...lines.get(reading) ?? [], area]);
    }
    return {call: 'go', why: [...lines].map(([reading, areas]) => `${areas.join(', ')}: ${reading}`)};
  }
  const dep = rows.filter(r => r.point === departure);
  const of = (rs: readonly ScoreRow[], b: string) => rs.filter(r => r.block === b);
  const depShut = (b: string) => of(dep, b).length > 0 && of(dep, b).every(closed);
  const allShut = (b: string) => of(rows, b).every(closed);
  const blocks = uniq(rows.map(r => r.block));
  if (blocks.every(b => depShut(b) || allShut(b))) {
    const advisory = rows.find(r => r.gate === 'advisory');
    if (advisory) return {call: 'no-go', why: [advisory.conditions.reasons[0] ?? 'marine advisory']};
    return {call: 'no-go', why: [blocks.every(allShut) ? 'rough seas' : ROUGH_DEPARTURE]};
  }
  // 'unchecked' and 'incomplete' end their reasons with why (the alert check, the unrated hours); a passing block with no value
  // had no rated sea, or its calm word was held for an old model run (that cause is said, never hidden behind UNRATED);
  // an open ground whose departure coast has no rated forecast cannot be left for.
  const why = uniq(rows.filter(r => !closed(r) && !open(r))
    .map(r => r.gate === 'pass' ? r.conditions.reasons.find(x => x.startsWith(FORECAST_HELD)) ?? UNRATED : r.conditions.reasons[r.conditions.reasons.length - 1] ?? UNRATED));
  return {call: 'no-call', why: dep.length && why.length ? why : uniq([NO_DEPARTURE, ...why])};
}

/**
 * One safety call per date for this angler type leaving from `departure`. A date with no block left is reported as 'day-over'
 * when `clock` is given (now + region timezone) and every block of that date has ended; without `clock` it is left out as before.
 */
export function safetyCalls(file: ScoreFile, dates: readonly string[], angler: AnglerType, departure: string | null,
  clock?: {now: number; tz: string}): SafetyDay[] {
  return dates.flatMap((date): SafetyDay[] => {
    const boat = boatCall(file.rows.filter(r => r.date === date), departure);
    if (!boat) {
      if (!clock) return [];
      const last = BLOCKS[BLOCKS.length - 1]!;
      const [, end] = windowEpochs(date, clock.tz, {start: last.start, end: last.end});
      return end < clock.now ? [{date, call: 'day-over', why: [DAY_OVER]}] : [];
    }
    if (angler === 'small_boat') return [{date, ...boat}];
    if (angler === 'charter') return [{date, call: 'captain-decides', why: [CAPTAIN_DECIDES, ...boat.why], sea: boat.call}];
    if (angler === 'kayak' && boat.call === 'no-go') return [{date, call: 'no-go', why: boat.why, sea: boat.call}];
    return [{date, call: 'cannot-clear', why: angler === 'shore' ? [NO_THRESHOLDS, SHORE_NOT_BOAT] : [NO_THRESHOLDS], sea: boat.call}];
  });
}
