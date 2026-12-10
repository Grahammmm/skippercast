// Fish Brain wave 2 slice e5 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice e): a launch's open-harbor exposure.
// Port San Luis has no regulated bar, so its entrance record is reviewed not applicable (33 CFR 165.1196(a)); but no bar is
// not no hazard. U.S. Coast Pilot 7 ch. 6 para (35): "All anchorages are exposed to weather from the south and southeast,
// which causes heavy swells." Port San Luis Harbor District Code 16.410: "the breakwater offers no protection from the strong
// winds and swells that result from southerly winter storms, which can produce wind speeds of 15 -55 mph out of the south and
// generate 8'-10' breaking waves throughout the mooring field."
//
// A reviewed exposure record (catalog/advisor/fish-brain-launches.json `exposure`) names the open sector (degrees true the
// wind or waves come FROM) and the storm marks those sources give: sustained wind from the sector at the low end of the
// District's storm range, and a wave train from the sector as high as the breaking waves it names. Over every forecast hour
// of the trip (the angler launches into and returns through the harbor), either mark is a skip, whatever the angler's own
// gust and wave limits. It only ever adds a skip or an unknown: below the marks, a material wave train from the open
// sector is named as an unknown with where to ask, since no source publishes a safe height. Fails closed: a record reviewed
// after the replay time, a trip hour with no wind speed or direction, or a trip hour whose forecast does not give one of
// its wave trains (swell, secondary swell, wind sea) while its total seas reach the wave mark, cannot be recommended; such
// an hour under the mark, with total seas of a foot or more, is named as an unknown (the missing train may come from the
// open side, up to the total). Not a navigation clearance. Early, unproven.
import type {DayHour, Unknown} from './fish-brain-spot.ts';

/** A launch's reviewed open-harbor exposure: the open sector [from, to] in degrees true (clockwise), the storm marks, the
 *  sources' words and where the angler asks about conditions in the harbor. */
export interface HarborExposure {
  source: string; reviewed_at: string; open_from_deg: [number, number]; storm_wind_kt: number; storm_wave_ft: number; how_to_check: string;
}
export interface HarborReading {status: 'pass' | 'hazard' | 'missing'; why: string[]; unknown: Unknown | null}

/** A wave train under this height is not named (the evaluator's MATERIAL_FT). */
const MATERIAL_FT = 1;
/** The wave trains the day freeze keeps for every hour (scripts/advisor/freeze-fish-brain-day.mjs). An hour's parts list
 *  without one of them is a train the forecast did not give. */
export const WAVE_KINDS = ['swell', 'secondary swell', 'wind sea'] as const;
const r1 = (x: number) => Math.round(x * 10) / 10;
/** True when a direction (degrees true, FROM) lies in the clockwise sector [a, b]. */
export function inSector(deg: number, [a, b]: [number, number]): boolean {
  const d = ((deg % 360) + 360) % 360, lo = ((a % 360) + 360) % 360, hi = ((b % 360) + 360) % 360;
  return lo <= hi ? d >= lo && d <= hi : d >= lo || d <= hi;
}
const clock = (h: DayHour) => h.t.slice(11, 16);

/** The exposure reading for a trip over its forecast hours, as of the replay time `at` (epoch ms). */
export function harborExposure(x: HarborExposure, hours: DayHour[], at: number, launchName: string): HarborReading {
  const reviewed = Date.parse(x.reviewed_at);
  if (!(typeof x.source === 'string' && x.source.trim()) || !Number.isFinite(reviewed) || reviewed > at)
    return {status: 'missing', why: [`the open-harbor exposure review for ${launchName} is missing or dated after the replay time`], unknown: null};
  if (!hours.length || hours.some(h => h.wind_kt === null || h.wind_from === null))
    return {status: 'missing', why: [`the forecast has no wind speed or direction for part of your trip, so ${launchName}'s exposure to south and southeast weather could not be checked`], unknown: null};
  const open = (deg: number) => inSector(deg, x.open_from_deg);
  const wind = hours.find(h => open(h.wind_from!) && h.wind_kt! >= x.storm_wind_kt);
  const STORM = `${launchName} is open to south and southeast weather: ${x.source}`;
  if (wind) return {status: 'hazard', unknown: null, why: [
    `sustained wind from ${Math.round(wind.wind_from!)}° reaches ${r1(wind.wind_kt!)} kt by ${clock(wind)}, at or above ${x.storm_wind_kt} kt from the harbor's open side during your trip`, STORM]};
  const wave = hours.flatMap(h => h.parts.filter(p => open(p.from) && p.ft >= x.storm_wave_ft).map(p => ({h, p})))[0];
  if (wave) return {status: 'hazard', unknown: null, why: [
    `the ${wave.p.kind} from ${Math.round(wave.p.from)}° reaches ${r1(wave.p.ft)} ft${wave.p.s ? ` (${Math.round(wave.p.s)} s)` : ''} by ${clock(wave.h)}, at or above ${x.storm_wave_ft} ft from the harbor's open side during your trip`, STORM]};
  // A wave train the forecast does not give (the day freeze drops one whose height or direction is missing) may come from
  // the open side, up to the hour's total wave height. It is never read as no wave.
  const gaps = hours.map(h => ({h, kinds: WAVE_KINDS.filter(k => !h.parts.some(p => p.kind === k))})).filter(g => g.kinds.length);
  const noTotal = gaps.find(g => g.h.wave_ft === null);
  if (noTotal) return {status: 'missing', unknown: null, why: [
    `the forecast gives no total wave height and no ${noTotal.kinds.join(' or ')} at ${clock(noTotal.h)}, so ${launchName}'s exposure to south and southeast waves could not be checked`]};
  const blind = gaps.find(g => g.h.wave_ft! >= x.storm_wave_ft);
  if (blind) return {status: 'missing', unknown: null, why: [
    `the forecast gives no height or direction for the ${blind.kinds.join(' or ')} at ${clock(blind.h)}, with total seas of ${r1(blind.h.wave_ft!)} ft, so a wave train of ${x.storm_wave_ft} ft or more from ${launchName}'s open side could not be ruled out`]};
  const top = hours.flatMap(h => h.parts.filter(p => open(p.from) && p.ft >= MATERIAL_FT).map(p => ({h, p}))).sort((a, b) => b.p.ft - a.p.ft)[0];
  const hid = gaps.filter(g => g.h.wave_ft! >= MATERIAL_FT).sort((a, b) => b.h.wave_ft! - a.h.wave_ft!)[0];
  const said = [
    ...(top ? [`the ${top.p.kind} from ${Math.round(top.p.from)}° reaches ${r1(top.p.ft)} ft${top.p.s ? ` (${Math.round(top.p.s)} s)` : ''} by ${clock(top.h)} on ${launchName}'s open side`] : []),
    ...(hid ? [`the forecast gives no height or direction for the ${hid.kinds.join(' or ')} at ${clock(hid.h)}, so a wave train up to the total seas of ${r1(hid.h.wave_ft!)} ft from ${launchName}'s open side cannot be ruled out`] : [])];
  return {status: 'pass', why: [], unknown: said.length ? {id: 'harbor_exposure',
    why: `${said.join('; ')}: no source publishes a safe height, so ask ${x.how_to_check} before leaving`} : null};
}
