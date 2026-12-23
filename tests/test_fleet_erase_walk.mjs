// Every combination of two boats and one number or name that both can have (server/fleet/erase.ts, do-not-collect.ts; the same space for our
// computer is in tests/unit/test_fleet_erase_walk.py). Nine reviews each found one more case in this space, so it is written down once here and
// walked whole. What must hold afterwards is said by `oracle`, in the words of the product rule and of nothing in the code.
// Made-up boats and an in-memory database with the real migrations only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html', '/admin.html': '/admin.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../server/index.ts');
const {confirmNumber, eraseCron, eraseVessel, listErasures, personReceipt, previewErase, restoredGuard} = await import('../server/fleet/erase.ts');
const {addForJobs, boatsOf, listKey, loadList, screenOps, sign} = await import('../server/fleet/do-not-collect.ts');

const skip = sqliteUnavailable ?? false, T0 = '2026-10-01T09:00:00.000Z', NOW = '2026-10-05T09:00:00.000Z', J = JSON.stringify;
const id32 = s => createHash('sha256').update(s).digest('hex').slice(0, 32), seen = {first_seen_at: T0, last_seen_at: T0}, times = {created_at: T0, updated_at: T0};
const insert = (sql, table, row) => sql.prepare(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
const norm = name => name.toUpperCase().replaceAll(' ', '');
/** The number or the name that the walk is about, and where a boat's rows can hold it. */
const KINDS = {
  mmsi: {value: '366999001', field: 'mmsi', places: ['vessel', 'fact', 'nested fact', 'change', 'review', 'watch', 'trip']},
  name: {value: 'Sea Example', field: 'name', places: ['vessel', 'fact', 'nested fact', 'change', 'review', 'watch', 'alias', 'texting boat', 'review of its texting boat']},
  cs: {value: 'WZZ9901', field: 'call_sign', places: ['vessel', 'nested fact', 'watch']},
  reg: {value: 'CF1234ZZ', field: 'state_reg', places: ['vessel', 'nested fact']},
};

// ---- the rule, PRODUCT 17.4 -----------------------------------------------------------------------------------------------------------------
/**
 * What must be true of two boats and one number or name, X. It knows of each boat only: is it `erased`; does it have X in our records, or did it
 * when it was erased (`has`); did the person who erased it say that X is only that boat's (`yes`). `refusing`: X has been this one erased boat's at
 * some time, with no other boat in our records that had it.
 */
function oracle(boats, refusing) {
  const having = boats.filter(b => b.has);
  return {
    ownRowsGo: boats.map(b => b.erased),                                                       // 1, 4: a boat's own rows go with its erase and only with it
    looseRowsGo: having.length > 0 && having.every(b => b.erased && b.yes),                    // 2
    shown: boats.map(b => !b.erased),                                                          // 3, 4
    refused: refusing,                                                                         // 3, 5
    answers: refusing ? having.filter(b => b.erased).map(b => b.yes).sort() : [],              // 6: one for each erased boat, none made up, none lost
    asked: boats.filter(b => b.erased && b.has && !b.yes && !b.signed).length,                 // 3: what is open is on his line until he signs it
  };
}
/** 5: he can say it of a boat when no other boat in our records has X. */
const mayConfirm = (boats, i) => !boats.some((b, n) => n !== i && b.has && !b.erased);

// ---- the records ----------------------------------------------------------------------------------------------------------------------------
const BOATS = [{id: id32('boat a'), name: 'Quiet Harbor', slug: 'quiet-harbor', doc: '9900001', radio: '366999011'}, {id: id32('boat b'), name: 'Blue Lantern', slug: 'blue-lantern', doc: '9900002', radio: '366999012'}];
function put(sql, boat, kind, place) {
  const {value, field} = KINDS[kind], id = id32(boat.slug + place), holds = {[field]: value};
  const fact = (name, v) => insert(sql, 'fleet_vessel_facts', {id, vessel_id: boat.id, field: name, value_json: J(v), value_key: 'k', source_id: 's', source_url: 'https://example.com/x', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seen});
  if (place === 'vessel') sql.prepare(`UPDATE fleet_vessels SET ${field}=?,name_norm=? WHERE id=?`).run(value, norm(kind === 'name' ? value : boat.name), boat.id);
  if (place === 'fact') fact(field, value);
  if (place === 'nested fact') kind === 'mmsi' ? fact('ais.mmsi', {mmsi: value}) : kind === 'reg' ? fact('boat.state_reg', value) : fact('ais.' + field, {mmsi: boat.radio, value});
  if (place === 'change') insert(sql, 'fleet_changes', {id, vessel_id: boat.id, kind: 'x', before_json: J(holds), after_json: J({[field]: null}), detected_at: T0});
  if (place === 'review') insert(sql, 'fleet_reviews', {id, region: 'CA', kind: 'x', subject_id: boat.id, candidate_json: J(holds), opened_at: T0});
  if (place === 'watch') insert(sql, 'fleet_ais_watch', {region: 'CA', mmsi: kind === 'mmsi' ? value : boat.radio, vessel_id: boat.id, match_method: 'fcc-uls', confidence: 1, status: 'watched', ais_name: kind === 'name' ? value : null, ais_call_sign: kind === 'cs' ? value : null, ...seen, updated_at: T0});
  if (place === 'trip') insert(sql, 'fleet_trips', {id, region: 'CA', vessel_id: boat.id, mmsi: value, departed_at: T0, local_date: '2026-10-01', season: '2026', source: 'aisstream', rights: 'internal-only', classifier_version: '1', computed_at: T0});
  if (place === 'alias') insert(sql, 'fleet_aliases', {vessel_id: boat.id, alias_norm: norm(value), alias: value, kind: 'former-name', ...seen});
  if (place === 'review of its texting boat') insert(sql, 'fleet_reviews', {id, region: 'CA', kind: 'x', subject_id: 'advisor-' + boat.slug, candidate_json: J(holds), opened_at: T0});
  if (place.endsWith('texting boat')) insert(sql, 'advisor_boats', {id: 'advisor-' + boat.slug, slug: 'text-' + boat.slug, name: place === 'texting boat' ? value : boat.name, port: 'avila', region: 'morro-bay', status: 'verified', fleet_vessel_id: boat.id, ...times});
}
/** A record of nobody with the document number of each boat that has one. */
const byDocument = (sql, i, n = '') => insert(sql, 'fleet_reviews', {id: `by-doc-${i}${n}`, region: 'CA', kind: 'merge', subject_id: null, candidate_json: J({keys: {uscg_doc: BOATS[i].doc}}), opened_at: T0});
/** Rows that say X and no boat. `late`: written after the erase, where every cron looks. */
function loose(sql, kind, n, late = false) {
  const {value, field} = KINDS[kind];
  insert(sql, 'fleet_reviews', {id: 'loose-' + n, region: 'CA', kind: 'merge', subject_id: null, candidate_json: J(kind === 'name' ? {name: value} : {keys: {[field]: value}}), opened_at: T0});
  if (kind === 'mmsi' || kind === 'cs') insert(sql, 'fleet_ais_watch', {region: 'W' + n, mmsi: kind === 'mmsi' ? value : '36699902' + n, vessel_id: null, match_method: 'ais-static-name', confidence: 0.5, status: 'candidate', ais_call_sign: kind === 'cs' ? value : null, ...seen, updated_at: T0});
  if (!late) insert(sql, 'fleet_outreach', {id: 'loose-' + n, operator_id: 'nobody', kind: 'note', body: `They went aboard ${value}`, created_by: 'x', created_at: T0});
}
const looseLeft = (sql, kind) => [sql.prepare("SELECT id FROM fleet_reviews WHERE id LIKE 'loose-%'").all().length, sql.prepare("SELECT mmsi FROM fleet_ais_watch WHERE region LIKE 'W%'").all().length, sql.prepare('SELECT id FROM fleet_outreach WHERE instr(body,?)>0').all(KINDS[kind].value).length];
/** Both boats, X at `place` in the rows of those in `having`, the loose rows, and for each boat a record of nobody with its document number. */
function records(kind, having, place, documented) {
  const {sql, db} = advisorDatabase(), known = new Map(), prepare = sql.prepare.bind(sql);
  sql.prepare = q => { if (!known.has(q)) known.set(q, prepare(q)); return known.get(q); };   // a quarter of the time went into preparing the same again
  for (const [i, b] of BOATS.entries()) {
    insert(sql, 'fleet_vessels', {id: b.id, region: 'CA', slug: b.slug, name: b.name, name_norm: norm(b.name), port_id: 'morro-bay', vessel_class: 'six-pack', uscg_doc: i && !documented ? null : b.doc, profile_status: 'listed', ...seen, ...times});
    insert(sql, 'fleet_vessel_facts', {id: id32('length' + i), vessel_id: b.id, field: 'length_ft', value_json: '40', value_key: 'k', source_id: 's', source_url: 'https://example.com/x', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seen});
    if (!i || documented) byDocument(sql, i);
  }
  for (const i of having) put(sql, BOATS[i], kind, i === having.at(-1) ? place : 'vessel');   // the first of two has it in its own row
  loose(sql, kind, 1);
  return {sql, db};
}
const OWNED = [['fleet_vessels', 'id'], ['fleet_vessel_facts', 'vessel_id'], ['fleet_aliases', 'vessel_id'], ['fleet_changes', 'vessel_id'], ['fleet_reviews', 'subject_id'], ['fleet_ais_watch', 'vessel_id'], ['fleet_trips', 'vessel_id'], ['advisor_boats', 'fleet_vessel_id']];
const ownRows = (sql, i) => J([...OWNED.flatMap(([t, c]) => sql.prepare(`SELECT * FROM ${t} WHERE ${c}=?`).all(BOATS[i].id)), ...sql.prepare('SELECT * FROM fleet_reviews WHERE id LIKE ?').all(`by-doc-${i}%`)]);
function bucket() {
  const store = new Map(), etag = k => store.has(k) ? `"${createHash('sha256').update(store.get(k)).digest('hex')}"` : null;
  return {store, async get(k) { const text = store.get(k); return store.has(k) ? {httpEtag: etag(k), json: async () => JSON.parse(text)} : null; }, async put(k, v) { store.set(k, v); return {key: k}; }, async list() { return {objects: [], truncated: false}; }, async delete() {}};
}
const envOf = (db, store) => ({ASSETS: {fetch: async () => new Response('asset', {status: 299})}, DB: db, FLEET_ENABLED: 'true', ADVISOR_MEDIA: store});

// ---- the walk -------------------------------------------------------------------------------------------------------------------------------
// A step is a boat and an answer: 'A yes' erases it and tries to confirm X, 'A no' leaves X open, 'A later' confirms it on the erase's own page, 'B gets it' gives X to boat B.
const PLANS = {
  // Only A has X, so boat B's erase asks nothing. Where X stood in A's rows matters until they are gone, so only two of these walk every place.
  'only A': [[], ['A yes'], ['A no'], ['A no', 'A later'], ['B no'], ['A yes', 'B no'], ['A no', 'B no'], ['B no', 'A yes'], ['B no', 'A no', 'A later']],
  // The first erase always tries a yes and is refused it (sentence 5), so a first 'yes' and a first 'no' are the same.
  both: [['A yes'], ['B yes'], ['A yes', 'B yes'], ['A yes', 'B no'], ['B yes', 'A yes'], ['B yes', 'A no'], ['A yes', 'B yes', 'A later'], ['A yes', 'B no', 'A later'], ['A yes', 'A signs', 'B yes']],
  'B after': [['A yes', 'B gets it'], ['A no', 'B gets it'], ['A no', 'B gets it', 'A later'], ['A yes', 'B gets it', 'B yes'], ['A yes', 'B gets it', 'B no'], ['A no', 'B gets it', 'B yes'], ['A no', 'B gets it', 'B no'], ['A no', 'B gets it', 'B yes', 'A later'], ['A yes', 'B gets it', 'B no', 'B later']],
};
async function walk(kind, whose, place, steps, wrong) {
  const label = `${kind} | ${whose} | ${place} | ${steps.join(', ') || 'nobody erased'}`, X = sign(kind, KINDS[kind].value), K = await listKey(kind, KINDS[kind].value), documented = whose === 'B after';
  const holders = whose === 'both' ? [0, 1] : [0], start = () => records(kind, holders, place, documented), {sql, db} = start(), store = bucket(), e = envOf(db, store);
  const boats = BOATS.map((_, i) => ({erased: false, has: holders.includes(i), yes: false})), erasures = [];
  let refusing = false, rows = looseLeft(sql, kind), own = BOATS.map((_, i) => ownRows(sql, i));
  const is = (sentence, when, got, want) => { if (J(got) !== J(want)) wrong.push(`${sentence} | ${label} | ${when}: ${J(got)}, not ${J(want)}`); };
  const check = async (when, sql, env, was) => {
    const want = oracle(boats, refusing), lines = (await listErasures(env.DB, NOW)).erasures.flatMap(x => x.stores).filter(s => s.store === 'open-numbers' && !s.done_at), entry = (await loadList(env.DB)).keys.get(K);
    is(1, when, BOATS.map((_, i) => ownRows(sql, i) === (want.ownRowsGo[i] ? '[]' : was[i])), [true, true]);
    if (want.looseRowsGo) rows = [0, 0, 0];   // and what is gone stays gone
    is(2, when, looseLeft(sql, kind), rows);
    if (/^(cron|restored)$/.test(when)) is(3, when, await Promise.all(BOATS.map(async b => (await worker.fetch(new Request(`https://skippercast.com/boats/${b.slug}`), env, {waitUntil() {}})).status === 200)), want.shown);
    is(5, when, !!entry, want.refused);
    is(6, when, entry ? Object.values(boatsOf(entry)).sort() : [], want.answers);
    is(3, when + ', asked', lines.filter(s => s.numbers.some(n => n.key === X)).length, want.asked);
  };
  for (const step of steps) {
    const i = +step.startsWith('B'), b = boats[i], may = mayConfirm(boats, i), base = {confirm_name: sql.prepare('SELECT name FROM fleet_vessels WHERE id=?').get(BOATS[i].id)?.name, cannot_be_undone: true};
    if (step === 'B gets it') { put(sql, BOATS[1], kind, place); b.has = true; own = BOATS.map((_, n) => ownRows(sql, n)); }
    else if (step.endsWith('signs')) { is(3, step, (await personReceipt(e, erasures[i], {store: 'open-numbers', removed: 0}, NOW)).status, 'ok'); b.signed = true; }
    else if (step.endsWith('later')) {
      let out = await confirmNumber(e, erasures[i], {only_this_boats: X}, NOW); if (/Look at the line again/.test(out.error)) out = await confirmNumber(e, erasures[i], {only_this_boats: X}, NOW);
      is(5, step, out.status, may ? 'ok' : 'conflict'); if (may) { b.yes = true; refusing = true; }
    } else {
      const line = (await previewErase(db, BOATS[i].id)).numbers.find(n => n.key === X), yes = step.endsWith('yes'); is(5, step + ', on the form', line && [line.other_boat, line.confirmed], b.has ? [!may, false] : undefined);
      let out = await eraseVessel(e, BOATS[i].id, {...base, only_this_boats: yes ? [X] : []}, 'x', NOW); if (yes) is(5, step, out.status, may ? 'ok' : 'conflict');
      if (out.status !== 'ok') out = await eraseVessel(e, BOATS[i].id, base, 'x', NOW);
      assert.equal(out.status, 'ok', label); erasures[i] = out.value.id; Object.assign(b, {erased: true, yes: b.has && yes && may}); refusing ||= b.has && may;
    }
    await check(step, sql, e, own);
  }
  // Rows that a run writes afterwards, and the cron.
  loose(sql, kind, 2, true); byDocument(sql, 0, ' again'); own = BOATS.map((_, n) => ownRows(sql, n)); rows = looseLeft(sql, kind); await eraseCron(e, Date.parse(NOW)); await check('cron', sql, e, own);
  await collect(e, kind, boats, refusing, documented, is);
  if (!steps.length) return;
  // A backup from before either erase comes back. The list has its copy outside the database.
  const old = start(), o = envOf(old.db, store), was = BOATS.map((_, i) => ownRows(old.sql, i)), asks = !documented; rows = looseLeft(old.sql, kind); if (!boats[1].erased && documented) boats[1].has = false;
  // The old rows of a boat that got X later do not say X. The list still knows its answer, but nobody can be asked about a hash (collision 2 in the description).
  boats[0].signed = false; boats[1].signed = !asks;
  assert.equal(await restoredGuard(o, '/boats/x', Date.parse(NOW)), null, label); await check('restored', old.sql, o, was);
  await eraseCron(o, Date.parse(NOW)); await check('restored, cron', old.sql, o, was);
}
/** Each boat offered again, by what it had. Sentences 3 and 4. */
async function collect(e, kind, boats, refusing, documented, is) {
  const X = KINDS[kind], op = (id, more) => ({op: 'vessel.upsert', id, slug: 's', name: 'Fresh Paint', name_norm: 'FRESHPAINT', first_seen_at: NOW, last_seen_at: NOW, ...more}), holds = kind === 'name' ? {name: X.value, name_norm: norm(X.value)} : {[X.field]: X.value};
  const refused = async o => (await screenOps(e.DB, [o])).refused === 1;
  is(3, 'collected again under X', await refused(op(id32('new'), holds)), refusing);
  for (const [i, b] of boats.entries()) {
    is(b.erased ? 3 : 4, `boat ${'AB'[i]} collected by its id`, await refused(op(BOATS[i].id, {})), b.erased);
    // A number that boat B got after A's erase stays refused (the first collision in the description); a name does not when both have a document number.
    if (!b.erased && b.has) is(4, `boat ${'AB'[i]} collected with X`, await refused(op(BOATS[i].id, {...holds, ...(!i || documented ? {uscg_doc: BOATS[i].doc} : {})})), refusing && kind !== 'name');
  }
  // Boat B had no document number when it was erased. One that was found since does not make it a namesake of A.
  if (kind === 'name' && boats[1].erased && boats[1].has && !documented) is(3, 'boat B collected with a new document number', await refused(op(id32('newer'), {...holds, uscg_doc: '9900444'})), refusing);
}

// A call sign and a registration are read like the radio number, but for the columns and fields walked here.
const quiet = async run => { const {error} = console; console.error = () => {}; try { return await run(); } finally { console.error = error; } };
test('the rule holds after every combination', {skip, concurrency: 4}, t => quiet(() => Promise.all(Object.keys(KINDS).map(kind => t.test(`two boats and one ${{mmsi: 'radio number', name: 'name', cs: 'call sign', reg: 'state registration'}[kind]}`, async () => {
  const wrong = []; let walked = 0;
  for (const [whose, plans] of Object.entries(PLANS)) for (const place of KINDS[kind].places) for (const steps of plans) {
    if (whose === 'only A' && place !== 'vessel' && !['A yes', 'A no,A later'].includes(String(steps))) continue;
    await walk(kind, whose, place, steps, wrong); walked += steps.length ? 2 : 1;   // now, and after a restore
  }
  assert.equal(wrong.length, 0, `${wrong.length} wrong in ${walked} combinations:\n${wrong.join('\n')}`);
  t.diagnostic(`${kind}: ${walked} combinations`);
})))));

test('what our computer sends back joins the answers of all boats, and is never a yes', {skip}, async () => {
  const K = await listKey('name', 'Sea Example'), S = ['subject-example-01', 'subject-example-02'], ANSWERS = [undefined, 0, 1], wrong = []; let walked = 0;
  for (const mine of ANSWERS.flatMap(a => ANSWERS.map(b => [a, b]))) for (const sent of [0, 1, 2, 3].map(n => [n & 1 ? 0 : undefined, n & 2 ? 0 : undefined])) {
    const {sql, db} = advisorDatabase(), has = a => S.map((s, i) => [s, a[i]]).filter(([, x]) => x !== undefined); walked++;
    const [first, ...rest] = has(mine); if (first) insert(sql, 'fleet_do_not_collect', {key: K, kind: 'name', subject: first[0], confirmed: first[1], others: rest.length ? J(Object.fromEntries(rest)) : null});
    const [head, ...more] = has(sent); if (head) assert.equal((await addForJobs({DB: db}, new Request('https://x', {method: 'POST', body: J({keys: {[K]: ['name', head[0], ...(more.length ? [false, Object.fromEntries(more)] : [])]}})}))).status, 200);
    const entry = (await loadList(db)).keys.get(K), got = entry ? S.map(s => boatsOf(entry)[s]) : [undefined, undefined], want = S.map((_, i) => mine[i] === undefined ? sent[i] === undefined ? undefined : false : mine[i] === 1);
    if (J(got) !== J(want)) wrong.push(`${J(mine)} and ${J(sent)}: ${J(got)}`);
  }
  assert.deepEqual(wrong, []); assert.equal(walked, 36);
  const {db} = advisorDatabase(); for (const bad of [['name', S[0], true], ['name', S[0], true, {[S[1]]: 0}], ['name', S[0], false, {[S[1]]: 1}], ['name', S[0], false, {x: 0}], ['name', S[0], false, [0]], ['name', S[0], false, null]]) assert.equal((await addForJobs({DB: db}, new Request('https://x', {method: 'POST', body: J({keys: {[K]: bad}})}))).status, 400, J(bad));
});
