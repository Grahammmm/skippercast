// BF-structured-data: the sitemap and robots.txt follow the public-pages switch (not only the
// advisor), list only pages that answer 200, and each indexable port and species page carries one
// WebPage JSON-LD node whose strings are the ones the page shows. Offline: node:sqlite D1, committed
// feed fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable, sayYes, WRITTEN_YES} from './_advisor_d1.mjs';
import ports from '../catalog/home-ports.json' with {type: 'json'};
import speciesPages from '../catalog/advisor/species-pages.json' with {type: 'json'};

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json'), 'fort-bragg-point-arena': read('../regions/fort-bragg-point-arena/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.BUILD_ID = '0123456789';
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.ADVISOR_ASSETS = {'advisor/chat.js': '/assets/chat.0123abcdef.js'};
const {default: worker} = await import('../server/index.ts');
const {pagesDeps, flagsVersion} = await import('../server/routes/advisor.ts');
const {layout, html, raw, brandTitle, leadDescription, TITLE_MAX, DESCRIPTION_MAX} = await import('../server/advisor/pages/render.ts');
const {sitemapXml, robotsTxt} = await import('../server/advisor/pages/sitemap.ts');
const {SPECIES_PAGE_KEYS} = await import('../server/advisor/pages/species.ts');
const {PLACE_PATHS, PLACES_INDEX_UPDATED, PLACES_UPDATED} = await import('../server/places.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const now = Date.parse('2026-09-28T19:00:00Z');
const daily = read('./fixtures/feeds/daily-latest.json'), intel = read('./fixtures/feeds/intelligence.json');
const delta = Date.parse('2026-09-28T14:00:00Z') / 1000 - intel.forecast.models.gfs_global.data[0].hourly.time[0];
const shift = o => {
  if (Array.isArray(o)) return o.forEach(shift);
  if (!o || typeof o !== 'object') return;
  for (const [k, v] of Object.entries(o)) if (k === 'time' && Array.isArray(v) && v.every(Number.isFinite)) o[k] = v.map(x => x + delta); else shift(v);
};
shift(intel.forecast);
for (const model of Object.values(intel.forecast.models)) if (model?.data && !model.error) model.meta = {...model.meta, last_run_initialisation_time: now / 1000};
pagesDeps.clock = () => now;
const fresh = async url => /intelligence\.json$/.test(url) ? intel : daily;
pagesDeps.feeds = fresh;
const ORIGIN = 'https://skippercast.com';
const ASSETS = {fetch: async () => new Response('site', {status: 299})};
const get = (path, env = {}) => worker.fetch(new Request(ORIGIN + path), {ASSETS, ...env});
const PUB = {PUBLIC_PAGES_ENABLED: 'true'}, ADV = {TEXT_ADVISOR_ENABLED: 'true'};
const T0 = '2026-09-27T12:00:00Z';
const locs = xml => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
const entities = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const visible = page => entities(page.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
const scripts = page => [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
const allTypes = (v, out = new Set()) => { if (Array.isArray(v)) v.forEach(x => allTypes(x, out)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === '@type') out.add(x); allTypes(x, out); } return out; };
const allKeys = (v, out = new Set()) => { if (Array.isArray(v)) v.forEach(x => allKeys(x, out)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); allKeys(x, out); } return out; };
const pageBits = page => ({title: entities(/<title>([\s\S]*?)<\/title>/.exec(page)[1]), description: entities(/<meta name="description" content="([^"]*)"/.exec(page)[1]),
  lang: /<html lang="([a-z]+)"/.exec(page)[1], canonical: entities(/<link rel="canonical" href="([^"]*)"/.exec(page)[1])});
function seed() {
  const {sql, db} = advisorDatabase();
  const boat = (id, slug, status) => sql.prepare(`INSERT INTO advisor_boats(id,slug,name,port,region,status,verified_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`).run(id, slug, slug, 'morro-bay', 'morro-bay', status, status === 'verified' ? T0 : null, T0, T0);
  boat('b1', 'sea-example', 'verified'); boat('b2', 'gray-example', 'pending');
  for (const id of ['b1', 'b2']) sayYes(sql, id);
  sql.prepare(`INSERT INTO advisor_reports(id,boat_id,region,port,report_date,trip_type,anglers,counts_json,source,status,verified,version,published_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('r1', 'b1', 'morro-bay', 'morro-bay', '2026-09-27', 'full-day', 5, '[]', 'count-text', 'published', 1, 1, T0, T0, T0);
  const operator = (id, consent) => sql.prepare(`INSERT INTO fleet_operators(id,region,slug,name,consent_status,consent_scope_json,consent_recorded_by,consent_recorded_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, 'morro-bay', id, id, consent, WRITTEN_YES, 'admin-example', T0, T0, T0);
  operator('op-yes', 'content-sharing'); operator('op-no', 'unknown');
  const vessel = (id, op) => sql.prepare(`INSERT INTO fleet_vessels(id,region,slug,name,name_norm,operator_id,page_yes_operator_id,port_id,status,profile_status,first_seen_at,last_seen_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'morro-bay','active','listed',?,?,?,?)`).run(id, 'morro-bay', id, id, id.toUpperCase(), op, op, T0, T0, T0, T0);
  vessel('fleet-yes', 'op-yes'); vessel('fleet-no', 'op-no');
  return {sql, db};
}
const withDb = fn => async () => { const {sql, db} = seed(); try { await fn(db); } finally { sql.close(); delete globalThis.caches; } };
const activePorts = ports.ports.filter(p => Object.hasOwn(globalThis.REGIONS, p.region) && globalThis.REGIONS[p.region].status === 'active').map(p => `/ports/${p.id}`);
// The captured fixture has full hours only at Morro Bay.
const freshPorts = ['/ports/morro-bay'];

dbTest('flag matrix: sitemap and robots.txt answer under advisor or public pages, else fall through; typos are off', withDb(async db => {
  const robots = robotsTxt(ORIGIN);
  for (const [name, env, on] of [['both off', {}, false], ['pages on', PUB, true], ['advisor on', ADV, true], ['both on', {...ADV, ...PUB}, true]]) {
    const sitemap = await get('/sitemap-advisor.xml', {...env, DB: db}), r = await get('/robots.txt', {...env, DB: db});
    assert.equal(sitemap.status, on ? 200 : 404, name); assert.equal(r.status, on ? 200 : 299, name);
    if (on) { assert.equal(await r.text(), robots, `${name}: byte for byte`); assert.match(sitemap.headers.get('content-type'), /^application\/xml/); } else assert.equal((await sitemap.json()).error, 'Not found');
  }
  for (const flag of ['yes', '1', '', 'tru', 'false']) for (const key of ['PUBLIC_PAGES_ENABLED', 'TEXT_ADVISOR_ENABLED']) {
    assert.equal((await get('/sitemap-advisor.xml', {[key]: flag, DB: db})).status, 404, `${key}=${flag}`);
    assert.equal((await get('/robots.txt', {[key]: flag, DB: db})).status, 299, `${key}=${flag}`);
  }
  assert.equal((await get('/sitemap-advisor.xml', {FLEET_ENABLED: 'true', DB: db})).status, 404, 'the fleet alone does not open the sitemap');
}));

dbTest('entries: fresh ports, gated places, species and vessels, with matching lastmod and language alternates', withDb(async db => {
  const text = async env => await (await get('/sitemap-advisor.xml', {...env, DB: db})).text();
  const placeLocs = paths => paths.filter(path => /^\/places(?:\/|$)/.test(path));
  const pagesOnly = await text(PUB), list = locs(pagesOnly).map(l => l.replace(ORIGIN, ''));
  assert.ok(activePorts.length >= 2 && activePorts.length < ports.ports.length, 'a draft-region port is excluded');
  assert.deepEqual(list.filter(l => l.startsWith('/ports/')), freshPorts);
  assert.ok(!list.some(l => l.includes('fort-bragg') || /ports\/(?:san-diego|crescent-city)/.test(l)), 'preview and draft regions absent');
  assert.equal(list.filter(l => l.startsWith('/species/')).length, 0);
  assert.equal(list.filter(l => l.startsWith('/boats/')).length, 0, 'advisor off: no advisor boats (they would 404)');
  assert.deepEqual(placeLocs(list), PLACE_PATHS);
  assert.deepEqual(placeLocs(locs(await text(ADV)).map(l => l.replace(ORIGIN, ''))), [], 'advisor alone does not list places');
  const withAdvisor = await text({...PUB, ...ADV}), adv = locs(withAdvisor).map(l => l.replace(ORIGIN, ''));
  assert.equal(adv.filter(l => l.startsWith('/species/')).length, SPECIES_PAGE_KEYS.length + 1);
  assert.deepEqual(adv.filter(l => l.startsWith('/boats/')), [], 'the advisor alone has no boat pages');
  assert.deepEqual((await text({...PUB, FLEET_ENABLED: 'true'})).match(/boats\/[a-z0-9-]+<\/loc>/g), ['boats/fleet-yes</loc>', 'boats/yes-b1</loc>', 'boats/yes-b2</loc>'], 'vessels with a yes only, and no advisor boat');
  const everything = await text({...PUB, ...ADV, FLEET_ENABLED: 'true'}), all = locs(everything);
  assert.deepEqual(all.filter(l => l.startsWith(ORIGIN + '/boats/')).map(l => l.slice(ORIGIN.length)), ['/boats/fleet-yes', '/boats/sea-example', '/boats/yes-b2'], 'only verified links replace registry addresses');
  assert.match(everything, /boats\/sea-example<\/loc>\n    <lastmod>2026-09-01<\/lastmod>/, 'registry update, not the date of a trip');
  assert.equal(new Set(all).size, all.length, 'every loc is unique');
  assert.ok(all.every(l => l.startsWith('https://')) && all.length < 50000);
  const places = placeLocs(all.map(l => l.replace(ORIGIN, '')));
  assert.deepEqual(places, PLACE_PATHS);
  assert.equal(all.length, freshPorts.length + SPECIES_PAGE_KEYS.length + 6 + PLACE_PATHS.length);
  const both = all.length - places.length;
  assert.equal((everything.match(/hreflang="en"/g) || []).length, both); assert.equal((everything.match(/hreflang="es" href="[^"]+\?lang=es"/g) || []).length, both);
  for (const block of everything.split('<url>').slice(1)) {
    if (placeLocs(locs(block).map(l => l.replace(ORIGIN, ''))).length) {
      const modified = block.includes('/places</loc>') ? PLACES_INDEX_UPDATED : PLACES_UPDATED;
      assert.ok(block.includes(`<lastmod>${modified}</lastmod>`), block);
      assert.doesNotMatch(block, /hreflang=/);
    } else if (/\/(?:ports|species)\//.test(block)) {
      assert.equal(block.includes('<lastmod>'), /\/species\/(?:in-season|rockfish|dungeness|salmon|lobster)</.test(block), block);
    }
  }
}));

test('xml safety: a name or slug with & < " is escaped in loc and href', async () => {
  const slug = 'a&b<c"d', fake = {prepare: () => ({all: async () => ({results: [{slug, lastmod: '2026-01-01'}]})})};
  const xml = await sitemapXml(fake, ORIGIN, {fleet: true, advisor: true});
  assert.ok(xml.includes('/boats/a&amp;b&lt;c&quot;d</loc>') && xml.includes('href="https://skippercast.com/boats/a&amp;b&lt;c&quot;d?lang=es"'));
  assert.ok(!xml.includes('a&b') && !xml.includes('<c"d'));
  assert.ok(!(await sitemapXml(fake, ORIGIN, {fleet: false})).includes('/boats/'), 'fleet false never queries boats');
});

dbTest('cache: the public-pages flag changes the key, existing flag states keep theirs, a cached 200 is not served after the flag goes off', withDb(async db => {
  assert.equal(flagsVersion({}, 'v'), 'v'); assert.equal(flagsVersion(ADV, 'v'), 'v');
  assert.equal(flagsVersion({FLEET_ENABLED: 'true'}, 'v'), 'v:fleet-solo'); assert.equal(flagsVersion({...ADV, FLEET_ENABLED: 'true'}, 'v'), 'v:fleet');
  assert.notEqual(flagsVersion(PUB, 'v'), flagsVersion({}, 'v')); assert.notEqual(flagsVersion({...PUB, ...ADV}, 'v'), flagsVersion(ADV, 'v'));
  const store = new Map();
  globalThis.caches = {default: {async match(k) { return store.get(k.url)?.clone(); }, async put(k, v) { store.set(k.url, v.clone()); }}};
  assert.equal((await get('/sitemap-advisor.xml', {DB: db})).status, 404);
  const on = await get('/sitemap-advisor.xml', {...PUB, DB: db});
  assert.equal(on.status, 200); assert.equal(on.headers.get('Cache-Control'), 'no-store');
  assert.equal(store.size, 0, 'forecast-dependent sitemap is not stored');
  assert.equal((await get('/sitemap-advisor.xml', {...ADV, DB: db})).status, 200);
  assert.equal(store.size, 1, 'advisor-only sitemap can still be cached');
  assert.equal((await get('/sitemap-advisor.xml', {DB: db})).status, 404, 'off again: the cached 200 is not served');
  assert.equal((await get('/sitemap-advisor.xml', {...PUB, DB: db})).status, 200);
}));

dbTest('JSON-LD on a port page: exactly the declared types, no ratings, and every string is the page\'s own (en and es)', withDb(async db => {
  for (const [q, lang] of [['', 'en'], ['?lang=es', 'es']]) {
    const page = await (await get('/ports/morro-bay' + q, {...PUB, DB: db})).text(), nodes = scripts(page)[0], bits = pageBits(page);
    assert.equal(scripts(page).length, 1); assert.equal(nodes.length, 3);
    assert.deepEqual([...allTypes(nodes)].sort(), ['BreadcrumbList', 'GeoCoordinates', 'ListItem', 'Organization', 'Place', 'WebPage', 'WebSite']);
    const keys = allKeys(nodes);
    for (const bad of ['aggregateRating', 'review', 'offers', 'dateModified', 'datePublished', 'speakable']) assert.ok(!keys.has(bad), bad);
    const web = nodes.find(n => n['@type'] === 'WebPage');
    assert.equal(bits.lang, lang); assert.equal(web.inLanguage, bits.lang); assert.equal(web.url, bits.canonical); assert.equal(web['@id'], `${bits.canonical}#webpage`);
    assert.equal(web.name, bits.title); assert.equal(web.description, bits.description);
    assert.equal(bits.canonical, lang === 'es' ? `${ORIGIN}/ports/morro-bay?lang=es` : `${ORIGIN}/ports/morro-bay`);
    assert.ok(visible(page).includes(web.about.name) && web.about.name === 'Morro Bay');
    assert.deepEqual(web.about.geo, {'@type': 'GeoCoordinates', latitude: 35.367, longitude: -120.868});
    assert.deepEqual(Object.keys(web.about.containedInPlace), ['@type', 'name']); assert.equal(web.about.containedInPlace['@type'], 'Place', 'a SkipperCast region is not a government unit');
    assert.ok(visible(page).includes(web.about.containedInPlace.name));
    assert.equal(lang === 'es', /[¿ñáéíóú]|Condiciones/.test(web.name + web.description), 'Spanish strings only on the Spanish page');
  }
}));

test('layout: geo only for finite in-range coordinates, the page node never reaches boat, missing or noindex pages, Organization and BreadcrumbList are unchanged', () => {
  const page = o => ({language: 'en', kind: 'port', path: '/ports/x', title: 'X fishing conditions · SkipperCast', description: 'D', crumbs: [{name: 'Ports', path: null}, {name: 'X', path: '/ports/x'}], body: html``, ...o});
  const site = {publicBase: ORIGIN, number: null}, ld = o => scripts(layout(page(o), site))[0];
  const node = o => ld({about: {type: 'Place', name: 'X', region: 'R', ...o}}).find(n => n['@type'] === 'WebPage');
  assert.equal(node({geo: [35.1, -120.2]}).about.geo.latitude, 35.1);
  for (const geo of [undefined, [NaN, 1], [95, 0], [0, 181], [Infinity, 0], [1]]) assert.ok(!('geo' in node({geo}).about), String(geo));
  assert.ok(!('containedInPlace' in node({region: undefined}).about));
  const base = '[{"@context":"https://schema.org","@type":"Organization","name":"SkipperCast","url":"https://skippercast.com/","logo":"https://skippercast.com/app-icon-512.png"},'
    + '{"@context":"https://schema.org","@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"name":"SkipperCast","item":"https://skippercast.com/"},{"@type":"ListItem","position":2,"name":"X","item":"https://skippercast.com/ports/x"}]}';
  const about = {type: 'Place', name: 'X'};
  for (const o of [{kind: 'port'}, {kind: 'species', path: '/ports/x'}]) assert.equal(JSON.stringify(ld(o)), base + ']', 'no about: unchanged');
  for (const o of [{kind: 'boat', about}, {kind: 'missing', about}, {kind: 'port', about, noindex: true}, {kind: 'species', about, noindex: true}]) assert.equal(JSON.stringify(ld(o)), base + ']', `${o.kind} noindex=${o.noindex}: no WebPage`);
  assert.ok(JSON.stringify(ld({about})).startsWith(base + ','), 'the first two nodes are byte-identical');
});

dbTest('species page: Thing with the other language\'s name; a missing name is omitted, never empty; a synonym redirects without a node', withDb(async db => {
  for (const q of ['', '?lang=es']) {
    const same = scripts(await (await get('/species/lingcod' + q, {...ADV, ...PUB, DB: db})).text())[0].find(n => n['@type'] === 'WebPage');
    assert.equal(same.about.name, 'Lingcod'); assert.ok(!('alternateName' in same.about), 'Lingcod is Lingcod in both languages: no alternate');
    const page = await (await get('/species/halibut' + q, {...ADV, ...PUB, DB: db})).text(), web = scripts(page)[0].find(n => n['@type'] === 'WebPage'), bits = pageBits(page);
    assert.equal(web.about['@type'], 'Thing'); assert.equal(web.url, bits.canonical); assert.equal(web.inLanguage, bits.lang); assert.equal(web.name, bits.title);
    assert.ok(visible(page).includes(web.about.name)); assert.ok(web.about.alternateName);
    assert.ok(![...allTypes(scripts(page)[0])].some(t => ['Review', 'AggregateRating', 'FAQPage', 'HowTo', 'Event', 'Product', 'Offer', 'Dataset'].includes(t)));
  }
  const es = scripts(await (await get('/species/rockfish?lang=es', {...ADV, ...PUB, DB: db})).text())[0].find(n => n['@type'] === 'WebPage'), en = scripts(await (await get('/species/rockfish', {...ADV, ...PUB, DB: db})).text())[0].find(n => n['@type'] === 'WebPage');
  assert.equal(es.about.alternateName, en.about.name); assert.equal(en.about.alternateName, es.about.name); assert.notEqual(en.about.name, es.about.name);
  const moved = await get('/species/california-halibut', {...ADV, ...PUB, DB: db});
  assert.equal(moved.status, 301); assert.equal(await moved.text(), '');
  const none = layout({language: 'es', kind: 'species', path: '/species/x', title: 'T', description: 'D', crumbs: [], body: html``, about: {type: 'Thing', name: 'N', alternateName: ''}}, {publicBase: ORIGIN, number: null});
  assert.ok(!('alternateName' in scripts(none)[0].find(n => n['@type'] === 'WebPage').about), 'an empty alternateName is omitted');
  const echo = layout({language: 'en', kind: 'species', path: '/species/x', title: 'T', description: 'D', crumbs: [], body: html``, about: {type: 'Thing', name: 'Bocaccio', alternateName: 'bocaccio'}}, {publicBase: ORIGIN, number: null});
  assert.ok(!('alternateName' in scripts(echo)[0].find(n => n['@type'] === 'WebPage').about), 'an alternateName that only differs by case is omitted');
}));

dbTest('noindex pages carry no WebPage node: a port with no conditions, an unverified boat and a missing page', withDb(async db => {
  const types = page => [...allTypes(scripts(page)[0])];
  pagesDeps.feeds = async url => /intelligence/.test(url) ? null : daily;
  try {
    const port = await (await get('/ports/morro-bay', {...PUB, DB: db})).text();
    assert.match(port, /name="robots" content="noindex"/); assert.ok(!types(port).includes('WebPage'));
  } finally { pagesDeps.feeds = fresh; }
  const boat = await (await get('/boats/gray-example', {...ADV, DB: db})).text();
  assert.match(boat, /name="robots" content="noindex"/); assert.ok(!types(boat).includes('WebPage'));
  const missing = await get('/ports/atlantis', {...PUB, DB: db});
  assert.equal(missing.status, 404); assert.ok(!types(await missing.text()).includes('WebPage'));
  const sea = await (await get('/boats/sea-example', {...ADV, FLEET_ENABLED: 'true', DB: db})).text();
  assert.match(sea, /<h1>Example b1</);
  assert.deepEqual(types(sea).sort(), ['BreadcrumbList', 'ListItem', 'Organization'], 'a verified boat page is unchanged: no WebPage');
}));

test('escaping: a name that closes the script element leaves one JSON-LD script and parses back intact', () => {
  const evil = '</script><script>alert(1)</script>';
  for (const about of [{type: 'Place', name: evil, region: evil}, {type: 'Thing', name: evil, alternateName: evil}]) {
    const page = layout({language: 'en', kind: about.type === 'Place' ? 'port' : 'species', path: '/x', title: evil, description: evil, crumbs: [], body: html`${raw('')}`, about}, {publicBase: ORIGIN, number: null});
    assert.equal((page.match(/<script type="application\/ld\+json">/g) || []).length, 1); assert.ok(!page.includes('<script>alert(1)'));
    const web = scripts(page)[0].find(n => n['@type'] === 'WebPage');
    assert.equal(web.about.name, evil); assert.equal(web.name, evil);
  }
});

// AGE-4169: search head of the private port and species pages.
const alternates = page => [...page.matchAll(/<link rel="alternate" hreflang="([a-z-]+)" href="([^"]*)">/g)].map(m => [m[1], entities(m[2])]);

dbTest('hreflang: port and species pages name the bare address as x-default in both languages; boat and missing pages are unchanged', withDb(async db => {
  for (const path of ['/ports/morro-bay', '/species/halibut', '/species/yelloweye']) for (const q of ['', '?lang=es']) {
    const page = await (await get(path + q, {...ADV, ...PUB, DB: db})).text();
    assert.deepEqual(Object.fromEntries(alternates(page)), {en: ORIGIN + path, es: `${ORIGIN}${path}?lang=es`, 'x-default': ORIGIN + path}, path + q);
    assert.equal(alternates(page).length, 3, path + q);
  }
  const boat = await (await get('/boats/sea-example', {...ADV, FLEET_ENABLED: 'true', DB: db})).text();
  assert.deepEqual(alternates(boat).map(a => a[0]).sort(), ['en', 'es'], 'the live boat page keeps its two alternates');
  assert.ok(!boat.includes('x-default'));
  const fleet = await (await get('/boats/fleet-yes', {FLEET_ENABLED: 'true', DB: db})).text();
  assert.ok(!fleet.includes('x-default'), 'a fleet profile (public today) is unchanged');
  assert.deepEqual(alternates(await (await get('/ports/atlantis', {...PUB, DB: db})).text()), [], 'the missing page has no alternates');
}));

dbTest('sitemap: x-default on every port and species entry and on no boat entry', withDb(async db => {
  const xml = await (await get('/sitemap-advisor.xml', {...PUB, ...ADV, FLEET_ENABLED: 'true', DB: db})).text();
  const blocks = xml.split('<url>').slice(1);
  assert.ok(blocks.some(b => b.includes('/boats/')) && blocks.some(b => b.includes('/ports/')) && blocks.some(b => b.includes('/species/')));
  for (const block of blocks) {
    const loc = /<loc>([^<]+)<\/loc>/.exec(block)[1];
    if (/\/(?:ports|species)(?:\/|$)/.test(loc)) {
      assert.ok(block.includes(`<xhtml:link rel="alternate" hreflang="x-default" href="${loc}"/>`), loc);
      // The page a crawler then opens names the same three addresses the sitemap gave it.
      const head = Object.fromEntries(alternates(await (await get(loc.replace(ORIGIN, ''), {...PUB, ...ADV, FLEET_ENABLED: 'true', DB: db})).text()));
      const listed = Object.fromEntries([...block.matchAll(/hreflang="([a-z-]+)" href="([^"]*)"/g)].map(m => [m[1], entities(m[2])]));
      assert.deepEqual(head, listed, loc);
    }
    else assert.ok(!block.includes('x-default'), loc);
  }
  assert.equal((xml.match(/hreflang="x-default"/g) || []).length, freshPorts.length + SPECIES_PAGE_KEYS.length + 3);
}));

test('brandTitle: the brand stays while the title fits a search result and is dropped past it, never cut', () => {
  assert.equal(brandTitle('Morro Bay fishing conditions'), 'Morro Bay fishing conditions · SkipperCast');
  const edge = 'x'.repeat(TITLE_MAX - ' · SkipperCast'.length);
  assert.equal(brandTitle(edge).length, TITLE_MAX); assert.ok(brandTitle(edge).endsWith(' · SkipperCast'));
  assert.equal(brandTitle(edge + 'y'), edge + 'y', 'one character over: the title alone, whole');
  assert.equal(brandTitle('Condiciones de pesca en Pillar Point · Half Moon Bay'), 'Condiciones de pesca en Pillar Point · Half Moon Bay');
});

test('leadDescription: the first sentence plus the pointer; a long sentence is cut at a word and keeps the pointer; no text or no room gives null', () => {
  const tail = 'Find local fishing rules on the CDFW map.';
  assert.equal(leadDescription('Short fish. Second sentence.', tail), `Short fish. ${tail}`);
  assert.equal(leadDescription('No full stop', tail), `No full stop ${tail}`, 'a text without sentence punctuation is one sentence');
  const long = leadDescription(`${'word '.repeat(60).trim()}. Next.`, tail);
  assert.ok(long.length <= DESCRIPTION_MAX && long.endsWith(`word… ${tail}`), long);
  assert.ok(!/\s…|,…/.test(leadDescription(`${'ab, '.repeat(70)}end.`, tail)), 'no space or comma before the ellipsis');
  assert.equal(leadDescription('x'.repeat(400), tail).length, DESCRIPTION_MAX, 'one unbroken word is cut to the limit');
  const clause = `${'Rockfish are a large group of spiny reef and bottom fish'}; ${'the plan covers many of them '.repeat(6)}.`;
  assert.equal(leadDescription(clause, tail), `Rockfish are a large group of spiny reef and bottom fish. ${tail}`, 'a long sentence stops at its semicolon');
  assert.equal(leadDescription('Short; fish.', tail), `Short; fish. ${tail}`, 'a sentence that fits keeps its semicolon');
  assert.equal(leadDescription('Short fish.'), 'Short fish.');
  for (const empty of [null, undefined, '', '   ']) assert.equal(leadDescription(empty, tail), null, String(empty));
  assert.equal(leadDescription('Short fish.', 'y'.repeat(DESCRIPTION_MAX - 20)), null, 'a pointer that leaves no room: the caller falls back');
});

dbTest('search descriptions: each species leads with its own guide sentence, keeps the CDFW pointer, and stays within the limit; release pages keep their reminder', withDb(async db => {
  const seen = new Set();
  for (const key of SPECIES_PAGE_KEYS) for (const q of ['', '?lang=es']) {
    const page = await (await get(`/species/${key}${q}`, {...ADV, ...PUB, DB: db})).text(), {title, description} = pageBits(page);
    assert.ok(title.length <= TITLE_MAX, `${key}${q} title: ${title}`);
    assert.ok(!seen.has(description), `${key}${q} repeats a description`); seen.add(description);
    assert.doesNotMatch(description, /\(\S[^)]*\([^)]*\)\)/, `${key}${q}: no nested parentheses`);
    if (/Don’t target or keep|Evita pescar/.test(description)) continue;
    assert.ok(description.length <= DESCRIPTION_MAX, `${key}${q} ${description.length}: ${description}`);
    assert.match(description, /CDFW/, `${key}${q} keeps the rules pointer`);
    const lead = description.split(/ (?=Find local|Consulta las reglas)/)[0].replace(/[.…]$/, '');
    assert.ok(visible(page).includes(lead), `${key}${q}: the lead is the page's own text: ${lead}`);
  }
  assert.equal(seen.size, SPECIES_PAGE_KEYS.length * 2);
}));

dbTest('recent reports keep their port links without displacing guide facts in the search head', async () => {
  const {sql, db} = seed();
  const counts = JSON.stringify([{label: 'Pacific bluefin tuna', species_key: 'bluefin', kept: 42}]);
  const env = {...ADV, DB: db}, path = '/species/bluefin';
  try {
    // A verified older report must not turn into a recent catch just because its row is still published.
    sql.prepare(`UPDATE advisor_reports SET source='text', counts_json=?, report_date='2026-08-01',
      published_at='2026-09-27T12:00:00.000Z', updated_at='2026-09-27T12:00:00.000Z' WHERE id='r1'`).run(counts);
    const read = async suffix => {
      const response = await get(path + suffix, env);
      assert.equal(response.status, 200);
      return response.text();
    };
    const suffixes = ['', '?lang=es'];
    const old = await Promise.all(suffixes.map(read));
    assert.ok(old.every(page => !page.includes('href="/ports/morro-bay')));
    sql.exec(`UPDATE advisor_reports SET report_date='2026-09-27' WHERE id='r1'`);
    for (const [i, suffix] of suffixes.entries()) {
      const page = await read(suffix), bits = pageBits(page);
      assert.ok(bits.title.length <= TITLE_MAX, bits.title);
      assert.match(bits.title, i ? /^Atún aleta azul del Pacífico · Identificación/ : /^Pacific bluefin tuna identification and recent catches/);
      assert.equal(bits.description, pageBits(old[i]).description, 'keep the identification lead and CDFW pointer');
      assert.equal(bits.canonical, ORIGIN + path + suffix);
      assert.deepEqual(alternates(page), alternates(old[i]));
      assert.ok(page.includes(`href="/ports/morro-bay${suffix}"`), 'the recent reporting port stays visible');
      assert.doesNotMatch(visible(page), /\b42\b|sea-example|2026-09-27/);
    }
    assert.equal((await get(path + '?lang=es', {DB: db})).status, 404);
  } finally { sql.close(); }
});

dbTest('a guide with no description in one language falls back to the plain line there, and the other language keeps its own sentence', withDb(async db => {
  const entry = speciesPages.species.albacore, saved = entry.description.es;
  entry.description.es = '';
  try {
    const es = pageBits(await (await get('/species/albacore?lang=es', {...ADV, ...PUB, DB: db})).text()), en = pageBits(await (await get('/species/albacore', {...ADV, ...PUB, DB: db})).text());
    assert.equal(es.description, 'Cómo identificar esta especie: Albacora. Consulta las reglas de tu zona en el mapa del CDFW.');
    assert.doesNotMatch(es.description, /reglas vigentes|capturas recientes|undefined|null/);
    assert.match(en.description, /^Albacore are /); assert.match(en.description, /Find local fishing rules on the CDFW map\.$/);
  } finally { entry.description.es = saved; }
  assert.match(pageBits(await (await get('/species/albacore?lang=es', {...ADV, ...PUB, DB: db})).text()).description, /^La albacora /, 'restored');
}));
