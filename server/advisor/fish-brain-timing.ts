// Fish Brain wave 2 slice h (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice h): the "when inside your time, and
// with what" of a beach or pier answer. The target's driver card (catalog/advisor/species-drivers.json) carries the CDFG
// beach guides' tide advice ("bite more on an incoming high tide"), their light advice ("early morning or the hour before
// dusk") and its bait words; this applies them to the span the answer reads (the go window, else the angler's free
// time): the parts of it on a rising tide (low to high, the frozen NOAA predictions for the region's reference station,
// catalog/advisor/fish-brain-tides.json), sunrise and sunset at the place, the parts in the first hour after sunrise or
// the hour before sunset, and the parts in both. "Early morning" is read as the first hour after sunrise and dusk as
// sunset; the answer says so. Advice only, quoted with the card's confidence: it never vetoes, never makes a go and
// never moves the window. Tides that do not cover the span, or a place with no point to time the sun at, are named, not
// guessed. Nothing is fetched. Early, unproven.
import type {Card} from './answers/audience.ts';
import {PACIFIC} from './answers/time.ts';
import {sunAltitude, type SpotRequest, type SpotResult} from './fish-brain-spot.ts';
import type {FrozenTides} from './fish-brain-bar.ts';

type Span = {start: string; end: string};
export interface SpotTiming {
  fish: string;
  /** What the times below are read against: the go window, or the angler's free time for any other answer. */
  span: Span & {of: 'go window' | 'free time'};
  /** The parts of the span on a rising tide; [] when none is; null when the predictions do not cover the span. */
  rising: Span[] | null;
  /** The tide predictions read, by station and version. */
  tides: string;
  sunrise: string | null; sunset: string | null;
  /** The parts of the span in the first hour after sunrise or the hour before sunset; null when the sun was not timed. */
  light: Span[] | null;
  /** The parts in both; null when either is null. */
  both: Span[] | null;
  /** The card's own words, its lowest confidence of the two, and its sources. */
  tide_said: string; light_said: string; confidence: string; sources: string[];
  /** The card's bait driver, when it has one. */
  bait: {said: string; sources: string[]} | null;
}

const SUNRISE_ALT = -0.833, LIGHT_MIN = 60;
const HM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minOf = (t: string): number | null => { const m = HM.exec(t); return m ? +m[1]! * 60 + +m[2]! : null; };
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const PARTS = new Intl.DateTimeFormat('en-US', {timeZone: PACIFIC, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'});
const partsOf = (ms: number) => Object.fromEntries(PARTS.formatToParts(ms).map(x => [x.type, x.value]));
/** Epoch ms of local midnight (Pacific) on `date` (YYYY-MM-DD). */
export function pacificMidnight(date: string): number {
  const utc = Date.parse(`${date}T00:00:00Z`);
  // Pacific minus UTC in ms at UTC midnight, which is the afternoon before in Pacific time. The clocks change at 02:00
  // local, so that afternoon and local midnight always share an offset.
  const p = partsOf(utc);
  return utc - (Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!) - utc);
}

/** Wave 2 dst (AGE-2378): the Pacific wall-clock minute of instant `ms`, counted on `date`'s clock face: 0 at its midnight,
 *  negative the day before, 1440 and up the day after. On the two change days this is what a clock reads, not the time
 *  elapsed since midnight (03:00 on the spring day is minute 180, though only 120 minutes have passed). */
export function wallMinutes(ms: number, date: string): number {
  const p = partsOf(ms);
  const days = (Date.UTC(+p.year!, +p.month! - 1, +p.day!) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000;
  return days * 1440 + +p.hour! * 60 + +p.minute! + +p.second! / 60;
}

/** Intersections of two sorted lists of [start, end) minute spans. */
function cross(a: [number, number][], b: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const [s1, e1] of a) for (const [s2, e2] of b) { const s = Math.max(s1, s2), e = Math.min(e1, e2); if (e > s) out.push([s, e]); }
  return out.sort((x, y) => x[0] - y[0]);
}
const spans = (xs: [number, number][]): Span[] => xs.map(([s, e]) => ({start: hhmm(s), end: hhmm(e)}));

/** Local (wall-clock) minutes of `date` on a rising tide (low to high) within [s, e), or null when the predictions do not
 *  bracket it. */
export function risingMinutes(tides: FrozenTides, date: string, s: number, e: number): [number, number][] | null {
  const ev = tides.events.map(x => ({t: Date.parse(x.at), type: x.type})).filter(x => Number.isFinite(x.t))
    .map(x => ({m: wallMinutes(x.t, date), type: x.type})).sort((a, b) => a.m - b.m);
  if (!ev.length || ev[0]!.m > s || ev[ev.length - 1]!.m < e) return null;
  const up: [number, number][] = [];
  for (let i = 1; i < ev.length; i++) if (ev[i - 1]!.type === 'L' && ev[i]!.type === 'H') up.push([Math.round(ev[i - 1]!.m), Math.round(ev[i]!.m)]);
  return cross(up, [[s, e]]);
}

/** Sunrise and sunset at a point ([lon, lat]) on `date`, local wall-clock minutes (altitude -0.833°, as the kayak daylight
 *  check). */
export function sunTimes(date: string, at: [number, number]): {rise: number; set: number} | null {
  const midnight = pacificMidnight(date);
  let rise: number | null = null, set: number | null = null;
  for (let m = 1; m < 1440; m++) {
    const was = sunAltitude(midnight / 1000 + (m - 1) * 60, at) >= SUNRISE_ALT, is = sunAltitude(midnight / 1000 + m * 60, at) >= SUNRISE_ALT;
    if (!was && is && rise === null) rise = wallMinutes(midnight + m * 60000, date);
    if (was && !is) set = wallMinutes(midnight + m * 60000, date);
  }
  return rise !== null && set !== null && set > rise ? {rise, set} : null;
}

/**
 * The timing lines for one beach or pier answer, from its fish's driver card (`card`: SHORE_FISH names it; cardFor reads
 * it), the frozen tide predictions and the place's point (`at`: a shore stretch's end or the pier's centre; null when
 * none). Null for a launch trip, or a card without both tide and light advice. Wave 2 t2: also null for a card whose tide
 * driver found no tide effect (`fit.effect` 'none', as the rockfish card): it has no tide advice to apply.
 */
export function timingOf(req: SpotRequest, result: Pick<SpotResult, 'decision' | 'window'>, card: Pick<Card, 'drivers'> | null, tides: FrozenTides, at: [number, number] | null): SpotTiming | null {
  if (req.mode !== 'shore' && req.mode !== 'pier') return null;
  const d = card?.drivers;
  const tide = d?.tide_current, light = d?.light, bait = d?.bait;
  if (!tide?.value || !light?.value || tide.fit?.effect === 'none') return null;
  const go = result.decision === 'go' && result.window;
  const span = go ? result.window! : req.available;
  const s = minOf(span.start), e = minOf(span.end);
  if (s === null || e === null || e <= s) return null;
  const rising = risingMinutes(tides, req.date, s, e);
  const sun = at ? sunTimes(req.date, at) : null;
  const lit = sun ? cross([[sun.rise, sun.rise + LIGHT_MIN], [sun.set - LIGHT_MIN, sun.set]], [[s, e]]) : null;
  const rank = ['low', 'medium', 'high'], conf = [tide.confidence, light.confidence].sort((a, b) => rank.indexOf(String(a)) - rank.indexOf(String(b)))[0];
  return {
    fish: req.target, span: {start: span.start, end: span.end, of: go ? 'go window' : 'free time'},
    rising: rising ? spans(rising) : null, tides: `${tides.station.name} ${tides.station.id} tide predictions (${tides.version})`,
    sunrise: sun ? hhmm(sun.rise) : null, sunset: sun ? hhmm(sun.set) : null,
    light: lit ? spans(lit) : null, both: rising && lit ? spans(cross(rising, lit)) : null,
    tide_said: tide.value, light_said: light.value, confidence: String(conf ?? 'low'),
    sources: [...new Set([...(tide.sources ?? []), ...(light.sources ?? [])])],
    bait: bait?.value ? {said: bait.value, sources: [...(bait.sources ?? [])]} : null,
  };
}
