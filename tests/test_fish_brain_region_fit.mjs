// Fish Brain wave 2 rf (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice rf; DESIGN-BRAIN steps 2-3: "An unmapped
// region can still return a seasonal fit and say why it cannot name a trip"): every coarse region choice the FB03 catalog
// serves carries the door date's RecFIN month band (catalog/advisor/fishing-months.json). Contracts: (1) each of the 21 door
// regions names its coast's CRFS districts and its own harbor (the region file's `harbor`), and only districts the table
// has; (2) a boat or kayak choice reads the harbor district's boat row, a shore or pier choice the coast districts' pier
// and jetty row, the fish's own row only; charter and spearfishing have no records, a fish without a row has none: no band,
// said, never "poor"; (3) a coast in two districts has a band only when both rank the month in the same band; (4) the band
// is advice only: with or without a date every choice keeps its support level and reason, and an unsupported choice gets no
// band; without a date (or with a non-date, as Array.map's index) nothing is added; (5) the band agrees with the place
// answers' own band for the same district row; (6) the trip controls show the month line with the choice, saying it is a
// district month, not a call for this trip. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
globalThis.REGIONS ??= {'morro-bay': read('../regions/morro-bay/region.json')};
const TABLE = read('../catalog/advisor/fishing-months.json');
const {regionFit, seasonalFit, REGION_DISTRICTS, CATALOG_FIT_ROWS, FIT_ROWS} = await import('../server/advisor/fish-brain-fit.ts');
const cat = await import('../server/advisor/fish-brain-catalog.ts');
const {doorRegions} = await import('../server/advisor/fish-brain-door.ts');
const DATE = '2026-12-13';
const REGIONS = doorRegions().map(r => r.id);
const choiceOf = (b, t, m) => b.choices.find(c => c.target === t && c.mode === m);

test('wave 2 rf: every door region names its coast districts and its own harbor, in districts the table has', () => {
  assert.equal(REGIONS.length, 21);
  assert.deepEqual(Object.keys(REGION_DISTRICTS).sort(), [...REGIONS].sort());
  const known = TABLE.districts.map(d => d.district);
  for (const id of REGIONS) {
    const w = REGION_DISTRICTS[id];
    assert.equal(w.harbor, read(`../regions/${id}/region.json`).harbor.name, `${id}: the region file's own harbor`);
    assert.ok(w.coast.length >= 1 && w.coast.length <= 2 && [...w.coast, w.harbor_district].every(d => known.includes(d)), id);
  }
  // CDFW CRFS districts: Shelter Cove is Wine, Bodega (Sonoma) and Pillar Point (San Mateo) San Francisco ("Bay Area"),
  // Pigeon Point to Monterey Bay starts in San Mateo, Point Sal to Point Conception is Santa Barbara County.
  assert.equal(REGION_DISTRICTS['shelter-cove-north-mendocino'].harbor_district, 'Wine');
  assert.deepEqual(REGION_DISTRICTS['point-arena-bodega'].coast, ['Wine', 'Bay Area']);
  assert.deepEqual(REGION_DISTRICTS['santa-cruz-monterey-bay'].coast, ['Bay Area', 'Central']);
  assert.deepEqual([REGION_DISTRICTS['point-arguello-conception'].coast, REGION_DISTRICTS['point-arguello-conception'].harbor_district], [['Channel'], 'Central']);
  // Every catalog target with a row key names a row the table has.
  for (const [t, key] of Object.entries(CATALOG_FIT_ROWS)) assert.ok(cat.CATALOG_TARGETS.some(x => x.id === t) && TABLE.species[key], t);
});

test('wave 2 rf: a boat or kayak reads the harbor district boat row, a shore or pier the coast pier row; charter and spear none', () => {
  const at = (r, t, m) => regionFit(r, t, m, DATE, TABLE);
  const boat = at('san-diego', 'yellowtail', 'private_boat'), row = TABLE.districts.find(d => d.district === 'South').boat.yellowtail;
  assert.equal(boat.records, 'boat');
  assert.deepEqual(boat.districts.map(d => d.district), ['South']);
  const pts = row.filter(x => typeof x === 'number'), rank = pts.filter(x => x > row[11]).length + 1;
  assert.deepEqual([boat.districts[0].rank, boat.districts[0].of], [rank, pts.length]);
  assert.match(boat.said, new RegExp(`^December ranks \\d+\\w\\w of ${pts.length} months for Yellowtail caught from South private and rental boats, the district where boats from San Diego land`));
  assert.match(boat.said, /total catch for the district, not per angler or per place/);
  assert.deepEqual(at('san-diego', 'yellowtail', 'kayak').districts, boat.districts, 'a kayak reads the same boat row');
  // Point Sal to Point Conception is Santa Barbara coast, but its boats land at Port San Luis: Central boat records.
  assert.deepEqual(at('point-arguello-conception', 'halibut', 'private_boat').districts.map(d => d.district), ['Central']);
  assert.deepEqual(at('point-arguello-conception', 'halibut', 'pier').districts.map(d => d.district), ['Channel']);
  const shore = at('san-diego', 'surfperch', 'shore');
  assert.equal(shore.records, 'pier');
  assert.match(shore.said, /Barred Surfperch caught from South piers and jetties \(standing in for beaches\)/);
  for (const m of ['charter', 'spear']) {
    const f = at('morro-bay', 'rockfish', m);
    assert.deepEqual([f.band, f.records, f.districts], [null, null, []], m);
    assert.match(f.said, new RegExp(`none for ${m === 'charter' ? 'charter boats' : 'spearfishing'}: no seasonal band$`));
  }
  const shark = at('morro-bay', 'leopard-shark', 'shore');
  assert.deepEqual([shark.band, shark.row], [null, null]);
  assert.match(shark.said, /no row for leopard shark: no seasonal band$/);
  // The Redwood district has no rockfish genus row (only single species): no band, and no other row is borrowed.
  const redwood = at('crescent-city', 'rockfish', 'private_boat');
  assert.equal(redwood.band, null);
  assert.match(redwood.said, /RecFIN has no row for Rockfish Genus from Redwood private and rental boats/);
  // Unknown or inherited names and non-dates: nothing, never a throw.
  for (const [r, t, m, d] of [['nowhere', 'rockfish', 'private_boat', DATE], ['constructor', 'rockfish', 'private_boat', DATE],
    ['morro-bay', 'rockfish', 'private_boat', '2026-13-01'], ['morro-bay', 'rockfish', 'private_boat', 'December']]) assert.equal(regionFit(r, t, m, d, TABLE), null, `${r} ${d}`);
  assert.equal(at('morro-bay', 'constructor', 'shore').band, null);
  assert.equal(at('morro-bay', 'rockfish', '__proto__').records, null);
});

test('wave 2 rf: a coast in two districts has a band only when both put the month in the same band', () => {
  const two = (pier) => ({...TABLE, districts: [{district: 'Wine', area: 'north', ports: [], boat: {}, pier: {'barred-surfperch': pier[0]}},
    {district: 'Bay Area', area: 'north', ports: [], boat: {}, pier: {'barred-surfperch': pier[1]}}]});
  const row = (dec) => [2, 3, 4, 5, 6, 7, 7, 6, 5, 4, 3, dec];
  const agree = regionFit('point-arena-bodega', 'surfperch', 'pier', DATE, two([row(7), row(6)]));
  assert.equal(agree.band, 'favorable');
  assert.match(agree.said, /^December is a favorable month for Barred Surfperch caught from Wine and Bay Area piers and jetties: Wine ranks it 1st of 12, favorable; Bay Area ranks it 3rd of 12, favorable/);
  const differ = regionFit('point-arena-bodega', 'surfperch', 'pier', DATE, two([row(7), row(4)]));
  assert.equal(differ.band, null);
  assert.match(differ.said, /spans the Wine and Bay Area districts and RecFIN does not put December in one band .*Wine ranks it 1st of 12, favorable; Bay Area .*mixed\): no seasonal band$/);
  const half = regionFit('point-arena-bodega', 'surfperch', 'pier', DATE, two([row(7), row(null)]));
  assert.equal(half.band, null, 'one district without a December number is not agreement');
  assert.match(half.said, /Bay Area has too few December observations/);
  const flip = regionFit('point-arena-bodega', 'surfperch', 'pier', DATE, two([row(null), row(7)]));
  assert.equal(flip.band, null, 'nor in the other order');
  assert.match(flip.said, /^This coast spans .*Wine has too few December observations; Bay Area ranks it 1st of 12, favorable\): no seasonal band$/);
  const none = regionFit('point-arena-bodega', 'surfperch', 'pier', DATE, two([undefined, row(null)]));
  assert.equal(none.band, null);
  assert.match(none.said, /^RecFIN has no December band .*Wine has no row; Bay Area has too few December observations/);
  // The served table: Pigeon Point to Monterey Bay spans Bay Area and Central piers.
  const sc = regionFit('santa-cruz-monterey-bay', 'surfperch', 'pier', DATE, TABLE);
  assert.deepEqual(sc.districts.map(d => d.district), ['Bay Area', 'Central']);
  assert.equal(sc.band, sc.districts[0].band === sc.districts[1].band ? sc.districts[0].band : null);
});

test('wave 2 rf: the band is advice only; every supported choice of the 21 regions carries one, nothing else changes', () => {
  let fits = 0;
  for (const id of REGIONS) {
    const plain = cat.catalogFor(id), dated = cat.catalogFor(id, DATE);
    assert.deepEqual(dated.choices.map(({fit, ...c}) => c), plain.choices, `${id}: support and reason unchanged`);
    assert.deepEqual([dated.counts, dated.places, dated.month_of], [plain.counts, plain.places, DATE], id);
    assert.ok(plain.choices.every(c => !('fit' in c)) && !('fit_counts' in plain) && !('month_of' in plain), `${id}: no date, no band`);
    for (const c of dated.choices) {
      assert.equal(!!c.fit, c.support !== 'insufficient-evidence', `${id}/${c.target}/${c.mode}`);
      if (c.fit) { fits++; assert.ok(c.fit.said.length > 30 && c.fit.month === 'December' && (c.fit.band === null || /month$/.test(c.fit.said)), c.fit.said); }
    }
    const n = dated.fit_counts;
    assert.equal(n.favorable + n.mixed + n.poor + n.none, dated.counts['pilot-call'] + dated.counts['seasonal-card'], id);
  }
  assert.ok(fits > 500, `${fits} choices with a month line`);
  // Array.map hands catalogFor an index: not a date, so nothing is added.
  assert.ok(REGIONS.map(cat.catalogFor).every(b => !b.month_of && b.choices.every(c => !c.fit)));
  // The pilot boat call keeps its support level and also gets the month line.
  const mb = cat.catalogFor('morro-bay', DATE);
  assert.equal(choiceOf(mb, 'rockfish', 'private_boat').support, 'pilot-call');
  assert.equal(choiceOf(mb, 'rockfish', 'private_boat').fit.districts[0].district, 'Central');
});

test('wave 2 rf: a region band agrees with the place answers band for the same Central row', () => {
  for (const [t, place, mode, spotTarget] of [['surfperch', 'cayucos-beach', 'shore', 'surfperch'], ['jacksmelt', 'cayucos-pier', 'pier', 'jacksmelt'],
    ['halibut', 'port-san-luis-launch', 'private_boat', 'California halibut']]) {
    for (const date of ['2026-01-10', '2026-06-10', DATE]) {
      const r = regionFit('morro-bay', t, mode, date, TABLE);
      const s = seasonalFit({mode: mode === 'private_boat' ? 'boat' : mode, date, target: spotTarget, ...(mode === 'private_boat' ? {launch: place} : {place})}, TABLE);
      assert.equal(FIT_ROWS[spotTarget], CATALOG_FIT_ROWS[t]);
      assert.deepEqual([r.band, r.districts[0].rank, r.districts[0].of], [s.band, s.rank, s.of], `${t} ${date}`);
    }
  }
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-rf-')), 'trip.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {SupportNote, TRIP_COPY} from './web/admin/fish-brain-trip.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, '\'').replace(/\s+/g, ' ');

test('wave 2 rf: the trip controls show the month line with the choice, as a district month and not a call', async () => {
  const m = await loadUi();
  const sd = cat.catalogFor('san-diego', DATE), mb = cat.catalogFor('morro-bay', DATE);
  const pilot = {port_name: 'Morro Bay', decision: 'go', rules: [{species: 'rockfish', today: 'open'}]};
  const card = text(m.render(m.h(m.SupportNote, {choice: choiceOf(sd, 'yellowtail', 'private_boat'), targetName: 'Yellowtail', pilot})));
  assert.match(card, /Driver card only: no trip call yet/);
  assert.match(card, /Usual month \(RecFIN\) : December ranks \d+\w\w of 12 months for Yellowtail caught from South private and rental boats.*\. A month for the whole district, not a call for this trip\./);
  const call = text(m.render(m.h(m.SupportNote, {choice: choiceOf(mb, 'rockfish', 'private_boat'), targetName: 'Rockfish', pilot})));
  assert.match(call, /Separate general call.*Rockfish is open today in the rules table\. Usual month \(RecFIN\) : December ranks/);
  const none = text(m.render(m.h(m.SupportNote, {choice: choiceOf(cat.catalogFor('san-diego'), 'yellowtail', 'private_boat'), targetName: 'Yellowtail', pilot})));
  assert.doesNotMatch(none, /Usual month/);
});
