// AGE-915 (Duet task Grahammmm/duet-hermes#253): final 2027 changes that the 2026 rules table states only in words, read from
// the Duet QA (duet-hermes results/250, sources read 2026-12-20). None changes a limit, bound or season the readers compute
// with: white seabass loses the alternate length from Jan 1, 2027; the ocean crab trap ban ends 8:01 a.m. Jan 2, 2027; and
// yelloweye and cowcod stay limit zero (federal waters allow 1 in December 2027 only, state waters not yet). Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const READER_REGIONS = ['crescent-city', 'morro-bay', 'southern-california'];
globalThis.REGIONS ??= {};
for (const id of READER_REGIONS) globalThis.REGIONS[id] ??= read(`../regions/${id}/region.json`);
globalThis.DEPLOYMENT ??= read('../deployments/production.json');
globalThis.SHELLS ??= {'/': '/index.0123456789.html'};
globalThis.BUILD_ID ??= 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {getRules, fitRules} = await import('../server/advisor/tools/get_rules.ts');
const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const noon = day => Date.parse(`${day}T20:00:00Z`);

const table = JSON.parse(readFileSync(new URL('../catalog/advisor/ca-rules-2026.json', import.meta.url)));
const rows = id => table.filter(r => r.id === id);
const INSEASON = 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason';
const CRAB_SOURCE = /^CDFW Ocean Sport Fishing In-Season Changes: recreational crab trap prohibition ends 8:01 a\.m\. Jan 2, 2027/;

test('white seabass: 28 in TL only from Jan 1, 2027; the alternate length only through 2026; size and bag unchanged', () => {
  const wsb = rows('ca-wsb-white-seabass-statewide-all-2026');
  assert.equal(wsb.length, 5);
  for (const r of wsb) {
    assert.deepEqual([r.size_min_in, r.bag_limit, r.season_open, r.season_close], [28, 3, '01-01', '12-31'], r.jurisdiction);
    // #4677 RETURN 2: the 2027 claim cites the approved 2027 language it rests on, with the day it was read.
    assert.equal(r.source_url, 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=247915&inline', r.jurisdiction);
    assert.match(r.source_name, /^FGC Approved Regulatory Language, Sport Fishing 2026 \(14 CCR 28\.35\(a\), alternate length struck/, r.jurisdiction);
    assert.equal(r.checked, '2026-12-20', r.jurisdiction);
    assert.match(r.bag_notes, /20\.5 in alternate length through Dec 31, 2026 only\. From Jan 1, 2027: 28 in TL only/, r.jurisdiction);
    assert.doesNotMatch(r.bag_notes, /35 in(?! proposal is not adopted)/, 'the 35 in proposal is never a limit');
  }
});

test('crab traps: the ocean trap ban ends 8:01 a.m. Jan 2, 2027; the domoic acid closure is named separately; bounds unchanged', () => {
  const crab = rows('ca-crab-trap-prohibition-zones-1-5-all-2026');
  assert.equal(crab.length, 4);
  for (const r of crab) {
    assert.deepEqual([r.season_open, r.season_close, r.bag_limit], ['2026-11-07', null, null], r.jurisdiction);
    assert.match(r.area_notes, /^Trap ban ends 8:01 a\.m\. Jan 2, 2027/, r.jurisdiction);
    assert.match(r.area_notes, /domoic acid closure from Reading Rock to Cape Mendocino stays/, r.jurisdiction);
    // #4677 RETURN 1: no unconditional prohibition is left: every trap ban sentence carries its Jan 2 end.
    for (const field of ['species_label', 'bag_notes', 'gear_notes']) assert.match(r[field], /until 8:01 a\.m\. Jan 2, 2027/, `${r.jurisdiction} ${field}`);
    assert.doesNotMatch(`${r.bag_notes} ${r.gear_notes}`, /prohibited(?! until)|banned(?! until)/, r.jurisdiction);
    // #4677 RETURN 3: the row cites the Dec 18 in-season notice the Jan 2 end comes from, with the day it was read; the
    // October declaration that began the prohibition stays named in area_notes.
    assert.deepEqual([r.source_url, r.checked], [INSEASON, '2026-12-20'], r.jurisdiction);
    assert.match(r.source_name, /^CDFW Ocean Sport Fishing In-Season Changes: recreational crab trap prohibition ends 8:01 a\.m\. Jan 2, 2027 \(notice of Dec 18, 2026\)$/, r.jurisdiction);
    assert.match(r.area_notes, /The trap prohibition itself: CDFW Director's Declaration .*DocumentID=247860 \(read 2026-12-06\)\.$/, r.jurisdiction);
  }
});

test('yelloweye and cowcod: still limit zero with no bounds (never open); December 2027 named as federal waters only', () => {
  const zero = [...rows('ca-gf-yelloweye-statewide-all-2026'), ...rows('ca-gf-cowcod-statewide-all-2026'), ...rows('ca-gf-cowcod-central-southern-all-2026')];
  assert.ok(zero.length >= 10, `${zero.length} rows`);
  for (const r of zero) {
    assert.deepEqual([r.bag_limit, r.season_open, r.season_close], [0, null, null], `${r.id} ${r.jurisdiction}`);
    assert.match(r.area_notes, /limit zero Jan 1 - Nov 30, 2027 in all waters\. In December 2027 federal waters \(3-200 nm\) allow 1 fish/, r.id);
    assert.match(r.area_notes, /state waters stay limit zero until .*14 CCR 1\.95 is approved, so check rules in December 2027\.$/, r.id);
  }
});

// #4677 RETURN: what the reader actually gets. get_rules clips bag/gear/area notes to 280 characters, and to 100 when the
// result runs long (fitRules); the dated crab facts must survive both, on days either side of the Jan 2 reopening.
function approved(now) {
  const {sql, db} = advisorDatabase();
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
  return {sql, db};
}
const tool = (db, region, species_key, date) =>
  getRules.run({region, species_key, date}, {db, now: noon(date), contact: {home_port: region}, settings: {}});

dbTest('get_rules delivers the crab trap ban end (8:01 a.m. Jan 2, 2027) and the separate domoic acid closure, before and after', async t => {
  const {sql, db} = approved(Date.parse('2026-12-21T18:00:00Z'));
  t.after(() => sql.close());
  for (const region of ['crescent-city', 'morro-bay']) {
    for (const date of ['2026-12-28', '2027-01-01', '2027-01-02', '2027-01-03', '2027-02-15']) {
      const {result} = await tool(db, region, 'dungeness', date);
      const trap = result.rules.find(r => /^Crab trap prohibition/.test(r.label));
      assert.ok(trap, `${region} ${date}: the trap row reaches the reader (${result.rules.map(r => r.label).join(' | ')})`);
      assert.match(trap.label, /until 8:01 a\.m\. Jan 2, 2027/, `${region} ${date}`);
      assert.match(trap.bag_notes, /^Traps banned until 8:01 a\.m\. Jan 2, 2027/, `${region} ${date}`);
      // Notes arrive clipped (280, or 100 when the result runs long): the end date leads area_notes, the separate closure leads gear_notes.
      assert.match(trap.area_notes, /^Trap ban ends 8:01 a\.m\. Jan 2, 2027/, `${region} ${date}`);
      assert.match(trap.gear_notes, /^Separate domoic acid closure, Reading Rock to Cape Mendocino, stays until CDFW lifts it\./, `${region} ${date}`);
      assert.doesNotMatch(JSON.stringify(trap), /Traps prohibited;/, 'no unconditional prohibition reaches the reader');
      // #4677 RETURN 3: the citation the reader gets (source fields are never clipped) is the notice the end comes from.
      assert.deepEqual([trap.source_url, trap.checked], [INSEASON, '2026-12-20'], `${region} ${date}`);
      assert.match(trap.source_name, CRAB_SOURCE, `${region} ${date}`);
      assert.ok(trap.area_notes.length <= 280, 'the 280 clip applied');
    }
  }
  // Under budget pressure (100-character notes) the end date and the separate closure still arrive.
  const rows = await (await import('../server/advisor/answers/rules.ts')).lookupRules(db, {region: 'crescent-city', speciesKey: 'dungeness', now: noon('2027-01-03')});
  const short = fitRules((r, cut) => ({rules: r, cut}), rows, 1500);
  const trap = short.rules.find(r => /^Crab trap prohibition/.test(r.label));
  assert.ok(trap, 'the trap row survives a short budget');
  assert.match(trap.bag_notes, /until 8:01 a\.m\. Jan 2, 2027/, trap.bag_notes);
  assert.match(trap.area_notes, /^Trap ban ends 8:01 a\.m\. Jan 2, 2027/, trap.area_notes);
  assert.match(trap.gear_notes, /domoic acid closure, Reading Rock to Cape Mendocino/, trap.gear_notes);
  assert.ok(trap.area_notes.length <= 100 && trap.gear_notes.length <= 100, 'the short clip applied');
  assert.deepEqual([trap.source_url, trap.checked], [INSEASON, '2026-12-20'], 'the citation survives the short budget');
  assert.match(trap.source_name, CRAB_SOURCE);
  // Import: the dataset row the deploy seeds carries the same citation and check day.
  const seeded = sql.prepare("SELECT DISTINCT source_url, source_name, substr(reviewed_at, 1, 10) AS day FROM advisor_rules WHERE species_label LIKE 'Crab trap prohibition%'").all();
  assert.deepEqual(seeded.map(r => [r.source_url, r.day]), [[INSEASON, '2026-12-20']]);
  assert.match(seeded[0].source_name, CRAB_SOURCE);
});

dbTest('get_rules cites the approved 2027 white seabass language (DocumentID 247915, checked 2026-12-20) through the import', async t => {
  const {sql, db} = approved(Date.parse('2026-12-21T18:00:00Z'));
  t.after(() => sql.close());
  for (const region of READER_REGIONS) {
    for (const date of ['2026-12-28', '2027-01-15']) {
      const {result} = await tool(db, region, 'white-seabass', date);
      // The statewide row (the Southern spring 1-fish sub-rule row is a separate row with its own 2026 source).
      const wsb = result.rules.find(r => r.species_key === 'white-seabass' && r.bag_limit === 3 && r.season_open === '01-01');
      assert.ok(wsb, `${region} ${date}`);
      assert.equal(wsb.source_url, 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=247915&inline', `${region} ${date}`);
      assert.match(wsb.source_name, /FGC Approved Regulatory Language, Sport Fishing 2026/, `${region} ${date}`);
      assert.equal(wsb.checked, '2026-12-20', `${region} ${date}`);
      assert.match(wsb.bag_notes, /From Jan 1, 2027: 28 in TL only/, `${region} ${date}`);
      assert.deepEqual([wsb.size_min_in, wsb.bag_limit], [28, 3]);
    }
  }
});
