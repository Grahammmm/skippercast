// Wave 2 r (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice r): surfperch in the rules table.
// Contracts: (1) surfperch is an advisor species key, so the dataset's confirmed 14 CCR 28.59 row "all ocean waters and
// bays except San Francisco and San Pablo bays" reaches the committed catalog as one surfperch row per jurisdiction
// without those bays (never california-san-francisco), year-round, the 20 combined bag and the redtail minimum in its
// notes; shiner and redtail surfperch keep their own (unkeyed) rows; (2) a Fish Brain shore trip reads that row
// through the same path the card uses (lookupRules keys -> speciesLegal): while the imported row is in review it stays
// "no surfperch rule confirmed open" (cannot-recommend), and only once an admin approves it can the rules gate pass.
// Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const CATALOG = read('../catalog/advisor/ca-rules-2026.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const importer = await import('../scripts/advisor/import-rules.mjs');
const {ruleKeys, isStale} = await import('../server/advisor/answers/rules.ts');
const {speciesLegal} = await import('../server/advisor/score/legal.ts');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');

const ID = 'ca-surfperch-all-species-outside-sf-bay-all-2026';

test('the confirmed all-surfperch row lands once per jurisdiction without the two bays, year-round, 20 combined', () => {
  assert.equal(importer.speciesKeyFor('surfperch'), 'surfperch', 'surfperch is a key the importer recognises');
  assert.deepEqual(ruleKeys('surfperch'), {species: ['surfperch'], group: []}, 'its own rows only, no group fallback');
  const rows = CATALOG.filter(r => r.species_key === 'surfperch');
  assert.deepEqual(rows.map(r => r.jurisdiction).sort(), ['california-central', 'california-mendocino', 'california-northern', 'california-southern']);
  for (const r of rows) {
    assert.equal(r.id, ID);
    assert.deepEqual([r.region, r.season_open, r.season_close, r.bag_limit, r.size_min_in], ['*', '01-01', '12-31', 20, null]);
    assert.match(r.gear_notes, /redtail surfperch 10\.5 in total length/, 'the redtail minimum is not lost');
    assert.match(r.area_notes, /except San Francisco Bay and San Pablo Bay/);
    assert.equal(r.source_url, 'https://www.law.cornell.edu/regulations/california/14-CCR-28.59');
  }
  // Shiner perch (its own 20) and redtail (10 within the 20, a minimum size) are not the family row.
  assert.ok(!CATALOG.some(r => /shiner|redtail surfperch -/i.test(r.species_label ?? '') && r.species_key === 'surfperch'));
});

/** The central row as lookupRules returns it, in review (as imported) or approved by an admin. */
const centralRule = status => {
  const row = importer.datasetRows(Date.parse('2026-12-10T12:00:00Z')).find(r => r.jurisdiction === 'california-central' && r.species_key === 'surfperch');
  assert.ok(row, 'the importer seeds the central surfperch row');
  assert.equal(row.status, 'review', 'every imported row starts in review');
  const {id: _id, updated_by: _by, updated_at: _at, ...rest} = {...row, status};
  return {...rest, stale: isStale({...row, status}, '2026-12-10'), applies_as: 'species'};
};

// Cayucos is a go on the pinned replay with a 2 ft local surf check (test_fish_brain_spot.mjs) once surfperch is open.
const SHORE = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
const SURF = {'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft: 2}))}};
const ask = rule => evaluateSpot(SHORE, {index: INDEX, day: DAY, rules: [speciesLegal(rule ? [rule] : [], 'surfperch', [DAY.date])], local_surf: SURF});

test('a shore trip stays cannot-recommend while the imported row is in review, and passes the rules gate once approved', () => {
  const none = ask(null), review = ask(centralRule('review')), approved = ask(centralRule('active'));
  for (const r of [none, review]) {
    assert.equal(r.decision, 'cannot-recommend');
    assert.match(r.reasons.join(' | '), /no surfperch rule confirmed open on 2026-12-1\d in the rules table/);
  }
  assert.equal(approved.decision, 'go', approved.reasons.join(' | '));
  assert.doesNotMatch(approved.reasons.join(' | '), /rule confirmed open/);
});
