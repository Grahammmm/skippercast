// Fish Brain wave 2 slice e3 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice e): the offshore bar estimate for a
// launch whose harbor entrance is a regulated bar (33 CFR 165.1196: of the spot index's launches, only Morro Bay). It
// reuses the shared screening estimate the Boat brief and the advisor already use (packages/coast/src/bar-conditions.ts
// barHours / crossingCheck, offshore basis, no nearshore site): the frozen day's hourly waves and wind at the launch's
// forecast point, and the frozen tide predictions (catalog/advisor/fish-brain-tides.json, Port San Luis 9412110, the
// region's reference station) for ebb, flood and mid-ebb. Nothing is fetched and no threshold is copied.
//
// It only ever adds a skip: a crossing hour (the departure hour or the return hour) that reads Hazardous makes that trip
// a hazard. It never clears the bar: a trip whose crossings read Caution or No bar flag still needs the Coast Guard bar
// status, which the launch's entrance record names. An estimate, not an official bar report. Early, unproven.
import {barDay, barHours, crossingCheck, entranceFor, type BarHour, type Entrance} from '../../packages/coast/src/bar-conditions.ts';
import type {ForecastHour, TideEvent} from '../../packages/coast/src/types.ts';
import type {DayHour} from './fish-brain-spot.ts';

/** A launch's bar estimate input: the regulated entrance it crosses and the tide predictions read for ebb and flood. */
export interface BarInput {entrance: Entrance; source: string; tides: TideEvent[]}
export interface FrozenTides {version: string; station: {id: string; name: string}; events: {at: string; type: 'H' | 'L'; ft: number}[]}
/** The one crossing reading a trip gets: the worst of its departure and return hours, or unknown when either is missing. */
export interface BarCrossing {band: 'Hazardous' | 'Caution' | 'No bar flag' | 'Unknown'; at: string | null; leg: 'departure' | 'return' | null; reasons: string[]}

/** The spot index's launches that cross a regulated bar, with the bar-conditions entrance key (county, area). */
export const BAR_LAUNCHES: Readonly<Record<string, readonly [string, string]>> = {'morro-bay-public-launch': ['morro-bay', 'morro-bay']};

/** The bar inputs by launch id from the frozen tides file; a launch whose entrance is unknown to bar-conditions is left out. */
export function barInputs(tides: FrozenTides): Record<string, BarInput> {
  const events: TideEvent[] = tides.events.map(e => ({at: e.at, heightFt: e.ft, type: e.type}));
  const out: Record<string, BarInput> = {};
  for (const [launch, [county, area]] of Object.entries(BAR_LAUNCHES)) {
    const entrance = entranceFor(county, area);
    if (entrance) out[launch] = {entrance, tides: events, source: `offshore bar estimate (${tides.station.name} ${tides.station.id} tide predictions, ${tides.version})`};
  }
  return out;
}

/** One frozen-day hour as the bar module reads a forecast hour: total height with the period of its largest part, and the
 *  primary swell separately (for long-period swell). */
export function forecastHour(h: DayHour): ForecastHour {
  const top = [...h.parts].sort((a, b) => b.ft - a.ft)[0], swell = h.parts.find(p => p.kind === 'swell');
  return {at: new Date(h.epoch * 1000).toISOString(), windKnots: h.wind_kt, gustKnots: h.gust_kt, windDirectionDeg: h.wind_from,
    waveFt: h.wave_ft, wavePeriodS: top?.s ?? null, swellFt: swell?.ft ?? null, swellPeriodS: swell?.s ?? null};
}

const RANK = {'No bar flag': 0, Caution: 1, Unknown: 2, Hazardous: 3} as const;
const cache = new WeakMap<DayHour[], WeakMap<BarInput, BarHour[]>>();

/** The bar reading for a trip that crosses out at epoch second `out` and back at `back`, from one forecast point's hours. */
export function crossing(input: BarInput, hours: DayHour[], out: number, back: number): BarCrossing {
  let byInput = cache.get(hours);
  if (!byInput) cache.set(hours, byInput = new WeakMap());
  let read = byInput.get(input);
  if (!read) byInput.set(input, read = barHours({hours: hours.map(forecastHour), site: undefined, entrance: input.entrance, tideEvents: input.tides}));
  const chk = crossingCheck(barDay(input.entrance, read), new Date(out * 1000).toISOString(), new Date(back * 1000).toISOString());
  if (!chk.known) return {band: 'Unknown', at: null, leg: null, reasons: ['no forecast hour at a crossing']};
  const legs = [['departure', chk.departure!], ['return', chk.return!]] as const;
  const [leg, h] = legs.reduce((a, b) => RANK[b[1].band] > RANK[a[1].band] ? b : a);
  return {band: h.band, at: h.at, leg, reasons: h.reasons};
}
