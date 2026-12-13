// Fish Brain wave 2 rs (AGE-2378) through the Worker: GET /api/admin/fish-brain/door?region=<id> carries the area's sea
// block (server/advisor/fish-brain-sea.ts) for the signed-in admin only, private and no-store; signed out or signed in
// without the admin role the door reveals no sea field. The feeds are unreachable here, so the block says why it has no
// call. The calls themselves are in tests/test_fish_brain_region_sea.mjs. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {withSessions} from './fixtures/test-sessions.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS ??= {'morro-bay': read('../regions/morro-bay/region.json'), 'bodega-point-reyes': read('../regions/bodega-point-reyes/region.json')};
globalThis.DEPLOYMENT ??= read('../deployments/production.json');
globalThis.SHELLS ??= {'/': '/index.0123456789.html', '/admin.html': '/admin.0123456789.html'};
globalThis.BUILD_ID ??= 'build-test';
const {default: deployed} = await import('../server/index.ts');
const {fishBrainDeps} = await import('../server/advisor/fish-brain.ts');
const worker = withSessions(deployed);

const ORIGIN = 'https://skippercast.com', ADMIN = 'admin-rs-1', ANGLER = 'user-rs-2';
const ASSETS = {fetch: async () => new Response('<!doctype html><div id="admin-app"></div>', {status: 200, headers: {'Content-Type': 'text/html'}})};
const LIVE = {FLEET_ENABLED: 'true'};
const REQUEST_ID = {'X-Request-Id': '00000000-0000-4000-8000-000000000000'};
const SEA_FIELDS = /rs-region-sea|departures|Bodega Bay|bodega-nearshore|captain-decides|small_boat/;

async function get(db, path, owner) {
  const response = await worker.fetch(new Request(ORIGIN + path, {headers: {...REQUEST_ID, ...(owner ? {'x-test-owner': owner} : {})}}), {ASSETS, DB: db, ...LIVE});
  return {status: response.status, cache: response.headers.get('Cache-Control'), text: await response.text()};
}

let saved;
test.before(() => { saved = {...fishBrainDeps}; fishBrainDeps.feeds = async () => { throw Error('offline'); }; });
test.after(() => { Object.assign(fishBrainDeps, saved); delete fishBrainDeps.feeds; });

test('wave 2 rs: the door\'s sea block reaches the signed-in admin only, private and no-store', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-13T00:00:00Z');
  const path = '/api/admin/fish-brain/door?region=bodega-point-reyes';
  for (const owner of [undefined, ANGLER]) {
    const r = await get(db, path, owner);
    assert.ok([401, 404].includes(r.status), `${owner ?? 'signed out'}: ${r.status}`);
    assert.doesNotMatch(r.text, SEA_FIELDS);
    assert.match(r.cache ?? '', /no-store/);
  }
  const r = await get(db, path, ADMIN);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.cache, 'private, no-store');
  const {sea} = JSON.parse(r.text);
  assert.deepEqual([sea.version, sea.label, sea.departures.map(d => [d.from, d.point.id])], ['rs-region-sea-v1', 'early, unproven', [['Bodega Bay', 'bodega-nearshore']]]);
  assert.match(sea.missing, /no readable forecast feed for Bodega Bay to Point Reyes/);
  assert.deepEqual(sea.departures[0].calls.small_boat, [], 'no feed, no call');
});
