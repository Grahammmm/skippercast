// AGE-915 / #4545 RETURN: a rules row is evidence for a trip day only from the day it was checked and, when the table marks
// it "<year> only." (the 2026 rules dataset's rows with no season bounds: leopard shark, bat ray, monkeyface prickleback,
// jacksmelt ...), only for days in that year. Its review_due runs 90 days past the check (into 2027), and an approval moves
// it on again, so without these bounds a 2027 trip, or a replay of a day before the check, could read open. Both sides of
// each boundary read double-check, never open and never closed, before and after G approves the row in the rules admin.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {dayStatus, everyRowLegal, seasonShut} = await import('../server/advisor/score/legal.ts');
const {lookupGateRules} = await import('../server/advisor/answers/rules.ts');
const {editRule} = await import('../server/advisor/admin/rules.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const row = (over = {}) => ({species_key: 'leopard-shark', applies_as: 'species', species_label: 'Leopard shark', season_open: null, season_close: null,
  bag_limit: 3, stale: false, review_due: '2027-03-14', reviewed_at: '2026-12-14T00:00:00.000Z',
  area_notes: 'Open year-round in all depths, except in the Groundfish Exclusion Areas (14 CCR 27.50). 2026 only.', ...over});

test('dayStatus: a "2026 only." row reads only 2026 days, and only from its check day; outside, double-check, never closed', () => {
  assert.equal(dayStatus(row(), '2026-12-14'), 'open', 'the check day');
  assert.equal(dayStatus(row(), '2026-12-31'), 'open', 'the last day of the year');
  assert.equal(dayStatus(row(), '2026-12-13'), 'double_check', 'the day before the check (a replay)');
  for (const day of ['2027-01-01', '2027-03-14']) {
    assert.equal(dayStatus(row(), day), 'double_check', `${day}: 2026 evidence, though before review_due`);
    assert.equal(dayStatus(row({review_due: '2099-01-01'}), day), 'double_check', `${day}: after an approval moved review_due on`);
    assert.equal(seasonShut(row(), day), false, `${day}: not a closure`);
  }
  // Controls: the same row without the year mark reads 2027 open; a closure (zero bag) still reads closed in 2026 only.
  const plain = row({area_notes: 'Open year-round in all depths.'});
  assert.equal(dayStatus(plain, '2027-01-01'), 'open');
  assert.equal(dayStatus(plain, '2026-12-13'), 'double_check', 'the check day still bounds a row with no year mark');
  assert.equal(dayStatus(row({bag_limit: 0}), '2026-12-20'), 'closed');
  assert.equal(dayStatus(row({bag_limit: 0}), '2027-01-01'), 'double_check');
  assert.equal(dayStatus(row({reviewed_at: 'soon'}), '2026-12-20'), 'double_check', 'an unreadable check day');
});

dbTest('the committed leopard shark, bat ray and monkeyface prickleback rows, imported and approved by G: 2026 days from the approval only, 2027 double-check', async t => {
  const imported = Date.parse('2026-12-14T18:00:00Z'), approved = Date.parse('2026-12-20T18:00:00Z');
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  const rows = importer.datasetRows(imported);
  sql.exec(importer.rulesSql(rows, {origin: importer.DATASET_ORIGIN}));
  const keys = ['leopard-shark', 'bat-ray', 'monkeyface-prickleback'];
  const central = rows.filter(r => keys.includes(r.species_key) && r.jurisdiction === 'california-central');
  assert.equal(central.length, 3);
  assert.ok(central.every(r => / 2026 only\.$/.test(r.area_notes) && r.season_open === null && r.season_close === null && r.review_due === '2027-03-14'));
  const DAYS = ['2026-12-13', '2026-12-19', '2026-12-20', '2026-12-31', '2027-01-01', '2027-03-01'];
  const words = async now => Object.fromEntries(await Promise.all(keys.map(async key => {
    const legal = everyRowLegal(await lookupGateRules(db, {region: 'morro-bay', speciesKey: key, now}), key, DAYS);
    assert.equal(legal.closed, undefined, key);
    return [key, DAYS.filter(d => !(legal.double_check ?? []).includes(d))];
  })));
  // In review: no day reads open.
  assert.deepEqual(await words(approved), Object.fromEntries(keys.map(k => [k, []])));
  // G confirms each row in the rules admin on Dec 20 (an empty edit): reviewed then, due 90 days on (2027-03-20).
  for (const r of central) assert.equal((await editRule(db, r.id, {}, 'admin-test', approved)).status, 'ok', r.species_key);
  const after = sql.prepare("SELECT reviewed_at, review_due, status FROM advisor_rules WHERE jurisdiction='california-central' AND species_key IN ('leopard-shark','bat-ray','monkeyface-prickleback')").all();
  assert.ok(after.length === 3 && after.every(r => r.status === 'active' && r.review_due === '2027-03-20' && r.reviewed_at.startsWith('2026-12-20')));
  // Open on Dec 20 and 31 only: not on the days before the approval (a replay), not on 2027 days before the new review_due.
  assert.deepEqual(await words(approved), Object.fromEntries(keys.map(k => [k, ['2026-12-20', '2026-12-31']])));
});
