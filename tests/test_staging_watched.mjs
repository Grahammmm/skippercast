// scripts/staging/watched.mjs and server/staging-outside.ts: the whole proof on the real app by the simulated clock, what makes it fail, and that nothing but reads leave.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {clock, TICK} from './helpers/trip-clock.mjs';
import {SWITCHES} from '../scripts/staging/plan.mjs';
import {ACCOUNT_TABLES, calm, clear, tidy, watched} from '../scripts/staging/watched.mjs';
import {TEST_FEEDS, stagingFeeds, testFeeds} from '../server/staging.ts';
import {MAIL_SETTINGS, outside} from '../server/staging-outside.ts';

const LIVE = 'https://skippercast.com', SITE = 'https://skippercast-staging.made-up-test.workers.dev', MINUTE = 60_000, COMMIT = 'a'.repeat(40), RUN = '11111111-2222-3333-4444-555555555555';
const seed = readFileSync(new URL('../scripts/staging/seed.sql', import.meta.url), 'utf8');

async function staging(t, start = '2027-01-05T10:07:00-08:00') {
  const at = Date.parse(start), {app} = await import('../server/app.ts'), {useBucket} = await import('../server/feeds.ts'), s = clock(t, at), out = [];
  s.sql.exec(seed);
  Object.assign(s.env, SWITCHES, MAIL_SETTINGS, {IDENTITY_PROVIDER: 'skippercast', EXTRA_ORIGINS: SITE, SESSION_SIGNING_KEY: 'made-up-'.repeat(8), LINK_SIGNING_KEY: 'made-up-'.repeat(8), PHONE_HASH_KEY: 'made-up-'.repeat(8)});
  for (const name of ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY']) delete s.env[name];
  // The real wrapper: staging's own bucket, and the live site's feeds behind it. The live sea is rough.
  s.sea = () => 14;
  const files = new Map(), live = s.env.FEEDS, object = (key, body) => { const md5 = createHash('md5').update(body).digest('hex'); return {key, version: 'v', size: body.length, etag: md5, httpEtag: `"${md5}"`, uploaded: new Date(s.now), httpMetadata: {}, customMetadata: {}, checksums: {}, storageClass: 'Standard', writeHttpMetadata() {}}; };
  const own = {head: async key => files.has(key) ? object(key, files.get(key)) : null, get: async key => files.has(key) ? {...object(key, files.get(key)), ...Object.fromEntries(['arrayBuffer', 'text', 'json', 'blob'].map(name => [name, () => new Response(files.get(key))[name]()])), body: new Response(files.get(key)).body, bodyUsed: false} : null};
  const feed = async url => { const found = await live.get(url.slice((LIVE + '/feeds/').length)); return found ? Response.json(await found.json(), {headers: {ETag: '"live"'}}) : new Response('', {status: 404}); };
  s.env.FEEDS = stagingFeeds(own, feed); useBucket(s.env);
  const real = globalThis.fetch, wrapped = outside(() => s.env.DB, async (input, init) => { out.push([init?.method ?? 'GET', String(input.url ?? input)]); return real(input, init); });
  t.mock.method(globalThis, 'fetch', wrapped);
  let next = Math.ceil(at / TICK) * TICK;
  const world = {s, out, lines: [], site: SITE, commit: COMMIT, version: COMMIT, run: RUN, now: () => s.now, log: line => world.lines.push(line),
    files, puts: 0, slow: 0, bucket: {read: async key => files.get(key)?.toString() ?? null, put: async (key, file) => { if (world.slow) { await world.wait(world.slow); if (world.puts % 50 === 40) { world.puts++; throw Error('no answer'); } } world.puts++; files.set(key, readFileSync(file)); }, drop: async keys => { for (const key of keys) files.delete(key); }},
    fetcher: async (url, init) => url === SITE + '/deploy.json' ? Response.json({commit: world.version, test_feeds: await testFeeds(own) !== null}) : url.startsWith(LIVE + '/feeds/') ? feed(url) : app.fetch(new Request(url, init), s.env, {waitUntil() {}, passThroughOnException() {}}),
    sql: async text => assert.doesNotMatch(text, /\bLIKE\b/, 'D1 refuses a pattern of more than 50 bytes') ?? /^SELECT/.test(text) ? s.sql.prepare(text).all().map(r => ({...r})) : (s.sql.exec(text), []),
    wait: async ms => { const end = s.now + ms; while (next <= end) { await s.tick(next); next += TICK; } s.set(Math.max(end, s.now)); },
    count: from => s.sql.prepare('SELECT COUNT(*) AS n FROM ' + from).get().n,
    /** Rows of everything that a proof touches. */
    all: () => ['staging_letters', 'staging_deaf', 'staging_outside', 'staging_proof', 'users', 'trips', 'account_email', 'sessions', 'passkeys', 'alert_events', 'trip_message', 'free_trip', 'safety_stop', `safety_check WHERE trip_id NOT LIKE 'staging-%'`, 'safety_test', `bar_reports WHERE report LIKE '%MADE%' OR restriction IS NOT NULL`].map(table => [table, world.count(table)])};
  return world;
}
/** Somebody else on staging, with a trip at sea. */
function tester({s}, id = 'tester') { s.sql.prepare('INSERT INTO users(id,display_name,created_at) VALUES(?,?,?)').run(id, 'Staging launch of mine', '2027-01-05T00:00:00Z'); s.trip(id, '2027-01-05', 6, 9); return 'trip-' + id; }
const stop = ({s}, trip, id = 'stop-x') => s.sql.prepare("INSERT INTO safety_stop(id,kind,open,at,seen,trip_id) VALUES(?,'stopped','stopped',?,'Something else',?)").run(id, s.now - MINUTE, trip);

for (const start of ['2027-01-05T10:07:00-08:00', '2027-01-05T20:40:00-08:00']) test(`both failures, by the timer, from ${start.slice(11, 16)}`, async t => {
  const world = await staging(t, start), before = world.all();
  world.fallbacks = []; const {tick} = world.s; world.s.tick = async (...a) => { const from = world.s.logs.length; await tick(...a); if (world.files.has(TEST_FEEDS)) world.fallbacks.push(...world.s.logs.slice(from).filter(l => l.includes('trip_feed_fallback') && l.includes('intelligence'))); };
  // Files go up slowly, over timer runs too, and now and then one fails in the middle of a set.
  world.slow = 20_000;
  await watched(world);
  const said = world.lines.join('\n'); assert.match(said, /STOP, launch, \d+ minutes/); assert.match(said, /STOP, restriction, \d+ minutes/); assert.match(said, /opened signed out/); assert.equal(said.match(/With them it started again/g).length, 2);
  assert.ok(world.out.every(([method, url]) => method === 'GET' && !url.includes('postmark')), 'only reads leave');
  assert.deepEqual(world.all(), before, 'nothing is left'); assert.equal(world.files.size, 0);
  // The calm sea was renewed, and no check had to parse the whole forecast: the free plan has no time for that.
  assert.ok(world.puts > 60, `${world.puts} files put`); assert.deepEqual(world.fallbacks, []);
});

const broken = {
  'a page that keeps its call': [/still shows a call/, w => ({fetcher: async (url, init) => { const r = await w.fetcher(url, init); return url.includes('/t/') && !init?.method ? new Response((await r.text()).replace(/(Any earlier call on this trip is withdrawn)/, 'CLOSE to your limits from 9am. $1'), r) : r; }})],
  'a page that doesn\'t say it is withdrawn': [/doesn't say that it is withdrawn/, w => ({fetcher: async (url, init) => { const r = await w.fetcher(url, init); return url.includes('/t/') && !init?.method ? new Response((await r.text()).replace(/Any earlier call on this trip is withdrawn/g, ''), r) : r; }})],
  'a letter that never takes the call back': [/the letter that takes the call back: not by Tue 12:00/, w => ({sql: async text => (await w.sql(text)).filter(r => !/withdrawn/i.test(r.body ?? ''))})],
  'another version in between': [/another version is running/, w => ({wait: async ms => { await w.wait(ms); w.version = 'b'.repeat(40); }})],
  'a stop for somebody else\'s trip': [/not for this run's launch failure alone: Something else/, w => ({wait: async ms => { await w.wait(ms); if (!w.done && w.count('staging_deaf')) { w.done = true; stop(w, tester(w)); } }})],
  'a failure of somebody else under the same stop': [/not for this run's launch failure alone/, w => ({wait: async ms => { await w.wait(ms); w.s.sql.exec("INSERT INTO safety_check(id,trip_id,which,state,first_at,at,seen,stop_id) SELECT 'other','trip-other','launch','failed',at,at,'x',id FROM safety_stop WHERE open IS NOT NULL ON CONFLICT DO NOTHING"); }})],
  'a failure of somebody else, seen before the tests and written ten minutes later': [/so it stays/, w => { let seen = 0; return {
    fetcher: async (url, init) => { const r = await w.fetcher(url, init); if (url.endsWith('/safety/restart')) seen = w.s.now; return r; },
    wait: async ms => { if (!seen || ms < 15 * MINUTE) return w.wait(ms); await w.wait(10 * MINUTE); w.s.sql.prepare("INSERT INTO safety_check(id,trip_id,which,state,first_at,at,seen,stop_id) SELECT 'his','trip-other','launch','failed',?1,?1,'x',id FROM safety_stop WHERE open IS NOT NULL").run(seen); await w.wait(ms - 10 * MINUTE); }}; }],
  'a failure of somebody else just after the tests': [/no restart \(409/, w => ({fetcher: async (url, init) => { const r = await w.fetcher(url, init); if (url.endsWith('/safety/tests')) w.s.sql.prepare("INSERT INTO safety_check(id,trip_id,which,state,first_at,at,seen,stop_id) SELECT 'his','trip-other','launch','failed',?1,?1,'x',id FROM safety_stop WHERE open IS NOT NULL").run(w.s.now); return r; }})],
  'a second failure after the first look': [/something else failed while the stop stood/, w => ({fetcher: async (url, init) => { const r = await w.fetcher(url, init); if (url.endsWith('/safety/tests')) w.s.sql.exec("INSERT INTO safety_check(id,trip_id,which,state,first_at,at,seen,stop_id) SELECT 'late','trip-other','launch','failed',at,at,'x',id FROM safety_stop WHERE open IS NOT NULL"); return r; }})],
  'a letter with a call after the first look': [/a letter with a call went out while the stop stood/, w => ({fetcher: async (url, init) => { const r = await w.fetcher(url, init); if (url.endsWith('/safety/tests')) w.s.sql.prepare('INSERT INTO staging_letters VALUES(?,?,?,?,?)').run('late', w.s.now, `harbor-${RUN}@example.com`, 's', 'CLOSE to your limits from 9am'); return r; }})],
  'a stop that never comes': [/the stop after the launch failure: not by Tue 12:00/, w => ({sql: async text => /FROM safety_stop s/.test(text) ? [] : w.sql(text)})],
  'a stop after more than an hour': [/the stop after the launch failure: not by Tue 12:00/, w => ({sql: async text => /FROM safety_stop s/.test(text) && w.now() < Date.parse('2027-01-05T12:10:00-08:00') ? [] : w.sql(text)})],
};
for (const [name, [says, change]] of Object.entries(broken)) test(`no proof: ${name}`, async t => {
  const world = await staging(t), people = world.count('users');
  await assert.rejects(watched({...world, ...change(world)}), says);
  assert.deepEqual([world.count('staging_proof'), world.count('staging_outside'), world.count("users WHERE display_name LIKE 'Staging % %-%-%'")], [0, 0, 0], 'it tidies up all the same');
  // Somebody else's stop, or one that holds his failure too, is not this proof's to end.
  assert.equal(world.count('safety_stop WHERE open IS NOT NULL'), /somebody else/.test(name) ? 1 : 0);
  assert.equal(world.count('users'), people + (world.done ? 1 : 0));
});

test('what a cut-off run has left goes by its mark, or six hours later with the next one, and nothing of anybody else', async t => {
  const world = await staging(t), {sql} = world.s, trip = tester(world), cut = Error('cut off'), mine = clear(`run='${RUN}'`);
  sql.prepare('INSERT INTO staging_letters VALUES(?,?,?,?,?)').run('l', 1, 'launch-1@example.com', 's', 'b'); sql.prepare('INSERT INTO staging_deaf VALUES(?)').run('launch-1@example.com');
  const before = world.all();
  // Cut off under the second stop: its own clean-up doesn't run either.
  const cutOff = () => watched({...world, sql: async text => { if (text === mine) throw cut; return world.sql(text); }, bucket: {...world.bucket, drop: async () => { throw cut; }}, fetcher: async (url, init) => { if (world.count("safety_stop WHERE open IS NOT NULL AND seen LIKE 'The Coast Guard%'") && url.includes('/t/')) throw cut; return world.fetcher(url, init); }});
  await assert.rejects(cutOff(), cut);
  assert.deepEqual(['staging_proof', 'safety_stop', 'safety_test', "users WHERE role='admin'", 'bar_reports WHERE restriction IS NOT NULL'].map(world.count), [1, 2, 1, 1, 1]);
  // Another one doesn't start over it, and clears nothing of it.
  const left = world.all(), other = {...world, run: RUN.replaceAll('1', '9')};
  await assert.rejects(watched(other), /another proof is under way/); assert.deepEqual(world.all(), left);
  await assert.rejects(watched({...other, commit: 'c'.repeat(40)}), /another version/); assert.deepEqual(world.all(), left);
  assert.ok(world.files.has(TEST_FEEDS));
  // A clean-up that is cut short has taken the rows away already, and can be done again.
  await assert.rejects(tidy({...world, wait: async () => { throw cut; }}, `run='${RUN}'`), cut); assert.equal(world.files.has(TEST_FEEDS), false); assert.deepEqual(world.all().filter(([table, n], i) => n !== before[i][1]), [['staging_proof', 1]]);
  for (let twice = 0; twice < 2; twice++) await tidy(world, `run='${RUN}'`);
  assert.deepEqual(world.all(), before); assert.equal(world.files.size, 0);
  assert.equal(world.count(`trips WHERE id='${trip}'`), 1);
  // The same without the job's last step: the next proof takes it away after six hours.
  await world.wait(TICK); await assert.rejects(cutOff(), cut); world.s.set(world.s.now + 6 * 60 * MINUTE);
  sql.prepare('INSERT INTO staging_outside VALUES(?,?,?,?,?)').run('https://api.weather.gov/x', 'x', 'his', world.s.now + 5 * MINUTE, 'his');
  await assert.rejects(watched(other), /somebody else's made-up warning stands/); assert.equal(world.count('staging_proof'), 0); assert.equal(world.count('staging_outside'), 1);
  sql.exec("DELETE FROM staging_outside WHERE run='his'");
  await assert.rejects(cutOff(), cut); world.s.set(world.s.now + 6 * 60 * MINUTE);
  // The abandoned files go, but not what a tester put there and switched on since then.
  const his = [[TEST_FEEDS, 'his'], ['conditions/regions/morro-bay/intelligence.json', 'his too']]; for (const [key, text] of his) world.files.set(key, Buffer.from(text));
  await assert.rejects(watched(other), /somebody else's made-up feeds are switched on/); assert.deepEqual([...world.files].map(([key, text]) => [key, text.toString()]), his); world.files.clear();
  stop(world, trip);
  await assert.rejects(watched(other), /a stop stands already/); assert.equal(world.count('safety_stop WHERE open IS NOT NULL'), 1);
});

test('somebody else\'s made-up feeds end a proof, before it or in the middle, and stay', async t => {
  const world = await staging(t), his = () => world.files.set(TEST_FEEDS, Buffer.from('his')), left = () => { assert.deepEqual([...world.files.keys()], [TEST_FEEDS]); assert.equal(world.count('staging_proof'), 0); };
  his(); await assert.rejects(watched(world), /somebody else's made-up feeds are switched on/); left();
  world.files.clear(); const from = world.s.now;
  await assert.rejects(watched({...world, wait: async ms => { await world.wait(ms); if (world.s.now > from + 20 * MINUTE) his(); }}), /somebody else's made-up feeds are switched on/); left();
});

test('the calm sea changes winds and wave heights and nothing else', () => {
  const hourly = {time: [1], wind_speed_10m: [30, null], wind_gusts_10m: [40], wind_direction_10m: [300], wave_height: [14.1], wind_wave_height: [13.5], swell_wave_height: [9], wave_period: [17], visibility: [20000]};
  const made = calm({completed_at: 'x', forecast: {models: {a: {meta: {last_run_initialisation_time: 5}, data: [{hourly}]}, b: {status: 'failed'}}}});
  assert.deepEqual(made, {completed_at: 'x', forecast: {models: {a: {meta: {last_run_initialisation_time: 5}, data: [{hourly: {time: [1], wind_speed_10m: [6, null], wind_gusts_10m: [8], wind_direction_10m: [300], wave_height: [2.82], wind_wave_height: [2.7], swell_wave_height: [1.8], wave_period: [17], visibility: [20000]}}]}, b: {status: 'failed'}}}});
});

test('it starts in plain Node as in its job, and knows every table that goes with an account', async () => {
  const start = (...args) => { const env = {...process.env}; delete env.WRANGLER; const done = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/staging/watched.mjs', import.meta.url)), ...args], {encoding: 'utf8', env}); return [done.status, done.stderr.split('\n').find(l => l.startsWith('::error::'))]; };
  for (const what of [COMMIT, 'clear']) assert.deepEqual(start(SITE, what, RUN), [1, "::error::Staging's watched trips: WRANGLER is missing"]);
  const {GOES_WITH_ACCOUNT} = await import('../server/records.ts');
  assert.deepEqual(Object.entries(ACCOUNT_TABLES), Object.entries(GOES_WITH_ACCOUNT));
});

test('nothing but a read leaves staging, and a letter goes to example.com only', async t => {
  const world = await staging(t), left = [], send = outside(() => world.s.env.DB, async (...a) => { left.push(a); return new Response('real'); });
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'post']) await assert.rejects(send('https://fcm.googleapis.com/x', {method}), /sends nothing out/);
  await assert.rejects(send(new Request('https://api.twilio.com/x', {method: 'POST', body: 'x'})), /sends nothing out/);
  const letter = To => send('https://api.postmarkapp.com/email', {method: 'POST', body: JSON.stringify({To, Subject: 's', TextBody: 'b'})}).then(r => r.status);
  assert.deepEqual([await letter('a@example.com'), await letter('a@gmail.com'), await letter('a@notexample.com'), await letter('a@example.com, b@gmail.com'), await letter('b@gmail.com, a@example.com')], [200, 422, 422, 422, 422]);
  assert.equal(left.length, 0); assert.equal(world.count('staging_letters'), 1);
  world.s.sql.prepare('INSERT INTO staging_outside VALUES(?,?,?,?,?)').run('https://', 'text/plain', 'made up', world.s.now + MINUTE, 'x');
  assert.equal(await (await send('https://skippercast.com/feeds/x')).text(), 'real', 'a row answers for warnings and the bar report only');
  assert.equal(await (await send('https://api.weather.gov/alerts/active?zone=PZZ645')).text(), 'made up');
  world.s.set(world.s.now + 2 * MINUTE); assert.equal(await (await send('https://api.weather.gov/alerts/active?zone=PZZ645')).text(), 'real', 'its time is over');
  await assert.rejects(outside(() => null, async () => new Response('real'))('https://api.postmarkapp.com/email', {method: 'POST', body: '{}'}), /no database yet/);
});
