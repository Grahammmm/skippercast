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
const {eraseCron, eraseVessel, previewErase} = await import('../server/fleet/erase.ts');
const worker = withSessions(deployed);

const ORIGIN = 'https://skippercast.com', ADMIN = 'admin-fleet-1', MEMBER = 'member-1', HOUR = 3600e3;
const NOW = Date.parse('2026-09-28T19:00:00Z');   // noon in Morro Bay, on the feed fixtures' day
const T0 = '2026-09-01T00:00:00.000Z', OP = 'operator-example-0001';
const A = {id: 'a'.repeat(32), slug: 'sea-example', name: 'Sea Example'}, B = {id: 'b'.repeat(32), slug: 'blue-example', name: 'Blue Example'};
const YES = {consent_status: 'content-sharing', consent_scope: ['profile'], consent_note: 'Signed at the dock (synthetic).', written_on: '2026-09-20', written_how: 'signed paper'};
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
    'tomorrow': {written_on: '2026-09-29'}, 'not how': {written_how: undefined}, 'by phone': {written_how: 'phone'}, 'no note': {consent_note: ' '}, 'a status that is no yes': {consent_status: 'contacted'}, 'declined': {consent_status: 'declined'},
  };
  for (const [why, part] of Object.entries(wrong)) {
    const r = await s.admin('POST', path, {...YES, ...part});
    assert.equal(r.status, 400, why); assert.ok(r.body.error, why);
  }
  assert.equal((await s.admin('POST', path, {consent_status: 'content-sharing', consent_scope: ['photos'], consent_note: 'By phone, for photos (synthetic).'})).status, 200, 'a yes by phone is still a note');
  assert.deepEqual(await ways(s), OUT, 'by phone');
  assert.equal((await s.admin('POST', path, {...YES, consent_scope: ['photos']})).status, 200);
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
  for (const [column, value] of [['consent_recorded_by', null], ['consent_recorded_at', null], ['consent_status', 'contacted'], ['consent_revoked_at', T0], ['consent_scope_json', null], ['consent_scope_json', '{"scope":["profile"'],
    ...[{written_on: undefined}, {written_on: '2026-02-30'}, {written_on: '2026-09-29'}, {written_on: 20260920}, {written_how: undefined}, {written_how: 'phone'}, {scope: ['photos']}].map(part => ['consent_scope_json', JSON.stringify({...scope, ...part})])]) {
    set(column, value);
    assert.deepEqual({...await ways(s), sitemap: false}, OUT, `${column} ${value}`);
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
      assert.match(text, /Wind \d+(–\d+)? kt/); assert.match(text, /Swell \d+(\.\d+)?(–\d+(\.\d+)?)? ft @ \d+/);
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
  s.sql.prepare('UPDATE fleet_operators SET consent_status=?,consent_scope_json=?,consent_recorded_at=?,consent_recorded_by=?').run('partner', JSON.stringify({scope: ['profile'], written_on: '2026-09-01', written_how: 'email'}), T0, ADMIN);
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
  boat(s.sql, B); await s.admin('POST', `operators/${OP}`, YES);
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
  boat(s.sql, B);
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
  const second = await s.fix({kind: 'remove'});
  assert.equal(second.status, 200, 'a double tap is answered the same'); assert.equal(visible(await second.text()), words);
  let tasks = await s.requests();
  assert.equal(tasks.length, 1); assert.equal(tasks[0].page_down, true);
  t.mock.timers.setTime(NOW + 2 * HOUR);
  assert.equal((await s.fix({kind: 'remove'})).status, 404, 'later the address is unknown');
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

dbTest('the erase of a boat takes its open tasks, and its name out of another boat\'s', async t => {
  const s = setup(t);
  boat(s.sql, B);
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
  boat(s.sql, B);
  const tap = (path, method = 'GET') => s.send(method, path);
  await tap(`/go/${A.slug}?t=booking&p=profile`); await tap(`/go/${A.slug}?t=booking&p=map`); await tap(`/go/${A.slug}?t=booking`, 'HEAD'); await tap(`/go/${B.slug}?t=booking&p=profile`); await s.get(`/boats/${A.slug}`);
  insert(s.sql, 'fleet_link_clicks', {vessel_id: A.id, target: 'website', placement: 'profile', day: '2026-09-02', count: 50});
  insert(s.sql, 'fleet_link_clicks', {vessel_id: A.id, target: 'booking', placement: 'profile', day: '2026-08-31', count: 7});
  insert(s.sql, 'fleet_link_clicks', {vessel_id: 'c'.repeat(32), target: 'booking', placement: 'profile', day: '2026-09-02', count: 90});
  assert.deepEqual((await s.admin('GET', `operators/${OP}`)).body.taps, [
    {month: '2026-09', vessel_id: B.id, name: B.name, count: 1}, {month: '2026-09', vessel_id: A.id, name: A.name, count: 2}, {month: '2026-08', vessel_id: A.id, name: A.name, count: 7}]);
});
