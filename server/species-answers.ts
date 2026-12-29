// AGE-3645 (Duet task Grahammmm/duet-hermes#260): crawlable answer pages at /species/<slug> for eight California
// sport fish, answering "when and where to fish for <fish> in California" from repository data only: the rules
// table (catalog/advisor/ca-rules-2026.json, every row with its official source link and checked date), the map
// regions whose targets include the fish (regions/*/region.json, injected as REGIONS), and checked guide
// notes in species-guides.json. Rendered into the readable-page shell (dist/coast-readable.html),
// so they look like /about and /methodology. They answer only while the advisor's own species pages are off
// (routes/species-answers.ts); no catch, bite or hotspot claim is made, and every rules block says to check CDFW.
import rulesTable from '../catalog/advisor/ca-rules-2026.json' with {type: 'json'};
import datedRules from '../catalog/advisor/dated-rules.json' with {type: 'json'};
import speciesGuides from '../catalog/advisor/species-guides.json' with {type: 'json'};
import coasts from '../catalog/coasts.json' with {type: 'json'};
import {escape as esc} from '../packages/coast/src/information.ts';
import {publicPageTags} from '../packages/coast/src/public-page.ts';

export interface AnswerSpecies {slug: keyof typeof GUIDES.species; name: string; phrase: string; keys: readonly string[]; target: string | null}
const GUIDES = speciesGuides.answer_pages;
const CHECKED = GUIDES.rules_checked;
/** The eight pages, their rule keys and their planner target (region.json species key). */
export const ANSWER_SPECIES: readonly AnswerSpecies[] = [
  {slug: 'california-halibut', phrase: 'California halibut', name: 'California halibut', keys: ['halibut'], target: 'halibut'},
  {slug: 'white-seabass', phrase: 'white seabass', name: 'White seabass', keys: ['white-seabass'], target: 'white-seabass'},
  {slug: 'lingcod', phrase: 'lingcod', name: 'Lingcod', keys: ['lingcod'], target: 'reef'},
  {slug: 'rockfish', phrase: 'rockfish', name: 'Rockfish', keys: ['rockfish'], target: 'reef'},
  {slug: 'calico-bass', phrase: 'calico bass', name: 'Calico bass (kelp bass)', keys: ['kelp-bass'], target: 'kelp-bass'},
  {slug: 'yellowtail', phrase: 'California yellowtail', name: 'California yellowtail', keys: ['yellowtail'], target: 'yellowtail'},
  {slug: 'striped-bass', phrase: 'striped bass', name: 'Striped bass', keys: ['striped-bass'], target: null},
  {slug: 'chinook-salmon', phrase: 'Chinook salmon', name: 'Chinook salmon', keys: ['salmon'], target: 'salmon'},
];
export const ANSWER_PATHS: readonly string[] = ANSWER_SPECIES.map(s => `/species/${s.slug}`);
export const answerSpecies = (slug: string): AnswerSpecies | null => ANSWER_SPECIES.find(s => s.slug === slug) ?? null;

interface Row {id: string; jurisdiction: string; species_key: string; species_label: string; size_min_in: number | null; bag_limit: number | null;
  bag_notes: string | null; depth_limit_ft: number | null; gear_notes: string | null; season_open: string | null; season_close: string | null; area_notes: string | null;
  source_name: string; source_url: string; checked: string}
interface RuleGroup {name: string; heading: string; boundary?: string; rows: Row[]}
const ROWS = rulesTable as Row[];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
interface Also {applies: (keys: readonly string[], rows: readonly Row[]) => boolean; text: string; url: string; source: string; checked: string}
const BOOKLET = {url: 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=239985', source: 'CDFW 2026 Ocean Sport Fishing Regulations', checked: CHECKED};
const GROUND_FISH = 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary';
const SALMON = 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Salmon';
const COMMISSION = 'https://fgc.ca.gov/Regulations/2026-New-and-Proposed';
const SHARK_TIMETABLE = 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=249507#page=5';
const groundfish = (keys: readonly string[]): boolean => keys.some(k => k === 'rockfish' || k === 'lingcod');
/** Rules no row of the table carries, because they hold for a place or a method and not for a fish and a season. */
const PLACE_RULES: readonly Also[] = [
  {...BOOKLET, applies: groundfish, text: 'Eight Groundfish Exclusion Areas off Southern California are closed to rockfish and lingcod all year (14 CCR 27.50).'},
  {applies: groundfish, text: 'Cordell Bank, in the San Francisco area, is closed to all groundfish fishing, rockfish and lingcod included.',
    url: GROUND_FISH, source: 'CDFW groundfish summary', checked: CHECKED},
  {applies: groundfish, text: 'In California state waters, the published January 1 through March 31 boat closure for rockfish and lingcod recurs annually under 14 CCR §§27.25–27.45. The winter provisions have no sunset year. Before fishing from a boat after March 31, check current California season, depth and area rules.',
    url: BOOKLET.url, source: 'California ocean booklet, §§27.25–27.45', checked: CHECKED},
  {applies: groundfish, text: 'CDFW confirms the boat closure for January through March 2027. Shore anglers and divers are exempt from that closure. When taking or possessing those fish while diving during the closure, only spearfishing gear may be aboard.',
    url: 'https://wildlife.ca.gov/News/Archive/january-2027-california-department-of-fish-and-wildlife-calendar', source: 'CDFW January 2027 fishing calendar', checked: CHECKED},
  {applies: groundfish, text: 'For the Southern October–December 2026 nearshore closure, CDFW lists shore angling and diving exemptions in footnote 2. Local restrictions and protected-species rules still apply.',
    url: GROUND_FISH, source: 'CDFW groundfish summary, footnote 2', checked: CHECKED},
  {applies: () => true, text: 'Marine protected areas can restrict or close local take. Check the rules for the exact location before fishing.',
    url: 'https://wildlife.ca.gov/Conservation/Marine/MPAs', source: 'CDFW marine protected areas', checked: CHECKED},
  {applies: keys => keys.includes('salmon'), text: 'Some river mouths are closed to salmon: the Smith River mouth and the Klamath River mouth all year, with a larger Klamath closure in August, and the Eel River mouth in August and September (14 CCR 27.75).',
    url: 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=242581&inline', source: 'CDFW 2026 Ocean Salmon Sport Regulations', checked: '2026-12-23'},
  {...BOOKLET, applies: (keys, rows) => keys.includes('striped-bass') || rows.some(r => /spear/i.test(r.gear_notes ?? '')), text: 'No one may have or use a spear within 100 yards of the mouth of any stream in ocean waters north of Ventura County (14 CCR 28.90).'},
];
/** Rules with their own dates: gear rules for every fish, and a limit that differs from a row still shown (the 2027 federal vermilion limit). */
const DATED: readonly Also[] = datedRules.rules.flatMap(r => {
  if (r.id === 'white-shark-shore-gear-2026') return [{
    applies: () => true, url: SHARK_TIMETABLE, source: 'FGC December 4 timetable', checked: CHECKED,
    text: "South of Pigeon Point, the emergency rule prohibits wire or metallic lines or leaders and hooks over 1½ inches at the widest inside measurement when angling from shore or within 1,000 yards of the mean high tide line. The Commission's timetable lists March 31, 2027 for expiration of the first extension. Check current Commission status before relying on that date.",
  }];
  if (r.id === 'federal-vermilion-northern-2027') return [];
  const text = r.species ? r.photo_note?.en : r.rule;
  return text ? [{applies: (keys: readonly string[]) => !r.species || r.species.some(k => keys.includes(k)), url: r.source_url, source: r.source_name, checked: r.checked,
    text: `From ${day(r.valid_from) ?? r.valid_from} to ${day(r.valid_through) ?? r.valid_through}: ${text.replace(/\.$/, '')}.`}] : [];
});
const AREAS = [
  {id: 'northern', boundary: 'Oregon border to 40°10′ N near Cape Mendocino'},
  {id: 'mendocino', boundary: '40°10′ N near Cape Mendocino to Point Arena'},
  {id: 'san-francisco', boundary: 'Point Arena to Pigeon Point, outside the San Francisco Bay District'},
  {id: 'central', boundary: 'Pigeon Point to Point Conception'},
  {id: 'southern', boundary: 'Point Conception to the U.S.–Mexico border'},
].map(area => ({...area, name: coasts.regions.find(region => region.id === area.id)!.name}));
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
  [/2027 \(Duet QA, read (\d{4}-\d{2}-\d{2})\): this Jan 1 - Mar 31 boat closure recurs\./g, '2027 outlook (read $1): the January through March boat closure recurs.'],
  [/\(Duet QA, read (\d{4}-\d{2}-\d{2})\)/g, '(read $1)'],
  [/\(separate objects\)/g, '(see their own rows)'],
  [/\bsee federal object for this area\b/g, 'check the federal rules for this area'],
  [/\bstatewide bag\/size rules are in the statewide species files\b/g, 'statewide bag and size rules are in the statewide rows'],
  [/\bBag\/size limits not in this file: see statewide files\b/g, 'Bag and size limits: see the statewide rows'],
  [/CDFW 2026-2027 California Ocean Sport Fishing Regulations booklet/g, 'CDFW 2026 Ocean Sport Fishing Regulations'],
  [/ ?Cabezon and greenlings in 2027: closed to boats inside 3 nm only; the federal rule opens them beyond 3 nm, so check rules there\./g, ''],
  [/North of 40°10′ N\. lat\. the 2027 opening date is May 1 \(14 CCR 27\.80\(f\)\(1\)\(A\)\)\./g,
    'The published May 1, 2027 opener north of 40°10′ N and in Humboldt Bay is subject to in-season change (§27.80(f)(1)(A)).'],
  [/Not settled for Oct 1 to Dec 31, 2026: 14 CCR 27\.45 closes nearshore rockfish, cabezon and greenlings in all waters here\. Ask CDFW before keeping one\./g,
    'Not settled in this table for shore angling and diving from October through December 2026. Under §27.45 the boat closure for nearshore rockfish, cabezon and greenlings covers all waters of the Southern management area. CDFW lists exemptions for shore anglers and divers under §27.20(b)(1)(C)–(D). Ask CDFW before keeping one.'],
  [/\(federal Section 2 C\)/g, '(federal §C.2.b)'],
  [/ ?South of Pigeon Point, when angling from shore or within 1,000 yards of the mean high tide line: no wire or metallic lines or leaders, and no hooks over 1\.5 in at the widest inside measurement \(28\.65\(c\), white shark emergency rule eff\. 2026-07-03\)\./g, ''],
  [/Mode: all\./g, ''],
];
export const plainRuleNote = (note: string): string => TABLE_WORDS.reduce((text, [from, to]) => text.replace(from, to), note);
/** The groundfish depth limit: an inshore-only boundary. The offshore-only one is in area_notes, with depth_limit_ft null. */
function depthWords(feet: number): string {
  return `Inshore only: fishing allowed only shoreward of the ${feet / 6} fm (${feet} ft) line. That line is a set of mapped waypoints, not the depth under the boat: ${
    sourceLink('https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary#boundary-lines', 'CDFW boundary lines')}.`;
}
/** Every qualifier in the row, so no column of the table is dropped in silence. A long gear rule folds. */
function notes(row: Row): string {
  // The winter closure ends on another date in another zone, so a zone's row must not say it is statewide.
  const area = row.species_key === 'salmon' ? row.area_notes?.replace(STATEWIDE_SALMON, salmonZone(row))
    : row.species_key === 'striped-bass' ? null
    : row.id === 'ca-halibut-california-halibut-north-of-point-arena-all-2026' ? null
    : row.area_notes?.replace('This row covers waters north of Point Sur. ', '').replace('This row covers waters south of Point Sur. ', '');
  const gear = row.gear_notes && row.species_key !== 'striped-bass' ? esc(plainRuleNote(row.gear_notes).trim()) : '';
  return [esc(row.species_label), row.depth_limit_ft === null ? '' : `<strong>${depthWords(row.depth_limit_ft)}</strong>`, area ? esc(plainRuleNote(area).trim()) : '',
    gear.length > 300 ? `<details><summary>Gear rules</summary>${gear}</details>` : gear && `Gear: ${gear}`].filter(Boolean).join('<br>');
}
function limit(row: Row, slug: AnswerSpecies['slug']): string {
  // Bag notes may be the whole rule (including when a number describes an
  // aggregate, not this fish). Keep the notes with the number, not instead of them.
  if (row.species_key === 'white-seabass') return row.bag_limit === 1 ? '1 may be taken south of Point Conception, March 15 through June 15' : '3 except south of Point Conception, March 15 through June 15';
  if (row.species_key === 'kelp-bass') return '5 combined kelp, barred sand and spotted sand bass';
  if (row.species_key === 'yellowtail') return '10, including at most 5 under 24 inches fork length';
  if (slug === 'lingcod' && row.species_key === 'rockfish' && row.bag_limit === 10) return 'See the statewide lingcod limit below';
  return [row.bag_limit, row.bag_notes && plainRuleNote(row.bag_notes)].filter(value => value !== null && value !== '').join(' — ') || 'See the source';
}
function minimumSize(row: Row): string {
  if (row.species_key === 'white-seabass' || row.species_key === 'kelp-bass') return 'See the dated length rule above';
  if (row.species_key === 'yellowtail') return '24 inches fork length, with the exception shown';
  if (row.size_min_in !== null) return `${row.size_min_in} inches total length`;
  if (row.species_key === 'striped-bass' || row.id === 'ca-gf-rcg-complex-statewide-all-2026') return 'No minimum';
  return '—';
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
  const guide = GUIDES.species[fish.slug];
  const rows = ROWS.filter(r => fish.keys.includes(r.species_key)
    || (slug === 'lingcod' && r.species_key === 'rockfish' && /\blingcod\b/i.test(r.species_label)));
  const salmon = slug === 'chinook-salmon';
  const statewide = ['white-seabass', 'calico-bass', 'yellowtail'].includes(slug);
  const covered = fish.target ? Object.values(regions).filter(r => r.species?.includes(fish.target!)).sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id)) : [];
  const home = covered.find(r => r.status === 'active') ?? covered[0];
  const planner = fish.target && home ? `/?region=${encodeURIComponent(home.id)}&target=${encodeURIComponent(fish.target)}` : '/map';
  const coveredRegions = new Set(covered.map(r => r.id));
  const relatedPorts = publicPorts.filter(port => coveredRegions.has(port.region));
  // Fallback links are general port conditions, not evidence of species presence.
  const portLinks = (relatedPorts.length ? relatedPorts : publicPorts).map(({id, name}) => `<a href="/ports/${encodeURIComponent(id)}">${esc(name)}</a>`);
  const sources = [...new Map(rows.map(r => [r.source_url, r.source_name])).entries()];
  const shownRows = rows.filter(r => r.id !== 'ca-halibut-california-north-of-point-sur-santa-cruz-2026'
    && !(r.id === 'ca-salmon-chinook-statewide-winter-closed-2026' && salmonZone(r) === 'Monterey'));
  const groups: RuleGroup[] = salmon
    ? [...new Set(shownRows.map(salmonZone))].map(name => ({name, heading: `${name} salmon zone`, rows: shownRows.filter(r => salmonZone(r) === name)}))
    : statewide
      ? [{name: 'Statewide', heading: 'Statewide ocean rules', rows: shownRows.filter(r =>
        r.jurisdiction === 'california-southern' && !r.id.startsWith('ca-basses-paralabrax-'))}]
      : AREAS.map(a => ({name: a.name, heading: `${a.name} management area`, boundary: a.boundary,
        rows: shownRows.filter(r => r.jurisdiction === `california-${a.id}`)})).filter(g => g.rows.length);
  const name = fish.name, lower = fish.phrase;
  const title = `${name}: California Seasons and Rules`;
  const description = `${name}: California seasons, limits and sizes by area, with official sources and a planner link. Check current CDFW regulations.`;
  const table = groups.map(g => `<h3>${esc(g.heading)}</h3>${g.boundary ? `<p>${esc(g.boundary)}</p>` : ''}<div class="forecast-table-wrap" role="region" tabindex="0" aria-label="${esc(g.name)} rules for ${esc(lower)}"><table><thead><tr><th scope="col">Rule, area and gear notes</th><th scope="col">Season</th><th scope="col">Daily limit and notes</th><th scope="col">Minimum size</th><th scope="col">Source (checked)</th></tr></thead><tbody>${
    g.rows.map(r => `<tr><td>${notes(r)}</td><td>${esc(seasonWords(r))}</td><td>${esc(limit(r, fish.slug))}</td><td>${esc(minimumSize(r))}</td><td>${sourceLink(r.source_url, plainRuleNote(r.source_name))} (${esc(r.checked)})</td></tr>`).join('')}</tbody></table></div>`).join('');
  const extraRules = [...PLACE_RULES, ...DATED].filter(a => a.applies(fish.keys, rows));
  const also = extraRules.map(a => `<li>${esc(a.text)} ${sourceLink(a.url, a.source)} (${esc(a.checked)})</li>`).join('');
  const guideNotes = guide.notes.map(([text, id]) => {
    const [label, url] = GUIDES.sources[id as keyof typeof GUIDES.sources] as [string, string];
    return `<li>${esc(text!)} ${sourceLink(url, label)} (${esc(CHECKED)})</li>`;
  }).join('');
  const overview = salmon ? SALMON : groundfish(fish.keys) ? GROUND_FISH : BOOKLET.url;
  const overviewLabel = salmon ? 'CDFW ocean salmon' : groundfish(fish.keys) ? 'CDFW groundfish' : 'CDFW ocean booklet';
  const updated = CHECKED;
  const content = `<h1>${esc(name)}</h1>
<section class="species-answer" aria-labelledby="species-answer-heading">
<h2 id="species-answer-heading">When and where can you fish for ${esc(lower)}?</h2>
<p>${esc(guide.answer)}</p>
<p class="small">${sourceLink(overview, overviewLabel)} · Checked <time datetime="${esc(updated)}">${esc(day(updated) ?? updated)}</time></p>
<p><a class="button" href="${esc(planner)}">Open the map planner</a></p>
</section>
<h2 id="rules">Fishing rules</h2>
<p><strong>Check current CDFW regulations before you fish.</strong> ${sourceLink('https://wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason', 'In-season changes')} · ${sourceLink(COMMISSION, 'Commission emergency gear status')} · ${sourceLink('https://wildlife.ca.gov/Licensing/Fishing', 'Licenses and Ocean Enhancement Validation')}</p>
<ul>${guideNotes}</ul>
<p><strong>These also apply:</strong></p><ul>${also}</ul>
${salmon ? '<p>The tables include past 2026 dates and the winter closures. For 2027 openings, use the current CDFW ocean salmon regulations.</p>'
  : groundfish(fish.keys) ? '<p>The tables show California’s 2026 groundfish rules by area. Before a 2027 trip check the current state and federal rules for the exact location.</p>' : ''}
${table}
<p>Table sources: ${sources.map(([url, label]) => sourceLink(url, plainRuleNote(label))).join(' · ')}</p>
${portLinks.length ? `<p><strong>General port conditions:</strong> ${portLinks.join(' · ')}</p>` : ''}
<p><strong>Map coverage:</strong> ${covered.length ? `SkipperCast has a ${esc(lower)} planner target in ${covered.length} region${covered.length === 1 ? '' : 's'}: ${esc(covered.map(r => (r.name ?? r.id) + (r.status === 'active' ? '' : ' (preview)')).join(', '))}.` : `SkipperCast has no map target for ${esc(lower)} yet.`}</p>`;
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
