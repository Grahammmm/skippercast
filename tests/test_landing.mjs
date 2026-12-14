// Landing (FE-07, docs/plans/front-end/dev-plan.md): the readout model over
// the live conditions feed and the CO-OPS water level (source, age and stale
// judged at a fixed clock), the feed path, the committed shoreline module
// against its generator, and the components rendered to strings: the hero
// copy, every tile with a source and an age, the fleet line only when given,
// and the layer dots as links into /map?layers=. FE-25: the night map's frame,
// source choice, style and credit, and that it loads only by dynamic import.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {build} from 'esbuild';
import {FRAME, projector, shorelineModule, simplify} from '../scripts/build_landing_shoreline.mjs';
import {DEFAULT_PLACE, ageText, buoyReadings, compass, feedPath, feedState, fromHarbor, loadReadout, placeLabel, tideReading, tideURL} from '../web/landing/readings.ts';
import {saveData} from '../web/landing/save-data.ts';
import {warmApp, warmList} from '../web/landing/warm.ts';
import {ASSET, regionWarmList, warmRegion} from '../web/landing/region-warm.ts';
import {RAIL_IDS} from '../web/profile.ts';
import {GLYPH_VERSION} from '../web/map/style.ts';
import {preparedRendererPlugins} from './helpers/esbuild-url.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const MONTEREY_NO_SHORELINE = [[], ['depth-contours-overview.geojson', 'depth-contours.geojson']];
const NOW = Date.parse('2026-10-07T20:00:00Z');
const ago = min => new Date(NOW - min * 60000).toISOString();
const source = (name, station, units, rows, extra = {}) => ({name, status: 'ok', max_age_hours: 2, data: {station, units, observations: rows}, ...extra});
/** A synthetic conditions feed: wind 20 min old, swell 34 min, water 200 min (stale). */
export const FEED = {
  schema_version: 1, region_id: 'morro-bay', generated_at: ago(12),
  sources: {
    offshore: source('Cape San Martin offshore', '46028', {WDIR: 'degT', WSPD: 'm/s', GST: 'm/s'}, [{time: ago(80), WDIR: 300, WSPD: 3, GST: 4}, {time: ago(20), WDIR: 320, WSPD: 7, GST: 9}]),
    'diablo-spectrum': source('Diablo Canyon swell and wind waves', '46215', {SwH: 'm', SwP: 'sec', SwD: '-'}, [{time: ago(34), SwH: 0.7, SwP: 10.5, SwD: 'WNW'}]),
    diablo: source('Diablo Canyon', '46215', {WTMP: 'degC', WVHT: 'm'}, [{time: ago(200), WTMP: 14.5, WVHT: 1}]),
  },
};
const coops = minutes => minutes.map(([min, v]) => ({t: new Date(NOW - min * 60000).toISOString().slice(0, 16).replace('T', ' '), v, s: '0.01', f: '0,0,0,0', q: 'p'}));
const TIDE = {metadata: {id: '9412110', name: 'Port San Luis'}, data: coops([[114, '2.10'], [60, '2.52'], [6, '3.04']])};

test('buoy readings: units converted, newest row, direction, source with age, stale past the source limit', () => {
  const [wind, swell, water] = buoyReadings(FEED, {}, NOW);
  assert.deepEqual([wind.reading, wind.unit, wind.detail, wind.source, wind.stale], ['14', 'kt', 'NW · gusts 17', 'NDBC 46028 · 20 min', false]);
  assert.deepEqual([swell.reading, swell.unit, swell.detail, swell.source, swell.stale], ['2.3', 'ft', '11 s · WNW', 'NDBC 46215 · 34 min', false]);
  assert.deepEqual([water.reading, water.unit, water.source, water.stale], ['58', '°F', 'NDBC 46215 · 3 h', true]);
  assert.equal(wind.basis, 'Observed wind at the Cape San Martin offshore buoy, out at sea: not a harbor or launch reading. Averaged over 8 minutes, with the peak gust; stale after 2 h.');
  // With the region's positions the basis says how far from the harbor each buoy is.
  const region = JSON.parse(readFileSync(join(ROOT, 'regions/morro-bay/region.json'), 'utf8'));
  const placed = buoyReadings(FEED, region, NOW);
  assert.match(placed[0].basis, /^Observed wind at the Cape San Martin offshore buoy, about 56 nm WNW of Morro Bay harbor, out at sea: not a harbor or launch reading\./);
  assert.match(placed[2].basis, /at the Diablo Canyon buoy, about 10 nm S of Morro Bay harbor;/);
  assert.equal(fromHarbor({harbor: region.harbor}, '46028'), null, 'no buoy position, no distance');
  // A source without its own age limit shows its age and is never called stale for age alone.
  const unlimited = structuredClone(FEED);
  delete unlimited.sources.diablo.max_age_hours;
  const water0 = buoyReadings(unlimited, {}, NOW)[2];
  assert.deepEqual([water0.source, water0.stale], ['NDBC 46215 · 3 h', false]);
  assert.match(water0.basis, /the feed gives no age limit, so only the age is shown\.$/);
  assert.doesNotMatch(water0.basis, /stale after/);
  // A failed fetch at the source turns a fresh-looking row stale; a feed with another schema reads as missing.
  const failed = structuredClone(FEED);
  failed.sources.offshore.status = 'error';
  assert.equal(buoyReadings(failed, {}, NOW)[0].stale, true);
  const none = buoyReadings({schema_version: 2}, {stations: {offshore_buoy: '46028', nearshore_buoy: '46215'}}, NOW);
  assert.deepEqual(none.map(r => [r.reading, r.source, r.stale]), [['No reading', 'NDBC 46028 · unavailable', true], ['No reading', 'NDBC 46215 · unavailable', true], ['No reading', 'NDBC 46215 · unavailable', true]]);
  // A unit the model does not know is never converted as if it were.
  const knots = structuredClone(FEED);
  knots.sources.offshore.data.units.WSPD = 'kt';
  assert.equal(buoyReadings(knots, {}, NOW)[0].reading, 'No reading');
  // A sample from the future (clock skew past five minutes) is stale.
  const future = structuredClone(FEED);
  future.sources.offshore.data.observations = [{time: new Date(NOW + 10 * 60000).toISOString(), WDIR: 1, WSPD: 1, GST: 1}];
  assert.equal(buoyReadings(future, {}, NOW)[0].stale, true);
});

test('tide: latest water level, trend over two hours, NOAA station and age; stale after an hour; missing data says so', () => {
  const tide = tideReading(TIDE, '9412110', 'Port San Luis', NOW);
  assert.deepEqual([tide.reading, tide.unit, tide.detail, tide.source, tide.stale], ['3.0', 'ft', 'rising', 'NOAA 9412110 · 6 min', false]);
  assert.match(tide.basis, /Port San Luis, in feet above mean lower low water, every 6 minutes; stale after 1 h\.$/);
  assert.match(tideReading(TIDE, '9412110', 'Port San Luis', NOW, 'Reference water level; not a Morro Bay bar-current prediction.').basis,
    /stale after 1 h\. Reference water level; not a Morro Bay bar-current prediction\.$/, 'the region\'s tide note reaches the basis');
  assert.equal(tideReading(TIDE, '9412110', 'Port San Luis', NOW + 2 * 3600000).stale, true);
  assert.equal(tideReading({data: coops([[90, '3.0'], [6, '2.4']])}, '9412110', 'x', NOW).detail, 'falling');
  assert.equal(tideReading({data: coops([[6, '2.4']])}, '9412110', 'x', NOW).detail, undefined, 'one point gives no trend');
  const missing = tideReading({error: {message: 'No data was found.'}}, '9412110', 'x', NOW);
  assert.deepEqual([missing.reading, missing.source, missing.stale], ['No reading', 'NOAA 9412110 · unavailable', true]);
  assert.match(tideURL('9412110'), /^https:\/\/api\.tidesandcurrents\.noaa\.gov\/api\/prod\/datagetter\?product=water_level&application=SkipperCast&station=9412110&range=2&/);
});

test('the feed clock, ages, compass points and the feed path', () => {
  assert.deepEqual(feedState(FEED, NOW), {age: '12 min', stale: false});
  assert.deepEqual(feedState(FEED, NOW + 2 * 3600000), {age: '2 h', stale: true});
  assert.deepEqual(feedState(null, NOW), {age: null, stale: true});
  assert.deepEqual([ageText(59 * 60000), ageText(3 * 3600000), ageText(50 * 3600000), ageText(-5)], ['59 min', '3 h', '2 d', '0 min']);
  assert.deepEqual([compass(0), compass(320), compass(283), compass(359), compass(-90)], ['N', 'NW', 'WNW', 'N', 'W']);
  const region = JSON.parse(readFileSync(join(ROOT, 'regions/morro-bay/region.json'), 'utf8'));
  assert.equal(feedPath(region.conditions_feed), '/feeds/conditions/regions/morro-bay/latest.json');
  assert.equal(feedPath(undefined, 'x'), '/feeds/conditions/regions/x/latest.json');
});

test('loadReadout reads the region, the feed and the tide; a failure becomes an unavailable tile', async () => {
  const region = JSON.parse(readFileSync(join(ROOT, 'regions/morro-bay/region.json'), 'utf8'));
  const asked = [];
  const reply = body => ({ok: body !== null, status: body === null ? 404 : 200, json: async () => body});
  const fetchFn = async url => {
    asked.push(url);
    if (url === 'regions/morro-bay/region.json') return reply(region);
    if (url.startsWith('/feeds/')) return reply(FEED);
    return reply(null);
  };
  const readout = await loadReadout(fetchFn, 'morro-bay', () => NOW);
  assert.deepEqual(asked, ['regions/morro-bay/region.json', '/feeds/conditions/regions/morro-bay/latest.json', tideURL('9412110')]);
  assert.deepEqual(readout.readings.map(r => r.id), ['wind', 'swell', 'water', 'tide']);
  assert.deepEqual(readout.readings.map(r => r.source), ['NDBC 46028 · 20 min', 'NDBC 46215 · 34 min', 'NDBC 46215 · 3 h', 'NOAA 9412110 · unavailable']);
  assert.match(readout.readings[0].basis, /about 56 nm WNW of Morro Bay harbor, out at sea: not a harbor or launch reading/);
  assert.ok(readout.readings[3].basis.endsWith(region.stations.tide_note), 'the tide tile carries the region\'s tide note');
  assert.equal(readout.place, region.name, 'the readout names the region it reads (#422)');
  assert.equal(DEFAULT_PLACE, region.name, 'the name shown while region.json loads is the region\'s own');
  const offline = await loadReadout(async () => { throw Error('offline'); }, 'morro-bay', () => NOW);
  assert.ok(offline.readings.every(r => r.stale && /unavailable$/.test(r.source)));
  assert.equal(offline.place, DEFAULT_PLACE);
  assert.deepEqual(offline.feed, {age: null, stale: true});
});

test('the landing reads the stored profile under the store\'s key', async () => {
  const {STORAGE_KEYS} = await load();
  const main = readFileSync(join(ROOT, 'web/landing/main.tsx'), 'utf8');
  assert.equal(main.match(/PROFILE_KEY = '([^']+)'/)?.[1], STORAGE_KEYS.profile);
});

test('the shoreline module is generated from the region\'s CUSP import, framed on the region, with its attribution', () => {
  const geojson = JSON.parse(readFileSync(join(ROOT, 'catalog/shoreline/morro-bay.geojson'), 'utf8'));
  assert.equal(readFileSync(join(ROOT, 'web/landing/shoreline-path.ts'), 'utf8'), shorelineModule(geojson), 'run node scripts/build_landing_shoreline.mjs');
  assert.equal(geojson.provenance.license, 'public-domain');
  assert.match(geojson.provenance.source, /^NOAA National Geodetic Survey, Continually Updated Shoreline Product \(CUSP\)$/);
  assert.ok(geojson.features.every(f => /^\d{8}$/.test(f.properties.SRC_DATE)), 'a source date on every feature');
  const {height, project} = projector();
  assert.deepEqual(project([FRAME[0], FRAME[3]]), [0, 0]);
  const [x, y] = project([FRAME[2], FRAME[1]]);
  assert.ok(Math.abs(x - 1000) < 1e-9 && Math.abs(y - height) <= 0.5, 'the frame spans the viewBox');
  const harbor = project([-120.868, 35.3667]);
  assert.ok(harbor[0] > 700 && harbor[0] < 1000 && harbor[1] > 0 && harbor[1] < height, 'Morro Bay sits on the right, inside the frame');
  assert.deepEqual(simplify([[0, 0], [1, 0.1], [2, 0], [3, 5]], 0.5), [[0, 0], [2, 0], [3, 5]]);
});

let components;
async function load() {
  if (components) return components;
  const out = join(await mkdtemp(join(tmpdir(), 'landing-')), 'landing.mjs');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `
      export {LandingHead, LandingApp, NAV} from './web/landing/Landing.tsx';
      export {ProfileStep, STEP_COPY} from './web/landing/ProfileStep.tsx';
      export {PROFILE_NOTES} from './web/profile.ts';
      export {Shoreline} from './web/landing/Shoreline.tsx';
      export {SHORELINE} from './web/landing/shoreline-path.ts';
      export {Readout} from './web/landing/Readout.tsx';
      export {LayerDots, layerURL, DOT_CURRENT, DOT_LABELS, dotLabels} from './web/landing/LayerDots.tsx';
      export {language} from './web/landing/i18n.ts';
      export {applyLandingCopy} from './web/landing/copy.ts';
      export {RAIL_ENTRIES, railEntries} from './web/app/rail.ts';
      export {DEFAULT_CURRENT, STORAGE_KEYS} from './web/state.ts';
      export {render} from 'preact-render-to-string';
      export {h, render as renderDOM, options} from 'preact';`},
    bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact', plugins: preparedRendererPlugins,
  });
  components = await import(pathToFileURL(out).href);
  return components;
}

// SC2052-05. Contract: a Spanish landing's tab title is the catalogue's Spanish line; the served English <title>, the meta description and the social
// tags are the authored static bytes and English never writes the title. Bug caught: the title staying English on ?lang=es, a rewrite of the English
// title (or a write that does not happen after the table is ready), or the static head being edited so search and link previews change.
test('landing_tab_title: Spanish sets the catalogue title once, English and a failed Spanish write nothing, the static head is unchanged', async () => {
  const {applyLandingCopy} = await load();
  const page = readFileSync(join(ROOT, 'dist/landing.html'), 'utf8');
  const EN = 'SkipperCast · Central Coast fishing weather, tides and seafloor map';
  const ES = 'SkipperCast · Tiempo para la pesca, mareas y mapa del fondo marino de la Costa Central';
  assert.ok(page.includes(`<title>${EN}</title>`), 'the served English title is the literal, byte for byte');
  assert.equal((page.match(/<title>/g) || []).length, 1);
  assert.ok(!page.includes(ES), 'the static page never carries the Spanish title');
  assert.ok(page.includes(`<meta property="og:title" content="${EN}" />`) && page.includes(`<meta name="twitter:title" content="${EN}" />`), 'the social tags keep the English title');
  assert.match(page, /<meta name="description" content="Central California fishing conditions: [^"]*" \/>/, 'the meta description stays the static English');
  const doc = () => { const writes = []; let title = EN;
    return {writes, querySelectorAll: () => [], get title() { return title; }, set title(v) { writes.push(v); title = v; }}; };
  const en = doc(), failed = doc(), es = doc();
  applyLandingCopy(en, 'en');
  applyLandingCopy(failed, 'en');   // web/landing/main.tsx passes the language in effect: a failed Spanish load resolves English
  assert.deepEqual([en.writes, en.title], [[], EN], 'English writes no title');
  assert.deepEqual([failed.writes, failed.title], [[], EN], 'a failed Spanish table keeps the English title');
  applyLandingCopy(es, 'es');
  assert.deepEqual([es.writes, es.title], [[ES], ES], 'Spanish writes the catalogue title exactly once');
});

test('the landing page holds the hero and footer statically; its parts render the nav, port question and readout; no map engine', async () => {
  const {LandingHead, LandingApp, Shoreline, SHORELINE, NAV, render, h} = await load();
  const page = readFileSync(join(ROOT, 'dist/landing.html'), 'utf8');
  assert.match(page, /<h1 class="landing-title" data-i18n="landing\.hero\.title">Know the water before you leave the dock\.<\/h1>/);
  assert.match(page, /<p class="landing-lede" data-i18n="landing\.hero\.lede">Wind, swell, water temperature and tide from fixed Central Coast buoys and a tide gauge, each with its station and age, beside the seafloor and currents on one map\.<\/p>/);
  assert.doesNotMatch(page, /your launch/, 'the readings are fixed stations, not the visitor\'s launch');
  assert.equal((page.match(/<footer/g) || []).length, 1);
  assert.match(page, /<p data-i18n="brief\.disclaimer">Forecasts, observations and habitat carry separate clocks; check the rules before you fish\.<\/p>/);
  assert.doesNotMatch(page, /CUSP|surveyed/, 'no shoreline credit on the page');
  // MAP-SOURCES-PAGE-1: the shoreline credit is gone from the landing (G 2026-11-18); the footer's How it's built link leads to the Sources page.
  assert.doesNotMatch(readFileSync(join(ROOT, 'web/landing/Shoreline.tsx'), 'utf8'), /attribution|credit/i, 'the shoreline draws without naming its source');
  for (const id of ['landing-night', 'landing-shore', 'landing-head', 'landing-app', 'landing-dots', 'landing-credit']) assert.match(page, new RegExp(`<div id="${id}" class="landing-host">`));
  assert.ok(page.indexOf('id="landing-night"') < page.indexOf('id="landing-shore"'), 'the shoreline paints over the night map until it has drawn');
  assert.deepEqual([...page.matchAll(/<script\b[^>]*>/g)].map(m => m[0]), ['<script type="application/ld+json">', '<script type="module" src="../web/landing/main.tsx">'], 'one module and one structured-data block, no inline script');
  const head = render(h(LandingHead, {href: 'https://s.test/?ui=v2'}));
  assert.match(head, /href="\/">SkipperCast</);
  assert.match(head, /href="\/map\?region=morro-bay&amp;view=fleet">Fleet</);
  assert.match(head, /href="\/map\?region=morro-bay&amp;view=reports">Reports</);
  assert.match(head, /href="\/sources">How it’s built</); // served by shellFor (#475, tests/test_worker_routes.mjs)
  assert.match(head, /href="\/map#account">Sign in</, 'FE-61: the app opens the account dialog (web/account.ts)');
  assert.equal(NAV.length, 3);
  const app = render(h(LandingApp, {href: 'https://s.test/?ui=v2', navigate: () => {}, load: false}));
  // #622: the first run asks for the port first; the profile is its second step, never beside the port input.
  assert.match(app, /Where are you launching\?/);
  assert.doesNotMatch(app, /data-profile=/, 'no profile choice on the port step');
  assert.doesNotMatch(app, /How do you fish\?/);
  assert.ok(app.indexOf('landing-readout') < app.indexOf('port-input'), 'the readings come before any choice (D4)');
  assert.match(app, /aria-busy="true"/, 'the readout waits for its readings');
  assert.match(app, /href="\/map\?region=morro-bay&amp;view=conditions">Hour by hour on the map</);
  assert.match(render(h(Shoreline, {})), /<svg class="landing-shore" viewBox="0 0 1000 \d+" preserveAspectRatio="xMaxYMid slice" aria-hidden="true"/);
  for (const file of ['Landing', 'Readout', 'LayerDots', 'ProfileStep', 'Shoreline', 'main'])
    assert.doesNotMatch(readFileSync(join(ROOT, `web/landing/${file}.tsx`), 'utf8'), /from '(?:[^']*maplibre[^']*|three|[^']*packages\/coast[^']*|\.\.\/state\.ts|\.\.\/app\/[^']*)'/, `${file}.tsx loads no map engine and none of the app's store`);
});

// FE-61 retired shell selection; old ui links still open the same destinations.
test('landing navigation ignores retired ui values and preserves destination queries and account fragment', async () => {
  const {LandingHead, LandingApp, render, h} = await load();
  const links = html => [...html.matchAll(/href="([^"]+)"/g)].map(m => m[1].replaceAll('&amp;', '&'));
  const headLinks = ['/', '/map?region=morro-bay&view=fleet', '/map?region=morro-bay&view=reports', '/sources', '/map#account'];
  const props = {load: false, navigate: () => {}};
  const appLinks = links(render(h(LandingApp, {...props, href: 'https://s.test/'})));
  assert.ok(appLinks.includes('/map?region=morro-bay&view=conditions'));
  for (const query of ['', '?ui=', '?ui=v1', '?ui=v2', '?ui=v3', '?ui=v1&ui=v2', '?ui=a%26view%3Dreports&utm_source=friend']) {
    const href = `https://s.test/${query}#saved`;
    assert.deepEqual(links(render(h(LandingHead, {href}))), headLinks, query);
    assert.deepEqual(links(render(h(LandingApp, {...props, href}))), appLinks, query);
  }
});

test('double profile onChoose saves and navigates once before unmount', async () => {
  const {LandingApp, h, renderDOM, options} = await load();
  class El {
    constructor(name) { Object.assign(this, {nodeType: 1, nodeName: name.toUpperCase(), localName: name, childNodes: [], parentNode: null, style: {}}); }
    get firstChild() { return this.childNodes[0] ?? null; }
    get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
    remove() { this.parentNode?.removeChild(this); }
    removeChild(c) { this.childNodes.splice(this.childNodes.indexOf(c), 1); c.parentNode = null; return c; }
    insertBefore(c, ref) { c.parentNode?.removeChild(c); const i = ref ? this.childNodes.indexOf(ref) : -1; this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, c); c.parentNode = this; return c; }
    appendChild(c) { return this.insertBefore(c, null); }
    setAttribute() {} removeAttribute() {} addEventListener() {} removeEventListener() {} focus() {}
  }
  const oldDocument = globalThis.document, oldStorage = globalThis.localStorage, oldHook = options.vnode;
  let portStep, profileStep, writes = 0; const navigations = [], root = new El('div');
  globalThis.document = {createElement: n => new El(n), createElementNS: (_, n) => new El(n),
    createTextNode: t => Object.assign(new El('text'), {nodeType: 3, data: String(t)})};
  globalThis.localStorage = {setItem: () => { writes++; }};
  options.vnode = v => { oldHook?.(v); if (v.type?.name === 'PortInput') portStep = v.props; if (v.type?.name === 'ProfileStep') profileStep = v.props; };
  try {
    renderDOM(h(LandingApp, {href: 'https://s.test/', load: false, navigate: url => navigations.push(url)}), root);
    portStep.onChoose({id: 'morro-bay', name: 'Morro Bay', region: 'morro-bay'});
    await new Promise(resolve => setTimeout(resolve, 0));
    profileStep.onChoose('boat'); profileStep.onChoose('boat');
    assert.equal(navigations.length, 1); assert.equal(writes, 1);
    assert.equal(new URL(navigations[0]).searchParams.get('region'), 'morro-bay');
    assert.equal(new URL(navigations[0]).searchParams.get('profile'), 'boat');
  } finally {
    renderDOM(null, root); options.vnode = oldHook;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = oldStorage;
  }
});

test('the profile step lists the four profiles with their notes, presses the stored one, and says only that the map files are loading or ready (#622)', async () => {
  const {ProfileStep, STEP_COPY, PROFILE_NOTES, render, h} = await load();
  const props = {place: 'Morro Bay', onChoose: () => {}, onBack: () => {}};
  const html = render(h(ProfileStep, {...props, warm: 'loading'}));
  assert.match(html, /<p class="ui-eyebrow landing-step-place">Morro Bay<\/p><h2 id="landing-step-title" tabindex="-1">How do you fish\?<\/h2>/);
  assert.deepEqual([...html.matchAll(/data-profile="([a-z]+)"/g)].map(m => m[1]), ['boat', 'shore', 'spear', 'kayak']);
  for (const note of Object.values(PROFILE_NOTES)) assert.ok(html.includes(note), note);
  assert.doesNotMatch(html, /aria-pressed/, 'no stored profile: no choice is pressed');
  assert.match(html, /role="status" data-warm="loading">Loading the Morro Bay map…</);
  assert.match(render(h(ProfileStep, {...props, warm: 'ready'})), /data-warm="ready">Morro Bay map files ready\.</);
  for (const warm of ['failed', 'skipped', null]) assert.match(render(h(ProfileStep, {...props, warm})), /role="status"[^>]*><\/p>/, `${warm}: nothing said`);
  const pressed = render(h(ProfileStep, {...props, warm: null, current: 'shore'}));
  assert.deepEqual([...pressed.matchAll(/aria-pressed="(true|false)"[^>]*data-profile="([a-z]+)"|data-profile="([a-z]+)"[^>]*aria-pressed="(true|false)"/g)]
    .map(m => [m[2] ?? m[3], m[1] ?? m[4]]), [['boat', 'false'], ['shore', 'true'], ['spear', 'false'], ['kayak', 'false']]);
  assert.match(html, />Change port<\/button>/);
  assert.equal(STEP_COPY.title, 'How do you fish?');
});

test('the region warm-up reads region.json, fetches only that region\'s startup files and its forecast, and is quiet on failure or Save-Data (#622)', async () => {
  const region = JSON.parse(readFileSync(join(ROOT, 'dist/regions/morro-bay/region.json'), 'utf8'));
  assert.deepEqual(regionWarmList('morro-bay', region), ['regions/morro-bay/region.json', 'regions/morro-bay/atlas-marks.json', 'regions/morro-bay/search-plan-index.json',
    'regions/morro-bay/shoreline-overview.geojson', 'regions/morro-bay/poster.svg', 'data/protected-areas.geojson', 'regions/morro-bay/coverage.json', '/api/forecast?region=morro-bay']);
  const mpa = readFileSync(join(ROOT, 'web/map/mpa.ts'), 'utf8').match(/^const ASSET = (\/.*\/);$/m)?.[1];
  assert.equal(ASSET.toString(), mpa, 'the warm-up accepts exactly the protected-area paths the map does');
  // Another region names its own protected areas; an unsafe or missing path is left out.
  const socal = JSON.parse(readFileSync(join(ROOT, 'dist/regions/southern-california/region.json'), 'utf8'));
  assert.ok(regionWarmList('southern-california', socal).includes('regions/southern-california/protected-areas.geojson'));
  assert.ok(regionWarmList('southern-california', socal).every(p => !p.includes('morro-bay')), 'nothing for a region not chosen');
  for (const bad of ['https://evil.test/x.geojson', '../secret.geojson', 'data/../x.geojson', 'data/x.json', 'regions/a/b/c.geojson', null]) assert.ok(!regionWarmList('r', {assets: {protected_areas: bad}}).some(p => p === bad), String(bad));
  assert.equal(regionWarmList('r', null).length, 6);
  // The fetches: region.json first, then the rest at low priority, every body read.
  const asked = [];
  const ok = body => ({ok: true, json: async () => body, blob: async () => new Blob([])});
  const fetchFn = async (url, init) => { asked.push([url, init?.priority]); return url.endsWith('/region.json') ? ok(region) : url.includes('poster') ? {ok: false, blob: async () => new Blob([])} : ok({}); };
  const result = await warmRegion('morro-bay', 'https://s.test/', fetchFn, {});
  assert.equal(result.state, 'ready', 'an optional startup copy missing still reads ready');
  assert.deepEqual(asked.map(a => a[0]), ['https://s.test/regions/morro-bay/region.json', ...regionWarmList('morro-bay', region).slice(1).map(p => new URL(p, 'https://s.test/').href)]);
  assert.ok(asked.every(a => a[1] === 'low'));
  assert.deepEqual(await warmRegion('morro-bay', 'https://s.test/', async () => { throw Error('offline'); }, {}), {state: 'failed', paths: []});
  assert.equal((await warmRegion('morro-bay', 'https://s.test/', async () => ({ok: false}), {})).state, 'failed');
  const forecastDown = async url => url.includes('/api/forecast') ? Promise.reject(Error('down')) : ok(region);
  assert.equal((await warmRegion('morro-bay', 'https://s.test/', forecastDown, {})).state, 'failed');
  let called = false;
  assert.deepEqual(await warmRegion('morro-bay', 'https://s.test/', async () => { called = true; return ok(region); }, {connection: {saveData: true}}), {state: 'skipped', paths: []});
  assert.equal(called, false, 'Save-Data fetches nothing');
});

test('the region warm-up skips startup copies a region\'s chart_files lacks, and fails open when the list is missing or malformed (RF0835-2)', async () => {
  const info = {assets: {protected_areas: 'data/protected-areas.geojson'}};
  const tail = ['data/protected-areas.geojson', 'regions/r/coverage.json', '/api/forecast?region=r'];
  const head = ['regions/r/region.json', 'regions/r/atlas-marks.json', 'regions/r/search-plan-index.json'];
  assert.deepEqual(regionWarmList('r', {...info, chart_files: []}), [...head, ...tail]);
  assert.deepEqual(regionWarmList('r', {...info, chart_files: ['poster.svg']}), [...head, 'regions/r/poster.svg', ...tail]);
  assert.deepEqual(regionWarmList('r', {...info, chart_files: ['shoreline-overview.geojson']}), [...head, 'regions/r/shoreline-overview.geojson', ...tail]);
  const full = regionWarmList('r', {});
  assert.deepEqual(full, [...head, 'regions/r/shoreline-overview.geojson', 'regions/r/poster.svg', '/api/forecast?region=r']);
  for (const bad of [undefined, null, 'poster.svg', ['poster.svg', 1], {0: 'poster.svg'}]) assert.deepEqual(regionWarmList('r', {chart_files: bad}), full, String(bad));
  // Contours belong to the Chart, not the landing warm-up. An unrelated Chart
  // file must not opt Monterey into startup shoreline, poster, or contour fetches.
  const monterey = JSON.parse(readFileSync(join(ROOT, 'dist/regions/monterey-point-sur/region.json'), 'utf8'));
  for (const chart_files of MONTEREY_NO_SHORELINE) {
    const asked = [];
    const fetchFn = async url => { asked.push(url); return {ok: true, json: async () => ({...monterey, chart_files}), blob: async () => new Blob([])}; };
    assert.equal((await warmRegion('monterey-point-sur', 'https://s.test/', fetchFn, {})).state, 'ready');
    assert.ok(asked.length > 3 && !asked.some(u => /shoreline-overview\.geojson|poster\.svg|depth-contours/.test(u)), asked.join(' '));
  }
});

test('every readout tile shows a source and an age, a stale one says stale, and the fleet line shows only when given', async () => {
  const {Readout, render, h} = await load();
  const readout = {readings: [...buoyReadings(FEED, {}, NOW), tideReading(TIDE, '9412110', 'Port San Luis', NOW)], feed: feedState(FEED, NOW)};
  const html = render(h(Readout, {data: readout}));
  const tiles = [...html.matchAll(/<li data-reading="([a-z]+)">(.*?)<\/li>/gs)];
  assert.deepEqual(tiles.map(m => m[1]), ['wind', 'swell', 'water', 'tide']);
  for (const [, id, tile] of tiles) {
    assert.match(tile, /<span class="ui-mono">(NDBC|NOAA) \d+ · \d+ (min|h)<\/span>/, `${id} shows source and age`);
    assert.match(tile, /<details class="ui-popover"/, `${id} has its basis in a disclosure`);
  }
  assert.deepEqual(tiles.filter(m => /data-state="stale"/.test(m[2])).map(m => m[1]), ['water']);
  assert.match(tiles[2][2], /<span class="ui-tile-stale ui-eyebrow">stale<\/span>/);
  assert.match(html, /<p class="landing-fresh ui-eyebrow" data-state="ok">Buoy feed updated 12 min ago<\/p>/);
  assert.match(html, /aria-labelledby="landing-readout-title"[^>]*><h2 id="landing-readout-title" class="landing-readout-title ui-eyebrow">Latest readings · Morro Bay &amp; Avila area<\/h2>/, 'the strip names the place, not the visitor\'s launch (#422)');
  assert.match(render(h(Readout, {data: {...readout, place: 'Cambria'}})), />Latest readings · Cambria area</);
  assert.match(render(h(Readout, {data: {...readout, place: 'Santa Barbara Area'}})), />Latest readings · Santa Barbara Area</, 'no second "area"');
  assert.deepEqual(['Morro Bay & Avila', ' Bay Area ', 'Greater area', 'Areas'].map(placeLabel), ['Morro Bay & Avila area', 'Bay Area', 'Greater area', 'Areas area']);
  assert.doesNotMatch(html, /landing-more/, 'no link without an address');
  assert.match(render(h(Readout, {data: readout, conditions: '/map?region=morro-bay&view=conditions'})), /<a class="landing-more" href="\/map\?region=morro-bay&amp;view=conditions">Hour by hour on the map<\/a>/);
  assert.doesNotMatch(html, /data-fleet/);
  assert.match(render(h(Readout, {data: readout, fleet: 'Fleet line text'})), /<p class="landing-fleet" data-fleet="true">Fleet line text<\/p>/);
  const late = render(h(Readout, {data: {...readout, feed: {age: '3 h', stale: true}}}));
  assert.match(late, /data-state="stale">Buoy feed stale, updated 3 h ago</);
});

test('RF2115-6 landing_layer_names_at_rest: no rule hides a layer name; the fixed rail only exists on a wide, tall screen', () => {
  const css = readFileSync(join(ROOT, 'web/landing/landing.css'), 'utf8');
  const rules = [...css.matchAll(/(^|\n)\s*([^{}\n@][^{}\n]*)\{([^}]*)\}/g)].map(m => [m[2].trim(), m[3]]).filter(([sel]) => /landing-dot-name/.test(sel));
  assert.ok(rules.length > 0, 'the name keeps its layout rule');
  for (const [sel, body] of rules) assert.doesNotMatch(body, /clip-path|opacity\s*:\s*0|visibility\s*:\s*hidden|position\s*:\s*absolute|display\s*:\s*none|text-overflow/, `${sel} leaves the name visible at rest`);
  assert.doesNotMatch(css, /landing-dots a:(hover|focus-visible) \.landing-dot-name/, 'hover and focus never decide whether the name shows');
  const wide = /@media \(min-width: 1280px\) and \(min-height: 700px\) \{([\s\S]*?)\n\}/.exec(css);
  assert.ok(wide, 'a wide and tall block exists');
  assert.match(wide[1], /\.landing-dots \{[^}]*position: fixed[^}]*max-width: 240px/);
  const broad = /@media \(min-width: 1024px\) \{([\s\S]*?)\n\}/.exec(css.slice(css.indexOf('.landing-more')));
  assert.doesNotMatch(broad[1], /landing-dots|landing-dot-name/, 'compact desktops keep the in-flow list');
});

test('layer dots link each rail entry into the app with that layer, keeping the ui switch', async () => {
  const {LayerDots, layerURL, DOT_CURRENT, DOT_LABELS, DEFAULT_CURRENT, RAIL_ENTRIES, render, h} = await load();
  assert.deepEqual(DOT_LABELS, Object.fromEntries(RAIL_ENTRIES.map(e => [e.id, e.label])), 'the dots carry the rail labels');
  const html = render(h(LayerDots, {href: 'https://s.test/?ui=v2&utm=x', region: 'morro-bay'}));
  assert.deepEqual([...html.matchAll(/data-layer="([a-z-]+)"/g)].map(m => m[1]), [...RAIL_IDS]);
  assert.match(html, /href="https:\/\/s\.test\/map\?region=morro-bay&amp;layers=seafloor&amp;ui=v2" data-layer="seafloor">.*?<span class="landing-dot-name">Seafloor<\/span>/s);
  assert.equal(layerURL('https://s.test/#x', 'morro-bay', 'swell'), 'https://s.test/map?region=morro-bay&layers=swell');
  // FE-20 (#482): the Currents dot names the source the rail's toggle turns on, so the map opens with Currents drawn.
  assert.equal(DOT_CURRENT, DEFAULT_CURRENT);
  assert.match(html, /href="https:\/\/s\.test\/map\?region=morro-bay&amp;layers=currents&amp;current=wcofs&amp;ui=v2" data-layer="currents">/);
});

test('landing_dots_es_and_en: the dots and their nav name follow the page language; links, order and preview ids stay the same', async () => {
  const {LayerDots, DOT_LABELS, dotLabels, railEntries, language, render, h} = await load();
  for (const lang of ['en', 'es']) assert.ok(isDeepStrictEqual(dotLabels(lang), Object.fromEntries(railEntries(lang).map(e => [e.id, e.label]))), `${lang}: the dots carry the rail labels`);
  assert.ok(isDeepStrictEqual(DOT_LABELS, dotLabels('en')), 'the English compatibility map');
  const props = {href: 'https://s.test/?ui=v2&utm=x', region: 'morro-bay'}, links = s => [...s.matchAll(/<a href="([^"]+)" data-layer="([a-z-]+)">/g)].map(m => `${m[1]} ${m[2]}`);
  const names = s => [...s.matchAll(/<span class="landing-dot-name">([^<]+)<\/span>/g)].map(m => m[1]);
  const en = render(h(LayerDots, props));
  assert.match(en, /<nav class="landing-dots" aria-label="Map layers">/);
  assert.deepEqual(names(en), RAIL_IDS.map(id => DOT_LABELS[id]));
  let es;
  language.value = 'es';
  try { es = render(h(LayerDots, props)); } finally { language.value = 'en'; }
  assert.match(es, /<nav class="landing-dots" aria-label="Capas del mapa">/);
  assert.deepEqual(names(es), RAIL_IDS.map(id => dotLabels('es')[id]));
  assert.ok(names(es).includes('Fondo marino') && names(es).includes('Oleaje y viento') && !names(es).includes('Seafloor'), 'Spanish names, not English');
  assert.deepEqual(links(es), links(en), 'the same links in the same order (ui switch, current=wcofs)');
  assert.equal(render(h(LayerDots, props)), en, 'back in English the dots are the old bytes');
  // Hover and focus report the layer id, never the translated name; leaving reports null.
  const seen = [], anchors = [], walk = v => { if (!v || typeof v !== 'object') return; if (Array.isArray(v)) return v.forEach(walk); if (v.type === 'a') anchors.push(v.props); walk(v.props?.children); };
  language.value = 'es';
  try { walk(LayerDots({...props, onPreview: id => seen.push(id)})); } finally { language.value = 'en'; }
  assert.equal(anchors.length, RAIL_IDS.length);
  for (const a of anchors) { a.onPointerEnter(); a.onPointerLeave(); a.onFocus(); a.onBlur(); }
  assert.deepEqual(seen, RAIL_IDS.flatMap(id => [id, null, id, null]));
});

let night;
/** NightMap.tsx and what it shares with the app, bundled for Node; MapLibre and the terrain renderer stay out (both load by dynamic import only). */
async function loadNight() {
  if (night) return night;
  const out = join(await mkdtemp(join(tmpdir(), 'night-')), 'night.mjs');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `
      export {NIGHT_SOURCES, NightNote, NightMap, nightCamera, nightCoastline, nightRegion, nightSource, nightState, nightStyle} from './web/landing/NightMap.tsx';
      export {currentsState} from './web/map/currents.ts';
      export {readPalette} from './web/map/palette.ts';
      export {render} from 'preact-render-to-string';
      export {h} from 'preact';`},
    bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact',
    external: ['*/maplibre.js', '*/terrain.js'],
  });
  night = await import(pathToFileURL(out).href);
  return night;
}

test('the night map frames the region with the harbor right of centre, over the hero\'s open water (FE-25)', async () => {
  const {nightCamera, nightRegion} = await loadNight();
  const region = JSON.parse(readFileSync(join(ROOT, 'regions/morro-bay/region.json'), 'utf8'));
  const asked = [];
  const info = await nightRegion('morro-bay', async url => { asked.push(url); return {ok: true, json: async () => region}; }, 'https://s.test/?ui=v2');
  assert.deepEqual(asked, ['https://s.test/regions/morro-bay/region.json']);
  assert.deepEqual([info.bounds, info.center, info.harbor, info.timezone], [region.bounds, region.map.center, {latitude: region.harbor.latitude, longitude: region.harbor.longitude}, 'America/Los_Angeles']);
  assert.deepEqual(info.localAreas.map(a => a.id), region.map.local_areas.map(a => a.id));
  assert.equal(await nightRegion('morro-bay', async () => ({ok: true, json: async () => ({...region, bounds: [1, 2]})}), 'https://s.test/'), null);
  assert.equal(await nightRegion('morro-bay', async () => ({ok: false, json: async () => region}), 'https://s.test/'), null);
  const [, south, , north] = info.bounds;
  const merc = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
  for (const [width, height, at] of [[1440, 900, 0.72], [1024, 768, 0.72], [390, 844, 0.62]]) {
    const c = nightCamera(info, width, height), world = 256 * 2 ** c.zoom;
    assert.ok(Math.abs((width / 2 + (info.harbor.longitude - c.longitude) / 360 * world) / width - at) < 1e-9, `harbor ${at * 100}% across at ${width} px`);
    assert.ok(Math.abs((merc(north) - merc(south)) / (2 * Math.PI) * world / height - 1) < 0.01, `the bounds fill ${height} px top to bottom`);
    assert.equal(c.latitude, (south + north) / 2);
  }
});

test('the night map keeps a region only when its timezone is absent or a zone Intl knows (RF1939-9)', async () => {
  const {nightRegion} = await loadNight();
  const region = JSON.parse(readFileSync(join(ROOT, 'regions/morro-bay/region.json'), 'utf8'));
  const read = async timezone => {
    const {timezone: _drop, ...rest} = region;
    return nightRegion('morro-bay', async () => ({ok: true, json: async () => timezone === undefined ? rest : {...rest, timezone}}), 'https://s.test/');
  };
  assert.equal((await read(undefined)).timezone, 'America/Los_Angeles', 'absent: the shared default zone');
  for (const zone of ['America/Los_Angeles', 'UTC']) assert.equal((await read(zone)).timezone, zone);
  for (const bad of ['Mars/Base', '', 42, null, 'A'.repeat(65)]) assert.equal(await read(bad), null, `${JSON.stringify(bad)} is refused without throwing`);
});

test('the night map draws the first listed source with a fresh frame, the night style with the landing glow, and notes the currents basis once drawn (no source credit)', async () => {
  const {NIGHT_SOURCES, NightNote, currentsState, nightSource, nightState, nightStyle, readPalette, render, h} = await loadNight();
  const now = new Date('2026-10-07T12:20:00Z'), cells = [{lat: 35.3, lon: -121, uMs: 0.2, vMs: 0.1, speedKnots: 0.43, towardDeg: 63}];
  const field = (id, kind, extra) => ({id, kind, label: id, fetchedAt: '2026-10-07T12:00:00Z', nativeResolutionKm: kind === 'forecast' ? 4 : 6, sampleStride: 1, surfaceOnly: true, ...extra});
  const forecast = field('wcofs', 'forecast', {issuedAt: '2026-10-07T03:00:00Z', frames: [{validAt: '2026-10-07T12:00:00Z', cells}]});
  const radar = field('hfr-6', 'observation', {frames: [{validAt: '2026-10-07T11:00:00Z', cells}]});
  const staleForecast = {...forecast, issuedAt: '2026-10-05T03:00:00Z'};
  assert.deepEqual(NIGHT_SOURCES, ['wcofs', 'hfr-6', 'hfr-1']);
  assert.equal(nightSource([radar, forecast], now), 'wcofs', 'the forecast first while it is fresh');
  assert.equal(nightSource([radar, staleForecast], now), 'hfr-6', 'observed radar when the forecast cycle is too old');
  assert.equal(nightSource([staleForecast], now), 'wcofs', 'none fresh: the forecast, which then draws nothing and says why');
  assert.equal(nightSource(undefined, now), 'wcofs');

  const palette = readPalette(name => /^map-.*-(?:opacity|width)$/.test(name) ? '1' : `token(${name})`);
  const style = nightStyle(palette, 'https://s.test/feeds/tiles/basemap/a.pmtiles', 'https://s.test/?ui=v2', 'morro-bay');
  assert.equal(style.name, 'SkipperCast basemap (night)');
  assert.equal(style.glyphs, `https://s.test/basemap/glyphs/v/${GLYPH_VERSION}/{fontstack}/{range}.pbf`);
  assert.equal(style.sources.coastline.data, 'https://s.test/regions/morro-bay/shoreline-overview.geojson', 'the light overview shoreline (#617)');
  assert.deepEqual(style.layers.slice(-2).map(l => [l.id, l.paint['line-color'], l.paint['line-opacity']]), [['coastline-glow', 'token(depth-0)', 0.45], ['coastline', 'token(flow)', 0.9]], 'the coastline last, in the SVG\'s glow');
  const colours = style.layers.flatMap(l => Object.entries(l.paint ?? {}).filter(([k]) => k.endsWith('-color')).map(([, v]) => v));
  assert.ok(colours.length > 5 && colours.every(v => /^token\([a-z0-9-]+\)$/.test(v)), 'every colour is a token');

  try {
    nightState.value = 'loading';
    assert.equal(render(h(NightNote, {})), '', 'no note before the map draws');
    nightState.value = 'ready';
    assert.equal(render(h(NightNote, {})), '', 'MAP-SOURCES-PAGE-1: no basemap credit once drawn; the Sources page names it');
    currentsState.value = {drawn: {}, note: '', reason: '', basis: 'NOAA WCOFS surface forecast, about 4 km, issued 3 h ago; arrows follow the toward-bearing and their motion is illustrative.'};
    assert.match(render(h(NightNote, {})), /<p class="landing-credit" data-credit="currents">Currents: NOAA WCOFS surface forecast, about 4 km, issued 3 h ago; arrows follow the toward-bearing and their motion is illustrative\.<\/p>$/);
    assert.doesNotMatch(render(h(NightNote, {})), /OpenStreetMap|Protomaps/);
    nightState.value = 'failed';
    assert.equal(render(h(NightNote, {})), '', 'a failed map notes nothing');
  } finally { nightState.value = 'loading'; }
});

test('the night map draws only the shoreline form region.json lists, and none when it lists neither (RF0850-7)', async () => {
  const {nightRegion, nightStyle, readPalette} = await loadNight();
  const palette = readPalette(name => /^map-.*-(?:opacity|width)$/.test(name) ? '1' : `token(${name})`), archive = 'https://s.test/feeds/tiles/basemap/a.pmtiles', page = 'https://s.test/?ui=v2';
  const base = nightStyle(palette, archive, page, 'morro-bay');
  assert.deepEqual(nightStyle(palette, archive, page, 'morro-bay', null), base, 'null draws exactly as before');
  assert.equal(base.sources.coastline.data, 'https://s.test/regions/morro-bay/shoreline-overview.geojson');
  const morro = JSON.parse(readFileSync(join(ROOT, 'dist/regions/morro-bay/region.json'), 'utf8'));
  const charts = ['depth-contours-overview.geojson', 'depth-contours.geojson', 'land-water-lines.json',
    'land-water.json', 'poster.svg', 'shoreline-overview.geojson', 'shoreline.geojson'];
  const references = ['depth-reference-overview.geojson', 'depth-reference.geojson'];
  const paired = [...charts, ...references].sort();
  assert.deepEqual([...morro.chart_files].sort(), Object.hasOwn(morro, 'contour_reference') ? paired : charts);
  for (const files of [morro.chart_files, charts, paired]) {
    assert.deepEqual(nightStyle(palette, archive, page, 'morro-bay', files), base, 'prefer the overview with or without retained contours');
  }
  const full = nightStyle(palette, archive, page, 'morro-bay', ['shoreline.geojson']);
  assert.equal(full.sources.coastline.data, 'https://s.test/regions/morro-bay/shoreline.geojson', 'only the full shoreline listed');
  assert.deepEqual(full.layers, base.layers);
  assert.deepEqual(full.layers.slice(-2).map(l => l.id), ['coastline-glow', 'coastline']);
  for (const listed of [[], ['poster.svg', 'land-water.json'], references]) {
    const none = nightStyle(palette, archive, page, 'morro-bay', listed);
    assert.equal(none.sources.coastline, undefined, `no coastline source for ${JSON.stringify(listed)}`);
    assert.ok(none.layers.every(l => l.source !== 'coastline'));
    assert.equal(none.layers.length, base.layers.length - 2);
    assert.deepEqual(none.layers, base.layers.slice(0, -2), 'the basemap layers unchanged');
    assert.deepEqual(Object.keys(none.sources), Object.keys(base.sources).filter(k => k !== 'coastline'));
  }

  const region = JSON.parse(readFileSync(join(ROOT, 'regions/morro-bay/region.json'), 'utf8'));
  const parse = async chart => nightRegion('morro-bay', async () => ({ok: true, json: async () => ({...region, ...chart})}), page);
  const listed = await parse({chart_files: ['poster.svg']});
  assert.deepEqual(listed.chartFiles, ['poster.svg']);
  assert.deepEqual([listed.bounds, listed.center, listed.harbor], [region.bounds, region.map.center, {latitude: region.harbor.latitude, longitude: region.harbor.longitude}]);
  for (const chart of [{chart_files: undefined}, {chart_files: null}, {chart_files: 'shoreline.geojson'}, {chart_files: [1]}, {chart_files: ['poster.svg', 2]}]) {
    const info = await parse(chart);
    assert.equal(info.chartFiles, null, `malformed ${JSON.stringify(chart.chart_files)}: fail open`);
    assert.deepEqual([info.bounds, info.center], [region.bounds, region.map.center]);
  }

  const monterey = JSON.parse(readFileSync(join(ROOT, 'dist/regions/monterey-point-sur/region.json'), 'utf8'));
  for (const chart_files of MONTEREY_NO_SHORELINE) {
    const asked = [];
    const info = await nightRegion('monterey-point-sur', async url => { asked.push(url); return {ok: true, json: async () => ({...monterey, chart_files})}; }, page);
    assert.deepEqual([asked, info.chartFiles], [['https://s.test/regions/monterey-point-sur/region.json'], chart_files]);
    const style = nightStyle(palette, archive, page, 'monterey-point-sur', info.chartFiles);
    assert.equal(style.sources.coastline, undefined);
    assert.doesNotMatch(JSON.stringify(style), /shoreline/, 'no shoreline listed: no shoreline request at all');
  }
});

test('MapLibre and the night map load only by dynamic import, after first paint (FE-25, design § 13)', () => {
  const main = readFileSync(join(ROOT, 'web/landing/main.tsx'), 'utf8'), map = readFileSync(join(ROOT, 'web/landing/NightMap.tsx'), 'utf8');
  assert.match(main, /import\('\.\/NightMap\.tsx'\)/);
  assert.doesNotMatch(main, /from '\.\/NightMap/, 'main.tsx never imports the night map statically');
  assert.match(main, /afterFirstPaint\(nightMap\)/);
  assert.match(main, /if \(saveData\(navigator\) \|\| !webgl2\(\)\) return;/, 'Save-Data or no WebGL2: MapLibre is never fetched and the shoreline stays');
  assert.match(map, /import\('\.\.\/map\/maplibre\.js'\)/);
  assert.doesNotMatch(map.replace(/^import type [^;]+;$/gm, ''), /from '[^']*(?:maplibre|pmtiles|three|coast3d|embed)[^']*'/, 'MapLibre types only; no renderer');
});

test('Save-Data keeps the landing to the static shoreline (FE-25 review)', () => {
  assert.equal(saveData({connection: {saveData: true}}), true);
  for (const nav of [{connection: {saveData: false}}, {connection: null}, {connection: {}}, {}, null, undefined, {connection: {saveData: 'true'}}]) assert.equal(saveData(nav), false, JSON.stringify(nav));
});

test('the Currents preview dims the map only while streamlines are drawn (FE-25 review)', async () => {
  const {NightMap, currentsState, render, h} = await loadNight();
  const props = {page: 'https://s.test/', region: 'morro-bay'};
  const before = currentsState.value;
  try {
    currentsState.value = {...before, drawn: null};
    assert.doesNotMatch(render(h(NightMap, props)), /data-currents/);
    currentsState.value = {...before, drawn: {}};
    assert.match(render(h(NightMap, props)), /<div class="landing-night" data-state="loading" data-currents="drawn" aria-hidden="true"><\/div>/);
  } finally { currentsState.value = before; }
  const css = readFileSync(join(ROOT, 'web/landing/landing.css'), 'utf8');
  const dims = [...css.matchAll(/^([^{}\n]*maplibregl-canvas[^{}\n]*)\{[^}]*opacity:\s*0\.45/gm)].map(m => m[1].trim());
  assert.deepEqual(dims, ['.landing[data-preview="currents"] .landing-night[data-currents="drawn"] .maplibregl-canvas'], 'the only dimming rule needs drawn streamlines');
});

test('the landing warms the app\'s first-paint files once, at low priority, and nothing under Save-Data (#617)', async () => {
  const list = {warm: ['/assets/app.1111111111.js', '/assets/app.2222222222.css', 'https://elsewhere.test/x.js', '/regions/morro-bay/region.json', 7]};
  assert.deepEqual(warmList(list), ['/assets/app.1111111111.js', '/assets/app.2222222222.css'], 'hashed same-origin assets only, never region data');
  assert.deepEqual(warmList(null), []);
  const asked = [];
  const fetchFn = async (url, init) => { asked.push([url, init?.priority ?? init?.cache]); return {ok: true, json: async () => list, blob: async () => new Blob([])}; };
  assert.deepEqual(await warmApp(fetchFn, {connection: {saveData: false}}), ['/assets/app.1111111111.js', '/assets/app.2222222222.css']);
  assert.deepEqual(asked, [['/precache.json', 'no-cache'], ['/assets/app.1111111111.js', 'low'], ['/assets/app.2222222222.css', 'low']]);
  asked.length = 0;
  assert.deepEqual(await warmApp(fetchFn, {connection: {saveData: true}}), []);
  assert.deepEqual(asked, [], 'Save-Data: no request at all');
  assert.deepEqual(await warmApp(async () => { throw new Error('offline'); }, {}), [], 'a failure is quiet');
});

test('SC1922-05 reserved_slots: inert placeholders in the app host, the phone reservations in the stylesheets, the real hero, hosts and footer untouched', () => {
  const page = readFileSync(join(ROOT, 'dist/landing.html'), 'utf8');
  const css = readFileSync(join(ROOT, 'web/landing/landing.css'), 'utf8'), input = readFileSync(join(ROOT, 'web/landing/port-input.css'), 'utf8');
  const app = /<div id="landing-app" class="landing-host">([\s\S]*?)<\/div>\s*<\/main>\s*<div id="landing-dots"/.exec(page);
  assert.ok(app, 'the app host still opens with its own tag and holds only the placeholders');
  const slots = [...app[1].matchAll(/<div class="landing-slot landing-slot--(readout|form)" aria-hidden="true"><\/div>/g)].map(m => m[1]);
  assert.ok(isDeepStrictEqual(slots, ['readout', 'form']), 'a readout slot, then a form slot, empty and hidden from assistive technology');
  assert.equal(app[1].replace(/<div class="landing-slot[^>]*><\/div>/g, ''), '', 'no words, controls or focusable parts in the host before the module');
  assert.doesNotMatch(page, /landing-slot[^>]*(?:tabindex|href|<button|<input)/);
  assert.ok(page.indexOf('landing-lede') < page.indexOf('id="landing-app"') && page.indexOf('id="landing-app"') < page.indexOf('id="landing-dots"'), 'the hero, then the app host, then the dots');
  for (const id of ['landing-night', 'landing-shore', 'landing-dots', 'landing-credit']) assert.match(page, new RegExp(`<div id="${id}" class="landing-host"></div>`), `${id} stays an empty host`);
  // the placeholders show on a phone only, and mounting replaces them (main.tsx mount: host.replaceChildren())
  assert.match(css, /\.landing-slot \{ display: none; \}/);
  const phone = /@media \(max-width: 599px\) \{\s*\.landing \{([\s\S]*?)\n  \}\n  \.landing-slot \{ display: block; \}([\s\S]*?)\n\}/.exec(css);
  assert.ok(phone, 'the phone block holds the reservations');
  for (const name of ['tiles', 'foot', 'actions', 'note', 'results', 'dots', 'readout', 'form']) assert.match(phone[1], new RegExp(`--landing-${name}-h:`), `--landing-${name}-h is defined for the phone`);
  assert.doesNotMatch(phone[1], /--landing-credit-h/, 'MAP-SOURCES-PAGE-1: no reservation for the retired shoreline credit');
  assert.match(phone[2], /\.landing-slot--readout \{ min-height: var\(--landing-readout-h\); \}/);
  assert.match(phone[2], /\.landing-slot--form \{ min-height: var\(--landing-form-h\); \}/);
  assert.match(phone[2], /\.landing-tiles \{ min-height: var\(--landing-tiles-h\); \}/);
  assert.match(phone[2], /#landing-dots \{ display: block; min-height: var\(--landing-dots-h\); \}/);
  assert.doesNotMatch(phone[2], /#landing-credit/, 'the credit slot no longer reserves height');
  assert.match(css, /#landing-app \{ display: flex; flex-direction: column; gap: var\(--space-4\); \}/);
  assert.doesNotMatch(css, /\.landing-host \{[^}]*(?:min-height|min-block-size)/, 'no blanket host sizing: the decorative night and shoreline hosts stay display: contents');
  assert.match(css, /\.landing-host \{ display: contents; \}/);
  // the form's results and actions reserve only inside the landing, so the app's dialog and first-run sheet keep their sizing
  assert.match(input, /@media \(max-width: 599px\) \{\s*\.landing \.port-input-results \{ min-height: var\(--landing-results-h\); \}\s*\.landing \.port-input-actions \{ min-height: var\(--landing-actions-h\); \}\s*\}/);
  assert.doesNotMatch(input.replace(/@media \(max-width: 599px\) \{\s*\.landing \.port-input-results[\s\S]*?\n\}\n/, ''), /--landing-/, 'no shared or app rule reads a landing reservation');
});
