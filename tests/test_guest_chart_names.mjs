import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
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
