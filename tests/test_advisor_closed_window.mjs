// AGE-915: a rules row that names a closed window only in words (area_notes "Closed window: ...", from
// scripts/advisor/ca-rules-catalog.mjs) never reads open. End to end on the committed table, seeded as the deploy
// seeds it and with every row approved: the photo ID reply (answerFor -> lookupRules -> pickRule -> ruleParts) and the
// planning season (seasonFor) for Southern boat rockfish say closed in January (Jan 1-Mar 31 boat closure) and in
// October (Oct 1-Dec 31 nearshore closure), and do not say closed on open dates in April and August.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'southern-california': read('../regions/southern-california/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {closedWindow, closedOn} = await import('../server/advisor/answers/rules.ts');
const {answerFor, pickRule} = await import('../server/advisor/answers/fishid.ts');
const {seasonFor} = await import('../server/advisor/answers/planning.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const REGION = 'southern-california';
const noon = day => Date.parse(`${day}T20:00:00Z`);
const fishId = key => ({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}], needs_better_photo: false, reason: null,
  provider: 'claude', model: 'm', ms: 1});

function approved() {
  const now = Date.parse('2026-12-12T18:00:00Z');
  const {sql, db} = advisorDatabase();
  sql.exec(importer.rulesSql(importer.importRows(now)));
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
  return {sql, db};
}

test('every committed row that names a closed window parses; pickRule quotes a closure on its dates in either order', () => {
  const rows = read('../catalog/advisor/ca-rules-2026.json').filter(r => /Closed window:/.test(r.area_notes ?? ''));
  assert.ok(rows.length >= 6);
  for (const r of rows) assert.ok(closedWindow(r), r.id);
  const jan = rows.find(r => r.id === 'ca-gf-rcg-lingcod-southern-boat-jan-mar-closed-2026');
  assert.deepEqual(closedWindow(jan), {from: '01-01', to: '03-31', boat: true});
  assert.deepEqual(['2027-01-01', '2027-03-31', '2027-04-01', '2026-12-31'].map(d => closedOn(jan, d)), [true, true, false, false]);
  assert.equal(closedOn({area_notes: 'Mode: boat. Closed window: 11-01 to 02-28.'}, '2027-01-15'), true, 'a window across the year end');
  assert.equal(closedOn({area_notes: 'Closed window: 2026-11-01 to 2027-04-02.'}, '2027-04-03'), false, 'a dated window ends');
  assert.equal(closedWindow({area_notes: 'Closed window: 2026-11-01 to 04-02.'}), null, 'mixed forms are not read');
  assert.equal(closedWindow({area_notes: null}), null, 'no notes');
  const open = {applies_as: 'species', area_notes: 'Mode: boat.', season_open: null, season_close: null};
  const closure = {...jan, applies_as: 'species'}, group = {...jan, applies_as: 'group'};
  for (const rows of [[open, closure], [closure, open]]) {
    assert.equal(pickRule(rows, ['2027-01-15']), closure, 'the closure on its date, in either order');
    assert.equal(pickRule(rows, ['2027-04-15']), rows[0], 'off its dates, the first row as before');
  }
  assert.equal(pickRule([open, group], ['2027-01-15']), open, 'a group closure never replaces the species\' own row');
});

dbTest('Southern boat rockfish: the photo ID reply and the planning season say closed in January and October, not on open dates', async t => {
  const {sql, db} = approved();
  t.after(() => sql.close());
  const reply = async (day, language = 'en') => (await answerFor(fishId('rockfish'), {db, region: REGION, now: noon(day), language})).text;
  const season = async dates => (await seasonFor(db, REGION, 'rockfish', 'rockfish', dates, noon(dates[0]), 'en')).status;

  const jan = await reply('2027-01-15');
  assert.match(jan, /closed from a boat Jan 1 to Mar 31/, jan);
  assert.doesNotMatch(jan, /\bopen\b/i, jan);
  const oct = await reply('2027-10-15');
  assert.match(oct, /closed from a boat Oct 1 to Dec 31/, oct);
  assert.doesNotMatch(oct, /\bopen\b/i, oct);
  for (const day of ['2027-04-15', '2027-08-15']) assert.doesNotMatch(await reply(day), /closed/i, day);
  assert.match(await reply('2027-01-15', 'es'), /cerrada desde embarcación del 1 ene al 31 mar/);

  assert.equal(await season(['2027-01-15']), 'closed');
  assert.equal(await season(['2027-10-15']), 'closed');
  assert.equal(await season(['2027-09-30', '2027-10-01']), 'closed', 'a trip that runs into the closure');
  assert.equal(await season(['2027-04-15']), 'open');
  assert.equal(await season(['2027-08-15']), 'open');
});
