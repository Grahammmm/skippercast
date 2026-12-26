// AGE-5688 (J374): a species guide carries closure notices. The assembled guest worker asks the site first, and a copy
// it falls back on says so above the notice. Offline: the edition is built from the verified kit into a temporary folder.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runInNewContext} from 'node:vm';
import {addChartNames} from '../scripts/guest-chart-names.mjs';
import {addGuestEditions} from '../scripts/guest-editions.mjs';
import original from '../release/rebuild-a/server/edition.mjs';

const kit = new URL('../release/rebuild-a/', import.meta.url), {scope} = original, origin = 'https://sc.test';
const guide = 'species/dungeness', list = 'species';
const pages = {}, label = /<main class="reader"><div class="guide-notice" role="note"><p><strong>Saved copy\.<\/strong>/;
let dist, edition;

before(async () => {
  dist = await mkdtemp(join(tmpdir(), 'guest-guides-'));
  await mkdir(join(dist, 'server'));
  await cp(new URL('server/edition.mjs', kit), join(dist, 'server/edition.mjs'));
  await cp(new URL('client' + scope, kit), join(dist, 'client', scope), {recursive: true,
    filter: path => !extname(path) || path.endsWith('.js') || path.endsWith('/style.css') || path.endsWith('/how-we-score.html')});
  await addChartNames(dist);
  await addGuestEditions(dist);
  edition = (await import(pathToFileURL(join(dist, 'server/edition.mjs')))).default;
  for (const key of edition.staticFiles.filter(f => /^species(\/[a-z-]+)?$/.test(f)))
    pages[key] = await readFile(new URL('client' + scope + key + '.html', kit), 'utf8');
});
after(async () => { if (dist) await rm(dist, {recursive: true, force: true}); });

/** The site's page for `key` with an invented notice under its heading. */
const page = (key, notice, headers = {}) => new Response(pages[key].replace('</h1>', () => '</h1><p>' + notice + '</p>'),
  {headers: {'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow, noarchive', ...headers}});
const dead = async () => { throw new TypeError('Offline'); };
// A failure names the words it looked for, not the whole page.
const has = (text, words, why = '') => assert.ok(words.test(text), `${why} missing: ${words}`);
const lacks = (text, words, why = '') => assert.ok(!words.test(text), `${why} unexpected: ${words}`);
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** One phone: a worker with a store and a clock. Set `net` to say how the site answers. */
function phone(stored = {}) {
  const events = {}, timers = [], store = new Map(Object.entries(stored).map(([key, r]) => [scope + key, r]));
  const self = {location: {origin}, registration: {scope: origin + scope}, navigator: {}, addEventListener: (k, f) => { events[k] = f; }};
  let clock = 0;
  const cache = {match: async key => store.get(key)?.clone(), delete: async key => store.delete(key), keys: async () => [],
    put: async (key, r) => { if (me.full) throw Error('QuotaExceededError'); await r.clone().text(); store.set(key, r); }};
  const me = {net: dead, full: false, store, async advance(ms) {
    await settle();
    clock += ms;
    for (const t of timers) if (t.run && t.at <= clock) { const {run} = t; t.run = null; run(); }
    await settle();
  }, start(key, mode = 'navigate') {
    let answer;
    const seen = {};
    events.fetch({request: {method: 'GET', url: origin + scope + key, mode, cache: 'default', headers: new Headers()},
      respondWith: p => { answer = Promise.resolve(p); }, waitUntil() {}});
    answer.then(r => { seen.response = r; });
    return seen;
  }, async open(key, mode) {
    const seen = me.start(key, mode);
    await settle();
    return {response: seen.response, text: await seen.response.text()};
  }};
  runInNewContext(edition.sw, {self, caches: {open: async () => cache}, URL, Headers, Response, AbortSignal, fetch: (...args) => me.net(...args),
    setTimeout: (run, ms) => { timers.push({run, at: clock + ms}); return timers.length; }, clearTimeout: id => { if (timers[id - 1]) timers[id - 1].run = null; }});
  return me;
}

for (const key of [guide, list]) {
  test(key + ': a changed notice shows on the next connected visit, and a copy is labeled only while offline', async () => {
    // The copy an earlier worker stored, or the one that came with the app.
    const me = phone({[key]: page(key, 'First notice', {Date: 'Thu, 31 Dec 2026 20:00:00 GMT'})});
    const asked = [];
    me.net = async (req, init) => { asked.push(init.cache); return page(key, 'Second notice', {Date: 'Fri, 01 Jan 2027 04:00:00 GMT'}); };
    const online = await me.open(key);
    has(online.text, /Second notice/);
    lacks(online.text, /First notice|Saved copy/);
    assert.equal(online.response.headers.has('X-SC-Saved'), false);
    assert.deepEqual(asked, ['no-store']);

    me.net = dead;
    const away = await me.open(key);
    has(away.text, label);
    // Still the last day of the year in California.
    has(away.text, /The site sent it on Dec 31, 2026 \(Pacific time\)\. Rules may have changed since\. Reconnect, then open this page again\./);
    assert.ok(away.text.indexOf('Saved copy') < away.text.indexOf('Second notice'));
    assert.equal(away.response.headers.get('X-SC-Saved'), '1');
    has(away.response.headers.get('X-Robots-Tag'), /noindex/);
    lacks(await me.store.get(scope + key).clone().text(), /Saved copy/, 'the label is not stored');

    me.net = async () => page(key, 'Third notice');
    const back = await me.open(key);
    has(back.text, /Third notice/);
    lacks(back.text, /Saved copy/);
    me.net = dead;
    const undated = await me.open(key);
    has(undated.text, /Third notice/);
    has(undated.text, /<strong>Saved copy\.<\/strong> Rules may have changed since\./, 'no date is claimed without one');
  });

  test(key + ': a site error or a page cut short opens the labeled copy and does not replace it', async () => {
    const me = phone({[key]: page(key, 'Kept notice')}), whole = pages[key];
    for (const answer of [() => new Response('Busy', {status: 503}), () => new Response('Slow down', {status: 429}),
      () => new Response(whole.slice(0, whole.length / 2), {headers: {'Content-Type': 'text/html'}}),
      () => new Response(new ReadableStream({start(c) { c.enqueue(new TextEncoder().encode(whole.slice(0, 900))); c.error(Error('dropped')); }}), {headers: {'Content-Type': 'text/html'}})]) {
      me.net = async () => answer();
      const {text} = await me.open(key);
      has(text, label);
      has(text, /Kept notice/);
    }
    has(await me.store.get(scope + key).clone().text(), /Kept notice/);
  });

  test(key + ': a removed page is shown as removed and its copy does not come back', async () => {
    for (const status of [404, 410]) {
      const me = phone({[key]: page(key, 'Old notice')});
      me.net = async () => new Response('Page not found', {status});
      const {response, text} = await me.open(key);
      assert.deepEqual([response.status, text], [status, 'Page not found']);
      me.net = dead;
      const later = await me.open(key);
      has(later.text, /<h1>Reconnect to open this guide<\/h1>/);
      lacks(later.text, /Old notice/);
    }
  });

  test(key + ': without a usable copy the guest gets a way back and no rules', async () => {
    const wrong = {
      none: undefined, short: new Response(pages[key].slice(0, 4000), {headers: {'Content-Type': 'text/html'}}),
      error: new Response(pages[key], {status: 503, headers: {'Content-Type': 'text/html'}}),
      other: new Response(pages[key === list ? guide : list], {headers: {'Content-Type': 'text/html'}}),
      redirected: Object.defineProperty(page(key, 'Moved'), 'redirected', {value: true})
    };
    for (const [why, copy] of Object.entries(wrong)) {
      const me = phone(copy && {[key]: copy});
      // clone() drops the mark that a browser keeps.
      if (why === 'redirected') me.store.set(scope + key, {clone: () => copy});
      for (const net of [dead, async () => new Response('Busy', {status: 503})]) {
        me.net = net;
        const {response, text} = await me.open(key);
        has(text, /<h1>Reconnect to open this guide<\/h1>/, why);
        assert.deepEqual([...text.matchAll(/class="(?:primary|row)" href="([^"]+)"/g)].map(m => m[1]),
          key === list ? [scope, scope + list] : [scope, scope + list, scope + key]);
        has(response.headers.get('X-Robots-Tag'), /noindex/);
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
      }
    }
  });
}

test('every published guide counts as whole and can be kept', async () => {
  const me = phone();
  assert.equal(Object.keys(pages).length, 35);
  for (const key of Object.keys(pages)) {
    me.net = async () => page(key, 'Notice');
    await me.open(key);
  }
  assert.deepEqual([...me.store.keys()].sort(), Object.keys(pages).map(key => scope + key).sort());
});

test('a redirect or another page reaches the guest and is never kept as the guide', async () => {
  const me = phone(), html = {headers: {'Content-Type': 'text/html'}};
  // A navigation's redirect goes back to the browser, which follows it. A rollback uses one.
  const moved = Object.defineProperties(new Response(null), {type: {value: 'opaqueredirect'}, status: {value: 0}, ok: {value: false}});
  me.net = async () => moved;
  const seen = me.start(guide);
  await settle();
  assert.equal(seen.response, moved);
  for (const answer of [() => new Response('<!doctype html><main>Maintenance</main></html>', html), () => new Response(pages['species/lingcod'], html),
    () => Object.defineProperty(page(guide, 'Moved'), 'redirected', {value: true})]) {
    me.net = async () => answer();
    const {text} = await me.open(guide);
    assert.ok(text === await answer().text(), 'shown as it came');
  }
  assert.equal(me.store.size, 0);
});

test('an address with a query is asked for as it is and stored under no other address', async () => {
  const me = phone();
  me.net = async req => { assert.equal(req.url, origin + scope + guide + '?from=share'); return page(guide, 'Asked'); };
  has((await me.open(guide + '?from=share')).text, /Asked/);
  assert.equal(me.store.size, 0);
});

test('a full phone still shows the current page', async () => {
  const me = phone();
  me.full = true;
  me.net = async () => page(guide, 'Current');
  has((await me.open(guide)).text, /Current/);
});

test('a slow page gives way to the labeled copy after three seconds and is kept when it arrives', async () => {
  const me = phone({[guide]: page(guide, 'Kept notice')});
  let finish;
  // The headers come at once and the page itself stalls.
  me.net = async () => new Response(new ReadableStream({start(c) { finish = () => { c.enqueue(new TextEncoder().encode(pages[guide])); c.close(); }; }}),
    {headers: {'Content-Type': 'text/html'}});
  const slow = me.start(guide);
  await me.advance(2900);
  assert.equal(slow.response, undefined);
  await me.advance(200);
  has(await slow.response.text(), label);
  finish();
  await settle();
  assert.ok(await me.store.get(scope + guide).clone().text() === pages[guide], 'kept for the next visit');

  // With nothing saved the page has nine seconds, as before.
  const first = phone();
  first.net = () => new Promise(() => {});
  const waiting = first.start(guide);
  await first.advance(8900);
  assert.equal(waiting.response, undefined);
  await first.advance(200);
  has(await waiting.response.text(), /Reconnect to open this guide/);
});

test('a late answer to an earlier visit cannot undo a later one', async () => {
  for (const [answer, kept] of [[() => page(guide, 'Newer'), /Newer/], [() => new Response('Gone', {status: 404}), null]]) {
    const me = phone({[guide]: page(guide, 'Kept notice')});
    let arrive;
    me.net = () => new Promise(resolve => { arrive = resolve; });
    const slow = me.start(guide);
    await settle();
    me.net = async () => answer();
    await me.open(guide);
    // The first visit gives up now. It must not bring back what the second one replaced.
    await me.advance(3100);
    const text = await slow.response.text();
    if (kept) has(text, kept); else has(text, /Reconnect to open this guide/);
    arrive(page(guide, 'Older'));
    await settle();
    const copy = await me.store.get(scope + guide)?.clone().text();
    if (kept) has(copy, kept); else assert.equal(copy, undefined);
  }
});

/** A site that has not answered yet. With `begun` its headers are here and the page itself stalls. */
function stalled(key, notice, begun) {
  const whole = page(key, notice);
  let finish;
  if (!begun) return {net: () => new Promise(resolve => { finish = () => resolve(whole); }), finish: () => finish()};
  const body = new ReadableStream({async start(c) {
    const bytes = new Uint8Array(await whole.arrayBuffer());
    c.enqueue(bytes.slice(0, 900));
    finish = () => { c.enqueue(bytes.slice(900)); c.close(); };
  }});
  return {net: async () => new Response(body, {headers: whole.headers}), finish: () => finish()};
}
const settled = {
  replaced: [key => page(key, 'Newer notice'), /Newer notice/],
  'not found': [() => new Response('Page not found', {status: 404}), /Reconnect to open this guide/],
  gone: [() => new Response('Page not found', {status: 410}), /Reconnect to open this guide/]
};
for (const key of [guide, list]) for (const [what, [answer, away]] of Object.entries(settled)) {
  const offline = async (me, why) => {
    me.net = dead;
    const {text} = await me.open(key);
    has(text, away, why);
    lacks(text, /Older notice/, why);
  };

  test(`${key}: an ordinary read that ends late cannot undo a visit (${what})`, async () => {
    for (const begun of [false, true]) for (const visitFirst of [false, true]) {
      const me = phone(), old = stalled(key, 'Older notice', begun), why = `begun ${begun}, visit first ${visitFirst}`;
      let arrive, visit, read;
      const ask = async () => { me.net = old.net; read = me.start(key, 'cors'); await settle(); };
      const go = async () => { me.net = () => new Promise(resolve => { arrive = resolve; }); visit = me.start(key); await settle(); };
      if (visitFirst) { await go(); await ask(); } else { await ask(); await go(); }
      arrive(answer(key));
      await settle();
      assert.ok(visit.response, why);
      await offline(me, why + ', before the read ends');
      old.finish();
      await settle();
      has(await read.response.text(), /Older notice/, 'the reader still gets its answer');
      await offline(me, why + ', after the read ends');
    }
  });

  test(`${key}: a visit still settles the copy when an ordinary read ends first (${what})`, async () => {
    const me = phone();
    let arrive;
    me.net = () => new Promise(resolve => { arrive = resolve; });
    me.start(key);
    await settle();
    me.net = async () => page(key, 'Older notice');
    await me.open(key, 'cors');
    arrive(answer(key));
    await settle();
    await offline(me);
  });
}

test('an ordinary read still saves a first copy, and an overlapping one does not replace it', async () => {
  for (const key of [guide, list]) {
    const me = phone(), slow = stalled(key, 'Older notice');
    me.net = slow.net;
    const read = me.start(key, 'cors');
    await settle();
    me.net = async () => page(key, 'First copy');
    has((await me.open(key, 'cors')).text, /First copy/);
    slow.finish();
    await settle();
    has(await read.response.text(), /Older notice/);
    me.net = dead;
    has((await me.open(key, 'cors')).text, /First copy/);
    const {text} = await me.open(key);
    has(text, label);
    has(text, /First copy/);
  }
  const full = phone();
  full.full = true;
  full.net = async () => page(guide, 'Current');
  has((await full.open(guide, 'cors')).text, /Current/, 'full storage');
});
