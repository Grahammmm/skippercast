// Public planning only. The calendar and eligibility checks stay with the
// pages. One shared scoring function owns the weights and the hour math.
import {fishingHour, weights, type FishingInput} from '../../../web/fishing-score.ts';
import {fishingSeason} from './fishing-season.ts';
import type {portWeather} from './port-weather.ts';

export const FISHING_MODES = ['boat', 'shore', 'pier', 'kayak'] as const;
export type Mode = typeof FISHING_MODES[number];
const style = {boat: 'Boat', shore: 'Shore', pier: 'Pier', kayak: 'Kayak'} as const;
interface Context {
  id: string; date: string; sunrise: Date | null; sunset: Date | null; weather: Awaited<ReturnType<typeof portWeather>>;
}
interface Target {key: string; age?: number}

type FishingLimit = 'alert' | 'readings' | 'thunder' | 'entrance' | 'rough' | 'visibility';

/** The natural top of the scale isn't a weather limit. */
export function bindingFishingLimit(beforeCap: number, cap: number, cause: FishingLimit): FishingLimit | null {
  return cap < 10 && beforeCap > cap ? cause : null;
}

export function fishingOutlook(ctx: Context, mode: Mode, target?: Target) {
  const {id, date, weather, sunrise, sunset} = ctx;
  const shore = mode === 'pier' || mode === 'shore';
  const season = fishingSeason(date, target?.key, id, shore);
  // This verified boat summary is assembled now, with age in whole days.
  // Presence alone is the smaller positive signal. Never backfill a past
  // hour, rate the quality of a trip or transfer the signal to other modes.
  const now = weather.now / 1000, age = target?.age;
  const input: FishingInput = {
    mode: style[mode], now, base: season.points, target: target?.key,
    sun: sunrise && sunset ? [+sunrise / 1000, +sunset / 1000] : null,
    turns: weather.turns,
    report: mode === 'boat' && age !== undefined && age >= 0 && age < weights.reportDays
      ? {mode: 'Boat', approved: true, aggregate: true, signal: 'fair', posted: now, observed: now - age * 86400} : null,
  };
  const warnings = weather.warnings.map(w => ({name: w.event}));
  const stormAlert = warnings.some(w => /gale|storm|hurricane/i.test(w.name));
  const storm = weather.thunder || stormAlert;
  const entrance = !shore && weather.barAt !== undefined;
  // A missing reading counts as the worst it could be, as in the guest app. Otherwise a day with no forecast scores
  // higher than the same day with rough seas in it. The day-wide limits below need every hour still to come.
  const rest = weather.hourly.filter(h => weather.next && h.at >= weather.next.from);
  const stormUnread = rest.some(h => h.unread.sky);
  const entranceUnread = !shore && weather.regulated && rest.some(h => h.unread.wind || h.unread.height || h.unread.period);
  const rideUnread = (at: number) => weather.blocks.some(b => at >= b.from && at <= b.to &&
    weather.hourly.some(h => h.at >= b.from && h.at <= b.to && (h.unread.wind || h.unread.height || h.unread.period)));
  const hours = weather.hourly.map(h => {
    const result = fishingHour(input, {recent: weather.modelState === 'fresh', checked: weather.checked,
      warnings, rows: [h.sample], longSeaAt: h.longSea ? h.at / 1000 : undefined}, h.at / 1000);
    // No local surf forecast exists for shore and pier, so nothing went missing there.
    const {unread} = h, gap = (unread.wind ? weights.windPoints : 0) + (result.visibility ? 0 : weights.visibilityPoints[0]!) +
      (shore ? 0 : (unread.height ? weights.seaPoints : 0) + (unread.height || unread.period ? weights.longSwellPoints : 0));
    const penalty = Math.min(weights.penaltyMax, result.cost + gap);
    // Local vetoes can only lower the shared result. A code for fog
    // cannot tell us a distance, and offshore waves are not local surf.
    const localCap = storm || h.thunder || stormUnread || unread.sky ? weights.warningCap :
      entrance || h.rough || h.fog || entranceUnread || rideUnread(h.at) ? weights.advisoryCap :
      h.limited || h.comfort === null ? weights.unknownCap : 10;
    const cap = Math.min(result.cap, localCap);
    const beforeCap = result.base + result.tide + result.light + result.reports - penalty;
    const value = Math.max(0, Math.min(cap, beforeCap));
    const limit = bindingFishingLimit(beforeCap, cap, result.cap <= localCap ? (result.alert ? 'alert' : 'readings') :
      localCap === weights.warningCap ? (stormAlert ? 'alert' : storm || h.thunder ? 'thunder' : 'readings') :
      localCap === weights.advisoryCap ? (entrance ? 'entrance' : h.rough ? 'rough' : h.fog ? 'visibility' : 'readings') : 'readings');
    const drivers = {...result.drivers, readings: result.drivers.readings || (gap > 0 && result.cost < weights.penaltyMax)};
    return {at: h.at, value: Math.round(value * 10) / 10, light: result.light, water: result.tide,
      penalty, recent: result.reports, cap, limit, drivers, tide: result.hasTide, partial: result.partial || stormUnread || entranceUnread || rideUnread(h.at)};
  });
  // Use the lower hour in the two-hour facts block. After 6 pm keep a
  // dated summary of the last block, never a new trip suggestion.
  const block = weather.next ?? weather.blocks.at(-1)!;
  const pair = hours.filter(h => h.at >= block.from && h.at <= block.to);
  const used = pair.reduce((a, b) => b.value < a.value ? b : a);
  return {mode, season, recent: used.recent, hours, used, value: Math.round(used.value)};
}
