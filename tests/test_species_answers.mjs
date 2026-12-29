// AGE-3645 (Duet task Grahammmm/duet-hermes#260): the eight crawlable species answer pages at /species/<slug>. Through the real
// Worker: each answers 200 in the readable shell with its own canonical, title, description and last-updated date, quotes only
// rules-table rows with their official source links, says to check current CDFW regulations, links into the planner with the
// fish, never says free or promises a catch, and is in the static sitemap; with the advisor's species pages on, /species/*
// passes through to them. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = Object.fromEntries(readdirSync(new URL('../regions/', import.meta.url), {withFileTypes: true})
  .filter(d => d.isDirectory()).flatMap(d => { try { return [[d.name, read(`../regions/${d.name}/region.json`)]]; } catch { return []; } })
  .filter(([, r]) => r.id));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html', '/coast-readable.html': '/coast-readable.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../server/index.ts');
const {ANSWER_SPECIES, ANSWER_PATHS, answerPage, plainRuleNote, seasonWords} = await import('../server/species-answers.ts');
const {pagesDeps} = await import('../server/routes/advisor.ts');

const shell = readFileSync(new URL('../dist/coast-readable.html', import.meta.url), 'utf8');
const ASSETS = {fetch: async request => new URL(request.url).pathname === '/coast-readable.0123456789'
  ? new Response(shell, {status: 200}) : new Response('missing', {status: 404})};
const ctx = {waitUntil() {}, passThroughOnException() {}};
const get = (path, env = {}) => worker.fetch(new Request(`https://skippercast.com${path}`), {ASSETS, ...env}, ctx);
const rules = read('../catalog/advisor/ca-rules-2026.json');
const head = html => html.split('</head>')[0];

test('each of the eight answer pages is a crawlable page with its own canonical, title, description and date', async () => {
  assert.deepEqual(ANSWER_PATHS, ['/species/california-halibut', '/species/white-seabass', '/species/lingcod', '/species/rockfish',
    '/species/calico-bass', '/species/yellowtail', '/species/striped-bass', '/species/chinook-salmon']);
  for (const path of ANSWER_PATHS) {
    const response = await get(path), html = await response.text();
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('Content-Type'), /text\/html/);
    assert.deepEqual([...head(html).matchAll(/<link rel="canonical" href="([^"]+)"/g)].map(m => m[1]), [`https://skippercast.com${path}`]);
    const title = head(html).match(/<title>([^<]+)<\/title>/)[1];
    assert.ok(title.length <= 60, `${path}: title ${title.length} characters`);
    const description = head(html).match(/<meta name="description" content="([^"]+)">/)[1];
    assert.ok(description.length <= 155 && /Check current CDFW regulations/.test(description), path);
    assert.doesNotMatch(head(html), /name="robots" content="noindex"/, `${path} is indexable`);
    const headings = [...html.matchAll(/<h1>([^<]+)<\/h1>/g)].map(m => m[1]);
    assert.equal(headings.length, 1, path);
    const schema = JSON.parse(head(html).match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
    assert.equal(schema.name, headings[0], path);
    assert.equal(schema.url, `https://skippercast.com${path}`);
    const box = html.match(/<section class="species-answer"[^>]*>(.*?)<\/section>/s)[1];
    assert.ok(box.replace(/<[^>]+>/g, ' ').trim().split(/\s+/).length <= 60, `${path}: answer box word count`);
    const checked = box.match(/<a href="(https:\/\/(?:wildlife|nrm.dfg)\.ca\.gov\/[^"]+)"[^>]*>CDFW[^<]*<\/a> · Checked <time datetime="(\d{4}-\d{2}-\d{2})">([^<]+)<\/time>/);
    assert.ok(checked, `${path}: dated answer with an official source link`);
    const [, url, date, label] = checked;
    if (path.endsWith('/chinook-salmon')) assert.equal(url, 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Salmon');
    assert.equal(label, new Intl.DateTimeFormat('en-US', {dateStyle: 'medium', timeZone: 'UTC'}).format(new Date(date)), path);
    const slug = path.slice('/species/'.length);
    assert.equal(answerPage(slug, globalThis.REGIONS).updated, date, `${path}: update metadata agrees`);
    assert.equal([...box.matchAll(/class="button"/g)].length, 1, path);
    assert.ok(new Set([...html.matchAll(/href="(\/(?!\/)[^"]*)"/g)].map(m => m[1])).size >= 4, path);

    assert.match(html, /<strong>Check current CDFW regulations before you fish\.<\/strong>/);
    assert.match(html, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Inseason"/);
    assert.match(html, /<header><a class="brand" href="\/">SkipperCast<\/a>/, 'the site shell');
    // Copy rules: never "free", never a catch promise or hotspot language.
    assert.doesNotMatch(html.split('<footer>')[0], /\bfree\b/i, path);
    assert.doesNotMatch(html, /\bguarantee|\bhot ?spots?\b|\bsure to catch|\bwill catch\b|\bbite is on\b/i, path);
  }
});

test('public rules keep source links and dates and collapse repeated rules', () => {
  const repeatedStatewide = new Set(['ca-wsb-white-seabass-statewide-all-2026', 'ca-basses-kelp-bass-statewide-all-2026',
    'ca-yellowtail-yellowtail-statewide-all-2026']);
  const display = row => !(repeatedStatewide.has(row.id) && row.jurisdiction !== 'california-southern')
    && row.id !== 'ca-basses-paralabrax-complex-statewide-all-2026'
    && row.id !== 'ca-halibut-california-north-of-point-sur-santa-cruz-2026'
    && !(row.id === 'ca-salmon-chinook-statewide-winter-closed-2026'
      && ['california-central', 'california-southern'].includes(row.jurisdiction));
  const unescape = html => html.replaceAll('&#39;', "'").replaceAll('&quot;', '"').replaceAll('&amp;', '&');
  const winterZones = {'california-northern': 'California Klamath Management Zone (KMZ)',
    'california-mendocino': 'Fort Bragg', 'california-san-francisco': 'San Francisco'};
  for (const fish of ANSWER_SPECIES) {
    const page = answerPage(fish.slug, globalThis.REGIONS), rows = rules.filter(r => display(r) && (fish.keys.includes(r.species_key)
      || (fish.slug === 'lingcod' && r.species_key === 'rockfish' && /\blingcod\b/i.test(r.species_label))));
    assert.ok(rows.length, fish.slug);
    const remaining = renderedRows(page.content).map(unescape);
    assert.equal(remaining.length, rows.length, fish.slug);
    for (const row of rows) {
      // The calico gear cell refers readers to the shared shark notice. Striped bass methods are cited separately.
      const gear = row.species_key === 'striped-bass' ? null : row.gear_notes?.split(' South of Pigeon Point,')[0]
        .replace('(federal Section 2 C)', '(federal §C.2.b)');
      let area = row.area_notes;
      // Striped bass and these halibut rows use the management-area heading for the boundary.
      if (row.species_key === 'striped-bass' || row.id === 'ca-halibut-california-halibut-north-of-point-arena-all-2026') area = null;
      if (row.species_key === 'halibut') area = area?.replace(/This row covers waters (?:north|south) of Point Sur\. /, '');
      if (row.id === 'ca-salmon-chinook-statewide-winter-closed-2026') area = area?.replace('Statewide ocean waters', winterZones[row.jurisdiction]);
      const areaText = area && plainRuleNote(area).trim();
      // The species-specific cells are checked separately against the public rule.
      const customBag = ['white-seabass', 'kelp-bass', 'yellowtail'].includes(row.species_key)
        || (fish.slug === 'lingcod' && row.species_key === 'rockfish' && row.bag_limit === 10);
      const bag = customBag ? null : [row.bag_limit, row.bag_notes && plainRuleNote(row.bag_notes)].filter(value => value !== null && value !== '').join(' — ');
      const at = remaining.findIndex(html => html.startsWith(`<tr><td>${row.species_label}`)
        && html.includes(`href="${new URL(row.source_url).href}"`)
        && html.includes(`</a> (${row.checked})</td>`)
        && (!gear || html.includes(gear)) && (!areaText || html.includes(areaText))
        && (!bag || html.includes(`<td>${bag}</td>`)));
      assert.notEqual(at, -1, `${fish.slug} ${row.jurisdiction}: ${row.id} keeps its source, date and applicable gear, area and bag notes`);
      remaining.splice(at, 1);
    }
  }
  // Season words come only from the row: bounds, the named closed window and the "<year> only." marker.
  assert.equal(seasonWords({bag_limit: null, season_open: '04-01', season_close: '12-31',
    area_notes: 'Mode: boat. Closed window: 01-01 to 03-31. 2026 only.'}), 'Apr 1 to Dec 31; closed from a boat Jan 1 to Mar 31 (2026 only)');
  assert.equal(seasonWords({bag_limit: 0, season_open: null, season_close: null, area_notes: null}), 'No take');
  assert.equal(seasonWords({bag_limit: 2, season_open: null, season_close: null, area_notes: null}), 'No season dates listed');
  assert.equal(seasonWords({bag_limit: 2, season_open: null, season_close: null, area_notes: 'Open all year. This row covers waters south of Point Sur.'}), 'All year');
  assert.equal(seasonWords({bag_limit: 2, season_open: '2026-06-13', season_close: '2026-07-19', area_notes: null}), 'Jun 13, 2026 to Jul 19, 2026');
});

const renderedRows = html => [...html.matchAll(/<tr><td>.*?<\/tr>/gs)].map(m => m[0]);

test('the rendered lingcod rows distinguish its limit from the combined rockfish limit and preserve the Southern offshore boundary', async () => {
  const html = await (await get('/species/lingcod')).text();
  const rows = renderedRows(html);
  assert.ok(rows.some(row => /Northern Groundfish Management Area Mode: boat/.test(row)
    && /See the statewide lingcod limit below/.test(row)));
  assert.doesNotMatch(html, /<td>10 — RCG complex/);
  assert.ok(rows.some(row => /<td>Lingcod<br>Statewide/.test(row) && /2 per day, separate from RCG/.test(row)));
  assert.ok(rows.some(row => /Southern Groundfish Management Area/.test(row)
    && /fishing allowed only seaward of the 50 fm \(300 ft\) Rockfish Conservation Area boundary line/.test(row)
    && /Oct 1 to Dec 31/.test(row)));
});

test('groundfish keep their Southern inshore boundary and restrict the fall boat closure to that mode', async () => {
  for (const slug of ['lingcod', 'rockfish']) {
    const page = await (await get(`/species/${slug}`)).text();
    const rows = renderedRows(page);
    const inshore = rows.filter(row => /<td>Jul 1 to Sep 30 \(2026 only\)<\/td>/.test(row));
    assert.equal(inshore.length, 1, slug);
    assert.match(inshore[0], /Southern Groundfish Management Area/);
    assert.match(inshore[0], /Inshore only: fishing allowed only shoreward of the 50 fm \(300 ft\) line\..*not the depth under the boat/, slug);
    assert.equal(rows.filter(row => /Inshore only:/.test(row)).length, 1, `${slug}: only the row with a depth limit`);
    const southernCautions = rows.filter(row => /Not settled for Oct 1 to Dec 31, 2026: 14 CCR 27\.45 closes nearshore rockfish, cabezon and greenlings in all waters here\. Ask CDFW before keeping one\./.test(row));
    assert.equal(southernCautions.length, slug === 'rockfish' ? 3 : 2, slug);
    assert.match(page, /For shore angling and diving rules, read footnote 2 in the CDFW groundfish summary/, slug);
    assert.doesNotMatch(rows.join(''), /Cabezon and greenlings in 2027: closed to boats inside 3 nm only/, slug);
    const winterContexts = rows.filter(row => /2027 outlook \(read 2026-12-20\).*closed to boats in state and federal waters.*inside 3 nm.*conformance rule.*pending at OAL/.test(row));
    assert.equal(winterContexts.length, 5, `${slug}: every management area keeps the federal and state winter context`);
    assert.match(page, /In California state waters, the published January 1 through March 31 boat closure .* recurs annually.*winter provisions have no sunset year.*check current California season, depth and area rules/, slug);
  }
});

test('rules that hold for a place, a method or their own dates are listed on the pages they concern', () => {
  const list = slug => answerPage(slug, globalThis.REGIONS).content.split('These also apply:')[1].split('</ul>')[0];
  for (const {slug} of ANSWER_SPECIES) assert.match(list(slug), /South of Pigeon Point.*wire or metallic lines or leaders.*within 1,000 yards.*timetable lists March 31, 2027.*Check current Commission status.*DocumentID=249507#page=5/, slug);
  const shown = pattern => ANSWER_SPECIES.map(s => s.slug).filter(slug => pattern.test(list(slug)));
  assert.match(answerPage('rockfish', globalThis.REGIONS).content, /When open, the daily limit is ten, including at most two vermilion and sunset rockfish combined/);
  assert.match(answerPage('rockfish', globalThis.REGIONS).content, /vermilion\/sunset 4 \(Northern GMA\)/, 'the state limit it differs from');
  assert.deepEqual(shown(/Eight Groundfish Exclusion Areas/), ['lingcod', 'rockfish']);
  assert.deepEqual(shown(/Cordell Bank, .* closed to all groundfish fishing/), ['lingcod', 'rockfish']);
  assert.deepEqual(shown(/Smith River mouth/), ['chinook-salmon']);
  assert.deepEqual(shown(/spear within 100 yards/), ['california-halibut', 'white-seabass', 'lingcod', 'rockfish', 'calico-bass', 'yellowtail', 'striped-bass']);
});

test('the rendered salmon rows keep the full winter closures under their salmon zones', async () => {
  const html = await (await get('/species/chinook-salmon')).text();
  const groups = new Map([...html.matchAll(/<h3>([^<]+) salmon zone<\/h3>(.*?)<\/table>/gs)].map(m => [m[1], m[2]]));
  assert.deepEqual([...groups.keys()], ['California Klamath Management Zone (KMZ)', 'Fort Bragg', 'San Francisco', 'Monterey']);
  assert.doesNotMatch(html, /<h3>[^<]+ management area<\/h3>/);
  const kmzRows = renderedRows(groups.get('California Klamath Management Zone (KMZ)'));
  assert.ok(kmzRows.some(row => row.includes('<td>Closed Nov 1, 2026 to Apr 30, 2027</td>')));
  assert.match(kmzRows.join(''), /published May 1, 2027 opener.*Humboldt Bay is subject to in-season change/);
  for (const zone of ['Fort Bragg', 'San Francisco']) {
    assert.ok(renderedRows(groups.get(zone)).some(row => row.includes('<td>Closed Nov 1, 2026 to Apr 2, 2027</td>')), zone);
  }
  const montereyRows = renderedRows(groups.get('Monterey'));
  assert.equal(montereyRows.filter(row => row.includes('<td>Closed Oct 1, 2026 to Apr 2, 2027</td>')).length, 1);
  assert.ok(!montereyRows.some(row => row.includes('Closed Nov 1, 2026 to Apr 2, 2027')));
  assert.match(html, /2026 recreational ocean salmon season has ended.*2027 decisions/);
  assert.match(html, /20 inches total length/);
  assert.match(html, /Baitless artificial lures are exempt from the circle-hook requirement.*FR-2026-05-19/);
  assert.doesNotMatch(html, /federal Section 2 C/);
  assert.doesNotMatch(html, /Statewide ocean waters/, 'a closure that ends on another date elsewhere is not statewide');
  for (const row of renderedRows(html).filter(row => row.includes('Closed window:'))) assert.match(row, /<td>Closed [^<]+<\/td>/);
});

test('guide measurements name the correct length and effective date', async () => {
  const white = await (await get('/species/white-seabass')).text();
  assert.match(white, /Through December 31, 2026, the minimum is 28 inches total length or 20½ inches alternate length\. From January 1, 2027, the minimum is 28 inches total length only\..*DocumentID=247915&amp;inline=#page=83/);
  assert.match(white, /1 may be taken south of Point Conception, March 15 through June 15/);
  assert.match(white, /3 except south of Point Conception, March 15 through June 15/);
  const calico = await (await get('/species/calico-bass')).text();
  assert.match(calico, /14 inches total length or 10 inches alternate length\. From January 1, 2027, the minimum is 14 inches total length only/);
  assert.match(calico, /5 combined kelp, barred sand and spotted sand bass/);
  const yellowtail = await (await get('/species/yellowtail')).text();
  assert.match(yellowtail, /24 inches fork length, with the exception shown/);
  assert.match(yellowtail, /spearfishing and bow-and-arrow permitted/);
  assert.doesNotMatch(yellowtail, /How to search \(general guidance\)/);
  const striped = await (await get('/species/striped-bass')).text();
  assert.match(striped, /angling, spearfishing or bow and arrow\. Snagging, sinkers over four pounds and powered gurdies or winches are prohibited/);
  assert.doesNotMatch(striped, /Gear: 27\.85\(c\)/);
});

test('the planner button uses the map return unless both a fish and region are mapped', async () => {
  const halibut = answerPage('california-halibut', globalThis.REGIONS);
  assert.match(halibut.content, /<a class="button" href="\/\?region=morro-bay&amp;target=halibut">/);
  const calico = answerPage('calico-bass', globalThis.REGIONS);
  const southern = Object.values(globalThis.REGIONS).filter(r => r.species?.includes('kelp-bass'));
  assert.ok(southern.length && southern.every(r => calico.content.includes(r.name)));
  assert.match(calico.content, /href="\/\?region=[a-z-]+&amp;target=kelp-bass"/);
  assert.doesNotMatch(calico.content, /Morro Bay/, 'no region that does not map the fish');
  // Striped bass has no map target: the page says so and opens the planner without inventing one.
  const response = await get('/species/striped-bass');
  assert.equal(response.status, 200);
  const striped = await response.text();
  const returnButton = /<a class="button" href="\/map#return-map">Open the map planner<\/a>/;
  assert.match(striped, /no map target for striped bass yet/);
  assert.match(striped, /<td>All year<\/td>/);
  assert.match(striped.match(/<section class="species-answer"[^>]*>(.*?)<\/section>/s)[1], returnButton);
  const uncataloged = answerPage('california-halibut', {}).content;
  assert.match(uncataloged, returnButton);
  assert.match(uncataloged, /no map target for California halibut yet/i);
});

test('other slugs keep the 404, and with the advisor species pages on /species/* is theirs', async () => {
  assert.equal((await get('/species/vermilion')).status, 404);
  // The port switch must not take these pages down: the advisor's own species pages stay closed under it.
  for (const path of ANSWER_PATHS) {
    const page = await get(path, {PUBLIC_PAGES_ENABLED: 'true'});
    assert.equal(page.status, 200, path); assert.match(await page.text(), /<section class="species-answer"/, path);
  }
  assert.equal((await get('/species/vermilion', {PUBLIC_PAGES_ENABLED: 'true'})).status, 404);
  const on = await get('/species/california-halibut', {TEXT_ADVISOR_ENABLED: 'true'});
  assert.doesNotMatch(await on.text(), /When and where to fish/, `the advisor's page answers (${on.status})`);
});

test('served launch guides link to named public port pages only while those pages are enabled', async () => {
  const {db, sql} = advisorDatabase();
  const env = {DB: db, PUBLIC_PAGES_ENABLED: 'true'};
  const {clock, feeds} = pagesDeps;
  pagesDeps.clock = () => Date.parse('2026-09-28T19:00:00Z');
  pagesDeps.feeds = async () => null;
  const allowed = new Set(['morro-bay', 'port-san-luis', 'monterey', 'santa-cruz', 'pillar-point', 'bodega-bay']);
  const visited = new Set();
  try {
    for (const path of ANSWER_PATHS) {
      const off = await get(path, {...env, PUBLIC_PAGES_ENABLED: 'false'});
      assert.equal(off.status, 200, path);
      assert.doesNotMatch(await off.text(), /href="\/(?:ports|places)\//, path);
      const on = await get(path, env);
      assert.equal(on.status, 200, path);
      const body = await on.text();
      const links = [...body.matchAll(/<a href="\/ports\/([a-z-]+)">([^<]+)<\/a>/g)];
      assert.ok(links.length, `${path}: at least one server-rendered port link`);
      assert.doesNotMatch(body, /href="\/places\//, path);
      for (const [, id, name] of links) {
        assert.ok(allowed.has(id), `${path}: ${id} must be a launch port`);
        if (visited.has(id)) continue;
        visited.add(id);
        const port = await get(`/ports/${id}`, env);
        assert.equal(port.status, 200, id);
        assert.ok((await port.text()).match(/<h1[^>]*>([^<]+)<\/h1>/)?.[1].startsWith(`${name} `), id);
      }
    }
    assert.deepEqual(visited, allowed);
  } finally {
    Object.assign(pagesDeps, {clock, feeds});
    sql.close();
  }
});

test('the static sitemap lists the eight answer pages', () => {
  const sitemap = readFileSync(new URL('../dist/sitemap.xml', import.meta.url), 'utf8');
  for (const path of ANSWER_PATHS) assert.ok(sitemap.includes(`<url><loc>https://skippercast.com${path}</loc></url>`), path);
});

// AGE-6621: texting opens while most port and species pages are still closed. A text may link only to a page that answers.
test('every port, species and rules link in a text opens, whichever pages are public', {skip: sqliteUnavailable || false}, async t => {
  const {db, sql} = advisorDatabase(), {clock, feeds} = pagesDeps;
  t.after(() => { Object.assign(pagesDeps, {clock, feeds}); sql.close(); });
  Object.assign(pagesDeps, {clock: () => Date.parse('2026-09-28T19:00:00Z'), feeds: async () => null});
  const {linkPath, resolveLinks, speciesLink, PORT_IDS, CDFW_RULES} = await import('../server/advisor/links.ts');
  const {ALL_SPECIES_KEYS} = await import('../server/advisor/vision/species.ts');
  const {advisorSettings} = await import('../server/advisor/settings.ts');
  const {TOOL_BY_NAME} = await import('../server/advisor/tools/index.ts');
  const texting = {TEXT_ADVISOR_ENABLED: 'true', DB: db, ADVISOR_WEB_INVITE: 'preview-invite-code-0001', ADVISOR_TEXTING_OPEN: 'true'};
  const own = {};
  for (const env of [texting, {...texting, PUBLIC_PAGES_ENABLED: 'true'}]) {
    const settings = advisorSettings(env), {openPages} = settings, link = spec => linkPath(spec, 'txt', openPages);
    const paths = [...[...PORT_IDS].map(id => link(`port:${id}`)), ...[...ALL_SPECIES_KEYS].flatMap(key => [link(`species:${key}`), link(`rules:${key}`)])];
    own[openPages] = [...new Set(paths)].filter(path => /^\/(?:ports|species)\//.test(path));
    for (const path of own[openPages]) assert.equal((await get(path, env)).status, 200, `${openPages} ${path}`);
    assert.equal(link('rules:halibut'), '/species/california-halibut?s=txt#rules', 'the page under its own address');
    assert.deepEqual([link('rules:vermilion'), link('species:vermilion'), link('rules:unicorn')], [CDFW_RULES, null, null]);
    assert.equal(link('port:san-diego'), '/?region=southern-california&s=txt', 'the map of a port without a page');
    assert.equal(resolveLinks('Double-check before you keep it: {{link:rules:vermilion}}', settings).text, `Double-check before you keep it: ${CDFW_RULES}`);
    for (const name of ['get_species', 'get_strategy']) for (const [key, offered] of [['lingcod', '{{link:species:lingcod}}'], ['vermilion', null]]) {
      const {result} = await TOOL_BY_NAME.get(name).run({species_key: key}, {env, db, settings, contact: {id: 'c1', home_port: 'morro-bay'}, message: {id: 'm1'}, language: 'en', deps: {}, now: pagesDeps.clock()});
      assert.equal(result.link, offered, `${name} ${key}`);
    }
    assert.equal(speciesLink('vermilion', advisorSettings({})), '{{link:species:vermilion}}', 'every page is open once the advisor is public');
  }
  const ports = list => list.filter(path => path.startsWith('/ports/')).sort();
  assert.deepEqual(ports(own.species), []);
  assert.deepEqual(ports(own.launch), ['bodega-bay', 'monterey', 'morro-bay', 'pillar-point', 'port-san-luis', 'santa-cruz'].map(id => `/ports/${id}?s=txt`));
  assert.equal(own.launch.filter(path => path.startsWith('/species/')).length, 14, 'each as a species and as a rules link; striped bass, a rules-only fish, has the general one');
});
