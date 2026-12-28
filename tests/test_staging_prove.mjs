// scripts/staging/prove.mjs: the proofs on the real address, against made-up sites.
import test from 'node:test';
import assert from 'node:assert/strict';
import {LIVE_SITE} from '../server/staging.ts';
import {address, feed, plant, trip} from '../scripts/staging/prove.mjs';
import {SWITCHES} from '../scripts/staging/plan.mjs';
import {clock} from './helpers/trip-clock.mjs';

const SITE = 'https://skippercast-staging.made-up-test.workers.dev';

/** Staging and the live site for the trip proof. `odd` replaces one answer, by "METHOD path" (live: in front). */
function sites(odd = {}) {
  const asked = [], trips = [];
  let signedIn = false;
  const fetcher = async (url, {method, headers, body}) => {
    const here = url.startsWith(SITE), path = url.slice((here ? SITE : LIVE_SITE).length), name = `${here ? '' : 'live '}${method} ${path}`;
    asked.push({name, headers, body});
    if (odd[name]) return odd[name](trips);
    if (!here) return Response.json({error: 'Sign in'}, {status: 401});
    if (path === '/api/auth/register/options') return Response.json({challenge: 'bWFkZS11cA', rp: {id: new URL(SITE).host}, user: {id: 'dXNlcg'}});
    if (path === '/api/auth/register/verify') { signedIn = true; return Response.json({signedIn}, {status: 201, headers: {'Set-Cookie': '__Host-made=up; Path=/; Secure'}}); }
    if (path === '/api/session') return Response.json({signedIn});
    if (path === '/api/terms') return method === 'POST' ? Response.json({accepted: true}, {status: 201}) : Response.json({accepted: false, version: 'v1'});
    if (path === '/api/privacy') { signedIn = false; trips.length = 0; return Response.json({deleted: true}); }
    if (method === 'POST') { trips.push({id: 'trip-1', ...JSON.parse(body)}); return Response.json({id: 'trip-1'}, {status: 201}); }
    return Response.json({trips});
  };
  return {asked, fetcher, names: () => asked.map(a => a.name)};
}

test('a trip saved on staging is looked for on both sites, and the made-up person is deleted', async () => {
  const world = sites();
  assert.match(await trip(SITE, world.fetcher, Date.parse('2026-12-24T07:30:00Z')), /The live site doesn't take that person's sign-in/);
  assert.deepEqual(world.names(), ['POST /api/auth/register/options', 'POST /api/auth/register/verify', 'GET /api/terms', 'POST /api/terms', 'POST /api/trips', 'GET /api/trips', 'live GET /api/trips', 'DELETE /api/privacy', 'GET /api/session']);
  const at = name => world.asked.find(a => a.name === name);
  assert.equal(JSON.parse(at('POST /api/trips').body).date, '2026-12-24', 'half past eleven at night on the 23rd, Pacific: tomorrow is the 24th');
  assert.equal(at('live GET /api/trips').headers.Cookie, '__Host-made=up'); assert.equal(at('POST /api/trips').headers.Origin, SITE);
});

test('no proof without the trip on staging, or when the live site knows the person; the person goes either way', async () => {
  const answer = (body, status = 200) => () => Response.json(body, {status});
  for (const [odd, says] of [
    [{'live GET /api/trips': trips => Response.json({trips})}, /the live site answered 200/],
    [{'live GET /api/trips': answer({trips: []})}, /the live site answered 200/],
    [{'live GET /api/trips': answer({error: 'trip-1'}, 401)}, /the live site answered 401/],
    [{'GET /api/trips': answer({trips: []})}, /isn't on staging/],
    [{'POST /api/trips': answer({error: 'no'}, 400)}, /isn't saved \(400\)/],
    [{'GET /api/terms': answer({error: 'Not found'}, 404)}, /the terms aren't asked \(404\)/],
    [{'POST /api/terms': answer({}, 409)}, /the terms aren't accepted \(409\)/],
  ]) {
    const world = sites(odd);
    await assert.rejects(trip(SITE, world.fetcher), says); assert.ok(world.names().includes('DELETE /api/privacy'));
  }
  for (const [odd, says] of [
    [{'DELETE /api/privacy': answer({}, 500)}, /isn't deleted \(500\)/],
    [{'GET /api/session': answer({signedIn: true})}, /still signed in/],
    [{'POST /api/auth/register/verify': answer({}, 400)}, /isn't accepted \(400\)/],
    [{'POST /api/auth/register/options': answer({}, 503)}, /no passkey can be made \(503\)/],
  ]) await assert.rejects(trip(SITE, sites(odd).fetcher), says);
});

/** Each site's forecast, one answer after another; the last one stays. */
function forecasts(here, live) {
  const next = list => list.length > 1 ? list.shift() : list[0];
  return async (url, {headers}) => {
    assert.deepEqual(headers, url.startsWith(LIVE_SITE) ? {'If-Match': '*'} : {}, 'the live site is read past its cache, staging as a visitor');
    const [etag, run_id] = next(url.startsWith(LIVE_SITE) ? live : here); return Response.json({run_id, hours: [1]}, {headers: {ETag: etag}});
  };
}
const quick = {tries: 3, pause: 1};

test('the made-up forecast must be seen on staging and never on the live site', async () => {
  const made = JSON.parse(await plant(forecasts([], [['"a"', 'run-1']]), 5));
  assert.deepEqual(made, {run_id: 'made-up-5', hours: [1]});
  const live = [['"a"', 'run-1']], own = ['"test-x"', 'made-up-5'];
  assert.match(await feed(SITE, 'test', 'made-up-5', forecasts([['"live-a"', 'run-1'], own], live), quick), /the live site doesn't/);
  await assert.rejects(feed(SITE, 'test', 'made-up-5', forecasts([own], [['"x"', 'made-up-5']]), quick), /THE LIVE SITE SHOWS/);
  // An earlier run's made-up forecast, still in a cache, is not this one.
  assert.match(await feed(SITE, 'test', 'made-up-5', forecasts([['"test-w"', 'made-up-4'], own], live), quick), /the live site doesn't/);
  await assert.rejects(feed(SITE, 'test', undefined, forecasts([own], live), quick), /which made-up run/);
  for (const odd of [['"test-w"', 'made-up-4'], ['"live-x"', 'made-up-5'], ['"test-x"', 'run-1'], ['"x"', 'made-up-5']]) await assert.rejects(feed(SITE, 'test', 'made-up-5', forecasts([odd], live), quick), /didn't become test/);
});

test('afterward staging must show the live run again, from the live site', async () => {
  const live = [['"a"', 'run-1'], ['"b"', 'run-2']];
  assert.match(await feed(SITE, 'live', undefined, forecasts([['W/"test-x"', 'made-up-5'], ['W/"live-b"', 'run-2']], live), quick), /live forecast again/);
  for (const odd of [['"test-x"', 'run-2'], ['"live-a"', 'run-0'], ['"b"', 'run-2']]) await assert.rejects(feed(SITE, 'live', undefined, forecasts([odd], [['"b"', 'run-2']]), quick), /didn't become live/);
  await assert.rejects(feed(SITE, 'live', undefined, forecasts([['"live-b"', undefined]], [['"b"', undefined]]), quick), /didn't become live/);
  await assert.rejects(feed(SITE, 'other', undefined, forecasts([], []), quick), /say live or test/);
});

test('it runs against the staging address only', () => {
  assert.equal(address(SITE), SITE);
  for (const other of [LIVE_SITE, undefined, `${SITE}/x`, 'https://skippercast.g4651.workers.dev', 'http://skippercast-staging.a.workers.dev']) assert.throws(() => address(other), /not the staging address/);
});

test("the trip proof holds on the real app with staging's switches, and stops where they are off", async t => {
  const {app} = await import('../server/app.ts'), now = Date.parse('2027-01-05T10:00:00-08:00'), s = clock(t, now);
  Object.assign(s.env, {IDENTITY_PROVIDER: 'skippercast', EXTRA_ORIGINS: SITE, SESSION_SIGNING_KEY: 'made-up-'.repeat(8), LINK_SIGNING_KEY: 'made-up-'.repeat(8), PHONE_HASH_KEY: 'made-up-'.repeat(8)});
  const fetcher = async (url, init) => url.startsWith(SITE) ? app.fetch(new Request(url, init), s.env, {waitUntil() {}, passThroughOnException() {}}) : Response.json({error: 'Sign in'}, {status: 401});
  delete s.env.TERMS_STAND_IN;
  await assert.rejects(trip(SITE, fetcher, now), /the terms aren't asked \(404\)/);
  Object.assign(s.env, SWITCHES);
  assert.match(await trip(SITE, fetcher, now), /Both are deleted again/);
  assert.equal(s.sql.prepare("SELECT COUNT(*) AS n FROM users WHERE display_name='Staging Proof'").get().n, 0);
});
