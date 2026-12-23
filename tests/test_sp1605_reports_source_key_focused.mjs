import './fixtures/sp1605_reports_source_key/offline.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {load, transport, labels, evidence, feedOf, response, flush, A, B} from './fixtures/sp1605_reports_source_key/harness.mjs';

function deferredTransport({badFirstDiscussions = false} = {}) {
  const waiting = [], calls = [];
  let intelCalls = 0;
  const fetchFn = async url => {
    calls.push(String(url));
    // The first load's discussions feed carries a null candidate: the REAL discussions mapper
    // rejects that load.
    if (badFirstDiscussions && url === '/feeds/data/recent-intel.json' && intelCalls++ === 0) {
      return response({schema_version: 1, generated_at: new Date().toISOString(), health: {status: 'ok'}, candidates: [null]});
    }
    const region = [A, B].find(id => url === feedOf(id));
    if (region) return new Promise(resolve => waiting.push({region, resolve}));
    return transport()(url);
  };
  return {waiting, calls, fetchFn};
}
async function start(m, region, fetchFn, target = 'reef') {
  // Attach rejection handling immediately, before any controlled completion.
  const result = m.openReports(region, target, fetchFn).then(() => null, error => error);
  await flush();
  return {result};
}
function finish(slot, label) { slot.resolve(response(evidence(label, slot.region))); }
function view(m) {
  m.effects.length = 0;
  return m.render(m.h(m.Reports));
}

test('A2: region A to B to one without evidence uses only matching settled data', async () => {
  const m = await load(), calls = [], fetchFn = transport(calls);
  await m.openReports(A, 'reef', fetchFn);
  assert.deepEqual(labels(m), ['Synthetic A']);
  await m.openReports(B, 'reef', fetchFn);
  assert.deepEqual(labels(m), ['Synthetic B']);
  await m.openReports('synthetic-region', 'reef', fetchFn);
  assert.equal(labels(m), null);
  assert.equal(calls.length, 6, 'the discussions and the evidence feed, once per region');
  const previous = m.reportsData.peek().key;
  await m.openReports('synthetic-region', 'halibut', fetchFn);
  assert.notEqual(m.reportsData.peek().key, previous);
});

test('A2: identical pending inputs coalesce; a settled load with failed sections is read again (SC1737-06)', async () => {
  const m = await load(), d = deferredTransport();
  const first = await start(m, A, d.fetchFn);
  await m.openReports(A, 'reef', d.fetchFn);
  assert.equal(d.waiting.length, 1);
  finish(d.waiting[0], 'Synthetic A');
  assert.equal(await first.result, null);
  const total = d.calls.length;
  // The synthetic /feeds/* sections failed (503), so reopening reads them again.
  const again = await start(m, A, d.fetchFn);
  assert.ok(d.calls.length > total, 'failed sections are fetched again on reopen');
  assert.equal(d.waiting.length, 2);
  finish(d.waiting[1], 'Synthetic A');
  assert.equal(await again.result, null);
});

test('A3: obsolete successes in both orders, ABA and return to settled data cannot publish', async () => {
  for (const oldFirst of [true, false]) {
    const m = await load(), d = deferredTransport();
    const old = await start(m, A, d.fetchFn), current = await start(m, B, d.fetchFn);
    assert.equal(d.waiting.length, 2);
    if (oldFirst) {
      finish(d.waiting[0], 'Obsolete A');
      assert.equal(await old.result, null);
      assert.equal(m.reportsData.peek(), null);
    }
    finish(d.waiting[1], 'Current B');
    assert.equal(await current.result, null);
    const snapshot = m.reportsData.peek();
    if (!oldFirst) { finish(d.waiting[0], 'Obsolete A'); assert.equal(await old.result, null); }
    assert.strictEqual(m.reportsData.peek(), snapshot);
    assert.deepEqual(labels(m), ['Current B']);
  }
  // The target participates in pending identity too, in both directions/orders.
  for (const [before, after] of [['reef', 'halibut'], ['halibut', 'reef']]) {
    for (const oldFirst of [true, false]) {
      const n = await load(), d = deferredTransport();
      const previous = await start(n, A, d.fetchFn, before), next = await start(n, A, d.fetchFn, after);
      assert.equal(d.waiting.length, 2);
      if (oldFirst) {
        finish(d.waiting[0], 'Obsolete target');
        assert.equal(await previous.result, null);
        assert.equal(n.reportsData.peek(), null);
      }
      finish(d.waiting[1], 'Current target');
      assert.equal(await next.result, null);
      const currentSnapshot = n.reportsData.peek();
      if (!oldFirst) { finish(d.waiting[0], 'Obsolete target'); assert.equal(await previous.result, null); }
      assert.strictEqual(n.reportsData.peek(), currentSnapshot);
      assert.equal(currentSnapshot.key, `${A}:${after}`);
      assert.deepEqual(labels(n), ['Current target']);
    }
  }
  const m = await load(), d = deferredTransport();
  const a1 = await start(m, A, d.fetchFn), b = await start(m, B, d.fetchFn), a2 = await start(m, A, d.fetchFn);
  finish(d.waiting[0], 'Obsolete same-key A');
  assert.equal(await a1.result, null);
  assert.equal(m.reportsData.peek(), null, 'same key does not establish current request instance');
  finish(d.waiting[2], 'Current A');
  assert.equal(await a2.result, null);
  finish(d.waiting[1], 'Obsolete B');
  assert.equal(await b.result, null);
  assert.deepEqual(labels(m), ['Current A']);
  const pendingB = await start(m, B, d.fetchFn);
  const settled = m.reportsData.peek();
  // The settled A data has failed sections, so returning to it reads it again (SC1737-06) and supersedes B.
  const backToA = await start(m, A, d.fetchFn);
  assert.equal(d.waiting.length, 5);
  finish(d.waiting[3], 'Obsolete B after return');
  assert.equal(await pendingB.result, null);
  assert.strictEqual(m.reportsData.peek(), settled, 'obsolete B cannot publish; the shown data stays');
  finish(d.waiting[4], 'Reloaded A');
  assert.equal(await backToA.result, null);
  assert.deepEqual(labels(m), ['Reloaded A']);
});

test('A3: obsolete rejection in both orders cannot clear or overwrite current-source work', async () => {
  for (const oldFirst of [true, false]) {
    const m = await load(), d = deferredTransport({badFirstDiscussions: true});
    const old = await start(m, A, d.fetchFn), current = await start(m, B, d.fetchFn);
    // A malformed discussions feed (see deferredTransport) makes the REAL mapper reject the old
    // load once its evidence feed settles. Transport failures themselves are handled per-section, below.
    const rejectOld = () => finish(d.waiting[0], 'Obsolete A');
    if (oldFirst) {
      rejectOld();
      assert.ok(await old.result instanceof TypeError);
      await m.openReports(B, 'reef', d.fetchFn);
      assert.equal(d.waiting.length, 2, 'old finally cannot clear current pending identity');
    }
    finish(d.waiting[1], 'Current B');
    assert.equal(await current.result, null);
    const snapshot = m.reportsData.peek();
    if (!oldFirst) { rejectOld(); assert.ok(await old.result instanceof TypeError); }
    assert.strictEqual(m.reportsData.peek(), snapshot);
    assert.deepEqual(labels(m), ['Current B']);
  }
});

test('A3/A4: a current evidence failure stays unavailable without reviving old evidence', async () => {
  const m = await load();
  await m.openReports(A, 'reef', transport());
  await m.openReports(B, 'reef', async url => {
    if (url === feedOf(B)) throw new Error('synthetic source failure');
    return transport()(url);
  });
  assert.equal(labels(m), null);
  const data = m.reportsData.peek().data;
  assert.equal(data.evidence, null);
  assert.equal(data.discussions.status, 'unavailable');
  assert.equal(data.watch, null);
  const html = m.render(m.h(m.ReportsBody, {data, catches: null}));
  assert.match(html, /No catch score is assumed/);
  assert.match(html, /Recent discussion search is unavailable/);
  assert.match(html, /seasonal watch for this coast is unavailable/);
  assert.doesNotMatch(html, /Synthetic A/);
});

test('A4: legacy source-less preloaded data renders unchanged; its failed sections are read again on open (SC1737-06)', async () => {
  const m = await load(), calls = [], original = globalThis.fetch;
  globalThis.fetch = transport(calls);
  try {
    m.region.value = 'synthetic-region'; m.species.value = 'reef';
    m.regionInfo.value = null;
    const loaded = {key: 'synthetic-region:reef', data: {evidence: null,
      discussions: {status: 'unavailable', candidates: [], checkedQueries: 0, totalQueries: 0},
      watch: null}};
    m.reportsData.value = loaded;
    const html = view(m);
    assert.doesNotMatch(html, /Loading dated reports/);
    assert.match(html, /Recent discussion search is unavailable/);
    assert.equal(m.effects.length, 1);
    m.effects.shift()();
    assert.strictEqual(m.reportsData.peek(), loaded, 'old data stays on screen while the new read runs');
    for (let i = 0; i < 100 && m.reportsData.peek() === loaded; i++) await flush();
    assert.ok(calls.length > 0, 'a hand-set entry with failed sections is read again');
    assert.notStrictEqual(m.reportsData.peek(), loaded);
    assert.equal(typeof m.reportsData.peek().loadedAt, 'number');
  } finally { globalThis.fetch = original; }
});

test('A4: actual Reports admission and effect use the current region and target before/after loading', async () => {
  const m = await load(), calls = [], original = globalThis.fetch;
  const synthetic = transport(calls);
  globalThis.fetch = async url => url === 'data/coasts.json' ? new Response('no', {status: 503}) : synthetic(url);
  try {
    m.region.value = 'synthetic-region'; m.species.value = 'reef';
    m.regionInfo.value = {id: 'synthetic-region'};
    let html = view(m);
    assert.match(html, /Loading dated reports/);
    assert.equal(m.effects.length, 1);
    m.effects.shift()(); await flush();
    assert.match(view(m), /No catch score is assumed/);
    for (const [region, shown, stale] of [[A, 'Synthetic A', null], [B, 'Synthetic B', 'Synthetic A'], ['synthetic-region', null, 'Synthetic B']]) {
      m.region.value = region; m.regionInfo.value = {id: region};
      html = view(m);
      assert.match(html, /Loading dated reports/, 'stale data withheld BEFORE effect');
      if (stale) assert.ok(!html.includes(stale));
      m.effects.shift()(); await flush();
      html = view(m);
      if (shown) assert.ok(html.includes(shown));
      else assert.match(html, /No catch score is assumed/);
      if (stale) assert.ok(!html.includes(stale));
    }
    m.species.value = 'halibut';
    assert.match(view(m), /Loading dated reports/);
    m.region.value = 'other-region';
    assert.match(view(m), /Loading dated reports/);
    assert.equal(calls.filter(url => url === feedOf(A)).length, 1);
    assert.equal(calls.filter(url => url === feedOf(B)).length, 1);
    // Seasonal policy stays in the actual watch mapper, including stale links.
    const catalog = {regions: [], target_names: {yellowtail: 'Yellowtail'}};
    const coast = {id: 'central', name: 'Central', watch: ['yellowtail']};
    const status = {completed_at: '2026-10-01T00:00:00Z', regions: {central: {watch: [{target: 'yellowtail', status: 'recent-located-reports', evidence: [{url: 'https://news.example/synthetic', date: '2026-10-01', publisher: 'Synthetic'}]}]}}};
    assert.equal(m.watchFrom(catalog, coast, status, Date.parse('2026-10-01T01:00:00Z')).items[0].located, true);
    const stale = m.watchFrom(catalog, coast, status, Date.parse('2026-10-04T00:00:00Z'));
    assert.equal(stale.items[0].located, false);
    assert.deepEqual(stale.items[0].links, []);
    assert.match(m.render(m.h(m.WatchSection, {watch: stale})), /does not establish fish presence/);
  } finally { globalThis.fetch = original; }
});
