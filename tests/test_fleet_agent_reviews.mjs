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
const {AGENT_DECIDED_BY, decideAgentFleetReview} = await import('../server/fleet/admin/reviews.ts');
const {publicVesselSql} = await import('../server/fleet/display.ts');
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
    const merge = await decide(db, ask(R.merge, {action: 'same-vessel', vessel_id: vid(1), note: 'name and port match the public listing'}));
    assert.equal(merge.status, 200, JSON.stringify(merge.body));
    assert.deepEqual(row(sql, 'SELECT status,decided_by FROM fleet_reviews WHERE id=?', R.merge), {status: 'decided', decided_by: TAG});
    const mmsi = await decide(db, ask(R.mmsi, {action: 'set-mmsi', vessel_id: vid(2), mmsi: '366000002'}));
    assert.equal(mmsi.status, 200, JSON.stringify(mmsi.body));
    assert.equal(row(sql, 'SELECT mmsi FROM fleet_vessels WHERE id=?', vid(2)).mmsi, '366000002');
    assert.deepEqual(row(sql, "SELECT source_url,method FROM fleet_vessel_facts WHERE vessel_id=? AND field='mmsi'", vid(2)),
      {source_url: `admin:${TAG}`, method: 'admin'}, 'recorded through the admin decision path, tagged as the agent');
    assert.equal(row(sql, 'SELECT COUNT(*) AS n FROM fleet_ais_watch').n, 0, 'promotion to WATCHED keeps its own gate');
    // Repeating the stored decision is a repeat; a different one on the decided review is a conflict.
    assert.equal((await decide(db, ask(R.mmsi, {action: 'set-mmsi', vessel_id: vid(2), mmsi: '366000002'}))).body.repeated, true);
    assert.equal((await decide(db, ask(R.mmsi, {action: 'reject-mmsi', vessel_id: vid(2), mmsi: '366000002'}))).status, 409);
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

// Public visibility (display.ts publicVesselSql) is status='active' AND profile_status='listed': an agent decision must
// never move a listed vessel's status or class, nor merge a candidate into it. Hidden vessels stay decidable.
function listedSetup() {
  const base = setup();
  const {sql} = base;
  const vessel = sql.prepare(`INSERT INTO fleet_vessels(id,region,slug,name,name_norm,port_id,status,profile_status,completeness,
    first_seen_at,last_seen_at,created_at,updated_at) VALUES(?,?,?,?,?,'morro-bay',?,'listed',0.6,?,?,?,?)`);
  vessel.run(vid(3), REGION, 'test-boat-3', 'Test Boat 3', 'TESTBOAT3', 'active', T0, T0, T0, T0);
  vessel.run(vid(4), REGION, 'test-boat-4', 'Test Boat 4', 'TESTBOAT4', 'inactive', T0, T0, T0, T0);
  const review = sql.prepare(`INSERT INTO fleet_reviews(id,region,kind,subject_id,candidate_json,proposal_json,score,status,opened_at,run_id)
    VALUES(?,?,?,?,?,?,?,'open',?,?)`);
  const L = {vanished: '1'.repeat(32), scope: '2'.repeat(32), cls: '3'.repeat(32), merge: '4'.repeat(32), mmsi: '5'.repeat(32),
    change: '6'.repeat(32), hidden: '7'.repeat(32), hiddenMerge: '8'.repeat(32)};
  review.run(L.vanished, REGION, 'vanished', vid(3), null, null, 0.8, T0, 'run-1');
  review.run(L.scope, REGION, 'scope', vid(4), null, null, 0.8, T0, 'run-1');
  review.run(L.cls, REGION, 'class', vid(3), null, JSON.stringify({vessel_class: 'six-pack'}), 0.8, T0, 'run-1');
  review.run(L.merge, REGION, 'merge', null, JSON.stringify({name: 'TEST BOAT 3'}), JSON.stringify({vessel_id: vid(3)}), 0.8, T0, 'run-1');
  review.run(L.mmsi, REGION, 'mmsi', vid(3), JSON.stringify({mmsi: '366000003'}), null, 0.8, T0, 'run-1');
  review.run(L.change, REGION, 'change', vid(4), null, null, 0.8, T0, 'run-1');
  review.run(L.hidden, REGION, 'vanished', vid(1), null, null, 0.8, T0, 'run-1');
  review.run(L.hiddenMerge, REGION, 'merge', null, JSON.stringify({name: 'TEST BOAT 3'}), null, 0.8, T0, 'run-1');
  return {...base, L};
}
const publicIds = sql => sql.prepare(`SELECT id FROM fleet_vessels WHERE ${publicVesselSql()} ORDER BY id`).all().map(r => r.id);

test('an agent never changes a listed vessel: status, class, MMSI and merges into it stay the admin\'s', {skip}, async () => {
  const {sql, db, L} = listedSetup();
  try {
    const visible = publicIds(sql), before = snapshot(sql);
    assert.deepEqual(visible, [vid(3)], 'fixture: vessel 3 is public, listed vessel 4 is not (inactive)');
    const cases = [
      [ask(L.vanished, {action: 'set-status', vessel_id: vid(3), status: 'inactive'}), 'would hide a public profile'],
      [ask(L.scope, {action: 'set-status', vessel_id: vid(4), status: 'active'}), 'would make a listed profile public again'],
      [ask(L.change, {action: 'set-status', vessel_id: vid(4), status: 'active'}), 'change review reactivating a listed vessel'],
      [ask(L.cls, {action: 'set-class', vessel_id: vid(3), vessel_class: 'six-pack'}), 'class shown on the public profile'],
      [ask(L.cls, {action: 'set-class', vessel_id: vid(3), vessel_class: 'long-range'}), 'class given in the decision'],
      [ask(L.mmsi, {action: 'set-mmsi', vessel_id: vid(3), mmsi: '366000003'}), 'MMSI pinned on a listed vessel'],
      [ask(L.merge, {action: 'same-vessel', vessel_id: vid(3)}), 'merging a candidate into a public profile'],
      [ask(L.hiddenMerge, {action: 'same-vessel', vessel_id: vid(4)}), 'vessel named in the decision'],
    ];
    for (const [payload, why] of cases) {
      const got = await decide(db, payload);
      assert.equal(got.status, 400, why);
      assert.match(got.body.error, /listed vessel is decided by an admin only/, why);
    }
    assert.deepEqual(publicIds(sql), visible, 'the public profiles are exactly as before');
    assert.equal(snapshot(sql), before, 'nothing changed');
    // The admin still decides them through the unchanged admin path.
    const admin = await worker.fetch(new Request(`${ORIGIN}/api/admin/fleet/reviews/${L.scope}`, {method: 'POST',
      headers: {'x-test-owner': ADMIN, 'Content-Type': 'application/json', Origin: ORIGIN},
      body: JSON.stringify({action: 'set-status', status: 'active'})}), {ASSETS, DB: db, ...ON});
    assert.equal(admin.status, 200, await admin.text());
    assert.deepEqual(publicIds(sql), [vid(3), vid(4)].sort(), 'an admin decision may change what is public');
  } finally { sql.close(); }
});

test('a hidden vessel stays agent-decidable; decisions without a vessel write are allowed on a listed one', {skip}, async () => {
  const {sql, db, L} = listedSetup();
  try {
    const visible = publicIds(sql);
    const hidden = await decide(db, ask(L.hidden, {action: 'set-status', vessel_id: vid(1), status: 'inactive'}));
    assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
    assert.equal(row(sql, 'SELECT status FROM fleet_vessels WHERE id=?', vid(1)).status, 'inactive');
    for (const [id, decision] of [[L.mmsi, {action: 'reject-mmsi', vessel_id: vid(3), mmsi: '366000003'}], [L.change, {action: 'confirm'}], [L.vanished, {action: 'dismiss'}],
      [L.hiddenMerge, {action: 'new-vessel'}]]) {
      const got = await decide(db, ask(id, decision));
      assert.equal(got.status, 200, `${decision.action}: ${JSON.stringify(got.body)}`);
      assert.equal(row(sql, 'SELECT decided_by FROM fleet_reviews WHERE id=?', id).decided_by, TAG);
    }
    assert.deepEqual(publicIds(sql), visible, 'no public profile changed');
    assert.deepEqual(row(sql, 'SELECT status,vessel_class,mmsi FROM fleet_vessels WHERE id=?', vid(3)),
      {status: 'active', vessel_class: null, mmsi: null});
  } finally { sql.close(); }
});

test('a vessel listed after the check is not changed: the decision is refused when it is written', {skip}, async () => {
  const {sql, db, L} = listedSetup();
  try {
    // Lists vessel 1 right after the decision path has read it (an admin listing it meanwhile).
    let flipped = false;
    const racing = {...db, prepare: q => {
      const statement = db.prepare(q);
      if (flipped || !/^SELECT \* FROM fleet_vessels WHERE id=\?/.test(q)) return statement;
      return {...statement, bind: (...a) => { const bound = statement.bind(...a);
        return {...bound, first: async () => { const r = await bound.first(); flipped = true;
          sql.prepare("UPDATE fleet_vessels SET profile_status='listed' WHERE id=?").run(vid(1)); return r; }}; }};
    }, batch: s => db.batch(s)};
    const before = row(sql, 'SELECT status,pinned_json FROM fleet_vessels WHERE id=?', vid(1));
    const got = await decideAgentFleetReview(racing, ask(L.hidden, {action: 'set-status', vessel_id: vid(1), status: 'inactive'}), '2026-10-02T09:00:00.000Z');
    assert.equal(flipped, true, 'the listing happened between the check and the write');
    assert.equal(got.status, 'invalid');
    assert.match(got.error, /listed vessel is decided by an admin only/);
    assert.deepEqual(row(sql, 'SELECT status,pinned_json FROM fleet_vessels WHERE id=?', vid(1)), before, 'status and pins unchanged');
    assert.equal(row(sql, 'SELECT status FROM fleet_reviews WHERE id=?', L.hidden).status, 'open');
    assert.equal(row(sql, "SELECT COUNT(*) AS n FROM fleet_vessel_facts WHERE vessel_id=? AND method='admin'", vid(1)).n, 0);
  } finally { sql.close(); }
});

// The reviewer approves a decision bound to its exact content (review.py decision_commitment), so the agent path
// never completes it from the review's own proposal, candidate or subject: what is stored is what was approved.
test('an agent decision names what it writes: no review default fills it; a vessel-less rejection stays vessel-less', {skip}, async () => {
  const {sql, db, R} = setup();
  try {
    const review = sql.prepare(`INSERT INTO fleet_reviews(id,region,kind,subject_id,candidate_json,proposal_json,score,status,opened_at,run_id)
      VALUES(?,?,?,?,?,?,?,'open',?,?)`);
    const C = {cls: 'c'.repeat(32), free: '9'.repeat(32)};
    review.run(C.cls, REGION, 'class', vid(1), null, JSON.stringify({vessel_class: 'six-pack'}), 0.8, T0, 'run-1');
    review.run(C.free, REGION, 'mmsi', null, JSON.stringify({mmsi: '366000009'}), null, 0.8, T0, 'run-1');
    const before = snapshot(sql);
    const cases = [
      [ask(R.merge, {action: 'same-vessel'}), /vessel_id: an agent decision names it/, 'merge target from the proposal'],
      [ask(R.mmsi, {action: 'reject-mmsi', mmsi: '366000002'}), /vessel_id: an agent decision names it/, 'rejection vessel from the subject'],
      [ask(R.mmsi, {action: 'reject-mmsi', vessel_id: vid(2)}), /mmsi: an agent decision names it/, 'rejected MMSI from the candidate'],
      [ask(R.mmsi, {action: 'set-mmsi', mmsi: '366000002'}), /vessel_id: an agent decision names it/, 'MMSI vessel from the subject'],
      [ask(R.mmsi, {action: 'set-mmsi', vessel_id: vid(2)}), /mmsi: an agent decision names it/, 'MMSI from the candidate'],
      [ask(C.cls, {action: 'set-class', vessel_id: vid(1)}), /vessel_class: an agent decision names it/, 'class from the proposal'],
      [ask(C.cls, {action: 'set-class', vessel_class: 'six-pack'}), /vessel_id: an agent decision names it/, 'class vessel from the subject'],
      [ask(R.conflict, {action: 'set-class', vessel_id: vid(1), vessel_class: 'six-pack'}), /does not decide a fact-conflict/, 'kind still checked'],
      [ask(C.free, {action: 'reject-mmsi', vessel_id: vid(1), mmsi: '366000009'}), /vessel_id: not used by reject-mmsi/, 'no subject: no vessel'],
      // An explicit JSON null is not a name either: no fallback is evaluated for it.
      [ask(R.merge, {action: 'same-vessel', vessel_id: null}), /vessel_id: an agent decision names it/, 'null merge target'],
      [ask(R.mmsi, {action: 'reject-mmsi', vessel_id: null, mmsi: '366000002'}), /vessel_id: an agent decision names it/, 'null rejection vessel'],
      [ask(R.mmsi, {action: 'reject-mmsi', vessel_id: vid(2), mmsi: null}), /mmsi: an agent decision names it/, 'null rejected MMSI'],
      [ask(R.mmsi, {action: 'set-mmsi', vessel_id: null, mmsi: '366000002'}), /vessel_id: an agent decision names it/, 'null MMSI vessel'],
      [ask(R.mmsi, {action: 'set-mmsi', vessel_id: vid(2), mmsi: null}), /mmsi: an agent decision names it/, 'null MMSI'],
      [ask(C.cls, {action: 'set-class', vessel_id: vid(1), vessel_class: null}), /vessel_class: an agent decision names it/, 'null class'],
      [ask(C.cls, {action: 'set-class', vessel_id: null, vessel_class: 'six-pack'}), /vessel_id: an agent decision names it/, 'null class vessel'],
      [ask(C.free, {action: 'reject-mmsi', vessel_id: null, mmsi: '366000009'}), /vessel_id: not used by reject-mmsi/, 'no subject: null vessel refused too'],
      [ask(C.free, {action: 'reject-mmsi', mmsi: null}), /mmsi: an agent decision names it/, 'no subject: null MMSI'],
    ];
    for (const [payload, error, why] of cases) {
      const got = await decide(db, payload);
      assert.equal(got.status, 400, why);
      assert.match(got.body.error, error, why);
    }
    assert.equal(snapshot(sql), before, 'nothing changed');
    const stored = id => JSON.parse(row(sql, 'SELECT decision_json FROM fleet_reviews WHERE id=?', id).decision_json);
    // A rejection on a review with no subject vessel stays vessel-less.
    const free = await decide(db, ask(C.free, {action: 'reject-mmsi', mmsi: '366000009'}));
    assert.equal(free.status, 200, JSON.stringify(free.body));
    assert.deepEqual(stored(C.free), {action: 'reject-mmsi', mmsi: '366000009'});
    // Named in full, the stored decision is exactly the named one.
    const named = await decide(db, ask(R.mmsi, {action: 'reject-mmsi', vessel_id: vid(2), mmsi: '366000002'}));
    assert.equal(named.status, 200, JSON.stringify(named.body));
    assert.deepEqual(stored(R.mmsi), {action: 'reject-mmsi', vessel_id: vid(2), mmsi: '366000002'});
    const cls = await decide(db, ask(C.cls, {action: 'set-class', vessel_id: vid(1), vessel_class: 'long-range'}));
    assert.equal(cls.status, 200, JSON.stringify(cls.body));
    assert.equal(row(sql, 'SELECT vessel_class FROM fleet_vessels WHERE id=?', vid(1)).vessel_class, 'long-range');
    // The admin path keeps its defaults (unchanged): the merge target comes from the proposal.
    const admin = await worker.fetch(new Request(`${ORIGIN}/api/admin/fleet/reviews/${R.merge}`, {method: 'POST',
      headers: {'x-test-owner': ADMIN, 'Content-Type': 'application/json', Origin: ORIGIN},
      body: JSON.stringify({action: 'same-vessel'})}), {ASSETS, DB: db, ...ON});
    assert.equal(admin.status, 200, await admin.text());
    assert.equal(stored(R.merge).vessel_id, vid(1));
  } finally { sql.close(); }
});

// GET /api/fleet/jobs/reviews/open: the proposer's read of the queue (public #3879 slice 3a). The private registry
// data jobs list one region's OPEN reviews of the agent-decidable kinds; the decision and label-approval jobs never
// list it; nothing is written.
async function openList(db, query, workflow = 'fleet-registry.yml') {
  const saved = fleetJobs.verify;
  fleetJobs.verify = async token => token === 'good' ? claims(workflow) : false;
  try {
    const response = await worker.fetch(new Request(`${ORIGIN}/api/fleet/jobs/reviews/open${query}`,
      {headers: {Authorization: 'Bearer good'}}), {ASSETS, DB: db, ...ON});
    return {status: response.status, body: await response.json().catch(() => null)};
  } finally { fleetJobs.verify = saved; }
}

test('profile reviews bind the vessel and file digest and keep the file out of the queue', {skip}, async () => {
  const {sql, db} = advisorDatabase();
  const sha = value => createHash('sha256').update(value).digest('hex');
  const post = op => job(db, '/api/fleet/jobs/registry', {region: REGION, run_id: 'run-1', ops: [op]}, 'fleet-registry.yml');
  try {
    const subject = vid(1), sha256 = sha('synthetic profile'), fingerprint = `${subject}|${sha256}`;
    const op = {op: 'review.open', kind: 'profile-import', fingerprint, subject_id: subject, candidate_json: {sha256}, opened_at: T0};
    for (const change of [{subject_id: vid(2)}, {candidate_json: {sha256: sha('other')}}, {candidate_json: {sha256, name: 'Sample'}},
      {candidate_json: null}, {proposal_json: {name: 'Sample'}}, {fingerprint: subject + '|short'}]) {
      assert.equal((await post({...op, ...change})).status, 400);
    }
    assert.equal(row(sql, 'SELECT COUNT(*) AS n FROM fleet_reviews').n, 0);
    assert.equal((await post(op)).status, 200);
    const stored = sql.prepare('SELECT * FROM fleet_reviews').get();
    assert.equal(stored.id, sha('profile-import|' + fingerprint).slice(0, 32));
    assert.deepEqual(JSON.parse(stored.candidate_json), {sha256});
    assert.equal(stored.proposal_json, null);
  } finally { sql.close(); }
});

test('only fleet admins can confirm or dismiss a profile import', {skip}, async () => {
  const {sql, db} = setup();
  try {
    const id = '7'.repeat(32), sha256 = '1'.repeat(64);
    sql.prepare(`INSERT INTO fleet_reviews(id,region,kind,subject_id,candidate_json,status,opened_at,run_id)
      VALUES(?,?,'profile-import',?,?,'open',?,?)`).run(id, REGION, vid(1), JSON.stringify({sha256}), T0, 'run-1');
    const list = await openList(db, `?region=${REGION}`);
    assert.equal(list.status, 200);
    assert.ok(!list.body.reviews.some(r => r.id === id));
    const before = snapshot(sql);
    for (const action of ['confirm', 'dismiss']) assert.equal((await decide(db, ask(id, {action}))).status, 400);
    assert.equal(snapshot(sql), before);
    const env = {ASSETS, DB: db, ...ON};
    const headers = {'x-test-owner': ADMIN, 'Content-Type': 'application/json', Origin: ORIGIN};
    const path = ORIGIN + '/api/admin/fleet/reviews';
    const admin = await worker.fetch(new Request(path + '?kind=profile-import', {headers}), env);
    assert.equal(admin.status, 200);
    const {reviews} = await admin.json();
    assert.deepEqual(reviews.map(r => [r.id, r.actions, r.candidate]), [[id, ['confirm', 'dismiss'], {sha256}]]);
    const saved = await worker.fetch(new Request(path + '/' + id, {method: 'POST', headers,
      body: JSON.stringify({action: 'confirm'})}), env);
    assert.equal(saved.status, 200);
    assert.deepEqual(row(sql, 'SELECT status,decided_by FROM fleet_reviews WHERE id=?', id), {status: 'decided', decided_by: ADMIN});
  } finally { sql.close(); }
});

test('a registry data job lists the open agent-decidable reviews of one region, and nothing else', {skip}, async () => {
  const {sql, db, R} = setup();
  try {
    const review = sql.prepare(`INSERT INTO fleet_reviews(id,region,kind,subject_id,candidate_json,proposal_json,score,status,opened_at,run_id)
      VALUES(?,?,?,?,?,?,?,?,?,?)`);
    review.run('f'.repeat(32), REGION, 'class', vid(1), null, null, 0.6, 'decided', T0, 'run-1');                 // decided
    review.run('c'.repeat(32), 'OR', 'merge', null, JSON.stringify({name: 'TEST BOAT 9'}), null, 0.6, 'open', T0, 'run-1');   // other region
    const before = snapshot(sql);
    for (const workflow of ['fleet-registry.yml', 'fleet-osint.yml', 'fleet-ais.yml']) {
      const listed = await openList(db, `?region=${REGION}`, workflow);
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      assert.deepEqual(listed.body.reviews.map(r => r.id).sort(), [R.merge, R.mmsi, R.conflict].sort(), workflow);
      assert.equal(listed.body.next, null);
      const merge = listed.body.reviews.find(r => r.id === R.merge);
      assert.deepEqual([merge.kind, merge.status, merge.subject_id, merge.actions], ['merge', 'open', vid(1), ['same-vessel', 'new-vessel', 'dismiss']]);
      assert.deepEqual(merge.candidate, {name: 'TEST BOAT 1'});
    }
    assert.ok(!(await openList(db, `?region=${REGION}`)).body.reviews.some(r => r.kind === 'advisor-link'));
    const refused = async query => { const {status, body} = await openList(db, query); return {status, error: body?.error}; };
    assert.deepEqual(await refused(''), {status: 400, error: 'region is required'});
    assert.deepEqual(await refused('?region=..%2Fx'), {status: 400, error: 'invalid region'});
    assert.deepEqual(await refused(`?region=${REGION}&cursor=x`), {status: 400, error: 'invalid cursor'});
    for (const workflow of ['fleet-review-decide.yml', 'fleet-label-approve.yml', 'fleet-ping.yml'])
      assert.equal((await openList(db, `?region=${REGION}`, workflow)).status, 403, `${workflow} cannot list the queue`);
    assert.equal(snapshot(sql), before);
  } finally { sql.close(); }
});

test('the open list pages by its cursor without repeating or dropping a review', {skip}, async () => {
  const {sql, db, R} = setup();
  try {
    const review = sql.prepare(`INSERT INTO fleet_reviews(id,region,kind,subject_id,candidate_json,proposal_json,score,status,opened_at,run_id)
      VALUES(?,?,?,?,?,?,?,'open',?,?)`);
    const extra = Array.from({length: 60}, (_, n) => createHash('sha256').update(`review-${n}`).digest('hex').slice(0, 32));
    extra.forEach((id, n) => review.run(id, REGION, n % 2 ? 'class' : 'vanished', vid(1), null, null, 0.5,
      `2026-10-02T09:00:${String(n % 3).padStart(2, '0')}.000Z`, 'run-2'));
    const first = await openList(db, `?region=${REGION}`);
    assert.equal(first.status, 200);
    assert.equal(first.body.reviews.length, 50);
    assert.ok(first.body.next);
    const second = await openList(db, `?region=${REGION}&cursor=${encodeURIComponent(first.body.next)}`);
    assert.equal(second.status, 200);
    assert.equal(second.body.next, null);
    const ids = [...first.body.reviews, ...second.body.reviews].map(r => r.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(ids.sort(), [...extra, R.merge, R.mmsi, R.conflict].sort());
  } finally { sql.close(); }
});
