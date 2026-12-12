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
  const storm = weather.thunder || warnings.some(w => /gale|storm|hurricane/i.test(w.name));
  const entrance = !shore && weather.barAt !== undefined;
  const hours = weather.hourly.map(h => {
    const result = fishingHour(input, {recent: weather.modelState === 'fresh', checked: weather.checked,
      warnings, rows: [h.sample]}, h.at / 1000);
    // Local vetoes can only lower the shared result. A code for fog
    // cannot tell us a distance, and offshore waves are not local surf.
    const cap = Math.min(result.cap, storm || h.thunder ? weights.warningCap :
      entrance || h.rough || h.fog ? weights.advisoryCap :
      h.limited || h.comfort === null ? weights.unknownCap : 10);
    return {at: h.at, value: Math.min(cap, result.score), light: result.light, water: result.tide,
      penalty: result.cost, recent: result.reports, cap, tide: result.hasTide, partial: result.partial};
  });
  // Use the lower hour in the two-hour facts block. After 6 pm keep a
  // dated summary of the last block, never a new trip suggestion.
  const block = weather.next ?? weather.blocks.at(-1)!;
  const pair = hours.filter(h => h.at >= block.from && h.at <= block.to);
  const used = pair.reduce((a, b) => b.value < a.value ? b : a);
  return {mode, season, recent: used.recent, hours, used, value: Math.round(used.value)};
}
