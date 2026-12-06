// Fishing Friend brain v1, check 3 slice 1 (spec 012 FR-003 and US2, AgentOrange AGE-937): the first rules-based
// "is it worth going?" read for one species on one day. It joins the driver card's typed fit values
// (catalog/advisor/species-drivers.json) to live SkipperCast data, and names every driver it used:
//  - season: a trip month inside the card's season months helps; a month outside them hurts;
//  - water temperature: the daily feed's NOAA blended sea surface analysis at the open-water cell nearest the harbor.
//    Only a card range with basis catch (a source ties it to fishing success) counts: inside helps, outside hurts.
//    A range that is only where the fish is found or does well (basis range, or no basis) is neutral and carries
//    RANGE_LIMIT, so a habitat or lab range is never read as fishing being better or worse. A card that says
//    temperature is not a driver (use: false) is neutral;
//  - spawning: named when the trip month is in the card's spawning months. It is neutral, because spawning can
//    also mean a closure (get_rules).
// A season or temperature the card has no value for is listed in missing (get_approach's drivers.missing says what
// is missing); a card range with no current reading gets no_reading with what to say.
// No weights and no number: the call is one word (good-timing, poor-timing, mixed, no-call). No model has yet
// beaten the seasonal baseline on held-out reports (AgentOrange Fish Brain M1 walk-forward, 2026-12-04: no call,
// no labelled days), so every read says it is only a seasonal guess (spec 012 US2). Pure: no I/O, no clock.
import type {Card} from '../answers/audience.ts';
import type {Effect} from './explain.ts';

export type Call = 'good-timing' | 'poor-timing' | 'mixed' | 'no-call';
/** One driver as used: what the card says, the live value it was set against, the effect, and a limit to say with it. */
export interface DriverRead {driver: string; card: string; live: string; effect: Effect; limit?: string}
export interface WorthIt {date: string; call: Call; drivers: DriverRead[]; missing?: string[]; no_reading?: string; confidence_words: string}
export interface SeaTemp {f: number; at: string}

/** The words every read carries until a Fish Brain model beats the seasonal baseline on held-out reports (FR-003); the HOW THEY FISH rule says why. */
export const SEASONAL_GUESS = 'only a seasonal guess';
/** Said with a water temperature range that is only where the fish is found or does well (basis range). */
export const RANGE_LIMIT = 'This is where the fish is found or does well, not a fishing-temperature source: it neither favours nor hurts the trip.';
export const NO_SEA_TEMP = 'No current water temperature reading near that harbor.';
/** The trip is beyond the forecast horizon: today's water temperature says nothing about it. */
export const SEA_TOO_FAR = "That day is too far ahead for today's water temperature to mean anything.";
/** The farthest open-water cell that still counts as the harbor's water. */
export const SST_MAX_KM = 25;
const HOUR_MS = 3_600_000;
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Month numbers in the card's (calendar-wrapping) order as runs: [11, 12, 1, 2, 3] is "Nov-Mar", [2, 3, 6, 7] is "Feb-Mar, Jun-Jul". */
export function monthRuns(list: readonly number[]): string {
  const runs: number[][] = [];
  for (const m of list) {
    const run = runs.at(-1);
    if (run && m === run.at(-1)! % 12 + 1) run.push(m); else runs.push([m]);
  }
  return runs.map(r => r.length === 1 ? MONTH[r[0]! - 1] : `${MONTH[r[0]! - 1]}-${MONTH[r.at(-1)! - 1]}`).join(', ');
}

/**
 * The sea surface temperature (F, whole degrees) at the valid cell nearest (lat, lon), from the daily feed's `sst`
 * source. Null unless the source is ok, in degrees C, sampled at one time no more than its max_age_hours old (and not
 * over an hour ahead of now), with an open-water cell within SST_MAX_KM. The same checks as the coast report's.
 */
export function seaTempNear(daily: unknown, lat: number, lon: number, now: number): SeaTemp | null {
  const sst = isRecord(daily) && isRecord(daily.sources) ? daily.sources.sst : null;
  if (!isRecord(sst) || sst.status !== 'ok' || !isRecord(sst.data)) return null;
  const data = sst.data, units = isRecord(data.units) ? data.units : {};
  if (data.kind !== 'sst' || units.analysed_sst !== 'degree_C' || typeof data.sample_at !== 'string' || !Array.isArray(data.samples)) return null;
  const age = now - Date.parse(data.sample_at), maxAge = finite(sst.max_age_hours) ? sst.max_age_hours : 72;
  if (!(age >= -HOUR_MS && age <= maxAge * HOUR_MS)) return null;
  const k = Math.cos(lat * Math.PI / 180);
  let best: number | null = null, bestKm = Infinity;
  for (const s of data.samples as unknown[]) {
    if (!isRecord(s) || s.mask !== 1 || s.time !== data.sample_at || !finite(s.latitude) || !finite(s.longitude) || !finite(s.analysed_sst)) continue;
    const km = Math.hypot((s.latitude - lat) * 110.57, (s.longitude - lon) * k * 111.32);
    if (km < bestKm) { bestKm = km; best = s.analysed_sst; }
  }
  return best === null || bestKm > SST_MAX_KM ? null : {f: Math.round(best * 1.8 + 32), at: data.sample_at.slice(0, 10)};
}

/**
 * The rules-based read for `card` on `date` (YYYY-MM-DD), with `sea` from seaTempNear; when `sea` is null, a card
 * temperature range gets no_reading `seaSay` (NO_SEA_TEMP, or SEA_TOO_FAR for a day beyond the forecast).
 */
export function worthIt(card: Card, date: string, sea: SeaTemp | null, seaSay: string = NO_SEA_TEMP): WorthIt {
  const month = Number(date.slice(5, 7)), trip = MONTH[month - 1]!;
  const drivers: DriverRead[] = [], missing: string[] = [];
  let no_reading: string | undefined;

  const season = card.drivers.season;
  if (season && season.value === null) missing.push('season');
  else if (season?.fit?.months) drivers.push({driver: 'season', card: `best ${monthRuns(season.fit.months)}`, live: trip,
    effect: season.fit.months.includes(month) ? 'helps' : 'hurts'});

  const temp = card.drivers.water_temp;
  if (temp && temp.value === null) missing.push('water_temp');
  else if (temp?.fit?.use === false) drivers.push({driver: 'water_temp', card: 'not a driver', live: 'not used', effect: 'neutral'});
  else if (temp?.fit?.f) {
    const [lo, hi] = temp.fit.f;
    if (!sea) no_reading = seaSay;
    else {
      const live = `${sea.f} F (NOAA satellite, ${sea.at})`;
      drivers.push(temp.fit.basis === 'catch'
        ? {driver: 'water_temp', card: `best fishing ${lo}-${hi} F`, live, effect: sea.f >= lo && sea.f <= hi ? 'helps' : 'hurts'}
        : {driver: 'water_temp', card: `found in ${lo}-${hi} F`, live, effect: 'neutral', limit: RANGE_LIMIT});
    }
  }

  const spawn = card.drivers.spawning;
  if (spawn?.fit?.months?.includes(month)) drivers.push({driver: 'spawning', card: monthRuns(spawn.fit.months), live: trip, effect: 'neutral'});

  const helps = drivers.some(d => d.effect === 'helps'), hurts = drivers.some(d => d.effect === 'hurts');
  const call: Call = helps && hurts ? 'mixed' : helps ? 'good-timing' : hurts ? 'poor-timing' : 'no-call';
  return {date, call, drivers, ...(missing.length ? {missing} : {}), ...(no_reading ? {no_reading} : {}), confidence_words: SEASONAL_GUESS};
}
