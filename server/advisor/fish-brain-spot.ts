// Fish Brain FB04 r2 (specs 014 FB04, DESIGN-BRAIN.md "How two nearby places get different decisions"; AGE-2155): the
// per-request spot evaluator for the first trial, Estero Bay shore stretches and Port San Luis sea cells on one frozen
// as-issued forecast day. Pure: it reads only what it is given (the public place index catalog/advisor/fish-brain-spots.json,
// a frozen day catalog/advisor/fish-brain-day.json, the rules table's answer for the trip date, any local surf check) and
// the angler's request. No I/O, no clock, no model call; the route adds those.
//
// Order: gates first (closures from the CDFW screen, the Diablo Canyon security zone, NWS alerts for the zone over the
// whole trip, the rules table for the target, reach, the craft's range, fuel and return deadline, the angler's wind and sea
// limits), then exposure (each wave partition and the wind against the stretch's measured seaward normal and shelter fan),
// then fit, then one winner: shorter travel, then earlier start, then stable id. Result: one window, 2-3 reasons, data age
// and unknowns, labelled early, unproven. Vetoes:
//  - do-not-target: the rules table has every target species closed, or the place lies inside a protected area;
//  - skip: an active alert over the trip, a personal limit (range, fuel, free time, wind, sea), a reviewed entrance
//    restriction, a hazardous offshore bar estimate on a crossing (wave 2 e3), a thunderstorm in the wind model's weather
//    code over a kayak or boat trip (wave 2 tl), or a material wave train
//    that is open and head-on to the beach and higher offshore than the angler's surf limit (a conservative veto only:
//    offshore waves never clear a beach; a head-on train whose shelter fan is mixed or unknown counts as open, since
//    neither earns a lee advantage);
//  - cannot-recommend: a required check is missing, old, from after the replay time, ambiguous or only partly clear
//    (alerts, rules, closure screen, measured facing, local surf, a boat launch's bar or harbor-entrance assessment);
//  - no-call: the frozen day does not cover the trip (another date, or hours it does not hold).
// A veto names no place it chose: no area, sector, cell or stretch. A shore request names its own place, so the shore
// answer always carries that place's measured exposure (the comparison G asked for), never a "go" from offshore data:
// a beach needs a separate local surf check. Lee is "less direct", never protected. Not a catch prediction, a legal
// finding, a surf forecast, a navigation route or clearance.
//
// FB06 (AGE-2296): an optional dated habitat index (catalog/advisor/fish-brain-habitat.json) adds the answered place's
// "Measured here" / "Not measured here" lines with source and data age. A measured layer replaces its unknown; outside a
// footprint the unknown stays, worded "not measured here", and a go's evidence drops to 'insufficient'. Habitat ranks only
// after status (and, ashore, exposure), never vetoes and never clears a hazard. One answer checks at most SEARCH_CAP
// place-windows; past it the answer is "search incomplete", with no go. An optional neutral cache (fish-brain-cache.ts)
// holds per-(stretch, hour) exposure only; every gate is computed on every answer.
//
// Wave 2 (b) kayak (AGE-2378, WAVE2-PLAN.md): a kayak trip starts at a launch like the boat and reuses its sea cells, closure
// screen, entrance and launch-hours gates, but it paddles (paddle speed and a round-trip paddle range, no fuel) and never
// gets a boat range (`trip` stays null). NWS Small Craft Advisory strength (sustained wind 21 kt or more, or seas above
// 10 ft: NWS Western Region, S1550) is a hard veto for a kayak whatever the angler's own limits; under it the angler's
// sustained-wind and sea limits apply. The boat launch's hoist hours do not bind a hand launch (its put-in and cold water
// stay unknowns), and the trial answers daylight trips only: launch and return between sunrise and sunset.
//
// Wave 2 e2 (AGE-2378): NWS coastal hazard events for the place's beach zone (high surf, beach hazards, rip current,
// coastal flood; fish-brain-beach-alerts.ts) are a hard skip over the free time for a shore place, whatever the angler's
// surf limit; on a pier only a High Surf Warning is, on a jetty or breakwater high surf, beach hazards or coastal flood.
// When the input is wired, a missing, old or later-dated check is a cannot-recommend reason.
//
// Wave 2 e3 (AGE-2378): from a launch that crosses a regulated bar (Morro Bay), the shared offshore bar estimate
// (fish-brain-bar.ts) reads the trip's departure and return hours; a Hazardous reading is a skip for that trip, by boat or
// kayak. It never clears the bar: every other reading still needs the Coast Guard bar status (the entrance gate).
//
// Wave 2 e5 (AGE-2378): a launch with a reviewed open-harbor exposure record (Port San Luis: open to south and southeast
// weather, fish-brain-harbor.ts) skips any trip with storm-strength wind or waves from the open side over its hours, by
// boat or kayak, whatever the angler's own limits; a lesser wave train from that side is named as an unknown on a go.
//
// Wave 2 e4 (AGE-2378): the Coast Guard's last bar report for that launch (fish-brain-bar-report.ts), when observed by the
// replay time on the trip date, stops each crossing at or after it that it closes or restricts for the trip's vessel. It
// never clears the bar either; the answer always says what the report on file read and when.
//
// Wave 2 m (AGE-2378): a shore place that only touches a protected area is answered for its stretches the frozen day
// screened at least 200 m outside every area (closures.stretches, ends in closures.ends); a go then names that one stretch
// by its ends, says it is the only part assessed, and names the boundary as an unknown.
// A day without that screen, or a place with no such measured stretch, stays cannot-recommend as before.
//
// Wave 2 m2 (AGE-2378): a reviewed take record (catalog/advisor/fish-brain-mpa-take.json, 14 CCR 632(b) as CDFW posts it)
// lets a shore or pier trip pass an area whose rules allow its take: Cambria SMCA (recreational take), and Morro Bay SMRMA
// (recreational finfish, north of 35° 19.700' N: only a structure whose whole screening circle lies north of it; never a
// beach, whose extent is not held here). A go there names the area and its rule. A record reviewed after the replay
// time, a target it does not cover or any other area still blocks as before; boat and kayak sea cells are unchanged.
//
// Wave 2 n (AGE-2378): a go on a beach with more than one stretch names the stretch it assessed by its two ends (the
// index's `ends`), in the instruction, where.sector and a `stretch` unknown; it never sends the angler to the whole beach,
// whose other stretches may face the waves differently. A one-stretch beach, or an index without ends, reads as before.
//
// Wave 2 acc (AGE-2378): what a place's owner posts about using it (catalog/advisor/fish-brain-access.json, quoted from the
// owner's page): a fishing ban on the listed approach, a closure, every listed approach closed or a seasonal closure in
// force stops a shore or pier answer (cannot-recommend); posted hours keep the search inside them. Records only restrict,
// so they apply whatever the replay time; one the evaluator cannot read stops the answer. Each is named with its source.
//
// Wave 2 sf (AGE-2378): `fit` is the month's seasonal band for the trip's fish, mode and CRFS district from the reviewed
// RecFIN month table (fish-brain-fit.ts), when the input carries it; `fit_basis` says what it was read from. It never
// gates: no decision, reason or window reads it. Without the table, or for a fish with no row, fit stays 'insufficient
// evidence'.
import {bySeriousness} from '../../packages/coast/src/alert-order.ts';
import {revisionOf, type ExposureCache} from './fish-brain-cache.ts';
import {crossing, type BarCrossing, type BarInput} from './fish-brain-bar.ts';
import {reportGate, reportLine, type BarReportInput} from './fish-brain-bar-report.ts';
import {harborExposure, type HarborExposure} from './fish-brain-harbor.ts';
import {PACIFIC, addDays, localParts} from './answers/time.ts';
import type {FrozenSst} from './fish-brain-water.ts';
import type {FrozenCwf} from './fish-brain-marine.ts';
import type {FrozenBuoys} from './fish-brain-buoy.ts';
import type {FrozenGauge} from './fish-brain-gauge.ts';
import {bookWatchesOf, groundfishWatchOf, mpaWatchesOf, rulesWatchOf, type FrozenRulesWatch, type RulesWatch} from './fish-brain-rules-watch.ts';
import {seasonalFit, type FitBand, type MonthTable, type SeasonalFit} from './fish-brain-fit.ts';
import type {RuleMode} from './score/legal.ts';

export const SPOT_LABEL = 'early, unproven' as const;
export const SPOT_RECIPE = 'fb04-spot-v1';
export type SpotDecision = 'go' | 'skip' | 'do-not-target' | 'cannot-recommend' | 'no-call';

export interface Unknown {id: string; why: string}
export interface ShoreStretch {
  id: string; habitat_id: string; area: string; area_id: string; substrate: string; shore_class: string; length_m: number;
  normal_deg: number | null; normal_spread_deg: [number, number] | null; fan: string | null;
  access: {id: string; name: string; public: boolean; checked_at: string | null}[]; unknowns: Unknown[];
  /** Wave 2 (n): the stretch's first and last vertex ([lon, lat]); a go names the stretch it assessed by them. */
  ends?: [[number, number], [number, number]];
  /** Wave 2 np: a forecast point of the Cambria and San Simeon feed nearer to the place than area_id (readPoint). */
  nearer_point?: NearerPoint;
}
/** Wave 2 np (AGE-2378): a near-shore forecast point of the region north of Point Estero (regions/cambria-san-simeon) that
 *  is nearer to a place than its own point, and its distance in km from the place (the importer's measure). */
export interface NearerPoint {id: string; name: string; km: number}
export interface SeaCell {
  id: string; launch: string; launch_name: string; area: string; sector: string; forecast_point: string; corridor_nmi: number;
  corridor_check: string; centre: [number, number]; radius_m: number; species: string[]; unknowns: Unknown[];
}
export interface SpotIndex {version: string; as_of: string | null; shore: ShoreStretch[]; sea: SeaCell[]; pier?: PierPlace[]}
/** Wave 2 (b) (AGE-2378): a CDFW-listed public pier, jetty or breakwater; its centre is internal to the closure screen. */
export interface PierPlace {
  id: string; name: string; kind: 'pier' | 'jetty' | 'breakwater'; listed_closed: boolean; licence_notes: string[]; forecast_point: string;
  forecast_km: number; centre: [number, number]; radius_m: number; unknowns: Unknown[];
  /** Wave 2 np: as on a shore stretch. */
  nearer_point?: NearerPoint;
}
export interface WavePart {kind: string; ft: number; s: number | null; from: number}
/** `undirected` (wave 2 e5, only when there is one): a wave train the forecast gives a height for but no direction.
 *  `systems` (wave 2 e6, only when frozen with the same run's station bulletin): every wave system the bulletin lists for
 *  the hour at its point (`at`), with the bulletin's total and its count of systems over 0.15 m left out (`unlisted`). */
export interface DayHour {t: string; epoch: number; wind_kt: number | null; gust_kt: number | null; wind_from: number | null; wave_ft: number | null; parts: WavePart[];
  undirected?: Omit<WavePart, 'from'>[]; systems?: WaveSystems;
  /** Wave 2 rn: the wind model run's rain in mm over the hour before `t`, when the day was frozen with it. */
  rain_mm?: number | null;
  /** Wave 2 tl: the wind model run's WMO weather code for the hour, when the day was frozen with it. */
  wx_code?: number | null;
  /** Wave 2 hr: the HRRR 3 km run's wind and gust for the hour (FrozenDay.hrrr), when the run covers it. */
  hrrr?: {wind_kt: number; gust_kt: number};
  /** Wave 2 ec: the ECMWF IFS wind and gust and WAM wave height for the hour (FrozenDay.ecmwf), each null where absent. */
  ecmwf?: {wind_kt: number | null; gust_kt: number | null; wave_ft: number | null}}
/** Wave 2 ec (AGE-2378): the ECMWF runs the day was frozen with (freeze-fish-brain-day.mjs ecmwfOf; each null when the
 *  feed had none) and, per forecast point read, each model's 0.25 degree grid cell [lat, lon] and `retrieved_at`, the
 *  generation time of the feed its values came in (the main feed's, or the --near feed's for a nearer point). */
export interface FrozenEcmwf {wind: {id: string; run: string; available_at: string | null} | null; waves: {id: string; run: string; available_at: string | null} | null;
  points: Record<string, {wind?: [number, number]; waves?: [number, number]; retrieved_at?: string | null}>}
/** Wave 2 hr (AGE-2378): the daily feed's NOAA HRRR 3 km wind read the day was frozen with (freeze-fish-brain-day.mjs
 *  hrrrOf): its run, check and retrieval times, last step, and the forecast points read (same coordinates, a sea cell). */
export interface FrozenHrrr {id: string; name: string | null; url: string | null; run: string; checked_at: string | null; retrieved_at: string | null;
  last_step: string; points: Record<string, {name: string | null; latitude: number; longitude: number}>}
export interface WaveSystems {at: string; total_ft: number; unlisted: number; fields: {ft: number; s: number | null; from: number}[]}
export interface FrozenDay {
  /** `as_of`: the latest of the forecast issue and the day's alert and closure checks; a replay runs as of it. */
  version: string; date: string; issued_at: string; as_of?: string; direction: string;
  /** Wave 2 hr: the HRRR retrieval when later than `as_of` (freezeDay): the wind limits alone are evaluated as of it, and
   *  only when no replay time is given (windAsOfOf). Absent otherwise. */
  wind_as_of?: string;
  models: {wind: {id: string; run: string}; waves: {id: string; run: string}};
  points: Record<string, {hours: DayHour[]}>;
  alerts: Record<string, {role: string; checked_at: string | null; status: string; alerts: {event: string; onset: string | null; ends: string | null}[]}>;
  closures: {source: string; checked_at: string | null; places: Record<string, {name: string; how: 'inside' | 'touches'}[]>;
    /** Wave 2 (m): for a shore place that only touches an area, each of its stretches screened on its own (empty: at least
     *  200 m outside every area). Absent in a day frozen before it: the whole place then stays unanswered. */
    stretches?: Record<string, {name: string; how: 'inside' | 'touches'}[]>;
    /** Wave 2 (m): each clear stretch's two ends ([lon, lat]), so a go names the one stretch it assessed. */
    ends?: Record<string, [[number, number], [number, number]]>};
  /** Wave 2 wt: the daily feed's satellite sea surface temperature near the index places; advice only, the evaluator
   *  never reads it (fish-brain-water.ts). Absent in a day frozen before it. */
  sst?: FrozenSst;
  /** Wave 2 cw: the daily feed's NWS coastal waters forecast by zone; advice only, the evaluator never reads it
   *  (fish-brain-marine.ts). Absent in a day frozen before it. */
  cwf?: FrozenCwf;
  /** Wave 2 hr: the HRRR 3 km wind read; pier, kayak and boat limits read the higher of it and GFS (windCheck). Absent in
   *  a day frozen before it or from a feed without it. Its retrieval never moves `as_of`. */
  hrrr?: FrozenHrrr;
  /** Wave 2 ec: the ECMWF IFS / WAM second opinion; pier, kayak and boat limits read the rougher model (ecmwfCheck).
   *  Absent in a day frozen before it or from a feed without it. */
  ecmwf?: FrozenEcmwf;
  /** Wave 2 ob: the daily feed's CDIP wave buoy records before the day; advice only, the evaluator never reads it
   *  (fish-brain-buoy.ts). Absent in a day frozen before it. Its retrieval never moves `as_of`. */
  buoys?: FrozenBuoys;
  /** Wave 2 wl: the daily feed's NOAA CO-OPS observed water level at the tide predictions' station before the day; advice
   *  only, the evaluator never reads it (fish-brain-gauge.ts). Absent in a day frozen before it. Its retrieval never moves
   *  `as_of`. */
  water_level?: FrozenGauge;
  /** Wave 2 rw: the daily feed's watch of CDFW's In-season changes page; a go needs its text to be the pinned one
   *  (fish-brain-rules-watch.ts; null reads as not checked). Absent in a day frozen before it or from a feed without it:
   *  not wired. Its retrieval never moves `as_of`. */
  rules_watch?: FrozenRulesWatch | null;
  /** Wave 2 gw: the daily feed's watch of CDFW's Groundfish Summary page; a groundfish go needs its text to be the pinned
   *  one (fish-brain-rules-watch.ts). Absent in a day frozen before it: not wired. Its retrieval never moves `as_of`. */
  groundfish_watch?: FrozenRulesWatch | null;
  /** Wave 2 mw: the daily feed's watches of CDFW's protected-area pages (MPA_PAGES), one per page; a shore or pier go at a
   *  place the closure screen found in or next to one of the page's areas needs its text to be the pinned one. Absent in a
   *  day frozen before it: not wired. Their retrieval never moves `as_of`. */
  mpa_watch?: FrozenRulesWatch[] | null;
  /** Wave 2 bk: the daily feed's watches of the CDFW booklet and General ocean fishing rules page (BOOK_PAGES), one per
   *  source; every go needs both to be the pinned ones. Absent in a day frozen before it: not wired. Their retrieval never
   *  moves `as_of`. */
  book_watch?: FrozenRulesWatch[] | null;
}
/** Wave 2 m2 (AGE-2378): what 14 CCR 632(b) allows in one protected area, as reviewed, by the area's DS582 short name.
 *  `take` 'all': any recreational take; 'finfish': only the file's finfish species keys. `north_of_lat`: only north of it. */
export interface MpaTake {name: string; section: string; take: 'all' | 'finfish'; north_of_lat: number | null; words: string; quote: string; source: string; reviewed_at: string}
export interface MpaTakeFile {version: string; finfish: string[]; areas: Record<string, MpaTake>;
  /** Wave 2 mf (run 99): more finfish keys, classified under the quoted 14 CCR 1.46 definition at `reviewed_at`; they
   *  count only for a replay at or after that time. Wave 2 hb: `added` keys were classified under the same definition
   *  later, each batch at its own `reviewed_at`, so adding a key never moves the time the earlier keys count from. */
  finfish_defined?: {section: string; quote: string; source: string; reviewed_at: string; species: string[];
    added?: {reviewed_at: string; species: string[]}[]}}
/** Wave 2 acc (AGE-2378): one thing a place's owner posts, quoted from `source` (a key of the file's sources). An `hours`
 *  `open` or `close` is HH:MM Pacific, or (wave 2 sun) `sunrise` or `sunset` with an optional offset in minutes (`sunset+60`).
 *  `days` (wave 2 ph, hours only): the weekdays (`sun`..`sat`) the hours are posted for; absent: every day. */
export interface AccessRule {kind: 'no_fishing' | 'closed' | 'approach_closed' | 'seasonal_closed' | 'hours' | 'note'; source: string; quote: string; words: string;
  access?: string[]; from?: string; to?: string; open?: string; close?: string; days?: string[]}
/** A source's own `read_at` (a page re-read or moved after the file's read date) replaces the file's in the answer. */
export interface AccessFile {version: string; read_at: string; sources: Record<string, {title: string; url: string; read_at?: string}>; places: Record<string, {rules: AccessRule[]}>}
/** The rules table's answer for the trip date per species (score/legal.ts SpeciesLegal); null when it could not be read.
 *  Wave 2 rm: `mode` = the way of fishing whose rows were read (everyRowLegal); a trip reads only its own way's entry, and an
 *  entry without one (read for every way) serves any trip. */
export type SpotRules = {species: string; mode?: RuleMode; checked: string | null; closed?: string[]; double_check?: string[]}[] | null;
/** Wave 2 rm: the rules table's way of fishing for a trip. A kayak is boat-based (CDFW: any floating object). */
export const ruleModeOf = (mode: SpotRequest['mode']): RuleMode => mode === 'boat' || mode === 'kayak' ? 'boat' : mode;
/** A separate, reviewed local surf check for one shore place: its source, issue time and hourly upper bound (ft).
 *  `headlines`: the issue's hazard headlines as NWS wrote them (wave 2 b: the pier gate reads high surf from them).
 *  `thunder` (wave 2 th): each covered hour's "Thunderstorm Potential" line as NWS wrote it. Absent: not wired (hand-made
 *  checks); every served check carries it, and then an hour without a line cannot reach go. */
export interface LocalSurf {source: string; issued_at: string; hours: {t: string; max_ft: number}[]; headlines?: string[]; thunder?: Record<string, string>;
  /** Wave 2 wk: the issue's last covered hour (any period, read or not). Absent: its end is unknown (fails closed). */
  through?: string}
/** Wave 2 wk: true when every hour of the window comes after an issued check's last hour, so that check has not been
 *  issued for it yet: no forecast yet (coverage), not a missing check. A check without `through` is never past. */
export function beyondCheck(surf: LocalSurf, hours: readonly {t: string}[]): boolean {
  const end = typeof surf.through === 'string' ? Date.parse(surf.through) : NaN;
  return Number.isFinite(end) && hours.length > 0 && hours.every(h => Date.parse(h.t) > end);
}
/** Wave 2 th: the one thunderstorm reading that clears a window, NWS's "None expected". Any other words are a threat. */
export const NO_THUNDER = /^none expected$/i;
/** Wave 2 th: the surf zone forecast's thunderstorm lines over a window's hours (fails closed: an hour without a line is
 *  missing, any words but "None expected" a hazard). 'off': the check carries no thunderstorm lines (not wired). */
export function thunderGate(surf: LocalSurf | null, hours: readonly {t: string}[]): {status: 'off' | 'pass' | 'missing' | 'hazard'; why: string} {
  const lines = surf?.thunder;
  if (!lines || typeof lines !== 'object') return {status: 'off', why: ''};
  // A known threat outranks a gap: the window skips quoting NWS rather than asking for missing data.
  const storm = hours.find(h => typeof lines[h.t] === 'string' && !NO_THUNDER.test(lines[h.t]!.trim()));
  if (storm) return {status: 'hazard', why: `the NWS surf zone forecast gives "${lines[storm.t]!.trim()}" for ${storm.t.slice(11, 16)}: NWS says no place outside is safe when thunderstorms are in the area`};
  const gap = hours.find(h => typeof lines[h.t] !== 'string');
  if (gap) return {status: 'missing', why: `the NWS surf zone forecast in force gives no thunderstorm line for ${gap.t.slice(11, 16)}: lightning cannot be ruled out`};
  return {status: 'pass', why: 'NWS thunderstorm potential: none expected'};
}
/** A reviewed bar or harbor-entrance record for one launch: either reviewed not applicable (`applies: false`, standing),
 *  or a current assessment for one date: `clear` over local hours [start, end], or `restricted`. */
export interface EntranceCheck {source: string; reviewed_at: string; applies: boolean; date?: string; status?: 'clear' | 'restricted'; hours?: {start: string; end: string};
  /** Wave 2 (b) boat: where the angler reads the status this record lacks (an entrance that applies, with no status on file). */
  how_to_check?: string}
/** Wave 2 (b) boat (AGE-2378): a launch's published operating hours (local HH:MM), its source, the operator's own words, and
 *  the review time: a replay before it treats the hours as unknown. */
export interface LaunchHours {start: string; end: string; source: string; reviewed_at: string; note?: string}
/** Wave 2 b4 (AGE-2378): a reviewed record that a launch's owner publishes no hours: which pages were read, who to ask, and
 *  the review time. It keeps the hours unknown with that line; it never bounds or clears a trip. */
export interface LaunchHoursUnpublished {published: false; checked: string; how_to_check: string; reviewed_at: string}
/** Wave 2 e2 (AGE-2378): the NWS coastal hazard events (high surf, beach hazards, rip current, coastal flood) in force for
 *  one place's beach zone as of `checked_at` (fish-brain-beach-alerts.ts). `begin`/`end` null: already in effect / no end. */
export interface BeachAlertCheck {source: string; checked_at: string;
  alerts: {event: string; phenomenon: string; significance: string | null; begin: string | null; end: string | null; sent: string}[]}

interface Common {date: string; available: {start: string; end: string}; fish_min: number; target: string; species: string[]}
export interface ShoreRequest extends Common {mode: 'shore'; place: string; surf_limit_ft: number}
/** Wave 2 (b): fishing from a listed public pier, jetty or breakwater. `surf_limit_ft` applies to a jetty or breakwater only. */
export interface PierRequest extends Common {mode: 'pier'; place: string; max_gust_kt: number; surf_limit_ft: number}
export interface BoatRequest extends Common {
  mode: 'boat'; launch: string; overhead_min: number; speed_kt: number; range_nmi: number; fuel_gal: number; reserve_gal: number;
  burn_gph: number; idle_gph: number; max_gust_kt: number; max_wave_ft: number; destination?: string | null;
}
/** Wave 2 (b): a kayak from a launch. `range_nmi` is the round-trip paddle the angler will do; limits are sustained wind and seas. */
export interface KayakRequest extends Common {
  mode: 'kayak'; launch: string; overhead_min: number; paddle_kt: number; range_nmi: number; max_wind_kt: number; max_wave_ft: number;
  destination?: string | null;
}
export type SpotRequest = ShoreRequest | BoatRequest | KayakRequest | PierRequest;
/** NWS Western Region Small Craft Advisory: sustained wind 21-33 kt or seas above 10 ft (S1550). A kayak never goes in it. */
export const SCA = {wind_kt: 21, seas_ft: 10} as const;
/** FB06 (AGE-2296): the dated habitat index catalog/advisor/fish-brain-habitat.json, keyed by place id (shore stretch or
 *  sea cell). Each record names its layer, source, data age and footprint; outside a footprint it carries no value. */
export interface HabitatRecord {layer: string; source_id: string; data_age: string | null; footprint: string; window?: string | null; text: string}
/** A reviewed structure window: a square of half-side `half_m` around a public headland point, in the builder's metric grid. */
export interface HabitatWindow {id: string; name?: string; reviewed?: string; footprint?: {centre: [number, number]; half_m: number}}
export interface HabitatIndex {version: string; sources?: {windows?: HabitatWindow[]}; places: Record<string, {kind: string; records: HabitatRecord[]}>}
/** What the answer shows for its place: every layer as "Measured here" (covered) or "Not measured here", never a value. */
export interface PlaceHabitat {place: string; version: string; records: {layer: string; source_id: string; data_age: string | null; footprint: 'covered' | 'not-measured'; text: string}[]}
export interface SpotInputs {
  index: SpotIndex; day: FrozenDay; rules: SpotRules; local_surf?: Record<string, LocalSurf>; entrance?: Record<string, EntranceCheck>; as_of?: string;
  /** Wave 2 rw: the time the answer is served (the card's clock), when no replay time is given; the In-season changes
   *  page watch's age limit is checked as of it (fish-brain-rules-watch.ts). Absent: unit tests and harnesses. */
  served_at?: string;
  /** Wave 2 (b): reviewed launch hours by launch id (catalog/advisor/fish-brain-launches.json); absent: hours stay unknown.
   *  Wave 2 b4: or a not-published record, which keeps them unknown and names who to ask. */
  launch_hours?: Record<string, LaunchHours | LaunchHoursUnpublished>;
  /** Wave 2 e2: beach hazard checks by place id. Absent: the gate is not wired (unit tests, the timing harness); every
   *  served card passes it, and then a shore place or pier without a current check cannot reach go. */
  beach_alerts?: Record<string, BeachAlertCheck>;
  /** Wave 2 e3: the offshore bar estimate input by launch id (fish-brain-bar.ts barInputs). Absent: no bar estimate; the
   *  entrance gate alone decides (it never passes a regulated bar without a status on file). */
  bar?: Record<string, BarInput>;
  /** Wave 2 e5: reviewed open-harbor exposure records by launch id (fish-brain-harbor.ts). Absent: not wired; the entrance
   *  record alone decides the harbor. */
  harbor?: Record<string, HarborExposure>;
  /** Wave 2 e4: the Coast Guard's last bar report by launch id (fish-brain-bar-report.ts barReportInputs). Absent: none on
   *  file; the entrance gate decides as before. */
  bar_report?: Record<string, BarReportInput>;
  /** Wave 2 m2: reviewed take records for protected areas (catalog/advisor/fish-brain-mpa-take.json). Absent: any area a
   *  place lies in or touches blocks it as before. */
  mpa_take?: MpaTakeFile;
  /** Wave 2 acc: what each place's owner posts (catalog/advisor/fish-brain-access.json). Absent: no owner record is read. */
  access?: AccessFile;
  /** Absent: FB04 behaviour (no habitat lines, a go keeps evidence 'limited'). */
  habitat?: HabitatIndex;
  /** Place-windows one answer may check (default SEARCH_CAP); past it the answer is "search incomplete". */
  search_cap?: number;
  /** FB06 PR-C: the neutral exposure cache (absent: compute every exposure). Never holds a gate, a request or a result. */
  cache?: ExposureCache;
  /** Wave 2 sf: the reviewed RecFIN month table (catalog/advisor/fishing-months.json). Absent: every fit stays
   *  'insufficient evidence', as before. */
  months?: MonthTable;
}

export interface PartExposure {kind: string; ft: number; period_s: number | null; from_deg: number; incidence: number; fan: string; exposure: string}
export interface StretchExposure {
  id: string; normal_deg: number; spread_deg: [number, number]; at: string; parts: PartExposure[];
  wind: {kt: number; from_deg: number; onshore_kt: number; alongshore_kt: number; gust_kt: number | null} | null;
}
export interface SpotResult {
  label: typeof SPOT_LABEL; recipe: string; mode: SpotRequest['mode']; date: string; as_of: string; target: string;
  decision: SpotDecision; instruction: string; reasons: string[];
  window: {start: string; end: string; return_by?: string} | null;
  where: {area: string; sector?: string; launch?: string} | null;
  fit: FitBand | 'insufficient evidence'; evidence: 'limited' | 'insufficient';
  /** Wave 2 sf: what `fit` was read from (the RecFIN month rank for this fish, mode and district), when the month table
   *  is wired and the fish has a row key; with `band` null the fit stays 'insufficient evidence'. Never a gate. */
  fit_basis?: SeasonalFit;
  data_age_h: number | null;
  /** Wave 2 hr: when later than `as_of`, the time the wind and gust limits were evaluated as of: the day's HRRR retrieval
   *  (FrozenDay.wind_as_of). Every other gate stays as of `as_of`. Pier, boat and kayak answers only. */
  wind_as_of?: string;
  data: {forecast_issued: string; wind_run: string; waves_run: string; alerts_checked: string | null; closures_checked: string | null;
    rules_checked: string | null; spots: string; day: string; local_surf: string | null; habitat: string | null; beach_alerts: string | null;
    /** Wave 2 e3: the bar estimate's source for a launch that crosses a regulated bar, when wired; else null. */
    bar?: string | null;
    /** Wave 2 e4: the Coast Guard bar report on file for the launch (source, time and status), when one is; else absent. */
    bar_report?: string | null;
    /** Wave 2 e5: the launch's reviewed open-harbor exposure record, when wired for it. */
    harbor_exposure?: string;
    /** Wave 2 rw: what the day's In-season changes page watch says (fish-brain-rules-watch.ts); absent in a day frozen before it. */
    rules_watch?: string;
    /** Wave 2 gw: what the day's Groundfish Summary page watch says, on a groundfish answer only; absent otherwise. */
    groundfish_watch?: string;
    /** Wave 2 mw: what the day's protected-area page watches say, for a shore place or pier in or next to a watched area. */
    mpa_watch?: string;
    /** Wave 2 bk: what the day's booklet and General ocean fishing rules watches say; absent in a day frozen before them. */
    book_watch?: string};
  unknowns: Unknown[];
  /** Shore only: the requested place's measured stretches at the first hour of the free time (the place is the angler's). */
  exposure: StretchExposure[] | null;
  trip: {round_trip_nmi: number; transit_min: number; fuel_gal: number; spendable_gal: number; max_gust_kt: number; max_wave_ft: number} | null;
  /** Wave 2 (b) kayak go only: the paddle and the conditions it met (a kayak never has `trip`). */
  paddle?: {round_trip_nmi: number; paddle_min: number; max_wind_kt: number; max_gust_kt: number; max_wave_ft: number} | null;
  /** FB06: the answered place's habitat lines (a shore stretch, or the named sea cell on a go); null when none is answered. */
  habitat: PlaceHabitat | null;
  /** FB06: the bounded search over place-windows (`cap`: what this answer was allowed; a week passes its remaining
   *  budget); null when a gate answered before any search. */
  search: {checked: number; cap: number; complete: boolean;
    /** Wave 2 wk (shore and pier): the windows no issued forecast or local surf check reaches yet; absent when none. */
    uncovered?: number} | null;
  /** Wave 2 rn (shore and pier go only): the wind model's rain over the whole hours around the window, when the day was
   *  frozen with it; a fact for the angler, never a veto. */
  rain?: string;
}

const MATERIAL_FT = 1, DIRECT = 0.5, STEP_MIN = 30, ALERT_MAX_H = 36, LONG_PERIOD_S = 14;
const ZONE = {lon: -(120 + 51 / 60 + 23 / 3600), lat: 35 + 12 / 60 + 23 / 3600, m: 2000 * 0.9144};
const FAN: Record<string, string> = {o: 'open', x: 'blocked', m: 'mixed', u: 'unknown'};
export const NO_PLACE = 'no public place in the index matches this request';

const rad = (d: number) => d * Math.PI / 180;
const wrap = (d: number) => { const x = ((d % 360) + 360) % 360; return x > 180 ? x - 360 : x; };
const r1 = (x: number) => Math.round(x * 10) / 10;
const minutes = (hhmm: string): number | null => { const m = /^(\d{2}):(\d{2})$/.exec(hhmm); return m && +m[1]! < 24 && +m[2]! < 60 ? +m[1]! * 60 + +m[2]! : null; };
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const hourMin = (h: DayHour) => +h.t.slice(11, 13) * 60 + +h.t.slice(14, 16);
const uniqBy = (xs: Unknown[]) => xs.filter((x, i) => xs.findIndex(y => y.id === x.id) === i);
/** A check time that exists and is not after the replay time (a replay never uses evidence from its future). */
const checkedBy = (t: string | null | undefined, at: number) => { const x = t ? Date.parse(t) : NaN; return Number.isFinite(x) && x <= at; };
const otherDay = (day: FrozenDay, req: SpotRequest) => req.date !== day.date ? `the frozen forecast day covers only ${day.date}` : null;
const CLOSURES_UNCHECKED = 'the protected-area screen is missing or dated after the replay time';
/** Wave 2 wk: a window wholly after the issued check's last hour (beyondCheck): no forecast yet, never a ruled-out window. */
const SURF_NOT_YET = 'the local surf check in force does not reach your free time yet';
const SRF_NOT_YET = 'the NWS surf zone forecast in force does not reach your free time yet';

/** The day's hours a local interval [s, e) touches, or null when any of them is missing from the frozen day. */
function hoursIn(day: FrozenDay, point: string, s: number, e: number): DayHour[] | null {
  const hours = day.points[point]?.hours ?? [];
  const out: DayHour[] = [];
  for (let h = Math.floor(s / 60) * 60; h < e; h += 60) {
    const x = hours.find(y => hourMin(y) === h);
    if (!x) return null;
    out.push(x);
  }
  return out;
}
/** Wave 2 np: past this distance a place's forecast point gets the "conditions here may differ" line (the index's
 *  FAR_POINT_KM). */
export const FAR_POINT_KM = 15;
/**
 * Wave 2 np (AGE-2378): the forecast point a place is read at. That is its nearer point when the index gives one and the
 * frozen day carries hours for it, else its own point with the index's unknowns unchanged (a day frozen before np, or
 * without the Cambria and San Simeon feed). Read at the nearer point, the index's far-point line is dropped, and when
 * that point is itself over FAR_POINT_KM away it is named in its place.
 */
export function readPoint(day: FrozenDay, own: string, nearer: NearerPoint | undefined, unknowns: readonly Unknown[]): {point: string; unknowns: Unknown[]} {
  if (!nearer || !day.points?.[nearer.id]?.hours?.length) return {point: own, unknowns: [...unknowns]};
  const rest = unknowns.filter(u => u.id !== 'forecast_point');
  return {point: nearer.id, unknowns: nearer.km > FAR_POINT_KM
    ? [...rest, {id: 'forecast_point', why: `the nearest forecast point (${nearer.name}) is ${nearer.km} km away: conditions here may differ`}] : rest};
}
/** Epoch seconds of a local minute of the frozen day (its hours carry their own epochs). */
function epochAt(day: FrozenDay, point: string, m: number): number | null {
  const h = day.points[point]?.hours[0];
  return h ? h.epoch - hourMin(h) * 60 + m * 60 : null;
}

const okMm = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;
/** Wave 2 rn (AGE-2378): whether the day was frozen with a rain series at the point: its hours carry rain_mm, even where a
 *  total is missing (null). A day frozen without one carries no rain_mm at all. */
const rainKept = (day: FrozenDay, point: string) => (day.points[point]?.hours ?? []).some(h => Object.hasOwn(h, 'rain_mm'));
const RAIN_GAP: Unknown = {id: 'rain', why: 'the frozen forecast has no rain total for every hour around your window'};
const mmWords = (x: number) => (x >= 0.05 ? `${r1(x)} mm` : 'a trace');
/**
 * Wave 2 rn (AGE-2378): the wind model's rain over the whole hours around a local window [s, e) at a forecast point. Each
 * hour's rain_mm is the total over the hour before its time, so the hours read are those ending after s and starting
 * before e. Null when any of them is missing or has no finite, non-negative total. A model forecast, never a veto.
 */
export function rainOver(day: FrozenDay, point: string, s: number, e: number): string | null {
  const hours = day.points[point]?.hours ?? [];
  const from = Math.floor(s / 60) * 60, to = Math.ceil(e / 60) * 60;
  const got: {end: number; mm: number}[] = [];
  for (let end = from + 60; end <= to; end += 60) {
    const mm = hours.find(y => hourMin(y) === end)?.rain_mm;
    if (!okMm(mm)) return null;
    got.push({end, mm});
  }
  if (!got.length) return null;
  const at = `at the ${point} forecast point ${hhmm(from)}-${hhmm(to)}, the whole hours around your window`;
  const run = `${day.models?.wind?.run ? `GFS run ${day.models.wind.run.slice(0, 13).replace('T', ' ')}Z` : 'GFS'}; a model forecast, not a radar reading`;
  const total = got.reduce((a, b) => a + b.mm, 0);
  if (total === 0) return `no rain in the forecast ${at} (${run})`;
  const top = got.reduce((a, b) => (b.mm > a.mm ? b : a));
  return `${mmWords(total)} of rain in the forecast ${at}; the wettest hour ends ${hhmm(top.end)} (${mmWords(top.mm)}) (${run})`;
}

/** Wave 2 tl (AGE-2378): the WMO weather codes for a thunderstorm (95 slight or moderate; 96 and 99 with hail). */
export const THUNDER_WMO: ReadonlySet<number> = new Set([95, 96, 99]);
/**
 * Wave 2 tl (AGE-2378): the wind model's weather code over a trip's hours at its forecast point (the same hours its wind
 * and wave limits read). Fails closed: on a day frozen with a code series, an hour without a whole-number code is
 * missing and a thunderstorm code is a hazard (NWS: no place outside is safe when thunderstorms are in the area). 'off':
 * the day was frozen without codes, so the answer is as before. A model reading, not an NWS forecast.
 */
export function thunderCode(day: FrozenDay, point: string, hours: readonly DayHour[]): {status: 'off' | 'pass' | 'missing' | 'hazard'; why: string} {
  if (!(day.points[point]?.hours ?? []).some(h => Object.hasOwn(h, 'wx_code'))) return {status: 'off', why: ''};
  const run = day.models?.wind?.run ? `GFS run ${day.models.wind.run.slice(0, 13).replace('T', ' ')}Z` : 'GFS';
  // A known thunderstorm outranks a gap: the trip skips naming it rather than asking for missing data.
  const storm = hours.find(h => Number.isInteger(h.wx_code) && THUNDER_WMO.has(h.wx_code!));
  if (storm) return {status: 'hazard', why: `the ${run} weather code marks a thunderstorm at the ${point} forecast point at ${storm.t.slice(11, 16)} (WMO ${storm.wx_code}; a model reading, not an NWS forecast): NWS says no place outside is safe when thunderstorms are in the area`};
  const gap = hours.find(h => !Number.isInteger(h.wx_code));
  if (gap) return {status: 'missing', why: `the frozen forecast has no weather code for ${gap.t.slice(11, 16)} of your trip at the ${point} forecast point: a thunderstorm cannot be ruled out`};
  return {status: 'pass', why: `no thunderstorm in the ${run} weather code through your return`};
}

/** Wave 2 rw: the day's In-season changes page watch as this answer reads it (as of the replay time when one is given,
 *  else as of the time it is served when given, else as of the day's as-of or the watch's retrieval when later);
 *  undefined only in a day frozen before the watch. A watch that is not ok turns a go (open rules, every gate passed)
 *  into cannot-recommend; it never changes any other answer. */
export function rulesWatchFor(inp: SpotInputs): RulesWatch | undefined {
  return rulesWatchOf(inp.day.rules_watch, inp.day, {replay: inp.as_of, served: inp.served_at});
}
/** Wave 2 gw: the day's Groundfish Summary page watch as an answer for `species` reads it, as of the same time;
 *  undefined when no fish asked is a groundfish, or in a day frozen before the watch. */
export function groundfishWatchFor(inp: SpotInputs, species: readonly string[]): RulesWatch | undefined {
  return groundfishWatchOf(inp.day.groundfish_watch, inp.day, species, {replay: inp.as_of, served: inp.served_at});
}
/** Wave 2 mw: the day's protected-area page watches a shore place or pier (`place`) reads, as of the same time: one per
 *  watched page holding an area the day's closure screen found it in or next to; none for a boat or kayak trip (null),
 *  a place next to no watched area, or in a day frozen before the watches. */
export function mpaWatchFor(inp: SpotInputs, place: string | null): RulesWatch[] {
  const hits = place ? inp.day.closures.places[place] : undefined;
  return Array.isArray(hits) && hits.length ? mpaWatchesOf(inp.day.mpa_watch, inp.day, hits.map(h => h.name), {replay: inp.as_of, served: inp.served_at}) : [];
}
/** Wave 2 bk: the day's booklet and General ocean fishing rules watches every answer reads, as of the same time; none
 *  in a day frozen before them. */
export function bookWatchFor(inp: SpotInputs): RulesWatch[] {
  return bookWatchesOf(inp.day.book_watch, inp.day, {replay: inp.as_of, served: inp.served_at});
}
/** Why a would-be go cannot go on the rules pages: the first watch read (In-season changes, then Groundfish Summary for
 *  a groundfish, then the protected-area pages for the place, then the booklet and General ocean fishing rules) that is
 *  not ok, or null. */
function watchBlock(inp: SpotInputs, species: readonly string[], place: string | null = null): string | null {
  return [rulesWatchFor(inp), groundfishWatchFor(inp, species), ...mpaWatchFor(inp, place), ...bookWatchFor(inp)].find(w => w && !w.ok)?.line ?? null;
}

/**
 * Wave 2 hr (AGE-2378): the time the wind and gust limits are evaluated as of. A given replay time (`inp.as_of`) bounds
 * them as it bounds every gate. Otherwise the day's `as_of`, or its `wind_as_of` (the HRRR retrieval, when later): a
 * separately shown, later evaluation time for the wind limits alone (SpotResult.wind_as_of); every other gate keeps as_of.
 */
export function windAsOfOf(inp: SpotInputs): string {
  const asOf = inp.as_of ?? inp.day.as_of ?? inp.day.issued_at, w = inp.day.wind_as_of;
  return !inp.as_of && w && Date.parse(w) > Date.parse(asOf) ? w : asOf;
}

/**
 * Wave 2 hr (AGE-2378): a trip's hours as its wind and gust limits read them: each hour's wind and gust raised to the HRRR
 * 3 km run's where that is higher (a missing GFS value stays missing, so the gate still fails closed on it), the words the
 * limit line adds, and `model(k)`, which names the HRRR run when the raised window's highest value is above GFS's. Off
 * (hours as given, no words) on a day frozen without HRRR. GFS alone, said so, at a point the run was not read for, or
 * when the read has no retrieval time or was retrieved after `windAt` (ms, windAsOfOf): fail closed, so a replay never
 * reads a model read it could not have had. A read retrieved after the gates' as-of `asOf` (ms) names its retrieval.
 */
export function windCheck(day: FrozenDay, point: string, hours: readonly DayHour[], asOf: number, windAt: number = asOf): {hours: DayHour[]; words: string; model: (k: 'wind_kt' | 'gust_kt') => string} {
  const x = day.hrrr, none = () => '';
  if (!x) return {hours: [...hours], words: '', model: none};
  const ret = checkedBy(x.retrieved_at, Infinity) ? `${x.retrieved_at!.slice(0, 19).replace('T', ' ')}Z` : null;
  const plain = `the 3 km HRRR (run ${x.run.slice(0, 13).replace('T', ' ')}Z)`;
  if (!x.points?.[point]) return {hours: [...hours], words: ` (GFS alone: ${plain} was not read at this forecast point)`, model: none};
  if (!ret) return {hours: [...hours], words: ` (GFS alone: ${plain} has no retrieval time)`, model: none};
  if (!checkedBy(x.run, windAt)) return {hours: [...hours], words: ` (GFS alone: ${plain} started after the replay time)`, model: none};
  if (!checkedBy(x.retrieved_at, windAt)) return {hours: [...hours], words: ` (GFS alone: ${plain} was retrieved ${ret}, after the replay time)`, model: none};
  const run = checkedBy(x.retrieved_at, asOf) ? plain : `${plain.slice(0, -1)}, retrieved ${ret}, after the as-of)`;
  const up = (a: number | null, b: number) => (a === null ? null : Math.max(a, b));
  const out = hours.map(h => (h.hrrr ? {...h, wind_kt: up(h.wind_kt, h.hrrr.wind_kt), gust_kt: up(h.gust_kt, h.hrrr.gust_kt)} : h));
  const last = Date.parse(x.last_step) / 1000, hhmmOf = (h: DayHour) => h.t.slice(11, 16);
  const gaps = hours.filter(h => !h.hrrr && h.epoch <= last), past = hours.filter(h => !h.hrrr && h.epoch > last);
  const both = `the higher of GFS and ${run}`;
  const words = !gaps.length && !past.length ? ` (${both} each hour)`
    : gaps.length + past.length === hours.length ? ` (GFS alone: ${run} has no value for your hours${past.length ? ', past its last step' : ''})`
      : ` (${both}; GFS alone at ${[...gaps, ...past].map(hhmmOf).join(', ')}, where the HRRR has no value${past.length ? ' or has ended' : ''})`;
  const top = (hs: readonly DayHour[], k: 'wind_kt' | 'gust_kt') => Math.max(...hs.map(h => h[k] ?? -Infinity));
  return {hours: out, words, model: k => (top(out, k) > top(hours, k) ? ` in ${run}` : '')};
}

/**
 * Wave 2 ec (AGE-2378): a trip's hours with the ECMWF second opinion the app's comfort rating already reads (web/score.ts
 * rateComfort: the rougher of the two models' wind, seas and consistent gust). On hours as windCheck gives them: each
 * hour's wind and gust raised to the ECMWF IFS's where higher, only when its gust is at least its own wind (otherwise the
 * hour keeps what it had), and its wave height raised to the ECMWF WAM's. A missing NOAA value stays missing, so a gate
 * still fails closed on it. Off (hours as given, no words) on a day frozen without ECMWF. A model not read at this point,
 * or with no availability time or one after `asOf` (ms, the gates' as-of), is not read, said so. Nor is a point whose
 * values have no retrieval time or were retrieved after `asOf` (a --near feed generated after the as-of: a run available
 * upstream earlier does not show these values were in hand), fail closed for every replay and week date. `wind` and
 * `wave` are the words each limit line adds (joinWords); `model(k)` names the ECMWF run when
 * the raised window's highest value is above the hours given.
 */
export function ecmwfCheck(day: FrozenDay, point: string, hours: readonly DayHour[], asOf: number): {hours: DayHour[]; wind: string; wave: string;
  model: (k: 'wind_kt' | 'gust_kt' | 'wave_ft') => string} {
  const x = day.ecmwf;
  if (!x) return {hours: [...hours], wind: '', wave: '', model: () => ''};
  const hhmmOf = (h: DayHour) => h.t.slice(11, 16);
  const use = (role: 'wind' | 'waves', name: string, has: (e: NonNullable<DayHour['ecmwf']>) => boolean) => {
    const r = x[role];
    if (!r) return {words: `no ECMWF second opinion: the feed has no ECMWF ${name}`, label: null, has: () => false};
    const label = `the ECMWF ${name} (run ${r.run.slice(0, 13).replace('T', ' ')}Z)`;
    if (!x.points?.[point]?.[role]) return {words: `no ECMWF second opinion: ${label} was not read at this forecast point`, label: null, has: () => false};
    if (!checkedBy(r.available_at, asOf)) return {words: `no ECMWF second opinion: ${label} ${r.available_at ? 'came out after the replay time' : 'has no time it came out'}`, label: null, has: () => false};
    const got = x.points[point]!.retrieved_at;
    if (!checkedBy(got, asOf)) return {words: `no ECMWF second opinion: ${label} ${checkedBy(got, Infinity)
      ? `was retrieved for this forecast point ${got!.slice(0, 19).replace('T', ' ')}Z, after the replay time` : 'has no retrieval time at this forecast point'}`, label: null, has: () => false};
    const ok = (h: DayHour) => !!h.ecmwf && has(h.ecmwf), gaps = hours.filter(h => !ok(h));
    const words = !gaps.length ? `ECMWF second opinion: ${label} where higher`
      : gaps.length === hours.length ? `no ECMWF second opinion: ${label} has no usable value for your hours`
        : `ECMWF second opinion: ${label} where higher, none at ${gaps.map(hhmmOf).join(', ')}`;
    return {words, label: gaps.length === hours.length ? null : label, has: ok};
  };
  const w = use('wind', 'IFS', e => e.wind_kt !== null && e.gust_kt !== null && e.gust_kt >= e.wind_kt);
  const v = use('waves', 'WAM', e => e.wave_ft !== null);
  const up = (a: number | null, b: number | null) => (a === null || b === null ? a : Math.max(a, b));
  const out = hours.map(h => {
    const e = h.ecmwf;
    if (!e || (!w.has(h) && !v.has(h))) return h;
    return {...h, ...(w.has(h) ? {wind_kt: up(h.wind_kt, e.wind_kt), gust_kt: up(h.gust_kt, e.gust_kt)} : {}), ...(v.has(h) ? {wave_ft: up(h.wave_ft, e.wave_ft)} : {})};
  });
  const top = (hs: readonly DayHour[], k: 'wind_kt' | 'gust_kt' | 'wave_ft') => Math.max(...hs.map(h => h[k] ?? -Infinity));
  return {hours: out, wind: w.words, wave: v.words, model: k => {
    const label = k === 'wave_ft' ? v.label : w.label;
    return label && top(out, k) > top(hours, k) ? ` in ${label}` : '';
  }};
}

/** Wave 2 ec: one limit line's model words: `extra` joined into the windCheck parenthesis `words` (or its own). */
export const joinWords = (words: string, extra: string) => (!extra ? words : words ? `${words.slice(0, -1)}; ${extra})` : ` (${extra})`);

/** Status of the zone's alert check and any alert active over [s, e). */
function alertGate(day: FrozenDay, role: string, asOf: number, from: number | null, to: number | null): {unchecked?: string; active?: string} {
  const zone = Object.entries(day.alerts).find(([, z]) => z.role === role);
  const checked = zone?.[1].checked_at ? Date.parse(zone[1].checked_at) : NaN;
  if (!zone || zone[1].status !== 'ok' || !checkedBy(zone[1].checked_at, asOf) || asOf - checked > ALERT_MAX_H * 3600_000)
    return {unchecked: 'the NWS marine alert check for this coast is missing, old or dated after the replay time'};
  if (from === null || to === null) return {};
  const hit = [...zone[1].alerts].sort(bySeriousness).find(a => {
    const on = a.onset ? Date.parse(a.onset) / 1000 : -Infinity, end = a.ends ? Date.parse(a.ends) / 1000 : Infinity;
    return on < to && end > from;
  });
  return hit ? {active: `an NWS ${hit.event} covers this coast during your free time`} : {};
}

const PACIFIC_TIME = new Intl.DateTimeFormat('en-US', {timeZone: PACIFIC, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});
/**
 * Wave 2 e2 (AGE-2378): the place's beach hazard check and any event of the given kinds in force over [from, to) (epoch s).
 * Not wired (no `beach_alerts` input): no answer. Wired: a missing, old or later-dated check is an unchecked reason.
 */
function beachGate(inp: SpotInputs, place: string, at: number, from: number | null, to: number | null, kinds: (a: BeachAlertCheck['alerts'][number]) => boolean):
  {unchecked?: string; active?: string; check: BeachAlertCheck | null} {
  if (!inp.beach_alerts) return {check: null};
  const c = inp.beach_alerts[place] ?? null;
  const badTime = (t: string | null) => t !== null && !Number.isFinite(Date.parse(t));
  if (!c || typeof c.source !== 'string' || !Array.isArray(c.alerts) || c.alerts.some(a => badTime(a.begin) || badTime(a.end))
    || !checkedBy(c.checked_at, at) || at - Date.parse(c.checked_at) > ALERT_MAX_H * 3600_000)
    return {unchecked: 'the NWS beach hazard check (high surf, beach hazards, rip current, coastal flood) for this place is missing, malformed, old or dated after the replay time', check: null};
  if (from === null || to === null) return {check: c};
  const [hit, ...rest] = [...c.alerts].sort(bySeriousness).filter(a => kinds(a) && (a.begin ? Date.parse(a.begin) / 1000 : -Infinity) < to && (a.end ? Date.parse(a.end) / 1000 : Infinity) > from);
  if (!hit) return {check: c};
  // The leading alert's end is not the end of the hazard while another one over the free time runs on: that one is named too.
  const endOf = (a: {end: string | null}) => a.end ? Date.parse(a.end) : Infinity;
  const longest = rest.reduce((x, a) => endOf(a) > endOf(x) ? a : x, hit);
  const until = (a: {end: string | null}) => a.end ? `in force until ${PACIFIC_TIME.format(new Date(a.end))} Pacific` : 'no end time given';
  const words = longest !== hit ? ` (${until(hit)}; an NWS ${longest.event} also covers it, ${until(longest)})` : hit.end ? ` (${until(hit)})` : '';
  return {active: `an NWS ${hit.event} for this beach zone covers your free time${words}`, check: c};
}

/** Rules gate for the trip date: do-not-target when every target species is closed, a missing check when none is open. */
function rulesGate(rules: SpotRules, species: readonly string[], date: string, mode: SpotRequest['mode']): {closed?: string; missing?: string; open: string[]; checked: string | null} {
  if (!rules) return {missing: 'the rules table could not be read', open: [], checked: null};
  const way = ruleModeOf(mode);
  // Wave 2 rm: the trip's own way's entry first, then an entry read for every way, whatever order they come in.
  const rows = species.map(s => rules.find(r => r.species === s && r.mode === way) ?? rules.find(r => r.species === s && r.mode === undefined) ?? null);
  const status = rows.map(r => !r || !r.checked ? 'double-check' : r.closed?.includes(date) ? 'closed' : r.double_check?.includes(date) ? 'double-check' : 'open');
  const open = species.filter((_, i) => status[i] === 'open');
  const checked = rows.map(r => r?.checked).filter((x): x is string => !!x).sort()[0] ?? null;
  if (status.length && status.every(x => x === 'closed')) return {closed: `${species.join(' and ')} closed on ${date} in the rules table`, open, checked};
  if (!open.length) return {missing: `no ${species.join(' or ')} rule confirmed open on ${date} in the rules table: check the current CDFW rules`, open, checked};
  return {open, checked};
}

const MONTH_DAY = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/** Days in each month; 02-29 is a real date in leap years, so a season may name it (MM-DD compares as text). */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const monthDay = (s: string | undefined) => !!s && MONTH_DAY.test(s) && Number(s.slice(3)) <= (MONTH_DAYS[Number(s.slice(0, 2)) - 1] ?? 0);
const ACCESS_KINDS = ['no_fishing', 'closed', 'approach_closed', 'seasonal_closed', 'hours', 'note'];
/** Wave 2 ph: an hours record's weekdays, in Date.getUTCDay order, and their names in an answer. */
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** Wave 2 sun (AGE-2378): sunrise and sunset as local minutes of the trip date at one place. */
export interface SunTimes {rise: number; set: number}
const SUN_BOUND = /^(sunrise|sunset)([+-]\d{1,3})?$/;
/** An `hours` bound as local minutes: HH:MM, or sunrise/sunset plus its offset on the trip date (null: unreadable, or no
 *  sun times for the place). */
function hoursBound(s: string | undefined, sun: () => SunTimes | null): number | null {
  const m = typeof s === 'string' ? SUN_BOUND.exec(s) : null;
  if (!m) return minutes(s ?? '');
  const t = sun();
  const v = t ? (m[1] === 'sunrise' ? t.rise : t.set) + Number(m[2] ?? 0) : null;
  return v !== null && v >= 0 && v < 1440 ? v : null;
}
/**
 * Wave 2 acc (AGE-2378): the owner records of one place for the trip date. `stop`: a reason that stops the answer (a
 * fishing ban on the listed approach, a closure, every listed approach closed, a seasonal closure in force, or a record
 * that cannot be read); `open`: the posted hours as local minutes [open, close) (the latest open and earliest close of the
 * records in force on the trip date's weekday);
 * `lines`: what the answer names. `listed`: the place's listed public approaches (ids); a pier has none. `sun` (wave 2
 * sun): the place's sunrise and sunset on the trip date, read only for hours posted against them ("6am-sunset").
 */
export function accessGate(file: AccessFile | undefined, place: string, date: string, listed: string[], sun: () => SunTimes | null = () => null): {stop?: string; open: [number, number] | null; lines: Unknown[]} {
  const rec = file?.places && Object.hasOwn(file.places, place) ? file.places[place] : undefined;
  if (!file || rec === undefined) return {open: null, lines: []};
  const src = (r: AccessRule) => file.sources && Object.hasOwn(file.sources, r.source) ? file.sources[r.source] : undefined;
  const okRule = (r: AccessRule) => !!r && ACCESS_KINDS.includes(r.kind) && typeof r.words === 'string' && r.words.trim() !== '' && typeof r.quote === 'string' && r.quote.trim() !== ''
    && typeof src(r)?.title === 'string' && typeof src(r)?.url === 'string' && src(r)!.url.startsWith('https://')
    && (src(r)!.read_at === undefined || (typeof src(r)!.read_at === 'string' && Number.isFinite(Date.parse(src(r)!.read_at!))))
    && (r.kind !== 'hours' || (hoursBound(r.open, sun) !== null && hoursBound(r.close, sun) !== null && hoursBound(r.close, sun)! > hoursBound(r.open, sun)!))
    && (r.kind !== 'seasonal_closed' || (monthDay(r.from) && monthDay(r.to)))
    && (r.kind !== 'approach_closed' || (Array.isArray(r.access) && r.access.length > 0 && r.access.every(a => typeof a === 'string')))
    && (r.days === undefined || (r.kind === 'hours' && Array.isArray(r.days) && r.days.length > 0 && r.days.every(d => WEEKDAYS.includes(d)) && new Set(r.days).size === r.days.length));
  const day = /^\d{4}-(\d{2}-\d{2})$/.exec(date)?.[1];
  const wd = day ? new Date(`${date}T12:00:00Z`).getUTCDay() : NaN;
  if (!Array.isArray(rec?.rules) || !rec.rules.length || !rec.rules.every(okRule) || typeof file.read_at !== 'string' || !Number.isFinite(Date.parse(file.read_at)) || !day || !Number.isInteger(wd))
    return {stop: 'the owner record for this place cannot be read', open: null, lines: []};
  // Wave 2 ph: hours posted for some weekdays only hold on those days.
  const onDay = (r: AccessRule) => !r.days || r.days.includes(WEEKDAYS[wd] ?? '');
  const said = (r: AccessRule) => `${r.words} (${src(r)!.title}, read ${(src(r)!.read_at ?? file.read_at).slice(0, 10)})`;
  const inForce = (r: AccessRule) => r.from! <= r.to! ? day >= r.from! && day <= r.to! : day >= r.from! || day <= r.to!;
  const stop = rec.rules.find(r => r.kind === 'no_fishing' || r.kind === 'closed' || (r.kind === 'seasonal_closed' && inForce(r)));
  if (stop) return {stop: said(stop), open: null, lines: []};
  // Approaches closed by separate records add up: the place stops when their union covers every listed approach.
  const shut = rec.rules.filter(r => r.kind === 'approach_closed' && listed.some(id => r.access!.includes(id)));
  if (listed.length > 0 && listed.every(id => shut.some(r => r.access!.includes(id))))
    return {stop: `every listed public approach here is closed: ${shut.map(said).join('; ')}`, open: null, lines: []};
  const hours = rec.rules.filter(r => r.kind === 'hours' && onDay(r));
  const open: [number, number] | null = hours.length ? [Math.max(...hours.map(r => hoursBound(r.open, sun)!)), Math.min(...hours.map(r => hoursBound(r.close, sun)!))] : null;
  // Wave 2 sun: hours posted against sunrise or sunset also say what they come to on the trip date.
  const onDate = (r: AccessRule) => [r.open, r.close].some(b => SUN_BOUND.test(b ?? '')) ? `; on ${date} that is ${hhmm(hoursBound(r.open, sun)!)}-${hhmm(hoursBound(r.close, sun)!)}` : '';
  const lines = rec.rules.map(r => r.kind === 'hours' && !onDay(r) ? `posted hours: ${said(r)}; not in force on ${date}, a ${WEEKDAY_NAMES[wd]}`
    : r.kind === 'hours' ? `posted hours: ${said(r)}${onDate(r)}; this answer stays inside them`
    : r.kind === 'seasonal_closed' ? `${said(r)}; not in force on ${date}` : r.kind === 'approach_closed' ? `${said(r)}; use another listed approach` : said(r));
  return {open, lines: [{id: 'owner_posted', why: `${lines.join('; ')}; recheck with the owner before going`}]};
}
/** Wave 2 acc: why a trip gets no answer inside the posted hours. */
const outsideHours = (req: SpotRequest, open: [number, number]) =>
  `your free time ${req.available.start}-${req.available.end} leaves less than your ${req.fish_min} min of fishing inside the posted hours here, ${hhmm(open[0])}-${hhmm(open[1])}`;

/** One wave train against one stretch: direct incidence over the spread of normals and the shelter fan toward it. The
 *  incidence is rounded to the two decimals the answer shows before it is compared with DIRECT, so an open fan and a mixed
 *  or unknown one (headOn) call the same train direct (the #4278 review). */
function partExposure(s: ShoreStretch, p: WavePart): PartExposure {
  const normals = [s.normal_deg!, ...(s.normal_spread_deg ?? [])];
  const incidence = Math.max(...normals.map(a => Math.max(0, Math.cos(rad(wrap(p.from - a)))))), shown = Math.round(incidence * 100) / 100;
  const f = FAN[s.fan?.[Math.round(((p.from % 360) + 360) % 360 / 10) % 36] ?? 'u'] ?? 'unknown';
  const exposure = f === 'unknown' || f === 'mixed' ? f : f === 'blocked' || incidence === 0 ? 'less direct' : shown >= DIRECT ? 'direct' : 'oblique';
  return {kind: p.kind, ft: p.ft, period_s: p.s, from_deg: p.from, incidence: shown, fan: f, exposure};
}
function stretchExposure(s: ShoreStretch, h: DayHour): StretchExposure {
  const parts = h.parts.map(p => partExposure(s, p));
  const wind = h.wind_kt === null || h.wind_from === null ? null : {kt: h.wind_kt, from_deg: h.wind_from, gust_kt: h.gust_kt,
    onshore_kt: r1(h.wind_kt * Math.cos(rad(wrap(h.wind_from - s.normal_deg!)))), alongshore_kt: r1(Math.abs(h.wind_kt * Math.sin(rad(wrap(h.wind_from - s.normal_deg!)))))};
  return {id: s.id, normal_deg: s.normal_deg!, spread_deg: s.normal_spread_deg!, at: h.t, parts, wind};
}
/** The material train most directly on this stretch, for reasons. */
const worst = (e: StretchExposure) => e.parts.filter(p => p.ft >= MATERIAL_FT).sort((a, b) => b.incidence * b.ft - a.incidence * a.ft)[0] ?? null;
const partWords = (p: PartExposure) => `${r1(p.ft)} ft${p.period_s ? ` at ${Math.round(p.period_s)} s` : ''} ${p.kind} from ${Math.round(p.from_deg)}°`;
/** Wave 2 (sh): a mixed or unknown shelter fan earns no lee advantage (DESIGN-BRAIN), so a head-on train there is vetoed
 *  as an open one is. These words say which shelter reading it had. */
const SHELTER_WORDS: Record<string, string> = {mixed: 'open from part of this stretch and intercepted from the rest', unknown: 'shelter that way not measured'};
const headOn = (p: PartExposure) => p.exposure === 'direct' || (p.exposure in SHELTER_WORDS && p.incidence >= DIRECT);

type Status = 'pass' | 'missing' | 'hazard' | 'coverage';
const RANK: Record<Status, number> = {pass: 0, missing: 1, hazard: 2, coverage: 3};
const DECISION: Record<Status, SpotDecision> = {pass: 'go', missing: 'cannot-recommend', hazard: 'skip', coverage: 'no-call'};

function base(req: SpotRequest, inp: SpotInputs) {
  const asOf = inp.as_of ?? inp.day.as_of ?? inp.day.issued_at, at = Date.parse(asOf);
  const runs = [inp.day.models.wind.run, inp.day.models.waves.run].map(x => Date.parse(x));
  // Wave 2 hr: the wind limits' own evaluation time (pier, boat, kayak), shown beside as_of when it is later.
  const windAt = windAsOfOf(inp), wind = req.mode !== 'shore' && windAt !== asOf ? {wind_as_of: windAt} : {};
  // Wave 2 sf: the month's seasonal band for this fish, mode and district, when the month table is wired; it never gates.
  const basis = inp.months ? seasonalFit(req, inp.months) : null;
  return {asOf, at, windAt: Date.parse(windAt), common: {label: SPOT_LABEL, recipe: SPOT_RECIPE, mode: req.mode, date: req.date, as_of: asOf, ...wind, target: req.target,
    fit: basis?.band ?? 'insufficient evidence' as const, ...(basis ? {fit_basis: basis} : {}),
    data_age_h: runs.every(Number.isFinite) ? r1((at - Math.min(...runs)) / 3600_000) : null}};
}
function dataOf(inp: SpotInputs, species: readonly string[], place: string | null, role: string, rulesChecked: string | null, surf: LocalSurf | null, beach: BeachAlertCheck | null = null, bar: BarInput | null = null,
  report: BarReportInput | null = null) {
  const zone = Object.values(inp.day.alerts).find(z => z.role === role), watch = rulesWatchFor(inp), gw = groundfishWatchFor(inp, species), mw = mpaWatchFor(inp, place),
    bk = bookWatchFor(inp);
  return {forecast_issued: inp.day.issued_at, wind_run: inp.day.models.wind.run, waves_run: inp.day.models.waves.run,
    alerts_checked: zone?.checked_at ?? null, closures_checked: inp.day.closures.checked_at, rules_checked: rulesChecked,
    ...(watch ? {rules_watch: watch.line} : {}), ...(gw ? {groundfish_watch: gw.line} : {}),
    ...(mw.length ? {mpa_watch: mw.map(w => w.line).join('; ')} : {}), ...(bk.length ? {book_watch: bk.map(w => w.line).join('; ')} : {}),
    spots: inp.index.version, day: inp.day.version, local_surf: surf ? `${surf.source} issued ${surf.issued_at}` : null, habitat: inp.habitat?.version ?? null,
    beach_alerts: beach ? `${beach.source} as of ${beach.checked_at}: ${beach.alerts.length ? beach.alerts.map(a => a.event).join(', ') : 'none in force'}` : null,
    ...(bar ? {bar: `${bar.entrance.name}: ${bar.source}`} : {}),
    ...(report ? {bar_report: `${report.source}: ${report.report.bar} ${report.report.observed_local} Pacific, ${report.report.status}${report.report.restrictions ? ` (${report.report.restrictions})` : ''}`} : {})};
}
const RECHECK: Unknown = {id: 'departure_recheck', why: 'a frozen forecast day: alerts, closures and conditions need a fresh official check before leaving'};

/** DESIGN-BRAIN sizing: 64 places x 7 days x 8 starts. One answer never checks more place-windows than this. */
export const SEARCH_CAP = 3584;
export const SEARCH_INCOMPLETE = (n: number) => `search incomplete: checked ${n} place-windows, the most one answer checks, before finishing; narrow your area or time`;
const NOT_MEASURED = 'Not measured here';
/** The unknown a habitat layer answers in the place index. */
const UNKNOWN_OF: Record<string, string> = {foreshore_slope: 'slope', structure: 'structure'};
/** Slack against the builder's projected grid (grid convergence and scale): a place must clear the window edge by this much. */
const WINDOW_MARGIN_M = 100;
/** True when the circle (lon/lat centre, radius) lies wholly inside the footprint of the reviewed window `id`, with the
 *  margin. A missing id, unknown window, missing or malformed footprint, or no place geometry contains nothing. */
export function insideWindow(h: HabitatIndex | undefined, id: string | null | undefined, at: {centre: [number, number]; radius_m: number} | null): boolean {
  const w = id ? (h?.sources?.windows ?? []).find(x => x?.id === id) : undefined, f = w?.footprint;
  if (!at || !f || !Array.isArray(f.centre) || !Array.isArray(at.centre) || ![...f.centre, f.half_m, ...at.centre, at.radius_m].every(Number.isFinite) || !(f.half_m > 0) || !(at.radius_m >= 0)) return false;
  const [lon, lat] = f.centre;
  const dx = Math.abs(at.centre[0] - lon) * 111_320 * Math.cos(rad(lat)), dy = Math.abs(at.centre[1] - lat) * 110_540;
  return Math.max(dx, dy) + at.radius_m + WINDOW_MARGIN_M <= f.half_m;
}
/** One place's habitat lines, failing closed: a record counts as measured only when it is marked covered, names a source
 *  and says "Measured here"; "structure" also needs a sea cell lying wholly inside the footprint of the reviewed window
 *  the record names (checked here from the cell's centre and radius, not taken from the record). Everything else reads
 *  "Not measured here" and carries no value or class. */
export function placeHabitat(h: HabitatIndex | undefined, id: string, cell: {centre: [number, number]; radius_m: number} | null = null): PlaceHabitat | null {
  const p = h?.places?.[id];
  if (!h || !p || !Array.isArray(p.records)) return null;
  return {place: id, version: h.version, records: p.records.map(r => {
    const text = typeof r.text === 'string' ? r.text : '';
    const covered = r.footprint === 'covered' && typeof r.source_id === 'string' && r.source_id !== '' && text.startsWith('Measured here:')
      && (r.layer !== 'structure' || insideWindow(h, r.window, cell));
    return {layer: r.layer, source_id: r.source_id, data_age: r.data_age ?? null, footprint: covered ? 'covered' as const : 'not-measured' as const,
      text: covered ? text : text.startsWith(NOT_MEASURED) ? text : `${NOT_MEASURED}: ${r.layer.replace(/_/g, ' ')}`};
  })};
}
const measured = (ph: PlaceHabitat | null) => !!ph?.records.some(r => r.footprint === 'covered');
/** The place's unknowns with its habitat applied: a measured layer drops its unknown, an unmeasured one says so. */
const withHabitat = (unknowns: Unknown[], ph: PlaceHabitat | null): Unknown[] => !ph ? unknowns : unknowns.flatMap(u => {
  const r = ph.records.find(x => UNKNOWN_OF[x.layer] === u.id);
  return !r ? [u] : r.footprint === 'covered' ? [] : [{id: u.id, why: r.text}];
});
/** A go's evidence: with a habitat index, 'limited' only when the place has a measured layer; without one, FB04's 'limited'. */
const goEvidence = (inp: SpotInputs, ph: PlaceHabitat | null): SpotResult['evidence'] => !inp.habitat || measured(ph) ? 'limited' : 'insufficient';
const capOf = (inp: SpotInputs) => typeof inp.search_cap === 'number' && inp.search_cap >= 0 ? Math.floor(inp.search_cap) : SEARCH_CAP;

/** The shore answer for one requested place (a public beach in the index). */
export function evaluateShore(req: ShoreRequest, inp: SpotInputs): SpotResult {
  const {at, common} = base(req, inp);
  const all = inp.index.shore.filter(s => s.habitat_id === req.place);
  const stretches = all.filter(s => s.normal_deg !== null && s.normal_spread_deg && !s.unknowns.some(u => u.id === 'aspect'));
  const surf = inp.local_surf?.[req.place] ?? null;
  const surfValid = !!surf && typeof surf.source === 'string' && surf.source.trim() !== '' && checkedBy(surf.issued_at, at) && Array.isArray(surf.hours);
  const rules = rulesGate(inp.rules, req.species, req.date, req.mode);
  const s0 = minutes(req.available.start), e0 = minutes(req.available.end);
  // Wave 2 np: read at the place's nearer forecast point when the day carries it.
  const {point, unknowns: indexed} = readPoint(inp.day, all[0]?.area_id ?? '', all[0]?.nearer_point, stretches.flatMap(s => s.unknowns));
  const from = s0 === null ? null : epochAt(inp.day, point, s0), to = e0 === null ? null : epochAt(inp.day, point, e0);
  const alerts = alertGate(inp.day, 'coastal', at, from, to);
  // Wave 2 e2: every kept coastal hazard (high surf, beach hazards, rip current, coastal flood) closes the waterline.
  const beach = beachGate(inp, req.place, at, from, to, () => true);
  // Wave 2 acc: the owner's posted record for the place (its listed approaches are its stretches' access points).
  const acc = accessGate(inp.access, req.place, req.date, [...new Set(all.flatMap(s => s.access.map(a => a.id)))], sunOn(inp.day, point, all.find(s => s.ends)?.ends?.[0]));
  const unknowns = uniqBy([...indexed.filter(u => !(surfValid && u.id === 'local_surf')),
    ...(all.length > stretches.length ? [{id: 'aspect', why: `${all.length - stretches.length} of ${all.length} stretches here have no single measured facing and are left out`}] : []), ...acc.lines, RECHECK]);
  const area = all[0]?.area ?? req.place;
  const cache = inp.cache, rev = cache ? revisionOf(inp, cache.clock(), SPOT_RECIPE) : null;
  const expo = (st: ShoreStretch, h: DayHour) => cache && rev ? cache.exposure(rev, `${st.id}@${point}`, h.t, () => stretchExposure(st, h)) : stretchExposure(st, h);
  const first = s0 === null ? null : hoursIn(inp.day, point, s0, s0 + 1)?.[0] ?? null;
  const exposure = first ? stretches.map(s => expo(s, first)) : null;
  const out = (decision: SpotDecision, reasons: string[], extra: Partial<SpotResult> = {}): SpotResult => ({...common, decision,
    instruction: decision === 'go' ? '' : `${decision === 'skip' ? 'Skip' : decision === 'do-not-target' ? 'Do not target' : decision === 'no-call' ? 'No call for' : 'Cannot recommend'} ${req.target} from ${area} on ${req.date}: ${reasons[0]}.`,
    reasons: reasons.slice(0, 3), window: null, where: null, evidence: 'insufficient', unknowns, exposure, trip: null, habitat: null, search: null,
    data: dataOf(inp, req.species, req.place, 'coastal', rules.checked, surf, beach.check), ...extra});
  if (!all.length) return {...out('cannot-recommend', [NO_PLACE]), exposure: null};
  const notDay = otherDay(inp.day, req) ?? (checkedBy(inp.day.issued_at, at) ? null : 'the frozen forecast was issued after the replay time');
  if (notDay) return {...out('no-call', [notDay]), exposure: null};
  if (s0 === null || e0 === null || !(req.fish_min > 0) || e0 - s0 < req.fish_min) return out('skip', ['your free time is shorter than your fishing time']);
  const closures = inp.day.closures.places[req.place];
  if (!closures) return out('cannot-recommend', ['this beach has not been screened against the protected-area map']);
  if (!checkedBy(inp.day.closures.checked_at, at)) return out('cannot-recommend', [CLOSURES_UNCHECKED]);
  // Wave 2 m2: an area whose reviewed record allows this trip's take does not block; a lat-conditioned one never applies
  // ashore (the evaluator does not hold the beach's extent).
  const take = takeSplit(inp, at, req.species, closures, null), blocking = take.blocking;
  if (blocking.some(c => c.how === 'inside')) return out('do-not-target', ['this beach lies inside a marine protected area']);
  if (rules.closed) return out('do-not-target', [rules.closed]);
  if (acc.stop) return out('cannot-recommend', [acc.stop]);
  const [s1, e1] = acc.open ? [Math.max(s0, acc.open[0]), Math.min(e0, acc.open[1])] : [s0, e0];
  if (e1 - s1 < req.fish_min) return out('skip', [outsideHours(req, acc.open!)]);
  if (!stretches.length) return out('cannot-recommend', ['no stretch of this beach has one measured facing']);
  if (alerts.active) return out('skip', [alerts.active]);
  if (beach.active) return out('skip', [beach.active]);
  // Wave 2 (m): a place that only touches an area is answered for its stretches the day screened at least 200 m outside
  // every area and gave ends for; without that screen, or with none of its measured stretches clear, the whole place
  // stays unanswered. A go then names the one stretch it assessed by its ends, never the rest of the beach.
  const screened = blocking.length ? inp.day.closures.stretches : undefined, ends = inp.day.closures.ends;
  const outside = screened ? stretches.filter(s => Array.isArray(screened[s.id]) && screened[s.id]!.length === 0 && endsOf(ends?.[s.id])) : [];
  const areas = closures.map(c => c.name).join(', ');
  const pre = [blocking.length && !outside.length ? `part of this beach touches ${areas}: only a checked portion could be fished` : null,
    alerts.unchecked ?? null, beach.unchecked ?? null, rules.missing ?? null].filter((x): x is string => !!x);
  // Each stretch x start: exposure veto (open, head-on, above the surf limit offshore), then the local surf check.
  type Cand = {status: Status; why: string[]; s: number; stretch: ShoreStretch; score: number};
  const cands: Cand[] = [];
  const cap = capOf(inp);
  let capped = false;
  search: for (const st of outside.length ? outside : stretches) for (let s = s1; s + req.fish_min <= e1; s += STEP_MIN) {
    if (cands.length >= cap) { capped = true; break search; }
    const hours = hoursIn(inp.day, point, s, s + req.fish_min);
    if (!hours) { cands.push({status: 'coverage', why: ['the frozen forecast day does not cover your free time'], s, stretch: st, score: Infinity}); continue; }
    const ex = hours.map(h => expo(st, h));
    const direct = ex.flatMap(e => e.parts).filter(p => p.ft >= MATERIAL_FT && headOn(p) && p.ft > req.surf_limit_ft)[0];
    const score = Math.max(0, ...ex.flatMap(e => e.parts).filter(p => p.ft >= MATERIAL_FT && p.exposure !== 'less direct').map(p => p.incidence * p.ft));
    if (direct) {
      const lead = direct.exposure === 'direct' ? 'open and head-on to' : 'head-on to', shelter = SHELTER_WORDS[direct.exposure];
      cands.push({status: 'hazard', why: [`${lead} ${partWords(direct)} offshore${shelter ? ` (${shelter})` : ''}, above your ${req.surf_limit_ft} ft surf limit (offshore height, not surf)`], s, stretch: st, score}); continue;
    }
    if (!surf) { cands.push({status: 'missing', why: ['no reviewed local surf check for this beach: offshore waves cannot clear it'], s, stretch: st, score}); continue; }
    // A pass needs a valid check (named source, issued by the replay time) with a finite bound for every hour of the window:
    // a missing, malformed or partial hour is missing coverage, never a pass.
    const valid = surfValid;
    if (valid && beyondCheck(surf, hours)) { cands.push({status: 'coverage', why: [SURF_NOT_YET], s, stretch: st, score: Infinity}); continue; }
    const bounds = valid ? hours.map(h => surf.hours.find(x => x?.t === h.t) ?? null) : [];
    if (!valid || !bounds.length || bounds.some(x => !x || typeof x.max_ft !== 'number' || !Number.isFinite(x.max_ft) || x.max_ft < 0)) {
      cands.push({status: 'missing', why: [valid ? 'the local surf check does not cover your whole free time' : 'the local surf check is unnamed, malformed or issued after the replay time'], s, stretch: st, score}); continue;
    }
    const over = bounds.find(x => x!.max_ft > req.surf_limit_ft);
    if (over) { cands.push({status: 'hazard', why: [`the local surf check reaches ${over.max_ft} ft, above your ${req.surf_limit_ft} ft limit`], s, stretch: st, score}); continue; }
    // Wave 2 th: the same issue's thunderstorm line for every hour of the window.
    const th = thunderGate(surf, hours);
    cands.push(th.status === 'hazard' || th.status === 'missing' ? {status: th.status, why: [th.why], s, stretch: st, score} : {status: 'pass', why: [], s, stretch: st, score});
  }
  const search = {checked: cands.length, cap, complete: !capped};
  // Wave 2 wk: the windows no issued check reaches yet, said only where the windows decide the date (no blocker in pre).
  const uncovered = cands.filter(c => c.status === 'coverage').length, open = uncovered && !pre.length ? {...search, uncovered} : search;
  if (capped) return out('cannot-recommend', [SEARCH_INCOMPLETE(cands.length)], {search});
  // Habitat never vetoes and never clears a hazard: it ranks only after status and exposure, measured stretch first.
  const habitatOf = new Map(stretches.map(s => [s.id, placeHabitat(inp.habitat, s.id)]));
  const cov = (c: Cand) => measured(habitatOf.get(c.stretch.id) ?? null) ? 0 : 1;
  const best = cands.sort((a, b) => RANK[a.status] - RANK[b.status] || a.score - b.score || cov(a) - cov(b) || a.s - b.s || (a.stretch.id < b.stretch.id ? -1 : 1))[0]!;
  const ph = habitatOf.get(best.stretch.id) ?? null, placed = {habitat: ph, search, unknowns: withHabitat(unknowns, ph)};
  const ex = exposure?.find(e => e.id === best.stretch.id) ?? null, w = ex ? worst(ex) : null;
  const facing = `faces ${best.stretch.normal_deg}° (measured ${best.stretch.normal_spread_deg![0]}-${best.stretch.normal_spread_deg![1]}°)`;
  const why = w ? `${facing}; ${partWords(w)} is ${w.exposure === 'less direct' ? `less direct here (${w.fan === 'blocked' ? 'the coast intercepts it' : 'it arrives from behind the beach'}${w.period_s && w.period_s >= LONG_PERIOD_S ? `; ${Math.round(w.period_s)} s swell can still wrap a point` : ''})` : w.exposure in SHELTER_WORDS ? `${w.incidence >= DIRECT ? 'direct' : 'oblique'} (incidence ${w.incidence}; ${SHELTER_WORDS[w.exposure]})` : `${w.exposure} (incidence ${w.incidence})`}` : facing;
  if (best.status !== 'pass' || pre.length) {
    // Wave 2 wk: a known blocker (pre) is cannot-recommend whatever the forecast; only an unblocked uncovered window is no call.
    const decision = best.status === 'pass' || (best.status === 'coverage' && pre.length) ? 'cannot-recommend' : DECISION[best.status];
    return out(decision, best.status === 'hazard' ? [...best.why, ...pre, why] : [...pre, ...best.why, why], {...placed, search: open});
  }
  const blocked = watchBlock(inp, req.species, req.place);
  if (blocked) return out('cannot-recommend', [blocked, why], placed);
  const end = best.s + req.fish_min;
  const part = outside.length ? endsOf(ends?.[best.stretch.id]) : null;
  const only = part ? `the ${best.stretch.length_m} m stretch from ${part[0]} to ${part[1]}` : null;
  // Wave 2 (n): a beach with more than one stretch: a go names the one it assessed (the index's ends), never the whole beach.
  const own = !only && all.length > 1 ? endsOf(best.stretch.ends) : null;
  const named = own ? `the ${best.stretch.length_m} m stretch from ${own[0]} to ${own[1]}` : null;
  const tw = blocking.length ? null : takeWords(take.allowed, 'beach');
  const rain = rainOver(inp.day, point, best.s, end);
  const goUnknowns = [...placed.unknowns, ...(only ? [{id: 'mpa_boundary', why: `this answer is for ${only} only, at least 200 m outside ${areas} on the published CDFW map, not a legal finding; the rest of this beach was not assessed for it, and where the boundary meets the beach is not marked here: check it on the CDFW map before fishing`}] : []),
    ...(named ? [{id: 'stretch', why: `this answer is for ${named} only, the part of this beach that ranked best; the other ${all.length - 1} stretch${all.length > 2 ? 'es' : ''} here may face the waves differently, so fish this part`}] : []),
    ...(tw ? [tw.unknown] : []), ...(!rain && rainKept(inp.day, point) ? [RAIN_GAP] : [])];
  const thunder = thunderGate(surf, hoursIn(inp.day, point, best.s, end) ?? []);
  return {...out('go', [why, `the local surf check stays at or under your ${req.surf_limit_ft} ft limit ${hhmm(best.s)}-${hhmm(end)}${thunder.status === 'pass' ? `; ${thunder.why}` : ''}`, `${best.stretch.substrate} shore, public access: ${best.stretch.access.filter(a => a.public).map(a => a.name).join(', ')}`],
    {...placed, unknowns: goUnknowns, ...(rain ? {rain} : {})}),
    instruction: `Fish the public ${area}${only ? `, only ${only} (at least 200 m outside ${areas}),` : named ? `, ${named},` : ''} on ${req.date}, ${hhmm(best.s)}-${hhmm(end)} Pacific${tw?.note ?? ''}.`, window: {start: hhmm(best.s), end: hhmm(end)},
    where: only ? {area, sector: only} : named ? {area, sector: named} : {area}, evidence: goEvidence(inp, ph)};
}

/** Wave 2 (m): a clear stretch's two ends as words ("35.45012° N, 120.90012° W"), or null when not two finite [lon, lat]. */
function endsOf(e: unknown): [string, string] | null {
  const ok = (p: unknown): p is [number, number] => Array.isArray(p) && p.length === 2 && p.every(x => typeof x === 'number' && Number.isFinite(x))
    && Math.abs(p[0] as number) <= 180 && Math.abs(p[1] as number) <= 90;
  if (!Array.isArray(e) || e.length !== 2 || !ok(e[0]) || !ok(e[1])) return null;
  const words = ([lon, lat]: [number, number]) => `${Math.abs(lat).toFixed(5)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lon).toFixed(5)}° ${lon < 0 ? 'W' : 'E'}`;
  return [words(e[0]), words(e[1])];
}

type AreaHit = {name: string; how: 'inside' | 'touches'};
/**
 * Wave 2 m2 (AGE-2378): split the areas a place lies in or touches into those whose reviewed record allows this trip's
 * take there (`allowed`) and the rest (`blocking`). A record allows only when it is well formed, reviewed by the replay
 * time, covers every target species (finfish: each is in the file's finfish list, or in finfish_defined.species when that
 * definition was reviewed by the replay time, or in a finfish_defined.added batch reviewed by then too) and, if it holds only north of a
 * latitude, the place's southmost point (`south`; null when not known, as ashore) lies north of it. A marine reserve
 * never has a record, so it always blocks.
 */
function takeSplit(inp: SpotInputs, at: number, species: readonly string[], hits: AreaHit[], south: number | null): {blocking: AreaHit[]; allowed: (AreaHit & {rec: MpaTake})[]} {
  const file = inp.mpa_take, def = file?.finfish_defined;
  const defined = !!def && typeof def.section === 'string' && typeof def.quote === 'string' && def.quote.trim() !== '' && checkedBy(def.reviewed_at, at);
  const finfish = [...(Array.isArray(file?.finfish) ? file!.finfish : []),
    ...(defined && Array.isArray(def!.species) ? def!.species : []),
    ...(defined && Array.isArray(def!.added) ? def!.added.flatMap(b => b && checkedBy(b.reviewed_at, at) && Array.isArray(b.species) ? b.species : []) : [])];
  const allowed: (AreaHit & {rec: MpaTake})[] = [], blocking: AreaHit[] = [];
  for (const h of hits) {
    const rec = file?.areas && Object.hasOwn(file.areas, h.name) ? file.areas[h.name] : undefined;
    const ok = !!rec && typeof rec.section === 'string' && typeof rec.words === 'string' && typeof rec.quote === 'string' && rec.quote.trim() !== ''
      && checkedBy(rec.reviewed_at, at) && species.length > 0
      && (rec.take === 'all' || (rec.take === 'finfish' && species.every(s => finfish.includes(s))))
      && (rec.north_of_lat === null || (typeof rec.north_of_lat === 'number' && Number.isFinite(rec.north_of_lat) && south !== null && south > rec.north_of_lat));
    if (ok) allowed.push({...h, rec: rec!}); else blocking.push(h);
  }
  return {blocking, allowed};
}
/** Wave 2 m2: the unknown and the instruction words a go carries when its place lies in or touches an allowing area. */
function takeWords(allowed: (AreaHit & {rec: MpaTake})[], what: string): {unknown: Unknown; note: string} | null {
  if (!allowed.length) return null;
  const each = allowed.map(a => `${a.how === 'inside' ? 'lies in' : 'touches'} ${a.name}, where ${a.rec.section} allows ${a.rec.words} (CDFW's posted text, reviewed ${a.rec.reviewed_at.slice(0, 10)})`);
  return {unknown: {id: 'mpa_take', why: `this ${what} ${each.join('; it ')}; not a legal finding: check the CDFW rules and map before fishing, and keep to what that area allows`},
    note: ` (${allowed.map(a => `${a.name} allows ${a.rec.words}`).join('; ')})`};
}

const zoneMetres = (c: [number, number]) => Math.hypot((c[0] - ZONE.lon) * 111_320 * Math.cos(rad(ZONE.lat)), (c[1] - ZONE.lat) * 110_540);

const ENTRANCE_MISSING = 'no reviewed bar or harbor-entrance assessment for this launch covers your trip, and none is reviewed not applicable';
const OTHERWISE_FITS = 'range, fuel, free time, alerts, gusts and offshore waves otherwise fit; a trip is named only after that review';
const KAYAK_FITS = 'paddle range, free time, alerts, wind and offshore waves otherwise fit; a trip is named only after that review';
const KAYAK_UNKNOWNS: Unknown[] = [
  {id: 'kayak_launch', why: 'where and when to hand-launch at this harbor is not reviewed: distances run from the boat launch'},
  {id: 'cold_water', why: 'cold water: about 1 minute of cold shock, then about 10 minutes of useful movement after a capsize (California Division of Boating and Waterways); dress for immersion'},
];
/** The sun's altitude (degrees) at epoch seconds `t` over [lon, lat] (low-precision almanac, about a minute in rise and set
 *  times). The kayak trial answers daylight trips only: launch and return between sunrise and sunset (altitude -0.833°). */
export function sunAltitude(t: number, [lon, lat]: [number, number]): number {
  const d = t / 86400 - 10957.5, deg = Math.PI / 180;
  const g = (357.529 + 0.98560028 * d) * deg, L = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * deg;
  const e = (23.439 - 0.00000036 * d) * deg, ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)), dec = Math.asin(Math.sin(e) * Math.sin(L));
  const lha = ((18.697374558 + 24.06570982441908 * d) * 15 + lon) * deg - ra;
  return Math.asin(Math.sin(lat * deg) * Math.sin(dec) + Math.cos(lat * deg) * Math.cos(dec) * Math.cos(lha)) / deg;
}
const SUNRISE_ALT = -0.833;
/** Wave 2 sun (AGE-2378): a lazy, once-read sunrise and sunset at [lon, lat] as local minutes of the frozen day (its hours
 *  carry their epochs; altitude -0.833°, as the kayak daylight check). Null without the day's clock, the point or both. */
function sunOn(day: FrozenDay, point: string, at: [number, number] | null | undefined): () => SunTimes | null {
  let memo: SunTimes | null | undefined;
  return () => {
    if (memo !== undefined) return memo;
    const t0 = epochAt(day, point, 0);
    let rise: number | null = null, set: number | null = null;
    if (t0 !== null && Array.isArray(at) && at.length === 2 && at.every(Number.isFinite))
      for (let m = 1; m < 1440; m++) {
        const was = sunAltitude(t0 + (m - 1) * 60, at) >= SUNRISE_ALT, is = sunAltitude(t0 + m * 60, at) >= SUNRISE_ALT;
        if (!was && is && rise === null) rise = m;
        if (was && !is) set = m;
      }
    return memo = rise !== null && set !== null && set > rise ? {rise, set} : null;
  };
}
/** The launch's bar or harbor-entrance gate over local minutes [s, e) (null: the record alone). Fails closed: a missing,
 *  unnamed, future-dated, other-date or partial record is missing; a restriction is a hazard; only a reviewed
 *  not-applicable record or a clear assessment for the trip date covering the whole trip passes (design: "Boat reach"). */
function entranceGate(chk: EntranceCheck | null, req: {date: string}, at: number, s: number | null, e: number | null, fits = OTHERWISE_FITS): {status: Status; why: string[]} {
  const missing = {status: 'missing' as const, why: [ENTRANCE_MISSING, fits]};
  if (!chk || typeof chk.source !== 'string' || !chk.source.trim()) return missing;
  if (!checkedBy(chk.reviewed_at, at)) return {status: 'missing', why: ['the harbor-entrance review for this launch is dated after the replay time', fits]};
  if (chk.applies === false) return {status: 'pass', why: []};
  const toCheck = chk.applies === true && typeof chk.how_to_check === 'string' && chk.how_to_check.trim() && !chk.date && !chk.status
    ? {status: 'missing' as const, why: [`no bar status for ${req.date} is on file for this launch's entrance: check ${chk.how_to_check.trim()} before crossing`, fits]} : null;
  if (toCheck) return toCheck;
  if (chk.applies !== true || chk.date !== req.date) return missing;
  if (chk.status === 'restricted') return {status: 'hazard', why: ['the reviewed harbor-entrance assessment restricts passage on your trip date']};
  if (chk.status !== 'clear') return missing;
  const h0 = minutes(chk.hours?.start ?? ''), h1 = minutes(chk.hours?.end ?? '');
  if (h0 === null || h1 === null || (s !== null && s < h0) || (e !== null && e > h1)) return missing;
  return {status: 'pass', why: []};
}

/** The boat or kayak answer from one launch: the best eligible (cell, start), or the veto with no place. A kayak paddles (no
 *  fuel, no boat range), is held to its sustained-wind and sea limits and, whatever they are, never goes at Small Craft
 *  Advisory strength. */
export function evaluateBoat(req: BoatRequest | KayakRequest, inp: SpotInputs): SpotResult {
  const {at, windAt, common} = base(req, inp);
  const kayak = req.mode === 'kayak';
  const rules = rulesGate(inp.rules, req.species, req.date, req.mode);
  const s0 = minutes(req.available.start), e0 = minutes(req.available.end);
  const cells = inp.index.sea.filter(c => c.launch === req.launch && (!req.destination || c.id === req.destination));
  const point = cells[0]?.forecast_point ?? '';
  const alerts = alertGate(inp.day, 'coastal', at, null, null);
  const spendable = req.mode === 'boat' ? r1(req.fuel_gal - req.reserve_gal) : 0;
  const fits = kayak ? KAYAK_FITS : OTHERWISE_FITS;
  const entrance = inp.entrance?.[req.launch] ?? null;
  const bar = inp.bar?.[req.launch] ?? null;
  const harbor = inp.harbor?.[req.launch] ?? null;
  const report = inp.bar_report?.[req.launch] ?? null;
  /** Wave 2 e3: the bar estimate for a trip launching at local minute `up` and back at `back` (null: no regulated bar). */
  const barAt = (c: SeaCell, up: number, back: number): BarCrossing | null => {
    if (!bar) return null;
    const hours = inp.day.points[c.forecast_point]?.hours, u = epochAt(inp.day, c.forecast_point, up), b = epochAt(inp.day, c.forecast_point, back);
    return !hours || u === null || b === null ? {band: 'Unknown', at: null, leg: null, reasons: []} : crossing(bar, hours, u, b);
  };
  const barHour = (c: SeaCell, x: BarCrossing) => inp.day.points[c.forecast_point]?.hours.find(h => h.epoch * 1000 === Date.parse(x.at ?? ''))?.t.slice(11, 16) ?? '?';
  const BAR_NOT_STATUS = 'an estimate from forecast offshore seas and tide predictions, not an official bar report: the Coast Guard restricts or closes the bar';
  const barHazard = (c: SeaCell, x: BarCrossing) => [`the offshore bar estimate for the ${bar!.entrance.name} reads hazardous at ${barHour(c, x)} on your ${x.leg} crossing (${x.reasons.join(', ')})`, BAR_NOT_STATUS];
  const barLine = (x: BarCrossing) => x.band === 'Unknown' ? 'the offshore bar estimate could not read this trip\'s crossings'
    : x.band === 'Caution' ? `the offshore bar estimate reads caution on this trip's crossings (${x.reasons.join(', ')}); an estimate, not a bar status`
      : 'the offshore bar estimate shows no bar flag on this trip\'s crossings, which never means the bar is safe';
  const entranceOk = !!entrance && entranceGate(entrance, req, at, null, null, fits).status === 'pass';
  // A boat launch's published hours are its hoist and ramp hours: they do not bind a hand-launched kayak, whose put-in stays an unknown.
  const rec = kayak ? null : inp.launch_hours?.[req.launch] ?? null;
  const unpub = rec && 'published' in rec ? rec : null, lh = rec && !('published' in rec) ? rec : null;
  const lh0 = minutes(lh?.start ?? ''), lh1 = minutes(lh?.end ?? '');
  const hoursLater = !!rec && !checkedBy(rec.reviewed_at, at);
  const hoursKnown = !!lh && !hoursLater && typeof lh.source === 'string' && !!lh.source.trim() && lh0 !== null && lh1 !== null && lh0 < lh1;
  const unpubOk = !!unpub && unpub.published === false && [unpub.checked, unpub.how_to_check].every(x => typeof x === 'string' && !!x.trim());
  const hoursUnknown: Unknown[] = kayak ? KAYAK_UNKNOWNS : [hoursKnown
    ? {id: 'launch_weather', why: `the launch runs ${lh!.start}-${lh!.end}${lh!.note ? ` "${lh!.note}"` : ''}: no published weather criteria, check with the operator before leaving`}
    : {id: 'launch_hours', why: hoursLater ? 'the launch-hours review is dated after the replay time: check launch and recovery hours with the harbor'
      : unpubOk ? `no launch or recovery hours are published for this launch (${unpub!.checked}): check them with ${unpub!.how_to_check}`
      : 'launch and recovery hours are not in the index: check them with the harbor'}];
  const unknowns = uniqBy([...cells.flatMap(c => c.unknowns).filter(u => !(entranceOk && u.id === 'entrance')), ...hoursUnknown,
    ...(report ? [{id: 'bar_report', why: reportLine(report, req.date, at)}] : []), RECHECK]);
  const out = (decision: SpotDecision, reasons: string[], extra: Partial<SpotResult> = {}): SpotResult => ({...common, decision,
    instruction: decision === 'go' ? '' : `${decision === 'skip' ? 'Skip' : decision === 'do-not-target' ? 'Do not target' : decision === 'no-call' ? 'No call for' : 'Cannot recommend'} a ${req.target} ${kayak ? 'kayak' : 'boat'} trip on ${req.date}: ${reasons[0]}.`,
    reasons: reasons.slice(0, 3), window: null, where: null, evidence: 'insufficient', unknowns, exposure: null, trip: null, habitat: null, search: null,
    data: {...dataOf(inp, req.species, null, 'coastal', rules.checked, null, null, bar, report), ...(harbor ? {harbor_exposure: `open-harbor exposure: open from ${harbor.open_from_deg[0]}-${harbor.open_from_deg[1]}° true, storm marks ${harbor.storm_wind_kt} kt wind or ${harbor.storm_wave_ft} ft waves from that side (reviewed ${harbor.reviewed_at})`} : {})}, ...extra});
  if (!cells.length) return out('cannot-recommend', [NO_PLACE]);
  const notDay = otherDay(inp.day, req) ?? (checkedBy(inp.day.issued_at, at) ? null : 'the frozen forecast was issued after the replay time');
  if (notDay) return out('no-call', [notDay]);
  if (rules.closed) return out('do-not-target', [rules.closed]);
  if (rules.missing) return out('cannot-recommend', [rules.missing]);
  if (alerts.unchecked) return out('cannot-recommend', [alerts.unchecked]);
  if (!checkedBy(inp.day.closures.checked_at, at)) return out('cannot-recommend', [CLOSURES_UNCHECKED]);
  if (s0 === null || e0 === null || !(req.fish_min > 0)) return out('skip', ['your free time could not be read']);
  if (req.mode === 'kayak' && ![req.paddle_kt, req.range_nmi, req.max_wind_kt, req.max_wave_ft].every(x => Number.isFinite(x) && x > 0))
    return out('skip', ['your paddle speed, paddle range or wind and sea limits could not be read']);
  const speed = req.mode === 'kayak' ? req.paddle_kt : req.speed_kt;
  type Cand = {status: Status; why: string[]; cell: SeaCell; s: number; trip?: NonNullable<SpotResult['trip']>; fish?: [number, number]; ret?: number; gust?: number; wave?: number; period?: number | null;
    paddle?: NonNullable<SpotResult['paddle']>; bar?: BarCrossing | null; hx?: Unknown | null; wx?: string; ww?: string; wv?: string};
  const cands: Cand[] = [];
  const cap = capOf(inp);
  let capped = false;
  cells: for (const c of cells) {
    if (cands.length >= cap) { capped = true; break cells; }
    const closures = inp.day.closures.places[c.id];
    if (!closures) { cands.push({status: 'missing', why: ['a reachable sector has not been screened against the protected-area map'], cell: c, s: s0}); continue; }
    if (closures.length || zoneMetres(c.centre) <= ZONE.m + c.radius_m) continue;       // never a candidate, never named
    if (c.corridor_check !== 'water') { cands.push({status: 'missing', why: ['no water-only route is checked to a reachable sector'], cell: c, s: s0}); continue; }
    const nmi = r1(2 * c.corridor_nmi), leg = Math.ceil(c.corridor_nmi / speed * 60 / 5) * 5;   // each leg, up to 5 min
    const fuel = req.mode === 'boat' ? r1(nmi / req.speed_kt * req.burn_gph + (req.fish_min + req.overhead_min) / 60 * req.idle_gph) : 0;
    if (nmi > req.range_nmi) { cands.push({status: 'hazard', why: [kayak ? `the nearest eligible sector is a ${nmi} nmi round-trip paddle, beyond your ${req.range_nmi} nmi paddle range`
      : `the nearest eligible sector is a ${nmi} nmi round trip, beyond your ${req.range_nmi} nmi range`], cell: c, s: s0}); continue; }
    if (fuel > spendable) { cands.push({status: 'hazard', why: [`the trip needs about ${fuel} gal, more than the ${spendable} gal you can spend above your reserve`], cell: c, s: s0}); continue; }
    const total = req.overhead_min + req.fish_min + 2 * leg;
    if (s0 + total > e0) { cands.push({status: 'hazard', why: [`the trip takes about ${total} min, longer than your free time ${req.available.start}-${req.available.end}`], cell: c, s: s0}); continue; }
    for (let s = s0; s + total <= e0; s += STEP_MIN) {
      if (cands.length >= cap) { capped = true; break cells; }
      const hours = hoursIn(inp.day, c.forecast_point, s, s + total);
      const trip = {round_trip_nmi: nmi, transit_min: 2 * leg, fuel_gal: fuel, spendable_gal: spendable, max_gust_kt: 0, max_wave_ft: 0};
      const half = Math.floor(req.overhead_min / 2), fishStart = s + half + leg, ret = s + total - (req.overhead_min - half);
      if (hoursKnown && (s + half < lh0! || ret > lh1!)) {
        cands.push({status: 'hazard', why: [`the launch runs ${lh!.start}-${lh!.end}: this trip would launch at ${hhmm(s + half)} and recover at ${hhmm(ret)}`], cell: c, s}); continue;
      }
      if (!hours) { cands.push({status: 'coverage', why: ['the frozen forecast day does not cover your trip'], cell: c, s}); continue; }
      const from = epochAt(inp.day, c.forecast_point, s), to = epochAt(inp.day, c.forecast_point, s + total);
      const active = alertGate(inp.day, 'coastal', at, from, to).active;
      if (active) { cands.push({status: 'hazard', why: [active.replace('your free time', 'your trip')], cell: c, s}); continue; }
      // Wave 2 tl: the model's thunderstorm code over the trip's hours (off on a day frozen without codes). A storm skips
      // here; a missing code waits until every other hazard check has run, then stops the go (wxGap).
      const storm = thunderCode(inp.day, c.forecast_point, hours);
      if (storm.status === 'hazard') { cands.push({status: 'hazard', why: [storm.why], cell: c, s}); continue; }
      const wxGap = storm.status === 'missing' ? storm.why : null;
      const wx = storm.status === 'pass' ? `; ${storm.why}` : '';
      // Wave 2 hr: the wind and gust limits read the higher of GFS and the HRRR run each hour it covers (wh); the harbor and
      // bar checks keep the GFS hours (their wind is read with its direction). Wave 2 ec: then the rougher of those and the
      // ECMWF second opinion (wind, consistent gust and waves), as the app's comfort rating reads them.
      const wc = windCheck(inp.day, c.forecast_point, hours, at, windAt), ec = ecmwfCheck(inp.day, c.forecast_point, wc.hours, at), wh = ec.hours;
      const mdl = (k: 'wind_kt' | 'gust_kt') => ec.model(k) || wc.model(k), ww = joinWords(wc.words, ec.wind), wv = joinWords('', ec.wave);
      // The swell period named on the go: the GFS-Wave hour with the highest wave height as read (wh).
      const periodAt = (wave: number) => hours[wh.findIndex(h => h.wave_ft === wave)]!.parts.find(p => p.kind === 'swell')?.s ?? null;
      if (req.mode === 'kayak') {
        const up = epochAt(inp.day, c.forecast_point, s + half), back = epochAt(inp.day, c.forecast_point, ret);
        if (up === null || back === null || sunAltitude(up, c.centre) < SUNRISE_ALT || sunAltitude(back, c.centre) < SUNRISE_ALT) {
          cands.push({status: 'hazard', why: [`this paddle would launch at ${hhmm(s + half)} and be back at ${hhmm(ret)}, outside daylight: the kayak trial answers daylight trips only`], cell: c, s}); continue;
        }
        if (wh.some(h => h.wind_kt === null || h.wave_ft === null)) { cands.push({status: 'missing', why: ['the forecast has no wind or wave value for part of your paddle'], cell: c, s}); continue; }
        const wind = Math.max(...wh.map(h => h.wind_kt!)), wave = Math.max(...wh.map(h => h.wave_ft!));
        const gust = Math.max(wind, ...wh.map(h => h.gust_kt ?? 0));
        const period = periodAt(wave);
        const by = (lim: number) => wh.find(h => h.wind_kt! >= lim)!.t.slice(11, 16);
        if (wind >= SCA.wind_kt) { cands.push({status: 'hazard', why: [`sustained wind reaches ${r1(wind)} kt${mdl('wind_kt')} by ${by(SCA.wind_kt)}, Small Craft Advisory strength (${SCA.wind_kt} kt or more): never a kayak trip`], cell: c, s}); continue; }
        if (wave > SCA.seas_ft) { cands.push({status: 'hazard', why: [`offshore seas reach ${r1(wave)} ft${ec.model('wave_ft')} during the paddle, Small Craft Advisory strength (above ${SCA.seas_ft} ft): never a kayak trip`], cell: c, s}); continue; }
        if (wind > req.max_wind_kt) { cands.push({status: 'hazard', why: [`sustained wind reaches ${r1(wind)} kt${mdl('wind_kt')} by ${wh.find(h => h.wind_kt! > req.max_wind_kt)!.t.slice(11, 16)} before you could be back, over your ${req.max_wind_kt} kt limit`], cell: c, s}); continue; }
        if (wave > req.max_wave_ft) { cands.push({status: 'hazard', why: [`offshore waves reach ${r1(wave)} ft${ec.model('wave_ft')} during the paddle, over your ${req.max_wave_ft} ft limit`], cell: c, s}); continue; }
        const bx = barAt(c, s + half, ret);
        if (bx?.band === 'Hazardous') { cands.push({status: 'hazard', why: barHazard(c, bx), cell: c, s}); continue; }
        const hx = harbor ? harborExposure(harbor, hours, at, c.launch_name) : null;
        if (hx?.status === 'hazard') { cands.push({status: 'hazard', why: hx.why, cell: c, s}); continue; }
        const rk = reportGate(report, req.date, at, true, epochAt(inp.day, c.forecast_point, ret));
        if (rk) { cands.push({status: rk.status, why: rk.why, cell: c, s}); continue; }
        const gate = entranceGate(entrance, req, at, s, s + total, fits);
        if (gate.status !== 'pass') { cands.push({status: gate.status, why: gate.why, cell: c, s, bar: bx}); continue; }
        if (hx?.status === 'missing') { cands.push({status: 'missing', why: [...hx.why, fits], cell: c, s}); continue; }
        if (wxGap) { cands.push({status: 'missing', why: [wxGap], cell: c, s}); continue; }
        cands.push({status: 'pass', why: [], cell: c, s, fish: [fishStart, fishStart + req.fish_min], ret, gust, wave, period, hx: hx?.unknown ?? null, wx, ww, wv,
          paddle: {round_trip_nmi: nmi, paddle_min: 2 * leg, max_wind_kt: r1(wind), max_gust_kt: r1(gust), max_wave_ft: r1(wave)}});
        continue;
      }
      if (wh.some(h => h.gust_kt === null || h.wave_ft === null)) { cands.push({status: 'missing', why: ['the forecast has no gust or wave value for part of your trip'], cell: c, s}); continue; }
      const gust = Math.max(...wh.map(h => h.gust_kt!)), wave = Math.max(...wh.map(h => h.wave_ft!));
      const period = periodAt(wave);
      if (gust > req.max_gust_kt) {
        const when = wh.find(h => h.gust_kt! > req.max_gust_kt)!.t.slice(11, 16);
        cands.push({status: 'hazard', why: [`gusts reach ${r1(gust)} kt${mdl('gust_kt')} by ${when} before you could be back, over your ${req.max_gust_kt} kt limit`], cell: c, s}); continue;
      }
      if (wave > req.max_wave_ft) { cands.push({status: 'hazard', why: [`offshore waves reach ${r1(wave)} ft${ec.model('wave_ft')} during the trip, over your ${req.max_wave_ft} ft limit`], cell: c, s}); continue; }
      const bx = barAt(c, s + half, ret);
      if (bx?.band === 'Hazardous') { cands.push({status: 'hazard', why: barHazard(c, bx), cell: c, s}); continue; }
      const hx = harbor ? harborExposure(harbor, hours, at, c.launch_name) : null;
      if (hx?.status === 'hazard') { cands.push({status: 'hazard', why: hx.why, cell: c, s}); continue; }
      const rk = reportGate(report, req.date, at, false, epochAt(inp.day, c.forecast_point, ret));
      if (rk) { cands.push({status: rk.status, why: rk.status === 'missing' ? [...rk.why, OTHERWISE_FITS] : rk.why, cell: c, s, bar: bx}); continue; }
      const gate = entranceGate(entrance, req, at, s, s + total);
      if (gate.status !== 'pass') { cands.push({status: gate.status, why: gate.why, cell: c, s, bar: bx}); continue; }
      if (hx?.status === 'missing') { cands.push({status: 'missing', why: [...hx.why, fits], cell: c, s}); continue; }
      if (wxGap) { cands.push({status: 'missing', why: [wxGap], cell: c, s}); continue; }
      cands.push({status: 'pass', why: [], cell: c, s, trip: {...trip, max_gust_kt: r1(gust), max_wave_ft: r1(wave)}, fish: [fishStart, fishStart + req.fish_min], ret, gust, wave, period, hx: hx?.unknown ?? null, wx, ww, wv});
    }
  }
  const search = {checked: cands.length, cap, complete: !capped};
  if (capped) return out('cannot-recommend', [SEARCH_INCOMPLETE(cands.length)], {search});
  if (!cands.length) return out('do-not-target', ['every reachable sector lies in a protected area or a security zone'], {search});
  // Habitat never vetoes and never clears a hazard; after status, a cell with a measured layer ranks first (FB06), then
  // shorter travel, then earlier start, then id. A veto names no cell, so it carries no habitat lines.
  const habitatOf = new Map(cells.map(c => [c.id, placeHabitat(inp.habitat, c.id, c)]));
  const cov = (c: Cand) => measured(habitatOf.get(c.cell.id) ?? null) ? 0 : 1;
  const best = cands.sort((a, b) => RANK[a.status] - RANK[b.status] || cov(a) - cov(b) || a.cell.corridor_nmi - b.cell.corridor_nmi || a.s - b.s || (a.cell.id < b.cell.id ? -1 : 1))[0]!;
  if (best.status !== 'pass') return out(DECISION[best.status], best.status === 'missing' && best.bar ? [...best.why, barLine(best.bar)] : best.why, {search});
  const blocked = watchBlock(inp, req.species);
  if (blocked) return out('cannot-recommend', [blocked], {search});
  const ph = habitatOf.get(best.cell.id) ?? null;
  const goUnknowns = withHabitat(best.hx ? [...unknowns, best.hx] : unknowns, ph);
  const [f0, f1] = best.fish!, t = best.trip!;
  const open = `${req.species.filter(s => rules.open.includes(s)).join(' and ')} open in the rules table`;
  const window = {start: hhmm(f0), end: hhmm(f1), return_by: hhmm(best.ret!)}, where = {area: best.cell.area, sector: best.cell.sector, launch: best.cell.launch_name};
  if (req.mode === 'kayak') {
    const p = best.paddle!;
    return {...out('go', [
      `a ${p.round_trip_nmi} nmi round-trip paddle at ${req.paddle_kt} kt (about ${p.paddle_min} min), inside your ${req.range_nmi} nmi paddle range`,
      `sustained wind up to ${p.max_wind_kt} kt (gusts ${p.max_gust_kt} kt) through your return by ${hhmm(best.ret!)}${best.ww ?? ''}, under your ${req.max_wind_kt} kt limit and below Small Craft Advisory strength${best.wx ?? ''}`,
      `offshore waves up to ${p.max_wave_ft} ft${best.period ? ` (${Math.round(best.period)} s swell)` : ''}${best.wv ?? ''}, under your ${req.max_wave_ft} ft limit; ${open}`],
      {habitat: ph, search, unknowns: goUnknowns}),
      instruction: `From ${best.cell.launch_name}, paddle to the public ${best.cell.area} (${best.cell.sector}) and bottom-fish on ${req.date}, ${hhmm(f0)}-${hhmm(f1)} Pacific; be back by ${hhmm(best.ret!)}.`,
      window, where, evidence: goEvidence(inp, ph), trip: null, paddle: p};
  }
  return {...out('go', [
    `uses about ${t.fuel_gal} of the ${spendable} gal you can spend (${t.round_trip_nmi} nmi round trip by water), leaving your ${req.reserve_gal} gal reserve`,
    `gusts up to ${t.max_gust_kt} kt through your return by ${hhmm(best.ret!)}${best.ww ?? ''}, under your ${req.max_gust_kt} kt limit${best.wx ?? ''}`,
    `offshore waves up to ${t.max_wave_ft} ft${best.period ? ` (${Math.round(best.period)} s swell)` : ''}${best.wv ?? ''}, under your ${req.max_wave_ft} ft limit; ${open}`],
    {habitat: ph, search, unknowns: goUnknowns}),
    instruction: `From ${best.cell.launch_name}, bottom-fish the public ${best.cell.area} (${best.cell.sector}) on ${req.date}, ${hhmm(f0)}-${hhmm(f1)} Pacific; return by ${hhmm(best.ret!)}.`,
    window, where, evidence: goEvidence(inp, ph), trip: t};
}

const HEADLINE_DAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
const HEADLINE_END = /\bTHROUGH (\d{1,2})(?::(\d{2}))? (AM|PM)(?: P[SD]T)? (SUNDAY|MONDAY|TUESDAY|WEDNESDAY|THURSDAY|FRIDAY|SATURDAY|TODAY|THIS AFTERNOON|THIS EVENING|TONIGHT)$/;
/** Wave 2 sh2: the Pacific hours (24 h) each same-day word may name; any other hour with it ("12 PM THIS EVENING", "2 AM
 *  TONIGHT", which belongs to the next date) is unreadable. */
const HEADLINE_SAME_DAY: Record<string, (hour: number) => boolean> = {
  TODAY: () => true, 'THIS AFTERNOON': h => h >= 13 && h <= 18, 'THIS EVENING': h => h >= 17, TONIGHT: h => h >= 18};
/**
 * Wave 2 sh (AGE-2378): the end an NWS headline states for itself as "... THROUGH 9 PM SATURDAY" (or "9:30 PM", "9 PM
 * PST SATURDAY"), in epoch ms: that Pacific wall time on the first such weekday on or after the issue's Pacific date.
 * Wave 2 sh2: "THROUGH 9 PM THIS EVENING" (or TODAY, THIS AFTERNOON, TONIGHT) is that wall time on the issue's own
 * Pacific date, when the hour fits the word (HEADLINE_SAME_DAY). Null for any other wording ("THROUGH SATURDAY EVENING",
 * "THROUGH 12 PM THIS EVENING", "BEACH HAZARDS STATEMENT THROUGH FRIDAY"), for "12 AM" (which day's midnight is unclear),
 * a wall time the clocks skip, or an end not after the issue, so a gate keeps such a headline as in force.
 */
export function headlineEnd(headline: string, issuedAt: string): number | null {
  const m = HEADLINE_END.exec(headline.trim().replace(/\s+/g, ' ').toUpperCase()), issued = Date.parse(issuedAt);
  if (!m || !Number.isFinite(issued)) return null;
  const h12 = Number(m[1]), min = Number(m[2] ?? 0);
  if (h12 < 1 || h12 > 12 || min > 59 || (h12 === 12 && m[3] === 'AM')) return null;
  const hour = h12 % 12 + (m[3] === 'PM' ? 12 : 0), p = localParts(issued), same = HEADLINE_SAME_DAY[m[4]!];
  if (same && !same(hour)) return null;
  const date = same ? p.date : addDays(p.date, (HEADLINE_DAYS.indexOf(m[4]!) - p.weekday + 7) % 7);
  const base = Date.parse(`${date}T${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00Z`);
  const end = [8, 7].map(off => base + off * 3_600_000).find(e => { const q = localParts(e); return q.date === date && q.hour === hour; });
  return end !== undefined && end > issued ? end : null;
}
/** Wave 2 (b): an NWS high-surf headline in the surf zone forecast in force ("HIGH SURF WARNING ...", "...ADVISORY ...").
 *  Wave 2 sh: one whose stated end (headlineEnd) is at or before `from` (epoch s, the start of the time asked about) has
 *  ended by then and does not count; one with no readable end always counts. */
const surfHeadline = (surf: LocalSurf | null, kinds: RegExp, from: number | null) =>
  (surf?.headlines ?? []).find(h => kinds.test(h) && !headlineEnded(h, surf!.issued_at, from)) ?? null;
const headlineEnded = (h: string, issuedAt: string, from: number | null) => {
  const end = from === null ? null : headlineEnd(h, issuedAt);
  return end !== null && end <= from! * 1000;
};
const LICENCE = 'no fishing licence is needed on a public pier (14 CCR 1.88); every other rule applies, two rods or lines at most';

/**
 * Wave 2 (b) (AGE-2378): the answer for one CDFW-listed public pier, jetty or breakwater. Gates: closures (as ashore),
 * rules, CDFW's "closed" listing, NWS marine alerts, the surf zone forecast in force (a High Surf Warning skips any
 * structure: NWS says powerful waves may damage piers and jetties; on a jetty or breakwater any high-surf headline or a
 * zone surf line above the angler's surf limit skips, since waves wash over them; wave 2 sh: a headline whose own stated
 * end, "THROUGH 9 PM SATURDAY", is at or before the start of the free time no longer counts), then the angler's gust limit at the
 * nearest forecast point, then (wave 2 th) the surf zone forecast's thunderstorm line. A pier never inherits a boat or beach call. A go names the structure, the window, the gusts
 * and the licence rule; the owner's current status stays an unknown.
 */
export function evaluatePier(req: PierRequest, inp: SpotInputs): SpotResult {
  const {at, windAt, common} = base(req, inp);
  const pier = (inp.index.pier ?? []).find(p => p.id === req.place) ?? null;
  const surf = inp.local_surf?.[req.place] ?? null;
  const surfValid = !!surf && typeof surf.source === 'string' && surf.source.trim() !== '' && checkedBy(surf.issued_at, at) && Array.isArray(surf.hours);
  const rules = rulesGate(inp.rules, req.species, req.date, req.mode);
  const s0 = minutes(req.available.start), e0 = minutes(req.available.end);
  // Wave 2 np: read at the structure's nearer forecast point when the day carries it.
  const {point, unknowns: indexed} = readPoint(inp.day, pier?.forecast_point ?? '', pier?.nearer_point, pier?.unknowns ?? []);
  const alerts = alertGate(inp.day, 'coastal', at, s0 === null ? null : epochAt(inp.day, point, s0), e0 === null ? null : epochAt(inp.day, point, e0));
  const structure = pier?.kind === 'pier' ? 'pier' : 'jetty or breakwater';
  // Wave 2 e2: a High Surf Warning closes any structure; on a jetty or breakwater any high surf, beach hazards or coastal
  // flood event does (waves wash over them). A rip current alone does not close a structure.
  const beach = beachGate(inp, req.place, at, s0 === null ? null : epochAt(inp.day, point, s0), e0 === null ? null : epochAt(inp.day, point, e0),
    a => pier?.kind === 'pier' ? a.phenomenon === 'SU' && a.significance === 'W' : ['SU', 'BH', 'CF'].includes(a.phenomenon));
  const acc = accessGate(inp.access, req.place, req.date, [], sunOn(inp.day, point, pier?.centre));
  // Wave 2 rn: a day frozen with rain answers the pier's static rain unknown (a go then names the rain around its window).
  const rainOn = rainKept(inp.day, point);
  const unknowns = uniqBy([...indexed.filter(u => !(rainOn && u.id === 'rain')), ...(surfValid ? [] : [{id: 'local_surf', why: 'no NWS surf zone forecast in force for this structure at the replay time'}]), ...acc.lines, RECHECK]);
  const area = pier?.name ?? req.place;
  const out = (decision: SpotDecision, reasons: string[], extra: Partial<SpotResult> = {}): SpotResult => ({...common, decision,
    instruction: decision === 'go' ? '' : `${decision === 'skip' ? 'Skip' : decision === 'do-not-target' ? 'Do not target' : decision === 'no-call' ? 'No call for' : 'Cannot recommend'} ${req.target} from ${area} on ${req.date}: ${reasons[0]}.`,
    reasons: reasons.slice(0, 3), window: null, where: null, evidence: 'insufficient', unknowns, exposure: null, trip: null, habitat: null, search: null,
    data: dataOf(inp, req.species, req.place, 'coastal', rules.checked, surfValid ? surf : null, beach.check), ...extra});
  if (!pier) return out('cannot-recommend', [NO_PLACE]);
  const notDay = otherDay(inp.day, req) ?? (checkedBy(inp.day.issued_at, at) ? null : 'the frozen forecast was issued after the replay time');
  if (notDay) return out('no-call', [notDay]);
  if (s0 === null || e0 === null || !(req.fish_min > 0) || e0 - s0 < req.fish_min) return out('skip', ['your free time is shorter than your fishing time']);
  const closures = inp.day.closures.places[req.place];
  if (!closures) return out('cannot-recommend', [`this ${structure} has not been screened against the protected-area map`]);
  if (!checkedBy(inp.day.closures.checked_at, at)) return out('cannot-recommend', [CLOSURES_UNCHECKED]);
  // Wave 2 m2: an area whose reviewed record allows this trip's take does not block; a lat-conditioned one needs the whole
  // structure (its centre less its screening radius) north of the line.
  const take = takeSplit(inp, at, req.species, closures, Array.isArray(pier.centre) && Number.isFinite(pier.centre[1]) && Number.isFinite(pier.radius_m) && pier.radius_m >= 0
    ? pier.centre[1] - pier.radius_m / 110_540 : null), blocking = take.blocking;
  if (blocking.some(c => c.how === 'inside')) return out('do-not-target', [`this ${structure} lies inside a marine protected area`]);
  if (rules.closed) return out('do-not-target', [rules.closed]);
  if (acc.stop) return out('cannot-recommend', [acc.stop]);
  const [s1, e1] = acc.open ? [Math.max(s0, acc.open[0]), Math.min(e0, acc.open[1])] : [s0, e0];
  if (e1 - s1 < req.fish_min) return out('skip', [outsideHours(req, acc.open!)]);
  if (pier.listed_closed) return out('skip', [`CDFW lists ${pier.name} as closed`]);
  if (alerts.active) return out('skip', [alerts.active]);
  // Wave 2 sh: a headline counts unless its stated end is at or before the start of the free time.
  const from = epochAt(inp.day, point, s0);
  const warning = surfValid ? surfHeadline(surf, /HIGH SURF WARNING/i, from) : null;
  if (warning) return out('skip', [`the NWS surf zone forecast carries "${warning}": NWS says powerful waves may damage piers and jetties`]);
  const wash = surfValid && pier.kind !== 'pier' ? surfHeadline(surf, /HIGH SURF|BEACH HAZARDS/i, from) : null;
  if (wash) return out('skip', [`the NWS surf zone forecast carries "${wash}": waves can wash over jetties and breakwaters`]);
  if (beach.active) return out('skip', [`${beach.active}: ${pier.kind === 'pier' ? 'NWS says powerful waves may damage piers and jetties' : 'waves can wash over jetties and breakwaters'}`]);
  const pre = [blocking.length ? `this ${structure} touches ${blocking.map(c => c.name).join(', ')}: check where fishing is allowed` : null,
    alerts.unchecked ?? null, beach.unchecked ?? null, rules.missing ?? null].filter((x): x is string => !!x);
  type Cand = {status: Status; why: string[]; s: number; gust?: number; surf?: number; ww?: string};
  const cands: Cand[] = [];
  const cap = capOf(inp);
  let capped = false;
  for (let s = s1; s + req.fish_min <= e1; s += STEP_MIN) {
    if (cands.length >= cap) { capped = true; break; }
    const raw = hoursIn(inp.day, point, s, s + req.fish_min);
    if (!raw) { cands.push({status: 'coverage', why: ['the frozen forecast day does not cover your free time'], s}); continue; }
    // Wave 2 hr: the gust limit reads the higher of GFS and the HRRR run each hour it covers. Wave 2 ec: then the rougher of
    // that and the ECMWF IFS's consistent gust (its waves are not read here: a pier's sea limit is the surf forecast).
    const wc = windCheck(inp.day, point, raw, at, windAt), ec = ecmwfCheck(inp.day, point, wc.hours, at), hours = ec.hours;
    if (hours.some(h => h.gust_kt === null)) { cands.push({status: 'missing', why: ['the forecast has no gust value for part of your free time'], s}); continue; }
    const gust = Math.max(...hours.map(h => h.gust_kt!));
    if (gust > req.max_gust_kt) {
      cands.push({status: 'hazard', why: [`gusts reach ${r1(gust)} kt${ec.model('gust_kt') || wc.model('gust_kt')} by ${hours.find(h => h.gust_kt! > req.max_gust_kt)!.t.slice(11, 16)}, over your ${req.max_gust_kt} kt limit`], s}); continue;
    }
    if (surfValid && beyondCheck(surf, hours)) { cands.push({status: 'coverage', why: [SRF_NOT_YET], s}); continue; }
    const bounds = surfValid ? hours.map(h => surf.hours.find(x => x?.t === h.t) ?? null) : [];
    if (!surfValid || bounds.some(x => !x || typeof x.max_ft !== 'number' || !Number.isFinite(x.max_ft) || x.max_ft < 0)) {
      cands.push({status: 'missing', why: [surfValid ? 'the NWS surf zone forecast in force does not cover your whole free time' : 'no NWS surf zone forecast in force covers this structure: high surf cannot be ruled out'], s}); continue;
    }
    const top = Math.max(...bounds.map(x => x!.max_ft));
    if (pier.kind !== 'pier' && top > req.surf_limit_ft) {
      cands.push({status: 'hazard', why: [`the zone surf forecast reaches ${top} ft, above your ${req.surf_limit_ft} ft limit on a ${pier.kind}`], s}); continue;
    }
    // Wave 2 th: the same issue's thunderstorm line for every hour of the window.
    const th = thunderGate(surf, hours);
    if (th.status === 'hazard' || th.status === 'missing') { cands.push({status: th.status, why: [th.why], s}); continue; }
    cands.push({status: 'pass', why: [], s, gust, surf: top, ww: joinWords(wc.words, ec.wind)});
  }
  const search = {checked: cands.length, cap, complete: !capped};
  // Wave 2 wk: the windows no issued check reaches yet, said only where the windows decide the date (no blocker in pre).
  const uncovered = cands.filter(c => c.status === 'coverage').length, open = uncovered && !pre.length ? {...search, uncovered} : search;
  if (capped) return out('cannot-recommend', [SEARCH_INCOMPLETE(cands.length)], {search});
  const best = cands.sort((a, b) => RANK[a.status] - RANK[b.status] || (a.gust ?? 0) - (b.gust ?? 0) || a.s - b.s)[0];
  if (!best) return out('skip', ['your free time is shorter than your fishing time'], {search});
  if (best.status !== 'pass' || pre.length) {
    // Wave 2 wk: a known blocker (pre) is cannot-recommend whatever the forecast; only an unblocked uncovered window is no call.
    const decision = best.status === 'pass' || (best.status === 'coverage' && pre.length) ? 'cannot-recommend' : DECISION[best.status];
    return out(decision, best.status === 'hazard' ? [...best.why, ...pre] : [...pre, ...best.why], {search: open});
  }
  const end = best.s + req.fish_min;
  // Wave 2 sh: the go names a headline in force over its window, or one the forecast carries that ends before it.
  const goFrom = epochAt(inp.day, point, best.s);
  const advisory = surfHeadline(surf, /HIGH SURF ADVISORY|BEACH HAZARDS/i, goFrom);
  const ended = advisory ? null : (surf?.headlines ?? []).find(h => /HIGH SURF|BEACH HAZARDS/i.test(h) && headlineEnded(h, surf!.issued_at, goFrom)) ?? null;
  const surfWords = advisory ? `no NWS High Surf Warning for this zone; it carries "${advisory}"`
    : ended ? `no NWS high-surf headline in force over your window; the surf forecast's "${ended}" ends before it`
    : 'no NWS high-surf headline for this zone in the surf forecast in force';
  const tw = takeWords(take.allowed, structure);
  const rain = rainOver(inp.day, point, best.s, end);
  const thunder = thunderGate(surf, hoursIn(inp.day, point, best.s, end) ?? []);
  const goUnknowns = [...unknowns, ...(tw ? [tw.unknown] : []), ...(!rain && rainOn ? [RAIN_GAP] : [])];
  const blocked = watchBlock(inp, req.species, req.place);
  if (blocked) return out('cannot-recommend', [blocked], {search});
  return {...out('go', [`gusts up to ${r1(best.gust!)} kt at the ${point} forecast point ${hhmm(best.s)}-${hhmm(end)}${best.ww ?? ''}, under your ${req.max_gust_kt} kt limit`,
    `${surfWords}${thunder.status === 'pass' ? `; ${thunder.why}` : ''}`,
    pier.kind === 'pier' && !pier.licence_notes.length ? LICENCE : `${LICENCE}; ${pier.licence_notes.join('; ') || `CDFW lists this ${pier.kind} as a public pier`}`], {search, unknowns: goUnknowns, ...(rain ? {rain} : {})}),
    instruction: `Fish from ${pier.name} on ${req.date}, ${hhmm(best.s)}-${hhmm(end)} Pacific${tw?.note ?? ''}.`, window: {start: hhmm(best.s), end: hhmm(end)}, where: {area: pier.name}, evidence: 'insufficient'};
}

export const evaluateSpot = (req: SpotRequest, inp: SpotInputs): SpotResult =>
  req.mode === 'shore' ? evaluateShore(req, inp) : req.mode === 'pier' ? evaluatePier(req, inp) : evaluateBoat(req, inp);
