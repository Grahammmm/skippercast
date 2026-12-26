// AGE-3645: "is it open?" for the fish people ask about most, on their species pages, and /species/in-season, what is open
// by area. Every sentence is a dated reading of an official page (catalog/advisor/season-status.json). A reading shows only
// inside its own dates and for max_age_days after it was read; on any other day the page says to check CDFW, so a change
// date, a new year or a missed refresh can never leave an old "open" standing.
import file from '../../../catalog/advisor/season-status.json' with {type: 'json'};
import {addDays, localDate, PACIFIC} from '../answers/time.ts';
import {html, layout, copyFor, longDate, brandTitle} from './render.ts';
import type {Html, SiteSettings} from './render.ts';
import type {PageCopy, PageLanguage} from '../../../web/advisor/copy.ts';
import {ruleReviewsFor, type RuleReview} from '../../../web/rule-reviews.ts';

export type SeasonState = 'open' | 'closed' | 'check';
interface Span {from: string; through: string | null; status?: SeasonState; text: string; sources: string[]; read: string}
interface Question {question: string; check: string; spans: Span[]}
interface Row {fish: string | null; label: string; winter_label?: 'reef' | 'nearshore'; areas: string[]; where: string | null; check: string; spans: Span[]}
export interface SeasonData {max_age_days: number; areas: Record<string, {name: string; line: string; url: string}>;
  answers: Record<string, Question>; rows: Row[]; questions: Record<string, Question[]>}
export const SEASONS = file as unknown as SeasonData;
export const IN_SEASON = 'in-season', IN_SEASON_PATH = `/species/${IN_SEASON}`;

/** A cited page without the parts that do not change which document it is: a #page anchor, an empty &inline. */
const samePage = (url: string): string => url.split('#')[0]!.replace(/&inline=?$/, '');

/**
 * The reading that holds on a Pacific date, or null: outside every span, read too long ago, or citing a page the rules
 * watch has since found changed (`changed`, admin/rules.ts watchedChanges).
 */
export function current(spans: readonly Span[], today: string, maxAge = SEASONS.max_age_days, changed: readonly string[] = []): Span | null {
  const span = spans.find(s => s.from <= today && (s.through === null || today <= s.through) && today <= addDays(s.read, maxAge)) ?? null;
  const moved = new Set(changed.map(samePage));
  return span?.sources.some(url => moved.has(samePage(url))) ? null : span;
}

const STALE = 'We have no current reading for this date. Check CDFW before you go.';
const MOVED = 'An official page changed after we read it. Check CDFW before you go.';
/** What to say where there is no current reading. */
const unread = (spans: readonly Span[], today: string): string => current(spans, today) ? MOVED : STALE;
/** A short name for an official page: "CDFW Groundfish Summary", "CDFW PDF", "Federal Register". */
function pageName(url: string): string {
  const {hostname, pathname} = new URL(url);
  if (hostname === 'www.govinfo.gov') return 'Federal Register';
  return hostname === 'wildlife.ca.gov' ? `CDFW ${pathname.split('/').at(-1)!.replaceAll('-', ' ')}` : 'CDFW PDF';
}
/** "CDFW Salmon · checked Dec 22, 2026", or the official page to check when there is no current reading. */
function cite(span: Span | null, check: string, copy: PageCopy, language: PageLanguage): Html {
  if (!span) return html`<a href="${check}" rel="noopener">${pageName(check)}</a>`;
  return html`${span.sources.map((url, i) => html`${i ? ' · ' : ''}<a href="${url}" rel="noopener">${pageName(url)}</a>`)} · ${copy.checkedOn(longDate(span.read, language))}`;
}
const badge = (state: SeasonState, copy: PageCopy): Html =>
  html`<span class="adv-state adv-state-${state === 'check' ? 'unknown' : state}">${copy.ruleState[state === 'check' ? 'unknown' : state]}</span>`;

const WINTER_LABELS = {
  reef: {en: 'Rockfish and lingcod, by boat', es: 'Peces de roca y bacalao largo, desde embarcación'},
  nearshore: {en: 'Nearshore rockfish, by boat', es: 'Peces de roca de aguas cercanas a la costa, desde embarcación'},
};
const winterReviews = (area: string, day: string) => ruleReviewsFor(`california-${area}`, day, 'boat').filter(r => r.related);
function reviewItem(review: RuleReview, lang: PageLanguage): Html | '' {
  const words = review.localized?.[lang];
  return words ? html`<li><strong class="adv-state adv-state-unknown">${words.label}</strong><br>
${words.reason} <small><a href="${review.source}" rel="noopener">${words.linkLabel}</a></small></li>` : '';
}

function rowItem(row: Row, name: string, today: string, copy: PageCopy, language: PageLanguage, changed: readonly string[], split = false): Html {
  const span = current(row.spans, today, undefined, changed);
  const winter = split && row.winter_label ? WINTER_LABELS[row.winter_label][language] : null;
  return html`<li><strong lang="${winter ? language : 'en'}">${winter ?? name}</strong> ${badge(span?.status ?? 'check', copy)}<br>
<span lang="en">${span?.text ?? unread(row.spans, today)}</span> <small>${cite(span, row.check, copy, language)}</small></li>`;
}
function answered(q: Question, id: string, today: string, copy: PageCopy, language: PageLanguage, changed: readonly string[], more: Html | '' = ''): Html {
  const span = current(q.spans, today, undefined, changed);
  return html`<section class="adv-card" aria-labelledby="${id}">
<h2 id="${id}" lang="en">${q.question}</h2>
<p lang="en">${span?.text ?? unread(q.spans, today)}</p>
<p class="adv-note">${copy.source}: ${cite(span, q.check, copy, language)}</p>
${more}
</section>`;
}

/** The dated status and season questions for a species page; '' for a fish without them. */
export function seasonStatus(key: string, today: string, language: PageLanguage, changed: readonly string[] = []): {top: Html; questions: Html} | null {
  if (!Object.hasOwn(SEASONS.answers, key)) return null;
  const copy = copyFor(language), rows = SEASONS.rows.filter(r => r.fish === key), lang = language === 'es' ? '?lang=es' : '';
  return {
    top: answered(SEASONS.answers[key]!, 'season-title', today, copy, language, changed, html`<ul class="adv-list">${rows.map(r => rowItem(r, r.where!, today, copy, language, changed, r.areas.some(area => winterReviews(area, today).length > 0)))}</ul>
<p><a class="adv-button" href="/?view=places${language === 'es' ? '&lang=es' : ''}">${copy.planTrip}</a></p>
<p class="adv-note"><a href="${IN_SEASON_PATH}${lang}" lang="en">See everything in season by area</a></p>`),
    questions: html`${SEASONS.questions[key]!.map((q, i) => answered(q, `season-q${i + 1}`, today, copy, language, changed))}`,
  };
}

/** GET /species/in-season. */
export function inSeasonPage(language: PageLanguage, settings: SiteSettings, clock: () => number = Date.now, changed: readonly string[] = []): string {
  const copy = copyFor(language), today = localDate(clock(), PACIFIC), lang = language === 'es' ? '?lang=es' : '', title = 'What is in season in California now?';
  const areas = Object.entries(SEASONS.areas), stateOf = (r: Row): SeasonState => current(r.spans, today, undefined, changed)?.status ?? 'check';
  const order: SeasonState[] = ['open', 'check', 'closed'];
  // One sentence on what is open everywhere, from the same rows, so it can never disagree with them.
  const everywhere = [...new Set(SEASONS.rows.filter(r => stateOf(r) === 'open').map(r => r.label))]
    .filter(label => areas.every(([id]) => SEASONS.rows.some(r => r.label === label && r.areas.includes(id) && stateOf(r) === 'open')));
  const answer = everywhere.length ? `Open in every ocean area today: ${everywhere.join('; ')}. Other seasons depend on the area, so pick yours below.` : 'Seasons depend on the area, and we have no current reading for this date. Use the CDFW link for your area below.';
  const body = html`<header class="adv-title">
<h1 lang="en">${title}</h1>
<p class="adv-sub"><time datetime="${today}">${longDate(today, language)}</time></p>
</header>
<section class="adv-card" aria-labelledby="now-title">
<h2 id="now-title" class="adv-visually-hidden" lang="en">Short answer</h2>
<p lang="en">${answer}</p>
<p class="adv-note" lang="en">Ocean waters only. Bays, rivers and protected areas have their own rules, and an open season still has size, bag and gear limits.</p>
<p><a class="adv-button" href="/?view=places${language === 'es' ? '&lang=es' : ''}">${copy.planTrip}</a></p>
<ul class="adv-inline">${areas.map(([id, a]) => html`<li><a href="#${id}" lang="en">${a.name}</a></li>`)}</ul>
</section>
${areas.map(([id, a]) => { const reviews = winterReviews(id, today); return html`<section class="adv-card" aria-labelledby="${id}">
<h2 id="${id}" lang="en">What is open in the ${a.name} area?</h2>
<p class="adv-note" lang="en">${a.line}. <a href="${a.url}" rel="noopener">CDFW page for this area</a></p>
<ul class="adv-list">${SEASONS.rows.filter(r => r.areas.includes(id)).sort((x, y) => order.indexOf(stateOf(x)) - order.indexOf(stateOf(y))).map(r => rowItem(r, r.label, today, copy, language, changed, reviews.length > 0))}${reviews.map(r => reviewItem(r, language))}</ul>
</section>`; })}
<nav class="adv-card" aria-labelledby="related-title">
<h2 id="related-title">${copy.relatedHeading}</h2>
<ul class="adv-inline">${Object.entries(SEASONS.answers).map(([key, q]) => html`<li><a href="/species/${key}${lang}" lang="en">${q.question}</a></li>`)}</ul>
</nav>`;
  return layout({language, kind: 'species', path: IN_SEASON_PATH, title: brandTitle(title), about: {type: 'Thing', name: 'California ocean fishing seasons'},
    description: 'What you can fish for in the California ocean today, by area: rockfish, Dungeness crab, salmon, lobster and more, with the date each rule was read.',
    crumbs: [{name: copy.species, path: '/species'}, {name: title, path: IN_SEASON_PATH}], advisor: 'enabled' in settings && settings.enabled === true, body}, settings);
}
