// Advisor rules importer (scripts/advisor/import-rules.mjs): two rows with one
// deterministic rule id are refused before any SQL is generated, so input order
// can no longer decide which bag limit is stored. Offline, fixed timestamps,
// synthetic regulation files, the in-memory D1 from _advisor_d1.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const importer = await import('../scripts/advisor/import-rules.mjs');
const NOW = Date.parse('2026-06-01T00:00:00Z');
const species = (name, bag) => ({name, bag, season: 'Open all year'});
const file = (jurisdiction, spec) => ({jurisdiction, data: {species: spec, sources: {}, official_map_url: 'https://example.invalid/map', reviewed_at: '2026-05-01T00:00:00Z'}});
const DUP = 'Duplicate imported rule: california-central/*/halibut';

test('canonical_species_alias_collision_is_refused_in_both_orders', () => {
  for (const order of [['halibut', 'california-halibut'], ['california-halibut', 'halibut']]) {
    const spec = {};
    for (const id of order) spec[id] = species('Halibut', id === 'halibut' ? '3 fish' : '2 fish');
    assert.throws(() => importer.importRows(NOW, [file('california-central', spec)]), {message: DUP});
  }
});

test('same_identity_across_input_files_is_refused', () => {
  const same = () => file('california-central', {halibut: species('Halibut', '3 fish')});
  assert.throws(() => importer.importRows(NOW, [same(), same()]), {message: DUP});
  assert.throws(() => importer.importRows(NOW, [same(), file('california-central', {'california-halibut': species('Halibut', '2 fish')})]), {message: DUP});
});

test('same_unknown_label_collision_is_refused', () => {
  const dup = file('california-central', {'zz-mystery-a': species('Mystery fish', '1 fish'), 'zz-mystery-b': species('Mystery fish', '2 fish')});
  assert.throws(() => importer.importRows(NOW, [dup]), {message: 'Duplicate imported rule: california-central/*/other'});
  const distinct = file('california-central', {'zz-mystery-a': species('Mystery fish', '1 fish'), 'zz-mystery-b': species('Other mystery', '2 fish')});
  assert.equal(importer.importRows(NOW, [distinct]).length, 2);
});

test('different_jurisdictions_and_distinct_species_are_not_duplicates', () => {
  const rows = importer.importRows(NOW, [
    file('california-central', {halibut: species('Halibut', '3 fish'), lingcod: species('Lingcod', '2 fish')}),
    file('california-northern', {'california-halibut': species('Halibut', '2 fish')}),
  ]);
  assert.deepEqual(rows.map(r => `${r.jurisdiction}/${r.species_key}`), ['california-central/halibut', 'california-central/lingcod', 'california-northern/halibut']);
  assert.equal(new Set(rows.map(r => r.id)).size, 3);
});

test('collision_free_committed_batch_preserves_idempotency', {skip: sqliteUnavailable ?? false}, () => {
  const rows = importer.importRows(NOW);
  assert.ok(rows.length > 0);
  assert.equal(new Set(rows.map(r => r.id)).size, rows.length, 'committed inputs have unique ids');
  const {sql} = advisorDatabase();
  sql.exec(importer.rulesSql(rows));
  const first = sql.prepare('SELECT * FROM advisor_rules ORDER BY id').all();
  sql.exec(importer.rulesSql(importer.importRows(NOW)));
  const second = sql.prepare('SELECT * FROM advisor_rules ORDER BY id').all();
  assert.equal(first.length, rows.length);
  assert.ok(JSON.stringify(first) === JSON.stringify(second), 'second run changes nothing');
});

test('refusal_precedes_sql_generation', {skip: sqliteUnavailable ?? false}, () => {
  const {sql} = advisorDatabase();
  sql.exec(importer.rulesSql(importer.importRows(NOW, [file('california-central', {halibut: species('Halibut', '3 fish')})])));
  const before = JSON.stringify(sql.prepare('SELECT * FROM advisor_rules').all());
  const bad = [file('california-central', {halibut: species('Halibut', '3 fish'), 'california-halibut': species('Halibut', '2 fish')})];
  let generated = false;
  assert.throws(() => { const out = importer.rulesSql(importer.importRows(NOW, bad)); generated = true; sql.exec(out); }, {message: DUP});
  assert.equal(generated, false);
  assert.ok(JSON.stringify(sql.prepare('SELECT * FROM advisor_rules').all()) === before, 'stored rows unchanged');
});

test('dataset seed is a separate origin, safe to rerun at a different time', {skip: sqliteUnavailable ?? false}, t => {
  const {sql} = advisorDatabase();
  t.after(() => sql.close());
  const all = () => sql.prepare('SELECT * FROM advisor_rules ORDER BY id').all();
  sql.exec(importer.rulesSql(importer.importRows(NOW)));
  const published = all();
  const run = () => assert.fail('must not apply remotely');
  const seed = now => importer.main(['--ca-rules-2026'], {now, log: text => sql.exec(text), run});
  assert.throws(() => importer.main(['--ca-rules-2026', '--apply'], {run}), /only prints seed SQL/);
  assert.equal(seed(NOW), 0);
  const first = all();
  const added = first.filter(r => r.import_origin === importer.DATASET_ORIGIN);
  assert.equal(added.length, importer.datasetRows(NOW).length);
  // reviewed_at is the source-check day of its own batch, never the import clock.
  const input = JSON.parse(readFileSync(new URL('../catalog/advisor/ca-rules-2026.json', import.meta.url)));
  assert.ok(added.every(r => r.status === 'review'));
  assert.deepEqual(added.map(r => r.reviewed_at.slice(0, 10)).sort(), input.map(r => r.checked).sort());
  assert.deepEqual([...new Set(input.map(r => r.checked))].sort(), ['2026-12-06', '2026-12-09', '2026-12-11', '2026-12-14', '2026-12-17', '2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23']);
  assert.deepEqual(first.filter(r => r.import_origin !== importer.DATASET_ORIGIN), published);
  const version = () => sql.prepare("SELECT * FROM job_state WHERE key='advisor.pages.version'").get();
  const before = version();
  assert.equal(seed(NOW + 86400000), 0);
  assert.deepEqual(all(), first);
  assert.deepEqual(version(), before);
  // Even a colliding ID with different content must not overwrite the other origin.
  sql.exec(importer.rulesSql([{...added[0], id: published[0].id}], {origin: importer.DATASET_ORIGIN}));
  assert.deepEqual(all(), first);
});

const preview = ['--ca-rules-2026', '--expect-database=skippercast'];

test('preview dry run only reports target and count; a wrong target cannot apply', () => {
  const lines = [];
  const options = {now: NOW, log: line => lines.push(line), run: () => assert.fail('unexpected D1 write')};
  assert.equal(importer.main(preview, options), 0);
  assert.deepEqual(lines, [`database=skippercast rows=${importer.datasetRows(NOW).length}`]);
  for (const flags of [
    ['--ca-rules-2026', '--expect-database=other'], ['--expect-database=skippercast'],
    [...preview, '--complete=california-central'],
  ]) assert.throws(() => importer.main([...flags, '--apply'], options), /did not match the expected target/);
});

test('preview apply submits only the dated review batch to the pinned remote database', {skip: sqliteUnavailable ?? false}, t => {
  const {sql} = advisorDatabase();
  t.after(() => sql.close());
  const lines = [];
  const run = (cmd, args, options) => {
    assert.match(cmd, /\/scripts\/deploy-tools\/node_modules\/\.bin\/wrangler$/);
    assert.deepEqual(args.slice(0, 5), ['d1', 'execute', 'skippercast', '--remote', '--file']);
    assert.equal(args[6], '--config');
    assert.deepEqual(JSON.parse(readFileSync(args[7], 'utf8')), {});
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    sql.exec(readFileSync(args[5], 'utf8'));
    return {status: 0, stdout: 'opaque provider response', stderr: 'opaque diagnostic'};
  };
  for (const now of [NOW, NOW + 86400000]) {
    assert.equal(importer.main([...preview, '--apply'], {run, now, log: line => lines.push(line)}), 0);
  }
  const count = importer.datasetRows(NOW).length;
  const rows = sql.prepare('SELECT status, import_origin, COUNT(*) AS n FROM advisor_rules GROUP BY status, import_origin').all();
  assert.deepEqual(rows.map(row => [row.status, row.import_origin, row.n]), [['review', importer.DATASET_ORIGIN, count]]);
  assert.deepEqual(lines, Array(2).fill(`Imported rules batch rows: ${count}`));
});

test('preview apply stops on provider failure without printing raw diagnostics', () => {
  for (const [stdout, message] of [
    [JSON.stringify({error: {status: 403, text: 'opaque response'}}), /^NEEDS G: .*Account > D1 > Edit/],
    ['opaque response', /^Private-preview D1 rules import failed;/],
  ]) {
    const run = () => ({status: 1, stdout, stderr: 'opaque diagnostic'});
    const log = () => assert.fail('false import receipt');
    assert.throws(() => importer.main([...preview, '--apply'], {run, log}), error =>
      message.test(error.message) && !error.message.includes('opaque'));
  }
});

test('a gap between two reviewed windows is a closure, so the imported season ends before it (duet-hermes #601)', () => {
  const season = (...windows) => { const [row] = importer.rowsForFile(file('california-southern', {sheephead: {...species('Sheephead', '2 per person'), windows}})); return [row.season_open, row.season_close]; };
  const w = (start, end) => ({start, end});
  assert.deepEqual(season(w('2026-03-01', '2026-12-31'), w('2027-03-01', '2027-03-31')), ['2026-03-01', '2026-12-31']);
  assert.deepEqual(season(w('2026-11-07', '2027-01-01'), w('2027-01-02', '2027-06-30')), ['2026-11-07', '2027-06-30'], 'windows that follow on are one season');
  assert.deepEqual(season(w('2026-03-01', '2026-12-31')), ['2026-03-01', '2026-12-31']);
  assert.deepEqual(season(), [null, null]);
});

test('a gap between reviewed windows gives each season its own row, and one row speaks per date (duet-hermes #601)', async () => {
  const {silentOn} = await import('../server/advisor/score/legal.ts');
  const w = (start, end, restriction) => ({start, end, restriction});
  const windows = [w('2026-03-01', '2026-06-30'), w('2026-08-01', '2026-12-31'), w('2027-03-01', '2027-03-31', 'Only seaward of the line.')];
  const rows = importer.importRows(Date.parse('2026-12-22T20:00:00Z'), [file('california-southern', {sheephead: {...species('Sheephead', '2 per person'), windows}})]);
  assert.deepEqual(rows.map(r => [r.season_open, r.season_close]), windows.map(x => [x.start, x.end]));
  assert.match(rows[2].area_notes, /Only seaward of the line\./);
  assert.equal(new Set(rows.map(r => r.id)).size, 3);
  for (const [day, open] of [['2026-07-15', '2026-03-01'], ['2026-08-01', '2026-08-01'], ['2027-02-28', '2026-08-01'], ['2027-04-01', '2027-03-01']])
    assert.deepEqual(rows.filter(r => !silentOn(r, day)).map(r => r.season_open), [open], day);
});

test('a later season that moves or is withdrawn is retired on reimport, and comes back if it returns (duet-hermes #601)', {skip: sqliteUnavailable ?? false}, t => {
  const {sql} = advisorDatabase();
  t.after(() => sql.close());
  const w = (start, end) => ({start, end});
  const feed = (...windows) => importer.importRows(Date.parse('2026-12-22T20:00:00Z'), [file('california-southern',
    {sheephead: {...species('Sheephead', '2 per person'), windows}, halibut: species('Halibut', '5 fish')})]);
  const run = rows => sql.exec(importer.rulesSql(rows));
  const stored = () => sql.prepare("SELECT season_open, status FROM advisor_rules WHERE species_key='sheephead' ORDER BY season_open").all().map(r => [r.season_open, r.status]);
  const first = w('2026-03-01', '2026-12-31'), march = w('2027-03-01', '2027-03-31'), april = w('2027-04-01', '2027-04-30');
  run(feed(first, march));
  sql.prepare("UPDATE advisor_rules SET status='active'").run();
  run(feed(first, march));
  assert.deepEqual(stored(), [['2026-03-01', 'active'], ['2027-03-01', 'active']], 'an unchanged feed changes nothing');
  run(feed(first, april));
  assert.deepEqual(stored(), [['2026-03-01', 'review'], ['2027-03-01', 'retired'], ['2027-04-01', 'review']], 'the start moved');
  run(feed(first));
  assert.deepEqual(stored(), [['2026-03-01', 'review'], ['2027-03-01', 'retired'], ['2027-04-01', 'retired']], 'the later season is gone');
  run(feed(first, march));
  assert.deepEqual(stored(), [['2026-03-01', 'review'], ['2027-03-01', 'review'], ['2027-04-01', 'retired']], 'and back, for a person to approve');
  // A person's retirement stays, a fish missing from a feed keeps its rows, and other origins are left alone.
  sql.prepare("UPDATE advisor_rules SET status='retired', updated_by='an-admin' WHERE season_open='2027-03-01'").run();
  run(feed(first, march));
  assert.deepEqual(stored()[1], ['2027-03-01', 'retired']);
  sql.prepare("UPDATE advisor_rules SET status='active' WHERE species_key='sheephead'").run();
  run(importer.importRows(NOW, [file('california-southern', {halibut: species('Halibut', '5 fish')})]));
  assert.deepEqual(stored().map(r => r[1]), ['active', 'active', 'active']);
  sql.prepare("UPDATE advisor_rules SET import_origin='by-hand' WHERE season_open='2027-04-01'").run();
  run(feed(first));
  assert.deepEqual(stored().map(r => r[1]), ['review', 'retired', 'active']);
  // A renamed species is the same fish: its old later season goes when the run moves or is withdrawn.
  sql.exec('DELETE FROM advisor_rules');
  const renamed = (...windows) => importer.importRows(Date.parse('2026-12-22T20:00:00Z'), [file('california-southern',
    {sheephead: {...species('California sheephead', '2 per person'), windows}})]);
  for (const [next, expected] of [[[first, april], ['review', 'retired', 'review']], [[first], ['review', 'retired']]]) {
    sql.exec('DELETE FROM advisor_rules');
    run(feed(first, march));
    sql.prepare("UPDATE advisor_rules SET status='active'").run();
    run(renamed(...next));
    assert.deepEqual(stored().map(r => r[1]), expected);
  }
});
