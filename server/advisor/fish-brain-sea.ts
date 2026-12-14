// Fish Brain wave 2 rs (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice rs; DESIGN-BRAIN step 4: "The daily result
// remains available for every region/target/mode even when there is no trip"): every door region's sea where a boat leaves
// from, today and tomorrow, with no fishing place. It is the existing reference-boat sea call (score/safety.ts safetyCalls,
// the one get_best_bets and the FB01 card use) run on one point only: the forecast point of each home port in the region
// (catalog/home-ports.json), or for a region with no home port its own forecast point (the door's), said so.
//  - small_boat: go names the point's comfort and hours; no-go names the NWS alert or the rough seas; no-call says why.
//  - charter: the captain decides, with the boat reading as `sea`; kayak: a boat no-go is a kayak no-go, otherwise not
//    cleared (no checked kayak limits here); shore and pier: not cleared (boat seas are not the beach, rocks or pier).
//  - spearfishing has no checked limits at all: not cleared, its own reason.
// Not the fishing grounds, not the harbor bar and not a trip call: the FB01 card (Morro Bay, Avila) also needs the reef
// grounds open, so the two can differ and the scope line says so. Alerts are as of the daily feed's NWS check, for every
// zone of the region (coastal and outer waters), as the boat call reads them. Pure: no I/O, no clock. Early, unproven.
import {PORT_IDS, portForecastPoint, portName, portRegion} from './links.ts';
import {forecastPointsMatch} from './answers/conditions.ts';
import {forecastClock} from './answers/forecast-clock.ts';
import {addDays} from './answers/time.ts';
import {scoresFromCatalog} from './score/best-bets.ts';
import {ANGLER_TYPES, safetyCalls, type AnglerType, type SafetyDay} from './score/safety.ts';
import type {Region} from '../types.ts';

export const REGION_SEA_VERSION = 'rs-region-sea-v1';
export const SEA_SCOPE = 'The sea where a boat leaves from, for a mid-size center console: wind and seas (GFS, GFS-Wave) at the harbor\'s forecast point and the NWS marine alerts for the region\'s zones. Not the fishing grounds, not the harbor bar and not a trip call; recheck the alerts before leaving.';
export const NO_HOME_PORT = 'no reviewed home port here, so the area\'s own forecast point stands in for the harbor';
export const SPEAR_NOT_CLEARED = 'no checked safety limits for spearfishing or freediving yet (visibility, surge), so this is not a go';
/** The catalog's ways of fishing (audience-playbook.json modes) to the sea call's angler types; spear has none. */
export const MODE_ANGLER: Readonly<Record<string, AnglerType | null>> = Object.freeze({private_boat: 'small_boat', charter: 'charter',
  kayak: 'kayak', shore: 'shore', pier: 'shore', spear: null});
/** The days the answer covers: the door date and the next. */
export const SEA_DAYS = 2;

export interface SeaDeparture {
  from: string; kind: 'harbor' | 'forecast point'; point: {id: string; name: string};
  /** NO_HOME_PORT for a forecast point standing in for a harbor; else null. */
  note: string | null;
  /** One call per date per angler type; empty with `missing` when this point cannot be rated. */
  calls: Record<AnglerType, SafetyDay[]>; missing: string | null;
}
export interface RegionSea {
  version: string; label: 'early, unproven'; scope: string; dates: string[]; forecast_issued: string | null;
  forecast_age_hours: number | null; advisories_checked: boolean; zones: string[]; departures: SeaDeparture[];
  modes: Readonly<Record<string, AnglerType | null>>; not_cleared: {spear: string};
  /** Why no departure could be rated at all (no forecast feed, another region's feed, an unusable run); else null. */
  missing: string | null;
}

const empty = (): Record<AnglerType, SafetyDay[]> => Object.fromEntries(ANGLER_TYPES.map(a => [a, []])) as unknown as Record<AnglerType, SafetyDay[]>;

/**
 * The sea from each departure of one door region for `date` (the door's local date) and the next day. `release` is the
 * region's manifest (regions/<id>/region.json), `intel` and `daily` its published forecast and daily feeds as the door read
 * them (null: unreadable), `regionId`/`regionName` the door region and `fallback` its own forecast point.
 */
export function regionSea(input: {regionId: string; regionName: string; fallback: {id: string; name: string} | null; release: Region | null;
    intel: unknown; daily: unknown; date: string; now: number}): RegionSea {
  const {regionId, regionName, fallback, release, intel, daily, date, now} = input;
  const dates = Array.from({length: SEA_DAYS}, (_, i) => addDays(date, i));
  const ports = [...PORT_IDS].filter(p => portRegion(p) === regionId && portForecastPoint(p));
  const pointName = (id: string) => release?.forecast_points.find(p => p.id === id)?.name ?? (fallback?.id === id ? fallback.name : id);
  const wanted: Omit<SeaDeparture, 'calls' | 'missing'>[] = ports.length
    ? ports.map(p => ({from: portName(p) ?? p, kind: 'harbor' as const, point: {id: portForecastPoint(p)!, name: pointName(portForecastPoint(p)!)}, note: null}))
    : fallback ? [{from: fallback.name, kind: 'forecast point' as const, point: {id: fallback.id, name: pointName(fallback.id)}, note: NO_HOME_PORT}] : [];
  const zones = release ? [...new Set(Object.values(release.marine_zones ?? {}))] : [];
  const clock = intel ? forecastClock(intel, now) : null;
  const run = (intel as {completed_at?: unknown} | null)?.completed_at;
  const head = {version: REGION_SEA_VERSION, label: 'early, unproven' as const, scope: SEA_SCOPE, dates, zones, modes: MODE_ANGLER,
    not_cleared: {spear: SPEAR_NOT_CLEARED}, forecast_issued: typeof run === 'string' ? run : null, forecast_age_hours: clock?.ageHours ?? null};
  const none = (why: string): RegionSea => ({...head, advisories_checked: false, missing: why,
    departures: wanted.map(d => ({...d, calls: empty(), missing: why}))});
  if (!release) return none(`no regional release for ${regionName}`);
  if (!intel) return none(`no readable forecast feed for ${regionName}`);
  if ((intel as {region_id?: unknown}).region_id !== release.id || !forecastPointsMatch(intel as never, release)) return none(`the ${regionName} forecast locations do not match this regional release`);
  if (clock!.state === 'unusable') return none('the forecast run is too old or its run time cannot be read');
  if (!wanted.length) return none(`no forecast point for ${regionName}`);
  let checked = false;
  const departures = wanted.map((d): SeaDeparture => {
    if (!release.forecast_points.some(p => p.id === d.point.id)) return {...d, calls: empty(), missing: `the ${regionName} forecast has no point for ${d.from}`};
    // One "ground" at the departure point itself: the boat call then reads only the coast the boat leaves from.
    const file = scoresFromCatalog({region: release, intel, daily, dates, now,
      grounds: [{name: d.point.name, ground_id: `departure:${d.point.id}`, point: d.point.id, habitat: {value: null, evidence: 'Insufficient', reasons: []}}]});
    checked = file.advisories_checked;
    const calls = Object.fromEntries(ANGLER_TYPES.map(a => [a, safetyCalls(file, dates, a, d.point.id, {now, tz: release.timezone})])) as unknown as Record<AnglerType, SafetyDay[]>;
    return {...d, calls, missing: null};
  });
  return {...head, advisories_checked: checked, departures, missing: null};
}
