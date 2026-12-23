// AGE-7408: what a Dungeness reply says about limits and traps. Mendocino had no crab row with a limit, and the rows
// that did listed "crab traps (incl. loop traps)" and then banned crab traps, which read as a loop trap ban.
// San Francisco has no limit row on purpose: its area has two closing dates (Mendocino waters south of Point Arena).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const PORTS = {'california-northern': 'crescent-city', 'california-mendocino': 'fort-bragg-point-arena',
  'california-central': 'morro-bay', 'california-southern': 'southern-california'};
// Both sides of Point Arguello, and San Francisco's two sides of the Mendocino/Sonoma line (Point Arena is in Mendocino).
const ARGUELLO = ['morro-bay', 'point-arguello-conception', 'southern-california'];
const SAN_FRANCISCO = ['point-arena-bodega', 'bodega-point-reyes'];
globalThis.REGIONS = Object.fromEntries([...Object.values(PORTS), ...ARGUELLO, ...SAN_FRANCISCO].map(id => [id, read(`../regions/${id}/region.json`)]));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {TOOL_BY_NAME} = await import('../server/advisor/tools/index.ts');
const NOW = Date.parse('2026-12-22T20:00:00Z');

test('each crab reply states the limit and size and never reads as a loop trap ban', {skip: sqliteUnavailable ?? false}, async t => {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active'").run();
  for (const [area, region] of Object.entries(PORTS)) {
    const {result} = await TOOL_BY_NAME.get('get_rules').run({region, species_key: 'dungeness', date: '2026-12-23'},
      {db, now: NOW, contact: {home_port: region}, settings: {}});
    const limit = result.rules.find(r => r.bag_limit === 10);
    assert.ok(limit, `${area}: a row with the daily limit`);
    assert.equal(limit.size_min_in, 5.75, area);
    assert.equal(limit.season_close, ['california-northern', 'california-mendocino'].includes(area) ? '2027-07-30' : '2027-06-30', area);
    const said = result.rules.flatMap(r => [r.bag_notes, r.gear_notes]).filter(Boolean).join(' ');
    assert.doesNotMatch(said, /incl\. loop traps/, area);
    assert.match(limit.gear_notes, /No crab traps [^;]*until 8:01 a\.m\. Jan 2, 2027; hoop nets and hands allowed, loop traps only north of Point Arguello/, area);
  }
});

async function asked(t) {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active'").run();
  return async (region, date) => (await TOOL_BY_NAME.get('get_rules').run({region, species_key: 'dungeness', date},
    {db, now: NOW, contact: {home_port: region}, settings: {}})).result.rules;
}

test('no reply allows loop traps without saying they stop at Point Arguello', {skip: sqliteUnavailable ?? false}, async t => {
  const ask = await asked(t);
  for (const region of ARGUELLO) {
    const notes = (await ask(region, '2026-12-23')).flatMap(r => [r.bag_notes, r.gear_notes, r.area_notes]).filter(n => /loop traps/i.test(n ?? ''));
    assert.ok(notes.length, `${region}: traps are spoken of`);
    for (const note of notes) assert.match(note, /Point Arguello/, `${region}: ${note}`);
  }
});

test('neither side of the county line in the San Francisco area is given June 30 for all of it', {skip: sqliteUnavailable ?? false}, async t => {
  const ask = await asked(t);
  for (const region of SAN_FRANCISCO)
    for (const date of ['2026-12-23', '2027-07-15']) {
      const rules = await ask(region, date);
      assert.ok(rules.length, `${region} ${date}`);
      assert.deepEqual(rules.filter(r => r.season_close === '2027-06-30'), [], `${region} ${date}`);
    }
});
