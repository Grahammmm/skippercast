// Conditions for get_conditions (docs/plans/text-advisor/06-angler-answers.md §
// planning, AD-4): the trip date in the person's words, the fishing window's
// wind, gusts, seas, swell period and direction from the regional forecast feed
// (regions/<id>/region.json intelligence_feed, the same feed the trip checker
// reads through server/trips.ts; its parser is private, so this is a small one
// of our own, tested on tests/fixtures/feeds/intelligence.json), the comfort
// word for the reference boat (answers/comfort.ts), and the NWS small craft /
// gale / hazardous seas alerts for the region's zones (read now: data/alerts.ts).
// Never a catch number, never a clearance.
import {bySeriousness} from '../../../packages/coast/src/alert-order.ts';
import {addDays, daysBetween, localParts, PACIFIC, realDate} from './time.ts';
import {fold} from './resolve.ts';
import {verdictFor, COMFORT_WORD, BOAT_PHRASE} from './comfort.ts';
import {forecastStamp} from '../../../web/forecast-time.ts';
import {longPeriodEvidence, MODEL_GAP, periodAtHeight, rateComfort, REFERENCE_BOAT, type BoatFactors, type FeedHour} from '../../../web/score.ts';
import type {Verdict} from './comfort.ts';
import {heldReason, SECOND_STALE, type ForecastClock} from './forecast-clock.ts';
import type {Region} from '../../types.ts';

export const HORIZON_DAYS = 7;
export interface Window {start: number; end: number}
export const WINDOW: Readonly<Window> = Object.freeze({start: 6, end: 14});
/** comfort_for when the request sent its boat's factors (MYB-2); BOAT_PHRASE, the reference boat, otherwise. */
export const OWN_BOAT_PHRASE = 'your boat';

// ---- dates ------------------------------------------------------------------------------

const WEEKDAYS: [string[], number][] = [
  [['sunday', 'sun', 'domingo', 'dom'], 0], [['monday', 'mon', 'lunes', 'lun'], 1], [['tuesday', 'tue', 'tues', 'martes', 'mar'], 2],
  [['wednesday', 'wed', 'miercoles', 'mie'], 3], [['thursday', 'thu', 'thur', 'thurs', 'jueves', 'jue'], 4],
  [['friday', 'fri', 'viernes', 'vie'], 5], [['saturday', 'sat', 'sabado', 'sab'], 6],
];
export interface TripDates {dates: string[]; beyond_horizon: boolean; days_ahead: number; parsed: boolean; past?: boolean}

/**
 * The local dates a word means (06 § planning step 1): ISO dates; today/hoy;
 * tomorrow/mañana; the day after tomorrow/pasado mañana; a weekday name in
 * English or Spanish (the next one, today counts); "this weekend"/"fin de
 * semana" (both days, from today when it is already the weekend); "next
 * <weekday>" (a week later when it is within three days). Nothing parsed →
 * today, parsed: false. Beyond seven days → beyond_horizon.
 */
export function parseTripDate(text: string | null | undefined, now: number, tz = PACIFIC): TripDates {
  const today = localParts(now, tz), raw = String(text ?? '').trim(), t = ` ${fold(raw)} `;
  const out = (dates: string[], parsed = true): TripDates => {
    const ahead = daysBetween(today.date, dates.at(-1)!);
    return {dates, parsed, days_ahead: daysBetween(today.date, dates[0]!), beyond_horizon: ahead > HORIZON_DAYS, ...(daysBetween(today.date, dates[0]!) < 0 ? {past: true} : {})};
  };
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(raw);
  if (iso && realDate(iso[1])) return out([iso[1]!]);
  if (/ (?:yesterday|ayer) /.test(t)) return out([addDays(today.date, -1)]);
  if (/ (?:day after tomorrow|pasado manana) /.test(t)) return out([addDays(today.date, 2)]);
  if (/ (?:tomorrow|tmrw|tmr|manana) /.test(t)) return out([addDays(today.date, 1)]);
  if (/ (?:today|tonight|this morning|hoy) /.test(t)) return out([today.date]);
  if (/ (?:weekend|fin de semana|finde) /.test(t)) {
    const toSat = (6 - today.weekday + 7) % 7;
    const next = / next weekend | proximo fin de semana /.test(t) && today.weekday !== 0 && today.weekday !== 6 ? 7 : 0;
    if (today.weekday === 0 && !next) return out([today.date]);
    const sat = addDays(today.date, toSat + next);
    return out([sat, addDays(sat, 1)]);
  }
  for (const [names, day] of WEEKDAYS) {
    if (!names.some(n => t.includes(` ${n} `))) continue;
    let ahead = (day - today.weekday + 7) % 7;
    if (names.some(n => t.includes(` last ${n} `))) ahead -= 7;
    else if (/ (?:next|proximo|el otro) /.test(t) && ahead <= 3) ahead += 7;
    return out([addDays(today.date, ahead)]);
  }
  return out([today.date], false);
}

// singleDay's allowlist (fail closed): each piece is matched at the start of the folded text and must end at a word edge.
const ONE_DAY_ISO = /^(\d{4}) (\d{2}) (\d{2})(?= |$)/;
const ONE_DAY_PART = /^(?:(?:(?:early|late) )?(?:in the )?(?:morning|afternoon|evening|night|am|pm)|(?:por|en) la (?:manana|tarde|noche))(?= |$)/;
const ONE_DAY_RELATIVE: [RegExp, number][] = [
  [/^(?:(?:the )?day after tomorrow|pasado manana)(?= |$)/, 2], [/^(?:tomorrow|tmrw|tmr|manana)(?= |$)/, 1],
  [/^(?:today|tonight|this morning|hoy)(?= |$)/, 0],
];
const ONE_DAY_WEEKDAY: [string, number][] = [
  ['sunday|sun|domingo', 0], ['monday|mon|lunes', 1], ['tuesday|tues|tue|martes', 2], ['wednesday|wed|miercoles', 3],
  ['thursday|thurs|thur|thu|jueves', 4], ['friday|fri|viernes', 5], ['saturday|sat|sabado', 6],
];

/**
 * The one day `text` names, or null (slice 8: only such a day records a trip for "how'd it go?"). Fail closed: the
 * WHOLE text (folded: case, accents and punctuation dropped) must be one day from a short list — an ISO date; today,
 * tonight, this morning, tomorrow, the day after tomorrow, hoy, mañana, pasado mañana; one weekday name (English, its
 * short forms, or Spanish) after an optional on/this/next/este/el/el próximo/próximo — optionally with one part of the
 * day (morning, afternoon, evening, night, por/en la mañana/tarde/noche) and at most one more of those day pieces
 * meaning the same date ("Friday (2026-10-02)", "wednesday, today"). The date must also be parseTripDate's single date.
 * Anything else — a weekend, two days, "or", "through", "the following day", "12/01", free text — is null: a miss costs
 * one missing follow-up, never a wrong one. The forecast answer itself is unchanged.
 */
export function singleDay(text: string | null | undefined, now: number, tz = PACIFIC): string | null {
  const when = parseTripDate(text, now, tz);
  if (!when.parsed || when.dates.length !== 1) return null;
  const today = localParts(now, tz);
  let rest = fold(text);
  const days: string[] = [];
  let parts = 0;
  const eat = (m: RegExpExecArray) => { rest = rest.slice(m[0].length).trimStart(); };
  while (rest) {
    let m = ONE_DAY_ISO.exec(rest);
    if (m) { const iso = `${m[1]}-${m[2]}-${m[3]}`; if (!realDate(iso)) return null; days.push(iso); eat(m); continue; }
    if ((m = ONE_DAY_PART.exec(rest))) { parts += 1; eat(m); continue; }
    const relative = ONE_DAY_RELATIVE.find(([re]) => re.test(rest));
    if (relative) { days.push(addDays(today.date, relative[1])); eat(relative[0].exec(rest)!); continue; }
    const weekday = ONE_DAY_WEEKDAY.map(([names, day]) => [new RegExp(`^(?:on )?(?:(this|next|este|el proximo|proximo|el) )?(?:${names})(?= |$)`).exec(rest), day] as const)
      .find(([hit]) => hit);
    if (!weekday) return null;
    const [hit, day] = weekday, ahead = (day - today.weekday + 7) % 7, next = hit![1] === 'next' || /proximo/.test(hit![1] ?? '');
    days.push(addDays(today.date, next && ahead <= 3 ? ahead + 7 : ahead));
    eat(hit!);
  }
  const date = when.dates[0]!;
  return days.length >= 1 && days.length <= 2 && parts <= 1 && days.every(d => d === date) ? date : null;
}

// ---- the regional forecast feed ----------------------------------------------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
type Feed = any;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** Bounds on a reading, the ones the guest app's reader uses (release/rebuild-a/server/tools/feeds.mjs). A value outside them is a broken feed, not weather, and reads as missing. */
const BOUNDS: Readonly<Record<string, readonly [number, number]>> = {wind_speed_10m: [0, 200], wind_gusts_10m: [0, 250], wind_direction_10m: [0, 360], visibility: [0, 300000],
  precipitation: [0, 250], temperature_2m: [-60, 140], wave_height: [0, 125], wind_wave_height: [0, 125], swell_wave_height: [0, 125], secondary_swell_wave_height: [0, 125],
  wind_wave_period: [0, 60], swell_wave_period: [0, 60], swell_wave_direction: [0, 360], secondary_swell_wave_direction: [0, 360]};
/** `end` is the model's meta.data_end_time: an hour after it reads unknown, and so does an hour listed twice, as web/map/forecast-grid.ts sample() does (the end itself is still read). */
export function forecastSample(data: Feed, key: string, time: number, unit: string, end: number | null = null): number | null {
  const h = data?.hourly, i = Array.isArray(h?.time) ? h.time.indexOf(time) : -1;
  if (end !== null && time > end) return null;
  if (data?.hourly_units?.[key] !== unit || data?.hourly_units?.time !== 'unixtime' || i < 0 || h.time.indexOf(time, i + 1) >= 0 || !Array.isArray(h?.[key]) || !finite(h[key][i])) return null;
  const value: number = h[key][i], bounds = BOUNDS[key];
  return bounds && (value < bounds[0] || value > bounds[1]) ? null : value;
}

/**
 * SCA-055: model rows are indexed by the feed's ordered requested points, not by the region manifest. Sample a manifest
 * index only when the feed asked for exactly the manifest's points, in order, at the same coordinates (the saved-trip
 * reader's check in server/alert-policy.ts assessTrip); otherwise a port could be rated with another point's weather.
 */
export function forecastPointsMatch(feed: Feed, region: Region): boolean {
  const expected = region.forecast_points.map(p => [p.id, p.latitude, p.longitude]);
  return JSON.stringify(feed?.forecast?.requested_points) === JSON.stringify(expected);
}

/**
 * Every hour a point's forecast spans (epoch seconds, ascending): the timestamps of all four models readHour scores, with the hours missing between them.
 * Reading fewer models hid rough water whenever they skipped, or ended before, an hour another one had. An hour no model has still counts, so it reads as a gap.
 */
export function forecastTimes(feed: Feed, point: number): number[] {
  const m = feed?.forecast?.models ?? {};
  const listed = (id: string): number[] => { const times = m[id]?.data?.[point]?.hourly?.time; return Array.isArray(times) ? times.filter((t: unknown): t is number => finite(t) && Number.isFinite(new Date(t * 1000).getTime())) : []; };
  const gfs = listed('gfs_global');
  if (!gfs.length) return [];
  const known = [...new Set([...gfs, ...['ncep_gfswave016', 'ecmwf_ifs025', 'ecmwf_wam'].flatMap(id => m[id]?.error ? [] : listed(id))])].sort((a, b) => a - b), out: number[] = [];
  for (const time of known) {
    const last = out.at(-1);
    // A longer jump is a broken timestamp, not a gap in one run.
    if (last !== undefined && time - last <= HORIZON_DAYS * 86400) for (let t = last + 3600; t < time; t += 3600) out.push(t);
    out.push(time);
  }
  return out;
}

export interface Hour extends FeedHour {time: number}

/** One hour at one forecast point: GFS wind and GFS-Wave partitions, with ECMWF wind and WAM seas as the second opinion. */
export function readHour(feed: Feed, point: number, time: number): Hour {
  const m = feed?.forecast?.models ?? {};
  const at = (id: string, key: string, unit: string) => m[id]?.error ? null : forecastSample(m[id]?.data?.[point], key, forecastStamp(key, time), unit, finite(m[id]?.meta?.data_end_time) ? m[id].meta.data_end_time : null);
  // Keep out-of-range distinct from absent before validating the NOAA pair.
  const period = at('ncep_gfswave016', 'wave_period', 's');
  const otherPeriod = at('ecmwf_wam', 'wave_period', 's');
  const valid = period === null || (period > 0 && period <= 60);
  return {
    time, wind: at('gfs_global', 'wind_speed_10m', 'kn'), gust: at('gfs_global', 'wind_gusts_10m', 'kn'), wind_from: at('gfs_global', 'wind_direction_10m', '°'),
    sea: valid ? at('ncep_gfswave016', 'wave_height', 'ft') : null, sea_period: valid ? period : null,
    chop: at('ncep_gfswave016', 'wind_wave_height', 'ft'), chop_period: at('ncep_gfswave016', 'wind_wave_period', 's'),
    swell: at('ncep_gfswave016', 'swell_wave_height', 'ft'), swell_period: at('ncep_gfswave016', 'swell_wave_period', 's'), swell_from: at('ncep_gfswave016', 'swell_wave_direction', '°'),
    secondary: at('ncep_gfswave016', 'secondary_swell_wave_height', 'ft'), secondary_from: at('ncep_gfswave016', 'secondary_swell_wave_direction', '°'),
    other_wind: at('ecmwf_ifs025', 'wind_speed_10m', 'kn'), other_gust: at('ecmwf_ifs025', 'wind_gusts_10m', 'kn'), other_sea: at('ecmwf_wam', 'wave_height', 'ft'),
    other_sea_period: otherPeriod !== null && otherPeriod > 0 && otherPeriod <= 60 ? otherPeriod : null,
  };
}

/** An hour where both forecast models can be compared (models_agree): GFS and ECMWF wind, GFS-Wave and WAM seas all present. */
export const modelsPaired = (h: Hour): boolean => [h.wind, h.other_wind, h.sea, h.other_sea].every(finite);
/** An hour with any second-model reading (ECMWF wind or WAM seas), compared or not. */
export const hasSecondModel = (h: Hour): boolean => finite(h.other_wind) || finite(h.other_sea);

/** Comfort score for one hour, as the app scores it: the full rubric when every part is there, else the limited one (capped); for `boat`'s factors (the reference boat by default). */
export function rateHour(h: Hour, boat: BoatFactors = REFERENCE_BOAT): number | null {
  return rateComfort(h, boat)?.score ?? null;
}

/** The hour's seas come only from a stale WAM run (GFS-Wave sea missing). */
const staleSea = (h: Hour, stale: readonly string[]): boolean => stale.includes('ecmwf_wam') && !finite(h.sea) && finite(h.other_sea);
/** An hour whose wind or seas come only from a stale second-opinion run (forecast-clock.ts `stale`): the GFS / GFS-Wave sample is missing. */
export const staleFill = (h: Hour, stale: readonly string[]): boolean =>
  (stale.includes('ecmwf_ifs025') && !finite(h.wind) && finite(h.other_wind)) || staleSea(h, stale);

/**
 * rateHour under the forecast clock (checker RETURN 1 at 2bcc5f12): a stale run may make an hour rougher but never stands in for a missing
 * current reading, so a stale-filled hour keeps only a Rough score; any calmer score reads unrated (no go, no rank).
 */
export function rateClockedHour(h: Hour, stale: readonly string[], boat: BoatFactors = REFERENCE_BOAT): number | null {
  const score = rateHour(h, boat);
  return score === null || !staleFill(h, stale) || verdictFor({conditions: score}) === 'no-go' ? score : null;
}

/**
 * MYB-2: optional boat factors from a request, checked like dist/boat-handling.js boatFactors
 * (sea clamped to 0.45-2.6, wind to 0.6-1.8, chopPeriod finite and above zero). Anything else,
 * NaN included, is rejected (null), so the reference boat rates the hour. The server never reads
 * a browser's saved boat; only what the caller sends.
 */
export function requestBoat(input: unknown): BoatFactors | null {
  if (!input || typeof input !== 'object') return null;
  const {sea, wind, chopPeriod} = input as Record<string, unknown>;
  if (!finite(sea) || !finite(wind) || !finite(chopPeriod) || chopPeriod <= 0) return null;
  return {sea: Math.min(2.6, Math.max(0.45, sea)), wind: Math.min(1.8, Math.max(0.6, wind)), chopPeriod};
}

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const compass = (deg: number | null): string | null => finite(deg) ? COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16]! : null;
/** A single compass word must apply to every value in the displayed range. */
function commonDirection(values: (number | null)[]): string | null {
  const first = compass(values[0] ?? null);
  return first && values.every(v => compass(v) === first) ? first : null;
}
const round = (n: number | null, step = 1): number | null => finite(n) ? Math.round(n / step) * step : null;
/** `upper: 'up'` rounds the maximum up to a whole foot (1e-9 absorbs float noise), so a printed maximum is never below the value the window rule used; the minimum still rounds to nearest and never exceeds it. */
const range = (values: (number | null)[], step = 1, upper: 'nearest' | 'up' = 'nearest'): [number, number] | null => {
  const v = values.filter(finite);
  if (!v.length) return null;
  const high = upper === 'up' ? Math.ceil(Math.max(...v) - 1e-9) : round(Math.max(...v), step)!;
  return [Math.min(round(Math.min(...v), step)!, high), high];
};

export interface DayConditions {
  date: string; window: string; available: boolean; reason?: string;
  wind_kt: [number, number] | null; wind_from: string | null; gusts_kt: number | null;
  seas_ft: [number, number] | null; sea_period_s: number | null;
  swell_ft: [number, number] | null; swell_period_s: number | null; swell_from: string | null;
  comfort: string; comfort_for: string; models_agree: boolean | null; advisory?: string;
  /** Why a comfort word was held above what the score alone says: Bumpy for a long-period swell hour, for listed hours with no forecast or for an alert check that is unavailable (joined with '; ' in that order), Unknown for an old model run; absent when nothing holds it. */
  comfort_held?: string;
}

/** The day as the model run's age allows (forecast-clock.ts): fresh unchanged; held keeps the readings and a rough word but holds any calmer word at unknown; unusable reads as no forecast.
 * A stale second-opinion run (clock.stale) still counts in the readings, so it can only make a day rougher; it never vouches for a calmer word:
 * Comfortable is held at Bumpy and no model agreement is claimed. */
export function withForecastClock(day: DayConditions, clock: ForecastClock): DayConditions {
  if (!day.available) return day;
  if (clock.state === 'fresh') return clock.stale.length ? withoutSecondOpinion(day) : day;
  if (clock.state === 'held') return day.comfort === COMFORT_WORD['no-go'] ? day : {...day, comfort: COMFORT_WORD.unknown, comfort_held: heldReason(clock.ageHours)};
  return {date: day.date, window: day.window, comfort_for: day.comfort_for, available: false, reason: 'forecast run is more than 36 hours old or has no run time',
    wind_kt: null, wind_from: null, gusts_kt: null, seas_ft: null, sea_period_s: null, swell_ft: null, swell_period_s: null, swell_from: null, comfort: COMFORT_WORD.unknown, models_agree: null};
}

/** A fresh GFS day whose second-opinion run is stale: readings unchanged, agreement unclaimed, Comfortable held at Bumpy (named in comfort_held). */
function withoutSecondOpinion(day: DayConditions): DayConditions {
  if (day.comfort !== COMFORT_WORD.go) return {...day, models_agree: null};
  return {...day, models_agree: null, comfort: COMFORT_WORD.marginal, comfort_held: day.comfort_held ? `${day.comfort_held}; ${SECOND_STALE}` : SECOND_STALE};
}

/** SC0237-01: the reason a Comfortable day is held when the marine alert check is incomplete (the brief's verdict.ts hold, in the advisor's Bumpy). */
export const ALERT_CHECK_UNAVAILABLE = 'the marine alert check is unavailable';
/** SC0237-01: the reason prefix for listed window hours that scored nothing ("N of M hours have no forecast"). */
export const UNRATED_HOURS = /^\d+ of \d+ hours have no forecast/;

/**
 * The fishing window at a forecast point on one local date; `boat` (requestBoat) rates it for the caller's boat, else the reference boat; a boating advisory overlapping
 * the window (`advisories`) makes an available day 'rough', as the brief does. `advisoriesChecked` says the marine alert check was complete (advisoryCheckTime !== null):
 * true is only the default for forecast-only callers, so production callers pass the real result. A Comfortable day with unrated hours or an incomplete alert check says Bumpy and names why.
 * `stale` is the forecast clock's stale second-opinion runs: an hour they alone fill counts only when Rough (rateClockedHour).
 */
export function windowConditions(feed: Feed, region: Region, pointId: string, date: string, window: Window = WINDOW, boat: BoatFactors | null = null, advisories: readonly {event: string}[] = [], advisoriesChecked = true,
  stale: readonly string[] = []): DayConditions {
  return windowsAt(feed, region, pointId)(date, window, boat, advisories, advisoriesChecked, stale);
}

/** Reuse a validated point's local calendar across the windows in a single request.
 * The index belongs to this feed and time zone only. Each window still uses the
 * same hourly samples and scoring as a one-off conditions answer. */
export function windowsAt(feed: Feed, region: Region, pointId: string) {
  const point = region.forecast_points.findIndex(p => p.id === pointId);
  const error = point < 0 || feed?.region_id !== region.id ? 'regional forecast unavailable'
    : !forecastPointsMatch(feed, region) ? 'forecast locations do not match this regional release' : null;
  const byDate = new Map<string, {hour: number; time: number}[]>();
  if (!error) for (const time of forecastTimes(feed, point)) {
    const {date, hour} = localParts(time * 1000, region.timezone);
    const day = byDate.get(date) ?? [];
    day.push({time, hour});
    byDate.set(date, day);
  }
  return (date: string, window: Window, boat: BoatFactors | null, advisories: readonly {event: string}[], advisoriesChecked: boolean, stale: readonly string[]) => {
    const listed = (byDate.get(date) ?? []).filter(t => t.hour >= window.start && t.hour <= window.end), last = listed.at(-1);
    // A forecast that ends inside the window leaves its last hours unread: they count as missing, never as covered.
    if (last) for (let hour = last.hour + 1; hour <= window.end; hour++) listed.push({hour, time: last.time + (hour - last.hour) * 3600});
    const hours = listed.map(t => readHour(feed, point, t.time));
    return rateWindow(region, date, window, boat, advisories, advisoriesChecked, stale, hours, error);
  };
}

function rateWindow(region: Region, date: string, window: Window, boat: BoatFactors | null, advisories: readonly {event: string}[],
  advisoriesChecked: boolean, stale: readonly string[], hours: Hour[], error: string | null): DayConditions {
  const base = {date, window: `${String(window.start).padStart(2, '0')}:00-${String(window.end).padStart(2, '0')}:00`, comfort_for: boat ? OWN_BOAT_PHRASE : BOAT_PHRASE};
  const empty = (reason: string): DayConditions => ({...base, available: false, reason, wind_kt: null, wind_from: null, gusts_kt: null, seas_ft: null, sea_period_s: null,
    swell_ft: null, swell_period_s: null, swell_from: null, comfort: COMFORT_WORD.unknown, models_agree: null});
  if (error || !hours.length) return empty(error ?? 'the forecast does not cover this window yet');
  // Cached timestamps are not measurements; only readHour's validated samples count.
  if (!hours.some(h => [h.wind, h.gust, h.wind_from, h.sea, h.sea_period, h.chop, h.chop_period,
    h.swell, h.swell_period, h.swell_from, h.secondary, h.secondary_from, h.other_wind, h.other_gust, h.other_sea].some(finite))) {
    return empty('no usable forecast measurements for this window');
  }
  const rows = hours.map(hour => ({hour, score: rateClockedHour(hour, stale, boat ?? REFERENCE_BOAT)}));
  const rated = rows.map(r => r.score).filter(finite);
  const verdict: Verdict = rated.length ? verdictFor({conditions: Math.min(...rated)}) : 'unknown';
  const unrated = rows.length - rated.length;
  // A lost hour can also remove the preceding hour's end gust. Keep the
  // missing-hour explanation if that gap alone capped otherwise calm data.
  const explain = verdict === 'go' || (unrated > 0 && verdict === 'marginal' && rows.every(({hour, score}) =>
    score === null || verdictFor({conditions: score}) === 'go' ||
    (hour.gust === null && hour.other_gust === null &&
      verdictFor({conditions: rateComfort(hour, boat ?? REFERENCE_BOAT)?.uncapped ?? null}) === 'go')));
  const swell = explain ? longPeriodHour(rows.filter(r => finite(r.score)).map(r => r.hour), region.timezone) : null;
  const holds = explain && !advisories.length ? [swell, unrated > 0 ? `${unrated} of ${rows.length} hours have no forecast` : null, advisoriesChecked ? null : ALERT_CHECK_UNAVAILABLE].filter((r): r is string => r !== null) : [];
  const agree = hours.filter(modelsPaired);
  return {...base, available: true,
    wind_kt: range(hours.map(h => h.wind)), wind_from: commonDirection(hours.filter(h => finite(h.wind)).map(h => h.wind_from)),
    gusts_kt: round(Math.max(...hours.map(h => h.gust).filter(finite), -Infinity)) ?? null,
    // Checker RETURN 2 at 26d88f8d: a stale-WAM-only sea rejected for scoring is not shown as a current height either; one that scored Rough stays (a warning).
    seas_ft: range(rows.map(({hour: h, score}) => staleSea(h, stale) && score === null ? -Infinity : Math.max(h.sea ?? -Infinity, h.other_sea ?? -Infinity))
      .map(v => v === -Infinity ? null : v), 1, 'up'),
    // A single period next to a range is valid only if it covers each shown sea.
    sea_period_s: commonPeriod(hours.map(h => periodAtHeight(h, Math.max(h.sea ?? -Infinity, h.other_sea ?? -Infinity)))),
    swell_ft: range(hours.map(h => h.swell)), swell_period_s: round(Math.max(...hours.filter(h => finite(h.swell)).map(h => h.swell_period).filter(finite), -Infinity)),
    swell_from: commonDirection(hours.filter(h => finite(h.swell)).map(h => h.swell_from)),
    comfort: advisories.length ? COMFORT_WORD['no-go'] : holds.length ? COMFORT_WORD.marginal : COMFORT_WORD[verdict],
    ...(holds.length ? {comfort_held: holds.join('; ')} : {}),
    models_agree: agree.length ? agree.every(h => Math.abs(h.wind! - h.other_wind!) <= MODEL_GAP.wind && Math.abs(h.sea! - h.other_sea!) <= MODEL_GAP.sea) : null,
    ...(advisories.length ? {advisory: advisories[0]!.event} : {}),
  };
}
const clock = (ms: number, tz: string): string => { const h = localParts(ms, tz).hour; return h === 12 ? 'noon' : h === 0 ? 'midnight' : `${h % 12} ${h < 12 ? 'am' : 'pm'}`; };
/** Match the public brief. No boat scaling and no pair across models or hours. */
function longPeriodHour(hours: readonly Hour[], tz: string): string | null {
  for (const hour of [...hours].sort((a, b) => a.time - b.time)) {
    const evidence = longPeriodEvidence(hour);
    if (evidence === 'separate') return `separate sea height and long-period readings at ${clock(hour.time * 1000, tz)}`;
    if (evidence) return `${evidence.model} long-period ${evidence.swell ? 'swell' : 'seas'} (${Number(evidence.height.toFixed(1))} ft at ${Math.round(evidence.period)} s) at ${clock(hour.time * 1000, tz)}`;
  }
  return null;
}
function commonPeriod(values: (number | null)[]): number | null {
  const first = values[0];
  return finite(first) && values.every(v => v === first) ? round(first) : null;
}

// ---- advisories --------------------------------------------------------------------------

export const ADVISORY = /small craft|gale|storm warning|hurricane force|hazardous seas|high surf|special marine|beach hazards/i;
export interface Advisory {event: string; headline: string | null; zone: string; onset: string | null; ends: string | null}

/** Keep message and event times separate until the reader chooses its window. */
export function marineNotices(daily: Feed, zones: readonly string[], additional?: ReadonlySet<string>) {
  const rows: (Advisory & {effective: string | null; expires: string | null})[] = [];
  for (const zone of zones) {
    const alerts = daily?.sources?.[`alerts-${zone}`]?.data?.alerts;
    if (!Array.isArray(alerts)) continue;
    for (const a of alerts) {
      if (typeof a?.event !== 'string' || (!ADVISORY.test(a.event) && !additional?.has(a.event.trim().toLowerCase()))) continue;
      rows.push({zone, event: a.event, headline: typeof a.headline === 'string' ? a.headline.slice(0, 200) : null,
        onset: a.onset ?? null, effective: a.effective ?? null, ends: a.ends ?? null, expires: a.expires ?? null});
    }
  }
  return rows.sort(bySeriousness);
}

/**
 * NWS alerts for the region's marine zones, from the daily feed or read now (data/alerts.ts):
 * sources['alerts-<zone>'].data.alerts, keeping the boating ones that overlap
 * [from, to] (epoch ms). The most serious comes first: day.advisory names it.
 */
export function advisoriesFrom(daily: Feed, zones: readonly string[], from: number, to: number): Advisory[] {
  const out: Advisory[] = [];
  for (const {zone, event, headline, onset, effective, ends, expires} of marineNotices(daily, zones)) {
    if (Date.parse(onset ?? effective ?? '') > to || Date.parse(ends ?? expires ?? '') < from) continue;
    if (!out.some(o => o.event === event && o.onset === onset)) out.push({event, headline, zone, onset, ends: ends ?? expires});
  }
  return out;
}

/** Oldest required-zone check, or null unless every configured zone has complete evidence (status ok, an alerts array where every notice names its event, a parseable checked_at). No age cutoff. */
export function advisoryCheckTime(sources: Record<string, unknown> | undefined, zones: readonly string[]): string | null {
  if (!zones.length) return null;
  let oldest: string | null = null, oldestTime = Infinity;
  for (const zone of zones) {
    const value = sources?.[`alerts-${zone}`];
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const source = value as {status?: unknown; data?: {alerts?: unknown}; checked_at?: unknown};
    if (source.status !== 'ok' || !Array.isArray(source.data?.alerts) || typeof source.checked_at !== 'string') return null;
    // A notice nobody can read could be a gale, so the zone is not checked.
    if (source.data.alerts.some((a: {event?: unknown} | null) => typeof a?.event !== 'string' || !a.event.trim())) return null;
    const time = Date.parse(source.checked_at);
    if (!Number.isFinite(time)) return null;
    if (time < oldestTime) { oldestTime = time; oldest = source.checked_at; }
  }
  return oldest;
}

/** The zones whose alerts the daily feed checked, for a region (coastal first). */
export function regionZones(region: Region): string[] {
  const zones = Object.values(region.marine_zones ?? {});
  return [...new Set(zones)];
}

/** The region's zones without those that only another part of it (region.json `contexts`) uses. A zone no part names, such as a harbor bar, stays; so do all of them for an unknown point. */
export function pointZones(region: Region, pointId: string): string[] {
  const contexts = region.contexts ?? {}, own = contexts[region.forecast_points.find(p => p.id === pointId)?.context ?? '']?.marine_zones;
  if (!own) return regionZones(region);
  const mine = new Set(Object.values(own)), parts = new Set(Object.values(contexts).flatMap(c => Object.values(c?.marine_zones ?? {})));
  return regionZones(region).filter(zone => mine.has(zone) || !parts.has(zone));
}

/** The local epoch range of [start hour, end hour] on `date` in `tz`, approximately (to the hour). */
export function windowEpochs(date: string, tz: string, window: Window = WINDOW): [number, number] {
  // Find the UTC instant whose local date and hour match, searching around noon UTC of the date.
  const base = Date.parse(`${date}T00:00:00Z`);
  let start = NaN, end = NaN;
  for (let h = -14; h <= 38; h++) {
    const t = base + h * 3600000, p = localParts(t, tz);
    if (p.date !== date) continue;
    if (p.hour === window.start && Number.isNaN(start)) start = t;
    if (p.hour === window.end) end = t + 3599999;
  }
  return [start, end];
}
