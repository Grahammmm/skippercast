// GET /species/<key> (docs/plans/text-advisor/08-website.md § Public pages;
// WH-4, TA-W1): the species' names in English and Spanish and its description
// (catalog/advisor/species-pages.json, TA-A3), its field marks and look-alikes
// (lookalikes.json), the rules card from advisor_rules at #rules with source and
// reviewed date (a stale row says "under review"; a species without its own row
// shows its parent group's, as get_rules does), recent catches of the species
// as links to verified reporting ports, and the method summary get_strategy
// gives. Fish flagged for release keep their ID cues and the catalog
// reminder. Only the rules table can supply limits or seasons, apart from the
// common questions (questions.ts), which carry their own source and review date
// and state a daily limit only while the rules card shows the same one.
import speciesPages from '../../../catalog/advisor/species-pages.json' with {type: 'json'};
import eatingAdvice from '../../../catalog/advisor/species-eating-advice.json' with {type: 'json'};
import speciesGuides from '../../../catalog/advisor/species-guides.json' with {type: 'json'};
import lookalikes from '../../../catalog/advisor/lookalikes.json' with {type: 'json'};
import coasts from '../../../catalog/coasts.json' with {type: 'json'};
import {canonicalSpecies, PROTECTED, speciesCues} from '../vision/species.ts';
import {PAGE_CATCH_DAYS, pageCatches} from './public-catches.ts';
import {strategyFor} from '../answers/advice.ts';
import {ruleKeys, isStale} from '../answers/rules.ts';
import type {RuleRow} from '../answers/rules.ts';
import {jurisdictionFor, regionConfig} from '../data/regions.ts';
import {primaryStrategies, searchMethods} from '../data/catalog.ts';
import {addDays, localDate, realDate, PACIFIC} from '../answers/time.ts';
import {PORT_IDS, portName, portRegion} from '../links.ts';
import {html, layout, copyFor, longDate, brandTitle, leadDescription, TITLE_MAX} from './render.ts';
import type {Html, SiteSettings} from './render.ts';
import {ruleReviewDate, type PageDeps} from './data.ts';
import {agreesWithRules, questionsBlock, questionsFor} from './questions.ts';
import {fishingSeason, MONTH_REVIEWED, MONTH_SOURCE} from './fishing-season.ts';
import {seasonStatus} from './season-status.ts';
import {watchedChanges} from '../admin/rules.ts';
import {FISHING_COPY} from '../../../web/advisor/fishing-copy.ts';
import type {PageCopy, PageLanguage} from '../../../web/advisor/copy.ts';
import type {Env} from '../../env.ts';

export const SPECIES_CATCH_DAYS = PAGE_CATCH_DAYS;
export const SPECIES_MAX_AGE = 900;       // 08: edge 15 min

interface SpeciesPage {names: {en: string; es: string}; parent: string | null; description: {en: string; es: string}; sources: string[]; /** Pages to read next. */ related?: string[]}
// A fish the advisor does not name (striped bass, corbina) has a guide instead of a method summary: a sourced where, when
// and what it eats (species-guides.json, AGE-3645).
// Text with no Spanish yet shows its English on both pages.
interface SpeciesGuide {names: {en: string; es?: string}; rules_key: string | null; description: {en: string; es?: string}; cues: {en: string[]; es?: string[]};
  guide: {where: string; when: string; bait: string | null; how?: string | null; apart?: string | null; eat?: string}; facts: Record<'scientific' | 'size' | 'range' | 'depth', string | null>; related: string[]; sources: string[]; checked: string}
const GUIDES = speciesGuides.species as Record<string, SpeciesGuide>;
const ALIASES = speciesGuides.aliases as Record<string, string>;
const PAGES: Record<string, SpeciesPage> = {...speciesPages.species, ...Object.fromEntries(Object.entries(GUIDES).map(([key, g]) => [key,
  {sources: g.sources, names: {en: g.names.en, es: g.names.es ?? g.names.en}, description: {en: g.description.en, es: g.description.es ?? g.description.en}, parent: null}]))};
interface Lookalike {lookalikes: string[]; source: string}
const LOOKALIKES = lookalikes.species as Record<string, Lookalike>;
const COASTS = coasts.regions as {id: string; name: string}[];

/** Every key a species page exists for (species-pages.json, then species-guides.json). */
export const SPECIES_PAGE_KEYS: readonly string[] = Object.keys(PAGES);
/** The page key for a path segment: a page key, or a synonym or alias of one (california-halibut -> halibut, calico-bass -> kelp-bass); null otherwise. */
export function speciesPageKey(segment: string): string | null {
  const name = canonicalSpecies(String(segment ?? '').toLowerCase());
  const key = Object.hasOwn(ALIASES, name) ? ALIASES[name]! : name;
  return Object.hasOwn(PAGES, key) ? key : null;
}

/** The look-alike entry of a key, through its synonyms (halibut uses california-halibut's). */
function lookalikeEntry(key: string): Lookalike | null {
  if (LOOKALIKES[key]) return LOOKALIKES[key]!;
  for (const [k, v] of Object.entries(LOOKALIKES)) if (canonicalSpecies(k) === key) return v;
  return null;
}

/** Catalog wording that a public page never carries: no probability or hotspot language (copy rules, 08). */
export function pageSafe(text: string | null | undefined): string | null {
  if (!text) return null;
  const kept = String(text).split(/(?<=[.!?])\s+/).filter(s => !/%|\bpercent|\bhot ?spots?\b|\bprobab|\bodds\b|\bchance\b/i.test(s)).join(' ').trim();
  return kept || null;
}

// ---- the rules card ----------------------------------------------------------------------

/** "Apr 1" from MM-DD; "Apr 1, 2026" from YYYY-MM-DD. */
function seasonDate(value: string, language: PageLanguage): string | null {
  // The editor accepts a recurring Feb 29. A non-leap year silently moves it to March.
  const iso = value.length === 10, day = iso ? value : `2024-${value}`;
  if (!realDate(day)) return null;
  const d = new Date(`${day}T12:00:00Z`);
  return new Intl.DateTimeFormat(language === 'es' ? 'es-MX' : 'en-US', {month: 'short', day: 'numeric', ...(iso ? {year: 'numeric'} : {}), timeZone: 'UTC'}).format(d);
}
function seasonText(row: RuleRow, copy: PageCopy, language: PageLanguage): string | null {
  if (row.bag_limit === 0) return copy.noTake;
  const {season_open: start, season_close: end} = row;
  if (start === null && end === null) return copy.noSeasonDates;
  if (!start || !end || start.length !== end.length || (start.length === 10 && start > end)) return null;
  const from = seasonDate(start, language), to = seasonDate(end, language);
  return from && to ? copy.seasonRange(from, to) : null;
}
const jurisdictionName = (id: string): string => { const coast = COASTS.find(c => `california-${c.id}` === id); return coast?.name ?? id; };

type PageRule = {row: RuleRow & {import_origin?: string | null}; group: boolean};
const pendingImport = ({row}: PageRule) => row.status === 'review' && row.import_origin === 'ca-rules-2026';

/** Two sections of the California code can share the same host and area. */
function sourceLabel(url: string, copy: PageCopy, date: string | null, language: PageLanguage): string {
  const host = url.split('/')[2] || copy.source;
  const section = url.match(/\/(\d+-CCR-[\d.]+)$/)?.[1];
  const name = section ? `${host} · ${section}` : host;
  return date ? copy.sourceChecked(name, longDate(date, language)) : name;
}

/** Where a guide's facts come from, one link per site, and the day they were read. */
const guideSources = (guide: SpeciesGuide, copy: PageCopy, language: PageLanguage): Html => {
  const hosts = new Map(guide.sources.map(url => [url.split('/')[2]!, url] as const).reverse());
  const links = [...hosts].reverse().map(([host, url], i) => html`${i ? ' · ' : ''}<a href="${url}" rel="noopener">${host}</a>`);
  return html`${copy.source}: ${links} · ${copy.checkedOn(longDate(guide.checked, language))}`;
};

/** Mid-sentence in English, only a place name keeps its capital: "striped bass", "Pismo clam", "China rockfish". */
const spokenName = (name: string, language: PageLanguage): string => language === 'en' && !/^(?:California|China|Chinook|Pacific|Pismo)\b/.test(name) ? name.charAt(0).toLowerCase() + name.slice(1) : name;

/** Key facts, one question per heading and the pages to read next. The guide's own text is English on both pages. */
function guideCards(guide: SpeciesGuide, name: string, copy: PageCopy, language: PageLanguage): Html {
  const facts = (['scientific', 'size', 'range', 'depth'] as const).filter(f => guide.facts[f]);
  const spoken = spokenName(name, language);
  const answers = (['where', 'when', 'how', 'bait', 'apart', 'eat'] as const).filter(q => guide.guide[q]);
  return html`<section class="adv-card" aria-labelledby="facts-title">
<h2 id="facts-title">${copy.factsHeading}</h2>
<dl class="adv-facts">${facts.map(f => html`<div><dt>${copy.guideFacts[f]}</dt><dd lang="${f === 'scientific' ? 'la' : 'en'}">${guide.facts[f]}</dd></div>`)}</dl>
</section>
${answers.map(q => html`<section class="adv-card" aria-labelledby="${q}-title">
<h2 id="${q}-title">${copy.guideQuestions[q](spoken)}</h2>
<p lang="en">${guide.guide[q]}</p>
</section>`)}
${relatedCard(guide.related, copy, language)}`;
}

/** The state's eating advice for a fish without a guide. Its text is English on both pages, as in the guides. */
const EATING = eatingAdvice.species as Record<string, {en: string; posters: string[]}>, POSTERS = eatingAdvice.posters as Record<string, {name: string; url: string}>;
const eatCard = (eat: {en: string; posters: string[]}, name: string, copy: PageCopy, language: PageLanguage): Html => html`<section class="adv-card" aria-labelledby="eat-title">
<h2 id="eat-title">${copy.guideQuestions.eat(spokenName(name, language))}</h2>
<p lang="en">${eat.en}</p>
<p class="adv-note">${copy.source}: ${eat.posters.map((id, i) => html`${i ? ' · ' : ''}<a href="${POSTERS[id]!.url}" rel="noopener">OEHHA, ${POSTERS[id]!.name}</a>`)} · ${copy.checkedOn(longDate(eatingAdvice.checked, language))}</p>
</section>`;

const relatedCard = (related: readonly string[], copy: PageCopy, language: PageLanguage): Html => html`<nav class="adv-card" aria-labelledby="related-title">
<h2 id="related-title">${copy.relatedHeading}</h2>
<ul class="adv-inline">${related.map(k => html`<li><a href="/species/${k}${language === 'es' ? '?lang=es' : ''}">${PAGES[k]!.names[language]}</a></li>`)}</ul>
</nav>`;
/** Every species page with its name, for the index. */
export const speciesNames = (language: PageLanguage): {key: string; name: string}[] => SPECIES_PAGE_KEYS.map(key => ({key, name: PAGES[key]!.names[language]}));

/** Active and review rows of every jurisdiction for the key (and its group), the default region's jurisdiction first, never retired. */
export async function speciesRules(db: D1Database, key: string, firstJurisdiction: string | null): Promise<PageRule[]> {
  const {species, group} = ruleKeys(key), keys = [...species, ...group];
  const marks = keys.map(() => '?').join(',');
  // This is the curated rules catalog. A row cap before resolving each
  // jurisdiction can hide a specific restriction behind its group rows.
  const rows = (await db.prepare(`SELECT * FROM advisor_rules WHERE species_key IN (${marks}) AND status IN ('active','review')
      ORDER BY CASE WHEN jurisdiction=? THEN 0 ELSE 1 END, jurisdiction, CASE WHEN region='*' THEN 1 ELSE 0 END, region, species_key, species_label`)
    .bind(...keys, firstJurisdiction ?? '').all<PageRule['row']>()).results;
  // Prefer own-species rows independently in each jurisdiction; keep the group's
  // rows only where that jurisdiction has no own rows. Filtering preserves SQL order.
  const ownJurisdictions = new Set(rows.filter(r => species.includes(r.species_key)).map(r => r.jurisdiction));
  return rows.filter(row => species.includes(row.species_key) || !ownJurisdictions.has(row.jurisdiction))
    .map(row => ({row, group: !species.includes(row.species_key)}));
}

/** True while the card holds a rule's numbers back: under review, past its review date or with an unreadable date. An unreadable season does the same. */
const heldBack = (row: RuleRow, reviewed: string | null, today: string): boolean => !reviewed || !realDate(row.review_due) || isStale(row, today);
/** The daily limit each rule on the card shows, null where the card does not show one. */
const shownLimits = (rules: PageRule[], copy: PageCopy, language: PageLanguage, today: string, now: number): (number | null)[] => rules.map(rule =>
  !seasonText(rule.row, copy, language) || heldBack(rule.row, ruleReviewDate(rule.row, today, now), today) ? null : rule.row.bag_limit);

function rulesCard(rules: PageRule[], copy: PageCopy, language: PageLanguage, today: string, now: number, reminder?: Html): Html {
  const groups = new Map<string, PageRule[]>();
  // The private import includes multiple provisional rows per source and area.
  // Until confirmed, link to the dated source without repeating draft limits or notes.
  const pending = new Map<string, {url: string; date: string | null; areas: Set<string>}>();
  for (const rule of rules) {
    const {row} = rule;
    if (pendingImport(rule)) {
      const date = ruleReviewDate(row, today, now), url = row.source_url;
      const key = JSON.stringify([url, date]);
      const entry = pending.get(key) ?? {url, date, areas: new Set<string>()};
      entry.areas.add(jurisdictionName(row.jurisdiction));
      pending.set(key, entry);
    } else {
      const list = groups.get(row.jurisdiction) ?? [];
      list.push(rule);
      groups.set(row.jurisdiction, list);
    }
  }
  const map = html`<a href="https://wildlife.ca.gov/OceanSportfishMap">${copy.checkRulesMap}</a>`;
  const names = new Intl.ListFormat(language);
  return html`<section class="adv-card" id="rules" aria-labelledby="rules-title">
<h2 id="rules-title">${copy.rulesHeading}</h2>
${reminder}
${pending.size ? html`<p class="adv-warn"><strong>${copy.underReview}</strong> · ${map}</p>
<details><summary>${copy.sourcesHeading}</summary>
<ul class="adv-list adv-sources">${[...pending.values()].map(({url, date, areas}) => html`<li>
<a href="${url}" rel="noopener">${sourceLabel(url, copy, date, language)} · ${names.format(areas)}</a></li>`)}
</ul></details>` : ''}
${groups.size ? [...groups].map(([jurisdiction, list]) => html`<h3>${copy.regionRule(jurisdictionName(jurisdiction))}</h3>
${list.map(({row, group}) => {
    const reviewed = ruleReviewDate(row, today, now);
    const season = seasonText(row, copy, language);
    const stale = !season || heldBack(row, reviewed, today);
    const facts: [string, Html | string][] = [];
    // Keep the source and any no-take warning while a rule needs confirmation.
    if (stale) {
      if (row.bag_limit === 0) facts.push([copy.season, copy.noTake]);
      else if (!season || (row.season_open === null && row.season_close === null)) {
        facts.push([copy.season, copy.noSeasonDates]);
      }
    } else {
      if (row.size_min_in !== null) facts.push([copy.minSize, copy.inches(row.size_min_in)]);
      if (row.size_max_in !== null) facts.push([copy.maxSize, copy.inches(row.size_max_in)]);
      if (row.bag_limit !== null || row.bag_notes) facts.push([copy.bag, [row.bag_limit !== null ? copy.bagValue(row.bag_limit) : '', row.bag_notes ?? ''].filter(Boolean).join('. ')]);
      facts.push([copy.season, season]);
      if (row.depth_limit_ft !== null) facts.push([copy.depth, copy.feetMax(row.depth_limit_ft)]);
      if (row.area_notes) facts.push([copy.area, row.area_notes]);
      if (row.gear_notes) facts.push([copy.gear, row.gear_notes]);
    }
    facts.push([copy.source, html`<a href="${row.source_url}" rel="noopener">${row.source_name}</a>`]);
    if (reviewed) facts.push([copy.reviewed, longDate(reviewed, language)]);
    const regionName = row.region !== '*' ? ((regionConfig(row.region) as {name?: string} | null)?.name ?? row.region) : null;
    return html`<article class="adv-rule${stale ? ' is-stale' : ''}">
<h4>${group ? copy.groupRule(row.species_label) : row.species_label}${regionName ? html` <span class="adv-muted">${regionName}</span>` : ''}${stale ? html` <span class="adv-state adv-state-review">${copy.underReview}</span>` : ''}</h4>
${stale ? html`<p class="adv-warn">${copy.underReviewNote}</p>` : ''}
<dl class="adv-facts">${facts.map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>
</article>`;
  })}`) : reminder || pending.size ? '' : html`<p>${copy.rulesNone} ${map}</p>`}
</section>`;
}

// ---- recent catches ----------------------------------------------------------------------

/** One link per built port across the entire window. Collapse repeated catch
 * lines inside D1, without a statewide row limit that hides quieter ports.
 * Neither totals, trip dates nor boat identities leave the query. An exact
 * label can still name a member of a broader group, e.g. vermilion. */
export async function recentCatches(db: D1Database, key: string, from: string, to: string, now: number): Promise<string[]> {
  const ports = [...PORT_IDS].filter(id => regionConfig(portRegion(id)));
  const lines = await pageCatches(db, ports, from, to, now);
  const found = new Set(lines.filter(c => c.key === key || c.exact === key).map(c => c.port));
  return ports.filter(id => found.has(id));
}

// ---- the page ----------------------------------------------------------------------------

/** The page for a page key (speciesPageKey), or null when there is none. */
export async function speciesPage(env: Env, key: string, language: PageLanguage, settings: SiteSettings & {regionDefault: string}, deps: PageDeps = {}): Promise<string | null> {
  const page = PAGES[key];
  if (!page) return null;
  const db = env.DB!, copy = copyFor(language), now = (deps.clock ?? Date.now)();
  const tz = regionConfig(settings.regionDefault)?.timezone ?? PACIFIC, today = localDate(now, tz);
  const lang = language === 'es' ? '?lang=es' : '';
  const name = page.names[language];
  const look = lookalikeEntry(key);
  const guide = Object.hasOwn(GUIDES, key) ? GUIDES[key]! : null;
  const cues = guide ? guide.cues[language] ?? guide.cues.en : speciesCues(key, language);
  const english = guide && language === 'es' && !guide.description.es ? html` lang="en"` : '';
  const release = PROTECTED.find(p => p.key === key && p.must_release);
  const reminder = release ? html`<p class="adv-warn">${copy.releaseReminder}
<a href="${release.source}" rel="noopener">${copy.releaseSource}</a></p>` : undefined;
  const others = [...new Set((look?.lookalikes ?? []).map(canonicalSpecies))].filter(k => k !== key && PAGES[k]);
  const [rules, catches] = await Promise.all([
    guide && !guide.rules_key ? [] : speciesRules(db, guide?.rules_key ?? key, jurisdictionFor(settings.regionDefault)),
    release ? [] : recentCatches(db, key, addDays(today, -(SPECIES_CATCH_DAYS - 1)), today, now),
  ]);
  // A general rockfish limit or method can contradict an individual release
  // reminder. Only show the species' own no-take rule alongside it.
  const applicable = release ? rules.filter(r => !r.group && r.row.bag_limit === 0) : rules;
  const card = rulesCard(applicable, copy, language, today, now, reminder);
  // The survey behind the monthly score has no boat catches of the guide fish. A mixed-fish score would contradict their months.
  const open = seasonStatus(key, today, language, await watchedChanges(db));
  const season = release || guide ? null : fishingSeason(today, key), rating = FISHING_COPY[language];
  const strategy = release ? null : strategyFor(key, settings.regionDefault);
  const how = (strategy?.how ?? []).map(pageSafe).filter((s): s is string => Boolean(s)).slice(0, 3);
  // These fixed catalog fields also contain opening dates, limits or gear
  // requirements. Only the dated, jurisdiction-specific rules card can supply those.
  const methods: [string, string | null][] = strategy ? [
    [copy.rig, ['salmon', 'lobster', 'dungeness', 'pacific-halibut'].includes(strategy.target) ? null : pageSafe(strategy.rig)],
    [copy.baitOrLure, pageSafe(strategy.bait_or_lure)], [copy.where, pageSafe(strategy.general_area)],
    [copy.when, ['lobster', 'whitefish', 'white-seabass', 'sheephead'].includes(strategy.target) ? null : pageSafe(strategy.season_note)],
  ] : [];
  const shown = methods.filter((m): m is [string, string] => Boolean(m[1]));
  const sources = [...new Set([...page.sources, ...(look?.source ? [look.source] : [])])].filter(u => /^https:\/\//.test(u));
  const faq = questionsBlock(release ? [] : questionsFor('species', key, today).filter(q => agreesWithRules(q, shownLimits(applicable, copy, language, today, now))), language);

  const body = html`<header class="adv-title">
<h1>${name}</h1>
${page.names.en === page.names.es ? '' : html`<p class="adv-sub">${copy.speciesNames(page.names.en, page.names.es)}</p>`}
</header>
${release ? card : ''}
${open?.top}
<section class="adv-card" aria-labelledby="about-title">
<h2 id="about-title" class="adv-visually-hidden">${name}</h2>
<p${english}>${page.description[language]}</p>
${guide ? html`<p class="adv-note">${guideSources(guide, copy, language)}</p>` : ''}
${release || open ? '' : html`<p><a class="adv-button" href="/?view=places${language === 'es' ? '&lang=es' : ''}">${copy.planTrip}</a></p>`}
${guide ? '' : html`<p><strong>${rating.monthly} · ${season ? Math.round(season.points) : 0}/10</strong> · <time datetime="${today}">${today}</time></p>
${season ? html`<p>${rating.season}</p>
<details><summary>ⓘ ${rating.basis}</summary>
<p>${season.target ? rating.specific : rating.mixed} ${rating.boats} ${rating.history}</p>
<p class="adv-note"><a href="${MONTH_SOURCE}">${rating.credit}</a> · ${MONTH_REVIEWED}</p>
</details>` : html`<p>${rating.release}</p>`}`}
</section>
<section class="adv-card" aria-labelledby="id-title">
<h2 id="id-title">${copy.idHeading}</h2>
${cues.length ? html`<ul class="adv-list"${english}>${cues.map(c => html`<li>${c}</li>`)}</ul>` : html`<p>${copy.idNone}</p>`}
${others.length ? html`<h3>${copy.lookalikesHeading}</h3><ul class="adv-inline">${others.map(k => html`<li><a href="/species/${k}${lang}">${PAGES[k]!.names[language]}</a></li>`)}</ul>` : ''}
</section>
${open?.questions}
${release ? '' : card}
${release ? '' : html`<section class="adv-card" aria-labelledby="catches-title">
<h2 id="catches-title">${copy.catchesHeading}</h2>
${catches.length ? html`<ul class="adv-inline">${catches.map(port => html`<li><a href="/ports/${port}${lang}">${portName(port)}</a></li>`)}</ul>
<p class="adv-note">${copy.catchesNote}</p>` : html`<p>${copy.catchesNone}</p>`}
<p class="adv-note"><time datetime="${today}">${longDate(today, language)}</time></p>
</section>
${guide ? guideCards(guide, name, copy, language) : html`<section class="adv-card" aria-labelledby="strategy-title">
<h2 id="strategy-title">${copy.strategyHeading}</h2>
${how.length || shown.length ? html`${copy.strategyLanguageNote ? html`<p class="adv-note">${copy.strategyLanguageNote}</p>` : ''}
<div lang="en">
${how.length ? html`<ul class="adv-list">${how.map(s => html`<li>${s}</li>`)}</ul>` : ''}
${shown.length ? html`<dl class="adv-facts">${shown.map(([k, v]) => html`<div><dt lang="${language}">${k}</dt><dd>${v}</dd></div>`)}</dl>` : ''}
</div>
<p class="adv-note">${copy.methodReviews(longDate(primaryStrategies.reviewed_at, language), longDate(searchMethods.reviewed_at, language))}</p>` : html`<p>${copy.strategyNone}</p>`}
</section>`}`}
${!guide && Object.hasOwn(EATING, key) ? eatCard(EATING[key]!, name, copy, language) : ''}
${!guide && page.related ? relatedCard(page.related, copy, language) : ''}
${faq.card}
${sources.length ? html`<section class="adv-card" aria-labelledby="sources-title">
<h2 id="sources-title">${copy.sourcesHeading}</h2>
${guide ? html`<p class="adv-note">${copy.checkedOn(longDate(guide.checked, language))}</p>` : ''}
<ul class="adv-list adv-sources">${sources.map(u => html`<li><a href="${u}" rel="noopener">${u.replace(/^https:\/\//, '')}</a></li>`)}</ul>
</section>` : ''}`;
  const title = open && language === 'en' ? `${name} season: open or closed?` : release ? copy.releaseTitle(name) : guide ? copy.guideTitle(name) : copy.speciesTitle(name, catches.length > 0);
  // Keep space for the guide's identification details and the rules pointer; the reporting ports are listed below.
  const pointer = copy.speciesPointer(applicable.some(rule => !pendingImport(rule)));
  return layout({language, kind: 'species', path: `/species/${key}`, title: brandTitle(!release && !guide && title.length > TITLE_MAX ? copy.speciesTitle(name, false) : title),
    description: release ? `${name} · ${copy.releaseReminder} ${copy.releaseSource}` : leadDescription(page.description[language], pointer) ?? `${copy.speciesRecognize(name)} ${pointer}`,
    about: {type: 'Thing', name, ...(page.names[language === 'es' ? 'en' : 'es'] ? {alternateName: page.names[language === 'es' ? 'en' : 'es']} : {})},
    questions: faq.questions, crumbs: [{name: copy.species, path: '/species'}, {name, path: `/species/${key}`}], advisor: 'enabled' in settings && settings.enabled === true, body}, settings);
}
