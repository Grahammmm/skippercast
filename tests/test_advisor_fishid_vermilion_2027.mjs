// AGE-7408: from 2027 the federal limit for vermilion/sunset rockfish beyond 3 nm off the Northern area is 2, while the
// table's Northern row still says 4 (state waters). The photo ID reply quotes that row, so it must also say the 2.
// Real dataset, every row approved, offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS ??= {};
for (const id of ['crescent-city', 'fort-bragg-point-arena']) globalThis.REGIONS[id] ??= read(`../regions/${id}/region.json`);
globalThis.DEPLOYMENT ??= read('../deployments/production.json');
globalThis.SHELLS ??= {'/': '/index.0123456789.html'};
globalThis.BUILD_ID ??= 'build-test';

const importer = await import('../scripts/advisor/import-rules.mjs');
const {answerFor} = await import('../server/advisor/answers/fishid.ts');
const {photoNotes, DATED_RULES} = await import('../server/advisor/answers/dated-rules.ts');
const {ALL_SPECIES_KEYS} = await import('../server/advisor/vision/species.ts');

const fishId = key => ({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}], needs_better_photo: false,
  reason: null, provider: 'claude', model: 'm', ms: 1});
const NOTE = {en: /bag 4.*beyond 3 nautical miles.*north of 40° 10' N the limit is 2 vermilion.*91 FR 76986/,
  es: /más allá de 3 millas náuticas.*al norte de 40° 10' N el límite es de 2 vermilion/};

test('photo ID: a Northern vermilion bag of 4 carries the 2 beyond 3 miles from January 1, 2027', {skip: sqliteUnavailable || false}, async t => {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(Date.parse('2026-12-20T18:00:00Z')), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
  const say = async (region, key, day, language = 'en') =>
    (await answerFor(fishId(key), {db, region, now: Date.parse(`${day}T20:00:00Z`), language})).text;

  for (const language of ['en', 'es']) assert.match(await say('crescent-city', 'vermilion', '2027-01-01', language), NOTE[language]);
  // Not before January 1, not south of 40° 10' N, and not for another rockfish.
  for (const [region, key, day] of [['crescent-city', 'vermilion', '2026-12-31'], ['fort-bragg-point-arena', 'vermilion', '2027-01-15'],
    ['crescent-city', 'copper', '2027-01-15']]) {
    const text = await say(region, key, day);
    assert.doesNotMatch(text, /beyond 3 nautical miles/, `${region} ${key} ${day}: ${text}`);
  }
});

// RETURN on #4968: past its end date (or with an unreadable one) the entry's number is not a current rule.
test('photo note: past its end date it says to check CDFW and no longer states the 2', () => {
  for (const language of ['en', 'es']) {
    const label = (date, entries) => photoNotes('crescent-city', date, 'vermilion', language, entries).map(n => n.label).join();
    assert.match(label('2028-12-31'), /(limit is|es de) 2 vermilion/);
    const unreadable = DATED_RULES.map(e => e.photo_note ? {...e, valid_through: 'soon'} : e);
    for (const past of [label('2029-01-01'), label('2027-01-15', unreadable)]) {
      assert.match(past, /check CDFW|consulte a CDFW/);
      assert.doesNotMatch(past, /(limit is|es de) 2\b/);
    }
  }
});

test('photo ID: a fresh bag-4 row on 2029-01-01 says to check CDFW, not the expired 2', {skip: sqliteUnavailable || false}, async t => {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(Date.parse('2026-12-20T18:00:00Z')), {origin: importer.DATASET_ORIGIN}));
  // One undated Northern vermilion row, reviewed and current on the trip date: nothing about the row itself is stale.
  sql.prepare("DELETE FROM advisor_rules WHERE NOT (species_key='vermilion' AND jurisdiction='california-northern' AND bag_limit=4)").run();
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01', reviewed_at='2028-12-31T00:00:00.000Z', season_open=NULL, season_close=NULL, area_notes=NULL").run();
  const answer = await answerFor(fishId('vermilion'), {db, region: 'crescent-city', now: Date.parse('2029-01-01T20:00:00Z'), language: 'en'});
  assert.equal(answer.rules.stale, false, answer.text);
  assert.match(answer.text, /bag 4/);
  assert.match(answer.text, /a different federal vermilion\/sunset limit may apply: check CDFW/);
  assert.doesNotMatch(answer.text, /limit is 2/);
});

// A photo_note for a key the vision step can never return would promise a reply that cannot happen.
test('photo note: every listed species is one the photo ID can name', () => {
  for (const entry of DATED_RULES) for (const key of entry.photo_note?.species ?? []) assert.ok(ALL_SPECIES_KEYS.has(key), `${entry.id}: ${key}`);
});
