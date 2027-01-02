// scripts/staging/erase.mjs, erase_box.py and server/staging-door.ts: the whole proof on the real app by the simulated clock, with our computer's side as a
// real process, what makes it fail, and the clean-up after a run that was cut off.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {clock, TICK} from './helpers/trip-clock.mjs';
import {clear, computer, database, erased, LIST_COPY, made, storage} from '../scripts/staging/erase.mjs';
import {SWITCHES} from '../scripts/staging/plan.mjs';
import {outside} from '../server/staging-outside.ts';
import {LIVE_SITE, stagingWorker, TEST_FEEDS} from '../server/staging.ts';

const {default: production, ...handlers} = await import('../server/index.ts');
const MINUTE = 60_000, HOUR = 60 * MINUTE, COMMIT = 'a'.repeat(40), RUN = '11111111-2222-3333-4444-555555555555', OTHER = RUN.replaceAll('1', '9'), TESTER = RUN.replaceAll('1', '8'), KEY = 'made-up-'.repeat(8), START = Date.parse('2027-01-05T10:07:00-08:00');
const seed = readFileSync(new URL('../scripts/staging/seed.sql', import.meta.url), 'utf8'), read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
/** The fleet's Python needs the `fleet` extra of pyproject.toml, as in the job. */
const PYTHON = process.env.PYTHON ?? 'python3', ready = spawnSync(PYTHON, ['-c', 'import jsonschema, sys; sys.exit(sys.version_info < (3, 11))']).status === 0;
const skip = !ready && !process.env.CI ? `${PYTHON} has no jsonschema: set PYTHON to one that has` : false;

/** An R2 bucket as the Worker sees it, and `rest`: the same one as the job sees it. */
function bucket() {
  const store = new Map(); let n = 0;
  const object = (key, {text, etag}) => { const r = new Response(text); return {key, size: text.length, etag, httpEtag: `"${etag}"`, version: etag, uploaded: new Date(START), writeHttpMetadata() {}, body: r.body, text: () => r.text(), json: () => r.json(), arrayBuffer: () => r.arrayBuffer()}; };
  const holds = (key, onlyIf) => { const has = store.get(key), match = onlyIf?.get('If-Match'), none = onlyIf?.get('If-None-Match'); return !(match && match !== `"${has?.etag}"`) && !(none && has && (none === '*' || none === `"${has.etag}"`)); };
  const own = {async get(key, {onlyIf} = {}) { const has = store.get(key); if (!has) return null; const out = object(key, has); if (!holds(key, onlyIf)) delete out.body; return out; },
    async head(key) { return store.has(key) ? object(key, store.get(key)) : null; },
    async put(key, text, {onlyIf} = {}) { if (!holds(key, onlyIf)) return null; store.set(key, {text: String(text), etag: `e${++n}`}); return {key}; },
    async list({prefix = ''} = {}) { return {objects: [...store.keys()].filter(k => k.startsWith(prefix)).map(key => ({key})), truncated: false}; },
    async delete(keys) { for (const key of [keys].flat()) store.delete(key); }};
  return {store, own, rest: {get: async key => store.get(key)?.text ?? null, put: (key, value) => own.put(key, JSON.stringify(value)), remove: key => own.delete(key), list: async prefix => [...store.keys()].filter(k => k.startsWith(prefix))}};
}

async function staging(t) {
  const s = clock(t, START), feeds = bucket(), kept = bucket(), saved = s.env.FEEDS;
  s.sql.exec(seed);
  const env = {...s.env, ...SWITCHES, FEEDS: feeds.own, ADVISOR_MEDIA: kept.own, IDENTITY_PROVIDER: 'skippercast', STAGING_COMMIT: COMMIT, SESSION_SIGNING_KEY: KEY, LINK_SIGNING_KEY: KEY, PHONE_HASH_KEY: KEY, TEST_CALLER_KEY: KEY};
  t.mock.method(globalThis, 'fetch', outside(() => s.env.DB, globalThis.fetch));
  // The live site's feeds: the clock's own forecast, and 404 for the rest.
  const live = async url => { const object = await saved.get(url.slice(`${LIVE_SITE}/feeds/`.length)); return object ? Response.json(await object.json()) : new Response(null, {status: 404}); };
  const worker = stagingWorker(production, live, handlers), ctx = {waitUntil() {}, passThroughOnException() {}};
  // Only the Python process comes by this address; its requests go to the same Worker.
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const answer = await world.fetcher(world.site + request.url, {method: request.method, headers: request.headers, ...(chunks.length && {body: Buffer.concat(chunks)})});
    response.writeHead(answer.status, {'Content-Type': 'application/json'}).end(await answer.text());
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done)); t.after(() => { server.closeAllConnections(); server.close(); });
  let next = Math.ceil(START / TICK) * TICK;
  const world = {s, env, worker, lines: [], site: 'https://skippercast-staging.made-up-test.workers.dev', commit: COMMIT, run: RUN, key: KEY, now: () => s.now, log: line => world.lines.push(line), objects: {feeds: feeds.store, kept: kept.store},
    feeds: feeds.rest, kept: kept.rest, fetcher: (url, init) => worker.fetch(new Request(url, init), env, ctx),
    sql: async text => { const one = q => { assert.doesNotMatch(q, /\bLIKE\b/, 'D1 refuses a pattern of more than 50 bytes'); assert.ok(q.length < 100_000); return /^(SELECT|PRAGMA)/.test(q) ? s.sql.prepare(q).all().map(r => ({...r})) : (s.sql.exec(q), []); };
      if (!Array.isArray(text)) return one(text);
      s.sql.exec('BEGIN'); try { const out = text.map(one); s.sql.exec('COMMIT'); return out; } catch (error) { s.sql.exec('ROLLBACK'); throw error; } },
    wait: async ms => { const end = s.now + ms; while (next <= end) { s.set(next); await worker.scheduled({scheduledTime: next, cron: '*/15 * * * *'}, env, ctx); next += TICK; } s.set(Math.max(end, s.now)); },
    box: computer(`http://127.0.0.1:${server.address().port}`, KEY, PYTHON),
    /** All that staging holds, without what the timer and the request budget write by themselves. */
    all: () => ({feeds: Object.fromEntries(feeds.store), kept: Object.fromEntries([...kept.store].map(([k, v]) => [k, v.text])), ...Object.fromEntries(s.sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name)
      .filter(name => !['request_limits', 'bar_reports', 'truth_checks'].includes(name)).map(name => [name, s.sql.prepare(`SELECT * FROM ${name}`).all().map(r => JSON.stringify(r)).filter(r => name !== 'job_state' || /boat-note/.test(r)).sort()]))})};
  return world;
}
/** A tester's own boat, erased on staging before: its keys are on both lists. And one that is there, with a photo. */
async function tester({s, objects, kept}) {
  const other = made(TESTER, START), keys = {['c'.repeat(64)]: ['vessel', 'subject-of-a-tester', true]};
  s.sql.exec("INSERT INTO fleet_do_not_collect(key,kind,subject,confirmed) VALUES('" + 'c'.repeat(64) + "','vessel','subject-of-a-tester',1)");
  await kept.put(LIST_COPY, {schema_version: 1, keys});
  for (const [table, row] of [...other.rows.of('staging-person-1'), ...other.rows.b]) s.sql.prepare(`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  await kept.put(Object.keys(other.objects.b)[0], 'his'); assert.ok(objects.kept.size === 2);
}

test('the whole proof: everywhere, erased, gone within the hour, refused, finished, and nothing left', {skip}, async t => {
  const world = await staging(t); await tester(world); const before = world.all();
  await erased(world);
  const said = world.lines.join('\n');
  assert.match(said, /GONE, \d minutes after the erase/); assert.match(said, /read: none says the boat\. Signed/); assert.match(said, /refused now, by the Worker and by the collector\. Only its radio number is back/);
  assert.match(said, /stand in 32 tables/);
  const [, finished] = /FINISHED, says the app, (\d+) minutes/.exec(said); assert.ok(finished >= 60 && finished <= 76, finished);
  assert.ok(!said.includes(world.site) && !said.includes(KEY));
  assert.deepEqual(world.all(), before, 'nothing is left, and a tester\'s boat and list are as they were');
});

/** After the app has erased the boat: `when(world)` runs once, or `change` alters what the proof reads from then on. */
const m = made(RUN, START), gone = w => w.s.sql.prepare('SELECT count(*) AS n FROM fleet_erasures').get().n > 0;
const answers = (path, change) => w => ({fetcher: async (url, init) => { const r = await w.fetcher(url, init); return gone(w) && url.endsWith(path) ? change(r, w) : r; }});
const planting = put => w => ({fetcher: async (url, init) => { const r = await w.fetcher(url, init); if (url.endsWith('/erase') && init?.method === 'POST') await put(w); return r; }});
const boxing = change => w => ({box: async (home, what) => change(what, await w.box(home, what), w)});
/** After our computer has cleared its files, one of them changes. */
const changing = (file, change) => w => ({box: async (home, what) => { const out = await w.box(home, what); if (what === 'clear') { const path = join(home, file), doc = JSON.parse(readFileSync(path, 'utf8')); change(doc); writeFileSync(path, JSON.stringify(doc)); } return out; }});
const contents = {'a name left in a table of somebody else': [/still in the table staging_letters/, planting(w => w.s.sql.prepare('INSERT INTO staging_letters VALUES(?,?,?,?,?)').run('l', 1, 'x@example.com', 's', `Aboard ${m.a.name}`))],
  'its number left in one column': [/still in the table users/, planting(w => w.s.sql.prepare('INSERT INTO users(id,display_name,created_at) VALUES(?,?,?)').run('his', `radio ${m.a.mmsi}`, 'x'))],
  'a row of the boat that says none of its words': [/still in the table fleet_link_clicks/, w => ({sql: async (text, again) => { const out = await w.sql(text, again); if (gone(w) && Array.isArray(text)) text.forEach((q, i) => { if (q.startsWith(`SELECT * FROM fleet_link_clicks WHERE vessel_id='${m.a.id}'`)) out[i] = [{count: 3}]; }); return out; }})],
  'the list for a person, before anybody tried again': [/still in our computer's list for a person/, boxing((what, out, w) => what === 'look' && gone(w) ? {...out, radios: [Number(m.a.mmsi)]} : out)],
  'one file': [/still in the file fleet\/CA\/reports\/late\.md/, boxing((what, out, w) => what === 'look' && gone(w) ? {...out, a: {...out.a, 'fleet/CA/reports/late.md': 1}} : out)],
  'the feed in storage': [/still in the stored feed/, w => ({feeds: {...w.feeds, get: async key => gone(w) && key === m.feed ? JSON.stringify({reports: [m.a, m.b].map(x => ({boat: x.name, id: x.slug}))}) : w.feeds.get(key)}})],
  'the feed that is served': [/still in the feed$/, answers(m.feed, () => Response.json({reports: [m.a, m.b].map(x => ({boat: x.name, id: x.slug}))}))],
  'a photo in the bucket': [/still in the private bucket/, planting(w => w.kept.put(`advisor/derived/media-${m.a.n}/late.webp`, 'x'))],
  'an object that names it': [/still in the private bucket/, planting(w => w.kept.put(`advisor/exports/crew-${m.mark}/x.json`, {boat: m.a.name}))],
  'an object of any name that names it': [/still in the private bucket/, planting(w => w.kept.put('advisor/exports/his.json', {note: `Aboard ${m.a.name}`}))],
  'an object with its id in the name only': [/still in the private bucket/, planting(w => w.kept.put(`advisor/exports/his-${m.a.id}.webp`, 'x'))],
  'its page': [/still in its page/, answers(`/boats/${m.a.slug}`, () => new Response('A page'))],
  'the site map': [/still in the site map/, answers('/sitemap-advisor.xml', async r => new Response((await r.text()).replace('</urlset>', `<loc>https://skippercast.com/boats/${m.a.slug}</loc></urlset>`)))],
};
const broken = {...Object.fromEntries(Object.entries(contents).map(([name, [says, change]]) => [`still there: ${name}`, [says, change]])),
  'gone only after 61 minutes': [/after 60 minutes the erased boat is still in its page/, w => { let since = 0; return answers(`/boats/${m.a.slug}`, r => { since ||= w.s.now; return w.s.now < since + 61 * MINUTE ? new Response('A page') : r; })(w); }],
  'a look that ends after the hour': [/gone only after more than 60 minutes/, w => ({box: async (home, what) => { const out = await w.box(home, what); if (what === 'look' && gone(w) && !w.late) { w.late = true; w.s.set(w.s.now + 61 * MINUTE); } return out; }})],
  'our computer never sends a receipt': [/the receipts of every store but the page cache: not by 11:/, w => ({fetcher: w.fetcher, box: async (home, what) => { const real = w.worker.fetch; if (what === 'clear') w.fetcher = async (url, init) => url.endsWith('/erasures') && init.method === 'POST' ? Response.json({ok: true, done: 0}) : real(new Request(url, init), w.env, {waitUntil() {}}); try { return await w.box(home, what); } finally { w.fetcher = (url, init) => real(new Request(url, init), w.env, {waitUntil() {}}); } }})],
  'our computer could not clear a store': [/could not clear every store/, boxing((what, out) => what === 'clear' ? {...out, stores: {...out.stores, 'box-ais': {removed: 1, remaining: 2, undecided: 0}}} : out)],
  'a file left to a person says the boat': [/still says the boat/, boxing((what, out) => what === 'list' ? out.map((f, i) => i ? f : {...f, says: true}) : out)],
  'the app never calls it finished': [/the app calls the erase finished: not by/, answers('/api/admin/fleet/erasures', async r => { const {erasures} = await r.json(); return Response.json({erasures: erasures.map(e => ({...e, finished_at: null}))}); })],
  'a row of the other boat is gone': [/the other boat isn't as it was: the table fleet_aliases/, planting(w => w.s.sql.prepare('DELETE FROM fleet_aliases WHERE vessel_id=?').run(m.b.id))],
  'a row of the other boat is changed': [/the other boat isn't as it was: the table fleet_vessels/, planting(w => w.s.sql.prepare("UPDATE fleet_vessels SET website=NULL WHERE id=?").run(m.b.id))],
  'a photo of the other boat is gone': [/the other boat isn't as it was: its objects/, planting(w => w.kept.remove(Object.keys(m.objects.b)[0]))],
  'a file of the other boat is changed': [/the other boat isn't as it was: its files/, boxing((what, out, w) => what === 'look' && gone(w) ? {...out, b: {...out.b, 'fleet/CA/ais/watch.json': 0}} : out)],
  // The words for the boat are all still there, as often as before.
  'a row of the other boat in a file says something else': [/the other boat isn't as it was: its files/, changing('fleet/CA/confirmations/worker.json', doc => { doc.entries.find(e => e.vessel_id === m.b.id).method = 'x'; })],
  'an entry of the other boat in a file under its number says something else': [/the other boat isn't as it was: its files/, changing('fleet/CA/grounds/water-distances.json', doc => { doc[`${m.b.slug}-sh`] = 13; })],
  'the other boat says something else in the feed': [/the other boat isn't as it was: its feed/, answers(m.feed, async r => { const doc = await r.json(); doc.reports.find(x => x.boat === m.b.name).count = 9; return Response.json(doc); })],
  'the other boat has no page any more': [/the other boat isn't as it was: its page/, answers(`/boats/${m.b.slug}`, () => new Response('', {status: 404}))],
  'the Worker takes it back': [/the Worker takes the erased boat back/, answers('/staging/jobs/registry', () => Response.json({ok: true, changed: 1}))],
  'the collector takes it back': [/the collector takes the erased boat back/, boxing((what, out, w) => what === 'back' && gone(w) ? {kept: [m.a.id, m.b.id]} : out)],
  'the collector stores its position': [/after an attempt to collect it again the boat is in the file fleet\/CA\/ais\/raw/, w => ({box: async (home, what) => { const out = await w.box(home, what); if (what === 'back' && gone(w)) w.stored = true; return what === 'look' && w.stored ? {...out, a: {...out.a, 'fleet/CA/ais/raw/2026-10-05.sqlite': 1}} : out; }})],
  'another version in between': [/another version is running/, planting(w => { w.env.STAGING_COMMIT = 'b'.repeat(40); })],
  'it was never on a page': [/before the erase the boat isn't in its page, the site map/, w => ({sql: async (text, again) => { const out = await w.sql(text, again); if ([text].flat().some(q => q.startsWith('INSERT INTO fleet_operators'))) w.s.sql.exec(`UPDATE fleet_vessels SET profile_status='hidden' WHERE id='${m.a.id}'`); return out; }})],
  'the door opens without the key': [/opens without staging's key/, w => ({fetcher: (url, init) => url.endsWith('/do-not-collect') && !init.headers.Authorization ? Response.json({}) : w.fetcher(url, init)})],
};
const filled = mkdtempSync(join(tmpdir(), 'staging-erase-test-')); let full = false; test.after(() => rmSync(filled, {recursive: true, force: true}));
for (const [name, [says, change]] of Object.entries(broken)) test(`no proof: ${name}`, {skip}, async t => {
  const world = await staging(t); await tester(world); const before = world.all(), {wait, box} = world;
  world.wait = ms => wait(ms === MINUTE ? 10 * MINUTE : ms);   // it looks every minute; every ten are enough here
  // The files are the same each time, and change only by the other steps.
  let seen = null; world.box = async (home, what) => {
    if (what === 'look') return seen ??= await box(home, what);
    seen = null; if (what !== 'fill') return box(home, what);
    if (full) { cpSync(filled, home, {recursive: true}); return {}; }
    const out = await box(home, what); cpSync(home, filled, {recursive: true}); full = true; return out;
  };
  await assert.rejects(erased({...world, ...change(world)}), says);
  world.s.sql.exec("DELETE FROM staging_letters; DELETE FROM users WHERE id='his'"); for (const name of ['advisor/exports/his.json', `advisor/exports/his-${m.a.id}.webp`]) world.objects.kept.delete(name);   // the test's own
  assert.deepEqual(world.all(), before, 'it tidies up all the same');
});

test('a boat of somebody else with one of its names or numbers: it stops, and touches nothing', async t => {
  const key = createHash('sha256').update(`do-not-collect|vessel|${m.a.id}`).digest('hex');
  for (const [place, plant] of Object.entries({
    'fleet_vessels': w => { for (const [table, row] of [...m.rows.of('staging-person-1'), ...m.rows.a, ...m.rows.b]) w.s.sql.prepare(`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`).run(...Object.values(row)); },
    'fleet_operators': w => { const [[table, row]] = m.rows.of(''); w.s.sql.prepare(`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`).run(...Object.values({...row, name: 'His', slug: 'his'})); },
    'the do-not-collect list': w => w.s.sql.prepare("INSERT INTO fleet_do_not_collect(key,kind,subject,confirmed) VALUES(?,'vessel','his',1)").run(key),
    'the do-not-collect list has': w => w.kept.put(LIST_COPY, {schema_version: 1, keys: {[key]: ['vessel', 'his', true]}}),
  })) await t.test(place, async t => {
    const world = await staging(t); await plant(world); const before = world.all();
    await assert.rejects(erased(world), error => error.message.includes(place) && /has one of the names or numbers of this run already/.test(error.message));
    assert.deepEqual(world.all(), before); await clear(world, RUN); assert.deepEqual(world.all(), before, 'and the last step of the job finds no mark');
  });
});

test('one read that fails is asked again', {skip}, async t => {
  const world = await staging(t); let n = 0;
  await erased({...world, fetcher: async (url, init) => { if (!init.method || init.method === 'GET') { n++; if (n % 9 === 0) throw TypeError('fetch failed'); if (n % 7 === 0) return new Response('', {status: 503}); } return world.fetcher(url, init); }});
  assert.match(world.lines.at(-1), /FINISHED/); assert.ok(n > 60);
});

test('what a cut-off run has left goes by its mark, or three hours later with the next one, and nothing of anybody else', {skip}, async t => {
  const cut = Error('cut off');
  // Cut off after each step that leaves something: neither its own clean-up runs then.
  for (const [when, at] of Object.entries({planted: w => w.objects.kept.size > 6, switched: w => w.objects.feeds.size === 2, erased: gone, refused: w => w.s.sql.prepare("SELECT 1 FROM fleet_runs WHERE id LIKE '%after:registry.0'").get()})) await t.test(when, async t => {
    const world = await staging(t); await tester(world); const before = world.all(), stop = async () => { if (at(world)) throw cut; };
    const run = {...world, fetcher: async (...a) => { await stop(); const r = await world.fetcher(...a); await stop(); return r; }, sql: async (...a) => { await stop(); return world.sql(...a); }};
    await assert.rejects(erased(run), cut);
    const left = world.all(); assert.notDeepEqual(left, before); assert.equal(left.staging_erase.length, 1);
    // Another one doesn't start over it, and clears nothing of it. On another version nothing is touched at all.
    await assert.rejects(erased({...world, run: OTHER}), /another proof is under way/); assert.deepEqual(world.all(), left);
    if (when === 'erased') {
      world.s.set(world.s.now + 4 * HOUR); await assert.rejects(erased({...world, run: OTHER, commit: 'c'.repeat(40)}), /another version/); assert.deepEqual(world.all(), left);
      await feedsOn(world); await assert.rejects(erased({...world, run: OTHER}), /somebody else's made-up feeds/); world.objects.feeds.clear();
    } else { await clear(world, RUN); await clear(world, RUN); }
    assert.deepEqual(world.all(), before); await world.worker.scheduled({scheduledTime: world.s.now, cron: ''}, world.env, {waitUntil() {}}); assert.deepEqual(world.all(), before, 'the timer brings nothing back');
  });
});
async function feedsOn(world) { await world.feeds.remove(TEST_FEEDS); await world.feeds.put(TEST_FEEDS, 'on'); }

test('the clean-up looks again: what the Worker writes meanwhile goes too', {skip}, async t => {
  const world = await staging(t), before = world.all(), cut = Error('cut off'); let waits = 0, copy = null;
  await assert.rejects(erased({...world, box: async (home, what) => { if (what === 'clear') { copy = world.objects.kept.get(LIST_COPY); throw cut; } return world.box(home, what); }, sql: async (...a) => { if (copy) throw cut; return world.sql(...a); }}), cut);
  assert.ok(Object.keys(JSON.parse(copy.text).keys).length > 5);
  // A run of the Worker that had read the list before writes it back after the first round.
  assert.equal(world.all().staging_erase.length, 1); await clear({...world, wait: async ms => { if (!waits++) world.objects.kept.set(LIST_COPY, copy); return world.wait(ms); }}, RUN);
  assert.equal(waits, 2); assert.deepEqual(world.all(), before);
  await world.sql(`INSERT INTO staging_erase VALUES('${RUN}',${START})`);
  await assert.rejects(clear({...world, wait: async () => { await world.kept.put(TEST_FEEDS, 'x'); await world.feeds.put(TEST_FEEDS, {run: RUN}); }}, RUN), /comes back again and again/);
  assert.equal(world.all().staging_erase.length, 1, 'the mark stays, so the next one tries again');
});

test('the door opens for staging\'s key only, for three calls, and the live Worker has none', async t => {
  const world = await staging(t), ask = (path, given, method = 'GET', on = world.worker, env = world.env) => on.fetch(new Request(`${world.site}/staging/jobs/${path}`, {method, ...(given && {headers: {Authorization: given}}), ...(method === 'POST' && {body: '{}'})}), env, {waitUntil() {}, passThroughOnException() {}}).then(r => r.status);
  assert.equal(await ask('do-not-collect', `Bearer ${KEY}`), 200);
  for (const wrong of [undefined, 'Bearer ', `Bearer ${KEY}x`, `Bearer ${KEY.slice(1)}`, KEY, `Basic ${KEY}`]) for (const [path, method] of [['do-not-collect', 'GET'], ['erasures', 'POST'], ['registry', 'POST']]) assert.equal(await ask(path, wrong, method), 404, `${wrong} ${path}`);
  for (const [path, method] of [['do-not-collect', 'POST'], ['erasures', 'GET'], ['snapshot', 'GET'], ['labels', 'POST'], ['', 'GET'], ['../api/fleet/jobs/ping', 'GET']]) assert.equal(await ask(path, `Bearer ${KEY}`, method), 404, path);
  for (const key of ['', undefined]) assert.equal(await ask('do-not-collect', 'Bearer ', 'GET', world.worker, {...world.env, TEST_CALLER_KEY: key}), 404, 'no key is no open door');
  assert.equal(await ask('do-not-collect', `Bearer ${KEY}`, 'GET', stagingWorker(production)), 404, 'without the handlers of the entry');
  // The app's own door stays shut for this key, and the live Worker doesn't know the paths, whatever keys it is given.
  assert.notEqual((await world.fetcher(`${world.site}/api/fleet/jobs/do-not-collect`, {headers: {Authorization: `Bearer ${KEY}`}})).status, 200);
  for (const [path, method] of [['do-not-collect', 'GET'], ['erasures', 'POST'], ['registry', 'POST']]) assert.notEqual(await ask(path, `Bearer ${KEY}`, method, production), 200, path);
  const server = new URL('../server/', import.meta.url), holding = readdirSync(server, {recursive: true}).filter(f => /\.(?:ts|mjs)$/.test(f) && /staging-door|TEST_CALLER_KEY|staging\/jobs/.test(readFileSync(new URL(f, server), 'utf8')));
  assert.deepEqual(holding.sort(), ['env.ts', 'index.ts', 'staging-door.ts', 'staging.ts']); assert.doesNotMatch(read('../server/index.ts'), /import .*staging/);
});

test('it starts in plain Node as in its job, and knows where the app keeps the copy of the list', async () => {
  const start = (what, extra = {}) => { const done = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/staging/erase.mjs', import.meta.url)), 'https://skippercast-staging.made-up-test.workers.dev', what, RUN], {encoding: 'utf8', env: {PATH: process.env.PATH, ...extra}}); return [done.status, done.stderr.split('\n').find(l => l.startsWith('::error::'))]; };
  assert.deepEqual(start(COMMIT), [1, "::error::Staging's erase: BP_TEST_TEST_CALLER_KEY is missing"]);
  for (const what of [COMMIT, 'clear']) assert.deepEqual(start(what, {BP_TEST_TEST_CALLER_KEY: KEY}), [1, '::error::Staging refused: the test account id or its token is missing']);
  assert.deepEqual(start('clear', {CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), CLOUDFLARE_API_TOKEN: 'x'}), [1, "::error::Staging refused: this isn't the approved test account"]);
  assert.equal((await import('../server/fleet/erase.ts')).LIST_COPY, LIST_COPY);
});

test('the calls to Cloudflare: a write is not repeated, a missing object is none, a long list is read to its end', async () => {
  let asked = [], down = true;
  const sql = database(async (what, path, {body}) => { asked.push(body.sql); if (down) throw Error('no answer'); return body.sql.split(';\n').map(q => ({results: [{q}]})); }, 'id', async () => {});
  await assert.rejects(sql("INSERT INTO x VALUES(1)")); assert.equal(asked.length, 1); await assert.rejects(sql(['SELECT 1', 'DELETE FROM x'])); assert.equal(asked.length, 2);
  await assert.rejects(sql('SELECT 1')); assert.equal(asked.length, 5); await assert.rejects(sql('DELETE FROM x', true)); assert.equal(asked.length, 8);
  down = false; assert.deepEqual(await sql('SELECT 1'), [{q: 'SELECT 1'}]); assert.deepEqual(await sql(['SELECT 1', 'SELECT 2']), [[{q: 'SELECT 1'}], [{q: 'SELECT 2'}]]);
  asked = [];
  const kept = storage('acc', 'tok', 'b', async (url, {method = 'GET', body, headers}) => { asked.push([method, url.slice(url.indexOf('/objects')), body]); assert.equal(headers.Authorization, ['Bearer', 'tok'].join(' ')); const q = new URL(url).searchParams;
    return url.includes('/none') ? new Response('', {status: 404}) : url.includes('/down') ? new Response('', {status: 500}) : url.includes('?') ? Response.json({success: true, result: [{key: q.get('cursor') ? 'k2' : 'k1'}], result_info: q.get('cursor') ? {} : {is_truncated: true, cursor: 'c'}}) : new Response('text'); });
  assert.deepEqual([await kept.get('none'), await kept.get('a/b'), await kept.list('p')], [null, 'text', ['k1', 'k2']]); await kept.put('a', {x: 1}); await kept.remove('none');
  assert.deepEqual(asked.at(-2), ['PUT', '/objects/a', '{"x":1}']); for (const go of [() => kept.get('down'), () => kept.put('none', 1), () => kept.list('down')].slice(0, 2)) await assert.rejects(go(), /storage answered/);
});
