// AGE-3645 (duet #350): one pass over every public page a search engine can reach. The real Worker serves both sitemaps,
// the port, species and boat pages from fixtures, and the static pages as the build writes them (hashPages). Each page is
// held to CHECKS below, and every link, anchor and image on it is followed. tests/test_site_discovery.mjs keeps the exact
// wording and URL list of the static pages; this file finds what breaks between pages. Offline: the network is refused.
// Known limit: links that a page's own script adds later are not seen, nor is a fragment on the map (its script reads it).
// PAGE_GUARD_CSV=<file> also writes the result of every check for every page.
import {ANSWER_PATHS} from '../server/species-answers.ts';
import {PLACE_PATHS} from '../server/places.ts';
import placeCatalog from '../server/place-data.ts';
import {REPORTS, WEEKLY_FEED, WEEKLY_PATHS} from '../server/weekly-report.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {advisorDatabase, sqliteUnavailable, sayYes} from './_advisor_d1.mjs';
import {advisorAssetPaths, hashPages} from '../scripts/client-build.mjs';
import {PORT_ENTRY} from '../scripts/precache.mjs';
import {PAGE_STYLESHEET} from '../vite.config.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url)), DIST = join(ROOT, 'dist'), ORIGIN = 'https://skippercast.com';
const json = path => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));
const PAGES = readdirSync(DIST).filter(name => name.endsWith('.html'));
// Pages that must stay out of search and out of both sitemaps. coast-readable.html is the empty shell of /report.
const PRIVATE = ['admin.html', 'app.html', 'chat.html', 'coast-readable.html', 'my-data.html', 'upload.html'];
// Pages that show conditions or a forecast must name a source, and they and the landing must say they are not a chart
// (docs/legal/disclaimers.md, C1). /skill is a record of past forecasts and /status of update times: neither shows conditions.
const CONDITIONS = path => path === '/report' || path.startsWith('/report/weekly') || path.startsWith('/ports/') || path.startsWith('/places/');
const CHART_NOTE = path => path === '/' || CONDITIONS(path);
const NOT_A_CHART = /not a navigation chart|not for navigation/i;
const SOURCE = /\b(?:NOAA|NWS|NDBC|CDIP|ECMWF)\b/;
// schema.org types the pages use, with the fields each needs to say anything.
const FIELDS = {WebPage: ['name', 'url', 'inLanguage'], WebSite: ['name', 'url'], Organization: ['name', 'url', 'logo'], BreadcrumbList: ['itemListElement'],
  Place: ['name', 'url', 'geo'], FAQPage: ['mainEntity'],
  Article: ['headline', 'url', 'datePublished', 'author', 'image'], WebApplication: ['name', 'url', 'applicationCategory', 'operatingSystem']};

// The Worker, its build-time values and its feeds, set before it is imported.
const built = mkdtempSync(join(tmpdir(), 'page-guard-'));
test.after(() => rmSync(built, {recursive: true, force: true}));
// Stylesheets as the build leaves them: a page's local sheets become one file under /assets, and its links one link. A page
// whose source sheet does not exist gets no file, so its link answers 404 below, as an address the build does not know does.
mkdirSync(join(built, 'assets'));
function buildSheet(name, sources) {
  const file = `assets/${name}.0123456789.css`;
  if (sources.every(source => existsSync(source))) writeFileSync(join(built, file), sources.map(source => readFileSync(source, 'utf8')).join('\n'));
  return file;
}
/** Scripts the same way: the built file when its source exists, otherwise an address that answers 404. */
function buildScript(name, source) {
  const file = `assets/${name}.0123456789.js`;
  if (existsSync(source)) writeFileSync(join(built, file), readFileSync(source));
  return file;
}
const PAGE_SCRIPT = /(<script type="module" src=")([^"]+)(")/g;
for (const name of PAGES) {
  let scripts = 0;
  const text = readFileSync(join(DIST, name), 'utf8').replace(PAGE_SCRIPT, (_, before, src, after) => `${before}./${buildScript(`${name.slice(0, -'.html'.length)}${scripts++ || ''}`, join(DIST, src))}${after}`);
  const sources = [...text.matchAll(PAGE_STYLESHEET)].map(match => join(DIST, match[1]));
  const file = sources.length && buildSheet(name.slice(0, -'.html'.length), sources);
  writeFileSync(join(built, name), file ? text.replace(PAGE_STYLESHEET, '').replace('</head>', `<link rel="stylesheet" crossorigin href="./${file}">\n</head>`) : text);
}
const portScript = join(DIST, PORT_ENTRY), portSheets = [...readFileSync(portScript, 'utf8').matchAll(/^import '(\.[^']+\.css)';/gm)].map(match => join(portScript, '..', match[1]));
assert.ok(portSheets.length, 'the port planner imports its stylesheet');
// The Worker's own pages link the chat page's built sheet and the port planner's.
globalThis.ADVISOR_ASSETS = advisorAssetPaths({'chat.html': {isEntry: true, file: 'assets/chat.0123456789.js', css: ['assets/chat.0123456789.css']},
  [PORT_ENTRY]: {isEntry: true, file: buildScript('port', portScript), css: [buildSheet('port', portSheets)]}});
writeFileSync(join(built, 'sitemap.xml'), readFileSync(join(DIST, 'sitemap.xml')));
const {buildId, shells} = await hashPages(built, [...PAGES, 'sitemap.xml'], DIST);
globalThis.BUILD_ID = buildId; globalThis.SHELLS = shells;
globalThis.DEPLOYMENT = json('deployments/production.json');
globalThis.REGIONS = Object.fromEntries(readdirSync(join(ROOT, 'regions')).filter(id => existsSync(join(ROOT, 'regions', id, 'region.json')))
  .map(id => [id, json(`regions/${id}/region.json`)]).filter(([, region]) => region.status !== 'draft'));
const {default: worker} = await import('../server/index.ts');
const {pagesDeps} = await import('../server/routes/advisor.ts');

const NOW = Date.parse('2026-09-28T19:00:00Z'), HOUR = 3600;
const daily = json('tests/fixtures/feeds/daily-latest.json'), intel = json('tests/fixtures/feeds/intelligence.json');
for (const model of Object.values(intel.forecast.models)) {
  if (!model?.data || model.error) continue;
  model.meta = {...model.meta, last_run_initialisation_time: NOW / 1000};
  // The trimmed fixture has hours for some points only; every port needs a forecast here, or its page is rightly noindex.
  const full = model.data.find(point => point.hourly.time.length);
  model.data = model.data.map(point => ({...point, hourly: {...full.hourly, time: full.hourly.time.map((_, i) => NOW / 1000 + (i - 5) * HOUR)}}));
}
pagesDeps.clock = () => NOW;
const forecastFeeds = new Map(Object.values(globalThis.REGIONS).filter(r => r.forecast_points?.length).map(r => {
  const fixture = structuredClone(intel);
  fixture.region_id = r.id;
  fixture.forecast.requested_points = r.forecast_points.map(p => [p.id, p.latitude, p.longitude]);
  for (const model of Object.values(fixture.forecast.models)) if (model?.data && !model.error) {
    model.data = r.forecast_points.map(() => model.data[0]);
  }
  return [r.intelligence_feed, fixture];
}));
const readFeed = async url => forecastFeeds.get(url) ?? daily;
pagesDeps.feeds = readFeed;
const launch = ['bodega-bay', 'pillar-point', 'santa-cruz', 'monterey', 'morro-bay', 'port-san-luis'];
/** The county report /report reads; it follows the real clock, because its route has no other. */
function coastReport() {
  const at = new Date(Math.ceil(Date.now() / 3600000) * 3600000).toISOString(), made = new Date().toISOString();
  return {schemaVersion: 1, countyId: 'slo', generatedAt: made, forecasts: [{id: 'central', sourceId: 'nws', hours: [{at, windKnots: 8, gustKnots: 12, waveFt: 3, wavePeriodS: 12}]}],
    observations: [], sources: [{id: 'nws', label: 'NWS', kind: 'forecast', outcome: 'ok', issuedAt: made, retrievedAt: made, url: 'https://www.weather.gov/'}], tides: [], tideEvents: [], alerts: [], catches: []};
}
globalThis.fetch = async url => { throw Error(`this test is offline: ${url}`); };

const ASSETS = {async fetch(request) {
  const path = decodeURIComponent(new URL(request.url).pathname).slice(1);
  for (const file of [join(built, path), join(built, `${path}.html`), join(DIST, path)])
    if (path && existsSync(file) && statSync(file).isFile()) return new Response(readFileSync(file), {headers: {'Content-Type': file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : /\.(jpg|png|svg)$/.test(file) ? 'image/*' : 'text/plain'}});
  return new Response('Not found', {status: 404});
}};

// The switches that decide which pages exist. 'default' is a site with none of them set.
const SETUPS = {default: {}, texting: {TEXT_ADVISOR_ENABLED: 'true'}, 'public pages': {PUBLIC_PAGES_ENABLED: 'true'},
  'public pages and fleet': {PUBLIC_PAGES_ENABLED: 'true', FLEET_ENABLED: 'true'},
  'public pages and texting': {PUBLIC_PAGES_ENABLED: 'true', TEXT_ADVISOR_ENABLED: 'true', FLEET_ENABLED: 'true'}};

/** The site in one of SETUPS: get(path) follows redirects like a browser and remembers the answer. */
function site(setup) {
  const {sql, db} = advisorDatabase(), seen = new Map(), at = '2026-09-01T00:00:00Z';
  for (const [id, status] of [['verified', 'verified'], ['pending', 'pending']])
    sql.prepare("INSERT INTO advisor_boats(id,slug,name,port,region,status,verified_at,created_at,updated_at) VALUES(?,?,?,'morro-bay','morro-bay',?,?,?,?)").run(id, `example-${id}`, `Example ${id}`, status, at, at, at);
  for (const id of ['verified', 'pending']) sayYes(sql, id);
  const env = {ASSETS, DB: db, ADVISOR_NUMBER: '+15555550100', ...SETUPS[setup]};
  async function load(start, method = 'GET') {
    let path = start;
    for (let hops = 0; hops < 5; hops++) {
      const response = await worker.fetch(new Request(ORIGIN + path, {method, headers: {Accept: 'text/html'}}), env), location = response.headers.get('location');
      if (!location) return {status: response.status, moved: hops > 0, path, type: response.headers.get('content-type') ?? '', robots: response.headers.get('x-robots-tag') ?? '', text: await response.text()};
      const next = new URL(location, ORIGIN + path);
      path = next.pathname + next.search;
    }
    return {status: 508, moved: true, path, type: '', robots: '', text: ''};
  }
  return {sql, head: path => load(path, 'HEAD'), get(path) { if (!seen.has(path)) seen.set(path, load(path)); return seen.get(path); }};
}

const decode = text => text.replaceAll('&#39;', "'").replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
const all = (text, pattern) => [...text.matchAll(pattern)].map(match => decode(match[1]));
const headOf = page => page.text.split('</head>')[0];
const canonicalOf = page => all(headOf(page), /<link rel="canonical" href="([^"]*)"/g);
const hidden = page => /noindex/i.test(page.robots) || all(headOf(page), /<meta name="robots" content="([^"]*)"/g).some(value => /noindex/i.test(value));
const list = async (web, path) => all((await web.get(path)).text, /<loc>([^<]+)<\/loc>/g);

/** What is wrong with a structured-data item; urls it names are collected so they can be followed. */
function itemFaults(item, urls) {
  const type = item['@type'], fields = FIELDS[type];
  if (!fields) return [`unknown type ${type}`];
  const faults = fields.filter(field => !(item[field]?.length ?? Object.keys(item[field] ?? {}).length)).map(field => `${type} without ${field}`);
  if (item['@context'] !== 'https://schema.org') faults.push(`${type} without @context`);
  for (const field of ['url', 'logo']) if (item[field]) urls.push(item[field]);
  const crumbs = type === 'BreadcrumbList' ? item : item.breadcrumb;
  crumbs?.itemListElement?.forEach((crumb, i) => {
    if (crumb['@type'] !== 'ListItem' || crumb.position !== i + 1 || !crumb.name || !crumb.item) faults.push(`breadcrumb ${i + 1} is incomplete`);
    else urls.push(crumb.item);
  });
  return faults;
}

/** Why a URL on this site does not work ('' when it does): the page must answer 200 and hold the anchor. */
async function brokenLink(web, href, from) {
  let url;
  try { url = new URL(href, ORIGIN + from); } catch { return `${href} is not a URL`; }
  if (url.origin !== ORIGIN) return '';
  const target = await web.get(url.pathname + url.search);
  if (target.status !== 200) return `${href} answers ${target.status}`;
  const id = decodeURIComponent(url.hash.slice(1));
  if (!id || !target.type.startsWith('text/html') || target.path.startsWith('/map')) return '';
  return all(target.text, /\s(?:id|name)="([^"]*)"/g).includes(id) ? '' : `${href} has no such anchor`;
}
const faultsOf = async (web, from, hrefs) => (await Promise.all([...new Set(hrefs)].map(href => brokenLink(web, href, from)))).filter(Boolean);

/** Each check returns its faults for one page: an empty list passes. */
const CHECKS = {
  answers: ({page}) => page.status === 200 && !page.moved ? [] : [`${page.status}${page.moved ? `, moved to ${page.path}` : ''}`],
  'launch anatomy': ({page, path}) => {
    if (!launch.some(id => path === `/ports/${id}`)) return [];
    const answer = page.text.match(/<section[^>]*aria-labelledby="today-title"[\s\S]*?<p>([\s\S]*?)<\/p>/)?.[1];
    const links = new Set(all(page.text, /href="(\/[^"#?]+)[^"]*"/g));
    const body = page.text.split('</head>')[1].replace(/<script\b[\s\S]*?<\/script>|<[^>]*>/g, ' ');
    const region = globalThis.REGIONS[page.text.match(/data-region="([^"]+)"/)?.[1]];
    const source = page.text.match(/<p[^>]*data-port-answer-source[^>]*>[\s\S]*?<\/p>/)?.[0] ?? '';
    return [
      ...(all(headOf(page), /<title>([^<]*)<\/title>/g)[0]?.length <= 60 ? [] : ['title over 60 characters']),
      ...(all(headOf(page), /<meta name="description" content="([^"]*)"/g)[0]?.length <= 155 ? [] : ['description over 155 characters']),
      ...(all(page.text, /<h1[^>]*>([^<]+)<\/h1>/g).length === 1 ? [] : ['needs one H1']),
      ...(answer && answer.replace(/<[^>]*>/g, '').trim().split(/\s+/).length <= 60 ? [] : ['needs a short answer']),
      ...(/href="https:\/\/[^"]+/.test(source) && /\d{4}-\d{2}-\d{2}/.test(source) ? [] : ['no dated source by the answer']),
      ...(region?.status !== 'preview' || /Preview region: the map and local coverage are preliminary/.test(body) ? [] : ['preview coverage is not qualified']),
      ...(links.size >= 4 ? [] : ['fewer than four internal links']),
      ...(/\b(?:free|safe to cross|guaranteed)\b/i.test(body) ? ['forbidden claim'] : []),
    ];
  },
  title: ({page, titles}) => { const found = all(headOf(page), /<title>([^<]*)<\/title>/g); return found.length === 1 && found[0].trim() && titles.get(found[0]) === 1 ? [] : [`title ${JSON.stringify(found)}`]; },
  description: ({page, descriptions}) => { const found = all(headOf(page), /<meta name="description" content="([^"]*)"/g); return found.length === 1 && found[0].trim() && descriptions.get(found[0]) === 1 ? [] : [`description ${JSON.stringify(found)}`]; },
  canonical: ({page, path}) => { const found = canonicalOf(page); return found.length === 1 && found[0] === ORIGIN + path ? [] : [`canonical ${JSON.stringify(found)}`]; },
  indexable: ({page}) => hidden(page) ? ['listed in a sitemap but noindex'] : [],
  'share image': async ({web, page}) => {
    const found = all(headOf(page), /<meta property="og:image" content="([^"]*)"/g);
    if (found.length !== 1 || !found[0].startsWith(`${ORIGIN}/`)) return [`share image ${JSON.stringify(found)}`];
    const image = await web.get(found[0].slice(ORIGIN.length));
    return image.status === 200 && image.type.startsWith('image/') ? [] : [`${found[0]} is not an image in the build`];
  },
  'structured data': async ({web, page, path}) => {
    const blocks = [...page.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(match => match[1]), urls = [];
    if (!blocks.length) return ['no structured data'];
    try { const faults = blocks.flatMap(block => [JSON.parse(block)].flat()).flatMap(item => itemFaults(item, urls)); return [...faults, ...await faultsOf(web, path, urls)]; }
    catch (error) { return [`structured data does not parse: ${error.message}`]; }
  },
  // Every page needs a stylesheet that loads from its own address. The build writes ./assets/..., which breaks below the top level.
  styles: async ({web, page, path}) => {
    const hrefs = [...new Set([...page.text.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<link\b[^>]*>/g)].map(match => match[0]).filter(tag => /\srel="stylesheet"/.test(tag)).map(tag => all(tag, /\shref="([^"]*)"/g)[0] ?? ''))];
    if (!hrefs.length) return ['no stylesheet'];
    return (await Promise.all(hrefs.map(async href => {
      const broken = href ? await brokenLink(web, href, path) : 'a stylesheet link without an address';
      if (broken) return broken;
      const url = new URL(href, ORIGIN + path);
      if (url.origin !== ORIGIN) return `${href} is on another site`;
      const sheet = await web.get(url.pathname + url.search);
      return sheet.type.startsWith('text/css') && sheet.text.trim() ? '' : `${href} is not a stylesheet`;
    }))).filter(Boolean);
  },
  // Every script a page asks for by address must load: a port page without its script has no planner.
  scripts: async ({web, page, path}) => {
    const hrefs = [...new Set([...page.text.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script\b[^>]*>/g)].flatMap(match => all(match[0], /\ssrc="([^"]*)"/g)))];
    return (await Promise.all(hrefs.map(async href => {
      const broken = href ? await brokenLink(web, href, path) : 'a script without an address';
      if (broken) return broken;
      const url = new URL(href, ORIGIN + path);
      if (url.origin !== ORIGIN) return `${href} is on another site`;
      const script = await web.get(url.pathname + url.search);
      return script.type.startsWith('text/javascript') && script.text.trim() ? '' : `${href} is not a script`;
    }))).filter(Boolean);
  },
  links: ({web, page, path}) => {
    // Stylesheets and scripts have their own checks. A preload names a Vite input, which the build replaces.
    const body = page.text.replace(/<!--[\s\S]*?-->/g, '').replace(/<script\b[\s\S]*?<\/script>/g, '').replace(/<link rel="(?:stylesheet|preload|modulepreload)"[^>]*>/g, '');
    return faultsOf(web, path, all(body, /\s(?:href|src)="([^"]*)"/g));
  },
  'conditions notes': ({page, path}) => {
    const text = page.text.replace(/<script\b[\s\S]*?<\/script>/g, '').replace(/<[^>]*>/g, ' ');
    return [...!CHART_NOTE(path) || NOT_A_CHART.test(text) ? [] : ['no "not a navigation chart" note'], ...!CONDITIONS(path) || SOURCE.test(text) ? [] : ['no forecast or observation source named']];
  },
};
const tally = (pages, pattern) => { const counts = new Map(); for (const {page} of pages) for (const value of all(headOf(page), pattern)) counts.set(value, (counts.get(value) ?? 0) + 1); return counts; };

for (const setup of Object.keys(SETUPS)) test(`every public page holds together: ${setup}`, {skip: sqliteUnavailable || false}, async () => {
  const web = site(setup), network = globalThis.fetch, {PUBLIC_PAGES_ENABLED: served, TEXT_ADVISOR_ENABLED: advisor, FLEET_ENABLED: fleet} = SETUPS[setup];
  globalThis.fetch = async url => /coast|report/.test(String(url?.url ?? url)) ? Response.json(coastReport()) : network(url);
  try {
    const maps = all((await web.get('/robots.txt')).text, /^Sitemap: (.+)$/gm);
    assert.deepEqual(maps, [`${ORIGIN}/sitemap.xml`, ...served || advisor ? [`${ORIGIN}/sitemap-advisor.xml`] : []]);
    const lists = await Promise.all(maps.map(url => list(web, url.slice(ORIGIN.length))));
    for (const urls of lists) assert.ok(urls.every(url => url.startsWith(`${ORIGIN}/`)) && new Set(urls).size === urls.length, 'on this site, each listed once in its sitemap');
    for (const path of ANSWER_PATHS) assert.equal(lists[0].includes(ORIGIN + path), !advisor, `${setup}: ${path} in the main sitemap`);
    const listed = [...new Set(lists.flat())];
    const paths = listed.map(url => url.slice(ORIGIN.length));
    assert.deepEqual(paths.filter(path => path.startsWith('/ports/')), served ? launch.map(id => `/ports/${id}`) : []);
    const boats = !fleet ? [] : advisor ? ['/boats/example-verified', '/boats/yes-pending'] : ['/boats/yes-pending', '/boats/yes-verified'];
    assert.deepEqual(paths.filter(path => path.startsWith('/boats/')), boats, 'only the fleet lists boats; a verified advisor address replaces its registry address');
    assert.deepEqual(paths.filter(path => /^\/places(?:\/|$)/.test(path)), served ? PLACE_PATHS : []);
    if (served) {
      const xml = (await web.get('/sitemap-advisor.xml')).text;
      const placeEntries = [...xml.matchAll(/<url>\s*<loc>[^<]+\/places(?:\/[^<]+)?<\/loc>[\s\S]*?<\/url>/g)];
      assert.equal(placeEntries.length, PLACE_PATHS.length);
      assert.ok(placeEntries.every(([entry]) => !entry.includes('hreflang')));
      assert.match((await web.get('/')).text, /href="\/places"/);
      assert.match((await web.get('/llms.txt')).text, /\]\(https:\/\/skippercast\.com\/places\)/);
    }

    if (!advisor) assert.deepEqual(paths.filter(path => /^\/species(?:\/|$)/.test(path)).sort(), [...ANSWER_PATHS].sort(), 'only the eight answer pages, not the advisor guides');

    const pages = await Promise.all(paths.map(async path => ({path, page: await web.get(path)})));
    const titles = tally(pages, /<title>([^<]*)<\/title>/g), descriptions = tally(pages, /<meta name="description" content="([^"]*)"/g), rows = [], faults = [];
    for (const {path, page} of pages) for (const [name, check] of Object.entries(CHECKS)) {
      const found = await check({web, page, path, titles, descriptions});
      rows.push([path, setup, name, found.length ? 'FAIL' : name === 'conditions notes' && !CHART_NOTE(path) ? 'n/a' : 'ok', found.join('; ')]);
      if (found.length) faults.push(`${path} · ${name}: ${found.join('; ')}`);
    }
    if (process.env.PAGE_GUARD_CSV) writeFileSync(process.env.PAGE_GUARD_CSV, (setup === 'default' ? 'route,setup,check,result,detail\n' : '') + rows.map(row => row.map(cell => /[",\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell).join(',') + '\n').join(''), {flag: setup === 'default' ? 'w' : 'a'});
    assert.deepEqual(faults, []);

    // The other way round: a page file is either private or listed under its canonical, and an unverified boat is neither.
    for (const name of PAGES) {
      const page = await web.get(`/${name}`), secret = PRIVATE.includes(name);
      if (page.status === 404) { assert.ok(secret, `${name} answers 404`); continue; }
      assert.equal(hidden(page), secret, `${name} ${secret ? 'must stay out of' : 'belongs in'} search`);
      assert.equal(listed.includes(canonicalOf(page)[0]), !secret, `${name} ${secret ? 'is' : 'is not'} in the sitemap`);
    }
    const pending = await web.get('/boats/example-pending');
    assert.ok(!paths.includes('/boats/example-pending') && pending.status === 404);
    // llms.txt sends answer engines to the same pages.
    assert.deepEqual(await faultsOf(web, '/', all((await web.get('/llms.txt')).text, /\]\(([^)\s]+)\)/g)), []);
  } finally { globalThis.fetch = network; web.sql.close(); }
});

test('unconfirmed places, weekly reports and unlaunched advisor species stay out', {skip: sqliteUnavailable || false}, async () => {
  const guides = ['channel-islands-harbor-ramp', 'doran-regional-park', 'goleta-pier', 'hearts-desire-beach', 'morro-bay-north-t-pier', 'oceanside-pier',
    'oyster-point-ramp', 'pillar-point-launch-ramp', 'russian-gulch-state-park', 'samoa-boat-ramp', 'san-simeon-pier', 'ventura-harbor-ramp', 'westside-regional-park'];
  const published = new Set(guides.map(id => `/places/${id}`));
  const excluded = placeCatalog.pages.map(({id}) => `/places/${id}`).filter(path => !published.has(path));
  assert.deepEqual([...PLACE_PATHS].sort(), ['/places', ...published].sort());
  const network = globalThis.fetch;
  globalThis.fetch = async url => /coast|report/.test(String(url?.url ?? url)) ? Response.json(coastReport()) : network(url);
  try {
    for (const setup of Object.keys(SETUPS)) {
      const web = site(setup);
      try {
        const charts = REPORTS.flatMap(r => ['waves', 'water'].map(kind => `/report/weekly/${r.week}/${kind}.svg`));
        const served = SETUPS[setup].PUBLIC_PAGES_ENABLED;
        for (const path of [...excluded, ...served ? [] : PLACE_PATHS, ...WEEKLY_PATHS, WEEKLY_FEED, ...charts])
          assert.equal((await web.get(path)).status, 404, `${setup}: ${path}`);
        for (const path of excluded) assert.equal((await web.head(path)).status, 404, `${setup}: HEAD ${path}`);
        if (served) {
          const index = await web.get('/places');
          assert.equal(index.status, 200);
          assert.deepEqual(all(index.text, /href="(\/places\/[^"?#]+)"/g).sort(), [...published].sort());
          assert.doesNotMatch(index.text, /Ventura Pier ·|Beach House Fish|CDFW lists it as closed/);
          for (const path of published) {
            const page = await web.get(path);
            assert.equal(page.status, 200, path);
            for (const target of all(page.text, /href="(\/places\/[^"?#]+)"/g)) assert.ok(published.has(target), `${path} links to ${target}`);
          }
        }
        for (const path of ['/', '/report', '/llms.txt', '/sitemap.xml', '/sitemap-advisor.xml', '/robots.txt', '/ports', '/ports/morro-bay', '/species/lingcod']) {
          const text = (await web.get(path)).text;
          assert.doesNotMatch(text, /\/report\/weekly/, `${setup}: ${path}`);
          if (!served) assert.doesNotMatch(text, /\/places(?:["/)<]|$)/, `${setup}: ${path}`);
          for (const excludedPath of excluded) assert.ok(!text.includes(excludedPath), `${setup}: ${path} lists ${excludedPath}`);
          if (!SETUPS[setup].TEXT_ADVISOR_ENABLED) for (const link of text.match(/\/species(?![a-z-])(?:\/[a-z-]+)?/g) ?? []) assert.ok(ANSWER_PATHS.includes(link), `${setup}: ${path} names ${link}`);
        }
        assert.equal((await web.get('/report')).status, 200);
        assert.equal((await web.get('/species/lingcod')).status, 200, 'the answer page, or the guide of the public advisor');
        assert.equal((await web.get('/species/vermilion')).status, SETUPS[setup].TEXT_ADVISOR_ENABLED ? 200 : 404);
      } finally { web.sql.close(); }
    }
  } finally { globalThis.fetch = network; }
});

test('unlisted preview ports stay noindex and a forecast outage removes the same port from the sitemap', {skip: sqliteUnavailable || false}, async () => {
  const both = site('public pages and texting'), pub = site('public pages'), off = site('texting');
  try {
    const port = '/ports/noyo-harbor';
    assert.equal((await pub.get(port)).status, 404);
    assert.doesNotMatch((await pub.get('/ports')).text, /\/ports\/noyo-harbor/);
    assert.equal((await both.get(port)).status, 200, 'legacy advisor access still works');
    assert.ok(hidden(await both.get(port)), 'fresh forecast cannot promote an unlisted preview port');
    assert.ok(!(await list(both, '/sitemap-advisor.xml')).includes(ORIGIN + port));
    assert.ok(hidden(await off.get('/ports/morro-bay')), 'the advisor does not override the indexing switch');

    const withoutForecast = site('public pages');
    pagesDeps.feeds = async url => url === globalThis.REGIONS['monterey-point-sur'].intelligence_feed ? null : readFeed(url);
    try {
      assert.equal((await withoutForecast.get('/ports/monterey')).status, 200);
      assert.ok(hidden(await withoutForecast.get('/ports/monterey')));
      const urls = await list(withoutForecast, '/sitemap-advisor.xml');
      assert.ok(!urls.includes(ORIGIN + '/ports/monterey') && urls.includes(ORIGIN + '/ports/santa-cruz'));
    } finally { withoutForecast.sql.close(); }
  } finally { pagesDeps.feeds = readFeed; both.sql.close(); pub.sql.close(); off.sql.close(); }
});

test('the Santa Cruz page names its forecast point as outer coast, which it is, in both languages', {skip: sqliteUnavailable || false}, async () => {
  const web = site('public pages');
  try {
    for (const language of ['en', 'es']) {
      const {status, text} = await web.get(`/ports/santa-cruz?lang=${language}`);
      assert.equal(status, 200);
      assert.match(text, / · Santa Cruz outer coast\./, language);
      assert.doesNotMatch(text, /outer bay/, language);
    }
  } finally { web.sql.close(); }
});

// A map-region release makes the region active. Its ports have not passed the page and fact checks, so nothing here may open them.
test('a map region that turns active does not publish a port that is not on the launch list', {skip: sqliteUnavailable || false}, async () => {
  const region = globalThis.REGIONS['fort-bragg-point-arena'], before = region.status, port = '/ports/noyo-harbor';
  assert.equal(before, 'preview');
  region.status = 'active';
  const pub = site('public pages'), both = site('public pages and texting');
  try {
    assert.equal((await pub.get(port)).status, 404);
    for (const path of ['/ports', '/ports/bodega-bay', '/widget/noyo-harbor']) assert.doesNotMatch((await pub.get(path)).text, /\/ports\/noyo-harbor/, path);
    for (const web of [pub, both]) assert.deepEqual((await list(web, '/sitemap-advisor.xml')).filter(url => url.includes('/ports/')), launch.map(id => `${ORIGIN}/ports/${id}`));
    assert.equal((await pub.get('/widget/noyo-harbor')).status, 200, 'the widget still answers, without the link');
    assert.match((await pub.get('/widget/monterey')).text, /\/ports\/monterey/, 'control: a launch port is linked');
    assert.ok(hidden(await both.get(port)), 'the advisor still serves it, but not to search engines');
  } finally { region.status = before; pub.sql.close(); both.sql.close(); }
});

test('the stylesheet check finds a page that would ship unstyled', {skip: sqliteUnavailable || false}, async () => {
  const web = site('public pages and texting'), assets = globalThis.ADVISOR_ASSETS, missing = '/assets/missing.0123456789.css';
  const check = (page, path) => CHECKS.styles({web, page, path});
  try {
    const styled = {text: '<link rel="stylesheet" href="/assets/chat.0123456789.css">'};
    assert.deepEqual(await check(styled, '/ports/morro-bay'), []);
    assert.deepEqual(await check({text: `${styled.text}<link rel="stylesheet" href="${missing}">`}, '/about'), [`${missing} answers 404`]);
    assert.deepEqual(await check({text: `<link href="${missing}" rel="stylesheet">`}, '/about'), [`${missing} answers 404`], 'attributes in the other order');
    assert.deepEqual(await check({text: '<link rel="stylesheet" href="./assets/chat.0123456789.css">'}, '/about'), []);
    assert.deepEqual(await check({text: '<link rel="stylesheet" href="./assets/chat.0123456789.css">'}, '/ports/morro-bay'), ['./assets/chat.0123456789.css answers 404'], 'relative below the top level');
    assert.deepEqual(await check({text: '<link rel="stylesheet" href="/about">'}, '/about'), ['/about is not a stylesheet']);
    assert.deepEqual(await check({text: '<title>x</title>'}, '/about'), ['no stylesheet']);
    // Pages the Worker renders: the same page, once as built and once with a sheet the build did not make.
    for (const path of ['/ports/morro-bay', '/species/lingcod', '/boats/example-verified']) {
      globalThis.ADVISOR_ASSETS = assets;
      assert.deepEqual(await check(await site('public pages and texting').get(path), path), [], path);
      globalThis.ADVISOR_ASSETS = {...assets, 'advisor/pages.css': missing};
      assert.deepEqual(await check(await site('public pages and texting').get(path), path), [`${missing} answers 404`], path);
    }
    globalThis.ADVISOR_ASSETS = {};
    assert.deepEqual(await check(await site('public pages and texting').get('/ports/morro-bay'), '/ports/morro-bay'), ['no stylesheet']);
  } finally { globalThis.ADVISOR_ASSETS = assets; web.sql.close(); }
});

test('the script check finds a page that would ship without its script', {skip: sqliteUnavailable || false}, async () => {
  const web = site('public pages and texting'), assets = globalThis.ADVISOR_ASSETS, missing = '/assets/missing.0123456789.js';
  const check = (page, path) => CHECKS.scripts({web, page, path});
  try {
    assert.deepEqual(await check({text: '<script type="application/ld+json">{}</script>'}, '/about'), [], 'inline data is not a script to load');
    assert.deepEqual(await check({text: `<script type="module" src="${missing}"></script>`}, '/about'), [`${missing} answers 404`]);
    assert.deepEqual(await check({text: `<script src="${missing}" type="module"></script>`}, '/about'), [`${missing} answers 404`], 'attributes in the other order');
    assert.deepEqual(await check({text: '<script type="module" src="/about"></script>'}, '/about'), ['/about is not a script']);
    // The Worker's pages, with each of their scripts taken out of the build in turn.
    for (const [path, name] of [['/ports/morro-bay', 'advisor/port.js'], ['/ports/morro-bay', 'advisor/chat.js'], ['/species/lingcod', 'advisor/chat.js']]) {   // a boat's page has no script (K-26)
      assert.ok(assets[name], `${name} is in the build`);
      globalThis.ADVISOR_ASSETS = assets;
      assert.deepEqual(await check(await site('public pages and texting').get(path), path), [], path);
      globalThis.ADVISOR_ASSETS = {...assets, [name]: missing};
      assert.deepEqual(await check(await site('public pages and texting').get(path), path), [`${missing} answers 404`], `${path} ${name}`);
    }
  } finally { globalThis.ADVISOR_ASSETS = assets; web.sql.close(); }
});

// Opt-in release check: run after `pnpm build` with Chromium installed.
const mobilePaths = process.env.PAGE_GUARD_MOBILE === 'places' ? PLACE_PATHS
  : process.env.PAGE_GUARD_MOBILE === 'species' ? ANSWER_PATHS
    : process.env.PAGE_GUARD_MOBILE === '1' ? launch.map(id => `/ports/${id}`) : [];
if (mobilePaths.length) test('launch pages meet the mobile LCP budget', async () => {
  const {chromium} = await import('@playwright/test'), {createServer} = await import('node:http');
  const client = join(DIST, 'client'), assets = globalThis.ADVISOR_ASSETS;
  globalThis.ADVISOR_ASSETS = advisorAssetPaths(json('dist/client/.vite/manifest.json'));
  const web = site('public pages');
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, ORIGIN).pathname;
      if (mobilePaths.includes(path)) {
        const page = await web.get(path);
        res.writeHead(page.status, {'Content-Type': page.type});
        res.end(page.text);
      } else if (/^\/(?:assets\/[\w.-]+|app-icon\.svg)$/.test(path)) {
        const mime = path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'image/svg+xml';
        res.writeHead(200, {'Content-Type': mime});
        res.end(readFileSync(join(client, path.slice(1))));
      } else { res.writeHead(404); res.end(); }
    } catch (error) { res.destroy(error); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch();
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const path of mobilePaths) {
      const context = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, deviceScaleFactor: 2, serviceWorkers: 'block'});
      try {
        await context.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
        const page = await context.newPage(), cdp = await context.newCDPSession(page);
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', {offline: false, latency: 150, downloadThroughput: 200000, uploadThroughput: 93750});
        await cdp.send('Emulation.setCPUThrottlingRate', {rate: 4});
        await page.addInitScript(() => {
          window.pageLcp = 0;
          new PerformanceObserver(list => { window.pageLcp = list.getEntries().at(-1).startTime; })
            .observe({type: 'largest-contentful-paint', buffered: true});
        });
        const response = await page.goto(`${base}${path}`);
        assert.equal(response.status(), 200, path);
        await page.waitForFunction(() => window.pageLcp > 0);
        await page.waitForTimeout(2000); // let the last candidate settle
        const lcp = await page.evaluate(() => Math.round(window.pageLcp));
        console.log(`PAGE-SPEC ${path}: ${lcp} ms mobile LCP`);
        assert.ok(lcp < 2500, `${path}: LCP ${lcp} ms`);
      } finally { await context.close(); }
    }
  } finally {
    await browser?.close();
    server.close(); web.sql.close(); globalThis.ADVISOR_ASSETS = assets;
  }
});
