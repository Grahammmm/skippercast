// The door to the owner's private pages (server/routes/admin.ts, /api/admin/private/*). The pages live in a Worker of the
// private repository; a stand-in plays it here, answers a marker and writes down every call it gets.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {withSessions} from './fixtures/test-sessions.mjs';
import {deployConfig, features} from '../scripts/wrangler_config.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html', '/admin.html': '/admin.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: deployed} = await import('../server/index.ts');
const worker = withSessions(deployed);

const skip = sqliteUnavailable ?? false, ORIGIN = 'https://skippercast.com', BASE = '/api/admin/private', MARK = 'private marker';
const PATHS = [BASE, BASE + '/', BASE + '/page.js', BASE + '/data?place=a%20b&x=1'];
const LIVE = {FLEET_ENABLED: 'true'};   // as on the live site: the fleet is on, texting is off

function site(answer = () => new Response(MARK, {headers: {'Content-Type': 'text/html', 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex'}})) {
  const {sql, db} = advisorDatabase(), calls = [];
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES('owner','2026-12-21T00:00:00.000Z','admin')").run();
  const service = {async fetch(url, init) { calls.push({url, ...init, body: init.body && await new Response(init.body).text()}); return answer(url); }};
  const ask = async (path, {who, method = 'GET', origin = ORIGIN, env = {PRIVATE_ADMIN: service}} = {}) => {
    const sends = method !== 'GET';
    const response = await worker.fetch(new Request(ORIGIN + path, {method, body: sends ? '{"a":1}' : undefined, redirect: 'manual',
      headers: {...(who ? {'x-test-owner': who} : {}), ...(sends ? {'Content-Type': 'application/json', ...(origin ? {Origin: origin} : {})} : {})}}),
    {DB: db, ASSETS: {fetch: async () => new Response('asset')}, ...LIVE, ...env});
    return {status: response.status, headers: response.headers, text: await response.text()};
  };
  return {ask, calls};
}

test('a stranger gets 401 and another account 404, on every path, and the private Worker is never called', {skip}, async () => {
  const {ask, calls} = site();
  for (const path of PATHS) for (const method of ['GET', 'POST', 'PUT', 'DELETE']) for (const [who, status] of [[undefined, 401], ['someone', 404]]) {
    const got = await ask(path, {who, method});
    assert.equal(got.status, status, `${who} ${method} ${path}`);
    assert.ok(!got.text.includes(MARK));
  }
  assert.deepEqual(calls, []);
});

test('the admin gets the page while texting is off, with the site\'s security headers', {skip}, async () => {
  const {ask, calls} = site();
  for (const path of PATHS) {
    const got = await ask(path, {who: 'owner'});
    assert.deepEqual([got.status, got.text], [200, MARK], path);
    assert.match(got.headers.get('Content-Security-Policy'), /default-src 'self'/);
    assert.deepEqual(['Cache-Control', 'X-Robots-Tag', 'X-Frame-Options'].map(h => got.headers.get(h)), ['private, no-store', 'noindex', 'DENY']);
  }
  assert.deepEqual(calls.map(c => c.url), PATHS.map(p => ORIGIN + p), 'path and query as they came');
  assert.equal((await ask(BASE + '/data', {who: 'owner', method: 'POST'})).text, MARK);
  // Address, method, type and body are all it is told: no cookie, nobody's name.
  assert.deepEqual(calls.at(-1), {url: ORIGIN + BASE + '/data', method: 'POST', body: '{"a":1}', headers: {'Content-Type': 'application/json'}, redirect: 'manual'});
});

test('what is not a page: a foreign origin, another method, no binding, a failure, a redirect', {skip}, async () => {
  const {ask, calls} = site();
  for (const origin of ['', 'https://example.com']) assert.equal((await ask(BASE + '/data', {who: 'owner', method: 'POST', origin})).status, 400);
  for (const method of ['PUT', 'DELETE']) assert.equal((await ask(BASE + '/', {who: 'owner', method})).status, 404);
  assert.equal((await ask(BASE + '/', {who: 'owner', env: {}})).status, 404);
  assert.deepEqual(calls, []);
  const broken = await site(() => { throw Error(MARK); }).ask(BASE + '/', {who: 'owner'});
  assert.equal(broken.status, 503);
  assert.ok(!broken.text.includes(MARK), broken.text);
  const moved = await site(() => new Response(null, {status: 302, headers: {Location: BASE + '/'}})).ask(BASE, {who: 'owner'});
  assert.deepEqual([moved.status, moved.headers.get('Location')], [302, BASE + '/']);
});

test('the site is bound to the private Worker only with ENABLE_PRIVATE_ADMIN', () => {
  const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const services = environ => deployConfig(text, '12345678-1234-1234-1234-123456789abc', 'skippercast-feeds', '', features(environ)).services;
  for (const value of [undefined, '', 'false', '1']) assert.equal(services({ENABLE_PRIVATE_ADMIN: value}), undefined, String(value));
  assert.deepEqual(services({ENABLE_PRIVATE_ADMIN: 'true'}), [{binding: 'PRIVATE_ADMIN', service: 'skippercast-private-admin', entrypoint: 'Admin'}]);
  assert.match(readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml', import.meta.url), 'utf8'), /ENABLE_PRIVATE_ADMIN: \$\{\{ vars\.ENABLE_PRIVATE_ADMIN \}\}/);
});
