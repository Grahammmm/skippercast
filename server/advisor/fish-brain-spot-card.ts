// Fish Brain FB04 r2 (specs 014 FB04, AGE-2155): the admin's private spot card for the first trial. Fixed requests on
// the one frozen as-issued day (catalog/advisor/fish-brain-day.json) against the public place index
// (catalog/advisor/fish-brain-spots.json): surfperch from Cayucos Beach (behind Point Estero) and from Morro Strand (open),
// the design's Port San Luis skiff and (wave 2 b) a kayak from the same launch. Each answer is evaluated as of the day's `as_of` (the latest of the forecast issue
// and the day's alert and closure checks, so no check is from the replay's future); the card's `served_at` is when it was
// read. The rules input is the rules table's answer for the trip date (answers/rules.ts lookupRules, the read
// get_best_bets makes), read when served; a failed read is no rules (no go). Wave 2 (b): the reviewed launch records
// (catalog/advisor/fish-brain-launches.json) give each launch its harbor-entrance input and, where published, its hours; a
// record reviewed after the frozen day's as-of is not used for it, so the skiff still fails closed on that day.
// Served only to the signed-in admin (routes/admin.ts /api/admin/fish-brain/spot), private, no-store. Early, unproven.
import {fishBrainBeachAlerts, fishBrainDay, fishBrainHabitat, fishBrainLaunches, fishBrainSpots, fishBrainSurf, fishBrainTides} from './data/catalog.ts';
import {lookupRules} from './answers/rules.ts';
import {speciesLegal} from './score/legal.ts';
import {evaluateSpot, SPOT_LABEL, SPOT_RECIPE, type EntranceCheck, type FrozenDay, type HabitatIndex, type LaunchHours, type SpotIndex, type SpotRequest, type SpotResult, type SpotRules} from './fish-brain-spot.ts';
import {FISH_BRAIN_CACHE} from './fish-brain-cache.ts';
import {localSurfAt, type FrozenSurf} from './fish-brain-surf.ts';
import {beachAlertsAt, type FrozenBeachAlerts} from './fish-brain-beach-alerts.ts';
import {barInputs, type FrozenTides} from './fish-brain-bar.ts';

/**
 * Wave 2 g (AGE-2378, WAVE2-PLAN.md slice g): the served replay's frozen, dated inputs (day, surf zone forecast issues,
 * beach hazard alerts, tide predictions). By default the catalog files, which a morning re-freeze moves to the next day;
 * tests pin one dated copy (tests/fixtures/fish-brain-replay-1210/) with useSpotReplay so their outcomes do not move with
 * it. ES module bindings are live, so every importer reads the current values. Not a request input: no route calls it.
 */
export interface SpotReplayFiles {day: FrozenDay; surf: FrozenSurf; beach_alerts: FrozenBeachAlerts; tides: FrozenTides}
let DAY = fishBrainDay as unknown as FrozenDay;
const INDEX = fishBrainSpots as unknown as SpotIndex;
/** FB06 (AGE-2296): the dated habitat index; each answer shows its place's measured and not-measured layers. */
export const HABITAT = fishBrainHabitat as unknown as HabitatIndex;
/** Wave 2 e1 (AGE-2378): the frozen NWS Surf Zone Forecast issues; each shore answer reads the one in force at its as-of. */
export let SURF = fishBrainSurf as unknown as FrozenSurf;
let DAY_SURF = localSurfAt(SURF, INDEX, DAY.as_of ?? DAY.issued_at);
/** Wave 2 e2 (AGE-2378): the frozen NWS coastal hazard alerts; each shore and pier answer reads the events in force at its
 *  as-of for its place's beach zone (the surf file's zones). */
export let BEACH_ALERTS = fishBrainBeachAlerts as unknown as FrozenBeachAlerts;
export const beachAlertsFor = (asOf: string) => beachAlertsAt(BEACH_ALERTS, SURF.places, asOf);
let DAY_BEACH = beachAlertsFor(DAY.as_of ?? DAY.issued_at);
/** Wave 2 e3 (AGE-2378): the offshore bar estimate input for a launch that crosses a regulated bar (Morro Bay), read
 *  with the frozen Port San Luis tide predictions (catalog/advisor/fish-brain-tides.json). It only ever adds a skip. */
export let BAR_INPUT = barInputs(fishBrainTides as unknown as FrozenTides);
/** Wave 2 (b) boat (AGE-2378): the reviewed launch records (catalog/advisor/fish-brain-launches.json) as the evaluator's
 *  harbor-entrance and launch-hours inputs. Each entrance and hours record carries the file's review time, so a replay before it ignores it. */
interface LaunchFile {reviewed_at: string; launches: Record<string, {entrance: {applies: boolean; source: string; how_to_check?: string} | null; hours: Omit<LaunchHours, 'reviewed_at'> | null}>}
const LAUNCHES = fishBrainLaunches as unknown as LaunchFile;
export const ENTRANCE: Record<string, EntranceCheck> = Object.fromEntries(Object.entries(LAUNCHES.launches).filter(([, l]) => l.entrance)
  .map(([id, l]) => [id, {source: l.entrance!.source, reviewed_at: LAUNCHES.reviewed_at, applies: l.entrance!.applies,
    ...(l.entrance!.how_to_check ? {how_to_check: l.entrance!.how_to_check} : {})}]));
export const LAUNCH_HOURS: Record<string, LaunchHours> = Object.fromEntries(Object.entries(LAUNCHES.launches).filter(([, l]) => l.hours)
  .map(([id, l]) => [id, {start: l.hours!.start, end: l.hours!.end, source: l.hours!.source, reviewed_at: LAUNCHES.reviewed_at,
    ...(l.hours!.note ? {note: l.hours!.note} : {})}]));
const REGION = 'morro-bay';
const shore = (place: string): SpotRequest => ({mode: 'shore', place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3});

/** The trial's requests: the Estero Bay pair G asked to compare, and the design's skiff profile from Port San Luis. */
export const SPOT_PRESETS: {id: string; title: string; request: SpotRequest}[] = [
  {id: 'cayucos-beach', title: 'Cayucos Beach, surfperch from shore (behind Point Estero)', request: shore('cayucos-beach')},
  {id: 'morro-strand', title: 'Morro Strand, surfperch from shore (open coast)', request: shore('morro-strand')},
  {id: 'psl-skiff', title: 'Port San Luis skiff, nearshore rockfish', request: {mode: 'boat', launch: 'port-san-luis-launch', date: DAY.date,
    available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30, target: 'nearshore rockfish', species: ['rockfish', 'lingcod'],
    speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1, max_gust_kt: 10, max_wave_ft: 8}},
  // Wave 2 (b) kayak (AGE-2378): the same launch and day by kayak, with a cautious angler's own limits (not a rule).
  {id: 'psl-kayak', title: 'Port San Luis kayak, nearshore rockfish', request: {mode: 'kayak', launch: 'port-san-luis-launch', date: DAY.date,
    available: {start: '07:00', end: '12:00'}, fish_min: 90, overhead_min: 30, target: 'nearshore rockfish', species: ['rockfish', 'lingcod'],
    paddle_kt: 2.5, range_nmi: 6, max_wind_kt: 10, max_wave_ft: 4}},
];

/** Wave 2 g: serve (or, in a test, pin) one dated replay: every derived input is rebuilt from it and the trial's presets
 *  move to its date. */
export function useSpotReplay(files: SpotReplayFiles): void {
  DAY = files.day; SURF = files.surf; BEACH_ALERTS = files.beach_alerts; BAR_INPUT = barInputs(files.tides);
  DAY_SURF = localSurfAt(SURF, INDEX, DAY.as_of ?? DAY.issued_at);
  DAY_BEACH = beachAlertsFor(DAY.as_of ?? DAY.issued_at);
  for (const p of SPOT_PRESETS) p.request.date = DAY.date;
}

export interface SpotCard {
  label: typeof SPOT_LABEL; recipe: string; frozen_day: string; issued_at: string; as_of: string; served_at: string; spots_as_of: string | null;
  answers: {id: string; title: string; request: SpotRequest; result: SpotResult}[];
  /** Wave 2 (AGE-2378): every indexed public place the admin may ask about by id (names only, never a coordinate). */
  places: SpotPlace[];
}

/** One public place in the index: a shore place (a beach or rocky shore by its public approaches), a launch with sea cells,
 *  or (wave 2 b) a CDFW-listed public pier, jetty or breakwater. */
export interface SpotPlace {id: string; name: string; kind: 'shore' | 'launch' | 'pier'; substrate?: string}

/**
 * Wave 2 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slices a and b): the indexed public places, in index order. A
 * shore place is asked with the trial's shore trip (surfperch, 08:30-11:30, 3 ft surf limit); a launch with the trial's
 * skiff; a pier with the same free time, a 20 kt gust limit and (jetty or breakwater only) the 3 ft surf limit.
 */
const PSL_SKIFF = SPOT_PRESETS.find(p => p.id === 'psl-skiff')!.request;
const PSL_KAYAK = SPOT_PRESETS.find(p => p.id === 'psl-kayak')!.request;
export const SPOT_PLACES: readonly SpotPlace[] = Object.freeze([
  ...[...new Map(INDEX.shore.map(s => [s.habitat_id, {id: s.habitat_id, name: s.area, kind: 'shore' as const, substrate: s.substrate}])).values()],
  ...[...new Map(INDEX.sea.map(c => [c.launch, {id: c.launch, name: c.launch_name, kind: 'launch' as const}])).values()],
  ...(INDEX.pier ?? []).map(p => ({id: p.id, name: p.name, kind: 'pier' as const, substrate: p.kind})),
]);
export const isSpotPlace = (id: string): boolean => SPOT_PLACES.some(p => p.id === id);
/** Wave 2 (b): how a launch is asked about; a shore place has only its shore trip. */
export const LAUNCH_MODES = ['boat', 'kayak'] as const;
export type LaunchMode = typeof LAUNCH_MODES[number];
/** True when `mode` (absent: the place's default) can be asked of the indexed place `id`. */
export const isPlaceMode = (id: string, mode: string | undefined): boolean => mode === undefined
  || (SPOT_PLACES.find(p => p.id === id)?.kind === 'launch' && (LAUNCH_MODES as readonly string[]).includes(mode));
/** The request for one indexed place (a launch by skiff, or by kayak when asked), or null for anything else. */
export function placeRequest(id: string, mode?: LaunchMode): {id: string; title: string; request: SpotRequest} | null {
  const p = SPOT_PLACES.find(x => x.id === id);
  if (!p) return null;
  if (p.kind === 'pier') {
    const {mode: _m, surf_limit_ft, ...trip} = shore(id) as Extract<SpotRequest, {mode: 'shore'}>;
    return {id, title: `${p.name}, surfperch from the ${p.substrate ?? 'pier'}`, request: {...trip, mode: 'pier', max_gust_kt: 20, surf_limit_ft}};
  }
  return p.kind === 'shore' ? {id, title: `${p.name}, surfperch from shore`, request: shore(id)}
    : mode === 'kayak' ? {id, title: `${p.name}, kayak for nearshore rockfish`, request: {...PSL_KAYAK, launch: id} as SpotRequest}
    : {id, title: `${p.name}, skiff for nearshore rockfish`, request: {...PSL_SKIFF, launch: id} as SpotRequest};
}

/** The rules table's answer for the trip date for each species the presets name; null when the table cannot be read. */
export async function spotRules(db: D1Database | null | undefined, now: number): Promise<SpotRules> {
  if (!db) return null;
  const species = [...new Set(SPOT_PRESETS.flatMap(p => p.request.species))];
  try {
    const rows = await Promise.all(species.map(speciesKey => lookupRules(db, {region: REGION, speciesKey, now})));
    return species.map((s, i) => speciesLegal(rows[i]!, s, [DAY.date]));
  } catch { return null; }
}

/** The trial's presets, or (wave 2) the one indexed place asked for by id (a launch by skiff, or by kayak with
 *  `mode` 'kayak'); `place` must pass isSpotPlace and `mode` isPlaceMode first. */
export async function fishBrainSpotCard(db: D1Database | null | undefined, now: number, place?: string, mode?: LaunchMode): Promise<SpotCard> {
  const rules = await spotRules(db, now);
  const asked = place ? [placeRequest(place, mode)].filter(x => x !== null) : SPOT_PRESETS;
  return {label: SPOT_LABEL, recipe: SPOT_RECIPE, frozen_day: DAY.date, issued_at: DAY.issued_at, as_of: DAY.as_of ?? DAY.issued_at, served_at: new Date(now).toISOString(),
    spots_as_of: INDEX.as_of, answers: asked.map(p => ({...p, result: evaluateSpot(p.request, {index: INDEX, day: DAY, rules, local_surf: DAY_SURF, beach_alerts: DAY_BEACH, entrance: ENTRANCE, bar: BAR_INPUT, launch_hours: LAUNCH_HOURS, habitat: HABITAT, cache: FISH_BRAIN_CACHE})})),
    places: [...SPOT_PLACES]};
}
