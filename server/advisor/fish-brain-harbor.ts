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
// after the replay time, a trip hour with no wind speed or direction, a wave train the forecast gives at the wave mark or
// more but with no direction, or a trip hour whose forecast does not give one of its wave trains (swell, secondary swell,
// wind sea) at all, cannot be recommended. A train the forecast does not give is not bounded by the hour's total seas: in
// the published feed a given train has run 2 ft (24%) above its hour's total, and the wind sea is not bounded by the wind
// either (e5 r3 probes). A train under the mark with no direction is named as an unknown. Not a navigation clearance.
// Wave 2 e6: an hour frozen with the same model run's station bulletin (every wave system over 0.05 m at GFS-Wave point
// 46215, ~11 km west of the harbor, with direction) is checked system by system against the same marks, each scaled up by
// the harbor point's total seas over the bulletin's when that is higher. When its row is complete (no system over 0.15 m
// left out), a train the harbor point leaves out or gives without direction no longer fails the hour; a go that leaned on
// it names the bulletin and where to ask.
// Early, unproven.
import type {DayHour, Unknown, WavePart} from './fish-brain-spot.ts';

/** A launch's reviewed open-harbor exposure: the open sector [from, to] in degrees true (clockwise), the storm marks, the
 *  sources' words and where the angler asks about conditions in the harbor. */
export interface HarborExposure {
  source: string; reviewed_at: string; open_from_deg: [number, number]; storm_wind_kt: number; storm_wave_ft: number; how_to_check: string;
}
export interface HarborReading {status: 'pass' | 'hazard' | 'missing'; why: string[]; unknown: Unknown | null}

/** A wave train under this height is not named (the evaluator's MATERIAL_FT). */
const MATERIAL_FT = 1;
/** The wave trains the day freeze keeps for every hour (scripts/advisor/freeze-fish-brain-day.mjs). An hour without one of
 *  them, in its parts or its undirected trains, is a train the forecast did not give. */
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
  // Wave 2 e6: the same run's station bulletin lists every wave system for the hour, with its direction. Any of them from
  // the open side at the mark is a skip too.
  const listed = hours.flatMap(h => { const b = bulletin(h); return b ? b.parts.map(p => ({h, p, b})) : []; });
  const sys = listed.find(({p}) => open(p.from) && p.ft >= x.storm_wave_ft);
  if (sys) return {status: 'hazard', unknown: null, why: [
    `the wave system from ${Math.round(sys.p.from)}° reaches ${r1(sys.p.ft)} ft${sys.p.s ? ` (${Math.round(sys.p.s)} s)` : ''} by ${clock(sys.h)} in ${sys.b.at}${sys.b.scale > 1 ? ', scaled up to the total seas at the harbor\'s forecast point' : ''}, at or above ${x.storm_wave_ft} ft from the harbor's open side during your trip`, STORM]};
  // An hour whose bulletin row is complete has every train with a direction, so the gaps below do not apply to it.
  const covered = (h: DayHour) => bulletin(h)?.complete === true;
  // A wave train the forecast gives without a direction may come from the open side: at the mark it cannot be ruled out.
  const aimless = hours.filter(h => !covered(h)).flatMap(h => (h.undirected ?? []).map(p => ({h, p})));
  const blindHigh = aimless.find(({p}) => p.ft >= x.storm_wave_ft);
  if (blindHigh) return {status: 'missing', unknown: null, why: [
    `the forecast gives the ${blindHigh.p.kind} at ${r1(blindHigh.p.ft)} ft at ${clock(blindHigh.h)} but not its direction, so a wave train of ${x.storm_wave_ft} ft or more from ${launchName}'s open side could not be ruled out`]};
  // A wave train the forecast does not give at all is never read as no wave, and nothing in the hour bounds it.
  const missingKinds = (h: DayHour) => WAVE_KINDS.filter(k => !h.parts.some(p => p.kind === k) && !(h.undirected ?? []).some(p => p.kind === k));
  const gap = hours.filter(h => !covered(h)).map(h => ({h, kinds: missingKinds(h)})).find(g => g.kinds.length);
  if (gap) return {status: 'missing', unknown: null, why: [
    `the forecast gives no ${gap.kinds.join(' or ')} at ${clock(gap.h)}, so a wave train of ${x.storm_wave_ft} ft or more from ${launchName}'s open side could not be ruled out`]};
  const top = [...hours.flatMap(h => h.parts.map(p => ({h, p}))), ...listed].filter(({p}) => open(p.from) && p.ft >= MATERIAL_FT)
    .sort((a, b) => b.p.ft - a.p.ft)[0];
  const hid = aimless.filter(({p}) => p.ft >= MATERIAL_FT).sort((a, b) => b.p.ft - a.p.ft)[0];
  // The hours the bulletin answered for the harbor's forecast point: named, since its point is not the harbor.
  const leaned = hours.filter(h => covered(h) && (missingKinds(h).length || (h.undirected ?? []).length)), lean = leaned[0];
  const said = [
    ...(top ? [`the ${top.p.kind} from ${Math.round(top.p.from)}° reaches ${r1(top.p.ft)} ft${top.p.s ? ` (${Math.round(top.p.s)} s)` : ''} by ${clock(top.h)} on ${launchName}'s open side`] : []),
    ...(hid ? [`the forecast gives the ${hid.p.kind} at ${r1(hid.p.ft)} ft at ${clock(hid.h)} but not its direction, so it may come from ${launchName}'s open side`] : []),
    ...(lean?.systems ? [`the forecast at ${launchName} leaves out a wave train's height or direction at ${clock(lean)}${leaned.length > 1 ? ` and ${leaned.length - 1} more hour${leaned.length > 2 ? 's' : ''}` : ''}, so its wave systems were read from ${lean.systems.at}, offshore of the harbor, and none from the open side reaches ${x.storm_wave_ft} ft`] : [])];
  return {status: 'pass', why: [], unknown: said.length ? {id: 'harbor_exposure',
    why: `${said.join('; ')}: no source publishes a safe height, so ask ${x.how_to_check} before leaving`} : null};
}

/** An hour's bulletin systems (wave 2 e6) as wave parts, scaled up by the forecast point's total seas over the bulletin's
 *  when that is higher (its point is not the harbor's forecast point), and whether they are the hour's complete list: no
 *  system over 0.15 m left out of the table, and a total on both sides. */
function bulletin(h: DayHour): {complete: boolean; at: string; scale: number; parts: WavePart[]} | null {
  const b = h.systems;
  if (!b) return null;
  const sound = h.wave_ft !== null && b.total_ft > 0 && b.fields.length > 0 && b.fields.every(f => Number.isFinite(f.ft) && Number.isFinite(f.from));
  const scale = sound ? Math.max(1, h.wave_ft! / b.total_ft) : 1;
  return {complete: sound && b.unlisted === 0, at: b.at, scale, parts: b.fields.map(f => ({kind: 'wave system', ft: f.ft * scale, s: f.s, from: f.from}))};
}
