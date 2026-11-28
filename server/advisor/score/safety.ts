// Fishing-friend v1 answer 1, "can I go?" (slice 5, issue #3845; G 2026-11-28 ~13:4x: a safety go/no-go per angler type is core).
// One call per day from the score file's gates, never from habitat:
//  - small_boat: the shared comfort model's reference boat (a mid-size center console). 'go' when some block of the day is
//    open (Comfortable or Bumpy, current alert check, every hour rated); 'no-go' when every block is closed by a marine
//    advisory or Rough seas; otherwise 'no-call' (old or incomplete alert check, missing forecast hours, unknown comfort).
//  - charter: 'captain-decides'. The skipper makes the go/no-go call; the boat reading rides along as `sea` so the friend can
//    say "it looks rough, boats may cancel".
//  - kayak, shore: 'cannot-clear'. No cited kayak/shore thresholds exist yet (V2-GAPS), so nothing here clears one. A boat
//    'no-go' is also a kayak 'no-go' (a kayak tolerates less than the reference boat; the call only ever gets stricter);
//    shore gets none, because offshore boat seas are not shore or bay conditions.
// Pure: no I/O, no clock, no model call.
import type {ScoreFile, ScoreRow} from './best-bets.ts';

export const ANGLER_TYPES = Object.freeze(['small_boat', 'charter', 'kayak', 'shore'] as const);
export type AnglerType = typeof ANGLER_TYPES[number];
export type BoatCall = 'go' | 'no-go' | 'no-call';
export type SafetyCall = BoatCall | 'captain-decides' | 'cannot-clear';
export interface SafetyDay {date: string; call: SafetyCall; why: string[]; sea?: BoatCall}

export const NO_THRESHOLDS = 'no checked safety limits for kayak or shore fishing yet, so this is not a go';
export const CAPTAIN_DECIDES = 'the charter captain makes the go/no-go call';
export const SHORE_NOT_BOAT = 'boat sea readings are for offshore, not the beach, rocks or bay';
export const UNRATED = 'not enough forecast to rate the sea';

const open = (r: ScoreRow) => r.gate === 'pass' && r.conditions.value !== null;
const closed = (r: ScoreRow) => r.gate === 'advisory' || r.gate === 'rough';
const uniq = (xs: string[]) => [...new Set(xs)];

/** The reference-boat call for one day's rows (every ground x remaining block). Null when no block of the day is left. */
export function boatCall(rows: readonly ScoreRow[]): {call: BoatCall; why: string[]} | null {
  if (!rows.length) return null;
  const go = rows.filter(open);
  if (go.length) {
    // One line per comfort word, blocks in day order: "comfortable: morning, midday".
    const by = new Map<string, string[]>();
    for (const r of go) { const blocks = by.get(r.conditions.comfort) ?? []; if (!blocks.includes(r.block)) blocks.push(r.block); by.set(r.conditions.comfort, blocks); }
    return {call: 'go', why: [...by].map(([comfort, blocks]) => `${comfort}: ${blocks.join(', ')}`)};
  }
  if (rows.every(closed)) {
    const advisory = rows.find(r => r.gate === 'advisory');
    return {call: 'no-go', why: [advisory ? advisory.conditions.reasons[0] ?? 'marine advisory' : 'rough seas']};
  }
  // 'unchecked' and 'incomplete' end their reasons with why (the alert check, the unrated hours); a passing block with no value had no rated sea.
  return {call: 'no-call', why: uniq(rows.filter(r => !closed(r))
    .map(r => r.gate === 'pass' ? UNRATED : r.conditions.reasons[r.conditions.reasons.length - 1] ?? UNRATED))};
}

/** One safety call per date for this angler type; dates with no block left are left out. */
export function safetyCalls(file: ScoreFile, dates: readonly string[], angler: AnglerType): SafetyDay[] {
  return dates.flatMap((date): SafetyDay[] => {
    const boat = boatCall(file.rows.filter(r => r.date === date));
    if (!boat) return [];
    if (angler === 'small_boat') return [{date, ...boat}];
    if (angler === 'charter') return [{date, call: 'captain-decides', why: [CAPTAIN_DECIDES, ...boat.why], sea: boat.call}];
    if (angler === 'kayak' && boat.call === 'no-go') return [{date, call: 'no-go', why: boat.why, sea: boat.call}];
    return [{date, call: 'cannot-clear', why: angler === 'shore' ? [NO_THRESHOLDS, SHORE_NOT_BOAT] : [NO_THRESHOLDS], sea: boat.call}];
  });
}
