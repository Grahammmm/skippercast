import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {inSeason} from '../server/advisor/score/legal.ts';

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
    {...base, id: 'ca-example-north', area: {name: 'Northern Groundfish Management Area'}},
    {...base, id: 'ca-example-south', area: {name: 'Mendocino, San Francisco, Central and Southern Groundfish Management Areas'}},
    {...base, id: 'ca-example-near-pier', area: {name: 'Statewide except the local pier'}},
    {...base, id: 'ca-example-no-area', area: undefined},
    {...base, id: 'ca-example-cove', jurisdiction: 'california-central', area: {name: 'A local cove'}}]}));
  writeFileSync(join(dir, 'mpas.json'), JSON.stringify({mpas: [{id: 'synthetic-mpa'}]}));
  const run = output => spawnSync(process.execPath, [script, dir, output], {encoding: 'utf8'});
  const first = run(join(dir, 'first.out')), second = run(join(dir, 'second.out'));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(first.stdout), {read: 10, kept_confirmed: 4, skipped_likely: 1, skipped_federal: 1, skipped_unknown_species: 1,
    skipped_restricted_area: 3, catalog_rows: 11});
  const bytes = readFileSync(join(dir, 'first.out'));
  assert.deepEqual(bytes, readFileSync(join(dir, 'second.out')));
  const rows = JSON.parse(bytes);
  const jurisdictions = id => rows.filter(r => r.id === id).map(r => r.jurisdiction).sort();
  assert.deepEqual(jurisdictions('ca-example-north'), ['california-northern']);
  assert.deepEqual(jurisdictions('ca-example-south'), ['california-central', 'california-mendocino', 'california-san-francisco', 'california-southern']);
  for (const id of ['ca-example-near-pier', 'ca-example-no-area', 'ca-example-cove']) assert.deepEqual(jurisdictions(id), []);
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
  const closure = rows.find(r => r.id === 'ca-example-closed');
  assert.deepEqual([closure.bag_limit, closure.season_open, closure.season_close], [null, null, null]);
  assert.match(closure.area_notes, /Closed window: 11-01 to 03-31/);
  writeFileSync(input, JSON.stringify({rules: [{...base, sources: [{url: 'http://example.invalid', title: 'Insecure source', access_date: '2026-12-06'}]}]}));
  const invalid = run(join(dir, 'invalid.out'));
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /missing dated HTTPS source/);
});

test('the surfperch area (every ocean water and bay except SF and San Pablo bays) maps to the four jurisdictions without those bays', t => {
  // Fish Brain wave 2 (r): a row for "all except the two bays" must not land in california-san-francisco, which holds both
  // bays and their April-July closure; the bays' own row has no whole-jurisdiction scope and is skipped.
  const dir = mkdtempSync(join(tmpdir(), 'ca-rules-catalog-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const base = {id: 'ca-perch', confidence: 'CONFIRMED', jurisdiction: 'california', region: '*', species_key: 'surfperch',
    species_label: 'Surfperch', season_open: '01-01', season_close: '12-31', bag_limit: 20,
    area: {name: 'All ocean waters and bays except San Francisco Bay and San Pablo Bay'},
    sources: [{url: 'https://example.invalid/28.59', title: '14 CCR 28.59', access_date: '2026-12-06'}]};
  writeFileSync(join(dir, 'rules.json'), JSON.stringify({rules: [base,
    {...base, id: 'ca-perch-bays', jurisdiction: 'california-san-francisco', area: {name: 'San Francisco Bay and San Pablo Bay'}}]}));
  const out = join(dir, 'out.json');
  const r = spawnSync(process.execPath, [script, dir, out], {encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).skipped_restricted_area, 1);
  const rows = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(rows.map(x => [x.id, x.jurisdiction, x.species_key]).sort(), [
    ['ca-perch', 'california-central', 'surfperch'], ['ca-perch', 'california-mendocino', 'surfperch'],
    ['ca-perch', 'california-northern', 'surfperch'], ['ca-perch', 'california-southern', 'surfperch']]);
});
