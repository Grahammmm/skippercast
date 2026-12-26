// AGE-3645: settle fresh and missing evidence independently, without real network or elapsed-time sleeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {main as showStatus} from '../dist/status-page.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const stamp = '2026-12-12T19:45:00Z';
const feed = {published_at: stamp, sources: {buoy: {id: 'buoy', kind: 'observation', status: 'ok', max_age_hours: 2, last_success_at: stamp, checked_at: stamp}}};
const index = {regions: [{id: 'morro-bay', name: 'Morro Bay'}, {id: 'south', name: 'South'}]};
const json = body => ({ok: true, json: async () => body});

for (const stalled of ['daily headers', 'region body']) {
  test('status keeps the other buoys and ignores late ' + stalled, async t => {
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-12T20:00:00Z')});
    t.mock.method(performance, 'now', () => Date.now());
    const late = Promise.withResolvers(), hosts = {}, seen = [];
    const prior = globalThis.document;
    globalThis.document = {documentElement: {lang: 'en'}, getElementById: id => (hosts[id] ??= {innerHTML: 'pending'})};
    t.after(() => { if (prior === undefined) delete globalThis.document; else globalThis.document = prior; });
    let held;
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      seen.push(url);
      if (url === '/regions/index.json') {
        if (stalled === 'region body') await new Promise(resolve => setTimeout(resolve, 5000));
        return json(index);
      }
      if (stalled === 'daily headers' && url === '/feeds/data/latest.json') {
        held = opts.signal;
        return late.promise; // deliberately ignores abort
      }
      if (stalled === 'region body' && url.endsWith('/south/latest.json')) {
        held = opts.signal;
        return {ok: true, json: () => late.promise};
      }
      return json(feed);
    });
    const rendered = showStatus();
    await tick();
    t.mock.timers.tick(5000);
    await tick();
    assert.ok(seen.includes('/feeds/conditions/regions/morro-bay/latest.json'), 'a slow daily feed must not delay regional reads');
    t.mock.timers.tick(14999);
    await tick();
    assert.equal(hosts['status-rows']?.innerHTML ?? 'pending', 'pending');
    t.mock.timers.tick(1);
    await tick();
    assert.equal(held?.aborted, true);
    const html = hosts['status-rows'].innerHTML;
    assert.match(html, /status-ok"><th scope="row">Buoys: Morro Bay/);
    assert.match(html, stalled === 'region body' ? /status-unavailable"><th scope="row">Buoys: South/ : /status-unavailable"><th scope="row">Daily evidence feed/);
    assert.match(hosts['status-checked'].textContent, / UTC$/);
    late.resolve(stalled === 'region body' ? feed : json(feed));
    await rendered;
    await tick();
    assert.equal(hosts['status-rows'].innerHTML, html);
    assert.equal(seen.length, new Set(seen).size);
  });
}

test('a stalled score body cannot present any scores or change the result after timeout', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const late = Promise.withResolvers(), host = {innerHTML: 'pending'};
  const prior = globalThis.document;
  globalThis.document = {documentElement: {lang: 'en'}, getElementById: id => id === 'skill-rows' ? host : null};
  t.after(() => { if (prior === undefined) delete globalThis.document; else globalThis.document = prior; });
  t.mock.method(globalThis, 'fetch', async url => url === '/regions/index.json' ? json(index) : {ok: true, json: () => late.promise});
  await import('../dist/skill-page.js?stalled');
  await tick();
  assert.equal(host.innerHTML, 'pending');
  t.mock.timers.tick(20_000);
  await tick();
  const settled = host.innerHTML;
  assert.match(settled, /The scorecard could not be read. No scores are shown/);
  late.resolve(JSON.parse(readFileSync(new URL('../dist/data/forecast-skill.json', import.meta.url))));
  await tick();
  assert.equal(host.innerHTML, settled);
});

test('a missing module still offers a usable source without promising a running check', () => {
  for (const [name, path] of [['status', '/report'], ['skill', '/data/forecast-skill.json']]) {
    const html = readFileSync(new URL('../dist/' + name + '.html', import.meta.url), 'utf8');
    const initial = html.split('id="' + name + '-rows">')[1].split('</div>')[0];
    assert.ok(initial.includes('href="' + path + '"'));
    assert.match(initial, /<p hidden data-i18n="(?:skill|status)\.loading"/);
  }
});
