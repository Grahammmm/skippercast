// AGE-2481 preview (/next): the plain words of the three-screen Home, kept pure so a test reads them.
// The window card says the first day whose morning (sunrise to noon, web/brief/verdict.ts) the brief
// calls Comfortable, else the best Marginal one, from the same day answers the day chips use
// (web/app/day-verdicts.ts). Nothing is graded here; an hour-level window comes in a later step.
import type {DayAnswer} from './day-verdicts.ts';
import type {DayVerdict} from '../brief/verdict.ts';
import type {Profile} from '../profile.ts';

/** The four ways a person fishes on the How card. Pier has no reading of its own yet: it uses the shore one. */
export const HOW = [
  {id: 'shore', word: 'Shore', line: 'Beach or rocks, on foot'},
  {id: 'pier', word: 'Pier', line: 'Pier or jetty'},
  {id: 'kayak', word: 'Kayak', line: 'Paddle or pedal'},
  {id: 'boat', word: 'Boat', line: 'Any powered boat'},
] as const;
export type How = typeof HOW[number]['id'];

/** The app profile a How choice reads with. */
export const profileFor = (how: How): Profile => how === 'pier' ? 'shore' : how;

/** The verdict words the answer card uses (G 12-09 sketches): today's Comfortable reads Go and Rough reads Skip. */
export const VERDICT: Readonly<Record<DayVerdict, string>> = Object.freeze({comfortable: 'Go', marginal: 'Marginal', rough: 'Skip', unknown: "Can't tell"});

export interface HorizonDayLike { readonly day: string; readonly weekday: string }

export type WindowCard =
  | {readonly state: 'pending' | 'failed'; readonly headline: string; readonly why: string}
  | {readonly state: 'go' | 'marginal' | 'none' | 'unknown'; readonly headline: string; readonly chip: string | null; readonly why: string; readonly day: string | null};

/** "Sat morning", or "This morning" for today. */
export function dayWords(day: HorizonDayLike, today: string): string {
  return day.day === today ? 'This morning' : `${day.weekday} morning`;
}

/**
 * The Next good window card from the day answers (an empty map: no live answer yet; `failed`: the forecast read
 * failed). Only mornings count: a day whose answer rates the afternoon (today once noon has passed) is left out.
 * The first Comfortable morning wins; else the first Marginal one is the best on offer; else every day is
 * Rough, or none can be told.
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
