// Fish Brain FB05 (specs 014 FB05, DESIGN-BRAIN.md "Choose one"; AGE-2238): the best reachable window across today and the
// next six Pacific dates, or why not. Not a second scorer: each free date that the frozen week covers gets one call of
// FB04's evaluator (fish-brain-spot.ts evaluateSpot) on that date's frozen day, all as of the week's one as-of clock
// (catalog/advisor/fish-brain-week.json, scripts/advisor/freeze-fish-brain-week.mjs). Then one winner among the go answers:
// fit, then evidence, then shorter travel, then earlier start, then area id. A back-by time not after the free-from time
// is no trip on every free date (no evaluator call), checked before coverage; otherwise a date the issue has no hours for,
// or whose hours do not cover the free time, is "no forecast yet", never a poor fit, and a headline without a winner names
// those unknown dates, and the dates whose free time is only partly forecast, instead of ruling them out. Today's hours
// already past at the replay time are clipped.
//
// "Too far" (DESIGN-BRAIN.md "For this trip"): the answer offers one confirm question (a boat: trips under the named trip's
// or the farthest reachable sector's round trip; a beach: leave it out). The page sends the correction back only after the
// angler confirms, keeps it in memory for the visit and drops it on Reset: no profile store, nothing in a URL or cache.
// Served only to the signed-in admin (routes/admin.ts POST /api/admin/fish-brain/week), private, no-store. Early, unproven:
// not a catch prediction, a legal finding, a surf forecast or a navigation clearance.
import {fishBrainSpots, fishBrainWeek as weekCatalog} from './data/catalog.ts';
import {lookupGateRules} from './answers/rules.ts';
import {everyRowLegal} from './score/legal.ts';
import {doorRegions} from './fish-brain-door.ts';
import {ACCESS, BAR_INPUT, BAR_REPORT, beachAlertsFor, CORRECTABLE, corrected, ENTRANCE, HABITAT, HARBOR, LAUNCH_HOURS, MONTH_TABLE, MPA_TAKE, placeRequest, readSpotAsk, SPOT_PRESETS, SURF, useSpotReplay,
  type SpotAsk, type SpotReplayFiles} from './fish-brain-spot-card.ts';
import {FISH_BRAIN_CACHE} from './fish-brain-cache.ts';
import {localSurfAt} from './fish-brain-surf.ts';
import {ClientError} from '../errors.ts';
import {evaluateSpot, ruleModeOf, SEARCH_CAP, SPOT_LABEL, SPOT_RECIPE, type BoatRequest, type FrozenDay, type KayakRequest, type PierRequest, type ShoreRequest, type SpotDecision, type SpotIndex,
  type SpotInputs, type SpotRequest, type SpotResult, type SpotRules} from './fish-brain-spot.ts';

export const WEEK_RECIPE = 'fb05-week-v1';
export interface FrozenWeek extends Omit<FrozenDay, 'date' | 'points' | 'version'> {
  version: string; region_id: string; today: string; horizon_days: number; timezone: string;
  dates: {date: string; points: FrozenDay['points'] | null; why?: string}[];
}
export type WeekTrip = Omit<ShoreRequest, 'date'> | Omit<BoatRequest, 'date'> | Omit<KayakRequest, 'date'> | Omit<PierRequest, 'date'>;
/** Session-only corrections the angler confirmed ("too far"): a boat's round-trip ceiling, beaches left out. */
export interface TooFar {below_nmi?: number | null; places?: string[]}
export type DayState = 'not-free' | 'no-forecast' | 'no-trip' | 'call' | 'no-place';
export interface WeekDay {date: string; state: DayState; decision: SpotDecision | null; why: string; result: SpotResult | null}
export interface WeekResult {
  label: typeof SPOT_LABEL; recipe: string; spot_recipe: string; region_id: string; today: string; issued_at: string; as_of: string;
  covered: string[]; only_today: boolean; headline: string; reasons: string[];
  best: {date: string; result: SpotResult} | null; days: WeekDay[];
  /** Boat only: the round trips (nmi) of the launch's sectors within the trip's current range. */
  reach: number[] | null;
  too_far: {question: string; apply: TooFar} | null; corrections: string[];
  data: SpotResult['data'] | null;
}
export interface WeekInputs {week: FrozenWeek; index: SpotIndex; rules: SpotRules; local_surf?: SpotInputs['local_surf']; beach_alerts?: SpotInputs['beach_alerts']; entrance?: SpotInputs['entrance']; bar?: SpotInputs['bar']; bar_report?: SpotInputs['bar_report'];
  harbor?: SpotInputs['harbor'];
  launch_hours?: SpotInputs['launch_hours']; mpa_take?: SpotInputs['mpa_take']; access?: SpotInputs['access']; habitat?: SpotInputs['habitat']; search_cap?: number; cache?: SpotInputs['cache'];
  /** Wave 2 sf: the RecFIN month table; each date's answer reads its own month's band (absent: every fit is insufficient). */
  months?: SpotInputs['months'];
  /** Wave 2 rw: the time the card is served; every date's answer checks the rules page watch's age as of it. */
  served_at?: string}

const r1 = (x: number) => Math.round(x * 10) / 10;
const minutes = (hhmm: string): number | null => { const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm); return m ? +m[1]! * 60 + +m[2]! : null; };
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
/** The Pacific (week timezone) date and minute of an instant. */
function local(iso: string, timeZone: string): {date: string; min: number} {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'})
    .formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return {date: `${p.year}-${p.month}-${p.day}`, min: (+p.hour! % 24) * 60 + +p.minute!};
}
/** The frozen day the evaluator reads for one week date. */
export function dayOf(week: FrozenWeek, date: string): FrozenDay | null {
  const d = week.dates.find(x => x.date === date);
  if (!d?.points) return null;
  const {dates: _dates, today: _today, horizon_days: _h, timezone: _tz, region_id: _r, ...shared} = week;
  return {...shared, version: `${week.version}:${date}`, date, points: d.points} as FrozenDay;
}

// Wave 2 sf: fit is the RecFIN month band (fish-brain-fit.ts); no band is 'insufficient evidence', never ranked as poor.
const FIT_ORDER = ['favorable', 'mixed', 'insufficient evidence', 'poor'];
const EVIDENCE_ORDER = ['limited', 'insufficient'];
const order = (list: string[], x: string) => { const i = list.indexOf(x); return i < 0 ? list.length : i; };
/** Ranks two go answers: fit, then evidence, then shorter travel, then earlier start, then area id. */
export function rankGo(a: {date: string; result: SpotResult}, b: {date: string; result: SpotResult}): number {
  const area = (r: SpotResult) => `${r.where?.area ?? ''}|${r.where?.sector ?? ''}`;
  return order(FIT_ORDER, a.result.fit) - order(FIT_ORDER, b.result.fit)
    || order(EVIDENCE_ORDER, a.result.evidence) - order(EVIDENCE_ORDER, b.result.evidence)
    || (a.result.trip?.round_trip_nmi ?? 0) - (b.result.trip?.round_trip_nmi ?? 0)
    || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
    || (a.result.window?.start ?? '').localeCompare(b.result.window?.start ?? '')
    || area(a.result).localeCompare(area(b.result));
}

const areaOf = (index: SpotIndex, place: string) => index.shore.find(s => s.habitat_id === place)?.area ?? place;
const reachOf = (index: SpotIndex, trip: Omit<BoatRequest, 'date'>) => [...new Set(index.sea.filter(c => c.launch === trip.launch && (!trip.destination || c.id === trip.destination))
  .map(c => r1(2 * c.corridor_nmi)).filter(n => n <= trip.range_nmi))].sort((a, b) => a - b);

/**
 * The week's answer for one trip. `days`: the dates the angler is free (null: every date). `evaluate` is a test seam
 * (production: FB04's evaluateSpot), called once per free date the week covers.
 */
export function weekWindow(trip: WeekTrip, days: readonly string[] | null, inp: WeekInputs, tooFar: TooFar = {},
    evaluate: (req: SpotRequest, inp: SpotInputs) => SpotResult = evaluateSpot): WeekResult {
  const {week, index} = inp;
  const free = new Set(days ?? week.dates.map(d => d.date));
  const covered = week.dates.filter(d => d.points).map(d => d.date);
  const corrections: string[] = [];
  let req = trip;
  if (req.mode === 'boat' && typeof tooFar.below_nmi === 'number' && Number.isFinite(tooFar.below_nmi)) {
    req = {...req, range_nmi: Math.min(req.range_nmi, Math.max(0, r1(tooFar.below_nmi - 0.1)))};
    corrections.push(`This visit only: trips under ${tooFar.below_nmi} nmi round trip.`);
  }
  const leftOut = req.mode === 'shore' && (tooFar.places ?? []).includes(req.place);
  if (leftOut && req.mode === 'shore') corrections.push(`This visit only: ${areaOf(index, req.place)} left out.`);
  const s0 = minutes(req.available.start), e0 = minutes(req.available.end);
  const now = local(week.as_of ?? week.issued_at, week.timezone);
  const partly = new Set<string>();
  // FB06: one place-window budget for the whole week (DESIGN-BRAIN sizing), shared by the dates in order.
  let left = typeof inp.search_cap === 'number' && inp.search_cap >= 0 ? Math.floor(inp.search_cap) : SEARCH_CAP;

  const out: WeekDay[] = week.dates.map(({date, points, why}) => {
    const day = (state: DayState, text: string, result: SpotResult | null = null): WeekDay => ({date, state, decision: result?.decision ?? null, why: text, result});
    if (!free.has(date)) return day('not-free', 'not one of your free days');
    // What rules a trip out without any forecast comes first: an uncovered date is "no forecast yet" only if a trip could fit.
    if (s0 === null || e0 === null || e0 <= s0) return day('no-trip', 'your back-by time is not after your free-from time: no trip fits');
    if (leftOut && req.mode === 'shore') return day('no-trip', `you marked ${areaOf(index, req.place)} too far for this visit (Reset brings it back)`);
    if (date < now.date) return day('no-trip', 'this date was over by the replay time');
    const start = date === now.date ? Math.max(s0, Math.ceil(now.min / 30) * 30) : s0;
    if (start >= e0) return day('no-trip', `your free time on this date had passed by the replay time (${hhmm(now.min)} Pacific)`);
    if (!points) return day('no-forecast', `no forecast yet: ${why ?? 'the issued forecast has no hours for this date'}`);
    const result = evaluate({...req, date, available: {start: hhmm(start), end: req.available.end}} as SpotRequest,
      {index, day: dayOf(week, date)!, rules: inp.rules, local_surf: inp.local_surf, beach_alerts: inp.beach_alerts, entrance: inp.entrance, bar: inp.bar, bar_report: inp.bar_report, harbor: inp.harbor, launch_hours: inp.launch_hours, mpa_take: inp.mpa_take, access: inp.access, habitat: inp.habitat, search_cap: left, cache: inp.cache, ...(inp.months ? {months: inp.months} : {}), ...(inp.served_at ? {served_at: inp.served_at} : {})});
    left = Math.max(0, left - (result.search?.checked ?? 0));
    if (result.decision === 'no-call') return day('no-forecast', `no forecast yet: ${result.reasons[0] ?? 'not covered'}`, result);
    // FB04 ranks a hazard at one sector above another sector's missing hours: say when part of the free time is unknown.
    const hours = Object.values(points).flatMap(p => p.hours.map(h => +h.t.slice(11, 13) * 60 + +h.t.slice(14, 16)));
    const span = hours.length ? [Math.min(...hours), Math.max(...hours) + 60] as const : null;
    const part = result.decision === 'go' ? ''
      : span && (start < span[0] || e0 > span[1]) ? ` (the forecast covers only ${hhmm(span[0])}-${hhmm(span[1])} of this date: the rest of your free time is unknown)`
      // Wave 2 wk: windows no issued local surf check reaches yet are unknown too, not ruled out by the hazard beside them.
      : (result.search?.uncovered ?? 0) > 0 ? ' (the checks issued so far do not reach part of your free time on this date: the rest of your free time is unknown)' : '';
    if (part) partly.add(date);
    return day('call', `${result.instruction || result.reasons[0] || result.decision}${part}`, result);
  });

  const goes = out.filter(d => d.result?.decision === 'go').map(d => ({date: d.date, result: d.result!})).sort(rankGo);
  // FB06: a capped search on any free date means the week's "best" is unproven: no winner is named.
  const cut = out.filter(d => d.result?.search?.complete === false);
  const best = cut.length ? null : goes[0] ?? null;
  const freeDays = out.filter(d => d.state !== 'not-free');
  const miss = out.find(d => d.state === 'call') ?? out.find(d => d.state === 'no-trip') ?? null;
  // A rejected forecast day says nothing about a free day without one, and a veto on a date's covered hours says nothing
  // about its unforecast hours: name the unknown and partly unknown days instead of ruling them out.
  const unknown = freeDays.filter(d => d.state === 'no-forecast').map(d => d.date);
  const part = freeDays.filter(d => partly.has(d.date));
  const ruled = freeDays.filter(d => d.state === 'no-trip' || (d.state === 'call' && !partly.has(d.date)));
  const why = (d: WeekDay) => d.result?.reasons[0] ?? d.why;
  // Wave 2 wk: never one date's reason for the whole week. One reason shared by every answered ruled-out date is named;
  // otherwise the headline says the reasons differ and each day's line gives its own. Dates with no trip are named only
  // when no date got an answer.
  const dated = (days: readonly WeekDay[]) => {
    const called = days.filter(d => d.state === 'call'), said = new Set((called.length ? called : days.slice(0, 1)).map(why));
    return said.size === 1 ? `: ${[...said][0]}` : ': the reasons differ by date (see each day)';
  };
  const headline = cut.length ? `Search incomplete on ${cut.map(d => d.date).join(', ')}: no best window is named; narrow your area or time.`
    : best ? `Best this week: ${best.result.instruction}`
    : !freeDays.length ? 'No free day chosen: pick at least one date.'
    : unknown.length === freeDays.length ? `No forecast yet for your free days${covered.length ? `: the issued forecast covers ${covered[0]} to ${covered[covered.length - 1]}` : ''}.`
    : !unknown.length && !part.length ? `No compatible window in your free time this week${dated(ruled)}.`
    : [unknown.length ? `No forecast yet for your free time on ${unknown.join(', ')} (unknown, not ruled out)` : '',
      part.length ? `${unknown.length ? 'the' : 'The'} forecast covers only part of your free time on ${part.map(d => d.date).join(', ')} (the rest is unknown, not ruled out); no compatible window in its covered hours${dated(part)}` : '',
      ruled.length ? `no compatible window on your other free days${dated(ruled)}` : ''].filter(Boolean).join('; ') + '.';
  // Wave 2 wk: without a winner, the reasons are one date's: they carry that date.
  const reasons = cut.length ? cut[0]!.result!.reasons : best ? best.result.reasons
    : (miss?.result?.reasons ?? (miss ? [miss.why] : [])).map(r => `${miss!.date}: ${r}`);

  const reach = req.mode === 'boat' ? reachOf(index, req) : null;
  const farthest = best?.result.trip?.round_trip_nmi ?? (reach?.length ? reach[reach.length - 1]! : null);
  const offer = req.mode === 'boat'
    ? farthest !== null ? {question: `Too far? Limit this trip to under ${farthest} nmi round trip for this visit?`, apply: {below_nmi: farthest}} : null
    : req.mode === 'shore' && !leftOut ? {question: `Too far? Leave ${areaOf(index, req.place)} out for this visit?`, apply: {places: [req.place]}} : null;
  const data = (best?.result ?? out.find(d => d.result)?.result)?.data ?? null;
  return {label: SPOT_LABEL, recipe: WEEK_RECIPE, spot_recipe: SPOT_RECIPE, region_id: week.region_id, today: week.today, issued_at: week.issued_at,
    as_of: week.as_of ?? week.issued_at, covered, only_today: covered.length === 1 && covered[0] === week.today, headline, reasons: reasons.slice(0, 3),
    best, days: out, reach, too_far: offer, corrections, data};
}

// ---- the admin route's request and card ----
let WEEK = weekCatalog as unknown as FrozenWeek;
/** Wave 2 g (AGE-2378): serve (or, in a test, pin) one dated replay for the week and the spot card together. */
export function useReplay(files: SpotReplayFiles & {week: FrozenWeek}): void { useSpotReplay(files); WEEK = files.week; }
const INDEX = fishBrainSpots as unknown as SpotIndex;
const DATE = /^\d{4}-\d{2}-\d{2}$/, PLACE = /^[a-z0-9-]{1,64}$/;
/** A trial preset, or (wave 2 w) one indexed place read as the spot ask reads it (`place`, with its way and corrections). */
export interface WeekAsk {region: string; preset: string | null; place?: SpotAsk; days: string[] | null; start: string | null; end: string | null; too_far: TooFar}
const WEEK_FIELDS = ['region', 'preset', 'days', 'start', 'end', 'too_far'];

/** Reads the POST body strictly; anything else is a 400. Nothing in it is stored or logged. Wave 2 w (AGE-2378): with
 *  `place` instead of `preset`, every field but region, days and too_far is the spot ask's (readSpotAsk: its 400s too),
 *  and the region may be left out (the frozen week's); a place is indexed for that region only. */
export function readWeekAsk(body: Record<string, unknown>): WeekAsk {
  const bad = (why: string): never => { throw new ClientError(why); };
  let place: SpotAsk | undefined;
  if (body.place != null) {
    if (body.preset != null) bad('preset or place, not both');
    if (body.region != null && body.region !== WEEK.region_id) bad('place: not indexed for this region');
    place = readSpotAsk(Object.fromEntries(Object.entries(body).filter(([k]) => !WEEK_FIELDS.includes(k) || k === 'start' || k === 'end')));
  }
  const region = place ? WEEK.region_id : typeof body.region === 'string' && doorRegions().some(r => r.id === body.region) ? body.region : bad('unknown region');
  const preset = place ? null : typeof body.preset === 'string' && SPOT_PRESETS.some(p => p.id === body.preset) ? body.preset : bad('unknown trip');
  const days = body.days == null ? null : Array.isArray(body.days) && body.days.length <= 7 && body.days.every(d => typeof d === 'string' && DATE.test(d))
    ? body.days as string[] : bad('days: up to seven YYYY-MM-DD dates');
  const time = (v: unknown, name: string) => place || v == null || v === '' ? null : typeof v === 'string' && minutes(v) !== null ? v : bad(`${name}: HH:MM`);
  const tf = (body.too_far ?? {}) as Record<string, unknown>;
  if (typeof tf !== 'object' || Array.isArray(tf)) bad('too_far: an object');
  const below = tf.below_nmi == null ? null : typeof tf.below_nmi === 'number' && tf.below_nmi > 0 && tf.below_nmi <= 400 ? tf.below_nmi : bad('too_far.below_nmi: 0-400');
  const places = tf.places == null ? [] : Array.isArray(tf.places) && tf.places.length <= 10 && tf.places.every(p => typeof p === 'string' && PLACE.test(p))
    ? tf.places as string[] : bad('too_far.places: up to ten place ids');
  return {region, preset, ...(place ? {place} : {}), days, start: time(body.start, 'start'), end: time(body.end, 'end'), too_far: {below_nmi: below, places}};
}

/** The rules table's answer for the week's dates for one trip's species; null when the table cannot be read. Wave 2 rm:
 *  with the trip's way of fishing, only the rows for that way (everyRowLegal), each entry tagged with it. */
export async function weekRules(db: D1Database | null | undefined, region: string, species: readonly string[], dates: readonly string[], now: number,
  mode?: SpotRequest['mode']): Promise<SpotRules> {
  if (!db) return null;
  const way = mode ? ruleModeOf(mode) : undefined;
  try {
    const rows = await Promise.all(species.map(speciesKey => lookupGateRules(db, {region, speciesKey, now})));
    return species.map((s, i) => ({...everyRowLegal(rows[i]!, s, dates, way), ...(way ? {mode: way} : {})}));
  } catch { return null; }
}

export interface WeekCard extends WeekResult {
  region_name: string; precision: string; preset: string | null; trip: WeekTrip; served_at: string;
  /** Wave 2 w: the place asked (its spot answer's title) and the fields the angler changed; null for a trial preset. */
  place: {id: string; title: string; changed: string[]} | null;
  presets: {id: string; title: string; mode: string; start: string; end: string}[];
  regions: {id: string; name: string; precision: string}[];
}

/** The admin's week card for one ask. Another region than the frozen week's gets its why-not, with no place named. Wave 2
 *  w: a place ask is the spot ask's trip (placeRequest with the same corrections) on each covered date. */
export async function fishBrainWeekCard(db: D1Database | null | undefined, now: number, ask: WeekAsk, week: FrozenWeek = WEEK, index: SpotIndex = INDEX): Promise<WeekCard> {
  const regions = doorRegions().map(r => ({id: r.id, name: r.name, precision: r.precision}));
  const region = regions.find(r => r.id === ask.region)!;
  const spot = ask.place, picked = spot ? placeRequest(spot.place, spot.mode, spot.set.target as string | undefined) : null;
  const preset = picked ? null : SPOT_PRESETS.find(p => p.id === ask.preset)!;
  const {date: _date, ...base} = picked ? corrected(picked.request, spot!.set) : preset!.request;
  const trip = (picked ? base : {...base, available: {start: ask.start ?? base.available.start, end: ask.end ?? base.available.end}}) as WeekTrip;
  const presets = SPOT_PRESETS.map(p => ({id: p.id, title: p.title, mode: p.request.mode, start: p.request.available.start, end: p.request.available.end}));
  const place = picked ? {id: picked.id, title: picked.title, changed: CORRECTABLE[picked.request.mode].filter(f => Object.hasOwn(spot!.set, f))} : null;
  const head = {region_name: region.name, precision: region.precision, preset: preset?.id ?? null, place, trip, served_at: new Date(now).toISOString(), presets, regions};
  if (region.id !== week.region_id) {
    const why = `no reviewed public places or frozen forecast week for ${region.name} yet (${region.precision}): no place is named`;
    const free = new Set(ask.days ?? week.dates.map(d => d.date));
    return {...head, label: SPOT_LABEL, recipe: WEEK_RECIPE, spot_recipe: SPOT_RECIPE, region_id: region.id, today: week.today, issued_at: week.issued_at,
      as_of: week.as_of ?? week.issued_at, covered: [], only_today: false, headline: `No call for ${region.name} this week: ${why}.`, reasons: [why], best: null,
      days: week.dates.map(d => ({date: d.date, state: free.has(d.date) ? 'no-place' : 'not-free', decision: null, why: free.has(d.date) ? why : 'not one of your free days', result: null})),
      reach: null, too_far: null, corrections: [], data: null};
  }
  const rules = await weekRules(db, week.region_id, trip.species, week.dates.map(d => d.date), now, trip.mode);
  return {...head, ...weekWindow(trip, ask.days, {week, index, rules, served_at: head.served_at, local_surf: localSurfAt(SURF, index, week.as_of ?? week.issued_at), beach_alerts: beachAlertsFor(week.as_of ?? week.issued_at), entrance: ENTRANCE, bar: BAR_INPUT, bar_report: BAR_REPORT, harbor: HARBOR, launch_hours: LAUNCH_HOURS, mpa_take: MPA_TAKE, access: ACCESS, habitat: HABITAT, cache: FISH_BRAIN_CACHE, months: MONTH_TABLE}, ask.too_far)};
}
