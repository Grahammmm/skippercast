// AGE-2481 preview (/next): the plain words of the three-screen Home, kept pure so a test reads them.
// The window card says the first day whose morning (sunrise to noon, web/brief/verdict.ts) the brief
// calls Comfortable, else the best Marginal one, from the same day answers the day chips use
// (web/app/day-verdicts.ts). Nothing is graded here; an hour-level window comes in a later step.
import type {DayAnswer} from './day-verdicts.ts';
import type {DayVerdict} from '../brief/verdict.ts';
import type {How} from './fishing-mode.ts';
import {matchPorts, type Port} from '../ports.ts';
export {HOW, profileFor, type How} from './fishing-mode.ts';

/**
 * What the Where card leads with, by how they fish (G 12-11, AGE-2481 pick 01): a boat picks a named port; shore,
 * pier and kayak start from "Use my location" (kayak goes with shore); a skipped How (null) offers both.
 */
export type WhereMode = 'ports' | 'nearby' | 'both';
export const whereFor = (how: How | null): WhereMode => how === null ? 'both' : how === 'boat' ? 'ports' : 'nearby';

/**
 * The Where search finds listed ports by name, then by the coast each one forecasts ("Santa Monica / Malibu" finds
 * Marina del Rey). It knows no other towns, so its words say port or coast area, never town (Terra RETURN on #4340).
 */
export const WHERE_SEARCH: Readonly<Record<WhereMode, string>> = Object.freeze({
  ports: 'Search a port', nearby: 'Or search a harbor or coast area', both: 'Search a port or coast area'});
export const WHERE_NO_MATCH = 'No match. Try the nearest harbor, or tap the map.';
const words = (text: string): string => ` ${text.toLocaleLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
/**
 * Search rows: name matches first (web/ports.ts matchPorts ranking), then ports whose forecast area has the query at a
 * word start, each port once. `area` marks a row found by its area, so the row shows that area.
 */
export function findSpots(ports: readonly Port[], query: string, limit = 5): {port: Port; area: boolean}[] {
  const q = words(query);
  if (!q.trim()) return [];
  const named = matchPorts(ports, query);
  const byArea = ports.filter(p => !named.includes(p) && words(p.forecast_name).includes(q));
  return [...named.map(port => ({port, area: false})), ...byArea.map(port => ({port, area: true}))].slice(0, limit);
}

/** The Where map: a plain California outline through the listed ports, north up. A drawing, not a chart. */
export const MAP = {w: 390, h: 520, north: 42.2, south: 32.4, west: -125.0, east: -116.8} as const;
export function project([lat, lon]: readonly [number, number]): [number, number] {
  const kx = Math.cos(37.3 * Math.PI / 180);
  const spanX = (MAP.east - MAP.west) * kx, spanY = MAP.north - MAP.south, scale = Math.min(MAP.w / spanX, MAP.h / spanY);
  const x = (MAP.w - spanX * scale) / 2 + (lon - MAP.west) * kx * scale;
  return [Math.round(x), Math.round((MAP.north - lat) * scale)];
}

/**
 * The dot a tap means: the nearest one within `reach` map units, else -1. Morro Bay and Port San Luis sit 11 units
 * apart, so with one tap circle per dot the later one won a tap on Morro Bay; the nearest dot wins instead.
 */
export function nearestPoint(points: readonly (readonly [number, number])[], x: number, y: number, reach = 24): number {
  let best = -1, bestD = reach * reach;
  points.forEach(([px, py], i) => { const d = (px - x) ** 2 + (py - y) ** 2; if (d <= bestD) { best = i; bestD = d; } });
  return best;
}

/** The short name a map label shows: "Noyo Harbor · Fort Bragg" -> "Noyo Harbor", "Ventura / Channel Islands" -> "Ventura". */
export const mapLabel = (name: string): string => name.split(/ [·/] /)[0]!;

/** The coast line the map draws: the dots joined north to south. */
export const coastLine = (points: readonly (readonly [number, number])[]): (readonly [number, number])[] =>
  [...points].sort((a, b) => a[1] - b[1]);

/**
 * Where each label goes: right or left of its dot, moved up or down by up to 16 units, never off the map. The set of
 * places is chosen together (labelPlaces): no two labels within LABEL.gapX side by side or LABEL.gapY one above the
 * other, then as few as possible covering another port's dot, sitting nearer another dot than its own, or crossing
 * the coast line, then the least moving. Southern California's dots sit 8-14 units apart along a diagonal coast, so
 * there labels alternate: above the line on the right, below it on the left. One cover is forced: "Newport Beach"
 * can only sit left of its dot, and Long Beach's dot is 14 units up that way.
 * Boxes follow the drawn text (11 px font, SVG getBBox): at most 6.5 units a letter, 7 above and below the middle.
 */
export type LabelPlace = {readonly side: 'right' | 'left'; readonly dy: number};
export type LabelRect = {readonly x: number; readonly y: number; readonly w: number};
export const LABEL = Object.freeze({letter: 6.5, half: 7, gapX: 4, gapY: 1, dot: 7});
export const labelBox = ([x, y]: readonly [number, number], label: string, {side, dy}: LabelPlace): LabelRect => {
  const w = Math.ceil(label.length * LABEL.letter);
  return {x: side === 'right' ? x + 8 : x - 8 - w, y: y + dy, w};
};
/** True when two label boxes come closer than LABEL.gapX side by side or LABEL.gapY one above the other. */
export const labelsClash = (a: LabelRect, b: LabelRect): boolean =>
  a.x < b.x + b.w + LABEL.gapX && b.x < a.x + a.w + LABEL.gapX && Math.abs(a.y - b.y) < 2 * LABEL.half + LABEL.gapY;
/** True when a label box covers a dot drawn at `at` (radius up to LABEL.dot, the picked size). */
export const labelOnDot = (b: LabelRect, [cx, cy]: readonly [number, number]): boolean => {
  const nx = Math.max(b.x, Math.min(cx, b.x + b.w)), ny = Math.max(b.y - LABEL.half, Math.min(cy, b.y + LABEL.half));
  return (nx - cx) ** 2 + (ny - cy) ** 2 < LABEL.dot ** 2;
};
/** True when the segment p-q passes through a label box (Liang-Barsky clip). */
export const labelOnLine = (b: LabelRect, p: readonly [number, number], q: readonly [number, number]): boolean => {
  const dx = q[0] - p[0], dy = q[1] - p[1];
  let lo = 0, hi = 1;
  for (const [s, d] of [[-dx, p[0] - b.x], [dx, b.x + b.w - p[0]], [-dy, p[1] - (b.y - LABEL.half)], [dy, b.y + LABEL.half - p[1]]] as const) {
    if (s === 0) { if (d < 0) return false; continue; }
    const t = d / s;
    if (s < 0) lo = Math.max(lo, t); else hi = Math.min(hi, t);
    if (lo > hi) return false;
  }
  return true;
};
export function labelPlaces(points: readonly (readonly [number, number])[], labels: readonly string[], width: number = MAP.w, height: number = MAP.h): LabelPlace[] {
  const coast = coastLine(points);
  const segments = coast.slice(1).map((q, k) => [coast[k]!, q] as const);
  const tries: LabelPlace[] = [0, -4, 4, -8, 8, -12, 12, -16, 16].flatMap(dy => [{side: 'right', dy}, {side: 'left', dy}] as const);
  // Each label's own places on the map, cheapest first: 100 a covered dot, 50 when another dot sits as near the label's
  // dot end (where the eye pairs a name with a dot) as its own does, 10 a crossed coast segment, then distance.
  const options = points.map((point, i) => tries.map(place => {
    const box = labelBox(point, labels[i]!, place);
    const off = box.x < 2 || box.x + box.w > width - 2 || box.y - LABEL.half < 0 || box.y + LABEL.half > height;
    const end = [place.side === 'right' ? box.x : box.x + box.w, box.y] as const;
    const own = Math.hypot(end[0] - point[0], end[1] - point[1]);
    const cost = (off ? 1e6 : 0) + 100 * points.filter((d, j) => j !== i && labelOnDot(box, d)).length +
      50 * points.filter((d, j) => j !== i && Math.hypot(end[0] - d[0], end[1] - d[1]) < own + 2).length +
      10 * segments.filter(([p, q]) => labelOnLine(box, p, q)).length + Math.abs(place.dy) / 4 + (place.side === 'left' ? 0.5 : 0);
    return {place, box, cost};
  }).sort((a, b) => a.cost - b.cost));
  // The cheapest set of places in total, where two labels that clash cost 10 000 (so a clash is only ever the last
  // resort). Labels whose places can never clash are solved apart (the north is all single labels); inside a group,
  // depth first, cheapest place first, cut when the rest cannot beat the best found.
  const can = (i: number, j: number) => options[i]!.some(a => options[j]!.some(b => labelsClash(a.box, b.box)));
  const group = points.map((_, i) => i);
  const root = (i: number): number => group[i] === i ? i : (group[i] = root(group[i]!));
  points.forEach((_, i) => points.forEach((__, j) => { if (j > i && root(i) !== root(j) && can(i, j)) group[root(j)] = root(i); }));
  const chosen = points.map(() => 0);
  for (const r of new Set(points.map((_, i) => root(i)))) {
    // North to south, so the walk meets neighbours one after another whatever order the ports came in.
    const members = points.map((_, i) => i).filter(i => root(i) === r).sort((a, b) => points[a]![1] - points[b]![1] || points[a]![0] - points[b]![0]);
    const rest = members.map((_, n) => members.slice(n).reduce((s, i) => s + options[i]![0]!.cost, 0));
    let best = members.map(() => 0), bestCost = Infinity, budget = 50_000;
    const pick: number[] = [];
    const walk = (n: number, cost: number): void => {
      if (n === members.length) { best = [...pick]; bestCost = cost; return; }
      const own = options[members[n]!]!;
      for (let k = 0; k < own.length && budget-- > 0; k++) {
        const o = own[k]!;
        if (cost + o.cost + (rest[n + 1] ?? 0) >= bestCost) break;
        const clash = pick.filter((kk, m) => labelsClash(o.box, options[members[m]!]![kk]!.box)).length;
        if (cost + o.cost + 10_000 * clash + (rest[n + 1] ?? 0) >= bestCost) continue;
        pick.push(k); walk(n + 1, cost + o.cost + 10_000 * clash); pick.pop();
      }
    };
    walk(0, 0);
    members.forEach((i, n) => { chosen[i] = best[n]!; });
  }
  return chosen.map((k, i) => options[i]![k]!.place);
}

/** The verdict words the answer card uses (G 12-09 sketches): today's Comfortable reads Go and Rough reads Skip. */
export const VERDICT: Readonly<Record<DayVerdict, string>> = Object.freeze({comfortable: 'Go', marginal: 'Marginal', rough: 'Skip', unknown: "Can't tell"});

export interface HorizonDayLike { readonly day: string; readonly weekday: string }

export type WindowCard =
  | {readonly state: 'pending' | 'failed'; readonly headline: string; readonly why: string}
  | {readonly state: 'go' | 'marginal' | 'none' | 'least' | 'unknown'; readonly headline: string; readonly chip: string | null; readonly why: string; readonly day: string | null; readonly note?: string};

/** The least-bad line (G's pick 02 B, 12-11): said under the day, which still reads Skip. */
export const LEAST_BAD = 'If you go anyway, this is the least bad.';

/** True when calm key `a` is strictly calmer than `b` (day-verdicts.ts DayAnswer.calm): the first element that differs decides, higher is calmer; a tie is not calmer. */
export function calmer(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

/** "Sat morning", or "This morning" for today. */
export function dayWords(day: HorizonDayLike, today: string): string {
  return day.day === today ? 'This morning' : `${day.weekday} morning`;
}

/** Joins a number to its unit with a no-break space ("8 am", "5 ft", "15 s"), so a line never ends on the number. */
export const keepUnits = (text: string): string => text.replace(/(\d) (?=(?:am|pm|kt|ft|s|mph|mi|nm)\b)/g, '$1\u00a0');

/**
 * The Next good window card from the day answers (an empty map: no live answer yet; `failed`: the forecast read
 * failed). Only mornings count: a day whose answer rates the afternoon (today once noon has passed) is left out.
 * The first Comfortable morning wins; else the first Marginal one is the best on offer; else every morning we can
 * read is Rough, and (G's pick 02 B) the calmest one by its own profile's grader (DayAnswer.calm) is named as the
 * least bad, still Skip, never as good; an alert day carries no calm key, so it is never the one. With no key at all
 * it says no good morning.
 */
export function nextWindow(answers: ReadonlyMap<string, DayAnswer>, allDays: readonly HorizonDayLike[], failed = false): WindowCard {
  if (!answers.size || !allDays.length) {
    return failed ? {state: 'failed', headline: "Couldn't load the forecast", why: 'Your spot is saved.'}
      : {state: 'pending', headline: '', why: 'Checking the forecast...'};
  }
  const today = allDays[0]!.day;
  const days = allDays.filter(d => answers.get(d.day)?.rates !== 'afternoon');
  const find = (verdict: DayVerdict) => days.find(d => answers.get(d.day)?.verdict === verdict);
  const reason = (d: HorizonDayLike): string => {
    const a = answers.get(d.day);
    return a?.held ?? a?.limit ?? '';
  };
  const go = find('comfortable');
  if (go) return {state: 'go', headline: dayWords(go, today), chip: VERDICT.comfortable, why: reason(go), day: go.day};
  const marginal = find('marginal');
  if (marginal) return {state: 'marginal', headline: dayWords(marginal, today), chip: VERDICT.marginal, why: reason(marginal), day: marginal.day};
  if (days.some(d => answers.get(d.day)?.verdict === 'rough')) {
    const read = days.filter(d => (answers.get(d.day)?.verdict ?? 'unknown') !== 'unknown').length;
    const headline = read === days.length ? `No good morning in the next ${days.length} days` : `No good morning in the ${read} days we can read`;
    const calm = (d: HorizonDayLike) => answers.get(d.day)?.calm ?? null;
    const least = days.filter(d => answers.get(d.day)?.verdict === 'rough' && calm(d) !== null)
      .reduce<HorizonDayLike | null>((best, d) => best === null || calmer(calm(d)!, calm(best)!) ? d : best, null);
    if (least) return {state: 'least', headline: dayWords(least, today), chip: `Still ${VERDICT.rough}`, why: reason(least), day: least.day, note: `${headline}. ${LEAST_BAD}`};
    return {state: 'none', headline, chip: null, why: 'Every morning we can read says Skip for how you fish.', day: null};
  }
  return {state: 'unknown', headline: "Can't tell right now", chip: VERDICT.unknown, why: 'The forecast has not loaded for these days.', day: null};
}

/** Three suggested questions for the chat box, by how the person fishes, with their spot filled in (FABLE-JOURNEY-SPEC.md prompts). */
export function suggestedPrompts(how: How, spot: string): readonly string[] {
  const all: Record<How, readonly string[]> = {
    shore: ["When should I go shore fishing this weekend when I'm off work?", 'Which looks better for the beach, Saturday or Sunday?', `How cold is the water off ${spot} today?`],
    pier: ["What's the tide doing at the pier Saturday morning?", "I'm off at 4 on weekdays. Is any evening this week worth it?", `How cold is the water off ${spot} today?`],
    kayak: [`Is Saturday morning calm enough to launch the kayak at ${spot}?`, "It's going to blow Friday. What time does the wind lay down?", `How cold is the water off ${spot} today?`],
    boat: [`Small boat out of ${spot}: what's the best morning this week?`, "It's going to blow Friday. What time does the wind lay down?", `How cold is the water off ${spot} today?`],
  };
  return all[how];
}
