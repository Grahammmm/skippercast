// BF-port-pages: offline tests of gates, render, redirects and cache behavior.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase} from './_advisor_d1.mjs';
import aliases from '../catalog/advisor/port-aliases.json' with {type: 'json'};

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json'), 'fort-bragg-point-arena': read('../regions/fort-bragg-point-arena/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.BUILD_ID = '0123456789';
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.ADVISOR_ASSETS = {'advisor/chat.js': '/assets/chat.0123abcdef.js'};
const {default: worker} = await import('../server/index.ts');
const {pagesDeps, flagsVersion} = await import('../server/routes/advisor.ts');
const {portPageKey, nearbyPorts, activePortIds} = await import('../server/advisor/pages/port.ts');
const {publicPagesSettings} = await import('../server/pages-settings.ts');
const now = Date.parse('2026-09-28T19:00:00Z');
const daily = read('./fixtures/feeds/daily-latest.json');
const intel = read('./fixtures/feeds/intelligence.json');
const delta = Date.parse('2026-09-28T14:00:00Z') / 1000 - intel.forecast.models.gfs_global.data[0].hourly.time[0];
function shift(o) {
  if (Array.isArray(o)) return o.forEach(shift);
  if (!o || typeof o !== 'object') return;
  for (const [k, v] of Object.entries(o)) if (k === 'time' && Array.isArray(v) && v.every(Number.isFinite)) o[k] = v.map(x => x + delta); else shift(v);
}
shift(intel.forecast);
for (const model of Object.values(intel.forecast.models)) if (model?.data && !model.error) model.meta = {...model.meta, last_run_initialisation_time: now / 1000};
pagesDeps.clock = () => now;
const fresh = async url => /intelligence\.json$/.test(url) ? intel : daily;
pagesDeps.feeds = fresh;
const origin = 'https://skippercast.com';
const assets = {fetch: async () => new Response('site', {status: 299})};
const get = (path, env = {}) => worker.fetch(new Request(origin + path), {ASSETS: assets, ...env});
const pub = {PUBLIC_PAGES_ENABLED: 'true'};
const advisor = {TEXT_ADVISOR_ENABLED: 'true'};
function fakeCache() {
  const data = new Map();
  globalThis.caches = {default: {async match(k) { return data.get(k.url)?.clone(); }, async put(k, v) { data.set(k.url, v.clone()); }}};
  return data;
}
/** How long the edge may keep the page it stored last. The browser never keeps one. */
const kept = cache => [...cache.values()].at(-1)?.headers.get('cache-control');

test('default-off gate, strict flag parsing and other advisor paths remain dark', async () => {
  const {sql, db} = advisorDatabase();
  try {
    for (const flag of [undefined, '', 'yes', '1', 'tru', 'false']) {
      assert.equal(publicPagesSettings({PUBLIC_PAGES_ENABLED: flag}).enabled, false);
      // AGE-3645: the eight species answer pages (/species/lingcod among them) answer while these pages are off; vermilion stays dark.
      for (const path of ['/ports/morro-bay', '/species/vermilion']) {
        const r = await get(path, {DB: db, PUBLIC_PAGES_ENABLED: flag});
        assert.equal(r.status, 404, `${flag}: ${path}`);
        const payload = await r.json(); assert.equal(payload.error, 'Not found'); assert.equal(typeof payload.request_id, 'string');
      }
    }
    for (const flag of ['true', 'TRUE ']) {
      assert.equal((await get('/ports/morro-bay', {DB: db, PUBLIC_PAGES_ENABLED: flag})).status, 200);
      assert.equal((await get('/species/vermilion', {DB: db, PUBLIC_PAGES_ENABLED: flag})).status, 404);
    }
    assert.equal((await get('/ports/morro-bay', {...advisor, DB: db})).status, 200);
    for (const path of ['/api/advisor/health', '/media/test', '/u', '/text', '/qr/text.svg', '/chat.html']) {
      assert.equal((await get(path, {...pub, DB: db})).status, 404, path);
    }
  } finally { sql.close(); }
});

test('advisor-off port pages omit advisor affordances; the advisor keeps its own routes and affordances', async () => {
  const {sql, db} = advisorDatabase();
  try {
    for (const path of ['/ports/morro-bay', '/species/vermilion']) {
      const response = await get(path, {...pub, DB: db});
      assert.equal(response.status, path.startsWith('/ports') ? 200 : 404);
      const off = await response.text();
      const on = await (await get(path, {...advisor, ADVISOR_NUMBER: `+1805555${'0123'}`, DB: db})).text();
      for (const s of ['adv-cta', '/qr/text.svg', 'advisor-chat', 'chat.0123abcdef.js']) {
        assert.ok(!off.includes(s), `${path} off: ${s}`);
        assert.ok(on.includes(s), `${path} on: ${s}`);
      }
    }
    const moved = await get('/species/california-halibut?lang=es', {...advisor, DB: db});
    assert.equal(moved.status, 301);
    assert.equal(moved.headers.get('location'), '/species/halibut?lang=es');
  } finally { sql.close(); }
});

test('search metadata, map and server HTML are localized without stronger claims', async () => {
  const {sql, db} = advisorDatabase();
  const {planningWeather} = await import('./_port_weather.mjs');
  pagesDeps.feeds = planningWeather(now).deps.feeds;
  try {
    for (const [id, name, region] of [['morro-bay', 'Morro Bay', 'morro-bay'], ['noyo-harbor', 'Noyo Harbor · Fort Bragg', 'fort-bragg-point-arena']]) {
      for (const lang of ['en', 'es']) {
        const page = await (await get(`/ports/${id}?lang=${lang}`, {...pub, ...advisor, DB: db})).text();
        const hasWeather = id === 'morro-bay';
        const title = hasWeather ? (lang === 'en' ? `${name} fishing conditions` : `Condiciones de pesca en ${name}`)
          : (lang === 'en' ? `${name} fishing guide` : `Guía de pesca en ${name}`);
        assert.ok(page.includes(`<title>${title} · SkipperCast</title>`));
        assert.ok(page.includes(`<h1>${title}</h1>`));
        assert.ok(page.includes(lang === 'es' ? 'Sin temporadas locales confirmadas' : 'No current local seasons confirmed'));
        assert.ok(!page.includes('adv-state-unknown'), 'missing rules get one notice instead of identical badges');
        if (!hasWeather) {
          assert.match(page, /name="robots" content="noindex"/);
          const lead = page.split('id="today-title"')[1].split('</section>')[0];
          assert.match(lead, lang === 'es' ? /Sin pronóstico disponible/ : /No forecast available/);
          assert.doesNotMatch(lead, /Maybe|Tal vez/);
          assert.ok(lead.includes('https://marine.weather.gov/MapClick.php?zoneid=PZZ455'));
          assert.doesNotMatch(page, /adv-port-hours|adv-port-days/);
          assert.match(page, lang === 'es' ? /a cada hora de hoy/ : /rate the ride by hour today/);
        }
        assert.ok(page.includes(`<link rel="canonical" href="${origin}/ports/${id}${lang === 'es' ? '?lang=es' : ''}">`));
        assert.match(page, /hreflang="en"/); assert.match(page, /hreflang="es"/);
        const center = read('../catalog/home-ports.json').ports.find(p => p.id === id).match;
        const view = encodeURIComponent(`${center.join(',')},12`);
        assert.ok(page.includes(`href="/map?region=${region}&amp;port=${id}&amp;view=${view}"`));
        assert.ok(page.includes(lang === 'en' ? `Open the ${name} map` : `Abrir el mapa de ${name}`));
        const desc = page.match(/<meta name="description" content="([^"]*)">/)[1];
        assert.doesNotMatch(`${title} ${desc}`, /\b(?:go|confidence|best|bite|biting|hotspot|odds|chance)\b|%|guarantee/i);
        assert.ok(page.includes(`<meta property="og:title" content="${title} · SkipperCast">`));
        assert.ok(page.includes(`<meta property="og:description" content="${desc}">`));
        assert.ok(desc.includes(name));
        assert.equal(/wind and swell|viento y oleaje/i.test(desc), hasWeather);
        assert.equal(desc.includes('NOAA'), !hasWeather);
        if (hasWeather) assert.equal(desc, lang === 'en'
          ? `Wind and swell forecast for ${name} with an hourly comfort outlook for a midsize boat. Check marine advisories and local fishing rules.`
          : `Pronóstico de viento y oleaje para ${name} y comodidad por hora en lancha mediana. Revisa los avisos marítimos y las reglas de pesca.`);
        assert.ok(desc.length <= 155, desc);
        if (hasWeather) assert.match(page, /<ul class="adv-port-hours">/, 'the hourly outlook the description names is on the page');
        assert.ok(page.includes(`<link rel="alternate" hreflang="x-default" href="${origin}/ports/${id}">`));
        assert.doesNotMatch(desc, /Updated through|fishing seasons|temporadas de pesca|durante el día/);
      }
    }
  } finally { pagesDeps.feeds = fresh; sql.close(); }
});

test('every port page links its nearest active ports, in the page language, and never itself', async () => {
  const {db} = advisorDatabase();
  const {planningWeather} = await import('./_port_weather.mjs');
  pagesDeps.feeds = planningWeather(now).deps.feeds;
  try {
    const active = new Set(activePortIds());
    assert.ok(active.has('morro-bay') && active.has('port-san-luis'));
    for (const id of active) {
      const near = nearbyPorts(id);
      assert.ok(near.length > 0 && near.length <= 3, id);
      assert.ok(near.every(n => n.id !== id && active.has(n.id)), `${id} links only other active ports`);
    }
    assert.deepEqual(nearbyPorts('nowhere'), []);
    const es = await (await get('/ports/morro-bay?lang=es', {...pub, DB: db})).text();
    assert.ok(es.includes('Puertos cercanos') && es.includes('href="/ports/port-san-luis?lang=es"'));
    const en = await (await get('/ports/port-san-luis', {...pub, DB: db})).text();
    assert.ok(en.includes('Nearby ports') && en.includes('href="/ports/morro-bay"'));
    assert.ok(!en.includes('href="/ports/port-san-luis"'), 'no self link');
  } finally { pagesDeps.feeds = fresh; }
});

test('nearbyPorts returns the three nearest active ports in distance order', async () => {
  const {nearbyPorts} = await import('../server/advisor/pages/port.ts');
  const homePorts = read('../catalog/home-ports.json').ports;
  const was = globalThis.REGIONS;
  const base = read('../regions/morro-bay/region.json');
  const regions = Object.fromEntries([...new Set(homePorts.map(p => p.region))].map(id => [id, {...base, id, status: 'active'}]));
  const ids = id => nearbyPorts(id).map(n => n.id);
  try {
    globalThis.REGIONS = regions;
    // Straight-line order; farther active ports (port-san-luis, bodega-bay, oceanside, ventura) are left out.
    assert.deepEqual(ids('monterey'), ['santa-cruz', 'pillar-point', 'morro-bay']);
    assert.deepEqual(ids('long-beach'), ['marina-del-rey', 'newport-beach', 'dana-point']);
    assert.deepEqual(ids('san-diego'), ['oceanside', 'dana-point', 'newport-beach']);
    assert.deepEqual(nearbyPorts('long-beach', 1).map(n => n.id), ['marina-del-rey']);
    // A nearer port in a non-active region is skipped, and the next-nearest active one takes its place.
    globalThis.REGIONS = {...regions, 'point-reyes-pigeon': {...base, id: 'point-reyes-pigeon', status: 'preview'}};
    assert.deepEqual(ids('monterey'), ['santa-cruz', 'morro-bay', 'port-san-luis']);
  } finally { globalThis.REGIONS = was; }
});

test('canonical aliases redirect safely, unknowns do not echo, duplicates are rejected', async () => {
  const {sql, db} = advisorDatabase();
  try {
    for (const path of ['/ports/Morro-Bay?lang=es', '/ports/morro-bay/?lang=es', '/ports/MB?lang=es', '/ports/%20Morro%20Bay%20?lang=es']) {
      const r = await get(path, {...pub, DB: db});
      assert.equal(r.status, 301, path); assert.equal(r.headers.get('location'), '/ports/morro-bay?lang=es');
      assert.equal(r.headers.get('cache-control'), 'public, max-age=86400'); assert.equal(await r.text(), '');
    }
    const blank = await get('/ports/', {...pub, DB: db});
    assert.equal(blank.status, 404); assert.match(await blank.text(), /name="robots" content="noindex"/);
    for (const id of ['..%2f', '%2e%2e%2f', 'atlantis', '__proto__', 'constructor', 'x'.repeat(300), '%3Cscript%3E', 'san-diego']) {
      const r = await get('/ports/' + id, {...pub, DB: db});
      assert.equal(r.status, 404, id); const body = await r.text();
      assert.ok(!body.includes(id)); assert.match(body, /name="robots" content="noindex"/);
    }
    // Spec amendment (operator, 2026-11-02): a bare `..` segment, encoded or not, is collapsed to `/` by URL
    // parsing before the Worker runs, so it is the root site; a traversal that reaches the router 404s above.
    for (const path of ['/ports/..', '/ports/%2e%2e', '/ports/.%2E/']) {
      assert.equal(new URL(new Request(origin + path).url).pathname, '/', path);
      assert.equal((await get(path, {...pub, DB: db})).status, 299, path);
    }
    for (const id of ['..', '%2e%2e', '../', '.']) assert.equal(portPageKey(id), null, id);
    aliases.ports['port-san-luis'].aliases.push('MB');
    try { assert.equal(portPageKey('MB'), null); assert.equal((await get('/ports/MB', {...pub, DB: db})).status, 404); }
    finally { aliases.ports['port-san-luis'].aliases.pop(); }
  } finally { sql.close(); }
});

test('an active warning after the last chart block still leads, even with the forecast down', async () => {
  const {sql, db} = advisorDatabase();
  const late = structuredClone(daily);
  late.sources['alerts-PZZ645'].data.alerts = [{event: 'Gale Warning', onset: '2026-09-29T02:00:00Z', ends: '2026-09-29T04:00:00Z'}];
  pagesDeps.feeds = async url => /intelligence/.test(url) ? null : late;
  try {
    pagesDeps.clock = () => Date.parse('2026-09-29T03:15:00Z'); // 8:15pm PDT
    const read = async () => (await get('/ports/morro-bay', {...pub, DB: db})).text();
    const page = await read();
    assert.match(page, /adv-port-verdict">Skip<\/strong> Today’s forecast includes a gale warning along the coast/);
    assert.doesNotMatch(page, /No forecast available/);
    assert.match(page, /Gale Warning/);
    assert.match(page, /2026-09-28.*8:15 PM PDT/);
    pagesDeps.clock = () => Date.parse('2026-09-29T04:15:00Z');
    const expired = await read();
    assert.doesNotMatch(expired, /Gale Warning|adv-port-verdict">(?:Calmer at this point|Skip)</);
  } finally { pagesDeps.clock = () => now; pagesDeps.feeds = fresh; sql.close(); }
});

test('conditions present cache; feed failure and expired run are noindex and never cached', async () => {
  const {sql, db} = advisorDatabase();
  const cache = fakeCache();
  try {
    const env = {...pub, DB: db};
    const r = await get('/ports/morro-bay', env), body = await r.text();
    assert.equal(r.status, 200); assert.deepEqual([r.headers.get('cache-control'), kept(cache)], ['no-cache', 'public, max-age=300']);
    assert.ok(!body.includes('name="robots"')); assert.match(body, /<time datetime="2026-09-28">2026-09-28<\/time>/);
    assert.equal((await get('/ports/morro-bay', env)).headers.get('x-sc-cache'), 'hit');
    cache.clear(); pagesDeps.feeds = async url => /intelligence/.test(url) ? null : daily;
    for (let i = 0; i < 2; i++) {
      const empty = await get('/ports/morro-bay', env), html = await empty.text();
      assert.equal(empty.status, 200); assert.equal(empty.headers.get('cache-control'), 'no-store');
      assert.match(html, /name="robots" content="noindex"/); assert.match(html, /adv-port-unknown/);
      assert.doesNotMatch(html, /class="adv-port-verdict">Calmer at this point</);
      assert.equal(empty.headers.get('x-sc-cache'), 'miss'); assert.equal(cache.size, 0);
    }
    pagesDeps.feeds = async url => /intelligence/.test(url) ? {...intel, forecast: {models: {}}} : daily;
    const expired = await get('/ports/morro-bay', env);
    assert.equal(expired.headers.get('cache-control'), 'no-store'); assert.match(await expired.text(), /name="robots" content="noindex"/);
    assert.notEqual(flagsVersion(pub, '0'), flagsVersion({}, '0'));
  } finally { pagesDeps.feeds = fresh; delete globalThis.caches; sql.close(); }
});

test('a fog forecast rules out Go, the boat run and a good-day reminder for that day', async () => {
  const {db, sql} = advisorDatabase(), env = {...pub, ...advisor, DB: db};
  const {planningWeather} = await import('./_port_weather.mjs');
  const cache = fakeCache();
  try {
    for (const lang of ['en', 'es']) {
      const read = async () => (await get('/ports/morro-bay?lang=' + lang, env)).text();
      const notice = page => page.match(/data-watch-result[^>]*>([^<]+)/)[1];
      const lead = page => page.match(/adv-port-verdict">([\s\S]+?)<\/p>/)[1];
      const today = lang === 'en' ? /^Calmer at this point</ : /^Más tranquilo en este punto</;
      const caution = lang === 'en' ? /^Maybe<.*hard to see/ : /^Tal vez<.*poca visibilidad/;
      for (const [code, meters] of [[45, 16000], [48, 16000], [48, null], [0, 0], [0, 450], [0, 2999]]) {
        cache.clear();
        const {air, deps} = planningWeather(now);
        pagesDeps.feeds = deps.feeds;
        pagesDeps.clock = () => now + 3600000 - 15000;
        air.hourly.weather_code[0] = code;
        air.hourly.visibility[0] = meters;
        air.hourly.weather_code[20] = 45; // also skip tomorrow in the reminder
        const page = await read();
        assert.match(lead(page), caution);
        assert.doesNotMatch(page, /data-port-run|data-run-idea/);
        assert.match(page, lang === 'en' ? /Low visibility<\/span>/ : /Poca visibilidad<\/span>/);
        assert.match(page.split('class="adv-port-hours"')[1].split('</ul>')[0], lang === 'en' ? />Maybe</ : />Tal vez</);
        assert.match(notice(page), /2026-09-30/);
        assert.equal(notice(await read()), notice(page));
        pagesDeps.clock = () => now + 3600000;
        const clear = await read();
        assert.match(lead(clear), today);
        assert.match(clear, /data-port-run/);
        assert.match(notice(clear), /2026-09-28/);
      }
      cache.clear();
      const {air, sources, deps} = planningWeather(now);
      pagesDeps.feeds = deps.feeds;
      air.hourly.visibility[1] = 3000;
      assert.match(lead(await read()), today, 'the existing low visibility band ends below 3000 m');
      cache.clear();
      air.hourly.weather_code[4] = 45;
      assert.match(lead(await read()), caution);
      cache.clear();
      sources['alerts-PZZ670'].data.alerts = [{event: 'Gale Warning'}];
      const gale = await read();
      assert.match(lead(gale), lang === 'en' ? /^Skip<.*gale warning offshore/ : /^Mejor no<.*aviso de galerna mar adentro/i);
      assert.doesNotMatch(gale, /data-port-run/);
      cache.clear();
      sources['alerts-PZZ670'].data.alerts = [];
      air.hourly.wind_speed_10m.fill(null);
      const partial = await read();
      assert.match(lead(partial), lang === 'en' ? /hard to see/ : /poca visibilidad/);
      assert.doesNotMatch(partial, /data-port-run/);
    }
  } finally { pagesDeps.clock = () => now; pagesDeps.feeds = fresh; delete globalThis.caches; sql.close(); }
});

test('a marine fog advisory overrides clear models and a storm watch excludes the next day', async () => {
  const {db, sql} = advisorDatabase(), env = {...pub, ...advisor, DB: db};
  const {planningWeather} = await import('./_port_weather.mjs');
  const {sources, deps} = planningWeather(now), at = now + 17 * 60000;
  fakeCache();
  const iso = delta => new Date(at + delta).toISOString();
  sources['alerts-PZZ645'].data.alerts = [{event: 'Dense Fog Advisory', onset: iso(-60000), ends: iso(30000)}];
  sources['alerts-PZZ670'].data.alerts = [{event: 'Storm Watch', effective: iso(20 * 3600000), ends: iso(24 * 3600000)}];
  try {
    pagesDeps.feeds = deps.feeds;
    for (const lang of ['en', 'es']) {
      const read = async () => (await get('/ports/morro-bay?lang=' + lang, env)).text();
      pagesDeps.clock = () => at;
      const before = await read();
      assert.match(before, /adv-port-verdict">(Skip|Mejor no)</);
      assert.match(before, /PZZ645 · Dense Fog Advisory/);
      assert.match(before, lang === 'en' ? /a dense fog advisory along the coast/ : /una advertencia de neblina densa en la costa/);
      assert.doesNotMatch(before, /data-port-run|data-run-idea/);
      assert.match(before, /data-watch-result[^>]*>[^<]*2026-09-30/);
      assert.ok(before.includes(`data-until="${at + 30000}"`));
      pagesDeps.clock = () => at + 30001;
      const after = await read();
      assert.match(after, /adv-port-verdict">(Calmer at this point|Más tranquilo en este punto)</);
      assert.match(after, /data-port-run/);
      assert.match(after, /data-watch-result[^>]*>[^<]*2026-09-28/);
    }
  } finally { pagesDeps.clock = () => now; pagesDeps.feeds = fresh; delete globalThis.caches; sql.close(); }
});

test('an expired bulletin without an event end never clears a trip or a reminder', async () => {
  const {db, sql} = advisorDatabase(), env = {...pub, ...advisor, DB: db};
  const {planningWeather} = await import('./_port_weather.mjs');
  const {sources, deps} = planningWeather(now), at = now + 17 * 60000;
  const zone = sources['alerts-PZZ645'], cache = fakeCache();
  try {
    pagesDeps.feeds = deps.feeds;
    for (const lang of ['en', 'es']) {
      const read = async () => (await get('/ports/morro-bay?lang=' + lang, env)).text();
      const warning = {event: 'Gale Warning', expires: new Date(at).toISOString(), ends: null};
      zone.data.alerts = [warning];
      pagesDeps.clock = () => at - 15000;
      const before = await read();
      assert.match(before, /adv-port-verdict">(Skip|Mejor no)</);
      assert.ok(before.includes(`data-until="${at}"`));
      pagesDeps.clock = () => at;
      const expired = await read();
      assert.doesNotMatch(expired, /adv-port-verdict">(Calmer at this point|Más tranquilo en este punto)<|data-port-run|data-run-idea|data-watch-result[^>]*>[^<]*2026-/);
      const lead = expired.split('id="today-title"')[1].split('</section>')[0];
      const prior = lang === 'en' ? 'An earlier bulletin reported a gale warning along the coast' :
        'Un boletín anterior indicó un aviso de galerna en la costa';
      assert.ok(lead.includes(prior));
      assert.doesNotMatch(expired, /Today’s forecast includes|El pronóstico de hoy incluye|Marine advisory in effect|Hay un aviso marino vigente/);
      assert.match(expired, /PZZ645 · Gale Warning · (Bulletin expired|El boletín venció)/);
      assert.match(lead, lang === 'en' ? /Check the latest marine alerts/ : /Revisa los avisos marítimos actuales/);
      assert.ok(lead.includes('href="#before-title"'));
      const details = expired.split('id="before-title"')[1].split('</section>')[0];
      for (const zone of ['PZZ645', 'PZZ670']) assert.ok(details.includes('zoneid=' + zone));
      assert.match(expired, /(?:Bulletin expired|El boletín venció) · 2026-09-28 · 12:17/);
      cache.clear();
      const offshore = sources['alerts-PZZ670'].data;
      offshore.alerts = [{event: 'Storm Watch', ends: new Date(at + 3600000).toISOString()}];
      const mixed = (await read()).split('id="today-title"')[1].split('</section>')[0];
      assert.ok(mixed.includes(prior));
      assert.ok(mixed.includes(lang === 'en' ? 'Today’s forecast includes a storm watch offshore' :
        'El pronóstico de hoy incluye una vigilancia de tormenta mar adentro'));
      cache.clear();
      offshore.alerts = [];
      zone.data.alerts = [];
      const fresh = await read();
      assert.doesNotMatch(fresh, /Gale Warning|earlier bulletin|boletín anterior|Bulletin expired|El boletín venció/);
      assert.match(fresh, /adv-port-verdict">(Calmer at this point|Más tranquilo en este punto)</);
      assert.match(fresh, /data-port-run/);
      assert.match(fresh, /data-watch-result[^>]*>[^<]*2026-09-28/);
    }
  } finally { pagesDeps.clock = () => now; pagesDeps.feeds = fresh; delete globalThis.caches; sql.close(); }
});

test('a cached Go, watch or station value never survives its source cutoff', async () => {
  const {db, sql} = advisorDatabase(), env = {...pub, ...advisor, DB: db};
  const {planningWeather} = await import('./_port_weather.mjs');
  const hour = 3600000, cache = fakeCache(), read = () => get('/ports/morro-bay', env);
  try {
    for (const delta of [0, 1000]) for (const field of ['alerts', 'primary', 'second', 'water', 'tides', 'night', 'end']) {
      cache.clear();
      const {intel, sources, deps} = planningWeather(now);
      const at = now + 17 * 60000 + (field === 'night' ? 7 * hour : 0);
      const ago = n => new Date(at - n * hour).toISOString();
      const zone = sources['alerts-PZZ670'];
      if (field === 'alerts') zone.checked_at = ago(26);
      if (field === 'primary') intel.forecast.models.ncep_gfswave016.meta.last_run_initialisation_time = (at - 18 * hour) / 1000;
      if (field === 'second') intel.forecast.models.ecmwf_ifs025.meta.last_run_initialisation_time = (at - 18 * hour) / 1000;
      if (field === 'water') sources['buoy-46215'].data.observations[0].time = ago(3);
      if (field === 'tides') sources.tides.data_retrieved_at = ago(36);
      if (field === 'night') zone.data.alerts.push({event: 'Gale Warning', effective: ago(0), expires: ago(-1)});
      if (field === 'end') zone.data.alerts.push({event: 'Gale Warning', onset: ago(1), ends: ago(0)});
      pagesDeps.feeds = deps.feeds;
      pagesDeps.clock = () => at - 15000;
      const first = await read(), before = await first.text();
      assert.deepEqual([first.headers.get('cache-control'), kept(cache)], ['no-cache', 'public, max-age=15'], field);
      assert.ok(before.includes(`data-until="${at}"`), field);
      pagesDeps.clock = () => at - 3000;
      const hit = await read();
      assert.equal(hit.headers.get('x-sc-cache'), 'hit', field);
      assert.equal(hit.headers.get('cache-control'), 'no-cache', field);
      pagesDeps.clock = () => at + delta;
      const expired = await read(), after = await expired.text();
      assert.equal(expired.headers.get('x-sc-cache'), 'miss', field);
      assert.ok(Number(after.match(/data-until="(\d+)"/)?.[1]) > at + delta, field);
      cache.clear();
      assert.ok(after === await (await read()).text(), field);
      if (field === 'night') assert.match(after, /adv-port-verdict">Skip</);
      if (['alerts', 'primary', 'second'].includes(field)) {
        assert.match(before, /adv-port-verdict">Calmer at this point</);
        assert.doesNotMatch(after, /adv-port-verdict">Calmer at this point</);
      }
    }
  } finally { pagesDeps.clock = () => now; pagesDeps.feeds = fresh; delete globalThis.caches; sql.close(); }
});

test('a held forecast and its local reminder expire when the oldest primary run drops', async () => {
  const {db, sql} = advisorDatabase(), env = {...pub, ...advisor, DB: db};
  const {planningWeather} = await import('./_port_weather.mjs');
  const hour = 3600000, drop = now + 17 * 60000;
  try {
    for (const primary of ['gfs_global', 'ncep_gfswave016']) {
      const {intel, deps} = planningWeather(now);
      const models = intel.forecast.models;
      models[primary].meta.last_run_initialisation_time = (drop - 36 * hour) / 1000;
      // The second opinion ages out of comparison at 18 h but has no 36 h cutoff.
      models.ecmwf_ifs025.meta.last_run_initialisation_time = (drop - 36 * hour - 5000) / 1000;
      pagesDeps.feeds = deps.feeds;
      for (const lang of ['en', 'es']) {
        const read = () => get('/ports/morro-bay?lang=' + lang, env);
        pagesDeps.clock = () => drop - 15000;
        const held = await read();
        assert.equal(held.headers.get('cache-control'), 'no-store');
        const before = await held.text();
        assert.match(before, lang === 'en' ? /forecast is getting old/ : /pronóstico ya tiene tiempo/);
        assert.doesNotMatch(before, /data-port-day-map|<\/section>\s*<section [^>]*aria-labelledby="next-days-title"/);
        assert.match(before, /data-port-expired="replace"/);
        assert.ok(before.includes(`data-until="${drop}"`), primary + ' ' + lang);
        for (const delta of [0, 1]) {
          pagesDeps.clock = () => drop + delta;
          const after = await (await read()).text();
          assert.match(after, lang === 'en' ? /No forecast available/ : /Sin pronóstico disponible/);
          assert.ok(Number(after.match(/data-until="(\d+)"/)?.[1]) > drop + delta);
          assert.doesNotMatch(after, /forecast is getting old|pronóstico ya tiene tiempo/);
        }
      }
    }
  } finally { pagesDeps.clock = () => now; pagesDeps.feeds = fresh; sql.close(); }
});

test('station and air labels follow the actual Pacific day and distinguish both fall hours', async () => {
  const {db, sql} = advisorDatabase(), env = {...pub, ...advisor, DB: db};
  const {planningWeather} = await import('./_port_weather.mjs');
  try {
    for (const [when, low, tideLabel, airLabel = tideLabel] of [
      // Saturday night to early Monday is less than 24 hours across the spring jump.
      ['2026-03-08T07:42Z', '2026-03-09T07:18Z', ['Mon', 'lun'], ['Sun', 'dom']],
      ['2026-11-01T07:43Z', '2026-11-01T08:15Z', ['PDT', 'PDT']],
      ['2026-11-01T08:43Z', '2026-11-01T09:15Z', ['PST', 'PST']],
    ]) {
      const at = Date.parse(when), hour = Math.floor(at / 3600000) * 3600000;
      const {intel, sources, deps} = planningWeather(hour);
      for (const model of Object.values(intel.forecast.models)) if (model?.meta) model.meta.data_end_time = hour / 1000 + 80 * 3600;
      sources.tides.data.predictions = [{type: 'L', time: low}];
      pagesDeps.clock = () => at;
      pagesDeps.feeds = deps.feeds;
      for (const [i, lang] of ['en', 'es'].entries()) {
        const body = await (await get(`/ports/morro-bay?lang=${lang}`, env)).text();
        const facts = body.split('class="adv-port-facts">')[1].split('</dl>')[0].split('</div>');
        assert.ok(facts[1].includes(tideLabel[i]), facts[1]);
        assert.ok(facts[2].includes(airLabel[i]), facts[2]);
      }
    }
  } finally { pagesDeps.clock = () => now; pagesDeps.feeds = fresh; sql.close(); }
});

test('the next low tide changes between forecast hours even on a warm edge', async () => {
  const {db, sql} = advisorDatabase(), env = {...pub, ...advisor, DB: db};
  const {planningWeather} = await import('./_port_weather.mjs');
  const {sources, deps} = planningWeather(now);
  const low = now + 17 * 60000, path = '/ports/morro-bay';
  sources.tides.data.predictions.unshift({time: new Date(low).toISOString(), type: 'L'});
  pagesDeps.feeds = deps.feeds;
  const cache = fakeCache();
  try {
    pagesDeps.clock = () => low - 15000;
    const before = await get(path, env);
    assert.equal(kept(cache), 'public, max-age=15');
    assert.equal(before.headers.get('expires'), new Date(low).toUTCString());
    assert.match(await before.text(), /Next low tide<\/dt><dd>12:17 PM/);
    pagesDeps.clock = () => low - 3000;
    const hit = await get(path, env);
    assert.equal(hit.headers.get('x-sc-cache'), 'hit');
    pagesDeps.clock = () => low;
    const atLow = await get(path, env);
    assert.equal(atLow.headers.get('x-sc-cache'), 'miss');
    assert.match(await atLow.text(), /Next low tide<\/dt><dd>2:00 PM/);
    assert.equal(atLow.headers.get('expires'), new Date(low + 300000).toUTCString());
    pagesDeps.clock = () => low + 60000;
    const after = await get(path, env);
    assert.match(await after.text(), /Next low tide<\/dt><dd>2:00 PM/);
    assert.equal(after.headers.get('x-sc-cache'), 'hit');
    for (const page of [before, hit, atLow, after]) assert.equal(page.headers.get('cache-control'), 'no-cache');
    assert.equal(kept(cache), 'public, max-age=300');
  } finally { pagesDeps.clock = () => now; pagesDeps.feeds = fresh; delete globalThis.caches; sql.close(); }
});

test('a calm winter ride can still be too late for a daylight trip', async () => {
  const {db, sql} = advisorDatabase(), env = {...pub, ...advisor, DB: db};
  const {planningWeather} = await import('./_port_weather.mjs');
  const last = Date.parse('2026-12-11T22:00:00Z'); // 2–4 pm PST. The next block crosses sunset.
  const {deps, intel, sources, air} = planningWeather(last - 7200000);
  sources['buoy-46215'].data.observations[0].time = new Date(last - 3600000).toISOString();
  for (const model of Object.values(intel.forecast.models)) if (model?.meta) model.meta.data_end_time = last / 1000 + 80 * 3600;
  pagesDeps.feeds = deps.feeds;
  fakeCache();
  try {
    pagesDeps.clock = () => last - 1000;
    const start = await get('/ports/morro-bay', env);
    assert.match(await start.text(), /adv-port-verdict">Calmer at this point</);
    assert.equal(start.headers.get('expires'), new Date(last).toUTCString());
    pagesDeps.clock = () => last;
    const late = await (await get('/ports/morro-bay', env)).text();
    assert.ok(late.includes(`data-until="${last + 300000}"`));
    assert.match(late, /adv-port-verdict">Skip<\/strong> [^<]*two-hour/);
    assert.match(late, /adv-port-days"><li [^>]+><time datetime="2026-12-11">Fri, Dec 11<\/time><strong>Skip</);
    const week = late.split('data-port-answer-source')[1]?.split('</section>')[1];
    assert.match(week ?? '', /^\s*<section [^>]*aria-labelledby="next-days-title">/);
    assert.match(week ?? '', /port=morro-bay&amp;view=35.3667%2C-120.868%2C12&amp;day=2026-12-12/);
    assert.match(week ?? '', /<time datetime="2026-12-12">Sat, Dec 12<\/time>/);
    assert.match(late, /Next calmer day for a midsize boat · Sat · 2026-12-12/);
    assert.match(late, /Not today. Take another look on Saturday/);
    assert.equal((late.match(/data-trip-choice/g) ?? []).length, 1);
    assert.doesNotMatch(late, /Morro Bay coast, about|better bet for a smoother ride/);
    // No smooth window to display, but the final bumpy one still expires.
    fakeCache();
    air.hourly.wind_speed_10m.fill(14, 2, 4);
    air.hourly.wind_gusts_10m.fill(16, 3, 5);
    pagesDeps.clock = () => last - 1000;
    const edge = await get('/ports/morro-bay', env);
    assert.match(await edge.text(), /adv-port-verdict">Maybe</);
    assert.equal(edge.headers.get('expires'), new Date(last).toUTCString());
    pagesDeps.clock = () => last;
    assert.match(await (await get('/ports/morro-bay', env)).text(), /adv-port-verdict">Skip</);
    const night = Date.parse('2026-12-12T01:10:00Z'); // 5:10 pm, still before the end of the chart.
    pagesDeps.clock = () => night;
    for (const key of ['alerts-PZZ645', 'alerts-PZZ670']) sources[key].checked_at = new Date(night).toISOString();
    const read = async () => (await get('/ports/morro-bay?lang=es', env)).text();
    assert.match(await read(), /adv-port-verdict">Mejor no<\/strong> Ya no queda luz de día/);
    sources['alerts-PZZ645'].data.alerts = [{event: 'Gale Warning', onset: new Date(night).toISOString(), ends: new Date(night + 3600000).toISOString()}];
    const alert = await (await get('/ports/morro-bay', env)).text();
    assert.match(alert, /adv-port-verdict">Skip<\/strong> Today’s forecast includes a gale warning along the coast/);
  } finally { pagesDeps.clock = () => now; pagesDeps.feeds = fresh; delete globalThis.caches; sql.close(); }
});

test('daylight suggestions never carry over past sunset at this harbor', async () => {
  const {db, sql} = advisorDatabase(), env = {...pub, DB: db};
  const {getTimes} = await import('suncalc');
  const {planningWeather} = await import('./_port_weather.mjs');
  const {match} = read('../catalog/home-ports.json').ports.find(p => p.id === 'morro-bay');
  const sunset = +getTimes(new Date(now), ...match).sunset;
  pagesDeps.feeds = planningWeather(now).deps.feeds;
  const cache = fakeCache();
  try {
    pagesDeps.clock = () => sunset - 30000;
    const before = await get('/ports/morro-bay', env);
    assert.match(await before.text(), /Daylight left today/);
    assert.deepEqual([before.headers.get('cache-control'), kept(cache)], ['no-cache', 'public, max-age=30']);
    pagesDeps.clock = () => sunset;
    const after = await get('/ports/morro-bay', env);
    assert.equal(after.headers.get('x-sc-cache'), 'miss');
    assert.match(await after.text(), /No daylight left today/);
  } finally { pagesDeps.clock = () => now; pagesDeps.feeds = fresh; delete globalThis.caches; sql.close(); }
});

test('a warm cache cannot keep yesterday’s date or extend a forecast beyond its hour', async () => {
  const {db, sql} = advisorDatabase(), env = {...pub, ...advisor, DB: db};
  const {planningWeather} = await import('./_port_weather.mjs');
  const midnight = Date.parse('2026-09-29T07:00:00Z'); // midnight PDT
  const {deps, intel} = planningWeather(midnight - 12 * 3600000);
  for (const model of Object.values(intel.forecast.models)) if (model?.meta) model.meta.last_run_initialisation_time = midnight / 1000 - 1800;
  pagesDeps.feeds = deps.feeds;
  const cache = fakeCache();
  try {
    for (const path of ['/ports/morro-bay', '/species/lingcod?lang=es']) {
      pagesDeps.clock = () => midnight - 15000;
      const first = await get(path, env);
      assert.deepEqual([first.headers.get('cache-control'), kept(cache)], ['no-cache', 'public, max-age=15']);
      assert.equal((await first.text()).match(/<time datetime="([^"]+)"/)?.[1], '2026-09-28');
      pagesDeps.clock = () => midnight - 3000;
      const second = await get(path, env);
      assert.equal(second.headers.get('x-sc-cache'), 'hit');
      assert.equal(second.headers.get('cache-control'), 'no-cache');
      pagesDeps.clock = () => midnight - 50;
      assert.equal((await get(path, env)).headers.get('cache-control'), 'no-store');
      // A slow cache read can begin yesterday and finish today.
      let reads = 0;
      pagesDeps.clock = () => ++reads === 1 ? midnight - 1 : midnight;
      const crossed = await get(path, env);
      assert.equal(crossed.headers.get('x-sc-cache'), 'miss');
      assert.equal(crossed.headers.get('cache-control'), 'no-store');
      assert.equal((await crossed.text()).match(/<time datetime="([^"]+)"/)?.[1], '2026-09-29');
      pagesDeps.clock = () => midnight;
      const today = await get(path, env);
      assert.equal(today.headers.get('x-sc-cache'), 'miss');
      assert.equal((await today.text()).match(/<time datetime="([^"]+)"/)?.[1], '2026-09-29');
    }
    cache.clear();
    pagesDeps.clock = () => midnight - 1;
    assert.equal((await get('/species/lingcod', env)).headers.get('cache-control'), 'no-store');
    assert.equal(cache.size, 0);
  } finally { pagesDeps.clock = () => now; pagesDeps.feeds = fresh; delete globalThis.caches; sql.close(); }
});

test('missing D1 and rate limiting retain their failure responses', async () => {
  const unavailable = await get('/ports/morro-bay', pub);
  assert.equal(unavailable.status, 503); assert.equal(unavailable.headers.get('cache-control'), 'no-store');
  const {sql, db} = advisorDatabase();
  try {
    const limited = await get('/ports/morro-bay', {...pub, DB: db, PUBLIC_LIMITER: {limit: async () => ({success: false})}});
    assert.equal(limited.status, 429); assert.equal(limited.headers.get('cache-control'), 'no-store');
  } finally { sql.close(); }
});

test('Pacific halibut range text matches NOAA: Nome, Alaska to Santa Barbara, California', () => {
  const page = read('../catalog/advisor/species-pages.json').species['pacific-halibut'];
  assert.ok(page, 'pacific-halibut entry exists');
  assert.match(page.description.en, /Nome, Alaska, south to Santa Barbara, California/);
  assert.match(page.description.es, /Nome, Alaska, hasta Santa Bárbara, California/);
  assert.doesNotMatch(JSON.stringify(page.description), /northern California|norte de California/);
});

test('/species and /ports list every page, lead the page trails and stay 404 with the switch off', async () => {
  const {sql, db} = advisorDatabase();
  try {
    const {SPECIES_PAGE_KEYS} = await import('../server/advisor/pages/species.ts');
    const ports = read('../catalog/home-ports.json').ports.filter(p => REGIONS[p.region]?.status === 'active');
    for (const path of ['/species', '/ports']) for (const flag of [undefined, 'false']) assert.equal((await get(path, {DB: db, PUBLIC_PAGES_ENABLED: flag})).status, 404, `${path} ${flag}`);
    for (const [path, listed] of [['/species', SPECIES_PAGE_KEYS.map(k => `/species/${k}`)], ['/ports', ports.map(p => `/ports/${p.id}`)]]) for (const lang of ['', '?lang=es']) {
      const page = await get(path + lang, {...pub, ...advisor, DB: db}), body = await page.text();
      assert.equal(page.status, 200); assert.ok(listed.length);
      // Port links name the page's language even in English, so a Spanish phone keeps the visitor's choice (AGE-9142).
      for (const link of listed) assert.ok(body.includes(`href="${link}${lang || (path === '/ports' ? '?lang=en' : '')}"`), `${path} ${link}`);
      assert.ok(!body.includes('href="/places"')); assert.doesNotMatch(body, /name="robots"/);
      assert.ok(body.includes(`rel="canonical" href="https://skippercast.com${path}${lang}"`));
      const solo = await (await get(path + lang, {...advisor, DB: db})).text();
      assert.ok(!solo.includes('href="/places"'), 'no link to the place pages while they answer 404');
    }
    for (const [path, up] of [['/species/lingcod', '/species'], ['/species/in-season', '/species'], ['/ports/morro-bay', '/ports']]) {
      const body = await (await get(path, {...pub, ...advisor, DB: db})).text(), trail = body.split('class="adv-crumbs"')[1].split('</nav>')[0];
      assert.ok(trail.includes(`href="${up}"`), path);
      assert.ok(body.includes(`"item":"https://skippercast.com${up}"`), `${path} BreadcrumbList`);
    }
    const map = await (await get('/sitemap-advisor.xml', {...pub, ...advisor, DB: db})).text();
    for (const path of ['/species', '/ports']) assert.ok(map.includes(`<loc>https://skippercast.com${path}</loc>`), path);
  } finally { sql.close(); }
});

test('fish pages without a guide of their own lead on to others that exist', async () => {
  const {sql, db} = advisorDatabase();
  try {
    const related = Object.entries(read('../catalog/advisor/species-pages.json').species).filter(([, s]) => s.related);
    const linked = new Map();
    for (const [key, {related: next}] of related) {
      assert.ok(next.length >= 3 && !next.includes(key) && new Set(next).size === next.length, key);
      const body = await (await get(`/species/${key}`, {...advisor, DB: db})).text(), card = body.split('id="related-title"')[1].split('</nav>')[0];
      for (const k of next) { assert.ok(card.includes(`href="/species/${k}"`), `${key} ${k}`); linked.set(k, (linked.get(k) ?? 0) + 1); }
    }
    for (const thin of ['sheephead', 'whitefish', 'white-seabass', 'yellowtail', 'barracuda', 'dorado']) assert.ok(related.some(([k]) => k === thin), thin);
    for (const k of ['whitefish', 'white-seabass', 'dorado', 'california-scorpionfish', 'pacific-mackerel', 'pacific-sanddab']) assert.ok(linked.get(k) >= 2, k);
  } finally { sql.close(); }
});
