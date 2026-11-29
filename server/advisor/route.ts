// Fishing friend slice 1c-3 (G decision 5, "ACK + BEST"): which model answers a Stage 3 turn.
// Plain code on the message itself, no model call and no I/O, so it adds nothing to the reply time.
// With ADVISOR_FAST_MODEL unset every turn uses ADVISOR_MODEL, exactly as before this file.
// With it set, simple one-part questions go to the fast model and these go to ADVISOR_MODEL (the
// larger one): a photo, a multi-day or trip-planning question, a message with more than one
// question or a long one, and a complaint or confusion. Both names are settings, so either model
// can be swapped without code changes; the eval and G's side-by-side read come before any switch.
import type {AdvisorSettings} from './types.ts';

export type ModelRouteName = 'single' | 'fast' | 'strong';
export type ModelRouteReason = 'no_fast_model' | 'photo' | 'planning' | 'multi_part' | 'confusion' | 'simple';
export interface ModelRoute {model: string; route: ModelRouteName; reason: ModelRouteReason}

/** A message longer than this (characters) is treated as several asks. */
export const LONG_MESSAGE = 200;

// Multi-day or whole-trip planning (English and Spanish). A single day ("tomorrow?") stays simple:
// the precomputed best bets already answer it in one call.
const PLANNING = new RegExp([
  String.raw`\bplan(?:s|ning)?\b`, String.raw`\bgame ?plan\b`, String.raw`\btrip\b`, String.raw`\bweekend\b`,
  String.raw`\b(?:this|next) week\b`, String.raw`\bnext (?:few|couple(?: of)?|\d+) days\b`, String.raw`\bwhich day\b`, String.raw`\bbest day\b`,
  String.raw`\bplanear\b`, String.raw`\bviaje\b`, String.raw`\bfin de semana\b`, String.raw`\best[ae] semana\b`, String.raw`\bpr[oó]xima semana\b`,
  String.raw`\bqu[eé] d[ií]a\b`, String.raw`\bmejor d[ií]a\b`,
].join('|'), 'iu');

// The person says an answer was wrong or they are lost: the larger model, accuracy first.
const CONFUSION = new RegExp([
  String.raw`\bwrong\b`, String.raw`\bnot right\b`, String.raw`\bthat'?s not\b`, String.raw`\bmakes? no sense\b`, String.raw`\bdoesn'?t make sense\b`,
  String.raw`\bconfus(?:ed|ing)\b`, String.raw`\bi don'?t (?:get|understand)\b`, String.raw`\bwhat do you mean\b`, String.raw`\bincorrect\b`,
  String.raw`\bno entiendo\b`, String.raw`\best[aá] mal\b`, String.raw`\bno es cierto\b`, String.raw`\bincorrecto\b`,
].join('|'), 'iu');

/** The model for this turn and why, from the inbound text and its photo count. */
export function routeModel(settings: Pick<AdvisorSettings, 'model' | 'fastModel'>, input: {text: string; media: number}): ModelRoute {
  const strong = (reason: ModelRouteReason): ModelRoute => ({model: settings.model, route: 'strong', reason});
  if (!settings.fastModel || settings.fastModel === settings.model) return {model: settings.model, route: 'single', reason: 'no_fast_model'};
  const text = input.text.trim();
  if (input.media > 0) return strong('photo');
  if (CONFUSION.test(text)) return strong('confusion');
  if (PLANNING.test(text)) return strong('planning');
  if ((text.match(/\?/gu)?.length ?? 0) > 1 || text.length > LONG_MESSAGE) return strong('multi_part');
  return {model: settings.fastModel, route: 'fast', reason: 'simple'};
}
