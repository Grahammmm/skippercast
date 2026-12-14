// Fish Brain wave 2 aw (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice aw): the area rules line reads the rows for
// the chosen way of fishing (server/advisor/fish-brain-area-rules.ts `ways`/`modes`, web/admin/fish-brain-area-rules.tsx).
// Contracts: (1) on the committed table with the central rows approved, January rockfish reads open from shore and pier and
// double-check from a boat, while every way's rows together stay double-check; in December every way reads alike; (2) a row
// whose "Mode:" names only other ways is left out of a way's reading (both label orders); a row with no mode, "Mode: all"
// or an unknown word binds every way; a way with no row of its own is double-check with 0 rows; (3) every catalog way of
// fishing maps to a table way (kayak and charter fish from a boat), spearfishing to none; (4) the trip controls show the
// chosen way's reading and say which, spearfishing and no way read every way's rows together and say so. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
globalThis.REGIONS ??= {};
for (const id of readdirSync(new URL('../regions/', import.meta.url))) {
  if (existsSync(new URL(`../regions/${id}/region.json`, import.meta.url))) globalThis.REGIONS[id] ??= read(`../regions/${id}/region.json`);
}
const {areaRules, MODE_RULE_WAY} = await import('../server/advisor/fish-brain-area-rules.ts');
const {CATALOG_MODES} = await import('../server/advisor/fish-brain-catalog.ts');
const importer = await import('../scripts/advisor/import-rules.mjs');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NEW_YEAR = Date.parse('2026-12-31T20:00:00Z');
const COLS = 'id,region,jurisdiction,species_key,species_label,season_open,season_close,bag_limit,area_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at';
function rows(t, list) {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  const put = sql.prepare(`INSERT INTO advisor_rules(${COLS}) VALUES(${COLS.split(',').map(() => '?').join(',')})`);
  list.forEach((r, i) => put.run(`r${i}`, '*', 'california-central', r.species, r.label ?? r.species, r.open ?? null, r.close ?? null, 5, r.notes ?? null,
    'test', 'https://example.org', '2026-12-01T00:00:00Z', '2027-06-30', 'active', 'test', '2026-12-01T00:00:00Z'));
  return db;
}
const one = (block, target) => block.targets.find(x => x.target === target);
const byWay = x => [x.rows, ...x.days, ...['shore', 'pier', 'boat'].flatMap(w => [x.ways[w].rows, ...x.ways[w].days])];

dbTest('wave 2 aw: on the committed table, January rockfish is open from shore and pier and double-check from a boat', async t => {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(Date.parse('2026-12-10T16:00:00Z')), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active' WHERE jurisdiction='california-central'");
  const jan = one(await areaRules(db, 'morro-bay', Date.parse('2027-01-15T20:00:00Z'), ['rockfish']), 'rockfish');
  assert.deepEqual([jan.days, jan.ways.shore.days, jan.ways.pier.days, jan.ways.boat.days],
    [['double-check', 'double-check'], ['open', 'open'], ['open', 'open'], ['double-check', 'double-check']]);
  // The boat-only rows are not the shore angler's, and the shore-only rows not the boat's: each way reads fewer rows.
  assert.ok(jan.ways.shore.rows > 0 && jan.ways.shore.rows < jan.rows && jan.ways.boat.rows > 0 && jan.ways.boat.rows < jan.rows, JSON.stringify(jan));
  // In December the rows agree: every way reads what every row together reads.
  const dec = await areaRules(db, 'morro-bay', Date.parse('2026-12-14T20:00:00Z'), ['rockfish', 'lingcod', 'surfperch']);
  for (const x of dec.targets) for (const w of ['shore', 'pier', 'boat']) assert.deepEqual(x.ways[w].days, x.days, `${x.target} ${w}`);
});

dbTest('wave 2 aw: a row for other ways only is left out; no mode, "all" or an unknown word binds every way', async t => {
  const db = rows(t, [
    // A boat season (closed on Jan 1) beside a shore and pier row, in both label orders.
    {species: 'cabezon', label: 'a boat', open: '04-01', close: '12-31', notes: 'Mode: boat.'}, {species: 'cabezon', label: 'b shore', notes: 'Mode: shore, pier.'},
    {species: 'kelp-bass', label: 'b boat', open: '04-01', close: '12-31', notes: 'Mode: boat.'}, {species: 'kelp-bass', label: 'a shore', notes: 'Mode: shore, pier.'},
    // A row with no mode (closed both days) binds every way: beside a shore row the shore reading disagrees.
    {species: 'bonito', label: 'a', open: '03-15', close: '06-15'}, {species: 'bonito', label: 'b', notes: 'Mode: shore.'},
    {species: 'jacksmelt', open: '03-15', close: '06-15', notes: 'Mode: drone.'},
    {species: 'lingcod', label: 'a', notes: 'Mode: all.'}, {species: 'lingcod', label: 'b', open: '03-15', close: '06-15', notes: 'Mode: boat.'},
    {species: 'halibut', notes: 'Mode: boat.'},
  ]);
  const b = await areaRules(db, 'morro-bay', NEW_YEAR, ['cabezon', 'kelp-bass', 'bonito', 'jacksmelt', 'lingcod', 'halibut']);
  assert.deepEqual(b.dates, ['2026-12-31', '2027-01-01']);
  //                     all rows + days            shore              pier                boat
  assert.deepEqual(byWay(one(b, 'cabezon')), [2, 'open', 'double-check', 1, 'open', 'open', 1, 'open', 'open', 1, 'open', 'closed']);
  assert.deepEqual(byWay(one(b, 'kelp-bass')), byWay(one(b, 'cabezon')));
  assert.deepEqual(byWay(one(b, 'bonito')), [2, 'double-check', 'double-check', 2, 'double-check', 'double-check', 1, 'closed', 'closed', 1, 'closed', 'closed']);
  assert.deepEqual(byWay(one(b, 'jacksmelt')), [1, 'closed', 'closed', 1, 'closed', 'closed', 1, 'closed', 'closed', 1, 'closed', 'closed']);
  assert.deepEqual(byWay(one(b, 'lingcod')), [2, 'double-check', 'double-check', 1, 'open', 'open', 1, 'open', 'open', 2, 'double-check', 'double-check']);
  // A boat-only fish: no shore or pier row of its own, so never open from shore (0 rows, no review day).
  const h = one(b, 'halibut');
  assert.deepEqual(byWay(h), [1, 'open', 'open', 0, 'double-check', 'double-check', 0, 'double-check', 'double-check', 1, 'open', 'open']);
  assert.deepEqual([h.ways.shore.checked, h.ways.boat.checked], [null, '2026-12-01']);
  // No table: no reading at all, ways included.
  assert.equal((await areaRules(null, 'morro-bay', NEW_YEAR)).targets, null);
});

test('wave 2 aw: every catalog way of fishing maps to a table way; kayak and charter fish from a boat, spear dives (sp)', () => {
  assert.deepEqual(Object.keys(MODE_RULE_WAY).sort(), CATALOG_MODES.map(m => m.id).sort());
  assert.deepEqual(MODE_RULE_WAY, {private_boat: 'boat', charter: 'boat', kayak: 'boat', shore: 'shore', pier: 'pier', spear: 'dive_spear'});
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-aw-')), 'aw.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {AreaRulesLine} from './web/admin/fish-brain-area-rules.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

dbTest('wave 2 aw: the trip controls show the chosen way\'s reading and say which; no way reads every row', async t => {
  const m = await loadUi();
  const db = rows(t, [
    {species: 'cabezon', label: 'a boat', open: '04-01', close: '12-31', notes: 'Mode: boat.'}, {species: 'cabezon', label: 'b shore', notes: 'Mode: shore, pier.'},
    {species: 'halibut', notes: 'Mode: boat.'},
  ]);
  const block = await areaRules(db, 'morro-bay', NEW_YEAR, ['cabezon', 'halibut']);
  const line = (target, mode, modeLabel, rules = block) => text(m.render(m.h(m.AreaRulesLine, {rules, target, targetName: target === 'cabezon' ? 'Cabezon' : 'California halibut', mode, modeLabel})));
  const shore = line('cabezon', 'shore', 'Shore');
  assert.match(shore, /For Shore: the rows for fishing from shore \(a row only for other ways is left out\)\. Cabezon , Morro Bay & Avila \(1 row, oldest checked 2026-12-01\): Today, Thu, Dec 31: open Tomorrow, Fri, Jan 1: open/);
  assert.doesNotMatch(shore, /Double-check:/);
  assert.match(line('cabezon', 'kayak', 'Kayak'), /For Kayak: the rows for fishing from a boat .* \(1 row, oldest checked 2026-12-01\): Today, Thu, Dec 31: open Tomorrow, Fri, Jan 1: closed/);
  // Wave 2 sp: spearfishing reads the diving rows; cabezon has none here, so it is said. A block from before sp (spear
  // mapped to none) still reads every way's rows together and says so.
  const spear = line('cabezon', 'spear', 'Spearfishing');
  assert.match(spear, /For Spearfishing: the rows for fishing by diving or spearfishing \(a row only for other ways is left out\)\. The rules table has no Cabezon row for fishing by diving or spearfishing in Morro Bay & Avila: check the current CDFW rules\./);
  const before = line('cabezon', 'spear', 'Spearfishing', {...block, modes: {...block.modes, spear: null}});
  assert.match(before, /For Spearfishing: every way's rows together \(the table has no separate reading for it\)\. Cabezon , Morro Bay & Avila \(2 rows, oldest checked 2026-12-01\): Today, Thu, Dec 31: open Tomorrow, Fri, Jan 1: double-check Double-check:/);
  assert.match(line('cabezon', ''), /Every way of fishing together \(choose a way of fishing to read its own rows\)\. Cabezon .*\(2 rows/);
  // A fish with rows only for other ways: said, never a day reading.
  const pier = line('halibut', 'pier', 'Pier');
  assert.match(pier, /For Pier: the rows for fishing from a pier .* The rules table has no California halibut row for fishing from a pier in Morro Bay & Avila: check the current CDFW rules\./);
  assert.doesNotMatch(pier, /Today|: open|: closed/);
  // A block without per-way readings (no `ways`) falls back to every row together and says so.
  const flat = {...block, targets: block.targets.map(({ways, ...x}) => x)};
  assert.match(line('cabezon', 'shore', 'Shore', flat), /For Shore: every way's rows together .*\(2 rows.*Jan 1: double-check/);
});
