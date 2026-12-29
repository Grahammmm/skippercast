// The staging wrapper (server/staging.ts): what the production code may see, where feeds are read and written, and
// what every page says. The made-up seed is run on the real migrations.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {BANNER, LIVE_SITE, TEST_FEEDS, stagingEnv, stagingFeeds, stagingWorker, testFeeds} from '../server/staging.ts';
import {MAIL_SETTINGS} from '../server/staging-outside.ts';
import {createFeedReader, serveFeed, useBucket, RAW} from '../server/feeds.ts';
import {QUEUES, PRODUCTION_SETTINGS} from '../scripts/staging/plan.mjs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

Object.assign(globalThis, {REGIONS: {}, DEPLOYMENT: {allowed_origins: []}});   // the build's constants (server/config.ts)
const {TRIP_DLQ, TRIP_QUEUE} = await import('../server/trip-queue.ts');
const HERE = 'https://skippercast-staging.made-up-test.workers.dev', COMMIT = 'a'.repeat(40);
const root = new URL('../', import.meta.url);

/** An own bucket that records its writes, and a live site that records its reads. */
function world(files = {}, live = {}) {
  const store = new Map(Object.entries(files)), writes = [], reads = [];
  const asked = [];
  const own = {
    async get(key, options) {
      asked.push(key); if (!store.has(key)) return null;
      const text = store.get(key), about = {key, httpEtag: '"own"', etag: 'own', size: text.length, customMetadata: {}, writeHttpMetadata() {}};
      return options?.onlyIf?.get('If-None-Match') === '"own"' ? about : {...about, body: new Response(text).body, json: async () => JSON.parse(text)};
    },
    async head(key) { asked.push(key); return store.has(key) ? {key, httpEtag: '"own"', etag: 'own', size: store.get(key).length, writeHttpMetadata() {}} : null; },
    async put(key, value) { writes.push(['put', key]); store.set(key, value); },
    async delete(key) { writes.push(['delete', key]); store.delete(key); },
  };
  const fetcher = async (url, init) => {
    reads.push({url, ...init});
    const body = live[url.slice(`${LIVE_SITE}/feeds/`.length)];
    if (body === undefined) return new Response('no', {status: 404});
    if (typeof body === 'number') return new Response(body === 304 ? null : 'no', {status: body, headers: {ETag: '"live"'}});
    const range = /^bytes=(\d+)-(\d+)$/.exec(init.headers.get('Range') ?? '');
    if (range) return new Response(body.slice(+range[1], +range[2] + 1), {status: 206, headers: {ETag: '"live"', 'Content-Range': `bytes ${range[1]}-${range[2]}/${body.length}`}});
    return new Response(init.method === 'HEAD' ? null : body, {headers: {ETag: '"live"', 'Content-Length': String(body.length)}});
  };
  return {own, fetcher, writes, reads, asked, feeds: stagingFeeds(own, fetcher)};
}

test('a feed is read from the live site over https, with GET and no credentials', async () => {
  const {feeds, reads, writes} = world({}, {'conditions/latest.json': '{"run_id":"live"}'});
  useBucket({FEEDS: feeds});
  assert.deepEqual(await createFeedReader()(RAW + 'conditions/latest.json'), {run_id: 'live'});
  assert.deepEqual(reads.map(r => [r.method, r.url]), [['GET', 'https://skippercast.com/feeds/conditions/latest.json']], "the publisher's own .r2- files are never asked for");
  for (const name of ['Authorization', 'Cookie']) assert.equal(reads[0].headers.has(name), false);
  assert.deepEqual(writes, []);
});

test("a made-up feed in staging's own bucket counts only while the switch is on, and the app can write or list nothing", async t => {
  let now = 1_800_000_000_000; t.mock.method(Date, 'now', () => now);
  const {own, feeds, reads, writes, asked} = world({'conditions/latest.json': '{"run_id":"planted"}'}, {'conditions/latest.json': '{"run_id":"live"}'});
  const run = async () => (await (await feeds.get('conditions/latest.json')).json()).run_id;
  // Off: the planted file is never even looked at. R2 is asked for the switch once a minute, however many visitors come.
  assert.deepEqual(await Promise.all(Array.from({length: 50}, run)), Array(50).fill('live'));
  assert.deepEqual(asked, [TEST_FEEDS]); assert.equal((await feeds.head('conditions/latest.json')).size, 17);
  now += 59_000; assert.equal(await run(), 'live'); assert.equal(asked.length, 1);
  await own.put(TEST_FEEDS, 'on'); assert.equal(await run(), 'live');
  now += 1_000; assert.equal(await run(), 'planted'); assert.equal(await testFeeds(own), true);
  await own.delete(TEST_FEEDS); now += 60_000; assert.equal(await run(), 'live'); assert.equal(await testFeeds(own), false);
  // R2 doesn't answer: off, and the live feed is read.
  own.head = async () => { throw Error('down'); }; now += 60_000; assert.equal(await run(), 'live');
  const before = writes.length;
  for (const name of ['put', 'delete', 'list', 'createMultipartUpload', 'resumeMultipartUpload']) await assert.rejects(async () => feeds[name]('conditions/latest.json', 'x'), /may not/, name);
  assert.equal(writes.length, before); assert.ok(reads.every(r => ['GET', 'HEAD'].includes(r.method)));
});

test('each forecast answer says itself where it came from, also from the edge cache after the switch is off', async t => {
  let now = 1_800_000_000_000; t.mock.method(Date, 'now', () => now);
  const kept = new Map(), url = `${HERE}/feeds/conditions/latest.json`, waits = [];
  const before = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  t.after(() => before ? Object.defineProperty(globalThis, 'caches', before) : delete globalThis.caches);
  Object.defineProperty(globalThis, 'caches', {configurable: true, value: {default: {
    match: async request => kept.get(request.url)?.clone(), put: async (request, response) => { kept.set(request.url, response); }}}});
  // The made-up file says it is the live run: only the mark tells them apart.
  const same = '{"run_id":"live"}', {own, fetcher} = world({'conditions/latest.json': same}, {'conditions/latest.json': same});
  // Each Worker instance has its own look at the switch.
  const ask = async (bucket, headers = {}) => {
    useBucket({FEEDS: bucket});
    const answer = await serveFeed(new Request(url, {headers}), '/feeds/conditions/latest.json', undefined, {ctx: {waitUntil: p => waits.push(p)}});
    await answer.text(); await Promise.all(waits); return [answer.status, answer.headers.get('ETag')];
  };
  await own.put(TEST_FEEDS, 'on');
  const old = stagingFeeds(own, fetcher), other = stagingFeeds({...own}, fetcher);
  assert.deepEqual(await ask(old), [200, '"test-own"']); assert.equal(kept.size, 1, 'the made-up answer is in the edge cache');
  await own.delete(TEST_FEEDS); now += 30_000;
  assert.equal(await testFeeds({...own}), false);
  assert.deepEqual(await ask(other), [200, '"test-own"'], 'from the cache: still marked as made-up');
  kept.clear();
  assert.deepEqual(await ask(old), [200, '"test-own"'], 'an instance that still thinks the switch is on');
  assert.deepEqual(await ask(old, {'If-None-Match': '"test-own"'}), [200, '"test-own"'], 'the cached copy answers here');
  kept.clear(); now += 60_000;
  assert.deepEqual(await ask(old), [200, '"live-live"']);
});

test('a page that asks again with a marked ETag gets the short answer, from either source', async t => {
  let now = 1_800_000_000_000; t.mock.method(Date, 'now', () => now);
  const {own, feeds, reads} = world({'data/a.json': '{}'}, {'data/a.json': '{}'}); await own.put(TEST_FEEDS, 'on');
  const again = tag => feeds.get('data/a.json', {onlyIf: new Headers({'If-None-Match': tag}), range: new Headers()});
  const unchanged = await again('"test-own"'); assert.deepEqual([unchanged.httpEtag, 'body' in unchanged], ['"test-own"', false]);
  assert.equal('body' in await again('"other"'), true); assert.equal((await feeds.head('data/a.json')).httpEtag, '"test-own"');
  await own.delete(TEST_FEEDS); now += 60_000; await again('W/"live-abc", "test-x"');
  assert.equal(reads.at(-1).headers.get('If-None-Match'), 'W/"abc", "x"');
});

test('a live feed answers ranges, revalidation, a missing file and an outage the way a bucket does', async () => {
  const {feeds} = world({}, {'data/a.json': '{"n":12345}', 'data/same.json': 304, 'data/down.json': 503});
  useBucket({FEEDS: feeds});
  const part = await serveFeed(new Request(`${HERE}/feeds/data/a.json`, {headers: {Range: 'bytes=5-9'}}), '/feeds/data/a.json');
  assert.deepEqual([part.status, part.headers.get('Content-Range'), await part.text()], [206, 'bytes 5-9/11', '12345']);
  assert.equal((await serveFeed(new Request(`${HERE}/feeds/data/same.json`, {headers: {'If-None-Match': '"live-live"'}}), '/feeds/data/same.json')).status, 304);
  assert.equal((await serveFeed(new Request(`${HERE}/feeds/data/none.json`), '/feeds/data/none.json')).status, 404);
  await assert.rejects(feeds.get('data/down.json'), /answered 503/);
  assert.equal((await feeds.head('data/a.json')).size, 11);
  for (const key of ['conditions/.r2-current.json', 'data/../secrets/vapid.json', 'secrets/vapid.json', 'd1/backup.sql']) assert.equal(await feeds.get(key), null, key);
});

test('the production code sees no sending key, even one typed into the dashboard', () => {
  const added = Object.fromEntries([...PRODUCTION_SETTINGS, 'GITHUB_TOKEN', 'ADVISOR_QUEUE', 'ANALYTICS', 'SOMETHING_NEW'].map(name => [name, 'x']));
  const env = stagingEnv({...added, DB: 'db', TRIP_QUEUE: 'queue', IDENTITY_PROVIDER: 'skippercast', SESSION_SIGNING_KEY: 'k'}, HERE);
  // TRIP_LIMITS_FROM is a date, FLEET_ENABLED and PUBLIC_PAGES_ENABLED are switches, no keys; the plan holds both to staging's own values.
  assert.deepEqual(env, {DB: 'db', TRIP_QUEUE: 'queue', IDENTITY_PROVIDER: 'skippercast', TRIP_LIMITS_FROM: 'x', FLEET_ENABLED: 'x', PUBLIC_PAGES_ENABLED: 'x', SESSION_SIGNING_KEY: 'k', EXTRA_ORIGINS: HERE, ...MAIL_SETTINGS});
});

function site(answer) {
  const asked = [];
  const worker = stagingWorker({fetch: async (request, env) => { asked.push({request, env}); return answer(request); },
    scheduled: async (controller, env) => { asked.push({controller, env}); }, queue: async (batch, env) => { asked.push({batch, env}); }}, async (url, init) => { asked.push({live: url, init}); return new Response('tile'); });
  return {asked, get: (path, init) => worker.fetch(new Request(HERE + path, init), {STAGING_COMMIT: COMMIT}, {}), worker};
}
const html = (body, headers = {}) => new Response(body, {headers: {'Content-Type': 'text/html; charset=utf-8', ...headers}});

test('every page says it is a test copy and tells search engines to stay away', async () => {
  const {get} = site(() => html('<!doctype html><html><head><title>Map</title></head><body class="x"><main>Hi</main></body></html>', {ETag: '"1"', 'Content-Length': '5', 'Set-Cookie': 'a=b'}));
  const page = await get('/map'), text = await page.text();
  assert.ok(text.includes(`<body class="x">${BANNER}<main>`) && text.includes('<title>TEST COPY · Map</title>'));
  assert.equal(page.headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive');
  assert.deepEqual([page.headers.has('ETag'), page.headers.has('Content-Length'), page.headers.get('Set-Cookie')], [false, false, 'a=b']);
  assert.ok((await (await site(() => html('<p>No body tag</p>')).get('/x')).text()).startsWith(BANNER));
  assert.equal((await site(() => Response.json({a: 1})).get('/api/x')).headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive');
  assert.equal(await (await get('/robots.txt')).text(), 'User-agent: *\nDisallow: /\n');
  assert.equal((await get('/map', {method: 'HEAD'})).status, 200);
});

test('every page source in the repository has a place for the line', () => {
  const pages = [...readdirSync(new URL('dist/', root)).filter(name => name.endsWith('.html')).map(name => `dist/${name}`), 'web/404.html'];
  assert.ok(pages.length > 10);
  for (const page of pages) assert.match(readFileSync(new URL(page, root), 'utf8'), /<body\b[^>]*>/i, page);
});

test('one address answers with the running commit, without asking the production code', async () => {
  const {get, asked} = site(() => html(''));
  assert.deepEqual(await (await get('/deploy.json?try=1')).json(), {service: 'SkipperCast test copy', staging: true, commit: COMMIT, test_feeds: false});
  assert.equal(asked.length, 0);
});

test("pages are asked for in the live site's name, accounts and saves in staging's own", async () => {
  const {get, asked} = site(request => new Response(null, {status: 302, headers: {Location: request.url.startsWith(LIVE_SITE) ? `${LIVE_SITE}/map` : '/x'}}));
  assert.equal((await get('/?place=morro-bay')).headers.get('Location'), `${HERE}/map`, 'a redirect never leads to the live site');
  await get('/rebuild-a/x/'); await get('/map'); await get('/api/trips', {method: 'POST', body: '{}'}); await get('/', {method: 'POST', body: '{}'});
  assert.deepEqual(asked.map(a => new URL(a.request.url).origin), [LIVE_SITE, LIVE_SITE, HERE, HERE, HERE]);
  assert.ok(asked.every(a => a.env.EXTRA_ORIGINS === HERE));
});

test('map tiles are read straight from the live site, and only read', async () => {
  const {get, asked} = site(() => new Response('inner'));
  assert.equal(await (await get('/feeds/tiles/a.pmtiles', {headers: {Range: 'bytes=0-9', Cookie: 'session=1'}})).text(), 'tile');
  assert.deepEqual([asked[0].live, asked[0].init.method, asked[0].init.headers.get('Range'), asked[0].init.headers.has('Cookie')], [`${LIVE_SITE}/feeds/tiles/a.pmtiles`, 'GET', 'bytes=0-9', false]);
  assert.equal(await (await get('/feeds/tiles/a.pmtiles', {method: 'PUT', body: 'x'})).text(), 'inner');
});

test("the timer and both queues reach the production code under production's queue names", async () => {
  const {worker, asked} = site(() => html(''));
  await worker.scheduled({cron: '*/15 * * * *'}, {VAPID_PRIVATE_KEY: 'x'}, {});
  let acked = 0;
  for (const queue of QUEUES) await worker.queue({queue, messages: [{body: {}}], ackAll: () => { acked++; }, retryAll() {}}, {TWILIO_AUTH_TOKEN: 'x'});
  asked[1].batch.ackAll();
  assert.deepEqual(asked.slice(1).map(a => [a.batch.queue, a.batch.messages.length]), [[TRIP_QUEUE, 1], [TRIP_DLQ, 1]]);
  assert.equal(acked, 1);
  assert.ok(asked.every(a => { assert.deepEqual(a.env, {...MAIL_SETTINGS}); return true; }));
});

test('the clock person is written down once a quarter hour, and only when the check went through', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase(); sql.exec(readFileSync(new URL('scripts/staging/seed.sql', root), 'utf8'));
  const sent = [], TRIP_QUEUE = {async sendBatch(list) { sent.push(...list); }};
  const slot = '2026-12-23T08:00:00.000Z', later = '2026-12-23T08:15:00.000Z';
  const run = async (consume, bodies, {queue = QUEUES[0], DB = db} = {}) => {
    const seen = [], messages = bodies.map(body => ({id: 'm', attempts: 2, body, ack() { seen.push('ack'); }, retry() { seen.push('retry'); }}));
    await stagingWorker({queue: consume}).queue({queue, messages, ackAll() {}, retryAll() {}}, {DB, TRIP_QUEUE}); return seen;
  };
  const rows = () => sql.prepare('SELECT owner,slot FROM staging_checks ORDER BY owner,slot').all().map(r => [r.owner, r.slot]);
  const all = async batch => { for (const m of batch.messages) { assert.equal(m.attempts, 2); m.ack(); } };
  // Nobody else is written down: only his one trip fits one message. The same quarter hour twice is one.
  assert.deepEqual(await run(all, [{owners: ['staging-clock', 'a-tester'], slot}, {owners: ['staging-clock'], slot}, {owner: 'staging-person-1', slot}]), ['ack', 'ack', 'ack']);
  assert.deepEqual(rows(), [['staging-clock', slot]]);
  // Retried, sent again alone, or on the dead-letter queue: not checked.
  assert.deepEqual(await run(async batch => { batch.messages[0].retry(); }, [{owners: ['staging-clock'], slot: later}]), ['retry']);
  await run(async (batch, env) => { await env.TRIP_QUEUE.sendBatch([{body: {owners: ['staging-clock'], slot: later, tried: 2}}]); batch.messages[0].ack(); }, [{owners: ['staging-person-2', 'staging-clock'], slot: later}]);
  assert.deepEqual(sent.map(m => m.body.owners), [['staging-clock']], 'it is really sent');
  await run(all, [{owners: ['staging-clock'], slot: later}], {queue: QUEUES[1]});
  await assert.rejects(run(async batch => { batch.messages[0].ack(); throw Error('stopped'); }, [{owners: ['staging-clock'], slot: later}]), /stopped/);
  assert.deepEqual(rows(), [['staging-clock', slot]]);
  // The count is no reason for a check to fail.
  assert.deepEqual(await run(all, [{owners: ['staging-clock'], slot: later}], {DB: {prepare: () => ({bind: () => ({run: async () => { throw Error('full'); }})})}}), ['ack']);
});

test('the seed leaves its synthetic trip unnamed on a fresh or existing database', {skip: sqliteUnavailable || false}, () => {
  const {sql} = advisorDatabase();
  const seed = readFileSync(new URL('scripts/staging/seed.sql', root), 'utf8');
  const label = sql.prepare("SELECT boat_name FROM trips WHERE id='staging-trip-1'");
  sql.exec(seed);
  assert.equal(label.get().boat_name, null);
  sql.prepare("UPDATE trips SET boat_name=? WHERE id='staging-trip-1'").run('Fixture Label');
  sql.exec(seed);
  assert.equal(label.get().boat_name, null);
});

test('the clock test counts against the 288 quarter hours known beforehand', {skip: sqliteUnavailable || false}, () => {
  const {sql} = advisorDatabase(); sql.exec(readFileSync(new URL('scripts/staging/seed.sql', root), 'utf8'));
  const stands = () => ({...sql.prepare('SELECT * FROM staging_clock').get()}), text = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  assert.deepEqual([stands().over, stands().checked, stands().first_missing], [0, 0, null], 'its watch begins later');
  // The start is at 7 in the morning in Morro Bay. Move it so that the watch is over, whatever the time of year.
  const utc = day => [15, 14].map(hour => Date.parse(`${day}T${hour}:00:00Z`)).find(at => new Date(at).toLocaleString('en-US', {timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23'}) === '07');
  for (const day of ['2026-03-07', '2026-03-08', '2026-07-04', '2026-10-31', '2026-11-01', '2026-12-26', '2027-03-13', '2027-03-14', '2027-11-06', '2027-11-07']) {
    sql.prepare("UPDATE trips SET date=? WHERE id='staging-clock-1'").run(day); assert.equal(stands().starts, text(utc(day) - 72 * 3600000), day);
  }
  const day = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10), start = utc(day), first = start - 72 * 3600000, slot = n => new Date(first + n * 900000).toISOString();
  sql.prepare("UPDATE trips SET date=? WHERE id='staging-clock-1'").run(day);
  const add = (n, late = 20) => sql.prepare("INSERT OR REPLACE INTO staging_checks VALUES('staging-clock',?,?)").run(slot(n), new Date(first + n * 900000 + late * 1000 + 5).toISOString());
  for (let n = 1; n < 287; n++) if (n !== 100) add(n);
  // Before the watch, after the start and somebody else's: none of them counts.
  // The timer's claim (K-03's scheduleTripChecks) is shown, and is no check: it stands also when the queue refused.
  sql.prepare("INSERT INTO job_state(key,value,updated_at) VALUES('trip_checks.slot',?,'x')").run(slot(287));
  add(-1); add(288); sql.prepare("INSERT INTO staging_checks VALUES('staging-person-1',?,?)").run(slot(0), slot(0));
  assert.deepEqual(stands(), {over: 288, checked: 285, first_missing: text(first), starts: text(first), last_claimed: slot(287)});
  // Checked a quarter hour late is not checked in time.
  for (const late of [900, 90000, -1]) { add(0, late); assert.equal(stands().checked, 285, String(late)); }
  add(0, 899); assert.deepEqual([stands().checked, stands().first_missing], [286, text(first + 100 * 900000)]);
  add(100); assert.deepEqual([stands().checked, stands().first_missing], [287, text(first + 287 * 900000)], 'the last one is missed too');
  add(287); assert.deepEqual([stands().over, stands().checked, stands().first_missing], [288, 288, null]);
});

test('the seed is made-up people and trips a skipper could save, and running it again only moves the dates', {skip: sqliteUnavailable || false}, () => {
  const seed = readFileSync(new URL('scripts/staging/seed.sql', root), 'utf8'), {sql} = advisorDatabase();
  assert.doesNotMatch(seed, /@|\+?\d{10}|\b\d{3}[-. ]\d{4}\b/, 'no address and no phone number');
  sql.prepare("INSERT INTO trips(id,owner,region,point,species,date,start_hour,end_hour,wind_limit,gust_limit,sea_limit,created_at) VALUES('mine','tester','morro-bay','central','reef','2026-01-01',7,8,1,1,1,'x')").run();
  sql.exec(seed); const first = sql.prepare('SELECT * FROM trips ORDER BY id').all();
  sql.prepare("UPDATE trips SET last_assessment='old',date='2020-01-01' WHERE id='staging-trip-1'").run();
  sql.exec(seed);
  assert.deepEqual(sql.prepare('SELECT * FROM trips ORDER BY id').all(), first);
  assert.equal(first.find(t => t.id === 'mine').date, '2026-01-01', "a tester's own trip is left alone");
  assert.equal(sql.prepare('SELECT count(*) n FROM users').get().n, 4);
  const today = new Date(Date.now() - 8 * 3600000).toISOString().slice(0, 10), region = id => JSON.parse(readFileSync(new URL(`regions/${id}/region.json`, root), 'utf8'));
  for (const trip of first.filter(t => t.id.startsWith('staging-'))) {
    const {forecast_points, species} = region(trip.region);
    assert.ok(forecast_points.some(p => p.id === trip.point) && species.includes(trip.species) && trip.date > today && /^staging-(person-\d|clock)$/.test(trip.owner), trip.id);
  }
  // The clock test keeps its date through later deploys; it is the only trip of its person.
  sql.prepare("UPDATE trips SET date='2020-01-01' WHERE id='staging-clock-1'").run(); sql.exec(seed);
  assert.deepEqual(sql.prepare("SELECT date FROM trips WHERE owner='staging-clock'").all().map(t => t.date), ['2020-01-01']);
});
