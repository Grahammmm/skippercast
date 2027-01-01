// Reply post-processing shared by the model turn (engine.ts) and the answers
// built outside it (the fish ID, the daily answer): the length rule
// (docs/plans/text-advisor/04-advisor-engine.md § stage 3, 00 principle 2:
// three SMS segments) and the rules guard (04 § stage 3, principle 4).
import {t} from './strings.ts';
import type {Language} from './types.ts';

export const REPLY_MAX = 480;

/**
 * At most three SMS segments (480 characters) unless the reply is a list: cut
 * at sentence boundaries; a link that would be cut is kept at the end.
 */
export function capReply(text: string, links: readonly string[], max = REPLY_MAX): string {
  if (text.length <= max) return text;
  const link = links[0];
  const body = link ? text.replace(link, '').replace(/\s{2,}/g, ' ').trim() : text;
  const room = link ? max - link.length - 1 : max;
  const sentences = body.split(/(?<=[.!?])\s+/);
  let out = '';
  for (const s of sentences) { if ((out ? out.length + 1 : 0) + s.length > room) break; out = out ? `${out} ${s}` : s; }
  if (!out) { let cut = body.slice(0, Math.max(0, room - 1)); if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    out = cut.replace(/\s+\S*$/, '') + '…'; }
  return link ? `${out} ${link}` : out;
}


// A number next to a rule word (04 § rules guard). Three shapes:
//   a length:   "14 inch", "14-inch", '14"', "14 in.", "5 ¾ inches", "35 pulgadas"; not "4:17 in the morning" or "gusts 23 in the afternoon"
//   a limit:    "10 fish limit", "a bag of 5", "limit is 2", "bag limit: 10", "límite de 10"
//   a season:   "season opens April 1", "closed until May 15", "open through Dec 31", "temporada abre el 1"
// Before a unit only the last character of the number counts, so a fraction sign (¼ to ¾, ⅐ to ⅞) is caught however it is written.
const RULE_NUMBER = new RegExp([
  String.raw`[\d¼-¾⅐-⅞]\s*(?:-\s*)?(?:inch(?:es)?\b|["”″]|pulgadas?\b)`,
  String.raw`(?<!\d:\d?)[\d¼-¾⅐-⅞]\s*(?:-\s*)?in\b(?!\s+the\s+(?:early\s+|late\s+)?(?:morning|afternoon|evening)\b)`,
  String.raw`\d+\s*(?:-\s*)?(?:fish\s+|per\s+person\s+|a\s+day\s+)?(?:bag|limits?|límites?)\b`,
  String.raw`\b(?:bag|limit|limits|límite)\s*(?:limit\s*)?(?:is|of|de|es|:|=)?\s*(?:only\s+|up\s+to\s+)?\d`,
  String.raw`\b(?:season|seasons|closed|closes|closure|closing|open|opens|opening|temporada|cerrad[ao]s?|cierra|abiert[ao]s?|abre)\b[^.!?\n\d]{0,24}\d`,
  String.raw`\d[^.!?\n\d]{0,12}\b(?:season|temporada)\b`,
].join('|'), 'i');

// Opening hours of a ramp, gate, park or office are no season (AGE-6621): "The ramp is open 6 am to 10 pm", "La rampa abre a las 6 am".
// Only this closed form is let through: the place, "open" or "closes", a clock time, and then nothing that could name a fishery or a date.
// "Closed until 8:01 a.m." stays caught, and so do a harbor or a bay, which fishing rules name too.
const CLOCK = String.raw`(?:\d{1,2}(?::\d\d)?(?:\s?[AaPp]\.?\s?[Mm]\b\.?|\s(?:in the (?:morning|afternoon|evening)|de la (?:mañana|tarde|noche))\b)|\d{1,2}:\d\d\b)`;
const DAY = String.raw`(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)days?|lunes|martes|miércoles|jueves|viernes|sábados?|domingos?|daily|every day|weekdays|weekends|(?:7|seven) days(?: a week)?|todos los días|year-round|todo el año)`;
const HOURS = String.raw`(?:(?:,?\s(?:from|at|until|till|to|through|on|between|de|desde|a|hasta|las?|${DAY}))*,?\s(?:24 (?:hours|horas)(?: a day| al día)?|24/7|(?:7|seven) days a week|(?:\d{1,2}(?::\d\d)?\s?(?:to|a|-|–)\s?)?${CLOCK}(?:\s?(?:to|and|until|till|a|hasta|-|–)\s?(?:las?\s)?(?:${CLOCK}|sunset|dusk|midnight|medianoche))?))`;
const OPENING_HOURS = new RegExp([
  String.raw`\b(?:[Rr]amps?|[Ll]aunch|[Hh]oists?|[Gg]ates?|[Pp]arks?|[Ll]ots?|[Pp]arking|[Pp]iers?|[Oo]ffice|[Ss]hop|[Ss]tore|[Rr]ampas?|[Gg]rúa|[Pp]uertas?|[Pp]arque|[Ee]stacionamiento|[Mm]uelle|[Oo]ficina(?: del puerto)?|[Tt]ienda)`,
  String.raw`(?:\s(?:at|in|on|de|del|en)(?:\s[A-ZÁ-Ú][\wá-ú'’-]*){1,4})?(?:\s(?:is|are|stays?|está|están))?`,
  String.raw`\s(?:opens?|closes?|abren?|abiert[ao]s?|cierran?)${HOURS}(?:,?\s(?:and|y)\s(?:it\s)?(?:opens?|closes?|abren?|cierran?)${HOURS})*`,
  String.raw`(?=\s*(?:$|[.,;:!?)]|(?:on\s)?${DAY}|(?:and|but|so|y|pero)\b))`,
].join(''), 'g');

/** True when a sentence states a rule-like number. Opening hours of a place do not count; the rest of the sentence still does. */
export const statesRuleNumber = (sentence: string): boolean => RULE_NUMBER.test(sentence) && RULE_NUMBER.test(sentence.replace(OPENING_HOURS, ' '));

/**
 * The rules guard (04 § stage 3, principle 4): when the turn has no usable
 * get_rules result, every sentence that puts a number next to inch, ",
 * limit, bag, season, closed or open is removed, and the first is replaced by
 * the CDFW line. Returns the new text and whether it fired.
 */
export function rulesGuard(text: string, language: Language): {text: string; fired: boolean} {
  const parts = String(text ?? '').split(/(?<=[.!?])\s+|\n+/);
  let fired = false;
  const kept: string[] = [];
  for (const part of parts) {
    if (!statesRuleNumber(part)) { kept.push(part); continue; }
    if (!fired) kept.push(t(language, 'rules_cdfw'));
    fired = true;
  }
  return {text: fired ? kept.filter(p => p.trim()).join(' ') : text, fired};
}

/** Plain text from a model reply that slipped into markdown: emphasis, headings, bullets, code and [text](url) links. */
export function stripMarkdown(text: string): string {
  return String(text ?? '')
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1')
    .replace(/```[\s\S]*?```/g, m => m.replace(/```\w*\n?/g, ''))
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?]|$)/g, '$1$2')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
