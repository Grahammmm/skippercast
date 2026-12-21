// AGE-3645 (Duet task Grahammmm/duet-hermes#260): crawlable answer pages at /species/<slug> for eight California
// sport fish, answering "when and where to fish for <fish> in California" from repository data only: the rules
// table (catalog/advisor/ca-rules-2026.json, every row with its official source link and checked date), the map
// regions whose targets include the fish (regions/*/region.json, injected as REGIONS), and the method and timing
// notes already in catalog/search-methods.json. Rendered into the readable-page shell (dist/coast-readable.html),
// so they look like /about and /methodology. They answer only while the advisor's own species pages are off
// (routes/species-answers.ts); no catch, bite or hotspot claim is made, and every rules block says to check CDFW.
import rulesTable from '../catalog/advisor/ca-rules-2026.json' with {type: 'json'};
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
  bag_notes: string | null; season_open: string | null; season_close: string | null; area_notes: string | null; source_name: string; source_url: string; checked: string}
const ROWS = rulesTable as Row[];
const METHODS = searchMethods.species as Record<string, {method: string; timing: string}>;
const AREAS = coasts.regions as {id: string; name: string}[];
type Region = {id: string; name?: string; status?: string; species?: readonly string[]};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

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
  let words = open === null && close === null ? 'No season dates listed'
    : open && close && day(open) && day(close) ? `${day(open)} to ${day(close)}`
    : open && !close && day(open) ? `From ${day(open)}` : 'See the source';
  const closed = /Closed window: (\d{2}-\d{2}) to (\d{2}-\d{2})\./.exec(notes);
  if (closed && day(closed[1]!) && day(closed[2]!)) {
    const window = `closed${/\bMode: boat\./.test(notes) ? ' from a boat' : ''} ${day(closed[1]!)} to ${day(closed[2]!)}`;
    words = open === null && close === null ? window.charAt(0).toUpperCase() + window.slice(1) : `${words}; ${window}`;
  }
  const only = /\b(\d{4}) only\./.exec(notes);
  return only ? `${words} (${only[1]} only)` : words;
}
const mode = (row: Row) => /\bMode: (boat|shore|dive|all)\./.exec(row.area_notes ?? '')?.[1] ?? null;
const limit = (row: Row) => row.bag_limit === 0 ? '0' : row.bag_limit === null ? (row.bag_notes ? esc(row.bag_notes.slice(0, 90)) : 'See the source') : String(row.bag_limit);
function sourceLink(url: string, label: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw Error('unsupported');
    return `<a href="${esc(parsed.href)}" rel="noopener">${esc(label)}</a>`;
  } catch { return esc(label); }
}

export interface AnswerPage {title: string; description: string; canonical: string; updated: string; content: string}
/** The page for one fish; null for a slug that is not one of the eight. */
export function answerPage(slug: string, regions: Readonly<Record<string, Region>>, origin = 'https://skippercast.com'): AnswerPage | null {
  const fish = answerSpecies(slug);
  if (!fish) return null;
  const rows = ROWS.filter(r => fish.keys.includes(r.species_key));
  const updated = rows.map(r => r.checked).sort().at(-1) ?? '';
  const covered = fish.target ? Object.values(regions).filter(r => r.species?.includes(fish.target!)).sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id)) : [];
  const home = covered.find(r => r.status === 'active') ?? covered[0];
  const planner = fish.target && home ? `/?region=${encodeURIComponent(home.id)}&target=${encodeURIComponent(fish.target)}` : '/';
  const method = fish.method ? METHODS[fish.method] : undefined;
  const sources = [...new Map(rows.map(r => [r.source_url, r.source_name])).entries()];
  const byArea = AREAS.map(a => ({area: a, rows: rows.filter(r => r.jurisdiction === `california-${a.id}`)})).filter(g => g.rows.length);
  const seasons = (g: typeof byArea[number]) => [...new Set(g.rows.filter(r => r.bag_limit !== 0).map(seasonWords))];
  const when = byArea.map(g => `${g.area.name}: ${seasons(g).slice(0, 2).join('; ') || 'no take'}${seasons(g).length > 2 ? '; more rows below' : ''}`);
  const missing = AREAS.filter(a => !byArea.some(g => g.area.id === a.id)).map(a => a.name);
  const name = fish.name, lower = fish.phrase;
  const title = `When and where to fish for ${lower} in California · SkipperCast`;
  const description = `${name}: California seasons, limits and sizes by area with official sources, where SkipperCast maps it and how to search. Check current CDFW regulations.`;
  const table = byArea.map(g => `<h3>${esc(g.area.name)} management area</h3><div class="forecast-table-wrap" role="region" tabindex="0" aria-label="${esc(g.area.name)} rules for ${esc(lower)}"><table><thead><tr><th scope="col">Rule</th><th scope="col">Season</th><th scope="col">Daily limit</th><th scope="col">Minimum size</th><th scope="col">Source (checked)</th></tr></thead><tbody>${
    g.rows.map(r => `<tr><td>${esc(r.species_label)}${mode(r) && mode(r) !== 'all' ? ` (${esc(mode(r)!)})` : ''}</td><td>${esc(seasonWords(r))}</td><td>${limit(r)}</td><td>${r.size_min_in === null ? '—' : `${r.size_min_in} in`}</td><td>${sourceLink(r.source_url, r.source_name)} (${esc(r.checked)})</td></tr>`).join('')}</tbody></table></div>`).join('');
  const content = `<h1>When and where to fish for ${esc(lower)} in California</h1>
<p class="small">Last updated <time datetime="${esc(updated)}">${esc(day(updated) ?? updated)}</time> (the newest rules check on this page).</p>
<h2>When and where can you fish for ${esc(lower)} in California?</h2>
<p><strong>When:</strong> the season depends on the management area${rows.some(r => mode(r) === 'boat') ? ' and on whether you fish from a boat or from shore' : ''}. ${esc(when.join('. '))}.</p>
${missing.length ? `<p>The rules table has no ${esc(lower)} row for the ${esc(missing.join(', '))} management area${missing.length === 1 ? '' : 's'} yet. That does not mean there is no rule there: check CDFW.</p>` : ''}
<p><strong>Where:</strong> ${covered.length ? `SkipperCast maps ${esc(lower)} in ${covered.length} region${covered.length === 1 ? '' : 's'}: ${esc(covered.map(r => (r.name ?? r.id) + (r.status === 'active' ? '' : ' (preview)')).join(', '))}.` : `SkipperCast has no map target for ${esc(lower)} yet; the rules below still apply statewide.`}</p>
${method ? `<p><strong>How to search:</strong> ${esc(method.method)}</p><p><strong>Timing:</strong> ${esc(method.timing)}</p>` : ''}
<p><a class="button" href="${esc(planner)}">${fish.target ? `Plan a ${esc(lower)} trip in the map` : 'Open the map planner'}</a> (requires JavaScript).</p>
<h2>Rules by management area</h2>
<p><strong>Check current CDFW regulations before you fish.</strong> Rules change in season, and this page only repeats the rules table with the date each row was checked. Sources: ${sources.map(([url, label]) => sourceLink(url, label)).join('; ')}. CDFW in-season changes: ${sourceLink('https://wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason', 'wildlife.ca.gov')}.</p>
${table}
<p class="small">Seasons, limits and places on this page are planning references. They do not show where fish are or promise a catch.</p>`;
  return {title, description, canonical: `${origin}/species/${fish.slug}`, updated, content};
}

/** The page in the readable shell, or null when the shell is missing its slot. */
export function answerHtml(page: AnswerPage, template: string): string | null {
  if (template.split('<!--COAST_REPORT-->').length !== 2) return null;
  const head = `<title>${esc(page.title)}</title><meta name="description" content="${esc(page.description)}"><link rel="canonical" href="${esc(page.canonical)}">`;
  const heading = page.title.replace(/ · SkipperCast$/, '');
  return template.replace('<meta name="robots" content="noindex">', '')
    .replace('<!--COAST_REPORT-->', () => page.content)
    .replace(/<title>[^<]*<\/title>/, () => head + publicPageTags(page.canonical, page.title, heading, page.description));
}
