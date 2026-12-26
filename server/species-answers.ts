// AGE-3645 (Duet task Grahammmm/duet-hermes#260): crawlable answer pages at /species/<slug> for eight California
// sport fish, answering "when and where to fish for <fish> in California" from repository data only: the rules
// table (catalog/advisor/ca-rules-2026.json, every row with its official source link and checked date), the map
// regions whose targets include the fish (regions/*/region.json, injected as REGIONS), and the method
// note already in catalog/search-methods.json. Rendered into the readable-page shell (dist/coast-readable.html),
// so they look like /about and /methodology. They answer only while the advisor's own species pages are off
// (routes/species-answers.ts); no catch, bite or hotspot claim is made, and every rules block says to check CDFW.
import rulesTable from '../catalog/advisor/ca-rules-2026.json' with {type: 'json'};
import datedRules from '../catalog/advisor/dated-rules.json' with {type: 'json'};
import searchMethods from '../catalog/search-methods.json' with {type: 'json'};
import coasts from '../catalog/coasts.json' with {type: 'json'};
import {escape as esc} from '../packages/coast/src/information.ts';
import {publicPageTags} from '../packages/coast/src/public-page.ts';

export interface AnswerSpecies {slug: string; name: string; phrase: string; keys: readonly string[]; target: string | null; method: string | null}
/** The eight pages: the rules table keys they quote, the planner target (region.json species key) and the method entry. */
export const ANSWER_SPECIES: readonly AnswerSpecies[] = [
  {slug: 'california-halibut', phrase: 'California halibut', name: 'California halibut', keys: ['halibut'], target: 'halibut', method: 'halibut'},
  {slug: 'white-seabass', phrase: 'white seabass', name: 'White seabass', keys: ['white-seabass'], target: 'white-seabass', method: 'white-seabass'},
  {slug: 'lingcod', phrase: 'lingcod', name: 'Lingcod', keys: ['lingcod'], target: 'reef', method: 'reef'},
  {slug: 'rockfish', phrase: 'rockfish', name: 'Rockfish', keys: ['rockfish'], target: 'reef', method: 'reef'},
  {slug: 'calico-bass', phrase: 'calico bass', name: 'Calico bass (kelp bass)', keys: ['kelp-bass'], target: 'kelp-bass', method: 'kelp-bass'},
  {slug: 'yellowtail', phrase: 'California yellowtail', name: 'California yellowtail', keys: ['yellowtail'], target: 'yellowtail', method: 'yellowtail'},
  {slug: 'striped-bass', phrase: 'striped bass', name: 'Striped bass', keys: ['striped-bass'], target: null, method: null},
  {slug: 'chinook-salmon', phrase: 'Chinook salmon', name: 'Chinook salmon', keys: ['salmon'], target: 'salmon', method: 'salmon'},
];
export const ANSWER_PATHS: readonly string[] = ANSWER_SPECIES.map(s => `/species/${s.slug}`);
export const answerSpecies = (slug: string): AnswerSpecies | null => ANSWER_SPECIES.find(s => s.slug === slug) ?? null;

interface Row {id: string; jurisdiction: string; species_key: string; species_label: string; size_min_in: number | null; bag_limit: number | null;
  bag_notes: string | null; depth_limit_ft: number | null; gear_notes: string | null; season_open: string | null; season_close: string | null; area_notes: string | null;
  source_name: string; source_url: string; checked: string}
const ROWS = rulesTable as Row[];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
interface Also {applies: (keys: readonly string[], rows: readonly Row[]) => boolean; text: string; url: string; source: string; checked: string}
const BOOKLET = {url: 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=239985', source: 'CDFW 2026 Ocean Sport Fishing Regulations', checked: '2026-12-23'};
const groundfish = (keys: readonly string[]): boolean => keys.some(k => k === 'rockfish' || k === 'lingcod');
/** Rules no row of the table carries, because they hold for a place or a method and not for a fish and a season. */
const PLACE_RULES: readonly Also[] = [
  {...BOOKLET, applies: groundfish, text: 'Eight Groundfish Exclusion Areas off Southern California are closed to rockfish and lingcod all year (14 CCR 27.50).'},
  {applies: groundfish, text: 'Cordell Bank, in the San Francisco area, is closed to all groundfish fishing, rockfish and lingcod included.',
    url: 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary', source: 'CDFW groundfish summary', checked: '2026-12-23'},
  {applies: keys => keys.includes('salmon'), text: 'Some river mouths are closed to salmon: the Smith River mouth and the Klamath River mouth all year, with a larger Klamath closure in August, and the Eel River mouth in August and September (14 CCR 27.75).',
    url: 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=242581&inline', source: 'CDFW 2026 Ocean Salmon Sport Regulations', checked: '2026-12-23'},
  {...BOOKLET, applies: (_, rows) => rows.some(r => /spear/i.test(r.gear_notes ?? '')), text: 'No one may have or use a spear within 100 yards of the mouth of any stream in ocean waters north of Ventura County (14 CCR 28.90).'},
];
/** Rules with their own dates: gear rules for every fish, and a limit that differs from a row still shown (the 2027 federal vermilion limit). */
const DATED: readonly Also[] = datedRules.rules.flatMap(r => {
  const text = r.species ? r.photo_note?.en : r.rule;
  return text ? [{applies: (keys: readonly string[]) => !r.species || r.species.some(k => keys.includes(k)), url: r.source_url, source: r.source_name, checked: r.checked,
    text: `From ${day(r.valid_from) ?? r.valid_from} to ${day(r.valid_through) ?? r.valid_through}: ${text.replace(/\.$/, '')}.`}] : [];
});
const METHODS = searchMethods.species as Record<string, {method: string}>;
const AREAS = coasts.regions as {id: string; name: string}[];
type Region = {id: string; name?: string; status?: string; species?: readonly string[]};

/** "Apr 1" from MM-DD, "Nov 7, 2026" from YYYY-MM-DD; null for anything else. */
function day(value: string): string | null {
  const m = /^(?:(\d{4})-)?(\d{2})-(\d{2})$/.exec(value);
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  return m && month && Number(m[3]) >= 1 && Number(m[3]) <= 31 ? `${month} ${Number(m[3])}${m[1] ? `, ${m[1]}` : ''}` : null;
}
/** The row's season as the table states it, with its closed window and year marker; never inferred. */
export function seasonWords(row: Row): string {
  if (row.bag_limit === 0) return 'No take';
  const {season_open: open, season_close: close} = row, notes = row.area_notes ?? '';
  let words = open === null && close === null ? (/\bOpen season: "?All year\b/i.test(row.bag_notes ?? '') || /\bOpen all year\./.test(notes) ? 'All year' : 'No season dates listed')
    : open && close && day(open) && day(close) ? `${day(open)} to ${day(close)}`
    : open && !close && day(open) ? `From ${day(open)}` : 'See the source';
  const closed = /Closed window: ((?:\d{4}-)?\d{2}-\d{2}) to ((?:\d{4}-)?\d{2}-\d{2})\./.exec(notes);
  if (closed && day(closed[1]!) && day(closed[2]!)) {
    const window = `closed${/\bMode: boat\./.test(notes) ? ' from a boat' : ''} ${day(closed[1]!)} to ${day(closed[2]!)}`;
    words = open === null && close === null ? window.charAt(0).toUpperCase() + window.slice(1) : `${words}; ${window}`;
  }
  const only = /\b(\d{4}) only\./.exec(notes);
  return only ? `${words} (${only[1]} only)` : words;
}
// Statewide winter rows are stored once per groundfish jurisdiction. Use the
// corresponding salmon zones (Monterey runs from Pigeon Point to the Mexico
// border per NOAA inseason action #24), not the storage jurisdiction as a label.
const WINTER_ZONE: Readonly<Record<string, string>> = {
  'california-northern': 'California Klamath Management Zone (KMZ)',
  'california-mendocino': 'Fort Bragg',
  'california-san-francisco': 'San Francisco',
  'california-central': 'Monterey',
  'california-southern': 'Monterey',
};
const STATEWIDE_SALMON = 'Statewide ocean waters';
function salmonZone(row: Row): string {
  const scope = row.area_notes?.split(' Mode: ', 1)[0];
  if (scope === STATEWIDE_SALMON) return WINTER_ZONE[row.jurisdiction] ?? scope;
  return scope || 'Salmon zone not listed';
}
// The table's notes sometimes name its own files and fields. A reader has neither, so say what the note means.
const TABLE_WORDS: readonly (readonly [RegExp, string])[] = [
  [/ ?\bdepth_limit_ft left null because [^.]*\./g, ''],
  [/\(Duet QA, read (\d{4}-\d{2}-\d{2})\)/g, '(read $1)'],
  [/\(separate objects\)/g, '(see their own rows)'],
  [/\bsee federal object for this area\b/g, 'check the federal rules for this area'],
  [/\bstatewide bag\/size rules are in the statewide species files\b/g, 'statewide bag and size rules are in the statewide rows'],
  [/\bBag\/size limits not in this file: see statewide files\b/g, 'Bag and size limits: see the statewide rows'],
];
const plain = (note: string): string => TABLE_WORDS.reduce((text, [from, to]) => text.replace(from, to), note);
/** The groundfish depth limit: an inshore-only boundary. The offshore-only one is in area_notes, with depth_limit_ft null. */
function depthWords(feet: number): string {
  return `Inshore only: fishing allowed only shoreward of the ${feet / 6} fm (${feet} ft) line. That line is a set of mapped waypoints, not the depth under the boat: ${
    sourceLink('https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary#boundary-lines', 'CDFW boundary lines')}.`;
}
/** Every qualifier in the row, so no column of the table is dropped in silence. A long gear rule folds. */
function notes(row: Row): string {
  // The winter closure ends on another date in another zone, so a zone's row must not say it is statewide.
  const area = row.species_key === 'salmon' ? row.area_notes?.replace(STATEWIDE_SALMON, salmonZone(row)) : row.area_notes;
  const gear = row.gear_notes ? esc(plain(row.gear_notes)) : '';
  return [esc(row.species_label), row.depth_limit_ft === null ? '' : `<strong>${depthWords(row.depth_limit_ft)}</strong>`, area ? esc(plain(area)) : '',
    gear.length > 300 ? `<details><summary>Gear rules</summary>${gear}</details>` : gear && `Gear: ${gear}`].filter(Boolean).join('<br>');
}
function limit(row: Row): string {
  // Bag notes may be the whole rule (including when a number describes an
  // aggregate, not this fish). Keep the notes with the number, not instead of them.
  return [row.bag_limit, row.bag_notes && plain(row.bag_notes)].filter(value => value !== null && value !== '').join(' — ') || 'See the source';
}
function sourceLink(url: string, label: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw Error('unsupported');
    return `<a href="${esc(parsed.href)}" rel="noopener">${esc(label)}</a>`;
  } catch { return esc(label); }
}

export interface AnswerPage {heading: string; title: string; description: string; canonical: string; updated: string; content: string}
type PublicPort = {id: string; name: string; region: string};
/** The page for one fish; null for a slug that is not one of the eight. */
export function answerPage(slug: string, regions: Readonly<Record<string, Region>>, origin = 'https://skippercast.com', publicPorts: readonly PublicPort[] = []): AnswerPage | null {
  const fish = answerSpecies(slug);
  if (!fish) return null;
  const rows = ROWS.filter(r => fish.keys.includes(r.species_key)
    || (slug === 'lingcod' && r.species_key === 'rockfish' && /\blingcod\b/i.test(r.species_label)));
  const salmon = slug === 'chinook-salmon';
  const covered = fish.target ? Object.values(regions).filter(r => r.species?.includes(fish.target!)).sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id)) : [];
  const home = covered.find(r => r.status === 'active') ?? covered[0];
  const planner = fish.target && home ? `/?region=${encodeURIComponent(home.id)}&target=${encodeURIComponent(fish.target)}` : '/map';
  const coveredRegions = new Set(covered.map(r => r.id));
  const relatedPorts = publicPorts.filter(port => coveredRegions.has(port.region));
  // When no mapped region has a launch port, show general port conditions, not a species recommendation.
  const portLinks = (relatedPorts.length ? relatedPorts : publicPorts).map(({id, name}) => `<a href="/ports/${encodeURIComponent(id)}">${esc(name)}</a>`);
  const method = fish.method ? METHODS[fish.method] : undefined;
  const sources = [...new Map(rows.map(r => [r.source_url, r.source_name])).entries()];
  const groups = salmon
    ? [...new Set(rows.map(salmonZone))].map(name => ({name, heading: `${name} salmon zone`, rows: rows.filter(r => salmonZone(r) === name)}))
    : AREAS.map(a => ({name: a.name, heading: `${a.name} management area`, rows: rows.filter(r => r.jurisdiction === `california-${a.id}`)})).filter(g => g.rows.length);
  const missing = salmon ? [] : AREAS.filter(a => !groups.some(g => g.name === a.name)).map(a => a.name);
  const name = fish.name, lower = fish.phrase;
  const title = `${name}: California Seasons and Rules`;
  const description = `${name}: California seasons, limits and sizes by area, with official sources and a planner link. Check current CDFW regulations.`;
  const table = groups.map(g => `<h3>${esc(g.heading)}</h3><div class="forecast-table-wrap" role="region" tabindex="0" aria-label="${esc(g.name)} rules for ${esc(lower)}"><table><thead><tr><th scope="col">Rule, area and gear notes</th><th scope="col">Season</th><th scope="col">Daily limit and notes</th><th scope="col">Minimum size</th><th scope="col">Source (checked)</th></tr></thead><tbody>${
    g.rows.map(r => `<tr><td>${notes(r)}</td><td>${esc(seasonWords(r))}</td><td>${esc(limit(r))}</td><td>${r.size_min_in === null ? '—' : `${r.size_min_in} in`}</td><td>${sourceLink(r.source_url, r.source_name)} (${esc(r.checked)})</td></tr>`).join('')}</tbody></table></div>`).join('');
  const extraRules = [...PLACE_RULES, ...DATED].filter(a => a.applies(fish.keys, rows));
  const also = extraRules.map(a => `<li>${esc(a.text)} ${sourceLink(a.url, a.source)} (${esc(a.checked)})</li>`).join('');
  // Consider only displayed citations, keeping the first table citation on a tie.
  let newest: {checked: string; url: string} | undefined;
  for (const citation of [...groups.flatMap(g => g.rows.map(r => ({checked: r.checked, url: r.source_url}))), ...extraRules]) {
    if (citation.checked > (newest?.checked ?? '')) newest = citation;
  }
  const updated = newest?.checked ?? '';
  const content = `<h1>${esc(name)}</h1>
<p>Where and when to fish for ${esc(lower)} in California.</p>
<section class="species-answer" aria-labelledby="species-answer-heading">
<h2 id="species-answer-heading">When and where can you fish for ${esc(lower)}?</h2>
<p>Check the dates and limits for your ${salmon ? 'salmon zone' : 'area'} before you fish. ${salmon ? 'The winter closure ends on different dates by zone.' : 'The rules table below shows what is known and where to check the rules.'}</p>
${newest ? `<p class="small">Last updated <time datetime="${esc(updated)}">${esc(day(updated) ?? updated)}</time> (newest rules check: ${sourceLink(newest.url, 'Official source')}).</p>` : ''}
<p><a class="button" href="${esc(planner)}">${fish.target ? `Plan a ${esc(lower)} trip in the map` : 'Open the map planner'}</a> (requires JavaScript).</p>
</section>
${portLinks.length ? `<p><strong>Port conditions:</strong> ${portLinks.join(' · ')}</p>` : ''}
${missing.length ? `<p>The rules table has no ${esc(lower)} row for the ${esc(missing.join(', '))} management area${missing.length === 1 ? '' : 's'} yet. That does not mean there is no rule there: check CDFW.</p>` : ''}
<p><strong>Map coverage:</strong> ${covered.length ? `SkipperCast maps ${esc(lower)} in ${covered.length} region${covered.length === 1 ? '' : 's'}: ${esc(covered.map(r => (r.name ?? r.id) + (r.status === 'active' ? '' : ' (preview)')).join(', '))}.` : `SkipperCast has no map target for ${esc(lower)} yet.`}</p>
${method ? `<p><strong>How to search (general guidance):</strong> ${esc(method.method)}</p>` : ''}
<h2>Rules by ${salmon ? 'salmon zone' : 'management area'}</h2>
<p><strong>Check current CDFW regulations before you fish.</strong> Rules change in season, and this page only repeats the rules table with the date each row was checked. Sources: ${sources.map(([url, label]) => sourceLink(url, label)).join('; ')}. CDFW in-season changes: ${sourceLink('https://wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason', 'wildlife.ca.gov')}.</p>
${salmon ? '<p>The rows may not cover every date. If no row covers your date and zone, this page does not say whether salmon fishing is open: check CDFW.</p>' : ''}
<p><strong>These also apply:</strong></p><ul>${also}</ul>
${table}
<p class="small">Seasons, limits and places on this page are planning references. They do not show where fish are or promise a catch.</p>`;
  return {heading: name, title, description, canonical: `${origin}/species/${fish.slug}`, updated, content};
}

/** The page in the readable shell, or null when the shell is missing its slot. */
export function answerHtml(page: AnswerPage, template: string): string | null {
  if (template.split('<!--COAST_REPORT-->').length !== 2) return null;
  const head = `<title>${esc(page.title)}</title><meta name="description" content="${esc(page.description)}"><link rel="canonical" href="${esc(page.canonical)}">`;
  return template.replace('<meta name="robots" content="noindex">', '')
    .replace(/\b(href|src)="(?![/#]|[a-z]+:)(?:\.\/)?/g, '$1="/')
    .replace('<!--COAST_REPORT-->', () => page.content)
    .replace(/<title>[^<]*<\/title>/, () => head + publicPageTags(page.canonical, page.title, page.heading, page.description));
}
