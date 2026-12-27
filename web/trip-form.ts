// The rules of the saved-trip form, without a screen: which questions each way of going gets, what the server accepts, and the request to send.
// The alerts sheet (web/app/TripForm.tsx) draws it, server/trips.ts checks with the same numbers, and any later screen can use it as it is.
// A limit is the skipper's own: nothing here fills one in, suggests one or asks for a higher one. A blank limit is null and is never judged.
// Erasable syntax only: Node tests and the server import this file by type stripping.

/** How they go. Only their own boat has limits; the others get numbers and warnings. */
export const TRAVEL_MODES = ['boat', 'kayak', 'shore', 'dive', 'charter'] as const;
export type TravelMode = typeof TRAVEL_MODES[number];

export const LIMIT_KEYS = ['wind_limit', 'gust_limit', 'sea_limit', 'chop_limit'] as const;
export type LimitKey = typeof LIMIT_KEYS[number];
/** Lowest and highest accepted; knots, knots, feet, feet. */
export const LIMIT_RANGE: Readonly<Record<LimitKey, readonly [number, number]>> = {wind_limit: [1, 30], gust_limit: [1, 40], sea_limit: [.5, 10], chop_limit: [.5, 10]};
/** Feet. */
export const LENGTH_RANGE = [6, 120] as const;

/** The two ramps of the Morro Bay region (catalog/launch-points.json), and the answer of someone who starts anywhere but Morro Bay. */
export const MORRO_BAY_LAUNCH = 'morro-bay-public-launch', PORT_SAN_LUIS_LAUNCH = 'port-san-luis-launch', LAUNCH_ELSEWHERE = 'elsewhere';
const NOT_THROUGH_THE_ENTRANCE: readonly string[] = [PORT_SAN_LUIS_LAUNCH, 'olde-port-beach', LAUNCH_ELSEWHERE];
type Launching = {travel_mode?: string | null; launch_point?: string | null; point: string};
/**
 * Whether the Morro Bay entrance is this trip's: never from shore. A launch we don't know counts as Morro Bay. So does a missing one, unless a boat's water
 * is Avila; a kayak, dive or charter trip was asked, and its missing answer counts whatever the water.
 */
export function usesMorroBayEntrance(trip: Launching, region: string): boolean {
  if (region !== 'morro-bay' || trip.travel_mode === 'shore') return false;
  if (trip.launch_point) return !NOT_THROUGH_THE_ENTRANCE.includes(trip.launch_point);
  return trip.point !== 'avila' || !!trip.travel_mode && trip.travel_mode !== 'boat';
}

type Hours = {travel_mode?: string | null; start_hour: number; end_hour: number};
/** A return at or before the launch hour is the next day. A trip from before the form asked how they go was always one day's. */
export const isOvernight = (trip: Hours): boolean => !!trip.travel_mode && trip.end_hour <= trip.start_hour;
/** The calendar day after `date`, or `days` from it. */
export const nextDay = (date: string, days = 1): string => new Date(Date.parse(date + 'T12:00:00Z') + days * 86400000).toISOString().slice(0, 10);
/** The day a saved trip ends. */
export const lastDay = (trip: Hours & {date: string}): string => isOvernight(trip) ? nextDay(trip.date) : trip.date;
/** Two hours before launch; the evening before for a launch at midnight or 1 am. */
export const usualMorningHour = (start: number): number => (start + 22) % 24;
/** From this hour on, a morning hour that is not before launch is on the evening before: after the evening message. */
const EVENING_FROM = 19;
/** The day of the morning message, or null: it is neither before launch nor late the evening before. */
export const morningDay = (hour: number, start: number): 'launch day' | 'evening before' | null => hour < start ? 'launch day' : hour >= EVENING_FROM ? 'evening before' : null;

type Limits = Partial<Record<LimitKey, number | null | undefined>>;
const set = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
/** No result is ever said: not their own boat, or no wind, gust or sea limit. */
export const numbersOnly = (trip: Limits & {travel_mode?: string | null}): boolean =>
  !!trip.travel_mode && trip.travel_mode !== 'boat' || !set(trip.wind_limit) && !set(trip.gust_limit) && !set(trip.sea_limit);

// ---- the form ----------------------------------------------------------------------

export const DRAFT_FIELDS = ['travel_mode', 'launch_point', 'point', 'date', 'start_hour', 'end_hour', 'species', 'boat_length_ft', 'morning_hour', ...LIMIT_KEYS] as const;
export type DraftField = typeof DRAFT_FIELDS[number];
/** Every field as typed; blank is ''. */
export type TripDraft = Record<DraftField, string>;
export type FormRegion = {id: string; species: string[]; forecast_points: {id: string; name: string; offshore?: boolean}[]};

/** Nothing is chosen but the day and the usual hours. */
export const newDraft = (date: string, species: string): TripDraft =>
  ({travel_mode: '', launch_point: '', point: '', date, start_hour: '7', end_hour: '13', species, boat_length_ft: '', morning_hour: '', wind_limit: '', gust_limit: '', sea_limit: '', chop_limit: ''});

/** The questions of one way of going. `entrance`: do you launch from Morro Bay? */
export function questions(region: FormRegion, mode: string): {launch: boolean; entrance: boolean; length: boolean; limits: boolean; morning: boolean} {
  const home = region.id === 'morro-bay', boat = mode === 'boat';
  return {launch: home && boat, entrance: home && (mode === 'kayak' || mode === 'dive' || mode === 'charter'), length: home && boat, limits: boat, morning: boat};
}
/** The launches a way of going can name: the two ramps for a boat, Morro Bay or not for who was only asked that. */
export const launches = (region: FormRegion, mode: string): readonly string[] => {
  const ask = questions(region, mode);
  return ask.launch ? [MORRO_BAY_LAUNCH, PORT_SAN_LUIS_LAUNCH] : ask.entrance ? [MORRO_BAY_LAUNCH, LAUNCH_ELSEWHERE] : [];
};
/** One field changed. A launch that the new way of going cannot name is asked again. */
export function editDraft(draft: TripDraft, field: DraftField, value: string, region: FormRegion): TripDraft {
  const next = {...draft, [field]: value};
  return field === 'travel_mode' && !launches(region, value).includes(next.launch_point) ? {...next, launch_point: ''} : next;
}
/** The waters to choose from: near shore only where the region has both. */
export const waters = <P extends {offshore?: boolean}>(region: {id: string; forecast_points: P[]}): P[] => region.forecast_points.filter(p => region.id !== 'morro-bay' || !p.offshore);

const number = (text: string): number | null => text.trim() === '' ? null : Number(text);
const within = (n: number | null, [low, high]: readonly [number, number]): boolean => n !== null && Number.isFinite(n) && n >= low && n <= high;
const hour = (text: string): number | null => { const n = number(text); return within(n, [0, 23]) && Number.isInteger(n) ? n : null; };
/** The limit typed in a field; null while it is blank or not one the server takes. */
export const typedLimit = (draft: TripDraft, key: LimitKey): number | null => { const n = number(draft[key]); return within(n, LIMIT_RANGE[key]) ? n : null; };

/** `id`: the message, in the string catalogue. */
export type DraftProblem = {field: DraftField; id: 'alerts.status.choose' | 'alerts.prefill.area' | 'alerts.prefill.hours' | `alerts.problem.${'mode' | 'launch' | 'date' | 'length' | 'morning' | 'gust' | 'windRange' | 'gustRange' | 'seaRange' | 'chopRange'}`};
const LIMIT_PROBLEM = {wind_limit: 'alerts.problem.windRange', gust_limit: 'alerts.problem.gustRange', sea_limit: 'alerts.problem.seaRange', chop_limit: 'alerts.problem.chopRange'} as const;
/** The first thing to put right, from the top of the form down, or null. */
export function draftProblem(draft: TripDraft, region: FormRegion, range: {min: string; max: string}): DraftProblem | null {
  const ask = questions(region, draft.travel_mode), start = hour(draft.start_hour), end = hour(draft.end_hour);
  if (!(TRAVEL_MODES as readonly string[]).includes(draft.travel_mode)) return {field: 'travel_mode', id: 'alerts.problem.mode'};
  if (ask.launch && !launches(region, draft.travel_mode).includes(draft.launch_point)) return {field: 'launch_point', id: 'alerts.problem.launch'};
  if (!waters(region).some(p => p.id === draft.point)) return {field: 'point', id: 'alerts.prefill.area'};
  const day = /^\d{4}-\d{2}-\d{2}$/.test(draft.date) ? Date.parse(draft.date + 'T12:00:00Z') : NaN;
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== draft.date || draft.date < range.min || draft.date > range.max) return {field: 'date', id: 'alerts.problem.date'};
  if (start === null) return {field: 'start_hour', id: 'alerts.prefill.hours'};
  if (end === null) return {field: 'end_hour', id: 'alerts.prefill.hours'};
  if (!region.species.includes(draft.species)) return {field: 'species', id: 'alerts.status.choose'};
  if (ask.length && (draft.boat_length_ft.trim() || draft.launch_point === MORRO_BAY_LAUNCH) && !within(number(draft.boat_length_ft), LENGTH_RANGE)) return {field: 'boat_length_ft', id: 'alerts.problem.length'};
  if (ask.morning && draft.morning_hour.trim()) {
    const at = hour(draft.morning_hour);
    if (at === null || !morningDay(at, start)) return {field: 'morning_hour', id: 'alerts.problem.morning'};
  }
  if (ask.limits) {
    for (const key of LIMIT_KEYS) if (draft[key].trim() && typedLimit(draft, key) === null) return {field: key, id: LIMIT_PROBLEM[key]};
    const wind = typedLimit(draft, 'wind_limit'), gust = typedLimit(draft, 'gust_limit');
    if (wind !== null && gust !== null && gust < wind) return {field: 'gust_limit', id: 'alerts.problem.gust'};
  }
  return null;
}

/** POST /api/trips's body for a draft without a problem. A question the form didn't ask is not answered, whatever was typed before the mode changed. */
export function tripRequest(draft: TripDraft, region: FormRegion): Record<string, unknown> {
  const ask = questions(region, draft.travel_mode), start = hour(draft.start_hour)!;
  return {region: region.id, travel_mode: draft.travel_mode, point: draft.point, species: draft.species, date: draft.date, start_hour: start, end_hour: hour(draft.end_hour)!,
    launch_point: (ask.launch || ask.entrance) && draft.launch_point || null,
    boat_length_ft: ask.length ? number(draft.boat_length_ft) : null,
    morning_hour: ask.morning ? hour(draft.morning_hour) ?? usualMorningHour(start) : null,
    ...Object.fromEntries(LIMIT_KEYS.map(key => [key, ask.limits ? typedLimit(draft, key) : null]))};
}

// ---- last year's mornings ------------------------------------------------------------

/** One number at one buoy: the highest reading of each morning, by month and day. Null: too few readings that morning. */
export type MorningHighs = {station: string; months: (number | null)[][]};
export type MonthCount = {/** 1 to 12. */ month: number; met: number; counted: number; /** Days with too few readings. */ missing: number[]};
/** How many mornings stayed at or under `limit`, month by month. */
export const morningsMet = (highs: MorningHighs, limit: number): MonthCount[] => highs.months.map((days, i) => ({
  month: i + 1, met: days.filter(high => high !== null && high <= limit).length, counted: days.filter(high => high !== null).length,
  missing: days.flatMap((high, day) => high === null ? [day + 1] : []),
}));
/** "3, 7–9": days in a row read as one span. */
export function daySpans(days: readonly number[]): string {
  const spans: [number, number][] = [];
  for (const day of days) { const last = spans.at(-1); if (last && day === last[1] + 1) last[1] = day; else spans.push([day, day]); }
  return spans.map(([a, b]) => a === b ? String(a) : `${a}–${b}`).join(', ');
}
