// scripts/staging/watched.mjs and server/staging-outside.ts: the whole proof on the real app by the simulated clock, and that nothing leaves.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {clock, TICK} from './helpers/trip-clock.mjs';
import {SWITCHES} from '../scripts/staging/plan.mjs';
import {watched} from '../scripts/staging/watched.mjs';
import {MAIL_SETTINGS, outside} from '../server/staging-outside.ts';

const SITE = 'https://skippercast-staging.made-up-test.workers.dev', MINUTE = 60_000;
const seed = readFileSync(new URL('../scripts/staging/seed.sql', import.meta.url), 'utf8');

async function staging(t, start) {
  const {app} = await import('../server/app.ts'), {useBucket} = await import('../server/feeds.ts'), s = clock(t, start), out = [];
  s.sql.exec(seed);
  Object.assign(s.env, SWITCHES, MAIL_SETTINGS, {IDENTITY_PROVIDER: 'skippercast', EXTRA_ORIGINS: SITE, SESSION_SIGNING_KEY: 'made-up-'.repeat(8), LINK_SIGNING_KEY: 'made-up-'.repeat(8), PHONE_HASH_KEY: 'made-up-'.repeat(8)});
  for (const name of ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY']) delete s.env[name];
  useBucket(s.env);
  const real = globalThis.fetch, wrapped = outside(() => s.env.DB, async (input, init) => { out.push([init?.method ?? 'GET', String(input.url ?? input)]); return real(input, init); });
  t.mock.method(globalThis, 'fetch', wrapped);
  let next = Math.ceil(start / TICK) * TICK;
  return {s, out, lines: [], site: SITE, now: () => s.now, run: 'test',
    fetcher: (url, init) => app.fetch(new Request(url, init), s.env, {waitUntil() {}, passThroughOnException() {}}),
    sql: async text => /^SELECT/.test(text) ? s.sql.prepare(text).all().map(r => ({...r})) : (s.sql.exec(text), []),
    wait: async ms => { const end = s.now + ms; while (next <= end) { await s.tick(next); next += TICK; } s.set(Math.max(end, s.now)); s.sql.exec('DELETE FROM request_limits'); }};
}

for (const start of ['2027-01-05T10:07:00-08:00', '2027-01-05T20:40:00-08:00']) test(`both failures, by the timer, from ${start.slice(11, 16)}`, async t => {
  const world = await staging(t, Date.parse(start));
  await watched({...world, log: line => world.lines.push(line)});
  const said = world.lines.join('\n'); assert.match(said, /STOP, launch:/); assert.match(said, /STOP, restriction:/); assert.match(said, /opened signed out/); assert.equal(said.match(/With them it started again/g).length, 2);
  assert.ok(world.out.every(([method, url]) => method === 'GET' && !url.includes('postmark')), 'only reads leave');
  const count = from => world.s.sql.prepare('SELECT COUNT(*) AS n FROM ' + from).get().n;
  assert.deepEqual(['staging_letters', 'staging_deaf', 'staging_outside', "users WHERE display_name LIKE 'Staging %'", 'safety_stop WHERE open IS NOT NULL'].map(count), [0, 0, 0, 0, 0]);
});

test('a failure that is not seen, or a page that keeps its call, is no proof, and it tidies up all the same', async t => {
  const world = await staging(t, Date.parse('2027-01-05T10:07:00-08:00')), {fetcher} = world;
  await assert.rejects(watched({...world, log() {}, fetcher: async (url, init) => { const r = await fetcher(url, init); return url.includes('/t/') && !init?.method ? new Response((await r.text()).replace(/Any earlier call on this trip is withdrawn/g, ''), r) : r; }}), /doesn't say that it is withdrawn/);
  assert.equal(world.s.sql.prepare('SELECT COUNT(*) AS n FROM safety_stop WHERE open IS NOT NULL').get().n, 0);
  assert.equal(world.s.sql.prepare("SELECT COUNT(*) AS n FROM users WHERE display_name LIKE 'Staging %'").get().n, 0);
});

test('what a cut-off run left is cleared by the next one, and somebody else\'s stop is left alone', async t => {
  const world = await staging(t, Date.parse('2027-01-05T10:07:00-08:00')), {sql} = world.s;
  const left = (id, name) => { sql.prepare('INSERT INTO users(id,display_name,created_at) VALUES(?,?,?)').run(id, name, '2027-01-05T00:00:00Z'); world.s.trip(id, '2027-01-05', 6, 9); sql.prepare("INSERT INTO safety_stop(id,kind,open,at,seen,trip_id) VALUES(?,'stopped','stopped',?,'x',?)").run('stop-' + id, world.s.now - MINUTE, 'trip-' + id); };
  const open = () => sql.prepare('SELECT id FROM safety_stop WHERE open IS NOT NULL').all().map(r => r.id);
  left('cut', 'Staging launch 1'); sql.exec("INSERT INTO staging_deaf VALUES('launch-1@example.com')");
  await assert.rejects(watched({...world, log() {}, fetcher: async () => { assert.deepEqual(open(), []); assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM staging_deaf').get().n, 0); throw Error('cleared'); }}), /cleared/);
  left('tester', 'A Tester');
  await assert.rejects(watched({...world, log() {}}), /a stop stands already/);
  assert.deepEqual(open(), ['stop-tester']);
});

test('nothing but a read leaves staging, and a letter goes to example.com only', async t => {
  const world = await staging(t, Date.parse('2027-01-05T10:07:00-08:00')), left = [], send = outside(() => world.s.env.DB, async (...a) => { left.push(a); return new Response('real'); });
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'post']) await assert.rejects(send('https://fcm.googleapis.com/x', {method}), /sends nothing out/);
  await assert.rejects(send(new Request('https://api.twilio.com/x', {method: 'POST', body: 'x'})), /sends nothing out/);
  const letter = To => send('https://api.postmarkapp.com/email', {method: 'POST', body: JSON.stringify({To, Subject: 's', TextBody: 'b'})}).then(r => r.status);
  assert.deepEqual([await letter('a@example.com'), await letter('a@gmail.com'), await letter('a@notexample.com'), await letter('a@example.com, b@gmail.com')], [200, 422, 422, 422]);
  assert.equal(left.length, 0); assert.equal(world.s.sql.prepare('SELECT COUNT(*) AS n FROM staging_letters').get().n, 1);
  world.s.sql.prepare('INSERT INTO staging_outside VALUES(?,?,?,?)').run('https://', 'text/plain', 'made up', world.s.now + MINUTE);
  assert.equal(await (await send('https://skippercast.com/feeds/x')).text(), 'real', 'a row answers for warnings and the bar report only');
  assert.equal(await (await send('https://api.weather.gov/alerts/active?zone=PZZ645')).text(), 'made up');
  world.s.set(world.s.now + 2 * MINUTE); assert.equal(await (await send('https://api.weather.gov/alerts/active?zone=PZZ645')).text(), 'real', 'its time is over');
  await assert.rejects(outside(() => null, async () => new Response('real'))('https://api.postmarkapp.com/email', {method: 'POST', body: '{}'}), /no database yet/);
});
