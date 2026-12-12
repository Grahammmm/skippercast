// AGE-2481 preview (/next): the plain words of the three-screen Home, kept pure so a test reads them.
// The window card says the first day whose morning (sunrise to noon, web/brief/verdict.ts) the brief
// calls Comfortable, else the best Marginal one, from the same day answers the day chips use
// (web/app/day-verdicts.ts). Nothing is graded here; an hour-level window comes in a later step.
import type {DayAnswer} from './day-verdicts.ts';
import type {DayVerdict} from '../brief/verdict.ts';
import type {How} from './fishing-mode.ts';
export {HOW, profileFor, type How} from './fishing-mode.ts';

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
