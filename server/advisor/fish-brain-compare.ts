// Fish Brain wave 2 cp (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice cp; DESIGN-BRAIN.md principles 3 and 5,
// "Compare beaches I can reach" and step 4 "Choose one"): the same question asked of two to six public beaches and piers
// the angler says they can reach, and the one place to fish, or why none.
//
// Not a second scorer: each place gets exactly the answer it gets when asked alone (fish-brain-spot-card.ts
// fishBrainSpotCard, the same frozen day, inputs and corrections), on one rules read shared by all of them. The winner is
// the best go by the week's own order (fish-brain-week.ts rankGo: fit, then evidence, then earlier start, then area); a
// place that is not a go is never the winner, and a search cut short at any place names no winner (FB06). Reach is the
// angler's own: there are no road or walking times on file, so the places are not ranked by travel and the answer says
// so (DESIGN-BRAIN: "narrow to a user-confirmed access area or withhold"). Without a go the headline names no place;
// each asked place keeps its own decision and first reason, as its own answer does.
//
// Served only to the signed-in admin (routes/admin.ts POST /api/admin/fish-brain/compare), private, no-store. Early,
// unproven: not a catch prediction, a legal finding, a surf forecast or a safety clearance.
import {ClientError} from '../errors.ts';
import {correctableFor, fishBrainSpotCard, readSpotAsk, SPOT_PLACES, spotRules, type SpotCard} from './fish-brain-spot-card.ts';
import {rankGo} from './fish-brain-week.ts';
import type {SpotDecision} from './fish-brain-spot.ts';

export const COMPARE_RECIPE = 'cp-compare-v1';
/** At most this many places per compare (each is one full spot answer). */
export const COMPARE_MAX = 6;
/** The fields one compare may set for all its places; each place reads only those its own answer takes (correctableFor). */
export const COMPARE_FIELDS: readonly string[] = Object.freeze(['target', 'start', 'end', 'surf_limit_ft', 'max_gust_kt']);
const FIELD_WORDS: Readonly<Record<string, string>> = Object.freeze({surf_limit_ft: 'Your surf limit', max_gust_kt: 'Your gust limit'});
export const NO_TRAVEL = 'You said you can reach each of these places: travel time is not compared (no road or walking times are on file).';

/** The compare body as read: the places in the order asked and the fields set for them. */
export interface CompareAsk {places: string[]; set: Record<string, string | number>}

/** The fields of `set` that the place's own answer takes. */
const setFor = (place: string, set: Record<string, string | number>): Record<string, string | number> =>
  Object.fromEntries(Object.entries(set).filter(([k]) => correctableFor(place).includes(k)));
const nameOf = (id: string) => SPOT_PLACES.find(p => p.id === id)?.name ?? id;

/** Reads the POST body {places, target?, start?, end?, surf_limit_ft?, max_gust_kt?}. Two to six distinct beaches or piers;
 *  a fish every one of them offers; a field no asked place takes, a launch, or anything readSpotAsk refuses for a place
 *  is a 400 with a fixed reason. */
export function readCompareAsk(body: Record<string, unknown>): CompareAsk {
  const bad = (why: string): never => { throw new ClientError(why); };
  const raw = body.places;
  const places = Array.isArray(raw) && raw.length >= 2 && raw.length <= COMPARE_MAX && raw.every(p => typeof p === 'string')
    ? raw as string[] : bad(`places: 2 to ${COMPARE_MAX} beaches or piers`);
  if (new Set(places).size !== places.length) bad('places: each place once');
  for (const id of places) {
    const kind = SPOT_PLACES.find(p => p.id === id)?.kind;
    if (kind !== 'shore' && kind !== 'pier') bad(kind === 'launch' ? `places: ${id} is a launch, not a beach or pier` : 'unknown place');
  }
  const set: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === 'places' || v == null || v === '') continue;
    if (!COMPARE_FIELDS.includes(k)) bad('unknown field');
    set[k] = v as string | number;
  }
  if (typeof set.target === 'string') {
    const missing = places.filter(id => !(SPOT_PLACES.find(p => p.id === id)!.fish ?? []).includes(set.target as string));
    if (missing.length) bad(`target: not offered at ${missing.map(nameOf).join(', ')}`);
  }
  for (const k of Object.keys(set)) if (!places.some(id => correctableFor(id).includes(k))) bad(`${k}: not a field for these places`);
  // Every value is checked by the one-place reader for each place that takes it (the same bounds and reasons).
  for (const id of places) readSpotAsk({place: id, ...setFor(id, set)});
  return {places, set};
}

export interface CompareLine {id: string; name: string; decision: SpotDecision; said: string}
export interface CompareCard extends SpotCard {
  compare: {recipe: string; asked: number; best: string | null; headline: string; lines: CompareLine[]; notes: string[]};
}

/** The compare card: every asked place's own answer (in the order asked), and the one place to fish or why none.
 *  `answerOf` is a test seam (default: the one-place spot card itself). */
export async function fishBrainCompareCard(db: D1Database | null | undefined, now: number, ask: CompareAsk,
  answerOf: typeof fishBrainSpotCard = fishBrainSpotCard): Promise<CompareCard> {
  const shared = {rules: await spotRules(db, now)};
  const cards = [];
  for (const id of ask.places) cards.push(await answerOf(db, now, id, undefined, setFor(id, ask.set), shared));
  const answers = cards.map(c => c.answers[0]!);
  const asked = answers.map((a, i) => ({id: ask.places[i]!, a}));
  const goes = asked.filter(x => x.a.result.decision === 'go')
    .sort((x, y) => rankGo({date: x.a.result.date, result: x.a.result}, {date: y.a.result.date, result: y.a.result}));
  const cut = asked.filter(x => x.a.result.search?.complete === false);
  const best = cut.length ? null : goes[0] ?? null;
  const n = ask.places.length, date = answers[0]!.result.date;
  const headline = cut.length ? `Search incomplete at ${cut.map(x => nameOf(x.id)).join(', ')}: no best place is named; ask fewer places or a shorter time.`
    : best ? `Best of your ${n} places: ${best.a.result.instruction}`
    : `No go at any of your ${n} places on ${date} in your free time: each place's reason is below.`;
  const line = (x: {id: string; a: typeof answers[number]}): CompareLine => ({id: x.id, name: nameOf(x.id), decision: x.a.result.decision,
    said: x.a.result.decision === 'go' ? x.a.result.instruction : x.a.result.reasons[0] ?? x.a.result.decision});
  const lines = [...goes, ...asked.filter(x => x.a.result.decision !== 'go')].map(line);
  const notes = [NO_TRAVEL, ...Object.keys(ask.set).filter(k => FIELD_WORDS[k]).flatMap(k => {
    const takes = ask.places.filter(id => correctableFor(id).includes(k));
    return takes.length < n ? [`${FIELD_WORDS[k]} applies to ${takes.map(nameOf).join(', ')} only.`] : [];
  })];
  const {answers: _a, ...head} = cards[0]!;
  return {...head, answers, compare: {recipe: COMPARE_RECIPE, asked: n, best: best?.id ?? null, headline, lines, notes}};
}
