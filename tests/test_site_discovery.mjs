// Search and link-preview metadata: the landing's canonical, share card and
// structured data (docs/web-app.md#search-and-link-previews), canonicals, and the
// static robots.txt and sitemap.xml. FE-61 dropped v1's share card with
// dist/index.html; these checks keep it from going missing again.
import assert from 'node:assert/strict';
import {PLACE_PATHS, placeContent, placeHtml, placePage, placesIndex} from '../server/places.ts';
import test from 'node:test';
import {existsSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';

const dist = new URL('../dist/', import.meta.url);
const read = name => readFileSync(new URL(name, dist), 'utf8');
const ORIGIN = 'https://skippercast.com';
// AGE-3645: the species answer pages, rendered by the worker into the same shell (server/species-answers.ts).
const SPECIES_PAGES = ['california-halibut', 'white-seabass', 'lingcod', 'rockfish', 'calico-bass', 'yellowtail', 'striped-bass', 'chinook-salmon'].map(s => `/species/${s}`);
const head = html => html.split('</head>')[0];
const meta = (html, attr, key) => [...head(html).matchAll(new RegExp(`<meta ${attr}="${key}" content="([^"]*)"`, 'g'))].map(m => m[1]);
const SNAPSHOT = new URL('./fixtures/search-surface.json', import.meta.url);
const canonical = html => [...head(html).matchAll(/<link rel="canonical" href="([^"]+)"/g)].map(m => m[1]);

test('the landing names one canonical home, a share card and the site name', () => {
  const html = read('landing.html');
  assert.deepEqual(canonical(html), [`${ORIGIN}/`]);
  const title = head(html).match(/<title>([^<]+)<\/title>/)[1];
  const [description] = meta(html, 'name', 'description');
  assert.match(title, /^SkipperCast · /);
  assert.doesNotMatch(title + description, /Central Coast|California/i);
  assert.match(title + description, /fishing/i, 'the words people search for are in the title or description');
  assert.ok(description.length <= 170, `description ${description.length} characters`);
  assert.deepEqual(meta(html, 'property', 'og:url'), [`${ORIGIN}/`]);
  assert.deepEqual(meta(html, 'property', 'og:title'), [title]);
  assert.deepEqual(meta(html, 'property', 'og:description'), [description]);
  assert.deepEqual(meta(html, 'name', 'twitter:card'), ['summary_large_image']);
  assert.ok(!meta(html, 'name', 'robots').length, 'the landing is indexable');
  // The card's image: absolute, served from dist, under Signal's 1 MiB preview limit, size as declared.
  const [image] = meta(html, 'property', 'og:image');
  assert.deepEqual(meta(html, 'name', 'twitter:image'), [image]);
  assert.ok(image.startsWith(`${ORIGIN}/`), image);
  const file = new URL(image.slice(ORIGIN.length + 1), dist);
  assert.ok(existsSync(file) && statSync(file).size < 1_048_576, image);
  assert.deepEqual([meta(html, 'property', 'og:image:width'), meta(html, 'property', 'og:image:height')], [['1200'], ['630']]);
  // WebSite (Google's site-name signal) and Organization, matching the advisor pages' Organization.
  const ld = JSON.parse(head(html).match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  const byType = Object.fromEntries(ld.map(item => [item['@type'], item]));
  assert.deepEqual(byType.WebSite, {'@context': 'https://schema.org', '@type': 'WebSite', name: 'SkipperCast', url: `${ORIGIN}/`});
  assert.equal(byType.Organization.url, `${ORIGIN}/`);
  assert.ok(existsSync(new URL(byType.Organization.logo.slice(ORIGIN.length + 1), dist)), byType.Organization.logo);
  // AGE-3645 (duet #261): the logo, the official social profiles and the web app, with no price or offer claim.
  assert.equal(byType.Organization.logo, `${ORIGIN}/app-icon-512.png`);
  assert.deepEqual(byType.Organization.sameAs, ['https://www.instagram.com/skippercast.app/',
    'https://www.facebook.com/profile.php?id=61596800830715', 'https://alternativeto.net/software/skippercast/']);
  const app = byType.WebApplication;
  assert.equal(app['@context'], 'https://schema.org');
  assert.deepEqual([app.name, app.url, app.operatingSystem, app.applicationCategory], ['SkipperCast', `${ORIGIN}/`, 'Web', 'SportsApplication']);
  assert.equal(app.description, description, 'the app description is the page description');
  assert.deepEqual(app.publisher, {'@id': byType.Organization['@id']});
  assert.equal(byType.Organization['@id'], `${ORIGIN}/#organization`);
  assert.deepEqual(Object.keys(byType).sort(), ['Organization', 'WebApplication', 'WebSite']);
  for (const item of ld) for (const key of ['offers', 'price', 'priceCurrency', 'isAccessibleForFree', 'aggregateRating'])
    assert.ok(!(key in item), `${item['@type']} makes no ${key} claim`);
  assert.doesNotMatch(JSON.stringify(ld), /\bfree\b/i);
});

test('the pages served at two paths each name one canonical; the map and private pages stay noindex', () => {
  // Without an area the app redirects to the saved home or the landing (web/app/main.tsx), so it stays out of search and the sitemap.
  const app = read('app.html');
  assert.deepEqual(meta(app, 'name', 'robots'), ['noindex']);
  assert.deepEqual(canonical(app), []);
  assert.equal(meta(app, 'name', 'description').length, 1);
  assert.deepEqual(canonical(read('sources.html')), [`${ORIGIN}/sources`]);
  assert.deepEqual(canonical(read('privacy.html')), [`${ORIGIN}/privacy`]);
  for (const page of ['admin.html', 'chat.html', 'my-data.html', 'upload.html']) assert.deepEqual(meta(read(page), 'name', 'robots'), ['noindex'], `${page} stays out of search`);
});

test('a map link still has a way out before the application starts', () => {
  const html = read('app.html');
  const entry = html.match(/<div id="app">\s*<main[^>]*>([\s\S]*?)<\/main>/)?.[1];
  assert.ok(entry);
  assert.match(entry, /<p id="map-start" role="status">If the map does not appear, .*reload/);
  assert.match(entry, /interactive map needs JavaScript/);
  assert.doesNotMatch(entry, /Loading|<noscript|<script|<form/);
  assert.match(entry, /San Luis Obispo County/);
  assert.match(entry, /reference area and hour/);
  for (const path of ['/report', '/coverage', '/methodology', '/privacy', '/about#cost']) {
    assert.ok(entry.includes('href="' + path + '"'), path);
  }
  assert.deepEqual(meta(html, 'name', 'robots'), ['noindex']);
  assert.deepEqual(canonical(html), []);
});

test('the .html legal and research pages name one self-referencing canonical', () => {
  for (const page of ['terms.html', 'licenses.html', 'species-research.html'])
    assert.deepEqual(canonical(read(page)), [`${ORIGIN}/${page}`], page);
});

test('robots.txt allows crawling and names the sitemap; the sitemap lists only indexable public pages', () => {
  const robots = read('robots.txt').split('\n').filter(line => line && !line.startsWith('#'));
  assert.deepEqual(robots, ['User-agent: *', 'Allow: /', `Sitemap: ${ORIGIN}/sitemap.xml`]);
  const xml = read('sitemap.xml');
  assert.match(xml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  assert.equal(new Set(locs).size, locs.length, 'no duplicates');
  assert.ok(locs.includes(`${ORIGIN}/`));
  assert.ok(!locs.includes(`${ORIGIN}/map`), 'the map redirects without an area');
  for (const path of ['/coverage', '/skill']) assert.equal(locs.filter(loc => loc === `${ORIGIN}${path}`).length, 1, `${path} is listed once`);
  for (const alias of ['/coverage.html', '/skill.html']) assert.ok(!locs.includes(`${ORIGIN}${alias}`), `${alias} is not listed; the page is served at its extensionless path`);
  // Every entry is a page in dist (by its served path) or a server-rendered public page, and none is noindex.
  const served = {'/': 'landing.html', '/sources': 'sources.html', '/status': 'status.html', '/privacy': 'privacy.html', '/coverage': 'coverage.html', '/skill': 'skill.html', '/widget': 'widget.html'};
  const serverPages = new Set(['/report', '/about', '/methodology', ...SPECIES_PAGES]);
  for (const loc of locs) {
    assert.ok(loc.startsWith(`${ORIGIN}/`), loc);
    const path = loc.slice(ORIGIN.length);
    if (serverPages.has(path)) continue;
    const page = served[path] ?? path.slice(1);
    assert.ok(page.endsWith('.html') && existsSync(new URL(page, dist)), `${loc} is a page in dist`);
    assert.ok(!meta(read(page), 'name', 'robots').includes('noindex'), `${loc} is indexable`);
  }
});

test('coverage_and_skill_use_their_served_canonical_paths', () => {
  for (const [page, path] of [['coverage.html', '/coverage'], ['skill.html', '/skill']]) {
    const html = read(page);
    assert.deepEqual(canonical(html), [`${ORIGIN}${path}`], `${page} names its served path as its one canonical`);
    assert.ok(!meta(html, 'name', 'robots').some(value => /noindex/i.test(value)), `${page} is indexable`);
  }
});

test('discovery_keeps_private_and_alias_urls_out', () => {
  const locs = [...read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  for (const path of ['/map', '/admin.html', '/chat.html', '/my-data.html', '/upload.html', '/coverage.html', '/skill.html'])
    assert.ok(!locs.includes(`${ORIGIN}${path}`), `${path} stays out of the sitemap`);
});

// The search-facing surface in one committed snapshot (tests/fixtures/search-surface.json): robots.txt
// byte for byte, the sitemap's exact URL list, and the robots and canonical tags of a fixed page list.
// Any change to these files fails here until the snapshot changes in the same, reviewed PR.
// To accept a deliberate change: SEARCH_SURFACE_UPDATE=1 node --test tests/test_site_discovery.mjs
const SURFACE_PAGES = ['landing', 'sources', 'status', 'coverage', 'skill', 'widget', 'licenses', 'species-research', 'coast-readable', 'app', 'admin', 'chat', 'my-data', 'upload'];
const SERVER_PAGES = ['/report', '/about', '/methodology'];

// A secondary host or a shared map URL must never leak into a canonical, link
// preview or breadcrumb. Compare the emitted values with what a reader sees.
test('each public page has one consistent answer, address and link preview without scripts', async () => {
  globalThis.REGIONS = {};
  globalThis.DEPLOYMENT = {allowed_origins: [ORIGIN]};
  const {serveCoastPage} = await import('../server/coast-pages.ts');
  const {publicPreview} = await import('../scripts/client-build.mjs');
  const {sitemap} = JSON.parse(readFileSync(SNAPSHOT, 'utf8'));
  const plain = s => s.replaceAll('&amp;', '&').replaceAll('&#39;', "'");
  const titles = new Set(), descriptions = new Set();
  // Place pages are in the generated sitemap (test_page_guard.mjs) and meet the same standard.
  for (const url of [...sitemap, ...PLACE_PATHS.map(path => ORIGIN + path)]) {
    const path = new URL(url).pathname;
    const file = path === '/' ? 'landing.html' : path.slice(1) + (path.endsWith('.html') ? '' : '.html');
    const species = SPECIES_PAGES.includes(path) ? await import('../server/species-answers.ts') : null;
    const place = path.startsWith('/places/') ? placeContent(placePage(path.slice('/places/'.length)), null, ORIGIN) : path === '/places' ? placesIndex() : null;
    const page = species ? species.answerHtml(species.answerPage(path.split('/')[2], {}), read('coast-readable.html'))
      : place ? placeHtml(place, read('coast-readable.html'), ORIGIN) : SERVER_PAGES.includes(path)
      ? await (await serveCoastPage(new Request('https://alternate.example' + path + '?region=unknown&target=example'), {
          template: read('coast-readable.html'), regions: {}, publicOrigin: 'https://alternate.example',
          fetcher: async () => { throw Error('offline'); },
        })).text()
      : publicPreview(read(file));
    const title = plain(page.match(/<title>([^<]+)<\/title>/)[1]);
    const [description] = meta(page, 'name', 'description');
    assert.ok(description && description.length <= 170 && !descriptions.has(description), path);
    assert.ok(title && !titles.has(title), path);
    titles.add(title); descriptions.add(description);
    assert.deepEqual(canonical(page), [url]);
    assert.deepEqual(meta(page, 'property', 'og:url'), [url]);
    assert.deepEqual(meta(page, 'property', 'og:title').map(plain), [title]);
    assert.deepEqual(meta(page, 'property', 'og:description'), [description]);
    for (const property of ['og:type', 'og:image', 'og:image:type', 'og:image:width', 'og:image:height', 'og:image:alt'])
      assert.deepEqual(meta(page, 'property', property), meta(read('landing.html'), 'property', property), path);
    assert.deepEqual(meta(page, 'name', 'twitter:image'), meta(page, 'property', 'og:image'));
    assert.deepEqual(meta(page, 'name', 'twitter:image:alt'), meta(page, 'property', 'og:image:alt'));
    assert.doesNotMatch(head(page), /alternate\.example|target=example|noindex/);
    assert.match(page, /<h2\b[^>]*>[^<]+\?<\/h2>\s*<p[ >]/, path);
    for (const dest of ['/coverage', '/methodology', '/privacy', '/about#cost']) {
      assert.ok(page.includes(`href="${dest}"`) || page.includes(`href="${dest}?`), `${path} → ${dest}`);
    }
    assert.doesNotMatch(page, /href="\/?(?:sources|privacy|coverage|status|skill)\.html"/);
    if (path === '/about') assert.match(page, /id="cost".*map and forecasts are free.*without an account/i);
    if (path === '/') continue; // WebSite and Organization checked above.
    const heading = plain(page.match(/<h1\b[^>]*>([^<]+)<\/h1>/)[1]);
    const ld = JSON.parse(page.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)[1]);
    assert.deepEqual([ld['@context'], ld['@type'], ld.name, ld.url, ld.inLanguage],
      ['https://schema.org', 'WebPage', heading, url, 'en']);
    assert.equal(ld.breadcrumb['@type'], 'BreadcrumbList');
    assert.deepEqual(ld.breadcrumb.itemListElement, [
      {'@type': 'ListItem', position: 1, name: 'SkipperCast', item: ORIGIN + '/'},
      ...path.startsWith('/places/') ? [{'@type': 'ListItem', position: 2, name: 'Places to fish', item: ORIGIN + '/places'}] : [],
      {'@type': 'ListItem', position: path.startsWith('/places/') ? 3 : 2, name: heading, item: url},
    ]);
  }
});

async function searchSurface() {
  const pages = {};
  for (const name of SURFACE_PAGES) {
    const html = read(`${name}.html`);
    pages[`${name}.html`] = {robots: meta(html, 'name', 'robots'), canonical: canonical(html)};
  }
  // The server pages are rendered by the worker from dist/coast-readable.html; no network is used.
  globalThis.REGIONS = {};
  globalThis.DEPLOYMENT = {allowed_origins: [ORIGIN]};
  const {serveCoastPage} = await import('../server/coast-pages.ts');
  const template = read('coast-readable.html');
  for (const path of SERVER_PAGES) {
    const response = await serveCoastPage(new Request(ORIGIN + path), {template, regions: {}, now: new Date('2026-10-07T12:00:00Z'), fetcher: async () => { throw new Error('offline'); }});
    const html = await response.text();
    pages[path] = {robots: meta(html, 'name', 'robots'), canonical: canonical(html), xRobotsTag: response.headers.get('X-Robots-Tag')};
  }
  return {
    robotsTxt: read('robots.txt').split('\n'),
    sitemap: [...read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]),
    pages,
  };
}

test('search_surface_matches_the_committed_snapshot', async () => {
  const actual = await searchSurface();
  if (process.env.SEARCH_SURFACE_UPDATE === '1') writeFileSync(SNAPSHOT, JSON.stringify(actual, null, 2) + '\n');
  const expected = JSON.parse(readFileSync(SNAPSHOT, 'utf8'));
  assert.ok(isDeepStrictEqual(actual.robotsTxt, expected.robotsTxt), `dist/robots.txt changed; update tests/fixtures/search-surface.json in the same PR:\n${JSON.stringify(actual.robotsTxt)}`);
  assert.ok(isDeepStrictEqual(actual.sitemap, expected.sitemap), `dist/sitemap.xml URL list changed; update tests/fixtures/search-surface.json in the same PR:\n${JSON.stringify(actual.sitemap)}`);
  assert.ok(isDeepStrictEqual(Object.keys(actual.pages), Object.keys(expected.pages)), 'the fixed page list changed');
  for (const page of Object.keys(expected.pages))
    assert.ok(isDeepStrictEqual(actual.pages[page], expected.pages[page]), `${page} robots or canonical tags changed; update tests/fixtures/search-surface.json in the same PR:\n${JSON.stringify(actual.pages[page])}`);
});

// AGE-3645 (duet #275): /llms.txt (llmstxt.org) for answer engines. A static file, served by the
// assets layer as text/plain; every link is a public page the sitemap snapshot lists as answering 200.
test('llms.txt follows the llms.txt format, makes no price claim and links only to 200-status public pages', async () => {
  const text = read('llms.txt');
  assert.match(text, /^# SkipperCast\n\n> \S/, 'an H1 name, then a blockquote summary');
  assert.doesNotMatch(text, /\bfree\b|\bgratis\b/i, 'no price claim');
  assert.match(text, /not a navigation chart/i);
  assert.match(text, /^## Optional$/m);
  const {sitemap} = JSON.parse(readFileSync(SNAPSHOT, 'utf8'));
  const ok = new Set([...sitemap, `${ORIGIN}/sitemap.xml`]);
  const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map(m => m[1]);
  assert.ok(links.length >= 8, `${links.length} links`);
  assert.equal(new Set(links).size, links.length, 'no duplicate links');
  for (const url of links) assert.ok(ok.has(url), `${url} is a 200-status page in the sitemap snapshot`);
  // Served as a plain static asset (Cloudflare infers text/plain from .txt): copied as is, not hashed into a
  // Worker shell, and no _headers rule overrides its Content-Type.
  const {copyStatic, IMMUTABLE_ASSETS, IMMUTABLE_GLYPHS, STATIC_DATA, SAFETY_FILES} = await import('../scripts/client-build.mjs');
  const {headersFile} = await import('../server/security-headers.ts');
  const {mkdtemp, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const out = await mkdtemp(join(tmpdir(), 'llms-'));
  try {
    await copyStatic(new URL('.', dist).pathname, out, {only: name => name === 'llms.txt'});
    assert.equal(readFileSync(join(out, 'llms.txt'), 'utf8'), text);
  } finally { await rm(out, {recursive: true, force: true}); }
  assert.doesNotMatch(headersFile() + IMMUTABLE_ASSETS + IMMUTABLE_GLYPHS + STATIC_DATA + SAFETY_FILES, /^\s*Content-Type:/im);
});

// The habitat sentence is checked against the published regions, so a region that gains or loses habitat fails here.
test('llms.txt names exactly the regions that publish habitat, with their limits', () => {
  const text = read('llms.txt');
  const start = text.indexOf('Seafloor habitat is published');
  const end = text.indexOf('An area without an outline is unmapped, not proven to lack habitat.');
  assert.ok(start >= 0 && end > start, 'the habitat passage and its unmapped-area limit are present');
  const passage = text.slice(start, end);
  let outlines = 0;
  for (const id of readdirSync(new URL('regions/', dist))) {
    if (!existsSync(new URL(`regions/${id}/region.json`, dist))) continue;
    const region = JSON.parse(read(`regions/${id}/region.json`));
    const count = (path, key) => path ? JSON.parse(read(path))[key].length : 0;
    const outlined = count(region.assets.survey_habitat, 'features') > 0;
    if (outlined) outlines += 1;
    assert.equal(passage.includes(region.name), outlined || count(region.assets.habitats, 'areas') > 0, `${region.name} habitat coverage`);
  }
  assert.equal(outlines, 10, 'the passage says "Ten previews"');
  assert.match(passage, /Ten previews show dated survey outlines as background, not as qualified fishing spots/);
  assert.match(passage, /Southern California, where the outlines are historical and only around some of the Channel Islands/);
});

// scripts/publish_forecasts.sh reuses unchanged models; scripts/live_cycle.sh keeps the last tiles on failure.
test('llms.txt separates the 30-minute check from when forecasts are issued and published', () => {
  const text = read('llms.txt');
  assert.match(text, /About every 30 minutes SkipperCast collects buoy and weather-station readings and checks whether NOAA or ECMWF has issued a newer forecast model run\./);
  assert.match(text, /how often it checks, not how often forecasts change/);
  assert.match(text, /new forecast tiles are published only when a newer run is available, and the last published run stays in place/);
  assert.doesNotMatch(text, /forecast[^.]*\b(refreshed|updated|published|new)\b[^.]*every (30 minutes|half.hour)/i);
});
