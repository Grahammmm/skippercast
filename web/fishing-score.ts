// Portable hourly planning guide. The caller selects the place, species, month,
// matching forecast and active alerts. All instants are UTC seconds.
import w from '../catalog/advisor/fishing-weights.json' with {type: 'json'};
export {w as weights};

type Sample = number | null;
type Turn = readonly [at: number, kind: 'H' | 'L', height: number];
type Hour = readonly [at: number, windKt: Sample, gustKt: Sample, degrees: Sample,
  seaFt: Sample, periodS: Sample, swellFt: Sample, swellS: Sample, visibilityM?: Sample];
interface Report {
  approved: boolean; aggregate: boolean; mode: string; signal: keyof typeof w.reports;
  observed: number; posted: number;
}
export interface FishingInput {
  base?: Sample; regionBase?: Sample; target?: string; profile?: readonly number[];
  mode: string; now: number; offline?: boolean;
  turns?: readonly Turn[]; sun?: readonly [number, number] | null; report?: Report | null;
  surf?: {issued: number; feet: Record<number, Sample>};
}
export interface Conditions {
  recent: boolean; rows?: readonly Hour[]; checked: boolean; longSeaAt?: number | undefined;
  warnings: readonly {name: string}[];
}

const HOUR = 3600;
const bound = (n: number, max = 1) => Math.max(0, Math.min(n, max));
const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const round = (n: number) => Math.round(n * 10) / 10;
const ramp = (v: number, limits: number[]) => bound((v - limits[0]!) / (limits[1]! - limits[0]!));

export function profileFor(target = '') {
  const key = Object.hasOwn(w.aliases, target) ? w.aliases[target as keyof typeof w.aliases] : target;
  const group = Object.hasOwn(w.groups, key) ? w.groups[key as keyof typeof w.groups] : 'coastal';
  return w.timing[group as keyof typeof w.timing];
}

// Only use an actual bracket. A predicted height change is not a current observation.
export function tideCue(turns: readonly Turn[], at: number, profile: readonly number[]) {
  const i = turns.findIndex(turn => turn?.[0] >= at);
  const prev = turns[i - 1], next = turns[i];
  if (!prev || !next || ![prev[0], prev[2], next[0], next[2], at].every(Number.isFinite) ||
      prev[0] >= at || next[0] - prev[0] > w.maxTurnHours * HOUR) return null;
  const rising = prev[1] === 'L' && next[1] === 'H' && prev[2] < next[2];
  if (!rising && !(prev[1] === 'H' && next[1] === 'L' && prev[2] > next[2])) return null;
  const minutes = Math.min(at - prev[0], next[0] - at) / 60;
  const shape = bound(Math.min(minutes / w.peakMinutes[0]!,
    (w.fadeMinutes - minutes) / (w.fadeMinutes - w.peakMinutes[1]!)));
  return {rising, points: shape * w.tideMax * profile[rising ? 0 : 1]!};
}

export function reportBonus(report: Report | null | undefined, mode: string, at: number, now: number) {
  if (!report || report.approved !== true || report.aggregate !== true || report.mode !== mode ||
      !Object.hasOwn(w.reports, report.signal) || ![now, at, report.observed, report.posted].every(valid) ||
      report.observed > report.posted || report.posted > Math.min(at, now)) return 0;
  const age = (at - report.observed) / 86400;
  return age >= w.reportDays ? 0 : w.reports[report.signal] * (1 - age / w.reportDays);
}

function conditionCost(input: FishingInput, state: Conditions, t: number) {
  const key = input.mode === 'Drift' ? 'Boat' : input.mode;
  const known = Object.hasOwn(w.modes, key);
  const mode = known ? w.modes[key as keyof typeof w.modes] : w.modes.Boat;
  const rows = state.recent === true && Array.isArray(state.rows) ? state.rows.filter(r => r?.[0] === t) : null;
  const row = rows?.length === 1 ? rows[0] : null;
  const wind = row?.[1], gust = row?.[2], sea = row?.[4], swell = row?.[6], visibility = row?.[8];
  const {surf, now} = input;
  const local = surf && valid(surf.issued) && surf.issued <= now && now - surf.issued <= w.surfHours * HOUR
    ? surf.feet?.[t] : null;
  const missingSurf = mode.surf && !valid(local);
  const height = mode.surf ? local : Math.max(valid(sea) ? sea : 0, valid(swell) ? swell : 0);
  const partial = !known || !valid(now) || !valid(t) || !valid(wind) || !valid(gust) || !valid(visibility) ||
    missingSurf || (!mode.surf && (!valid(sea) || !valid(swell) || !valid(row?.[5]) ||
      !valid(row?.[7]) || !row[5] || !row[7]));
  const peak = Math.max(valid(wind) ? wind : 0, valid(gust) ? gust * w.gustFactor : 0);
  const windCost = ramp(peak, mode.wind) * w.windPoints;
  const seaCost = valid(height) ? ramp(height, mode.height) * w.seaPoints : 0;
  const longSwell = !mode.surf && row && (state.longSeaAt === t || [4, 6].some(i => (row[i] ?? 0) >= w.longSwell[0]! &&
    (row[i + 1] ?? 0) >= w.longSwell[1]!));
  let cost = windCost + seaCost;
  if (longSwell) cost += w.longSwellPoints;
  const fog = valid(visibility) ? w.visibilityM.findIndex(limit => visibility < limit) : -1;
  if (fog >= 0) cost += w.visibilityPoints[fog]!;
  if (partial) cost += w.missingPoints;
  const checked = state.checked === true && !input.offline && Array.isArray(state.warnings);
  let cap = partial || !checked ? w.unknownCap : 10;
  const alert = Array.isArray(state.warnings) && state.warnings.length > 0;
  const severe = alert && state.warnings.some(e => /warning|emergency/i.test(e?.name));
  if (alert) {
    cap = Math.min(cap, severe ? w.warningCap : w.advisoryCap);
    if (severe) cost = w.penaltyMax;
  }
  const drivers = {wind: !severe && windCost > 0, waves: !severe && (seaCost > 0 || !!longSwell),
    visibility: !severe && fog >= 0, readings: !severe && partial, warning: severe};
  return {cost: bound(cost, w.penaltyMax), cap, partial, missingSurf, checked, alert, drivers,
    fog: fog >= 0, visibility: valid(visibility)};
}

export function fishingHour(input: FishingInput, state: Conditions, t: number) {
  const {profile, sun, mode} = input;
  const shape = profile?.length === 3 && [profile[0], profile[1], profile[2]].every(n => valid(n) && n <= 1)
    ? profile : profileFor(input.target);
  const prior = [input.base, input.regionBase].find(n => valid(n) && n <= w.seasonMax);
  const base = prior ?? w.neutral;
  const middle = t + HOUR / 2;
  const cue = tideCue(Array.isArray(input.turns) ? input.turns : [], middle, shape);
  const tide = cue?.points ?? 0;
  // Weight the fraction of the hour in the first or last 90 minutes of daylight.
  let light = 0;
  const hasSun = !!sun && valid(t) && valid(sun[0]) && valid(sun[1]) && sun[0] < sun[1];
  if (hasSun) {
    const span = Math.min(w.lightMinutes * 60, (sun[1] - sun[0]) / 2);
    const overlap = (a: number) => bound((Math.min(t + HOUR, a + span) - Math.max(t, a)) / HOUR);
    light = w.lightMax * shape[2]! * (overlap(sun[0]) + overlap(sun[1] - span));
  }
  const reports = reportBonus(input.report, mode, middle, input.now);
  const conditions = conditionCost(input, state, t);
  const score = round(bound(base + tide + light + reports - conditions.cost, conditions.cap));
  return {score, base, hasSeason: prior != null, tide, hasTide: !!cue, light, hasSun, reports, ...conditions};
}

// Render only bounded factors, never report text, boat names or counts.
export function explainFishing(h: ReturnType<typeof fishingHour>) {
  return [
    'Fishing outlook - based on season, tides, light and conditions. A guide, not a guarantee.',
    h.hasSeason ? 'Season ' + round(h.base) + '.' : 'Limited seasonal history. Starting at ' + h.base + '.',
    h.hasTide ? 'Tide timing +' + round(h.tide) + '.' : 'Tide timing unavailable.',
    h.hasSun ? 'Early or late light +' + round(h.light) + '.' : 'Daylight times unavailable.',
    h.reports ? 'Recent reports ' + (h.reports > 0 ? '+' : '') + round(h.reports) + '.' : 'No adjustment for reports.',
    round(h.cost) ? 'Conditions −' + round(h.cost) + '.' : 'No conditions deduction.',
    h.fog && 'Low visibility.', h.missingSurf && 'Local surf unknown.',
    h.partial && 'Some forecasts are missing.', !h.checked && 'Check current alerts.',
    h.alert && 'Marine alert.', h.cap < 10 && 'At most ' + h.cap + ' out of 10.',
    'Fishing ' + h.score + '/10.'
  ].filter(Boolean).join(' ');
}
