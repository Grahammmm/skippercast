// Every combination of two boats and one number or name that both can have (server/fleet/erase.ts, do-not-collect.ts; the same space for our
// computer is in tests/unit/test_fleet_erase_walk.py). Nine reviews each found one more case in this space, so it is written down once here and
// walked whole. What must hold afterwards is said by `oracle`, in the words of the product rule and of nothing in the code.
// Two suites walk it: test_fleet_erase_walk.mjs every place and answer, test_fleet_erase_walk_restore.mjs a backup from every moment of a history.
// Made-up boats and databases of their own with the real migrations only.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFileSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {advisorDatabase, sqliteUnavailable, WRITTEN_YES} from './_advisor_d1.mjs';

export const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html', '/admin.html': '/admin.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../server/index.ts');
const {confirmNumber, eraseCron, eraseVessel, listErasures, personReceipt, previewErase, restoredGuard} = await import('../server/fleet/erase.ts');
const {boatsOf, listForJobs, listKey, loadList, screenOps, sign} = await import('../server/fleet/do-not-collect.ts');

export const skip = sqliteUnavailable ?? false, J = JSON.stringify;
const T0 = '2026-10-01T09:00:00.000Z', NOW = '2026-10-05T09:00:00.000Z';
const id32 = s => createHash('sha256').update(s).digest('hex').slice(0, 32), seen = {first_seen_at: T0, last_seen_at: T0}, times = {created_at: T0, updated_at: T0};
export const insert = (sql, table, row) => sql.prepare(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
const norm = name => name.toUpperCase().replaceAll(' ', '');
/** The number or the name that the walk is about, and where a boat's rows can hold it. */
export const KINDS = {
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
const HOME = mkdtempSync(join(tmpdir(), 'erase-walk-')); process.on('exit', () => rmSync(HOME, {recursive: true, force: true})); let files = 0;
/** The database as it is now, as a file; and a new database from such a file. */
const backup = sql => { const file = join(HOME, `${files++}.sqlite`); sql.exec(`VACUUM INTO '${file}'`); return file; };
function opened(file) {
  const copy = join(HOME, `${files++}.sqlite`); copyFileSync(file, copy);
  const {sql, db} = advisorDatabase(copy), known = new Map(), prepare = sql.prepare.bind(sql);
  sql.prepare = q => { if (!known.has(q)) known.set(q, prepare(q)); return known.get(q); };   // a quarter of the time went into preparing the same again
  return {sql, db, close() { sql.close(); rmSync(copy); }};
}
let empty;
/** Both boats, X at `place` in the rows of those in `having`, the loose rows, and for each boat a record of nobody with its document number. */
function records(kind, having, place, documented) {
  const {sql, db, close} = opened(empty ??= backup(advisorDatabase().sql));
  // Their owner said yes in writing, so a page that is missing was taken away by the erase. He has a third boat, so his own row never goes.
  insert(sql, 'fleet_operators', {id: 'owner-of-both', region: 'CA', slug: 'owner-of-both', name: 'Example Charters', consent_status: 'content-sharing', consent_scope_json: WRITTEN_YES, consent_recorded_by: 'x', consent_recorded_at: T0, ...times});
  insert(sql, 'fleet_vessels', {id: id32('boat c'), operator_id: 'owner-of-both', page_yes_operator_id: 'owner-of-both', region: 'CA', slug: 'third-example', name: 'Third Example', name_norm: 'THIRDEXAMPLE', port_id: 'morro-bay', profile_status: 'hidden', ...seen, ...times});
  for (const [i, b] of BOATS.entries()) {
    insert(sql, 'fleet_vessels', {id: b.id, operator_id: 'owner-of-both', page_yes_operator_id: 'owner-of-both', region: 'CA', slug: b.slug, name: b.name, name_norm: norm(b.name), port_id: 'morro-bay', vessel_class: 'six-pack', uscg_doc: i && !documented ? null : b.doc, profile_status: 'listed', ...seen, ...times});
    insert(sql, 'fleet_vessel_facts', {id: id32('length' + i), vessel_id: b.id, field: 'length_ft', value_json: '40', value_key: 'k', source_id: 's', source_url: 'https://example.com/x', method: 'page', confidence: 1, rights: 'facts-only', retrieved_at: T0, ...seen});
    if (!i || documented) byDocument(sql, i);
  }
  for (const i of having) put(sql, BOATS[i], kind, i === having.at(-1) ? place : 'vessel');   // the first of two has it in its own row
  loose(sql, kind, 1);
  return {sql, db, close};
}
const OWNED = [['fleet_vessels', 'id'], ['fleet_vessel_facts', 'vessel_id'], ['fleet_aliases', 'vessel_id'], ['fleet_changes', 'vessel_id'], ['fleet_reviews', 'subject_id'], ['fleet_ais_watch', 'vessel_id'], ['fleet_trips', 'vessel_id'], ['advisor_boats', 'fleet_vessel_id']];
const ownRows = (sql, i) => J([...OWNED.flatMap(([t, c]) => sql.prepare(`SELECT * FROM ${t} WHERE ${c}=?`).all(BOATS[i].id)), ...sql.prepare('SELECT * FROM fleet_reviews WHERE id LIKE ?').all(`by-doc-${i}%`)]);
function bucket() {
  const store = new Map(), etag = k => store.has(k) ? `"${createHash('sha256').update(store.get(k)).digest('hex')}"` : null;
  return {store, async get(k) { const text = store.get(k); return store.has(k) ? {httpEtag: etag(k), json: async () => JSON.parse(text)} : null; }, async put(k, v) { store.set(k, v); return {key: k}; }, async list() { return {objects: [], truncated: false}; }, async delete() {}};
}
const envOf = (db, store) => ({ASSETS: {fetch: async () => new Response('asset', {status: 299})}, DB: db, FLEET_ENABLED: 'true', ADVISOR_MEDIA: store});

// ---- the walk -------------------------------------------------------------------------------------------------------------------------------
// A step is a boat and what happens: 'A yes' erases it and tries to confirm X, 'A no' leaves X open, 'A later' confirms it on the erase's own page,
// 'A signs' signs that the rest may stay, 'B gets it' and 'A loses it' change its rows.
export const PLANS = {
  // Only A has X, so boat B's erase asks nothing. Where X stood in A's rows matters until they are gone, so only two of these walk every place.
  'only A': [[], ['A yes'], ['A no'], ['A no', 'A later'], ['B no'], ['A yes', 'B no'], ['A no', 'B no'], ['B no', 'A yes'], ['B no', 'A no', 'A later']],
  // The first erase always tries a yes and is refused it (sentence 5), so a first 'yes' and a first 'no' are the same.
  both: [['A yes'], ['B yes'], ['A yes', 'B yes'], ['A yes', 'B no'], ['B yes', 'A yes'], ['B yes', 'A no'], ['A yes', 'B yes', 'A later'], ['A yes', 'B no', 'A later'], ['A yes', 'A signs', 'B yes']],
  'B after': [['A yes', 'B gets it'], ['A no', 'B gets it'], ['A no', 'B gets it', 'A later'], ['A yes', 'B gets it', 'B yes'], ['A yes', 'B gets it', 'B no'], ['A no', 'B gets it', 'B yes'], ['A no', 'B gets it', 'B no'], ['A no', 'B gets it', 'B yes', 'A later'], ['A yes', 'B gets it', 'B no', 'B later']],
};
const asked = b => b.erased && b.has && !b.yes && !b.signed;
/** The records, and beside them what the rule has to know: of each boat whether it is `erased`, `has` X, `yes`, and `signed`; the rows as they were. */
class World {
  constructor({sql, db, close}, kind, place, label, wrong, was = {}) {
    const store = was.store ?? bucket();
    Object.assign(this, {sql, db, close, kind, place, label, wrong, store, e: envOf(db, store), X: sign(kind, KINDS[kind].value), boats: was.boats ?? BOATS.map(() => ({erased: false, has: false, yes: false, signed: false})), refusing: was.refusing ?? false});
    this.look();
  }
  look() { this.rows = looseLeft(this.sql, this.kind); this.own = BOATS.map((_, i) => ownRows(this.sql, i)); }
  is(sentence, when, got, want) { if (J(got) !== J(want)) this.wrong.push(`${sentence} | ${this.label} | ${when}: ${J(got)}, not ${J(want)}`); }
  async check(when) {
    const {sql, db, e, kind, boats, X} = this, want = oracle(boats, this.refusing), lines = (await listErasures(db, NOW)).erasures.flatMap(x => x.stores).filter(s => s.store === 'open-numbers' && !s.done_at), listed = (await loadList(db)).keys.get(await listKey(kind, KINDS[kind].value)), entry = listed?.[0] === kind ? listed : undefined;
    this.is(1, when, BOATS.map((_, i) => ownRows(sql, i) === (want.ownRowsGo[i] ? '[]' : this.own[i])), [true, true]);
    if (want.looseRowsGo) this.rows = [0, 0, 0];   // and what is gone stays gone
    this.is(2, when, looseLeft(sql, kind), this.rows);
    if (/cron$|^restored/.test(when)) this.is(3, when, await Promise.all(BOATS.map(async b => (await worker.fetch(new Request(`https://skippercast.com/boats/${b.slug}`), e, {waitUntil() {}})).status === 200)), want.shown);
    this.is(5, when, !!entry, want.refused);
    this.is(6, when, entry ? Object.values(boatsOf(entry)).sort() : [], want.answers);
    this.is(3, when + ', asked', lines.filter(s => s.numbers.some(n => n.key === X)).length, want.asked);
  }
  /** The open line of a boat, by the subject under which the list has it. */
  async line(i) { const subject = await (await loadList(this.db)).subjectOf('vessel', BOATS[i].id); return this.sql.prepare("SELECT erasure_id AS id FROM fleet_erasure_jobs WHERE store='open-numbers' AND done_at IS NULL AND json_extract(detail_json,'$.subject')=?").get(subject)?.id ?? 'none'; }
  async act(step, when = step) {
    const {sql, db, e, X, kind, place, boats} = this, i = +step.startsWith('B'), b = boats[i], may = mayConfirm(boats, i), base = {confirm_name: sql.prepare('SELECT name FROM fleet_vessels WHERE id=?').get(BOATS[i].id)?.name, cannot_be_undone: true};
    if (step.endsWith('gets it')) { put(sql, BOATS[i], kind, i || !this.both ? place : 'vessel'); b.has = true; this.look(); }
    else if (step.endsWith('loses it')) { sql.prepare(`UPDATE fleet_vessels SET ${KINDS[kind].field}=?,name_norm=? WHERE id=?`).run(kind === 'name' ? BOATS[i].name : null, norm(BOATS[i].name), BOATS[i].id); b.has = false; this.look(); }
    else if (step.endsWith('signs')) { this.is(3, when, (await personReceipt(e, await this.line(i), {store: 'open-numbers', removed: 0}, NOW)).status, 'ok'); b.signed = true; }
    else if (step.endsWith('later')) {
      const id = await this.line(i), can = asked(b) && may; let out = await confirmNumber(e, id, {only_this_boats: X}, NOW); if (/Look at the line again/.test(out.error)) out = await confirmNumber(e, id, {only_this_boats: X}, NOW);
      this.is(5, when, out.status, can ? 'ok' : 'conflict'); if (can) { b.yes = true; this.refusing = true; }
    } else {
      const line = (await previewErase(db, BOATS[i].id)).numbers.find(n => n.key === X), yes = step.endsWith('yes'); this.is(5, when + ', on the form', line && [line.other_boat, line.confirmed], b.has ? [!may, false] : undefined);
      let out = await eraseVessel(e, BOATS[i].id, {...base, only_this_boats: yes ? [X] : []}, 'x', NOW); if (yes) this.is(5, when, out.status, may && b.has ? 'ok' : line ? 'conflict' : 'invalid');
      if (out.status !== 'ok') out = await eraseVessel(e, BOATS[i].id, base, 'x', NOW);
      assert.equal(out.status, 'ok', this.label); Object.assign(b, {erased: true, yes: b.has && yes && may}); this.refusing ||= b.has && may;
    }
    await this.check(when);
  }
  async cron(when) { await eraseCron(this.e, Date.parse(NOW)); await this.check(when); }
  /** The world as it is now, to go on from in more ways than one, or to come back to. */
  copy() { return {file: backup(this.sql), boats: this.boats.map(b => ({...b})), refusing: this.refusing, objects: new Map(this.store.store)}; }
}
export async function walk(kind, whose, place, steps, wrong) {
  const documented = whose === 'B after', holders = whose === 'both' ? [0, 1] : [0], w = new World(records(kind, holders, place, documented), kind, place, `${kind} | ${whose} | ${place} | ${steps.join(', ') || 'nobody erased'}`, wrong);
  for (const i of holders) w.boats[i].has = true;
  for (const step of steps) await w.act(step);
  // Rows that a run writes afterwards, and the cron.
  loose(w.sql, kind, 2, true); byDocument(w.sql, 0, ' again'); w.look(); await w.cron('cron');
  await collect(w.e, kind, w.boats, w.refusing, documented, w.is.bind(w)); w.close();
}

// ---- the histories ----------------------------------------------------------------------------------------------------------------------------
// A backup from every moment of a history comes back at its end: before A has X, before B has it, before either, after one got it, after one was
// erased, answered or signed. The boat that is erased first is called A. Then it goes on: the sweep, the other erase with yes and with no, a late yes for each, the sweep.
const HISTORIES = [
  ...['A yes', 'A no'].flatMap(a => [[], ...(a === 'A no' ? [['A later'], ['A signs']] : []), ...[[], ['B yes'], ['B no'], ['B no', 'B later'], ...(a === 'A no' ? [['B yes', 'A later'], ['B no', 'A later']] : [])].map(b => ['B gets it', ...b])].map(more => ['A gets it', a, ...more])),
  ...[['B gets it', 'A gets it'], ['A gets it', 'B gets it']].flatMap(both => [[], ['A signs'], ['A signs', 'B yes'], ['B yes'], ['B no'], ['B yes', 'A later'], ['B no', 'A later'], ['B no', 'B later']].map(more => [...both, 'A no', ...more])),
  ...[[], ['B gets it'], ['B gets it', 'B yes']].map(more => ['A gets it', 'A loses it', 'A no', ...more]),
];
/** What is true when the rows of `then` come back and the list still knows what was said until `now`. */
function after(then, now) {
  const boats = now.boats.map((b, i) => { const was = then.boats[i]; return !b.erased ? {...was} : was.erased ? {...b, signed: was.signed} : {...b, has: b.has || was.has, signed: !was.has}; });   // old rows that don't say X: nobody can be asked about a hash (collision 2)
  const again = boats.some((b, i) => b.erased && !then.boats[i].erased && then.boats[i].has) && !boats.some(b => !b.erased && b.has);
  return {boats, refusing: now.refusing || then.refusing || again};
}
export async function histories(kind, wrong, record = () => {}) {
  const walked = new Set(), {places} = KINDS[kind];
  for (const [n, steps] of HISTORIES.entries()) {
    if (places.length < 4 && /signs|later/.test(steps)) continue;   // from here on a call sign and a registration are answered for as a radio number is
    const place = steps.includes('A loses it') ? 'vessel' : places[n % places.length], documented = n % 2 === 0, w = new World(records(kind, [], place, documented), kind, place, `${kind} | ${place} | ${steps.join(', ')}`, wrong), moments = [w.copy()]; w.both = steps.includes('B gets it');   // of two that have it, A has it in its own row
    for (const step of steps) { await w.act(step); const told = await sent(w); w.sql.prepare("UPDATE fleet_erasure_jobs SET done_at=?,detail_json=NULL WHERE store LIKE 'box-%' AND done_at IS NULL").run(NOW); moments.push({...w.copy(), sent: told}); }   // our computer has done its part before each backup
    for (const [at, then] of moments.entries()) {
      // Two histories with the same rows in the backup and the same answers at the end are the same from here on.
      const now = moments.at(-1), key = J([then.boats, then.refusing, now.boats, now.refusing]); if (walked.has(key)) continue; walked.add(key);
      const back = (file, was, more) => { const b = bucket(); for (const [k, v] of was.objects) b.store.set(k, v); return new World(opened(file), kind, place, `${w.label} | backup from ${at ? `after ${steps[at - 1]}` : 'the start'}${more}`, wrong, {...was, boats: was.boats.map(b => ({...b})), store: b}); };
      const old = back(then.file, {...after(then, now), objects: now.objects}, ''), tell = moments.slice(1).map((m, i) => ({when: i < at ? 'before' : 'since', sent: m.sent, boats: m.boats, refusing: m.refusing}));
      assert.equal(await restoredGuard(old.e, '/boats/x', Date.parse(NOW)), null, old.label); await old.check('restored'); await old.cron('restored, cron');
      const here = {...old.copy(), sent: await sent(old)}, alive = old.boats.findIndex(b => !b.erased); old.close();
      for (const answer of alive < 0 ? [null] : old.boats[alive].has ? ['yes', 'no'] : ['no']) {
        const next = back(here.file, here, answer ? `, then ${'AB'[alive]} ${answer}` : ''), course = [...tell, {when: 'restored', sent: here.sent, boats: here.boats, refusing: here.refusing}], on = async () => course.push({when: 'later', sent: await sent(next), boats: next.boats.map(b => ({...b})), refusing: next.refusing});
        if (answer) { await next.act(`${'AB'[alive]} ${answer}`); await next.cron('the sweep, cron'); await on(); }
        for (const [i, b] of next.boats.entries()) if (b.erased && b.has && !b.yes) await next.act(`${'AB'[i]} later`);
        await next.cron('the last cron'); await on(); record(next.label, course); next.close();
      }
    }
    w.close();
  }
  return walked.size;
}
/** What a job on our computer gets, with the same words for the same random ids. */
async function sent({db}) {
  const {body} = await listForJobs(db), list = await loadList(db), names = new Map(), of = new Map();
  for (const [i, b] of BOATS.entries()) { const s = await list.subjectOf('vessel', b.id); if (s) names.set(s, `subject-example-0${i + 1}`); }
  for (const {erasure_id: id, ...job} of body.open) of.set(id, [...of.get(id) ?? [], J(job)].sort());
  for (const [id] of [...of].sort((a, b) => J(a[1]) < J(b[1]) ? -1 : 1)) names.set(id, `erasure-${names.size}`);
  const sorted = rows => rows.sort((a, b) => J(a) < J(b) ? -1 : 1), told = [...names].reduce((text, [id, name]) => text.replaceAll(id, name), J({...body, keys: Object.fromEntries(sorted(Object.entries(body.keys)))}));
  return (reply => ({...reply, open: sorted(reply.open)}))(JSON.parse(told));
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
export const quiet = async run => { const {error} = console; console.error = () => {}; try { return await run(); } finally { console.error = error; } };
export const WORDS = {mmsi: 'radio number', name: 'name', cs: 'call sign', reg: 'state registration'};
