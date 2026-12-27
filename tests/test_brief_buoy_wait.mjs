// duet-hermes #591: a live buoy feed that never answers must not keep the brief empty. The daily feed that was read (tides, the
// Gale Warning) shows after BUOY_WAIT_MS with the buoy gap named; the verdict keeps its own 20 second limit; late buoys join.
import assert from 'node:assert/strict';
import test from 'node:test';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {testDirectory} from './helpers/test-directory.mjs';
import {rendererPlugins} from './helpers/esbuild-url.mjs';
import montereyDaily from './fixtures/brief/monterey-daily.json' with {type: 'json'};

const ROOT = new URL('..', import.meta.url).pathname, ID = 'monterey-point-sur', OTHER = 'morro-bay';
const GALE = {id: 'g', event: 'Gale Warning', headline: 'Gale Warning', onset: '2026-10-08T18:00:00Z', ends: '2026-10-09T18:00:00Z'};
let mod;
async function load() {
  if (mod) return mod;
  const out = join(await testDirectory(test, 'brief-wait-'), 'brief.mjs');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `export * from './web/brief/Brief.tsx'; export {VERDICT_SETTLE_MS} from './web/brief/verdict-load.ts';`},
    bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact', plugins: rendererPlugins,
  });
  return mod = await import(pathToFileURL(out).href);
}
const json = body => new Response(JSON.stringify(body), {status: 200});
/** The daily feed with a Gale Warning answers at once; the buoy feed answers only when released. */
function host({daily = true} = {}) {
  const waiting = [];
  return {
    release: ok => { for (const go of waiting.splice(0)) go(ok); },
    fetch: async path => {
      path = String(path);
      if (path.startsWith('/api/daily')) return new Response('', {status: 404});
      const id = decodeURIComponent(path.split('/')[4]);
      if (path.startsWith('/feeds/data/')) {
        if (!daily) return new Response('', {status: 503});
        const feed = structuredClone({...montereyDaily, region_id: id}), zone = Object.values(feed.sources).find(s => s?.kind === 'advisory');
        zone.data.alerts = [GALE];
        return json(feed);
      }
      const ok = await new Promise(go => waiting.push(go));
      return ok ? json({schema_version: 1, region_id: id, sources: {live: {id: 'live', name: 'NDBC live', kind: 'observation', url: '', checked_at: '2026-10-08T21:00:00Z', status: 'ok'}}}) : new Response('', {status: 503});
    },
  };
}
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };
const gales = feed => Object.values(feed?.sources ?? {}).flatMap(s => s?.data?.alerts ?? []).map(a => a.event);

test('buoys that never answer: the tides and the Gale Warning show after the wait, with the gap named', async t => {
  const {loadDailyFeed, dailyFeed, feedGaps, FEED_GAP, BUOY_WAIT_MS, VERDICT_SETTLE_MS, verdictLoad} = await load();
  assert.ok(BUOY_WAIT_MS < VERDICT_SETTLE_MS); assert.equal(VERDICT_SETTLE_MS, 20_000, 'the verdict keeps its own limit');
  t.mock.timers.enable({apis: ['setTimeout']});
  dailyFeed.value = null;
  const s = host(), done = loadDailyFeed(ID, s.fetch);
  await settle();
  assert.equal(dailyFeed.value, null, 'still waiting for the buoys');
  t.mock.timers.tick(BUOY_WAIT_MS); await settle();
  assert.deepEqual(gales(dailyFeed.value), ['Gale Warning']);
  assert.ok(dailyFeed.value.sources.tides);
  assert.deepEqual(feedGaps.value, [FEED_GAP.conditions]);
  assert.equal(await done, dailyFeed.value);
  assert.equal(verdictLoad.peek().inputs.daily.state, 'loaded');
  assert.equal(verdictLoad.peek().inputs.conditions.state, 'pending', 'the verdict still waits');
  t.mock.timers.tick(VERDICT_SETTLE_MS - BUOY_WAIT_MS);
  assert.equal(verdictLoad.peek().inputs.conditions.state, 'timedout');
});

test('buoys that answer late join the brief and the verdict; the gap line goes', async t => {
  const {loadDailyFeed, dailyFeed, feedGaps, BUOY_WAIT_MS, verdictLoad, beginVerdictRegion} = await load();
  t.mock.timers.enable({apis: ['setTimeout']});
  beginVerdictRegion(null); dailyFeed.value = null;
  const s = host(), done = loadDailyFeed(ID, s.fetch);
  await settle(); t.mock.timers.tick(BUOY_WAIT_MS); await done;
  s.release(true); await settle();
  assert.ok(dailyFeed.value.sources.live);
  assert.deepEqual(gales(dailyFeed.value), ['Gale Warning']);
  assert.deepEqual(feedGaps.value, []);
  assert.equal(verdictLoad.peek().inputs.conditions.state, 'loaded');
});

test('late buoys of a region the reader has left change nothing', async t => {
  const {loadDailyFeed, dailyFeed, BUOY_WAIT_MS} = await load();
  t.mock.timers.enable({apis: ['setTimeout']});
  const a = host(), first = loadDailyFeed(ID, a.fetch);
  await settle(); t.mock.timers.tick(BUOY_WAIT_MS); await first;
  const b = host(), second = loadDailyFeed(OTHER, b.fetch);
  await settle(); t.mock.timers.tick(BUOY_WAIT_MS); await second;
  a.release(true); await settle();
  assert.equal(dailyFeed.value.region_id, OTHER);
  assert.equal(dailyFeed.value.sources.live, undefined);
});

test('a daily feed that failed still waits for the buoys: they may be all there is', async t => {
  const {loadDailyFeed, dailyFeed, feedGaps, FEED_GAP, BUOY_WAIT_MS} = await load();
  t.mock.timers.enable({apis: ['setTimeout']});
  dailyFeed.value = null;
  const s = host({daily: false}), done = loadDailyFeed(ID, s.fetch);
  await settle(); t.mock.timers.tick(BUOY_WAIT_MS); await settle();
  assert.deepEqual(feedGaps.value, [], 'not said to be unread while the buoys are still being read');
  s.release(true); await done;
  assert.ok(dailyFeed.value.sources.live);
  assert.notDeepEqual(feedGaps.value, [FEED_GAP.both]);
});
