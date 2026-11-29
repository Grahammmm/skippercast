// Fishing friend slice 8, "how'd it go?" (server/advisor/outcomes.ts, the web routes
// GET /api/advisor/web/followup and POST /api/advisor/web/outcome, the trip_record action, FORGET ME):
// a one-day best-bets call is recorded per person, port and day; after the day the person's own web
// chat gets the question and one tap stores the answer on their own row. Off (ADVISOR_HOWD_IT_GO unset)
// nothing is asked or stored. Offline: real migrations in node:sqlite.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {memoryBucket} from './_advisor_r2.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../server/index.ts');
const {webChat} = await import('../server/routes/advisor.ts');
const {OUTCOMES, ASK_DAYS, recordTrip, pendingFollowUp, recordOutcome, weekdayOf} = await import('../server/advisor/outcomes.ts');
const {forgetContact, exportContact} = await import('../server/advisor/contacts.ts');
const {localDate, addDays} = await import('../server/advisor/answers/time.ts');
const {sha256} = await import('../server/advisor/ids.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const ORIGIN = 'https://skippercast.com';
const ON = {TEXT_ADVISOR_ENABLED: 'true', ADVISOR_HOWD_IT_GO: 'true'};
const ASSETS = {fetch: async request => new Response(new URL(request.url).pathname, {status: 299})};
const AT = '2026-11-29T12:00:00.000Z';
const quiet = async fn => { const saved = {log: console.log, warn: console.warn, error: console.error}; console.log = console.warn = console.error = () => {}; try { return await fn(); } finally { Object.assign(console, saved); } };
const request = (path, env, {method = 'GET', body, cookie, origin = ORIGIN} = {}) => worker.fetch(new Request(ORIGIN + path, {method, body,
  headers: {...(origin ? {Origin: origin} : {}), 'cf-connecting-ip': '203.0.113.9', ...(body ? {'Content-Type': 'application/json'} : {}), ...(cookie ? {Cookie: `sc_adv=${cookie}`} : {})}}), {ASSETS, ...env});
const contact = (sql, id, session = null) => sql.prepare(`INSERT INTO advisor_contacts(id,channel,role,language,status,source,web_session,created_at,updated_at,last_seen_at)
  VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, 'web', 'angler', 'en', 'active', 'web', session, AT, AT, AT);
const setup = () => { const {sql, db} = advisorDatabase(); return {sql, db, env: {...ON, DB: db, ADVISOR_MEDIA: memoryBucket()}}; };
const today = () => localDate(Date.now());
const trip = (tripDate, port = 'morro-bay') => ({port, tripDate, angler: 'small_boat'});

dbTest('recordTrip keeps one row per person, port and day, and refuses malformed input', async () => {
  const {sql, db} = setup();
  assert.equal(await recordTrip(db, 'c1', trip('2026-11-28'), AT), true);
  assert.equal(await recordTrip(db, 'c1', trip('2026-11-28'), AT), false, 'same day again: no second row');
  assert.equal(await recordTrip(db, 'c1', trip('2026-11-28', 'avila'), AT), true, 'another port is another trip');
  assert.equal(await recordTrip(db, 'c2', trip('2026-11-28'), AT), true, 'another person');
  for (const bad of [trip('Saturday'), trip('2026-11-28', 'morro bay'), {...trip('2026-11-28'), angler: ''}]) assert.equal(await recordTrip(db, 'c1', bad, AT), false);
  assert.equal(await recordTrip(db, 'c 1', trip('2026-11-28'), AT), false);
  const rows = sql.prepare('SELECT contact_id,port,trip_date,angler,result,answered_at FROM advisor_trip_outcomes ORDER BY contact_id,port').all();
  assert.deepEqual(rows.map(r => ({...r})), [
    {contact_id: 'c1', port: 'avila', trip_date: '2026-11-28', angler: 'small_boat', result: null, answered_at: null},
    {contact_id: 'c1', port: 'morro-bay', trip_date: '2026-11-28', angler: 'small_boat', result: null, answered_at: null},
    {contact_id: 'c2', port: 'morro-bay', trip_date: '2026-11-28', angler: 'small_boat', result: null, answered_at: null},
  ]);
});

dbTest('pendingFollowUp asks about the latest finished, unanswered day of that person within the window only', async () => {
  const {db} = setup();
  const now = '2026-11-29';
  assert.equal(await pendingFollowUp(db, 'c1', now), null, 'nothing recorded');
  await recordTrip(db, 'c1', trip(now), AT);                       // today: not over yet
  await recordTrip(db, 'c1', trip('2026-11-30'), AT);              // ahead
  await recordTrip(db, 'c2', trip('2026-11-28'), AT);              // someone else's
  await recordTrip(db, 'c1', trip(addDays(now, -ASK_DAYS - 1)), AT); // too old
  assert.equal(await pendingFollowUp(db, 'c1', now), null);
  await recordTrip(db, 'c1', trip(addDays(now, -ASK_DAYS)), AT);
  assert.deepEqual(await pendingFollowUp(db, 'c1', now), {id: (await pendingFollowUp(db, 'c1', now)).id, trip_date: '2026-11-22', day: 'Sunday'}, 'oldest day still asked');
  await recordTrip(db, 'c1', trip('2026-11-28'), AT);
  const latest = await pendingFollowUp(db, 'c1', now);
  assert.equal(latest.trip_date, '2026-11-28'); assert.equal(latest.day, 'Saturday');
  assert.equal(await recordOutcome(db, 'c1', latest.id, 'slow', AT), true);
  assert.equal((await pendingFollowUp(db, 'c1', now)).trip_date, '2026-11-22', 'answered days are not asked again');
  assert.equal(await pendingFollowUp(db, 'c1', 'not a date'), null);
  assert.equal(weekdayOf('2026-12-05'), 'Saturday');
});

dbTest('recordOutcome stores one known answer on the person\'s own unanswered row only', async () => {
  const {sql, db} = setup();
  await recordTrip(db, 'c1', trip('2026-11-28'), AT);
  const {id} = sql.prepare('SELECT id FROM advisor_trip_outcomes').get();
  assert.deepEqual([...OUTCOMES], ['good', 'slow', 'skunked', 'didnt_go']);
  assert.equal(await recordOutcome(db, 'c2', id, 'good', AT), false, 'not their row');
  assert.equal(await recordOutcome(db, 'c1', id, 'great', AT), false, 'not an answer');
  assert.equal(await recordOutcome(db, 'c1', 'x y', 'good', AT), false);
  assert.equal(await recordOutcome(db, 'c1', id, 'skunked', AT), true);
  assert.equal(await recordOutcome(db, 'c1', id, 'good', AT), false, 'answered once');
  assert.deepEqual({...sql.prepare('SELECT result,answered_at FROM advisor_trip_outcomes').get()}, {result: 'skunked', answered_at: AT});
});

dbTest('the web routes: off asks nothing and stores nothing; on, the visitor gets their own question and one tap stores it', async () => {
  const {sql, db, env} = setup();
  const session = 'S'.repeat(43), other = 'O'.repeat(43);
  contact(sql, 'c1', await sha256(session)); contact(sql, 'c2', await sha256(other));
  const yesterday = addDays(today(), -1);
  await recordTrip(db, 'c1', trip(yesterday), AT);
  const {id} = sql.prepare('SELECT id FROM advisor_trip_outcomes').get();
  const off = {...env, ADVISOR_HOWD_IT_GO: undefined};
  assert.deepEqual(await (await request('/api/advisor/web/followup', off, {cookie: session})).json(), {follow_up: null});
  assert.equal((await quiet(() => request('/api/advisor/web/outcome', off, {method: 'POST', cookie: session, body: JSON.stringify({id, result: 'good'})}))).status, 404);

  const asked = await request('/api/advisor/web/followup', env, {cookie: session});
  assert.equal(asked.status, 200); assert.equal(asked.headers.get('Set-Cookie'), null, 'a GET never issues a cookie');
  assert.deepEqual(await asked.json(), {follow_up: {id, trip_date: yesterday, day: weekdayOf(yesterday)}});
  assert.deepEqual(await (await request('/api/advisor/web/followup', env, {cookie: other})).json(), {follow_up: null}, 'not someone else\'s');
  assert.deepEqual(await (await request('/api/advisor/web/followup', env, {})).json(), {follow_up: null}, 'no cookie, nothing');

  const post = (cookie, payload, origin) => quiet(() => request('/api/advisor/web/outcome', env, {method: 'POST', cookie, body: JSON.stringify(payload), origin}));
  assert.equal((await post(session, {id, result: 'good'}, 'https://evil.example')).status, 400, 'Origin checked (requireOrigin)');
  for (const path of ['/api/advisor/web/followup', '/api/advisor/web/outcome'])
    assert.equal((await quiet(() => request(path, {DB: db, ADVISOR_HOWD_IT_GO: 'true'}, {method: path.endsWith('outcome') ? 'POST' : 'GET', cookie: session, body: path.endsWith('outcome') ? JSON.stringify({id, result: 'good'}) : undefined}))).status, 404, `${path} dark with the advisor off`);
  assert.equal((await post(other, {id, result: 'good'})).status, 404, 'another visitor cannot answer it');
  assert.equal((await post(null, {id, result: 'good'})).status, 404);
  assert.equal((await post(session, {id, result: 'meh'})).status, 404);
  const stored = await post(session, {id, result: 'didnt_go'});
  assert.equal(stored.status, 200); assert.deepEqual(await stored.json(), {ok: true});
  assert.equal(sql.prepare('SELECT result FROM advisor_trip_outcomes').get().result, 'didnt_go');
  assert.equal((await post(session, {id, result: 'good'})).status, 404, 'once');
  assert.deepEqual(await (await request('/api/advisor/web/followup', env, {cookie: session})).json(), {follow_up: null});
});

dbTest('a turn\'s trip_record action is stored for the web visitor (consumer), once per day', async t => {
  const {sql, env} = setup();
  const day = addDays(today(), 2);
  webChat.handler = async () => ({intent: 'best_bets', actions: [{type: 'send_text', text: 'Saturday looks fine.'}, {type: 'trip_record', port: 'morro-bay', tripDate: day, angler: 'kayak'}]});
  t.after(() => { delete webChat.handler; });
  const send = cookie => quiet(() => request('/api/advisor/web/message', env, {method: 'POST', cookie, body: JSON.stringify({text: 'Can I go Saturday?'})}));
  const first = await send(null);
  assert.equal(first.status, 200);
  const cookie = /^sc_adv=([\w-]+);/.exec(first.headers.get('Set-Cookie'))[1];
  await send(cookie);
  const rows = sql.prepare('SELECT t.port,t.trip_date,t.angler,c.web_session FROM advisor_trip_outcomes t JOIN advisor_contacts c ON c.id=t.contact_id').all();
  assert.deepEqual(rows.map(r => ({...r})), [{port: 'morro-bay', trip_date: day, angler: 'kayak', web_session: await sha256(cookie)}]);
});

dbTest('the web phone link keeps every answer: a web answer fills the phone\'s unanswered same day; both answered, the phone\'s stays', async t => {
  const {sql, db, env} = setup();
  const session = 'W'.repeat(43);
  contact(sql, 'w1', await sha256(session)); contact(sql, 'p1');
  const answered = async (who, date, result, at) => { await recordTrip(db, who, trip(date), AT);
    if (result) sql.prepare('UPDATE advisor_trip_outcomes SET result=?,answered_at=? WHERE contact_id=? AND trip_date=?').run(result, at, who, date); };
  const WEB_AT = '2026-11-29T13:00:00.000Z', PHONE_AT = '2026-11-29T11:00:00.000Z';
  await answered('p1', '2026-11-28', null); await answered('w1', '2026-11-28', 'good', WEB_AT);        // collision: only the web answered
  await answered('p1', '2026-11-27', 'slow', PHONE_AT); await answered('w1', '2026-11-27', 'good', WEB_AT); // both answered
  await answered('p1', '2026-11-26', 'skunked', PHONE_AT); await answered('w1', '2026-11-26', null);   // only the phone answered
  await answered('w1', '2026-11-25', 'didnt_go', WEB_AT);                                              // no collision
  await answered('w1', '2026-11-24', null);                                                            // no collision, unanswered
  await answered('p1', '2026-11-23', null);                                                            // the phone's own
  webChat.handler = async () => ({intent: 'link.done', actions: [{type: 'link_merge', phoneContactId: 'p1'}]});
  t.after(() => { delete webChat.handler; });
  assert.equal((await quiet(() => request('/api/advisor/web/message', env, {method: 'POST', cookie: session, body: JSON.stringify({text: '123456'})}))).status, 200);
  assert.equal(sql.prepare("SELECT count(*) AS n FROM advisor_contacts WHERE id='w1'").get().n, 0, 'the web contact is gone (linked)');
  const rows = sql.prepare('SELECT contact_id,trip_date,result,answered_at FROM advisor_trip_outcomes ORDER BY trip_date DESC').all().map(r => ({...r}));
  assert.deepEqual(rows, [
    {contact_id: 'p1', trip_date: '2026-11-28', result: 'good', answered_at: WEB_AT},
    {contact_id: 'p1', trip_date: '2026-11-27', result: 'slow', answered_at: PHONE_AT},
    {contact_id: 'p1', trip_date: '2026-11-26', result: 'skunked', answered_at: PHONE_AT},
    {contact_id: 'p1', trip_date: '2026-11-25', result: 'didnt_go', answered_at: WEB_AT},
    {contact_id: 'p1', trip_date: '2026-11-24', result: null, answered_at: null},
    {contact_id: 'p1', trip_date: '2026-11-23', result: null, answered_at: null},
  ]);
  assert.equal((await pendingFollowUp(db, 'p1', '2026-11-29')).trip_date, '2026-11-24', 'an answered day is never asked again after the link');
});

dbTest('FORGET ME deletes the person\'s trips and answers, and nobody else\'s; "send me my data" includes them', async () => {
  const {sql, db} = setup();
  contact(sql, 'c1'); contact(sql, 'c2');
  await recordTrip(db, 'c1', trip('2026-11-28'), AT); await recordTrip(db, 'c2', trip('2026-11-27'), AT);
  await recordOutcome(db, 'c1', sql.prepare("SELECT id FROM advisor_trip_outcomes WHERE contact_id='c1'").get().id, 'good', AT);
  assert.deepEqual((await exportContact(db, 'c1')).trips.map(r => ({...r})), [{port: 'morro-bay', trip_date: '2026-11-28', angler: 'small_boat', result: 'good', created_at: AT, answered_at: AT}]);
  await forgetContact(db, undefined, 'c1', new Date(AT));
  assert.deepEqual(sql.prepare('SELECT contact_id FROM advisor_trip_outcomes').all().map(r => r.contact_id), ['c2']);
});
