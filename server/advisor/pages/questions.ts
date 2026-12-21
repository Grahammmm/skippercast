// "Common questions" on the public port and species pages (AGE-4169, duet #299;
// catalog/advisor/page-questions.json). Every answer comes from one official page
// about that species or port and shows its link and dates. An answer without a
// complete source, or past its review date, is left out, so an old limit cannot
// stay on a page. The FAQPage JSON-LD (render.ts) repeats only what is shown.
import catalog from '../../../catalog/advisor/page-questions.json' with {type: 'json'};
import {realDate} from '../answers/time.ts';
import {html, copyFor, longDate} from './render.ts';
import type {Html, PageQuestion} from './render.ts';
import type {PageLanguage} from '../../../web/advisor/copy.ts';

export interface CatalogQuestion {
  id: string; species?: string[]; ports?: string[];
  question: Record<PageLanguage, string>; answer: Record<PageLanguage, string>;
  source: {name: string; url: string; updated: string | null}; checked: string; review_due: string;
}
export const QUESTIONS: readonly CatalogQuestion[] = catalog.questions;

const sourced = (q: CatalogQuestion): boolean => Boolean(q.source?.name) && /^https:\/\/\S+$/.test(q.source.url ?? '')
  && (q.source.updated === null || realDate(q.source.updated)) && realDate(q.checked) && realDate(q.review_due);

/** The questions a page shows on `today`: about that page, fully sourced, already checked and not past review. */
export function questionsFor(kind: 'species' | 'ports', id: string, today: string, all: readonly CatalogQuestion[] = QUESTIONS): CatalogQuestion[] {
  return all.filter(q => (q[kind] ?? []).includes(id) && sourced(q) && q.checked <= today && today <= q.review_due);
}

/** The card and the matching JSON-LD entries; no card without a question. */
export function questionsBlock(questions: readonly CatalogQuestion[], language: PageLanguage): {card: Html | ''; questions: PageQuestion[]} {
  if (!questions.length) return {card: '', questions: []};
  const copy = copyFor(language);
  return {card: html`<section class="adv-card" id="questions" aria-labelledby="questions-title">
<h2 id="questions-title">${copy.questionsHeading}</h2>
${questions.map(q => html`<h3>${q.question[language]}</h3>
<p>${q.answer[language]}</p>
<p class="adv-note"><a href="${q.source.url}" rel="noopener">${copy.sourceChecked(q.source.name, longDate(q.checked, language))}</a>${q.source.updated ? ` · ${copy.sourceUpdated(longDate(q.source.updated, language))}` : ''}</p>
`)}</section>`, questions: questions.map(q => ({question: q.question[language], answer: q.answer[language]}))};
}
