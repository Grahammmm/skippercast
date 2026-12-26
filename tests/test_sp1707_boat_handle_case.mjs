// SP-17-v1 / SP1707-BOAT-HANDLE-CASE: full real Worker/page, synthetic in-memory DB.
import './fixtures/sp1707_boat_handle_case/offline-preload.mjs';
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const globals = ['REGIONS', 'DEPLOYMENT', 'SHELLS', 'BUILD_ID', 'ADVISOR_ASSETS', 'caches'];
const previous = globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
// Same real manifest shapes as the unchanged advisor page suite; no feeds are needed.
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json'), 'southern-california': read('../regions/southern-california/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = '0123456789';
globalThis.ADVISOR_ASSETS = {};
delete globalThis.caches;
const {advisorDatabase, sayYes, sqliteUnavailable} = await import('./_advisor_d1.mjs');
if (sqliteUnavailable) throw new Error(sqliteUnavailable); // Missing runtime is failure, never skip.
const {pagesDeps} = await import('../server/routes/advisor.ts');
const oldDeps = {...pagesDeps};
const NOW = Date.parse('2026-09-28T19:00:00Z');
pagesDeps.clock = () => NOW;
pagesDeps.feeds = async () => { throw new Error('SP1707_UNEXPECTED_FEED'); };
const {default: worker} = await import('../server/index.ts');
const fixture = read('./fixtures/sp1707_boat_handle_case/boat.json');
const blockedBinding = new Proxy({}, {get() { throw new Error('SP1707_LIVE_BINDING'); }});
// AGE-7726: a boat page first reads the copy of the do-not-collect list. That one read is empty; any other use of the bucket is refused.
const listOnly = new Proxy({}, {get(_, name) {
  if (name !== 'get') throw new Error('SP1707_LIVE_BINDING');
  return async key => { if (key !== 'fleet/do-not-collect.json') throw new Error('SP1707_LIVE_BINDING'); return null; };
}});

after(() => {
  assert.deepEqual(globalThis.SP1707_OFFLINE.attempts, [], 'no external or model I/O');
  for (const key of Object.keys(pagesDeps)) delete pagesDeps[key];
  Object.assign(pagesDeps, oldDeps);
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
});

function seed(overrides = {}, details = false) {
  assert.equal(globalThis.fetch.sp1707Offline, true, 'pre-import network sentinel installed');
  const {sql, db} = advisorDatabase(); // Existing adapter applies every real committed migration.
  const row = {...fixture, ...overrides};
  const fields = ['id', 'slug', 'name', 'landing', 'port', 'region', 'instagram', 'booking_url', 'phone_public', 'status', 'verified_at', 'created_at', 'updated_at'];
  sql.prepare(`INSERT INTO advisor_boats (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`).run(...fields.map(key => row[key]));
  sayYes(sql, row.id);   // K-17: no page without the owner's written yes
  if (details) {
    sql.prepare(`INSERT INTO advisor_reports(id,boat_id,region,port,report_date,trip_type,anglers,counts_json,source,status,verified,version,published_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('sp1707-report', row.id, row.region, row.port, '2026-09-27', 'full-day', 22,
      JSON.stringify([{label: 'lingcod', species_key: 'lingcod', kept: 12, released: 2}]), 'count-text', 'published', 1, 2, row.created_at, row.created_at, row.updated_at);
    for (const [id, state] of [['sp1707-approved', 'approved'], ['sp1707-posted', 'posted'], ['sp1707-private', 'private']]) {
      sql.prepare(`INSERT INTO advisor_media(id,contact_id,boat_id,kind,mime,bytes,r2_key,sha256,exif_stripped,publish_state,credit,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'sp1707-contact', row.id, 'image', 'image/jpeg', 100, `advisor/media/sp1707/${id}.jpg`, 'synthetic', 1, state, 'Example <credit>', row.created_at);
    }
  }
  return {sql, db};
}
async function page(overrides = {}, {details = false, language = 'en', enabled = true} = {}) {
  const {sql, db} = seed(overrides, details);
  try {
    // No ambient credentials or persistent bindings: only this synthetic D1 is usable.
    const env = {DB: db, TEXT_ADVISOR_ENABLED: String(enabled), FLEET_ENABLED: 'true',
      AI: blockedBinding, ADVISOR_MEDIA: listOnly, ADVISOR_QUEUE: blockedBinding,
      ASSETS: blockedBinding, ANALYTICS: blockedBinding};
    const response = await worker.fetch(new Request(`https://skippercast.com/boats/${fixture.slug}${language === 'es' ? '?lang=es' : ''}`), env);
    return {status: response.status, headers: response.headers, html: await response.text()};
  } finally { sql.close(); }
}

// K-26: the page shows the registry's facts only. What a captain texted us (handle, landing, booking link, phone, reports, photos) is not on it.
test('no handle, valid or not, and nothing else he texted us reaches the page, in either language', async () => {
  const typed = {booking_url: 'https://example.com/book', phone_public: '+180****0188'};
  for (const language of ['en', 'es']) {
    const none = await page({...typed, instagram: null}, {details: true, language});
    assert.equal(none.status, 200);
    for (const value of ['instagram.com', 'tel:', 'example.com/book', fixture.landing, 'sp1707-report', '/media/', '12 lingcod', 'Sep 27']) assert.ok(!none.html.includes(value), value);
    for (const instagram of [fixture.instagram, ...fixture.valid_handles, ...fixture.invalid_handles])
      assert.equal((await page({...typed, instagram}, {details: true, language})).html, none.html, 'the page is the same whatever the handle');
  }
});

test('a pending, a rejected and a switched-off boat have no page', async () => {
  for (const [row, options] of [[{status: 'pending'}, {}], [{status: 'rejected'}, {}], [{}, {enabled: false}]]) {
    const result = await page(row, options);
    assert.equal(result.status, 404);
    assert.ok(!result.html.includes('instagram.com'));
  }
});
