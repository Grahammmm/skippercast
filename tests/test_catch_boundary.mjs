// Charter catch rows are internal-only: every public path to a daily data feed
// (current and dated history, default alias and per region, /feeds/ and the
// Worker's own readers) serves the feed without them; other feeds are unchanged.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readBucketJSON, readFeed, serveFeed, useBucket} from '../server/feeds.ts';
import {withholdsCatch, withoutCatch} from '../server/catch-boundary.ts';
globalThis.REGIONS ??= {};
globalThis.DEPLOYMENT ??= {allowed_origins: ['https://skippercast.com']};
const {serveCoastData} = await import('../server/coast-data.ts');

const RAW = 'https://raw.githubusercontent.com/Grahammmm/skippercast/';
const FEED = {
  schema_version: 1, region_id: 'morro-bay', report_window: {start: '2026-10-29', end: '2026-11-27', days: 30},
  reports: [{id: 'trip-1', boat: 'Example Boat', port: 'Morro Bay', anglers: 20, catches: [{species: 'Rockfish', count: 200}]}],
  report_ports: ['Morro Bay', 'Avila Beach'],
  charter_reports: {status: 'not_available', reason: 'source_stale'},
  sources: {
    'catches-2026-11-27': {id: 'catches-2026-11-27', kind: 'charter-reports', status: 'ok', data: {reports: [{id: 'trip-1'}]}},
    'landing-page': {id: 'landing-page', kind: 'charter-reports', status: 'ok', data: {}},
    tides: {id: 'tides', kind: 'prediction', status: 'ok', data: {height: 3.1}},
  },
  health: {status: 'degraded', recent_report_days_ok: 5, sources_ok: 2, issues: ['chlorophyll', 'catches-2026-11-26']},
};
const PATHS = ['data/latest.json', 'data/regions/morro-bay/latest.json', 'data/history/2026-11-27.json', 'data/regions/morro-bay/history/2026-11-27.json'];

function bucket(objects) {
  const reads = [];
  return {reads, async get(key) {
    reads.push(key);
    if (!(key in objects)) return null;
    const text = objects[key];
    return {size: text.length, httpEtag: '"stored"', body: new Blob([text]).stream(), json: async () => JSON.parse(text)};
  }};
}

function assertWithheld(feed) {
  assert.deepEqual(feed.reports, []);
  assert.deepEqual(feed.report_ports, []);
  assert.equal('charter_reports' in feed, false);
  assert.deepEqual(Object.keys(feed.sources), ['tides']);
  assert.deepEqual(feed.sources.tides, FEED.sources.tides);
  assert.deepEqual(feed.health, {status: 'degraded', sources_ok: 2, issues: ['chlorophyll']});
  assert.equal(feed.region_id, 'morro-bay');
  assert.doesNotMatch(JSON.stringify(feed), /Example Boat|trip-1|catches-|anglers/);
}

test('every /feeds/ path to a daily data feed serves it without catch rows', async () => {
  const text = JSON.stringify(FEED);
  useBucket({FEEDS: bucket(Object.fromEntries(PATHS.map(p => [p, text])))});
  for (const path of PATHS) {
    const r = await serveFeed(new Request('https://s/feeds/' + path), '/feeds/' + path);
    assert.equal(r.status, 200, path);
    assert.equal(r.headers.get('Content-Type'), 'application/json');
    assert.match(r.headers.get('ETag'), /^"pc-[a-f0-9]{32}"$/, 'validator names the served bytes, not the stored object');
    const body = await r.text();
    assert.equal(r.headers.get('Content-Length'), String(new TextEncoder().encode(body).byteLength));
    assertWithheld(JSON.parse(body));
  }
});

test('Worker readers (pages, API, advisor) get the same withheld feed', async () => {
  const text = JSON.stringify(FEED);
  useBucket({FEEDS: bucket({'data/regions/morro-bay/latest.json': text, 'data/history/2026-11-27.json': text})});
  assertWithheld(await readFeed(RAW + 'data/regions/morro-bay/latest.json'));
  assertWithheld(await readBucketJSON(RAW + 'data/history/2026-11-27.json'));
});

test('daily feed boundary removes legacy catch health reasons without removing buoy reasons', () => {
  const health = {issues: ['catches-x', 'buoy'], degraded_reasons: ['charter_reports: source_stale', 'buoy: source_stale']};
  assert.deepEqual(withoutCatch({health}).health, {issues: ['buoy'], degraded_reasons: ['buoy: source_stale']});
});

test('no Range, validator or edge-cache answer reaches the stored catch bytes', async () => {
  const text = JSON.stringify(FEED), path = 'data/regions/morro-bay/latest.json';
  useBucket({FEEDS: bucket({[path]: text})});
  const stale = {matched: 0, async match() { this.matched++; return new Response(text, {headers: {ETag: '"stored"'}}); }, async put() {}};
  const before = globalThis.caches;
  globalThis.caches = {default: stale};
  try {
    const first = await serveFeed(new Request('https://s/feeds/' + path), '/feeds/' + path);
    assertWithheld(await first.json());
    assert.equal(stale.matched, 0, 'an older cached copy is never consulted');
    const etag = first.headers.get('ETag');
    assert.equal((await serveFeed(new Request('https://s/feeds/' + path, {headers: {'If-None-Match': etag}}), '/feeds/' + path)).status, 304);
    const old = await serveFeed(new Request('https://s/feeds/' + path, {headers: {'If-None-Match': '"stored"'}}), '/feeds/' + path);
    assert.equal(old.status, 200, 'the stored object ETag does not validate');
    assertWithheld(await old.json());
    assert.equal((await serveFeed(new Request('https://s/feeds/' + path, {headers: {'If-Match': '"stored"'}}), '/feeds/' + path)).status, 412);
    const part = await serveFeed(new Request('https://s/feeds/' + path, {headers: {Range: 'bytes=0-9'}}), '/feeds/' + path);
    assert.equal(part.status, 206);
    const whole = await (await serveFeed(new Request('https://s/feeds/' + path), '/feeds/' + path)).text();
    assert.equal(await part.text(), whole.slice(0, 10), 'ranges cut the withheld bytes');
  } finally { globalThis.caches = before; }
});

test('a corrupt daily feed fails closed instead of passing stored bytes through', async () => {
  useBucket({FEEDS: bucket({'data/latest.json': '{"reports": [{"boat": "Example Boat"'})});
  const r = await serveFeed(new Request('https://s/feeds/data/latest.json'), '/feeds/data/latest.json');
  assert.equal(r.status, 503);
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
  assert.doesNotMatch(await r.text(), /Example Boat/);
});

test('RETURN 1: a withheld read that misses ends there; a later read never streams stored bytes', async () => {
  const text = JSON.stringify(FEED), path = 'data/regions/morro-bay/latest.json';
  let gets = 0;
  // Missing on the first read, present on any later read (a publication landing between two reads).
  useBucket({FEEDS: {async get(key) {
    if (key !== path || gets++ === 0) return null;
    return {size: text.length, httpEtag: '"stored"', body: new Blob([text]).stream(), json: async () => JSON.parse(text)};
  }}});
  const r = await serveFeed(new Request('https://s/feeds/' + path), '/feeds/' + path);
  assert.equal(r.status, 404);
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
  assert.equal(r.headers.get('ETag'), null);
  assert.doesNotMatch(await r.text(), /Example Boat|trip-1/);
  assert.equal(gets, 1, 'no second read of the stored object');
});

test('RETURN 1: a daily feed that is not a JSON object is refused, never served verbatim', async () => {
  const rows = JSON.stringify([{boat: 'Example Boat', anglers: 20}]);
  for (const body of [rows, 'null', '"Example Boat"']) {
    useBucket({FEEDS: bucket({'data/history/2026-11-27.json': body})});
    const r = await serveFeed(new Request('https://s/feeds/data/history/2026-11-27.json'), '/feeds/data/history/2026-11-27.json');
    assert.equal(r.status, 503, body);
    assert.equal(r.headers.get('ETag'), null, body);
    assert.doesNotMatch(await r.text(), /Example Boat/, body);
    await assert.rejects(readFeed(RAW + 'data/history/2026-11-27.json'), /not an object/, body);
    await assert.rejects(readBucketJSON(RAW + 'data/history/2026-11-27.json'), /not an object/, body);
  }
});

test('other feeds and data files keep their stored bytes', async () => {
  const text = JSON.stringify(FEED);
  assert.equal(withholdsCatch('conditions/regions/morro-bay/latest.json'), false);
  assert.equal(withholdsCatch('conditions/regions/morro-bay/nearshore.json'), false);
  assert.equal(withholdsCatch('conditions/regions/morro-bay/coast-report.json'), true);
  assert.equal(withholdsCatch('data/regions/morro-bay/health.json'), false);
  assert.equal(withholdsCatch('data/regions/morro-bay/history.json'), false);
  assert.equal(withholdsCatch('data/regions/morro-bay/history/2026-11-27.json'), true);
  useBucket({FEEDS: bucket({'conditions/regions/morro-bay/latest.json': text, 'data/regions/morro-bay/health.json': text})});
  for (const path of ['conditions/regions/morro-bay/latest.json', 'data/regions/morro-bay/health.json']) {
    const r = await serveFeed(new Request('https://s/feeds/' + path), '/feeds/' + path);
    assert.equal(r.headers.get('ETag'), '"stored"', path);
    assert.equal(await r.text(), text, path);
  }
  assert.deepEqual(await readFeed(RAW + 'conditions/regions/morro-bay/latest.json'), FEED);
});

// #3871 slice 2: the coast report (tides, forecasts, alerts, catches) as /feeds/ product and /api/coast/report.
const REPORT = {
  schemaVersion: 1, countyId: 'slo', generatedAt: '2026-11-28T22:00:00Z',
  forecasts: [{id: 'nws-central'}], observations: [], tides: [{t: '2026-11-28T22:00:00Z', v: 3.1}], tideEvents: [{type: 'H'}], alerts: [{id: 'a1'}],
  catches: [{id: 'trip-1', boat: 'Example Boat', anglers: 20, landing: 'Morro Bay', species: [{name: 'Rockfish', count: 200}]}],
  catchStatus: '1 linked dated boat-trip reports; latest 2026-11-27.',
  catchContext: {feedUrl: 'https://example.test/feed', rights: {scope: 'linked-factual-counts'}},
  visibility: {status: 'unknown'}, spatial: {},
  sources: [{id: 'nws-central', outcome: 'ok', fetchedAt: '2026-11-28T21:00:00Z'}, {id: 'landing-reports', outcome: 'ok', fetchedAt: '2026-11-28T21:00:00Z'}],
};
const COAST_KEY = 'conditions/regions/morro-bay/coast-report.json';

function assertReportWithheld(report) {
  assert.deepEqual(report.catches, []);
  assert.equal('catchContext' in report, false);
  assert.equal(report.catchStatus, 'No local charter reports are available for this area.');
  assert.deepEqual(report.sources.map(s => s.id), ['nws-central']);
  for (const key of ['forecasts', 'tides', 'tideEvents', 'alerts', 'visibility']) assert.deepEqual(report[key], REPORT[key], key);
  assert.doesNotMatch(JSON.stringify(report), /Example Boat|trip-1|anglers|landing-reports|linked-factual/);
}

test('the coast report on /feeds/ and the Worker readers carries no charter trips; tides, forecasts and alerts stay', async () => {
  const text = JSON.stringify(REPORT);
  useBucket({FEEDS: bucket({[COAST_KEY]: text})});
  const stale = {matched: 0, async match() { this.matched++; return new Response(text); }, async put() {}};
  const before = globalThis.caches;
  globalThis.caches = {default: stale};
  try {
    const r = await serveFeed(new Request('https://s/feeds/' + COAST_KEY), '/feeds/' + COAST_KEY);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('ETag'), /^"pc-[a-f0-9]{32}"$/);
    assertReportWithheld(await r.json());
    assert.equal(stale.matched, 0, 'an older cached copy is never consulted');
  } finally { globalThis.caches = before; }
  assertReportWithheld(await readFeed(RAW + COAST_KEY));
  assertReportWithheld(await readBucketJSON(RAW + COAST_KEY));
});

test('/api/coast/report from the bridge carries no charter trips; a report without any passes unchanged', async () => {
  const bridge = packet => async () => new Response(JSON.stringify(packet), {headers: {'Content-Type': 'application/json'}});
  for (const method of ['GET', 'HEAD']) {
    const r = await serveCoastData(new Request('https://skippercast.com/api/coast/report', {method}), bridge(REPORT));
    assert.equal(r.status, 200, method);
    if (method === 'GET') assertReportWithheld(await r.json());
    else assert.equal(r.headers.get('Content-Length'), null, 'HEAD names no length of the stored report');
  }
  const {catchContext: _held, ...quiet} = {...REPORT, catches: [], sources: [REPORT.sources[0]]};
  assert.equal(await (await serveCoastData(new Request('https://skippercast.com/api/coast/report'), bridge(quiet))).text(), JSON.stringify(quiet));
});
