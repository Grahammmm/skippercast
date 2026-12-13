// Wave 2 ln (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice ln): the 2026 rules table files the shared groundfish
// season rows (the boat closure, the boat season, the shore and dive rows) under rockfish only; their label names the other
// fish they bind ("Rockfish, lingcod, cabezon, greenlings"). Lingcod, cabezon and kelp greenling each have one statewide row
// with no season, so a boat lingcod read open through the central Jan-Mar boat closure, and the FB01 reef card could go on
// lingcod alone. Contracts: (1) on the real dataset seeded as the deploy seeds it, central rows approved, a January day
// reads lingcod, cabezon and kelp greenling not open from a boat or kayak and open from shore and pier, December open for
// every way; the reef read (card, door, get_best_bets) has lingcod not open and the day shut in January; (2) the area rules
// line (every way together) is not open then and counts the named rows; its own reading per way (wave 2 aw) is open from
// shore and pier, not open from a boat, counts that way's named rows and agrees with the week gate day by day; (3) a host
// row binds a fish only when its label names it as a word, never a group row or another fish's key, and adding named rows
// never opens a day; (4) the gates' read adds only the host rows that name the fish; every other fish reads as lookupRules
// does. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
// The worker build injects the region manifests (server/globals.d.ts); lookupRules reads morro-bay's jurisdiction from them.
globalThis.REGIONS ??= {};
globalThis.REGIONS['morro-bay'] ??= read('../regions/morro-bay/region.json');
const importer = await import('../scripts/advisor/import-rules.mjs');
const {bindsSpecies, everyRowLegal, shutDays, REEF_SPECIES} = await import('../server/advisor/score/legal.ts');
const {lookupRules, lookupGateRules} = await import('../server/advisor/answers/rules.ts');
const {reefLegal, fishBrainDoor} = await import('../server/advisor/fish-brain-door.ts');
const {weekRules} = await import('../server/advisor/fish-brain-week.ts');
const {areaRules} = await import('../server/advisor/fish-brain-area-rules.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NOW = Date.parse('2026-12-10T16:00:00Z');
const DEC = '2026-12-14', JAN = '2027-01-15';
const NAMED = ['lingcod', 'cabezon', 'kelp-greenling'];
const seeded = t => {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
  sql.exec(`UPDATE advisor_rules SET status='active' WHERE jurisdiction='california-central'`);
  return db;
};
const isOpen = (l, d) => !l.closed?.includes(d) && !l.double_check?.includes(d) && !!l.checked;

dbTest('a January day in the central boat closure: lingcod, cabezon and greenling never open from a boat or kayak', async t => {
  const db = seeded(t);
  const at = async (species, date, mode) => (await weekRules(db, 'morro-bay', [species], [date], NOW, mode))[0];
  for (const species of NAMED) {
    for (const mode of ['boat', 'kayak']) assert.ok(!isOpen(await at(species, JAN, mode), JAN), `${species} ${mode} January`);
    for (const mode of ['shore', 'pier']) assert.ok(isOpen(await at(species, JAN, mode), JAN), `${species} ${mode} January: the shore rows`);
    for (const mode of ['shore', 'pier', 'boat', 'kayak']) assert.ok(isOpen(await at(species, DEC, mode), DEC), `${species} ${mode} December`);
  }
  // The reef read behind the FB01 card, its door and get_best_bets: lingcod no longer carries a January boat day alone.
  const reef = await reefLegal(db, 'morro-bay', [DEC, JAN], NOW);
  const ling = reef.legal.find(l => l.species === 'lingcod');
  assert.ok(isOpen(ling, DEC) && !isOpen(ling, JAN), 'lingcod open in December, not in January');
  assert.ok(reef.legal.every(l => !isOpen(l, JAN)), 'no reef fish open on a January day');
  assert.deepEqual([...reef.shut], [JAN], 'the boat season row leaves out both reef fish in January');
  const door = await fishBrainDoor('morro-bay', {feeds: () => Promise.reject(Error('offline')), now: () => Date.parse(`${JAN}T18:00:00Z`), db});
  assert.match(door.inputs.find(i => i.id === 'rules').state, /^rockfish double-check, lingcod double-check$/);
});

dbTest('the area rules line reads the named rows and counts them', async t => {
  const db = seeded(t);
  const block = await areaRules(db, 'morro-bay', Date.parse(`${JAN}T18:00:00Z`), NAMED);
  for (const x of block.targets) {
    assert.ok(x.days.every(d => d !== 'open'), `${x.target}: every way together, the boat season row leaves January out`);
    assert.ok(x.rows > 1, `${x.target}: its own statewide row and the groundfish rows naming it`);
    // Wave 2 aw: each way reads (and counts) its own rows among those, the named host rows included.
    assert.ok(x.ways.boat.days.every(d => d !== 'open'), `${x.target}: from a boat the central boat closure still binds it`);
    for (const way of ['shore', 'pier']) assert.deepEqual(x.ways[way].days, ['open', 'open'], `${x.target} ${way}`);
    for (const way of ['shore', 'pier', 'boat']) assert.ok(x.ways[way].rows > 1 && x.ways[way].rows < x.rows, `${x.target} ${way}: ${x.ways[way].rows} of ${x.rows}`);
    // The same input through the week gate: each way of fishing reads what the line's way reading says, day by day.
    for (const mode of ['shore', 'pier', 'kayak']) {
      const gate = (await weekRules(db, 'morro-bay', [x.target], block.dates, Date.parse(`${JAN}T18:00:00Z`), mode))[0];
      const days = block.dates.map(d => gate.closed?.includes(d) ? 'closed' : gate.double_check?.includes(d) ? 'double-check' : 'open');
      assert.deepEqual([days, gate.checked], [x.ways[block.modes[mode]].days, x.ways[block.modes[mode]].checked], `${x.target} ${mode}: line and week gate agree`);
    }
  }
});

test('a host row binds a fish only when its label names it; adding named rows never opens a day', () => {
  const row = (species_key, species_label, extra = {}) => ({species_key, species_label, applies_as: 'species', season_open: null, season_close: null,
    bag_limit: null, stale: false, review_due: '2027-06-30', reviewed_at: '2026-12-06T00:00:00.000Z', area_notes: null, ...extra});
  const season = row('rockfish', 'Rockfish, lingcod, cabezon, greenlings', {season_open: '04-01', season_close: '12-31'});
  assert.ok(bindsSpecies(season, 'lingcod') && bindsSpecies(season, 'cabezon') && bindsSpecies(season, 'kelp-greenling'));
  assert.ok(bindsSpecies(row('rockfish', 'Shelf/slope rockfish and lingcod (offshore only)'), 'lingcod'));
  assert.ok(bindsSpecies(row('rockfish', 'Rockfish, Cabezon, Greenling (RCG) complex'), 'kelp-greenling'), 'singular, any case');
  assert.ok(!bindsSpecies(row('rockfish', 'Descending device requirement'), 'lingcod'), 'a host row that does not name it');
  assert.ok(!bindsSpecies(row('rockfish', 'Rockfish, Cabezon, Greenling (RCG) complex'), 'lingcod'));
  assert.ok(!bindsSpecies(row('rockfish', 'Lingcodish rules'), 'lingcod'), 'a word, not a prefix');
  assert.ok(!bindsSpecies({...season, applies_as: 'group'}, 'lingcod'), 'a parent group row');
  assert.ok(!bindsSpecies(row('cabezon', 'Cabezon and lingcod'), 'lingcod'), 'only the host key lends rows');
  assert.ok(!bindsSpecies(row('rockfish', 'Rockfish and sheephead'), 'sheephead'), 'a fish not listed takes no host row');
  assert.ok(bindsSpecies(season, 'rockfish') && bindsSpecies(row('lingcod', 'Lingcod'), 'lingcod'), 'own rows unchanged');
  const own = row('lingcod', 'Lingcod', {bag_limit: 2});
  assert.deepEqual(everyRowLegal([own], 'lingcod', [DEC, JAN]), {species: 'lingcod', checked: '2026-12-06'}, 'own row alone: open');
  for (const rows of [[own, season], [season, own]]) {
    assert.deepEqual(everyRowLegal(rows, 'lingcod', [DEC, JAN]), {species: 'lingcod', checked: '2026-12-06', double_check: [JAN]});
    assert.deepEqual([...shutDays([[season], rows], REEF_SPECIES, [DEC, JAN])], [JAN], 'both reef fish out in January');
  }
  const closedOwn = row('lingcod', 'Lingcod', {bag_limit: 0});
  assert.deepEqual(everyRowLegal([closedOwn, season], 'lingcod', [DEC]).double_check, [DEC], 'a named open row never makes a closed day open');
});

dbTest('the gates\' read adds only the host rows naming the fish; every other fish reads as lookupRules does', async t => {
  const db = seeded(t);
  const args = speciesKey => ({region: 'morro-bay', speciesKey, now: NOW});
  for (const species of ['rockfish', 'sheephead', 'surfperch']) assert.deepEqual(await lookupGateRules(db, args(species)), await lookupRules(db, args(species)), species);
  for (const species of NAMED) {
    const own = await lookupRules(db, args(species)), gate = await lookupGateRules(db, args(species));
    assert.deepEqual(gate.slice(0, own.length), own, `${species}: its own rows first, unchanged`);
    const added = gate.slice(own.length);
    assert.ok(added.length > 0 && added.every(r => r.species_key === 'rockfish' && bindsSpecies(r, species)), species);
    assert.ok(added.some(r => r.season_open === '04-01'), `${species}: the central boat season row`);
  }
});
