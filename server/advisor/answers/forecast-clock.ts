// How old the regional forecast's model runs are, for the advisor's comfort word
// (BF-stale-never-calmer). The limits are the brief's (web/score.ts FORECAST_AGE):
// past holdHours a calm word is held at unknown, past dropHours (or with a run time
// that cannot be read, or more than an hour ahead) the forecast is not used. The
// feed's completed_at is never read: a cache that rewrites it must not make old runs
// look new. Pure; nothing is kept between calls.
//
// Per model (advisor eval F1, 2026-11-29): the readings come from GFS wind and GFS-Wave
// seas (conditions.ts readHour); ECMWF wind and WAM seas are the second opinion, and the
// comfort rating reads the worse of the two (web/score.ts rateComfort). ECMWF runs twice a
// day and reaches the feed ~8 h late, so its age cycles 8-20 h; letting the oldest of the
// four decide held the whole forecast twice a day while the GFS runs were current. Now the
// GFS runs decide the state. A second-opinion run past holdHours is listed in `stale`: its
// readings still count (so it can only make an hour rougher), but it never vouches for a
// calmer word, so withForecastClock holds Comfortable at Bumpy and claims no agreement.
import {FORECAST_AGE} from '../../../web/score.ts';

export type ForecastClockState = 'fresh' | 'held' | 'unusable';
/** `stale`: second-opinion models whose run is past holdHours (empty when unusable). */
export interface ForecastClock {state: ForecastClockState; ageHours: number | null; stale: readonly string[]}

const HOUR = 3_600_000;
const PRIMARY: readonly string[] = ['gfs_global', 'ncep_gfswave016'];
const SECOND: readonly string[] = ['ecmwf_ifs025', 'ecmwf_wam'];
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
type Model = {data?: unknown; error?: unknown; meta?: {last_run_initialisation_time?: unknown}} | null;

function* runs(feed: unknown) {
  const models = (feed as {forecast?: {models?: Record<string, Model>}} | null)?.forecast?.models ?? {};
  for (const id of [...PRIMARY, ...SECOND]) {
    const m = models[id];
    if (!m || m.error || m.data === undefined || m.data === null) continue;
    yield {id, primary: PRIMARY.includes(id), issued: m.meta?.last_run_initialisation_time};
  }
}

/** Next model-age boundary for a page that expires at the cutoff. */
export function forecastDeadline(feed: unknown, now: number): number {
  let until = Infinity;
  for (const {primary, issued} of runs(feed)) {
    if (!finite(issued)) continue;
    const hold = issued * 1000 + FORECAST_AGE.holdHours * HOUR;
    const drop = issued * 1000 + FORECAST_AGE.dropHours * HOUR;
    if (hold > now) until = Math.min(until, hold);
    else if (primary && drop > now) until = Math.min(until, drop);
  }
  return until;
}

/** The hold reason for an old GFS run. The safety call repeats it (score/safety.ts), so the cause is never hidden. */
export const FORECAST_HELD = 'forecast run is ';
export const heldReason = (ageHours: number | null): string => `${FORECAST_HELD}${ageHours} h old`;
/** Why a Comfortable word reads Bumpy while the second-opinion run is old. */
export const SECOND_STALE = `second forecast model run is over ${FORECAST_AGE.holdHours} h old, so the models are not compared`;

/**
 * The oldest GFS run that carries data and no error decides. A missing clock on any model with data, or any run more than
 * an hour ahead, is never fresh. A second-opinion run older than holdHours is listed in `stale` instead of holding the forecast.
 */
export function forecastClock(feed: unknown, now: number, expire: 'at' | 'after' = 'after'): ForecastClock {
  // A saved port page retires at its deadline. Other readers include the final instant.
  const expired = (age: number, hours: number) => expire === 'at' ? age >= hours * HOUR : age > hours * HOUR;
  const primary: number[] = [], stale: string[] = [];
  let newest = Infinity;
  for (const {id, primary: main, issued} of runs(feed)) {
    if (!finite(issued)) return {state: 'unusable', ageHours: null, stale: []};
    const age = now - issued * 1000;
    newest = Math.min(newest, age);
    if (main) primary.push(age);
    else if (expired(age, FORECAST_AGE.holdHours)) stale.push(id);
  }
  if (!primary.length) return {state: 'unusable', ageHours: null, stale: []};
  const oldest = Math.max(...primary);
  const ageHours = Math.floor(oldest / HOUR);
  if (expired(oldest, FORECAST_AGE.dropHours) || newest < -HOUR) return {state: 'unusable', ageHours, stale: []};
  return {state: expired(oldest, FORECAST_AGE.holdHours) ? 'held' : 'fresh', ageHours, stale};
}
