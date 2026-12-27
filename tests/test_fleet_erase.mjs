// Erase a boat from every store (server/fleet/erase.ts, server/fleet/do-not-collect.ts; design § 5 Retention).
// Contract: after an erase nothing in the database says which boat it was, another boat of the same operator keeps
// every row, no job can store the boat again, and a restored database is erased again before a page answers.
// Made-up boats, example.com addresses and an in-memory database with the real migrations only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync, mkdtempSync, rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {advisorDatabase, sqliteUnavailable, WRITTEN_YES} from './_advisor_d1.mjs';
import {withSessions} from './fixtures/test-sessions.mjs';
import {TRIP_TERMS} from '../web/trip-page-terms.ts';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html', '/admin.html': '/admin.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: deployed} = await import('../server/index.ts');
const {fleetJobs} = await import('../server/routes/fleet.ts');
const {RULES, OUTSIDE, OWNER_TEXT, LIST_COPY, SWEEPING, FLEET_REGIONS, confirmNumber, listErasures, previewErase, settle, sweep, eraseVessel, legalDemand, restoredGuard, eraseCron, barredPosts} = await import('../server/fleet/erase.ts');
const {DoNotCollect, listKey, sign} = await import('../server/fleet/do-not-collect.ts');
const {reviewId} = await import('../server/fleet/ids.ts');
const {ERASE_COPY, storeState} = await import('../web/admin/fleet-copy.ts');
const worker = withSessions(deployed);
const skip = sqliteUnavailable ?? false;

const ORIGIN = 'https://skippercast.com', ADMIN = 'admin-fleet-1', T0 = '2026-10-01T09:00:00.000Z', NOW = '2026-10-05T09:00:00.000Z', LATER = '2026-10-05T10:01:00.000Z';
const sha = s => createHash('sha256').update(s, 'utf8').digest('hex'), id32 = s => sha(s).slice(0, 32);
const A = {id: id32('CA:uscg:9900001'), name: 'Sea Example', slug: 'sea-example', norm: 'SEAEXAMPLE', doc: '9900001', reg: 'CF1234ZZ', hin: 'ZZZ00001A123', cs: 'WZZ9901', mmsi: '366999001', alias: 'Old Lantern', boat: 'advisor-boat-aaaa', trip: id32('trip-a')};
const B = {id: id32('CA:uscg:9900002'), name: 'Sea Example II', slug: 'sea-example-ii', norm: 'SEAEXAMPLE2', doc: '9900002', reg: 'CF5678ZZ', hin: 'ZZZ00002B123', cs: 'WZZ9902', mmsi: '366999002', alias: 'New Lantern', boat: 'advisor-boat-bbbb', trip: id32('trip-b')};
const OP = 'operator-example-0001';
const insert = (sql, table, row) => sql.prepare(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));

/** One row at least in every table for a boat, the way its writer stores it. */
function fill(sql, b) {
  const n = b === A ? 'a' : 'b', times = {created_at: T0, updated_at: T0}, seen = {first_seen_at: T0, last_seen_at: T0}, season = b === A ? '2026' : '2025';
  insert(sql, 'fleet_vessels', {id: b.id, region: 'CA', slug: b.slug, name: b.name, name_norm: b.norm, operator_id: OP, page_yes_operator_id: OP, port_id: 'morro-bay', vessel_class: 'six-pack', uscg_doc: b.doc, state_reg: b.reg, hull_id: b.hin,
    call_sign: b.cs, mmsi: b.mmsi, website: `https://${b.slug}.example.com/`, profile_status: 'listed', ...seen, ...times});
  insert(sql, 'fleet_vessel_facts', {id: id32('fact' + n), vessel_id: b.id, field: 'mmsi', value_json: JSON.stringify(b.mmsi), value_key: 'k', source_id: 'operator-site', source_url: `https://example.com/${b.slug}.html`, method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seen});
  insert(sql, 'fleet_aliases', {vessel_id: b.id, alias_norm: b.alias.replace(' ', '').toUpperCase(), alias: b.alias, kind: 'former-name', ...seen});
  insert(sql, 'fleet_offerings', {id: id32('offer' + n), vessel_id: b.id, name: 'Full day', trip_type: 'full-day', updated_at: T0});
  insert(sql, 'fleet_departures', {id: id32('dep' + n), offering_id: id32('offer' + n), vessel_id: b.id, date: '2026-10-09', source_url: 'https://example.com/s', retrieved_at: T0});
  insert(sql, 'fleet_reviews', {id: id32('review' + n), region: 'CA', kind: 'class', subject_id: b.id, candidate_json: JSON.stringify({name: b.name}), opened_at: T0});
  insert(sql, 'fleet_changes', {id: id32('change' + n), vessel_id: b.id, kind: 'renamed', before_json: JSON.stringify(b.alias), after_json: JSON.stringify(b.name), detected_at: T0});
  insert(sql, 'fleet_link_clicks', {vessel_id: b.id, target: 'website', placement: 'profile', day: '2026-10-01', count: 3});
  insert(sql, 'fleet_page_requests', {id: id32('request' + n), vessel_id: b.id, kind: 'fix', what: `${b.name} carries six`, reach: 'owner@example.com', source: 'page', created_at: T0, due_at: NOW});
  insert(sql, 'fleet_ais_watch', {region: 'CA', mmsi: b.mmsi, vessel_id: b.id, match_method: 'fcc-uls', confidence: 1, status: 'watched', ais_name: b.name.toUpperCase(), ais_call_sign: b.cs, ...seen, updated_at: T0});
  insert(sql, 'fleet_trips', {id: b.trip, region: 'CA', vessel_id: b.id, mmsi: b.mmsi, departed_at: T0, local_date: '2026-10-01', season, source: 'aisstream', rights: 'internal-only', classifier_version: '1', computed_at: T0});
  insert(sql, 'fleet_segments', {id: id32('seg' + n), trip_id: b.trip, seq: 1, kind: 'drift-anchor', started_at: T0, ended_at: NOW});
  insert(sql, 'fleet_events', {id: id32('event' + n), trip_id: b.trip, segment_id: id32('seg' + n), vessel_id: b.id, region: 'CA', kind: 'drift-anchor', lat: 35, lon: -121, started_at: T0, ended_at: NOW, dwell_min: 60, season, source: 'aisstream', rights: 'internal-only', classifier_version: '1'});
  insert(sql, 'fleet_aggregates', {id: id32('cell' + n), region: 'CA', module: 'grid', params_json: '{}', cell_id: 'c' + n, lat: 35, lon: -121, season, kind: 'drift-anchor', vessels_n: 1, rights: 'internal-only', computed_at: T0});
  insert(sql, 'fleet_segment_labels', {id: 'label-' + n, trip_id: b.trip, started_at: T0, ended_at: NOW, label: 'fishing', labeller: 'agent:x', created_at: T0});
  insert(sql, 'fleet_trip_reports', {trip_id: b.trip, report_kind: 'advisor', report_ref: 'report-' + n, match: 'boat-date', confidence: 0.9, created_at: T0});
  insert(sql, 'advisor_boats', {id: b.boat, slug: b.slug + '-text', name: b.name, port: b === A ? 'morro-bay' : 'avila', region: 'morro-bay', status: 'verified', fleet_vessel_id: b.id, ...times});
  insert(sql, 'advisor_contacts', {id: 'contact-' + n, channel: 'web', boat_id: b.boat, last_seen_at: T0, ...times});
  insert(sql, 'advisor_crew', {boat_id: b.boat, contact_id: 'contact-1', added_by: 'x', added_at: T0});
  insert(sql, 'advisor_media', {id: 'media-' + n, contact_id: 'contact-1', boat_id: b.boat, kind: 'image', mime: 'image/jpeg', bytes: 1, r2_key: `advisor/media/contact-1/media-${n}.jpg`, sha256: 'x', created_at: T0});
  insert(sql, 'advisor_reports', {id: 'report-' + n, boat_id: b.boat, region: 'morro-bay', port: 'morro-bay', report_date: '2026-10-01', counts_json: '[]', source: 'text', status: 'published', ...times});
  insert(sql, 'advisor_report_edits', {id: 'edit-' + n, report_id: 'report-' + n, patch_json: '[]', created_at: T0});
  insert(sql, 'advisor_posts', {id: 'post-' + n, kind: 'photo', region: 'morro-bay', boat_id: b.boat, media_json: '[]', caption: `Aboard ${b.name}`, targets_json: '[]', ig_media_id: 'ig-' + n, created_by: 'x', ...times});
  insert(sql, 'advisor_post_stats', {post_id: 'post-' + n, platform: 'instagram', day: '2026-10-02', raw_json: '{}', fetched_at: T0});
  insert(sql, 'advisor_reviews', {id: 'areview-' + n, kind: 'report', ref_id: 'report-' + n, reason: 'x', opened_at: T0});
  insert(sql, 'advisor_review_events', {id: 'aevent-' + n, review_id: 'areview-' + n, kind: 'report', decision: 'approve', actor: 'x'});
  insert(sql, 'advisor_daily_answers', {key: `${b === A ? 'morro-bay' : 'avila'}:2026-10-01`, text_en: `${b.name} did well`, text_es: b.name, inputs_hash: 'x', generated_at: T0});
  insert(sql, 'job_state', {key: 'advisor.boat-note.' + b.boat, value: `"${b.name}"`, updated_at: T0});
}
function setup({both = true} = {}) {
  const {sql, db} = advisorDatabase();
  insert(sql, 'users', {id: ADMIN, created_at: T0, role: 'admin'});
  insert(sql, 'fleet_operators', {id: OP, region: 'CA', slug: 'sea-example-sportfishing', name: 'Sea Example Sportfishing', lead_score_json: JSON.stringify({why: [{boat: A.name}]}),
    consent_status: 'content-sharing', consent_scope_json: WRITTEN_YES, consent_recorded_by: ADMIN, consent_recorded_at: T0, created_at: T0, updated_at: T0});
  insert(sql, 'fleet_outreach', {id: 'out-1', operator_id: OP, kind: 'note', body: `Spoke about ${A.name}`, created_by: ADMIN, created_at: T0});
  insert(sql, 'fleet_runs', {id: 'run-1:ingest', region: 'CA', step: 'ingest', sink: 'worker', started_at: T0, counts_json: JSON.stringify({renamed: [A.name]}), error: `slug: ${A.slug} already taken`});
  insert(sql, 'fleet_runs', {id: 'run-2:ingest', region: 'CA', step: 'ingest', sink: 'worker', started_at: T0, counts_json: JSON.stringify({renamed: [B.name]}), error: `slug: ${B.slug} already taken`});
  insert(sql, 'fleet_ais_hours', {region: 'CA', hour: T0, messages: 5});
  insert(sql, 'advisor_messages', {id: 'message-1', contact_id: 'contact-9', direction: 'in', channel: 'web', status: 'done', body: `Is ${A.name} going out?`, created_at: T0});
  fill(sql, A);
  if (both) fill(sql, B);
  return {sql, db, bucket: fakeBucket(['advisor/media/contact-1/media-a.jpg', 'advisor/derived/media-a/s.webp', 'advisor/media/contact-1/media-b.jpg', 'advisor/derived/media-b/s.webp', 'advisor/exports/contact-a/2026-10-02.json', 'advisor/exports/contact-b/2026-10-02.json'])};
}
function fakeBucket(keys) {
  const store = new Map(keys.map(k => [k, 'x']));
  const etag = k => store.has(k) ? `"${sha(String(store.get(k)))}"` : null;
  return {store, fail: null, async get(k) { const text = store.get(k); return store.has(k) ? {httpEtag: etag(k), json: async () => JSON.parse(text)} : null; },
    /** As R2: a write whose condition no longer holds changes nothing and returns null. */
    async put(k, v, {onlyIf} = {}) {
      if (this.fail === 'put') throw Error('storage down');
      if ((onlyIf?.get('If-Match') && onlyIf.get('If-Match') !== etag(k)) || (onlyIf?.get('If-None-Match') === '*' && store.has(k))) return null;
      store.set(k, v); return {key: k};
    },
    async list({prefix = ''} = {}) { return {objects: [...store.keys()].filter(k => k.startsWith(prefix)).map(key => ({key})), truncated: false}; },
    async delete(k) { if (this.fail === 'delete') throw Error('storage down'); for (const key of [].concat(k)) store.delete(key); }};
}
const env = (db, bucket, extra) => ({ASSETS: {fetch: async () => new Response('asset', {status: 299})}, DB: db, FLEET_ENABLED: 'true', ...(bucket ? {ADVISOR_MEDIA: bucket} : {}), ...extra});
const call = async (e, method, path, payload) => {
  const response = await worker.fetch(new Request(ORIGIN + path, {method, headers: {'Content-Type': 'application/json', Origin: ORIGIN, 'x-test-owner': ADMIN, Authorization: 'Bearer good'}, ...(payload ? {body: JSON.stringify(payload)} : {})}), e, {waitUntil() {}});
  const text = await response.text(); let body; try { body = JSON.parse(text); } catch { body = text; }
  return {status: response.status, body};
};
const quiet = async run => { const error = console.error; console.error = () => {}; try { return await run(); } finally { console.error = error; } };
/** Every number and name of the boat that a person can confirm, as the preview shows them. */
const all = async (db, b = A) => ((await previewErase(db, b.id))?.numbers ?? []).filter(n => !n.other_boat).map(n => n.key);
const CONFIRM = async (db, b = A) => ({confirm_name: b.name, cannot_be_undone: true, only_this_boats: await all(db, b)});
/** The erase in which he confirms all of them, or only those in `only`. */
const erase = async (e, b = A, at = NOW, only) => eraseVessel(e, b.id, {...await CONFIRM(e.DB, b), ...(only ? {only_this_boats: only} : {})}, ADMIN, at);
const tables = sql => sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
const dump = sql => Object.fromEntries(tables(sql).filter(t => !['request_limits', 'sessions'].includes(t)).map(t => [t, sql.prepare(`SELECT * FROM ${t}`).all().map(r => JSON.stringify(r))]));
/** Rows that say it is boat A: any id, number, name or link of it, but not "Sea Example II" or "Sea Example Sportfishing". */
const WORDS = [A.id, A.doc, A.reg, A.hin, A.cs, A.mmsi, A.norm, A.alias, 'OLDLANTERN', A.boat, A.trip, A.name, A.slug];
const traces = sql => Object.entries(dump(sql)).flatMap(([t, rows]) => rows.filter(r => {
  const text = r.toLowerCase().replaceAll('sea example ii', '').replaceAll('sea-example-ii', '').replaceAll('seaexample2', '').replaceAll('sea example sportfishing', '').replaceAll('sea-example-sportfishing', '');
  return WORDS.some(w => text.includes(w.toLowerCase()));
}).map(r => `${t}: ${r}`));
const receipts = (id, extra = {}) => ({receipts: Object.entries(OUTSIDE).filter(([, s]) => s.who === 'box').map(([store]) => ({erasure_id: id, store, region: 'CA', removed: 2, remaining: 0, ...extra}))});

let saved;
test.before(() => { saved = fleetJobs.verify; fleetJobs.verify = async token => token === 'good' && {repository: 'Grahammmm/skippercast', jti: 'j', workflow_ref: 'x'}; });
test.after(() => { fleetJobs.verify = saved; });

test('every table that can hold a boat has a rule, read from the migrated schema', {skip}, () => {
  const {sql} = advisorDatabase(), LINKS = /^(?:.*_)?(?:vessel_id|boat_id|mmsi|operator_id)$/;
  const undecided = tables(sql).filter(t => !RULES[t] && (t.startsWith('fleet_') || sql.prepare(`PRAGMA table_info(${t})`).all().some(c => LINKS.test(c.name))));
  assert.deepEqual(undecided, [], 'decide in server/fleet/erase.ts RULES what an erase does with these');
  assert.deepEqual(Object.keys(RULES).filter(t => !tables(sql).includes(t)), []);
});

test('an erase leaves nothing about the boat in any table, and every row of the operator\'s other boat', {skip}, async () => {
  const {sql, db, bucket} = setup();
  // Seed the same admin acceptance as withSessions before taking the all-table snapshot.
  insert(sql, 'terms_acceptance', {id: 'test-' + ADMIN, account: ADMIN, version: TRIP_TERMS.version, words: TRIP_TERMS.en.box, language: 'en', accepted_at: T0});
  const before = dump(sql);
  for (const [table, rule] of Object.entries(RULES)) if (!rule.startsWith('kept') && table !== 'fleet_legal_holds') assert.ok(before[table].length, `${table} has a row to erase`);
  assert.ok(traces(sql).length > 20);
  const preview = (await call(env(db, bucket), 'GET', `/api/admin/fleet/vessels/${A.id}/erase`)).body;
  assert.equal(preview.name, A.name); assert.equal(preview.rows.fleet_trips, 1); assert.deepEqual(preview.look_alikes, []); assert.equal(preview.operator_too, false);
  assert.deepEqual(dump(sql), before, 'the preview writes nothing');

  for (const bad of [{}, {confirm_name: A.name}, {confirm_name: 'sea example', cannot_be_undone: true}]) assert.equal((await call(env(db, bucket), 'POST', `/api/admin/fleet/vessels/${A.id}/erase`, bad)).status, 400);
  assert.deepEqual(dump(sql).fleet_vessels, before.fleet_vessels);
  const done = await call(env(db, bucket), 'POST', `/api/admin/fleet/vessels/${A.id}/erase`, await CONFIRM(db));
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(traces(sql), []);

  const after = dump(sql);
  for (const table of Object.keys(RULES)) if (!RULES[table].startsWith('kept')) {
    const mine = before[table].filter(r => [B.id, B.boat, B.trip, B.name, B.mmsi, '-b"', id32('cellb')].some(w => r.includes(w)));
    for (const r of mine) assert.ok(after[table].includes(r), `${table} lost a row of the other boat: ${r}`);
  }
  assert.equal(after.fleet_operators.length, 1); assert.equal(JSON.parse(after.fleet_operators[0]).lead_score_json, '{"why":[{"boat":"[erased boat]"}]}');
  assert.equal(after.fleet_runs.length, 2, 'the run stays, its detail is blank'); assert.deepEqual(after.fleet_ais_hours, before.fleet_ais_hours);
  assert.deepEqual([...bucket.store.keys()].sort(), ['advisor/derived/media-b/s.webp', 'advisor/exports/contact-b/2026-10-02.json', 'advisor/media/contact-1/media-b.jpg', LIST_COPY]);

  // The audit line: when, who, how many rows. The list and the audit line share nothing.
  const [line] = sql.prepare('SELECT * FROM fleet_erasures').all(), gone = Object.keys(before).reduce((n, t) => n + before[t].length - after[t].length, 0);
  assert.deepEqual(Object.keys(line), ['id', 'requested_at', 'requested_by', 'rows_n', 'finished_at']);
  assert.equal(line.requested_by, ADMIN); assert.equal(line.finished_at, null);
  const added = after.fleet_do_not_collect.length + after.fleet_erasures.length + after.fleet_erasure_jobs.length + 1;   // and the page version
  assert.equal(line.rows_n, gone + added + 4, 'every deleted row and the four changed ones');
  assert.ok(!JSON.stringify(after.fleet_do_not_collect).includes(line.id));
});

test('what was written about another boat or about nobody loses the name and keeps the rest', {skip}, async () => {
  const {sql, db, bucket} = setup(), get = (table, id, column) => sql.prepare(`SELECT ${column} AS v FROM ${table} WHERE id=?`).get(id)?.v, seen = {first_seen_at: T0, last_seen_at: T0};
  const said = `Beside ${A.name.toUpperCase()} and ${B.name}`, left = `Beside [erased boat] and ${B.name}`;
  sql.prepare('UPDATE advisor_boats SET instagram=? WHERE id=?').run('@sea_example_fish', A.boat);
  // Another boat's change log and facts, and a radio nobody was matched to.
  insert(sql, 'fleet_changes', {id: 'change-names-it', vessel_id: B.id, kind: 'operator-changed', before_json: JSON.stringify({with: A.name}), after_json: JSON.stringify('no'), detected_at: T0});
  insert(sql, 'fleet_changes', {id: 'change-by-number', vessel_id: B.id, kind: 'mmsi-changed', before_json: JSON.stringify(A.mmsi), after_json: JSON.stringify(B.mmsi), detected_at: T0});
  for (const [mmsi, ais_name, ais_call_sign] of [['366999070', A.name.toUpperCase(), null], ['366999071', null, A.cs], ['366999072', 'OTHER', null]])
    insert(sql, 'fleet_ais_watch', {region: 'CA', mmsi, vessel_id: null, match_method: 'ais-static-name', confidence: 0.5, status: 'candidate', ais_name, ais_call_sign, ...seen, updated_at: T0});
  // Its facts and reviews: an address, a list, a radio number where a number belongs, what somebody decided. And a review of nobody, whose candidate is the boat.
  const fact = (id, field, value, url) => insert(sql, 'fleet_vessel_facts', {id: id32(id), vessel_id: B.id, field, value_json: JSON.stringify(value), value_key: id, source_id: 'osint', source_url: url, method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seen});
  fact('f-list', 'fleet', [A.name, B.name], `https://example.com/${A.slug}.html`); fact('f-number', 'heard-beside', A.mmsi, 'https://example.com/x');
  insert(sql, 'fleet_reviews', {id: id32('r-of-b'), region: 'CA', kind: 'merge', subject_id: B.id, candidate_json: JSON.stringify({name: B.name, near: A.name}), decision_json: JSON.stringify({note: said, keep: 2}), status: 'done', opened_at: T0});
  insert(sql, 'fleet_reviews', {id: id32('r-of-none'), region: 'CA', kind: 'merge', subject_id: null, candidate_json: JSON.stringify({name: A.name, keys: {uscg_doc: A.doc}}), opened_at: T0});
  insert(sql, 'fleet_reviews', {id: id32('r-of-other'), region: 'CA', kind: 'merge', subject_id: null, candidate_json: JSON.stringify({name: 'Other', keys: {uscg_doc: '9900555'}}), proposal_json: JSON.stringify({vessel_id: A.id}), opened_at: T0});
  // Free text: chats, a note on another operator, notes and labels of the other boat.
  insert(sql, 'advisor_messages', {id: 'message-2', contact_id: 'contact-9', direction: 'out', channel: 'web', status: 'sent', body: said, created_at: T0});
  insert(sql, 'advisor_messages', {id: 'message-3', contact_id: 'contact-9', direction: 'in', channel: 'web', status: 'done', body: 'What is biting?', created_at: T0});
  insert(sql, 'fleet_outreach', {id: 'out-2', operator_id: 'operator-example-0002', kind: 'note', body: said, created_by: ADMIN, created_at: T0});
  const TEXTS = [['advisor_messages', 'message-2', 'body'], ['fleet_outreach', 'out-2', 'body'], ['advisor_reports', 'report-b', 'notes'], ['advisor_reviews', 'areview-b', 'note'], ['fleet_offerings', id32('offerb'), 'name'],
    ['fleet_departures', id32('depb'), 'load_text'], ['fleet_segment_labels', 'label-b', 'basis']];
  for (const [table, id, column] of TEXTS) sql.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(said, id);
  // A daily post and a roundup name several boats; one still waits, one is on Instagram.
  for (const [id, status, ig] of [['daily-1', 'scheduled', null], ['daily-2', 'posted', 'ig-daily-2']]) {
    insert(sql, 'advisor_posts', {id, kind: 'daily', region: 'morro-bay', boat_id: null, media_json: '[]', caption: said, collaborators_json: JSON.stringify(['sea_example_fish']), targets_json: '[]', status, ig_media_id: ig, created_by: 'engine', created_at: T0, updated_at: T0});
    insert(sql, 'job_state', {key: 'advisor.graphic.' + id, value: JSON.stringify({lines: ['12 lingcod']}), updated_at: T0}); bucket.store.set(`advisor/posts/${id}/daily.jpg`, 'x');
  }
  insert(sql, 'job_state', {key: 'advisor.flow.contact-9', value: JSON.stringify({boat: A.name}), updated_at: T0});
  insert(sql, 'job_state', {key: 'advisor.caption.media-a', value: '"A calm day"', updated_at: T0});
  insert(sql, 'job_state', {key: 'advisor.flow.contact-8', value: JSON.stringify({boat: B.name}), updated_at: T0});

  const out = await erase(env(db, bucket));
  assert.equal(out.status, 'ok'); assert.ok(!JSON.stringify(dump(sql)).includes('sea_example_fish'));
  assert.deepEqual(traces(sql).map(r => [r.slice(0, 13), r.includes('366999070') || r.includes(B.id)]), [['fleet_ais_wat', true]], 'only the radio, which a person has to look at');
  for (const [table, id, column] of TEXTS) assert.equal(get(table, id, column), left, `${table}.${column}`);
  assert.equal(get('advisor_messages', 'message-1', 'body'), 'Is [erased boat] going out?'); assert.equal(get('advisor_messages', 'message-3', 'body'), 'What is biting?');
  assert.deepEqual(sql.prepare('SELECT alias FROM fleet_aliases ORDER BY alias').all().map(r => r.alias), [B.alias]); // Rows of another boat stay, without the name.
  assert.deepEqual(['change-names-it', 'change-by-number'].map(id => [get('fleet_changes', id, 'before_json'), get('fleet_changes', id, 'after_json')]), [['{"with":"[erased boat]"}', '"no"'], ['"[erased boat]"', JSON.stringify(B.mmsi)]]);
  assert.deepEqual([get('fleet_vessel_facts', id32('f-list'), 'value_json'), get('fleet_vessel_facts', id32('f-list'), 'source_url'), get('fleet_vessel_facts', id32('f-number'), 'value_json')], [`[null,"${B.name}"]`, 'https://example.com/[erased boat].html', 'null'], 'no words where a number belongs');
  assert.deepEqual([JSON.parse(get('fleet_reviews', id32('r-of-b'), 'candidate_json')), JSON.parse(get('fleet_reviews', id32('r-of-b'), 'decision_json'))], [{name: B.name, near: '[erased boat]'}, {note: left, keep: 2}]);
  assert.deepEqual([get('fleet_reviews', id32('r-of-none'), 'id'), get('fleet_reviews', id32('r-of-other'), 'proposal_json')], [undefined, '{"vessel_id":"[erased boat]"}']);
  // The radio with its call sign goes. The one that only says its name stays, and is on the list of a person until he signs.
  assert.deepEqual(sql.prepare('SELECT mmsi FROM fleet_ais_watch ORDER BY mmsi').all().map(r => r.mmsi), [B.mmsi, '366999070', '366999072']);
  const radio = out.value.stores.find(s => s.store === 'unmatched-radios'); assert.deepEqual([radio.who, radio.done_at, radio.radios], ['person', null, ['366999070']]); assert.match(storeState(radio, at => at), /\(366999070\)$/);
  assert.deepEqual(['daily-1', 'daily-2'].map(id => [get('advisor_posts', id, 'status'), get('advisor_posts', id, 'caption'), get('advisor_posts', id, 'collaborators_json')]), [['rejected', left, null], ['posted', left, null]]);
  assert.deepEqual(out.value.stores.find(s => s.store === 'social-posts').posts.sort(), ['ig-a', 'ig-daily-2'], 'a person takes the live post down');
  assert.deepEqual([...bucket.store.keys()].filter(k => k.startsWith('advisor/posts/')), ['advisor/posts/daily-1/daily.jpg', 'advisor/posts/daily-2/daily.jpg'], 'a post about several boats keeps its pictures'); assert.deepEqual(out.value.stores.find(s => s.store === 'shared-posts').texts, ['daily-1', 'daily-2']);
  assert.deepEqual(sql.prepare("SELECT key FROM job_state WHERE key LIKE 'advisor.%' ORDER BY key").all().map(r => r.key), ['advisor.boat-note.' + B.boat, 'advisor.flow.contact-8', 'advisor.graphic.daily-1', 'advisor.graphic.daily-2', 'advisor.pages.version']);

  // Capitals with accents, which the database's own lower() leaves alone.
  const accents = setup(); accents.sql.prepare('UPDATE fleet_vessels SET name=? WHERE id=?').run('Ñandú Ejemplo', A.id);
  accents.sql.prepare('UPDATE advisor_messages SET body=? WHERE id=?').run('¿Sale la ÑANDÚ EJEMPLO?', 'message-1');
  await erase(env(accents.db, accents.bucket), {...A, name: 'Ñandú Ejemplo'});
  assert.equal(accents.sql.prepare('SELECT body FROM advisor_messages').get().body, '¿Sale la [erased boat]?');
});

test('the operator of an only boat goes with it, and is not brought back', {skip}, async () => {
  const {sql, db, bucket} = setup({both: false});
  await erase(env(db, bucket));
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM fleet_operators').get().n, 0);
  const ops = [{op: 'operator.upsert', id: OP, slug: 'sea-example-sportfishing', name: 'Sea Example Sportfishing', seen_at: NOW},
    {op: 'vessel.upsert', id: B.id, slug: B.slug, name: B.name, name_norm: B.norm, operator_id: OP, first_seen_at: NOW, last_seen_at: NOW}];
  const r = await call(env(db, bucket), 'POST', '/api/fleet/jobs/registry', {region: 'CA', run_id: 'r1', ops});
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.refused, 1);
  assert.deepEqual(sql.prepare('SELECT id,operator_id FROM fleet_vessels').all().map(v => ({...v})), [{id: B.id, operator_id: null}]);
});

test('a second row with the same document number is the same boat; a namesake is shown first and keeps its rows', {skip}, async () => {
  const {sql, db, bucket} = setup(), copy = {region: 'CA', port_id: 'morro-bay', first_seen_at: T0, last_seen_at: T0, created_at: T0, updated_at: T0};
  insert(sql, 'fleet_vessels', {id: id32('twin'), slug: 'lantern', name: 'Lantern Twin', name_norm: 'LANTERNTWIN', uscg_doc: A.doc, ...copy});
  insert(sql, 'fleet_vessels', {id: id32('namesake'), slug: 'sea-example-oregon', name: A.name, name_norm: A.norm, uscg_doc: '9900777', ...copy});
  insert(sql, 'advisor_boats', {id: 'advisor-unlinked', slug: 'unlinked', name: A.name, port: 'avila', region: 'morro-bay', status: 'pending', created_at: T0, updated_at: T0});
  insert(sql, 'fleet_reviews', {id: id32('namesake review'), region: 'CA', kind: 'class', subject_id: id32('namesake'), candidate_json: JSON.stringify({name: A.name}), opened_at: T0});
  // The namesake's change log says its own name, which stays, and once the erased boat's old name, which does not.
  for (const [id, before] of [['own-name', A.name], ['other-name', A.alias]]) insert(sql, 'fleet_changes', {id, vessel_id: id32('namesake'), kind: 'renamed', before_json: JSON.stringify(before), after_json: 'null', detected_at: T0});
  const preview = (await call(env(db, bucket), 'GET', `/api/admin/fleet/vessels/${A.id}/erase`)).body;
  assert.deepEqual(preview.same_boat, [{id: id32('twin'), name: 'Lantern Twin'}]); assert.deepEqual(preview.look_alikes.map(v => v.id), ['advisor-unlinked', id32('namesake')]);
  await erase(env(db, bucket));
  assert.deepEqual(sql.prepare('SELECT id FROM fleet_vessels ORDER BY id').all().map(r => r.id), [B.id, id32('namesake')].sort());
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM fleet_reviews WHERE subject_id=?').get(id32('namesake')).n, 1);
  assert.deepEqual(sql.prepare('SELECT id FROM fleet_changes WHERE vessel_id=?').all(id32('namesake')).map(r => r.id).sort(), ['other-name', 'own-name']);
  assert.deepEqual(['own-name', 'other-name'].map(id => sql.prepare('SELECT before_json b FROM fleet_changes WHERE id=?').get(id).b), [JSON.stringify(A.name), '"[erased boat]"'], 'its own name stays');
});

test('a crash at any statement changes nothing; a crash at any later step is finished by the next run', {skip}, async () => {
  const {sql, db, bucket} = setup(), before = dump(sql);
  let size = 0;
  const failing = at => ({...db, async batch(queries) { size = Math.max(size, queries.length); return db.batch(queries.map((q, i) => i === at ? {run: async () => { throw Error('crash'); }} : q)); }});
  await assert.rejects(erase(env(failing(0), bucket)));
  for (let at = 1; at < size; at++) { await assert.rejects(erase(env(failing(at), bucket)), /crash/); assert.deepEqual(dump(sql), before, `statement ${at}`); }
  assert.ok(size > 60, `${size} statements tried`);

  // The answer is lost after the commit: the boat is gone, and the next run does the rest.
  await assert.rejects(erase(env({...db, async batch(q) { await db.batch(q); throw Error('lost'); }}, bucket)), /lost/);
  assert.deepEqual(traces(sql), []);
  assert.equal((await erase(env(db, bucket))).status, 'not-found');
  for (const fail of ['put', 'delete']) {
    bucket.fail = fail; await assert.rejects(settle(env(db, bucket), NOW), /storage down/);
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM fleet_erasure_jobs WHERE store IN ('photos','list-copy') AND done_at IS NULL").get().n > 0, true);
  }
  bucket.fail = null; await eraseCron(env(db, bucket), Date.parse(NOW));
  assert.ok(bucket.store.has(LIST_COPY)); assert.ok(![...bucket.store.keys()].some(k => k.includes('media-a')));
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM fleet_erasure_jobs WHERE detail_json LIKE ?').get('%media-a%').n, 0);
});

/** Runs the batches one at a time and lets `between` act right before one of them: the first, which an erase begins with after its plan was read. After a restore that is the second; the mark is first. */
function gated(db, between, before = 1) {
  let chain = Promise.resolve(), n = 0;
  return {...db, batch: q => (chain = chain.catch(() => {}).then(async () => { if (++n === before) await between?.(); return db.batch(q); }))};
}
/** A database whose write number `at` (a run or a batch) stops the Worker, before it or after it. */
function stopping(db, at, when, hit) {
  let n = 0; const write = async go => { if (n++ !== at) return go(); hit(); if (when === 'after') await go(); throw Error('stopped'); };
  return {prepare(q) { const s = db.prepare(q); return {plain: s, bind(...a) { s.bind(...a); return this; }, first: () => s.first(), all: () => s.all(), run: () => write(() => s.run())}; }, batch: q => write(() => db.batch(q.map(x => x.plain)))};
}
test('two erases at once: one does it, the other does nothing', {skip}, async () => {
  const {sql, db, bucket} = setup(), one = gated(db);
  const out = await Promise.all([erase(env(one, bucket)), erase(env(one, bucket))]);
  assert.deepEqual(out.map(o => o.status).sort(), ['conflict', 'ok']);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM fleet_erasures').get().n, 1); assert.deepEqual(traces(sql), []);
});

test('without private storage for the list copy no erase finishes', {skip}, async () => {
  const {sql, db} = setup(), e = env(db, null), id = (await erase(e)).value.id;
  await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(id));
  for (const store of ['box-papers', 'feed-history', 'social-posts']) await call(e, 'POST', `/api/admin/fleet/erasures/${id}/receipt`, {store, removed: 0});
  await settle(e, LATER); assert.equal(sql.prepare('SELECT finished_at f FROM fleet_erasures').get().f, null);
  assert.deepEqual(sql.prepare('SELECT store FROM fleet_erasure_jobs WHERE done_at IS NULL ORDER BY store').all().map(r => r.store), ['list-copy', 'photos']);
});

test('a legal demand hides and erases nothing; the button is refused until it is released', {skip}, async () => {
  const {sql, db, bucket} = setup(), before = dump(sql), e = env(db, bucket), path = `/api/admin/fleet/vessels/${A.id}`;
  assert.equal((await call(e, 'POST', path + '/legal-demand', {})).status, 400, 'it needs its own reason');
  const held = await call(e, 'POST', path + '/legal-demand', {reason: 'Letter of October 4'});
  assert.equal(held.status, 200); assert.equal(held.body.erased, false); assert.match(held.body.owner_text, /hidden/); assert.match(held.body.owner_text, /not erased/);
  const after = dump(sql);
  for (const t of Object.keys(before)) assert.ok(after[t].length >= before[t].length, `${t} lost a row`);
  assert.deepEqual({...sql.prepare('SELECT profile_status,map_display_consent FROM fleet_vessels WHERE id=?').get(A.id)}, {profile_status: 'hidden', map_display_consent: 'none'});
  assert.equal(sql.prepare('SELECT status FROM advisor_boats WHERE id=?').get(A.boat).status, 'rejected');
  assert.equal((await call(e, 'GET', `/boats/${A.slug}`)).status, 404);
  assert.equal((await call(e, 'GET', path)).body.legal_demand.reason, 'Letter of October 4');
  for (const [url, body] of [[path + '/erase', await CONFIRM(db)], [`/api/admin/fleet/vessels/${B.id}/erase`, {confirm_name: B.name, cannot_be_undone: true}], [path, {removal_requested: true}], [path, {fields: {profile_status: 'listed'}}]])
    { const no = await call(e, 'POST', url, body); assert.equal(no.status, 409, url); if (url.endsWith('/erase')) assert.match(no.body.error, /under a legal demand.*until the demand is released/, 'the admin is told why'); }
  assert.deepEqual(dump(sql), after); assert.equal(sql.prepare('SELECT COUNT(*) n FROM fleet_do_not_collect').get().n, 0, 'the box must not clear a held boat');
  assert.equal((await call(e, 'POST', path + '/legal-demand', {release: true})).status, 200);
  assert.equal((await call(e, 'POST', path + '/erase', await CONFIRM(db))).status, 200); assert.deepEqual(traces(sql), []);

  // The demand arrives between reading the boat and erasing it.
  const race = setup(), rows = dump(race.sql).fleet_trips;
  const lost = await erase(env(gated(race.db, () => legalDemand(race.db, A.id, {reason: 'x'}, ADMIN, NOW)), race.bucket));
  assert.equal(lost.status, 'conflict'); assert.deepEqual(dump(race.sql).fleet_trips, rows); assert.equal(race.sql.prepare('SELECT COUNT(*) n FROM fleet_do_not_collect').get().n, 0);
});

test('no job and no edit stores the boat again, under its old numbers or new ones beside its document number', {skip}, async () => {
  const {sql, db, bucket} = setup(), e = env(db, bucket);
  await erase(e);
  const clean = () => assert.deepEqual(traces(sql), []), job = (path, body) => call(e, 'POST', '/api/fleet/jobs/' + path, body), seen = {first_seen_at: NOW, last_seen_at: NOW};
  const vessel = (v, extra = {}) => ({op: 'vessel.upsert', id: v.id, slug: v.slug, name: v.name, name_norm: v.norm, ...seen, ...extra});
  const fact = (id, value) => ({op: 'fact.upsert', vessel_id: id, field: 'length_ft', value_json: value, source_id: 'osint', source_url: 'https://example.com/x', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: NOW});
  const boats = () => sql.prepare('SELECT COUNT(*) n FROM fleet_vessels').get().n;
  let r = await job('registry', {region: 'CA', run_id: 'r1', ops: [vessel(A, {uscg_doc: A.doc}), fact(A.id, 40), {op: 'alias.upsert', vessel_id: A.id, alias: 'X', alias_norm: 'X', kind: 'spelling', source_url: 'https://example.com/x', ...seen},
    {op: 'review.open', kind: 'merge', fingerprint: 'f', subject_id: B.id, candidate_json: {url: `https://example.com/boats/${A.slug}.php`}, opened_at: NOW}, fact(B.id, 41)]});
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.refused, 4); assert.equal(boats(), 1); clean();
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM fleet_vessel_facts WHERE vessel_id=? AND field=?').get(B.id, 'length_ft').n, 1, 'the other boat is still collected');

  // Renamed, with a new radio: the document number gives it away, and the new number is then known to the AIS job too.
  const renamed = {id: id32('CA:mmsi:366999555'), slug: 'quiet-harbor', name: 'Quiet Harbor', norm: 'QUIETHARBOR'};
  r = await job('registry', {region: 'CA', run_id: 'r2', ops: [vessel(renamed, {uscg_doc: A.doc, mmsi: '366999555'})]}); assert.equal(r.body.refused, 1);
  r = await job('registry', {region: 'CA', run_id: 'r2', batch: 1, ops: [fact(renamed.id, 40)]}); assert.equal(r.status, 200); assert.equal(r.body.refused, 1);
  const watch = (mmsi, name) => ({mmsi, vessel_id: null, match_method: 'ais-static-name', confidence: 0.5, status: 'candidate', ais_name: name, ...seen});
  r = await job('watch', {region: 'CA', run_id: 'r3', rows: [watch('366999001', null), watch('366999555', null), watch('366999777', A.name.toUpperCase()), watch('366999888', 'OTHER')]});
  assert.equal(r.body.refused, 3); assert.deepEqual(sql.prepare('SELECT mmsi FROM fleet_ais_watch ORDER BY mmsi').all().map(x => x.mmsi), [B.mmsi, '366999888']);

  // Trips the box was already deriving are dropped; the other boat's in the same request are stored.
  const trip = (b, at) => ({id: id32(`${b.mmsi}|${at}|aisstream`), region: 'CA', vessel_id: b.id, mmsi: b.mmsi, departed_at: at, local_date: '2026-10-05', season: '2026', status: 'closed', source: 'aisstream', rights: 'internal-only', classifier_version: '1', computed_at: NOW});
  const window = b => ({mmsi: b.mmsi, from: NOW, to: LATER}), seg = t => ({id: id32(`${t.id}|1`), trip_id: t.id, seq: 1, kind: 'transit', started_at: NOW, ended_at: LATER}), [ta, tb] = [trip(A, NOW), trip(B, NOW)];
  r = await job('activity', {region: 'CA', source: 'aisstream', replace: [window(A), window(B)], trips: [ta, tb], segments: [seg(ta), seg(tb)]});
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.refused, 2); clean();
  assert.ok(sql.prepare('SELECT 1 FROM fleet_trips WHERE id=?').get(tb.id)); assert.ok(!sql.prepare('SELECT 1 FROM fleet_trips WHERE id=?').get(ta.id));

  assert.equal((await call(e, 'POST', `/api/admin/fleet/vessels/${B.id}`, {fields: {mmsi: A.mmsi}})).status, 400);
  // The same name alone is refused; the same name with another document number is another boat.
  const same = {id: id32('same'), slug: 'sea-example-2', name: A.name, norm: A.norm};
  r = await job('registry', {region: 'CA', run_id: 'r4', ops: [vessel(same)]}); assert.equal(r.body.refused, 1);
  r = await job('registry', {region: 'CA', run_id: 'r5', ops: [vessel({...same, id: id32('other')}, {uscg_doc: '9900777'})]}); assert.equal(r.body.refused, undefined, JSON.stringify(r.body)); assert.equal(boats(), 2);
});

test('an erase is finished only when every receipt is in, and stray rows of a running request are caught', {skip}, async () => {
  const {sql, db, bucket} = setup(), e = env(db, bucket), out = await erase(e), id = out.value.id;
  assert.equal(out.value.owner_text, null); assert.deepEqual(out.value.stores.filter(s => s.done_at).map(s => s.store), ['list-copy', 'photos']);
  assert.deepEqual(out.value.stores.find(s => s.store === 'social-posts').posts, ['ig-a']);
  insert(sql, 'fleet_vessel_facts', {id: id32('late'), vessel_id: A.id, field: 'x', value_json: '1', value_key: 'k', source_id: 'osint', source_url: 'https://example.com/', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: NOW, first_seen_at: NOW, last_seen_at: NOW});
  insert(sql, 'fleet_reviews', {id: id32('late-review'), region: 'CA', kind: 'merge', subject_id: B.id, candidate_json: JSON.stringify({near: A.name, count: 3}), opened_at: NOW});
  assert.equal((await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(id, {remaining: 1}))).status, 400, 'a store that still holds the boat gives no receipt');
  assert.equal((await call(e, 'POST', '/api/fleet/jobs/erasures', {receipts: [{erasure_id: id, store: 'feed-history', removed: 0, remaining: 0}]})).status, 400, 'the box cannot sign for a person');
  assert.equal((await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(id))).body.done, 5); assert.deepEqual(traces(sql), []);
  assert.equal(sql.prepare('SELECT candidate_json c FROM fleet_reviews WHERE id=?').get(id32('late-review')).c, '{"near":"[erased boat]","count":3}', "another boat's review stays");
  const state = async () => (await call(e, 'GET', '/api/admin/fleet/erasures')).body.erasures[0];
  await settle(e, LATER); assert.equal((await state()).finished_at, null);
  for (const store of ['box-papers', 'feed-history', 'social-posts']) assert.equal((await call(e, 'POST', `/api/admin/fleet/erasures/${id}/receipt`, {store, removed: 1})).status, 200);
  const last = await state(); assert.ok(last.finished_at); assert.equal(last.owner_text, OWNER_TEXT.erased); assert.ok(last.stores.every(s => s.done_at && !s.posts));
  assert.ok(!/\b[a-z]+_[a-z]+\b/.test(OWNER_TEXT.erased + OWNER_TEXT.hidden));
});

test('a database restored from before the erase is erased again before a page answers', {skip}, async () => {
  const {sql, db, bucket} = setup(), folder = mkdtempSync(join(tmpdir(), 'erase-')), file = join(folder, 'before.sqlite');
  try {
    assert.equal((await call(env(db, null), 'GET', `/boats/${A.slug}`)).status, 200, 'the page exists before');
    sql.exec(`VACUUM INTO '${file}'`); await erase(env(db, bucket));
    const restored = advisorDatabase();
    for (const t of tables(restored.sql)) restored.sql.exec(`DELETE FROM ${t}`);
    restored.sql.exec(`ATTACH '${file}' AS old`); for (const t of tables(restored.sql)) restored.sql.exec(`INSERT INTO main.${t} SELECT * FROM old.${t}`); restored.sql.exec('DETACH old');
    assert.ok(traces(restored.sql).length > 20); assert.equal(restored.sql.prepare('SELECT COUNT(*) n FROM fleet_do_not_collect').get().n, 0);
    const broken = {...bucket, get: async () => { throw Error('storage down'); }};
    assert.equal((await call(env(restored.db, broken), 'GET', `/boats/${A.slug}`)).status, 503, 'no copy to compare with: fail closed');
    assert.equal((await call(env(restored.db, bucket), 'GET', `/boats/${A.slug}`)).status, 404);
    assert.deepEqual(traces(restored.sql), []); assert.ok(restored.sql.prepare('SELECT 1 FROM fleet_vessels WHERE id=?').get(B.id));
    const [line] = restored.sql.prepare('SELECT * FROM fleet_erasures').all(); assert.equal(line.requested_by, 'restore-check'); assert.equal(line.finished_at, null);
    assert.equal((await restoredGuard(env(restored.db, broken), '/boats/x')).status, 503, 'asked again at every request');
    // Restored in place under a running Worker, a second after its last look: the next request sees it.
    for (const [table, column] of [['fleet_do_not_collect', 'subject'], ['advisor_contacts', 'id']]) restored.sql.exec(`DELETE FROM ${table} WHERE ${column}<>'contact-b'`);
    fill(restored.sql, A);
    assert.equal((await call(env(restored.db, bucket), 'GET', `/boats/${A.slug}`)).status, 404); assert.deepEqual(traces(restored.sql), []);
  } finally { rmSync(folder, {recursive: true, force: true}); }
});

// ---- the first independent review (AGE-7726) ------------------------------------------------------------------------
test('review 1: a sweep that fails or stops after a restore keeps the pages closed until a later request or cron has finished it', {skip}, async () => {
  const first = setup(), {bucket} = first, page = `/boats/${A.slug}`; await erase(env(first.db, bucket));
  for (const when of ['before', 'after']) {
    let at = 0;
    for (;; at++) {   // the Worker stops at each write in turn
      const old = setup(); let hit = false;   // the restored database: the boat is back, the list is not
      const stops = stopping(old.db, at, when, () => { hit = true; });
      const refused = await restoredGuard(env(stops, bucket), page);
      if (!hit) { assert.equal(refused, null); break; }
      assert.equal(refused?.status, 503, `${when} write ${at}`);
      assert.ok(old.sql.prepare('SELECT COUNT(*) n FROM fleet_do_not_collect').get().n < first.sql.prepare('SELECT COUNT(*) n FROM fleet_do_not_collect').get().n || !traces(old.sql).length, 'the list is not whole while the boat is there');
      if (at % 2) await eraseCron(env(old.db, bucket), Date.parse(NOW));
      assert.equal((await call(env(old.db, bucket), 'GET', page)).status, 404); assert.deepEqual(traces(old.sql), [], `${when} write ${at}`);
    }
    assert.ok(at >= 4, 'the mark, the sweep, the keys and the end of the mark are steps of their own');
  }
});

test('review 2: two erases at once both stay in the copy of the list, and a write that did not hold gives no receipt', {skip}, async () => {
  const one = setup(), two = setup(), shared = fakeBucket([]); let readers = 0, open; const both = new Promise(resolve => { open = resolve; });
  const bucket = {...shared, async get(k) { const got = await shared.get(k); if (++readers === 2) open(); await both; return got; }};   // both have read before either writes
  await Promise.all([erase(env(one.db, bucket), A), erase(env(two.db, bucket), B)]);
  const {keys} = JSON.parse(shared.store.get(LIST_COPY)), done = sql => sql.prepare("SELECT done_at FROM fleet_erasure_jobs WHERE store='list-copy'").get().done_at;
  for (const {sql} of [one, two]) {
    for (const {key} of sql.prepare('SELECT key FROM fleet_do_not_collect').all()) assert.ok(keys[key], 'a key of each boat');
    assert.ok(done(sql));
  }
  const third = setup(), lost = {...fakeBucket([]), async put() { return null; }};
  await quiet(() => erase(env(third.db, lost))); assert.equal(done(third.sql), null, 'the copy was never written');
});

test('review 3: a box job names its regions; each region signs for itself, and what it cannot decide waits for a person', {skip}, async () => {
  assert.deepEqual(readdirSync(new URL('../regions/', import.meta.url)).filter(r => existsSync(new URL(`../regions/${r}/fleet.json`, import.meta.url))).sort(), [...FLEET_REGIONS]);
  const {sql, db, bucket} = setup(), e = env(db, bucket), seen = {first_seen_at: T0, last_seen_at: T0};
  insert(sql, 'fleet_ais_watch', {region: 'OR', mmsi: A.mmsi, vessel_id: null, match_method: 'ais-static-name', confidence: 0.5, status: 'candidate', ...seen, updated_at: T0});   // its radio was heard up north
  const id = (await erase(e)).value.id, post = body => call(e, 'POST', '/api/fleet/jobs/erasures', body);
  const box = async () => (await listErasures(db, NOW)).erasures[0].stores.filter(s => s.who === 'box'), of = async name => (await box()).find(s => s.store === name);
  const {open} = (await call(e, 'GET', '/api/fleet/jobs/do-not-collect')).body; assert.ok(open.filter(j => OUTSIDE[j.store].who === 'box').every(j => j.regions.join() === 'CA,OR'));
  assert.equal((await post(receipts(id, {region: undefined}))).status, 400); assert.equal((await post(receipts(id, {region: 'WA'}))).body.done, 0, 'not a region of this boat');
  assert.equal((await post(receipts(id))).body.done, 5); assert.equal((await post(receipts(id))).body.done, 0, 'a region signs once');
  assert.ok((await box()).every(s => !s.done_at && s.regions.join() === 'OR'), 'California does not sign for Oregon');
  assert.equal((await call(e, 'POST', `/api/admin/fleet/erasures/${id}/receipt`, {store: 'box-ais', removed: 0})).status, 409, 'nor does a person, while a program still has to look');

  assert.equal((await post({receipts: [{erasure_id: id, store: 'box-registry', region: 'OR', removed: 1, remaining: 0, undecided: 3}]})).status, 200);
  assert.deepEqual([(await of('box-registry')).done_at, (await of('box-registry')).undecided], [null, 3], 'never cleared by the program'); assert.match(storeState(await of('box-registry'), at => at), /\(OR\)\. 3 places need a person: .*erase-by-hand\.json/);
  assert.equal((await call(e, 'POST', `/api/admin/fleet/erasures/${id}/receipt`, {store: 'box-registry', removed: 1})).status, 200);
  assert.deepEqual([!!(await of('box-registry')).done_at, (await of('box-registry')).removed], [true, 4]);
  await post(receipts(id, {region: 'OR'})); assert.ok((await box()).every(s => s.done_at));

  const lost = setup(); lost.sql.prepare("UPDATE fleet_vessels SET region='somewhere' WHERE id=?").run(A.id); await erase(env(lost.db, lost.bucket));
  assert.deepEqual(JSON.parse(lost.sql.prepare("SELECT detail_json d FROM fleet_erasure_jobs WHERE store='box-ais'").get().d).regions, [...FLEET_REGIONS], 'an unknown region means all of them');
});

test('review 5: only the notes that are about the erased boat alone go; the last boat takes every note', {skip}, async () => {
  const {sql, db, bucket} = setup(), notes = () => Object.fromEntries(sql.prepare("SELECT id,body FROM fleet_outreach ORDER BY id").all().map(r => [r.id, r.body]));
  for (const [id, body] of [['n-both', `${A.name} and ${B.name} share a slip`], ['n-old', `${A.alias} ran with ${B.alias}`], ['n-other', `${B.name} has a new engine`], ['n-none', 'He prefers the morning'], ['n-status', 'outreach status: contacted']])
    insert(sql, 'fleet_outreach', {id, operator_id: OP, kind: 'note', body, created_by: ADMIN, created_at: T0});
  await erase(env(db, bucket));
  assert.deepEqual(notes(), {'n-both': `[erased boat] and ${B.name} share a slip`, 'n-old': `[erased boat] ran with ${B.alias}`, 'n-other': `${B.name} has a new engine`, 'n-none': 'He prefers the morning', 'n-status': 'outreach status: contacted'});
  await erase(env(db, bucket), B); assert.deepEqual(notes(), {}, 'he has no boat left');
});

test('review 6: nothing of another boat under a legal demand changes; the erase waits for the lawyer and finishes after the release', {skip}, async () => {
  /** Boat B with another operator, whose records name boat A. */
  const build = () => {
    const all = setup({both: false}), {sql, bucket} = all, said = `Beside ${A.name}`; fill(sql, B);
    insert(sql, 'fleet_operators', {id: 'operator-held-0001', region: 'CA', slug: 'held', name: 'Held', lead_score_json: JSON.stringify({why: said}), created_at: T0, updated_at: T0});
    sql.prepare("UPDATE fleet_vessels SET operator_id='operator-held-0001' WHERE id=?").run(B.id);
    insert(sql, 'fleet_changes', {id: 'held-change', vessel_id: B.id, kind: 'operator-changed', before_json: JSON.stringify(said), after_json: 'null', detected_at: T0});
    insert(sql, 'fleet_vessel_facts', {id: id32('held-fact'), vessel_id: B.id, field: 'note', value_json: JSON.stringify(said), value_key: 'x', source_id: 'osint', source_url: 'https://example.com/', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, first_seen_at: T0, last_seen_at: T0});
    insert(sql, 'fleet_reviews', {id: id32('held-review'), region: 'CA', kind: 'merge', subject_id: B.id, candidate_json: JSON.stringify({near: A.name}), opened_at: T0});
    insert(sql, 'fleet_outreach', {id: 'held-note', operator_id: 'operator-held-0001', kind: 'note', body: said, created_by: ADMIN, created_at: T0});
    insert(sql, 'advisor_messages', {id: 'held-message', contact_id: 'contact-b', direction: 'in', channel: 'web', status: 'done', body: said, created_at: T0});
    for (const [table, id, column] of [['advisor_reports', 'report-b', 'notes'], ['advisor_posts', 'post-b', 'caption'], ['advisor_reviews', 'areview-b', 'note'], ['fleet_segment_labels', 'label-b', 'basis']]) sql.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(said, id);
    bucket.store.set('advisor/posts/post-b/x.jpg', 'x');
    return all;
  };
  const its = sql => Object.fromEntries(Object.entries(dump(sql)).map(([t, rows]) => [t, rows.filter(r => t !== 'fleet_erasure_jobs' && t !== 'fleet_aggregates' && [B.id, B.boat, B.trip, 'held', '-b"'].some(w => r.includes(w)))]));
  const hold = (db, release) => legalDemand(db, B.id, release ? {release: true} : {reason: 'Letter'}, ADMIN, NOW);
  for (const late of [false, true]) {   // the demand is there before, or comes in between reading and erasing
    const {sql, db, bucket} = build(), e = env(db, bucket); let before;
    const demand = async () => { await hold(db); before = its(sql); };
    if (!late) { await demand(); assert.ok((await previewErase(db, A.id)).waits_for_lawyer >= 9); }
    if (late) { const rows = dump(sql).fleet_trips; assert.equal((await erase(env(gated(db, demand), bucket))).status, 'conflict'); assert.deepEqual(its(sql), before); assert.deepEqual(dump(sql).fleet_trips, rows, 'read before the demand: nothing is erased'); }
    insert(sql, 'fleet_ais_watch', {region: 'CA', mmsi: '366999070', vessel_id: null, match_method: 'ais-static-name', confidence: 0.5, status: 'candidate', ais_name: A.name, first_seen_at: T0, last_seen_at: T0, updated_at: T0});
    const out = await erase(e), id = out.value.id;
    assert.equal(out.status, 'ok'); assert.deepEqual(its(sql), before, 'every row of the boat under the demand is as it was'); assert.ok(bucket.store.has('advisor/posts/post-b/x.jpg'));
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM fleet_vessels WHERE id=?').get(A.id).n, 0);
    await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(id));
    for (const store of ['box-papers', 'feed-history', 'social-posts', 'unmatched-radios', 'unsure-rows', 'shared-posts']) await call(e, 'POST', `/api/admin/fleet/erasures/${id}/receipt`, {store, removed: 0});   // the radio is a namesake's: he is asked once
    const state = async at => (await listErasures(db, at)).erasures[0], MUCH_LATER = '2026-11-05T09:00:00.000Z';
    assert.equal((await settle(e, LATER)).overdue, 0); await eraseCron(e, Date.parse(LATER)); assert.deepEqual(its(sql), before, 'nor does the cron touch them');
    const open = (await state(MUCH_LATER)).stores.filter(s => !s.done_at); assert.deepEqual(open.map(s => [s.store, s.who, s.overdue]), [['held-records', 'lawyer', false]]); assert.equal((await state(LATER)).finished_at, null);
    assert.match(storeState(open[0], at => at), /^waits for the lawyer/, 'what the admin reads'); assert.ok(!JSON.stringify(await state(LATER)).includes(A.name), 'the screen names no boat');

    await hold(db, true); await settle(e, MUCH_LATER); await settle(e, MUCH_LATER); sql.exec("DELETE FROM fleet_ais_watch WHERE mmsi='366999070'");
    assert.deepEqual(traces(sql), []); assert.ok(bucket.store.has('advisor/posts/post-b/x.jpg'), 'the picture of the other boat\'s post stays'); assert.ok(sql.prepare('SELECT 1 FROM fleet_vessels WHERE id=?').get(B.id));
    assert.deepEqual((await state(MUCH_LATER)).stores.find(s => s.store === 'shared-posts').texts, ['post-b'], 'the post has changed now, and he looks at it once more');
    for (const store of ['social-posts', 'shared-posts']) if ((await state(MUCH_LATER)).stores.some(s => s.store === store && !s.done_at)) await call(e, 'POST', `/api/admin/fleet/erasures/${id}/receipt`, {store, removed: 1});
    assert.ok((await state(MUCH_LATER)).finished_at);
  }
});

// ---- the second independent review (AGE-7726) -----------------------------------------------------------------------
test('second review, 2: a text that somebody edits during the erase keeps the newer words; one that is edited every time keeps the erase open', {skip}, async () => {
  const {sql, db, bucket} = setup(), get = (table, id, column) => sql.prepare(`SELECT ${column} AS v FROM ${table} WHERE id=?`).get(id)?.v, set = (table, id, column, v) => sql.prepare(`UPDATE ${table} SET ${column}=? WHERE id=?`).run(v, id);
  insert(sql, 'advisor_posts', {id: 'daily-1', kind: 'daily', region: 'morro-bay', boat_id: null, media_json: '[]', caption: `Beside ${A.name}`, collaborators_json: '["x"]', targets_json: '[]', status: 'scheduled', created_by: 'engine', created_at: T0, updated_at: T0});
  insert(sql, 'fleet_reviews', {id: id32('decided'), region: 'CA', kind: 'merge', subject_id: B.id, candidate_json: JSON.stringify({near: A.name}), opened_at: T0});
  const out = await erase(env(gated(db, () => {   // read, and not erased yet
    set('advisor_messages', 'message-1', 'body', `${A.name} left. Call Pat at noon`); set('fleet_outreach', 'out-1', 'body', 'He wants to talk on Friday'); set('advisor_posts', 'daily-1', 'caption', 'A calm day at sea'); set('fleet_reviews', id32('decided'), 'decision_json', '{"note":"Pat says no"}');
  }), bucket));
  assert.equal(out.status, 'ok'); assert.deepEqual(traces(sql), []);
  assert.equal(get('advisor_messages', 'message-1', 'body'), '[erased boat] left. Call Pat at noon'); assert.equal(get('fleet_outreach', 'out-1', 'body'), 'He wants to talk on Friday', 'a note that is no longer about the boat');
  assert.deepEqual([get('advisor_posts', 'daily-1', 'caption'), get('advisor_posts', 'daily-1', 'status'), get('advisor_posts', 'daily-1', 'collaborators_json')], ['A calm day at sea', 'scheduled', '["x"]']);
  assert.deepEqual([get('fleet_reviews', id32('decided'), 'candidate_json'), get('fleet_reviews', id32('decided'), 'decision_json')], ['{"near":"[erased boat]"}', '{"note":"Pat says no"}']);
  assert.ok(out.value.stores.find(s => s.store === 'edited-texts').done_at); assert.equal(sql.prepare("SELECT COUNT(*) n FROM fleet_erasure_jobs WHERE store='edited-texts' AND detail_json IS NOT NULL").get().n, 0);

  // A text of a boat under a legal demand: the newer words stay as they are, and wait for the lawyer.
  const kept = setup(), words = `${A.name} was there too`; kept.sql.prepare('UPDATE fleet_vessels SET operator_id=NULL WHERE id=?').run(B.id); await legalDemand(kept.db, B.id, {reason: 'Letter'}, ADMIN, NOW);
  insert(kept.sql, 'advisor_messages', {id: 'message-b', contact_id: 'contact-b', direction: 'in', channel: 'web', status: 'done', body: `Hello, ${A.name}`, created_at: T0});
  const waits = await erase(env(gated(kept.db, () => { kept.sql.prepare("UPDATE advisor_messages SET body=? WHERE id='message-b'").run(words); }), kept.bucket)), at = name => waits.value.stores.find(s => s.store === name);
  assert.equal(kept.sql.prepare("SELECT body FROM advisor_messages WHERE id='message-b'").get().body, words); assert.deepEqual([at('held-records').done_at, !!at('edited-texts').done_at], [null, true]);

  const busy = setup(); let n = 0;   // somebody types on, before every write
  const typing = {...busy.db, async batch(q) { busy.sql.prepare("UPDATE advisor_messages SET body=? WHERE id='message-1'").run(`${A.name}, line ${++n}`); return busy.db.batch(q); }}, e = env(busy.db, busy.bucket);
  const body = () => busy.sql.prepare("SELECT body FROM advisor_messages WHERE id='message-1'").get().body, store = async () => (await listErasures(busy.db, NOW)).erasures[0].stores.find(s => s.store === 'edited-texts');
  const id = (await erase(env(typing, busy.bucket))).value.id;
  assert.equal(body(), `${A.name}, line ${n}`, 'the last words stand'); assert.equal((await store()).done_at, null); assert.match((await store()).what, /somebody changed/); assert.equal(busy.sql.prepare('SELECT COUNT(*) n FROM fleet_vessels WHERE id=?').get(A.id).n, 0);
  await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(id));
  for (const s of ['box-papers', 'feed-history', 'social-posts']) await call(e, 'POST', `/api/admin/fleet/erasures/${id}/receipt`, {store: s, removed: 0});
  assert.equal(body(), `[erased boat], line ${n}`); assert.ok((await store()).done_at); assert.deepEqual(traces(busy.sql), []);
});

test('second review, 3: a restored boat that may not be erased is hidden and waits for the lawyer; the check passes only then', {skip}, async () => {
  const first = setup(), {bucket} = first, page = `/boats/${A.slug}`; await erase(env(first.db, bucket));
  for (const late of [false, true]) {   // the demand on the other boat of its operator is there already, or comes in while the boat is erased again
    const old = setup(), e = env(old.db, bucket), get = (table, id, column) => old.sql.prepare(`SELECT ${column} AS v FROM ${table} WHERE id=?`).get(id)?.v; let before;
    insert(old.sql, 'advisor_posts', {id: 'post-soon', kind: 'photo', region: 'morro-bay', boat_id: A.boat, media_json: '[]', caption: `Aboard ${A.name}`, targets_json: '[]', status: 'scheduled', created_by: 'x', created_at: T0, updated_at: T0});
    insert(old.sql, 'advisor_posts', {id: 'daily-soon', kind: 'daily', region: 'morro-bay', boat_id: null, media_json: '[]', caption: `${A.name} did well`, targets_json: '[]', status: 'scheduled', created_by: 'engine', created_at: T0, updated_at: T0});
    const of = () => Object.fromEntries(Object.entries(dump(old.sql)).map(([t, rows]) => [t, rows.filter(r => t !== 'advisor_daily_answers' && [B.id, B.boat, B.trip, OP, '-b"'].some(w => r.includes(w)) && !r.includes(A.id))]));
    const demand = async () => { await legalDemand(old.db, B.id, {reason: 'Letter'}, ADMIN, NOW); before = of(); };
    if (!late) {
      await demand();
      const stuck = {...old.db, async batch() { throw Error('stopped'); }};
      assert.equal((await quiet(() => restoredGuard(env(stuck, bucket), page))).status, 503, 'neither erased nor hidden: closed');
    }
    assert.equal(await restoredGuard(env(late ? gated(old.db, demand, 2) : old.db, bucket), page), null);
    assert.equal((await call(e, 'GET', page)).status, 404); assert.deepEqual([get('fleet_vessels', A.id, 'profile_status'), get('fleet_vessels', A.id, 'map_display_consent'), get('advisor_boats', A.boat, 'status'), get('advisor_posts', 'post-soon', 'status'), get('advisor_posts', 'daily-soon', 'status')], ['hidden', 'none', 'rejected', 'rejected', 'rejected']);
    assert.ok(get('fleet_trips', A.trip, 'id'), 'nothing is erased'); assert.deepEqual(of(), before, 'nothing of the other boat changes');
    const lines = async () => (await listErasures(old.db, '2026-11-05T09:00:00.000Z')).erasures, [line] = await lines();
    assert.deepEqual([line.stores.map(s => [s.store, s.who, s.done_at, s.overdue]), line.finished_at, line.owner_text], [[['hidden-boat', 'lawyer', null, false]], null, null]); assert.match(storeState(line.stores[0], at => at), /^waits for the lawyer/);
    assert.equal((await call(e, 'POST', `/api/admin/fleet/vessels/${A.id}`, {fields: {profile_status: 'listed'}})).status, 409, 'nor does an admin show it again');
    const still = dump(old.sql); await eraseCron(e, Date.parse(LATER)); assert.deepEqual(dump(old.sql), still, 'the cron has nothing to add');
    await legalDemand(old.db, B.id, {release: true}, ADMIN, NOW); await eraseCron(e, Date.parse(LATER));
    assert.deepEqual(traces(old.sql), []); assert.ok(get('fleet_vessels', B.id, 'id'));
    const [after, ...more] = await lines(); assert.deepEqual([more, after.requested_at, after.stores.some(s => s.store === 'hidden-boat'), after.stores.some(s => s.store === 'box-ais' && !s.done_at)], [[], line.requested_at, false, true], 'the same line goes on as a full erase');
  }
});

test('second review, 4: a stop anywhere in the sweep after a restore leaves a mark, and nothing is shown until all of it is done', {skip}, async () => {
  const first = setup(), {bucket} = first, page = `/boats/${A.slug}`, gone = id32('erased-long-ago'), key = await listKey('vessel', gone), mark = sql => sql.prepare('SELECT COUNT(*) n FROM job_state WHERE key=?').get(SWEEPING).n;
  const listed = sql => insert(sql, 'fleet_do_not_collect', {key, kind: 'vessel', subject: 'subject-long-ago-1'}); listed(first.sql); await erase(env(first.db, bucket));
  for (const when of ['before', 'after']) for (let at = 0; ; at++) {
    const old = setup(); let hit = false; listed(old.sql);
    // A stray row of a boat the old list knows already: only the last part of the sweep finds it.
    insert(old.sql, 'fleet_vessel_facts', {id: id32('stray'), vessel_id: gone, field: 'x', value_json: '1', value_key: 'k', source_id: 'osint', source_url: 'https://example.com/', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, first_seen_at: T0, last_seen_at: T0});
    const stray = () => old.sql.prepare('SELECT COUNT(*) n FROM fleet_vessel_facts WHERE vessel_id=?').get(gone).n, untouched = JSON.stringify(dump(old.sql));
    const answer = await quiet(() => restoredGuard(env(stopping(old.db, at, when, () => { hit = true; }), bucket), page));
    if (!hit) { assert.ok(at >= 5, `${at} writes`); assert.equal(answer, null); break; }
    assert.equal(answer?.status, 503, `${when} write ${at}`);
    assert.ok(mark(old.sql) || JSON.stringify(dump(old.sql)) === untouched || (!stray() && !traces(old.sql).length), `${when} write ${at}: something has changed and nothing says that more has to follow`);
    const down = {...bucket, get: async () => { throw Error('storage down'); }}; assert.equal((await quiet(() => restoredGuard(env(old.db, down), page))).status, 503);
    if (at % 2) await eraseCron(env(old.db, bucket), Date.parse(NOW));
    assert.equal(await restoredGuard(env(old.db, bucket), page), null); assert.deepEqual([stray(), traces(old.sql), mark(old.sql)], [0, [], 0], `${when} write ${at}`);
  }
  // Two runs at once: the one that ends first does not take the other's mark away.
  const two = setup(), slow = {...two.db}; let step = 0;
  slow.batch = async q => { if (++step === 2) { assert.equal(await restoredGuard(env({...two.db}, bucket), page), null); two.sql.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?)').run(SWEEPING, 'a third run', NOW); } return two.db.batch(q); };
  assert.equal(await restoredGuard(env(slow, bucket), page), null); assert.equal(mark(two.sql), 1); assert.equal(await restoredGuard(env(two.db, bucket), page), null); assert.equal(mark(two.sql), 0);
});

test('second review, 5: a Worker that looked before the erase sees the restore at its next request, also when the number of entries is the same', {skip}, async () => {
  const {sql, db, bucket} = setup(), page = `/boats/${A.slug}`, folder = mkdtempSync(join(tmpdir(), 'erase-')), file = join(folder, 'before.sqlite'), between = join(folder, 'between.sqlite');
  try {
    insert(sql, 'job_state', {key: 'advisor.pages.version', value: '5', updated_at: T0}); sql.exec(`VACUUM INTO '${file}'`);
    const back = (from = file) => { sql.exec(`ATTACH '${from}' AS old`); for (const t of tables(sql)) { sql.exec(`DELETE FROM main.${t}`); sql.exec(`INSERT INTO main.${t} SELECT * FROM old.${t}`); } sql.exec('DETACH old'); };
    assert.equal(await restoredGuard(env(db, bucket), page), null); assert.equal((await call(env(db, bucket), 'GET', page)).status, 200, 'its last look: nothing is erased');
    const version = () => Number(sql.prepare("SELECT value v FROM job_state WHERE key='advisor.pages.version'").get()?.v ?? 0);
    for (let i = 0; i < 4; i++) await legalDemand(db, B.id, i % 2 ? {release: true} : {reason: 'x'}, ADMIN, NOW);   // pages are saved under later versions, with the boat on them
    await erase(env({...db}, {...bucket})); const saved = version(), n = sql.prepare('SELECT COUNT(*) n FROM fleet_do_not_collect').get().n;   // another isolate
    back(); assert.ok(traces(sql).length > 20);
    assert.equal((await call(env(db, bucket), 'GET', page)).status, 404); assert.deepEqual(traces(sql), []); assert.ok(saved > 1 && version() > saved + 1000, 'no page saved before the erase is used again');
    back(); for (let i = 0; i < n; i++) insert(sql, 'fleet_do_not_collect', {key: sha('other' + i), kind: 'mmsi', subject: 'subject-other-0001'});
    assert.equal((await call(env(db, bucket), 'GET', page)).status, 404); assert.deepEqual(traces(sql), []);
    // Past the day's ceiling of storage reads a public page is not shown unchecked; the admin is checked all the same.
    const reads = {...bucket, async get(...a) { reads.n++; return bucket.get(...a); }, n: 0};
    for (const path of [page, '/ports/morro-bay', '/sitemap.xml', '/go/x']) { const no = await restoredGuard(env(db, reads), path, Date.now(), true); assert.deepEqual([no?.status, no?.headers.get('X-SC-Degraded')], [503, 'cost-ceiling'], path); }
    assert.equal(reads.n, 0); assert.equal(await restoredGuard(env(db, reads), '/api/admin/fleet/vessels', Date.now(), true), null); assert.ok(reads.n > 0);
    // It has read the copy with boat A in it. Boat B is erased elsewhere, and the database goes back to just before that.
    await settle(env(db, bucket), NOW); await call(env(db, bucket), 'GET', page); sql.exec(`VACUUM INTO '${between}'`); await erase(env({...db}, {...bucket}), B); back(between);
    assert.ok(sql.prepare('SELECT 1 FROM fleet_vessels WHERE id=?').get(B.id)); assert.equal((await call(env(db, bucket), 'GET', `/boats/${B.slug}`)).status, 404); assert.equal(sql.prepare('SELECT COUNT(*) n FROM fleet_vessels').get().n, 0);
  } finally { rmSync(folder, {recursive: true, force: true}); }
});

// ---- the third independent review (AGE-7726) ------------------------------------------------------------------------
/** The site while Meta is a stand-in: what it was asked to publish. */
function social(e, t) {
  const out = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const u = new URL(String(url)); if (u.host !== 'graph.facebook.com') return new Response(JSON.stringify({completed_at: new Date().toISOString(), published_at: new Date().toISOString(), run_id: '1'}), {status: 200});
    const params = Object.fromEntries((init.method === 'POST' ? new URLSearchParams(String(init.body)) : u.searchParams).entries());
    if (init.method === 'POST') out.push([u.pathname.split('/').at(-1), params.message ?? params.caption ?? '']);
    return new Response(JSON.stringify({id: '1', post_id: '1_2', status_code: 'FINISHED', data: [{quota_usage: 0, config: {quota_total: 50}}]}), {status: 200, headers: {'content-type': 'application/json'}});
  });
  return {out, env: {...e, TEXT_ADVISOR_ENABLED: 'true', ADVISOR_SOCIAL_ENABLED: 'true', META_APP_SECRET: 'placeholder', META_PAGE_TOKEN: 'placeholder', META_IG_USER_ID: '1', META_PAGE_ID: '2'}};
}
test('third review, 3: while a restored boat is hidden the publishing cron refuses every post that names it, leaves the held one as it is, and the line says so', {skip}, async t => {
  const first = setup(), {bucket} = first; await erase(env(first.db, bucket));
  const old = setup(), {sql, db} = old, row = id => ({...sql.prepare('SELECT * FROM advisor_posts WHERE id=?').get(id)}), long = '2026-10-01T00:00:00.000Z';
  sql.prepare("UPDATE advisor_posts SET ig_media_id=NULL,status='rejected'").run();
  sql.prepare("UPDATE advisor_media SET derived_at=?,exif_stripped=1,publish_state='approved' WHERE id='media-b'").run(T0);
  // Boat B is under a demand. Six posts of its own name boat A, more than one cron publishes: one in a run already (no other check sees it), one only in its picture's text.
  const post = (id, more) => insert(sql, 'advisor_posts', {id, kind: 'photo', region: 'morro-bay', boat_id: B.boat, media_json: '["media-b"]', caption: `Beside ${A.name}`, targets_json: '["facebook"]', status: 'publishing', scheduled_for: long, created_by: 'x', created_at: T0, updated_at: T0, ...more});
  for (let i = 0; i < 6; i++) post('held-' + i, i === 1 ? {status: 'approved'} : i === 2 ? {caption: 'A calm day', kind: 'daily'} : i === 3 ? {caption: 'A calm day', media_json: '["media-b","media-a"]'} : {});
  for (const [id, lines] of [['held-2', [`${A.name}: 12 lingcod`]], ['other', ['12 lingcod']]]) {
    insert(sql, 'job_state', {key: 'advisor.graphic.' + id, value: JSON.stringify({status: 'done', lines, keys: {public: `advisor/posts/${id}/daily.jpg`}}), updated_at: T0}); bucket.store.set(`advisor/posts/${id}/daily.jpg`, 'x');
  }
  // A photo of no boat, and no name: boat B is hidden as well, so a post that shows it would wait too (K-26).
  insert(sql, 'advisor_media', {...sql.prepare("SELECT * FROM advisor_media WHERE id='media-b'").get(), id: 'media-none', boat_id: null});
  post('other', {boat_id: null, media_json: '["media-none"]', caption: 'A calm day in the harbor', scheduled_for: '2026-10-02T00:00:00.000Z'});
  await legalDemand(db, B.id, {reason: 'Letter'}, ADMIN, NOW);
  const before = Object.fromEntries([0, 1, 2, 3, 4, 5].map(i => ['held-' + i, row('held-' + i)])), site = social(env(db, bucket), t);
  const cron = () => quiet(async () => { const log = console.log, warn = console.warn; console.log = console.warn = () => {}; try { await deployed.scheduled({cron: '*/15 * * * *'}, site.env, {waitUntil() {}}); } finally { Object.assign(console, {log, warn}); } });
  await cron();
  assert.deepEqual(site.out, [['photos', 'A calm day in the harbor']], 'the only post that goes out names no hidden boat, and six refused ones do not take its turn');
  for (const id of Object.keys(before)) assert.deepEqual(row(id), before[id], `${id} is as it was`);
  assert.deepEqual((await barredPosts(db)).filter(p => p.startsWith('held')).sort(), Object.keys(before)); assert.ok(!(await barredPosts(db)).includes('other'));
  const [line] = (await listErasures(db, NOW)).erasures, store = line.stores.find(s => s.store === 'hidden-boat');
  assert.deepEqual([...store.posts].sort(), Object.keys(before)); assert.match(storeState(store, at => at), /^waits for the lawyer.*Posts that name it are not published \(held-/);
  assert.deepEqual([(await call(site.env, 'GET', '/media/post/other/daily.jpg')).status, (await call(site.env, 'GET', '/media/post/held-2/daily.jpg')).status], [200, 404], 'nor is its picture');
  const now = await call(site.env, 'POST', '/api/admin/posts/held-1/publish', {}); assert.equal(now.status, 409, JSON.stringify(now.body)); assert.deepEqual(row('held-1'), before['held-1'], 'nor does "post now" touch it');
  await cron(); assert.equal(site.out.length, 1); assert.equal(new Set((await listErasures(db, NOW)).erasures[0].stores[0].posts).size, 6);

  // The boat is hidden while a post is on its way: the last look before the post is made sees it.
  const late = setup(); late.sql.prepare("UPDATE advisor_media SET derived_at=?,publish_state='approved' WHERE id='media-b'").run(T0); let looks = 0;
  late.sql.prepare("UPDATE advisor_posts SET status='publishing',media_json='[\"media-b\"]',targets_json='[\"instagram\",\"facebook\"]',ig_media_id=NULL,caption=? WHERE id='post-b'").run(`Beside ${A.name}`);
  const hiding = {...late.db, prepare(q) { if (q.includes("store='hidden-boat'") && q.startsWith('SELECT DISTINCT') && ++looks === 2) { insert(late.sql, 'fleet_erasures', {id: 'e', requested_at: T0, requested_by: 'restore-check'}); insert(late.sql, 'fleet_erasure_jobs', {erasure_id: 'e', store: 'hidden-boat', due_at: T0, detail_json: JSON.stringify({boats: [A.id]})}); } return late.db.prepare(q); }};
  site.out.length = 0; const {publish} = await import('../server/advisor/social/publish.ts');
  const answer = await quiet(() => publish({...site.env, DB: hiding}, 'post-b', {sleep: async () => {}}));
  assert.equal(answer.outcome, 'refused'); assert.match(answer.error, /may show a boat that was erased/); assert.deepEqual(site.out.filter(([edge]) => edge !== 'media'), [], 'nothing public was made');
});

test('third review, 4: after a restore a name inside the text of another boat is found as the erase finds it; what cannot be settled keeps a line open', {skip}, async () => {
  const first = setup(), {bucket} = first, page = `/boats/${A.slug}`; await erase(env(first.db, bucket));
  /** An old copy in which boat A has no row any more, but others wrote about it. */
  const back = () => {
    const old = setup({both: false}), {sql} = old; for (const t of tables(sql)) if (!['users'].includes(t)) sql.exec(`DELETE FROM ${t}`);
    fill(sql, B); sql.exec("DELETE FROM fleet_reviews");
    return {...old, bucket, get: (table, id, column) => sql.prepare(`SELECT ${column} AS v FROM ${table} WHERE id=?`).get(id)?.v,
      review: (id, words, more = {}) => insert(sql, 'fleet_reviews', {id, region: 'CA', kind: 'merge', subject_id: B.id, candidate_json: JSON.stringify({name: B.name, note: words}), opened_at: T0, ...more})};
  };
  const lines = async db => (await listErasures(db, NOW)).erasures.flatMap(e => e.stores.filter(s => !s.done_at).map(s => [s.store, s.who]));
  const note = (o, id) => JSON.parse(o.get('fleet_reviews', id, 'candidate_json')).note, SAID = `Fished aboard ${A.name} yesterday, beside ${B.name}`, LEFT = `Fished aboard [erased boat] yesterday, beside ${B.name}`;

  const one = back(), {sql, db} = one, e = env(db, bucket);
  one.review('r-open', SAID); one.review('r-done', `${A.cs} called. ${A.name.toUpperCase()}'s crew, Old Lantern before`, {status: 'done', decision_json: JSON.stringify({why: `see https://example.com/boats/${A.slug}.php and https://example.com/boats/${B.slug}.php`})});
  one.review('r-firm', 'Sea Example Sportfishing answered'); one.review('r-namesake', 'x', {subject_id: null, candidate_json: JSON.stringify({name: A.name, keys: {uscg_doc: '9900777'}})});
  insert(sql, 'advisor_messages', {id: 'm', contact_id: 'c', direction: 'in', channel: 'web', status: 'done', body: `How is the ${A.name}?`, created_at: T0});
  insert(sql, 'fleet_changes', {id: 'c-prose', vessel_id: B.id, kind: 'renamed', before_json: JSON.stringify(SAID), after_json: 'null', detected_at: T0});
  assert.equal(await restoredGuard(e, page), null);
  assert.equal(note(one, 'r-open'), LEFT); assert.equal(note(one, 'r-done'), "[erased boat] called. [erased boat]'s crew, [erased boat] before");
  assert.equal(JSON.parse(one.get('fleet_reviews', 'r-done', 'decision_json')).why, `see https://example.com/boats/[erased boat].php and https://example.com/boats/${B.slug}.php`);
  assert.equal(note(one, 'r-firm'), 'Sea Example Sportfishing answered'); assert.equal(JSON.parse(one.get('fleet_reviews', 'r-namesake', 'candidate_json')).name, A.name, 'a boat with the same name and its own number keeps it');
  assert.equal(one.get('advisor_messages', 'm', 'body'), 'How is the [erased boat]?'); assert.equal(JSON.parse(one.get('fleet_changes', 'c-prose', 'before_json')), LEFT); assert.deepEqual(await lines(db), [], 'all settled');
  // The same words in the live database: a review that a slow run writes later is found by the cron.
  one.review('r-late', SAID); await eraseCron(e, Date.parse(NOW)); assert.equal(note(one, 'r-late'), LEFT);
  const refused = await call(e, 'POST', '/api/fleet/jobs/registry', {region: 'CA', run_id: 'r', ops: [{op: 'review.open', kind: 'merge', fingerprint: 'f', subject_id: B.id, candidate_json: {note: SAID}, opened_at: NOW}]}); assert.equal(refused.body.refused, 1, 'and no job stores one');

  // What cannot be settled: a boat under a demand, a text that changes at every write, and words that can be a longer name.
  const held = back(); held.review('r-held', SAID); await legalDemand(held.db, B.id, {reason: 'Letter'}, ADMIN, NOW);
  assert.equal(await restoredGuard(env(held.db, bucket), page), null); assert.equal(note(held, 'r-held'), SAID); assert.deepEqual(await lines(held.db), [['held-records', 'lawyer']]);
  await eraseCron(env(held.db, bucket), Date.parse(NOW)); assert.deepEqual(await lines(held.db), [['held-records', 'lawyer']], 'said once');
  await legalDemand(held.db, B.id, {release: true}, ADMIN, NOW); await eraseCron(env(held.db, bucket), Date.parse(NOW)); assert.equal(note(held, 'r-held'), LEFT); assert.deepEqual(await lines(held.db), []);

  const busy = back(); busy.review('r-busy', SAID); let n = 0;
  const typing = {...busy.db, async batch(q) { busy.sql.prepare("UPDATE fleet_reviews SET candidate_json=? WHERE id='r-busy'").run(JSON.stringify({name: B.name, note: `${SAID} ${++n}`})); return busy.db.batch(q); }};
  assert.equal(await restoredGuard(env(typing, bucket), page), null); assert.deepEqual(await lines(busy.db), [['edited-texts', 'worker']]); assert.ok(note(busy, 'r-busy').startsWith(SAID), 'the newer words stand');
  await eraseCron(env(busy.db, bucket), Date.parse(NOW)); assert.equal(note(busy, 'r-busy'), `${LEFT} ${n}`); assert.deepEqual(await lines(busy.db), []);

  const doubt = back(); doubt.review('r-doubt', 'The New Sea Example landed fish'); doubt.review('r-sure', SAID);
  assert.equal(await restoredGuard(env(doubt.db, bucket), page), null); assert.equal(note(doubt, 'r-doubt'), 'The New Sea Example landed fish'); assert.equal(note(doubt, 'r-sure'), LEFT);
  assert.deepEqual(await lines(doubt.db), [['unsure-texts', 'person']]); const [line] = (await listErasures(doubt.db, NOW)).erasures;
  assert.match(storeState(line.stores[0], at => at), /\(fleet_reviews r-doubt\)$/); assert.equal(line.finished_at, null);
  assert.equal((await call(env(doubt.db, bucket), 'POST', `/api/admin/fleet/erasures/${line.id}/receipt`, {store: 'unsure-texts', removed: 0})).status, 200);
  await eraseCron(env(doubt.db, bucket), Date.parse(NOW)); assert.deepEqual(await lines(doubt.db), [], 'he is asked once');

  // One word can be a fish. In the erase and after a restore it is the boat's only behind a word like "aboard"; elsewhere a person looks.
  const FISH = {...A, name: 'Halibut', slug: 'halibut', norm: 'HALIBUT', alias: 'Lingcod Queen'}, SAY = {f1: 'any halibut today?', f2: 'We went aboard the Halibut', f3: 'Halibut is slow. Ask Pat', f4: 'Halibut', f5: 'Halibut Charters called'}, heard = o => Object.fromEntries(Object.keys(SAY).map(k => [k, o.sql.prepare('SELECT body b FROM advisor_messages WHERE id=?').get(k).b]));
  const talk = o => { for (const [k, body] of Object.entries(SAY)) insert(o.sql, 'advisor_messages', {id: k, contact_id: 'c', direction: 'in', channel: 'web', status: 'done', body, created_at: T0}); };
  const fish = setup({both: false}), own = fakeBucket([]); fish.sql.prepare('UPDATE fleet_vessels SET name=?,slug=?,name_norm=?').run(FISH.name, FISH.slug, FISH.norm); fish.sql.exec("UPDATE advisor_boats SET name='Halibut',slug='halibut'"); talk(fish);
  insert(fish.sql, 'fleet_operators', {id: 'firm', region: 'CA', slug: 'halibut-charters', name: 'Halibut Charters', created_at: T0, updated_at: T0});
  const gone = await erase(env(fish.db, own), FISH), after = {...SAY, f2: 'We went aboard the [erased boat]', f4: '[erased boat]'};
  assert.deepEqual(heard(fish), after); assert.deepEqual(gone.value.stores.find(s => s.store === 'unsure-texts').texts, ['advisor_messages f1', 'advisor_messages f3'], 'without any capital the case says nothing');
  const pond = back(); talk(pond); pond.review('r-fish', SAY.f3); pond.review('r-name', 'Went aboard the Halibut'); assert.equal(await restoredGuard(env(pond.db, own), page), null);
  assert.deepEqual(heard(pond), after, 'a name found in a review is cleared in the chats too'); assert.deepEqual([note(pond, 'r-fish'), note(pond, 'r-name')], [SAY.f3, 'Went aboard the [erased boat]']); assert.deepEqual(await lines(pond.db), [['unsure-texts', 'person']]);

  // While that boat is only hidden, a post with the word in doubt does not go out either.
  const school = setup(); school.sql.prepare("UPDATE fleet_vessels SET name='Halibut',slug='halibut',name_norm='HALIBUT' WHERE id=?").run(A.id); school.sql.prepare("UPDATE advisor_boats SET name='Halibut',slug='halibut' WHERE id=?").run(A.boat);
  for (const [id, caption] of [['p-doubt', 'Halibut did well'], ['p-fish', 'We caught halibut']]) insert(school.sql, 'advisor_posts', {id, kind: 'daily', region: 'morro-bay', boat_id: null, media_json: '[]', caption, targets_json: '[]', status: 'approved', created_by: 'x', created_at: T0, updated_at: T0});
  insert(school.sql, 'fleet_erasures', {id: 'e', requested_at: T0, requested_by: 'restore-check'}); insert(school.sql, 'fleet_erasure_jobs', {erasure_id: 'e', store: 'hidden-boat', due_at: T0, detail_json: JSON.stringify({boats: [A.id]})});
  const barred = await barredPosts(school.db); assert.deepEqual([barred.includes('p-doubt'), barred.includes('p-fish')], [true, false]);
  // More doubts than a line holds are counted, and a restore that finds the boat's row and the same doubt again asks once.
  const many = setup({both: false}); many.sql.prepare("UPDATE fleet_vessels SET name='Halibut',slug='halibut',name_norm='HALIBUT'").run(); many.sql.exec("UPDATE advisor_boats SET name='Halibut',slug='halibut'; DELETE FROM fleet_runs");
  for (let i = 0; i < 205; i++) insert(many.sql, 'fleet_outreach', {id: 'note-' + i, operator_id: 'operator-example-0002', kind: 'note', body: `Halibut is slow, day ${i}`, created_by: ADMIN, created_at: T0});
  const kept = join(mkdtempSync(join(tmpdir(), 'erase-')), 'before.sqlite'), store = fakeBucket([]); many.sql.exec(`VACUUM INTO '${kept}'`);
  assert.equal((await erase(env(many.db, store), FISH)).value.stores.find(s => s.store === 'unsure-texts').texts.at(-1), 'and 5 more');
  many.sql.exec(`ATTACH '${kept}' AS old`); for (const t of tables(many.sql)) { many.sql.exec(`DELETE FROM main.${t}`); many.sql.exec(`INSERT INTO main.${t} SELECT * FROM old.${t}`); } many.sql.exec("DELETE FROM fleet_outreach WHERE id NOT IN ('note-1','note-2')"); many.sql.exec('DETACH old');
  assert.equal(await restoredGuard(env(many.db, store), page), null); assert.equal((await lines(many.db)).filter(([s]) => s === 'unsure-texts').length, 1);
  // The longest name first, whosever it is.
  const long = setup(), LONG = {...A, name: 'Sea Example II Long'}; long.sql.prepare('UPDATE fleet_vessels SET name=? WHERE id=?').run(LONG.name, A.id); long.sql.prepare("UPDATE advisor_messages SET body=? WHERE id='message-1'").run(`${LONG.name} and ${B.name}`);
  await erase(env(long.db, long.bucket), LONG); assert.equal(long.sql.prepare("SELECT body FROM advisor_messages WHERE id='message-1'").get().body, `[erased boat] and ${B.name}`);

  // A boat that is only hidden: its own rows and what others say about it stay until it can be erased.
  const hidden = setup(), h = env(hidden.db, bucket); await legalDemand(hidden.db, B.id, {reason: 'Letter'}, ADMIN, NOW);
  assert.equal(await restoredGuard(h, page), null); assert.equal(hidden.sql.prepare('SELECT COUNT(*) n FROM fleet_reviews WHERE subject_id=?').get(A.id).n, 1); assert.equal(hidden.sql.prepare('SELECT COUNT(*) n FROM fleet_ais_watch WHERE mmsi=?').get(A.mmsi).n, 1);
});

// ---- the fourth independent review (AGE-7726): never another boat's data -----------------------------------------------
const seenAt = {first_seen_at: T0, last_seen_at: T0};
const radio = (sql, region, mmsi, more = {}) => insert(sql, 'fleet_ais_watch', {region, mmsi, vessel_id: null, match_method: 'ais-static-name', confidence: 0.5, status: 'candidate', ...seenAt, updated_at: T0, ...more});
const heard = sql => sql.prepare('SELECT region r,mmsi m FROM fleet_ais_watch ORDER BY region,mmsi').all().map(x => `${x.r} ${x.m}`);
const line = async (db, store) => (await listErasures(db, NOW)).erasures.flatMap(e => e.stores).find(s => s.store === store && !s.done_at)?.texts ?? null;
const boat = (sql, id, name, more = {}) => insert(sql, 'fleet_vessels', {id, region: 'CA', slug: name.toLowerCase().replaceAll(' ', '-'), name, name_norm: name.toUpperCase().replaceAll(' ', ''), port_id: 'morro-bay', ...seenAt, created_at: T0, updated_at: T0, ...more});

test('fourth review, 1: a radio number that passed to another boat takes none of its rows, in the erase, at the cron and after a restore', {skip}, async () => {
  const make = () => {
    const all = setup(), {sql} = all, trip = id32('trip-passed');
    radio(sql, 'OR', A.mmsi, {vessel_id: B.id, match_method: 'fcc-uls', confidence: 1, status: 'watched', ais_name: 'SEA EXAMPLE II'}); radio(sql, 'WA', A.mmsi);
    insert(sql, 'fleet_trips', {id: trip, region: 'CA', vessel_id: B.id, mmsi: A.mmsi, departed_at: T0, local_date: '2026-10-03', season: '2025', source: 'aisstream', rights: 'internal-only', classifier_version: '1', computed_at: T0});
    insert(sql, 'fleet_segments', {id: 'seg-p', trip_id: trip, seq: 1, kind: 'transit', started_at: T0, ended_at: NOW});
    insert(sql, 'fleet_events', {id: 'event-p', trip_id: trip, segment_id: 'seg-p', vessel_id: B.id, region: 'CA', kind: 'drift-anchor', lat: 35, lon: -121, started_at: T0, ended_at: NOW, dwell_min: 60, season: '2025', source: 'aisstream', rights: 'internal-only', classifier_version: '1'});
    insert(sql, 'fleet_segment_labels', {id: 'label-p', trip_id: trip, started_at: T0, ended_at: NOW, label: 'fishing', labeller: 'agent:x', created_at: T0});
    insert(sql, 'fleet_trip_reports', {trip_id: trip, report_kind: 'advisor', report_ref: 'report-b', match: 'boat-date', confidence: 0.9, created_at: T0});
    insert(sql, 'fleet_vessel_facts', {id: 'fact-p', vessel_id: B.id, field: 'mmsi', value_json: JSON.stringify(A.mmsi), value_key: 'p', source_id: 'fcc', source_url: 'https://example.com/fcc', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seenAt});
    insert(sql, 'advisor_messages', {id: 'message-n', contact_id: 'c', direction: 'in', channel: 'web', status: 'done', body: `Who has ${A.mmsi} now?`, created_at: T0});
    return {...all, trip};
  };
  const {sql, db, bucket, trip} = make(), e = env(db, bucket);
  const its = o => Object.fromEntries(['fleet_trips', 'fleet_segments', 'fleet_events', 'fleet_segment_labels', 'fleet_trip_reports', 'fleet_vessel_facts', 'fleet_ais_watch'].map(t => [t, dump(o)[t].filter(r => [B.id, trip, '"WA"'].some(w => r.includes(w)))]));
  const before = its(sql), out = await erase(e);
  assert.deepEqual(its(sql), before, 'every row of the other boat is as it was, and the row that says nothing stays too');
  const doubts = [`fleet_ais_watch OR ${A.mmsi}`, `fleet_ais_watch WA ${A.mmsi}`, `fleet_trips: 1 of boat ${B.id} with radio ${A.mmsi}`, `fleet_vessel_facts: ${A.mmsi} of boat ${B.id}`]; assert.deepEqual(await line(db, 'unsure-rows'), doubts);
  assert.match(storeState(out.value.stores.find(s => s.store === 'unsure-rows'), at => at), new RegExp(`fleet_trips: 1 of boat ${B.id} with radio ${A.mmsi}`)); const [open] = out.value.stores.find(s => s.store === 'open-numbers').numbers;
  assert.deepEqual([open.key, open.other_boat, open.seen, out.value.stores.find(s => s.store === 'open-numbers').numbers.length], [`mmsi ${A.mmsi}`, true, [B.name], 1], 'he cannot confirm it');
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM fleet_do_not_collect WHERE key=? AND kind<>'shared'").get(await listKey('mmsi', A.mmsi)).n, 0, 'the number of another boat is not refused from now on');
  assert.ok(!sql.prepare('SELECT 1 FROM fleet_trips WHERE vessel_id=?').get(A.id));
  // The next runs know the other boat by that number, and no cron takes it for the erased one.
  const run = await call(e, 'POST', '/api/fleet/jobs/registry', {region: 'CA', run_id: 'r', ops: [{op: 'vessel.upsert', id: B.id, slug: B.slug, name: B.name, name_norm: B.norm, uscg_doc: B.doc, mmsi: A.mmsi, first_seen_at: NOW, last_seen_at: NOW}]}); assert.equal(run.body.refused, undefined, JSON.stringify(run.body));
  await eraseCron(e, Date.parse(LATER)); assert.ok(sql.prepare('SELECT 1 FROM fleet_vessels WHERE id=?').get(B.id)); assert.deepEqual(its(sql).fleet_ais_watch, before.fleet_ais_watch);
  // It is finished only when he has looked.
  for (const s of out.value.stores.filter(s => !s.done_at && s.who === 'person' && s.store !== 'unsure-rows')) await call(e, 'POST', `/api/admin/fleet/erasures/${out.value.id}/receipt`, {store: s.store, removed: 0});
  await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(out.value.id)); await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(out.value.id, {region: 'OR'})); await settle(e, LATER);
  const state = async () => (await listErasures(db, LATER)).erasures[0]; assert.deepEqual((await state()).stores.filter(s => !s.done_at).map(s => s.store), ['unsure-rows']); assert.equal((await state()).finished_at, null);
  await call(e, 'POST', `/api/admin/fleet/erasures/${out.value.id}/receipt`, {store: 'unsure-rows', removed: 0}); assert.ok((await state()).finished_at);

  // The number passed after the erase, so it is on the list: the sweep asks the same rule, and after a restore it says so.
  const first = setup(); await erase(env(first.db, first.bucket)); const old = make(); old.sql.exec("DELETE FROM fleet_vessels WHERE slug='sea-example'"); old.sql.prepare('DELETE FROM fleet_ais_watch WHERE vessel_id=?').run(A.id);
  const kept = its(old.sql); assert.equal(await restoredGuard(env(old.db, first.bucket), '/boats/x'), null); assert.deepEqual(its(old.sql), kept);
  assert.deepEqual(await line(old.db, 'unsure-rows'), doubts);
  await eraseCron(env(old.db, first.bucket), Date.parse(NOW)); assert.deepEqual(its(old.sql), kept); assert.equal(old.sql.prepare("SELECT COUNT(*) n FROM fleet_erasure_jobs WHERE store='unsure-rows'").get().n, 1, 'said once');
});

test('fourth review, 1: a radio of no boat goes by what its row says, the same in the erase and in the sweep', {skip}, async () => {
  // Nothing says another boat: they go. The fifth review, 2: another name beside the number, or beside the call sign, in any row: all of them stay. A text is not a row: there his word counts.
  const bare = [['CA', '366999080', {ais_call_sign: A.cs}], ['WA', A.mmsi, {ais_name: A.name.toUpperCase()}], ['XA', A.mmsi, {}]], others = [['CA', '366999081', {ais_call_sign: A.cs, ais_name: 'OTHER'}], ['OR', A.mmsi, {ais_name: 'OTHER'}]];
  for (const rows of [bare, [...bare, ...others]]) {
    const left = rows.length > 3 ? rows.map(r => `${r[0]} ${r[1]}`).sort() : [], fillIn = sql => { for (const [region, mmsi, more] of rows) radio(sql, region, mmsi, more); };
    const {sql, db, bucket} = setup(); fillIn(sql); insert(sql, 'advisor_messages', {id: 'm-who', contact_id: 'c', direction: 'in', channel: 'web', status: 'done', body: `Who has ${A.mmsi} now?`, created_at: T0}); await erase(env(db, bucket));
    assert.equal(sql.prepare("SELECT body b FROM advisor_messages WHERE id='m-who'").get().b, 'Who has [erased boat] now?');
    assert.deepEqual(heard(sql), [...left, `CA ${B.mmsi}`].sort()); assert.deepEqual(await line(db, 'unsure-rows'), left.length ? left.map(r => `fleet_ais_watch ${r}`) : null);
    sql.exec("DELETE FROM fleet_ais_watch WHERE region<>'CA' OR mmsi LIKE '36699908%'"); fillIn(sql); await eraseCron(env(db, bucket), Date.parse(NOW)); assert.deepEqual(heard(sql), [...left, `CA ${B.mmsi}`].sort(), 'the cron');
  }
  // Only a fact of the other boat gives it the number.
  const by = setup(); radio(by.sql, 'WA', A.mmsi); insert(by.sql, 'fleet_vessel_facts', {id: 'fact-p', vessel_id: B.id, field: 'mmsi', value_json: JSON.stringify(A.mmsi), value_key: 'p', source_id: 'fcc', source_url: 'https://example.com/fcc', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seenAt});
  await erase(env(by.db, by.bucket)); assert.deepEqual(heard(by.sql), [`CA ${B.mmsi}`, `WA ${A.mmsi}`]); assert.deepEqual(await line(by.db, 'unsure-rows'), [`fleet_ais_watch WA ${A.mmsi}`, `fleet_vessel_facts: ${A.mmsi} of boat ${B.id}`]);
  // A call sign that another boat has too.
  const cs = setup(); cs.sql.prepare('UPDATE fleet_vessels SET call_sign=? WHERE id=?').run(A.cs, B.id); radio(cs.sql, 'CA', '366999080', {ais_call_sign: A.cs}); await erase(env(cs.db, cs.bucket));
  assert.ok(heard(cs.sql).includes('CA 366999080')); assert.deepEqual(await line(cs.db, 'unsure-rows'), ['fleet_ais_watch CA 366999080', `fleet_vessels ${B.id}`]);
});

test('fourth review, sibling: a state registration that passed, or a name alone, erases no other boat, at once or at a later cron', {skip}, async () => {
  const {sql, db, bucket} = setup(), e = env(db, bucket), ids = () => sql.prepare('SELECT id FROM fleet_vessels').all().map(r => r.id).sort(), C = id32('c'), D = id32('d'), F = id32('f'), N = id32('n');
  boat(sql, C, 'Third Boat', {uscg_doc: '9900333', state_reg: A.reg}); boat(sql, D, A.name, {slug: 'sea-example-3'}); boat(sql, F, 'Fourth Boat', {state_reg: A.reg});
  boat(sql, N, A.name, {slug: 'sea-example-4', uscg_doc: '9900777', state_reg: A.reg});   // the same name, and a document number of its own
  await erase(e); assert.deepEqual(ids(), [B.id, C, D, F, N].sort()); assert.deepEqual(await line(db, 'unsure-rows'), [C, F, N].map(v => `fleet_vessels ${v}`).sort());
  // The registration passes later: it is on the list then. What a run sends about such a boat teaches the list nothing.
  const late = setup(), l = env(late.db, late.bucket), left = () => late.sql.prepare('SELECT id FROM fleet_vessels').all().map(r => r.id).sort(); await erase(l);
  boat(late.sql, C, 'Third Boat', {uscg_doc: '9900333', state_reg: A.reg}); boat(late.sql, D, A.name, {slug: 'sea-example-3'}); await eraseCron(l, Date.parse(NOW)); assert.deepEqual(left(), [B.id, C, D].sort());
  const op = (id, name, more) => ({op: 'vessel.upsert', id, slug: name.toLowerCase().replaceAll(' ', '-'), name, name_norm: name.toUpperCase().replaceAll(' ', ''), first_seen_at: NOW, last_seen_at: NOW, ...more});
  for (const o of [op(C, 'Third Boat', {uscg_doc: '9900333', state_reg: A.reg}), op(D, A.name, {}), op(C, 'Third Boat', {mmsi: A.mmsi})]) await call(l, 'POST', '/api/fleet/jobs/registry', {region: 'CA', run_id: 'r', ops: [o]});
  await eraseCron(l, Date.parse(LATER)); assert.deepEqual(left(), [B.id, C, D].sort());
});

test('fourth review, 1: a longer name that no boat has is a doubt in the erase as it is after a restore', {skip}, async () => {
  const {sql, db, bucket} = setup(), LONG = `The New ${A.name} landed fish`, get = (table, id, column, key = 'id') => sql.prepare(`SELECT ${column} AS v FROM ${table} WHERE ${key}=?`).get(id)?.v;
  insert(sql, 'advisor_messages', {id: 'm-long', contact_id: 'c', direction: 'in', channel: 'web', status: 'done', body: LONG, created_at: T0}); insert(sql, 'advisor_messages', {id: 'm-both', contact_id: 'c', direction: 'in', channel: 'web', status: 'done', body: `${LONG}\nWe saw ${A.name} too. ${A.name} III, ${A.name} Charters`, created_at: T0});
  insert(sql, 'fleet_outreach', {id: 'n-long', operator_id: OP, kind: 'note', body: LONG, created_by: ADMIN, created_at: T0}); insert(sql, 'fleet_reviews', {id: 'r-long', region: 'CA', kind: 'merge', subject_id: B.id, candidate_json: JSON.stringify({note: LONG}), opened_at: T0});
  insert(sql, 'fleet_runs', {id: 'run-long', region: 'CA', step: 'ingest', sink: 'worker', started_at: T0, error: LONG}); insert(sql, 'job_state', {key: 'advisor.rules.last', value: JSON.stringify({note: LONG}), updated_at: T0});
  await erase(env(db, bucket));
  assert.deepEqual([get('advisor_messages', 'm-long', 'body'), get('fleet_outreach', 'n-long', 'body'), JSON.parse(get('fleet_reviews', 'r-long', 'candidate_json')).note, get('fleet_runs', 'run-long', 'error'), JSON.parse(get('job_state', 'advisor.rules.last', 'value', 'key')).note], Array(5).fill(LONG));
  assert.equal(get('advisor_messages', 'm-both', 'body'), `${LONG}\nWe saw [erased boat] too. ${A.name} III, ${A.name} Charters`);
  assert.deepEqual(await line(db, 'unsure-texts'), ['advisor_messages m-both', 'advisor_messages m-long', 'fleet_outreach n-long', 'fleet_reviews r-long', 'fleet_runs run-long', 'job_state advisor.rules.last']);
});

test('fourth review, siblings: rows, notes, reviews and saved values of others stay, without the name', {skip}, async () => {
  const {sql, db, bucket} = setup(), get = (table, id, column, key = 'id') => sql.prepare(`SELECT ${column} AS v FROM ${table} WHERE ${key}=?`).get(id)?.v, C = id32('c'), other = {op: 'operator-example-0009'};
  insert(sql, 'fleet_operators', {id: other.op, region: 'CA', slug: 'other', name: 'Other', created_at: T0, updated_at: T0}); boat(sql, C, 'Third Boat', {uscg_doc: '9900333', operator_id: other.op});
  // Another boat runs a trip that this one sells, and an event of it stands under a trip of this one.
  insert(sql, 'fleet_departures', {id: 'dep-sub', offering_id: id32('offera'), vessel_id: B.id, date: '2026-10-10', source_url: 'https://example.com/s', retrieved_at: T0});
  insert(sql, 'fleet_events', {id: 'event-sub', trip_id: A.trip, segment_id: 's', vessel_id: B.id, region: 'CA', kind: 'transit', lat: 35, lon: -121, started_at: T0, ended_at: NOW, dwell_min: 6, season: '2025', source: 'aisstream', rights: 'internal-only', classifier_version: '1'});
  insert(sql, 'fleet_outreach', {id: 'n-third', operator_id: OP, kind: 'note', body: `${A.name} was hit by Third Boat`, created_by: ADMIN, created_at: T0});
  const review = (id, candidate, more = {}) => insert(sql, 'fleet_reviews', {id, region: 'CA', kind: 'merge', subject_id: null, candidate_json: JSON.stringify(candidate), opened_at: T0, ...more});
  review('r-its', {name: A.name}); review('r-radio', {name: 'Other', keys: {uscg_doc: '9900555', mmsi: A.mmsi}}); review('r-number', {name: A.name, keys: {mmsi: '366999777'}}); review('r-two', {name: A.name}, {proposal_json: JSON.stringify({vessel_id: C, note: 'the same hull?'})});
  insert(sql, 'job_state', {key: 'advisor.boat-note.' + C, value: JSON.stringify(`Beside ${A.name}, nice crew`), updated_at: T0}); insert(sql, 'job_state', {key: 'advisor.flow.c1', value: JSON.stringify({boat: A.name}), updated_at: T0}); insert(sql, 'job_state', {key: 'advisor.flow.c2', value: JSON.stringify({boat: 'Third Boat', near: A.name}), updated_at: T0});
  insert(sql, 'advisor_posts', {id: 'daily-1', kind: 'daily', region: 'morro-bay', boat_id: null, media_json: '[]', caption: `Beside ${A.name}`, collaborators_json: JSON.stringify(['third_boat', A.slug]), user_tags_json: JSON.stringify([{username: 'third_boat'}]), targets_json: '[]', status: 'posted', created_by: 'engine', created_at: T0, updated_at: T0});
  bucket.store.set('advisor/exports/contact-1/2026-10-02.json', 'x');   // contact-1 is with both boats
  const radioReview = get('fleet_reviews', 'r-radio', 'candidate_json'), numberReview = get('fleet_reviews', 'r-number', 'candidate_json');
  const out = await erase(env(db, bucket));
  assert.deepEqual(['dep-sub', 'event-sub'].map((id, i) => get(['fleet_departures', 'fleet_events'][i], id, 'vessel_id')), [B.id, B.id]); assert.deepEqual(await line(db, 'unsure-rows'), ['fleet_departures dep-sub', 'fleet_events event-sub']);
  assert.equal(get('fleet_outreach', 'n-third', 'body'), '[erased boat] was hit by Third Boat');
  assert.deepEqual([get('fleet_reviews', 'r-its', 'id'), get('fleet_reviews', 'r-radio', 'candidate_json'), get('fleet_reviews', 'r-number', 'candidate_json'), get('fleet_reviews', 'r-two', 'candidate_json'), get('fleet_reviews', 'r-two', 'proposal_json')], [undefined, radioReview, numberReview, '{"name":"[erased boat]"}', JSON.stringify({vessel_id: C, note: 'the same hull?'})]);
  assert.deepEqual(await line(db, 'unsure-texts'), ['fleet_reviews r-number', 'fleet_reviews r-radio', 'fleet_reviews r-two']);
  assert.deepEqual(['advisor.boat-note.' + C, 'advisor.flow.c1', 'advisor.flow.c2'].map(k => get('job_state', k, 'value', 'key')), ['"Beside [erased boat], nice crew"', undefined, '{"boat":"Third Boat","near":"[erased boat]"}']);
  assert.deepEqual([get('advisor_posts', 'daily-1', 'collaborators_json'), get('advisor_posts', 'daily-1', 'user_tags_json')], ['["third_boat"]', '[{"username":"third_boat"}]']);
  assert.ok(bucket.store.has('advisor/exports/contact-1/2026-10-02.json')); assert.ok(!bucket.store.has('advisor/exports/contact-a/2026-10-02.json'));
  assert.deepEqual([get('fleet_runs', 'run-1:ingest', 'counts_json'), get('fleet_runs', 'run-1:ingest', 'error')], ['{"renamed":["[erased boat]"]}', 'slug: [erased boat] already taken']); assert.equal(out.status, 'ok');
});

// ---- the fifth independent review (AGE-7726): what proves a thing to be the boat's own is written down once (DoNotCollect.whose) ----------
test('fifth review: what counts as proof, and what is a doubt', async () => {
  const keys = await Promise.all([['vessel', A.id], ['doc', A.doc], ['reg', A.reg], ['mmsi', A.mmsi], ['cs', A.cs], ['name', A.name]].map(async ([k, v]) => [await listKey(k, v), [k, 'one-boat', !['vessel', 'doc'].includes(k)]])), full = new DoNotCollect(keys), bare = new DoNotCollect(keys.filter(([, [k]]) => k !== 'doc'));
  const other = '9900777', shared = new Set([sign('mmsi', A.mmsi), sign('name', A.name)]);
  for (const [who, is, set] of [[{vessel: A.id, names: ['Other']}, 'listed'], [{doc: A.doc, mmsi: '366999777'}, 'listed'], [{mmsi: A.mmsi}, 'listed'], [{cs: A.cs, mmsi: '366999777'}, 'listed'], [{reg: A.reg, names: [A.name]}, 'listed'], [{names: [A.name]}, 'listed'],
    [{mmsi: A.mmsi, vessel: B.id}, 'doubt'], [{mmsi: A.mmsi, doc: other}, 'doubt'], [{cs: A.cs, hin: B.hin}, 'doubt'], [{reg: A.reg, doc: other, names: [A.name]}, 'doubt'], [{mmsi: A.mmsi, reg: B.reg}, 'doubt'], [{mmsi: A.mmsi, names: ['Other']}, 'doubt'], [{mmsi: A.mmsi, names: [A.name, 'Other']}, 'doubt'],
    [{names: [A.name], mmsi: '366999777'}, 'doubt'], [{mmsi: A.mmsi, names: [A.name]}, 'doubt', shared], [{mmsi: A.mmsi, cs: A.cs}, 'doubt', shared], [{names: [A.name]}, 'doubt', shared], [{doc: A.doc, mmsi: A.mmsi}, 'listed', shared], [{names: ['Other'], mmsi: '366999777'}, null], [{names: [A.name], doc: other}, null]])
    assert.equal(await full.whose(who, set), is, JSON.stringify(who));
  // The seventh review: without his word a number that can pass, or a name, proves nothing. An old copy of the list has no word on it.
  const open = new DoNotCollect(keys.map(([key, [k, s]]) => [key, [k, s]]));
  for (const [who, is, set] of [[{mmsi: A.mmsi}, 'open'], [{cs: A.cs}, 'open'], [{reg: A.reg, names: [A.name]}, 'open'], [{names: [A.name]}, 'open'], [{doc: A.doc, mmsi: A.mmsi}, 'listed'], [{vessel: A.id}, 'listed'], [{mmsi: A.mmsi, doc: other}, 'doubt'], [{mmsi: A.mmsi}, 'doubt', shared]]) assert.equal(await open.whose(who, set), is, JSON.stringify(who));
  for (const who of [{mmsi: A.mmsi}, {cs: A.cs}, {reg: A.reg}, {names: [A.name]}]) assert.ok(await open.refuses(who), 'and it is refused all the same');
  // An erased boat without a document or hull number of its own proves no more than one that has them.
  for (const who of [{reg: A.reg, doc: other, names: [A.name]}, {reg: A.reg, hin: B.hin}, {mmsi: A.mmsi, doc: other}, {names: [A.name], doc: other}]) assert.equal(await bare.whose(who), 'doubt', JSON.stringify(who));
});

test('fifth review, 1: a registration beside a permanent number that is not the boat\'s is a doubt, also when the erased boat has none itself', {skip}, async () => {
  const C = id32('c'), D = id32('d'), run = async (rows, later = () => {}) => {
    const all = setup(), {sql, db, bucket} = all, e = env(db, bucket); sql.prepare('UPDATE fleet_vessels SET uscg_doc=NULL,hull_id=NULL WHERE id=?').run(A.id); rows(sql);
    assert.equal((await erase(e)).status, 'ok'); await later(e, sql); await eraseCron(e, Date.parse(LATER));
    return [sql.prepare('SELECT id FROM fleet_vessels').all().map(r => r.id).filter(v => v !== B.id).sort(), await line(db, 'unsure-rows'), sql];
  };
  const twin = (sql, id, more = {}) => { boat(sql, id, A.name, {slug: 'sea-example-' + id.slice(0, 4), state_reg: A.reg, ...more}); insert(sql, 'fleet_aliases', {vessel_id: id, alias_norm: 'KEPT', alias: 'Kept', kind: 'former-name', ...seenAt}); };
  for (const more of [{uscg_doc: '9900777'}, {hull_id: 'ZZZ00777C123'}]) {
    const [left, said, sql] = await run(sql => twin(sql, C, more)); assert.deepEqual([left, said], [[C], [`fleet_vessels ${C}`]]); assert.equal(sql.prepare("SELECT COUNT(*) n FROM fleet_aliases WHERE vessel_id=? AND alias='Kept'").get(C).n, 1, 'with what belongs to it');
  }
  // Its document number may stand only in a fact. And a registration that a third record has too says nothing about the second.
  assert.deepEqual((await run(sql => { twin(sql, C); insert(sql, 'fleet_vessel_facts', {id: 'fact-c', vessel_id: C, field: 'uscg_doc', value_json: '"9900777"', value_key: 'p', source_id: 'uscg', source_url: 'https://example.com/u', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seenAt}); }))[0], [C]);
  assert.deepEqual((await run(sql => { twin(sql, C, {uscg_doc: '9900777'}); twin(sql, D); }))[0], [C, D].sort());
  // Nothing says another boat: it is a second row of the same one.
  assert.deepEqual((await run(sql => twin(sql, C)))[0], []);
  // A later run names the other boat without its document number. That teaches the list nothing, so the next cron takes nothing.
  assert.deepEqual((await run(() => {}, (e, sql) => { twin(sql, C, {uscg_doc: '9900777'}); return call(e, 'POST', '/api/fleet/jobs/registry', {region: 'CA', run_id: 'r', ops: [{op: 'vessel.upsert', id: C, slug: 'x', name: A.name, name_norm: A.norm, state_reg: A.reg, first_seen_at: NOW, last_seen_at: NOW}]}); }))[0], [C]);
});

test('fifth review, 3: a shared post keeps its graphic and pictures, and nobody sees it before a person has looked', {skip}, async t => {
  const all = setup(), {sql, db, bucket} = all, page = '/media/post/', site = social(env(db, bucket), t);
  sql.prepare("UPDATE advisor_media SET derived_at=?,exif_stripped=1,publish_state='approved'").run(T0);
  const post = (id, more) => { insert(sql, 'advisor_posts', {id, kind: 'photo', region: 'morro-bay', boat_id: null, media_json: '[]', caption: 'A calm day', targets_json: '["facebook"]', status: 'approved', created_by: 'x', created_at: T0, updated_at: T0, ...more});
    insert(sql, 'job_state', {key: 'advisor.graphic.' + id, value: JSON.stringify({status: 'done', lines: more.lines ?? ['12 lingcod'], keys: {public: `advisor/posts/${id}/daily.jpg`}}), updated_at: T0}); bucket.store.set(`advisor/posts/${id}/daily.jpg`, 'x'); };
  const add = (id, {lines, ...more}) => { post(id, more); if (lines) sql.prepare('UPDATE job_state SET value=json_set(value,\'$.lines\',json(?)) WHERE key=?').run(JSON.stringify(lines), 'advisor.graphic.' + id); };
  add('solo', {boat_id: A.boat, media_json: '["media-a"]', caption: `Aboard ${A.name}`}); add('own-both', {boat_id: A.boat, caption: `${A.name} beside ${B.name}`}); add('own-photo', {boat_id: A.boat, media_json: '["media-b"]'});
  add('roundup', {kind: 'daily', caption: `${A.name} and ${B.name}`}); add('theirs', {boat_id: B.boat, caption: `Beside ${A.name}`, status: 'posted'}); add('drawn', {boat_id: B.boat, kind: 'daily', lines: [`${A.name}: 3`, `${B.name}: 4`]}); add('photo', {boat_id: B.boat, media_json: '["media-a"]'});
  add('doubt', {boat_id: B.boat, caption: `The New ${A.name} did well`}); add('calm', {boat_id: B.boat, status: 'posted'});
  assert.ok((await previewErase(db, A.id)).outside.some(s => s.store === 'shared-posts'));
  const out = await erase(site.env), SHARED = ['doubt', 'drawn', 'own-both', 'own-photo', 'photo', 'roundup', 'theirs'], kept = id => [bucket.store.has(`advisor/posts/${id}/daily.jpg`), !!sql.prepare('SELECT 1 FROM job_state WHERE key=?').get('advisor.graphic.' + id)];
  for (const id of [...SHARED, 'calm']) assert.deepEqual(kept(id), [true, true], id); assert.deepEqual(kept('solo'), [false, false], 'a post that is its alone goes whole');
  assert.deepEqual(JSON.parse(sql.prepare("SELECT value v FROM job_state WHERE key='advisor.graphic.drawn'").get().v).lines, ['[erased boat]: 3', `${B.name}: 4`], 'the other boat\'s line is as it was');
  assert.deepEqual(await line(db, 'shared-posts'), SHARED); assert.match(storeState(out.value.stores.find(s => s.store === 'shared-posts'), at => at), /\(doubt, drawn, .*theirs\)$/); assert.ok(!sql.prepare("SELECT 1 FROM advisor_posts WHERE boat_id=?").get(A.boat));
  // Nothing of them goes out or is served, by the cron, by "post now" or by the address of the picture. A post without the boat is as before.
  const cron = () => quiet(async () => { const log = console.log, warn = console.warn; console.log = console.warn = () => {}; try { await deployed.scheduled({cron: '*/15 * * * *'}, site.env, {waitUntil() {}}); } finally { Object.assign(console, {log, warn}); } });
  await cron(); assert.deepEqual(site.out, []); assert.equal((await call(site.env, 'POST', '/api/admin/posts/drawn/publish', {})).status, 409); assert.equal(sql.prepare("SELECT status s FROM advisor_posts WHERE id='roundup'").get().s, 'rejected');
  const served = async id => (await call(site.env, 'GET', `${page}${id}/daily.jpg`)).status; assert.deepEqual([await served('theirs'), await served('drawn'), await served('calm')], [404, 404, 200]);
  // He has looked: the other boat has its posts again.
  await call(site.env, 'POST', `/api/admin/fleet/erasures/${out.value.id}/receipt`, {store: 'shared-posts', removed: 0}); assert.deepEqual([await served('theirs'), await line(db, 'shared-posts'), await barredPosts(db)], [200, null, []]);

  // After a restore without the boat's row a post in doubt waits as well, also when nothing else says the boat.
  const old = setup(); await erase(env(old.db, old.bucket)); old.sql.exec('DELETE FROM fleet_do_not_collect'); insert(old.sql, 'advisor_posts', {id: 'p-back', kind: 'daily', region: 'morro-bay', boat_id: null, media_json: '[]', caption: `The New ${A.name} did well`, targets_json: '[]', status: 'approved', created_by: 'x', created_at: T0, updated_at: T0});
  assert.equal(await restoredGuard(env(old.db, old.bucket), '/boats/x'), null); assert.deepEqual(await barredPosts(old.db), ['p-back']);
});

test('fifth review, sibling: a name that another boat has too proves nothing by itself', {skip}, async () => {
  const {sql, db, bucket} = setup(), get = (table, id, column, key = 'id') => sql.prepare(`SELECT ${column} AS v FROM ${table} WHERE ${key}=?`).get(id)?.v; boat(sql, id32('n'), A.name, {slug: 'sea-example-4', uscg_doc: '9900777', operator_id: OP});
  insert(sql, 'fleet_reviews', {id: 'r-its', region: 'CA', kind: 'merge', subject_id: null, candidate_json: JSON.stringify({name: A.name}), opened_at: T0});
  insert(sql, 'job_state', {key: 'advisor.flow.c1', value: JSON.stringify({boat: A.name, step: 2}), updated_at: T0}); insert(sql, 'job_state', {key: 'advisor.flow.c2', value: JSON.stringify({boat: A.boat, step: 2}), updated_at: T0});
  const [open] = (await erase(env(db, bucket))).value.stores.find(s => s.store === 'open-numbers').numbers; assert.deepEqual([open.key, open.other_boat], [`name ${A.norm}`, true], 'nobody can confirm it');
  assert.deepEqual([get('fleet_reviews', 'r-its', 'candidate_json'), get('job_state', 'advisor.flow.c1', 'value', 'key'), get('job_state', 'advisor.flow.c2', 'value', 'key'), get('fleet_outreach', 'out-1', 'body')], [JSON.stringify({name: A.name}), JSON.stringify({boat: A.name, step: 2}), undefined, `Spoke about ${A.name}`], 'its own id proves one of them');
});

// ---- the sixth independent review (AGE-7726): the one place is asked with everything that is known -------------------------------------
test('sixth review, 1: a post whose graphic was drawn with a photo of the boat is a shared post', {skip}, async t => {
  const {sql, db, bucket} = setup(), site = social(env(db, bucket), t), graphic = (id, media_ids) => { insert(sql, 'job_state', {key: 'advisor.graphic.' + id, value: JSON.stringify({kind: 'daily', media_ids, data: {lines: ['12 lingcod']}, status: 'done', keys: {public: `advisor/posts/${id}/daily.jpg`}}), updated_at: T0}); bucket.store.set(`advisor/posts/${id}/daily.jpg`, 'x'); };
  const post = (id, more = {}) => insert(sql, 'advisor_posts', {id, kind: 'daily', region: 'morro-bay', boat_id: B.boat, media_json: '[]', caption: 'A calm day', targets_json: '["facebook"]', status: 'approved', created_by: 'x', created_at: T0, updated_at: T0, ...more});
  // Neither the words of the post nor its own photos say the boat. A picture can be there before its post is.
  post('drawn'); graphic('drawn', ['media-b', 'media-a']); post('of-nobody', {boat_id: null}); graphic('of-nobody', ['media-a']); graphic('no-post-yet', ['media-a']); post('calm', {status: 'posted'}); graphic('calm', ['media-b']);
  sql.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?)').run('advisor.graphic.damaged', '{"media_ids', T0);
  const SHARED = ['drawn', 'no-post-yet', 'of-nobody'], out = await erase(site.env); assert.equal(out.status, 'ok');
  assert.deepEqual(await line(db, 'shared-posts'), SHARED); assert.deepEqual((await barredPosts(db)).sort(), SHARED);
  for (const id of [...SHARED, 'calm']) assert.ok(bucket.store.has(`advisor/posts/${id}/daily.jpg`) && sql.prepare('SELECT 1 FROM job_state WHERE key=?').get('advisor.graphic.' + id), id);
  const served = async id => (await call(site.env, 'GET', `/media/post/${id}/daily.jpg`)).status; assert.deepEqual([await served('drawn'), await served('calm')], [404, 200]);
  assert.equal((await call(site.env, 'POST', '/api/admin/posts/drawn/publish', {})).status, 409); assert.deepEqual(site.out, []);
});

test('sixth review, 2: a review candidate is judged with everything it holds, its keys and its facts', {skip}, async () => {
  const {sql, db, bucket} = setup(), keys = {state_reg: A.reg}, other = '9900555', review = (id, candidate, more = {}) => insert(sql, 'fleet_reviews', {id, region: 'CA', kind: 'merge', subject_id: null, candidate_json: JSON.stringify(candidate), opened_at: T0, ...more});
  const fact = (field, value) => ({field, value, source_id: 's'}), STAY = {
    'r-doc': [{name: A.name, keys, facts: [fact('length_ft', 40), fact('uscg_doc', other)]}], 'r-hin': [{name: A.name, keys, facts: [fact('hull_id', 'ZZZ00555C123')]}], 'r-reg': [{name: A.name, keys, facts: [fact('state_reg', 'CF0555ZZ')]}],
    'r-name': [{name: A.name, keys, facts: [fact('name', 'Quiet Harbor')]}], 'r-two': [{name: A.name, keys: {uscg_doc: A.doc}, facts: [fact('uscg_doc', other)]}], 'r-radio': [{name: A.name, mmsi: '366999777', ais_name: A.name}],
    'r-number': [{name: A.name, keys, note: 'heard on 366999777'}], 'r-gone': [{name: A.name, keys}, {proposal_json: JSON.stringify({vessels: [{vessel_id: id32('a boat of another region'), score: 0.9}]})}],
  };
  for (const [id, [candidate, more]] of Object.entries(STAY)) review(id, candidate, more);
  review('r-its', {name: A.name, name_norm: A.norm, keys, facts: [fact('uscg_doc', A.doc), fact('mmsi', A.mmsi)]}, {proposal_json: JSON.stringify({vessel_id: A.id})});
  await erase(env(db, bucket));
  assert.deepEqual(sql.prepare("SELECT id FROM fleet_reviews WHERE id LIKE 'r-%' ORDER BY id").all().map(r => r.id), Object.keys(STAY).sort());
  assert.deepEqual(await line(db, 'unsure-texts'), Object.keys(STAY).sort().map(id => `fleet_reviews ${id}`));
});

test('sixth review, siblings: a row of the registry is judged with its facts, and a number that only a fact gives to another boat is that boat\'s', {skip}, async () => {
  const C = id32('c'), fact = (sql, v, field, value) => insert(sql, 'fleet_vessel_facts', {id: id32(v + field + JSON.stringify(value)), vessel_id: v, field, value_json: JSON.stringify(value), value_key: field, source_id: 's', source_url: 'https://example.com/u', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seenAt});
  const twin = {slug: 'sea-example-3', state_reg: A.reg}, left = async rows => { const {sql, db, bucket} = setup(); rows(sql); await erase(env(db, bucket)); return !!sql.prepare('SELECT 1 FROM fleet_vessels WHERE id=?').get(C) && (await line(db, 'unsure-rows')).includes(`fleet_vessels ${C}`); };
  for (const [field, value] of [['state_reg', 'CF0555ZZ'], ['hull_id', 'ZZZ00555C123'], ['ais.name', {mmsi: '366999777', value: 'QUIET HARBOR'}]]) assert.ok(await left(sql => { boat(sql, C, A.name, twin); fact(sql, C, field, value); }), field);
  assert.ok(await left(sql => { boat(sql, C, A.name, twin); fact(sql, C, 'uscg_doc', '9900555'); fact(sql, C, 'uscg_doc', A.doc); }), 'two document numbers');
  assert.ok(await left(sql => { boat(sql, C, A.name, {slug: 'sea-example-3', uscg_doc: A.doc}); fact(sql, C, 'uscg_doc', '9900555'); }), 'the row has one, a fact the other');
  assert.equal(await left(sql => { boat(sql, C, A.name, twin); fact(sql, C, 'uscg_doc', A.doc); fact(sql, C, 'ais.name', {mmsi: A.mmsi, value: A.name.toUpperCase()}); }), false, 'nothing says another boat');
  // The call sign and the registration of the other boat stand in a fact alone.
  const {sql, db, bucket} = setup(); fact(sql, B.id, 'call_sign', A.cs); fact(sql, B.id, 'state_reg', A.reg); await erase(env(db, bucket));
  assert.deepEqual(sql.prepare("SELECT value_json v FROM fleet_vessel_facts WHERE vessel_id=? AND field IN ('call_sign','state_reg') ORDER BY field").all(B.id).map(r => r.v), [JSON.stringify(A.cs), JSON.stringify(A.reg)]);
  for (const [kind, value] of [['cs', A.cs], ['reg', A.reg]]) assert.equal(sql.prepare("SELECT COUNT(*) n FROM fleet_do_not_collect WHERE key=? AND kind<>'shared'").get(await listKey(kind, value)).n, 0, kind);
  assert.deepEqual(await line(db, 'unsure-rows'), [A.cs, A.reg].sort().map(n => `fleet_vessel_facts: ${n} of boat ${B.id}`).sort());
});

test('sixth review, sibling: a radio that was only a guess, or a rejected one, loses the id and stays', {skip}, async () => {
  const rows = sql => { radio(sql, 'CA', '366999080', {vessel_id: A.id, status: 'rejected', ais_name: A.name.toUpperCase()}); radio(sql, 'CA', '366999081', {vessel_id: A.id, ais_name: 'QUIET HARBOR'}); radio(sql, 'CA', '366999082', {vessel_id: A.id, ais_name: A.name.toUpperCase()}); };
  const {sql, db, bucket} = setup(), e = env(db, bucket), LEFT = [`CA ${B.mmsi}`, 'CA 366999080', 'CA 366999081'], ids = o => o.prepare('SELECT vessel_id v FROM fleet_ais_watch WHERE mmsi LIKE ?').all('36699908%').map(r => r.v);
  rows(sql); await erase(e); assert.deepEqual([heard(sql), ids(sql)], [LEFT, [null, null]]); assert.deepEqual(await line(db, 'unsure-rows'), ['fleet_ais_watch CA 366999080', 'fleet_ais_watch CA 366999081']);
  await eraseCron(e, Date.parse(NOW)); assert.deepEqual(heard(sql), LEFT);
  // The same rows written by a request that was under way.
  sql.exec("DELETE FROM fleet_ais_watch WHERE mmsi LIKE '36699908%'"); rows(sql); await sweep(e, NOW); assert.deepEqual([heard(sql), ids(sql)], [LEFT, [null, null]]);
});

test('sixth review, siblings: a boat that only texts, a registration, a radio or an account say another boat too', {skip}, async () => {
  const {sql, db, bucket} = setup(), get = (table, id, column, key = 'id') => sql.prepare(`SELECT ${column} AS v FROM ${table} WHERE ${key}=?`).get(id)?.v, C = id32('c');
  insert(sql, 'advisor_boats', {id: 'advisor-unlinked', slug: 'quiet-harbor', name: 'Quiet Harbor', instagram: '@harbor_fish', port: 'avila', region: 'morro-bay', status: 'verified', created_at: T0, updated_at: T0}); boat(sql, C, 'Third Boat', {state_reg: 'CF0333ZZ'}); radio(sql, 'CA', '366999333', {vessel_id: C, status: 'watched'});
  const SAYS = {name: 'Quiet Harbor', account: 'harbor_fish', reg: 'CF0333ZZ', radio: '366999333', unknown: '366999777', doubt: `the New ${A.name}`};
  for (const [id, what] of [...Object.entries(SAYS), ['alone', 'a calm day']]) {
    const body = `${A.name} and ${what}`; insert(sql, 'fleet_outreach', {id: 'n-' + id, operator_id: OP, kind: 'note', body, created_by: ADMIN, created_at: T0}); insert(sql, 'job_state', {key: 'advisor.flow.' + id, value: JSON.stringify({boat: A.name, near: what}), updated_at: T0});
    insert(sql, 'fleet_reviews', {id: 'r-' + id, region: 'CA', kind: 'merge', subject_id: null, candidate_json: JSON.stringify({name: A.name, note: what}), opened_at: T0});
    insert(sql, 'advisor_posts', {id: 'p-' + id, kind: 'photo', region: 'morro-bay', boat_id: A.boat, media_json: '[]', caption: body, targets_json: '[]', created_by: 'x', created_at: T0, updated_at: T0}); bucket.store.set(`advisor/posts/p-${id}/a.jpg`, 'x');
  }
  // An account beside the post that nobody knows can be another boat's. Its own account is not.
  sql.prepare('UPDATE advisor_boats SET instagram=? WHERE id=?').run('@sea_example_fish', A.boat);
  for (const [id, who] of [['p-tagged', ['somebody_else']], ['p-own', ['sea_example_fish']]]) { insert(sql, 'advisor_posts', {id, kind: 'photo', region: 'morro-bay', boat_id: A.boat, media_json: '[]', caption: 'Calm', collaborators_json: JSON.stringify(who), targets_json: '[]', created_by: 'x', created_at: T0, updated_at: T0}); bucket.store.set(`advisor/posts/${id}/a.jpg`, 'x'); }
  await erase(env(db, bucket)); const has = id => [get('fleet_outreach', 'n-' + id, 'id'), get('job_state', 'advisor.flow.' + id, 'key', 'key'), get('fleet_reviews', 'r-' + id, 'id'), bucket.store.has(`advisor/posts/p-${id}/a.jpg`) || undefined].map(Boolean);
  for (const id of Object.keys(SAYS)) assert.deepEqual(has(id), [true, true, true, true], id);
  assert.deepEqual(has('alone'), [false, false, false, false]); assert.deepEqual([bucket.store.has('advisor/posts/p-tagged/a.jpg'), bucket.store.has('advisor/posts/p-own/a.jpg')], [true, false]);
  assert.deepEqual(await line(db, 'shared-posts'), [...Object.keys(SAYS).map(id => 'p-' + id), 'p-tagged'].sort());
});

// ---- the seventh independent review (AGE-7726): a person confirms the numbers and names that can be another boat's --------------------------
/** What proves the boat: its ids, document and hull number, and what hangs on them. Not its radio, call sign, registration or names. */
const PROVED = [A.id, A.doc, A.hin, A.boat, A.trip], OPEN = [`cs ${A.cs}`, `mmsi ${A.mmsi}`, 'name OLDLANTERN', `name ${A.norm}`, `reg ${A.reg}`];
const open = async db => (await listErasures(db, NOW)).erasures.flatMap(e => e.stores).find(s => s.store === 'open-numbers' && !s.done_at)?.numbers ?? [];
const weak = sql => { const get = (table, id, column) => sql.prepare(`SELECT ${column} AS v FROM ${table} WHERE id=?`).get(id)?.v; return {message: get('advisor_messages', 'message-1', 'body'), note: get('fleet_outreach', 'out-1', 'body'), run: get('fleet_runs', 'run-1:ingest', 'error'), score: get('fleet_operators', OP, 'lead_score_json')}; };

test('seventh review, 1: with nothing confirmed the boat loses only what its id, document or hull number proves, is shown nowhere, and each number is named until he confirms it', {skip}, async () => {
  const {sql, db, bucket} = setup(), e = env(db, bucket), C = id32('c'), before = weak(sql), shown = async slug => (await call(e, 'GET', `/boats/${slug}`)).status;
  boat(sql, C, A.name, {slug: 'sea-example-3', state_reg: A.reg, profile_status: 'listed', operator_id: OP, page_yes_operator_id: OP}); radio(sql, 'WA', A.mmsi); radio(sql, 'CA', '366999080', {ais_call_sign: A.cs});
  insert(sql, 'advisor_posts', {id: 'daily-1', kind: 'daily', region: 'morro-bay', boat_id: null, media_json: '[]', caption: `${A.name} did well`, targets_json: '[]', status: 'approved', created_by: 'x', created_at: T0, updated_at: T0});
  assert.equal(await shown('sea-example-3'), 200);
  const out = await erase(e, A, NOW, []), id = out.value.id; assert.equal(out.status, 'ok');
  for (const [table, rows] of Object.entries(dump(sql))) if (table !== 'fleet_erasure_jobs') assert.deepEqual(rows.filter(r => PROVED.some(w => r.includes(w))), [], table);
  assert.deepEqual(weak(sql), before, 'a name alone takes nothing out of a text'); assert.deepEqual(heard(sql), [`CA ${B.mmsi}`, 'CA 366999080', `WA ${A.mmsi}`].sort());
  assert.deepEqual([await shown(A.slug), await shown('sea-example-3')], [404, 404], 'nor is a second record with its registration shown'); assert.ok(sql.prepare('SELECT removal_requested_at AS at FROM fleet_vessels WHERE id=?').get(C).at, 'closed, not just unreviewed (K-26)'); assert.deepEqual(await barredPosts(db), ['daily-1']);
  assert.deepEqual((await open(db)).map(n => n.key).sort(), OPEN); assert.deepEqual(await line(db, 'unsure-rows'), null, 'nothing is in doubt but the numbers themselves');
  const job = (path, body) => call(e, 'POST', '/api/fleet/jobs/' + path, body), seen = {first_seen_at: NOW, last_seen_at: NOW};
  assert.equal((await job('watch', {region: 'CA', run_id: 'r', rows: [[A.mmsi, null, null], ['366999777', A.name, null], ['366999778', null, A.cs]].map(([mmsi, ais_name, ais_call_sign]) => ({mmsi, vessel_id: null, match_method: 'ais-static-name', confidence: 0.5, status: 'candidate', ais_name, ais_call_sign, ...seen}))})).body.refused, 3, 'nobody collects it again');
  // Everything else is signed for. The erase waits for the numbers, at every cron.
  const sign = async () => { await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(id)); await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(id, {region: 'OR'})); for (const s of ['box-papers', 'feed-history', 'social-posts', 'shared-posts', 'unmatched-radios']) await call(e, 'POST', `/api/admin/fleet/erasures/${id}/receipt`, {store: s, removed: 0}); await eraseCron(e, Date.parse(LATER)); };
  const state = async () => (await listErasures(db, LATER)).erasures.find(x => x.id === id), left = async () => (await state()).stores.filter(s => !s.done_at).map(s => s.store);
  await sign(); assert.deepEqual([await left(), (await state()).finished_at], [['open-numbers'], null]); assert.deepEqual(weak(sql), before);

  // He confirms them one by one on the erase's own page. Each time the deletion starts for that one, here and on our computer.
  const confirm = key => call(e, 'POST', `/api/admin/fleet/erasures/${id}/confirm`, {only_this_boats: key});
  for (const bad of [{}, {only_this_boats: 5}, {only_this_boats: OPEN[1], store: 'x'}]) assert.equal((await call(e, 'POST', `/api/admin/fleet/erasures/${id}/confirm`, bad)).status, 400); assert.equal((await confirm(`mmsi ${B.mmsi}`)).status, 409);
  assert.equal((await confirm(`mmsi ${A.mmsi}`)).status, 200); assert.deepEqual(heard(sql), [`CA ${B.mmsi}`, 'CA 366999080']); assert.deepEqual(await left(), ['box-ais', 'box-archive', 'box-private-map', 'box-registry', 'box-schedules', 'feed-history', 'open-numbers'], 'all of our computer is looked through again');
  assert.equal((await confirm(`mmsi ${A.mmsi}`)).status, 409, 'said once'); assert.deepEqual(weak(sql), before);
  await confirm(`cs ${A.cs}`); assert.deepEqual(heard(sql), [`CA ${B.mmsi}`]);
  await confirm(`name ${A.norm}`); assert.deepEqual(weak(sql), {message: 'Is [erased boat] going out?', note: undefined, run: 'slug: [erased boat] already taken', score: '{"why":[{"boat":"[erased boat]"}]}'}); assert.ok(sql.prepare('SELECT 1 FROM fleet_vessels WHERE id=?').get(C));
  await confirm(`reg ${A.reg}`); assert.ok(!sql.prepare('SELECT 1 FROM fleet_vessels WHERE id=?').get(C), 'the second record goes with the registration'); await confirm('name OLDLANTERN');
  assert.deepEqual(traces(sql), []); await sign(); assert.ok((await state()).finished_at); assert.equal((await state()).owner_text, OWNER_TEXT.erased);
  // Or he signs that what is stored under them may stay. Then the text for the owner says that something is kept.
  const other = setup(), o = env(other.db, other.bucket), its = (await erase(o, A, NOW, [])).value.id; await call(o, 'POST', '/api/fleet/jobs/erasures', receipts(its));
  for (const s of ['box-papers', 'feed-history', 'social-posts', 'open-numbers']) assert.equal((await call(o, 'POST', `/api/admin/fleet/erasures/${its}/receipt`, {store: s, removed: 0})).status, 200); await eraseCron(o, Date.parse(LATER));
  const [signed] = (await listErasures(other.db, LATER)).erasures; assert.ok(signed.finished_at); assert.equal(signed.owner_text, OWNER_TEXT.erased + OWNER_TEXT.left); assert.equal((await call(o, 'POST', `/api/admin/fleet/erasures/${its}/confirm`, {only_this_boats: OPEN[0]})).status, 409);
  assert.ok(!JSON.stringify(dump(other.sql).fleet_erasure_jobs).includes(A.name), 'with his signature the line forgets the boat');
});

test('seventh review, 2: the preview says what the database knows of each number; nothing is confirmed by itself, and one that another boat has cannot be', {skip}, async () => {
  const {sql, db, bucket} = setup(), e = env(db, bucket), path = `/api/admin/fleet/vessels/${A.id}/erase`, base = {confirm_name: A.name, cannot_be_undone: true};
  radio(sql, 'WA', A.mmsi, {ais_name: 'QUIET HARBOR', first_seen_at: '2025-03-01T00:00:00.000Z'}); sql.prepare('UPDATE fleet_vessels SET call_sign=? WHERE id=?').run(A.cs, B.id);
  const {numbers} = (await call(e, 'GET', path)).body, of = key => numbers.find(n => n.key === key), untouched = dump(sql);
  assert.deepEqual(numbers.map(n => n.key).sort(), OPEN); assert.ok(numbers.every(n => !n.confirmed));
  // Its own row, a fact, two radios and a trip; the other name; the oldest day.
  assert.deepEqual(of(`mmsi ${A.mmsi}`), {key: `mmsi ${A.mmsi}`, kind: 'mmsi', value: A.mmsi, rows: 5, seen: ['QUIET HARBOR'], since: '2025-03-01T00:00:00.000Z', other_boat: false, confirmed: false});
  assert.deepEqual([of(`cs ${A.cs}`).other_boat, of(`cs ${A.cs}`).seen], [true, [B.name]]); assert.ok(of(`name ${A.norm}`).rows >= 6, 'the texts count too');
  assert.match(ERASE_COPY.number(of(`mmsi ${A.mmsi}`), 'March 1'), /^Radio number 366999001: 5 rows since March 1, also seen with QUIET HARBOR$/);
  for (const [only, status] of [[[`cs ${A.cs}`], 409], [[`mmsi ${B.mmsi}`], 400], ['all', 400]]) assert.equal((await call(e, 'POST', path, {...base, only_this_boats: only})).status, status);
  assert.deepEqual(dump(sql), untouched);
  assert.equal((await call(e, 'POST', path, base)).status, 200); assert.deepEqual((await open(db)).map(n => n.key).sort(), OPEN, 'a form without the answer confirms nothing');
  // It was free, and another boat has it by the time he confirms it.
  const id = (await listErasures(db, NOW)).erasures[0].id, late = key => call(e, 'POST', `/api/admin/fleet/erasures/${id}/confirm`, {only_this_boats: key});
  sql.prepare('UPDATE fleet_vessels SET state_reg=? WHERE id=?').run(A.reg, B.id); for (const key of [`reg ${A.reg}`, `cs ${A.cs}`]) assert.equal((await late(key)).status, 409, key);
});

test('seventh review, 3: his word travels with the list and its copy; an old copy has none, and no job can give it', {skip}, async () => {
  const {sql, db, bucket} = setup(), e = env(db, bucket), only = [`mmsi ${A.mmsi}`], K = await listKey('mmsi', A.mmsi), N = await listKey('name', A.name), page = '/boats/x';
  await erase(e, A, NOW, only); const {keys} = (await call(e, 'GET', '/api/fleet/jobs/do-not-collect')).body, copy = () => JSON.parse(bucket.store.get(LIST_COPY)).keys;
  assert.deepEqual([keys[K][2], keys[N][2], copy()[K][2], copy()[N][2]], [true, false, true, false]);
  assert.equal((await call(e, 'POST', '/api/fleet/jobs/do-not-collect', {keys: {[N]: ['name', keys[N][1], true]}})).status, 400); await call(e, 'POST', '/api/fleet/jobs/do-not-collect', {keys: {[N]: ['name', keys[N][1]]}});
  assert.equal(sql.prepare('SELECT confirmed c FROM fleet_do_not_collect WHERE key=?').get(N).c, 0);
  /** An old database without the list, and a copy of the list. */
  const restore = async store => { const old = setup(); radio(old.sql, 'WA', A.mmsi); assert.equal(await restoredGuard(env(old.db, store), page), null); return old; };
  const one = await restore(bucket); assert.deepEqual([heard(one.sql), weak(one.sql).message], [[`CA ${B.mmsi}`], `Is ${A.name} going out?`], 'what he had confirmed goes again, the rest waits'); assert.deepEqual((await open(one.db)).map(n => n.key).sort(), OPEN.filter(k => k !== only[0]));
  const plain = fakeBucket([]); plain.store.set(LIST_COPY, JSON.stringify({schema_version: 1, keys: Object.fromEntries(Object.entries(copy()).map(([k, v]) => [k, v.slice(0, 2)]))}));
  const two = await restore(plain); assert.deepEqual(heard(two.sql), [`CA ${B.mmsi}`, `WA ${A.mmsi}`]); assert.deepEqual((await open(two.db)).map(n => n.key).sort(), OPEN); assert.ok(!two.sql.prepare('SELECT 1 FROM fleet_vessels WHERE id=?').get(A.id));
  // The database goes back to just before he confirmed the name: the copy knows it.
  sql.prepare('UPDATE fleet_do_not_collect SET confirmed=0').run(); assert.equal(await restoredGuard(e, page), null); assert.equal(sql.prepare('SELECT confirmed c FROM fleet_do_not_collect WHERE key=?').get(K).c, 1);
});

test('seventh review, 4: a confirmed number leaves a row that says another boat; a text is not searched for one', {skip}, async () => {
  const {sql, db, bucket} = setup(); radio(sql, 'WA', '366999080', {ais_call_sign: A.cs, ais_name: 'QUIET HARBOR'});
  insert(sql, 'fleet_reviews', {id: 'r-other', region: 'CA', kind: 'merge', subject_id: null, candidate_json: JSON.stringify({name: 'Quiet Harbor', keys: {mmsi: A.mmsi, uscg_doc: '9900555'}}), opened_at: T0});
  insert(sql, 'advisor_messages', {id: 'm-says', contact_id: 'c', direction: 'in', channel: 'web', status: 'done', body: `Quiet Harbor, radio ${A.mmsi}`, created_at: T0});
  const candidate = () => sql.prepare("SELECT candidate_json c FROM fleet_reviews WHERE id='r-other'").get()?.c, was = candidate(); await erase(env(db, bucket));
  assert.ok(heard(sql).includes('WA 366999080')); assert.equal(candidate(), was); assert.deepEqual([await line(db, 'unsure-rows'), await line(db, 'unsure-texts')], [['fleet_ais_watch WA 366999080'], ['fleet_reviews r-other']]);
  assert.equal(sql.prepare("SELECT body b FROM advisor_messages WHERE id='m-says'").get().b, 'Quiet Harbor, radio [erased boat]', 'the text itself stays');
});

test('seventh review, 2: a name that he confirms later leaves the records of a boat under a legal demand, and waits for the lawyer', {skip}, async () => {
  const {sql, db, bucket} = setup({both: false}), e = env(db, bucket), note = () => sql.prepare("SELECT before_json b FROM fleet_changes WHERE id='c-held'").get().b; fill(sql, B); sql.prepare('UPDATE fleet_vessels SET operator_id=NULL WHERE id=?').run(B.id);
  insert(sql, 'fleet_changes', {id: 'c-held', vessel_id: B.id, kind: 'renamed', before_json: JSON.stringify(`Beside ${A.name}`), after_json: 'null', detected_at: T0}); await legalDemand(db, B.id, {reason: 'Letter'}, ADMIN, NOW);
  const id = (await erase(e, A, NOW, [])).value.id, stores = async () => (await listErasures(db, NOW)).erasures[0].stores.filter(s => !s.done_at).map(s => s.store); assert.ok(!(await stores()).includes('held-records'));
  assert.equal((await call(e, 'POST', `/api/admin/fleet/erasures/${id}/confirm`, {only_this_boats: `name ${A.norm}`})).status, 200); assert.ok((await stores()).includes('held-records')); assert.equal(note(), `"Beside ${A.name}"`);
  await legalDemand(db, B.id, {release: true}, ADMIN, NOW); await eraseCron(e, Date.parse(NOW)); assert.equal(note(), '"Beside [erased boat]"');
});

test('seventh review, 5: a photo that belongs to no boat, or that is not there, makes its post a shared one', {skip}, async () => {
  const {sql, db, bucket} = setup(); sql.exec("INSERT INTO advisor_media SELECT 'media-none',contact_id,NULL,kind,mime,bytes,'k',sha256,created_at FROM (SELECT * FROM advisor_media WHERE id='media-a')".replace('INSERT INTO advisor_media SELECT', 'INSERT INTO advisor_media(id,contact_id,boat_id,kind,mime,bytes,r2_key,sha256,created_at) SELECT'));
  const post = (id, photos, drawn) => { insert(sql, 'advisor_posts', {id, kind: 'photo', region: 'morro-bay', boat_id: A.boat, media_json: JSON.stringify(photos), caption: 'Calm', targets_json: '[]', created_by: 'x', created_at: T0, updated_at: T0}); if (drawn) insert(sql, 'job_state', {key: 'advisor.graphic.' + id, value: JSON.stringify({media_ids: drawn}), updated_at: T0}); bucket.store.set(`advisor/posts/${id}/a.jpg`, 'x'); };
  post('p-own', ['media-a'], ['media-a']); post('p-none', ['media-a', 'media-none']); post('p-drawn', ['media-a'], ['media-none']); post('p-lost', ['media-gone']);
  await erase(env(db, bucket)); assert.deepEqual(await line(db, 'shared-posts'), ['p-drawn', 'p-lost', 'p-none']);
  assert.deepEqual([...bucket.store.keys()].filter(k => k.startsWith('advisor/posts/')).sort(), ['p-drawn', 'p-lost', 'p-none'].map(id => `advisor/posts/${id}/a.jpg`));
});

// ---- the eighth independent review (AGE-7726) ---------------------------------------------------------------------------------------------------
/** A namesake with a document number of its own, stored after boat A was erased, and what says only the name. */
const TWIN = {id: id32('twin'), name: A.name, slug: 'sea-example-9', doc: '9900777'}, NAME = `name ${A.norm}`;
const twin = sql => boat(sql, TWIN.id, TWIN.name, {slug: TWIN.slug, uscg_doc: TWIN.doc});
const bare = (sql, n) => { insert(sql, 'fleet_reviews', {id: 'bare-' + n, region: 'CA', kind: 'merge', subject_id: null, candidate_json: JSON.stringify({name: A.name}), opened_at: T0}); insert(sql, 'fleet_outreach', {id: 'bare-' + n, operator_id: 'nobody', kind: 'note', body: `They went aboard ${A.name}`, created_by: ADMIN, created_at: T0}); };
const left = (sql, n) => [!!sql.prepare('SELECT 1 FROM fleet_reviews WHERE id=?').get('bare-' + n), sql.prepare('SELECT body b FROM fleet_outreach WHERE id=?').get('bare-' + n).b === `They went aboard ${A.name}`];
const confirmLate = (e, id, key) => call(e, 'POST', `/api/admin/fleet/erasures/${id}/confirm`, {only_this_boats: key});

test('eighth review, 1: what he confirmed for one boat is no confirmation for another one with the same name, at the erase, at the cron, on the list and after a restore', {skip}, async () => {
  const {sql, db, bucket} = setup(), e = env(db, bucket), K = await listKey('name', A.name), wire = async () => (await call(e, 'GET', '/api/fleet/jobs/do-not-collect')).body;
  await erase(e); const [, one] = (await wire()).keys[K]; twin(sql); bare(sql, 1);
  assert.deepEqual((await previewErase(db, TWIN.id)).numbers.map(n => [n.key, n.confirmed, n.other_boat]), [[NAME, false, false]], 'nothing is confirmed for the second boat');
  const id = (await erase(e, TWIN, NOW, [])).value.id; await eraseCron(e, Date.parse(LATER));
  assert.ok(!sql.prepare('SELECT 1 FROM fleet_vessels WHERE id=?').get(TWIN.id)); assert.deepEqual(left(sql, 1), [true, true], 'nobody ticked its name'); assert.deepEqual((await open(db)).map(n => n.key), [NAME]);
  const {keys, open: jobs} = await wire(), [two] = Object.keys(keys[K][3]); assert.ok(jobs.length && jobs.every(j => !('subject' in j))); assert.notEqual(two, one); assert.deepEqual(keys[K], ['name', one, true, {[two]: 0}]); assert.deepEqual(JSON.parse(bucket.store.get(LIST_COPY)).keys[K], keys[K]);
  // The database goes back, with and without the list: the copy still knows that the second answer is missing.
  sql.prepare('UPDATE fleet_do_not_collect SET others=NULL').run(); assert.equal(await restoredGuard(e, '/boats/x'), null); assert.deepEqual([(await wire()).keys[K], left(sql, 1)], [keys[K], [true, true]]);
  const old = setup(), o = env(old.db, bucket); twin(old.sql); bare(old.sql, 1); assert.equal(await restoredGuard(o, '/boats/x'), null); await eraseCron(o, Date.parse(LATER));
  assert.deepEqual(old.sql.prepare('SELECT id FROM fleet_vessels').all().map(r => r.id), [B.id]); assert.deepEqual(left(old.sql, 1), [true, true]);
  // He confirms it for the second boat too: now nobody else is left who can have it. A radio number that our computer found for that boat still has no answer.
  await call(e, 'POST', '/api/fleet/jobs/do-not-collect', {keys: {[await listKey('mmsi', '366999444')]: ['mmsi', two]}}); radio(sql, 'WA', '366999444', {ais_name: A.name});
  assert.equal((await confirmLate(e, id, NAME)).status, 200); assert.ok(heard(sql).includes('WA 366999444')); assert.deepEqual(left(sql, 1), [false, false]); assert.deepEqual((await wire()).keys[K], ['name', one, true, {[two]: 1}]);
});

test('eighth and ninth review, 1: nor does the word for the second boat count for the first; a row with only the name goes when he has said so of both', {skip}, async () => {
  const {sql, db, bucket} = setup(), e = env(db, bucket), id = (await erase(e, A, NOW, [])).value.id; twin(sql); bare(sql, 1);
  await erase(e, TWIN); assert.deepEqual(left(sql, 1), [true, true], 'the first boat\'s name is open'); await eraseCron(e, Date.parse(LATER)); assert.deepEqual(left(sql, 1), [true, true]);
  assert.ok((await open(db)).some(n => n.key === NAME)); assert.equal((await confirmLate(e, id, `mmsi ${A.mmsi}`)).status, 200); assert.deepEqual(left(sql, 1), [true, true]); assert.equal((await confirmLate(e, id, NAME)).status, 200); assert.deepEqual(left(sql, 1), [false, false]);
  // The other way round.
  const all = setup(), o = env(all.db, all.bucket), one = (await erase(o, A, NOW, [NAME])).value.id; twin(all.sql); bare(all.sql, 1); const two = (await erase(o, TWIN, NOW, [])).value.id; assert.deepEqual(left(all.sql, 1), [true, true]);
  assert.equal((await confirmLate(o, one, `mmsi ${A.mmsi}`)).status, 200); assert.deepEqual(left(all.sql, 1), [true, true]); assert.equal((await confirmLate(o, two, NAME)).status, 200); assert.deepEqual(left(all.sql, 1), [false, false]);
});

test('point 2 of the eighth review, turned down: a number that another boat has too stays off the list, so that boat is still collected, and the erased one is not shown', {skip}, async () => {
  const {sql, db, bucket} = setup(), e = env(db, bucket), job = (path, body) => call(e, 'POST', '/api/fleet/jobs/' + path, {region: 'CA', run_id: 'r', ...body}), at = {first_seen_at: NOW, last_seen_at: NOW}; sql.prepare('DELETE FROM fleet_ais_watch').run(); sql.prepare('UPDATE fleet_vessels SET mmsi=? WHERE id=?').run(A.mmsi, B.id);
  assert.equal((await erase(e)).status, 'ok'); assert.equal(sql.prepare('SELECT kind k FROM fleet_do_not_collect WHERE key=?').get(await listKey('mmsi', A.mmsi)).k, 'shared'); assert.equal((await call(e, 'GET', `/boats/${A.slug}`)).status, 404); assert.equal((await call(e, 'GET', `/boats/${B.slug}`)).status, 200);
  const row = await job('watch', {rows: [{mmsi: A.mmsi, vessel_id: B.id, match_method: 'fcc-uls', confidence: 1, status: 'watched', ais_name: B.name, ais_call_sign: B.cs, ...at}]}); assert.deepEqual([row.status, row.body.refused ?? 0, heard(sql)], [200, 0, [`CA ${A.mmsi}`]]);
  const vessel = await job('registry', {ops: [{op: 'vessel.upsert', id: B.id, slug: B.slug, name: B.name, name_norm: B.norm, uscg_doc: B.doc, mmsi: A.mmsi, ...at}]}); assert.deepEqual([vessel.status, vessel.body.refused ?? 0], [200, 0]); assert.equal(sql.prepare('SELECT mmsi m FROM fleet_vessels WHERE id=?').get(B.id).m, A.mmsi);
});

test('eighth review, 3: a number that stands only in a fact, a change, a review or a radio of the boat is in the preview, on the list and in the plan', {skip}, async () => {
  const {sql, db, bucket} = setup(), e = env(db, bucket), OLD = {fact: '366999101', change: '366999102', review: '366999103', guess: '366999104', no: '366999105', heard: '366999106'};
  sql.prepare('UPDATE fleet_vessels SET mmsi=NULL,call_sign=NULL,state_reg=NULL WHERE id=?').run(A.id); for (const t of ['fleet_vessel_facts', 'fleet_ais_watch', 'fleet_trips']) sql.prepare(`DELETE FROM ${t} WHERE vessel_id=?`).run(A.id);
  const fact = (field, value) => insert(sql, 'fleet_vessel_facts', {id: id32('f-' + field), vessel_id: A.id, field, value_json: JSON.stringify(value), value_key: 'k', source_id: 's', source_url: 'https://example.com/x', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seenAt});
  fact('mmsi', OLD.fact); fact('state_reg', 'CF0101AA'); fact('call_sign', 'WAA0101'); fact('ais.call_sign', {mmsi: OLD.fact, value: 'WAA0102'}); fact('fcc_licence', {call_sign: 'WAA0103', status: 'expired'}); fact('length_ft', 366999199);
  insert(sql, 'fleet_changes', {id: 'c-radio', vessel_id: A.id, kind: 'mmsi', before_json: JSON.stringify({mmsi: OLD.change}), after_json: JSON.stringify({mmsi: null}), detected_at: T0});
  const review = (id, mmsi, more = {}) => insert(sql, 'fleet_reviews', {id, region: 'CA', kind: 'mmsi', subject_id: A.id, candidate_json: JSON.stringify({mmsi, ais_name: null, ais_call_sign: id === 'r-yes' ? 'WAA0104' : null}), proposal_json: JSON.stringify({vessel_id: A.id, mmsi}), opened_at: T0, ...more});
  review('r-yes', OLD.review); review('r-no', OLD.no, {status: 'decided', decision_json: JSON.stringify({action: 'reject-mmsi', mmsi: OLD.no})});
  radio(sql, 'CA', OLD.guess, {vessel_id: A.id}); radio(sql, 'CA', OLD.heard, {vessel_id: A.id, status: 'watched', ais_call_sign: 'WAA0105'}); for (const m of Object.values(OLD)) radio(sql, 'WA', m); radio(sql, 'WA', '366999107', {ais_call_sign: 'WAA0101'});
  const WEAK = [...['WAA0101', 'WAA0102', 'WAA0103', 'WAA0104', 'WAA0105'].map(c => 'cs ' + c), ...['fact', 'change', 'review', 'guess', 'heard'].map(k => 'mmsi ' + OLD[k]).sort(), 'name OLDLANTERN', NAME, 'reg CF0101AA'];
  const {numbers} = await previewErase(db, A.id), of = key => numbers.find(n => n.key === key); assert.deepEqual(numbers.map(n => n.key).sort(), WEAK); assert.ok(numbers.every(n => !n.confirmed && !n.other_boat)); assert.deepEqual([of('mmsi ' + OLD.fact).rows, of('mmsi ' + OLD.fact).since], [3, T0], 'two facts and a bare row');
  const id = (await erase(e, A, NOW, [])).value.id, rows = [...Object.values(OLD).map(m => 'WA ' + m), 'WA 366999107']; assert.deepEqual((await open(db)).map(n => n.key).sort(), WEAK); assert.deepEqual(heard(sql).filter(r => r !== `CA ${B.mmsi}`), rows, 'nothing goes without his word');
  const job = await call(e, 'POST', '/api/fleet/jobs/watch', {region: 'OR', run_id: 'r', rows: [...Object.values(OLD).map(m => [m, null]), ['366999108', 'WAA0103']].map(([mmsi, ais_call_sign]) => ({mmsi, vessel_id: null, match_method: 'ais-static-name', confidence: 0.5, status: 'candidate', ais_name: null, ais_call_sign, first_seen_at: NOW, last_seen_at: NOW}))});
  assert.equal(job.body.refused, 6, 'nor is it collected again; only the radio that a person had rejected is'); sql.prepare("DELETE FROM fleet_ais_watch WHERE region='OR'").run();
  for (const key of WEAK) assert.equal((await confirmLate(e, id, key)).status, 200, key); assert.deepEqual(heard(sql), [`CA ${B.mmsi}`, 'WA ' + OLD.no]);
  // One that another boat has too cannot be confirmed, also when this boat has it only in a fact.
  const all = setup(); for (const [field, value] of [['state_reg', B.reg], ['call_sign', B.cs]]) insert(all.sql, 'fleet_vessel_facts', {id: id32('t-' + field), vessel_id: A.id, field, value_json: JSON.stringify(value), value_key: 'k', source_id: 's', source_url: 'https://example.com/x', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seenAt});
  assert.deepEqual((await previewErase(all.db, A.id)).numbers.filter(n => n.other_boat).map(n => n.key).sort(), [`cs ${B.cs}`, `reg ${B.reg}`]);
});

test('eighth review, 4: the names and boats in the fields of a record are shown with its number, before the erase and when he confirms later; a free text is not searched', {skip}, async () => {
  const {sql, db, bucket} = setup(), e = env(db, bucket), key = `mmsi ${A.mmsi}`, seen = async () => (await previewErase(db, A.id)).numbers.find(n => n.key === key).seen, GONE_ID = id32('nobody');
  const review = (id, candidate, proposal = null) => insert(sql, 'fleet_reviews', {id, region: 'CA', kind: 'merge', subject_id: null, candidate_json: JSON.stringify(candidate), proposal_json: JSON.stringify(proposal), opened_at: T0});
  assert.deepEqual(await seen(), []); insert(sql, 'advisor_messages', {id: 'm-free', contact_id: 'c', direction: 'in', channel: 'web', status: 'done', body: `Free Text Boat, radio ${A.mmsi}`, created_at: T0}); review('r-note', {keys: {mmsi: A.mmsi}, note: 'Free Text Boat'}); assert.deepEqual(await seen(), [], 'free text');
  review('r-one', {name: 'Quiet Harbor', keys: {mmsi: A.mmsi}}); assert.deepEqual(await seen(), ['Quiet Harbor']);
  review('r-two', {keys: {mmsi: A.mmsi, uscg_doc: '9900555'}, facts: [{field: 'name', value: 'Fact Boat'}]}, {vessel_id: B.id, vessels: [{vessel_id: B.id, name: B.name}, {vessel_id: GONE_ID, name: 'Third Boat'}]});
  insert(sql, 'fleet_changes', {id: 'c-b', vessel_id: B.id, kind: 'mmsi', before_json: JSON.stringify({mmsi: A.mmsi}), after_json: '{}', detected_at: T0});
  const SEEN = ['9900555', 'Fact Boat', 'Quiet Harbor', B.name, 'Third Boat', GONE_ID].sort(); assert.deepEqual(await seen(), SEEN); sql.prepare("DELETE FROM fleet_reviews WHERE id='r-two'").run(); assert.deepEqual(await seen(), ['Quiet Harbor', B.name], 'also the boat whose change it is');
  assert.equal((await previewErase(db, A.id)).numbers.find(n => n.key === key).other_boat, true); sql.prepare("DELETE FROM fleet_changes WHERE id='c-b'").run();
  const id = (await erase(e, A, NOW, [])).value.id, shown = async () => (await open(db)).find(n => n.key === key)?.seen; assert.deepEqual(await shown(), ['Quiet Harbor']);
  // A record that came since: he sees it before his word counts.
  review('r-late', {name: 'Late Boat', keys: {mmsi: A.mmsi}}); const before = heard(sql), said = await confirmLate(e, id, key); assert.equal(said.status, 409); assert.match(said.body.error, /Look at the line again/); assert.deepEqual([await shown(), heard(sql)], [['Late Boat', 'Quiet Harbor'], before]);
  assert.equal(sql.prepare('SELECT confirmed c FROM fleet_do_not_collect WHERE key=?').get(await listKey('mmsi', A.mmsi)).c, 0); assert.equal((await confirmLate(e, id, key)).status, 200); assert.equal(await shown(), undefined);
});

// ---- the tenth independent review (AGE-7726) ----------------------------------------------------------------------------------------------------
test('tenth review, 1: the open answer for a number that two boats had comes back with the list; an old copy without it, or without answers, says no yes', {skip}, async () => {
  const {sql, db, bucket} = setup(), K = await listKey('mmsi', B.mmsi), keys = store => JSON.parse(store.store.get(LIST_COPY)).keys;   // the backup is from now: boat A gets the number of B only after it
  insert(sql, 'fleet_vessel_facts', {id: id32('t-late'), vessel_id: A.id, field: 'mmsi', value_json: JSON.stringify(B.mmsi), value_key: 'k', source_id: 's', source_url: 'https://example.com/x', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seenAt});
  await erase(env(db, bucket)); const [kind, one, yes] = keys(bucket)[K]; assert.deepEqual([kind, yes], ['shared', false]); assert.ok(!JSON.stringify(keys(bucket)).includes(B.mmsi), 'hashes only');
  const go = async change => {
    const store = fakeBucket([]), old = setup(), e = env(old.db, store); store.store.set(LIST_COPY, JSON.stringify({schema_version: 1, keys: Object.fromEntries(Object.entries(keys(bucket)).flatMap(change))})); radio(old.sql, 'WA', B.mmsi);
    assert.equal(await restoredGuard(e, '/boats/x'), null); assert.equal((await call(e, 'GET', `/boats/${B.slug}`)).status, 200); assert.ok(heard(old.sql).includes('CA ' + B.mmsi), 'boat B keeps its radio');
    await erase(e, B); await eraseCron(e, Date.parse(NOW)); return [heard(old.sql).includes('WA ' + B.mmsi), old.sql.prepare('SELECT kind k,confirmed c,others o FROM fleet_do_not_collect WHERE key=?').get(K)];
  };
  const [stays, row] = await go(e => [e]), answers = [row.c, ...Object.values(JSON.parse(row.o))].sort(); assert.deepEqual([stays, row.k, answers], [true, 'mmsi', [0, 1]]);
  assert.equal((await go(([k, v]) => [[k, v.slice(0, 2)]]))[0], true, 'an entry without an answer is not confirmed');
  const [, none] = await go(([k, v]) => k === K ? [] : [[k, v]]); assert.ok(!JSON.stringify(none).includes(one), 'nothing is made up for boat A');
});

test('the Worker and the Python collectors decide alike', {skip}, async () => {
  const {keys, cases, mentions, hashes} = read('./fixtures/fleet/do-not-collect/cases.json');
  for (const [kind, value, key] of hashes) assert.equal(await listKey(kind, value), key, `${kind} ${value}`);
  const list = new DoNotCollect(Object.entries(keys));
  for (const c of cases) assert.equal(!!await list.refuses(c.who), c.refused, c.why);
  for (const c of mentions) assert.equal(await list.mentions(c.value), c.listed, c.why);
  assert.equal((await sweep({DB: setup().db}, NOW)).boats, 0, 'an empty list erases nothing'); void reviewId;
});
