// Wave 2 rm (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice rm): the Fish Brain rules gate reads only the rows
// for the trip's way of fishing. The rules table names a row's ways in its area notes ("Mode: boat.", "Mode: shore,
// pier."); a kayak is boat-based. Contracts: (1) on the real dataset seeded as the deploy seeds it, with every central row
// approved, a January day in the central boat closure reads rockfish open from shore and pier and never open from a boat
// or kayak; boat sheephead reads closed before March 1 while shore sheephead reads open; a December day reads the same for
// every way; a read with no way is unchanged (double-check in January); (2) the spot and week producers pass the trip's
// way: with the central rockfish and lingcod rows narrowed to shore and pier, a Port San Luis boat or kayak answer is
// cannot-recommend on the rules while a rocky-shore rockfish answer never names them; (3) the evaluator takes its own
// way's entry, in either order, and an entry with no way serves every trip; (4) a row with no mode, "Mode: all" or a word
// the gate does not know still binds every way. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
// The worker build injects the region manifests (server/globals.d.ts); lookupRules reads morro-bay's jurisdiction from them.
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // the served modules read the pinned 12-10 replay
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const importer = await import('../scripts/advisor/import-rules.mjs');
const {appliesTo, everyRowLegal} = await import('../server/advisor/score/legal.ts');
const wk = await import('../server/advisor/fish-brain-week.ts');
const {fishBrainSpotCard, SPOT_PLACES, SPOT_PRESETS} = await import('../server/advisor/fish-brain-spot-card.ts');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NOW = Date.parse('2026-12-10T16:00:00Z');
const seeded = t => {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
  sql.exec(`UPDATE advisor_rules SET status='active' WHERE jurisdiction='california-central'`);
  return {db, sql};
};
const RULES_MISSING = /no rockfish or lingcod rule confirmed open on 2026-12-\d\d in the rules table/;

dbTest('a January day in the central boat closure: rockfish open from shore and pier, never from a boat or kayak', async t => {
  const {db} = seeded(t);
  const jan = '2027-01-15', dec = '2026-12-14';
  const at = async (species, date, mode) => (await wk.weekRules(db, 'morro-bay', [species], [date], NOW, mode))[0];
  for (const mode of ['shore', 'pier']) {
    assert.deepEqual(await at('rockfish', jan, mode), {species: 'rockfish', checked: '2026-12-06', mode}, mode);
    assert.deepEqual(await at('sheephead', jan, mode), {species: 'sheephead', checked: '2026-12-06', mode}, mode);
  }
  for (const mode of ['boat', 'kayak']) {
    // The boat closure row carries its window only in words, so it reads open beside the April-December row: double-check.
    assert.deepEqual(await at('rockfish', jan, mode), {species: 'rockfish', checked: '2026-12-06', double_check: [jan], mode: 'boat'}, mode);
    assert.deepEqual(await at('sheephead', jan, mode), {species: 'sheephead', checked: '2026-12-06', closed: [jan], mode: 'boat'}, mode);
  }
  for (const mode of ['shore', 'pier', 'boat', 'kayak']) for (const species of ['rockfish', 'sheephead']) {
    const {mode: _way, ...legal} = await at(species, dec, mode);
    assert.deepEqual(legal, {species, checked: '2026-12-06'}, `${species} ${mode} in December`);
  }
  // Either side of the closure's first day: Dec 31 reads open for every way; Jan 1 is shore and pier only.
  for (const mode of ['shore', 'pier', 'boat', 'kayak']) {
    assert.equal((await at('rockfish', '2026-12-31', mode)).double_check, undefined, `${mode} Dec 31`);
    assert.equal((await at('rockfish', '2027-01-01', mode)).double_check?.[0], mode === 'boat' || mode === 'kayak' ? '2027-01-01' : undefined, `${mode} Jan 1`);
  }
  // No way given: every row, as before.
  assert.deepEqual(await at('rockfish', jan), {species: 'rockfish', checked: '2026-12-06', double_check: [jan]});
  assert.deepEqual(await at('sheephead', jan), {species: 'sheephead', checked: '2026-12-06', double_check: [jan]});
});

dbTest('the spot and week answers read the rows for their own way of fishing', async t => {
  const {db, sql} = seeded(t);
  const rock = SPOT_PLACES.find(p => p.kind === 'shore' && p.fish?.includes('nearshore rockfish'));
  const asks = [['port-san-luis-launch', undefined, {}], ['port-san-luis-launch', 'kayak', {}], [rock.id, undefined, {target: 'nearshore rockfish'}]];
  const answers = async () => {
    const out = [];
    for (const [place, mode, set] of asks) {
      const spot = (await fishBrainSpotCard(db, NOW, place, mode, set)).answers[0].result;
      const week = await wk.fishBrainWeekCard(db, NOW, wk.readWeekAsk({place, ...(mode ? {mode} : {}), ...set}));
      out.push({spot, week: week.days.filter(d => d.result).map(d => d.result)});
    }
    return out;
  };
  const before = await answers();
  for (const {spot, week} of before) for (const r of [spot, ...week]) assert.doesNotMatch(r.reasons.join(' | '), RULES_MISSING, 'every row approved');
  sql.exec(`UPDATE advisor_rules SET area_notes='Mode: shore, pier.' WHERE jurisdiction='california-central' AND species_key IN ('rockfish','lingcod')`);
  const [boat, kayak, shore] = await answers();
  for (const [name, {spot, week}] of [['boat', boat], ['kayak', kayak]]) {
    assert.ok(week.length > 0, name);
    for (const r of [spot, ...week]) {
      assert.equal(r.decision, 'cannot-recommend', `${name} ${r.date}`);
      assert.match(r.reasons[0], RULES_MISSING, `${name} ${r.date}`);
    }
  }
  assert.ok(shore.week.length > 0);
  for (const r of [shore.spot, ...shore.week]) assert.doesNotMatch(r.reasons.join(' | '), RULES_MISSING, `shore ${r.date}`);
  assert.deepEqual(shore, before[2], 'the shore answers are unchanged');
});

test('the evaluator takes its own way\'s entry in either order; an entry with no way serves every trip', () => {
  const skiff = SPOT_PRESETS.find(p => p.request.mode === 'boat').request;
  const kayak = SPOT_PRESETS.find(p => p.request.mode === 'kayak').request;
  const entries = (mode, extra) => ['rockfish', 'lingcod'].map(species => ({species, ...(mode ? {mode} : {}), checked: '2026-12-09', ...extra}));
  const closed = {closed: [DAY.date]};
  const ask = (req, rules) => evaluateSpot(req, {index: INDEX, day: DAY, rules});
  for (const req of [skiff, kayak]) {
    const shoreOpen = [...entries('shore', {}), ...entries('pier', {}), ...entries('boat', closed)];
    for (const rules of [shoreOpen, [...shoreOpen].reverse()]) {
      const r = ask(req, rules);
      assert.equal(r.decision, 'do-not-target', req.mode);
      assert.match(r.reasons[0], /rockfish and lingcod closed on 2026-12-1\d in the rules table/);
    }
    const boatOpen = [...entries('shore', closed), ...entries('boat', {})];
    for (const rules of [boatOpen, [...boatOpen].reverse()]) assert.notEqual(ask(req, rules).decision, 'do-not-target', req.mode);
    assert.equal(ask(req, entries(undefined, closed)).decision, 'do-not-target', `${req.mode}: an entry with no way`);
    // An entry with no way beside one for this way: this way's entry decides, in either order.
    const mixed = [...entries(undefined, closed), ...entries('boat', {})];
    for (const rules of [mixed, [...mixed].reverse()]) assert.notEqual(ask(req, rules).decision, 'do-not-target', `${req.mode}: own way first`);
    const mixedClosed = [...entries(undefined, {}), ...entries('boat', closed)];
    for (const rules of [mixedClosed, [...mixedClosed].reverse()]) assert.equal(ask(req, rules).decision, 'do-not-target', `${req.mode}: own way closed`);
    // An entry for another way only: no rule for this trip, a missing check.
    assert.match(ask(req, entries('shore', {})).reasons[0], RULES_MISSING, `${req.mode}: shore entries only`);
  }
});

test('a row binds every way unless its "Mode:" names only other known ways', () => {
  const row = area_notes => ({area_notes});
  const ways = notes => ['shore', 'pier', 'boat'].filter(m => appliesTo(row(notes), m));
  assert.deepEqual(ways('Central Groundfish Management Area Mode: boat. Closed window: 01-01 to 03-31.'), ['boat']);
  assert.deepEqual(ways('Mode: shore, pier. Shore-based = beaches, banks, piers'), ['shore', 'pier']);
  assert.deepEqual(ways('Statewide Mode: shore, pier, dive_spear.'), ['shore', 'pier']);
  assert.deepEqual(ways('Mode: dive_spear. Divers may enter from shore or from a boat'), []);
  assert.deepEqual(ways('Statewide Mode: all. Applies in all five GMAs'), ['shore', 'pier', 'boat']);
  assert.deepEqual(ways('Statewide Mode: boat, shore, pier.'), ['shore', 'pier', 'boat']);
  assert.deepEqual(ways(null), ['shore', 'pier', 'boat'], 'no notes');
  assert.deepEqual(ways('Season: 01-01 to 12-31'), ['shore', 'pier', 'boat'], 'no mode');
  assert.deepEqual(ways('Mode: boat, float_tube.'), ['shore', 'pier', 'boat'], 'a word the gate does not know');
  assert.deepEqual(ways('Mode: boat and kayak only'), ['shore', 'pier', 'boat'], 'not the table\'s "Mode: a, b." list');
  // Through everyRowLegal: a boat row in review leaves shore open and boat to double-check; no way reads every row.
  const rule = (notes, extra) => ({species_key: 'rockfish', species_label: notes, applies_as: 'species', stale: false, review_due: '2027-03-01',
    reviewed_at: '2026-12-09T00:00:00.000Z', season_open: null, season_close: null, bag_limit: 10, area_notes: notes, ...extra});
  const rows = [rule('Mode: boat.', {stale: true}), rule('Mode: shore, pier.'), rule('Mode: all.')];
  const dates = ['2026-12-11'];
  for (const order of [rows, [...rows].reverse()]) {
    assert.deepEqual(everyRowLegal(order, 'rockfish', dates, 'shore'), {species: 'rockfish', checked: '2026-12-09'});
    assert.deepEqual(everyRowLegal(order, 'rockfish', dates, 'boat'), {species: 'rockfish', checked: '2026-12-09', double_check: dates});
    assert.deepEqual(everyRowLegal(order, 'rockfish', dates), {species: 'rockfish', checked: '2026-12-09', double_check: dates});
  }
  // Every row for other ways only: no row for this way, a double-check with no review day.
  assert.deepEqual(everyRowLegal([rule('Mode: boat.')], 'rockfish', dates, 'pier'), {species: 'rockfish', checked: null, double_check: dates});
});
