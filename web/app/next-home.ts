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

/**
 * Where each label goes, in the given order: right of its dot unless it would leave the map or cover a label already
 * placed, then left; where the coast crowds (Southern California) it may drop up to 12 units. Widths are estimated
 * for the 11 px label font.
 */
export type LabelPlace = {readonly side: 'right' | 'left'; readonly dy: number};
export const labelBox = ([x, y]: readonly [number, number], label: string, {side, dy}: LabelPlace) => {
  const w = label.length * 6;
  return {x: side === 'right' ? x + 8 : x - 8 - w, y: y + dy, w};
};
export function labelPlaces(points: readonly (readonly [number, number])[], labels: readonly string[], width: number = MAP.w): LabelPlace[] {
  const placed: {x: number; y: number; w: number}[] = [];
  const clear = (b: {x: number; y: number; w: number}) => b.x >= 2 && b.x + b.w <= width - 2 &&
    placed.every(p => b.x + b.w <= p.x || p.x + p.w <= b.x || Math.abs(b.y - p.y) >= 11);
  const tries: LabelPlace[] = [0, 4, 8, 12].flatMap(dy => [{side: 'right', dy}, {side: 'left', dy}] as const);
  return points.map((point, i) => {
    const place = tries.find(t => clear(labelBox(point, labels[i]!, t))) ?? {side: 'left', dy: 0};
    placed.push(labelBox(point, labels[i]!, place));
    return place;
  });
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
