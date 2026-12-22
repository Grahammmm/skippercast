// Text Advisor rules table (TA-A0; docs/plans/text-advisor/02-data-model.md §
// advisor_rules, 06 § fish ID step 3, OP-6): the importer
// (scripts/advisor/import-rules.mjs) maps every species in every published
// regulations file to a row and is idempotent; lookupRules returns active and
// review rows (review rows stale), never retired, stale also past review_due,
// group rules for a sub-species; markJurisdictionForReview; the real get_rules
// tool; and the engine's rules guard with a real get_rules call that returned a
// stale row (recorded response: the reply keeps its rule and says
// "double-check"). Offline: real migrations in node:sqlite, a fake Messages API.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json'), 'southern-california': read('../regions/southern-california/region.json'),
  'crescent-city': read('../regions/crescent-city/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {lookupRules, markJurisdictionForReview, isStale, ruleKeys} = await import('../server/advisor/answers/rules.ts');
const {TOOL_BY_NAME} = await import('../server/advisor/tools/index.ts');
const {TOOL_RESULT_MAX} = await import('../server/advisor/tools/tool.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const {runTurn} = await import('../server/advisor/engine.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const T0 = Date.parse('2026-10-04T17:00:00Z');   // Sunday 10:00 in Morro Bay
const DAY = 86400000;

/** Every published regulations file, as the importer finds it (jurisdictions/*.json -> dist/<asset>, plus dist/data/regulations*.json). */
function regulationFiles() {
  const paths = new Set(readdirSync(new URL('../jurisdictions/', import.meta.url)).filter(f => f.endsWith('.json'))
    .map(f => `dist/${read(`../jurisdictions/${f}`).regulations_asset}`));
  for (const f of readdirSync(new URL('../dist/data/', import.meta.url))) if (/^regulations.*\.json$/.test(f)) paths.add(`dist/data/${f}`);
  return [...paths].map(p => ({path: p, data: read(`../${p}`)}));
}

function seeded(now = T0) {
  const {sql, db} = advisorDatabase();
  sql.exec(importer.rulesSql(importer.importRows(now)));
  return {sql, db};
}

// ---- the importer --------------------------------------------------------------------

dbTest('lookalikes never borrow a different species limit, and new rules stay in review', async t => {
  const now = Date.parse('2026-12-12T18:00:00Z');
  const {db, sql} = seeded(now);
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  const tool = TOOL_BY_NAME.get('get_rules');
  for (const [name, key, bag] of [['giant sea bass', 'giant-sea-bass', 0], ['can I keep a giant sea bass?', 'giant-sea-bass', 0],
    ['white croaker', 'white-croaker', 10], ['rock greenling', 'rock-greenling', 10]]) {
    const {result} = await tool.run({region: 'morro-bay', species_key: name}, {db, now, contact: {home_port: 'morro-bay'}, settings: {}});
    assert.equal(result.species_key, key, name);
    assert.equal(result.link, '{{link:rules}}');
    assert.ok(result.rules.length && result.rules.every(r => r.stale && r.species_key === key && r.checked === '2026-12-11'), name);
    assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM advisor_rules WHERE species_key = ? AND bag_limit = ? AND status = ?').get(key, bag, 'review').n, 5);
  }
});

dbTest('Morro Bay get_rules shows dated dataset rows within the tool result limit', async t => {
  const now = Date.parse('2026-12-08T18:00:00Z');
  const {db, sql} = seeded(now);
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  const tool = TOOL_BY_NAME.get('get_rules');
  for (const species_key of ['rockfish', 'lingcod', 'dungeness']) {
    const {result} = await tool.run({region: 'morro-bay', species_key}, {db, now, contact: {home_port: 'morro-bay'}, settings: {}});
    assert.equal(result.region, 'morro-bay');
    assert.ok(JSON.stringify(result).length <= TOOL_RESULT_MAX);
    // Only the dataset, not the published-feed rows stamped Dec 8, carries this date (the crab trap row, the one dataset
    // dungeness row shown, cites the Dec 18 in-season notice read Dec 20: #4677 RETURN 3).
    const day = species_key === 'dungeness' ? '2026-12-20' : '2026-12-06';
    assert.ok(result.rules.some(r => r.species_key === species_key && r.stale && r.checked === day), species_key);
    assert.match(result.note, /double-check/);
  }
});

dbTest('get_rules does not mix Northern and Central/Southern vermilion limits', async t => {
  const now = Date.parse('2026-12-08T18:00:00Z');
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  // Isolate the conflicting species rules so group rows cannot hide a bad row behind the tool cut.
  const dataset = importer.datasetRows(now).filter(r => r.species_key === 'vermilion');
  sql.exec(importer.rulesSql(dataset, {origin: importer.DATASET_ORIGIN}));
  const tool = TOOL_BY_NAME.get('get_rules');
  for (const [region, limit] of [['crescent-city', 4], ['morro-bay', 2], ['southern-california', 2]]) {
    const {result} = await tool.run({region, species_key: 'vermilion'}, {db, now, contact: {home_port: region}, settings: {}});
    assert.equal(result.region, region);
    assert.ok(JSON.stringify(result).length <= TOOL_RESULT_MAX);
    assert.equal(result.rules_not_shown, undefined, region);
    const shown = result.rules.filter(r => r.species_key === 'vermilion' && r.checked === '2026-12-06');
    assert.ok(shown.length > 0, `no dated vermilion rule for ${region}`);
    assert.deepEqual([...new Set(shown.map(r => r.bag_limit))], [limit], region);
  }
});

// AGE-915: from 2027 the federal limit beyond 3 nm is 2 while the table's Northern rows still say 4 (state waters). The
// qualification travels in dated_rules, which the note budget never cuts.
dbTest('get_rules: a Northern vermilion limit of 4 never reaches the model in 2027 without the federal limit of 2', async t => {
  const now = Date.parse('2026-12-22T18:00:00Z');
  const {db, sql} = seeded(now), north = ['trinidad-klamath', 'humboldt-bay-cape-mendocino'];
  for (const id of north) REGIONS[id] = read(`../regions/${id}/region.json`);
  t.after(() => { sql.close(); for (const id of north) delete REGIONS[id]; });
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  const tool = TOOL_BY_NAME.get('get_rules');
  const ask = async (region, species_key, date) => (await tool.run({region, species_key, date}, {db, now, contact: {home_port: region}, settings: {}})).result;
  const federal = r => (r.dated_rules ?? []).filter(d => d.id === 'federal-vermilion-northern-2027');
  for (const region of ['crescent-city', ...north]) for (const species of ['vermilion', 'rockfish']) {
    const result = await ask(region, species, '2027-01-02'), label = `${region} ${species}`;
    assert.ok(JSON.stringify(result).length <= TOOL_RESULT_MAX - 100, label);
    assert.deepEqual(federal(result).map(d => [d.applies, d.status]), [['yes', 'in_force']], label);
    assert.match(federal(result)[0].rule, /Beyond 3 nautical miles.*: 2 vermilion.*never quote 4 for a trip beyond 3/, label);
    assert.ok(result.note.endsWith(DATED_NOTE), label);
  }
  // The real imported rows alone, then crowded into the 100-character notes: their own note loses the 2, the dated rule keeps it.
  sql.exec("DELETE FROM advisor_rules WHERE species_key <> 'vermilion' OR import_origin IS NOT 'ca-rules-2026'");
  const four = async () => {
    const result = await ask('crescent-city', 'vermilion', '2027-01-02');
    assert.equal(federal(result).length, 1);
    const rows = result.rules.filter(r => r.bag_limit === 4);
    assert.ok(rows.length > 0, 'the imported row is shown');
    return rows.map(r => /3 nm: 2 vermilion/.test(r.area_notes));
  };
  assert.deepEqual(await four(), [true, true], 'whole notes');
  const pad = 'Long note. '.repeat(40);
  sql.prepare(`INSERT INTO advisor_rules SELECT 'pad', region, jurisdiction, species_key, 'zz pad', size_min_in, size_max_in, NULL, ?, season_open, season_close,
    depth_limit_ft, ?, ?, source_name, source_url, reviewed_at, review_due, status, updated_by, updated_at, import_origin FROM advisor_rules WHERE jurisdiction = 'california-northern' LIMIT 1`).run(pad, pad, pad);
  assert.ok((await four()).includes(false), 'the short notes drop the federal limit');
  assert.equal(federal(await ask('crescent-city', 'vermilion', '2026-12-31')).length, 0, 'not before January 1');
  assert.equal(federal(await ask('morro-bay', 'vermilion', '2027-01-02')).length, 0, 'south of 40° 10\' the table already says 2');
  assert.equal(federal(await ask('crescent-city', 'lingcod', '2027-01-02')).length, 0, 'only for rockfish');
});

dbTest('get_rules finds the rules-only fish by ordinary name and by key in the imported dataset', async t => {
  const now = Date.parse('2026-12-10T18:00:00Z');
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  // The actual catalog rows (catalog/advisor/ca-rules-2026.json), as the deploy import seeds them.
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  const tool = TOOL_BY_NAME.get('get_rules');
  for (const [species_key, key, region] of [['striped bass', 'striped-bass', 'morro-bay'], ['striped-bass', 'striped-bass', 'morro-bay'],
    ['Stripers', 'striped-bass', 'crescent-city'], ['sanddabs', 'sanddab', 'morro-bay'], ['sanddab', 'sanddab', 'southern-california'],
    ['sculpin', 'scorpionfish', 'southern-california'], ['California scorpionfish', 'scorpionfish', 'southern-california'],
    ['scorpionfish', 'scorpionfish', 'morro-bay'], ['surf perch', 'surfperch', 'morro-bay'], ['surfperch', 'surfperch', 'southern-california'],
    ['abalone', 'abalone', 'crescent-city']]) {
    const {result} = await tool.run({region, species_key}, {db, now, contact: {home_port: region}, settings: {}});
    assert.equal(result.species_key, key, species_key);
    assert.ok(JSON.stringify(result).length <= TOOL_RESULT_MAX);
    assert.ok(result.rules.length > 0 && result.rules.every(r => r.species_key === key && r.stale && r.checked === '2026-12-09'), `${species_key} in ${region}`);
    assert.match(result.note, /^Quote only these rows/);
    assert.equal(result.link, '{{link:rules}}', 'no species page link for a rules-only fish');
  }
  // A different sculpin keeps no row rather than borrowing the scorpionfish rule.
  const {result} = await tool.run({region: 'morro-bay', species_key: 'Pacific staghorn sculpin'}, {db, now, contact: {home_port: 'morro-bay'}, settings: {}});
  assert.deepEqual(result.rules, []);
});

dbTest('lingcod, cabezon and greenlings read the boat season by their own key in the imported dataset (AGE-915 6bbff11c)', async t => {
  const now = Date.parse('2026-12-14T18:00:00Z');
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2099-01-01'");  // approved and in date; trip days on or after the check day (#4545)
  const {everyRowLegal} = await import('../server/advisor/score/legal.ts');
  const word = r => r.closed?.length ? 'closed' : r.double_check?.length ? 'double-check' : 'open';
  // Central has no such row: there get_rules carries the dated central-groundfish-season-2026 rule, and a third row would not fit.
  for (const region of ['crescent-city', 'southern-california']) {
    for (const key of ['lingcod', 'cabezon', 'kelp-greenling', 'rock-greenling']) {
      // Own key only (lookupRules, as get_rules and the chat read it), not the gates' host rows.
      const rows = await lookupRules(db, {region, speciesKey: key, now});
      assert.ok(rows.every(r => r.species_key === key), `${key} ${region}`);
      const on = (date, mode) => word(everyRowLegal(rows, key, [date], mode));
      // #4545 RETURN: a "2026 only." row (rock greenling's statewide row) is no evidence for a 2027 day, so a 2027 day that
      // would read open reads double-check instead, never open on 2026 evidence; the closure is still never open.
      const shore = rows.filter(r => !/Mode: boat\./.test(r.area_notes ?? ''));
      const opens = shore.some(r => /2026 only\./.test(r.area_notes ?? '')) ? 'double-check' : 'open';
      assert.equal(key === 'rock-greenling', opens === 'double-check', key);
      assert.notEqual(on('2027-01-15', 'boat'), 'open', `${key} ${region}: boat in the Jan 1 - Mar 31 closure`);
      assert.equal(on('2027-01-15', 'shore'), opens, `${key} ${region}: shore-based anglers are exempt`);
      assert.equal(on('2026-12-15', 'shore'), 'open', `${key} ${region}: shore in 2026`);
      // Duet #253 (AGE-915): every own-key boat season row is "2026 only." (the 2027 state season is not published and the
      // federal 2027 rule differs), so a 2027 boat day after the closure reads double-check, never the 2026 window as open.
      assert.equal(on('2027-05-15', 'boat'), 'double-check', `${key} ${region}: boat in April-June 2027`);
      assert.equal(on('2027-11-15', 'boat'), 'double-check', `${key} ${region}: boat in November 2027`);
      // Southern Oct 1 - Dec 31, 2026: lingcod outside 50 fathoms only (the label says so); cabezon and greenlings closed.
      if (region === 'southern-california') assert.equal(on('2026-12-15', 'boat') === 'open', key === 'lingcod', `${key} ${region} in December 2026`);
      else assert.equal(on('2026-12-15', 'boat'), 'open', `${key} ${region}: boat in December 2026`);
    }
  }
  // With the published feed too, get_rules shows the season row uncut; the statewide rows still sort first, so the row that
  // fishid and planning quote (pickRule) is unchanged. Morro Bay keeps its two rows within the limit.
  const both = seeded(now);
  t.after(() => both.sql.close());
  both.sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  const tool = TOOL_BY_NAME.get('get_rules');
  const shown = async (region, species_key) => (await tool.run({region, species_key}, {db: both.db, now, contact: {home_port: region}, settings: {}})).result;
  for (const [region, label] of [['crescent-city', 'Lingcod - boat season Apr 1 - Dec 31'],
    ['southern-california', 'Lingcod - boat season Apr 1 - Dec 31 (Jul-Sep shoreward of 50 fm RCA line only, Oct-Dec seaward of it only)']]) {
    const result = await shown(region, 'lingcod');
    assert.equal(result.rules_not_shown, undefined, region);
    assert.deepEqual(result.rules.map(r => r.label), ['Lingcod', 'Lingcod', label], region);
  }
  // #4539 RETURN: the Southern 50 fathom limit is the federal Rockfish Conservation Area boundary line (connected waypoints),
  // not a depth reading. The text get_rules actually returns (notes clipped to 100 or 280 characters) still names that line,
  // the label (never clipped) names the side, and the source link (never clipped) is the CDFW page whose Boundary Line
  // Descriptions section the full note links.
  const BOUNDARY = 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary#boundary-lines';
  const table = JSON.parse(readFileSync(new URL('../catalog/advisor/ca-rules-2026.json', import.meta.url)));
  for (const key of ['lingcod', 'cabezon', 'kelp-greenling', 'rock-greenling']) {
    const result = await shown('southern-california', key);
    assert.equal(result.rules_not_shown, undefined, key);
    const season = result.rules.filter(r => / - boat season /.test(r.label));
    assert.equal(season.length, 1, key);
    const [{label, area_notes, source_url}] = season;
    assert.match(label, key === 'lingcod' ? /Jul-Sep shoreward of 50 fm RCA line only, Oct-Dec seaward of it only/
      : /Jul-Sep shoreward of 50 fm RCA line only; closed Oct-Dec/, key);
    assert.ok(area_notes.endsWith('…') && area_notes.length <= 280, `${key}: the clipped note`);
    assert.match(area_notes, /^Mode: boat\. 50 fathom line = federal Rockfish Conservation Area boundary line\b/, key);
    assert.doesNotMatch(`${label} ${area_notes}`, /(inside|outside) 50 fathoms|50 fathom line is 300 feet/, key);
    assert.equal(source_url, BOUNDARY.split('#')[0], key);
    const row = table.find(r => r.species_label === label);
    assert.ok(row.area_notes.indexOf(`boundary: ${BOUNDARY} `) > 0 && row.area_notes.indexOf(BOUNDARY) + BOUNDARY.length < 278, `${key}: link inside the 280 cut`);
  }
  const central = await shown('morro-bay', 'lingcod');
  assert.equal(central.rules_not_shown, undefined);
  assert.deepEqual(central.rules.map(r => r.label), ['Lingcod', 'Lingcod']);
});

test('the importer reads every regulations file: one per jurisdiction, each species in each file becomes a row', () => {
  const files = regulationFiles();
  assert.equal(files.length, 5, 'central, mendocino, northern, san-francisco, southern');
  const pairs = files.flatMap(f => Object.keys(f.data.species).map(s => `${f.data.jurisdiction_id}:${s}`));
  assert.equal(pairs.length, 46, 'species entries across the five files (7 + 7 + 7 + 6 + 19)');
  const rows = importer.importRows(T0);
  for (const pair of pairs) {
    const [jurisdiction, species] = pair.split(':');
    const row = rows.find(r => r.jurisdiction === jurisdiction && r.file_species === species && r.species_key === importer.speciesKeyFor(species));
    assert.ok(row, pair);
    assert.notEqual(row.species_key, 'other', `${pair} maps to a catalog key`);
  }
  assert.deepEqual(new Set(rows.map(r => r.jurisdiction)), new Set(['california-central', 'california-mendocino', 'california-northern', 'california-san-francisco', 'california-southern']));
});

test('the importer maps names to catalog or species-extra keys; unknown names become "other" with the label kept', () => {
  assert.equal(importer.speciesKeyFor('lingcod'), 'lingcod');
  assert.equal(importer.speciesKeyFor('california-halibut'), 'halibut', 'a same_as_parent synonym is canonicalised');
  assert.equal(importer.speciesKeyFor('vermilion'), 'vermilion');
  assert.equal(importer.speciesKeyFor('greenling'), 'kelp-greenling');
  assert.equal(importer.speciesKeyFor('pacific-halibut'), 'pacific-halibut');
  // TA-A3: quillback is a species-extra key now (it joined the no-retention list), so it maps to itself.
  assert.equal(importer.speciesKeyFor('quillback'), 'quillback');
  assert.equal(importer.speciesKeyFor('sunset'), 'other');
  const central = importer.importRows(T0).filter(r => r.jurisdiction === 'california-central');
  // The rockfish text names its sub-limits and its no-retention species: each gets a row.
  for (const key of ['copper', 'canary', 'vermilion', 'yelloweye', 'quillback', 'cowcod', 'bronzespotted', 'cabezon', 'kelp-greenling']) assert.ok(central.some(r => r.species_key === key), key);
  const others = central.filter(r => r.species_key === 'other').map(r => r.species_label).sort();
  assert.deepEqual(others, ['Sunset rockfish']);
  assert.equal(central.find(r => r.species_key === 'quillback').bag_limit, 0, 'quillback: no retention is a 0 bag');
  assert.equal(central.find(r => r.species_key === 'yelloweye').bag_limit, 0, 'no retention is a 0 bag');
  assert.equal(central.find(r => r.species_key === 'vermilion').bag_limit, 2);
  assert.equal(importer.importRows(T0).find(r => r.jurisdiction === 'california-northern' && r.species_key === 'vermilion').bag_limit, 4, 'the northern file says 4');
});

test('the importer reads sizes, bags, seasons and sources from the file; every row starts in review for 90 days or to the season end', () => {
  const rows = importer.importRows(T0), row = (j, k) => rows.find(r => r.jurisdiction === `california-${j}` && r.species_key === k);
  const ling = row('central', 'lingcod');
  assert.deepEqual([ling.size_min_in, ling.bag_limit, ling.season_open, ling.season_close], [22, 2, '2026-04-01', '2026-12-31']);
  assert.equal(ling.source_name, 'CDFW Central Region rules');
  assert.match(ling.source_url, /^https:\/\/wildlife\.ca\.gov\//);
  assert.equal(row('central', 'dungeness').size_min_in, 5.75);
  assert.equal(row('central', 'dungeness').source_name, 'CDFW crab');
  assert.equal(row('southern', 'lobster').size_min_in, 3.25);
  const closed = row('northern', 'salmon');
  assert.deepEqual([closed.season_open, closed.season_close, closed.bag_limit], [null, null, 0]);
  assert.match(closed.area_notes, /^Closed: /);
  for (const r of rows) {
    assert.equal(r.status, 'review', `${r.jurisdiction}/${r.species_key}`);
    assert.equal(r.region, '*');
    assert.equal(r.reviewed_at, new Date(T0).toISOString());
    assert.ok(r.review_due <= '2027-01-02' && r.review_due >= '2026-10-04', r.review_due);
    assert.ok(r.source_name && /^https:\/\//.test(r.source_url), `${r.jurisdiction}/${r.species_key} has a source`);
  }
  assert.equal(row('central', 'lingcod').review_due, '2026-12-31', 'the season end is sooner than 90 days');
  assert.equal(row('central', 'salmon').review_due, '2027-01-02', 'a season already over: 90 days');
  assert.equal(row('mendocino', 'pacific-halibut').review_due, '2026-11-15');
});

dbTest('the importer SQL is idempotent: twice is the same table; a changed row goes back to review; retired stays retired', () => {
  const {sql} = seeded();
  const snapshot = () => sql.prepare('SELECT * FROM advisor_rules ORDER BY id').all();
  const first = snapshot();
  assert.equal(first.length, importer.importRows(T0).length);
  assert.equal(new Set(first.map(r => r.id)).size, first.length, 'one row per (jurisdiction, region, species_key[, label])');
  sql.exec(importer.rulesSql(importer.importRows(T0 + DAY)));
  assert.deepEqual(snapshot(), first, 'a re-run with the same content changes nothing, not even reviewed_at');
  // An admin approved one row and retired another; the next import keeps both decisions while the content is unchanged.
  const ling = first.find(r => r.jurisdiction === 'california-central' && r.species_key === 'lingcod');
  const cab = first.find(r => r.jurisdiction === 'california-central' && r.species_key === 'cabezon');
  sql.prepare("UPDATE advisor_rules SET status='active' WHERE id=?").run(ling.id);
  sql.prepare("UPDATE advisor_rules SET status='retired' WHERE id=?").run(cab.id);
  sql.exec(importer.rulesSql(importer.importRows(T0 + 2 * DAY)));
  assert.equal(sql.prepare('SELECT status FROM advisor_rules WHERE id=?').get(ling.id).status, 'active');
  // The source file changed: the row is re-imported and needs review again; a retired row stays retired.
  const changed = importer.importRows(T0 + 3 * DAY).map(r => r.id === ling.id || r.id === cab.id ? {...r, bag_notes: r.bag_notes + ' (changed)'} : r);
  sql.exec(importer.rulesSql(changed));
  assert.equal(sql.prepare('SELECT status FROM advisor_rules WHERE id=?').get(ling.id).status, 'review');
  assert.equal(sql.prepare('SELECT status FROM advisor_rules WHERE id=?').get(cab.id).status, 'retired');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM advisor_rules').get().n, first.length);
});

test('the importer prints SQL by default and runs wrangler with --file only on --apply', () => {
  const lines = [], calls = [];
  assert.equal(importer.main([], {log: l => lines.push(l), run: () => { throw Error('no'); }, now: T0}), 0);
  assert.match(lines.join('\n'), /^INSERT INTO advisor_rules\(/);
  assert.equal(importer.main(['--apply'], {log: () => {}, run: (cmd, args) => { calls.push([cmd, args]); return {status: 0}; }, now: T0}), 0);
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /\/scripts\/deploy-tools\/node_modules\/\.bin\/wrangler$/);
  assert.deepEqual(calls[0][1].slice(0, 5), ['d1', 'execute', 'skippercast', '--remote', '--file']);
  assert.ok(calls[0][1][5]);
  assert.throws(() => importer.main(['--force']), /unknown option/);
});

// ---- lookupRules ---------------------------------------------------------------------

test('staleness: review rows are stale; active rows are stale only past review_due', () => {
  assert.equal(isStale({status: 'review', review_due: '2099-01-01'}, '2026-10-04'), true);
  assert.equal(isStale({status: 'active', review_due: '2026-10-04'}, '2026-10-04'), false, 'due today is still current');
  assert.equal(isStale({status: 'active', review_due: '2026-10-03'}, '2026-10-04'), true);
  assert.deepEqual(ruleKeys('vermilion'), {species: ['vermilion'], group: ['rockfish']});
  assert.deepEqual(ruleKeys('reef'), {species: ['lingcod', 'rockfish'], group: []});
  assert.deepEqual(ruleKeys('california-halibut'), {species: ['halibut'], group: []}, 'a synonym is its catalog key');
});

dbTest('lookupRules: the region\'s jurisdiction only; review rows stale; retired never; past review_due stale; a sub-species gets its group', async () => {
  const {sql, db} = seeded();
  const central = await lookupRules(db, {region: 'morro-bay', speciesKey: 'lingcod', now: T0});
  assert.equal(central.length, 1);
  assert.equal(central[0].jurisdiction, 'california-central');
  assert.equal(central[0].stale, true, 'imported rows are in review');
  assert.equal(central[0].source_name, 'CDFW Central Region rules');
  assert.equal(central[0].reviewed_at, new Date(T0).toISOString());
  assert.equal((await lookupRules(db, {region: 'crescent-city', speciesKey: 'lingcod', now: T0}))[0].jurisdiction, 'california-northern');
  assert.deepEqual(await lookupRules(db, {region: 'nowhere', speciesKey: 'lingcod', now: T0}), []);
  // Active: not stale until review_due passes.
  sql.prepare("UPDATE advisor_rules SET status='active' WHERE jurisdiction='california-central' AND species_key='lingcod'").run();
  assert.equal((await lookupRules(db, {region: 'morro-bay', speciesKey: 'lingcod', now: T0}))[0].stale, false);
  assert.equal((await lookupRules(db, {region: 'morro-bay', speciesKey: 'lingcod', now: Date.parse('2027-01-01T20:00:00Z')}))[0].stale, true, 'past review_due');
  // Retired rows never come back.
  sql.prepare("UPDATE advisor_rules SET status='retired' WHERE jurisdiction='california-central' AND species_key='lingcod'").run();
  assert.deepEqual(await lookupRules(db, {region: 'morro-bay', speciesKey: 'lingcod', now: T0}), []);
  // A vermilion question gets the vermilion row and the rockfish group's row.
  const verm = await lookupRules(db, {region: 'morro-bay', speciesKey: 'vermilion', now: T0});
  assert.deepEqual(verm.map(r => [r.species_key, r.applies_as]), [['rockfish', 'group'], ['vermilion', 'species']]);
  // A region-specific row comes before the jurisdiction's.
  sql.prepare(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES('local1','morro-bay','california-central','halibut','California halibut',3,'CDFW test page','https://wildlife.ca.gov/x','2026-10-01T00:00:00Z','2026-12-01','active','admin','2026-10-01T00:00:00Z')`).run();
  const halibut = await lookupRules(db, {region: 'morro-bay', speciesKey: 'halibut', now: T0});
  assert.deepEqual(halibut.map(r => [r.region, r.stale]), [['morro-bay', false], ['*', true]]);
  assert.ok(!('id' in halibut[0]) && !('updated_by' in halibut[0]));
});

dbTest('markJurisdictionForReview puts every active row of one jurisdiction back into review', async () => {
  const {sql, db} = seeded();
  sql.exec("UPDATE advisor_rules SET status='active'");
  assert.equal(await markJurisdictionForReview(db, 'california-central', T0), sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE jurisdiction='california-central'").get().n);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE jurisdiction='california-central' AND status<>'review'").get().n, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE jurisdiction<>'california-central' AND status<>'active'").get().n, 0);
  assert.equal(sql.prepare("SELECT updated_by FROM advisor_rules WHERE jurisdiction='california-central' LIMIT 1").get().updated_by, 'rule-watch');
  assert.equal(await markJurisdictionForReview(db, 'california-central', T0), 0, 'nothing active is left');
});

// ---- the get_rules tool --------------------------------------------------------------

const ctx = (db, contact = {}) => ({env: {}, contact: {id: 'c1', role: 'angler', home_port: 'morro-bay', ...contact}, message: {id: 'm1'}, deps: {}, db,
  language: 'en', settings: advisorSettings({}), now: T0});

dbTest('get_rules: the table for the contact region, with source, checked date and stale; never a retired row', async () => {
  const {sql, db} = seeded();
  const tool = TOOL_BY_NAME.get('get_rules');
  const out = await tool.run({species_key: 'Lingcod'}, ctx(db));
  assert.equal(out.actions, undefined);
  assert.equal(out.result.region, 'morro-bay');
  assert.equal(out.result.rules.length, 1);
  assert.deepEqual([out.result.rules[0].size_min_in, out.result.rules[0].bag_limit, out.result.rules[0].stale, out.result.rules[0].checked], [22, 2, true, '2026-10-04']);
  assert.equal(out.result.rules[0].source_name, 'CDFW Central Region rules');
  assert.equal(out.result.any_stale, true);
  assert.equal(out.result.link, '{{link:rules:lingcod}}');
  // Another region by id; an unknown region falls back to the contact's.
  assert.equal((await tool.run({species_key: 'sheephead', region: 'southern-california'}, ctx(db))).result.rules[0].jurisdiction, undefined, 'internal columns stay out');
  assert.equal((await tool.run({species_key: 'sheephead', region: 'southern-california'}, ctx(db))).result.rules[0].bag_limit, 2);
  assert.equal((await tool.run({species_key: 'lingcod', region: 'atlantis'}, ctx(db))).result.region, 'morro-bay');
  sql.exec("UPDATE advisor_rules SET status='retired' WHERE species_key='lingcod'");
  const none = await tool.run({species_key: 'lingcod'}, ctx(db));
  assert.deepEqual(none.result.rules, []);
  assert.match(none.result.note, /check the current CDFW rules/);
  assert.ok(!JSON.stringify(none.result).includes('"unavailable"'), 'an empty answer is a real answer');
});

// ---- dated rules (slice 6b): a rule that ends on its own date ------------------------

const {datedRules, DATED_RULES} = await import('../server/advisor/answers/dated-rules.ts');
const {DATED_NOTE} = await import('../server/advisor/tools/get_rules.ts');
const SHARK = DATED_RULES.find(e => e.id === 'white-shark-shore-gear-2026');
const SEASON = DATED_RULES.find(e => e.id === 'central-groundfish-season-2026');
/** The dated rules a Morro Bay lingcod/rockfish question gets on a day: the shark rule, plus the season from its say_from. */
const morroDated = (date, status) => date >= SEASON.say_from ? [[status, SHARK.rule], [status, SEASON.rule]] : [[status, SHARK.rule]];

test('dated rules: the 2026 shore-gear rule is in force south of Pigeon Point through 2026-12-31, then "check CDFW", never allowed', () => {
  assert.ok(SHARK, 'the catalog carries the shore-gear rule');
  assert.deepEqual([SHARK.valid_from, SHARK.valid_through, SHARK.status], ['2026-07-03', '2026-12-31', 'review']);
  assert.match(SHARK.source_url, /^https:\/\/fgc\.ca\.gov\//);
  const on = d => datedRules('morro-bay', d).map(r => [r.id, r.applies, r.status, r.review_required]);
  assert.deepEqual(on('2026-11-28'), [['white-shark-shore-gear-2026', 'yes', 'in_force', true]]);
  assert.deepEqual(on('2026-12-31'), [['white-shark-shore-gear-2026', 'yes', 'in_force', true]], 'the last day is still in force');
  assert.deepEqual(on('2027-01-01'), [['white-shark-shore-gear-2026', 'yes', 'check_cdfw', true]], 'after its date: may have ended or been extended');
  assert.deepEqual(on('2026-07-02'), [], 'not yet in force');
  assert.deepEqual(on('2026-07-03').map(r => r[2]), ['in_force']);
  assert.deepEqual(datedRules('southern-california', '2026-11-28').map(r => r.applies), ['yes']);
  assert.deepEqual(datedRules('crescent-city', '2026-11-28'), [], 'north of Pigeon Point: not mentioned');
  for (const bad of ['2026-11-31', 'Saturday', '', null]) assert.deepEqual(datedRules('morro-bay', bad), [], `${bad}: not a real day`);
  assert.deepEqual(datedRules('atlantis', '2026-11-28'), [], 'unknown region');
  const r = datedRules('morro-bay', '2026-11-28')[0];
  assert.equal(r.valid_through, '2026-12-31');
  assert.equal(r.rule, SHARK.rule, 'the approved wording passes through unchanged');
  // FGC lists the extension's end as April 1, 2026, before its start: no end date is stated as confirmed (AGE-915).
  assert.match(r.extension, /end date is not confirmed.*check CDFW/);
  assert.doesNotMatch(r.extension, /2027/);
});

test('dated rules: the shore-gear rule keeps the approved wording of 14 CCR 28.65(c) (mean high tide line, man-made structures)', () => {
  // Approved emergency regulatory language (nrm.dfg.ca.gov DocumentID=246749), section 28.65(c), read 2026-11-28.
  for (const words of [
    "South of Pigeon Point (San Mateo County, 37° 11' N. lat.)",
    'when angling from shore (including beaches, banks, piers, jetties, breakwaters, docks, and other man-made structures connected to the shore)',
    'or within 1,000 yards of the mean high tide line',
    'The use of wire or metallic lines or leaders.',
    'The use of hooks greater than one and one-half inches at the widest inside measurement.',
  ]) assert.ok(SHARK.rule.includes(words), words);
  assert.doesNotMatch(SHARK.rule, /yd of shore|from shore or within/, 'not the paraphrase: the distance is from the mean high tide line');
  assert.match(SHARK.rule_wording, /^Verbatim .*28\.65\(c\): https:\/\/nrm\.dfg\.ca\.gov\/FileHandler\.ashx\?DocumentID=246749/);
});

test('dated rules: scope by the line (wholly south yes, crossing may, wholly north none), state, and an unreadable end date', () => {
  const entry = over => [{...SHARK, ...over}];
  // morro-bay bounds run 34.95 .. 35.85 N.
  assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({south_of_lat: 35.85})).map(r => r.applies), ['yes'], 'north edge on the line');
  assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({south_of_lat: 35.5})).map(r => r.applies), ['may'], 'the line crosses it');
  assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({south_of_lat: 34.95})), [], 'south edge on the line: other side');
  assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({jurisdiction: 'oregon'})), [], 'another state');
  for (const end of ['2026-13-01', '', null]) {
    assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({valid_through: end})).map(r => r.status), ['check_cdfw'], `end ${end}: never in force`);
  }
  assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({valid_from: 'soon'})), [], 'an unreadable start is never stated');
  assert.equal(datedRules('morro-bay', '2026-11-28', entry({status: 'active'}))[0].review_required, false);
  const saved = globalThis.REGIONS['morro-bay'];
  globalThis.REGIONS['morro-bay'] = {...saved, bounds: undefined};
  try { assert.deepEqual(datedRules('morro-bay', '2026-11-28').map(r => r.applies), ['may'], 'no bounds: may apply'); }
  finally { globalThis.REGIONS['morro-bay'] = saved; }
});

test('dated rules: the Central groundfish season is dated (2026-12-31, then check CDFW), cites the booklet, and names 2027 as pending, never a limit', () => {
  assert.ok(SEASON, 'the catalog carries the Central season');
  assert.deepEqual([SEASON.valid_from, SEASON.say_from, SEASON.valid_through, SEASON.status], ['2026-07-17', '2026-12-01', '2026-12-31', 'review']);
  assert.equal(SEASON.source_url, 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=239985');
  assert.match(SEASON.rule_wording, /^Summary, not verbatim, of Title 14 CCR section 27\.40/);
  for (const words of ['closed Jan 1-Mar 31', 'open Apr 1-Dec 31, any depth']) assert.ok(SEASON.rule.includes(words), words);
  assert.match(SEASON.extension, /FR 2026-24262\) starts 2027-01-01/);
  assert.match(SEASON.extension, /No 2027 season, depth or limit reviewed yet\.$/);
  assert.doesNotMatch(SEASON.extension, /\d+ (fish|in\b|inches|fathoms|ft)/, 'no 2027 number');
  const on = (d, sp) => datedRules('morro-bay', d, undefined, sp).map(r => [r.id, r.applies, r.status]);
  const shark = ['white-shark-shore-gear-2026', 'yes', 'in_force'];
  // B05: Dec 25 rockfish -> the season in force through 2026-12-31 with what comes next.
  assert.deepEqual(on('2026-12-25', 'rockfish'), [shark, ['central-groundfish-season-2026', 'yes', 'in_force']]);
  assert.match(datedRules('morro-bay', '2026-12-25', undefined, 'rockfish')[1].extension, /2027 not final/);
  // L10: a 2027 day -> check CDFW, never "allowed now".
  assert.deepEqual(on('2027-01-02', 'rockfish')[1], ['central-groundfish-season-2026', 'yes', 'check_cdfw']);
  for (const sp of ['lingcod', 'cabezon', 'kelp-greenling', 'vermilion', 'yelloweye']) assert.equal(on('2026-12-25', sp).length, 2, `${sp}: a groundfish (sub-)species`);
  for (const sp of ['halibut', 'california-halibut', 'salmon', 'surfperch', '', null, undefined]) assert.deepEqual(on('2026-12-25', sp), [shark], `${sp}: not a groundfish or none asked`);
  assert.deepEqual(on('2026-11-30', 'rockfish'), [shark], 'before say_from the table rows carry the season');
  assert.deepEqual(on('2026-12-01', 'rockfish').length, 2, 'from say_from');
  assert.deepEqual(datedRules('crescent-city', '2026-12-25', undefined, 'rockfish'), [], 'north of the Central Area');
});

test('dated rules: a band (north_of_lat) is wholly inside yes, crossing either line may, wholly outside none; say_from hides only before it', () => {
  const entry = over => [{...SEASON, say_from: undefined, ...over}];
  const applies = over => datedRules('morro-bay', '2026-11-28', entry(over), 'rockfish').map(r => r.applies);
  // morro-bay bounds run 34.95 .. 35.85 N.
  assert.deepEqual(applies({south_of_lat: 36, north_of_lat: 34.95}), ['yes'], 'south edge on the floor: inside');
  assert.deepEqual(applies({south_of_lat: 36, north_of_lat: 35.2}), ['may'], 'the floor crosses it');
  assert.deepEqual(applies({south_of_lat: 35.5, north_of_lat: 34}), ['may'], 'the ceiling crosses it');
  assert.deepEqual(applies({south_of_lat: 37, north_of_lat: 35.85}), [], 'north edge on the floor: wholly south of the band');
  assert.deepEqual(applies({south_of_lat: 34.95, north_of_lat: 34}), [], 'south edge on the ceiling: wholly north of the band');
  assert.deepEqual(applies({north_of_lat: 'x'}), ['yes'], 'an unreadable floor is a plain line');
  assert.deepEqual(applies({say_from: '2026-12-01'}), [], 'before say_from');
  for (const bad of ['soon', '2026-02-30', '']) assert.deepEqual(applies({say_from: bad}), ['yes'], `say_from ${bad}: never hides the rule`);
  assert.deepEqual(applies({species: []}), [], 'an empty species list is said for no fish');
});

// #3950 RETURN 1: the season sentence is the boat-based season; it carries the 27.20(b)(1)(C)-(D) shore and diving
// exceptions and the 28.55(b)(1) zero-limit rockfish itself (the table rows may not survive the tool budget), and a
// zero-limit species never gets the "open April 1" sentence.
const ZERO = ['yelloweye', 'cowcod', 'quillback', 'bronzespotted'];
test('dated rules: the Central season is boat-based, says shore + diving are year-round, and never opens a zero-limit rockfish', () => {
  for (const words of ['groundfish from a boat or kayak: closed', 'Open all year from shore (no boat or watercraft may help take, carry or keep fish)',
    'and to spearfishing per 28.90 (in a boat closure only spear gear aboard)',
    'Never open, limit zero: yelloweye, cowcod, quillback, bronzespotted']) assert.ok(SEASON.rule.includes(words), words);
  // #3950 RETURN 2 (CDFW Groundfish Summary fn 2, 27.20(b)(1)(C)-(D)): the shore exception forbids any vessel or watercraft
  // assisting; the diving exception is spearfishing as 28.90 authorizes, and "only spear gear aboard" binds only while
  // boat-based fishing is closed - never stated as a year-round condition of diving.
  assert.doesNotMatch(SEASON.rule, /diving \(only spear gear aboard\)|From shore \(no boat\)/, 'not the returned wording');
  assert.match(SEASON.rule, /\(in a boat closure only spear gear aboard\)/);
  assert.match(SEASON.rule_wording, /27\.20\(b\)\(1\)\(C\)-\(D\)/);
  assert.match(SEASON.rule_wording, /28\.55\(b\)\(1\) \(bronzespotted, cowcod, quillback and yelloweye rockfish: limit zero\)/);
  assert.deepEqual([...SEASON.excluded.species].sort(), [...ZERO].sort());
  assert.doesNotMatch(SEASON.excluded.rule, /open (Apr|all year)|year-round/i, 'the zero-limit sentence names no opening');
  for (const day of ['2026-12-25', '2027-01-02']) {
    for (const sp of ZERO) {
      const got = datedRules('morro-bay', day, undefined, sp).find(r => r.id === SEASON.id);
      assert.equal(got?.rule, SEASON.excluded.rule, `${sp} ${day}: only the zero-limit sentence`);
    }
    for (const sp of ['rockfish', 'vermilion', 'lingcod', 'cabezon', 'kelp-greenling']) {
      assert.equal(datedRules('morro-bay', day, undefined, sp).find(r => r.id === SEASON.id)?.rule, SEASON.rule, `${sp} ${day}: the season sentence`);
    }
  }
  // Fail closed: an excluded species with no readable sentence gets no season entry at all (never the season sentence).
  for (const bad of [undefined, '', '  ', 7]) {
    const entries = [{...SEASON, say_from: undefined, excluded: {species: ZERO, rule: bad}}];
    assert.deepEqual(datedRules('morro-bay', '2026-12-25', entries, 'yelloweye'), [], `excluded.rule ${JSON.stringify(bad)}`);
    assert.equal(datedRules('morro-bay', '2026-12-25', entries, 'vermilion')[0].rule, SEASON.rule, 'others keep the season');
  }
});

dbTest('get_rules: dated rules for the trip day come before the table rows, with how to say them; none north of the line', async () => {
  const {db} = seeded();
  const tool = TOOL_BY_NAME.get('get_rules');
  const today = await tool.run({species_key: 'lingcod'}, ctx(db));
  assert.equal(today.result.day, '2026-10-04', 'no date: today in the region');
  assert.deepEqual(today.result.dated_rules.map(r => [r.id, r.status]), [['white-shark-shore-gear-2026', 'in_force']]);
  const keys = Object.keys(today.result);
  assert.ok(keys.indexOf('dated_rules') < keys.indexOf('rules'), 'a long result never cuts the dated rule off');
  assert.ok(today.result.note.includes(DATED_NOTE));
  assert.match(DATED_NOTE, /never say it is allowed now/);
  const later = await tool.run({species_key: 'lingcod', date: '2027-01-09'}, ctx(db));
  assert.deepEqual([later.result.day, later.result.dated_rules[0].status], ['2027-01-09', 'check_cdfw']);
  assert.equal((await tool.run({species_key: 'lingcod', date: 'next Saturday'}, ctx(db))).result.day, '2026-10-04', 'not a YYYY-MM-DD day: today');
  const north = await tool.run({species_key: 'lingcod', region: 'crescent-city'}, ctx(db));
  assert.equal(north.result.dated_rules, undefined);
  assert.equal(north.result.day, undefined);
  assert.ok(!north.result.note.includes(DATED_NOTE));
  assert.ok(JSON.stringify(today.result).length < 4000, 'inside the engine tool-result limit');
  assert.equal(today.result.dated_rules[0].rule, SHARK.rule, 'the tool passes the approved wording through');
  assert.equal(today.result.rules_not_shown, undefined, 'a short table is sent whole');
});

dbTest('get_rules B05/L10: a Dec 25 rockfish trip gets the season in force with the 2027 note; a 2027 day gets check CDFW; the table rows still fit', async () => {
  const {db} = seeded();
  const tool = TOOL_BY_NAME.get('get_rules');
  const dec = (await tool.run({species_key: 'rockfish', date: '2026-12-25'}, ctx(db))).result;
  assert.deepEqual(dec.dated_rules.map(r => [r.id, r.status]), [['white-shark-shore-gear-2026', 'in_force'], ['central-groundfish-season-2026', 'in_force']]);
  assert.match(dec.dated_rules[1].extension, /No 2027 season, depth or limit reviewed yet/);
  assert.ok(dec.rules.length > 0 && dec.rules_not_shown === undefined, 'the table rows are sent whole beside both dated rules');
  assert.ok(JSON.stringify(dec).length <= TOOL_RESULT_MAX - 100);
  const jan = (await tool.run({species_key: 'vermilion', date: '2027-01-02'}, ctx(db))).result;
  assert.deepEqual(jan.dated_rules.map(r => r.status), ['check_cdfw', 'check_cdfw']);
  assert.ok(jan.rules.some(r => r.species_key === 'vermilion'), 'the vermilion row still reaches the model');
  assert.ok(jan.note.endsWith(DATED_NOTE) && /never a newer limit/.test(DATED_NOTE));
  const halibut = (await tool.run({species_key: 'halibut', date: '2026-12-25'}, ctx(db))).result;
  assert.deepEqual(halibut.dated_rules.map(r => r.id), ['white-shark-shore-gear-2026'], 'not a groundfish: no season');
});

// #3889 RETURN 1: what actually reaches the model (engine.ts slices the JSON at TOOL_RESULT_MAX) with several long rows.
const LONG = 'Use only the gear allowed for this area, depth, season and species. Check the current regulations and any notices before fishing. '.repeat(3);
function longRows(sql, count) {
  for (let i = 1; i <= count; i++) {
    sql.prepare(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,size_min_in,bag_limit,bag_notes,season_open,season_close,depth_limit_ft,area_notes,gear_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
      VALUES(?,'morro-bay','california-central','lingcod',?,22,2,?,'2026-04-01','2026-12-31',180,?,?,'California Department of Fish and Wildlife','https://wildlife.ca.gov/Fishing/Ocean/Regulations','2026-10-01T00:00:00Z','2026-12-31',?,'admin','2026-10-01T00:00:00Z')`)
      .run(`long${i}`, `Lingcod area ${i}`, LONG, LONG, LONG, 'active');
  }
}
for (const [count, date, status] of [[1, '2027-01-01', 'check_cdfw'], [3, '2027-01-01', 'check_cdfw'], [5, '2026-11-28', 'in_force']]) {
  dbTest(`get_rules reaches the model whole with ${count} long local row(s) + the table row on ${date}: dated rule, its guidance and whole rows`, async () => {
    const {sql, db} = seeded();
    longRows(sql, count);
    const api = fakeApi([
      {content: [{type: 'tool_use', id: 't1', name: 'get_rules', input: {species_key: 'lingcod', date}}], stop_reason: 'tool_use', usage},
      {content: [{type: 'text', text: 'Lingcod: 22 in, 2 fish, double-check the rules: {{link:rules:lingcod}}'}], stop_reason: 'end_turn', usage},
    ]);
    const {env, contact, message} = turnSetup(db, sql);
    await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
    const sent = api.requests[1].messages.at(-1).content[0].content;
    const direct = (await TOOL_BY_NAME.get('get_rules').run({species_key: 'lingcod', date}, ctx(db))).result;
    assert.ok(sent.length <= TOOL_RESULT_MAX - 100, `${sent.length} chars`);
    const seen = JSON.parse(sent);   // a cut JSON would throw here
    assert.deepEqual(seen, direct, 'the model sees the complete result');
    assert.deepEqual(seen.dated_rules.map(r => [r.status, r.rule]), morroDated(date, status), 'the dated rules with their wording');
    assert.ok(seen.note.endsWith(DATED_NOTE), 'the how-to-say guidance is whole');
    if (status === 'check_cdfw') assert.ok(sent.includes('may have ended or been extended'));
    const total = count + 1;   // the long local rows + the imported table row
    assert.equal(seen.rules.length + (seen.rules_not_shown ?? 0), total, 'every row is sent or counted');
    for (const r of seen.rules) assert.deepEqual([typeof r.bag_limit, r.source_url.startsWith('https://'), typeof r.stale], ['number', true, 'boolean'], 'whole rows only');
    assert.equal(seen.any_stale, true, 'any_stale covers every row, sent or not');
    // The imported table row (region '*', in review = stale) sorts last, so it is the first to give way. The long rows are the
    // 2026 season (to 2026-12-31): current on a 2026 day, stale on a 2027 one (AGE-915).
    if (seen.rules_not_shown) assert.ok(seen.rules.every(r => r.stale === (date > '2026-12-31')), 'on a 2026 day any_stale came from a row not sent');
    if (seen.rules_not_shown) assert.match(seen.note, new RegExp(`${seen.rules_not_shown} more rule rows? not shown`));
  });
}

// #3950 RETURN 1: the JSON the model actually receives (engine path) for a zero-limit rockfish never says the season opens,
// and for a groundfish it keeps the shore/diving year-round exception, even when long rows crowd the table out.
for (const [species, date] of [['yelloweye', '2026-12-25'], ['quillback', '2027-01-02'], ['rockfish', '2026-12-25'], ['lingcod', '2026-12-25']]) {
  dbTest(`get_rules ${species} on ${date}: the payload the model sees cannot open a zero-limit rockfish or close all shore fishing`, async () => {
    const {sql, db} = seeded();
    longRows(sql, 5);
    const api = fakeApi([
      {content: [{type: 'tool_use', id: 't1', name: 'get_rules', input: {species_key: species, date}}], stop_reason: 'tool_use', usage},
      {content: [{type: 'text', text: 'Check the rules: {{link:rules}}'}], stop_reason: 'end_turn', usage},
    ]);
    const {env, contact, message} = turnSetup(db, sql);
    await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
    const sent = api.requests[1].messages.at(-1).content[0].content;
    const seen = JSON.parse(sent);   // whole, never cut
    const season = seen.dated_rules.find(r => r.id === SEASON.id);
    assert.ok(season, 'the season entry reaches the model');
    if (ZERO.includes(species)) {
      assert.equal(season.rule, SEASON.excluded.rule);
      assert.doesNotMatch(sent, /open Apr|open all year/i, 'no opening sentence anywhere in the payload');
      assert.match(sent, /limit zero/);
    } else {
      assert.equal(season.rule, SEASON.rule);
      assert.match(season.rule, /from a boat or kayak: closed Jan 1-Mar 31/, 'the closure is boat-based');
      assert.match(season.rule, /Open all year from shore \(no boat or watercraft may help take, carry or keep fish\)/);
      assert.match(season.rule, /spearfishing per 28\.90 \(in a boat closure only spear gear aboard\)/);
      assert.match(season.rule, /Never open, limit zero/);
    }
  });
}

test('fitRules: never cuts the dated rules or the note; shorter row notes first, then whole rows from the end', async () => {
  const {fitRules} = await import('../server/advisor/tools/get_rules.ts');
  const rule = i => ({species_key: 'lingcod', species_label: `L${i}`, applies_as: 'species', size_min_in: 22, size_max_in: null, bag_limit: 2,
    bag_notes: LONG, season_open: null, season_close: null, depth_limit_ft: null, area_notes: LONG, gear_notes: LONG,
    source_name: 'CDFW', source_url: 'https://wildlife.ca.gov/x', reviewed_at: '2026-10-01T00:00:00Z', review_due: '2026-12-31', stale: false});
  const make = (keep = '') => (rows, cut) => ({keep, cut, rules: rows});
  const two = fitRules(make(), [rule(1), rule(2)], 2000);
  assert.deepEqual([two.cut, two.rules.length], [0, 2], 'short notes fit both rows');
  assert.ok(two.rules[0].bag_notes.length <= 100 && two.rules[0].bag_notes.endsWith('…'));
  const one = fitRules(make(), [rule(1), rule(2), rule(3), rule(4)], 2000);
  assert.deepEqual([one.cut + one.rules.length, one.rules.at(-1).label], [4, `L${one.rules.length}`], 'drops from the end');
  assert.ok(JSON.stringify(one).length <= 2000);
  const none = fitRules(make('x'.repeat(3000)), [rule(1)], 2000);
  assert.deepEqual([none.cut, none.rules, none.keep.length], [1, [], 3000], 'the fixed part is never cut');
  const whole = fitRules(make(), [rule(1)]);
  assert.equal(whole.rules[0].bag_notes.length <= 280 && whole.rules[0].bag_notes.length > 100, true, 'fits: full notes kept');
  // #3889 RETURN 2: the zero-row result is checked too; when it is still too long the short no-call is sent instead.
  const noCall = cut => ({no_call: true, cut});
  assert.deepEqual(fitRules(make('x'.repeat(3000)), [rule(1), rule(2)], 2000, noCall), {no_call: true, cut: 2}, 'oversized fixed part: the no-call');
  assert.deepEqual(fitRules(make('x'.repeat(3000)), [], 2000, noCall), {no_call: true, cut: 0}, 'no rows and oversized: the no-call');
  assert.equal(fitRules(make(), [rule(1)], 2000, noCall).rules.length, 1, 'a result that fits never becomes the no-call');
});

// #3889 RETURN 2: a long species description that matches no species is never echoed whole; the complete result,
// the expiry guidance and the official link reach the model.
const UNMATCHED = 'that weird spotted bottom fish my buddy caught off the jetty last week, kind of orange with long spines and big lips, '.repeat(40);
for (const [label, input, status] of [['today', {species_key: UNMATCHED}, 'in_force'], ['after the end date', {species_key: UNMATCHED, date: '2027-01-01'}, 'check_cdfw']]) {
  dbTest(`get_rules reaches the model whole for an unmatched long species description (${label}): short echo, guidance and link`, async () => {
    const {sql, db} = seeded();
    longRows(sql, 5);   // rows for another species are in the table; none match the description
    const api = fakeApi([
      {content: [{type: 'tool_use', id: 't1', name: 'get_rules', input}], stop_reason: 'tool_use', usage},
      {content: [{type: 'text', text: 'Not sure which fish that is, so check the current CDFW rules: {{link:rules}}'}], stop_reason: 'end_turn', usage},
    ]);
    const {env, contact, message} = turnSetup(db, sql);
    await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
    const sent = api.requests[1].messages.at(-1).content[0].content;
    assert.ok(UNMATCHED.length > 4000, 'the probe input alone is longer than the engine limit');
    assert.ok(sent.length <= TOOL_RESULT_MAX - 100, `${sent.length} chars`);
    const seen = JSON.parse(sent);   // a cut JSON would throw here
    assert.deepEqual(seen, (await TOOL_BY_NAME.get('get_rules').run(input, ctx(db))).result, 'the model sees the complete result');
    assert.equal(seen.species_key.length, 60, 'the unmatched words are echoed short, never whole');
    assert.ok(UNMATCHED.trim().toLowerCase().startsWith(seen.species_key));
    assert.deepEqual(seen.rules, []);
    assert.match(seen.note, /check the current CDFW rules/);
    assert.ok(seen.note.endsWith(DATED_NOTE), 'the how-to-say guidance is whole');
    assert.deepEqual(seen.dated_rules.map(r => [r.status, r.rule]), [[status, SHARK.rule]]);
    assert.equal(seen.link, '{{link:rules}}', 'the official rules link');
  });
}
// ---- the protected-area notice (slice 6c-1): sent only with settings.mpaNotice, which no env sets -----------------
// #3894 (three returns) showed the reply path can still clear an unchecked named spot once the model has the list, so the
// list lands here as tool data only; the reply path that cannot carry such a clearance is slice 6c-2, before any switch.
const {mpaNotice, MPA_NOTE} = await import('../server/advisor/answers/mpa-notice.ts');
const withNotice = db => ({...ctx(db), settings: {...advisorSettings({}), mpaNotice: true}});

dbTest('get_rules with the notice on: the region\'s named protected areas come before the rows; none without a reviewed list', async () => {
  const {db} = seeded();
  const tool = TOOL_BY_NAME.get('get_rules');
  const out = (await tool.run({species_key: 'lingcod'}, withNotice(db))).result;
  assert.deepEqual(out.mpa_notice, mpaNotice('morro-bay'));
  assert.deepEqual([out.mpa_notice.coverage, out.mpa_notice.spot_checked, out.mpa_notice.map_link], ['partial', false, '{{link:map:morro-bay}}']);
  assert.ok(out.mpa_notice.areas.includes('Point Buchon SMR'));
  const keys = Object.keys(out);
  assert.ok(keys.indexOf('mpa_notice') < keys.indexOf('rules'), 'a long result never cuts the notice off');
  assert.ok(out.note.includes(MPA_NOTE) && out.note.endsWith(DATED_NOTE), 'how to say it, before the dated-rule guidance');
  assert.equal((await tool.run({species_key: 'lingcod', region: 'crescent-city'}, withNotice(db))).result.mpa_notice, undefined);
  assert.equal((await tool.run({species_key: 'sheephead', region: 'southern-california'}, withNotice(db))).result.mpa_notice, undefined, 'no reviewed list yet');
  assert.ok(JSON.stringify(out).length <= TOOL_RESULT_MAX - 100, 'inside the engine tool-result limit');
});

dbTest('get_rules: the notice is off by default and from every env; off, the model gets exactly the result without it', async () => {
  const {sql, db} = seeded();
  const tool = TOOL_BY_NAME.get('get_rules');
  for (const env of [{}, {ADVISOR_MPA_NOTICE: 'true'}, {TEXT_ADVISOR_ENABLED: 'true', ADVISOR_BEST_BETS: 'true'}]) {
    assert.equal(advisorSettings(env).mpaNotice, undefined, JSON.stringify(env));
  }
  const off = (await tool.run({species_key: 'lingcod'}, ctx(db))).result;
  assert.equal(off.mpa_notice, undefined);
  assert.ok(!off.note.includes(MPA_NOTE));
  const {mpa_notice, ...rest} = (await tool.run({species_key: 'lingcod'}, withNotice(db))).result;
  assert.ok(mpa_notice);
  assert.deepEqual({...rest, note: rest.note.replace(` ${MPA_NOTE}`, '')}, off, 'the switch adds the notice and its note, nothing else');
  // End to end: the engine builds settings from env, so a real turn never carries the notice or a reply about it.
  const api = fakeApi([
    {content: [{type: 'tool_use', id: 't1', name: 'get_rules', input: {species_key: 'lingcod'}}], stop_reason: 'tool_use', usage},
    {content: [{type: 'text', text: 'Lingcod: 22 in, 2 fish, double-check the rules: {{link:rules:lingcod}}'}], stop_reason: 'end_turn', usage},
  ]);
  const {env, contact, message} = turnSetup(db, sql);
  const result = await runTurn({env: {...env, ADVISOR_MPA_NOTICE: 'true'}, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
  const sent = api.requests[1].messages.at(-1).content[0].content;
  assert.ok(!sent.includes('mpa_notice') && !sent.includes('Point Buchon'), 'no notice reaches the model');
  assert.ok(!api.requests[0].tools.find(t => t.name === 'get_rules').description.includes('protected'), 'the tool description is unchanged');
  assert.equal(result.actions.find(a => a.type === 'send_text').text, 'Lingcod: 22 in, 2 fish, double-check the rules: https://skippercast.com/species/lingcod?s=txt#rules');
});

for (const [count, date, status] of [[1, '2027-01-01', 'check_cdfw'], [5, '2026-11-28', 'in_force']]) {
  dbTest(`get_rules with the notice on fits the engine limit with ${count} long row(s) + the table row on ${date}: notice, dated rule and guidance whole`, async () => {
    const {sql, db} = seeded();
    longRows(sql, count);
    const out = (await TOOL_BY_NAME.get('get_rules').run({species_key: 'lingcod', date}, withNotice(db))).result;
    const text = JSON.stringify(out);
    assert.ok(text.length <= TOOL_RESULT_MAX - 100, `${text.length} chars`);
    assert.deepEqual(out.mpa_notice, mpaNotice('morro-bay'), 'the notice is whole');
    assert.deepEqual(out.dated_rules.map(r => [r.status, r.rule]), morroDated(date, status));
    assert.ok(out.note.includes(MPA_NOTE) && out.note.endsWith(DATED_NOTE), 'both how-to-say notes are whole');
    assert.equal(out.rules.length + (out.rules_not_shown ?? 0), count + 1, 'every row is sent or counted');
    for (const r of out.rules) assert.deepEqual([typeof r.bag_limit, typeof r.stale], ['number', 'boolean'], 'whole rows only');
  });
}

dbTest('get_rules with the notice on: an unmatched long description still fits, with the notice, guidance and link', async () => {
  const {sql, db} = seeded();
  longRows(sql, 5);
  const out = (await TOOL_BY_NAME.get('get_rules').run({species_key: UNMATCHED, date: '2027-01-01'}, withNotice(db))).result;
  assert.ok(JSON.stringify(out).length <= TOOL_RESULT_MAX - 100);
  assert.equal(out.species_key.length, 60);
  assert.deepEqual(out.mpa_notice, mpaNotice('morro-bay'));
  assert.ok(out.note.includes(MPA_NOTE) && out.note.endsWith(DATED_NOTE));
  assert.equal(out.link, '{{link:rules}}');
});

dbTest('get_rules: a matched species sends its key; a short unmatched name is echoed unchanged', async () => {
  const {db} = seeded();
  const out = (await TOOL_BY_NAME.get('get_rules').run({species_key: 'Lingcod'}, ctx(db))).result;
  assert.equal(out.species_key, 'lingcod');
  const short = (await TOOL_BY_NAME.get('get_rules').run({species_key: 'Mystery Fish'}, ctx(db))).result;
  assert.deepEqual([short.species_key, short.link], ['mystery fish', '{{link:rules}}']);
});

// ---- the engine's rules guard with a real get_rules call ------------------------------

function fakeApi(responses) {
  const requests = [], queue = [...responses];
  return {requests, async fetcher(_url, init) {
    requests.push(JSON.parse(init.body));
    const next = queue.shift();
    return new Response(JSON.stringify(next), {status: 200, headers: {'content-type': 'application/json'}});
  }};
}
const usage = {input_tokens: 100, output_tokens: 40};
function turnSetup(db, sql) {
  const iso = new Date(T0).toISOString();
  sql.prepare(`INSERT INTO advisor_contacts(id,phone_hash,phone_enc,channel,role,language,status,home_port,last_seen_at,created_at,updated_at) VALUES('c1','h1','ENC','imessage','angler','en','active','morro-bay',?,?,?)`).run(iso, iso, iso);
  sql.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,provider_id,body,status,created_at) VALUES('old','c1','in','imessage','p-old','earlier','done',?)`).run(new Date(T0 - DAY).toISOString());
  sql.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,provider_id,body,status,created_at) VALUES('in1','c1','in','imessage','p-in1','can I keep a vermilion?','processing',?)`).run(iso);
  return {env: {TEXT_ADVISOR_ENABLED: 'true', DB: db, ADVISOR_NUMBER: '+15555550199', ANTHROPIC_API_KEY: 'k'},
    contact: sql.prepare("SELECT * FROM advisor_contacts WHERE id='c1'").get(), message: sql.prepare("SELECT * FROM advisor_messages WHERE id='in1'").get()};
}

dbTest('rules guard: a real get_rules call that returned a stale row lets the reply quote it with "double-check" (recorded response)', async () => {
  const {sql, db} = seeded();
  const fixture = read('./fixtures/advisor/engine/tools/rules-stale-row.json');
  const api = fakeApi(fixture.exchanges.map(e => e.response.body));
  const {env, contact, message} = turnSetup(db, sql);
  const result = await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
  const toolResult = JSON.parse(api.requests[1].messages.at(-1).content[0].content);
  assert.equal(toolResult.rules.find(r => r.species_key === 'vermilion').stale, true, 'the model saw a stale row');
  const reply = result.actions.find(a => a.type === 'send_text').text;
  assert.equal(result.intent, 'rules');
  assert.ok(reply.includes('double-check'), reply);
  for (const s of fixture.expect.reply_contains) assert.ok(reply.includes(s), `${s} in ${reply}`);
  assert.deepEqual(result.actions.filter(a => a.type === 'review_open'), [], 'the guard did not fire: a real get_rules call satisfied it');
  void usage;
});

dbTest('rules guard: a real get_rules call that returned no rows still counts as called (the model was told to send people to CDFW)', async () => {
  const {sql, db} = advisorDatabase();   // empty table
  const api = fakeApi([
    {content: [{type: 'tool_use', id: 't1', name: 'get_rules', input: {species_key: 'vermilion'}}], stop_reason: 'tool_use', usage},
    {content: [{type: 'text', text: 'I have no reviewed rule for vermilion yet, so check the current CDFW rules: {{link:rules:vermilion}}'}], stop_reason: 'end_turn', usage},
  ]);
  const {env, contact, message} = turnSetup(db, sql);
  const result = await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
  assert.deepEqual(JSON.parse(api.requests[1].messages.at(-1).content[0].content).rules, []);
  assert.deepEqual(result.actions.filter(a => a.type === 'review_open'), []);
  assert.match(result.actions.find(a => a.type === 'send_text').text, /\/species\/vermilion\?s=txt#rules/);
});

dbTest('migration 0008 adds advisor_rules and advisor_daily_answers with their indexes', () => {
  const {sql} = advisorDatabase();
  const cols = t => sql.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
  assert.deepEqual(cols('advisor_rules'), importer.COLUMNS);
  assert.deepEqual(cols('advisor_daily_answers'), ['key', 'text_en', 'text_es', 'inputs_hash', 'generated_at']);
  const idx = sql.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='advisor_rules'").all().map(r => r.name).sort();
  assert.deepEqual(idx.filter(n => !n.startsWith('sqlite_')), ['rule_due', 'rule_lookup']);
});
