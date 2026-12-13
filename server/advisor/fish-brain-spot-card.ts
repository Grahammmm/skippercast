// Fish Brain FB04 r2 (specs 014 FB04, AGE-2155): the admin's private spot card for the first trial. Fixed requests on
// the one frozen as-issued day (catalog/advisor/fish-brain-day.json) against the public place index
// (catalog/advisor/fish-brain-spots.json): surfperch from Cayucos Beach (behind Point Estero) and from Morro Strand (open),
// the design's Port San Luis skiff and (wave 2 b) a kayak from the same launch. Each answer is evaluated as of the day's `as_of` (the latest of the forecast issue
// and the day's alert and closure checks, so no check is from the replay's future; wave 2 hr: the wind and gust limits
// alone as of the day's later `wind_as_of`, the HRRR retrieval, which the answer then shows); the card's `served_at` is when it was
// read. The rules input is the rules table's answer for the trip date (answers/rules.ts lookupRules, the read
// get_best_bets makes), read when served; a failed read is no rules (no go). Wave 2 (b): the reviewed launch records
// (catalog/advisor/fish-brain-launches.json) give each launch its harbor-entrance input and, where published, its hours; a
// record reviewed after the frozen day's as-of is not used for it, so the skiff still fails closed on that day.
// Served only to the signed-in admin (routes/admin.ts /api/admin/fish-brain/spot), private, no-store. Early, unproven.
// Wave 2 f (AGE-2378): POST asks one place with the angler's corrections to its stated defaults (readSpotAsk).
import {ClientError} from '../errors.ts';
import {fishBrainAccess, fishBrainBarReport, fishBrainBeachAlerts, fishBrainDay, fishBrainHabitat, fishBrainLaunches, fishBrainMpaTake, fishBrainSpots, fishBrainSurf, fishBrainTides} from './data/catalog.ts';
import {lookupGateRules} from './answers/rules.ts';
import {everyRowLegal, RULE_MODES} from './score/legal.ts';
import {evaluateSpot, SPOT_LABEL, SPOT_RECIPE, type AccessFile, type EntranceCheck, type FrozenDay, type HabitatIndex, type LaunchHours, type LaunchHoursUnpublished, type MpaTakeFile, type SpotIndex, type SpotRequest, type SpotResult, type SpotRules} from './fish-brain-spot.ts';
import {FISH_BRAIN_CACHE} from './fish-brain-cache.ts';
import {localSurfAt, type FrozenSurf} from './fish-brain-surf.ts';
import {beachAlertsAt, type FrozenBeachAlerts} from './fish-brain-beach-alerts.ts';
import {barInputs, type FrozenTides} from './fish-brain-bar.ts';
import type {HarborExposure} from './fish-brain-harbor.ts';
import {barReportInputs, type BarReportInput, type FrozenBarReport} from './fish-brain-bar-report.ts';
import {cardFor, type Card, type Diet} from './answers/audience.ts';
import {monthRuns} from './score/drivers.ts';
import {timingOf, type SpotTiming} from './fish-brain-timing.ts';
import {waterOf, type SpotWater} from './fish-brain-water.ts';
import {marineOf, type SpotMarine} from './fish-brain-marine.ts';
import {buoyOf, buoyReadAt, type SpotBuoy} from './fish-brain-buoy.ts';
import {gaugeOf, gaugeReadAt, type SpotGauge} from './fish-brain-gauge.ts';
import {cardDisagrees, type MonthTable} from './fish-brain-fit.ts';
import fishingMonths from '../../catalog/advisor/fishing-months.json' with {type: 'json'};

/** Wave 2 sf (AGE-2378): the reviewed RecFIN month table the public species guides read (pages/fishing-season.ts); every
 *  answer's `fit` is its month's band for that fish, mode and district (fish-brain-fit.ts). */
export const MONTH_TABLE = fishingMonths as unknown as MonthTable;

/**
 * Wave 2 g (AGE-2378, WAVE2-PLAN.md slice g): the served replay's frozen, dated inputs (day, surf zone forecast issues,
 * beach hazard alerts, tide predictions and, wave 2 e4, the Coast Guard bar report). By default the catalog files, which a morning re-freeze moves to the next day;
 * tests pin one dated copy (tests/fixtures/fish-brain-replay-1210/) with useSpotReplay so their outcomes do not move with
 * it; that copy has no bar report on file (`bar_report` absent). ES module bindings are live, so every importer reads the current values. Not a request input: no route calls it.
 */
export interface SpotReplayFiles {day: FrozenDay; surf: FrozenSurf; beach_alerts: FrozenBeachAlerts; tides: FrozenTides; bar_report?: FrozenBarReport}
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
/** Wave 2 h (AGE-2378): the same frozen tide predictions, read for the rising tide inside a beach or pier answer's span. */
let TIDES = fishBrainTides as unknown as FrozenTides;
/** Wave 2 e4 (AGE-2378): the Coast Guard's last bar report for that launch (catalog/advisor/fish-brain-bar-report.json). A
 *  same-day closed or restricted report stops later crossings; it never clears the bar. */
export let BAR_REPORT: Record<string, BarReportInput> = barReportInputs(fishBrainBarReport as unknown as FrozenBarReport);
/** Wave 2 (b) boat (AGE-2378): the reviewed launch records (catalog/advisor/fish-brain-launches.json) as the evaluator's
 *  harbor-entrance and launch-hours inputs. Each entrance and hours record carries the file's review time, so a replay before it ignores it. */
interface LaunchFile {reviewed_at: string; launches: Record<string, {entrance: {applies: boolean; source: string; how_to_check?: string} | null; hours: Omit<LaunchHours, 'reviewed_at'> | null;
  hours_unpublished?: {reviewed_at: string; checked: string; how_to_check: string} | null; exposure?: HarborExposure | null}>}
const LAUNCHES = fishBrainLaunches as unknown as LaunchFile;
export const ENTRANCE: Record<string, EntranceCheck> = Object.fromEntries(Object.entries(LAUNCHES.launches).filter(([, l]) => l.entrance)
  .map(([id, l]) => [id, {source: l.entrance!.source, reviewed_at: LAUNCHES.reviewed_at, applies: l.entrance!.applies,
    ...(l.entrance!.how_to_check ? {how_to_check: l.entrance!.how_to_check} : {})}]));
/** Published hours carry the file's review time; wave 2 b4: a not-published record (no hours given) carries its own. */
export const LAUNCH_HOURS: Record<string, LaunchHours | LaunchHoursUnpublished> = Object.fromEntries(Object.entries(LAUNCHES.launches)
  .flatMap(([id, l]): [string, LaunchHours | LaunchHoursUnpublished][] => l.hours
    ? [[id, {start: l.hours.start, end: l.hours.end, source: l.hours.source, reviewed_at: LAUNCHES.reviewed_at, ...(l.hours.note ? {note: l.hours.note} : {})}]]
    : l.hours_unpublished ? [[id, {published: false, checked: l.hours_unpublished.checked, how_to_check: l.hours_unpublished.how_to_check,
      reviewed_at: l.hours_unpublished.reviewed_at}]] : []));
/** Wave 2 e5 (AGE-2378): the reviewed open-harbor exposure records (Port San Luis), each with its own review time; only
 *  the fields the evaluator reads. */
export const HARBOR: Record<string, HarborExposure> = Object.fromEntries(Object.entries(LAUNCHES.launches).filter(([, l]) => l.exposure)
  .map(([id, l]) => { const x = l.exposure!; return [id, {source: x.source, reviewed_at: x.reviewed_at, open_from_deg: x.open_from_deg,
    storm_wind_kt: x.storm_wind_kt, storm_wave_ft: x.storm_wave_ft, how_to_check: x.how_to_check}]; }));
/** Wave 2 m2 (AGE-2378): reviewed records of the take a protected area's rules allow (catalog/advisor/fish-brain-mpa-take.json);
 *  each carries its own review time, so a replay before it ignores it. */
export const MPA_TAKE = fishBrainMpaTake as unknown as MpaTakeFile;
/** Wave 2 acc (AGE-2378): what each place's owner posts (catalog/advisor/fish-brain-access.json); records only restrict. */
export const ACCESS = fishBrainAccess as unknown as AccessFile;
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
  DAY = files.day; SURF = files.surf; BEACH_ALERTS = files.beach_alerts; BAR_INPUT = barInputs(files.tides); TIDES = files.tides;
  BAR_REPORT = files.bar_report ? barReportInputs(files.bar_report) : {};
  DAY_SURF = localSurfAt(SURF, INDEX, DAY.as_of ?? DAY.issued_at);
  DAY_BEACH = beachAlertsFor(DAY.as_of ?? DAY.issued_at);
  for (const p of SPOT_PRESETS) p.request.date = DAY.date;
}

export interface SpotCard {
  label: typeof SPOT_LABEL; recipe: string; frozen_day: string; issued_at: string; as_of: string; served_at: string; spots_as_of: string | null;
  answers: {id: string; title: string; request: SpotRequest; result: SpotResult; changed?: string[]; season?: SpotSeason; timing?: SpotTiming; diet?: SpotDiet; how?: SpotHow; water?: SpotWater; marine?: SpotMarine; buoy?: SpotBuoy; gauge?: SpotGauge;
    /** Wave 2 sf: the driver card's peak months point the other way from the answer's RecFIN month band (said, no vote). */
    fit_card_disagrees?: true}[];
  /** Wave 2 (AGE-2378): every indexed public place the admin may ask about by id (names only, never a coordinate). */
  places: SpotPlace[];
}

/** One public place in the index: a shore place (a beach or rocky shore by its public approaches), a launch with sea cells,
 *  or (wave 2 b) a CDFW-listed public pier, jetty or breakwater. */
export interface SpotPlace {id: string; name: string; kind: 'shore' | 'launch' | 'pier'; substrate?: string;
  /** Wave 2 t2: the fish a beach or pier can be asked for (fishAt), the first being its default. */
  fish?: string[]}

/**
 * Wave 2 t (AGE-2378, WAVE2-PLAN.md slice t): the fish a shore or pier trip may name, the first being the default. Each
 * has its rules-table key (the rules gate reads its rows, so a fish without a confirmed open row never reads go) and its
 * driver card (catalog/advisor/species-drivers.json), whose peak months the answer names. Wave 2 t2: `on` limits a fish
 * to the places of those substrates (absent: every beach and pier);
 * nearshore rockfish (with lingcod, as the launch trips ask) is fished from rock, so only a rocky shore, a jetty or a
 * breakwater offers it. Wave 2 B5: cabezon too (CDFW: near jetties, rocky reefs and in tide pools), read through its own
 * rules rows (its 2026 Central rows; a day they disagree on is a double-check, never a go). Wave 2 kg: kelp greenling
 * likewise (CDFW: rocky coasts, jetties and kelp beds, a rocky shore anglers' fish), read through its own rules rows.
 * Wave 2 js: jacksmelt from every beach and pier (CDFW: estuaries, bays, kelp canopy and sandy beaches; third in its
 * Santa Cruz-San Luis Obispo beach surveys; most Central catch from piers and jetties), through its own rules key
 * `jacksmelt`. Its answers stay double-check (never a go) until a jacksmelt row is confirmed.
 * Wave 2 hb: California halibut from a sand beach or a pier only (its card: sand and mud bottom; CDFW: a minor
 * shore-based hook-and-line fishery; the reviewed playbook lists it for Central shore and pier fishing), through its
 * rules key `halibut`. The table's only halibut rows are north of Point Arena, so a Central answer stays double-check
 * (never a go) until a Central row is confirmed.
 * Wave 2 bn: Pacific bonito from a pier, jetty or breakwater only (CDFW: taken mostly from boats, with occasional
 * catches from piers and jetties; north of Point Conception usually in the fall), through its rules key `bonito`.
 * Wave 2 ws: white seabass from a pier, jetty or breakwater only (CDFW: larger juveniles are caught off piers and
 * jetties; neither CDFG beach guide lists it), through its rules key `white-seabass`.
 * Wave 2 wc: white croaker from a pier, jetty or breakwater only (CDFW: most of the catch is from man-made structures
 * and jetties, very easy to catch from piers or jetties in sand or muddy areas; the CDFG Central beach guide does not
 * list it), through its rules key `white-croaker`.
 * Wave 2 lb: leopard shark and bat ray from a sand beach or a pier only (CDFW: leopard sharks are abundant in bays and
 * along sandy beaches of central and southern California, a little under half of the sport catch from shore; bat rays
 * live over shallow sandy bottom and are taken mostly in bays), through their rules keys `leopard-shark` and `bat-ray`.
 * The table has no row for either yet (asked of AGE-915), so their answers stay double-check (never a go) until a row is
 * confirmed.
 * Wave 2 mp: monkeyface prickleback from rock, a jetty or a breakwater only (CDFW: rocky intertidal crevices, tide pools,
 * jetties and breakwaters; shore poke-polers take most of the catch), through its rules key `monkeyface-prickleback`.
 * The table has no row for it yet either, so its answers stay double-check (never a go) until a row is confirmed.
 */
export const SHORE_FISH: readonly {target: string; species: readonly string[]; card: string; on?: readonly string[]}[] = Object.freeze([
  {target: 'surfperch', species: ['surfperch'], card: 'surfperch'},
  {target: 'striped bass', species: ['striped-bass'], card: 'striped-bass'},
  {target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], card: 'rockfish', on: ['rocky', 'jetty', 'breakwater']},
  {target: 'cabezon', species: ['cabezon'], card: 'cabezon', on: ['rocky', 'jetty', 'breakwater']},
  {target: 'kelp greenling', species: ['kelp-greenling'], card: 'kelp-greenling', on: ['rocky', 'jetty', 'breakwater']},
  {target: 'California halibut', species: ['halibut'], card: 'halibut', on: ['sand', 'pier']},
  {target: 'Pacific bonito', species: ['bonito'], card: 'bonito', on: ['pier', 'jetty', 'breakwater']},
  {target: 'white seabass', species: ['white-seabass'], card: 'white-seabass', on: ['pier', 'jetty', 'breakwater']},
  {target: 'white croaker', species: ['white-croaker'], card: 'white-croaker', on: ['pier', 'jetty', 'breakwater']},
  {target: 'leopard shark', species: ['leopard-shark'], card: 'leopard-shark', on: ['sand', 'pier']},
  {target: 'bat ray', species: ['bat-ray'], card: 'bat-ray', on: ['sand', 'pier']},
  {target: 'monkeyface prickleback', species: ['monkeyface-prickleback'], card: 'monkeyface-prickleback', on: ['rocky', 'jetty', 'breakwater']},
  {target: 'jacksmelt', species: ['jacksmelt'], card: 'jacksmelt'},
]);
/** Wave 2 t2: the SHORE_FISH targets a beach or pier of this substrate offers, in SHORE_FISH order. */
export const fishAt = (substrate: string | undefined): string[] =>
  SHORE_FISH.filter(f => !f.on || (substrate !== undefined && f.on.includes(substrate))).map(f => f.target);

/**
 * Wave 2 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slices a and b): the indexed public places, in index order. A
 * shore place is asked with the trial's shore trip (surfperch, 08:30-11:30, 3 ft surf limit); a launch with the trial's
 * skiff; a pier with the same free time, a 20 kt gust limit and (jetty or breakwater only) the 3 ft surf limit.
 */
const PSL_SKIFF = SPOT_PRESETS.find(p => p.id === 'psl-skiff')!.request;
const PSL_KAYAK = SPOT_PRESETS.find(p => p.id === 'psl-kayak')!.request;
export const SPOT_PLACES: readonly SpotPlace[] = Object.freeze([
  ...[...new Map(INDEX.shore.map(s => [s.habitat_id, {id: s.habitat_id, name: s.area, kind: 'shore' as const, substrate: s.substrate, fish: fishAt(s.substrate)}])).values()],
  ...[...new Map(INDEX.sea.map(c => [c.launch, {id: c.launch, name: c.launch_name, kind: 'launch' as const}])).values()],
  ...(INDEX.pier ?? []).map(p => ({id: p.id, name: p.name, kind: 'pier' as const, substrate: p.kind, fish: fishAt(p.kind)})),
]);
export const isSpotPlace = (id: string): boolean => SPOT_PLACES.some(p => p.id === id);
/** Wave 2 (b): how a launch is asked about; a shore place has only its shore trip. */
export const LAUNCH_MODES = ['boat', 'kayak'] as const;
export type LaunchMode = typeof LAUNCH_MODES[number];
/** True when `mode` (absent: the place's default) can be asked of the indexed place `id`. */
export const isPlaceMode = (id: string, mode: string | undefined): boolean => mode === undefined
  || (SPOT_PLACES.find(p => p.id === id)?.kind === 'launch' && (LAUNCH_MODES as readonly string[]).includes(mode));
/** The request for one indexed place (a launch by skiff, or by kayak when asked), or null for anything else. Wave 2 t: a
 *  shore place or pier is asked for `target` (one of the place's fish; anything else, or none, is the default surfperch). */
export function placeRequest(id: string, mode?: LaunchMode, target?: string): {id: string; title: string; request: SpotRequest} | null {
  const p = SPOT_PLACES.find(x => x.id === id);
  if (!p) return null;
  const fish = SHORE_FISH.find(f => f.target === target && p.fish?.includes(f.target)) ?? SHORE_FISH[0]!;
  const ask = {...shore(id), target: fish.target, species: [...fish.species]} as Extract<SpotRequest, {mode: 'shore'}>;
  if (p.kind === 'pier') {
    const {mode: _m, surf_limit_ft, ...trip} = ask;
    return {id, title: `${p.name}, ${fish.target} from the ${p.substrate ?? 'pier'}`, request: {...trip, mode: 'pier', max_gust_kt: 20, surf_limit_ft}};
  }
  return p.kind === 'shore' ? {id, title: `${p.name}, ${fish.target} from shore`, request: ask}
    : mode === 'kayak' ? {id, title: `${p.name}, kayak for nearshore rockfish`, request: {...PSL_KAYAK, launch: id} as SpotRequest}
    : {id, title: `${p.name}, skiff for nearshore rockfish`, request: {...PSL_SKIFF, launch: id} as SpotRequest};
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Wave 2 t: what the target's driver card says of the trip's month, for a shore or pier trip: the card's peak months
 *  (e.g. "Apr-Sep"), whether the trip date falls inside them, and the card's own words and sources. Named only: it
 *  never vetoes and never makes a go (only a seasonal guess). Null for a launch, or a card with no season months. */
export interface SpotSeason {fish: string; peak: string; month: string; inside: boolean; said: string; sources: string[]}
export function seasonOf(req: SpotRequest): SpotSeason | null {
  if (req.mode !== 'shore' && req.mode !== 'pier') return null;
  const fish = SHORE_FISH.find(f => f.target === req.target);
  const s = fish ? cardFor(fish.card)?.drivers.season : undefined;
  const months = s?.fit?.months, m = Number(req.date.slice(5, 7));
  if (!fish || !s?.value || !Array.isArray(months) || !months.length || !(m >= 1 && m <= 12)) return null;
  return {fish: fish.target, peak: monthRuns(months), month: MONTH_NAMES[m - 1]!, inside: months.includes(m), said: s.value, sources: [...(s.sources ?? [])]};
}

/** Wave 2 fw (AGE-2378): what the target's driver card says was measured in its stomachs, and what was not measured
 *  (catalog/advisor/species-drivers.json `diet`). Each study names where and when it was sampled: none is a forecast of
 *  what is there today, and it never vetoes or makes a go. Null for a card with no diet. Wave 2 bt: a launch trip's too
 *  (its nearshore rockfish card; the gopher rockfish study's fish were caught from boats at Point Buchon). */
export interface SpotDiet extends Diet {fish: string}
export function dietOf(req: SpotRequest): SpotDiet | null {
  const fish = SHORE_FISH.find(f => f.target === req.target);
  const d = fish ? cardFor(fish.card)?.diet : undefined;
  if (!fish || !d || (!d.measured.length && !d.not_measured)) return null;
  return {fish: fish.target, measured: d.measured.map(r => ({...r})), not_measured: d.not_measured ? {...d.not_measured, sources: [...d.not_measured.sources]} : null};
}

/** Wave 2 bt (AGE-2378): the "with what" of an answer that has no timing to carry it (a card with no tide advice: nearshore
 *  rockfish, cabezon and kelp greenling from rock, and the launch trips): the target's driver card bait words and, from a
 *  launch, its depth words, each with the card's confidence and sources. A beach or pier answer with timing already
 *  carries its bait there, so it gets none. Advice only: it never vetoes, never makes a go and never moves the window. */
export interface CardSaid {said: string; confidence: string; sources: string[]}
export interface SpotHow {fish: string; bait: CardSaid | null; depth: CardSaid | null}
export function howOf(req: SpotRequest, timing: SpotTiming | null): SpotHow | null {
  if (timing) return null;
  const fish = SHORE_FISH.find(f => f.target === req.target);
  const d = fish ? cardFor(fish.card)?.drivers : undefined;
  const said = (x: Card['drivers'][string] | undefined): CardSaid | null =>
    x?.value ? {said: x.value, confidence: String(x.confidence ?? 'low'), sources: [...(x.sources ?? [])]} : null;
  const bait = said(d?.bait), depth = req.mode === 'boat' || req.mode === 'kayak' ? said(d?.depth) : null;
  return fish && (bait || depth) ? {fish: fish.target, bait, depth} : null;
}

/**
 * Wave 2 f (AGE-2378; AGE-2433 check 4, "safe stated defaults shown in one correctable line"): the trip fields the angler
 * may correct on one place's answer, by way of fishing. Only their own free time, personal limits and (wave 2 t, shore and
 * pier) the fish they are after: no field moves a hard veto (NWS alerts, the kayak Small Craft Advisory rule, beach
 * hazards, closures, the rules table, bar or entrance checks, daylight, launch hours); a new fish is checked against its
 * own rules rows. Ranges follow the trip controls (fish-brain-trip.ts TRIP_FIELDS), kept above zero.
 */
export const CORRECTABLE: Readonly<Record<SpotRequest['mode'], readonly string[]>> = Object.freeze({
  shore: ['target', 'start', 'end', 'surf_limit_ft'],
  pier: ['target', 'start', 'end', 'max_gust_kt', 'surf_limit_ft'],
  boat: ['start', 'end', 'speed_kt', 'range_nmi', 'fuel_gal', 'max_gust_kt', 'max_wave_ft'],
  kayak: ['start', 'end', 'paddle_kt', 'range_nmi', 'max_wind_kt', 'max_wave_ft'],
});
const BOUNDS: Readonly<Record<string, readonly [number, number, string]>> = Object.freeze({
  surf_limit_ft: [0.5, 30, 'ft'], max_wave_ft: [0.5, 30, 'ft'], max_gust_kt: [1, 60, 'kt'], max_wind_kt: [1, 60, 'kt'],
  speed_kt: [1, 60, 'kt'], paddle_kt: [0.5, 8, 'kt'], range_nmi: [0.5, 400, 'nmi'], fuel_gal: [1, 1000, 'gal'],
});
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const hhmm = (t: string): number => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** The fields one place's answer may correct: a plain pier has no surf limit (only a jetty or breakwater reads it). */
export function correctableFor(id: string, mode?: LaunchMode): readonly string[] {
  const r = placeRequest(id, mode)?.request;
  if (!r) return [];
  const p = SPOT_PLACES.find(x => x.id === id)!;
  return r.mode === 'pier' && p.substrate === 'pier' ? CORRECTABLE.pier.filter(f => f !== 'surf_limit_ft') : CORRECTABLE[r.mode];
}

/** One place asked with corrections (POST /api/admin/fish-brain/spot): `set` holds only the fields the angler changed. */
export interface SpotAsk {place: string; mode?: LaunchMode; set: Record<string, string | number>}

/** Reads the POST body {place, mode?, <field>?...}. An unknown place or mode, a field this way of fishing does not take, a
 *  value out of range, a fish the place does not offer (its `fish`), "back by" not after "free from", or fuel that the reserve keeps whole
 *  is a 400 with a fixed reason. */
export function readSpotAsk(body: Record<string, unknown>): SpotAsk {
  const bad = (why: string): never => { throw new ClientError(why); };
  const place = typeof body.place === 'string' && isSpotPlace(body.place) ? body.place : bad('unknown place');
  const mode = body.mode == null ? undefined
    : typeof body.mode === 'string' && isPlaceMode(place, body.mode) ? body.mode as LaunchMode : bad('unknown mode');
  const fields = correctableFor(place, mode), set: Record<string, string | number> = {};
  const fish = SPOT_PLACES.find(p => p.id === place)!.fish ?? [];
  for (const [k, v] of Object.entries(body)) {
    if (k === 'place' || k === 'mode' || v == null || v === '') continue;
    const known = k === 'start' || k === 'end' || k === 'target' || Object.hasOwn(BOUNDS, k);
    if (!fields.includes(k)) bad(known ? `${k}: not a field for this place` : 'unknown field');
    if (k === 'start' || k === 'end') set[k] = typeof v === 'string' && HHMM.test(v) ? v : bad(`${k}: HH:MM`);
    else if (k === 'target') set[k] = typeof v === 'string' && fish.includes(v) ? v : bad(`target: ${fish.join(' or ')}`);
    else {
      const [lo, hi, unit] = BOUNDS[k]!;
      set[k] = typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : bad(`${k}: ${lo}-${hi} ${unit}`);
    }
  }
  const base = placeRequest(place, mode)!.request;
  const start = (set.start ?? base.available.start) as string, end = (set.end ?? base.available.end) as string;
  if (hhmm(end) <= hhmm(start)) bad('end: not after start');
  if (base.mode === 'boat' && typeof set.fuel_gal === 'number' && set.fuel_gal <= base.reserve_gal) bad(`fuel_gal: more than the ${base.reserve_gal} gal reserve`);
  return {place, ...(mode ? {mode} : {}), set};
}

/** The request with the angler's corrections applied (fields read by readSpotAsk only); the fish is placeRequest's.
 *  Wave 2 w: the week asks a place with the same corrections. */
export function corrected(req: SpotRequest, set: Record<string, string | number>): SpotRequest {
  const {start, end, target: _fish, ...limits} = set;
  return {...req, ...limits, available: {start: (start ?? req.available.start) as string, end: (end ?? req.available.end) as string}} as SpotRequest;
}

/** The rules table's answer for the trip date for each species the presets and SHORE_FISH name; null when the table
 *  cannot be read. Wave 2 rm: one entry per species and way of fishing (the same rows, read for that way). */
export async function spotRules(db: D1Database | null | undefined, now: number): Promise<SpotRules> {
  if (!db) return null;
  const species = [...new Set([...SPOT_PRESETS.flatMap(p => p.request.species), ...SHORE_FISH.flatMap(f => f.species)])];
  try {
    const rows = await Promise.all(species.map(speciesKey => lookupGateRules(db, {region: REGION, speciesKey, now})));
    return RULE_MODES.flatMap(mode => species.map((s, i) => ({...everyRowLegal(rows[i]!, s, [DAY.date], mode), mode})));
  } catch { return null; }
}

/** Wave 2 h: the point a beach or pier is timed at for sunrise and sunset (a shore stretch's first end, or the pier's
 *  centre); internal, never in an answer. Null when the index has none. */
function placePoint(req: SpotRequest): [number, number] | null {
  if (req.mode === 'pier') return (INDEX.pier ?? []).find(p => p.id === req.place)?.centre ?? null;
  return req.mode === 'shore' ? INDEX.shore.find(s => s.habitat_id === req.place && s.ends)?.ends?.[0] ?? null : null;
}

/** Wave 2 wt: the points an answer's water temperature is read at (a beach's or pier's timing point; a launch's fishing
 *  areas' centres); internal, never in an answer. */
function waterPoints(req: SpotRequest): [number, number][] {
  if (req.mode === 'boat' || req.mode === 'kayak') return INDEX.sea.filter(c => c.launch === req.launch).map(c => c.centre);
  const p = placePoint(req);
  return p ? [p] : [];
}

/** Wave 2 wt (AGE-2378): how warm the sea surface was near the place (the frozen day's satellite analysis) beside the
 *  fish card's water temperature words; advice only. Null in a day frozen without it. */
export function waterFor(req: SpotRequest): SpotWater | null {
  const fish = SHORE_FISH.find(f => f.target === req.target);
  if (!fish) return null;
  return waterOf(DAY.sst, DAY.as_of ?? DAY.issued_at, req.date, waterPoints(req), fish.target, cardFor(fish.card)?.drivers.water_temp);
}

/** Wave 2 cw: the NWS coastal waters zone every launch's fishing areas lie in (PZZ645, Point Piedras Blancas to Point
 *  Sal out to 10 NM; tests/test_fish_brain_marine.mjs checks the index's sea cells against 10 NM from shore). */
export const LAUNCH_CWF_ZONE = 'PZZ645';

/** Wave 2 cw (AGE-2378): what the NWS forecaster wrote for a boat or kayak trip's free time, and which of the angler's
 *  own limits its numbers pass; advice only. Null for a beach or pier, or in a day frozen without the forecast. */
export function marineFor(req: SpotRequest): SpotMarine | null {
  if (req.mode !== 'boat' && req.mode !== 'kayak') return null;
  const limits = req.mode === 'boat' ? {gust_kt: req.max_gust_kt, seas_ft: req.max_wave_ft} : {wind_kt: req.max_wind_kt, seas_ft: req.max_wave_ft};
  return marineOf(DAY.cwf, LAUNCH_CWF_ZONE, DAY.as_of ?? DAY.issued_at, req.date, req.available, limits);
}

/** Wave 2 ob (AGE-2378): what the nearest measuring wave buoy recorded before the day, at the points the water line reads
 *  (a beach's or pier's timing point; a launch's fishing areas); advice only. Null in a day frozen without buoy records. */
export function buoyFor(req: SpotRequest): SpotBuoy | null {
  const asOf = DAY.as_of ?? DAY.issued_at;
  return buoyOf(DAY.buoys, asOf, req.date, waterPoints(req), buoyReadAt(DAY.buoys, asOf));
}

/** Wave 2 wl (AGE-2378): how NOAA's tide gauge at the predictions' station read the last high and low waters before the
 *  day against the predictions every answer's tide times come from (one station for the region); advice only. Null in a
 *  day frozen without the readings. */
export function gaugeFor(): SpotGauge | null {
  const asOf = DAY.as_of ?? DAY.issued_at;
  return gaugeOf(DAY.water_level, TIDES, asOf, gaugeReadAt(DAY.water_level, asOf));
}

/** The trial's presets, or (wave 2) the one indexed place asked for by id (a launch by skiff, or by kayak with
 *  `mode` 'kayak'); `place` must pass isSpotPlace and `mode` isPlaceMode first. Wave 2 f: `set` (from readSpotAsk) corrects
 *  that place's stated defaults; its answer then names the fields changed, in the order CORRECTABLE lists them. Wave 2 t:
 *  each shore and pier answer carries `season` (seasonOf) when its fish's card has season months. Wave 2 h: and `timing`
 *  (fish-brain-timing.ts timingOf), the card's tide, light and bait advice applied to the answer's span; advice only. Wave 2
 *  fw: and `diet` (dietOf), the card's measured diet studies with where and when; never a vote. Wave 2 bt: an answer with
 *  no timing carries `how` (howOf), its card's bait and (launch) depth words; a launch carries its card's diet too. Wave 2
 *  wt: and `water` (waterFor), the sea surface temperature near the place beside the card's words; advice only. Wave 2
 *  cw: a launch answer carries `marine` (marineFor), the NWS coastal waters forecast for its free time; advice only. Wave
 *  2 ob: and every answer `buoy` (buoyFor), what the nearest measuring wave buoy recorded before the day; advice only. Wave
 *  2 wl: and every answer `gauge` (gaugeFor), how the tide gauge read the last high and low waters against the
 *  predictions; advice only. Wave 2 cp: `shared` is a rules read already made for the same request time (the compare
 *  asks several places on one read); absent, the card reads the table itself. */
export async function fishBrainSpotCard(db: D1Database | null | undefined, now: number, place?: string, mode?: LaunchMode,
  set?: Record<string, string | number>, shared?: {rules: SpotRules}): Promise<SpotCard> {
  const rules = shared ? shared.rules : await spotRules(db, now);
  const picked = place ? [placeRequest(place, mode, set?.target as string | undefined)].filter(x => x !== null).map(p => !set ? p
    : {...p, request: corrected(p.request, set), changed: CORRECTABLE[p.request.mode].filter(f => Object.hasOwn(set, f))}) : SPOT_PRESETS;
  const asked = picked.map(p => { const season = seasonOf(p.request); return season ? {...p, season} : p; });
  const answers = asked.map(p => {
    const result = evaluateSpot(p.request, {index: INDEX, day: DAY, rules, served_at: new Date(now).toISOString(), local_surf: DAY_SURF, beach_alerts: DAY_BEACH, entrance: ENTRANCE, bar: BAR_INPUT, bar_report: BAR_REPORT, harbor: HARBOR, launch_hours: LAUNCH_HOURS, mpa_take: MPA_TAKE, access: ACCESS, habitat: HABITAT, cache: FISH_BRAIN_CACHE, months: MONTH_TABLE});
    // Wave 2 sf: the card's peak months and the RecFIN month band are the same kind of evidence: no second vote, only said.
    const against = cardDisagrees(result.fit_basis, 'season' in p ? p.season.inside : null) ? {fit_card_disagrees: true as const} : {};
    const fish = SHORE_FISH.find(f => f.target === p.request.target);
    const timing = fish ? timingOf(p.request, result, cardFor(fish.card), TIDES, placePoint(p.request)) : null;
    const diet = dietOf(p.request);
    const how = howOf(p.request, timing);
    const water = waterFor(p.request);
    const marine = marineFor(p.request);
    const buoy = buoyFor(p.request);
    const gauge = gaugeFor();
    return {...p, result, ...against, ...(timing ? {timing} : {}), ...(diet ? {diet} : {}), ...(how ? {how} : {}), ...(water ? {water} : {}), ...(marine ? {marine} : {}), ...(buoy ? {buoy} : {}),
      ...(gauge ? {gauge} : {})};
  });
  return {label: SPOT_LABEL, recipe: SPOT_RECIPE, frozen_day: DAY.date, issued_at: DAY.issued_at, as_of: DAY.as_of ?? DAY.issued_at, served_at: new Date(now).toISOString(),
    spots_as_of: INDEX.as_of, answers, places: [...SPOT_PLACES]};
}
