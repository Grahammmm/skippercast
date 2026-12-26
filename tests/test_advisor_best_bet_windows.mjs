// Synthetic note strings and dates only; no catalog or current rules data.
import assert from 'node:assert/strict';
import test from 'node:test';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';
import {REEF_SPECIES, shutDays} from '../server/advisor/score/legal.ts';

globalThis.REGIONS = {'morro-bay': {jurisdiction_id: 'test-jurisdiction'}};
const {reefLegal} = await import('../server/advisor/answers/rules.ts');
const REGION = 'morro-bay', NOW = Date.parse('2030-12-15T20:00:00Z');
const CHECKED = '2030-12-01T00:00:00Z';
const windowNote = (span, mode = 'all') => `Mode: ${mode}. Closed window: ${span}.`;
const rule = (species_key, area_notes, over = {}) => ({species_key, species_label: species_key, applies_as: 'species',
  season_open: null, season_close: null, bag_limit: 2, reviewed_at: CHECKED, review_due: '2032-01-01', stale: false, area_notes, ...over});

function seed(t, rows) {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  const insert = sql.prepare(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,season_open,
    season_close,area_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES(?,?,'test-jurisdiction',?,?,?,?,?,?,'Synthetic fixture','https://example.invalid/rules',?,?,?,?,?)`);
  rows.forEach((r, i) => insert.run(`fixture-${i}`, r.region ?? REGION, r.species_key, r.species_label, r.bag_limit,
    r.season_open, r.season_close, r.area_notes, r.reviewed_at, r.review_due, r.stale ? 'review' : 'active', 'test', CHECKED));
  return db;
}
const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);

dbTest('reefLegal intersects the species closures, includes both endpoints, and does not infer open outside the notes', async t => {
  const db = seed(t, [rule('rockfish', windowNote('12-29 to 01-05')), rule('lingcod', windowNote('2030-12-30 to 2031-01-04'), {bag_limit: null})]);
  const days = ['2030-12-28', '2030-12-29', '2030-12-30', '2031-01-01', '2031-01-04', '2031-01-05', '2031-01-06', '2031-12-30'];
  const {legal, shut} = await reefLegal(db, REGION, days, NOW);
  assert.deepEqual([...shut], days.slice(2, 5));
  assert.deepEqual(legal.map(row => row.closed), [days.slice(1, 6).concat(days[7]), days.slice(2, 5)]);
  assert.deepEqual(legal.map(row => row.double_check), [[days[0], days[6]], [days[0], days[1], ...days.slice(5)]]);
});

dbTest('reefLegal checks overlapping windows through a named host row without making in-review or boat-only closures definitive', async t => {
  const db = seed(t, [rule('rockfish', windowNote('12-29 to 01-05'), {species_label: 'Fixture: rockfish and lingcod', stale: true}),
    rule('rockfish', windowNote('01-02 to 01-09', 'boat')), rule('lingcod', windowNote('01-03 to 01-09', 'boat'))]);
  const days = ['2030-12-29', '2031-01-03', '2031-01-09', '2031-01-10'];
  const {legal, shut} = await reefLegal(db, REGION, days, NOW);
  assert.deepEqual([...shut], days.slice(0, 3));
  assert.deepEqual(legal.map(row => row.closed), [undefined, undefined]);
  assert.deepEqual(legal.map(row => row.double_check), [days, days]);
});

dbTest('reefLegal does not count a note for another mode, region, evidence year, or season row', async t => {
  const notes = windowNote('12-29 to 01-05');
  const db = seed(t, [rule('rockfish', notes),
    rule('lingcod', windowNote('12-29 to 01-05', 'shore, pier'), {species_label: 'Shore fixture'}),
    rule('lingcod', notes + ' 2030 only.', {species_label: 'Evidence-year fixture'}),
    rule('lingcod', notes + ' Later season from 2031-01-06.', {species_label: 'Later fixture'}),
    rule('lingcod', notes + ' Next season from 2031-01-01.', {species_label: 'Earlier fixture'}),
    rule('lingcod', notes, {species_label: 'Other regional fixture', region: 'another-region'})]);
  const day = '2031-01-01';
  const {legal, shut} = await reefLegal(db, REGION, [day], NOW);
  assert.deepEqual([...shut], []);
  assert.deepEqual(legal[0].closed, [day]);
  assert.deepEqual(legal[1].double_check, [day]);
});

test('shutDays requires applicable species rows and valid note dates; existing bounds and zero bags still decide', () => {
  const day = '2031-01-04', notes = windowNote('01-04 to 01-11');
  const rock = rule('rockfish', notes), ling = over => rule('lingcod', notes, over);
  const shut = row => shutDays([[rock], row ? [row] : []], REEF_SPECIES, [day]).has(day);
  for (const row of [null, rule('other', notes), ling({applies_as: 'group'}), ling({area_notes: notes + ' Seasonal sub-rule.'}),
    ling({area_notes: windowNote('02-30 to 01-11')}), ling({area_notes: windowNote('2031-01-11 to 2031-01-04')}),
    ling({season_open: '01-01', season_close: '01-10'}), ling({season_open: '01-01'})]) assert.equal(shut(row), false, JSON.stringify(row));
  assert.equal(shut(ling({bag_limit: 0, area_notes: windowNote('03-04 to 03-11')})), true);
  assert.equal(shut(ling({season_open: '02-01', season_close: '03-01', area_notes: null})), true);
});
