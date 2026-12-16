import test from 'node:test';
import assert from 'node:assert/strict';
import edition from '../release/rebuild-a/server/edition.mjs';
import {frontDoor} from '../release/rebuild-a/server/worker/front-door.mjs';
import {advisories} from '../release/rebuild-a/server/tools/feeds.mjs';

const {scope, directory} = edition;
const origin = 'https://skippercast.com';
const request = (path, mode = 'navigate', accept = 'text/html') =>
  new Request(new URL(path, origin), {headers: {'Sec-Fetch-Mode': mode, Accept: accept}});

test('only a primary home navigation switches, and a connected guest launch honors undo', async () => {
  const legacy = {fetch: async req => new Response(req.url)};
  for (const entry of ['bridge', 'candidate', 'bridge']) {
    const worker = frontDoor(legacy, edition, entry);
    const original = async req => assert.equal(await (await worker.fetch(req)).text(), req.url);
    for (const mode of ['navigate', 'same-origin']) {
      const home = await worker.fetch(request('/', mode));
      const guest = await worker.fetch(request(scope, mode));
      const switched = entry === 'candidate';
      const redirect = switched ? home : guest;
      assert.equal(redirect.status, 302);
      assert.equal(redirect.headers.get('location'), switched ? scope : '/');
      assert.equal(redirect.headers.get('cache-control'), 'no-store');
      if (switched) assert.match(await guest.text(), /data-guest-only/);
      else assert.equal(await home.text(), origin + '/');
    }
    await original(request('/', 'same-origin', '*/*'));
    await original(request('https://other.example/'));
    await original(request('/?region=morro-bay&port=morro-bay'));
    await original(request('/map?region=southern-california&port=san-diego'));
    await original(request('/report'));
    const shell = await worker.fetch(request(scope, 'same-origin', '*/*'));
    assert.match(shell.headers.get('x-robots-tag'), /noindex/);
    assert.equal(await shell.text(), edition.html);
    const sw = await worker.fetch(request(scope + 'sw.js'));
    assert.equal(sw.headers.get('service-worker-allowed'), scope);
    assert.equal(await sw.text(), edition.sw);
    for (const path of ['member.js', 'api/signin', 'data/unknown.json']) {
      assert.equal((await worker.fetch(request(scope + path))).status, 404);
    }
  }
});

test('the guest client withholds the three-hour rating on an overlap, outage, gap or stale copy', async () => {
  const {assess} = await import(new URL('../release/rebuild-a/client' + scope + 'day.js', import.meta.url));
  const now = Date.UTC(2026, 11, 16, 14) / 1000;
  const start = now + 3600;
  const iso = t => new Date(t * 1000).toISOString();
  const area = directory.areas.find(a => a.region === 'morro-bay');
  const place = directory.ports.find(p => p.id === 'morro-bay');
  const hours = [0, 1, 2].map(i => [start + 3600 * i, 3, 5, 90, 1, 8, 1, 8, 15000]);
  const pack = {id: area.region, saved: now, points: {[place.point]: {windAt: now, seaAt: now, hours}}};
  function read({onset = start + 10800, checked = true, offline = false} = {}) {
    const zones = area.zones.map(zone => advisories({
      id: 'alerts-' + zone, status: checked ? 'ok' : 'unavailable', kind: 'advisory', checked_at: iso(now),
      data: {alerts: zone === 'PZZ670' ? [{event: 'Gale Warning', onset: iso(onset),
        ends: iso(start + 14400), expires: iso(start + 3600)}] : []},
    }, zone, now));
    return assess({area, place, pack: {...pack, zones}, now, mode: 'Boat', offline}, start, 3);
  }
  assert.equal(read().comfort, 10);
  const warning = read({onset: start + 10799});
  assert.match(warning.reason, /Gale Warning/);
  assert.equal(warning.comfort, null);
  assert.equal(read({checked: false}).comfort, null);
  assert.equal(read({offline: true}).comfort, null);
  hours[1][4] = null;
  assert.equal(read().comfort, null);
  hours[1][4] = 1;
  assert.equal(read().comfort, 10);
  pack.saved = now - 18 * 3600 - 1;
  assert.equal(read().comfort, null);
});
