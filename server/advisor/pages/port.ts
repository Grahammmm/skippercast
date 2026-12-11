// GET /ports/<port-id> (docs/plans/text-advisor/08-website.md § Public pages;
// WH-4, TA-W1): fishing-window conditions and a species-only summary of
// published, verified first-party reports. No stored Advisor prose, landing
// feed catches, boat identity, trip-level detail or counts are rendered here.
import ports from '../../../catalog/home-ports.json' with {type: 'json'};
import coasts from '../../../catalog/coasts.json' with {type: 'json'};
import speciesPages from '../../../catalog/advisor/species-pages.json' with {type: 'json'};
import aliases from '../../../catalog/advisor/port-aliases.json' with {type: 'json'};

import {dailyInputs, conditionsText, seasonOpen} from '../answers/reports.ts';
import type {DailyInputs} from '../answers/reports.ts';
import {targetSpecies} from '../answers/confidence.ts';
import {regionConfig} from '../data/regions.ts';
import {lookupRules} from '../answers/rules.ts';
import {addDays, localDate} from '../answers/time.ts';
import {portName, portRegion, PORT_IDS} from '../links.ts';
import {html, layout, copyFor, countLines} from './render.ts';
import type {Html, SiteSettings} from './render.ts';
import type {PageDeps} from './data.ts';
import type {PageLanguage, RuleState} from '../../../web/advisor/copy.ts';
import type {Env} from '../../env.ts';

export const PORT_REPORT_DAYS = 14;
export const PORT_MAX_AGE = 300;          // 08: edge 5 min
const PAGES = speciesPages.species as Record<string, {names: {en: string; es: string}}>;
const COASTS = coasts.regions as {id: string; name: string; packages: string[]; targets: string[]}[];

/** The ports a page exists for: catalog ports whose region manifest is built (draft regions are not). */
export const portExists = (id: string): boolean => PORT_IDS.has(id) && Boolean(regionConfig(portRegion(id)));
/** Ports of active regions (the sitemap's list). */
export const activePortIds = (): string[] => ports.ports.filter(p => regionConfig(p.region)?.status === 'active').map(p => p.id);

/** Only whole aliases identifying exactly one existing port are redirectable. */
export function portPageKey(segment: string): string | null {
  const name = segment.trim().toLowerCase();
  if (!name || name.length > 200) return null;
  const matches = ports.ports.filter(p => [p.id, ...(aliases.ports as Record<string, {aliases: string[]; landing_names: string[]}>)[p.id]?.aliases ?? [],
    ...(aliases.ports as Record<string, {aliases: string[]; landing_names: string[]}>)[p.id]?.landing_names ?? []].some(v => v.toLowerCase() === name));
  return matches.length === 1 && portExists(matches[0]!.id) ? matches[0]!.id : null;
}

/** The coastal-directory targets for a region (catalog/coasts.json), else the region's own species list. */
export function regionTargets(regionId: string): string[] {
  return COASTS.find(c => c.packages.includes(regionId))?.targets ?? regionConfig(regionId)?.species ?? [];
}
/** The species-page keys a region's targets cover, in target order ('reef' is lingcod and rockfish). */
export function portSpeciesKeys(regionId: string): string[] {
  const out: string[] = [];
  for (const target of regionTargets(regionId)) for (const key of targetSpecies(target)) if (PAGES[key] && !out.includes(key)) out.push(key);
  return out;
}

/** Today's season state for one species in a region: stale rows are "under review", no row "check the rules". */
export async function ruleState(db: D1Database, region: string, key: string, date: string, now: number): Promise<RuleState> {
  const rows = await lookupRules(db, {region, speciesKey: key, now});
  const row = rows.find(r => r.applies_as === 'species') ?? rows[0];
  if (!row) return 'unknown';
  if (row.stale) return 'review';
  const open = seasonOpen(row, date);
  return open === false ? 'closed' : 'open';
}

async function recentSpecies(db: D1Database, port: string, date: string, language: PageLanguage): Promise<string[]> {
  const {results} = await db.prepare(`SELECT r.counts_json FROM advisor_reports r JOIN advisor_boats b ON b.id=r.boat_id
      WHERE r.port=? AND r.status='published' AND r.verified=1 AND b.status='verified' AND r.source IN ('text','count-board')
      AND r.report_date>=? AND r.report_date<=? ORDER BY r.report_date DESC, r.published_at DESC, r.id LIMIT 60`)
    .bind(port, addDays(date, 1 - PORT_REPORT_DAYS), date).all<{counts_json: string}>();
  const species = new Set<string>();
  for (const report of results) for (const c of countLines(report.counts_json)) {
    const page = Object.hasOwn(PAGES, c.species_key) ? PAGES[c.species_key] : undefined;
    if (page && ((c.kept ?? 0) > 0 || (c.released ?? 0) > 0)) species.add(page.names[language]);
    if (species.size === 3) return [...species];
  }
  return [...species];
}

const range = (r: [number, number] | null | undefined): string | null => r ? (r[0] === r[1] ? String(r[0]) : `${r[0]}-${r[1]}`) : null;

function conditionsSection(inputs: DailyInputs, language: PageLanguage): Html {
  const copy = copyFor(language), d = inputs.conditions.day;
  const seas = range(d?.seas_ft), wind = range(d?.wind_kt), comfort = d?.comfort ? copy.comfort[d.comfort] : undefined;
  const rows: [string, string][] = [];
  if (seas) rows.push([copy.seas, copy.seasValue(seas, d?.sea_period_s ?? null)]);
  if (wind) rows.push([copy.wind, copy.windValue(wind, d?.wind_from ?? null)]);
  if (comfort) rows.push([copy.ride, copy.rideValue(comfort)]);
  return html`<section class="adv-card" aria-labelledby="conditions-title">
<h2 id="conditions-title">${copy.conditionsHeading}${d ? html` <time datetime="${inputs.date}">${inputs.date}</time>` : ''}</h2>
${inputs.conditions.advisories.length ? html`<div class="adv-advisories" role="note"><h3>${copy.advisoriesHeading}</h3><ul>${inputs.conditions.advisories.map(a => html`<li>${a}</li>`)}</ul></div>` : ''}
${rows.length ? html`<dl class="adv-facts">${rows.map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>` : html`<p>${copy.conditionsNone}</p>`}
<p class="adv-note">${copy.forecastNote}</p>
</section>`;
}

/** The page, or null for an unknown port. */
export async function portPage(env: Env, id: string, language: PageLanguage, settings: SiteSettings, deps: PageDeps = {}): Promise<string | null> {
  if (!portExists(id)) return null;
  const db = env.DB!, copy = copyFor(language), now = (deps.clock ?? Date.now)();
  const regionId = portRegion(id)!, region = regionConfig(regionId)!;
  const date = localDate(now, region.timezone), name = portName(id) ?? id;
  const inputs = await dailyInputs(env, id, date, deps, now);
  const keys = portSpeciesKeys(regionId);
  const [catches, states] = await Promise.all([
    recentSpecies(db, id, date, language),
    Promise.all(keys.map(key => ruleState(db, regionId, key, date, now))),
  ]);
  const lang = language === 'es' ? '?lang=es' : '';
  const regionName = (region as {name?: string}).name ?? regionId;
  const port = ports.ports.find(p => p.id === id && p.region === regionId);
  const map = port && /^[a-z0-9-]+$/.test(regionId) ? `/map?${new URLSearchParams({region: regionId, port: id})}` : null;


  const body = html`<header class="adv-title">
<h1>${copy.portTitle(name)}</h1>
<p class="adv-sub">${copy.portRegion(regionName)}</p>
</header>
<section class="adv-card adv-today" aria-labelledby="today-title">
<h2 id="today-title">${copy.todayHeading}</h2>
<p>${conditionsText(inputs.conditions, language)}</p>
</section>
<section class="adv-card" aria-labelledby="reports-title">
<h2 id="reports-title">${copy.reportsHeading}</h2>
<p>${catches.length ? copy.recentCatch(new Intl.ListFormat(language).format(catches), name) : copy.reportsNone}</p>
</section>
${conditionsSection(inputs, language)}
${map ? html`<section class="adv-card"><a href="${map}" data-port-map>${copy.openPortMap(name)}</a></section>` : ''}

<section class="adv-card" aria-labelledby="seasons-title">
<h2 id="seasons-title">${copy.seasonsHeading}</h2>
<ul class="adv-seasons">${keys.map((key, i) => html`<li><a href="/species/${key}${lang}#rules">${PAGES[key]!.names[language]}</a> <span class="adv-state adv-state-${states[i]!}">${copy.ruleState[states[i]!]}</span></li>`)}</ul>
<p class="adv-note">${copy.seasonsNote}</p>
</section>`;
  return layout({language, kind: 'port', path: `/ports/${id}`, title: `${copy.portTitle(name)} · SkipperCast`, description: copy.portDescription(name),
    crumbs: [{name: copy.ports, path: null}, {name, path: `/ports/${id}`}], region: regionId,
    about: {type: 'Place', name, region: regionName, ...(port?.match ? {geo: port.match as [number, number]} : {})},
    ctaMessage: copy.portCtaMessage(name), noindex: !inputs.conditions.day, advisor: 'enabled' in settings && settings.enabled === true, body}, settings);
}
