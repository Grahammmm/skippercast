import test from 'node:test';
import assert from 'node:assert/strict';
import {readFeed} from '../server/feeds.ts';

const ALERT = 'https://api.weather.gov/alerts/active?zone=PZZ645';
const OTHER_ZONE = ALERT.replace('645', '670');
const NON_ALERT = 'https://api.weather.gov/points/35,-121';
const NOW = Date.parse('2026-12-26T20:00:00Z');
const quiet = {type: 'FeatureCollection', features: [], updated: '2026-12-20T00:00:00Z'};
const partial = {...quiet, pagination: {next: 'https://fixture.invalid/second-page'}};
const http = (date = NOW) => new Date(date).toUTCString();
const geo = (body, headers = {}, status = 200) => new Response(JSON.stringify(body), {
  status, headers: {'Content-Type': 'application/geo+json; charset=utf-8', Date: http(), ...headers},
});

async function scenario(t, run) {
  const entries = new Map(), calls = [], writes = [], errors = [], warnings = [];
  let now = NOW, answer = () => geo(quiet);
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'error', (...args) => errors.push(args));
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.ok([ALERT, OTHER_ZONE, NON_ALERT].includes(url), `unexpected upstream URL ${url}`);
    assert.equal(init.redirect, 'manual');
    calls.push(url);
    return answer(url, init);
  });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {configurable: true, value: {
    get default() { throw Error('wrong cache'); },
    async open(name) {
      assert.equal(name, 'skippercast-public-feeds-v1');
      return {
        async match(key) { return entries.get(key.url)?.clone(); },
        async put(key, response) { writes.push(key.url); entries.set(key.url, response); },
      };
    },
  }});
  try {
    await run({entries, calls, writes, errors, warnings, advance: ms => { now += ms; }, respond: fn => { answer = fn; }});
  } finally {
    if(original) Object.defineProperty(globalThis, 'caches', original); else delete globalThis.caches;
  }
}

test('fresh quiet zones, slight clock skew, cache reuse, distinct keys and unchanged non-alert responses', t => scenario(t, async s => {
  s.respond((url, init) => {
    assert.equal(init.headers.Accept, 'application/geo+json');
    return url === ALERT ? geo(quiet, {Date: http(NOW + 30_000)})
      : url === OTHER_ZONE ? geo({...quiet, pagination: {next: null}}) : Response.json({properties: {zone: 'fixture'}});
  });
  assert.deepEqual(await readFeed(ALERT), quiet);
  s.advance(2 * 60_000);
  assert.deepEqual(await readFeed(ALERT), quiet);
  assert.deepEqual(await readFeed(OTHER_ZONE), {...quiet, pagination: {next: null}});
  assert.deepEqual(await readFeed(NON_ALERT), {properties: {zone: 'fixture'}});
  assert.deepEqual(await readFeed(NON_ALERT), {properties: {zone: 'fixture'}});
  assert.deepEqual(s.calls, [ALERT, OTHER_ZONE, NON_ALERT]);
  assert.deepEqual(s.writes, s.calls);
  assert.equal(s.entries.get(ALERT).headers.get('Cache-Control'), 'public,max-age=300');
  assert.deepEqual([...s.entries.get(NON_ALERT).headers], [['cache-control', 'public,max-age=300'], ['content-type', 'application/json']]);
  assert.deepEqual(s.errors, []);
  assert.deepEqual(s.warnings, []);
}));

test('unsafe network responses fail closed, never follow a redirect or continuation, and never fill the cache', t => scenario(t, async s => {
  const cases = [
    [() => geo(partial), /Incomplete NWS/],
    [() => geo({...quiet, pagination: []}), /Incomplete NWS/],
    [() => geo({...quiet, type: 'Problem'}), /Invalid NWS.*collection/],
    [() => geo({features: []}), /Invalid NWS.*collection/],
    [() => geo({...quiet, features: {}}), /Invalid NWS.*collection/],
    [() => geo(quiet, {'Content-Type': 'text/html'}), /Invalid NWS.*response/],
    [() => geo(quiet, {}, 206), /Invalid NWS.*response/],
    [() => geo(quiet, {'Content-Range': 'bytes 0-99/200'}), /Invalid NWS.*response/],
    [() => new Response('{"features": [', {headers: {'Content-Type': 'application/geo+json', Date: http()}}), /JSON/],
    [() => geo(quiet, {Date: http(NOW - 601_000)}), /stale NWS.*age/],
    [() => geo(quiet, {Date: http(NOW + 61_000)}), /stale NWS.*age/],
    [() => geo(quiet, {Date: 'Wed, 31 Feb 2026 20:00:00 GMT'}), /stale NWS.*age/],
    [() => geo(quiet, {Age: '601'}), /stale NWS.*age/],
    [() => geo(quiet, {Age: '-1'}), /stale NWS.*age/],
    [() => geo(quiet, {Age: '1, 2'}), /stale NWS.*age/],
    [() => new Response(null, {status: 302, headers: {Location: partial.pagination.next}}), /feed HTTP 302/],
  ];
  for(const [answer, reason] of cases) {
    s.respond(answer);
    await assert.rejects(readFeed(ALERT), reason);
  }
  assert.deepEqual(s.calls, cases.map(() => ALERT));
  assert.deepEqual(s.writes, []);
  assert.equal(s.errors.length, cases.length);
  assert.ok(s.errors.every(([message, detail]) => message === 'Regional feed unavailable' &&
    detail.host === 'api.weather.gov' && !JSON.stringify(detail).includes('fixture.invalid')));
}));

test('legacy JSON is not a trusted hit; the ordinary fetch can replace it', t => scenario(t, async s => {
  s.entries.set(ALERT, Response.json(partial));
  s.respond(() => geo({...quiet, type: 'Problem'}));
  await assert.rejects(readFeed(ALERT), /Invalid NWS.*collection/);
  assert.deepEqual(s.writes, []);
  s.respond(() => geo(quiet));
  assert.deepEqual(await readFeed(ALERT), quiet);
  assert.deepEqual(await readFeed(ALERT), quiet);
  assert.deepEqual(s.calls, [ALERT, ALERT]);
  assert.deepEqual(s.writes, [ALERT]);
}));

test('a poisoned hit and HTTP age accumulated in cache fail closed without an extra request', t => scenario(t, async s => {
  s.respond(() => geo(quiet, {Age: '540'}));
  assert.deepEqual(await readFeed(ALERT), quiet);
  const good = s.entries.get(ALERT);
  const headers = new Headers(good.headers);
  headers.set('Date', http(NOW + 61_000)); // cache-generated headers cannot reset the original age
  headers.set('Age', '0');
  s.entries.set(ALERT, new Response(JSON.stringify(partial), {headers}));
  await assert.rejects(readFeed(ALERT), /Incomplete NWS/);
  headers.set('X-SC-NWS-Date', http(NOW - 601_000));
  s.entries.set(ALERT, new Response(JSON.stringify(quiet), {headers}));
  await assert.rejects(readFeed(ALERT), /stale NWS.*age/);
  s.entries.set(ALERT, good);
  s.advance(60_000);
  assert.deepEqual(await readFeed(ALERT), quiet);
  s.advance(1000);
  await assert.rejects(readFeed(ALERT), /stale NWS.*age/);
  assert.deepEqual(s.calls, [ALERT]);
  assert.deepEqual(s.writes, [ALERT]);
}));
