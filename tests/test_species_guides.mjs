// AGE-3645: the guide pages for fish the advisor does not name (catalog/advisor/species-guides.json), and the addresses
// that lead to the one page for a fish. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.BUILD_ID = '0123456789';
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.ADVISOR_ASSETS = {};
const {default: worker} = await import('../server/index.ts');
const {ANSWER_PATHS} = await import('../server/species-answers.ts');
const {SPECIES_PAGE_KEYS, speciesPageKey} = await import('../server/advisor/pages/species.ts');
const {ALL_SPECIES_KEYS} = await import('../server/advisor/vision/species.ts');
const importer = await import('../scripts/advisor/import-rules.mjs');
const {pagesDeps} = await import('../server/routes/advisor.ts');
const now = Date.parse('2026-12-22T18:00:00Z');
pagesDeps.clock = () => now;

const {species: guides, aliases} = read('../catalog/advisor/species-guides.json');
const pages = read('../catalog/advisor/species-pages.json').species;
const rows = read('../catalog/advisor/ca-rules-2026.json');
const origin = 'https://skippercast.com';
const get = (path, env) => worker.fetch(new Request(origin + path), {ASSETS: {fetch: async () => new Response('site', {status: 299})}, ...env});
const text = html => html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');

test('each guide is one new fish with a short answer, official sources and no size, limit or catch claim', () => {
  assert.equal(Object.keys(guides).length, 42);
  for (const [key, g] of Object.entries(guides)) {
    assert.ok(!Object.hasOwn(pages, key) && !ALL_SPECIES_KEYS.has(key), `${key} has no other page and is not a photo target`);
    assert.ok(g.rules_key === null || rows.some(r => r.species_key === g.rules_key), `${key}: rules rows for ${g.rules_key}`);
    assert.match(g.checked, /^2026-\d\d-\d\d$/, key);
    assert.ok(g.sources.length, key);
    for (const url of g.sources) assert.match(url, /^https:\/\/((marinespecies\.)?wildlife\.ca\.gov|cdfwmarine\.wordpress\.com|nrm\.dfg\.ca\.gov|www\.fisheries\.noaa\.gov|caseagrant\.ucsd\.edu|oehha\.ca\.gov|www\.aquariumofpacific\.org)\//, `${key}: ${url}`);
    const sentences = g.description.en.split(/(?<=\.)\s+/);
    assert.ok(sentences.length >= 2 && sentences.length <= 4, `${key}: ${sentences.length} sentences`);
    assert.ok(g.description.en.split(/\s+/).length <= 60, `${key}: the answer fits the page standard's 60 words`);
    assert.ok(g.related.length >= 4 && g.related.every(k => k !== key && SPECIES_PAGE_KEYS.includes(k)), `${key}: four pages to read next`);
    assert.match(g.facts.scientific, /^[A-Z][a-z]+ [a-z]+$/, key);
    assert.doesNotMatch(Object.values(g.facts).join(' '), /limit|legal|minimum|keep/i, `${key}: facts are not rules`);
    if (g.description.es || g.cues.es || g.names.es) assert.ok(g.description.es && g.names.es && g.cues.en.length === g.cues.es.length, `${key}: Spanish is whole or absent`);
    const words = [...Object.values(g.names), ...Object.values(g.description), ...g.cues.en, ...(g.cues.es ?? []), ...Object.values(g.guide).filter(Boolean)].join(' ');
    assert.doesNotMatch(words, /\d\s*-?(?:in\b|inch|pulg)|\blimit|\blegal|\bfree\b|gratis|hot ?spot|guarantee|best spot|\d\s*%|\bbag\b/i, key);
  }
});

// The state's posters, read 2026-12-22: San Francisco Bay (April 2023), San Diego Bay (July 2018), Santa Monica to Seal Beach.
test('a fish the state says not to eat says so, and every crab, clam and scallop has a health line', () => {
  assert.match(guides['shiner-perch'].guide.eat, /^In San Francisco Bay and San Diego Bay, the state tells everyone not to eat shiner perch\./);
  assert.match(guides['white-croaker'].guide.eat, /tells everyone not to eat white croaker/);
  for (const key of ['brown-smoothhound', 'leopard-shark', 'striped-bass', 'china-rockfish', 'yellowfin-croaker', 'pacific-mackerel']) assert.match(guides[key].guide.eat, /tells women aged 18 to 49 and children not to eat/, key);
  for (const key of ['red-rock-crab', 'sheep-crab', 'pismo-clam', 'rock-scallop']) {
    assert.match(guides[key].guide.eat, /before you eat any/, key);
    assert.ok(guides[key].sources.includes('https://wildlife.ca.gov/Fishing/Ocean/Health-Advisories'), key);
  }
  for (const [key, g] of Object.entries(guides)) if (/serving|the state tells|open coast/.test(g.guide.eat ?? '')) assert.ok(g.sources.some(url => url.startsWith('https://oehha.ca.gov/')), `${key}: advice names its source`);
});

// AGE-3645 (Duet task Grahammmm/duet-hermes#578). The open coast poster (September 2018) and the Santa Monica to Seal Beach poster, read as images 2026-12-22.
const POSTERS = 'https://oehha.ca.gov/sites/default/files/media/downloads/advisories/', COAST_POSTER = `${POSTERS}coastalposter092718.pdf`;
test('queenfish and white croaker give the open coast servings for every adult', () => {
  for (const key of ['queenfish', 'white-croaker']) {
    assert.match(guides[key].guide.eat, /On open coast without its own local advice, it suggests (no more than )?two (servings a week )?for women aged 18 to 49 and children, and four for other adults\./, key);
    assert.ok(guides[key].sources.includes(COAST_POSTER), key);
  }
});

test('a rockfish the open coast poster does not name gives the Santa Monica to Seal Beach servings', () => {
  for (const key of ['grass-rockfish', 'yellowtail-rockfish', 'widow-rockfish', 'treefish', 'starry-rockfish', 'greenspotted-rockfish']) {
    assert.match(guides[key].guide.eat, /Santa Monica Pier south to Seal Beach Pier, the state suggests no more than one serving of rockfish a week for women aged 18 to 49 and children, and two for other adults\. Its advice for the open coast does not name this rockfish\./, key);
    assert.ok(guides[key].sources.includes(`${POSTERS}santamonicasealbeach.pdf`) && guides[key].sources.includes(COAST_POSTER), key);
  }
});

test('barred surfperch, corbina and scorpionfish carry the servings on the posters that name them', () => {
  assert.match(guides['barred-surfperch'].guide.eat, /San Francisco Bay, the state suggests no more than one serving a week for women aged 18 to 49 and children, and three for other adults.*two for women aged 18 to 49 and children, and six for other adults.*two servings of surfperch for everyone/);
  assert.match(guides['california-corbina'].guide.eat, /open coast[^.]*one serving a week for everyone\. From Santa Monica Pier south to Seal Beach Pier, it suggests no more than two\./);
  assert.match(guides['california-scorpionfish'].guide.eat, /Seal Beach Pier, the state suggests no more than one serving a week for everyone/);
});

test('advice for women aged 18 to 49 on the open coast cites the poster that gives that age', () => {
  for (const [key, g] of Object.entries(guides)) if (/open coast[^.]*18 to 49/i.test(g.guide.eat ?? '')) assert.ok(g.sources.includes(COAST_POSTER), key);
});

// 14 CCR 28.59(b): shiner perch are exempt, so their page does not carry the line.
test('a page that names surfperch months names the San Francisco and San Pablo bay closure beside them', () => {
  const named = Object.entries(guides).filter(([, g]) => g.rules_key === 'surfperch' && /October to June/.test(g.guide.when ?? ''));
  assert.deepEqual(named.map(([key]) => key).sort(), ['barred-surfperch', 'black-perch', 'calico-surfperch', 'redtail-surfperch', 'striped-seaperch', 'walleye-surfperch']);
  for (const [key, g] of named) assert.match(g.guide.when, /closed in San Francisco Bay and San Pablo Bay from April 1 to July 31/, key);
  assert.doesNotMatch(guides['shiner-perch'].guide.when, /April 1/);
});

test('every alias leads to a page that exists, and never hides one', () => {
  for (const [from, to] of Object.entries(aliases)) {
    assert.ok(SPECIES_PAGE_KEYS.includes(to), `${from} -> ${to}`);
    assert.ok(!SPECIES_PAGE_KEYS.includes(from), `${from} is not itself a page`);
    assert.equal(speciesPageKey(from), to);
  }
  // The research drafts' addresses (duet #122) all lead to a page.
  for (const slug of ['albacore', 'barred-sand-bass', 'california-halibut', 'chinook-salmon', 'dungeness-crab', 'kelp-bass', 'pacific-bluefin-tuna', 'white-seabass', 'dorado', 'cabezon']) assert.ok(speciesPageKey(slug), slug);
  for (const unknown of ['unicorn', 'constructor', '__proto__', '']) assert.equal(speciesPageKey(unknown), null, unknown);
});

test('guide pages answer first, show source and date, lead to the planner, and stay behind the public pages switch', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase(), env = {TEXT_ADVISOR_ENABLED: 'true', DB: db};
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  try {
    const sitemap = await (await get('/sitemap-advisor.xml', env)).text(), titles = new Set();
    for (const [key, g] of Object.entries(guides)) {
      // AGE-3645: a guide that shares its address with an answer page leaves it to that page, which has no readable shell in this Worker.
      assert.equal((await get(`/species/${key}`, {DB: db})).status, ANSWER_PATHS.includes(`/species/${key}`) ? 503 : 404, `${key}: off by default`);
      const response = await get(`/species/${key}`, env), page = await response.text(), seen = text(page);
      assert.equal(response.status, 200, key);
      assert.ok(page.includes(`<link rel="canonical" href="${origin}/species/${key}">`), key);
      assert.ok(sitemap.includes(`<loc>${origin}/species/${key}</loc>`), `${key}: in the sitemap`);
      const title = page.match(/<title>([^<]+)/)[1];
      assert.ok(title.startsWith(`${g.names.en}: where and when to fish`) && !titles.has(title), title); titles.add(title);
      const answer = seen.indexOf(g.description.en);
      assert.ok(answer > 0 && answer < seen.indexOf('How to tell it apart'), `${key}: the answer comes first`);
      assert.match(seen.slice(answer), /Source: .{5,200}checked Dec 22, 2026/, key);
      assert.match(page, /<a class="adv-button" href="\/\?view=places">Pick a port and plan a day<\/a>/, key);
      assert.equal(page.match(/<h1>/g).length, 1, key);
      const spoken = /^(California|China|Pacific|Pismo)/.test(g.names.en) ? g.names.en : g.names.en.toLowerCase();
      for (const question of [`Where can you catch ${spoken}?`, `When is the best time to catch ${spoken}?`]) assert.ok(page.includes(`${question}</h2>`), `${key}: ${question}`);
      for (const k of g.related) assert.ok(page.includes(`href="/species/${k}"`), `${key} -> ${k}`);
      for (const part of [...Object.values(g.guide), ...Object.values(g.facts)]) if (part) assert.ok(seen.includes(part), `${key}: ${part}`);
      assert.doesNotMatch(seen, /\d\/10/, `${key}: no mixed-fish score beside sourced months`);
      // Rules come only from the rules table. With no row the page says so and links CDFW.
      const rules = page.split('id="rules"')[1].split('</section>')[0];
      assert.match(rules, /https:\/\/wildlife\.ca\.gov\//, key);
      assert.equal(rules.includes('No rule on file for this species yet.'), g.rules_key === null, key);
      assert.doesNotMatch(seen, /\bfree\b/i, key);
      if (g.guide.how) assert.ok(page.includes(`How do people catch ${spoken}?</h2>`), key);
      if (g.guide.apart) assert.ok(page.includes(`How do you tell ${spoken} from similar fish?</h2>`), key);
      if (g.guide.eat) assert.ok(page.includes(`What is the state’s eating advice for ${spoken}?</h2>`), key);
      if (!g.description.es) {
        const es = await (await get(`/species/${key}?lang=es`, env)).text();
        assert.ok(es.includes(`<p lang="en">${g.description.en.replaceAll("'", '&#39;')}</p>`), `${key}: English text is marked as English on the Spanish page`);
        assert.doesNotMatch(es, />undefined<|undefined:/, key);
      }
    }
    const moved = await get('/species/calico-bass?lang=es', env);
    assert.deepEqual([moved.status, moved.headers.get('location')], [301, '/species/kelp-bass?lang=es']);
    assert.ok((await (await get('/species/lingcod', env)).text()).includes('Pick a port and plan a day'), 'the existing pages lead to the planner too');
    assert.ok(!(await (await get('/species/cowcod', env)).text()).includes('Pick a port and plan a day'), 'a fish to release does not');
  } finally { sql.close(); }
});
