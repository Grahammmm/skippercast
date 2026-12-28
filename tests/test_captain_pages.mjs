// K-26: the page a captain sees before he says yes or no. Contract: no boat has a public page without its owner's written yes on
// record; an admin can show the draft; "fix or remove" makes a task due in 24 hours, and "remove" takes the page down at once.
// The real Worker app and migrations, an in-memory database, made-up boats, example.com addresses and a set clock. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {planningWeather} from './_port_weather.mjs';
import {withSessions} from './fixtures/test-sessions.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html', '/admin.html': '/admin.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: deployed} = await import('../server/index.ts');
const {pagesDeps} = await import('../server/routes/advisor.ts');
const {eraseCron, eraseVessel, legalDemand, previewErase} = await import('../server/fleet/erase.ts');
const {applyRegistry, validateRegistry} = await import('../server/fleet/registry.ts');
const {TOOL_BY_NAME} = await import('../server/advisor/tools/index.ts');
const {draftActions} = await import('../server/advisor/intake/reports.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const {boatOwnerText} = await import('../server/advisor/admin/decisions.ts').then(m => m, () => ({}));
const {openBoatLinks} = await import('../server/fleet/published.ts').then(m => m, () => ({}));
const worker = withSessions(deployed);

const ORIGIN = 'https://skippercast.com', ADMIN = 'admin-fleet-1', MEMBER = 'member-1', HOUR = 3600e3;
const NOW = Date.parse('2026-09-28T19:00:00Z');   // noon in Morro Bay, on the feed fixtures' day
const T0 = '2026-09-01T00:00:00.000Z', OP = 'operator-example-0001';
const A = {id: 'a'.repeat(32), slug: 'sea-example', name: 'Sea Example'}, B = {id: 'b'.repeat(32), slug: 'blue-example', name: 'Blue Example'};
const YES = {consent_status: 'content-sharing', consent_scope: ['profile'], consent_boats: [A.id], consent_note: 'Signed at the dock (synthetic).', written_on: '2026-09-20', written_how: 'signed paper'};
const book = b => `https://book.example.com/${b.slug}?trip=1`;

const {intel: INTEL, deps} = planningWeather(NOW), DAILY = await deps.feeds('daily');
let daily = DAILY;
pagesDeps.feeds = async url => { if (/intelligence\.json$/.test(url)) return INTEL; if (/latest\.json$/.test(url)) return daily; throw Error('no fixture'); };

const insert = (sql, table, row) => sql.prepare(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
let n = 0;
const fact = (sql, b, field, value, more = {}) => insert(sql, 'fleet_vessel_facts', {id: String(++n).padStart(32, '0'), vessel_id: b.id, field, value_json: JSON.stringify(value), value_key: String(n), source_id: 'site', source_url: 'https://landing.example.com/fleet',
  method: 'page', confidence: 0.9, rights: 'facts-only', retrieved_at: T0, first_seen_at: T0, last_seen_at: T0, ...more});
function boat(sql, b, more = {}) {
  insert(sql, 'fleet_vessels', {id: b.id, region: 'CA', slug: b.slug, name: b.name, name_norm: b.name.toUpperCase().replace(' ', ''), operator_id: OP, port_id: 'morro-bay', vessel_class: 'six-pack', length_ft: 42, passengers_max: 24, booking_url: book(b),
    status: 'active', profile_status: 'listed', first_seen_at: T0, last_seen_at: T0, created_at: T0, updated_at: T0, ...more});
  fact(sql, b, 'length_ft', 42); fact(sql, b, 'passengers_max', 24); fact(sql, b, 'landing', 'Pier Example Landing'); fact(sql, b, 'booking_url', book(b));
}
/** The paper with this owner's yes names these boats. */
const named = (sql, ...boats) => { for (const b of boats) sql.prepare('UPDATE fleet_vessels SET page_yes_operator_id=? WHERE id=?').run(OP, b.id); };
/** What we know of a boat and must never stand on its page. */
function secrets(sql, b) {
  fact(sql, b, 'reputation.google_rating', 4.7, {source_url: 'https://www.google.com/maps/place/?q=place_id:example', rights: 'api-terms', retrieved_at: '2026-09-27T00:00:00.000Z'});
  const price = fact(sql, b, 'trip_types[].price_usd', 145) && String(n).padStart(32, '0');
  insert(sql, 'fleet_offerings', {id: 'offer-1', vessel_id: b.id, name: 'Full day rockfish', trip_type: 'full-day', price_cents: 14500, status: 'active', source_fact_ids_json: JSON.stringify([price]), updated_at: T0});
  insert(sql, 'fleet_trips', {id: 'trip-1', region: 'CA', vessel_id: b.id, mmsi: '999123456', departed_at: '2026-09-27T13:00:00.000Z', local_date: '2026-09-27', season: '2026', source: 'aisstream', rights: 'internal-only', classifier_version: '1', computed_at: T0});
  insert(sql, 'advisor_boats', {id: 'adv-1', slug: 'sea-example-text', name: b.name, landing: 'Self-written Landing', port: 'morro-bay', region: 'morro-bay', status: 'verified', booking_url: 'https://elsewhere.example.com/', fleet_vessel_id: b.id, created_at: T0, updated_at: T0});
  insert(sql, 'advisor_reports', {id: 'report-1', boat_id: 'adv-1', region: 'morro-bay', port: 'morro-bay', report_date: '2026-09-27', counts_json: JSON.stringify([{label: 'vermilion', species_key: 'rockfish', kept: 45, released: null}]), source: 'text', status: 'published', verified: 1, published_at: T0, created_at: T0, updated_at: T0});
  insert(sql, 'advisor_media', {id: 'media-1', contact_id: 'contact-1', boat_id: 'adv-1', kind: 'image', mime: 'image/jpeg', bytes: 1, r2_key: 'advisor/media/contact-1/media-1.jpg', sha256: 'x', exif_stripped: 1, publish_state: 'approved', credit: 'A customer', created_at: T0});
}
const SECRETS = ['4.7', '$145', 'Full day', '999123456', 'Sep 27', '2026-09-27', 'vermilion', '45 ', 'media-1', 'A customer', 'Self-written', 'elsewhere.example.com', 'Six-pack'];
const VERDICTS = /\b(?:within|above|good|great|safe|go|skip|maybe|nice|bumpy|rough|comfort|score|manageable)\b|\/10|out of 5/i;

function setup(t, {yes = true} = {}) {
  t.mock.timers.enable({apis: ['Date'], now: NOW});
  delete globalThis.caches; daily = DAILY;
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  insert(sql, 'users', {id: ADMIN, created_at: T0, role: 'admin'});
  insert(sql, 'users', {id: MEMBER, created_at: T0});
  insert(sql, 'fleet_operators', {id: OP, region: 'CA', slug: 'example-charters', name: 'Example Charters', created_at: T0, updated_at: T0,
    ...(yes ? {consent_status: 'content-sharing', consent_scope_json: JSON.stringify({scope: ['profile'], note: 'Signed (synthetic).', written_on: '2026-09-01', written_how: 'letter'}), consent_recorded_at: T0, consent_recorded_by: ADMIN} : {})});
  boat(sql, A);
  if (yes) named(sql, A);
  const env = {DB: db, FLEET_ENABLED: 'true', TEXT_ADVISOR_ENABLED: 'true', PUBLIC_PAGES_ENABLED: 'true', ASSETS: {fetch: async request => new Response('asset ' + new URL(request.url).pathname.replace(/[ab]{32}/, 'ID'), {status: 404})}};
  const send = (method, path, {who = null, json, form, headers = {}, ip = '192.0.2.1', cf} = {}) => {
    const request = new Request(ORIGIN + path, {method, headers: {'cf-connecting-ip': ip, ...(who ? {'x-test-owner': who} : {}), ...(method === 'GET' ? {} : {Origin: ORIGIN}),
      ...(json ? {'Content-Type': 'application/json'} : form ? {'Content-Type': 'application/x-www-form-urlencoded'} : {}), ...headers}, ...(json ? {body: JSON.stringify(json)} : form ? {body: new URLSearchParams(form).toString()} : {})});
    if (cf) Object.defineProperty(request, 'cf', {value: cf});
    return worker.fetch(request, env);
  };
  const get = (path, who, more) => send('GET', path, {who, ...more});
  const status = async (path, who) => (await get(path, who)).status;
  const admin = async (method, path, json) => { const r = await send(method, '/api/admin/fleet/' + path, {who: ADMIN, json}); return {status: r.status, body: await r.json()}; };
  const requests = async () => (await admin('GET', 'page-requests')).body.requests;
  return {sql, db, env, send, get, status, admin, requests, fix: (form, more) => send('POST', `/boats/${A.slug}/fix`, {form, ...more})};
}
const visible = page => page.slice(page.indexOf('<main'), page.indexOf('</main>')).replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
/** Every public way to a boat: its page, its form, its link and the sitemap. */
async function ways({get, status}, b = A) {
  return {page: await status(`/boats/${b.slug}`), form: await status(`/boats/${b.slug}/fix`), link: await status(`/go/${b.slug}?t=booking&p=profile`), sitemap: (await (await get('/sitemap-advisor.xml')).text()).includes(`/boats/${b.slug}<`)};
}
const OUT = {page: 404, form: 404, link: 404, sitemap: false}, SHOWN = {page: 200, form: 200, link: 302, sitemap: true};

// ---- 1. the written yes ------------------------------------------------------------------
dbTest('spec check 1: a captain page can\'t publish without a stored written yes: its day, who recorded it, and that it covers a page', async t => {
  const s = setup(t, {yes: false}), path = `operators/${OP}`;
  assert.deepEqual(await ways(s), OUT, 'nothing on record');
  const wrong = {
    'no day': {written_on: undefined}, 'an empty day': {written_on: ''}, 'no such day': {written_on: '2026-02-30'}, 'not a day': {written_on: 'yesterday'}, 'a day with a time': {written_on: '2026-09-20T10:00:00Z'},
    'tomorrow': {written_on: '2026-09-29'}, 'not how': {written_how: undefined}, 'by phone': {written_how: 'phone'}, 'no note': {consent_note: ' '}, 'no boat named': {consent_boats: undefined}, 'an empty list of boats': {consent_boats: []}, 'a boat that is not his': {consent_boats: [A.id, B.id]}, 'the same boat twice': {consent_boats: [A.id, A.id]}, 'boats that are no list': {consent_boats: A.id}, 'a status that is no yes': {consent_status: 'contacted'}, 'declined': {consent_status: 'declined'},
  };
  for (const [why, part] of Object.entries(wrong)) {
    const r = await s.admin('POST', path, {...YES, ...part});
    assert.equal(r.status, 400, why); assert.ok(r.body.error, why);
  }
  assert.equal((await s.admin('POST', path, {consent_status: 'content-sharing', consent_scope: ['photos'], consent_note: 'By phone, for photos (synthetic).'})).status, 200, 'a yes by phone is still a note');
  assert.deepEqual(await ways(s), OUT, 'by phone');
  assert.equal((await s.admin('POST', path, {...YES, consent_scope: ['photos'], consent_boats: undefined})).status, 200);
  assert.deepEqual(await ways(s), OUT, 'in writing, but not for a page');
  const saved = await s.admin('POST', path, YES);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.operator.consent_scope, {scope: ['profile'], note: YES.consent_note, written_on: '2026-09-20', written_how: 'signed paper'});
  assert.equal(saved.body.operator.consent_recorded_by, ADMIN);
  assert.match(saved.body.outreach.map(o => o.body).join('\n'), /in writing on 2026-09-20 \(signed paper\)/);
  assert.deepEqual(await ways(s), SHOWN);
  // Each part of the record is needed, whoever wrote the row.
  const good = {...s.sql.prepare('SELECT * FROM fleet_operators').get()}, scope = JSON.parse(good.consent_scope_json);
  const set = (column, value) => s.sql.prepare(`UPDATE fleet_operators SET ${column}=?`).run(value);
  for (const [column, value] of [['consent_recorded_by', null], ['consent_recorded_by', ''], ['consent_recorded_by', '  '], ['consent_recorded_at', null], ['consent_recorded_at', ''], ['consent_recorded_at', 'soon'], ['consent_recorded_at', '2026-99-99T00:00:00.000Z'], ['consent_status', 'contacted'], ['consent_revoked_at', T0], ['consent_scope_json', null], ['consent_scope_json', '{"scope":["profile"'],
    ...[{written_on: undefined}, {written_on: '2026-02-30'}, {written_on: '2026-09-29'}, {written_on: 20260920}, {written_how: undefined}, {written_how: 'phone'}, {scope: ['photos']}, {scope: 'profile'}, {scope: {a: 'profile'}}, {scope: undefined}].map(part => ['consent_scope_json', JSON.stringify({...scope, ...part})])]) {
    set(column, value);
    assert.deepEqual(await ways(s), OUT, `${column} ${value}`);
    set(column, good[column]);
  }
  assert.equal(await s.status(`/boats/${A.slug}`), 200, 'control: the whole record');
});

dbTest('today counts in the harbor\'s time, and another change of the record keeps the written yes', async t => {
  const s = setup(t, {yes: false}), path = `operators/${OP}`;
  t.mock.timers.setTime(Date.parse('2026-09-29T03:00:00Z'));   // 8 pm on the 28th in Morro Bay
  assert.equal((await s.admin('POST', path, {...YES, written_on: '2026-09-29'})).status, 400);
  assert.equal((await s.admin('POST', path, {...YES, written_on: '2026-09-28'})).status, 200);
  const partner = await s.admin('POST', path, {consent_status: 'partner', consent_note: 'Now a partner (synthetic).'});
  assert.equal(partner.body.operator.consent_scope?.written_on, '2026-09-28', JSON.stringify(partner.body));
  assert.equal(await s.status(`/boats/${A.slug}`), 200);
  const no = await s.admin('POST', path, {consent_status: 'declined', consent_note: 'Said no (synthetic).'});
  assert.equal(no.status, 200); assert.deepEqual(no.body.operator.consent_scope.scope, []);
  assert.deepEqual(await ways(s), OUT);
});

dbTest('a yes that is taken back works from the next request on: page, form, link, sitemap, picture and every cache', async t => {
  const s = setup(t), store = new Map();
  secrets(s.sql, A);
  globalThis.caches = {default: {match: async r => store.get(r.url)?.clone(), put: async (r, response) => { store.set(r.url, response.clone()); }}};
  t.after(() => { delete globalThis.caches; });
  s.env.ADVISOR_MEDIA = {get: async key => key === 'fleet/do-not-collect.json' ? null : {body: 'x', size: 1}, head: async () => null, put: async () => ({})};
  const both = async () => [await s.status('/boats/sea-example-text'), await s.status(`/boats/${A.slug}`), await s.status(`/go/${A.slug}?t=booking`), await s.status('/media/media-1.jpg'), (await (await s.get('/sitemap-advisor.xml')).text()).includes('/boats/')];
  for (let i = 0; i < 2; i++) assert.deepEqual(await both(), [200, 200, 302, 200, true]);
  assert.ok(![...store.keys()].some(k => k.includes('/boats/')), 'no cache keeps a boat page');
  assert.equal((await s.get(`/boats/${A.slug}`)).headers.get('Cache-Control'), 'no-store');
  t.mock.timers.setTime(NOW + 1000);
  assert.equal((await s.admin('POST', `operators/${OP}`, {revoke_consent: true, consent_note: 'He phoned (synthetic).'})).status, 200);
  assert.deepEqual(await both(), [404, 404, 404, 404, false]);
  // Only a new written yes brings the page back.
  assert.equal((await s.admin('POST', `operators/${OP}`, {consent_status: 'partner', consent_note: 'By phone (synthetic).'})).status, 400);
  assert.deepEqual(await both(), [404, 404, 404, 404, false]);
});

// ---- 2 and 3. the draft, and what is on a page --------------------------------------------
dbTest('spec check 3: the page shows numbers and a booking link with counted taps, no verdict, trip, catch or fare tied to a date', async t => {
  const s = setup(t);
  secrets(s.sql, A);
  for (const path of [`/boats/${A.slug}`, '/boats/sea-example-text', `/boats/${A.slug}?lang=es`]) {
    const page = await (await s.get(path)).text(), text = visible(page);
    for (const secret of SECRETS) assert.ok(!text.includes(secret), `${path}: ${secret}`);
    assert.doesNotMatch(page, /media-1|elsewhere\.example|book\.example/);
    if (!path.includes('lang')) {
      assert.doesNotMatch(text, VERDICTS, path);
      for (const shown of ['Sea Example', 'Pier Example Landing, Morro Bay', '42 ft long', 'Up to 24 passengers', 'Forecast numbers for Morro Bay', 'Official warnings', 'Fix or remove']) assert.ok(text.includes(shown), `${path}: ${shown} in ${text}`);
      assert.match(text, /Wind \d+(–\d+)? kt/); assert.match(text, /Swell \d+(\.\d+)?(–\d+(\.\d+)?)? ft · longest period \d+ s/);
      assert.match(text, /NOAA wind and swell\. Peak gusts and combined seas use the higher of two forecasts and may come from different hours\./);
    }
    assert.match(page, /href="\/go\/sea-example\?t=booking&amp;p=profile"/);
  }
  assert.equal((await s.get(`/go/${A.slug}?t=booking&p=profile`)).headers.get('Location').startsWith(book(A)), true);
  assert.equal(s.sql.prepare('SELECT SUM(count) AS n FROM fleet_link_clicks').get().n, 1, 'the tap is counted');
  // A field we don't know is left out, with nothing in its place.
  s.sql.exec("UPDATE fleet_vessels SET length_ft=NULL,booking_url=NULL,port_id=NULL; UPDATE fleet_vessel_facts SET confidence=0.5 WHERE field='passengers_max'");
  const bare = visible(await (await s.get(`/boats/${A.slug}`)).text());
  assert.doesNotMatch(bare, /ft long|passengers|Book|Forecast|null|undefined|–/);
});

dbTest('official warnings stand on the page as the Weather Service gave them, and a missed check is said', async t => {
  const s = setup(t), text = async () => visible(await (await s.get(`/boats/${A.slug}`)).text());
  const alerts = structuredClone(DAILY), zone = REGIONS['morro-bay'].marine_zones.coastal;
  const at = new Date(NOW - HOUR).toISOString(), end = new Date(NOW + 5 * HOUR).toISOString();
  for (const [key, source] of Object.entries(alerts.sources)) if (/alert|advisor/i.test(key)) Object.assign(source, {status: 'ok', checked_at: at, data_retrieved_at: at});
  daily = alerts;
  const key = Object.keys(alerts.sources).find(k => k === 'alerts-' + zone);
  assert.ok(key, Object.keys(alerts.sources).join(' '));
  alerts.sources[key].data = {...alerts.sources[key].data, alerts: [{event: 'Gale Warning', onset: at, ends: end, expires: end}], features: [{properties: {event: 'Gale Warning', onset: at, ends: end, expires: end}}]};
  assert.match(await text(), /Official warnings.*[Gg]ale warning/);
  daily = null;
  assert.match(await text(), /We couldn’t confirm a recent alert check\./);
  assert.doesNotMatch(await text(), VERDICTS);
});

dbTest('spec check 3: the draft opens only for the admin; a stranger and a signed-in person get what an unknown address gets', async t => {
  const s = setup(t, {yes: false}), path = `/admin/drafts/${A.id}`, same = async response => ({status: response.status, body: await response.text(), cache: response.headers.get('Cache-Control'), type: response.headers.get('Content-Type')});
  for (const who of [null, MEMBER]) for (const [at, unknown] of [[path, `/admin/drafts/${B.id}`], [path + '/fix', `/admin/drafts/${B.id}/fix`]]) {
    assert.deepEqual(await same(await s.get(at, who)), await same(await s.get(unknown, who)), `${who} ${at}`);
    const plain = await same(await s.get('/admin/nothing-here', who));
    assert.deepEqual({...await same(await s.get(at, who)), body: ''}, {...plain, body: ''}, 'as any address that does not exist');
    assert.notEqual((await s.send('POST', path + '/fix', {who, form: {kind: 'remove'}})).status, 200);
  }
  assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM fleet_page_requests').get().n, 0);
  const response = await s.get(path, ADMIN), page = await response.text(), text = visible(page);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match(page, /<meta name="robots" content="noindex">/);
  assert.match(text, /Draft\. Not published/);
  assert.ok(!(await (await s.get('/sitemap-advisor.xml')).text()).includes('/admin'));
  assert.deepEqual(await ways(s), OUT, 'opening a draft publishes nothing');
  // The same page otherwise: only the note, the two addresses and noindex differ.
  s.sql.prepare('UPDATE fleet_operators SET consent_status=?,consent_scope_json=?,consent_recorded_at=?,consent_recorded_by=?').run('partner', JSON.stringify({scope: ['profile'], written_on: '2026-09-01', written_how: 'email'}), T0, ADMIN); named(s.sql, A);
  assert.equal(text.replace(/ ?Draft\. Not published[^.]*\. ?/, ' ').replace(/\s+/g, ' ').trim(), visible(await (await s.get(`/boats/${A.slug}`)).text()).trim());
  const live = await s.get(path, ADMIN);
  assert.deepEqual([live.status, live.headers.get('Location')], [302, `/boats/${A.slug}`], 'a published page is no draft');
  assert.equal((await s.get(`/admin/drafts/${'c'.repeat(32)}`, ADMIN)).status, 404);
  s.env.FLEET_ENABLED = 'false';
  assert.equal((await s.get(path, ADMIN)).status, 404);
});

dbTest('the draft\'s booking link opens the site and counts nothing; the sitemap lists boats by address, A to Z', async t => {
  const s = setup(t, {yes: false});
  assert.ok((await (await s.get(`/admin/drafts/${A.id}`, ADMIN)).text()).includes(`href="${book(A)}"`));
  boat(s.sql, B); await s.admin('POST', `operators/${OP}`, {...YES, consent_boats: [A.id, B.id]});
  insert(s.sql, 'advisor_boats', {id: 'adv-1', slug: 'zebra-example', name: A.name, port: 'morro-bay', region: 'morro-bay', status: 'verified', fleet_vessel_id: A.id, created_at: T0, updated_at: T0});
  assert.deepEqual([...(await (await s.get('/sitemap-advisor.xml')).text()).matchAll(/<loc>[^<]*\/boats\/([^<]+)</g)].map(m => m[1]), ['blue-example', 'zebra-example']);
});

// ---- 4. fix or remove ----------------------------------------------------------------------
dbTest('spec check 2: a "fix or remove" tap opens a task with a one-day deadline; a set clock shows it on time and late in the admin', async t => {
  const s = setup(t);
  const form = await s.get(`/boats/${A.slug}/fix`), html = await form.text();
  assert.equal(form.headers.get('Cache-Control'), 'no-store');
  assert.match(form.headers.get('Content-Security-Policy'), /form-action 'self'/);
  assert.match((await s.get(`/boats/${A.slug}`)).headers.get('Content-Security-Policy'), /form-action 'none'/, 'only the form may send');
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.match(visible(html), /doesn't erase.*erase everything/i);
  const sent = await s.fix({kind: 'fix', what: 'We carry <b>six</b>, not 24', reach: ''}, {cf: {city: 'Morro Bay', region: 'California', country: 'US'}});
  assert.equal(sent.status, 200); assert.match(await sent.text(), /24 hours/);
  assert.equal(await s.status(`/boats/${A.slug}`), 200, 'a fix leaves the page up');
  let [task] = await s.requests();
  assert.deepEqual({kind: task.kind, what: task.what, reach: task.reach, name: task.name, source: task.source, place: task.place, due_at: task.due_at, late: task.late, closed_at: task.closed_at},
    {kind: 'fix', what: 'We carry <b>six</b>, not 24', reach: null, name: A.name, source: 'page', place: 'Morro Bay, California, US', due_at: new Date(NOW + 24 * HOUR).toISOString(), late: false, closed_at: null});
  t.mock.timers.setTime(NOW + 24 * HOUR - 1000); assert.equal((await s.requests())[0].late, false, 'one second before');
  t.mock.timers.setTime(NOW + 24 * HOUR); assert.equal((await s.requests())[0].late, true, 'on the minute');
  // Closing asks what was done, once.
  assert.equal((await s.admin('POST', `page-requests/${task.id}`, {done: ' '})).status, 400);
  const closed = await s.admin('POST', `page-requests/${task.id}`, {done: 'Changed to six (synthetic).'});
  assert.equal(closed.status, 200);
  [task] = await s.requests();
  assert.deepEqual([task.outcome, task.closed_by, task.late], ['Changed to six (synthetic).', ADMIN, true], 'it was answered late');
  assert.equal((await s.admin('POST', `page-requests/${task.id}`, {done: 'again'})).status, 409);
  assert.equal((await s.admin('POST', `page-requests/${'0'.repeat(32)}`, {done: 'x'})).status, 404);
  // Open ones first, the next deadline at the top.
  boat(s.sql, B); named(s.sql, B);
  await s.send('POST', `/boats/${B.slug}/fix`, {form: {kind: 'fix', what: 'first'}}); t.mock.timers.setTime(NOW + 25 * HOUR); await s.fix({kind: 'fix', what: 'second'});
  assert.deepEqual((await s.requests()).map(r => r.what), ['first', 'second', 'We carry <b>six</b>, not 24']);
  for (const who of [null, MEMBER]) assert.notEqual((await s.get('/api/admin/fleet/page-requests', who)).status, 200);
});

dbTest('"remove" takes the page down before anybody has looked, twice is once, and only a hand brings it back', async t => {
  const s = setup(t);
  assert.deepEqual(await ways(s), SHOWN);
  const first = await s.fix({kind: 'remove'}), words = visible(await first.text());
  assert.equal(first.status, 200); assert.match(words, /down/); assert.match(words, /still in our records/);
  assert.deepEqual(await ways(s), OUT);
  const second = await s.fix({kind: 'remove'}), again = await second.text();
  assert.equal(second.status, 404, 'a second tap is answered as an address nobody ever had'); assert.match(visible(again), /asked us to remove it, it is down/); assert.ok(!again.includes(A.name));
  const tasks = await s.requests();
  assert.equal(tasks.length, 1); assert.equal(tasks[0].page_down, true);
  // Nothing brings it back by itself: not closing the task, not a new yes.
  assert.equal((await s.admin('POST', `vessels/${A.id}/put-back`, {why: 'It was a prank (synthetic).'})).status, 409, 'the task is still open');
  await s.admin('POST', `page-requests/${tasks[0].id}`, {done: 'Asked him: he did not send it (synthetic).'});
  await s.admin('POST', `operators/${OP}`, YES);
  assert.deepEqual(await ways(s), OUT);
  assert.equal((await s.admin('POST', `vessels/${A.id}/put-back`, {why: ''})).status, 400);
  t.mock.timers.setTime(NOW + 3 * HOUR);
  assert.equal((await s.admin('POST', `vessels/${A.id}/put-back`, {why: 'It was a prank (synthetic).'})).status, 200);
  assert.deepEqual(await ways(s), SHOWN);
  assert.match(s.sql.prepare("SELECT group_concat(body) AS b FROM fleet_outreach WHERE created_by=?").get(ADMIN).b, /page put back.*prank/i);
  assert.equal((await s.admin('POST', `vessels/${A.id}/put-back`, {why: 'again'})).status, 409);
  assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM fleet_vessel_facts').get().n, 4, 'nothing was erased');
});

dbTest('on a boat without a page the form does not exist for a stranger; the owner can use it on the draft', async t => {
  const s = setup(t, {yes: false});
  assert.equal((await s.fix({kind: 'remove'})).status, 404);
  assert.equal((await s.send('POST', '/boats/no-such-boat/fix', {form: {kind: 'remove'}})).status, 404);
  assert.deepEqual(await s.requests(), []);
  const path = `/admin/drafts/${A.id}/fix`;
  assert.match(await (await s.get(path, ADMIN)).text(), /Draft\. Not published/);
  assert.equal((await s.send('POST', path, {who: ADMIN, form: {kind: 'remove', what: 'No page, please', reach: '+15555550100'}})).status, 200);
  const [task] = await s.requests();
  assert.deepEqual([task.source, task.reach, task.sender_n], ['draft', '+15555550100', null]);
  await s.admin('POST', `operators/${OP}`, YES);
  assert.deepEqual(await ways(s), OUT, 'he said remove: a yes recorded later does not publish it');
});

dbTest('a bad form changes nothing, says what is missing and keeps what he wrote; another site cannot send it', async t => {
  const s = setup(t);
  for (const form of [{}, {kind: 'erase'}, {kind: 'fix', what: '  '}, {kind: 'fix', what: 'x'.repeat(2001)}, {kind: 'remove', reach: 'x'.repeat(201)}]) {
    const r = await s.fix(form); assert.equal(r.status, 400, JSON.stringify(form).slice(0, 60)); assert.match(await r.text(), /role="alert"/);
  }
  const kept = await (await s.fix({kind: 'fix', what: '', reach: '"><script>x</script>'})).text();
  assert.ok(kept.includes('value="&quot;&gt;&lt;script&gt;x') && !kept.includes('<script>x'));
  for (const Origin of ['https://evil.example.net', 'null']) assert.equal((await s.fix({kind: 'remove'}, {headers: {Origin}})).status, 403);
  assert.equal((await s.fix({kind: 'fix', what: 'x'.repeat(40000)})).status, 413);
  assert.deepEqual(await s.requests(), []);
  assert.equal(await s.status(`/boats/${A.slug}`), 200);
});

dbTest('one sender has five requests a day; the admin sees where they came from and which of the day it was, and no address is kept', async t => {
  const s = setup(t), ip = '203.0.113.77';
  for (let i = 1; i <= 5; i++) assert.equal((await s.fix({kind: 'fix', what: `no. ${i}`}, {ip})).status, 200);
  const sixth = await s.fix({kind: 'remove'}, {ip});
  assert.equal(sixth.status, 429); assert.equal(await s.status(`/boats/${A.slug}`), 200, 'and takes nothing down');
  assert.deepEqual((await s.requests()).map(r => r.sender_n).sort(), [1, 2, 3, 4, 5]);
  assert.equal((await s.fix({kind: 'fix', what: 'someone else'}, {ip: '198.51.100.9'})).status, 200);
  const all = () => s.sql.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => JSON.stringify(s.sql.prepare(`SELECT * FROM ${r.name}`).all())).join('\n');
  assert.ok(!all().includes(ip));
  const {createHash} = await import('node:crypto');
  for (const guess of [ip, `fleet-page:${ip}`]) assert.ok(!all().includes(createHash('sha256').update(guess).digest('hex')), 'nor a hash that a guess finds');
  t.mock.timers.setTime(NOW + 24 * HOUR);
  const salt = s.sql.prepare("SELECT value FROM job_state WHERE key='fleet.page-requests.salt'").get().value;
  assert.equal((await s.fix({kind: 'fix', what: 'the next day'}, {ip})).status, 200);
  assert.ok(!all().includes(salt), 'yesterday\'s key is gone, so yesterday\'s count says nobody');
});

dbTest('what he wrote goes 90 days after the task is closed, and an open one stays', async t => {
  const s = setup(t);
  await s.fix({kind: 'fix', what: 'closed'}); await s.fix({kind: 'fix', what: 'open'});
  await s.admin('POST', `page-requests/${(await s.requests()).find(r => r.what === 'closed').id}`, {done: 'Done.'});
  const left = async days => { await eraseCron(s.env, NOW + days * 24 * HOUR); return s.sql.prepare('SELECT what FROM fleet_page_requests').all().map(r => r.what).sort(); };
  assert.deepEqual(await left(89), ['closed', 'open']);
  assert.deepEqual(await left(91), ['open']);
});

dbTest('a legal demand keeps the requests of its boat past the 90 days, and when it is lifted the ordinary time counts', async t => {
  const s = setup(t), at = new Date(NOW).toISOString();
  boat(s.sql, B); named(s.sql, B);
  await s.fix({kind: 'fix', what: 'held'}); await s.send('POST', `/boats/${B.slug}/fix`, {form: {kind: 'fix', what: 'free'}});
  for (const r of await s.requests()) await s.admin('POST', `page-requests/${r.id}`, {done: 'Done.'});
  const left = async days => { await eraseCron(s.env, NOW + days * 24 * HOUR); return s.sql.prepare('SELECT what FROM fleet_page_requests').all().map(r => r.what); };
  assert.equal((await legalDemand(s.db, A.id, {reason: 'Letter (synthetic)'}, ADMIN, at)).status, 'ok');
  assert.deepEqual(await left(91), ['held']); assert.deepEqual(await left(400), ['held']);
  assert.equal((await legalDemand(s.db, A.id, {release: true}, ADMIN, at)).status, 'ok');
  assert.deepEqual(await left(89), ['held'], 'not before its own 90 days');
  assert.deepEqual(await left(91), []);
});

dbTest('the erase of a boat takes its open tasks, and its name out of another boat\'s', async t => {
  const s = setup(t);
  boat(s.sql, B); named(s.sql, B);
  await s.fix({kind: 'fix', what: 'Call me about Sea Example', reach: 'sam@example.com'});
  await s.send('POST', `/boats/${B.slug}/fix`, {form: {kind: 'fix', what: 'Not the boat Sea Example', reach: 'aboard Sea Example'}});
  const preview = await previewErase(s.db, A.id);
  assert.equal(preview.rows.fleet_page_requests, 1, 'its own task; a name in the text of another boat\'s is asked about first');
  const done = await eraseVessel(s.env, A.id, {confirm_name: A.name, cannot_be_undone: true, only_this_boats: preview.numbers.filter(k => !k.other_boat).map(k => k.key)}, ADMIN, new Date(NOW).toISOString());
  assert.equal(done.status, 'ok', JSON.stringify(done));
  const rows = s.sql.prepare('SELECT * FROM fleet_page_requests').all();
  assert.deepEqual(rows.map(r => r.vessel_id), [B.id]);
  assert.doesNotMatch(JSON.stringify(rows), /Sea Example|sam@/);
});

// ---- 5. his taps ---------------------------------------------------------------------------
dbTest('the operators screen counts the taps on his booking link by month, as /go/ counts them', async t => {
  const s = setup(t);
  boat(s.sql, B); named(s.sql, B);
  const tap = (path, method = 'GET') => s.send(method, path);
  await tap(`/go/${A.slug}?t=booking&p=profile`); await tap(`/go/${A.slug}?t=booking&p=map`); await tap(`/go/${A.slug}?t=booking`, 'HEAD'); await tap(`/go/${B.slug}?t=booking&p=profile`); await s.get(`/boats/${A.slug}`);
  insert(s.sql, 'fleet_link_clicks', {vessel_id: A.id, target: 'website', placement: 'profile', day: '2026-09-02', count: 50});
  insert(s.sql, 'fleet_link_clicks', {vessel_id: A.id, target: 'booking', placement: 'profile', day: '2026-08-31', count: 7});
  insert(s.sql, 'fleet_link_clicks', {vessel_id: 'c'.repeat(32), target: 'booking', placement: 'profile', day: '2026-09-02', count: 90});
  assert.deepEqual((await s.admin('GET', `operators/${OP}`)).body.taps, [
    {month: '2026-09', vessel_id: B.id, name: B.name, count: 1}, {month: '2026-09', vessel_id: A.id, name: A.name, count: 2}, {month: '2026-08', vessel_id: A.id, name: A.name, count: 7}]);
});

// ---- one question: has this boat a page now? -------------------------------------------------
const LINK = /\/boats\/|link:boat/;
/** Texts, tools and pictures: the boat texts too, and its owner is `owner-1`. */
function everywhere(s) {
  secrets(s.sql, A);
  insert(s.sql, 'advisor_contacts', {id: 'owner-1', channel: 'sms', role: 'skipper', boat_id: 'adv-1', last_seen_at: T0, created_at: T0, updated_at: T0});
  s.sql.exec("UPDATE advisor_boats SET owner_contact_id='owner-1',auto_publish=1,consent_photos_at=NULL");
  const post = (id, more) => { insert(s.sql, 'advisor_posts', {id, kind: 'roundup', region: 'morro-bay', media_json: '[]', caption: 'x', targets_json: '[]', status: 'approved', created_by: 'x', created_at: T0, updated_at: T0, ...more});
    insert(s.sql, 'job_state', {key: `advisor.graphic.${id}`, value: JSON.stringify({kind: 'roundup', status: 'done', keys: {public: `advisor/posts/${id}/roundup.jpg`}}), updated_at: T0}); };
  post('of-boat', {boat_id: 'adv-1'}); post('with-photo', {media_json: '["media-1"]'});
  insert(s.sql, 'fleet_page_requests', {id: 'asked-1', vessel_id: A.id, kind: 'fix', what: 'x', source: 'draft', created_at: T0, due_at: T0});
  s.env.ADVISOR_MEDIA = {get: async key => /do-not-collect/.test(key) ? null : {body: 'x', size: 1, json: async () => null}, head: async () => ({size: 1}), put: async () => ({}), delete: async () => {}, list: async () => ({objects: [], truncated: false})};
}
/** Every place that shows a boat or leads to its page, and whether it does so now. */
async function places(s) {
  const {env, db} = s, open = async path => { const r = await s.get(path); return r.status === 200 || r.status === 302; };
  const map = await (await s.get('/sitemap-advisor.xml')).text(), settings = advisorSettings(env);
  const contact = s.sql.prepare("SELECT * FROM advisor_contacts WHERE id='owner-1'").get(), ctx = {env, db, contact, message: {id: 'in-1'}, deps: {feeds: async () => null}, language: 'en', settings, now: NOW};
  const tool = async name => LINK.test(JSON.stringify((await TOOL_BY_NAME.get(name).run({port: 'morro-bay'}, ctx)).result).replaceAll('link:port', ''));
  const texting = s.sql.prepare("SELECT *,'owner' AS relation FROM advisor_boats WHERE id='adv-1'").get();
  const fields = {report_date: '2026-09-28', trip_type: null, anglers: 9, counts: [{species_key: 'lingcod', label: 'lingcod', kept: 3, released: null}], notes: null};
  const posted = texting ? (await draftActions({env, db, settings, contact, boat: texting, messageId: 'in-1', language: 'en', now: NOW, fields, source: 'text', mediaId: null})).actions : [];
  const list = async (path, pick) => { const r = await s.admin('GET', path); return r.status === 200 && Boolean(pick(r.body)); };
  const draft = await s.get(`/admin/drafts/${A.id}`, ADMIN);
  return {
    'the page': await open(`/boats/${A.slug}`), 'the Spanish page': await open(`/boats/${A.slug}?lang=es`), 'the page at its texting address': await open('/boats/sea-example-text'),
    'the form': await open(`/boats/${A.slug}/fix`), 'the form at its texting address': await open('/boats/sea-example-text/fix'),
    'the booking link': await open(`/go/${A.slug}?t=booking&p=profile`), 'the sitemap': /\/boats\/sea-example/.test(map),
    'a picture': await open('/media/media-1.jpg'), 'a Story picture': await open('/media/media-1.story.jpg'), 'a post\'s picture': await open('/media/post/of-boat/roundup.jpg'), 'a post made with its photo': await open('/media/post/with-photo/roundup.jpg'),
    'the list of trips': await tool('get_trips'), 'the reports of a port': await tool('get_port_report'),
    'any answer with its link': openBoatLinks ? LINK.test(await openBoatLinks(env, 'See {{link:boat:sea-example-text}} or {{link:boat:sea-example}}.')) : true,
    'the text after a report': posted.some(a => LINK.test(a.text ?? '')),
    'the text that it is verified': boatOwnerText ? LINK.test(await boatOwnerText(env, {language: 'en', boat_name: A.name, boat_slug: 'sea-example-text'}, true)) : true,
    'the owner\'s screen': await list(`operators/${OP}`, b => b.vessels.find(v => v.id === A.id)?.has_page), 'the list of requests': await list('page-requests', b => b.requests.find(r => r.vessel_id === A.id)?.has_page),
    'the boat\'s own screen': await list(`vessels/${A.id}`, b => b.vessel.has_page), 'the draft\'s way to the page': draft.status === 302,
  };
}
const run = (sql, ...args) => s => { s.sql.prepare(sql).run(...args); };
const yes = part => s => { const row = s.sql.prepare('SELECT consent_scope_json AS j FROM fleet_operators WHERE id=?').get(OP); s.sql.prepare('UPDATE fleet_operators SET consent_scope_json=? WHERE id=?').run(JSON.stringify({...JSON.parse(row.j), ...part}), OP); };
const OTHER = 'operator-example-0002';
/** A second owner, with a whole yes of his own. */
const other = s => insert(s.sql, 'fleet_operators', {id: OTHER, region: 'CA', slug: 'other-charters', name: 'Other Charters', created_at: T0, updated_at: T0, consent_status: 'partner', consent_scope_json: JSON.stringify({scope: ['profile'], written_on: '2026-09-01', written_how: 'email'}), consent_recorded_at: T0, consent_recorded_by: ADMIN});
const STATES = {
  'no status': run("UPDATE fleet_operators SET consent_status='unknown'"), 'a status that is no yes': run("UPDATE fleet_operators SET consent_status='contacted'"), 'he said no': s => s.admin('POST', `operators/${OP}`, {consent_status: 'declined', consent_note: 'Said no (synthetic).'}),
  'nothing on record': run('UPDATE fleet_operators SET consent_scope_json=NULL'), 'a record that is no JSON': run("UPDATE fleet_operators SET consent_scope_json='{\"scope\":[\"profile\"'"), 'a record that is a list': run("UPDATE fleet_operators SET consent_scope_json='[\"profile\"]'"),
  'no day': yes({written_on: undefined}), 'no such day': yes({written_on: '2026-02-30'}), 'a day after the record': yes({written_on: '2026-09-02'}), 'a day that is a number': yes({written_on: 20260901}),
  'no word on how': yes({written_how: undefined}), 'by phone': yes({written_how: 'phone'}), 'it covers something else': yes({scope: ['photos']}), 'the cover is a word, not a list': yes({scope: 'profile'}), 'the cover is no list': yes({scope: {a: 'profile'}}),
  'nobody recorded it': run('UPDATE fleet_operators SET consent_recorded_by=NULL'), 'recorded by an empty name': run("UPDATE fleet_operators SET consent_recorded_by=''"), 'recorded by a blank': run("UPDATE fleet_operators SET consent_recorded_by=' '||char(9)"),
  'no day of recording': run('UPDATE fleet_operators SET consent_recorded_at=NULL'), 'a day of recording that is none': run("UPDATE fleet_operators SET consent_recorded_at='soon'"),
  'taken back': s => s.admin('POST', `operators/${OP}`, {revoke_consent: true, consent_note: 'He phoned (synthetic).'}),
  'the paper names no boat': run('UPDATE fleet_vessels SET page_yes_operator_id=NULL'),
  'a newer paper names only another boat of his': s => { boat(s.sql, B); return s.admin('POST', `operators/${OP}`, {...YES, consent_boats: [B.id]}); },
  'it went to an owner who said yes for his own boats': s => { other(s); s.sql.prepare('UPDATE fleet_vessels SET operator_id=? WHERE id=?').run(OTHER, A.id); },
  'only another owner\'s paper names it': s => { other(s); s.sql.prepare('UPDATE fleet_vessels SET page_yes_operator_id=? WHERE id=?').run(OTHER, A.id); },
  'no owner': run('UPDATE fleet_vessels SET operator_id=NULL'), 'its owner is gone from the list': run('DELETE FROM fleet_operators'),
  'not reviewed yet': run("UPDATE fleet_vessels SET profile_status='hidden'"), 'hidden by hand': s => s.admin('POST', `vessels/${A.id}`, {fields: {profile_status: 'hidden'}}), 'sold': run("UPDATE fleet_vessels SET status='sold'"), 'out of service': run("UPDATE fleet_vessels SET status='inactive'"),
  'removed by a tap': s => s.fix({kind: 'remove'}), 'removed by the admin': s => s.admin('POST', `vessels/${A.id}`, {fields: {profile_status: 'hidden'}, removal_requested: true}),
  'a legal demand': s => legalDemand(s.db, A.id, {reason: 'Letter (synthetic)'}, ADMIN, new Date(NOW).toISOString()),
  'erased': async s => { const p = await previewErase(s.db, A.id), r = await eraseVessel(s.env, A.id, {confirm_name: A.name, cannot_be_undone: true, only_this_boats: p.numbers.filter(k => !k.other_boat).map(k => k.key)}, ADMIN, new Date(NOW).toISOString()); assert.equal(r.status, 'ok', JSON.stringify(r)); },
};
dbTest('every place shows a boat whose yes is whole and names it', async t => {
  const s = setup(t); everywhere(s);
  const now = await places(s); assert.deepEqual(now, Object.fromEntries(Object.keys(now).map(k => [k, true])));
});
for (const [state, bring] of Object.entries(STATES)) dbTest(`no place shows a boat, or leads to its page: ${state}`, async t => {
  const s = setup(t); everywhere(s); await bring(s);
  const tasks = s.sql.prepare('SELECT COUNT(*) AS n FROM fleet_page_requests').get().n, now = await places(s);
  assert.deepEqual(Object.keys(now).filter(k => now[k]), []);
  // A request to an address without a page: the answer for one nobody ever had, and no task.
  const answer = async slug => { const r = await s.send('POST', `/boats/${slug}/fix`, {form: {kind: 'fix', what: 'x'}}); return [r.status, (await r.text()).replaceAll(slug, 'SLUG')]; };
  const unknown = await answer('nobody-had-this'); assert.equal(unknown[0], 404);
  for (const slug of [A.slug, 'sea-example-text']) assert.deepEqual(await answer(slug), unknown);
  assert.equal(s.sql.prepare('SELECT COUNT(*) AS n FROM fleet_page_requests').get().n, tasks);
});

const PICTURES = ['a picture', 'a Story picture', 'a post\'s picture', 'a post made with its photo'];
dbTest('his yes to photos by text shows pictures without a page, until the boat is closed or he takes either yes back', async t => {
  const check = (state, bring, expected) => t.test(state, async t => {
    const s = setup(t); everywhere(s); s.sql.prepare('UPDATE advisor_boats SET consent_photos_at=?').run(T0); await bring(s);
    const now = await places(s); assert.deepEqual(Object.keys(now).filter(k => now[k]), expected);
  });
  for (const state of ['it covers something else', 'nothing on record', 'by phone', 'the paper names no boat', 'no owner', 'not reviewed yet']) await check(state, STATES[state], PICTURES);
  for (const state of ['he said no', 'taken back', 'hidden by hand', 'sold', 'out of service', 'removed by a tap', 'removed by the admin', 'a legal demand', 'erased']) await check(state, STATES[state], []);
  await check('the yes to photos taken back', async s => { await STATES['nothing on record'](s); s.sql.prepare('UPDATE advisor_boats SET consent_revoked_at=?').run(T0); }, []);
});

dbTest('a yes to photos taken back closes the pictures, though the page stands', async t => {
  const s = setup(t); everywhere(s); s.sql.prepare('UPDATE advisor_boats SET consent_photos_at=?,consent_revoked_at=?').run(T0, T0);
  const now = await places(s); assert.deepEqual(Object.keys(now).filter(k => !now[k]), PICTURES);
});

dbTest('a boat that is hidden or removed is not named in answers or in the daily post; one that only has no page still is', async t => {
  const {publishedReports, verifiedBoats, verifiedBoatCount} = await import('../server/advisor/data/records.ts'), {dailyReports} = await import('../server/advisor/social/daily-post.ts');
  const check = (state, bring, named) => t.test(state, async t => {
    const s = setup(t); everywhere(s); await bring(s);
    const report = s.sql.prepare("SELECT port,region,report_date AS day FROM advisor_reports WHERE status='published' AND boat_id='adv-1'").get() ?? {port: 'morro-bay', region: 'morro-bay', day: '2026-09-28'};
    s.sql.exec("UPDATE advisor_reports SET verified=1 WHERE boat_id='adv-1'");
    const here = {port: report.port, today: '2026-12-31', limit: 12};
    assert.deepEqual({
      reports: (await publishedReports(s.db, {port: report.port, from: '2026-01-01', to: '2026-12-31', limit: 20, order: 'id'})).some(r => r.boat_slug === 'sea-example-text'),
      trips: (await verifiedBoats(s.db, here)).some(b => b.slug === 'sea-example-text'), counted: await verifiedBoatCount(s.db, report.port) > 0,
      post: (await dailyReports(s.db, report.region, report.day)).length > 0,
    }, {reports: named, trips: named, counted: named, post: named});
  });
  await check('it has a page', () => {}, true);
  for (const state of ['he said no', 'taken back', 'nothing on record', 'no owner', 'not reviewed yet']) await check(state, STATES[state], true);
  for (const state of ['hidden by hand', 'removed by a tap', 'removed by the admin', 'a legal demand']) await check(state, STATES[state], false);
});

dbTest('a post and a saved answer from before a boat was hidden or removed do not go out with its name', async t => {
  const {closedPosts} = await import('../server/fleet/erase.ts'), {storedDaily, dailyAnswer} = await import('../server/advisor/answers/reports.ts'), {publish} = await import('../server/advisor/social/publish.ts');
  const day = new Date(NOW - 7 * 3600000).toISOString().slice(0, 10), later = new Date(NOW + 60000).toISOString();
  const check = (state, bring, out) => t.test(state, async t => {
    const s = setup(t); everywhere(s); const name = s.sql.prepare("SELECT name FROM advisor_boats WHERE id='adv-1'").get().name;
    const post = (id, more) => insert(s.sql, 'advisor_posts', {id, kind: 'daily', region: 'morro-bay', media_json: '[]', caption: 'x', targets_json: '[]', status: 'approved', created_by: 'x', created_at: T0, updated_at: T0, ...more});
    post('daily-names-it', {caption: `Yesterday\n${name}: 3 lingcod`}); post('daily-other', {caption: 'Yesterday\nAnother Example: 3 lingcod'}); post('its-own', {boat_id: 'adv-1'}); post('its-photo', {media_json: '["media-1"]'});
    const answer = at => s.sql.prepare("INSERT OR REPLACE INTO advisor_daily_answers(key,text_en,text_es,inputs_hash,generated_at) VALUES(?,?,?,'h',?)").run(`morro-bay:${day}`, `${name} had 3 lingcod.`, `${name}: 3 lingcod.`, at);
    answer(T0); await bring(s);
    assert.deepEqual((await closedPosts(s.db)).filter(id => ['daily-names-it', 'daily-other', 'its-own', 'its-photo'].includes(id)).sort(), out ? [] : ['daily-names-it', 'its-own', 'its-photo']);
    insert(s.sql, 'job_state', {key: 'advisor.graphic.daily-names-it', value: JSON.stringify({kind: 'daily', status: 'done', keys: {public: 'advisor/posts/daily-names-it/roundup.jpg'}}), updated_at: T0});
    assert.equal((await s.get('/media/post/daily-names-it/roundup.jpg')).status, out ? 200 : 404, 'its picture');
    const sent = await publish({...s.env, ADVISOR_SOCIAL_ENABLED: 'true', META_APP_SECRET: 'placeholder', META_PAGE_TOKEN: 'placeholder', META_PAGE_ID: '1', META_IG_USER_ID: '2'}, 'daily-names-it', {sleep: async () => {}, fetcher: async () => { throw new Error('nothing goes out in a test'); }});
    assert.equal(sent.outcome === 'refused', !out, 'the publisher: ' + JSON.stringify(sent));
    assert.equal(Boolean(await storedDaily(s.db, 'morro-bay', NOW)), out, 'the saved answer');
    assert.equal((await dailyAnswer(s.env, 'morro-bay', day, 'en', {feeds: async () => null, clock: () => NOW}, {generate: false})).source === 'cache', out, 'the saved answer while the feeds are down');
    answer(T0);
    if (!out) { answer(later); assert.ok(await storedDaily(s.db, 'morro-bay', NOW), 'one made after it was hidden stands'); }
  });
  await check('it has a page', () => {}, true); await check('he said no', STATES['he said no'], true); await check('not reviewed yet', STATES['not reviewed yet'], true);
  for (const state of ['hidden by hand', 'removed by a tap', 'removed by the admin', 'a legal demand']) await check(state, STATES[state], false);
});

dbTest('a closed boat is found by its name in capitals, with accents, and in the words of the picture; a part of a word is no name', async t => {
  const {closedPosts} = await import('../server/fleet/erase.ts'), {storedDaily} = await import('../server/advisor/answers/reports.ts');
  const s = setup(t), day = new Date(NOW - 7 * 3600000).toISOString().slice(0, 10); everywhere(s); s.sql.prepare("UPDATE advisor_boats SET name='Ñandú' WHERE id='adv-1'").run();
  const post = (id, caption, lines) => { insert(s.sql, 'advisor_posts', {id, kind: 'daily', region: 'morro-bay', media_json: '[]', caption, targets_json: '[]', status: 'approved', created_by: 'x', created_at: T0, updated_at: T0});
    if (lines) insert(s.sql, 'job_state', {key: `advisor.graphic.${id}`, value: JSON.stringify({kind: 'daily', status: 'done', lines, keys: {}}), updated_at: T0}); };
  post('capitals', 'Yesterday\nÑANDÚ: 3 lingcod'); post('plain', 'Yesterday\nNandu: 3 lingcod'); post('picture', 'A calm day', ['Ñandú: 3 lingcod']); post('part', 'Yesterday\nÑandúes: 3 lingcod', ['12 lingcod']);
  const answer = text => s.sql.prepare("INSERT OR REPLACE INTO advisor_daily_answers(key,text_en,text_es,inputs_hash,generated_at) VALUES(?,'x',?,'h',?)").run(`morro-bay:${day}`, text, T0);
  await STATES['removed by a tap'](s);
  assert.deepEqual((await closedPosts(s.db)).filter(id => ['capitals', 'plain', 'picture', 'part'].includes(id)).sort(), ['capitals', 'picture', 'plain']);
  assert.deepEqual([(await closedPosts(s.db, 'picture')).includes('picture'), (await closedPosts(s.db, 'part')).includes('part')], [true, false]);
  answer('ÑANDÚ: 3 lingcod.'); assert.equal(await storedDaily(s.db, 'morro-bay', NOW), null); answer('Ñandúes: 3 lingcod.'); assert.deepEqual(Object.keys(await storedDaily(s.db, 'morro-bay', NOW)), ['text_en', 'text_es']);
});

dbTest('a landing\'s own report does not name a boat that is hidden by hand or removed, also one that never texted us; what was caught still counts', async t => {
  const {dailyInputs, storedDaily} = await import('../server/advisor/answers/reports.ts'), feed = JSON.parse(readFileSync(new URL('./fixtures/feeds/daily-latest.json', import.meta.url), 'utf8')), feeds = async url => { if (/latest\.json$/.test(url)) return {...feed, generated_at: '2026-09-28T11:17:00Z'}; throw Error('no feed'); };
  const NAME = 'Example Star', STAR = {...A, id: 'c'.repeat(32), slug: 'example-star', name: NAME, name_norm: 'EXAMPLESTAR'}, day = '2026-09-28';
  const check = (state, bring, named) => t.test(state, async t => {
    const s = setup(t); everywhere(s); boat(s.sql, STAR); s.sql.prepare("UPDATE fleet_vessels SET name=?,name_norm='EXAMPLESTAR',port_id='morro-bay',mmsi=NULL WHERE id=?").run(NAME, STAR.id);
    const all = async () => { const contact = s.sql.prepare("SELECT * FROM advisor_contacts WHERE id='owner-1'").get(), ctx = {env: s.env, db: s.db, contact, message: {id: 'in-1'}, deps: {feeds}, language: 'en', settings: advisorSettings(s.env), now: NOW};
      const tool = (await TOOL_BY_NAME.get('get_port_report').run({port: 'morro-bay'}, ctx)).result, inputs = await dailyInputs(s.env, 'morro-bay', day, {feeds}, NOW);
      return {tool, inputs, names: [JSON.stringify(tool).includes(NAME), JSON.stringify(inputs).includes(NAME)]}; };
    const before = await all(); assert.deepEqual(before.names, [true, true], 'the feed names it');
    s.sql.prepare("INSERT INTO advisor_daily_answers(key,text_en,text_es,inputs_hash,generated_at) VALUES(?,?,'x','h',?)").run(`morro-bay:${day}`, `The landing reports ${NAME}.`, T0);
    await bring(s); const after = await all();
    assert.deepEqual(after.names, [named, named]); assert.deepEqual([after.inputs.landing.activity, after.tool.landing.recent_activity], [before.inputs.landing.activity, before.tool.landing.recent_activity]);
    assert.equal(Boolean(await storedDaily(s.db, 'morro-bay', NOW)), named, 'the saved answer');
  });
  const hide = s => s.admin('POST', `vessels/${STAR.id}`, {fields: {profile_status: 'hidden'}}), again = "UPDATE fleet_vessels SET profile_status='hidden' WHERE id=?";
  await check('not reviewed yet', s => { s.sql.prepare(again).run(STAR.id); }, true); await check('hidden by hand', hide, false);
  await check('its removal asked for', s => { s.sql.prepare('UPDATE fleet_vessels SET removal_requested_at=?,updated_at=? WHERE id=?').run(T0, T0, STAR.id); }, false);
  await check('hidden by hand in another port', async s => { await hide(s); s.sql.prepare("UPDATE fleet_vessels SET port_id='avila' WHERE id=?").run(STAR.id); }, true);
  await check('a second record of it is listed', async s => { await hide(s); s.sql.prepare("UPDATE fleet_vessels SET name=?,name_norm='EXAMPLESTAR' WHERE id=?").run(NAME, A.id); }, true);
  await check('under a name that the landing uses', async s => { s.sql.prepare("UPDATE fleet_vessels SET name='Other Example',name_norm='OTHEREXAMPLE' WHERE id=?").run(STAR.id);
    insert(s.sql, 'fleet_aliases', {vessel_id: STAR.id, alias: NAME, alias_norm: 'EXAMPLESTAR', kind: 'report-name', source_url: 'https://example.com/', first_seen_at: T0, last_seen_at: T0}); await hide(s); }, false);
});

dbTest('a boat that was hidden by hand cannot be unpinned into one that nobody has reviewed', async t => {
  const {verifiedBoats} = await import('../server/advisor/data/records.ts'), s = setup(t), named = async () => (await verifiedBoats(s.db, {port: 'morro-bay', today: '2026-12-31', limit: 12})).length > 0; everywhere(s);
  await STATES['hidden by hand'](s); const no = await s.admin('POST', `vessels/${A.id}`, {unpin: ['profile_status']}); assert.equal(no.status, 409, JSON.stringify(no.body)); assert.equal(await named(), false);
  assert.equal((await s.admin('POST', `vessels/${A.id}`, {fields: {profile_status: 'listed'}})).status, 200); assert.equal((await s.admin('POST', `vessels/${A.id}`, {unpin: ['profile_status']})).status, 200); assert.equal(await named(), true);
});

dbTest('an unpin that was on its way when another admin hid the boat leaves the pin', async t => {
  const s = setup(t), {batch} = s.env.DB, pin = () => JSON.parse(s.sql.prepare('SELECT pinned_json AS j FROM fleet_vessels WHERE id=?').get(A.id).j).profile_status;
  assert.equal((await s.admin('POST', `vessels/${A.id}`, {fields: {profile_status: 'listed'}})).status, 200); assert.ok(pin());
  s.env.DB.batch = async list => { s.env.DB.batch = batch; s.sql.prepare("UPDATE fleet_vessels SET profile_status='hidden' WHERE id=?").run(A.id); return batch.call(s.env.DB, list); };
  const r = await s.admin('POST', `vessels/${A.id}`, {unpin: ['profile_status']}); assert.ok(pin(), 'still hidden by hand'); assert.equal(r.status, 409, JSON.stringify(r.body).slice(0, 200));
  // So a 409 has changed nothing: the status is unpinned in an edit of its own.
  const row = () => s.sql.prepare('SELECT * FROM fleet_vessels WHERE id=?').get(A.id); s.sql.prepare("UPDATE fleet_vessels SET profile_status='listed' WHERE id=?").run(A.id); const before = row();
  for (const more of [{fields: {operator_id: null}, unpin: ['profile_status']}, {unpin: ['profile_status', 'slug']}]) { assert.equal((await s.admin('POST', `vessels/${A.id}`, more)).status, 400); assert.deepEqual(row(), before); }
});

dbTest('what comes in while a page is put back wins: a legal demand, a hide, a new request', async t => {
  for (const [what, bring] of [['a legal demand', s => legalDemand(s.db, A.id, {reason: 'Letter (synthetic)'}, ADMIN, new Date(NOW).toISOString())], ['a hide', async s => { s.sql.prepare("UPDATE fleet_vessels SET profile_status='hidden' WHERE id=?").run(A.id); }],
    ['a new request', async s => { insert(s.sql, 'fleet_page_requests', {id: 'asked-2', vessel_id: A.id, kind: 'remove', source: 'page', created_at: T0, due_at: T0}); }], ['nothing', async () => {}]]) await t.test(what, async t => {
    const s = setup(t), {batch} = s.env.DB, state = () => ({at: s.sql.prepare('SELECT removal_requested_at AS at FROM fleet_vessels WHERE id=?').get(A.id).at, notes: s.sql.prepare("SELECT COUNT(*) AS n FROM fleet_outreach WHERE kind='note' AND body LIKE '%put back%'").get().n});
    s.sql.prepare('UPDATE fleet_vessels SET removal_requested_at=? WHERE id=?').run(T0, A.id);
    s.env.DB.batch = async list => { s.env.DB.batch = batch; await bring(s); return batch.call(s.env.DB, list); };
    const r = await s.admin('POST', `vessels/${A.id}/put-back`, {why: 'He asked for it again (synthetic).'}); s.env.DB.batch = batch;
    assert.deepEqual([r.status, state()], what === 'nothing' ? [200, {at: null, notes: 1}] : [409, {at: T0, notes: 0}], JSON.stringify(r.body).slice(0, 200));
  });
});

dbTest('a graphic that was made with a photo of a boat follows that boat, also when the post has other photos by now', async t => {
  const {closedPosts} = await import('../server/fleet/erase.ts');
  const check = (state, bring, served) => t.test(state, async t => {
    const s = setup(t); everywhere(s); s.sql.prepare('UPDATE advisor_boats SET consent_photos_at=?').run(T0);
    insert(s.sql, 'advisor_posts', {id: 'redrawn', kind: 'roundup', region: 'morro-bay', media_json: '[]', caption: 'x', targets_json: '[]', status: 'approved', created_by: 'x', created_at: T0, updated_at: T0});
    insert(s.sql, 'job_state', {key: 'advisor.graphic.redrawn', value: JSON.stringify({kind: 'roundup', status: 'done', media_ids: ['media-1'], keys: {public: 'advisor/posts/redrawn/roundup.jpg'}}), updated_at: T0});
    await bring(s); assert.equal((await s.get('/media/post/redrawn/roundup.jpg')).status, served ? 200 : 404); return s;
  });
  await check('it has a page', () => {}, true); await check('his yes to photos taken back', s => { s.sql.prepare('UPDATE advisor_boats SET consent_revoked_at=?').run(T0); }, false);
  await check('hidden by hand', async s => { await STATES['hidden by hand'](s); assert.ok((await closedPosts(s.db)).includes('redrawn'), 'nor is it published'); }, false);
});

dbTest('a listed boat of the same name and port keeps its name in the reports when a texting boat is hidden', async t => {
  const {closedBoats} = await import('../server/fleet/closed.ts'), s = setup(t); everywhere(s); s.sql.exec("UPDATE advisor_boats SET name='Pat''s Example-Two' WHERE id='adv-1'"); await STATES['hidden by hand'](s);
  assert.equal((await closedBoats(s.db)).is('Pat’s Example Two', 'morro-bay'), true);
  boat(s.sql, B); s.sql.prepare("UPDATE fleet_vessels SET name='Pat''s Example Two',name_norm='PATSEXAMPLETWO' WHERE id=?").run(B.id);
  assert.equal((await closedBoats(s.db)).is('Pat’s Example Two', 'morro-bay'), false);
});

dbTest('a yes is for the boats the paper names: not for one that comes later, nor for the next owner; a new paper starts the list again', async t => {
  const s = setup(t, {yes: false}), path = `operators/${OP}`, C = {id: 'c'.repeat(32), slug: 'late-example', name: 'Late Example'};
  boat(s.sql, B);
  const saved = await s.admin('POST', path, {...YES, consent_boats: [A.id]});
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.vessels.map(v => [v.name, v.named, v.has_page]), [[B.name, false, false], [A.name, true, true]]);
  assert.match(saved.body.outreach.map(o => o.body).join('\n'), /in writing on 2026-09-20 \(signed paper\) for Sea Example\./, 'the log says which');
  assert.deepEqual([await ways(s), await ways(s, B)], [SHOWN, OUT]);
  boat(s.sql, C); assert.deepEqual(await ways(s, C), OUT, 'a boat that he gets later');
  // A change of the status alone keeps the boats; a new paper has to name them again.
  assert.equal((await s.admin('POST', path, {consent_status: 'partner', consent_note: 'Now a partner (synthetic).'})).status, 200); assert.deepEqual(await ways(s), SHOWN);
  for (const part of [{written_on: '2026-09-21', written_how: 'email'}, {consent_boats: [B.id]}]) assert.equal((await s.admin('POST', path, {consent_note: 'x', ...part})).status, 400, JSON.stringify(part));
  assert.equal((await s.admin('POST', path, {consent_scope: ['photos'], consent_boats: [A.id], consent_note: 'x'})).status, 400, 'boats without a page');
  assert.equal((await s.admin('POST', path, {...YES, consent_boats: [B.id, C.id]})).status, 200);
  assert.deepEqual([await ways(s), await ways(s, B), await ways(s, C)], [OUT, SHOWN, SHOWN]);
  // Sold on, by the admin's hand or by a job: the next owner has not said yes, whatever he said for his own boats. The old paper is spent, also when the boat comes back.
  other(s);
  const job = async operator_id => {
    const request = {region: 'CA', runId: 'run-1', ops: [{op: 'vessel.upsert', id: C.id, slug: C.slug, name: C.name, name_norm: 'LATEEXAMPLE', operator_id, status: 'active', profile_status: 'listed', first_seen_at: T0, last_seen_at: new Date(NOW).toISOString()}]};
    const {rows, errors} = await validateRegistry(s.db, request); assert.ok(rows?.length, JSON.stringify(errors));
    await applyRegistry(s.db, request, rows, new Date(NOW).toISOString());
  };
  await job(OP); assert.deepEqual(await ways(s, C), SHOWN, 'seen again with the same owner');
  await job(OTHER); assert.equal(s.sql.prepare('SELECT operator_id AS o FROM fleet_vessels WHERE id=?').get(C.id).o, OTHER); assert.deepEqual(await ways(s, C), OUT);
  await job(OP); assert.deepEqual(await ways(s, C), OUT, 'back again');
  const move = async operator_id => assert.equal((await s.admin('POST', `vessels/${B.id}`, {fields: {operator_id}})).status, 200);
  await move(OP); assert.deepEqual(await ways(s, B), SHOWN, 'the same owner');
  await move(OTHER); assert.deepEqual(await ways(s, B), OUT);
  await move(OP); assert.deepEqual(await ways(s, B), OUT, 'back again'); await move(OTHER);
  assert.deepEqual(await ways(s, B), OUT);
  assert.equal((await s.admin('POST', path, {...YES, consent_boats: [B.id]})).status, 400, 'not his any more');
  assert.equal((await s.admin('POST', `operators/${OTHER}`, {...YES, consent_boats: [B.id]})).status, 200); assert.deepEqual(await ways(s, B), SHOWN);
});

dbTest('an erase takes the boat out of the note on the yes, and the owner out of a boat that is nobody\'s now', async t => {
  const s = setup(t, {yes: false}); boat(s.sql, B);
  await s.admin('POST', `operators/${OP}`, {...YES, consent_boats: [A.id, B.id]});
  s.sql.prepare('UPDATE fleet_vessels SET operator_id=NULL WHERE id=?').run(B.id);
  const p = await previewErase(s.db, A.id), done = await eraseVessel(s.env, A.id, {confirm_name: A.name, cannot_be_undone: true, only_this_boats: p.numbers.filter(k => !k.other_boat).map(k => k.key)}, ADMIN, new Date(NOW).toISOString());
  assert.equal(done.status, 'ok', JSON.stringify(done));
  const all = ['fleet_outreach', 'fleet_operators', 'fleet_vessels'].map(table => JSON.stringify(s.sql.prepare(`SELECT * FROM ${table}`).all())).join('\n');
  assert.doesNotMatch(all, /Sea Example|a{32}/); assert.ok(!all.includes(OP), 'the owner had no other boat: nothing says who he was');
});

dbTest('nobody keeps the sitemap with the boats: no cache of ours, none of theirs', async t => {
  const s = setup(t), store = new Map();
  globalThis.caches = {default: {match: async r => store.get(r.url)?.clone(), put: async (r, response) => { store.set(r.url, response.clone()); }}};
  t.after(() => { delete globalThis.caches; });
  const map = async () => { const r = await s.get('/sitemap-advisor.xml'); return [r.headers.get('Cache-Control'), (await r.text()).includes('/boats/')]; };
  assert.deepEqual(await map(), ['no-store', true]); assert.equal(store.size, 0);
  s.env.PUBLIC_PAGES_ENABLED = 'false'; // Isolate fleet freshness from the forecast-dependent ports.
  assert.deepEqual(await map(), ['no-store', true]); assert.equal(store.size, 0);
  s.sql.exec("UPDATE fleet_vessels SET profile_status='hidden'");   // no time stamp moves
  assert.deepEqual(await map(), ['no-store', false]);
  s.env.FLEET_ENABLED = 'false';
  assert.deepEqual(await map(), ['public, max-age=3600', false], 'without boats it is saved as before'); assert.equal(store.size, 1);
});

dbTest('a removal that comes in while the page goes down opens no task', async t => {
  const s = setup(t), {addRequest} = await import('../server/fleet/page-requests.ts');
  // The page goes down after the form was read and before the task is written.
  const {batch} = s.env.DB, down = () => s.sql.exec("UPDATE fleet_vessels SET profile_status='hidden'"), removed = () => s.sql.prepare('SELECT removal_requested_at AS at FROM fleet_vessels WHERE id=?').get(A.id).at;
  s.env.DB.batch = async list => { down(); return batch.call(s.env.DB, list); };
  const send = async slug => { const r = await s.send('POST', `/boats/${slug}/fix`, {form: {kind: 'remove'}}); return [r.status, (await r.text()).replaceAll(slug, 'SLUG')]; }, late = await send(A.slug);
  s.env.DB.batch = batch; assert.deepEqual(late, await send('nobody-had-this')); assert.deepEqual([await s.requests(), removed()], [[], null]);
  assert.equal(await addRequest(s.db, A.id, {kind: 'remove', what: '', reach: ''}, {source: 'page', place: null, sender: 1}, NOW), false);
  assert.deepEqual([await s.requests(), removed()], [[], null]);
  await addRequest(s.db, A.id, {kind: 'remove', what: '', reach: ''}, {source: 'draft', place: null, sender: null}, NOW);
  assert.equal((await s.requests()).length, 1, 'the draft needs no page');
});
