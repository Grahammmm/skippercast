// "Is Saturday worth going for rockfish" (docs/plans/text-advisor/06-angler-answers.md
// § planning, FR-2, AD-4, principle 6): the planning brief. get_conditions
// returns it as its `planning` field when the model passes a species (the
// smaller change than a new plan_trip tool: one tool, one call, one intent).
//
//   tripConditions(input, opts)       get_conditions' data: the dates in the person's words (en/es weekdays,
//                                     mañana, "this weekend" → two days, more than 7 days → beyond_horizon),
//                                     the window's wind, gusts, seas, swell and comfort word, the NWS
//                                     advisories per day and `advisory_line`, already written in the reply
//                                     language ("SMALL CRAFT ADVISORY posted for Sat.")
//   planningBrief(env, args, opts)    those, plus the season status from the rules table (lookupGateRules: a
//                                     closed season comes first, a stale row says "double-check", never a
//                                     number), the port's recent activity from the daily answer's inputs
//                                     (dailyInputs), exactly one confidence phrase from the ladder ("recent
//                                     reported activity: Moderate|Low|Insufficient"), and the NWS closer
//
// The ladder is the landing's (answers/confidence.ts, the same rule as
// dist/bite-evidence.js) for the species asked about; a published skipper
// report of that species in the last three days lifts Insufficient to Low
// (positive reports exist, coverage weaker: docs/bite-evidence.md's Low),
// never to Moderate. No probability, no catch number, no clearance.
import {homePorts as ports} from '../data/catalog.ts';
import {portName, portRegion} from '../links.ts';
import {landingNames, resolvePort, resolveSpecies} from './resolve.ts';
import {regionConfig} from '../data/regions.ts';
import {dailyFeed, intelligenceFeed, feedReader} from '../data/feeds.ts';
import type {FeedReader} from '../data/feeds.ts';
import {advisoriesFrom, advisoryCheckTime, parseTripDate, regionZones, requestBoat, windowConditions, windowEpochs, withForecastClock, WINDOW, HORIZON_DAYS} from './conditions.ts';
import {forecastClock} from './forecast-clock.ts';
import {advisorBarCheck, withBarHold} from './bar.ts';
import type {Advisory, DayConditions, Window} from './conditions.ts';
import {coversLanding, reportEvidence, CONFIDENCE_WORDS} from './confidence.ts';
import type {Confidence, LandingReport} from './confidence.ts';
import {boatSeasonGap, gearBan, gearBansAt, closedOn, closedWindow, lapsedWith, lookupGateRules, sharedClosure} from './rules.ts';
import type {Rule} from './rules.ts';
import {dailyInputs, seasonOpen} from './reports.ts';
import {closureWords, expired, pickRule, speciesLabel} from './fishid.ts';
import {daysBetween, localDate} from './time.ts';
import {canonicalSpecies, reportSpeciesKey} from '../vision/species.ts';
import {t} from '../strings.ts';
import {TOOL_RESULT_MAX} from '../tools/tool.ts';
import type {Env} from '../../env.ts';
import type {AdvisorContactRow, AdvisorSettings, Language} from '../types.ts';

const FORECAST_POINT = new Map(ports.ports.map(p => [p.id, p.forecast_point] as const));
const hourOf = (v: unknown): number | null => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 23 ? v as number : null;

export interface PlanningOptions {
  now: number; language: Language;
  deps?: {feeds?: (url: string) => Promise<unknown>} | null;
  contact?: Pick<AdvisorContactRow, 'home_port'> | null;
  settings?: Pick<AdvisorSettings, 'regionDefault'>;
}

/** A feed reader that reads each URL once per brief (the conditions, the daily inputs and the ladder share the daily feed). */
function once(read: FeedReader): FeedReader {
  const seen = new Map<string, ReturnType<FeedReader>>();
  return url => { let p = seen.get(url); if (!p) { p = read(url); seen.set(url, p); } return p; };
}

/** "today", "tomorrow", "Sat" / "hoy", "mañana", "el sábado": how a reply names a trip date. */
export function dayWord(date: string, today: string, language: Language): string {
  const ahead = daysBetween(today, date);
  if (ahead === 0) return t(language, 'day_today');
  if (ahead === 1) return t(language, 'day_tomorrow');
  const d = new Date(`${date}T12:00:00Z`);
  return language === 'es' ? `el ${new Intl.DateTimeFormat('es', {weekday: 'long', timeZone: 'UTC'}).format(d)}`
    : new Intl.DateTimeFormat('en-US', {weekday: 'short', timeZone: 'UTC'}).format(d);
}
const joinAnd = (items: string[], language: Language): string => items.length < 2 ? items.join('') : t(language, 'words_and', {a: items.slice(0, -1).join(', '), b: items.at(-1)!});

/**
 * The advisory sentence a planning reply starts with (AD-4): each event in
 * capitals with the days it overlaps the fishing window, gale first.
 * "SMALL CRAFT ADVISORY posted for Sat and Sun." Null when there is none.
 */
export function advisoryLine(byDay: {date: string; advisories: Advisory[]}[], today: string, language: Language): string | null {
  const events: {event: string; dates: string[]}[] = [];
  for (const day of byDay) for (const a of day.advisories) {
    const e = events.find(x => x.event === a.event);
    if (e) { if (!e.dates.includes(day.date)) e.dates.push(day.date); } else events.push({event: a.event, dates: [day.date]});
  }
  if (!events.length) return null;
  return events.map(e => t(language, 'planning_advisory', {event: e.event.toUpperCase(), days: joinAnd(e.dates.map(d => dayWord(d, today, language)), language)})).join(' ');
}

/** True when the reply's first sentence names one of the advisory events in capitals (the backstop's check, engine.ts). */
export function leadsWithAdvisory(reply: string, events: readonly string[]): boolean {
  const first = String(reply ?? '').trim().split(/(?<=[.!?])\s+/)[0] ?? '';
  return events.some(e => first.includes(e.toUpperCase()));
}

/** `boat`: optional comfort factors ({sea, wind, chopPeriod}, conditions.ts requestBoat); absent or invalid rates the reference boat. */
export interface ConditionsInput {port: string; date?: string | null; start_hour?: unknown; end_hour?: unknown; boat?: unknown}

/** get_conditions' result (04 § Tools, 06 § planning steps 1-3). Advisories before the numbers. */
export async function tripConditions(input: ConditionsInput, opts: PlanningOptions & {read?: FeedReader}): Promise<Record<string, unknown>> {
  const resolved = resolvePort(String(input.port ?? ''), opts.contact ?? null, opts.settings);
  const region = resolved ? regionConfig(portRegion(resolved.port)) : null;
  if (!resolved || !region) return {error: 'unknown port'};
  const port = resolved.port, tz = region.timezone, language = opts.language, today = localDate(opts.now, tz);
  const start = hourOf(input.start_hour) ?? WINDOW.start, end = hourOf(input.end_hour) ?? WINDOW.end;
  const window: Window = start < end ? {start, end} : WINDOW;
  const when = parseTripDate(typeof input.date === 'string' ? input.date : '', opts.now, tz);
  const head = {port, port_name: portName(port), asked: input.date ?? null, dates: when.dates, date_understood: when.parsed};
  if (when.past) return {...head, error: 'that date has passed'};
  if (when.beyond_horizon) return {...head, beyond_horizon: true,
    horizon_line: t(language, 'planning_beyond_horizon', {days: HORIZON_DAYS, day: dayWord(when.dates[0]!, today, language)}),
    note: 'The forecast only reaches 7 days. Say so (horizon_line) and offer to check closer to the day.'};

  const read = opts.read ?? once(feedReader(opts.deps));
  const [intel, daily] = await Promise.all([intelligenceFeed(region, read), dailyFeed(region, read)]);
  const pointId = FORECAST_POINT.get(port) ?? region.forecast_points[0]?.id ?? '';
  const clock = forecastClock(intel, opts.now), boat = requestBoat(input.boat);
  const zones = regionZones(region);
  const advisoriesAsOf = advisoryCheckTime(daily?.sources, zones);
  const byDay = when.dates.map(date => { const [from, to] = windowEpochs(date, tz, window); return {date, advisories: daily ? advisoriesFrom(daily, zones, from, to) : []}; });
  // SC0022-08: the brief's harbour-bar hold (bar.ts), once per day, before the clock; an unusable run is read as no forecast, so its bar is unjudged.
  const bars = byDay.map(d => advisorBarCheck({intel: clock.state === 'unusable' ? null : intel, daily, region, port, pointId, date: d.date, window}));
  const days: DayConditions[] = byDay.map((d, i) => withForecastClock(withBarHold(windowConditions(intel, region, pointId, d.date, window, boat, d.advisories, advisoriesAsOf !== null, clock.stale), bars[i], tz), clock));
  const [from] = windowEpochs(when.dates[0]!, tz, window), [, to] = windowEpochs(when.dates.at(-1)!, tz, window);
  const alerts = daily ? advisoriesFrom(daily, zones, from, to) : null;
  const line = alerts?.length ? advisoryLine(byDay, today, language) : null;
  return {
    ...head, beyond_horizon: false,
    advisories: alerts ?? [],
    advisories_checked: advisoriesAsOf !== null,
    advisories_as_of: advisoriesAsOf,
    lead_with_advisory: Boolean(alerts?.length),
    ...(line ? {advisory_line: line} : {}),
    days,
    ...(bars.some(Boolean) ? {bar_checks: bars} : {}),
    forecast_issued: intel?.completed_at ?? null,
    forecast_age_hours: clock.ageHours,
    note: [alerts?.length ? `Start the reply with advisory_line (the word in capitals, SMALL CRAFT ADVISORY), and end with "${t(language, 'nws_closer')}"` : null,
      advisoriesAsOf === null ? 'NWS advisories could not be checked: say so and point to the NWS forecast.' : null,
      bars.some(Boolean) ? 'Use bar_checks to name a hazardous hour or say the bar was not judged; it is not an official bar report.' : null,
      'Comfort is for a mid-size center console; the person\'s own boat may differ. Never say the harbor bar is open or closed. Never give a percentage or a catch number.'].filter(Boolean).join(' '),
  };
}

// ---- season, activity, confidence -----------------------------------------------------------

export type SeasonStatus = 'open' | 'limited' | 'closed' | 'no_rule';
export interface Season {status: SeasonStatus; stale: boolean; source_name: string | null; source_url: string | null; checked: string | null; line: string; link: string}

/**
 * How a row's named closed window (rules.ts closedWindow) binds on `date`: null outside it; 'limited' when it is boat-only or
 * another row of the same level reads open that day (the Southern Oct-Dec nearshore closure beside the offshore-only season,
 * AGE-915), so shore, dive or other fish may still be legal; 'full' otherwise. A limited closure is never reported as closed
 * nor as open.
 */
export function closureOn(rules: readonly Rule[], row: Rule, date: string): 'full' | 'limited' | null {
  if (!closedOn(row, date)) return null;
  if (closedWindow(row)!.boat) return 'limited';
  return rules.some(o => o !== row && o.applies_as === row.applies_as && !closedOn(o, date) && seasonOpen(o, date) === true) ? 'limited' : 'full';
}

/**
 * The season on the trip dates from the rules table, as words only (no rule number: get_rules quotes those). Like the photo
 * ID reply, it reads the host rows whose label names the fish (lookupGateRules): the central lingcod closure (AGE-915).
 * Each day is read against the row that holds on that day alone (pickRule on that date), so a sub-rule quoted for the trip
 * (the stricter spring white seabass bag, isSubRule) never closes the days outside its window: it is a limit, not a season
 * (AGE-915, #4544). The trip's quoted row (source, checked day) stays pickRule over all its dates; stale if any day's is,
 * or if a day is read against a row whose dated bounds ended before it (expired: no row states that day's season), so an
 * expired dated row never reads as a plain closure. Such a day reads closed, never open: an expired closure-only row (no
 * bounds, no bag) would otherwise read as year-round (AGE-915). A day on which a row of the quoted level lapsed
 * (evidenceLapsed: "2026 only." in 2027) is stale too, so it is never a plain "open" (#4676). A closure on another row that
 * binds the fish (sharedClosure: the rockfish boat closure over a copper's own limit row) decides the day it covers.
 */
export async function seasonFor(db: D1Database, region: string, speciesKey: string, label: string, dates: readonly string[], now: number, language: Language): Promise<Season> {
  const link = `{{link:rules:${speciesKey}}}`;
  const rules = await lookupGateRules(db, {region, speciesKey, now});
  const row = pickRule(rules, dates);
  if (!row) return {status: 'no_rule', stale: false, source_name: null, source_url: null, checked: null, line: t(language, 'planning_season_none', {species: label, link}), link};
  const days = dates.map(d => {
    const own = pickRule(rules, [d]) ?? row;
    const shared = sharedClosure(rules, own, [d]), shut = shared && closedOn(shared, d) ? shared : own;
    const closure = closureOn(rules, shut, d), gone = shut === own && expired(own, d), open = seasonOpen(own, d);
    const value = closure === 'full' ? false : closure === 'limited' ? 'limited' as const : gone ? false : open === false && boatSeasonGap(rules, own) ? 'limited' as const : open;
    // A ban on one kind of gear leaves the season open for the others: limited, under the ban's own row and source.
    const ban = value === false || value === 'limited' ? undefined : gearBansAt(rules, d)[0];
    return {own: ban ?? shut, stale: gearBan(own) !== null || own.stale || shut.stale || gone || lapsedWith(rules, own, shared, d), value: ban ? 'limited' as const : value};
  });
  const values = days.map(d => d.value);
  const status: SeasonStatus = values.includes(false) ? 'closed' : values.includes('limited') ? 'limited' : 'open';
  const stale = row.stale || days.some(d => d.stale);
  const key = status === 'closed' ? (stale ? 'planning_season_closed_stale' : 'planning_season_closed')
    : status === 'limited' ? (stale ? 'planning_season_limited_stale' : 'planning_season_limited')
    : (stale ? 'planning_season_open_stale' : 'planning_season_open');
  const limited = status === 'limited' ? days.find(d => d.value === 'limited')?.own : undefined;
  const closure = !limited ? '' : gearBan(limited) ? limited.species_label : closureWords(closedWindow(limited) ?? boatSeasonGap(rules, limited)!, limited.species_label, language);
  const cited = limited ?? (status === 'closed' ? days.find(d => d.value === false)!.own : row); // the row that decides the answer
  return {status, stale, source_name: cited.source_name, source_url: cited.source_url, checked: cited.reviewed_at.slice(0, 10), line: t(language, key, {species: label, link, closure}), link};
}

/** The feed species a ladder is computed for: a region target as it is ('reef'), else the catalog key a report files it under (vermilion → rockfish). */
const ladderKey = (key: string): string => key === 'reef' ? key : reportSpeciesKey(canonicalSpecies(key));

export interface Activity {
  skipper_reports: {date: string; day: string; boat: string; counts: {label: string; kept: number | null; released: number | null}[]}[];
  landing: {available: boolean; label: string; trips: number; boats: number; days: number; window: {from: string; to: string} | null};
}
export interface PlanningExtras {
  species_key: string | null; species_name: string | null; season: Season | null; recent_activity: Activity;
  confidence: Confidence; confidence_phrase: string; closer: string; note: string;
}

const PLANNING_NOTE = 'Compose the reply in this order: advisory_line first when there is one; then a closed season or a limited one (season.line, word for word: a limited closure names the fish and the mode it covers); then the day\'s conditions with the comfort word; '
  + 'then the season line otherwise (say "double-check" when it does); then the recent reports, each with its date and boat; then confidence_phrase, exactly once and word for word; '
  + 'end with closer. No other confidence word. Never a percentage or a catch number. For a size, bag or date, call get_rules.';

/**
 * The planning brief (06 § planning, TA-A2): get_conditions' data for the
 * port, date and window with `planning` added: the season, the recent
 * activity, the one confidence phrase and the closer, each in the reply
 * language. `env.DB` reads the rules and the reports.
 */
export async function planningBrief(env: Env, args: {port: string; date?: string | null; species: string; startHour?: number | null; endHour?: number | null}, opts: PlanningOptions): Promise<Record<string, unknown>> {
  const read = once(feedReader(opts.deps));
  const conditions = await tripConditions({port: args.port, date: args.date, start_hour: args.startHour, end_hour: args.endHour}, {...opts, read});
  if (conditions.error) return conditions;
  const port = conditions.port as string, regionId = portRegion(port)!, region = regionConfig(regionId)!, tz = region.timezone, language = opts.language;
  const today = localDate(opts.now, tz), dates = conditions.dates as string[];
  const species = resolveSpecies(args.species)?.key ?? null;
  const label = species ? speciesLabel({species_key: species, label: species}, language) : String(args.species ?? '').slice(0, 40);
  const db = env.DB!;

  const season = species ? await seasonFor(db, regionId, species, label, dates, opts.now, language) : null;

  // Recent activity: the daily answer's inputs (published skipper reports of three days, verified boats by name) for this species,
  // and the landing's reports of the last seven days with the ladder.
  const inputs = await dailyInputs(env, port, today, {feeds: read}, opts.now);
  const feedKey = species ? ladderKey(species) : null;
  const matches = (c: {species_key: string}) => feedKey !== null && (feedKey === 'reef' ? ['lingcod', 'rockfish'].includes(reportSpeciesKey(c.species_key)) : reportSpeciesKey(c.species_key) === feedKey);
  const skipper = inputs.skipper_reports.map(r => ({date: r.date, day: dayWord(r.date, today, language), boat: r.boat, counts: r.counts.filter(matches).map(({label: l, kept, released}) => ({label: l, kept, released}))}))
    .filter(r => r.counts.length).slice(0, 3);
  let landing: Activity['landing'] = {available: false, label: t(language, 'landing_label'), trips: 0, boats: 0, days: 0, window: null};
  let confidence: Confidence = 'Insufficient';
  const daily = await dailyFeed(region, read);
  // A feed that marks its charter section not available, or whose publisher does not cover this port, has no trip facts: never report zero trips from it.
  const chartersGone = (daily as {charter_reports?: {status?: unknown}} | null)?.charter_reports?.status === 'not_available' || !coversLanding(daily, landingNames(port));
  if (daily && !chartersGone && feedKey && feedKey !== 'dungeness') {
    const names = new Set(landingNames(port).map(n => n.toLowerCase()));
    const portFeed = {...daily, reports: (daily.reports as LandingReport[]).filter(r => names.has(String(r.port ?? '').toLowerCase()))};
    const ev = reportEvidence(portFeed, feedKey, opts.now, null, tz);
    confidence = ev.confidence;
    landing = {available: true, label: t(language, 'landing_label'), trips: ev.reports.length, boats: ev.boats, days: ev.days, window: {from: ev.start, to: ev.end}};
  } else if (daily && !chartersGone) landing = {...landing, available: true};
  if (confidence === 'Insufficient' && skipper.some(r => r.counts.some(c => (c.kept ?? 0) > 0 || (c.released ?? 0) > 0))) confidence = 'Low';
  if (!CONFIDENCE_WORDS.includes(confidence)) confidence = 'Insufficient';

  const planning: PlanningExtras = {
    species_key: species, species_name: species ? label : null, season,
    recent_activity: {skipper_reports: skipper, landing},
    confidence, confidence_phrase: t(language, 'planning_confidence', {label: confidence}),
    closer: t(language, 'nws_closer'),
    note: species ? PLANNING_NOTE : `${PLANNING_NOTE} The species was not recognised: ask which fish they mean.`,
  };
  return fit({...conditions, planning});
}

/**
 * Keep the brief inside the tool-result limit (TOOL_RESULT_MAX; a cut JSON
 * would not parse): drop the advisory headlines first (the events and times
 * stay), then the oldest skipper reports, then the count lines past three.
 */
export function fit(brief: Record<string, unknown>, max = TOOL_RESULT_MAX - 100): Record<string, unknown> {
  const size = () => JSON.stringify(brief).length;
  if (size() <= max) return brief;
  if (Array.isArray(brief.advisories)) brief.advisories = (brief.advisories as Advisory[]).map(a => ({...a, headline: null}));
  const activity = (brief.planning as PlanningExtras | undefined)?.recent_activity;
  while (activity && size() > max && activity.skipper_reports.length > 1) activity.skipper_reports.pop();
  if (activity && size() > max) for (const r of activity.skipper_reports) r.counts = r.counts.slice(0, 3);
  return brief;
}
