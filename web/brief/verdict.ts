// The day verdict (issue #616, walkthrough slice 1): one word for the morning
// window (Comfortable, Marginal, Rough or Unknown) and one sentence naming
// what limits it, so the brief leads with the answer and the detail folds
// below.
//
// - Boat: the one conditions model (web/score.ts). Every hour from sunrise to
//   noon on the brief's date is rated by rateComfort over the regional
//   dual-model feed (the same feed and point as the Conditions view), for the
//   saved boat's factors (MYB-2; the reference 23 ft boat when none is
//   passed), and the window takes its worst hour: 7 and above is
//   Comfortable, under 4 Rough, between Marginal (verdictFor). The sentence
//   names the largest charge in that hour (wind, seas, wind chop or a
//   crossing swell). The advisor's comfort word reads the same function.
// - Shore, Spear and Kayak: their own hourly graders (packages/coast
//   shore-conditions.ts, spear.ts, kayak.ts), worst hour in the same window,
//   Calmer read as Comfortable; the sentence leads with the hour's decisive
//   reasons, costed by the grader's own score table (launch surf, fog or
//   darkness before light wind; bonuses such as dawn or tide never named).
// - Never reassuring on thin evidence: an active marine alert makes the day
//   Rough; partial forecast detail, unrated hours, a run older than its tile
//   limit, a missing alert check, a hazardous bar estimate or an hour in the
//   long-period swell rule (score.ts LONG_PERIOD_SWELL) hold a
//   Comfortable window at Marginal and say why; on a Marginal or Rough day a
//   missing alert check is still named. No forecast reads Unknown.
//   Buoy readings never enter the verdict, so a stale buoy cannot raise it.
//
// A comfort heuristic for planning, not a bite or catch forecast and not a
// safety clearance.
//
// Erasable syntax only: Node tests import this file by type stripping.
import {chargedCosts, FORECAST_AGE, LONG_PERIOD_SWELL, rateComfort, REFERENCE_BOAT, verdictFor, type BoatFactors, type ComfortRating, type FeedHour, type Verdict} from '../score.ts';
import {sample} from '../map/forecast-grid.ts';
import type {ConditionsForecast, ModelRun} from '../conditions.ts';
import type {Profile} from '../profile.ts';
import {KAYAK} from '../../packages/coast/src/kayak.ts';
import {SHORE} from '../../packages/coast/src/shore-conditions.ts';
import {SPEAR} from '../../packages/coast/src/spear.ts';
import {zonedHour} from '../../packages/coast/src/date-format.ts';
import {hazardEndMs, hazardStartMs} from '../../packages/coast/src/alert-window.ts';
import {airAlert, beachAlert, bySeriousness} from '../../packages/coast/src/alert-order.ts';
import type {Brief} from './types.ts';
import {modelAgreement, type Agreement} from './agreement.ts';
import {cap, englishClock, finite, verdictCopy, type VerdictCopy} from './verdict-copy.ts';
import type {Language} from '../i18n.ts';
import type {Units} from '../unit-choice.ts';

const HOUR = 3_600_000;

export type DayVerdict = 'comfortable' | 'marginal' | 'rough' | 'unknown';
export const VERDICT_WORD: Readonly<Record<DayVerdict, string>> = Object.freeze({comfortable: 'Comfortable', marginal: 'Marginal', rough: 'Rough', unknown: 'Unknown'});
const FROM_SCORE: Readonly<Record<Verdict, DayVerdict>> = Object.freeze({go: 'comfortable', marginal: 'marginal', 'no-go': 'rough', unknown: 'unknown'});

/** The morning window ends at local noon: trips run sunrise to noon. */
export const WINDOW_END_HOUR = 12;
/** Without a sunrise time the window starts at this local hour. */
export const DEFAULT_START_HOUR = 6;
/** A model run older than this holds the verdict at Marginal (the Wind and Swell tiles' stale limit). */
export const RUN_STALE_MS = FORECAST_AGE.holdHours * HOUR;
/** A model run older than this is not used at all (v1's usable rule, dist/morning-outlook.js). */
export const RUN_MAX_MS = FORECAST_AGE.dropHours * HOUR;
/** The line packages/coast daily.ts adds to `missing` when the marine alert check is not fresh. */
export const ALERT_CHECK_MISSING = 'Current marine alert check unavailable';
/** K-23: the line it adds for a trip from the beach when the land zones were not checked. It never reads as no notice. */
export const LAND_CHECK_MISSING = 'Surf and beach alerts were not checked';
/** A second charge is named only when it costs at least a point. */
const SECOND_COST = 1;

export interface BriefVerdict {
  /** K-23: what a trip from the beach reads before the verdict: the posted surf and beach notices, or that they were not checked. */
  readonly notices?: string;
  readonly agreement: Agreement | null;
  readonly verdict: DayVerdict;
  /** One sentence: what limits the window, at which hour. */
  readonly limit: string;
  /** Why a Comfortable window is held at Marginal, as one sentence; null when nothing holds it. */
  readonly held: string | null;
  /** The window rated, for example "6 am–noon"; null without one. */
  readonly window: string | null;
  /** Epoch bounds for locale-aware display; the morning ends at local noon. */
  readonly windowBounds?: readonly [number, number];
  /** The worst hour's comfort score out of 10 (boat only); null otherwise. */
  readonly score: number | null;
  /** What graded it: the comfort score, or the profile's own hourly grader. */
  readonly basis: 'comfort-score' | Exclude<Profile, 'boat'>;
}

function local(ms: number, tz: string): {date: string; hour: number} {
  const {day: date, hour} = zonedHour(ms, tz);
  return {date, hour};
}

/** "7 am", "noon", "1 pm" in the region's zone (English; the Spanish clock is verdict-copy.ts localClock). */
export const clockText = englishClock;

/**
 * The hours to rate on `date`: whole hours starting at or after sunrise (or
 * 6 am) and before noon, from the current hour on when the date is today; once
 * the morning has passed, the hours ending by sunset (or 6 pm). Epoch
 * ms, ascending. `covered` says whether the candidates reach the date at all.
 * The hours have no gaps, and a morning runs to noon as its label says: an hour no candidate has is listed, for the caller to count as missing.
 */
export function windowHours(candidates: readonly number[], date: string, tz: string, sunrise: string | null, sunset: string | null, now: Date): {hours: number[]; label: string | null; covered: boolean; bounds?: readonly [number, number]} {
  const riseMs = sunrise ? Date.parse(sunrise) : NaN, setMs = sunset ? Date.parse(sunset) : NaN;
  const afterRise = (ms: number) => Number.isFinite(riseMs) ? ms >= riseMs : local(ms, tz).hour >= DEFAULT_START_HOUR;
  const beforeSet = (ms: number) => Number.isFinite(setMs) ? ms + HOUR <= setMs : local(ms, tz).hour < 18;
  const from = Math.floor(now.getTime() / HOUR) * HOUR;
  const onDate = [...candidates].filter(ms => local(ms, tz).date === date).sort((a, b) => a - b);
  const on = onDate.filter(ms => ms >= from && afterRise(ms) && beforeSet(ms));
  const label = (hours: number[], end: string) => `${clockText(hours[0]!, tz)}–${end}`;
  const filled = (hours: number[], end: number): number[] => {
    const out = [...hours];
    for (let ms = hours[0]!; ms < end; ms += HOUR) if (!hours.some(at => at >= ms && at < ms + HOUR)) out.push(ms);
    return out.sort((a, b) => a - b);
  };
  const morning = on.filter(ms => local(ms, tz).hour < WINDOW_END_HOUR);
  if (morning.length) {
    const noon = morning[0]! + (WINDOW_END_HOUR - local(morning[0]!, tz).hour) * HOUR;
    return {hours: filled(morning, noon), label: label(morning, 'noon'), covered: true, bounds: [morning[0]!, noon]};
  }
  return {hours: on.length ? filled(on, on.at(-1)!) : on, label: on.length ? label(on, clockText(on.at(-1)! + HOUR, tz)) : null, covered: onDate.length > 0, ...(on.length ? {bounds: [on[0]!, on.at(-1)! + HOUR] as const} : {})};
}

const usable = (run: ModelRun | undefined, now: Date): run is ModelRun => !!run && finite(run.issued) && now.getTime() - run.issued * 1000 <= RUN_MAX_MS && run.issued * 1000 - now.getTime() <= HOUR;

/**
 * The hours these timestamps span, ascending, with the ones missing between them. Listing one model's hours alone hid rough water when it
 * skipped an hour another model had, and an hour in none was not counted as missing. A jump of over a week is a broken timestamp, not a gap.
 */
function everyHour(listed: readonly number[]): number[] {
  const out: number[] = [];
  for (const time of [...new Set(listed)].sort((a, b) => a - b)) {
    const last = out.at(-1);
    if (last !== undefined && time - last <= 7 * 24 * HOUR) for (let t = last + HOUR; t < time; t += HOUR) out.push(t);
    out.push(time);
  }
  return out;
}

/** The feed's hourly epochs (ms) and one FeedHour reader over its usable runs; runs with no issue time or over 36 h old read as missing. */
export function feedReader(f: ConditionsForecast, now: Date): {times: number[]; read: (ms: number) => FeedHour; oldestMs: number | null} {
  const runs = Object.fromEntries(['gfs_global', 'ncep_gfswave016', 'ecmwf_ifs025', 'ecmwf_wam'].map(id => [id, f.models[id]]).filter(([, run]) => usable(run as ModelRun | undefined, now)) as [string, ModelRun][]);
  const listed = (data: unknown): number[] => { const times = (data as {hourly?: {time?: unknown}} | undefined)?.hourly?.time; return Array.isArray(times) ? times.filter(finite).map(t => t * 1000).filter(ms => Number.isFinite(new Date(ms).getTime())) : []; };
  // Any wind model opens the list; then every model that read() scores adds its hours, so none can end the morning early for the others.
  const windy = [runs.gfs_global, runs.ecmwf_ifs025].some(run => listed(run?.data).length > 0);
  const times = windy ? everyHour(Object.values(runs).flatMap(run => listed(run.data))) : [];
  const issued = Object.values(runs).map(run => run.issued as number);
  const at = (id: string, key: string, unit: string, epoch: number) => {
    const run = runs[id];
    return run ? sample(run.data, key, epoch, unit, run.end ? {data_end_time: run.end} : null) : null;
  };
  const read = (ms: number): FeedHour => {
    const e = ms / 1000, period = at('ncep_gfswave016', 'wave_period', 's', e), valid = period === null || period > 0;
    return {
      wind: at('gfs_global', 'wind_speed_10m', 'kn', e), gust: at('gfs_global', 'wind_gusts_10m', 'kn', e), wind_from: at('gfs_global', 'wind_direction_10m', '°', e),
      sea: valid ? at('ncep_gfswave016', 'wave_height', 'ft', e) : null, sea_period: valid ? period : null,
      chop: at('ncep_gfswave016', 'wind_wave_height', 'ft', e), chop_period: at('ncep_gfswave016', 'wind_wave_period', 's', e),
      swell: at('ncep_gfswave016', 'swell_wave_height', 'ft', e), swell_period: at('ncep_gfswave016', 'swell_wave_period', 's', e), swell_from: at('ncep_gfswave016', 'swell_wave_direction', '°', e),
      secondary: at('ncep_gfswave016', 'secondary_swell_wave_height', 'ft', e), secondary_from: at('ncep_gfswave016', 'secondary_swell_wave_direction', '°', e),
      other_wind: at('ecmwf_ifs025', 'wind_speed_10m', 'kn', e), other_gust: at('ecmwf_ifs025', 'wind_gusts_10m', 'kn', e), other_sea: at('ecmwf_wam', 'wave_height', 'ft', e),
    };
  };
  return {times, read, oldestMs: issued.length ? now.getTime() - Math.min(...issued) * 1000 : null};
}

type Charge = 'wind' | 'seas' | 'chop' | 'cross';

/**
 * What the score took off one rated hour, by charge, largest first (score.ts chargedCosts: the
 * smaller of the wind and wave burdens at its overlap share, the unpicked one of seas and chop at
 * nothing); wind chop carries the short-chop penalty too. Ties keep wind, seas, chop, cross order.
 */
export function charges(r: ComfortRating): {kind: Charge; cost: number}[] {
  const taken = chargedCosts(r.costs);
  const list: {kind: Charge; cost: number}[] = [
    {kind: 'wind', cost: taken.wind}, {kind: 'seas', cost: taken.seas},
    {kind: 'chop', cost: taken.chop + taken.short}, {kind: 'cross', cost: taken.crossing},
  ];
  return list.filter(c => c.cost > 0).sort((a, b) => b.cost - a.cost);
}

/** Said when the date's daylight hours have all passed. */
export const NO_DAYLIGHT = verdictCopy('en').unknown('noDaylight');
/** Added to the limit sentence when the alert check is missing and the day is not held for it. */
export const NO_ALERT_CHECK = verdictCopy('en').noAlertCheck();

/** Hours of the bar estimate in the window that read hazardous, as "7 am". */
function barHazard(brief: Brief, hours: readonly number[], tz: string, c: VerdictCopy): string | null {
  const hit = (brief.bar?.hazardous ?? []).map(h => Date.parse(h.at)).filter(ms => hours.some(at => Math.abs(at - ms) < HOUR)).sort((a, b) => a - b)[0];
  return hit === undefined ? null : c.bar(c.clock(hit, tz));
}

/** The first rated hour in the long-period swell rule (score.ts LONG_PERIOD_SWELL, which keeps it out of every window), named; the rougher model's seas count. */
export function longPeriodHour(rows: readonly {ms: number; hour: FeedHour}[], tz: string, lang: Language = 'en', u?: Units): string | null {
  const c = verdictCopy(lang, u);
  for (const {ms, hour} of [...rows].sort((a, b) => a.ms - b.ms)) {
    const heights = [hour.sea, hour.other_sea].filter(finite), periods = [hour.sea_period, hour.swell_period].filter(finite).filter(p => p >= LONG_PERIOD_SWELL.period);
    const h = heights.length ? Math.max(...heights) : NaN;
    if (h >= LONG_PERIOD_SWELL.height && periods.length) return c.longPeriod(h, Math.max(...periods), c.clock(ms, tz));
  }
  return null;
}

/** Where the window ends, as the limit sentence says it: the English label's end, or the Spanish clock at the window's end bound. */
const untilText = (label: string, bounds: readonly [number, number] | undefined, tz: string, c: VerdictCopy, lang: Language): string =>
  lang !== 'en' && bounds ? c.clock(bounds[1], tz) : label.split('–')[1]!;

/**
 * The most serious alert leads. Compare its start to the current time, even before sunrise.
 * Give a future start time and name the most serious alert already in force.
 */
function alertSentence(alerts: Brief['alerts'], nowMs: number, tz: string, c: VerdictCopy, limit: string): string {
  const ranked = [...alerts].sort(bySeriousness), lead = ranked[0]!, startsLater = (a: Brief['alerts'][number]) => hazardStartMs(a) > nowMs;
  if (!startsLater(lead)) return c.alert(lead.event, limit);
  const current = ranked.find(a => !startsLater(a));
  return `${c.alertFrom(lead.event, c.clock(hazardStartMs(lead), tz))} ${current ? c.alert(current.event, limit) : limit}`;
}

/**
 * K-23: the hours each beach notice covers, by name. Two zones' notices of one name are joined where they overlap or touch and stay
 * apart where there is a gap. `on`: it goes on past the hour asked about. An unreadable start or end counts as in effect.
 */
export function noticeSpans(alerts: Brief['alerts'], over: Brief['alerts'] = []): Map<string, {from: number; end: number; on: boolean}[]> {
  const spans: ReturnType<typeof noticeSpans> = new Map();
  for (const [list, on] of [[over, false], [alerts, true]] as const) for (const a of list) if (beachAlert(a.event)) {
    const from = hazardStartMs(a), end = hazardEndMs(a);
    spans.set(a.event, [...spans.get(a.event) ?? [], {from: Number.isNaN(from) ? -Infinity : from, end: Number.isNaN(end) ? Infinity : end, on}]);
  }
  for (const [event, list] of spans) {
    const joined: typeof list = [];
    for (const span of list.sort((a, b) => a.from - b.from)) {
      const last = joined.at(-1);
      if (last && span.from <= last.end) Object.assign(last, {end: Math.max(last.end, span.end), on: last.on || span.on});
      else joined.push(span);
    }
    spans.set(event, joined);
  }
  return spans;
}

/** K-23: every surf, beach and coastal flood notice on `brief`'s day by name (with its end when it is over by the hour asked about, or another of its name follows), then a check that is missing; '' when neither. */
export function beachNotices(brief: Pick<Brief, 'alerts' | 'missing' | 'date'> & Partial<Pick<Brief, 'over'>>, nowMs: number, tz: string, c: VerdictCopy): string {
  const named = [...noticeSpans(brief.alerts, brief.over)].flatMap(([event, list]) => list.map(({from, end, on}, i) => {
    const ends = Number.isFinite(end) && (!on || i < list.length - 1);
    if (from > nowMs) return ends ? c.alertSpan(event, from, end, tz) : c.alertFrom(event, (local(from, tz).date === brief.date ? c.clock : c.dayClock)(from, tz));
    return (ends ? c.alertNow(event, end, tz) : c.alert(event, '')).trim();
  }));
  return [...named, ...brief.missing.includes(LAND_CHECK_MISSING) ? [c.noLandCheck()] : []].join(' ');
}

/** K-23: the beach notices in force now, each with its end, that `lead`, the answer for a later day, does not say are in effect; '' when there is none. */
export function noticesUntil(today: Pick<Brief, 'alerts'>, lead: Pick<Brief, 'alerts'> & Partial<Pick<Brief, 'over'>>, nowMs: number, tz: string, c: VerdictCopy): string {
  const said = noticeSpans(lead.alerts, lead.over);
  return [...noticeSpans(today.alerts)].flatMap(([event, list]) => {
    const now = list.find(span => !(span.from > nowMs) && span.end > nowMs);
    return now && Number.isFinite(now.end) && !said.get(event)?.some(span => !(span.from > nowMs)) ? [c.alertNow(event, now.end, tz)] : [];
  }).join(' ');
}

/** The boat verdict from the comfort score over the regional forecast, for `boat`'s factors (the reference boat by default). */
export function boatVerdict(brief: Brief, forecast: ConditionsForecast | null, now: Date, tz: string, boat: BoatFactors = REFERENCE_BOAT, lang: Language = 'en', u?: Units): BriefVerdict {
  const c = verdictCopy(lang, u);
  const unknown = (limit: string, window: string | null = null): BriefVerdict => ({verdict: 'unknown', limit, held: null, window, score: null, basis: 'comfort-score', agreement: null});
  if (!forecast) return unknown(c.unknown('noForecast'));
  const feed = feedReader(forecast, now);
  const {hours, label, covered, bounds} = windowHours(feed.times, brief.date, tz, brief.sunrise, brief.sunset, now);
  if (!hours.length) return unknown(c.unknown(covered ? 'noDaylight' : feed.times.length ? 'beyond' : 'noForecast'));
  const rows = hours.map(ms => ({ms, hour: feed.read(ms)})).map(row => ({...row, rating: rateComfort(row.hour, boat)}));
  const rated = rows.filter((row): row is typeof row & {rating: ComfortRating} => row.rating !== null);
  if (!rated.length) return {...unknown(c.unknown('noBoatWindow'), label), windowBounds: bounds};
  // The limit comes from the hour that rates worst before any cap, so a capped hour never names a charge it does not carry.
  const worst = rated.reduce((a, b) => b.rating.uncapped < a.rating.uncapped ? b : a);
  const score = Math.min(...rated.map(row => row.rating.score));
  const alert = brief.alerts[0];
  let verdict = alert ? 'rough' : FROM_SCORE[verdictFor({conditions: worst.rating.uncapped})];
  const list = charges(worst.rating);
  const at = c.clock(worst.ms, tz);
  let limit: string;
  if (verdict === 'comfortable' || !list.length) {
    const wind = Math.max(...rated.map(row => row.rating.wind)), sea = Math.max(...rated.map(row => row.rating.sea));
    limit = c.calm(wind, sea, untilText(label!, bounds, tz, c, lang));
  } else {
    const [first, second] = list;
    limit = c.limit(c.phrase(first!.kind, worst.rating, worst.hour), at, second && second.cost >= SECOND_COST ? c.phrase(second.kind, worst.rating, worst.hour) : null);
  }
  if (alert) limit = alertSentence(brief.alerts, now.getTime(), tz, c, limit);
  const reasons: string[] = [];
  if (rated.some(row => row.rating.limited)) reasons.push(c.partial());
  if (rated.length < rows.length) reasons.push(c.missing(rows.length - rated.length, rows.length));
  if (feed.oldestMs !== null && feed.oldestMs > RUN_STALE_MS) reasons.push(c.stale(Math.floor(feed.oldestMs / HOUR)));
  if (brief.missing.includes(ALERT_CHECK_MISSING)) reasons.push(c.alertMissing());
  const bar = barHazard(brief, hours, tz, c);
  if (bar) reasons.push(bar);
  const swell = longPeriodHour(rated, tz, lang, u);
  if (swell) reasons.push(swell);
  const held = verdict === 'comfortable' && reasons.length ? c.held(reasons) : null;
  if (held) verdict = 'marginal';
  else if (!alert && brief.missing.includes(ALERT_CHECK_MISSING)) limit = `${limit} ${c.noAlertCheck()}`;
  // Under an alert the day is Rough whatever the hours score, so no score is shown.
  const agreement = modelAgreement(rows);
  const staleAgreement = feed.oldestMs !== null && feed.oldestMs > RUN_STALE_MS && (agreement.state === 'agree' || agreement.state === 'partial');
  return {verdict, limit, held, window: label, windowBounds: bounds, score: alert ? null : score, basis: 'comfort-score', agreement: staleAgreement ? null : agreement};
}

type GradedHour = {at: string; verdict: string; reasons: readonly string[]; surf?: {sneakerScore?: number}};
const GRADE: Readonly<Record<string, DayVerdict>> = {Calmer: 'comfortable', Marginal: 'marginal', Rough: 'rough'};
const RANK: Readonly<Record<DayVerdict, number>> = {comfortable: 0, marginal: 1, rough: 2, unknown: -1};

const band = (r: string) => { const w = r.split(/\s/)[0] ?? ''; return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase(); };
const pick = (table: Readonly<Record<string, number>>, key: string): number => table[key] ?? 0;

/**
 * What one reason string costs its hour, from the grader's own score table
 * (packages/coast kayak.ts KAYAK, shore-conditions.ts SHORE, spear.ts SPEAR).
 * Reasons that cap the hour at Rough on their own (kayak fog or darkness) cost
 * the most; bonuses (tide, dawn or dusk, near high tide) cost below zero and
 * are never named as a limit.
 */
export function reasonCost(profile: Exclude<Profile, 'boat'>, reason: string, hour: {surf?: {sneakerScore?: number}}): number {
  const r = reason.toLowerCase();
  if (profile === 'kayak') {
    if (r === 'fog alert' || r === 'outside daylight') return Infinity;
    if (/^\w+ wind\b/.test(r)) return pick(KAYAK.score.wind, band(reason)) + (r.endsWith(' offshore') ? (band(reason) === 'Light' ? KAYAK.offshore.lightPenalty : KAYAK.offshore.penalty) : 0);
    if (/^\w+ seas\b/.test(r)) return pick(KAYAK.score.seas, band(reason));
    if (r === 'short-period chop') return KAYAK.score.chop;
    if (r === 'surf at the launch') return KAYAK.launch.score;
    return 0;
  }
  if (profile === 'shore') {
    if (/^\w+ surf\b/.test(r)) return pick(SHORE.score.surf, band(reason));
    if (r === 'long-period swell') return hour.surf?.sneakerScore ?? 0;
    if (/^\w+ wind\b/.test(r)) return pick(SHORE.score.wind, band(reason)) + (r.endsWith(' onshore') && band(reason) !== 'Light' ? SHORE.score.onshore : 0);
    if (/tide$/.test(r)) return SHORE.score.tide;
    if (r === 'dawn or dusk') return SHORE.score.twilight;
    return 0;
  }
  if (/^\w+ surge\b/.test(r)) return pick(SPEAR.score.surge, band(reason));
  if (/^\w+ chop$/.test(r)) return pick(SPEAR.score.chop, band(reason));
  if (r.startsWith('clarity estimate ')) { const k = reason.slice('clarity estimate '.length); return pick(SPEAR.score.clarity, k.charAt(0).toUpperCase() + k.slice(1)); }
  if (r === 'clarity unknown') return SPEAR.score.clarity.Unknown;
  if (r === 'near high tide') return SPEAR.score.highTide;
  return 0;
}

/**
 * The reasons that limit a graded hour: those that cost it something, most costly first, at most
 * two. A calmer hour keeps the graders' order (it describes the hour; nothing limits it).
 */
export function limitReasons(profile: Exclude<Profile, 'boat'>, hour: {reasons: readonly string[]; surf?: {sneakerScore?: number}}, grade: DayVerdict): string[] {
  if (grade === 'comfortable') return hour.reasons.slice(0, 2);
  const costed = hour.reasons.map((r, i) => ({r, i, cost: reasonCost(profile, r, hour)})).filter(x => x.cost > 0);
  return costed.length ? costed.sort((a, b) => b.cost - a.cost || a.i - b.i).slice(0, 2).map(x => x.r) : hour.reasons.slice(0, 1);
}

/** The Shore, Spear or Kayak verdict from the profile's own hourly grader. */
export function profileVerdict(brief: Brief, now: Date, tz: string, lang: Language = 'en', u?: Units): BriefVerdict {
  const c = verdictCopy(lang, u);
  const p = brief.profile as Exclude<Profile, 'boat'>;
  const graded: readonly GradedHour[] = (p === 'shore' ? brief.shore?.hours : p === 'spear' ? brief.spear?.hours : brief.kayak?.hours) ?? [];
  const byMs = new Map(graded.map(h => [Date.parse(h.at), h]));
  // The hours of a notice that is over by the hour asked about are not part of this answer: it starts when the notice ends.
  const from = new Date(Math.max(now.getTime(), ...(brief.over ?? []).map(a => Math.ceil(hazardEndMs(a) / HOUR) * HOUR)));
  const {hours, label, covered, bounds} = windowHours([...byMs.keys()].filter(Number.isFinite), brief.date, tz, brief.sunrise, brief.sunset, from);
  const rows = hours.map(ms => { const hour = byMs.get(ms); return {ms, hour: hour!, grade: GRADE[hour?.verdict ?? ''] ?? 'unknown' as DayVerdict}; });
  const rated = rows.filter(row => row.grade !== 'unknown');
  // A freeze or cold notice says nothing about the water, so it is not named beside a beach notice.
  const notices = beachNotices(brief, now.getTime(), tz, c), beach = brief.alerts.some(a => beachAlert(a.event)), first = notices ? {notices} : {};
  const others = brief.alerts.filter(a => !beachAlert(a.event) && !(beach && airAlert(a.event)));
  if (!rated.length) return {...first, verdict: 'unknown', limit: c.unknown(rows.length ? 'noProfileWindow' : covered ? 'noDaylight' : 'noForecast'), held: null, window: label, windowBounds: bounds, score: null, basis: p, agreement: null};
  const worst = rated.reduce((a, b) => RANK[b.grade] > RANK[a.grade] ? b : a);
  const alert = brief.alerts[0];
  let verdict: DayVerdict = alert ? 'rough' : worst.grade;
  // The reasons and their costs come from the grader's own English; only the display text is translated.
  const why = cap(limitReasons(p, worst.hour, worst.grade).map(c.profileReason).join(', ') || c.gradeWord(worst.grade));
  let limit = verdict === 'comfortable' ? c.profileLimit(why, 'through', untilText(label!, bounds, tz, c, lang)) : c.profileLimit(why, 'at', c.clock(worst.ms, tz));
  if (others.length) limit = alertSentence(others, now.getTime(), tz, c, limit);
  const reasons: string[] = [];
  if (rated.length < rows.length) reasons.push(c.missing(rows.length - rated.length, rows.length, true));
  if (brief.missing.includes(ALERT_CHECK_MISSING)) reasons.push(c.alertMissing());
  if (brief.missing.includes(LAND_CHECK_MISSING)) reasons.push(c.landMissing());
  const held = verdict === 'comfortable' && reasons.length ? c.held(reasons) : null;
  if (held) verdict = 'marginal';
  else if (!others.length && brief.missing.includes(ALERT_CHECK_MISSING)) limit = `${limit} ${c.noAlertCheck()}`;
  return {...first, verdict, limit, held, window: label, windowBounds: bounds, score: null, basis: p, agreement: null};
}

/** The brief's verdict for its profile; null before there is a brief. `boat` rates the Boat profile (the reference boat by default). */
export function briefVerdict(brief: Brief | null, forecast: ConditionsForecast | null, now: Date, tz: string, boat: BoatFactors = REFERENCE_BOAT, lang: Language = 'en', u?: Units): BriefVerdict | null {
  if (!brief) return null;
  return brief.profile === 'boat' ? boatVerdict(brief, forecast, now, tz, boat, lang, u) : profileVerdict(brief, now, tz, lang, u);
}
