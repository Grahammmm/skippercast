import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {inSeason} from '../server/advisor/score/legal.ts';
import {openAround} from '../scripts/advisor/ca-rules-catalog.mjs';

const script = fileURLToPath(new URL('../scripts/advisor/ca-rules-catalog.mjs', import.meta.url));

test('catalog conversion is deterministic, keeps only scoped confirmed rules and binds the latest source date', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ca-rules-catalog-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const input = join(dir, 'rules.json');
  const base = {id: 'ca-example', confidence: 'CONFIRMED', jurisdiction: 'california', region: '*', species_key: 'lingcod',
    area: {name: 'Statewide ocean waters'},
    species_label: 'Lingcod', source_url: 'https://example.invalid/older', season_open: '11-01', season_close: '03-31',
    sources: [{url: 'https://example.invalid/newer', title: 'Newer rule text', access_date: '2026-12-06'},
      {url: 'https://example.invalid/older', title: 'Older rule text', access_date: '2026-12-03'}], notes: 'Not an advisor field'};
  writeFileSync(input, JSON.stringify({rules: [base, {...base, id: 'ca-example-likely', confidence: 'LIKELY'},
    {...base, id: 'ca-example-federal', jurisdiction: 'federal'}, {...base, id: 'ca-example-other', species_key: 'unmapped'},
    {...base, id: 'ca-example-closed', jurisdiction: 'california-central', bag_limit: 0, bag_notes: 'Closed (boat)'},
    {...base, id: 'ca-example-dated-closed', jurisdiction: 'california-central', season_open: '2026-11-01', season_close: '2027-04-02',
      bag_notes: 'Closed (all modes).'},
    {...base, id: 'ca-example-north', area: {name: 'Northern Groundfish Management Area'}},
    {...base, id: 'ca-example-south', area: {name: 'Mendocino, San Francisco, Central and Southern Groundfish Management Areas'}},
    {...base, id: 'ca-example-near-pier', area: {name: 'Statewide except the local pier'}},
    {...base, id: 'ca-example-no-area', area: undefined},
    {...base, id: 'ca-example-cove', jurisdiction: 'california-central', area: {name: 'A local cove'}},
    {...base, id: 'ca-example-perch', species_key: 'surfperch', area: {name: 'All areas other than San Francisco Bay and San Pablo Bay'}}]}));
  writeFileSync(join(dir, 'mpas.json'), JSON.stringify({mpas: [{id: 'synthetic-mpa'}]}));
  const run = output => spawnSync(process.execPath, [script, dir, output], {encoding: 'utf8'});
  const first = run(join(dir, 'first.out')), second = run(join(dir, 'second.out'));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(first.stdout), {read: 12, kept_confirmed: 6, skipped_likely: 1, skipped_federal: 1, skipped_unknown_species: 1,
    skipped_restricted_area: 3, catalog_rows: 16});
  const bytes = readFileSync(join(dir, 'first.out'));
  assert.deepEqual(bytes, readFileSync(join(dir, 'second.out')));
  const rows = JSON.parse(bytes);
  const jurisdictions = id => rows.filter(r => r.id === id).map(r => r.jurisdiction).sort();
  assert.deepEqual(jurisdictions('ca-example-north'), ['california-northern']);
  assert.deepEqual(jurisdictions('ca-example-south'), ['california-central', 'california-mendocino', 'california-san-francisco', 'california-southern']);
  for (const id of ['ca-example-near-pier', 'ca-example-no-area', 'ca-example-cove']) assert.deepEqual(jurisdictions(id), []);
  // A rules-only key (no species page) keeps its own key, so get_rules finds it; both bays sit in the San Francisco GMA.
  assert.deepEqual(jurisdictions('ca-example-perch'), ['california-central', 'california-mendocino', 'california-northern', 'california-southern']);
  assert.ok(rows.filter(r => r.id === 'ca-example-perch').every(r => r.species_key === 'surfperch'));
  const statewide = rows.filter(r => r.id === base.id);
  assert.deepEqual(statewide.map(r => r.jurisdiction).sort(), ['california-central', 'california-mendocino', 'california-northern', 'california-san-francisco', 'california-southern']);
  for (const r of statewide) {
    assert.equal(r.source_url, 'https://example.invalid/newer');
    assert.equal(r.source_name, 'Newer rule text');
    assert.equal(r.checked, '2026-12-06');
    assert.ok(!('notes' in r) && !('sources' in r));
    assert.equal(inSeason(r.season_open, r.season_close, '2027-01-20'), true);
    assert.equal(inSeason(r.season_open, r.season_close, '2027-05-20'), false);
  }
  // A recurring closed window becomes the season around it, so a season reader sees the closure (AGE-915 6bbff11c).
  const closure = rows.find(r => r.id === 'ca-example-closed');
  assert.deepEqual([closure.bag_limit, closure.season_open, closure.season_close], [null, '04-01', '10-31']);
  assert.match(closure.area_notes, /Closed window: 11-01 to 03-31/);
  for (const [date, open] of [['2026-11-01', false], ['2027-03-31', false], ['2027-04-01', true], ['2027-10-31', true]])
    assert.equal(inSeason(closure.season_open, closure.season_close, date), open, date);
  // A dated window has no one season around it: it stays in words with no bounds.
  const dated = rows.find(r => r.id === 'ca-example-dated-closed');
  assert.deepEqual([dated.bag_limit, dated.season_open, dated.season_close], [null, null, null]);
  assert.match(dated.area_notes, /Closed window: 2026-11-01 to 2027-04-02/);
  writeFileSync(input, JSON.stringify({rules: [{...base, sources: [{url: 'http://example.invalid', title: 'Insecure source', access_date: '2026-12-06'}]}]}));
  const invalid = run(join(dir, 'invalid.out'));
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /missing dated HTTPS source/);
});

test('openAround: the season around a recurring closed window, wrapping the year; whole-year windows are refused', () => {
  assert.deepEqual(openAround('01-01', '03-31'), ['04-01', '12-31']);
  assert.deepEqual(openAround('10-01', '12-31'), ['01-01', '09-30']);
  assert.deepEqual(openAround('11-01', '03-31'), ['04-01', '10-31']);
  assert.deepEqual(openAround('03-01', '02-28'), ['02-29', '02-29']);
  assert.deepEqual(openAround('2026-11-01', '2027-04-02'), [null, null]);
  assert.deepEqual(openAround('10-01', null), [null, null]);
  assert.throws(() => openAround('01-01', '12-31'), /whole year/);
});

test('committed table: every recurring closed window carries the season around it', () => {
  const table = JSON.parse(readFileSync(new URL('../catalog/advisor/ca-rules-2026.json', import.meta.url), 'utf8'));
  const windows = table.flatMap(r => {
    const m = /Closed window: (\d{2}-\d{2}) to (\d{2}-\d{2})\./.exec(r.area_notes ?? '');
    return m ? [{r, from: m[1], to: m[2]}] : [];
  });
  // The five Jan-Mar boat closures and the Southern Oct-Dec nearshore closure (14 CCR 27.25-27.45).
  assert.equal(windows.length, 6);
  for (const {r, from, to} of windows) {
    assert.deepEqual([r.season_open, r.season_close], openAround(from, to), r.id);
    assert.equal(inSeason(r.season_open, r.season_close, `2026-${from}`), false, r.id);
    assert.equal(inSeason(r.season_open, r.season_close, `2026-${to}`), false, r.id);
  }
});
