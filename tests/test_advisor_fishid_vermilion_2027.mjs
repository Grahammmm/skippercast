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
