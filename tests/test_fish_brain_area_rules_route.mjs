// Fish Brain wave 2 ar (AGE-2378) through the Worker: GET /api/admin/fish-brain/rules?region=<id> gives the area's
// rules-table readings (server/advisor/fish-brain-area-rules.ts) to the signed-in admin only, private and no-store; signed
// out or signed in without the admin role it reveals no field; an id that is not one of the 21 areas is refused. Offline.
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
const worker = withSessions(deployed);

const ORIGIN = 'https://skippercast.com', ADMIN = 'admin-ar-1', ANGLER = 'user-ar-2';
const ASSETS = {fetch: async () => new Response('<!doctype html><div id="admin-app"></div>', {status: 200, headers: {'Content-Type': 'text/html'}})};
const LIVE = {FLEET_ENABLED: 'true'};
const REQUEST_ID = {'X-Request-Id': '00000000-0000-4000-8000-000000000000'};
const FIELDS = /ar-area-rules|double-check|jurisdiction|surfperch|california-/;

async function get(db, path, owner) {
  const response = await worker.fetch(new Request(ORIGIN + path, {headers: {...REQUEST_ID, ...(owner ? {'x-test-owner': owner} : {})}}), {ASSETS, DB: db, ...LIVE});
  return {status: response.status, cache: response.headers.get('Cache-Control'), text: await response.text()};
}

test('wave 2 ar: the area rules reach the signed-in admin only, private and no-store; other ids are refused', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-13T00:00:00Z');
  sql.prepare(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES('j1','*','california-san-francisco','jacksmelt','Jacksmelt','test','https://example.org','2026-12-01T00:00:00Z','2099-12-31','active','test','2026-12-01T00:00:00Z')`).run();
  const path = '/api/admin/fish-brain/rules?region=bodega-point-reyes';
  for (const owner of [undefined, ANGLER]) {
    const r = await get(db, path, owner);
    assert.ok([401, 404].includes(r.status), `${owner ?? 'signed out'}: ${r.status}`);
    assert.doesNotMatch(r.text, FIELDS);
    assert.match(r.cache ?? '', /no-store/);
  }
  const r = await get(db, path, ADMIN);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.cache, 'private, no-store');
  const b = JSON.parse(r.text);
  assert.deepEqual([b.version, b.label, b.region_id, b.jurisdiction, b.dates.length, b.timezone, b.missing],
    ['ar-area-rules-v4', 'early, unproven', 'bodega-point-reyes', 'california-san-francisco', 2, 'America/Los_Angeles', null]);
  const smelt = {rows: 1, checked: '2026-12-01', days: ['open', 'open']};
  assert.deepEqual(b.targets.find(x => x.target === 'jacksmelt'), {target: 'jacksmelt', ...smelt, ways: {shore: smelt, pier: smelt, boat: smelt, dive_spear: smelt}});
  assert.deepEqual([b.modes.kayak, b.modes.pier, b.modes.spear], ['boat', 'pier', 'dive_spear']);
  assert.deepEqual(b.targets.find(x => x.target === 'rockfish').days, ['double-check', 'double-check'], 'no row: never open');
  for (const bad of ['', '?region=', '?region=nowhere', '?region=constructor', '?region=southern-california']) {
    const x = await get(db, `/api/admin/fish-brain/rules${bad}`, ADMIN);
    assert.equal(x.status, 400, bad);
    assert.equal(x.cache, 'private, no-store');
    assert.match(x.text, /unknown region/);
  }
});
