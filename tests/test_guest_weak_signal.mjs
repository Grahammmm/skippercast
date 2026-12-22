// AGE-5105 (duet #451): the guest app on a weak link. One test per fix: a dead request opens the saved copy after three
// seconds, a slow or dropping first visit keeps trying, a port with no forecast labels its score, and the offline map
// says when its forecast was saved. Offline: the edition is built from the verified kit into a temporary folder.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runInNewContext} from 'node:vm';
import {transform} from 'esbuild';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope} = original, origin = 'https://sc.test';
let dist, root, edition;
const file = id => edition.staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js'));
const load = id => import(pathToFileURL(join(root, file(id))));
// The entry ships without its spaces. Print it again, so that a case can find and run one function of it.
const printed = async () => (await transform(await readFile(join(root, file('app')), 'utf8'), {format: 'esm', target: 'es2022', charset: 'utf8'})).code;
const data = async id => JSON.parse(await readFile(new URL('client' + scope + 'data/' + id + '.json', kit), 'utf8'));
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-weak-'));
  root = join(dist, 'client', scope);
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), join(dist, 'server/edition.mjs'));
  await cp(new URL('client' + scope, kit), root, {recursive: true,
    filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  edition = (await import(pathToFileURL(join(dist, 'server/edition.mjs')))).default;
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

/** The worker's answer to opening the app. `fetch` is the network; `advance` moves its clock. */
function open(fetch, saved) {
  const events = {}, timers = [];
  let clock = 0;
  const self = {location: {origin}, registration: {scope: origin + scope}, addEventListener: (k, f) => { events[k] = f; }};
  const caches = {open: async () => ({match: async () => saved?.clone(), put: async () => {}})};
  runInNewContext(edition.sw, {self, caches, URL, Headers, Response, AbortSignal, fetch,
    setTimeout: (run, ms) => { timers.push({run, at: clock + ms}); return timers.length; }, clearTimeout: id => { if (timers[id - 1]) timers[id - 1].run = null; }});
  let answer;
  const request = {method: 'GET', url: origin + scope, mode: 'navigate', cache: 'default', headers: new Headers()};
  events.fetch({request, respondWith: p => { answer = Promise.resolve(p); }, waitUntil() {}});
  let result; answer.then(r => { result = r; });
  return {result: () => result, async advance(ms) { await settle(); clock += ms; for (const t of timers) if (t.run && t.at <= clock) { const run = t.run; t.run = null; run(); } await settle(); }};
}
// Node's own Response reports type "default"; a same-origin network answer is "basic".
const network = (body, init) => Object.defineProperty(new Response(body, init), 'type', {value: 'basic'});

test('a dead request opens the saved copy after three seconds, and a live one always wins', async () => {
  const saved = new Response('saved'), dead = () => new Promise(() => {});
  const stuck = open(dead, saved);
  await stuck.advance(2900);
  assert.equal(stuck.result(), undefined, 'the network has its three seconds');
  await stuck.advance(200);
  assert.equal(await stuck.result().text(), 'saved');

  const quick = open(async () => network('new release'), saved);
  await quick.advance(0);
  assert.equal(await quick.result().text(), 'new release', 'a rollback still reaches a connected phone');
  const moved = open(async () => Object.defineProperty(new Response(null), 'type', {value: 'opaqueredirect'}), saved);
  await moved.advance(0);
  assert.equal(moved.result().type, 'opaqueredirect');
  const broken = open(async () => { throw Error('no route'); }, saved);
  await broken.advance(0);
  assert.equal(await broken.result().text(), 'saved', 'a failed request does not wait');

  // Headers arrive, then the page stalls: that is a dead link too.
  const half = open(async () => network(new ReadableStream({start(c) { c.enqueue(new TextEncoder().encode('<html>')); }})), saved);
  await half.advance(3100);
  assert.equal(await half.result().text(), 'saved');

  let arrive;
  const first = open(() => new Promise(resolve => { arrive = resolve; }), undefined);
  await first.advance(20000);
  assert.equal(first.result(), undefined, 'with no saved copy it keeps waiting');
  arrive(network('late'));
  await first.advance(0);
  assert.equal(await first.result().text(), 'late');
});

/** Run the starter with a fake page that names `files`. `reply(url, n)` answers the nth request for a file. */
async function starter({started = false, failed = false, online = true, tries = 0, files = ['a.js', 'b.js', 'a.js'], reply}) {
  const line = {textContent: 'Opening your coast…'}, calls = [], listeners = {}, store = new Map([['rebuild-a-slow-start', String(tries)]]);
  let reloads = 0;
  const window = {addEventListener: (k, f) => { listeners[k] = f; }}, pageUrl = origin + scope;
  runInNewContext(await readFile(join(root, file('slow-start')), 'utf8'), {window, URL, AbortSignal: {timeout: () => undefined}, navigator: {onLine: online},
    setTimeout: (run, ms) => { if (ms < 10000) setImmediate(run); },
    sessionStorage: {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v)},
    location: {href: pageUrl, reload: () => { reloads++; }},
    fetch: async url => { calls.push(url); return reply(url, calls.filter(u => u === url).length); },
    document: {readyState: 'complete', documentElement: {hasAttribute: name => name === 'data-reopen' ? failed : started},
      querySelector: s => s.endsWith(' p') ? line : null, querySelectorAll: () => files.map((file, i) => i === files.length - 1 ? {src: file} : {href: file})}});
  await settle(); await settle();
  return {line: line.textContent, calls, reloads, tries: store.get('rebuild-a-slow-start'), window};
}

test('a dropping link fetches the app one file at a time, says it is slow and reopens', async () => {
  assert.match(edition.html, new RegExp(`<script async src="${scope}${file('slow-start')}"></script>`));
  assert.ok(edition.sw.includes(`'/${file('slow-start')}'`), 'saved with the app');
  // A page that arrived just before a release still asks for the starter it names, byte for byte.
  const starters = edition.staticFiles.filter(f => f.startsWith('slow-start.'));
  assert.deepEqual(starters, ['slow-start.7fee980d46b0b7e7.js', 'slow-start.8738f4bd9e84a486.js', file('slow-start')]);
  for (const f of starters) assert.equal(createHash('sha256').update(await readFile(join(root, f))).digest('hex').slice(0, 16), f.split('.')[1]);
  const ok = {ok: true, status: 200, text: async () => ''};
  const page = origin + scope;
  const flaky = await starter({reply: async (url, n) => { if (url === 'a.js' && n < 3) throw Error('dropped'); return ok; }});
  assert.deepEqual(flaky.calls, ['a.js', 'a.js', 'a.js', 'b.js', page], 'in order, each until it arrives, the page last');
  assert.deepEqual([flaky.reloads, flaky.tries], [1, '1']);
  assert.equal(flaky.line, 'Slow connection. Still trying…');
  const fine = await starter({started: true, reply: async () => ok});
  assert.deepEqual([fine.calls, fine.reloads, fine.line], [[], 0, 'Opening your coast…'], 'a started app is left alone');
  const spent = await starter({tries: 3, reply: async () => ok});
  assert.deepEqual([spent.calls, spent.reloads], [[], 0], 'it never reopens for good');
  assert.match(spent.line, /too slow or keeps dropping/);
  const offline = await starter({online: false, reply: async () => ok});
  assert.deepEqual([offline.calls, offline.line], [[], 'Reconnect to open your coast.']);
});

test('the starter also fetches the planner files that only the app names', async () => {
  // The page of the port list leaves these out. app.js asks for them.
  const left = [...edition.html.matchAll(/href="([^"]+\.js)" fetchpriority="low"/g)].map(([, url]) => origin + url);
  const app = origin + scope + file('app'), body = await readFile(join(root, file('app')), 'utf8'), drops = left.at(-1);
  const page = await starter({started: true, failed: true, files: [origin + scope + 'style.css', app], reply: async (url, n) => {
    if (url === drops && n < 4) throw Error('dropped');
    return {status: 200, text: async () => url === app ? body : ''};
  }});
  assert.ok(left.length > 5, 'the page marks what the port list can wait for');
  for (const url of left) assert.equal(page.calls.filter(u => u === url).length, url === drops ? 4 : 1, url);
  for (const id of ['map', 'spots', 'picker', 'coast']) assert.ok(!page.calls.includes(origin + scope + file(id)), 'only the planner: ' + id);
  assert.deepEqual([page.calls.at(-1), page.reloads], [origin + scope, 1], 'the page last, then it reopens');
});

test('a module that fails is recovered whether the starter arrives before the failure or after it', async () => {
  const app = await printed();
  const code = app.match(/let reopening = false;\nplanner\.catch\(\(\) => \{[\s\S]*?\n\}\);\n/)[0];
  const ok = {ok: true, status: 200, text: async () => ''};
  /** The app's planner rejects. `here` says whether the starter has already arrived. */
  const reject = async here => {
    const marks = new Set(), asked = [];
    const planner = Promise.reject(Error('dropped'));
    const context = {planner, slow() {}, missing() {}, document: {documentElement: {setAttribute: name => marks.add(name)}}};
    if (here) context.guestReopen = () => { asked.push(1); return true; };
    const reopening = runInNewContext(code + '() => reopening', context);
    await settle();
    return {marks, asked: asked.length, reopening: reopening()};
  };
  const before = await reject(true);
  assert.deepEqual([before.asked, before.reopening], [1, true], 'the starter is here: it is asked at once');
  const after = await reject(false);
  assert.deepEqual([after.asked, after.reopening], [0, false], 'not here yet: the app may show its own screen');
  const late = await starter({started: true, failed: after.marks.has('data-reopen'), reply: async () => ok});
  assert.deepEqual([late.reloads, late.tries, late.calls.length], [1, '1', 3], 'it arrives, sees the failure and reopens');
  // Both orders reopen once: the app's request and the starter's own check share one run.
  assert.equal(late.window.guestReopen(), true);
  assert.equal(late.tries, '1');
  const spent = await starter({started: true, failed: true, tries: 3, reply: async () => ok});
  assert.deepEqual([spent.reloads, spent.calls, spent.line], [0, [], 'Opening your coast…'], 'used up: the app keeps its own screen');
});

test('a slow first visit tries the port list and guide three times before giving up', async () => {
  const app = await printed();
  const code = app.match(/const slowText = [\s\S]*?\nfunction slow\(\) \{[\s\S]*?\n\}\nasync function patient[\s\S]*?\n\}\n/)[0];
  assert.match(app, /patient\(placesURL\)/);
  assert.match(app, /patient\(guideURL, choice\.signal\)/);
  const run = async (failures, online = true) => {
    const line = {textContent: 'Opening your coast…'}, limits = [];
    const patient = runInNewContext(code + 'patient', {tr: t => t, element: () => ({}), navigator: {onLine: online}, clearTimeout() {},
      setTimeout: (f, ms) => { if (ms < 8000) setImmediate(f); }, AbortSignal: {timeout: ms => { limits.push(ms); return {}; }},
      root: {querySelector: s => s.endsWith(' p') ? line : null, hasAttribute: () => false},
      load: async () => { if (limits.length <= failures) throw Error('timeout'); return 'guide'; }});
    return {result: await patient('/guide').catch(error => error.message), limits, line: line.textContent};
  };
  assert.deepEqual(await run(0), {result: 'guide', limits: [15000], line: 'Opening your coast…'});
  assert.deepEqual(await run(2), {result: 'guide', limits: [15000, 30000, 45000], line: 'Slow connection. Still trying…'});
  assert.equal((await run(3)).result, 'timeout');
  assert.deepEqual((await run(9, false)).limits, [15000], 'offline is not slow');
  assert.ok(app.includes('"The connection is too slow or keeps dropping. Try again in a moment." : "Reconnect to load your saved places."'));
});

/** A Trip context for Morro Bay, with or without a saved forecast. */
async function context(pack) {
  const places = await data('places'), guide = await data('guide'), {outlook} = await load('day');
  const now = Date.parse('2026-12-18T14:00:00Z') / 1000, place = places.ports.find(p => p.id === 'morro-bay');
  const point = {seaAt: now, windAt: now, hours: Array.from({length: 12}, (_, i) => [now + i * 3600, 4, 6, 90, 2, 10, 2, 9, 9000])};
  const base = {places, guide, place, area: places.areas.find(a => a.region === place.region), mode: 'Boat', target: 'lingcod', view: 'trip', day: '2026-12-18', slot: 7,
    now, heat: true, mapGroup: '', messages: [], pins: [], regionReady: null, offline: false,
    pack: pack ? {id: place.region, saved: now, points: {[place.point]: point}, buoys: [], zones: [], tides: {}} : null};
  return {...base, r: outlook(base)};
}

test('a score with no forecast behind it is called a season guide everywhere on Trip', async () => {
  const {trip, fishingDetails, panel} = await load('views');
  for (const offline of [false, true]) {
    const bare = {...await context(false), offline}, page = String(trip(bare));
    assert.match(page, /class="score" data-do="scores">[\s\S]*?<small>No forecast · season guide<\/small>/);
    assert.match(page, /class="week-label">No forecast · season guide · Fishing/);
    assert.equal(page.match(/aria-description="[^"]*No forecast · season guide"/g).length, 7, 'every day of the week');
    assert.match(String(fishingDetails(bare)), /No forecast here yet\. This score uses season, tides and light only/);
    assert.match(String(panel('window', bare)), /No forecast · season guide · Fishing/);
  }
  const full = await context(true);
  assert.doesNotMatch(String(trip(full)) + fishingDetails(full) + panel('window', full), /season guide|No forecast/);
  assert.match(String(trip({...full, offline: true})), /<small>Offline guide<\/small>/);
});

test('the offline map says when its forecast was saved', async () => {
  const {mapView} = await load('views'), full = {...await context(true), view: 'map'};
  assert.match(String(mapView({...full, offline: true})), /<p class="map-saved">Saved forecast · Dec 18 at 6:00 am PT<\/p>/);
  assert.match(String(mapView({...await context(false), view: 'map', offline: true})), /<p class="map-saved">No saved forecast<\/p>/);
  assert.doesNotMatch(String(mapView(full)), /map-saved/, 'a connected map is unchanged');
});
