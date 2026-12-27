// AGE-7408: what the rockfish cards and the Northern vermilion rows say across January 1, 2027, when the federal rule
// (91 FR 76986) splits the group and California's matching rule is still unconfirmed.
import assert from 'node:assert/strict';
import test from 'node:test';
import {existsSync, readdirSync, readFileSync} from 'node:fs';

const read = path => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
const CARDS = ['dist/data/regulations.json', 'dist/data/regulations-northern.json', 'dist/data/regulations-mendocino.json',
  'dist/data/regulations-san-francisco.json', 'dist/regions/southern-california/regulations.json'];
const COPIES = readdirSync(new URL('../dist/regions/', import.meta.url), {withFileTypes: true}).filter(d => d.isDirectory())
  .map(d => `dist/regions/${d.name}/regulations-startup.json`).filter(path => existsSync(new URL(`../${path}`, import.meta.url)));
const BEYOND = 'From January 1, 2027 the federal rule also opens cabezon and kelp greenling beyond 3 miles, but California’s '
  + 'matching rule is not confirmed: check CDFW before keeping one. California’s current limit is 10 rockfish, cabezon and '
  + 'greenlings combined.';
const NORTHERN = 'at most 1 copper, 2 canary, and 4 vermilion/sunset rockfish combined (from January 1, 2027: 2 vermilion/sunset beyond 3 miles).';

const rockfish = path => read(path).species.rockfish;
const said = card => card.details.join(' ');

test('every rockfish card, served copies included, keeps the combined limit and the unconfirmed state rule beyond 3 miles', () => {
  assert.ok(COPIES.length >= 20, `${COPIES.length} served copies found`);
  for (const path of [...CARDS, ...COPIES]) {
    const card = rockfish(path);
    assert.ok(said(card).includes(BEYOND), path);
    assert.doesNotMatch(said(card), /cabezon[^.]*\d+ (a day )?each/i, `${path}: no separate limit for each fish`);
  }
});

test('December 31 to January 1: no card window runs into 2027 before the April opener', () => {
  for (const path of CARDS) {
    for (const window of rockfish(path).windows) {
      assert.ok(window.end <= '2026-12-31' || window.start >= '2027-04-01' || path.includes('southern'), `${path} ${window.start}..${window.end}`);
      assert.ok(!(window.start <= '2027-01-01' && window.end >= '2027-01-01'), `${path}: open on January 1`);
    }
  }
});

test('Northern vermilion: 4 stays the figure inside 3 miles, 2 is said beyond it from January 1', () => {
  assert.ok(said(rockfish('dist/data/regulations-northern.json')).includes(NORTHERN));
  for (const region of ['crescent-city', 'trinidad-klamath', 'humboldt-bay-cape-mendocino']) {
    assert.ok(said(rockfish(`dist/regions/${region}/regulations-startup.json`)).includes(NORTHERN), region);
  }
  const rows = read('catalog/advisor/ca-rules-2026.json').filter(r => r.species_key === 'vermilion' && r.jurisdiction === 'california-northern');
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.bag_limit, 4, row.id);
    assert.equal(row.bag_notes, 'From Jan 1, 2027: 2 beyond 3 nm, 4 within (state). Within the 10-fish RCG limit.', row.id);
  }
});
