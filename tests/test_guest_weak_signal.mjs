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
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';
import {printEntry} from './helpers/guest-entry.mjs';
import {frontDoor} from '../release/rebuild-a/server/worker/front-door.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope} = original, origin = 'https://sc.test';
let dist, root, edition, entryText;
const file = id => edition.staticFiles.findLast(f => f.startsWith(id + '.') && f.endsWith('.js'));
const load = id => import(pathToFileURL(join(root, file(id))));
const printed = async () => printEntry(entryText, await readFile(join(root, file('app')), 'utf8'));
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
  ({entryText} = await addGuestEditions(dist));
  edition = (await import(pathToFileURL(join(dist, 'server/edition.mjs')))).default;
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

test('a dated Trip can request the forecast before its scripts arrive, with only the fixed reader allowed', async () => {
  const site = frontDoor({}, edition, 'candidate'), home = 'https://skippercast.com';
  const base = edition.security['Content-Security-Policy'];
  const reader = await readFile(join(root, file('reads')), 'utf8');
  const code = '{' + reader + '}';
  const digest = createHash('sha256').update(code).digest('base64');
  const path = '?place=morro-bay&view=trip';
  const card = path + '&card=Boat.2026-12-18.10.reef-fish';
  const copied = '?place=morro-bay&lang=en&card=Boat.2026-12-18.10.reef-fish';
  for (const [query, early] of [[path, true], [path + '&lang=es', true], [card, true],
    [copied, true], [copied.replace('lang=en', 'lang=es'), true],
    [copied.replace('12-18', '02-30'), false], [copied.replace('reef-fish', 'unknown'), false],
    [copied + '&card=Boat.2026-12-18.10.reef-fish', false], [copied + '&place=morro-bay', false],
    [copied + '&lang=en', false], [copied + '&unexpected=1', false], [copied + '&view=', false],
    [copied + '&view=map&layer=species', false], [copied + '&view=port', false],
    ['?place=san-diego&view=trip', true], ['?place=morro-bay', true],
    ['?place=morro-bay&lang=en', true], ['?place=morro-bay&lang=es', true],
    ['?place=morro-bay&view=', false], ['?place=morro-bay&card=', false], ['?place=unknown', false],
    ['?place=morro-bay&view=map', false], ['?place=morro-bay&view=port', false],
    ['?place=unknown&view=trip', false], ['', false]]) {
    const response = await site.fetch(new Request(home + scope + query, {headers: {Accept: 'text/html'}}), {});
    const html = await response.text();
    const blocks = [...html.matchAll(/<script data-reads="([^"]+)">([^<]*)<\/script>/g)];
    assert.equal(blocks.length, early ? 1 : 0, query);
    const hints = [...html.matchAll(/<meta name="skippercast-trip" id="([^"]+)" content="([^"]+)">/g)];
    const shared = early && query.includes('&card=');
    assert.equal(hints.length, shared ? 1 : 0, query);
    if (shared) {
      assert.equal(hints[0][1], query.replaceAll('&', '&amp;'));
      assert.equal(hints[0][2], '#seeDay:trip:Boat:2026-12-18:10:reef-fish');
    }
    assert.equal(response.headers.get('content-security-policy'), early
      ? base.replace("script-src 'self';", "script-src 'self' 'sha256-" + digest + "';") : base);
    if (early) {
      const region = query.includes('san-diego') ? 'san-diego' : 'morro-bay';
      assert.equal(blocks[0][1], scope + 'data/' + region + '.json ' + scope + 'data/guide.json');
      assert.equal(blocks[0][2], code);
      assert.ok(blocks[0].index < html.indexOf(scope + file('app')));
      assert.ok(!html.includes(scope + file('reads')), 'no second reader download');
      if (query.includes('&card=')) {
        const preview = html.match(/property="og:image" content="([^"]+)"/g);
        assert.equal(preview?.length, 1);
        assert.ok(preview[0].includes('share.png?'));
        assert.ok(preview[0].includes('Boat.2026-12-18.10.reef-fish'));
      }
    }
  }
});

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

/** Run the starter with a fake page that names `files`. `reply(url, n)` answers the nth request for a file. `stores` maps
 * the name of each cache to the addresses in it; the page in it is `html`, its app file `code`. The worker at `worker` is in
 * control and answers from the store `own` alone. `signal` goes offline or online. */
async function starter({started = false, failed = false, online = true, tries = 0, files = ['a.js', 'b.js', 'a.js'], worker = origin + scope + 'sw.js', own, stores = {}, html = '', code = '', waitForTap = false, reply}) {
  const buttons = [], line = {textContent: 'Opening your coast…', after: node => { if (node) buttons.push(node); }}, calls = [], listeners = {}, store = new Map([['rebuild-a-slow-start', String(tries)]]);
  const navigator = {onLine: online, serviceWorker: {controller: worker ? {scriptURL: worker} : null}};
  const body = url => ({status: 200, text: async () => url === scope ? html : url.includes('/app.') ? code : ''});
  // The starter must not search these itself: any scope and any release can have one.
  const caches = {keys: async () => Object.keys(stores), match: async (url, {cacheName} = {}) =>
    Object.entries(stores).some(([name, held]) => (cacheName === undefined || name === cacheName) && held.includes(url)) ? body(url) : undefined};
  const timers = [];
  let reloads = 0, paused, resume;
  const window = {addEventListener: (k, f) => { listeners[k] = f; }}, pageUrl = origin + scope;
  runInNewContext(await readFile(join(root, file('slow-start')), 'utf8'), {window, URL, AbortSignal: {timeout: () => undefined}, navigator, caches,
    setTimeout: (run, ms) => { if (ms < 10000) return waitForTap ? undefined : setImmediate(run); timers.push(run); },
    clearTimeout: id => { if (id) clearImmediate(id); },
    sessionStorage: {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v))},
    location: {href: pageUrl, origin, pathname: scope, reload: () => { reloads++; }},
    fetch: async url => {
      if (paused && url.endsWith(paused.file)) await paused.until; // The worker is still looking in its store.
      if (navigator.onLine) { calls.push(url); return reply(url, calls.filter(u => u === url).length); }
      const path = new URL(url, pageUrl).pathname;
      if (!worker) throw Error('offline');
      return stores[own]?.includes(path) ? body(path) : {status: 503, text: async () => 'No saved copy'};
    },
    document: {readyState: 'complete', documentElement: {lang: 'en'},
      createElement: () => ({remove() { const i = buttons.indexOf(this); if (i >= 0) buttons.splice(i, 1); }}),
      querySelector: s => s === '[data-started]' ? started || null : s === '[data-reopen]' ? failed || null : s === '[type=module]' ? {src: pageUrl + 'app.2.js'} : s.endsWith(' p') ? line : buttons[0] ?? null, querySelectorAll: () => files.map((file, i) => i === files.length - 1 ? {src: file} : {href: file})}});
  await settle(); await settle();
  return {line: line.textContent, calls, reloads, tries: store.get('rebuild-a-slow-start'), window, stores,
    screen: () => [line.textContent, buttons.map(b => b.textContent), reloads],
    async tenSeconds() { timers.splice(0).forEach(run => run()); await settle(); },
    pause(file) { paused = {file, until: new Promise(done => { resume = done; })}; },
    resume() { paused = null; resume(); },
    async press() { buttons[0].onclick(); await settle(); },
    async signal(on) { navigator.onLine = on; window[on ? 'ononline' : 'onoffline']?.({type: on ? 'online' : 'offline'}); await settle(); }};
}

test('a dropping link fetches the app one file at a time, says it is slow and reopens', async () => {
  assert.match(edition.html, new RegExp(`<script async src="${scope}${file('slow-start')}"></script>`));
  assert.ok(edition.sw.includes(`'/${file('slow-start')}'`), 'saved with the app');
  // A page that arrived just before a release still asks for the starter it names, byte for byte.
  const starters = edition.staticFiles.filter(f => f.startsWith('slow-start.'));
  assert.deepEqual(starters, ['slow-start.7fee980d46b0b7e7.js', 'slow-start.8738f4bd9e84a486.js', 'slow-start.1b35aaf10e3abd80.js', 'slow-start.a9ca1a8fb9c7b55c.js', 'slow-start.2ec8f5bb1c3e870e.js', file('slow-start')]);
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

test('the startup retry skips the backoff but only reopens after the missing file and the page arrive', async () => {
  let gone = true;
  const page = await starter({files: ['app.js'], waitForTap: true, reply: async url => {
    if (gone && url === 'app.js') throw Error('dropped');
    return {status: 200, text: async () => ''};
  }});
  assert.deepEqual(page.screen(), ['Slow connection. Still trying…', ['Try again'], 0]);
  await page.press();
  assert.deepEqual(page.calls, ['app.js', 'app.js']);
  assert.equal(page.screen()[2], 0, 'tapping does not reload while the file is still lost');
  gone = false;
  await page.press();
  assert.deepEqual(page.calls, ['app.js', 'app.js', 'app.js', origin + scope]);
  assert.equal(page.screen()[2], 1);
});

// AGE-5688 (J298): a visitor with a saved trip lost the signal behind "Still trying…", and only a reload opened the trip.
test('without a signal the opening screen offers the saved copy, and only a whole one', async () => {
  const app = `sc-rebuild-${scope}-0123456789abcdef`, next = `sc-rebuild-${scope}-fedcba9876543210`, regions = `sc-rebuild-${scope}-regions-v1-93eabefdce4a8d79`;
  const other = 'sc-rebuild-/rebuild-a/00000000000000000000/-0123456789abcdef';
  // The stored page is the port list's. It does not name the planner's files; the app file does.
  const html = `<!doctype html><link href="${scope}style.1.css"><script src="${scope}app.1.js"></script><a href="${scope}coverage">`, code = 'export const planner=Promise.all([import("./day.1.js")]);import("./coast.1.js")';
  const whole = [scope, scope + 'style.1.css', scope + 'app.1.js', scope + 'day.1.js'], without = file => whole.filter(path => path !== scope + file);
  const slow = 'Slow connection. Still trying…', cut = 'Reconnect to open your coast.', lost = () => new Promise(() => {});
  const visit = async options => { const page = await starter({html, code, own: app, reply: lost, ...options}); await page.signal(false); return page; };

  const page = await visit({stores: {[regions]: [], [app]: whole, [next]: []}});
  assert.deepEqual(page.screen(), [cut, ['Open saved copy'], 0], 'offered, never opened unasked');
  await page.signal(true);
  assert.deepEqual(page.screen(), [slow, [], 0], 'the recovery goes on');
  await page.signal(false);
  await page.press();
  assert.deepEqual([page.screen()[2], page.tries], [1, '1'], 'one press, one reload');

  const gone = await visit({stores: {[app]: [...whole]}});
  gone.stores[app].pop();
  await gone.press();
  assert.deepEqual(gone.screen(), [cut, [], 0], 'the phone cleared the copy in the meantime');

  // Another store may be older, or stand first. Only the one behind this worker counts.
  for (const [why, stores] of Object.entries({
    'behind a store of another scope': {[other]: [], [app]: whole},
    'behind part of a release that never took over': {[next]: without('app.1.js'), [app]: whole},
  })) assert.deepEqual((await visit({stores})).screen(), [cut, ['Open saved copy'], 0], why);

  for (const [why, options] of Object.entries({
    'a first visit': {},
    'a first copy still on its way': {stores: {[app]: []}},
    'the forecast alone': {stores: {[regions]: [scope + 'data/morro-bay.json']}},
    'a page whose app file is not there': {stores: {[app]: without('app.1.js')}},
    'a planner file that only the app names is not there': {stores: {[app]: without('day.1.js')}},
    'files without the page': {stores: {[app]: without('')}},
    'a page that names nothing': {stores: {[app]: whole}, html: '<!doctype html>'},
    'the next release, whole, behind a worker with a part': {stores: {[app]: without('app.1.js'), [next]: whole}},
    'the next release, whole and alone': {stores: {[next]: whole}},
    'an unrelated store that holds the page': {stores: {'saved-pages': whole}},
    'another scope that holds the page': {stores: {[other]: whole}},
    'the worker of the whole site': {stores: {[app]: whole}, worker: origin + '/sw.js'},
    'the worker of another scope': {stores: {[app]: whole}, worker: origin + '/rebuild-a/00000000000000000000/sw.js'},
    'no worker to answer': {stores: {[app]: whole}, worker: null},
  })) assert.deepEqual((await visit(options)).screen(), [cut, [], 0], why);

  // The last file arrives as the signal goes. The worker still has the page, but nothing reopens until the signal is back.
  const answers = [], late = await starter({html, code, own: app, stores: {[app]: without('app.1.js')}, reply: () => new Promise(done => { answers.push(done); })});
  const deliver = async (times = 4) => { for (let i = 0; i < times; i++) { await late.tenSeconds(); answers.splice(0).forEach(done => done({status: 200, text: async () => ''})); await settle(); } };
  await deliver(1);
  await late.signal(false);
  await deliver();
  assert.deepEqual(late.screen(), [cut, [], 0]);
  await late.signal(true);
  await deliver();
  assert.deepEqual([late.screen(), late.tries], [[slow, [], 1], '1']);

  // The signal comes back and goes again during one check. An answer from the network is not a file on this device: a
  // full phone cannot store it, and a server without the file says 404. Pressed or not, that check no longer counts.
  for (const file of ['app.1.js', 'day.1.js']) for (const pressed of [false, true]) {
    const held = [...whole], asked = [];
    const crossed = await starter({html, code, own: app, stores: {[app]: held}, reply: url => new Promise(done => { if (url.endsWith(file)) asked.push(done); })});
    if (pressed) await crossed.signal(false);
    held.splice(held.indexOf(scope + file), 1);
    crossed.pause(file);
    await (pressed ? crossed.press() : crossed.signal(false));
    await crossed.signal(true);
    crossed.resume();
    await settle();
    assert.equal(asked.length, 1, 'the network was asked for ' + file);
    await crossed.signal(false);
    asked[0]({status: 404, text: async () => file.startsWith('app') ? code : ''});
    await settle();
    assert.deepEqual(crossed.screen(), [cut, [], 0], `${file} came from the network${pressed ? ' after a press' : ''}`);
  }

  // The reopenings are used up: offline it still helps, and the signal brings one reload, as before.
  const spent = await visit({tries: 3, stores: {[app]: whole}});
  assert.deepEqual(spent.screen(), [cut, ['Open saved copy'], 0]);
  await spent.signal(true);
  assert.deepEqual([spent.screen()[2], spent.calls], [1, []]);
  // An app that runs is left alone.
  const running = await visit({started: true, stores: {[app]: whole}});
  assert.deepEqual(running.screen(), ['Opening your coast…', [], 0]);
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
    const context = {planner, slow() {}, document: {documentElement: {setAttribute: name => marks.add(name)}}};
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
  assert.match(app, /navigator\.onLine \? "The connection is too slow or keeps dropping\. Try again in a moment\." : coast \? "Reconnect to open this stretch of coast\." : "Reconnect to load your saved places\."/);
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
