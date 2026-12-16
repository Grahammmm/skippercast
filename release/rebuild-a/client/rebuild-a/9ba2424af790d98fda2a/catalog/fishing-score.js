// catalog/advisor/fishing-weights.json
var fishing_weights_default = {
  version: 1,
  notes: {
    basis: "Starting angler preferences for planning. No measured improvement in catch prediction is assumed. Never use these limits to clear a trip.",
    season: "Use the selected port, then its district or region, then the midpoint. RecFIN monthly catch is affected by effort and closures. See fishing-months.json.",
    timing: "Multipliers for rising height, falling height and early or late daylight. Tide heights do not measure current or predict slack.",
    reports: "One approved qualitative aggregate for this port, species and mode. No inference from silence.",
    modes: "Start and full deduction in knots and feet. Boat defaults to drift. Shore and pier need local breaking surf. All caps are planning choices, not official alert criteria."
  },
  sources: {
    season: "https://wildlife.ca.gov/Conservation/Marine/CRFS/Survey-Design",
    tides: "https://tidesandcurrents.noaa.gov/faq.html",
    daylight: "https://gml.noaa.gov/grad/solcalc/solareqns.PDF",
    alerts: "https://www.weather.gov/marine/"
  },
  seasonMax: 7,
  neutral: 3.5,
  tideMax: 1.5,
  peakMinutes: [60, 120],
  fadeMinutes: 210,
  maxTurnHours: 16,
  lightMax: 1,
  lightMinutes: 90,
  reportDays: 10,
  reports: { strong: 1.5, fair: 0.5, quiet: -1 },
  timing: {
    reef: [0.24, 0.21, 0.3],
    flats: [1, 0.65, 1],
    beach: [1, 0.55, 1],
    pelagic: [0.45, 0.36, 0.8],
    trap: [0.22, 0.22, 0.08],
    coastal: [0.68, 0.5, 0.7]
  },
  groups: {
    rockfish: "reef",
    lingcod: "reef",
    cabezon: "reef",
    "kelp-greenling": "reef",
    halibut: "flats",
    surfperch: "beach",
    "striped-bass": "beach",
    yellowtail: "pelagic",
    "white-seabass": "coastal",
    "kelp-bass": "coastal",
    dungeness: "trap",
    lobster: "trap"
  },
  aliases: {
    black: "rockfish",
    blue: "rockfish",
    vermilion: "rockfish",
    gopher: "rockfish",
    "barred-surfperch": "surfperch",
    "redtail-surfperch": "surfperch",
    "sand-bass": "halibut",
    "spotted-bass": "halibut",
    bonito: "yellowtail"
  },
  modes: {
    Boat: { wind: [7, 17], height: [2.5, 7], surf: false },
    Anchor: { wind: [6, 15], height: [2, 6], surf: false },
    Charter: { wind: [9, 20], height: [3, 8], surf: false },
    Kayak: { wind: [4, 10], height: [1.5, 4], surf: false },
    Shore: { wind: [9, 21], height: [2, 5], surf: true },
    Pier: { wind: [10, 22], height: [3, 7], surf: true }
  },
  windPoints: 3,
  gustFactor: 0.67,
  seaPoints: 3,
  longSwell: [2.5, 15],
  longSwellPoints: 1.5,
  visibilityM: [1e3, 3e3],
  visibilityPoints: [3, 1],
  surfHours: 18,
  penaltyMax: 6,
  missingPoints: 1,
  unknownCap: 4,
  advisoryCap: 3,
  warningCap: 1
};

// web/fishing-score.ts
var HOUR = 3600;
var bound = (n, max = 1) => Math.max(0, Math.min(n, max));
var valid = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
var round = (n) => Math.round(n * 10) / 10;
var ramp = (v, limits) => bound((v - limits[0]) / (limits[1] - limits[0]));
function profileFor(target = "") {
  const key = Object.hasOwn(fishing_weights_default.aliases, target) ? fishing_weights_default.aliases[target] : target;
  const group = Object.hasOwn(fishing_weights_default.groups, key) ? fishing_weights_default.groups[key] : "coastal";
  return fishing_weights_default.timing[group];
}
function tideCue(turns, at, profile) {
  const i = turns.findIndex((turn) => turn?.[0] >= at);
  const prev = turns[i - 1], next = turns[i];
  if (!prev || !next || ![prev[0], prev[2], next[0], next[2], at].every(Number.isFinite) || prev[0] >= at || next[0] - prev[0] > fishing_weights_default.maxTurnHours * HOUR) return null;
  const rising = prev[1] === "L" && next[1] === "H" && prev[2] < next[2];
  if (!rising && !(prev[1] === "H" && next[1] === "L" && prev[2] > next[2])) return null;
  const minutes = Math.min(at - prev[0], next[0] - at) / 60;
  const shape = bound(Math.min(
    minutes / fishing_weights_default.peakMinutes[0],
    (fishing_weights_default.fadeMinutes - minutes) / (fishing_weights_default.fadeMinutes - fishing_weights_default.peakMinutes[1])
  ));
  return { rising, points: shape * fishing_weights_default.tideMax * profile[rising ? 0 : 1] };
}
function reportBonus(report, mode, at, now) {
  if (!report || report.approved !== true || report.aggregate !== true || report.mode !== mode || !Object.hasOwn(fishing_weights_default.reports, report.signal) || ![now, at, report.observed, report.posted].every(valid) || report.observed > report.posted || report.posted > Math.min(at, now)) return 0;
  const age = (at - report.observed) / 86400;
  return age >= fishing_weights_default.reportDays ? 0 : fishing_weights_default.reports[report.signal] * (1 - age / fishing_weights_default.reportDays);
}
function conditionCost(input, state, t) {
  const key = input.mode === "Drift" ? "Boat" : input.mode;
  const known = Object.hasOwn(fishing_weights_default.modes, key);
  const mode = known ? fishing_weights_default.modes[key] : fishing_weights_default.modes.Boat;
  const rows = state.recent === true && Array.isArray(state.rows) ? state.rows.filter((r) => r?.[0] === t) : null;
  const row = rows?.length === 1 ? rows[0] : null;
  const wind = row?.[1], gust = row?.[2], sea = row?.[4], swell = row?.[6], visibility = row?.[8];
  const { surf, now } = input;
  const local = surf && valid(surf.issued) && surf.issued <= now && now - surf.issued <= fishing_weights_default.surfHours * HOUR ? surf.feet?.[t] : null;
  const missingSurf = mode.surf && !valid(local);
  const height = mode.surf ? local : Math.max(valid(sea) ? sea : 0, valid(swell) ? swell : 0);
  const partial = !known || !valid(now) || !valid(t) || !valid(wind) || !valid(gust) || !valid(visibility) || missingSurf || !mode.surf && (!valid(sea) || !valid(swell) || !valid(row?.[5]) || !valid(row?.[7]) || !row[5] || !row[7]);
  const peak = Math.max(valid(wind) ? wind : 0, valid(gust) ? gust * fishing_weights_default.gustFactor : 0);
  let cost = ramp(peak, mode.wind) * fishing_weights_default.windPoints;
  if (valid(height)) cost += ramp(height, mode.height) * fishing_weights_default.seaPoints;
  if (!mode.surf && row && [4, 6].some((i) => (row[i] ?? 0) >= fishing_weights_default.longSwell[0] && (row[i + 1] ?? 0) >= fishing_weights_default.longSwell[1])) cost += fishing_weights_default.longSwellPoints;
  const fog = valid(visibility) ? fishing_weights_default.visibilityM.findIndex((limit) => visibility < limit) : -1;
  if (fog >= 0) cost += fishing_weights_default.visibilityPoints[fog];
  if (partial) cost += fishing_weights_default.missingPoints;
  const checked = state.checked === true && !input.offline && Array.isArray(state.warnings);
  let cap = partial || !checked ? fishing_weights_default.unknownCap : 10;
  const alert = Array.isArray(state.warnings) && state.warnings.length > 0;
  if (alert) {
    const severe = state.warnings.some((e) => /warning|emergency/i.test(e?.name));
    cap = Math.min(cap, severe ? fishing_weights_default.warningCap : fishing_weights_default.advisoryCap);
    if (severe) cost = fishing_weights_default.penaltyMax;
  }
  return {
    cost: bound(cost, fishing_weights_default.penaltyMax),
    cap,
    partial,
    missingSurf,
    checked,
    alert,
    fog: fog >= 0,
    visibility: valid(visibility)
  };
}
function fishingHour(input, state, t) {
  const { profile, sun, mode } = input;
  const shape = profile?.length === 3 && [profile[0], profile[1], profile[2]].every((n) => valid(n) && n <= 1) ? profile : profileFor(input.target);
  const prior = [input.base, input.regionBase].find((n) => valid(n) && n <= fishing_weights_default.seasonMax);
  const base = prior ?? fishing_weights_default.neutral;
  const middle = t + HOUR / 2;
  const cue = tideCue(Array.isArray(input.turns) ? input.turns : [], middle, shape);
  const tide = cue?.points ?? 0;
  let light = 0;
  const hasSun = !!sun && valid(t) && valid(sun[0]) && valid(sun[1]) && sun[0] < sun[1];
  if (hasSun) {
    const span = Math.min(fishing_weights_default.lightMinutes * 60, (sun[1] - sun[0]) / 2);
    const overlap = (a) => bound((Math.min(t + HOUR, a + span) - Math.max(t, a)) / HOUR);
    light = fishing_weights_default.lightMax * shape[2] * (overlap(sun[0]) + overlap(sun[1] - span));
  }
  const reports = reportBonus(input.report, mode, middle, input.now);
  const conditions = conditionCost(input, state, t);
  const score = round(bound(base + tide + light + reports - conditions.cost, conditions.cap));
  return { score, base, hasSeason: prior != null, tide, hasTide: !!cue, light, hasSun, reports, ...conditions };
}
function explainFishing(h) {
  return [
    "Fishing outlook - based on season, tides, light and conditions. A guide, not a guarantee.",
    h.hasSeason ? "Season " + round(h.base) + "." : "Limited seasonal history. Starting at " + h.base + ".",
    h.hasTide ? "Tide timing +" + round(h.tide) + "." : "Tide timing unavailable.",
    h.hasSun ? "Early or late light +" + round(h.light) + "." : "Daylight times unavailable.",
    h.reports ? "Recent reports " + (h.reports > 0 ? "+" : "") + round(h.reports) + "." : "No adjustment for reports.",
    round(h.cost) ? "Conditions \u2212" + round(h.cost) + "." : "No conditions deduction.",
    h.fog && "Low visibility.",
    h.missingSurf && "Local surf unknown.",
    h.partial && "Some forecasts are missing.",
    !h.checked && "Check current alerts.",
    h.alert && "Marine alert.",
    h.cap < 10 && "At most " + h.cap + " out of 10.",
    "Fishing " + h.score + "/10."
  ].filter(Boolean).join(" ");
}
export {
  explainFishing,
  fishingHour,
  profileFor,
  reportBonus,
  tideCue,
  fishing_weights_default as weights
};
