import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import vm from 'node:vm';
import original from '../release/rebuild-a/server/edition.mjs';
import {addChartNames} from '../scripts/guest-chart-names.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url);
const {scope} = original;
const bytes = path => readFile(path, 'utf8');
let dist, root, edition;

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-chart-'));
  root = join(dist, 'client', scope);
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), join(dist, 'server/edition.mjs'));
  // Run the actual UI modules, without copying artwork or depending on dist.
  await cp(new URL('client' + scope, kit), root, {
    recursive: true,
    filter: path => !extname(path) || path.endsWith('.js')
  });
  await addChartNames(dist);
  edition = (await import(pathToFileURL(join(dist, 'server/edition.mjs')))).default;
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

const file = id => edition.staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js'));
const moduleFor = id => import(pathToFileURL(join(root, file(id))));

test('the built worker gives an unsaved guide a way back without caching the error', async () => {
  const origin = 'https://sc.test', guide = scope + 'species/lingcod';
  const handlers = {}, saved = new Map();
  const self = {
    location: {origin}, registration: {scope: origin + scope},
    addEventListener: (type, handler) => { handlers[type] = handler; }
  };
  const caches = {open: async () => ({
    match: async path => saved.get(path)?.clone(),
    put: async (path, response) => saved.set(path, response)
  })};
  let online = false;
  const fetch = async path => {
    if (!online) throw new TypeError('Offline');
    if (path !== guide) return new Response('Missing', {status: 404});
    return new Response('<h1>Lingcod</h1>', {headers: {'Content-Type': 'text/html'}});
  };
  vm.runInNewContext(edition.sw, {self, caches, URL, Headers, Response, AbortSignal, fetch});
  const read = (path, mode = 'navigate') => {
    let answer;
    handlers.fetch({request: {url: origin + path, method: 'GET', mode}, respondWith: p => { answer = p; }});
    return answer;
  };

  const miss = await read(guide + '?from=discard');
  assert.equal(miss.status, 200);
  assert.match(miss.headers.get('Content-Type'), /^text\/html/);
  assert.equal(miss.headers.get('Cache-Control'), 'no-store');
  assert.equal(miss.headers.get('Referrer-Policy'), 'no-referrer');
  assert.match(miss.headers.get('X-Robots-Tag'), /noindex/);
  assert.match(miss.headers.get('Content-Security-Policy'), /default-src 'none'/);
  const body = await miss.text();
  assert.match(body, /<h1>Reconnect to open this guide<\/h1>/);
  assert.deepEqual([...body.matchAll(/href="([^"]+)"/g)].map(m => m[1]),
    [scope + 'style.css', scope, scope + 'species', guide]);
  assert.doesNotMatch(body, /discard|<script|<form/);
  assert.equal(saved.size, 0);
  assert.equal((await read(guide, 'cors')).status, 503);
  assert.equal((await read(scope + 'data/morro-bay.json', 'cors')).status, 503);
  assert.match(await (await read(scope + 'rules')).text(), /Reconnect for ocean rules/);
  assert.equal(read(scope + 'species/lingcod/extra'), undefined);
  assert.equal(read('/species/lingcod'), undefined);

  online = true;
  assert.equal((await read(scope + 'species/unknown')).status, 404);
  assert.equal(await (await read(guide)).text(), '<h1>Lingcod</h1>');
  online = false;
  assert.equal(await (await read(guide)).text(), '<h1>Lingcod</h1>');
  assert.deepEqual([...saved.keys()], [guide]);
});

test('the visible time names the clock and the marine notice remains audible', async () => {
  const {mapView} = await moduleFor('views');
  const {windowStart} = await moduleFor('day');
  const day = '2026-12-17', start = windowStart(day, 7);
  const trip = {slot: 7, day, mode: 'Boat', place: {id: 'morro-bay'}, area: {name: 'Morro Bay'},
    guide: {species: [], history: {}}};
  for (const [offset, phase] of [[0, ''], [1, 'Window started'], [10800, 'Window ended']]) {
    for (const warning of [false, true]) {
      const html = String(mapView({...trip, now: start + offset, r: {start, warnings: warning ? [{}] : []}}));
      const clock = html.match(/<button class="map-clock"[\s\S]*?<\/button>/)[0];
      assert.doesNotMatch(clock, /aria-label(?:ledby)?=/);
      assert.ok(clock.includes('7–10 am'));
      assert.ok(clock.includes('aria-description="7 am – 10 am PT' + (phase ? ' · ' + phase : '') + '"'));
      assert.equal(clock.includes('<span class="sr">Check marine notice</span>'), warning);
    }
  }
});

test('a numbered pin uses its visible name and keeps the complete spot description', async () => {
  const {pinButtons} = await moduleFor('spots');
  const html = String(pinButtons([{name: 'Rock · 3 mi', prefix: 'Rock · ', sign: 1, cell: {score: 6}}]));
  assert.doesNotMatch(html, /aria-label(?:ledby)?=/);
  assert.match(html, /aria-description="Spot 1, Rock · 3 mi, Fishing 6 out of 10"/);
  assert.match(html, /<b>1<\/b>.*<span>Rock · <\/span>3 mi.*<strong>6<small>\/10<\/small>/);
});

test('the preload and offline shell use complete versions without replacing old files', async () => {
  const ids = ['app', 'views', 'map', 'spots'];
  assert.equal(edition.scope, scope);
  assert.deepEqual(edition.staticFiles, [...original.staticFiles, ...ids.map(file)]);
  for (const id of ids) {
    const name = file(id);
    const hash = createHash('sha256').update(await bytes(join(root, name))).digest('hex');
    assert.equal(name, id + '.' + hash.slice(0, 16) + '.js');
    assert.ok(edition.sw.includes("'/" + name + "'"));
    assert.equal(await bytes(join(root, id + '.js')), await bytes(new URL('client' + scope + id + '.js', kit)));
  }
  for (const id of ['app', 'views']) assert.ok(edition.html.includes(scope + file(id) + '"'));
  assert.ok((await bytes(join(root, file('map')))).includes("'./" + file('spots') + "'"));
  const regionName = module => module.sw.match(/const regions = .*;/)[0];
  assert.equal(regionName(edition), regionName(original));
});

test('a second tab can still load the cached chart before worker activation', async () => {
  const app = await bytes(join(root, file('app')));
  const loader = app.match(/async function loadChart\(\) \{[\s\S]*?\n\}/)[0];
  const fixture = join(root, 'chart-loader-test.mjs');
  // Run the generated loader and its real imports with only the browser
  // capabilities supplied by the test. No live storage or DOM is involved.
  await writeFile(fixture, 'export function load(navigator, caches) {\n' + loader + '\nreturn loadChart();\n}');
  const {load} = await import(pathToFileURL(fixture));
  const previous = 'sc-rebuild-' + scope + '-' + original.sw.match(/const name = prefix \+ '(.*?)';/)[1];
  const installed = {serviceWorker: {controller: {}}};
  const oldCache = {has: async name => name === previous};
  const oldChart = await import(pathToFileURL(join(root, 'map.js')));
  const current = await moduleFor('map');
  assert.notEqual(current, oldChart);
  assert.equal(await load(installed, oldCache), oldChart);
  assert.equal(await load(installed, {has: async () => false}), current);
  assert.equal(await load({}, oldCache), current);
  assert.equal(await load(installed, {has: async () => { throw Error('Storage unavailable'); }}), current);
  assert.equal(await load(installed, oldCache), oldChart);
});
