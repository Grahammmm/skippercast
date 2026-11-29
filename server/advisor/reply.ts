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
//   a length:   "14 inch", "14-inch", '14"', "14 in.", "35 pulgadas"
//   a limit:    "10 fish limit", "a bag of 5", "limit is 2", "bag limit: 10", "límite de 10"
//   a season:   "season opens April 1", "closed until May 15", "open through Dec 31", "temporada abre el 1"
const RULE_NUMBER = new RegExp([
  String.raw`\d+(?:\.\d+)?\s*(?:-\s*)?(?:inch(?:es)?\b|in\b\.?|["”″]|pulgadas?\b)`,
  String.raw`\d+\s*(?:-\s*)?(?:fish\s+|per\s+person\s+|a\s+day\s+)?(?:bag|limits?|límites?)\b`,
  String.raw`\b(?:bag|limit|limits|límite)\s*(?:limit\s*)?(?:is|of|de|es|:|=)?\s*(?:only\s+|up\s+to\s+)?\d`,
  String.raw`\b(?:season|seasons|closed|closes|closure|closing|open|opens|opening|temporada|cerrad[ao]s?|cierra|abiert[ao]s?|abre)\b[^.!?\n\d]{0,24}\d`,
  String.raw`\d[^.!?\n\d]{0,12}\b(?:season|temporada)\b`,
].join('|'), 'i');

/** True when a sentence states a rule-like number. */
export const statesRuleNumber = (sentence: string): boolean => RULE_NUMBER.test(sentence);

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

// Slice 6c (#3894 RETURN 2): a claim that a place is open, legal or fine to fish. A clearance word with a place in the same
// sentence (a preposition before a named place, a spot noun, or "there"/"that spot"); a sentence that makes the claim only
// on the condition that the angler is outside the protected areas is not a claim.
const CLEARANCE = new RegExp([
  String.raw`\b(?:open|opened|legal|allowed|permitted|fair\s+game|good\s+to\s+go)\b`,
  String.raw`\b(?:fine|ok|okay|good|clear|safe)\s+to\s+(?:fish|keep|go|anchor|drop)\b`,
  String.raw`\byou(?:'re|\s+are)?\s+(?:can|may|could|clear|fine|good|ok|okay)\b`,
  String.raw`\b(?:abiert[ao]s?|permitid[ao]s?|legal(?:es)?|se\s+puede\s+pescar|puedes\s+(?:pescar|quedarte|ir))\b`,
].join('|'), 'i');
const NOT_A_PLACE = String.raw`(?:January|February|March|April|May|June|July|August|September|October|November|December|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|CDFW|CA|California\b|(?:Northern|Mendocino|San Francisco|Central|Southern) (?:[Gg]roundfish |[Mm]anagement )*(?:[Aa]rea|[Zz]one))\b`;
const PLACE = new RegExp([
  String.raw`\b(?:off|at|near|around|by|from|in|inside|along|outside|en|cerca\s+de|frente\s+a|junto\s+a|por)\s+(?:the\s+|la\s+|el\s+|los\s+|las\s+)?(?!${NOT_A_PLACE})\p{Lu}[\p{L}'-]+`,
  String.raw`\b(?:Point|Pt\.?|Punta|Rock|Rocks|Reef|Bay|Beach|Pier|Harbor|Harbour|Cove|Island|Bank|Head|Jetty|Breakwater|Estero|Canyon|Ridge|Muelle|Playa)\b`,
  String.raw`\b(?:there|over\s+there|that\s+spot|this\s+spot|your\s+spot|the\s+spot|that\s+area|the\s+pier|the\s+jetty|the\s+reef|the\s+breakwater|ese\s+lugar|tu\s+lugar|esa\s+zona)\b|(?<![\p{L}])(?:ahí|allí)(?![\p{L}])`,
].join('|'), 'u');
const CONDITIONAL = /\b(?:if|once|as\s+long\s+as|provided|only\s+when|si|siempre\s+que|solo\s+si)\b[^.!?\n]*\b(?:outside|fuera)\b|\b(?:outside|fuera)\s+(?:of\s+|de\s+)?(?:the|those|any|every|all|las|esas|cualquier|toda?s?)\s+(?:\w+\s+)?(?:protected|marine|MPAs?|áreas?|reservas?)/i;

/** True when a sentence says a place is open, legal or fine to fish, without making that conditional on the boundaries. */
export const clearsSpot = (sentence: string): boolean => CLEARANCE.test(sentence) && PLACE.test(sentence) && !CONDITIONAL.test(sentence);

/**
 * The spot-clearance guard (slice 6c, #3894 RETURN 2), on a turn that got get_rules' protected-area notice: no spot was
 * checked against the boundaries, so a sentence that clears a place is removed; the first is replaced by a fixed line.
 * The reply keeps one link: the line carries the removed sentences' first link, else the regulations link when nothing
 * kept has one (mpa_spot_withheld); when a kept sentence has its own link the line has none (mpa_spot_withheld_bare).
 * Conditional rule sentences pass.
 */
export function spotGuard(text: string, language: Language): {text: string; fired: boolean} {
  const parts = String(text ?? '').split(/(?<=[.!?])\s+|\n+/);
  const removed = parts.filter(clearsSpot);
  if (!removed.length) return {text, fired: false};
  const LINK = /\{\{link:[^}]+\}\}/;
  const keptLink = parts.some(p => !clearsSpot(p) && LINK.test(p));
  const link = removed.join(' ').match(LINK)?.[0] ?? (keptLink ? null : '{{link:rules}}');
  const line = link ? t(language, 'mpa_spot_withheld', {link}) : t(language, 'mpa_spot_withheld_bare');
  const kept: string[] = [];
  let placed = false;
  for (const part of parts) {
    if (!clearsSpot(part)) { if (part.trim()) kept.push(part); continue; }
    if (!placed) kept.push(line);
    placed = true;
  }
  return {text: kept.join(' '), fired: true};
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
