// Kept in the lazy alerts body: the brief need not load the form or the planner's alert code.
import {dateRange, validAlertDate, type RegionAlerts} from '../alerts.ts';
import type {BriefAlertSeed} from '../brief-alerts.ts';
import type {StringId} from '../i18n.ts';
import {nearestArea} from '../planner-alerts.ts';
import {isOvernight, waters, type DraftField} from '../trip-form.ts';

const HOUR = 3600000, DAY = 24 * HOUR;

function windowHours(seed: BriefAlertSeed, timeZone: string): [number, number] | null {
  const {start, end, date} = seed;
  if (![start, end].every(at => Number.isFinite(new Date(at).getTime()) && at % 1000 === 0)) return null;
  const clock = new Intl.DateTimeFormat('en-CA', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
  // Represent local clock readings as UTC numbers for comparison only, not as instants to save.
  const wall = (at: number) => {
    const {year, month, day, hour, minute, second} = Object.fromEntries(clock.formatToParts(at).map(p => [p.type, p.value]));
    return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  };
  const midnight = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return null;
  const a = wall(start), b = wall(end), from = (a - midnight) / HOUR, until = (b - midnight) / HOUR;
  if (!Number.isInteger(from) || !Number.isInteger(until) || from < 0 || until > 23 || from >= until || b - a !== end - start) return null;
  // Even when the elapsed span is right, an endpoint in a repeated hour cannot name which occurrence to watch.
  const repeated = (at: number, local: number) => [at - DAY, at + DAY].some(sample => {
    const other = local - (wall(sample) - sample);
    return other !== at && wall(other) === local;
  });
  return repeated(start, a) || repeated(end, b) ? null : [from, until];
}

/** The planner's trip as the form has it: everything it asks that the planner knows. The ramp and the boat's length stay open; the limits are those he saved as his own. */
export function plannedPrefill(planned: Record<string, unknown>, profile: BriefAlertSeed['profile'], region: RegionAlerts) {
  const known = waters(region).some(p => p.id === planned.point), fields: Partial<Record<DraftField, string | number>> = {travel_mode: profile === 'spear' ? 'dive' : profile, point: known ? String(planned.point) : '', start_hour: Number(planned.start_hour), end_hour: Number(planned.end_hour)};
  for (const key of ['wind_limit', 'gust_limit', 'sea_limit'] as const) if (typeof planned[key] === 'number') fields[key] = planned[key];
  return {date: String(planned.date), fields, notes: (known ? [] : ['alerts.prefill.area']) as StringId[]};
}
/** What the form can't show of it goes along with its request: the stops, legs and targets, with the hours that stand in the form. */
export function withPlan<T extends object>(trip: T & {species?: unknown; start_hour?: unknown; end_hour?: unknown; travel_mode?: unknown}, planned: Record<string, unknown> | null) {
  if (!planned) return trip;
  const start = Number(trip.start_hour), end = Number(trip.end_hour), night = isOvernight({travel_mode: String(trip.travel_mode), start_hour: start, end_hour: end}), clock = (hour: number) => `${String(hour).padStart(2, '0')}:00`;
  return {...trip, targets: [trip.species], plan: {...planned.plan as object, window: night ? {depart: null, return_by: null, hours: []} : {depart: clock(start), return_by: clock(end), hours: Array.from({length: end - start}, (_, i) => start + i)}}};
}

/** Project against the region and clock the sheet actually loaded. Missing fields remain honest blanks, and limits always do: they are the skipper's to type. */
export function briefAlertPrefill(seed: BriefAlertSeed, region: RegionAlerts, now = Date.now()) {
  const date = validAlertDate(seed.date, dateRange(region.timezone, now)) ? seed.date : '';
  const hours = windowHours(seed, region.timezone);
  const forecast_points = waters(region).flatMap(p =>
    typeof p?.latitude === 'number' && typeof p.longitude === 'number' ? [{...p, latitude: p.latitude, longitude: p.longitude}] : []);
  const point = (seed.port ? nearestArea({...region, forecast_points}, seed.port)?.id : null) ?? '';
  const fields: Partial<Record<DraftField, string | number>> = {travel_mode: seed.profile === 'spear' ? 'dive' : seed.profile, point, start_hour: hours?.[0] ?? '', end_hour: hours?.[1] ?? ''};
  const notes: StringId[] = [];
  if (!date) notes.push('alerts.problem.date');
  if (!point) notes.push('alerts.prefill.area');
  if (!hours) notes.push('alerts.prefill.hours');
  return {date, fields, notes};
}
