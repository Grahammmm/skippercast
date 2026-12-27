// Text Advisor public pages (TA-W1; docs/plans/text-advisor/08-website.md § Public
// pages, 05 § The boat page): the escaping template, aggregate port catches,
// verified and unverified boats on boat pages, the rules card
// (a stale row says "under review"), 404s for unknown ids, the edge-cache key with
// the language and the pages version (a bump is a miss), Spanish by ?lang=es and
// Accept-Language, no percentage and no "hotspot" on any page, the sitemap and
// robots.txt, the ADVISOR_ASSETS links, and the telemetry events and `s` source.
// Offline: real migrations in node:sqlite, the committed feed fixtures, a fake edge cache.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {planningWeather} from './_port_weather.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json'), 'southern-california': read('../regions/southern-california/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = '0123456789';
globalThis.ADVISOR_ASSETS = {'advisor/tokens.css': '/assets/tokens.fedcba9876.css', 'advisor/pages.css': '/assets/chat.abcdef0123.css', 'advisor/chat.js': '/assets/chat.0123abcdef.js'};
const {default: worker} = await import('../server/index.ts');
const {pagesDeps, pageCacheKey} = await import('../server/routes/advisor.ts');
const {html, raw, escapeHtml, jsonLd, pageLanguage} = await import('../server/advisor/pages/render.ts');
const {portPage, portSpeciesKeys, portSeasons} = await import('../server/advisor/pages/port.ts');
const {SPECIES_PAGE_KEYS, speciesPageKey, pageSafe} = await import('../server/advisor/pages/species.ts');
const {default: {species: SPECIES_GUIDES}} = await import('../catalog/advisor/species-guides.json', {with: {type: 'json'}});
const {fishingSeason} = await import('../server/advisor/pages/fishing-season.ts');
const {bumpPagesVersion, speciesKeyFor} = await import('../server/advisor/intake/reports.ts');
const {PAGES_COPY} = await import('../web/advisor/copy.ts');
const {advisorAssetPaths} = await import('../scripts/client-build.mjs');
const {parseBatch, recordBatch, FUNNEL_EVENTS} = await import('../server/telemetry.ts');
const webTelemetry = await import('../web/telemetry.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const ORIGIN = 'https://skippercast.com';
const NOW = Date.parse('2026-09-28T19:00:00Z');   // Mon 12:00 in Morro Bay: the feed fixtures' day
const iso = ms => new Date(ms).toISOString();
const ASSETS = {fetch: async request => new Response(new URL(request.url).pathname, {status: 299})};
const ON = {TEXT_ADVISOR_ENABLED: 'true', ADVISOR_NUMBER: '+18055550123'};
const EVIL = '<script>alert("boat")</script>';

// The intelligence fixture's hours moved into the 06:00-14:00 window of 28 Sep (as tests/test_advisor_daily.mjs does).
function intelInWindow() {
  const intel = read('./fixtures/feeds/intelligence.json');
  const delta = Date.parse('2026-09-28T14:00:00Z') / 1000 - intel.forecast.models.gfs_global.data[0].hourly.time[0];
  const walk = o => {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) if (k === 'time' && Array.isArray(v) && v.every(Number.isFinite)) o[k] = v.map(x => x + delta); else walk(v);
  };
  walk(intel.forecast);
  return intel;
}
const DAILY = read('./fixtures/feeds/daily-latest.json'), INTEL = intelInWindow();
pagesDeps.clock = () => NOW;
pagesDeps.feeds = async url => {
  if (/intelligence\.json$/.test(url)) return INTEL;
  if (/latest\.json$/.test(url)) return DAILY;
  throw Error(`no fixture for ${url}`);
};

/** A fake shared edge cache (caches.default) that records what it stores. */
function fakeCache() {
  const store = new Map();
  globalThis.caches = {default: {async match(request) { const hit = store.get(request.url); return hit ? hit.clone() : undefined; },
    async put(request, response) { store.set(request.url, response.clone()); }}};
  return store;
}
const noCache = () => { delete globalThis.caches; };

function seed() {
  const {sql, db} = advisorDatabase();
  const at = iso(NOW - 86400000);
  const boat = (id, slug, name, status, extra = {}) => sql.prepare(`INSERT INTO advisor_boats(id,slug,name,landing,port,region,instagram,booking_url,phone_public,status,verified_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, slug, name, extra.landing ?? 'Gull\'s Landing', extra.port ?? 'morro-bay', 'morro-bay', extra.instagram ?? null,
    extra.booking ?? null, extra.phone ?? null, status, status === 'verified' ? at : null, at, at);
  boat('b-sea', 'sea-example', 'Sea Example', 'verified', {instagram: 'seaexample_fishing', booking: 'https://example.com/book', phone: '+18055550188'});
  boat('b-evil', 'script-boat', EVIL, 'verified');
  boat('b-gray', 'gray-example', 'Gray Example', 'pending');
  boat('b-gone', 'gone-boat', 'Gone Boat', 'rejected');
  const report = (id, boatId, date, counts, verified, version = 1, port = 'morro-bay') => sql.prepare(`INSERT INTO advisor_reports(id,boat_id,region,port,report_date,trip_type,anglers,counts_json,source,status,verified,version,published_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, boatId, 'morro-bay', port, date, 'full-day', 22, JSON.stringify(counts), 'text', 'published', verified, version, at, at, at);
  report('r1', 'b-sea', '2026-09-27', [{label: 'vermilion', species_key: 'rockfish', kept: 45, released: null}, {label: 'lingcod', species_key: 'lingcod', kept: 12, released: 2}], 1, 2);
  report('r2', 'b-evil', '2026-09-26', [{label: 'lingcod', species_key: 'lingcod', kept: 3, released: null}], 1);
  report('r3', 'b-gray', '2026-09-25', [{label: 'lings', species_key: 'lingcod', kept: 7, released: null}], 0);
  report('r-old', 'b-sea', '2026-08-01', [{label: 'lingcod', species_key: 'lingcod', kept: 99, released: null}], 1);
  const rule = (id, key, label, status, due, extra = {}) => sql.prepare(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,size_min_in,bag_limit,bag_notes,season_open,season_close,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, '*', 'california-central', key, label, extra.size ?? null, extra.bag ?? null, extra.notes ?? null, extra.open ?? null, extra.close ?? null,
    'CDFW Ocean Sport Fishing Regulations', 'https://wildlife.ca.gov/Fishing/Ocean/Regulations', '2026-06-01', due, status, 'test', at);
  rule('rule-ling', 'lingcod', 'Lingcod', 'active', '2027-06-01', {size: 22, bag: 2, open: '04-01', close: '12-31'});
  rule('rule-rock', 'rockfish', 'Rockfish (RCG complex)', 'review', '2027-06-01', {bag: 10, notes: 'Sub-bag limits apply', open: '04-01', close: '12-31'});
  rule('rule-hal', 'halibut', 'California halibut', 'active', '2026-01-01', {size: 22, bag: 2});   // past review_due: stale
  sql.prepare(`INSERT INTO advisor_media(id,contact_id,boat_id,kind,mime,bytes,r2_key,sha256,exif_stripped,publish_state,credit,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('m-ok', 'c1', 'b-sea', 'image', 'image/jpeg', 100, 'advisor/media/c1/m-ok.jpg', 'x', 1, 'approved', 'Sea Example', at);
  sql.prepare(`INSERT INTO advisor_media(id,contact_id,boat_id,kind,mime,bytes,r2_key,sha256,exif_stripped,publish_state,credit,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('m-private', 'c1', 'b-sea', 'image', 'image/jpeg', 100, 'advisor/media/c1/m-private.jpg', 'y', 1, 'private', 'Sea Example', at);
  return {sql, db};
}
const get = (path, env, headers = {}) => worker.fetch(new Request(ORIGIN + path, {headers}), {ASSETS, ...env});
/** Visible text of a page: no scripts, styles or tags, entities decoded. */
const visible = page => page.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');

// ---- the template ------------------------------------------------------------------------

test('html escapes every value, joins arrays, drops null and booleans, and keeps raw() and nested html', () => {
  const name = EVIL;
  assert.equal(html`<p title="${name}">${name}</p>`.value, '<p title="&lt;script&gt;alert(&quot;boat&quot;)&lt;/script&gt;">&lt;script&gt;alert(&quot;boat&quot;)&lt;/script&gt;</p>');
  assert.equal(html`<ul>${['a', '<b>'].map(x => html`<li>${x}</li>`)}</ul>`.value, '<ul><li>a</li><li>&lt;b&gt;</li></ul>');
  assert.equal(html`${null}${undefined}${false}${true}${0}${raw('<br>')}`.value, '0<br>');
  assert.equal(escapeHtml(`'&`), '&#39;&amp;');
  assert.equal(jsonLd({name: '</script><script>x</script>'}).value, '{"name":"\\u003c/script\\u003e\\u003cscript\\u003ex\\u003c/script\\u003e"}');
});

test('the page language: ?lang wins, then the first Accept-Language range; English by default', () => {
  const u = q => new URL(`${ORIGIN}/ports/morro-bay${q}`);
  assert.equal(pageLanguage(u('?lang=es'), 'en-US'), 'es');
  assert.equal(pageLanguage(u('?lang=en'), 'es-MX'), 'en');
  assert.equal(pageLanguage(u(''), 'es-MX,es;q=0.9,en;q=0.8'), 'es');
  assert.equal(pageLanguage(u(''), 'en-US,es;q=0.5'), 'en');
  assert.equal(pageLanguage(u(''), 'fr-FR,es;q=0.7'), 'es', 'the first range that is English or Spanish');
  assert.equal(pageLanguage(u('?lang=fr'), null), 'en');
  assert.equal(pageLanguage(u(''), 'es;q=0'), 'en');
});


test('every page string exists in English and Spanish, and the copy never says hotspot or a percentage', () => {
  assert.deepEqual(Object.keys(PAGES_COPY.es).sort(), Object.keys(PAGES_COPY.en).sort());
  for (const language of ['en', 'es']) {
    for (const [key, value] of Object.entries(PAGES_COPY[language])) {
      const text = typeof value === 'function' ? value('X', 'Y') : typeof value === 'object' ? Object.values(value).join(' ') : value;
      assert.doesNotMatch(String(text), /%|hot ?spot|probab/i, `${language}.${key}`);
    }
  }
  assert.equal(pageSafe('Troll the edge. Do not publish that cell as a hotspot. Watch the birds.'), 'Troll the edge. Watch the birds.');
});

dbTest('one rule read per port preserves group, own, expired and missing season labels', async t => {
  const {db, sql} = seed();
  t.after(() => sql.close());
  const reads = t.mock.method(db, 'prepare');
  const ruleReads = () => reads.mock.calls.filter(c => c.arguments[0].includes('FROM advisor_rules')).length;
  const page = await get('/ports/morro-bay', {DB: db, PUBLIC_PAGES_ENABLED: 'true'});
  assert.equal(page.status, 200);
  assert.match(visible(await page.text()), /Lingcod Open.*Rockfish Under review/i);
  assert.equal(ruleReads(), 1);
  const seasons = keys => portSeasons(db, 'morro-bay', keys, '2026-09-28', NOW);
  assert.deepEqual(await seasons([]), []);
  assert.equal(ruleReads(), 1);
  assert.deepEqual(await seasons(['salmon', 'lingcod', 'vermilion', 'reef', 'california-halibut', 'lingcod']),
    ['unknown', 'open', 'review', 'review', 'review', 'open']);
  assert.equal(ruleReads(), 2);
  sql.prepare("UPDATE advisor_rules SET species_key='vermilion', bag_limit=0 WHERE species_key='lingcod'").run();
  assert.deepEqual(await seasons(['rockfish', 'vermilion', 'lingcod']), ['review', 'closed', 'unknown']);
});

dbTest('Fishing counts a missing reading against the day while Comfort requires local, current inputs', async () => {
  const {db, sql} = seed();
  const {sources, air, wave, intel, deps} = planningWeather(NOW);
  const page = async () => (await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', 'en', {publicBase: ORIGIN, number: null, enabled: true}, deps)).body;
  const scores = async () => [...(await page()).split('class="adv-port-ratings">')[1].split('</dl>')[0].replaceAll(/<div [^>]* hidden>.*?<\/div>/g, '').matchAll(/<dd>(\d+|–)<small>\/10<\/small>/g)].map(m => m[1]).reverse();
  const reasons = async () => [...(await page()).matchAll(/<p [^>]*data-score-reason="[^>]*>[^]*?<\/p>/g)]
    .filter(m => !m[0].split('>')[0].includes(' hidden')).map(m => visible(m[0]).trim());
  const facts = async () => visible((await page()).split('class="adv-port-facts">')[1].split('</dl>')[0]);
  const watch = async () => (await page()).match(/<p [^>]*hidden data-watch-result[^>]*>([^<]*)<\/p>/)?.[1];
  assert.match(await watch(), /Mon · 2026-09-28/);
  const expiry = async at => Number((await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', 'en', {publicBase: ORIGIN, number: null},
    {...deps, clock: () => at})).body.match(/data-until="(\d+)"/)?.[1]);
  assert.equal(await expiry(NOW), NOW + 300000, 'the first paint at noon must not immediately expire');
  assert.equal(await expiry(NOW + 60000), NOW + 360000);
  assert.equal(await expiry(NOW + 3599000), NOW + 3600000);
  assert.match(await facts(), /Next low tide 2:00 PM Air · 12:00 PM 66 °F Buoy water 59 °F Wind 4 kt Swell 1 ft @ 10s Combined seas 1 ft/);
  assert.match(visible(await page()), /4 knots of wind and 1 foot of swell, 10 seconds apart/);
  const calm = {...wave.hourly};
  Object.assign(wave.hourly, {wave_height: calm.wave_height.map(() => 10.6), swell_wave_height: calm.swell_wave_height.map(() => 0.2), swell_wave_period: calm.swell_wave_period.map(() => 13)});
  assert.match(await facts(), /Swell 0 ft @ 13s Combined seas 11 ft/);
  assert.match(visible(await page()), /0 feet of swell, 13 seconds apart\. Combined seas, with wind waves: 11 ft\./);
  wave.hourly.wave_height = calm.wave_height.map(() => null);
  assert.match(await facts(), /Swell 0 ft @ 13s Combined seas –/);
  assert.match(visible(await page()), /No combined seas reading/);
  Object.assign(wave.hourly, calm);
  assert.deepEqual(await scores(), ['6', '10']);
  assert.match((await reasons())[0], /^Comfort: At 12 PM, with 1 ft seas every 10 seconds and 4 kt winds gusting to 6 kt[^,]*, the ride should feel calm\.$/);
  assert.match((await reasons())[1], /^Fishing: The seasonal starting score for lingcod is .*recent verified reports\.$/);
  assert.match(await page(), /href="#score-basis">How scores work<\/a>/);
  assert.match(await page(), /<details class="adv-card adv-evidence">/);
  const fishBadge = async key => (await page()).split('href="/species/' + key + '#rules">')[1].split('</li>')[0];
  assert.match(await fishBadge('lingcod'), /data-trip-for="all boat[^"]*">6\/10/);
  assert.match(await fishBadge('salmon'), /\/10 · Mixed fish/);
  assert.match(await page(), /Fishing · Area estimate · 6\/10/);
  const series = async () => [...(await page()).matchAll(/data-points="([^"]+)"/g)].map(m => m[1].split(','));
  const traces = await series();
  assert.equal(traces.length, 5, 'four visible-by-mode Fishing series and one independent Comfort series');
  assert.ok(traces.every(s => s.length === 12));
  assert.ok(traces.slice(0, 4).flat().every(n => n !== '' && Number(n) >= 0 && Number(n) <= 10));
  assert.deepEqual(traces[4].slice(5, 8), ['', '10', '10'], 'comfort starts at the first forecast hour');
  const cursor = async offset => {
    const {body} = await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', 'en', {publicBase: ORIGIN, number: null},
      {...deps, clock: () => NOW + offset * 60000});
    return body.match(/type="range" hidden min="0" max="11" value="(\d+)"/)?.[1];
  };
  assert.deepEqual(await Promise.all([-420, 0, 77, 420].map(cursor)), ['0', '6', '7', '11'],
    'start on the current hour, clamped to the first or last chart hour');
  assert.match(visible(await page()), /Should I go\? Go/);
  assert.match(await page(), /hidden data-port-expired[^>]*>.*href="\/ports\/morro-bay\?lang=en"/);
  const slots = async chart => (await page()).split(`<ul class="adv-port-${chart}">`)[1]?.split('</ul>')[0].match(/<li /g)?.length;
  assert.equal(await slots('hours'), 6);
  assert.equal(await slots('days'), 4);
  air.hourly.weather_code[1] = 97;
  assert.deepEqual(await scores(), ['1', '1']);
  assert.match((await reasons())[0], /Thunderstorms limit comfort/);
  assert.match((await reasons())[1], /limited to 1\/10 because of thunderstorms/);
  assert.doesNotMatch((await page()).split('class="adv-seasons">')[1].split('</ul>')[0], /(?:[2-9]|10)\/10/);
  assert.match(visible(await page()), /Skip Thunderstorms.*Take another look on Tuesday/);
  assert.match(await watch(), /Tue · 2026-09-29/);
  air.hourly.weather_code[1] = 0;
  air.hourly.precipitation[1] = 2;
  air.hourly.temperature_2m[1] = 45;
  assert.deepEqual(await scores(), ['6', '8'], 'the rougher of the two hours is wet and cold');
  assert.match((await reasons())[0], /1 PM, rain and 45 °F air will make the ride less comfortable/);
  sql.prepare("UPDATE advisor_rules SET bag_limit=0 WHERE species_key='lingcod'").run();
  assert.deepEqual(await scores(), ['6', '8'], 'a closed season uses the mixed calendar instead of the reported fish');
  assert.match(await fishBadge('lingcod'), /Closed.*<span data-port-forecast>0\/10</);
  assert.doesNotMatch(await fishBadge('lingcod'), /[1-9]\/10/);
  assert.match(visible(await page()), /Mixed fish · Central.*No report bonus/);
  sql.prepare("UPDATE advisor_rules SET status='active' WHERE species_key='rockfish'").run();
  sql.prepare("UPDATE advisor_reports SET counts_json=? WHERE id='r1'").run(
    JSON.stringify([{species_key: 'rockfish', label: 'ojo amarillo', released: 1}]));
  assert.deepEqual(await scores(), ['4', '8'], 'no report bonus from protected fish');
  assert.doesNotMatch(await page(), /Skippers reported Rockfish/);
  air.hourly_units.temperature_2m = '°C';
  assert.deepEqual(await scores(), ['4', '–']);
  assert.match((await reasons())[0], /No comfort score without a usable forecast for both hours/);
  assert.match(await facts(), /Air – Buoy water 59 °F/, 'a mismatched air unit cannot relabel the forecast');
  air.hourly_units.temperature_2m = '°F';
  wave.hourly.swell_wave_period[1] = null;
  assert.deepEqual(await scores(), ['2', '–'], 'a missing swell period counts as a long swell');
  assert.match((await reasons())[1], /missing readings/);
  assert.equal((await series())[4][7], '', 'a gap in comfort stays empty');
  assert.equal(await slots('hours'), 6, 'keep a partial timeline with the missing slot marked');
  assert.match(await facts(), /Wind 4 kt Swell –/, 'the two-hour summary requires the second sample');
  assert.match(await page(), /<title>Morro Bay fishing guide · SkipperCast<\/title>/);
  assert.doesNotMatch(await page(), /<meta property="og:description" content="[^"]*wind and swell/i);
  wave.hourly.swell_wave_period[1] = 10;
  air.hourly.wind_gusts_10m[0] = null;
  assert.deepEqual(await scores(), ['1', '–'], 'a missing gust counts as a strong one, whatever the second model says, and cannot fill Comfort');
  air.hourly.wind_gusts_10m[0] = 6;
  wave.hourly.wind_wave_height[1] = null;
  assert.deepEqual(await scores(), ['4', '4'], 'the limited 6.9 ceiling still pays the wet and cold penalties');
  assert.match(visible(await page()), /comfort estimate is limited/);
  wave.hourly.wind_wave_height[1] = 0.3;
  sources['alerts-PZZ670'].checked_at = iso(NOW - 48 * 3600000);
  assert.deepEqual(await scores(), ['4', '–']);
  assert.match((await reasons())[0], /No comfort score until marine alerts can be checked/);
  const month = visible(await page()).match(/(\d+)\/10 · Seasonal reference/);
  assert.ok(month && Number(month[1]) <= 4, `the seasonal reference keeps the limit for unchecked alerts: ${month?.[0]}`);
  assert.match(visible(await page()), /Should I go\? Can’t tell yet/);
  assert.match(await watch(), /No clear Go day/);
  // Never combine the higher ECMWF height with NOAA's period or swell bearing.
  sources['alerts-PZZ670'].checked_at = iso(NOW);
  air.hourly.precipitation[1] = 0;
  air.hourly.temperature_2m[1] = 66;
  const point = intel.forecast.requested_points.findIndex(([id]) => id === 'central');
  const wam = intel.forecast.models.ecmwf_wam.data[point].hourly;
  wam.wave_height[1] = 11;
  assert.match((await reasons())[0], /^Comfort: At 1 PM, with 11 ft seas, the ride should feel rough\.$/);
  wam.wave_height[1] = 1;
  wave.hourly.wave_height[1] = 11;
  assert.match((await reasons())[0], /11 ft seas every 10 seconds, the ride should feel rough/);
  wave.hourly.wave_height[1] = 1;
  wave.hourly.swell_wave_height[0] = wave.hourly.swell_wave_height[1] = 3;
  wave.hourly.swell_wave_period[0] = wave.hourly.swell_wave_period[1] = 17;
  assert.match((await reasons())[0], /3 ft swell from the west every 17 seconds, the ride should feel choppy/);
  sql.close();
});

dbTest('public port Comfort pairs gusts with the displayed wind in English and Spanish', async t => {
  const {db, sql} = seed();
  t.after(() => sql.close());
  const {intel, deps} = planningWeather(NOW);
  const point = intel.forecast.requested_points.findIndex(([id]) => id === 'central');
  const second = intel.forecast.models.ecmwf_ifs025.data[point].hourly;
  for (const [wind, gust] of [[14, null], [14, 9], [14, 18], [4, 6]]) {
    second.wind_speed_10m.fill(wind);
    second.wind_gusts_10m.fill(gust);
    for (const lang of ['en', 'es']) {
      const {body} = await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', lang, {publicBase: ORIGIN, number: null}, deps);
      const reason = visible(body.match(/<p [^>]*data-score-reason="comfort">[^]*?<\/p>/)?.[0] ?? '');
      const invalid = gust === null || gust < wind;
      const windCopy = lang === 'en' ? `${wind} kt winds` : `viento de ${wind} kt`;
      const gustCopy = lang === 'en' ? 'gusting to' : 'con ráfagas de';
      assert.ok(reason.includes(invalid ? windCopy : `${windCopy} ${gustCopy} ${gust} kt`), reason);
      if (invalid) assert.ok(!reason.includes(gustCopy), reason);
      assert.equal(reason.includes(lang === 'en' ? 'Missing readings limit the estimate.' : 'La falta de datos limita la estimación.'), invalid, reason);
    }
  }
});

dbTest('a flagged bar hour withholds the boat idea without claiming an official closure', async t => {
  const {db, sql} = seed();
  t.after(() => sql.close());
  const {deps, sources, intel} = planningWeather(NOW);
  deps.clock = () => NOW + 60000;
  const tide = sources.tides;
  const hour = 3600000;
  // A hazardous estimate at 3 PM, between a noon high and 6 PM low.
  tide.data.predictions = Array.from({length: 10}, (_, i) => ({
    time: iso(NOW + i * 6 * hour), type: i % 2 ? 'L' : 'H', height_ft: i % 2 ? 0.5 : 5,
  }));
  const point = intel.forecast.requested_points.findIndex(([id]) => id === 'central');
  for (const model of ['ncep_gfswave016', 'ecmwf_wam']) {
    const hourly = intel.forecast.models[model].data[point].hourly;
    for (const i of [3, 27]) {
      hourly.wave_height[i] = 6;
      hourly.wave_period[i] = 14;
    }
  }
  const page = async (lang = 'en', port = 'morro-bay') =>
    (await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, port, lang, {publicBase: ORIGIN, number: null}, deps)).body;
  for (const lang of ['en', 'es']) {
    const body = await page(lang);
    const lead = body.split('id="today-title"')[1].split('</section>')[0];
    assert.match(lead, lang === 'en' ? /entrance could be dangerous around 3 PM/ : /bocana podría ser peligrosa.*15/);
    assert.match(body, /<dt>(?:Fishing|Pesca)<\/dt><dd>3<small>\/10<\/small>/);
    assert.match(body, /2026-09-29 · 3:00/);
    assert.doesNotMatch(body.split('class="adv-card adv-trip">')[1].split('<section')[0], /Morro Bay coast|Lingcod/);
    assert.doesNotMatch(body, /bar is (open|closed|safe)|barra está (abierta|cerrada|segura)/);
    assert.ok(body.includes('https://www.weather.gov/pqr/allbars'));
  }
  assert.doesNotMatch(await page('en', 'port-san-luis'), /pqr\/allbars|entrance could be dangerous/);
  tide.data_retrieved_at = iso(NOW - 40 * hour);
  const old = await page();
  assert.doesNotMatch(old, /entrance could be dangerous/);
  assert.match(old, /<dt>Fishing<\/dt><dd>6<small>\/10<\/small>/);
  tide.data_retrieved_at = iso(NOW);
  tide.data.station = '9410170';
  assert.doesNotMatch(await page(), /entrance could be dangerous/);
  tide.data.station = '9412110';
  sources['alerts-PZZ645'].data.alerts = [{event: 'Gale Warning'}];
  const warned = await page();
  assert.match(warned, /adv-port-verdict">Skip<\/strong> Today’s forecast includes a gale warning along the coast/);
  assert.match(warned, /data-score-reason="comfort"><strong>Comfort:<\/strong> A gale warning limits comfort/);
  assert.match(warned, /entrance could be dangerous around 3 PM/);
});

dbTest('when local feeds fail the sources still lead to this harbor’s stations', async () => {
  const {db, sql} = seed(), deps = {clock: () => NOW, feeds: async () => null};
  try {
    for (const language of ['en', 'es']) {
      const {body: page} = await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'dana-point', language, {publicBase: ORIGIN, number: null}, deps);
      assert.ok(page.includes('https://marine.weather.gov/MapClick.php?zoneid=PZZ655'));
      const alerts = page.split('id="before-title"')[1].split('</section>')[0];
      assert.match(alerts, /zoneid=PZZ655">(Coast|Costa)</);
      assert.match(alerts, /zoneid=PZZ745">(Offshore|Mar adentro)</);
      assert.doesNotMatch(alerts, /zoneid=PZZ676|zoneid=PZZ740/);
      assert.ok(page.includes(PAGES_COPY[language].noLaterDays));
      const facts = page.split('class="adv-port-facts">')[1].split('</dl>')[0];
      assert.equal((facts.match(/<dd>–<\/dd>/g) ?? []).length, 5, 'only sunrise is known');
      const evidence = page.split('<details class="adv-card adv-evidence">')[1].split('</details>')[0];
      assert.match(evidence, /station_page\.php\?station=46222/);
      assert.match(evidence, /noaatidepredictions\.html\?id=9410660/);
      assert.doesNotMatch(evidence, /9410170|46258|undefined/);
      assert.match(evidence, language === 'es' ? /Consulta la estación/ : /Check the station/);
    }
  } finally { sql.close(); }
});

dbTest('the boat plan pairs a daylight window with an open habitat match and never leads past a warning', async () => {
  const {db, sql} = seed();
  const {deps, air} = planningWeather(NOW);
  const page = async () => (await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', 'en', {publicBase: ORIGIN, number: null}, deps)).body;
  const idea = async () => visible((await page()).split('class="adv-card adv-trip">')[1].split('<section')[0]);
  assert.match(await idea(), /Morro Bay coast, about 1–5 nautical miles from the harbor mouth.*Lingcod.*2:00 PM–4:00 PM.*Check the bar/);
  assert.doesNotMatch(await idea(), /Rockfish|vermilion|Sea Example|full-day/);
  assert.match(await page(), /data-port-run="1,5"/);
  deps.clock = () => NOW + 60000;
  assert.match(await idea(), /2:00 PM–4:00 PM/, 'do not offer a block already underway');
  sql.prepare("UPDATE advisor_rules SET bag_limit=0 WHERE species_key='lingcod'").run();
  assert.doesNotMatch(await idea(), /Lingcod|Rockfish/, 'a reported catch never overrides a season restriction');
  air.hourly.weather_code[1] = 97;
  assert.match(await idea(), /Not today/);
  assert.doesNotMatch(await page(), /data-port-run/);
  assert.doesNotMatch(await idea(), /Morro Bay coast|Strand|hours left|T-Pier|Bluffs/);
  sql.close();
});

dbTest('both pages honor an actual review in Pacific time and reject future or malformed reviews', async () => {
  noCache();
  const {db, sql} = seed(), env = {...ON, DB: db};
  const {editRule} = await import('../server/advisor/admin/rules.ts');
  const at = Date.parse('2026-09-29T01:30:00.000Z'); // Sep 28 at 6:30 pm Pacific.
  const read = async path => visible(await (await get(path, env)).text());
  try {
    pagesDeps.clock = () => at;
    const id = '1'.repeat(32);
    // The private California dataset represents its checked day at midnight UTC.
    sql.prepare(`UPDATE advisor_rules SET id=?, reviewed_at='2026-09-27T00:00:00.000Z', status='review',
      import_origin='ca-rules-2026', updated_by='import-rules' WHERE id='rule-ling'`).run(id);
    assert.match(await read('/ports/morro-bay'), /Lingcod Under review/);
    assert.match(await read('/species/lingcod'), /Lingcod.*Under review.*wildlife\.ca\.gov, checked Sep 27, 2026/);
    const result = await editRule(db, id, {}, 'test', at);
    assert.equal(result.status, 'ok');
    assert.equal(result.rule.reviewed_at, iso(at));
    const port = await read('/ports/morro-bay'), species = await read('/species/lingcod');
    assert.match(port, /Lingcod Open today/);
    assert.match(species, /Reviewed Sep 28, 2026/);
    assert.doesNotMatch(species, /Lingcod Under review/);
    for (const value of [iso(at + 1), '2026-02-30T15:00:00.000Z', iso(at) + 'junk']) {
      sql.prepare('UPDATE advisor_rules SET reviewed_at=? WHERE id=?').run(value, id);
      assert.match(await read('/ports/morro-bay'), /Lingcod Under review/);
      assert.match(await read('/species/lingcod'), /Lingcod Under review/);
    }
  } finally { pagesDeps.clock = () => NOW; sql.close(); }
});

dbTest('unconfirmed seasons share a single notice while each link keeps its own rule status', async () => {
  noCache();
  const {db, sql} = seed();
  try {
    sql.exec("UPDATE advisor_rules SET status='review' WHERE id='rule-ling'");
    for (const lang of ['en', 'es']) {
      const section = (await (await get(`/ports/morro-bay?lang=${lang}`, {...ON, DB: db})).text())
        .split('id="seasons-title"')[1].split('</section>')[0];
      const {ruleState, noSeasons} = PAGES_COPY[lang];
      assert.doesNotMatch(section, /class="adv-state /);
      assert.ok(section.includes(`<strong>${ruleState.review}</strong>`));
      assert.ok(section.includes(noSeasons));
      for (const [fish, status] of [['lingcod', ruleState.review], ['salmon', ruleState.unknown]]) {
        const link = section.split(`href="/species/${fish}`)[1].split('</a>')[0];
        assert.ok(link.includes(`<span class="adv-visually-hidden"> ${status}</span>`));
      }
    }
  } finally { sql.close(); }
});

dbTest('open labels require valid current reviews and a real season range', async () => {
  const {db, sql} = seed();
  const state = async () => (await portSeasons(db, 'morro-bay', ['lingcod'], '2026-09-28', NOW))[0];
  try {
    const set = sql.prepare("UPDATE advisor_rules SET reviewed_at=?, review_due=?, season_open=?, season_close=? WHERE species_key='lingcod'");
    for (const [reviewed, due] of [['2026-09-29', '2026-12-31'], ['2026-02-30', '2026-12-31'], ['2026-09-28', '2026-12-32']]) {
      set.run(reviewed, due, '04-01', '12-31');
      assert.equal(await state(), 'review');
    }
    for (const [open, close] of [['04-31', '12-31'], ['04-01', null], ['04-01', '2026-12-31'], ['2026-11-01', '2026-03-01']]) {
      set.run('2026-09-28', '2026-12-31', open, close);
      assert.equal(await state(), 'unknown');
    }
    set.run('2026-09-28', '2026-12-31', '09-01', '03-01');
    assert.equal(await state(), 'open', 'annual range can cross New Year');
  } finally { sql.close(); }
});


// ---- the pages through the Worker --------------------------------------------------------

dbTest('missing and mixed forecasts get different answers, with warnings first in both languages', async t => {
  const {db, sql} = seed();
  t.after(() => sql.close());
  const {air, sources, deps} = planningWeather(NOW);
  air.hourly.wind_speed_10m[2] = 14;
  air.hourly.wind_gusts_10m[2] = 17;
  for (const language of ['en', 'es']) {
    const lead = async feeds => (await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', language, {publicBase: ORIGIN, number: null}, {...deps, feeds})).body
      .split('id="today-title"')[1].split('</section>')[0];
    const empty = await lead(async () => null);
    assert.match(empty, language === 'en' ? /No forecast available/ : /Sin pronóstico disponible/);
    assert.doesNotMatch(empty, /Maybe|Tal vez/);
    assert.match(empty, /hidden data-port-expired="keep"/, 'daylight scores expire even when there is no forecast');
    assert.ok(empty.includes('https://marine.weather.gov/MapClick.php?zoneid=PZZ645'));
    const mixed = await lead(deps.feeds);
    assert.match(mixed, language === 'en' ? />Maybe</ : />Tal vez</);
    assert.ok(mixed.includes('hidden data-port-expired') && mixed.includes(`href="/ports/morro-bay?lang=${language}"`));
    sources['alerts-PZZ670'].data.alerts = [{event: 'Gale Warning', onset: iso(NOW), ends: iso(NOW + 3600000)}];
    const {body} = await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', language, {publicBase: ORIGIN, number: null}, deps);
    const alerts = body.split('id="before-title"')[1].split('</section>')[0];
    assert.match(alerts, language === 'en' ? /zoneid=PZZ670">Offshore</ : /zoneid=PZZ670">Mar adentro</);
    assert.match(alerts, /zoneid=PZZ645/);
    assert.match(body, /zoneid=PZZ670">PZZ670<\/a>/);
    const later = await lead(deps.feeds);
    assert.match(later, language === 'en' ? />Skip</ : />Mejor no</);
    assert.ok(later.includes('hidden data-port-expired="keep"') && later.includes(`href="/ports/morro-bay?lang=${language}"`));
    const warning = await lead(url => url.endsWith('intelligence.json') ? null : deps.feeds(url));
    assert.match(warning, language === 'en' ? />Skip</ : />Mejor no</);
    assert.match(warning, /hidden data-port-expired="keep"/, 'keep the warning when the hourly outlook expires');
    const gale = language === 'en' ? 'a gale warning offshore' : 'un aviso de galerna mar adentro';
    assert.ok(later.includes(gale) && warning.includes(gale));
    // Both zones can carry the same named event at the same time.
    const coast = sources['alerts-PZZ645'].data;
    const offshore = sources['alerts-PZZ670'].data;
    coast.alerts = [...offshore.alerts];
    const both = (await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', language, {publicBase: ORIGIN, number: null}, deps)).body;
    const reason = both.split('id="today-title"')[1].split('</section>')[0];
    assert.ok(reason.includes(language === 'en' ? 'a gale warning along the coast and offshore' :
      'un aviso de galerna en la costa y mar adentro'));
    for (const zone of ['PZZ645', 'PZZ670']) assert.ok(both.includes(zone + ' · Gale Warning'));
    coast.alerts = [{event: 'Small Craft Advisory', onset: iso(NOW + 600000), headline: 'DO NOT COPY'}];
    const mixedZones = await lead(deps.feeds);
    assert.ok(mixedZones.includes(gale) && mixedZones.includes(language === 'en' ?
      'a small craft advisory along the coast' : 'una advertencia para embarcaciones pequeñas en la costa'));
    assert.doesNotMatch(mixedZones, /DO NOT COPY|in effect now|vigente ahora/);
    // One advisory spans both waters, but the warning is offshore only.
    offshore.alerts.push(...coast.alerts);
    const shared = await lead(deps.feeds);
    assert.ok(shared.includes(gale) && shared.includes(language === 'en' ?
      'a small craft advisory across the area' : 'una advertencia para embarcaciones pequeñas en toda la zona'));
    // Both types cover the same waters. Name the waters just once.
    coast.alerts = [...offshore.alerts];
    const same = await lead(deps.feeds);
    assert.ok(same.includes(language === 'en' ?
      'a gale warning and a small craft advisory along the coast and offshore' :
      'un aviso de galerna y una advertencia para embarcaciones pequeñas en la costa y mar adentro'));
    assert.doesNotMatch(same, /DO NOT COPY/);
    coast.alerts = [];
    offshore.alerts = [{event: 'Gale Watch'}];
    const watch = await lead(deps.feeds);
    assert.ok(watch.includes(language === 'en' ? 'a gale watch offshore' : 'una vigilancia de galerna mar adentro'));
    assert.doesNotMatch(watch, /gale warning|aviso de vientos/i);
    offshore.alerts = [{event: 'Special Marine Warning'}];
    assert.ok((await lead(deps.feeds)).includes(language === 'en' ?
      'a special marine warning offshore' : 'un aviso marítimo especial mar adentro'));
    offshore.alerts = [{event: 'Special Marine Notice'}];
    const other = await lead(deps.feeds);
    assert.ok(other.includes(language === 'en' ? 'a marine alert offshore' : 'una alerta marina mar adentro'));
    offshore.alerts = [];
  }
});

dbTest('a fourth reported fish can be the first one with a current open season', async t => {
  const {db, sql} = seed(), {deps} = planningWeather(NOW);
  t.after(() => sql.close());
  sql.prepare("UPDATE advisor_reports SET counts_json=? WHERE id='r1'").run(
    JSON.stringify(['rockfish', 'salmon', 'halibut'].map(key => ({species_key: key, label: key, kept: 1}))));
  for (const language of ['en', 'es']) {
    const {body: page} = await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', language, {publicBase: ORIGIN, number: null}, deps);
    const caught = page.split('class="adv-port-catches">')[1].split('</div>')[0];
    assert.doesNotMatch(caught, /Lingcod/);
    assert.match(page, language === 'en' ? /Recent verified reports helped/ : /Los reportes recientes verificados sumaron puntos/);
    assert.match(page, language === 'en' ? /Reports 0\.\d/ : /Reportes 0[.,]\d/);
    assert.match(page, /<dt>(?:Fishing|Pesca)<\/dt><dd>6<small>\/10<\/small>/);
    assert.match(page, language === 'en' ? /Lingcod would be worth checking first/ : /Primero averiguaría por Lingcod/);
    const trip = page.split('class="adv-card adv-trip">')[1].split('<section')[0];
    assert.match(trip, language === 'en' ? /Look into Lingcod here/ : /Considera pescar Lingcod aquí/);
  }
});

dbTest('the port page renders conditions and seasons, but reports only species from verified first-party catches', async () => {
  noCache();
  const {db, sql} = seed();
  sql.prepare(`UPDATE advisor_reports SET source='external-fixture', counts_json='[{"label":"EXTERNAL","species_key":"bonito","kept":30}]' WHERE id='r2'`).run();
  sql.prepare(`UPDATE advisor_reports SET counts_json='[{"label":"COPY THIS","species_key":"albacore","kept":7}]' WHERE id='r3'`).run();
  sql.prepare(`UPDATE advisor_reports SET counts_json='[{"label":"OLD","species_key":"yellowtail","kept":99}]' WHERE id='r-old'`).run();
  const response = await get('/ports/morro-bay', {...ON, DB: db});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'text/html; charset=utf-8');
  assert.equal(response.headers.get('Cache-Control'), 'no-cache', 'only the edge keeps it');
  assert.equal(response.headers.get('Content-Language'), 'en');
  const page = await response.text(), text = visible(page);
  assert.match(page, /^<!doctype html>\n<html lang="en"/);
  assert.match(page, /<title>Morro Bay fishing guide · SkipperCast<\/title>/);
  assert.match(page, /<dt>Wind<\/dt><dd>–<\/dd>.*<dt>Swell<\/dt><dd>–<\/dd>/);
  assert.match(page, /<link rel="canonical" href="https:\/\/skippercast.com\/ports\/morro-bay">/);
  assert.match(page, /<link rel="stylesheet" href="\/assets\/tokens.fedcba9876.css">\n<link rel="stylesheet" href="\/assets\/chat.abcdef0123.css">/, 'the v2 tokens first (FE-55)');
  assert.match(page, /<meta name="color-scheme" content="dark">/);
  assert.match(page, /<script type="module" src="\/assets\/chat.0123abcdef.js"><\/script>/);
  assert.match(page, /<body class="adv-page" data-advisor-page="port" data-region="morro-bay">/);
  assert.match(page, /"@type":"Organization"/);
  assert.match(page, /"@type":"BreadcrumbList"/);
  const report = page.match(/<div class="adv-port-catches">([\s\S]*?)<\/div>/)?.[1];
  assert.match(report, /Skippers reported Rockfish and Lingcod on recent trips out of Morro Bay/i);
  assert.doesNotMatch(report, /albacore|bonito|yellowtail|COPY THIS|EXTERNAL|vermilion|45|99|Sep 27/i);
  assert.doesNotMatch(page, /Sea Example|Gray Example|Gull.s Landing|\/boats\/sea-example|script-boat|<script>alert|m-ok\.jpg/);
  assert.match(text, /Should I go\? Skip Today’s forecast includes a small craft advisory along the coast/);
  const strip = page.indexOf('id="highlights-title"');
  assert.ok(strip > page.indexOf('id="today-title"') && strip < page.indexOf('class="adv-port-ratings"'));
  assert.ok(strip < page.indexOf('class="adv-outlook-block"'), 'annual facts stay separate from the expiring forecast');
  assert.match(page.slice(strip), /CDFW · 2025/);
  assert.ok(!page.includes('ports/morro-bay?s=txt'), 'no link back to itself');
  for (const [group, size] of [['hours', 6], ['days', 4]]) {
    const items = page.split('<ul class="adv-port-' + group + '">')[1].split('</ul>')[0];
    const label = group === 'hours' ? /<li class="adv-port-(?:nice|bumpy|rough|unknown)"/g : /<li class="adv-verdict-(?:go|maybe|skip|unknown)"/g;
    assert.equal((items.match(label) ?? []).length, size);
  }
  assert.match(text, /How it’ll feel Expect a rough ride/);

  // Seasons from the rules table: lingcod open, rockfish in review, halibut past due.
  assert.match(page, /href="\/species\/lingcod#rules">Lingcod<\/a> <span class="adv-state adv-state-open">Open today/);
  assert.match(page, /href="\/species\/rockfish#rules">Rockfish<\/a> <span class="adv-state adv-state-review">Under review/);
  assert.match(page, /href="\/species\/halibut#rules">[^<]+<\/a> <span class="adv-state adv-state-review">Under review/);
  assert.match(page, /href="\/species\/salmon#rules">[^<]+<\/a> <span class="adv-state adv-state-unknown">Check the rules/);
  // CTA, QR and the standard disclaimer line.
  assert.match(page, /href="sms:\+18055550123\?&amp;body=What&#39;s%20biting%20out%20of%20Morro%20Bay%3F%20%5Bvia%20web%5D" data-advisor-cta/);
  assert.match(page, /<img class="adv-cta-qr" src="\/qr\/text.svg"/);
  assert.match(text, /Planning aid · not a navigation chart\. Rules change\. Verify with CDFW and NOAA before you fish\./);
  assert.match(page, /<meta property="og:image" content="https:\/\/skippercast.com\/skippercast-preview\.jpg">/, 'the public site image');
  assert.deepEqual(portSpeciesKeys('morro-bay'), ['lingcod', 'rockfish', 'halibut', 'salmon', 'dungeness', 'albacore', 'bluefin']);
});

dbTest('hardening: a pending boat page shows only its name, port, the unverified badge and the note; no booking link, phone, Instagram, landing, reports or photos until verified', async () => {
  noCache();
  const {sql, db} = seed();
  sql.prepare("UPDATE advisor_boats SET booking_url='https://phish.example/login',phone_public='+18055550177',instagram='fake_boat_handle',landing='Sketchy Landing' WHERE id='b-gray'").run();
  sql.prepare(`INSERT INTO advisor_media(id,contact_id,boat_id,kind,mime,bytes,r2_key,sha256,exif_stripped,publish_state,credit,created_at) VALUES('m-wolf','c9','b-gray','image','image/jpeg',100,'advisor/media/c9/m-wolf.jpg','z',1,'approved','Gray Example',?)`).run(iso(NOW - 86400000));
  const response = await get('/boats/gray-example', {...ON, DB: db});
  assert.equal(response.status, 200);
  const page = await response.text(), text = visible(page);
  for (const hidden of ['phish.example', 'tel:', '555-0177', 'fake_boat_handle', 'instagram.com', 'Sketchy Landing', 'm-wolf', 'lings', 'Booking page'])
    assert.ok(!page.includes(hidden) && !text.includes(hidden), `${hidden} is not on a pending boat's page`);
  assert.match(page, /<h1>Gray Example<\/h1>/);
  assert.match(page, /<a href="\/ports\/morro-bay">Morro Bay/);
  assert.match(page, /<span class="adv-badge adv-badge-pending">Not verified yet<\/span>/);
  assert.match(text, /This boat hasn't been confirmed yet\./);
  assert.match(page, /<meta name="robots" content="noindex">/);
  assert.ok(!/og:image/.test(page) || !page.includes('/media/m-wolf'), 'no photo as the share image either');
  const es = await (await get('/boats/gray-example?lang=es', {...ON, DB: db})).text();
  assert.match(visible(es), /Este barco aún no ha sido confirmado\./);
  assert.ok(!es.includes('phish.example'));
  // Never in the sitemap while pending.
  const sitemap = await (await get('/sitemap-advisor.xml', {...ON, DB: db})).text();
  assert.ok(sitemap.includes('/boats/sea-example') && !sitemap.includes('/boats/gray-example'));
  // Once verified, the details show.
  sql.prepare("UPDATE advisor_boats SET status='verified',verified_at=? WHERE id='b-gray'").run(iso(NOW));
  const verified = await (await get('/boats/gray-example', {...ON, DB: db})).text();
  assert.match(verified, /<a href="https:\/\/phish.example\/login" rel="noopener nofollow">Booking page<\/a>/);
  assert.match(verified, /fake_boat_handle/);
});

dbTest('the boat page: verified badge, 30 days of reports, approved photos credited, booking, phone and Instagram; pending is unverified and noindex; rejected is 404', async () => {
  noCache();
  const {db} = seed();
  const sea = await (await get('/boats/sea-example', {...ON, DB: db})).text(), text = visible(sea);
  assert.match(text, /Sea Example Gull's Landing, Morro Bay/);
  assert.match(sea, /<span class="adv-badge adv-badge-verified">Verified boat<\/span>/);
  assert.ok(!sea.includes('name="robots"'), 'a verified boat is indexable');
  assert.match(text, /Sun, Sep 27 edited Full day 22 45 vermilion, 12 lingcod \(2 released\)/);
  assert.ok(!text.includes('99 lingcod'), 'reports older than 30 days are left out');
  assert.match(sea, /<img src="\/media\/m-ok.jpg" alt="Photo from Sea Example" loading="lazy"><figcaption>Photo: Sea Example<\/figcaption>/);
  assert.ok(!sea.includes('m-private'), 'a private photo is never shown');
  assert.match(sea, /<a href="https:\/\/example.com\/book" rel="noopener nofollow">Booking page<\/a>/);
  assert.match(sea, /<a href="tel:\+18055550188">Call \(805\) 555-0188<\/a>/);
  assert.match(sea, /<a href="https:\/\/www.instagram.com\/seaexample_fishing\/" rel="noopener nofollow">Instagram: @seaexample_fishing<\/a>/);
  assert.match(sea, /data-advisor-page="boat" data-region="morro-bay"/);

  const evil = await (await get('/boats/script-boat', {...ON, DB: db})).text();
  assert.ok(!evil.includes(EVIL) && !evil.includes('<script>alert'), 'the <script> name renders inert');
  assert.match(evil, /<h1>&lt;script&gt;alert\(&quot;boat&quot;\)&lt;\/script&gt;<\/h1>/);
  assert.match(evil, /<title>&lt;script&gt;alert\(&quot;boat&quot;\)&lt;\/script&gt;: fish reports · SkipperCast<\/title>/);
  assert.ok(evil.includes('"name":"\\u003cscript\\u003ealert(\\"boat\\")\\u003c/script\\u003e"'), 'JSON-LD escapes it too');

  const wolf = await (await get('/boats/gray-example', {...ON, DB: db})).text();
  assert.match(wolf, /<span class="adv-badge adv-badge-pending">Not verified yet<\/span>/);
  assert.match(wolf, /<meta name="robots" content="noindex">/);
  assert.ok(!/lings/.test(visible(wolf)), 'hardening: a pending boat shows no reports until verified');

  for (const path of ['/boats/gone-boat', '/boats/no-such-boat', '/boats/Bad_Slug!', '/ports/atlantis', '/species/unicorn']) {
    const response = await get(path, {...ON, DB: db});
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('Cache-Control'), 'no-store', path);
    const body = await response.text();
    assert.match(body, /<h1>Page not found<\/h1>/, path);
    assert.match(body, /<meta name="robots" content="noindex">/, path);
  }
});

dbTest('species previews only mention catches that readers can see, with a local rules link when rows are missing', async () => {
  noCache();
  const {db, sql} = seed();
  try {
    for (const lang of ['en', 'es']) {
      const preview = async key => {
        const body = await (await get(`/species/${key}?lang=${lang}`, {PUBLIC_PAGES_ENABLED: 'true', TEXT_ADVISOR_ENABLED: 'true', DB: db})).text();
        const title = body.match(/<title>([^<]+)<\/title>/)[1];
        const desc = body.match(/<meta name="description" content="([^"]+)"/)[1];
        const ld = JSON.parse(body.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)[1]).find(o => o['@type'] === 'WebPage');
        assert.ok(body.includes(`<meta property="og:title" content="${title}">`));
        assert.ok(body.includes(`<meta property="og:description" content="${desc}">`));
        assert.equal(ld.name, title);
        assert.equal(ld.description, desc);
        assert.ok(desc.length <= 155, `${key} ${lang} ${desc.length}: ${desc}`);
        return {body, desc, summary: title + ' ' + desc};
      };
      const recent = /recent catches|capturas recientes/i;
      const noRules = await preview('albacore');
      assert.doesNotMatch(noRules.summary, /current rules|reglas vigentes|recent catches|capturas recientes/i);
      assert.match(noRules.summary, /CDFW/);
      assert.match(noRules.body, /href="https:\/\/wildlife\.ca\.gov\/OceanSportfishMap"/);
      const report = await preview('lingcod');
      assert.match(report.summary, recent);
      assert.match(report.desc, lang === 'es' ? /^El lingcod es un depredador[^.]*cabeza grande[^.]*… Consulta las reglas/ : /^Lingcod are a long-bodied reef predator[^.]*large, sharp teeth\. Check fishing rules/,
        'the rules pointer follows more of the guide’s identification details');
      assert.match(report.body, /href="\/ports\/morro-bay/);
      const review = await preview('rockfish');
      // The English title of a fish with a season status asks the season question instead (season-status.ts).
      assert.match(review.summary, lang === 'es' ? recent : /^Rockfish season: open or closed\?/);
      assert.doesNotMatch(review.summary, /current rules|reglas vigentes/i);
      const rulesOnly = await preview('halibut');
      assert.doesNotMatch(rulesOnly.summary, recent);
      assert.match(rulesOnly.body, /Under review|En revisión/);
    }
  } finally { sql.close(); }
});

dbTest('species showing zero take, a future rules review or only excluded catch sources pass no false availability signal', async () => {
  noCache();
  const {db, sql} = seed();
  try {
    sql.exec(`UPDATE advisor_rules SET reviewed_at='2027-02-14', bag_limit=0 WHERE species_key='lingcod';
      UPDATE advisor_reports SET source='external' WHERE report_date>='2026-09-26'`);
    const read = async () => (await get('/species/lingcod', {PUBLIC_PAGES_ENABLED: 'true', TEXT_ADVISOR_ENABLED: 'true', DB: db})).text();
    const page = await read();
    assert.match(visible(page), /Lingcod Under review/);
    assert.match(visible(page), /Season No take/);
    assert.doesNotMatch(page, /Reviewed Feb 14|Apr 1 to Dec 31|href="\/ports\//);
    assert.match(visible(page), /No recent verified skipper reports/);
    sql.exec(`UPDATE advisor_reports SET source='count-board', counts_json='[{"species_key":"lingcod","label":"RAW PRIVATE LABEL","released":2}]' WHERE id='r1'`);
    const released = await read();
    assert.match(released, /href="\/ports\/morro-bay"/);
    assert.doesNotMatch(released, /RAW PRIVATE LABEL|b-sea|r1\.jpg/);
  } finally { sql.close(); }
});

dbTest('a species rule under review keeps its source but cannot suggest a date or limit', async t => {
  noCache();
  const {db, sql} = seed(), env = {PUBLIC_PAGES_ENABLED: 'true', TEXT_ADVISOR_ENABLED: 'true', DB: db};
  t.after(() => sql.close());
  const read = async lang => (await (await get('/species/lingcod?lang=' + lang, env)).text())
    .split('id="rules"')[1].split('</section>')[0];
  sql.exec(`UPDATE advisor_rules SET size_min_in=71, size_max_in=82, bag_limit=43, depth_limit_ft=193,
    bag_notes='Sample bag', area_notes='Sample area', gear_notes='Sample gear' WHERE id='rule-ling'`);
  const update = sql.prepare('UPDATE advisor_rules SET status=?,review_due=?,reviewed_at=? WHERE id=?');
  for (const lang of ['en', 'es']) {
    const current = await read(lang);
    assert.match(visible(current), /71.*82.*43.*Sample bag.*193.*Sample area.*Sample gear/);
    for (const [status, due, reviewed] of [
      ['review', '2027-06-01', '2026-06-01'], ['active', '2026-09-27', '2026-06-01'],
      ['active', '2027-02-30', '2026-06-01'], ['active', '2027-06-01', '2026-10-01'],
    ]) {
      update.run(status, due, reviewed, 'rule-ling');
      const card = await read(lang);
      assert.match(card, /Under review|En revisión/);
      assert.match(card, /href="https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations"/);
      assert.equal(/Reviewed|Revisada/.test(card), reviewed === '2026-06-01');
      assert.doesNotMatch(visible(card), /71|82|43|193|Sample|Apr|abr|Dec|dic/);
    }
    update.run('active', '2027-06-01', '2026-06-01', 'rule-ling');
    assert.equal(await read(lang), current);
  }
});

dbTest('an unconfirmed rule with both dates missing explains the gap without suggesting a limit', async t => {
  noCache();
  const {db, sql} = seed(), env = {PUBLIC_PAGES_ENABLED: 'true', TEXT_ADVISOR_ENABLED: 'true', DB: db};
  t.after(() => sql.close());
  sql.exec(`UPDATE advisor_rules SET season_open=NULL, season_close=NULL, reviewed_at='2026-06-01',
    size_min_in=71, gear_notes='Unverified gear' WHERE id='rule-ling'`);
  const update = sql.prepare("UPDATE advisor_rules SET status=?, review_due=?, bag_limit=? WHERE id='rule-ling'");
  for (const lang of ['en', 'es']) {
    const card = async () => visible((await (await get('/species/lingcod?lang=' + lang, env)).text())
      .split('id="rules"')[1].split('</section>')[0]);
    const missing = lang === 'en' ? /No season dates on file/ : /Sin fechas de temporada registradas/;
    for (const [status, due] of [['review', '2027-06-01'], ['active', '2026-09-27']]) {
      update.run(status, due, 43);
      const stale = await card();
      assert.match(stale, lang === 'en' ? /Under review/ : /En revisión/);
      assert.match(stale, missing);
      assert.doesNotMatch(stale, /71|43|Unverified gear/);
    }
    update.run('review', '2027-06-01', 0);
    const release = await card();
    assert.match(release, lang === 'en' ? /No take/ : /Prohibido quedarse/);
    assert.doesNotMatch(release, missing);
  }
});

dbTest('many group rules cannot displace species-specific or later-area sources', async () => {
  noCache();
  const {db, sql} = advisorDatabase(), env = {...ON, DB: db};
  const {datasetRows, DATASET_ORIGIN, rulesSql} = await import('../scripts/advisor/import-rules.mjs');
  const entry = (key, jurisdiction = 'california-central') => ({
    region: '*', jurisdiction, species_key: key, species_label: key, bag_limit: 0, checked: '2026-09-25',
    source_name: 'Synthetic reference', source_url: 'https://example.invalid/' + key + '/' + jurisdiction,
  });
  const input = [...Array.from({length: 81}, () => entry('rockfish')), entry('vermilion'),
    entry('rockfish', 'california-northern'), entry('yelloweye')];
  try {
    sql.exec(rulesSql(datasetRows(NOW, input.map((r, id) => ({...r, id}))), {origin: DATASET_ORIGIN}));
    for (const lang of ['en', 'es']) {
      const card = async key => (await (await get(`/species/${key}?lang=${lang}`, env)).text()).split('id="rules"')[1].split('</section>')[0];
      const sub = await card('vermilion'), protectedFish = await card('yelloweye');
      assert.ok(sub.includes(entry('vermilion').source_url));
      assert.ok(sub.includes(entry('rockfish', 'california-northern').source_url));
      assert.ok(!sub.includes(entry('rockfish').source_url));
      assert.ok(protectedFish.includes(entry('yelloweye').source_url));
      assert.doesNotMatch(protectedFish, /example\.invalid\/rockfish/);
    }
  } finally { sql.close(); }
});

dbTest('pending California imports share dated links and keep provisional numbers and notes off the page', async () => {
  noCache();
  const {db, sql} = advisorDatabase(), env = {...ON, DB: db};
  const {datasetRows, DATASET_ORIGIN, rulesSql} = await import('../scripts/advisor/import-rules.mjs');
  const row = {region: '*', jurisdiction: 'california-central', species_key: 'lingcod', species_label: 'Draft wording',
    size_min_in: 77, bag_limit: 58, depth_limit_ft: 191, gear_notes: 'Unconfirmed gear instructions',
    checked: '2026-09-25', source_name: 'Synthetic reference', source_url: 'https://example.invalid/check'};
  const input = [row, {...row, jurisdiction: 'california-northern'}, {...row, checked: '2026-09-27'}];
  const rows = datasetRows(NOW, input.map((r, id) => ({...r, id})));
  try {
    sql.exec(rulesSql(rows, {origin: DATASET_ORIGIN}));
    const card = async lang => (await (await get('/species/lingcod?lang=' + lang, env)).text()).split('id="rules"')[1].split('</section>')[0];
    for (const lang of ['en', 'es']) {
      const body = await card(lang);
      assert.equal(body.split('https://example.invalid/check').length - 1, 2, 'one link for each source day');
      assert.match(body, /Under review|En revisión/);
      assert.match(body, /wildlife\.ca\.gov\/OceanSportfishMap/);
      assert.ok(body.includes('Central') && body.includes('Northern') && body.includes('25') && body.includes('27'));
      assert.ok(body.includes(lang === 'en' ? 'example.invalid, checked' : 'example.invalid, revisado el'));
      assert.doesNotMatch(body, /Draft wording|Unconfirmed gear|77|58|191/);
    }
    const {editRule} = await import('../server/advisor/admin/rules.ts');
    assert.equal((await editRule(db, rows[0].id, {species_label: 'Confirmed entry', size_min_in: 21, gear_notes: null}, 'test', NOW)).status, 'ok');
    const mixed = await card('en');
    assert.match(visible(mixed), /Confirmed entry Minimum size 21 in/);
    assert.match(mixed, /Under review/);
    assert.doesNotMatch(mixed, /Draft wording|Unconfirmed gear/);
  } finally { sql.close(); }
});

dbTest('the species page: names, cues and look-alikes, the rules card at #rules with source and reviewed date, stale rows under review, recent catches, method notes', async () => {
  noCache();
  const {db} = seed();
  const ling = await (await get('/species/lingcod', {...ON, DB: db})).text(), text = visible(ling);
  assert.doesNotMatch(text, /English: Lingcod|Spanish: Lingcod/, 'one name in both languages is not repeated');
  assert.match(visible(await (await get('/species/rockfish', {...ON, DB: db})).text()), /English: Rockfish · Spanish: Rocotes/);
  assert.match(text, /huge head and mouth with large, sharp teeth/);
  assert.match(ling, /<a href="\/species\/cabezon">Cabezon<\/a>/);
  assert.match(ling, /<section class="adv-card" id="rules"/);
  assert.match(text, /Lingcod Minimum size 22 in Daily bag 2 per angler Season Apr 1 to Dec 31 Source CDFW Ocean Sport Fishing Regulations Reviewed Jun 1, 2026/);
  assert.match(ling, /<a href="https:\/\/wildlife.ca.gov\/Fishing\/Ocean\/Regulations" rel="noopener">/);
  assert.ok(!ling.includes('Under review'), 'an active, current rule is not under review');
  const sightings = ling.match(/<section class="adv-card" aria-labelledby="catches-title">([\s\S]*?)<\/section>/)[1];
  assert.equal(sightings.match(/href="\/ports\/morro-bay"/g)?.length, 1, 'one port across two reporting days');
  assert.doesNotMatch(sightings, /<table|Kept|Released|Boats|Sep 2[567]|Sea Example|Gull|12|45|vermilion/);
  assert.match(sightings, /verified skipper reports/i);
  const es = await (await get('/species/lingcod?lang=es', {...ON, DB: db})).text();
  assert.match(es, /href="\/ports\/morro-bay\?lang=es">Morro Bay/);
  assert.match(text, /How it is fished/);

  const rock = visible(await (await get('/species/rockfish', {...ON, DB: db})).text());
  assert.match(rock, /Rockfish \(RCG complex\) Under review This rule is due for review\. Check the source before you keep a fish\./);
  const vermilion = visible(await (await get('/species/vermilion', {...ON, DB: db})).text());
  assert.match(vermilion, /Group rule: Rockfish \(RCG complex\) Under review/, 'a sub-species shows its group\'s row');
  assert.match(vermilion, /Recent catches, last 14 days Morro Bay/, 'an exact vermilion label under rockfish links the port');
  const halibut = visible(await (await get('/species/halibut', {...ON, DB: db})).text());
  assert.match(halibut, /California halibut Under review/, 'past its review_due date is stale');

  // A synonym moves to the page key.
  const moved = await get('/species/california-halibut?lang=es', {...ON, DB: db});
  assert.equal(moved.status, 301);
  assert.equal(moved.headers.get('Location'), '/species/halibut?lang=es');
  assert.equal(speciesPageKey('LINGCOD'), 'lingcod');
  assert.equal(speciesPageKey('unicorn'), null);
});

dbTest('catch summaries read the port and date window and skip damaged records', async t => {
  const {db, sql} = seed();
  t.after(() => sql.close());
  const {pageCatches} = await import('../server/advisor/pages/public-catches.ts');
  const reads = t.mock.method(db, 'prepare');
  const recent = () => pageCatches(db, ['morro-bay'], '2026-09-15', '2026-09-28', NOW);
  sql.exec(`UPDATE advisor_reports SET counts_json='not JSON' WHERE id='r1';
    UPDATE advisor_reports SET counts_json='[null,"text",{"label":"lingcod","species_key":"lingcod","kept":"1"}]' WHERE id='r2'`);
  assert.deepEqual(await recent(), []);
  const query = reads.mock.calls[0].arguments[0];
  const today = '2026-09-28';
  const plan = sql.prepare('EXPLAIN QUERY PLAN ' + query).all(today, '["morro-bay"]', '2026-09-15', today, today, today, iso(NOW));
  assert.ok(plan.some(row => row.detail.includes('report_port_date')), 'use the existing port and date index');

  // Match countLines: only string labels take a place, including empty
  // counts and protected releases. The thirteenth label is outside the list.
  const malformed = Array(12).fill(null).concat('bad', {}, {label: 42});
  const empty = Array(10).fill({label: 'unused', species_key: 'rockfish', kept: 0});
  sql.prepare("UPDATE advisor_reports SET counts_json=? WHERE id='r1'").run(JSON.stringify([
    ...malformed, ...empty, {label: 'yelloweye', species_key: 'rockfish', released: 1},
    {label: 'lingcod', species_key: 'lingcod', kept: 2345},
    {label: 'halibut', species_key: 'halibut', kept: 1},
  ]));
  assert.deepEqual(await recent(), [{port: 'morro-bay', key: 'lingcod', exact: 'lingcod', age: 1}]);
  const page = (await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', 'en', {publicBase: ORIGIN, number: null}, planningWeather(NOW).deps)).body;
  assert.match(page, /Skippers reported Lingcod/);
  assert.match(page, /<dt>Fishing<\/dt><dd>6<small>\/10<\/small>/);
  assert.doesNotMatch(visible(page), /2345|yelloweye|unused/);
});

dbTest('protected releases cannot turn into a group catch, a fishing score or a port link', async () => {
  noCache();
  const {sql, db} = seed(), {deps} = planningWeather(NOW);
  try {
    sql.prepare("UPDATE advisor_rules SET status='active' WHERE id='rule-rock'").run();
    const lines = ['yelloweye rockfish', 'quillback', 'cowcod', 'bronzespotted rockfish', 'ojo amarillo'].map(label =>
      ({label, species_key: speciesKeyFor(label), released: 1}));
    assert.ok(lines.every(c => c.species_key === 'rockfish'), 'intake files them under their parent');
    lines.push({species_key: 'yelloweye', label: 'unrecognized', released: 1});
    sql.prepare("UPDATE advisor_reports SET counts_json=? WHERE verified=1").run(JSON.stringify(lines));
    const page = async () => (await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', 'en', {publicBase: ORIGIN, number: null}, deps)).body;
    const content = await page();
    assert.match(content, /No recent verified catches/);
    assert.doesNotMatch(visible(content), /Recent verified reports helped/, 'a protected release cannot earn a report bonus');
    sql.prepare("UPDATE advisor_reports SET counts_json='[]' WHERE verified=1").run();
    assert.equal(await page(), content, 'the complete private view matches the no-report case');
    const group = async () => (await get('/species/rockfish', {DB: db, TEXT_ADVISOR_ENABLED: 'true'})).text();
    assert.doesNotMatch(await group(), /href="\/ports\/morro-bay"/);
    sql.prepare("UPDATE advisor_reports SET counts_json=? WHERE id='r2'").run(
      JSON.stringify([{species_key: 'rockfish', label: 'colorados', released: 2}]));
    assert.match(await page(), /Skippers reported Rockfish/);
    assert.match(await group(), /href="\/ports\/morro-bay"/);
  } finally { sql.close(); }
});

dbTest('the port and species pages use the publication and correction available at the page clock', async t => {
  noCache();
  const {sql, db} = seed();
  t.after(() => sql.close());
  const env = {DB: db, PUBLIC_PAGES_ENABLED: 'true', TEXT_ADVISOR_ENABLED: 'true'};
  const change = sql.prepare("UPDATE advisor_reports SET published_at=?,updated_at=? WHERE id='r1'");
  const earlier = iso(NOW - 1), later = iso(NOW + 1), at = iso(NOW);
  for (const [published, edited, eligible] of [
    [earlier, earlier, true], [earlier, later, false], [later, earlier, false],
    [at, at, true], [null, earlier, false], [earlier, 'bad clock', false],
    [earlier, '2026-02-30T00:00:00.000Z', false], ['2026-09-28', at, false],
    [earlier, '2026-09-28', false], ['2026-09-27', '2026-09-27', true], ['2026-09-28 18:00:00', at, true],
  ]) {
    change.run(published, edited);
    const port = await (await get('/ports/morro-bay', env)).text();
    const fish = await (await get('/species/rockfish', env)).text();
    assert.equal(port.includes('Skippers reported Rockfish'), eligible, 'port ' + edited);
    assert.equal(fish.includes('href="/ports/morro-bay"'), eligible, 'fish ' + edited);
    assert.match(port, /Skippers reported [^.]*Lingcod/, 'the other eligible report stays visible');
  }
  sql.prepare("UPDATE advisor_reports SET report_date='2026-09-27',updated_at=? WHERE id='r2'").run(later);
  const page = await (await get('/ports/morro-bay', env)).text();
  assert.match(page, /Skippers reported Rockfish and Lingcod/, 'a future duplicate cannot move Lingcod first');
});

dbTest('empty newer reports cannot hide older local catches', async () => {
  const {db, sql} = seed(), {deps} = planningWeather(NOW);
  try {
    const boat = sql.prepare(`INSERT INTO advisor_boats(id,slug,name,port,region,status,created_at,updated_at)
      SELECT ?,?,name,port,region,status,created_at,updated_at FROM advisor_boats WHERE id='b-sea'`);
    const report = sql.prepare(`INSERT INTO advisor_reports(id,boat_id,port,region,report_date,counts_json,source,status,verified,created_at,updated_at)
      SELECT ?,?,port,region,'2026-09-28','[]',source,status,verified,created_at,updated_at FROM advisor_reports WHERE id='r1'`);
    for (let i = 0; i < 61; i++) {
      boat.run('b'+i, 'test-'+i);
      report.run('copy'+i, 'b'+i);
    }
    const {body: page} = await portPage({DB: db, PUBLIC_PAGES_ENABLED: 'true'}, 'morro-bay', 'en', {publicBase: ORIGIN, number: null}, deps);
    assert.match(page, /Skippers reported Rockfish and Lingcod/);
  } finally { sql.close(); }
});

test('missing survey months use a disclosed wider area or mixed fish, never zero', () => {
  const {districts} = read('../catalog/advisor/fishing-months.json');
  const ids = read('../catalog/home-ports.json').ports.map(port => port.id);
  assert.deepEqual(districts.flatMap(d => d.ports).sort(), ids.sort());
  for (const id of ids) for (const shore of [true, false]) for (let m = 1; m <= 12; m++) {
    const {points} = fishingSeason('2026-' + String(m).padStart(2, '0') + '-01', undefined, id, shore);
    assert.ok(points > 0 && points <= 7);
  }
  const jan = '2026-01-10';
  assert.equal(fishingSeason(jan, 'lingcod', 'morro-bay').district, 'Central');
  assert.deepEqual(fishingSeason(jan, 'lingcod', 'noyo-harbor'), {points: 2, area: 'north', district: null, target: 'lingcod'});
  assert.equal(fishingSeason(jan, 'lingcod', 'noyo-harbor', true).target, undefined);
  assert.equal(fishingSeason(jan, 'dungeness').target, undefined);
  assert.equal(fishingSeason('2026-08-10', 'lingcod', 'shelter-cove').district, 'Wine');
});

dbTest('release reminders replace conflicting group limits, fishing methods and catch locations in both languages', async () => {
  noCache();
  const {db, sql} = seed();
  const reports = ['bronzespotted', 'cowcod', 'quillback', 'yelloweye'];
  sql.prepare("UPDATE advisor_rules SET status='active' WHERE species_key='rockfish'").run();
  sql.prepare("UPDATE advisor_reports SET counts_json=? WHERE id='r1'").run(
    JSON.stringify(reports.map(key => ({species_key: key, label: key, kept: null, released: 1}))));
  const page = async (key, lang = 'en') => {
    const response = await get(`/species/${key}?lang=${lang}`, {PUBLIC_PAGES_ENABLED: 'true', TEXT_ADVISOR_ENABLED: 'true', DB: db});
    assert.equal(response.status, 200);
    return response.text();
  };
  for (const key of reports) for (const language of ['en', 'es']) {
    const body = await page(key, language);
    assert.match(body, /id="id-title"/);
    assert.match(body, /id="rules"/);
    assert.ok(body.indexOf('id="rules"') < body.indexOf('id="about-title"'));
    assert.equal(body.match(/id="rules"/g)?.length, 1);
    assert.match(visible(body), language === 'es' ? /suéltala/ : /Don’t target or keep/);
    assert.match(visible(body), /(?:Perspectiva de pesca|Fishing outlook) · 0\/10/);
    assert.doesNotMatch(body, /RecFIN/);
    assert.match(body, /href="https:\/\/wildlife.ca.gov\/Fishing\/Ocean\/Regulations\/Groundfish-Summary"/);
    assert.doesNotMatch(body, /strategy-title|catches-title|href="\/ports\/|RCG complex|dropper-loop|recent catches|capturas recientes/i);
  }
  assert.match(await page('canary'), /strategy-title/, 'the canary sublimit is not a release flag');
  sql.prepare("UPDATE advisor_rules SET species_key='cowcod', species_label='Cowcod', bag_limit=0 WHERE id='rule-ling'").run();
  assert.match(visible(await page('cowcod')), /No take/);
  sql.prepare("UPDATE advisor_rules SET bag_limit=3 WHERE id='rule-ling'").run();
  assert.doesNotMatch(visible(await page('cowcod')), /3 per angler/);
  sql.close();
});

dbTest('the rules card preserves annual leap days and withholds malformed ranges', async () => {
  noCache();
  const {sql, db} = seed();
  const card = async (start, end) => {
    sql.prepare("UPDATE advisor_rules SET season_open=?, season_close=? WHERE id='rule-ling'").run(start, end);
    const response = await get('/species/lingcod', {...ON, DB: db});
    assert.equal(response.status, 200);
    return visible((await response.text()).split('id="rules"')[1].split('</section>')[0]);
  };
  assert.match(await card('02-29', '03-31'), /Feb 29 to Mar 31/);
  assert.match(await card('11-01', '02-01'), /Nov 1 to Feb 1/);
  assert.match(await card('2026-10-20', '2027-01-31'), /Oct 20, 2026 to Jan 31, 2027/);
  for (const pair of [['02-30', '07-01'], ['04-01', '2026-10-31'], ['13-30', '01-31'], ['2026-10-01', '2026-04-01']]) {
    assert.match(await card(...pair), /Under review.*No season dates on file/);
  }
  sql.close();
});

dbTest('static fishing tips never announce an opener or replace the dated gear and bag rules', async () => {
  noCache();
  const {sql, db} = seed();
  for (const key of ['lobster', 'sheephead', 'white-seabass', 'whitefish', 'salmon', 'pacific-halibut', 'dungeness']) {
    const body = await (await get(`/species/${key}`, {...ON, DB: db})).text();
    const tips = visible(body.split('id="strategy-title"')[1].split('</section>')[0]);
    assert.doesNotMatch(tips, /next scheduled opening|one-fish limit|year-round legal|reviewed 2026|one rod per angler|no more than two|trap with required|not lawful recreational/i, key);
    assert.match(tips, /SkipperCast reviewed the boat guide/, key);
  }
  sql.close();
});

dbTest('Spanish by ?lang=es or Accept-Language, with its own cache entry', async () => {
  const store = fakeCache();
  try {
    const {db} = seed();
    const es = await get('/ports/morro-bay?lang=es', {...ON, DB: db});
    assert.equal(es.headers.get('Content-Language'), 'es');
    const page = await es.text(), text = visible(page);
    assert.match(page, /<html lang="es"/);
    assert.match(page, /<link rel="canonical" href="https:\/\/skippercast.com\/ports\/morro-bay\?lang=es">/);
    assert.match(text, /Guía de pesca en Morro Bay/);
    assert.match(page, /<meta property="og:description" content="[^"]*pronóstico marino de NOAA/);
    assert.match(text, /Capitanes reportaron Rocotes y Lingcod/);
    assert.match(text, /Ayuda para planear · no es una carta náutica\./);
    assert.match(page, /body=%C2%BFQu%C3%A9%20est%C3%A1%20picando%20en%20Morro%20Bay%3F%20%5Bvia%20web%5D/);
    const byHeader = await get('/ports/morro-bay', {...ON, DB: db}, {'Accept-Language': 'es-MX,es;q=0.9'});
    assert.equal(byHeader.headers.get('X-SC-Cache'), 'hit', 'the same Spanish page from the cache');
    assert.equal(byHeader.headers.get('Content-Language'), 'es');
    const en = await get('/ports/morro-bay', {...ON, DB: db}, {'Accept-Language': 'en-US'});
    assert.equal(en.headers.get('X-SC-Cache'), 'miss', 'English is another entry');
    assert.equal(en.headers.get('Content-Language'), 'en');
    assert.equal(store.size, 2);
    const species = visible(await (await get('/species/lingcod?lang=es', {...ON, DB: db})).text());
    assert.match(species, /cabeza y boca enormes con dientes grandes y filosos/);
    assert.match(species, /Talla mínima 22 pulg/);
    assert.match(species, /Las notas de pesca están en inglés\./);
    const boat = visible(await (await get('/boats/sea-example?lang=es', {...ON, DB: db})).text());
    assert.match(boat, /Barco verificado/);
    assert.match(boat, /dom 27 de sep editado Día completo 22 45 vermilion, 12 lingcod \(2 liberados\)/);
  } finally { noCache(); }
});

dbTest('the cache key carries the build, the pages version and the language; a bump (publish, edit, verification) is a miss', async () => {
  const store = fakeCache();
  try {
    const {sql, db} = seed();
    const url = new URL(`${ORIGIN}/boats/sea-example?s=txt&utm=x`);
    assert.equal(pageCacheKey(url, 'en', '0').url, `${ORIGIN}/boats/sea-example?lang=en&sc-build=0123456789%3A0`);
    assert.equal(pageCacheKey(url, 'es', '7').url, `${ORIGIN}/boats/sea-example?lang=es&sc-build=0123456789%3A7`);
    const first = await get('/boats/sea-example?s=txt', {...ON, DB: db});
    assert.equal(first.headers.get('X-SC-Cache'), 'miss');
    const again = await get('/boats/sea-example?s=ig', {...ON, DB: db});
    assert.equal(again.headers.get('X-SC-Cache'), 'hit', 'the source parameter is not part of the key');
    sql.prepare("UPDATE advisor_boats SET name='Sea Example II' WHERE id='b-sea'").run();
    assert.match(await (await get('/boats/sea-example', {...ON, DB: db})).text(), /<h1>Sea Example<\/h1>/, 'cached until the version moves');
    await bumpPagesVersion(db, NOW);
    const fresh = await get('/boats/sea-example', {...ON, DB: db});
    assert.equal(fresh.headers.get('X-SC-Cache'), 'miss');
    assert.match(await fresh.text(), /<h1>Sea Example II<\/h1>/);
    assert.ok([...store.keys()].some(k => k.includes('sc-build=0123456789%3A1%3A')), 'stored under the new version');
    const missing = await get('/boats/nope', {...ON, DB: db});
    assert.equal(missing.status, 404);
    assert.ok(![...store.keys()].some(k => k.includes('/boats/nope')), '404s are not cached');
  } finally { noCache(); }
});

dbTest('no page says a percentage or "hotspot": every species page, the ports and the boats', async () => {
  noCache();
  const {db} = seed();
  const paths = [...SPECIES_PAGE_KEYS.map(k => `/species/${k}`), '/ports/morro-bay', '/ports/port-san-luis', '/boats/sea-example', '/boats/gray-example'];
  for (const path of paths) for (const q of ['', '?lang=es']) {
    const response = await get(path + q, {...ON, DB: db});
    assert.equal(response.status, 200, path + q);
    const text = visible(await response.text());
    assert.doesNotMatch(text, /%/, `${path}${q} has a percentage`);
    assert.doesNotMatch(text, /hot ?spot/i, `${path}${q} says hotspot`);
    if (path.startsWith('/species/')) {
      // A guide fish has no boat survey months of its own, so its page carries no score (tests/test_species_guides.mjs).
      const score = q ? /Perspectiva de pesca · [0-7]\/10/ : /Fishing outlook · [0-7]\/10/;
      if (Object.hasOwn(SPECIES_GUIDES, path.split('/').at(-1))) assert.doesNotMatch(text, score, path + q); else assert.match(text, score, path + q);
      if (path.endsWith('/dungeness')) assert.match(text, q ? /Usamos varias especies/ : /use a mix of fish/);
      if (path.endsWith('/lingcod')) assert.match(text, /RecFIN CTE001/);
    }
  }
});

dbTest('the advisor-only sitemap lists every advisor species and verified boats but no port details; robots.txt names it while the advisor is on', async () => {
  noCache();
  const {db} = seed();
  const response = await get('/sitemap-advisor.xml', {...ON, DB: db});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'application/xml; charset=utf-8');
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=3600');
  const xml = await response.text();
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1].replace(ORIGIN, ''));
  assert.deepEqual(locs.filter(l => l.startsWith('/ports/')), [], 'the port indexing switch is off');
  assert.equal(locs.filter(l => l.startsWith('/species/')).length, SPECIES_PAGE_KEYS.length + 1, 'and what is in season');
  assert.deepEqual(locs.filter(l => l.startsWith('/boats/')), ['/boats/script-boat', '/boats/sea-example'], 'verified boats only');
  assert.match(xml, /<loc>https:\/\/skippercast.com\/boats\/sea-example<\/loc>\n    <lastmod>2026-09-27<\/lastmod>/);
  assert.match(xml, /hreflang="es" href="https:\/\/skippercast.com\/species\/lingcod\?lang=es"/);

  const robots = await get('/robots.txt', {...ON, DB: db});
  assert.equal(robots.status, 200);
  assert.equal(await robots.text(), 'User-agent: *\nAllow: /\n\nSitemap: https://skippercast.com/sitemap.xml\nSitemap: https://skippercast.com/sitemap-advisor.xml\n');
  assert.equal((await get('/robots.txt', {DB: db})).status, 299, 'dark: robots.txt is the static site\'s, as before');
  // AGE-3645: dark, the eight species answer pages (server/species-answers.ts, /species/lingcod among them) answer instead; any other species stays gated.
  for (const path of ['/sitemap-advisor.xml', '/ports/morro-bay', '/species/vermilion', '/boats/sea-example']) assert.equal((await get(path, {DB: db})).status, 404, `${path} is gated`);
  assert.equal((await get('/ports/morro-bay', ON)).status, 503, 'no D1');
});

dbTest('P2: robots.txt follows the advisor sitemap\'s gate: preview alone keeps the static file; public pages on, or a blank invite, name both sitemaps', async () => {
  noCache();
  const {db} = seed();
  const preview = {...ON, DB: db, ADVISOR_WEB_INVITE: 'preview-invite-code-0001'};
  const both = 'User-agent: *\nAllow: /\n\nSitemap: https://skippercast.com/sitemap.xml\nSitemap: https://skippercast.com/sitemap-advisor.xml\n';
  const alone = await get('/robots.txt', preview);
  assert.equal(alone.status, 299, 'preview alone: the static robots.txt, as with the advisor off');
  assert.equal(await alone.text(), '/robots.txt');
  assert.equal((await get('/sitemap-advisor.xml', preview)).status, 404, 'and the advisor sitemap stays dark');
  for (const env of [{...preview, PUBLIC_PAGES_ENABLED: 'true'}, {...preview, ADVISOR_WEB_INVITE: '  '}, {DB: db, PUBLIC_PAGES_ENABLED: 'true'}]) {
    const robots = await get('/robots.txt', env);
    assert.equal(robots.status, 200, JSON.stringify(Object.keys(env)));
    assert.equal(await robots.text(), both);
    assert.equal((await get('/sitemap-advisor.xml', env)).status, 200, 'the sitemap it names answers');
  }
});

// AGE-6621: a skipper's reply links to the boat page, so it opens with texting. People find the number on these pages, and
// Twilio's reviewers look for the consent line beside it. The private web chat is never offered.
dbTest('ADVISOR_TEXTING_OPEN: pages offer the number with the consent line, never the chat, under their own cache key', async () => {
  noCache();
  const {db} = seed();
  const {flagsVersion} = await import('../server/routes/advisor.ts');
  const held = {...ON, DB: db, ADVISOR_WEB_INVITE: 'preview-invite-code-0001'}, open = {...held, ADVISOR_TEXTING_OPEN: 'true'};
  assert.equal((await get('/boats/sea-example', held)).status, 404);
  const response = await get('/boats/sea-example', open), page = await response.text();
  assert.equal(response.status, 200); assert.match(page, /Verified boat/);
  const pub = {...open, PUBLIC_PAGES_ENABLED: 'true'};
  // The port page has its own switch: no link to a 404.
  assert.ok(!page.includes('href="/ports/')); assert.equal((await get('/ports/morro-bay', open)).status, 404);
  assert.match(await (await get('/boats/sea-example', pub)).text(), /href="\/ports\/morro-bay"/);
  for (const [path, env] of [['/boats/sea-example', open], ['/ports/morro-bay', pub]]) {
    const html = await (await get(path, env)).text(), es = path.endsWith('lang=es');
    assert.match(html, /<a class="adv-button" href="sms:\+\d{11}\?&amp;body=[^"]+" data-advisor-cta>/, path);
    assert.match(html, /src="\/qr\/text.svg"/, path);
    assert.match(html, es ? /La frecuencia de mensajes varía\. Pueden aplicarse tarifas de mensajes y datos\. Responde STOP para darte de baja, AYUDA para ayuda\./
      : /Msg frequency varies\. Msg &amp; data rates may apply\. Reply STOP to opt out, HELP for help\./, path);
    assert.match(html, /18[^<]*<a href="\/terms.html">[^<]+<\/a> · <a href="\/privacy.html">/, path);
    for (const chat of ['/chat.html', 'advisor-chat']) assert.ok(!html.includes(chat), `${path}: ${chat}`);
  }
  // Held, open with no number set, or replies off: no button, because nobody would answer.
  const silent = {...pub, ADVISOR_REPLIES_ENABLED: 'false'};
  for (const env of [{...pub, ADVISOR_TEXTING_OPEN: ''}, {...pub, ADVISOR_NUMBER: ''}, silent]) assert.ok(!(await (await get('/ports/morro-bay', env)).text()).includes('adv-cta'));
  assert.ok((await (await get('/boats/sea-example', {...ON, DB: db})).text()).includes('advisor-chat'), 'control: the open chat is offered');
  const fleet = {FLEET_ENABLED: 'true'};
  assert.equal(new Set([held, open, silent, pub, {...ON, DB: db}].map(env => flagsVersion({...env, ...fleet}, 'v'))).size, 5, 'a flipped switch never serves the other page from the cache');
});

// The number does not hang on the web chat: with the chat open and replies off, nobody would answer a text either.
dbTest('without a number, or with replies off, every page offers the web chat and no way to text', async () => {
  noCache();
  const {db} = seed();
  for (const env of [{TEXT_ADVISOR_ENABLED: 'true', DB: db}, {...ON, ADVISOR_REPLIES_ENABLED: 'false', DB: db}])
    for (const path of ['/species/lingcod', '/species/in-season', '/species', '/ports', '/ports/morro-bay', '/boats/sea-example']) {
      const response = await get(path, env), page = await response.text();
      assert.equal(response.status, 200, path);
      assert.match(page, /<a class="adv-button" href="\/chat.html" data-advisor-cta>Ask SkipperCast<\/a>/, path);
      for (const way of ['sms:', '/qr/text.svg', '/contact.vcf', 'adv-note">By texting']) assert.ok(!page.includes(way), `${path}: ${way}`);
      assert.equal(response.headers.get('Cache-Control'), 'no-cache', path);
    }
});

// A cache that outlives a switch would go on inviting people to text a number that does not answer, or hide one that does.
dbTest('a changed number or replies switch shows on the next visit, whichever way it went: browsers ask again, and an old render stored late is not served', async () => {
  const store = fakeCache(), other = ON.ADVISOR_NUMBER.replace(/\d{4}$/, '0199');
  try {
    const {db} = seed(), chat = {...ON, DB: db};
    const beside = {...chat, ADVISOR_WEB_INVITE: 'preview-invite-code-0001', ADVISOR_TEXTING_OPEN: 'true', PUBLIC_PAGES_ENABLED: 'true'};
    for (const open of [chat, beside]) for (const path of [...open === chat ? ['/species/lingcod', '/species'] : [], '/ports/morro-bay', '/boats/sea-example']) {
      const visit = async env => {
        const response = await get(path, env), [, number = null] = /href="sms:(\+\d+)/.exec(await response.text()) ?? [];
        return [number, response.headers.get('X-SC-Cache'), response.headers.get('Cache-Control') === 'no-cache'];
      };
      const silent = {...open, ADVISOR_REPLIES_ENABLED: 'false'}, unset = {...open, ADVISOR_NUMBER: ''}, moved = {...open, ADVISOR_NUMBER: other};
      assert.deepEqual(await visit(open), [ON.ADVISOR_NUMBER, 'miss', true], path);
      assert.deepEqual(await visit(open), [ON.ADVISOR_NUMBER, 'hit', true], path);
      for (const env of [silent, unset]) assert.deepEqual((await visit(env)).filter((_, i) => i !== 1), [null, true], path);
      assert.deepEqual(await visit(moved), [other, 'miss', true], path);

      // One browser before and after each switch. It shows its own copy for as long as the page said it may.
      const states = [[open, ON.ADVISOR_NUMBER], [moved, other], [silent, null], [unset, null], [{...open, ADVISOR_TEXTING_OPEN: ''}, open === chat ? ON.ADVISOR_NUMBER : null], [{...open, TEXT_ADVISOR_ENABLED: ''}, null]];
      for (const [before, first] of states) for (const [after, then] of states) {
        let copy = null;
        const look = async env => {
          let html = copy;
          if (html === null) {
            const response = await get(path, env), control = response.headers.get('Cache-Control');
            html = await response.text();
            if (/max-age=[1-9]/.test(control) && !/no-cache|no-store/.test(control)) copy = html;
          }
          return /href="sms:(\+\d+)/.exec(html)?.[1] ?? null;
        };
        assert.deepEqual([await look(before), await look(after)], [first, then], path);
      }

      // The old render is still being stored when the switch is made and the next visitor comes.
      for (const [before, after, wanted] of [[open, silent, null], [open, moved, other], [unset, open, ON.ADVISOR_NUMBER]]) {
        store.clear();
        const {put} = caches.default;
        let begun, go;
        const started = new Promise(resolve => { begun = resolve; }), late = new Promise(resolve => { go = resolve; });
        caches.default.put = async (...args) => { caches.default.put = put; begun(); await late; await put(...args); };
        const old = get(path, before);
        await started;
        assert.equal((await visit(after))[0], wanted, path);
        go(); await old;
        assert.deepEqual((await visit(after)).slice(0, 2), [wanted, 'hit'], path);
      }
    }
    assert.ok([...store.values()].every(kept => /max-age=\d+/.test(kept.headers.get('Cache-Control'))), 'the edge keeps its copy');
  } finally { noCache(); }
});

// ---- build and telemetry -----------------------------------------------------------------

test('ADVISOR_ASSETS comes from the chat page\'s manifest entry', () => {
  assert.deepEqual(advisorAssetPaths({'chat.html': {file: 'assets/chat.1111111111.js', isEntry: true, css: ['assets/chat.2222222222.css']}}),
    {'advisor/pages.css': '/assets/chat.2222222222.css', 'advisor/chat.js': '/assets/chat.1111111111.js'});
  // FE-55: web/tokens.css is a chunk of its own when app.html shares it; the pages link it too.
  assert.deepEqual(advisorAssetPaths({'chat.html': {file: 'assets/chat.1111111111.js', isEntry: true, css: ['assets/chat.2222222222.css', 'assets/tokens.3333333333.css']}}),
    {'advisor/tokens.css': '/assets/tokens.3333333333.css', 'advisor/pages.css': '/assets/chat.2222222222.css', 'advisor/chat.js': '/assets/chat.1111111111.js'});
  assert.throws(() => advisorAssetPaths({'chat.html': {file: 'assets/chat.1.js', isEntry: true, css: ['assets/chat.2.css', 'assets/ui.3.css']}}), /one stylesheet/, 'a stylesheet the pages would not link fails the build');
  assert.throws(() => advisorAssetPaths({}), /chat\.html/);
  const chat = readFileSync(new URL('../dist/chat.html', import.meta.url), 'utf8');
  assert.match(chat, /<link rel="stylesheet" href="advisor\/pages.css" \/>/);
  // FE-55: the v2 tokens and fonts first; the v1 token file no longer reaches the chat page or the advisor pages.
  assert.deepEqual([...chat.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(m => m[1]), ['../web/tokens.css', 'advisor/chat.css', 'advisor/pages.css']);
  for (const sheet of ['../dist/advisor/pages.css', '../dist/advisor/chat.css']) {
    const css = readFileSync(new URL(sheet, import.meta.url), 'utf8');
    assert.doesNotMatch(css, /var\(--(?:surface|ink|ink-2|card|brand|brand-tint|deep|on-deep|on-brand|go|caution|rough|weight-instrument|text-1[246]|text-36)\)/, `${sheet} reads only web/tokens.css names`);
  }
});

test('telemetry: the page events and the `s` source are accepted and written as blob5; unknown sources are rejected', async () => {
  for (const name of ['advisor_port_view', 'advisor_species_view', 'advisor_boat_view', 'advisor_cta']) assert.ok(FUNNEL_EVENTS.includes(name) && webTelemetry.FUNNEL.includes(name), name);
  const batch = parseBatch({build: '0123456789', events: [{type: 'funnel', name: 'advisor_port_view', region: 'morro-bay', source: 'txt'}, {type: 'funnel', name: 'advisor_cta', region: 'morro-bay', source: 'txt'}, {type: 'funnel', name: 'advisor_species_view'}]});
  const points = [];
  await recordBatch({ANALYTICS: {writeDataPoint: p => points.push(p)}}, batch);
  assert.deepEqual(points.map(p => p.blobs), [['client_event', 'advisor_port_view', 'morro-bay', '0123456789', 'txt'], ['client_event', 'advisor_cta', 'morro-bay', '0123456789', 'txt'], ['client_event', 'advisor_species_view', '', '0123456789']]);
  assert.throws(() => parseBatch({build: '0123456789', events: [{type: 'funnel', name: 'advisor_cta', source: 'email'}]}), /invalid telemetry/);
  assert.equal(webTelemetry.sourceFrom('https://skippercast.com/ports/morro-bay?s=qr'), 'qr');
  assert.equal(webTelemetry.sourceFrom('https://skippercast.com/ports/morro-bay?s=evil'), '');
  const sent = [];
  const t = webTelemetry.createTelemetry({send: body => { sent.push(JSON.parse(body)); return true; }, build: '0123456789', source: () => 'ig', schedule: () => {}});
  t.track('advisor_boat_view', {region: 'morro-bay'});
  t.track('advisor_cta', {region: 'morro-bay', flush: true});
  assert.deepEqual(sent[0].events, [{type: 'funnel', name: 'advisor_boat_view', region: 'morro-bay', source: 'ig'}, {type: 'funnel', name: 'advisor_cta', region: 'morro-bay', source: 'ig'}]);
});
