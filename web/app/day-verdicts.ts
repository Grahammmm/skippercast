// SC2252-06: each day chip says its day's verdict, so the week reads without tapping through.
// The word is the brief's own: currentBrief and currentVerdict at the hour the dock picks on that
// day (web/hour.ts dockTime), from the feeds already loaded, so a day beyond the forecast, under a
// marine alert or with its alert check missing reads exactly as the brief reads it once chosen.
// Each consumer keeps one memoized projection for its clock and zone; it never reads the selected
// day or hour, so scrubbing, playing or choosing a day reuses it, while the profile, boat, limits,
// region, feeds, tide choice and language invalidate it through the signals the brief reads.
import {computed, type ReadonlySignal} from '@preact/signals';
import {useMemo} from 'preact/hooks';
import {chipsAdmitted, verdictPresentation} from '../brief/Brief.tsx';
import {feedReader, WINDOW_END_HOUR, type DayVerdict} from '../brief/verdict.ts';
import type {ConditionsForecast} from '../conditions.ts';
import {rateComfort, type BoatFactors} from '../score.ts';
import {activeBoatFactors} from '../../dist/boat-handling.js';
import {dockTime, horizonDays, localParts} from '../hour.ts';
import {hourParam} from '../state.ts';
import {language, t, type Language, type StringId} from '../i18n.ts';

/** One day's answer: the explicit hour it was read at and the engine's capped verdict with its held and limit sentences. */
export interface DayAnswer {
  readonly at: string | null;
  readonly verdict: DayVerdict;
  readonly held: string | null;
  readonly limit: string | null;
  /** The part of the day the engine rated: the morning, or the rest of the daylight once the morning has passed (web/brief/verdict.ts windowHours); null without a window. */
  readonly rates: 'morning' | 'afternoon' | null;
  /**
   * AGE-2481 pick 02 B: the best hour's comfort score (0-10, the hour table's, for the boat the brief rates) inside
   * the rated window, so a week of Rough mornings can name the least bad one. Null without a window or forecast, and
   * on a day under a marine alert, so an alert day is never offered as the least bad.
   */
  readonly comfort: number | null;
}

const UNKNOWN = (at: string | null): DayAnswer => ({at, verdict: 'unknown', held: null, limit: null, rates: null, comfort: null});
/** The best comfort score among the forecast hours in `bounds` ([start, end) epoch ms); null without hours, or when `alerted`. */
const bestComfort = (forecast: ConditionsForecast | null, bounds: readonly [number, number] | undefined, alerted: boolean, now: Date): number | null => {
  if (!forecast || !bounds || alerted) return null;
  const feed = feedReader(forecast, now), boat = activeBoatFactors() as BoatFactors;
  const scores = feed.times.filter(ms => ms >= bounds[0] && ms < bounds[1]).map(ms => rateComfort(feed.read(ms), boat)?.score)
    .filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
  return scores.length ? Math.max(...scores) : null;
};
/** A morning window starts before noon; the afternoon fallback only ever holds hours from noon on. */
const rates = (bounds: readonly [number, number] | undefined, tz: string): DayAnswer['rates'] =>
  bounds ? localParts(new Date(bounds[0]), tz).hour < WINDOW_END_HOUR ? 'morning' : 'afternoon' : null;
/** SC1722-02: the answers while no live snapshot is admitted (a load under way, failed, or only a saved answer): no day carries a word. */
export const PENDING_DAYS: ReadonlyMap<string, DayAnswer> = new Map();

/** Every horizon day's answer keyed by local day, at `now` in `tz`. `onEvaluate` (tests) is told of each day computed. */
export function dayVerdicts(now: Date, tz: string, {onEvaluate}: {onEvaluate?: (day: string) => void} = {}): ReadonlySignal<ReadonlyMap<string, DayAnswer>> {
  return computed(() => {
    // Gated before any per-day engine work; a settled day with no usable hours still reads Unknown below.
    if (!chipsAdmitted()) return PENDING_DAYS;
    const days = horizonDays(now, tz), lang = language.value, out = new Map<string, DayAnswer>();
    for (const d of days) {
      const at = hourParam(dockTime(d.day, null, now, tz, days).at / 1000);
      onEvaluate?.(d.day);
      try {
        const p = verdictPresentation(now, at, lang), v = p.verdict;
        out.set(d.day, v ? {at, verdict: v.verdict, held: v.held, limit: v.limit, rates: rates(v.windowBounds, tz),
          comfort: v.verdict === 'unknown' ? null : bestComfort(p.forecast, v.windowBounds, !!p.brief?.alerts.length, now)} : UNKNOWN(at));
      } catch { out.set(d.day, UNKNOWN(at)); }
    }
    return out;
  });
}

/** The mounted consumer's answers: one projection per clock value and zone, re-read only when its sources change. */
export function useDayVerdicts(now: Date, tz: string): ReadonlyMap<string, DayAnswer> {
  const ms = now.getTime();
  return useMemo(() => dayVerdicts(new Date(ms), tz), [ms, tz]).value;
}

/** Day options with their verdict word after the day ("Sat · Rough"); a day without an answer (outside the horizon) says Unknown. While no live answer is admitted (PENDING_DAYS) the labels are the days alone. Values are unchanged. */
export const withVerdicts = (options: readonly {value: string; label: string}[], answers: ReadonlyMap<string, DayAnswer>, lang: Language): {value: string; label: string}[] =>
  answers === PENDING_DAYS ? options.map(o => ({value: o.value, label: o.label}))
    : options.map(o => ({value: o.value, label: `${o.label} · ${t(`brief.verdict.${answers.get(o.value)?.verdict ?? 'unknown'}` as StringId, lang)}`}));
