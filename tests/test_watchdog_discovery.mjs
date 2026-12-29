// The hourly feed check the Worker starts on GitHub (server/watchdog.ts), and that nothing else is started there.
// Offline: fetch is replaced and restored in every case; the stub never reaches a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {useBucket} from '../server/feeds.ts';
import {startHourlyCheck} from '../server/watchdog.ts';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../server/index.ts');

const TOKEN = 'fake-token-sentinel-7731', BODY = 'upstream-body-sentinel-5521';
const API = 'https://api.github.com/repos/Grahammmm/skippercast';
/** Run fn with a fetch that accepts every POST and expects nothing else; returns the request log. */
async function withFetch(fn) {
  const real = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = `${init.method || 'GET'} ${String(url).replace(API, '')}`;
    calls.push(call);
    if (init.method !== 'POST') throw Error('unexpected request ' + call);
    return new Response(null, {status: 204});
  };
  try { return await fn(calls); } finally { globalThis.fetch = real; }
}

const FULL_HOUR = Date.parse('2026-12-22T14:00:00Z'), HOURLY = 'POST /actions/workflows/feed-freshness.yml/dispatches';

test('hourly_check_starts_on_the_first_cron_of_an_hour_only', async () => {
  await withFetch(async calls => {
    for (const minutes of [15, 30, 45]) assert.equal(await startHourlyCheck({GITHUB_TOKEN: TOKEN}, FULL_HOUR + minutes * 60000), 'none');
    assert.equal(await startHourlyCheck({GITHUB_TOKEN: TOKEN}), 'none');
    assert.equal(await startHourlyCheck({}, FULL_HOUR), 'no-token');
    assert.deepEqual(calls, []);
    assert.equal(await startHourlyCheck({GITHUB_TOKEN: TOKEN}, FULL_HOUR), 'started');
    assert.deepEqual(calls, [HOURLY]);
  });
});

test('a_refused_hourly_check_fails_the_cron_run', async () => {
  const {log, error, warn} = console, lines = [];
  const FEEDS = {async get(key) {
    if (key !== 'conditions/latest.json') return null;
    return {size: 1, httpEtag: '"e"', body: new Blob(['{}']).stream(), json: async () => ({completed_at: '2026-12-21T00:00:00Z'})};
  }};
  const cron = () => worker.scheduled({cron: '*/15 * * * *', scheduledTime: FULL_HOUR}, {FEEDS, GITHUB_TOKEN: TOKEN}, {waitUntil() {}});
  console.log = console.error = console.warn = (...a) => lines.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '));
  try {
    await withFetch(async calls => {
      await cron();   // GitHub accepts it: the run passes, and a feed two days old starts no build
      assert.deepEqual(calls, [HOURLY]);
      const accepted = globalThis.fetch;
      globalThis.fetch = async () => new Response(BODY, {status: 403});
      try { await assert.rejects(cron(), /cron run failed/); } finally { globalThis.fetch = accepted; }
    });
  } finally { Object.assign(console, {log, error, warn}); useBucket({}); }
  assert.match(lines.join('\n'), /Cron hourly feed check failed.*refused: 403/);
  assert.doesNotMatch(lines.join('\n'), new RegExp(`${TOKEN}|${BODY}`));
});
