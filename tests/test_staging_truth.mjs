// scripts/staging/truth.mjs: the forced red morning on the real app by the simulated clock, what makes it fail, and the clean-up after a run that was cut off.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {clock, HOUR, MINUTE, TICK} from './helpers/trip-clock.mjs';
import {clear, forced, RULES, SPECIES} from '../scripts/staging/truth.mjs';
import {SWITCHES} from '../scripts/staging/plan.mjs';
import {outside} from '../server/staging-outside.ts';
import {LIVE_SITE, stagingWorker, TEST_FEEDS} from '../server/staging.ts';

const {default: production, ...handlers} = await import('../server/index.ts');
const {salesFrom} = await import('../server/truth-check.ts');
const SAVED = JSON.parse(readFileSync(new URL('./fixtures/truth-check/feed.json', import.meta.url))), DAY = '2026-12-23', RUN = '11111111-2222-3333-4444-555555555555', OTHER = RUN.replaceAll('1', '9'), KEY = 'made-up-'.repeat(8);
const at = time => Date.parse(`${DAY}T${time}:00-08:00`);

/** Staging on the morning of the saved feed, from `start`, with the clock's own timer. */
function staging(t, start = '05:03') {
  const s = clock(t, at('04:50')), {intelligence, daily} = structuredClone(SAVED), store = new Map(), saved = s.env.FEEDS; let n = 0;
  s.sql.exec(readFileSync(new URL('../scripts/staging/seed.sql', import.meta.url), 'utf8'));
  for (const {meta} of Object.values(intelligence.forecast.models)) meta.last_run_initialisation_time += 12 * HOUR / 1000;
  Object.assign(s, {saved: intelligence, daily});
  const object = key => { const {text, etag} = store.get(key), r = new Response(text); return {key, size: text.length, etag, httpEtag: `"${etag}"`, version: etag, uploaded: new Date(s.now), writeHttpMetadata() {}, body: r.body, text: () => r.text(), json: () => r.json(), arrayBuffer: () => r.arrayBuffer()}; };
  const own = {get: async key => store.has(key) ? object(key) : null, head: async key => store.has(key) ? object(key) : null};
  const env = {...s.env, ...SWITCHES, FEEDS: own, IDENTITY_PROVIDER: 'skippercast', STAGING_COMMIT: 'a'.repeat(40), SESSION_SIGNING_KEY: KEY, LINK_SIGNING_KEY: KEY, PHONE_HASH_KEY: KEY};
  t.mock.method(globalThis, 'fetch', outside(() => s.env.DB, globalThis.fetch));
  const live = async url => { const found = await saved.get(url.slice(`${LIVE_SITE}/feeds/`.length)); return found ? Response.json(await found.json()) : new Response(null, {status: 404}); };
  const worker = stagingWorker(production, live, handlers), ctx = {waitUntil() {}, passThroughOnException() {}}; let next = at('05:00');
  const world = {s, store, env, worker, ctx, lines: [], site: 'https://skippercast-staging.made-up-test.workers.dev', run: RUN, salesFrom, now: () => s.now, log: line => world.lines.push(line),
    fetcher: (url, init) => worker.fetch(new Request(url, init), env, ctx),
    sql: async q => /^SELECT/.test(q) ? s.sql.prepare(q).all().map(r => ({...r})) : (s.sql.exec(q), []),
    feeds: {get: async key => store.get(key)?.text ?? null, put: async (key, value) => { store.set(key, {text: JSON.stringify(value), etag: `e${++n}`}); }, remove: async key => { store.delete(key); }},
    wait: async ms => { const end = s.now + ms; while (next <= end) { s.set(next); await worker.scheduled({scheduledTime: next, cron: '*/15 * * * *'}, env, ctx); next += TICK; } s.set(Math.max(end, s.now)); },
    whole: () => s.sql.prepare('SELECT * FROM truth_checks').all().map(r => ({...r})),
    rows: () => s.sql.prepare('SELECT day,green,answered,total FROM truth_checks').all().map(r => ({...r}))};
  return world.wait(at(start) - s.now).then(() => world);
}
const GREEN = [{day: DAY, green: 1, answered: 140, total: 140}];

test('the whole proof: green, forced red by the timer, not selling, green again, nothing left', async t => {
  const world = await staging(t);
  world.s.sql.exec("UPDATE truth_checks SET opened_at='2026-12-23T13:01:00.000Z',opened_by='a tester''s tap'"); const before = world.whole();
  await forced(world);
  const lines = world.lines.join('\n');
  assert.match(lines, /^05:03 {2}Today's own check, commit a{40}: green, 140 of 140 answered, finished 05:00\./);
  assert.match(lines, /FORCED RED by staging's timer: red, 112 of 140 answered, finished 05:15\. Not selling, and a tap can't start it: On 2026-12-23 80% /);
  assert.match(lines, /No answer at all: Halibut\./);
  assert.match(world.lines.at(-2), /GREEN AGAIN with the live rules: green, 140 of 140 answered, finished 05:30/); assert.match(world.lines.at(-1), /Nothing of this run is left/);
  assert.deepEqual([world.whole(), world.store.size], [before, 0], 'the tap too');
});

test('the command loads all it needs outside the build, before it asks anybody', () => {
  const {status, stderr} = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/staging/truth.mjs', import.meta.url)), 'https://skippercast-staging.made-up-test.workers.dev', 'run', RUN], {env: {PATH: process.env.PATH}, encoding: 'utf8'});
  assert.equal(status, 1); assert.match(stderr, /::error::Staging refused: the test account id or its token is missing/);
});

test('it can end after 5:30, and starts not before 5 am or late at night', async t => {
  const world = await staging(t, '05:17'); await forced(world); assert.match(world.lines.at(-2), /GREEN AGAIN.*finished 05:45/);
  world.s.set(at('22:01')); await assert.rejects(forced(world), /from 5 am/);
  world.s.set(at('04:59')); await assert.rejects(forced(world), /from 5 am/);
});

test('what is no proof, and what is somebody else\'s stays', async t => {
  await t.test('a morning that is red by itself', async t => {
    const world = await staging(t, '04:59'); delete world.s.daily.regulations.species[SPECIES]; await world.wait(4 * MINUTE);
    const before = world.rows(); assert.equal(before[0].green, 0);
    await assert.rejects(forced(world), /own result is red/); assert.deepEqual([world.rows(), world.store.size], [before, 0]);
  });
  await t.test('made-up feeds of somebody else', async t => {
    const world = await staging(t); await world.feeds.put(TEST_FEEDS, {run: OTHER});
    await assert.rejects(forced(world), /somebody else/); await clear(world, RUN); assert.equal(world.store.size, 1); assert.deepEqual(world.rows(), GREEN);
  });
  await t.test('a timer that never comes', async t => {
    const world = await staging(t), wait = async ms => world.s.set(world.s.now + ms);
    await assert.rejects(forced({...world, wait}), /a new result: not within 35 minutes/); assert.deepEqual([world.rows(), world.store.size], [GREEN, 0]);
  });
  await t.test('another species is without an answer too: no proof, and nothing of it stays', async t => {
    const world = await staging(t), before = world.whole(), fetcher = async (url, init) => { const r = await world.fetcher(url, init); if (!url.endsWith(RULES)) return r; const rules = await r.json(); delete rules.regulations.species.albacore; return Response.json(rules); };
    await assert.rejects(forced({...world, fetcher}), /doesn't name the species or the stop/); assert.deepEqual([world.whole(), world.store.size], [before, 0]);
  });
  await t.test('a timer run that ends only after the clean-up changes nothing', async t => {
    const world = await staging(t), before = world.whole(), env = world.env; let held, late;
    // Its result is written when the run is over: the write waits, everything before it is done with the made-up rules.
    const slow = {...env, DB: {...env.DB, prepare: q => { const s = env.DB.prepare(q); return q.startsWith('INSERT INTO truth_checks(day,finished_at') ? {bind: (...a) => { const one = s.bind(...a); return {run: async () => { await held; return one.run(); }}; }} : s; }}};
    const wait = async ms => { if (world.store.size === 2 && !world.rows().length && !late) { let go; held = new Promise(done => { go = done; }); late = {go, run: world.worker.scheduled({scheduledTime: world.s.now, cron: ''}, slow, world.ctx)}; throw Error('cut off'); } await world.wait(ms); };
    await assert.rejects(forced({...world, wait}), /cut off/); assert.deepEqual(world.whole(), before);
    late.go(); await late.run; assert.deepEqual([world.whole(), world.store.size], [before, 0]);
  });
  await t.test('a check that doesn\'t mind the missing species', async t => {
    const world = await staging(t), feeds = {...world.feeds, put: async (key, value) => { if (key === RULES) world.served = value; else await world.feeds.put(key, value); }};
    const fetcher = async (url, init) => url.endsWith(RULES) && world.served ? Response.json(world.served) : world.fetcher(url, init);
    await assert.rejects(forced({...world, feeds, fetcher}), /the check says green, 140 of 140/); assert.deepEqual([world.rows(), world.store.size], [GREEN, 0]);
  });
});

test('what a cut-off run has left goes by its mark, and the day\'s own result is back', async t => {
  const cut = Error('cut off');
  for (const [when, there] of Object.entries({switched: w => w.store.size === 1, 'rules in place': w => w.store.size === 2, 'result gone': w => w.store.size === 2 && !w.rows().length, red: w => w.rows()[0]?.green === 0})) await t.test(when, async t => {
    const world = await staging(t), before = world.whole(), stop = () => { if (there(world)) throw cut; }, guarded = f => async (...a) => { stop(); const out = await f(...a); stop(); return out; };
    await assert.rejects(forced({...world, sql: guarded(world.sql), fetcher: guarded(world.fetcher), wait: guarded(world.wait), feeds: Object.fromEntries(Object.entries(world.feeds).map(([k, f]) => [k, guarded(f)]))}), cut);
    assert.ok(world.store.size); await clear(world, OTHER); assert.ok(world.store.size, 'not by another mark');
    // A bucket that can't be read isn't an empty one.
    const left = [world.whole(), world.store.size], deaf = {...world.feeds, get: async () => { throw Error('storage answered 500'); }};
    await assert.rejects(clear({...world, feeds: deaf}, RUN), /answered 500/); await assert.rejects(forced({...world, feeds: deaf, run: OTHER}), /answered 500/); assert.deepEqual([world.whole(), world.store.size], left);
    // Nobody cleaned up: the next one does it before it begins. Or by its mark, and twice is no harm.
    if (when === 'red') { await forced({...world, run: OTHER}); assert.match(world.lines.join(' '), /was cut off\. What it had left is taken away/); }
    else { assert.equal(await clear(world, RUN), true); assert.equal(await clear(world, RUN), false); }
    assert.deepEqual([world.whole(), world.store.size], [before, 0]); await world.wait(TICK); assert.deepEqual(world.whole(), before);
  });
});
