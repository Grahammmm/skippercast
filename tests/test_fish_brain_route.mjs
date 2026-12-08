// Fish Brain FB01's private card through the Worker (specs 014 FB01, AGE-1996): GET /api/admin/fish-brain/today and
// /admin.html#fish-brain answer only the signed-in admin, as the live site runs today (FLEET_ENABLED on, the Text Advisor
// off), and the card is never shared-cacheable. Signed out or signed in without the admin role, page and API reveal no
// card field. The card's decisions themselves are in tests/test_advisor_score.mjs (Fish Brain FB01).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {withSessions} from './fixtures/test-sessions.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS ??= {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT ??= read('../deployments/production.json');
globalThis.SHELLS ??= {'/': '/index.0123456789.html', '/admin.html': '/admin.0123456789.html'};
globalThis.BUILD_ID ??= 'build-test';
const {default: deployed} = await import('../server/index.ts');
const {fishBrainDeps} = await import('../server/advisor/fish-brain.ts');
const worker = withSessions(deployed);

const ORIGIN = 'https://skippercast.com', ADMIN = 'admin-fb-1', ANGLER = 'user-fb-2';
const ASSETS = {fetch: async () => new Response('<!doctype html><div id="admin-app"></div>', {status: 200, headers: {'Content-Type': 'text/html'}})};
const LIVE = {FLEET_ENABLED: 'true'};   // production today: fleet on, advisor dark
const CARD_FIELDS = /decision|early, unproven|port_name|where|reasons/;

function setup() {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, '2026-12-08T00:00:00Z');
  return db;
}
async function get(db, path, {owner, extra = LIVE} = {}) {
  const response = await worker.fetch(new Request(ORIGIN + path, {headers: owner ? {'x-test-owner': owner} : {}}), {ASSETS, DB: db, ...extra});
  return {status: response.status, cache: response.headers.get('Cache-Control'), text: await response.text()};
}

let saved;
test.before(() => { saved = {...fishBrainDeps}; fishBrainDeps.feeds = async () => { throw Error('offline'); }; });
test.after(() => { Object.assign(fishBrainDeps, saved); delete fishBrainDeps.feeds; });

test('Fish Brain FB01: signed out or not an admin, the API and the page reveal nothing; the admin gets a private, no-store card', {skip: sqliteUnavailable || false}, async () => {
  const db = setup();
  for (const [who, owner] of [['signed out', undefined], ['signed in, not an admin', ANGLER]]) {
    for (const path of ['/api/admin/fish-brain/today', '/api/admin/fish-brain/today?port=port-san-luis', '/admin.html']) {
      const r = await get(db, path, {owner});
      assert.ok([401, 404].includes(r.status), `${who} ${path}: ${r.status}`);
      assert.doesNotMatch(r.text, CARD_FIELDS, `${who} ${path}`);
      assert.match(r.cache ?? '', /no-store/, `${who} ${path}`);
    }
  }
  const r = await get(db, '/api/admin/fish-brain/today?port=port-san-luis', {owner: ADMIN});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.cache, 'private, no-store', 'never shared-cacheable');
  const card = JSON.parse(r.text);
  // The feeds are unreachable here: the real veto with its reason, no place.
  assert.deepEqual([card.label, card.port, card.decision, card.reasons[0], card.where], ['early, unproven', 'port-san-luis', 'cannot-recommend', 'forecast not usable', null]);
  assert.equal((await get(db, '/api/admin/fish-brain/today', {owner: ADMIN})).status, 200, 'Morro Bay by default');
  assert.equal((await get(db, '/api/admin/fish-brain/today?port=monterey', {owner: ADMIN})).status, 400);
  assert.equal((await get(db, '/admin.html', {owner: ADMIN})).status, 200, 'the admin page opens for the admin');
  // With the advisor and the fleet both off the admin is closed, card included.
  const off = await get(db, '/api/admin/fish-brain/today', {owner: ADMIN, extra: {}});
  assert.equal(off.status, 404);
  assert.doesNotMatch(off.text, CARD_FIELDS);
});
