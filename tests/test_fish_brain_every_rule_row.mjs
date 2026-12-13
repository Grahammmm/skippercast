// Wave 2 r (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice r, run 57): the Fish Brain spot and week rules gate
// reads every row the rules table holds for a species, not the first by label. Contracts: (1) on the real dataset seeded
// as the deploy seeds it, central surfperch has three rows (family, redtail, shiner); surfperch is open for a trip day only
// once all three are approved, and approving the one that sorts first (redtail) is not enough; (2) a Cayucos shore trip on
// the pinned replay is cannot-recommend until then and go after; (3) rows that disagree on a day (the central boat
// rockfish closure beside the shore exemption, January) read double-check, never open; rows that all say closed read
// closed; no row reads double-check with no review day; `checked` is the oldest row's review day. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
// The worker build injects the region manifests (server/globals.d.ts); lookupRules reads morro-bay's jurisdiction from them.
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const importer = await import('../scripts/advisor/import-rules.mjs');
const {everyRowLegal, speciesLegal} = await import('../server/advisor/score/legal.ts');
const {lookupRules} = await import('../server/advisor/answers/rules.ts');
const {weekRules} = await import('../server/advisor/fish-brain-week.ts');
const {spotRules} = await import('../server/advisor/fish-brain-spot-card.ts');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NOW = Date.parse('2026-12-10T18:00:00Z');
const seeded = t => {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
  const approve = (species, label) => sql.prepare(`UPDATE advisor_rules SET status='active' WHERE jurisdiction='california-central'
    AND species_key=? ${label ? 'AND species_label=?' : ''}`).run(...[species, label].filter(Boolean));
  return {db, sql, approve};
};

// Cayucos is a go on the pinned replay with a 2 ft local surf check once surfperch is open (test_fish_brain_spot.mjs).
const SHORE = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
const SURF = {'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft: 2}))}};
const cayucos = rules => evaluateSpot(SHORE, {index: INDEX, day: DAY, rules, local_surf: SURF});

dbTest('surfperch opens only when every central surfperch row is approved, and the trip reads go only then', async t => {
  const {db, approve} = seeded(t);
  const rows = await lookupRules(db, {region: 'morro-bay', speciesKey: 'surfperch', now: NOW});
  assert.deepEqual(rows.map(r => r.species_label), ['Redtail surfperch', 'Shiner perch', 'Surfperch (except shiner perch)'], 'label order, as served');
  const gate = async () => (await weekRules(db, 'morro-bay', ['surfperch'], [DAY.date], NOW))[0];
  // The spot card reads the same rows for its served day (wave 2 rm: the shore entry, as Cayucos is fished).
  const card = async () => (await spotRules(db, NOW)).find(r => r.species === 'surfperch' && r.mode === 'shore');

  assert.deepEqual(await gate(), {species: 'surfperch', checked: '2026-12-09', double_check: [DAY.date]}, 'all three in review');
  approve('surfperch', 'Redtail surfperch');
  // The old first-row read takes the approved redtail size row as the species' season.
  assert.deepEqual(speciesLegal(await lookupRules(db, {region: 'morro-bay', speciesKey: 'surfperch', now: NOW}), 'surfperch', [DAY.date]),
    {species: 'surfperch', checked: '2026-12-09'});
  assert.deepEqual(await gate(), {species: 'surfperch', checked: '2026-12-09', double_check: [DAY.date]}, 'one row of three approved');
  assert.ok((await card()).double_check?.length === 1, 'the spot card: one row of three approved');
  approve('surfperch', 'Surfperch (except shiner perch)');
  const two = await gate();
  assert.deepEqual(two.double_check, [DAY.date], 'two of three approved');
  assert.equal(cayucos([two]).decision, 'cannot-recommend');
  assert.match(cayucos([two]).reasons.join(' | '), /no surfperch rule confirmed open on 2026-12-1\d in the rules table/);
  approve('surfperch', 'Shiner perch');
  const all = await gate();
  assert.deepEqual(all, {species: 'surfperch', checked: '2026-12-09'}, 'every row approved: open');
  assert.deepEqual(await card(), {species: 'surfperch', checked: '2026-12-09', mode: 'shore'}, 'the spot card: every row approved');
  const go = cayucos([all]);
  assert.equal(go.decision, 'go', go.reasons.join(' | '));
});

dbTest('central rockfish rows that disagree on a January day read double-check, never open', async t => {
  const {db, approve} = seeded(t);
  approve('rockfish');
  const rows = await lookupRules(db, {region: 'morro-bay', speciesKey: 'rockfish', now: NOW});
  assert.ok(rows.length > 2 && rows.every(r => !r.stale), 'every central rockfish row approved and in date');
  const jan = '2027-01-15';
  assert.equal(rows.find(r => /apr-dec|Rockfish, lingcod, cabezon, greenlings$/.test(r.species_label) && r.season_open === '04-01')?.season_close, '12-31',
    'the central boat row opens April 1');
  // The first row by label has no season bounds, so the old read says open.
  assert.deepEqual(speciesLegal(rows, 'rockfish', [jan]), {species: 'rockfish', checked: speciesLegal(rows, 'rockfish', [jan]).checked});
  const [legal] = await weekRules(db, 'morro-bay', ['rockfish'], [jan], NOW);
  assert.deepEqual(legal.double_check, [jan]);
  assert.equal(legal.closed, undefined);
});

test('every-row reading: closed only when all rows say closed, no row is a double-check, the oldest review day is checked', () => {
  const row = (label, extra) => ({species_key: 'cowcod', species_label: label, applies_as: 'species', stale: false, review_due: '2027-03-01',
    reviewed_at: '2026-12-09T00:00:00.000Z', season_open: null, season_close: null, bag_limit: 0, ...extra});
  const dates = ['2026-12-11'];
  assert.deepEqual(everyRowLegal([row('Cowcod'), row('Cowcod', {reviewed_at: '2026-11-30T00:00:00.000Z'})], 'cowcod', dates),
    {species: 'cowcod', checked: '2026-11-30', closed: dates});
  assert.deepEqual(everyRowLegal([], 'cowcod', dates), {species: 'cowcod', checked: null, double_check: dates});
  // A parent group's row is not the species' own: alone it leaves the day to double-check.
  assert.deepEqual(everyRowLegal([row('Group', {applies_as: 'group', bag_limit: 5})], 'cowcod', dates), {species: 'cowcod', checked: null, double_check: dates});
  // One open row beside one closed row: double-check.
  assert.deepEqual(everyRowLegal([row('Cowcod'), row('Other', {bag_limit: 2})], 'cowcod', dates), {species: 'cowcod', checked: '2026-12-09', double_check: dates});
  // A stale row beside an open one: double-check.
  assert.deepEqual(everyRowLegal([row('A', {bag_limit: 2}), row('B', {bag_limit: 2, stale: true})], 'cowcod', dates).double_check, dates);
  assert.deepEqual(everyRowLegal([row('A', {bag_limit: 2}), row('B', {bag_limit: 2})], 'cowcod', dates), {species: 'cowcod', checked: '2026-12-09'});
});
