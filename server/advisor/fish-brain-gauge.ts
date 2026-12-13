// Fish Brain wave 2 wl (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice wl): what NOAA's tide gauge at the
// predictions' own station measured at the last high and low waters before the day, against those predictions. The tide
// times and heights a Fish Brain answer reads (catalog/advisor/fish-brain-tides.json: Port San Luis 9412110, high and low
// predictions) are astronomical predictions; on the Central Coast in December 2026 the water has run well above them. The
// frozen day keeps the daily feed's observed water level at that station (catalog/advisor/fish-brain-day.json
// `water_level`, the feed's water-level source, registry D0094: CO-OPS preliminary 6-minute readings kept on the hour).
// Advice only: it never vetoes, never makes a go and never moves a window or a tide time.
//
// For each predicted high or low water inside the measured hours, the reading is the highest (high water) or lowest (low
// water) hourly reading within an hour of the predicted time, and only when readings fall on both sides of it (or at it),
// so a gap or the record's edge leaves that tide out instead of reading a slope as the peak. Hourly readings can miss the
// true peak by a little, so the line says it reads hourly readings. A record counts only when it is not after the time the
// line is read as of, and the last one is within the source's own age limit then; the gauge and the predictions must be
// the same station and datum. Otherwise the answer says why and reads no number. The read time is the replay's as-of, or
// the gauge retrieval when that is later (the wave buoy pattern, buoyReadAt); the answer then carries `after_as_of`.
import {PACIFIC} from './answers/time.ts';
import type {FrozenTides} from './fish-brain-bar.ts';

export interface GaugeRecord {t: string; ft: number}
/** The frozen day's observed water level (scripts/advisor/freeze-fish-brain-day.mjs gaugeOf). */
export interface FrozenGauge {id: string; name: string | null; url: string | null; station: string; datum: string; checked_at: string | null;
  retrieved_at: string | null; max_age_hours: number; obs: GaugeRecord[]}
/** One predicted high or low water and what the gauge read for it. */
export interface GaugeTide {type: 'H' | 'L'; predicted_at: string; predicted_ft: number; measured_at: string; measured_ft: number; diff_ft: number}
export interface SpotGauge {
  /** One plain line for the first screen. */
  said: string;
  /** The predicted high and low waters inside the measured hours that the gauge read, oldest first (empty when none). */
  tides: GaugeTide[];
  station: string; datum: string; product: string | null; source: string | null; retrieved_at: string | null;
  /** The readings were retrieved after the replay's as-of (read as of the retrieval: gaugeReadAt). */
  after_as_of: boolean;
}

const HOUR = 3_600_000, NEAR_MS = HOUR;
const WHEN = new Intl.DateTimeFormat('en-US', {timeZone: PACIFIC, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
const when = (ms: number) => WHEN.format(new Date(ms)).replace(/\u202f/g, ' ');
const ft1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;
/** A signed difference in words: "0.7 ft above", "0.2 ft below", "at". */
const side = (x: number) => (ft1(x) === 0 ? 'at' : `${Math.abs(ft1(x))} ft ${x > 0 ? 'above' : 'below'}`);

/** The spread of the differences in words: "0.6 to 0.8 ft above", "0.7 ft above", "from 0.2 ft below to 0.3 ft above". */
export function spread(diffs: readonly number[]): string {
  const lo = ft1(Math.min(...diffs)), hi = ft1(Math.max(...diffs));
  if (lo === hi) return `${side(lo)} the predicted height`;
  if (lo >= 0) return `${lo} to ${hi} ft above the predicted height`;
  if (hi <= 0) return `${Math.abs(hi)} to ${Math.abs(lo)} ft below the predicted height`;
  return `from ${side(lo)} to ${side(hi)} the predicted height`;
}

/**
 * The tide gauge line for one answer: `g` the frozen day's (absent in a day frozen before wave 2 wl: no line), `tides` the
 * predictions the answer's tide times come from, `asOf` the replay's as-of, `readAt` the time the line is read as of
 * (asOf, or the gauge retrieval when later: gaugeReadAt).
 */
export function gaugeOf(g: FrozenGauge | undefined, tides: FrozenTides & {datum?: string}, asOf: string, readAt: string = asOf): SpotGauge | null {
  if (!g) return null;
  const at = Date.parse(readAt), now = Date.parse(asOf), got = Date.parse(g.retrieved_at ?? '');
  const base = {tides: [] as GaugeTide[], station: g.station, datum: g.datum, product: g.name, source: g.url, retrieved_at: g.retrieved_at,
    after_as_of: Number.isFinite(got) && Number.isFinite(now) && got > now};
  if (g.station !== tides.station.id || !tides.datum || g.datum !== tides.datum)
    return {...base, said: `the NOAA tide gauge readings (station ${g.station}, ${g.datum}) are not of the station and datum of this answer's tide predictions (${tides.station.id}, ${tides.datum ?? 'no datum'}), so they are not read`};
  const name = `NOAA's ${tides.station.name} tide gauge (${g.station})`;
  if (!Number.isFinite(at) || !Number.isFinite(now) || !Number.isFinite(got) || got > at)
    return {...base, said: `no ${name} reading was retrieved by this replay's time`};
  const recs = g.obs.map(o => ({ms: Date.parse(o.t), ft: o.ft})).filter(o => Number.isFinite(o.ms) && Number.isFinite(o.ft) && o.ms <= at)
    .sort((a, b) => a.ms - b.ms);
  const last = recs.at(-1);
  if (!last) return {...base, said: `${name} has no reading by this replay's time`};
  if (at - last.ms > g.max_age_hours * HOUR)
    return {...base, said: `${name}: its last reading (${when(last.ms)}) was older than its ${g.max_age_hours} h limit when read`};
  const first = recs[0]!.ms;
  const read: GaugeTide[] = tides.events.flatMap(e => {
    const pt = Date.parse(e.at);
    const near = recs.filter(o => Math.abs(o.ms - pt) <= NEAR_MS);
    if (!near.some(o => o.ms <= pt) || !near.some(o => o.ms >= pt)) return [];
    const pick = near.reduce((a, b) => (e.type === 'H' ? b.ft > a.ft : b.ft < a.ft) ? b : a);
    return [{type: e.type, predicted_at: e.at, predicted_ft: e.ft, measured_at: new Date(pick.ms).toISOString().replace('.000Z', 'Z'),
      measured_ft: pick.ft, diff_ft: r2(pick.ft - e.ft)}];
  });
  if (!read.length)
    return {...base, said: `no predicted high or low water falls inside ${name}'s readings (${when(first)} to ${when(last.ms)}) with a reading on each side`};
  const kinds = read.every(x => x.type === 'H') ? 'high water' : read.every(x => x.type === 'L') ? 'low water' : 'high and low water';
  const each = read.length === 1 ? `at the ${kinds} predicted for ${when(Date.parse(read[0]!.predicted_at))}`
    : `at each of the ${read.length} ${kinds}s predicted from ${when(Date.parse(read[0]!.predicted_at))} to ${when(Date.parse(read.at(-1)!.predicted_at))}`;
  return {...base, tides: read, said: `${name} read ${spread(read.map(x => x.diff_ft))} ${each} (the highest or lowest hourly reading within an hour`
    + ` of each); the tide times and heights in this answer are those predictions`};
}

/** The time a gauge line is read as of: the replay's as-of, or the gauge retrieval when later (as buoyReadAt). */
export function gaugeReadAt(g: FrozenGauge | undefined, asOf: string): string {
  const r = g?.retrieved_at;
  return r && Number.isFinite(Date.parse(r)) && Date.parse(r) > Date.parse(asOf) ? r : asOf;
}
