// Fish Brain FB03 session-only trip controls (specs 014 FB03 r2, DESIGN-BRAIN.md "For this trip"; AGE-2152). The angler's
// limits for one trip: where they start (a public foot entrance, launch or charter port), the destination they prefer, their
// free time, reach, tackle and exposure limits, and for a boat its craft, speed, range, fuel, reserve and burn. Each mode shows
// only the fields a spot evaluator (FB04) can use to change its answer; an essential field left empty means "ask, or no trip",
// never a default vessel, speed or range. The admin page keeps the values in memory for the visit: no profile store, nothing in
// a URL, request, log or cache. Validation only: whether a destination fits the fuel, range or return is FB04's job. Pure.

export type TripModeId = 'charter' | 'private_boat' | 'kayak' | 'shore' | 'pier' | 'spear';
export type TripFieldKind = 'place' | 'choice' | 'number' | 'time';
/** Where a place field takes its options from: the catalog block's `places` lists (fish-brain-catalog.ts). */
export type PlaceList = 'entrances' | 'launches' | 'ports' | 'destinations';

export interface TripField {
  id: string; label: string; kind: TripFieldKind; unit?: string; min?: number; max?: number; step?: number;
  places?: PlaceList; options?: readonly {id: string; label: string}[];
  /** What this field can change in the answer (shown as the field's hint). */
  changes: string;
}

const yesNo = [{id: 'yes', label: 'Yes'}, {id: 'no', label: 'No'}] as const;
const must = [{id: 'preference', label: 'A preference'}, {id: 'must', label: 'A must'}] as const;
const tackle = [{id: 'light', label: 'Light'}, {id: 'medium', label: 'Medium'}, {id: 'heavy', label: 'Heavy / bottom'}] as const;
const craft = [
  {id: 'skiff', label: 'Open skiff'}, {id: 'center-console', label: 'Center console'}, {id: 'cabin', label: 'Cabin boat'},
  {id: 'inflatable', label: 'Inflatable'}, {id: 'other', label: 'Other'},
] as const;

/** Every trip field once; TRIP_MODE_FIELDS picks a mode's subset. */
export const TRIP_FIELDS: Readonly<Record<string, TripField>> = Object.freeze({
  entrance: {id: 'entrance', label: 'Public entrance', kind: 'place', places: 'entrances', changes: 'which beach, pier or rocks you can reach on foot'},
  launch: {id: 'launch', label: 'Launch', kind: 'place', places: 'launches', changes: 'where the trip starts and must return'},
  port: {id: 'port', label: 'Departure port', kind: 'place', places: 'ports', changes: 'which scheduled trips you can join'},
  destination: {id: 'destination', label: 'Destination', kind: 'place', places: 'destinations', changes: 'the area searched first'},
  destination_is: {id: 'destination_is', label: 'That destination is', kind: 'choice', options: must,
    changes: 'a must gives no trip rather than a nearer place; a preference lets a nearer place win, with the reason'},
  dry_sand: {id: 'dry_sand', label: 'Stay on dry sand', kind: 'choice', options: yesNo, changes: 'whether wet rocks, reefs and wading spots count'},
  start: {id: 'start', label: 'Free from', kind: 'time', changes: 'the window searched'},
  end: {id: 'end', label: 'Back by', kind: 'time', changes: 'the window searched and the return'},
  reach_min: {id: 'reach_min', label: 'Walk at most', kind: 'number', unit: 'min', min: 0, max: 240, step: 5, changes: 'how far from the entrance'},
  tackle: {id: 'tackle', label: 'Tackle', kind: 'choice', options: tackle, changes: 'which depth and habitat your gear can fish'},
  max_wave_ft: {id: 'max_wave_ft', label: 'Highest surf or seas you accept', kind: 'number', unit: 'ft', min: 0, max: 30, step: 0.5,
    changes: 'exposed places drop out above it'},
  min_period_s: {id: 'min_period_s', label: 'Shortest wave period you accept', kind: 'number', unit: 's', min: 0, max: 30, step: 1,
    changes: 'short, steep seas rule a place out even when they are low'},
  max_wind_kt: {id: 'max_wind_kt', label: 'Strongest wind or gust you accept', kind: 'number', unit: 'kt', min: 0, max: 60, step: 1,
    changes: 'open water and the return drop out above it'},
  max_current_kt: {id: 'max_current_kt', label: 'Strongest current you accept', kind: 'number', unit: 'kt', min: 0, max: 10, step: 0.5,
    changes: 'entrances and legs against the current'},
  craft_type: {id: 'craft_type', label: 'Craft', kind: 'choice', options: craft, changes: 'passage limits for its type'},
  length_ft: {id: 'length_ft', label: 'Length', kind: 'number', unit: 'ft', min: 6, max: 80, step: 1,
    changes: 'passage limits by size (length alone is not seaworthiness)'},
  speed_kt: {id: 'speed_kt', label: 'Loaded cruise speed (conservative)', kind: 'number', unit: 'kt', min: 1, max: 60, step: 0.5,
    changes: 'how far you get in your time'},
  range_nmi: {id: 'range_nmi', label: 'Round-trip range', kind: 'number', unit: 'nmi', min: 0, max: 400, step: 1, changes: 'how far out and back'},
  fuel_gal: {id: 'fuel_gal', label: 'Fuel aboard', kind: 'number', unit: 'gal', min: 0, max: 1000, step: 1, changes: 'how far out and back'},
  reserve_gal: {id: 'reserve_gal', label: 'Reserve to keep', kind: 'number', unit: 'gal', min: 0, max: 1000, step: 1, changes: 'fuel you never spend'},
  burn_gph: {id: 'burn_gph', label: 'Fuel burn at cruise (conservative)', kind: 'number', unit: 'gal/h', min: 0, max: 200, step: 0.5,
    changes: 'how far out and back'},
  fish_min: {id: 'fish_min', label: 'Time fishing at least', kind: 'number', unit: 'min', min: 0, max: 720, step: 15, changes: 'farther places need more of your time'},
  paddle_kt: {id: 'paddle_kt', label: 'Paddle speed (conservative)', kind: 'number', unit: 'kt', min: 0.5, max: 8, step: 0.5,
    changes: 'how far you get and back against wind and current'},
});

/** A mode's fields, in the order the page asks them, and which of them are essential (empty: ask, or no trip). */
export const TRIP_MODE_FIELDS: Readonly<Record<TripModeId, {fields: readonly string[]; essential: readonly string[]}>> = Object.freeze({
  shore: {fields: ['entrance', 'dry_sand', 'start', 'end', 'reach_min', 'tackle', 'max_wave_ft', 'min_period_s', 'max_wind_kt'],
    essential: ['entrance', 'dry_sand', 'start', 'end']},
  pier: {fields: ['entrance', 'start', 'end', 'tackle', 'max_wave_ft', 'max_wind_kt'], essential: ['entrance', 'start', 'end']},
  spear: {fields: ['entrance', 'start', 'end', 'reach_min', 'max_wave_ft', 'min_period_s', 'max_wind_kt', 'max_current_kt'],
    essential: ['entrance', 'start', 'end', 'max_wave_ft']},
  kayak: {fields: ['launch', 'destination', 'destination_is', 'start', 'end', 'paddle_kt', 'range_nmi', 'fish_min', 'tackle',
    'max_wave_ft', 'min_period_s', 'max_wind_kt', 'max_current_kt'],
  essential: ['launch', 'start', 'end', 'paddle_kt', 'range_nmi', 'max_wave_ft', 'max_wind_kt']},
  private_boat: {fields: ['launch', 'destination', 'destination_is', 'start', 'end', 'craft_type', 'length_ft', 'speed_kt', 'range_nmi',
    'fuel_gal', 'reserve_gal', 'burn_gph', 'fish_min', 'tackle', 'max_wave_ft', 'min_period_s', 'max_wind_kt', 'max_current_kt'],
  essential: ['launch', 'start', 'end', 'craft_type', 'speed_kt', 'range_nmi', 'fuel_gal', 'reserve_gal', 'burn_gph', 'max_wave_ft',
    'min_period_s', 'max_wind_kt']},
  charter: {fields: ['port', 'start', 'end'], essential: ['port', 'start', 'end']},
});

export const isTripMode = (id: string): id is TripModeId => Object.hasOwn(TRIP_MODE_FIELDS, id);

/** The fields shown for a mode; an unknown mode shows none (no profile, no call). */
export function tripFieldsFor(modeId: string): TripField[] {
  return isTripMode(modeId) ? TRIP_MODE_FIELDS[modeId].fields.map(id => TRIP_FIELDS[id]!) : [];
}

export type TripValue = string | number;
export interface TripRead {
  mode: string;
  /** The fields given, parsed (numbers as numbers, times as HH:MM); only this mode's fields, nothing else kept. */
  values: Record<string, TripValue>;
  /** Essential fields still empty: the evaluator asks for them or gives no trip. */
  needed: {id: string; label: string}[];
  /** Values that rule a trip out or are not usable, in words. */
  problems: {id: string; why: string}[];
  ready: boolean;
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutes = (t: string): number => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/**
 * Reads one mode's raw form values. Never fills a default: an empty field is absent. A number out of its range, an unknown
 * choice or place, "back by" not after "free from" (same day), or a reserve that leaves no fuel to spend is a problem; an
 * empty essential field is needed. `places` holds the ids the catalog offers for each place list.
 */
export function readTrip(modeId: string, raw: Record<string, string | undefined>, places: Partial<Record<PlaceList, readonly string[]>> = {}): TripRead {
  const values: Record<string, TripValue> = {}, problems: TripRead['problems'] = [];
  if (!isTripMode(modeId)) return {mode: modeId, values, needed: [], problems: [{id: 'mode', why: `no trip profile for ${modeId}`}], ready: false};
  for (const f of tripFieldsFor(modeId)) {
    const text = (raw[f.id] ?? '').trim();
    if (!text) continue;
    if (f.kind === 'number') {
      const n = Number(text);
      if (!Number.isFinite(n) || (f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) {
        problems.push({id: f.id, why: `${f.label}: enter ${f.min}–${f.max} ${f.unit ?? ''}`.trim()});
      } else values[f.id] = n;
    } else if (f.kind === 'time') {
      if (TIME.test(text)) values[f.id] = text; else problems.push({id: f.id, why: `${f.label}: enter a time as HH:MM`});
    } else if (f.kind === 'choice') {
      if (f.options!.some(o => o.id === text)) values[f.id] = text; else problems.push({id: f.id, why: `${f.label}: not one of the choices`});
    } else if ((places[f.places!] ?? []).includes(text)) values[f.id] = text;
    else problems.push({id: f.id, why: `${f.label}: not a reviewed public place for this area`});
  }
  if (typeof values.start === 'string' && typeof values.end === 'string' && minutes(values.end) <= minutes(values.start)) {
    problems.push({id: 'end', why: 'Back by is not after Free from: no trip fits'});
  }
  if (typeof values.fuel_gal === 'number' && typeof values.reserve_gal === 'number' && values.reserve_gal >= values.fuel_gal) {
    problems.push({id: 'reserve_gal', why: 'The reserve keeps all the fuel aboard: no boat trip'});
  }
  if (typeof values.fish_min === 'number' && typeof values.start === 'string' && typeof values.end === 'string'
    && minutes(values.end) > minutes(values.start) && values.fish_min > minutes(values.end) - minutes(values.start)) {
    problems.push({id: 'fish_min', why: 'More fishing time than the time you are free: no trip fits'});
  }
  const bad = new Set(problems.map(p => p.id));
  const needed = TRIP_MODE_FIELDS[modeId].essential.filter(id => values[id] === undefined && !bad.has(id))
    .map(id => ({id, label: TRIP_FIELDS[id]!.label}));
  return {mode: modeId, values, needed, problems, ready: needed.length === 0 && problems.length === 0};
}
