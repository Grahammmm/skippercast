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
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {withSessions} from './fixtures/test-sessions.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html', '/admin.html': '/admin.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: deployed} = await import('../server/index.ts');
const {fleetJobs} = await import('../server/routes/fleet.ts');
const {RULES, OUTSIDE, OWNER_TEXT, LIST_COPY, GUARD_MS, FLEET_REGIONS, listErasures, previewErase, settle, sweep, eraseVessel, legalDemand, restoredGuard, eraseCron} = await import('../server/fleet/erase.ts');
const {DoNotCollect, listKey} = await import('../server/fleet/do-not-collect.ts');
const {reviewId} = await import('../server/fleet/ids.ts');
const {storeState} = await import('../web/admin/fleet-copy.ts');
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
  insert(sql, 'fleet_vessels', {id: b.id, region: 'CA', slug: b.slug, name: b.name, name_norm: b.norm, operator_id: OP, port_id: 'morro-bay', vessel_class: 'six-pack', uscg_doc: b.doc, state_reg: b.reg, hull_id: b.hin,
    call_sign: b.cs, mmsi: b.mmsi, website: `https://${b.slug}.example.com/`, profile_status: 'listed', ...seen, ...times});
  insert(sql, 'fleet_vessel_facts', {id: id32('fact' + n), vessel_id: b.id, field: 'mmsi', value_json: JSON.stringify(b.mmsi), value_key: 'k', source_id: 'operator-site', source_url: `https://example.com/${b.slug}.html`, method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seen});
  insert(sql, 'fleet_aliases', {vessel_id: b.id, alias_norm: b.alias.replace(' ', '').toUpperCase(), alias: b.alias, kind: 'former-name', ...seen});
  insert(sql, 'fleet_offerings', {id: id32('offer' + n), vessel_id: b.id, name: 'Full day', trip_type: 'full-day', updated_at: T0});
  insert(sql, 'fleet_departures', {id: id32('dep' + n), offering_id: id32('offer' + n), vessel_id: b.id, date: '2026-10-09', source_url: 'https://example.com/s', retrieved_at: T0});
  insert(sql, 'fleet_reviews', {id: id32('review' + n), region: 'CA', kind: 'class', subject_id: b.id, candidate_json: JSON.stringify({name: b.name}), opened_at: T0});
  insert(sql, 'fleet_changes', {id: id32('change' + n), vessel_id: b.id, kind: 'renamed', before_json: JSON.stringify(b.alias), after_json: JSON.stringify(b.name), detected_at: T0});
  insert(sql, 'fleet_link_clicks', {vessel_id: b.id, target: 'website', placement: 'profile', day: '2026-10-01', count: 3});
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
  insert(sql, 'fleet_operators', {id: OP, region: 'CA', slug: 'sea-example-sportfishing', name: 'Sea Example Sportfishing', lead_score_json: JSON.stringify({why: [{boat: A.name}]}), created_at: T0, updated_at: T0});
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
const CONFIRM = {confirm_name: A.name, cannot_be_undone: true};
const erase = (e, b = A, at = NOW) => eraseVessel(e, b.id, {confirm_name: b.name, cannot_be_undone: true}, ADMIN, at);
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
  const {sql, db, bucket} = setup(), before = dump(sql);
  for (const [table, rule] of Object.entries(RULES)) if (!rule.startsWith('kept') && table !== 'fleet_legal_holds') assert.ok(before[table].length, `${table} has a row to erase`);
  assert.ok(traces(sql).length > 20);
  const preview = (await call(env(db, bucket), 'GET', `/api/admin/fleet/vessels/${A.id}/erase`)).body;
  assert.equal(preview.name, A.name); assert.equal(preview.rows.fleet_trips, 1); assert.deepEqual(preview.look_alikes, []); assert.equal(preview.operator_too, false);
  assert.deepEqual(dump(sql), before, 'the preview writes nothing');

  for (const bad of [{}, {confirm_name: A.name}, {confirm_name: 'sea example', cannot_be_undone: true}]) assert.equal((await call(env(db, bucket), 'POST', `/api/admin/fleet/vessels/${A.id}/erase`, bad)).status, 400);
  assert.deepEqual(dump(sql).fleet_vessels, before.fleet_vessels);
  const done = await call(env(db, bucket), 'POST', `/api/admin/fleet/vessels/${A.id}/erase`, CONFIRM);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(traces(sql), []);

  const after = dump(sql);
  for (const table of Object.keys(RULES)) if (!RULES[table].startsWith('kept')) {
    const mine = before[table].filter(r => [B.id, B.boat, B.trip, B.name, B.mmsi, '-b"', id32('cellb')].some(w => r.includes(w)));
    for (const r of mine) assert.ok(after[table].includes(r), `${table} lost a row of the other boat: ${r}`);
  }
  assert.equal(after.fleet_operators.length, 1); assert.equal(JSON.parse(after.fleet_operators[0]).lead_score_json, null);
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
  // Another boat's change log, facts and old names, and a radio nobody was matched to.
  insert(sql, 'fleet_changes', {id: 'change-names-it', vessel_id: B.id, kind: 'operator-changed', before_json: JSON.stringify({with: A.name}), after_json: JSON.stringify('no'), detected_at: T0});
  insert(sql, 'fleet_changes', {id: 'change-by-number', vessel_id: B.id, kind: 'mmsi-changed', before_json: JSON.stringify(A.mmsi), after_json: JSON.stringify(B.mmsi), detected_at: T0});
  insert(sql, 'fleet_aliases', {vessel_id: B.id, alias_norm: A.norm, alias: A.name, kind: 'former-name', ...seen});
  for (const [mmsi, ais_name, ais_call_sign] of [['366999070', A.name.toUpperCase(), null], ['366999071', null, A.cs], ['366999072', 'OTHER', null]])
    insert(sql, 'fleet_ais_watch', {region: 'CA', mmsi, vessel_id: null, match_method: 'ais-static-name', confidence: 0.5, status: 'candidate', ais_name, ais_call_sign, ...seen, updated_at: T0});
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
  insert(sql, 'job_state', {key: 'advisor.flow.contact-9', value: JSON.stringify({boat: A.name}), updated_at: T0}); insert(sql, 'job_state', {key: 'advisor.caption.media-a', value: '"A calm day"', updated_at: T0});
  insert(sql, 'job_state', {key: 'advisor.flow.contact-8', value: JSON.stringify({boat: B.name}), updated_at: T0});

  const out = await erase(env(db, bucket));
  assert.equal(out.status, 'ok'); assert.deepEqual(traces(sql), []); assert.ok(!JSON.stringify(dump(sql)).includes('sea_example_fish'));
  for (const [table, id, column] of TEXTS) assert.equal(get(table, id, column), left, `${table}.${column}`);
  assert.equal(get('advisor_messages', 'message-1', 'body'), 'Is [erased boat] going out?'); assert.equal(get('advisor_messages', 'message-3', 'body'), 'What is biting?');
  assert.deepEqual(sql.prepare('SELECT alias FROM fleet_aliases').all().map(r => r.alias), [B.alias]); assert.equal(sql.prepare('SELECT COUNT(*) n FROM fleet_changes WHERE vessel_id=?').get(B.id).n, 1);
  assert.deepEqual(sql.prepare('SELECT mmsi FROM fleet_ais_watch ORDER BY mmsi').all().map(r => r.mmsi), [B.mmsi, '366999072']);
  assert.deepEqual(['daily-1', 'daily-2'].map(id => [get('advisor_posts', id, 'status'), get('advisor_posts', id, 'caption'), get('advisor_posts', id, 'collaborators_json')]), [['rejected', left, null], ['posted', left, null]]);
  assert.deepEqual(out.value.stores.find(s => s.store === 'social-posts').posts.sort(), ['ig-a', 'ig-daily-2'], 'a person takes the live post down');
  assert.ok(![...bucket.store.keys()].some(k => k.startsWith('advisor/posts/'))); assert.deepEqual(sql.prepare("SELECT key FROM job_state WHERE key LIKE 'advisor.%' ORDER BY key").all().map(r => r.key), ['advisor.boat-note.' + B.boat, 'advisor.flow.contact-8', 'advisor.pages.version']);

  // Capitals with accents, which the database's own lower() leaves alone.
  const accents = setup(); accents.sql.prepare('UPDATE fleet_vessels SET name=? WHERE id=?').run('Ñandú Ejemplo', A.id);
  accents.sql.prepare('UPDATE advisor_messages SET body=? WHERE id=?').run('¿SALE LA ÑANDÚ EJEMPLO?', 'message-1');
  await erase(env(accents.db, accents.bucket), {...A, name: 'Ñandú Ejemplo'});
  assert.equal(accents.sql.prepare('SELECT body FROM advisor_messages').get().body, '¿SALE LA [erased boat]?');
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
  assert.deepEqual(sql.prepare('SELECT id FROM fleet_changes WHERE vessel_id=?').all(id32('namesake')).map(r => r.id), ['own-name']);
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

/** Runs the batches one at a time and lets `between` act after the plan was read and before the first batch. */
function gated(db, between) {
  let chain = Promise.resolve(), first = true;
  return {...db, batch: q => (chain = chain.catch(() => {}).then(async () => { if (first) { first = false; await between?.(); } return db.batch(q); }))};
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
  for (const [url, body] of [[path + '/erase', CONFIRM], [`/api/admin/fleet/vessels/${B.id}/erase`, {confirm_name: B.name, cannot_be_undone: true}], [path, {removal_requested: true}], [path, {fields: {profile_status: 'listed'}}]])
    { const no = await call(e, 'POST', url, body); assert.equal(no.status, 409, url); if (url.endsWith('/erase')) assert.match(no.body.error, /under a legal demand.*until the demand is released/, 'the admin is told why'); }
  assert.deepEqual(dump(sql), after); assert.equal(sql.prepare('SELECT COUNT(*) n FROM fleet_do_not_collect').get().n, 0, 'the box must not clear a held boat');
  assert.equal((await call(e, 'POST', path + '/legal-demand', {release: true})).status, 200);
  assert.equal((await call(e, 'POST', path + '/erase', CONFIRM)).status, 200); assert.deepEqual(traces(sql), []);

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
  assert.equal((await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(id, {remaining: 1}))).status, 400, 'a store that still holds the boat gives no receipt');
  assert.equal((await call(e, 'POST', '/api/fleet/jobs/erasures', {receipts: [{erasure_id: id, store: 'feed-history', removed: 0, remaining: 0}]})).status, 400, 'the box cannot sign for a person');
  assert.equal((await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(id))).body.done, 5); assert.deepEqual(traces(sql), []);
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
    assert.equal(await restoredGuard(env(restored.db, broken), '/boats/x', Date.now() + 1000), null, 'checked once a minute');
    assert.equal((await restoredGuard(env(restored.db, broken), '/boats/x', Date.now() + 2 * GUARD_MS)).status, 503);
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
    for (;; at++) {   // the Worker stops at each batch in turn
      const old = setup(); let n = 0, hit = false;   // the restored database: the boat is back, the list is not
      const stops = {...old.db, async batch(q) { if (n++ !== at) return old.db.batch(q); hit = true; if (when === 'after') await old.db.batch(q); throw Error('stopped'); }};
      const refused = await restoredGuard(env(stops, bucket), page);
      if (!hit) { assert.equal(refused, null); break; }
      assert.equal(refused?.status, 503, `${when} batch ${at}`);
      assert.ok(old.sql.prepare('SELECT COUNT(*) n FROM fleet_do_not_collect').get().n < first.sql.prepare('SELECT COUNT(*) n FROM fleet_do_not_collect').get().n || !traces(old.sql).length, 'the list is not whole while the boat is there');
      if (at % 2) await eraseCron(env(old.db, bucket), Date.parse(NOW));
      assert.equal((await call(env(old.db, bucket), 'GET', page)).status, 404); assert.deepEqual(traces(old.sql), [], `${when} batch ${at}`);
    }
    assert.ok(at >= 2, 'the sweep and the keys are steps of their own');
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
    insert(sql, 'fleet_reviews', {id: id32('held-review'), region: 'CA', kind: 'merge', subject_id: B.id, candidate_json: JSON.stringify({name: A.name}), opened_at: T0});
    insert(sql, 'fleet_aliases', {vessel_id: B.id, alias_norm: A.norm, alias: A.name, kind: 'former-name', first_seen_at: T0, last_seen_at: T0});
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
    const out = await erase(e), id = out.value.id;
    assert.equal(out.status, 'ok'); assert.deepEqual(its(sql), before, 'every row of the boat under the demand is as it was'); assert.ok(bucket.store.has('advisor/posts/post-b/x.jpg'));
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM fleet_vessels WHERE id=?').get(A.id).n, 0);
    await call(e, 'POST', '/api/fleet/jobs/erasures', receipts(id));
    for (const store of ['box-papers', 'feed-history', 'social-posts']) await call(e, 'POST', `/api/admin/fleet/erasures/${id}/receipt`, {store, removed: 0});
    const state = async at => (await listErasures(db, at)).erasures[0], MUCH_LATER = '2026-11-05T09:00:00.000Z';
    assert.equal((await settle(e, LATER)).overdue, 0); await eraseCron(e, Date.parse(LATER)); assert.deepEqual(its(sql), before, 'nor does the cron touch them');
    const open = (await state(MUCH_LATER)).stores.filter(s => !s.done_at); assert.deepEqual(open.map(s => [s.store, s.who, s.overdue]), [['held-records', 'lawyer', false]]); assert.equal((await state(LATER)).finished_at, null);
    assert.match(storeState(open[0], at => at), /^waits for the lawyer/, 'what the admin reads'); assert.ok(!JSON.stringify(await state(LATER)).includes(A.name), 'the screen names no boat');

    await hold(db, true); await settle(e, MUCH_LATER); await settle(e, MUCH_LATER);
    assert.deepEqual(traces(sql), []); assert.ok(!bucket.store.has('advisor/posts/post-b/x.jpg')); assert.ok(sql.prepare('SELECT 1 FROM fleet_vessels WHERE id=?').get(B.id));
    if ((await state(MUCH_LATER)).stores.some(s => s.store === 'social-posts' && !s.done_at)) await call(e, 'POST', `/api/admin/fleet/erasures/${id}/receipt`, {store: 'social-posts', removed: 1});
    assert.ok((await state(MUCH_LATER)).finished_at);
  }
});

test('the Worker and the Python collectors decide alike', {skip}, async () => {
  const {keys, cases, mentions, hashes} = read('./fixtures/fleet/do-not-collect/cases.json');
  for (const [kind, value, key] of hashes) assert.equal(await listKey(kind, value), key, `${kind} ${value}`);
  const list = new DoNotCollect(Object.entries(keys));
  for (const c of cases) assert.equal(!!await list.refuses(c.who), c.refused, c.why);
  for (const c of mentions) assert.equal(await list.mentions(c.value), c.listed, c.why);
  assert.equal((await sweep({DB: setup().db}, NOW)).boats, 0, 'an empty list erases nothing'); void reviewId;
});
