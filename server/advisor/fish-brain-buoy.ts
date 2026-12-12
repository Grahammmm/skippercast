// Fish Brain wave 2 ob (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice ob): what the measuring wave buoys near a
// place recorded before the day, from the CDIP real-time wave buoy records the frozen day carries (catalog/advisor/
// fish-brain-day.json `buoys`, the daily feed's wave-buoys source, registry D0075). Advice only: it never vetoes, never
// makes a go and never moves a window; the limits read the forecast for the trip's hours. A place reads every buoy within
// the day's near_km, nearest first, each named with its exposure; a sheltered buoy (Avila Beach nearshore, inside San Luis
// Obispo Bay) is read only beside a usable open-coast record, so its calmer record never stands alone for a place. A
// record counts only when it is not after the time the line is read as of and within the source's own age limit then;
// otherwise, or with no open-coast buoy near the place, the answer says why. The read time is the replay's as-of, or the
// buoy retrieval when that is later (the HRRR wind_as_of pattern, windAsOfOf); the answer then carries `after_as_of` and
// Details names the retrieval.
import {PACIFIC, daysBetween, localDate} from './answers/time.ts';

export interface BuoyRecord {t: string; ft: number; tp_s: number | null; from: number | null}
export interface FrozenBuoyStation {wmo: string; cdip: string; name: string; lonlat: [number, number]; depth_m: number; setting: string; sheltered?: boolean; page: string; obs: BuoyRecord[]}
/** The frozen day's wave buoy records (scripts/advisor/freeze-fish-brain-day.mjs buoysOf). */
export interface FrozenBuoys {id: string; name: string | null; url: string | null; checked_at: string | null; retrieved_at: string | null;
  max_age_hours: number; near_km: number; stations: FrozenBuoyStation[]}
/** One buoy as an answer reads it: never its position. `measured` null when it has no usable record. */
export interface BuoyRead {name: string; cdip: string; wmo: string; setting: string; depth_m: number; page: string; km: number;
  measured: BuoyRecord | null; high_ft: number | null}
export interface SpotBuoy {
  /** One plain line for the first screen. */
  said: string;
  /** Every buoy within near_km, nearest first (empty when none is near or none was read by the replay's time). */
  buoys: BuoyRead[];
  product: string | null; source: string | null; retrieved_at: string | null;
  /** The records were retrieved after the replay's as-of (read as of the retrieval: buoyReadAt). */
  after_as_of: boolean;
}

const HOUR = 3_600_000, WINDOW_H = 6;
const km = (a: readonly number[], b: readonly number[]) =>
  Math.hypot((a[0]! - b[0]!) * 111.32 * Math.cos((a[1]! + b[1]!) / 2 * Math.PI / 180), (a[1]! - b[1]!) * 110.54);
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const compass = (deg: number) => COMPASS[Math.round(((deg % 360) + 360) % 360 / 22.5) % 16]!;
const WHEN = new Intl.DateTimeFormat('en-US', {timeZone: PACIFIC, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
const when = (ms: number) => WHEN.format(new Date(ms)).replace(/\u202f/g, ' ');
const ft1 = (x: number) => Math.round(x * 10) / 10;

/**
 * The buoy line for one answer: `b` the frozen day's (absent in a day frozen before wave 2 ob: no line), `asOf` the
 * replay's as-of, `date` the trip date, `points` the place's points ([lon, lat]: a shore stretch's end, a pier's centre, a
 * launch's fishing areas; never in the answer), `readAt` the time the line is read as of (asOf, or the buoy retrieval
 * when later: buoyReadAt). A buoy's distance is to the nearest of the points.
 */
export function buoyOf(b: FrozenBuoys | undefined, asOf: string, date: string, points: readonly (readonly [number, number])[], readAt: string = asOf): SpotBuoy | null {
  if (!b || !points.length) return null;
  const at = Date.parse(readAt), now = Date.parse(asOf), got = Date.parse(b.retrieved_at ?? '');
  const base = {product: b.name, source: b.url, retrieved_at: b.retrieved_at, after_as_of: Number.isFinite(got) && Number.isFinite(now) && got > now};
  if (!Number.isFinite(at) || !Number.isFinite(now) || !Number.isFinite(got) || got > at)
    return {...base, said: 'no wave buoy record was read by this replay\'s time', buoys: []};
  const where = points.length > 1 ? 'this launch\'s fishing areas' : 'this place';
  const all = b.stations.map(s => ({s, d: Math.min(...points.map(p => km(p, s.lonlat)))})).filter(x => x.d <= b.near_km).sort((x, y) => x.d - y.d);
  const leeOf = (x: typeof all[number] | undefined, why: string) => x ? `; the ${x.s.name} buoy (${Math.max(1, Math.round(x.d))} km) is sheltered (${x.s.setting}), so it is not read ${why}` : '';
  if (!all.some(x => !x.s.sheltered))
    return {...base, buoys: [], said: `no open-coast wave buoy within ${b.near_km} km of ${where}${leeOf(all[0], 'alone')}`};
  const lim = b.max_age_hours;
  const readOne = (s: FrozenBuoyStation, d: number): {read: BuoyRead; said: string} => {
    const dist = Math.max(1, Math.round(d));
    const meta = {name: s.name, cdip: s.cdip, wmo: s.wmo, setting: s.setting, depth_m: s.depth_m, page: s.page, km: dist};
    const label = `the ${s.name} buoy (${s.setting}, ${dist} km from ${where})`;
    const recs = s.obs.filter(o => Date.parse(o.t) <= at), last = recs.at(-1);
    if (!last) return {read: {...meta, measured: null, high_ft: null}, said: `${label} has no record by this replay's time`};
    const t = Date.parse(last.t);
    if (at - t > lim * HOUR)
      return {read: {...meta, measured: null, high_ft: null}, said: `${label}: its last record (${when(t)}) was older than its ${lim} h limit when read`};
    const high = Math.max(...recs.filter(o => Date.parse(o.t) >= t - WINDOW_H * HOUR).map(o => o.ft));
    const period = last.tp_s === null ? '' : `, peak period ${Math.round(last.tp_s)} s`;
    const dir = last.from === null ? '' : ` from the ${compass(last.from)} (${Math.round(last.from)}°)`;
    const ago = daysBetween(localDate(t), date);
    const before = ago > 0 ? `, ${ago} day${ago === 1 ? '' : 's'} before your day` : '';
    const up = high > last.ft ? `; up to ${ft1(high)} ft in the ${WINDOW_H} h before` : '';
    return {read: {...meta, measured: {...last}, high_ft: ft1(high)}, said: `${label} measured ${ft1(last.ft)} ft${period}${dir} at ${when(t)}${before}${up}`};
  };
  const reads = all.map(({s, d}) => ({...readOne(s, d), sheltered: !!s.sheltered}));
  // A sheltered record is shown only beside a usable open-coast record: an open-coast buoy that is near but stale or not
  // yet recorded leaves the place with no measured open sea, so the calmer bay reading would stand alone.
  if (!reads.some(r => !r.sheltered && r.read.measured)) {
    const open = reads.filter(r => !r.sheltered);
    return {...base, said: open.map(r => r.said).join('. Also, ') + leeOf(all.find(x => x.s.sheltered), 'without a usable open-coast record'),
      buoys: open.map(r => r.read)};
  }
  return {...base, said: reads.map(r => r.said).join('. Also, '), buoys: reads.map(r => r.read)};
}

/** The time a buoy line is read as of: the replay's as-of, or the buoy retrieval when later (only when no replay time is
 *  given, as windAsOfOf). */
export function buoyReadAt(b: FrozenBuoys | undefined, asOf: string): string {
  const r = b?.retrieved_at;
  return r && Number.isFinite(Date.parse(r)) && Date.parse(r) > Date.parse(asOf) ? r : asOf;
}
