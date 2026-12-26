// AGE-915: rows of the 2026 rules table checked against CDFW on 2026-12-22 (duet-hermes results/530, 4,529 questions).
// Bugs caught, each through the real import, get_rules, photo reply and season line, with every row approved:
//  - copper is a nearshore rockfish, closed to boats in the south October 1 to December 31, and read "bag 1, open Apr 1 to Dec 31";
//  - California halibut is open all year, and its only row in three areas ended December 31, so January read closed;
//  - Pacific halibut south of Point Arena runs to December 31, and read closed from November 16;
//  - surfperch had no row in the San Francisco area, and jacksmelt never said it has no limit.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const dir = new URL('../regions/', import.meta.url);
globalThis.REGIONS = Object.fromEntries(readdirSync(dir).filter(d => existsSync(new URL(`${d}/region.json`, dir))).map(d => [d, read(`../regions/${d}/region.json`)]));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {getRules} = await import('../server/advisor/tools/get_rules.ts');
const {lookupGateRules} = await import('../server/advisor/answers/rules.ts');
const {everyRowLegal} = await import('../server/advisor/score/legal.ts');
const {answerFor} = await import('../server/advisor/answers/fishid.ts');
const {seasonFor} = await import('../server/advisor/answers/planning.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NOW = Date.parse('2026-12-22T20:00:00Z'), noon = day => Date.parse(`${day}T20:00:00Z`);
function table(t) {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.importRows(NOW)));
  sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01', reviewed_at='2026-12-22T00:00:00.000Z'").run();  // not the day of the last source review
  return {
    rows: async (species_key, region, date) => (await getRules.run({species_key, region, date}, {db, now: NOW, contact: {}, settings: {}})).result.rules,
    gate: async (species, region, date, mode = 'boat') => { const l = everyRowLegal(await lookupGateRules(db, {region, speciesKey: species, now: NOW}), species, [date], mode); return l.closed ? 'closed' : l.double_check ? 'double_check' : 'open'; },
    photo: async (key, region, day) => (await answerFor({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}], needs_better_photo: false, reason: null, provider: 'claude', model: 'm', ms: 1},
      {db, region, now: noon(day), language: 'en'})).text,
    season: async (key, region, day) => (await seasonFor(db, region, key, key, [day], NOW, 'en')).status,
  };
}

dbTest('southern copper is closed to boats October to December, and open to shore anglers and divers', async t => {
  const {rows, gate, photo, season} = table(t);
  for (const region of ['san-diego', 'santa-barbara-channel']) for (const day of ['2026-12-23', '2026-12-31']) {
    assert.notEqual(await gate('copper', region, day), 'open', `${region} ${day}`);
    assert.match(await photo('copper', region, day), /closed from a boat Oct 1 to Mar 31/);
    assert.equal(await season('copper', region, day), 'limited');
    assert.ok((await rows('copper', region, day)).some(r => r.applies_as === 'species' && /^10-01 to 03-31, from a boat$/.test(r.closed ?? '')), 'its own row names the closure');
  }
  assert.equal(await gate('copper', 'san-diego', '2026-12-23', 'shore'), 'open');
  assert.equal(await gate('copper', 'morro-bay', '2026-12-23'), 'open', 'the Central season runs to December 31');
});

dbTest('California halibut stays open across the new year, with the limit for its side of Point Sur', async t => {
  const {rows, gate, season} = table(t);
  for (const [region, bag] of [['point-reyes-pigeon', 2], ['santa-cruz-monterey-bay', 2], ['monterey-point-sur', 2], ['morro-bay', 5], ['santa-barbara-channel', 5], ['san-diego', 5]])
    for (const day of ['2026-12-31', '2027-01-01', '2027-01-15']) {
      const found = await rows('halibut', region, day);
      assert.deepEqual([...new Set(found.map(r => r.bag_limit))], [bag], `${region} ${day}`);
      assert.notEqual(await gate('halibut', region, day), 'closed', `${region} ${day}`);
      assert.equal(await season('halibut', region, day), 'open', `${region} ${day}`);
    }
});

dbTest('Pacific halibut ends November 15 north of Point Arena and December 31 south of it', async t => {
  const {gate} = table(t);
  const days = ['2026-11-15', '2026-11-16', '2026-12-31', '2027-01-01'], of = async region => Promise.all(days.map(d => gate('pacific-halibut', region, d)));
  // Days before the row was checked read double-check, never closed; 2027 is past what the 2026 announcement covers.
  assert.deepEqual(await of('fort-bragg-point-arena'), ['double_check', 'double_check', 'closed', 'closed']);
  for (const region of ['point-reyes-pigeon', 'morro-bay', 'san-diego', 'santa-barbara-channel']) {
    assert.deepEqual(await of(region), ['double_check', 'double_check', 'open', 'double_check'], region);
    // A 2027 day inside the same months is not confirmed on the 2026 announcement.
    assert.equal(await gate('pacific-halibut', region, '2027-06-01'), 'double_check', region);
  }
});

dbTest('surfperch and jacksmelt state their limits in every area', async t => {
  const {rows} = table(t);
  for (const region of ['crescent-city', 'fort-bragg-point-arena', 'point-reyes-pigeon', 'morro-bay', 'san-diego']) {
    const perch = await rows('surfperch', region, '2026-12-31');
    assert.deepEqual([perch.filter(r => r.bag_limit === 20).length, perch.find(r => r.size_min_in)?.size_min_in], [2, 10.5], region);
    assert.match((await rows('jacksmelt', region, '2026-12-31'))[0].bag_notes, /^No limit\b/, region);
  }
});
