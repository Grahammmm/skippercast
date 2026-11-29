// Agent-decided registry reviews (public #3879; G delegated these review kinds to agents 2026-11-28): only the
// review-decision job may call POST /api/fleet/jobs/reviews/decide; it decides through the admin decision path,
// tagged as an agent decision, never for advisor-link, never as its own proposer. Through the Worker against the
// real migrations, the job verifier stubbed (the signed-token check is in test_fleet_settings.mjs).
// Synthetic vessels and ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {withSessions} from './fixtures/test-sessions.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html', '/admin.html': '/admin.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: deployed} = await import('../server/index.ts');
const {fleetJobs, REVIEW_DECIDER_REF, LABEL_APPROVER_REF} = await import('../server/routes/fleet.ts');
const {AGENT_DECIDED_BY} = await import('../server/fleet/admin/reviews.ts');
const worker = withSessions(deployed);

const skip = sqliteUnavailable ?? false;
const ORIGIN = 'https://skippercast.com', REGION = 'CA', ADMIN = 'admin-fleet-1';
const ASSETS = {fetch: async () => new Response('asset', {status: 299})};
const ON = {FLEET_ENABLED: 'true'};
const T0 = '2026-10-01T09:00:00.000Z';
const OPS = 'Grahammmm/skippercast-ops';
const ref = workflow => `${OPS}/.github/workflows/${workflow}@refs/heads/main`;
const vid = n => createHash('sha256').update(`${REGION}:test-boat-${n}`).digest('hex').slice(0, 32);
const PROPOSER = 'agent:proposer-model', APPROVER = 'agent:reviewer-model';
const TAG = `${AGENT_DECIDED_BY}:${APPROVER}`;

function setup() {
  const {sql, db} = advisorDatabase();
  sql.prepare("INSERT INTO users(id,created_at,role) VALUES(?,?,'admin')").run(ADMIN, T0);
  const vessel = sql.prepare(`INSERT INTO fleet_vessels(id,region,slug,name,name_norm,port_id,status,profile_status,completeness,
    first_seen_at,last_seen_at,created_at,updated_at) VALUES(?,?,?,?,?,'morro-bay','active','hidden',0.2,?,?,?,?)`);
  vessel.run(vid(1), REGION, 'test-boat-1', 'Test Boat 1', 'TESTBOAT1', T0, T0, T0, T0);
  vessel.run(vid(2), REGION, 'test-boat-2', 'Test Boat 2', 'TESTBOAT2', T0, T0, T0, T0);
  sql.prepare(`INSERT INTO advisor_boats(id,slug,name,port,region,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`)
    .run('boat-a1', 'sea-example', 'Sea Example', 'morro-bay', 'morro-bay', 'verified', T0, T0);
  const review = sql.prepare(`INSERT INTO fleet_reviews(id,region,kind,subject_id,candidate_json,proposal_json,score,status,opened_at,run_id)
    VALUES(?,?,?,?,?,?,?,'open',?,?)`);
  const R = {merge: 'a'.repeat(32), mmsi: 'b'.repeat(32), link: 'd'.repeat(32), conflict: 'e'.repeat(32)};
  review.run(R.merge, REGION, 'merge', vid(1), JSON.stringify({name: 'TEST BOAT 1'}), JSON.stringify({vessel_id: vid(1)}), 0.7, T0, 'run-1');
  review.run(R.mmsi, REGION, 'mmsi', vid(2), JSON.stringify({mmsi: '366000002'}), null, 0.7, T0, 'run-1');
  review.run(R.link, REGION, 'advisor-link', 'boat-a1', null, JSON.stringify({vessel_id: vid(1)}), 0.95, T0, 'run-1');
  review.run(R.conflict, REGION, 'fact-conflict', vid(1), null, null, 0.5, T0, 'run-1');
  return {sql, db, R};
}

const claims = workflow => ({jti: `run-${workflow}`, repository: OPS, workflow_ref: ref(workflow)});
async function job(db, path, payload, workflow = 'fleet-review-decide.yml') {
  const saved = fleetJobs.verify;
  fleetJobs.verify = async token => token === 'good' ? claims(workflow) : false;
  try {
    const response = await worker.fetch(new Request(ORIGIN + path, {method: 'POST', headers: {Authorization: 'Bearer good',
      'Content-Type': 'application/json'}, body: JSON.stringify(payload)}), {ASSETS, DB: db, ...ON});
    return {status: response.status, body: await response.json().catch(() => null)};
  } finally { fleetJobs.verify = saved; }
}
const decide = (db, payload, workflow) => job(db, '/api/fleet/jobs/reviews/decide', payload, workflow);
const ask = (id, decision, extra = {}) => ({id, proposer: PROPOSER, approver: APPROVER, decision, ...extra});
const snapshot = sql => JSON.stringify(['fleet_reviews', 'fleet_vessels', 'fleet_vessel_facts', 'fleet_ais_watch', 'advisor_boats']
  .map(t => sql.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));
const row = (sql, q, ...a) => { const r = sql.prepare(q).get(...a); return r ? {...r} : r; };

test('the decision job decides a merge and an MMSI review as a tagged agent decision; the MMSI is not watched', {skip}, async () => {
  const {sql, db, R} = setup();
  try {
    assert.equal(REVIEW_DECIDER_REF, ref('fleet-review-decide.yml'));
    const merge = await decide(db, ask(R.merge, {action: 'same-vessel', note: 'name and port match the public listing'}));
    assert.equal(merge.status, 200, JSON.stringify(merge.body));
    assert.deepEqual(row(sql, 'SELECT status,decided_by FROM fleet_reviews WHERE id=?', R.merge), {status: 'decided', decided_by: TAG});
    const mmsi = await decide(db, ask(R.mmsi, {action: 'set-mmsi'}));
    assert.equal(mmsi.status, 200, JSON.stringify(mmsi.body));
    assert.equal(row(sql, 'SELECT mmsi FROM fleet_vessels WHERE id=?', vid(2)).mmsi, '366000002');
    assert.deepEqual(row(sql, "SELECT source_url,method FROM fleet_vessel_facts WHERE vessel_id=? AND field='mmsi'", vid(2)),
      {source_url: `admin:${TAG}`, method: 'admin'}, 'recorded through the admin decision path, tagged as the agent');
    assert.equal(row(sql, 'SELECT COUNT(*) AS n FROM fleet_ais_watch').n, 0, 'promotion to WATCHED keeps its own gate');
    // Repeating the stored decision is a repeat; a different one on the decided review is a conflict.
    assert.equal((await decide(db, ask(R.mmsi, {action: 'set-mmsi'}))).body.repeated, true);
    assert.equal((await decide(db, ask(R.mmsi, {action: 'reject-mmsi'}))).status, 409);
    // An admin still sees and can reverse-check it in the queue: the decided list carries the tag.
    const list = await worker.fetch(new Request(`${ORIGIN}/api/admin/fleet/reviews?status=decided`, {headers: {'x-test-owner': ADMIN}}),
      {ASSETS, DB: db, ...ON});
    assert.deepEqual((await list.json()).reviews.map(r => r.decided_by).sort(), [TAG, TAG]);
  } finally { sql.close(); }
});

test('refused before any write: advisor-link, own proposal, non-agent names, unknown fields, bad decisions', {skip}, async () => {
  const {sql, db, R} = setup();
  try {
    const before = snapshot(sql);
    const cases = [
      [ask(R.link, {action: 'same-vessel'}), 400, /advisor-link review is decided by an admin only/],
      [ask(R.merge, {action: 'same-vessel'}, {approver: PROPOSER}), 400, /different agent/],
      [ask(R.merge, {action: 'same-vessel'}, {approver: ADMIN}), 400, /agent:<name>/],
      [ask(R.merge, {action: 'same-vessel'}, {proposer: undefined}), 400, /agent:<name>/],
      [ask(R.merge, {action: 'same-vessel'}, {decided_by: ADMIN}), 400, /unknown field: decided_by/],
      [ask(R.merge, [{action: 'same-vessel'}]), 400, /decision must be an object/],
      [ask(R.merge, {action: 'set-mmsi'}), 400, /does not decide a merge review/],
      [ask(R.merge, {action: 'same-vessel', profile_status: 'listed'}), 400, /unknown field: profile_status/],
      [ask(R.conflict, {action: 'set-status', status: 'inactive'}), 400, /does not decide a fact-conflict review/],
      [ask('f'.repeat(32), {action: 'dismiss'}), 404, /review not found/],
      [ask('not-an-id', {action: 'dismiss'}), 404, /review not found/],
    ];
    for (const [payload, status, error] of cases) {
      const got = await decide(db, payload);
      assert.equal(got.status, status, JSON.stringify(payload));
      assert.match(got.body.error, error);
    }
    assert.equal(snapshot(sql), before, 'nothing changed');
  } finally { sql.close(); }
});

test('only the decision job decides, and it reaches nothing else', {skip}, async () => {
  const {sql, db, R} = setup();
  try {
    const before = snapshot(sql);
    for (const workflow of ['fleet-registry.yml', 'fleet-osint.yml', 'fleet-ais.yml', 'fleet-label-approve.yml', 'fleet-ping.yml'])
      assert.equal((await decide(db, ask(R.merge, {action: 'same-vessel'}), workflow)).status, 403, workflow);
    for (const path of ['/api/fleet/jobs/registry', '/api/fleet/jobs/labels', '/api/fleet/jobs/labels/approve', '/api/fleet/jobs/watch',
      '/api/fleet/jobs/activity'])
      assert.equal((await job(db, path, {})).status, 403, `decision job POST ${path}`);
    assert.equal(snapshot(sql), before);
    assert.notEqual(REVIEW_DECIDER_REF, LABEL_APPROVER_REF);
  } finally { sql.close(); }
});
