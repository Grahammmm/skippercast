// Fish Brain FB04 r2 (specs 014 FB04, AGE-2155): the admin's private spot card for the first trial. Three fixed requests on
// the one frozen as-issued day (catalog/advisor/fish-brain-day.json) against the public place index
// (catalog/advisor/fish-brain-spots.json): surfperch from Cayucos Beach (behind Point Estero) and from Morro Strand (open),
// and the design's Port San Luis skiff. Each answer is evaluated as of the day's `as_of` (the latest of the forecast issue
// and the day's alert and closure checks, so no check is from the replay's future); the card's `served_at` is when it was
// read. The rules input is the rules table's answer for the trip date (answers/rules.ts lookupRules, the read
// get_best_bets makes), read when served; a failed read is no rules (no go). No reviewed harbor-entrance record exists for
// Port San Luis yet, so the skiff fails closed (cannot recommend) until one is reviewed.
// Served only to the signed-in admin (routes/admin.ts /api/admin/fish-brain/spot), private, no-store. Early, unproven.
import {fishBrainDay, fishBrainHabitat, fishBrainSpots} from './data/catalog.ts';
import {lookupRules} from './answers/rules.ts';
import {speciesLegal} from './score/legal.ts';
import {evaluateSpot, SPOT_LABEL, SPOT_RECIPE, type FrozenDay, type HabitatIndex, type SpotIndex, type SpotRequest, type SpotResult, type SpotRules} from './fish-brain-spot.ts';
import {FISH_BRAIN_CACHE} from './fish-brain-cache.ts';

const DAY = fishBrainDay as unknown as FrozenDay;
const INDEX = fishBrainSpots as unknown as SpotIndex;
/** FB06 (AGE-2296): the dated habitat index; each answer shows its place's measured and not-measured layers. */
export const HABITAT = fishBrainHabitat as unknown as HabitatIndex;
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
];

export interface SpotCard {
  label: typeof SPOT_LABEL; recipe: string; frozen_day: string; issued_at: string; as_of: string; served_at: string; spots_as_of: string | null;
  answers: {id: string; title: string; request: SpotRequest; result: SpotResult}[];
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

export async function fishBrainSpotCard(db: D1Database | null | undefined, now: number): Promise<SpotCard> {
  const rules = await spotRules(db, now);
  return {label: SPOT_LABEL, recipe: SPOT_RECIPE, frozen_day: DAY.date, issued_at: DAY.issued_at, as_of: DAY.as_of ?? DAY.issued_at, served_at: new Date(now).toISOString(),
    spots_as_of: INDEX.as_of, answers: SPOT_PRESETS.map(p => ({...p, result: evaluateSpot(p.request, {index: INDEX, day: DAY, rules, habitat: HABITAT, cache: FISH_BRAIN_CACHE})}))};
}
