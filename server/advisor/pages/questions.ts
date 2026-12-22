// "Common questions" on the public port and species pages (AGE-4169, duet #299;
// catalog/advisor/page-questions.json). Every answer comes from one official page
// about that species or port and shows its link and dates. An answer without a
// complete source, or past its review date, is left out, so an old limit cannot
// stay on a page. An answer that states a daily limit (`bag_limit`) also needs the
// page's rules card to show that same limit (agreesWithRules). The FAQPage JSON-LD
// (render.ts) repeats only what is shown.
import catalog from '../../../catalog/advisor/page-questions.json' with {type: 'json'};
import {realDate} from '../answers/time.ts';
import {html, copyFor, longDate} from './render.ts';
import type {Html, PageQuestion} from './render.ts';
import type {PageLanguage} from '../../../web/advisor/copy.ts';

export interface CatalogQuestion {
  id: string; species?: string[]; ports?: string[];
  question: Record<PageLanguage, string>; answer: Record<PageLanguage, string>;
  source: QuestionSource; checked: string; review_due: string;
  /** A second official page, when the first does not cover the whole answer. */
  also?: QuestionSource;
  /** The daily limit the answer states. */
  bag_limit?: number;
}
interface QuestionSource {name: string; url: string; updated: string | null}
export const QUESTIONS: readonly CatalogQuestion[] = catalog.questions;

const complete = (s: QuestionSource | undefined): boolean => Boolean(s?.name) && /^https:\/\/\S+$/.test(s?.url ?? '') && (s?.updated === null || realDate(s?.updated ?? ''));
const sourced = (q: CatalogQuestion): boolean => complete(q.source) && (q.also === undefined || complete(q.also)) && realDate(q.checked) && realDate(q.review_due);

/** The questions a page shows on `today`: about that page, fully sourced, already checked and not past review. */
export function questionsFor(kind: 'species' | 'ports', id: string, today: string, all: readonly CatalogQuestion[] = QUESTIONS): CatalogQuestion[] {
  return all.filter(q => (q[kind] ?? []).includes(id) && sourced(q) && q.checked <= today && today <= q.review_due);
}

/**
 * False when the answer states a daily limit that the page's rules card does not show. `limits` has one entry per rule on
 * the card: its limit, or null while the card holds the limit back (under review, out of date, not yet confirmed).
 */
export const agreesWithRules = (q: CatalogQuestion, limits: readonly (number | null)[]): boolean =>
  q.bag_limit === undefined || (limits.length > 0 && limits.every(limit => limit === q.bag_limit));

/** The card and the matching JSON-LD entries; no card without a question. */
export function questionsBlock(questions: readonly CatalogQuestion[], language: PageLanguage): {card: Html | ''; questions: PageQuestion[]} {
  if (!questions.length) return {card: '', questions: []};
  const copy = copyFor(language);
  return {card: html`<section class="adv-card" id="questions" aria-labelledby="questions-title">
<h2 id="questions-title">${copy.questionsHeading}</h2>
${questions.map(q => html`<h3>${q.question[language]}</h3>
<p>${q.answer[language]}</p>
${[q.source, ...(q.also ? [q.also] : [])].map(s => html`<p class="adv-note"><a href="${s.url}" rel="noopener">${copy.sourceChecked(s.name, longDate(q.checked, language))}</a>${s.updated ? ` · ${copy.sourceUpdated(longDate(s.updated, language))}` : ''}</p>
`)}`)}</section>`, questions: questions.map(q => ({question: q.question[language], answer: q.answer[language]}))};
}
