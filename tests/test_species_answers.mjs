// AGE-3645 (Duet task Grahammmm/duet-hermes#260): the eight crawlable species answer pages at /species/<slug>. Through the real
// Worker: each answers 200 in the readable shell with its own canonical, title, description and last-updated date, quotes only
// rules-table rows with their official source links, says to check current CDFW regulations, links into the planner with the
// fish, never says free or promises a catch, and is in the static sitemap; with the advisor's species pages on, /species/*
// passes through to them. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = Object.fromEntries(readdirSync(new URL('../regions/', import.meta.url), {withFileTypes: true})
  .filter(d => d.isDirectory()).flatMap(d => { try { return [[d.name, read(`../regions/${d.name}/region.json`)]]; } catch { return []; } })
  .filter(([, r]) => r.id));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html', '/coast-readable.html': '/coast-readable.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../server/index.ts');
const {ANSWER_SPECIES, ANSWER_PATHS, answerPage, seasonWords} = await import('../server/species-answers.ts');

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
    assert.match(head(html), /<title>When and where to fish for [^<]+ in California · SkipperCast<\/title>/, path);
    const description = head(html).match(/<meta name="description" content="([^"]+)">/)[1];
    assert.ok(description.length <= 230 && /Check current CDFW regulations/.test(description), path);
    assert.doesNotMatch(head(html), /name="robots" content="noindex"/, `${path} is indexable`);
    assert.match(html, /<h1>When and where to fish for [^<]+ in California<\/h1>/);
    assert.match(html, /Last updated <time datetime="\d{4}-\d{2}-\d{2}">/);
    assert.match(html, /<strong>Check current CDFW regulations before you fish\.<\/strong>/);
    assert.match(html, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Inseason"/);
    assert.match(html, /<header><a class="brand" href="\/">SkipperCast<\/a>/, 'the site shell');
    // Copy rules: never "free", never a catch promise or hotspot language.
    assert.doesNotMatch(html.split('<footer>')[0], /\bfree\b/i, path);
    assert.doesNotMatch(html, /\bguarantee|\bhot ?spots?\b|\bsure to catch|\bwill catch\b|\bbite is on\b/i, path);
  }
});

test('the rules shown are the rules-table rows for the fish, each with its official source link and checked date', () => {
  for (const fish of ANSWER_SPECIES) {
    const page = answerPage(fish.slug, globalThis.REGIONS), rows = rules.filter(r => fish.keys.includes(r.species_key));
    assert.ok(rows.length, fish.slug);
    assert.equal(page.updated, rows.map(r => r.checked).sort().at(-1));
    assert.equal((page.content.match(/<tr><td>/g) ?? []).length, rows.length, `${fish.slug}: one table row per rules row`);
    for (const r of rows) assert.ok(page.content.includes(`(${r.checked})`) && page.content.includes(new URL(r.source_url).href.replaceAll('&', '&amp;')), r.id);
  }
  // Season words come only from the row: bounds, the named closed window and the "<year> only." marker.
  assert.equal(seasonWords({bag_limit: null, season_open: '04-01', season_close: '12-31',
    area_notes: 'Mode: boat. Closed window: 01-01 to 03-31. 2026 only.'}), 'Apr 1 to Dec 31; closed from a boat Jan 1 to Mar 31 (2026 only)');
  assert.equal(seasonWords({bag_limit: 0, season_open: null, season_close: null, area_notes: null}), 'No take');
  assert.equal(seasonWords({bag_limit: 2, season_open: null, season_close: null, area_notes: null}), 'No season dates listed');
  assert.equal(seasonWords({bag_limit: 2, season_open: '2026-06-13', season_close: '2026-07-19', area_notes: null}), 'Jun 13, 2026 to Jul 19, 2026');
});

test('the planner button opens the map with the fish; regions are the ones whose targets include it', () => {
  const halibut = answerPage('california-halibut', globalThis.REGIONS);
  assert.match(halibut.content, /<a class="button" href="\/\?region=morro-bay&amp;target=halibut">/);
  const calico = answerPage('calico-bass', globalThis.REGIONS);
  const southern = Object.values(globalThis.REGIONS).filter(r => r.species?.includes('kelp-bass'));
  assert.ok(southern.length && southern.every(r => calico.content.includes(r.name)));
  assert.match(calico.content, /href="\/\?region=[a-z-]+&amp;target=kelp-bass"/);
  assert.doesNotMatch(calico.content, /Morro Bay/, 'no region that does not map the fish');
  // Striped bass has no map target: the page says so and opens the planner without inventing one.
  const striped = answerPage('striped-bass', globalThis.REGIONS);
  assert.match(striped.content, /no map target for striped bass yet/);
  assert.match(striped.content, /<a class="button" href="\/">Open the map planner<\/a>/);
});

test('other slugs keep the 404, and with the advisor species pages on /species/* is theirs', async () => {
  assert.equal((await get('/species/vermilion')).status, 404);
  const on = await get('/species/california-halibut', {PUBLIC_PAGES_ENABLED: 'true'});
  assert.doesNotMatch(await on.text(), /When and where to fish/, `the advisor's page answers (${on.status})`);
});

test('the static sitemap lists the eight answer pages', () => {
  const sitemap = readFileSync(new URL('../dist/sitemap.xml', import.meta.url), 'utf8');
  for (const path of ANSWER_PATHS) assert.ok(sitemap.includes(`<url><loc>https://skippercast.com${path}</loc></url>`), path);
});
