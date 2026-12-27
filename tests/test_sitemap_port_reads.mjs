// Exercise the real sitemap and page routes with synthetic feeds, no network or live switches.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {planningWeather} from './_port_weather.mjs';

const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const launch = ['morro-bay', 'port-san-luis', 'monterey', 'santa-cruz', 'pillar-point', 'bodega-bay'];
const ports = json('../catalog/home-ports.json').ports.filter(p => launch.includes(p.id));
const manifests = [...new Set(ports.map(p => p.region))];
assert.equal(ports.length, 6);
assert.equal(manifests.length, 5);
globalThis.REGIONS = Object.fromEntries(manifests.map(id => [id, json(`../regions/${id}/region.json`)]));
globalThis.DEPLOYMENT = json('../deployments/production.json');
globalThis.BUILD_ID = '0123456789';
globalThis.ADVISOR_ASSETS = {};
let external = 0;
globalThis.fetch = async () => { external++; throw Error('offline test'); };
test.after(() => assert.equal(external, 0));

const {default: worker} = await import('../server/index.ts');
const {pagesDeps} = await import('../server/routes/advisor.ts');
const {portWeather} = await import('../server/advisor/pages/port-weather.ts');
const {sitemapXml} = await import('../server/advisor/pages/sitemap.ts');
const {localDate} = await import('../server/advisor/answers/time.ts');

const ORIGIN = 'https://skippercast.com', SITEMAP = '/sitemap-advisor.xml';
const DB = {prepare() {
  const statement = {bind: () => statement, first: async () => null, all: async () => ({results: []})};
  return statement;
}};
const PUBLIC = {PUBLIC_PAGES_ENABLED: 'true'};
const ADVISOR = {TEXT_ADVISOR_ENABLED: 'true'};
const PREVIEW = {...ADVISOR, ADVISOR_WEB_INVITE: 'offline-only-fixture'};
const get = (path, env) => worker.fetch(new Request(ORIGIN + path, {headers: {'Accept-Language': 'en'}}), {DB, ...env});
const noindex = /<meta name="robots" content="noindex/;
const morro = REGIONS['morro-bay'];
const iso = at => new Date(at).toISOString();
const hour = 3600000;

for (const mode of ['normal', 'missing-buoy', 'no-daily', 'unavailable', 'errored', 'old-publication', 'stale-run',
  'invalid-position', 'water-only', 'warning-and-alias', 'fall-no-daylight']) {
  test(`sitemap reads only required feeds and matches full-page XML: ${mode}`, async t => {
    const now = Date.parse(mode === 'fall-no-daylight' ? '2026-11-01T09:00:00Z' : '2026-09-28T19:00:00Z');
    const {intel, sources, deps} = planningWeather(now);
    const buoy = sources['buoy-46215'];
    const live = {region_id: morro.id, schema_version: 1, generated_at: iso(now), sources: {'buoy-46215': buoy}};
    if (['missing-buoy', 'warning-and-alias', 'fall-no-daylight'].includes(mode)) delete sources['buoy-46215'];
    if (mode === 'old-publication') intel.generated_at = iso(now - 72 * hour);
    if (mode === 'stale-run') for (const model of Object.values(intel.forecast.models)) {
      if (model?.meta) model.meta.last_run_initialisation_time = (now - 72 * hour) / 1000;
    }
    if (mode === 'invalid-position') intel.forecast.requested_points = [];
    const models = new Map([[morro.intelligence_feed, intel]]);
    if (mode === 'warning-and-alias') {
      // Share a required forecast URL with a different region's water fallback.
      const other = REGIONS[ports.find(p => p.region !== morro.id).region];
      const original = other.conditions_feed;
      t.after(() => { other.conditions_feed = original; });
      other.conditions_feed = morro.intelligence_feed;
      for (const zone of ['PZZ645', 'PZZ670']) sources[`alerts-${zone}`].data.alerts = [{
        event: 'Gale Warning', onset: iso(now - hour), ends: iso(now + 4 * hour), expires: iso(now + 3 * hour),
      }];
      for (const region of Object.values(REGIONS)) {
        const fixture = structuredClone(intel);
        fixture.region_id = region.id;
        fixture.forecast.requested_points = region.forecast_points.map(p => [p.id, p.latitude, p.longitude]);
        for (const model of Object.values(fixture.forecast.models)) if (model?.data && !model.error) {
          const sample = model.data.find(p => p?.hourly?.time?.length === 80) ?? model.data.find(p => p?.hourly?.time?.length);
          model.meta = {...model.meta, last_run_initialisation_time: now / 1000 - 3600};
          model.data = region.forecast_points.map(() => sample);
        }
        models.set(region.intelligence_feed, fixture);
      }
    }
    const required = new Set(Object.values(REGIONS).flatMap(r => [r.daily_feed, r.intelligence_feed]));
    assert.equal(required.size, 10);
    const stationOnly = new Set(Object.values(REGIONS).map(r => r.conditions_feed).filter(url => url && !required.has(url)));
    async function read(url) {
      if (mode === 'errored') throw Error('fixture feeds unavailable');
      if (mode === 'unavailable') return null;
      if (stationOnly.has(url)) return url === morro.conditions_feed ? live : null;
      if (mode === 'water-only') return null;
      if (models.has(url)) return models.get(url);
      return url === morro.daily_feed && mode !== 'no-daily' ? deps.feeds(url) : null;
    }

    // Compare bytes against XML built from the actual switched-on page decision, not pinned IDs.
    const expected = [];
    pagesDeps.clock = () => now;
    const pageHits = [];
    pagesDeps.feeds = async url => { pageHits.push(url); return read(url); };
    for (const p of ports) {
      const page = await get(`/ports/${p.id}`, PUBLIC);
      assert.equal(page.status, 200, p.id);
      const body = await page.text();
      if (!noindex.test(body)) expected.push(p.id);
      if (p.id === morro.id && mode === 'warning-and-alias') {
        assert.match(body, /59 °F/, 'full page still renders the station fallback');
        for (const zone of ['PZZ645', 'PZZ670']) assert.match(body, new RegExp(`${zone} · Gale Warning`));
      }
    }
    if (mode === 'normal') assert.ok(expected.includes(morro.id));
    if (mode === 'warning-and-alias') {
      assert.equal(expected.length, 6, 'exercise order across all five regions');
      assert.ok(pageHits.includes(morro.conditions_feed), 'full page reads fallback water');
    }
    if (mode === 'fall-no-daylight') {
      const weather = await portWeather(morro, morro.id, localDate(now, morro.timezone), now, {feeds: read});
      assert.equal(weather.modelState, 'fresh');
      assert.ok(!weather.blocks.some(b => b.day));
      assert.ok(!expected.includes(morro.id));
    }
    if (mode === 'water-only') assert.deepEqual(expected, []);

    let clocks = 0;
    const hits = [];
    pagesDeps.clock = () => { clocks++; return now; };
    pagesDeps.feeds = async url => { hits.push(url); return read(url); };
    const sitemap = await get(SITEMAP, PUBLIC);
    assert.equal(sitemap.status, 200);
    assert.equal(sitemap.headers.get('cache-control'), 'no-store');
    assert.equal(sitemap.headers.get('content-type'), 'application/xml; charset=utf-8');
    assert.equal(await sitemap.text(), await sitemapXml(DB, ORIGIN, {advisor: false, species: false, places: true, portIds: expected}));
    assert.equal(clocks, 1);
    assert.deepEqual(hits.filter(url => stationOnly.has(url)), [], 'omit only station observations');
    assert.deepEqual([...hits].sort(), [...required].sort(), 'one read per required URL, including the alias');
  });
}

test('port eligibility remains gated separately from advisor public and preview routes', async () => {
  const hits = [];
  const now = Date.parse('2026-09-28T19:00:00Z');
  const {deps} = planningWeather(now);
  pagesDeps.clock = () => now;
  pagesDeps.feeds = async url => { hits.push(url); return deps.feeds(url); };
  for (const env of [{}, PREVIEW]) {
    assert.equal((await get(SITEMAP, env)).status, 404);
    assert.equal((await get('/ports/morro-bay', env)).status, 404);
  }
  const advisor = await get(SITEMAP, ADVISOR);
  assert.equal(advisor.status, 200);
  assert.equal(advisor.headers.get('cache-control'), 'public, max-age=3600');
  assert.equal(await advisor.text(), await sitemapXml(DB, ORIGIN, {advisor: true, species: true}));
  assert.deepEqual(hits, [], 'closed port-index switch makes no feed reads');
  const page = await get('/ports/morro-bay', ADVISOR);
  assert.equal(page.status, 200);
  assert.match(await page.text(), noindex);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  const previewPublic = await get(SITEMAP, {...PREVIEW, ...PUBLIC});
  assert.equal(previewPublic.status, 200);
  assert.equal(previewPublic.headers.get('cache-control'), 'no-store');
  assert.match(await previewPublic.text(), /<loc>https:\/\/skippercast\.com\/ports\/morro-bay<\/loc>/);
  assert.equal((await get('/species/vermilion', {...PREVIEW, ...PUBLIC})).status, 404);
});
