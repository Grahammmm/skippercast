// AGE-3645: GET /species and GET /ports, the lists the page trail leads to. Same gate, cache and shell as the pages they list.
// English body in both languages, as on /species/in-season; the names are the pages' own.
import coasts from '../../../catalog/coasts.json' with {type: 'json'};
import portData from '../../../catalog/home-ports.json' with {type: 'json'};
import {portExists} from './port.ts';
import {html, layout, copyFor, brandTitle} from './render.ts';
import type {Html, SiteSettings} from './render.ts';
import {speciesNames} from './species.ts';
import {IN_SEASON_PATH} from './season-status.ts';
import type {PageLanguage} from '../../../web/advisor/copy.ts';

export const SPECIES_INDEX = '/species', PORTS_INDEX = '/ports';
/** `places`: the /places pages answer too (PUBLIC_PAGES_ENABLED), so they may be linked. */
interface IndexOptions {places: boolean}

function indexPage(path: string, crumb: string, title: string, description: string, lead: Html, lists: Html, language: PageLanguage, settings: SiteSettings, links: Html): string {
  return layout({language, kind: 'index', path, title: brandTitle(title), description, crumbs: [{name: crumb, path}], advisor: 'enabled' in settings && settings.enabled === true,
    body: html`<header class="adv-title"><h1 lang="en">${title}</h1></header>
<section class="adv-card" aria-labelledby="list-title">
<h2 id="list-title" class="adv-visually-hidden" lang="en">About this list</h2>
<p lang="en">${lead}</p>
<ul class="adv-inline">${links}</ul>
</section>
${lists}`}, settings);
}
const placesLink = ({places}: IndexOptions): Html | string => places ? html`<li><a href="/places" lang="en">Piers, beaches and launches</a></li>` : '';

export function speciesIndexPage(language: PageLanguage, settings: SiteSettings, options: IndexOptions): string {
  const copy = copyFor(language), lang = language === 'es' ? '?lang=es' : '', names = speciesNames(language).sort((a, b) => a.name.localeCompare(b.name, language));
  return indexPage(SPECIES_INDEX, copy.species, 'California ocean fish and shellfish', `How to identify ${names.length} California ocean fish and shellfish, with links to the fishing rules for each and what is in season now.`,
    html`${names.length} guides: how to tell each one apart, and where its rules stand. A fish on this list may be closed or protected, so read its rules first.`,
    html`<section class="adv-card" aria-labelledby="all-title"><h2 id="all-title" lang="en">All guides, A to Z</h2>
<ul class="adv-inline">${names.map(({key, name}) => html`<li><a href="/species/${key}${lang}">${name}</a></li>`)}</ul></section>`,
    language, settings, html`<li><a href="${IN_SEASON_PATH}${lang}" lang="en">What is in season now</a></li><li><a href="${PORTS_INDEX}${lang}" lang="en">Ports</a></li>${placesLink(options)}`);
}

export function portsIndexPage(language: PageLanguage, settings: SiteSettings, options: IndexOptions): string {
  const copy = copyFor(language), lang = language === 'es' ? '?lang=es' : '', ports = portData.ports.filter(p => portExists(p.id));
  return indexPage(PORTS_INDEX, copy.ports, 'California fishing ports and forecasts', `Wind, swell, tides, water temperature and fishing rules for ${ports.length} California ports, from Crescent City to San Diego.`,
    html`Pick a port for its wind, swell, tides and nearby seasons. Ports run north to south.`,
    html`${coasts.regions.map(c => ({...c, ports: ports.filter(p => c.packages.includes(p.region))})).filter(c => c.ports.length).map(c => html`<section class="adv-card" aria-labelledby="${c.id}">
<h2 id="${c.id}" lang="en">${c.name} coast</h2>
<ul class="adv-inline">${c.ports.map(p => html`<li><a href="/ports/${p.id}${lang}">${p.name}</a></li>`)}</ul></section>`)}`,
    language, settings, html`<li><a href="${SPECIES_INDEX}${lang}" lang="en">Fish guides</a></li>${placesLink(options)}`);
}
