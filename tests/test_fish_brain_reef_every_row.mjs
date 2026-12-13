// Wave 2 re (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice re): the FB01 reef card, its data door and the
// get_best_bets tool read every one of a reef fish's own rows (everyRowLegal), not the first by label. Contracts: (1) on the
// real 2026 dataset seeded as the deploy seeds it, with every central row approved, central rockfish reads double-check on
// a January day (the boat season row starts April 1 beside year-round gear and shore rows) and open in December, and the
// door's rules input says the same; (2) a day is shut for best bets when, for each reef fish, any one of its own rows leaves
// it out, in either row order; a fish with no row keeps every day. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
// The worker build injects the region manifests (server/globals.d.ts); lookupRules reads morro-bay's jurisdiction from them.
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
const importer = await import('../scripts/advisor/import-rules.mjs');
const {shutDays, REEF_SPECIES} = await import('../server/advisor/score/legal.ts');
const {reefLegal, fishBrainDoor} = await import('../server/advisor/fish-brain-door.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NOW = Date.parse('2026-12-10T18:00:00Z');
const DEC = '2026-12-14', JAN = '2027-01-15';

dbTest('real 2026 table, central approved: reef rockfish reads double-check in January and open in December', async t => {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
  sql.exec(`UPDATE advisor_rules SET status='active' WHERE jurisdiction='california-central'`);
  const reef = await reefLegal(db, 'morro-bay', [DEC, JAN], NOW);
  const rock = reef.legal.find(l => l.species === 'rockfish');
  assert.deepEqual(rock.double_check, [JAN], 'January: the boat season row is out, the gear and shore rows are in');
  assert.equal(rock.closed, undefined);
  assert.equal(rock.checked, '2026-12-06', 'the oldest rockfish row\'s review day');
  // The door's rules input for a January morning: the same read.
  const door = await fishBrainDoor('morro-bay', {feeds: () => Promise.reject(Error('offline')), now: () => Date.parse(`${JAN}T18:00:00Z`), db});
  assert.match(door.inputs.find(i => i.id === 'rules').state, /^rockfish double-check, lingcod /);
});

test('shut days: any own row out of season shuts the fish, in either row order; no row keeps every day', () => {
  const row = (species, label, open, close) => ({species_key: species, species_label: label, applies_as: 'species', season_open: open, season_close: close,
    bag_limit: null, stale: false, review_due: '2027-03-01', reviewed_at: '2026-12-06T00:00:00.000Z'});
  const gear = row('rockfish', 'Descending device requirement', null, null), boat = row('rockfish', 'Rockfish (boat)', '04-01', '12-31');
  const ling = row('lingcod', 'Lingcod', '04-01', '12-31'), lingAll = row('lingcod', 'Lingcod', null, null);
  const days = [DEC, JAN];
  for (const rock of [[gear, boat], [boat, gear]]) {
    assert.deepEqual([...shutDays([rock, [ling]], REEF_SPECIES, days)], [JAN], rock.map(r => r.species_label).join(' then '));
    assert.deepEqual([...shutDays([rock, [lingAll]], REEF_SPECIES, days)], [], 'one fish still in season keeps the day');
  }
  assert.deepEqual([...shutDays([[gear], [ling]], REEF_SPECIES, days)], [], 'rows with no season shut nothing');
  assert.deepEqual([...shutDays([[], [ling]], REEF_SPECIES, days)], [], 'a fish with no row keeps every day');
  // A parent group's row is not the fish's own, nor is another fish's row: neither shuts a day.
  assert.deepEqual([...shutDays([[{...boat, applies_as: 'group'}], [ling]], REEF_SPECIES, days)], []);
  assert.deepEqual([...shutDays([[gear, {...boat, species_key: 'cowcod'}], [ling]], REEF_SPECIES, days)], []);
});
