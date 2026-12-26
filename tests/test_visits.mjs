// K-18: the visitor count and the scorecard, on the real Worker app with a memory database, the paid plans' made-up Stripe (tests/helpers/plan-world.mjs) and the
// browser's own script (web/visit.ts) run against it with a made-up browser for each visitor. Made-up people, codes and labels only.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {at, planWorld, SALE, saved} from './helpers/plan-world.mjs';

const {arrive, arrivedBy, phoneOf, sayWay} = await import('../web/visit.ts');
const {startVisit} = await import('../web/visit-start.ts');
const {CODES, LINKS, VISIT_KEY} = await import('../web/visit-codes.ts');
const {CODE_SCRIPT, pageOf} = await import('../server/routes/visits.ts');
const {labelsOf} = await import('../server/visits.ts');
const {stopService} = await import('../server/plans.ts');
const telemetry = await import('../server/telemetry.ts');
const {app} = await import('../server/app.ts');

const MON = '2027-03-01', TUE = '2027-03-02', THU = '2027-03-04', IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)', ANDROID = 'Mozilla/5.0 (Linux; Android 16)';
const settled = () => new Promise(done => setImmediate(() => setImmediate(done)));

async function world(t, start = at(MON, 10), {on = true, ...more} = {}) {
  const s = await planWorld(t, start, more), kept = Object.fromEntries(['navigator', 'location', 'document', 'window', 'localStorage'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  if (on) s.env.VISIT_COUNT = 'true';
  t.after(() => { for (const [name, was] of Object.entries(kept)) if (was) Object.defineProperty(globalThis, name, was); else delete globalThis[name]; });
  s.asks = [];
  /** A browser of its own: storage, lock and privacy signals. `lose`: the answers that never come back. */
  s.browser = ({agent = IPHONE, nav = {}, owner = null, headers = {}, blocked = false} = {}) => {
    const store = new Map(), b = {store, lose: null, owner, queue: Promise.resolve()};
    const storage = {getItem: key => { if (blocked) throw Error('blocked'); return store.get(key) ?? null; }, setItem: (key, value) => { if (blocked) throw Error('blocked'); store.set(key, String(value)); }, removeItem: key => { store.delete(key); }};
    const locks = {request: (_, run) => { const mine = b.queue.then(run); b.queue = mine.catch(() => {}); return mine; }};
    b.use = (href = 'https://skippercast.com/', referrer = '') => {
      for (const [name, value] of Object.entries({navigator: {userAgent: agent, locks, ...nav}, location: {href}, document: {referrer}, window: {}, localStorage: storage})) Object.defineProperty(globalThis, name, {value, configurable: true, writable: true});
      globalThis.fetch = async (path, init = {}) => {
        const method = init.method ?? 'GET'; s.asks.push(`${method} ${path}`);
        const r = await s.call(b.owner, method, path, init.body ? JSON.parse(init.body) : undefined, headers);
        if (b.lose === method) throw TypeError('Failed to fetch');
        return {status: r.status, json: async () => r.json};
      };
    };
    b.visit = async (href, {page = 'home', referrer = ''} = {}) => { b.use(href, referrer); await arrive(page); await settled(); };
    b.way = async mode => { b.use(); sayWay(mode); await settled(); };
    return b;
  };
  const fetching = globalThis.fetch; t.after(() => { globalThis.fetch = fetching; });
  s.rows = () => s.sql.prepare('SELECT day,code,page,phone,visits FROM visit_total ORDER BY day,code,page,phone').all().map(row => Object.values(row).join(' '));
  s.ways = () => s.sql.prepare('SELECT day,code,way,visits FROM visit_way ORDER BY day,code,way').all().map(row => Object.values(row).join(' '));
  s.visits = () => s.sql.prepare('SELECT COALESCE(SUM(visits),0) AS n FROM visit_total').get().n;
  s.admin = () => { if (!s.sql.prepare("SELECT 1 FROM users WHERE id='boss'").get()) { s.person('boss'); s.sql.exec("UPDATE users SET role='admin' WHERE id='boss'"); } return 'boss'; };
  s.card = async (query = '') => { const r = await s.call(s.admin(), 'GET', '/admin/scorecard' + query); assert.equal(r.status, 200, r.text); return r.text; };
  return s;
}
/** The four numbers of a row of the scorecard. */
const cells = (page, label, table = '') => {
  const from = table ? page.indexOf(`>${table}</caption>`) : 0; assert.ok(from >= 0, `no table ${table}`);
  const row = new RegExp(`<th scope="row"[^>]*>${label}</th>((?:<td[^>]*>[^<]*</td>){4})`).exec(page.slice(from, table ? page.indexOf('</table>', from) : undefined));
  return row && [...row[1].matchAll(/>([^<]*)<\/td>/g)].map(m => m[1]);
};

// ---- the spec's checks -------------------------------------------------------------------------------------------------

test('1. Twenty staged visits count as 20; reloads, second pages and other links of the same browser add nothing.', async t => {
  const s = await world(t), codes = ['f1', 'c1', 'club', 'ramp'];
  for (let i = 0; i < 20; i++) {
    const b = s.browser({agent: i % 2 ? IPHONE : ANDROID}), link = `https://skippercast.com/?s=${codes[i % 4]}`;
    await b.visit(link); await b.visit(link); await b.visit('https://skippercast.com/ports/morro-bay?s=ig', {page: 'port'}); await b.visit('https://skippercast.com/');
    assert.equal(b.store.get(VISIT_KEY), codes[i % 4], 'the first link stays');
  }
  assert.equal(s.visits(), 20);
  assert.deepEqual(s.rows(), ['2027-03-01 c1 home iphone 5', '2027-03-01 club home android 5', '2027-03-01 f1 home android 5', '2027-03-01 ramp home iphone 5']);
  assert.deepEqual(cells(await s.card(), 'Visitors'), ['20', '0', '20', '20']);
});

test('1b. Two tabs at once count once, and so does a browser whose answers are lost.', async t => {
  const s = await world(t), two = s.browser(); two.use('https://skippercast.com/?s=f1');
  await Promise.all([arrive('home'), arrive('home')]); assert.equal(s.visits(), 1);
  // Without the Web Locks API two tabs could both find no mark, so such a browser isn't counted, and nothing is asked.
  const asked = s.asks.length, old = s.browser({nav: {locks: undefined}}); await old.visit('https://skippercast.com/?s=f1'); assert.deepEqual([s.visits(), old.store.size, s.asks.length], [1, 0, asked]);
  const lost = s.browser(); lost.lose = 'POST'; await lost.visit('https://skippercast.com/?s=f2'); assert.equal(s.visits(), 2, 'the server had counted it');
  lost.lose = null; await lost.visit('https://skippercast.com/?s=f2'); assert.equal(s.visits(), 2, 'and doesn\'t again');
  const early = s.browser(); early.lose = 'GET'; await early.visit('https://skippercast.com/?s=f2'); assert.equal(early.store.size, 0, 'no yes from the server, no mark');
  early.lose = null; await early.visit('https://skippercast.com/?s=f2'); assert.equal(s.visits(), 3, 'counted at the next page');
});

test('2. A refunded member leaves the count the same day, and an account from before 2027 never counts as paying.', async t => {
  const s = await world(t); for (const who of ['ann', 'pat']) { s.person(who); s.phone(who); }
  s.person('old', '2026-06-01T12:00:00.000Z');
  const trip = await s.trip('ann', THU), {url} = await s.pay('ann', trip, 'founding', {code: 'f1'}); await s.hook(s.bank.finishPage(url)); await s.member('pat', THU);
  let page = await s.card(); assert.deepEqual(cells(page, 'Members'), ['2', '0', '2', '2']); assert.deepEqual(cells(page, 'Forum 1', 'Members by link'), ['1', '0', '1', '1']);
  assert.match(page, /Accounts from before 2027: 1\./);
  // One that is paid for all the same, however it came about, isn't a member of ours.
  s.sql.prepare("INSERT INTO plan_order(id,account,plan,price,covers_day,refund_until,language,created_at,paid_at,covers_until,source) SELECT 'x','old',plan,price,covers_day,refund_until,language,created_at,paid_at,covers_until,'f1' FROM plan_order WHERE account='pat'").run();
  assert.deepEqual(cells(await s.card(), 'Members'), ['2', '0', '2', '2']);
  await s.refund('ann'); page = await s.card(); assert.deepEqual(cells(page, 'Members'), ['1', '0', '1', '1']); assert.equal(cells(page, 'Forum 1', 'Members by link'), null);
  s.set(at(TUE, 9)); assert.deepEqual(cells(await s.card(), 'Members'), ['0', '1', '1', '1']);
  // Money that the bank took back, and the end of the service.
  await s.hook(s.bank.dispute(s.payment('pat'), 'needs_response')); assert.deepEqual(cells(await s.card(), 'Members'), ['0', '0', '0', '0']);
});

test('2a. Somebody who took his money back and bought again counts once, under the link and the day of the plan he has.', async t => {
  const s = await world(t), buy = async code => { const {url, text} = await s.pay('ann', await s.trip('ann', THU), 'founding', {code}); assert.ok(url, text); await s.hook(s.bank.finishPage(url)); }; s.person('ann');
  await buy('f1'); await s.refund('ann'); s.set(at(TUE, 9)); await buy('c1');
  const page = await s.card(); assert.deepEqual(cells(page, 'Members'), ['1', '0', '1', '1']); assert.equal(cells(page, 'Forum 1', 'Members by link'), null); assert.deepEqual(cells(page, 'Counter 1', 'Members by link'), ['1', '0', '1', '1']);
});

test('2b. The end of the service takes every member out of the count.', async t => {
  const s = await world(t); s.person('ann'); await s.member('ann', THU); assert.deepEqual(cells(await s.card(), 'Members'), ['1', '0', '1', '1']);
  await stopService(s.env, {lastDay: null, caseName: 'alerts missed', reason: 'made up', by: 'admin'}, s.now); s.set(s.now + 60000);
  const page = await s.card(); assert.deepEqual(cells(page, 'Members'), ['0', '0', '0', '0']); assert.match(page, /Nothing on sale yet, so no visitors are counted/);
});

test('3. Every code counts under itself; an unknown one counts as "other" and its text is stored nowhere.', async t => {
  const s = await world(t);
  for (const code of LINKS) await s.browser().visit(`https://skippercast.com/?s=${code}`);
  assert.deepEqual(s.rows(), [...LINKS].sort().map(code => `2027-03-01 ${code} home iphone 1`));
  const odd = s.browser(); await odd.visit('https://skippercast.com/?s=Some-Shop-805-555-0100'); assert.equal(odd.store.get(VISIT_KEY), 'other');
  // Straight to the server, past our own script.
  assert.equal((await s.call(null, 'POST', '/api/visit', {code: 'Some-Shop', page: 'home', phone: 'other'})).status, 204);
  assert.deepEqual(s.rows().filter(row => / other home/.test(row)), ['2027-03-01 other home iphone 1', '2027-03-01 other home other 1']);
  assert.doesNotMatch(JSON.stringify(['visit_total', 'visit_way'].map(table => s.sql.prepare(`SELECT * FROM ${table}`).all())), /Some-|805/);
  for (const wrong of [{code: 'f1', page: 'map', phone: 'other'}, {code: 'f1', page: 'home', phone: IPHONE}, {code: 'f1', page: 'home', phone: 'other', id: '7'}, {code: 'f1', page: 'home'}, {code: 'f1', way: 'yacht'}, {code: 'f1', way: 'boat', page: 'home'}]) assert.equal((await s.call(null, 'POST', '/api/visit', wrong)).status, 400, JSON.stringify(wrong));
  assert.equal((await s.call(null, 'POST', '/api/visit', {code: 'f1', page: 'home', phone: 'other'}, {Origin: 'https://example.com'})).status, 400);
  assert.equal(s.visits(), LINKS.length + 2); assert.deepEqual(s.ways(), []);
  assert.deepEqual([...telemetry.SOURCES], ['txt', 'ig', 'fb', 'qr'], 'page telemetry takes the codes it took before');
});

test('4. Every opt-out: no request, no mark, no row; what was kept goes. The page says so, and the tables hold totals only.', async t => {
  const s = await world(t);
  for (const nav of [{doNotTrack: '1'}, {doNotTrack: 'yes'}, {globalPrivacyControl: true}]) {
    const b = s.browser({nav}); b.store.set(VISIT_KEY, 'f1'); await b.visit('https://skippercast.com/?s=f1'); await b.way('boat');
    assert.equal(b.store.size, 0, JSON.stringify(nav));
  }
  assert.deepEqual(s.asks, []);
  // A browser that only says it in its requests.
  for (const headers of [{DNT: '1'}, {DNT: 'yes'}, {'Sec-GPC': '1'}]) {
    const b = s.browser({headers}); await b.visit('https://skippercast.com/?s=f1'); assert.equal(b.store.size, 0);
    assert.equal((await s.call(null, 'POST', '/api/visit', {code: 'f1', page: 'home', phone: 'other'}, headers)).status, 409);
  }
  const shut = s.browser({blocked: true}); await shut.visit('https://skippercast.com/?s=f1'); assert.equal(s.visits(), 0, 'blocked storage isn\'t counted');
  assert.match(await s.card(), /nobody whose browser sends Do Not Track or Global Privacy Control/);
  const columns = table => s.sql.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(row => row.name);
  assert.deepEqual(columns('visit_total'), ['day', 'code', 'page', 'phone', 'visits']); assert.deepEqual(columns('visit_way'), ['day', 'code', 'way', 'visits']);
});

test('4b. The count\'s own requests leave no point in the analytics, whatever they are answered; other pages do.', async t => {
  const s = await world(t), points = []; s.env.ANALYTICS = {writeDataPoint: point => points.push(point)};
  await s.browser().visit('https://skippercast.com/?s=f1'); await s.call(null, 'POST', '/api/visit', {code: 'f1', way: 'yacht'}); await s.call(null, 'POST', '/api/visit', {code: 'f1', page: 'home', phone: 'other'}, {DNT: '1'});
  assert.equal(s.visits(), 1);
  // Sent on to the site's own address before the count's route runs.
  for (const method of ['GET', 'POST']) { const r = await app.fetch(new Request('https://www.skippercast.com/api/visit', {method}), s.env); assert.ok(r.status >= 300 && r.status < 400, String(r.status)); }
  assert.deepEqual(points, []); await s.call(null, 'GET', '/api/trips'); assert.equal(points.length, 1);
});

test('4c. A marked page loads the count\'s script; under an opt-out it doesn\'t, and what was kept goes, on a page without the mark too. That page loads nothing.', async t => {
  const s = await world(t), start = (nav, content) => {
    const b = s.browser({nav}), seen = []; b.store.set(VISIT_KEY, 'f1'); b.use();
    globalThis.document = {querySelector: name => content && name === 'meta[name="skippercast-visit"]' ? {content} : null};
    startVisit(async () => { seen.push('loaded'); return {arrive: page => seen.push(page)}; }); return settled().then(() => [...seen, b.store.size]);
  };
  assert.deepEqual(await start({}, 'port'), ['loaded', 'port', 1]); assert.deepEqual(await start({}, ''), [1]);
  for (const nav of [{doNotTrack: '1'}, {doNotTrack: 'yes'}, {globalPrivacyControl: true}]) for (const page of ['home', '']) assert.deepEqual(await start(nav, page), [0], JSON.stringify(nav));
  // Both pages start it this way and no other.
  for (const file of ['web/advisor/port.ts', 'web/landing/main.tsx']) { const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'); assert.match(text, /^startVisit\(\);$/m); assert.doesNotMatch(text, /visit\.ts'/); }
});

test('4d. Whoever opts out while an answer is on its way keeps no mark, whatever the answer is.', async t => {
  const s = await world(t), optOut = method => { const go = globalThis.fetch; globalThis.fetch = async (path, init = {}) => { const r = await go(path, init); if ((init.method ?? 'GET') === method) { globalThis.navigator.globalPrivacyControl = true; } return r; }; };
  // The question is answered yes, and nothing is written or sent any more.
  const a = s.browser(); a.use('https://skippercast.com/?s=f1'); optOut('GET'); await arrive('home'); await settled(); assert.deepEqual([a.store.size, s.visits(), s.asks.at(-1)], [0, 0, 'GET /api/visit']);
  // A second tab that waited for the first one's lock asks nothing, and clears a mark that is there by then.
  for (const kept of [null, 'f1']) {
    const two = s.browser(); two.use('https://skippercast.com/?s=f1'); let free; const first = globalThis.navigator.locks.request(VISIT_KEY, () => new Promise(done => { free = done; }));
    const asked = s.asks.length, waiting = arrive('home'); await settled(); if (kept) two.store.set(VISIT_KEY, kept); globalThis.navigator.globalPrivacyControl = true; free(); await first; await waiting; await settled();
    assert.deepEqual([s.asks.length - asked, two.store.size], [0, 0], String(kept));
  }
  // A visit that was sent before it; and the way, refused while nothing is on sale: the old value doesn't come back.
  const b = s.browser(); b.use('https://skippercast.com/?s=f1'); optOut('POST'); await arrive('home'); await settled(); assert.equal(b.store.size, 0);
  s.env.TRIP_OFFER = ''; const c = s.browser(); c.store.set(VISIT_KEY, 'f1'); c.use(); optOut('POST'); sayWay('boat'); await settled(); assert.equal(c.store.size, 0);
});

test('4e. A lost answer leaves no mark after an opt-out, and no way is counted before its visit is.', async t => {
  const s = await world(t), lose = () => { const go = globalThis.fetch; globalThis.fetch = async (path, init = {}) => { const r = await go(path, init); if (init.method !== 'POST') return r; globalThis.navigator.globalPrivacyControl = true; throw TypeError('Failed to fetch'); }; };
  const a = s.browser(); a.use('https://skippercast.com/?s=f1'); lose(); await arrive('home'); await settled(); assert.equal(a.store.size, 0);
  const b = s.browser(); b.store.set(VISIT_KEY, 'f1'); b.use(); lose(); sayWay('boat'); await settled(); assert.equal(b.store.size, 0);
  // The visit's answer is slow, and he says how he goes before it comes: refused in the end, or counted.
  for (const refused of [true, false]) {
    const before = [s.visits(), s.ways().length], c = s.browser(); c.use('https://skippercast.com/?s=f2'); const go = globalThis.fetch, sale = s.env.TRIP_OFFER; let free;
    globalThis.fetch = async (path, init = {}) => { if (init.method === 'POST' && !free) await new Promise(done => { free = done; }); return go(path, init); };
    const coming = arrive('home'); await settled(); assert.equal(c.store.get(VISIT_KEY), 'f2 sent'); sayWay('kayak'); await settled();
    if (refused) s.env.TRIP_OFFER = ''; free(); await coming; await settled(); s.env.TRIP_OFFER = sale;
    assert.deepEqual([s.visits() - before[0], s.ways().length - before[1], c.store.get(VISIT_KEY)], refused ? [0, 0, undefined] : [1, 0, 'f2']);
    if (!refused) { sayWay('kayak'); await settled(); assert.deepEqual([s.ways().at(-1), c.store.get(VISIT_KEY)], ['2027-03-01 f2 kayak 1', 'f2 way']); }
  }
});

// ---- who counts, and when ------------------------------------------------------------------------------------------------

test('Without the setting nothing runs: no mark on a page, no row, the consent page as it was, no code on the order.', async t => {
  const s = await world(t, at(MON, 10), {on: false}); s.person('ann');
  assert.equal((await s.call(null, 'GET', '/api/visit')).json.count, false);
  assert.equal((await s.call(null, 'POST', '/api/visit', {code: 'f1', page: 'home', phone: 'other'})).status, 410); assert.equal(s.visits(), 0);
  const page = await s.join('ann', await s.trip('ann', THU)); assert.equal(page.status, 200); assert.doesNotMatch(page.text, /<script|name="code"/);
  await s.member('ann', THU); assert.equal(s.order('ann').source, null);
  assert.notEqual((await s.call(null, 'GET', '/plan/code.js')).status, 200);
  assert.match(await s.card(), /Not counting\. The setting is off\./);
  for (const value of ['', 'false', '1', 'TRUE ']) { s.env.VISIT_COUNT = value; assert.equal((await s.call(null, 'GET', '/api/visit')).json.count, false, value); }
});

test('Nothing on sale, no count; somebody signed in isn\'t cold.', async t => {
  const s = await world(t, at('2027-02-20', 8)), b = s.browser(); s.person('ann');
  await b.visit('https://skippercast.com/?s=f1'); assert.equal(b.store.size, 0); assert.equal(s.visits(), 0); assert.match(await s.card(), /Nothing on sale yet, so no visitors are counted/);
  s.set(at('2027-02-20', 9)); await b.visit('https://skippercast.com/?s=f1'); assert.equal(s.visits(), 1, 'the same browser, once sales are open');
  const known = s.browser({owner: 'ann'}); await known.visit('https://skippercast.com/?s=f1'); assert.equal(known.store.size, 0);
  assert.equal((await s.call('ann', 'GET', '/api/visit')).json.count, false); assert.equal((await s.call('ann', 'POST', '/api/visit', {code: 'f1', page: 'home', phone: 'other'})).status, 409); assert.equal(s.visits(), 1);
});

test('A source nobody has decided on keeps the sale shut, and the count with it.', async t => {
  const s = await world(t, at(MON, 10), {undecided: true}); await s.browser().visit('https://skippercast.com/?s=f1'); assert.equal(s.visits(), 0);
});

test('Which arrivals count: a link of ours anywhere, a search only past the home page.', () => {
  const home = 'https://skippercast.com/', port = 'https://skippercast.com/ports/morro-bay';
  assert.equal(arrivedBy('home', home, 'https://www.google.com/'), ''); assert.equal(arrivedBy('home', home + '?s=f1', 'https://www.google.com/'), 'f1');
  for (const engine of ['https://www.google.com/', 'https://www.google.co.uk/', 'https://duckduckgo.com/', 'https://www.bing.com/search?q=x', 'https://search.brave.com/', 'https://search.yahoo.com/']) assert.equal(arrivedBy('port', port, engine), 'search', engine);
  for (const from of ['', 'https://skippercast.com/', 'https://notgoogle.com/', 'https://google.com.evil.example/', 'nonsense']) assert.equal(arrivedBy('port', port, from), '', from);
  for (const made of ['search', 'other', '', 'F1']) assert.equal(arrivedBy('port', `${port}?s=${made}`, ''), 'other', made);
  assert.deepEqual([IPHONE, ANDROID, 'Mozilla/5.0 (iPad; CPU OS 19_0)', 'Mozilla/5.0 (Macintosh)'].map(phoneOf), ['iphone', 'android', 'other', 'other']);
});

test('Days are Pacific, on both sides of midnight and when the clocks change.', async t => {
  const s = await world(t, at(MON, 23, 59)), visit = () => s.browser().visit('https://skippercast.com/?s=f1');
  await visit(); s.set(at(TUE, 0)); await visit(); assert.deepEqual(s.rows().map(row => row.slice(0, 10)), [MON, TUE]);
  s.set(at('2027-03-14', 0, 30)); await visit(); s.set(at('2027-03-14', 23, 30, '-07:00')); await visit(); s.set(at('2027-03-15', 0, 0, '-07:00')); await visit();
  assert.deepEqual(s.rows().slice(2), ['2027-03-14 f1 home iphone 2', '2027-03-15 f1 home iphone 1']);
  assert.deepEqual(cells(await s.card(), 'Visitors'), ['1', '2', '3', '5']);
  s.set(at('2027-03-08', 12)); s.sql.exec("DELETE FROM visit_total WHERE day>'2027-03-08'"); assert.deepEqual(cells(await s.card(), 'Visitors'), ['0', '0', '1', '2'], 'seven days are today and the six before');
});

test('How he goes is a total of its own, counted once for a counted browser; the page shows the rest as "Not said".', async t => {
  const s = await world(t), b = s.browser(); await b.visit('https://skippercast.com/?s=f1'); await s.browser().visit('https://skippercast.com/?s=c1');
  await b.way('kayak'); assert.equal(b.store.get(VISIT_KEY), 'f1 way'); await b.way('boat'); await b.visit('https://skippercast.com/?s=f1'); assert.deepEqual(s.ways(), ['2027-03-01 f1 kayak 1']); assert.equal(s.visits(), 2);
  const stranger = s.browser(); await stranger.way('boat'); assert.equal(stranger.store.size, 0, 'never counted, so not asked');
  // Said after he signed in, on the form of the trip itself.
  const late = s.browser(); await late.visit('https://skippercast.com/?s=f1'); s.person('ann'); late.owner = 'ann'; await late.way('charter'); assert.deepEqual(s.ways(), ['2027-03-01 f1 kayak 1', '2027-03-01 f1 other 1']);
  const page = await s.card(), table = 'How visitors go'; assert.deepEqual(cells(page, 'Kayak', table), ['1', '0', '1', '1']); assert.deepEqual(cells(page, 'Not said', table), ['1', '0', '1', '1']);
  s.set(at(TUE, 9)); const third = s.browser(); third.store.set(VISIT_KEY, 'f1'); await third.way('boat'); assert.deepEqual(cells(await s.card(), 'Not said', table), ['0', '1', '0', '0'], 'never under zero');
  // Turned down while nothing is on sale: said again at the next chance.
  const early = s.browser(), sale = s.env.TRIP_OFFER; early.store.set(VISIT_KEY, 'f1'); s.env.TRIP_OFFER = ''; await early.way('boat'); assert.equal(early.store.get(VISIT_KEY), 'f1');
  // Switched off since: the browser forgets, and asks no more.
  s.env.TRIP_OFFER = sale; s.env.VISIT_COUNT = 'false'; const before = s.asks.length; await early.way('boat'); assert.equal(early.store.size, 0); await early.way('kayak'); assert.equal(s.asks.length, before + 1);
  // The same when his address has used up its requests.
  const full = s.browser(); full.store.set(VISIT_KEY, 'f1'); s.env.PUBLIC_LIMITER = {limit: async () => ({success: false})}; await full.way('boat'); assert.equal(full.store.size, 0);
});

// ---- the pages that run it --------------------------------------------------------------------------------------------------

test('The server marks the home page and the ports we cover, and nothing else; the offer\'s links take the code along.', async t => {
  const of = path => pageOf(new URL('https://skippercast.com' + path));
  assert.deepEqual(['/', '/?s=f1', '/?s=f1&from=offer', '/ports/morro-bay', '/ports/port-san-luis'].map(of), ['home', 'home', 'offer', 'port', 'port']);
  assert.deepEqual(['/ports/monterey', '/ports/nowhere', '/?region=morro-bay', '/map'].map(of), [null, null, null, null]);
  const s = await world(t); s.env.ASSETS = {fetch: async () => new Response('<!doctype html><html><head>\n    <meta charset="utf-8" />\n<title>x</title>', {headers: {'Content-Type': 'text/html', ETag: '"x"'}})};
  const marked = await s.call(null, 'GET', '/?s=f1'); assert.match(marked.text, /<meta charset="utf-8" \/><meta name="skippercast-visit" content="home">/); assert.equal(marked.headers.get('ETag'), null);
  s.env.VISIT_COUNT = ''; const plain = await s.call(null, 'GET', '/?s=f1'); assert.doesNotMatch(plain.text, /skippercast-visit/); s.env.VISIT_COUNT = 'true';
  s.env.PUBLIC_PAGES_ENABLED = 'true'; const port = await s.call(null, 'GET', '/ports/morro-bay'); assert.equal(port.status, 200); assert.match(port.text, /<meta charset="utf-8"><meta name="skippercast-visit" content="port">/); assert.match(port.text, /<\/html>\s*$/);
  const offer = (await s.call(null, 'GET', '/offer?trip=x&s=f1')).text; assert.match(offer, /class="brand" href="\/\?s=f1&amp;from=offer"/); assert.match(offer, /class="button" href="\/\?s=f1&amp;from=offer#account"/); assert.doesNotMatch(offer, /<script/);
  assert.match((await s.call(null, 'GET', '/offer?trip=x&s=%22%3Ebad')).text, /href="\/\?s=other&amp;from=offer"/); assert.match((await s.call(null, 'GET', '/offer?trip=x')).text, /class="brand" href="\/"/);
  const b = s.browser(); await b.visit('https://skippercast.com/?s=f1&from=offer#account', {page: 'offer'}); assert.deepEqual(s.rows(), ['2027-03-01 f1 offer iphone 1']);
});

test('The code goes with the order: from the list only, "other" for a wrong or missing one, never a refusal; the words he agrees to are the same.', async t => {
  const s = await world(t, at(MON, 10), {sale: {...SALE, seats: 9, tell_at: 9}});
  for (const [who, code, stored] of [['ann', 'f1', 'f1'], ['pat', 'Some-Shop', 'other'], ['kim', undefined, 'other'], ['lee', '', 'other']]) {
    s.person(who); const r = await s.pay(who, await s.trip(who, THU), 'founding', code === undefined ? {} : {code}); assert.ok(r.url, r.text); assert.equal(s.order(who).source, stored, who);
  }
  const page = (await (async () => { s.person('sam'); return s.join('sam', await s.trip('sam', THU)); })()).text;
  assert.match(page, /<input type="hidden" name="code" value=""><script src="\/plan\/code\.js" defer><\/script>/);
  // A buyer who opts out: no field, no script, and no code on his order, whatever his form says.
  for (const [who, headers] of [['dnt', {DNT: '1'}], ['old', {DNT: 'yes'}], ['gpc', {'Sec-GPC': '1'}]]) {
    s.person(who); const trip = await s.trip(who, THU), shown = await s.call(who, 'GET', `/plan/join?plan=founding&trip=${trip}&lang=en`, undefined, headers); assert.equal(shown.status, 200); assert.doesNotMatch(shown.text, /<script|name="code"/);
    const seen = /name="seen" value="([0-9a-f]+)"/.exec(shown.text)[1], r = await s.call(who, 'POST', '/plan/pay?lang=en', new URLSearchParams({trip, plan: 'founding', seen, agree: 'yes', new: 'yes', code: 'f1'}), headers); assert.match(r.text, /checkout\.stripe\.test/); assert.equal(s.order(who).source, null);
  }
  assert.doesNotMatch(s.sql.prepare("SELECT words FROM plan_consent WHERE account='ann'").get().words, /f1|code/);
  assert.equal((await s.call('ann', 'GET', '/api/privacy')).json.plans.orders[0].source, 'f1', 'he can read it in his export');
  const script = await s.call(null, 'GET', '/plan/code.js'); assert.equal(script.text, CODE_SCRIPT); assert.match(script.headers.get('Content-Type'), /^text\/javascript/);
  const fill = (kept, navigator = {}, later) => {
    const field = {value: ''}; let gone = '', submit; vm.runInNewContext(CODE_SCRIPT, {navigator, window: {}, localStorage: {getItem: key => key === VISIT_KEY ? kept : null, removeItem: key => { gone = ' gone ' + key; kept = null; }}, document: {querySelectorAll: () => [field], addEventListener: (what, run) => { assert.equal(what, 'submit'); submit = run; }}});
    if (later) { Object.assign(navigator, later); submit(); } return field.value + gone;
  };
  assert.deepEqual([fill('f1'), fill('f1 way'), fill(null), fill('f1', {globalPrivacyControl: true}), fill('f1', {doNotTrack: '1'})], ['f1', 'f1', '', ' gone ' + VISIT_KEY, ' gone ' + VISIT_KEY]);
  // He opts out between the opening of the page and its button; and he doesn't.
  assert.deepEqual([fill('f1', {}, {globalPrivacyControl: true}), fill('f1', {}, {doNotTrack: 'yes'}), fill('f1', {}, {})], [' gone ' + VISIT_KEY, ' gone ' + VISIT_KEY, 'f1']);
});

// ---- the scorecard -----------------------------------------------------------------------------------------------------------

test('The scorecard opens for an admin whatever the advisor and the fleet are set to, and opens nothing else.', async t => {
  const s = await world(t); s.person('ann');
  const missing = await s.call('ann', 'GET', '/admin/nothing-here');
  for (const who of [null, 'ann']) for (const method of ['GET', 'POST']) { const r = await s.call(who, method, '/admin/scorecard', method === 'POST' ? new URLSearchParams({day: MON, spend: '5', hours: '1'}) : undefined); assert.equal(r.status, 404); if (method === 'GET') assert.equal(r.text, missing.text); }
  assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM score_day').get().n, 0);
  const boss = s.admin(), source = readFileSync(new URL('../server/routes/admin.ts', import.meta.url), 'utf8');
  const paths = [...source.matchAll(/admin\.(get|post)\('([^']+)'/g)].map(m => [m[1].toUpperCase(), m[2].replace(/:\w+/g, 'x')]); assert.ok(paths.length > 40);
  // K-10 already gives admins the holds list and the shell. The fixture has no shell asset.
  for (const [method, path] of [...paths, ['POST', '/api/plans/end']]) {
    const result = await s.call(boss, method, path, method === 'POST' ? {} : undefined);
    if (method === 'GET' && path === '/admin') assert.deepEqual([result.status, result.to], [302, '/admin.html']);
    else if (method === 'GET' && path === '/api/admin/holds') assert.deepEqual([result.status, result.json], [200, {holds: []}]);
    else if (method === 'POST' && ['/api/admin/holds', '/api/admin/holds/x/lift'].includes(path)) {
      assert.equal(result.status, 400, 'an empty hold request needs a reason');
      for (const who of [null, 'ann']) assert.equal((await s.call(who, method, path, {})).status, who ? 404 : 401, path);
    }
    else assert.equal(result.status, 404, `${method} ${path}`);
  }
  for (const who of [null, 'ann']) for (const path of ['/admin', '/admin.html', '/api/admin/holds']) assert.equal((await s.call(who, 'GET', path)).status, !who && path.startsWith('/api/') ? 401 : 404, path);
  const r = await s.call(boss, 'GET', '/admin/scorecard'); assert.equal(r.status, 200); assert.match(r.headers.get('Cache-Control'), /no-store/); assert.match(r.headers.get('Content-Security-Policy'), /form-action 'self'/); assert.doesNotMatch(r.text, /<script/);
});

test('Money and hours: an empty day is "missing" and never 0; what is wrong is said and not saved.', async t => {
  const s = await world(t), boss = s.admin(), put = (fields, headers) => s.call(boss, 'POST', '/admin/scorecard', new URLSearchParams(fields), headers), rows = () => s.sql.prepare('SELECT * FROM score_day ORDER BY day').all().map(row => Object.values(row));
  assert.deepEqual(cells(await s.card(), 'Money spent'), Array(4).fill('missing'));
  assert.equal((await put({day: MON, spend: '$12.50', hours: ''})).status, 303); assert.equal((await put({day: '2027-02-27', spend: '0', hours: '1.5'})).status, 303);
  let page = await s.card(); assert.deepEqual(cells(page, 'Money spent'), ['$12.50', 'missing', '$12.50 + 5 missing', '$12.50 + 8 missing']); assert.deepEqual(cells(page, 'Your hours'), ['missing', 'missing', '1.5 h + 6 missing', '1.5 h + 9 missing'], 'sales opened on February 20: ten days, of which two were typed');
  s.env.TRIP_OFFER = ''; assert.deepEqual(cells(await s.card(), 'Money spent'), ['$12.50', 'missing', '$12.50 + 5 missing', '$12.50 + 5 missing'], 'without a sale the seven days, never fewer'); s.env.TRIP_OFFER = JSON.stringify(SALE);
  page = await s.card('?day=2027-02-27'); assert.match(page, /id="day"[^>]*value="2027-02-27"/); assert.match(page, /id="spend"[^>]*value="0"/); assert.match(page, /id="hours"[^>]*value="1.5"/);
  await put({day: MON, spend: '', hours: '2'}); assert.deepEqual(rows().at(-1), [MON, null, 120]);
  const before = rows();
  for (const wrong of [{day: TUE, spend: '1', hours: '1'}, {day: '2027-02-30', spend: '1', hours: '1'}, {day: '', spend: '1', hours: '1'}, {day: MON, spend: 'ten', hours: '1'}, {day: MON, spend: '-5', hours: '1'}, {day: MON, spend: '1', hours: '25'}]) { const r = await put(wrong); assert.equal(r.status, 400); assert.match(r.text, /role="alert"[^]*Nothing was saved/); }
  assert.equal((await put({day: MON, spend: '9', hours: '9'}, {'Sec-Fetch-Site': 'cross-site'})).status, 403); assert.deepEqual(rows(), before);
});

test('Free first trips: finished once over, then paid or another trip; an old account and a cancelled trip are left out.', async t => {
  const s = await world(t); s.wind = () => 5;
  for (const who of ['ann', 'pat', 'kim']) { s.person(who); s.phone(who); saved(await s.save(who, TUE)); }
  s.person('old', '2026-06-01T12:00:00.000Z');
  await s.run(at(MON, 11)); assert.deepEqual(cells(await s.card(), 'Free first trips finished'), ['0', '0', '0', '0'], 'watched, not over');
  s.sql.exec("UPDATE trips SET enabled=0 WHERE owner='kim'");
  s.set(at(TUE, 20)); saved(await s.save('ann', '2027-03-10', {carries: 'warnings'})); await s.member('ann', '2027-03-10');
  s.set(at('2027-03-03', 9)); const page = await s.card();
  assert.deepEqual(cells(page, 'Free first trips finished'), ['0', '2', '2', '2']); assert.deepEqual(cells(page, '… then paid'), ['0', '1', '1', '1']); assert.deepEqual(cells(page, '… then another trip'), ['0', '1', '1', '1']);
  s.sql.exec("DELETE FROM trips WHERE owner='pat'"); assert.match(await s.card(), /no longer stored: 1\./);
});

test('A part that can\'t be read says so and shows no zero; the others stand. A share needs twenty visitors.', async t => {
  const s = await world(t), row = n => s.sql.prepare("INSERT INTO visit_total VALUES('2027-03-01','f1','home','iphone',?) ON CONFLICT DO UPDATE SET visits=excluded.visits").run(n);
  s.person('ann'); const {url} = await s.pay('ann', await s.trip('ann', THU), 'founding', {code: 'f1'}); await s.hook(s.bank.finishPage(url));
  row(19); assert.match(await s.card(), /Since the start, 1 of 19 visitors by a known link are members now\./); row(20); assert.match(await s.card(), /1 of 20 visitors by a known link are members now \(5%\)\./);
  t.mock.method(console, 'error', () => {});
  s.sql.exec('ALTER TABLE visit_way RENAME TO gone'); const page = await s.card();
  assert.deepEqual(cells(page, 'Visitors'), ['?', '?', '?', '?']); assert.match(page, /could not be read\. Its numbers are not zero/); assert.deepEqual(cells(page, 'Members'), ['1', '0', '1', '1']);
});

test('The labels come from a setting; without it, or with a broken one, they are neutral.', async t => {
  t.mock.method(console, 'error', () => {});
  const plain = labelsOf({}); assert.deepEqual(Object.keys(plain), [...CODES]); assert.equal(plain.f1, 'Forum 1'); assert.equal(plain.c8, 'Counter 8');
  assert.deepEqual(labelsOf({VISIT_LABELS: '{broken'}), plain); assert.deepEqual(labelsOf({VISIT_LABELS: '{"f1":"Made-up <b>Forum</b>","zz":"x","c1":7}'}), {...plain, f1: 'Made-up <b>Forum</b>'});
  const s = await world(t); s.env.VISIT_LABELS = '{"f1":"Made-up <b>Forum</b>"}'; await s.browser().visit('https://skippercast.com/?s=f1'); assert.match(await s.card(), /Made-up &lt;b&gt;Forum/);
});
