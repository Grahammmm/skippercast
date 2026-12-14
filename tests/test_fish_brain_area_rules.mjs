// Fish Brain wave 2 ar (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice ar): every door area's catalog targets read
// open, closed or double-check today and tomorrow in that area's rules table (server/advisor/fish-brain-area-rules.ts).
// Contracts: (1) the area's own local today and the next day, across midnight UTC and the new year; (2) a day is open only
// when every one of the target's rows is reviewed, in date and open, closed only when every row says closed, else
// double-check (no row, a row in review or past its review day, rows that disagree); (3) no table or a failed read is no
// reading with the reason, never an open; an unknown area is null; (4) on the dataset seeded as the deploy seeds it, every
// area answers every catalog target, all double-check while the rows are in review; (5) the trip controls show the chosen
// fish's line with its scope. Offline.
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
// The worker build injects the region manifests (server/globals.d.ts); lookupRules reads each area's jurisdiction from them.
globalThis.REGIONS ??= {};
for (const id of readdirSync(new URL('../regions/', import.meta.url))) {
  if (existsSync(new URL(`../regions/${id}/region.json`, import.meta.url))) globalThis.REGIONS[id] ??= read(`../regions/${id}/region.json`);
}
const {areaRules, isArea, nextDay, AREA_RULES_VERSION} = await import('../server/advisor/fish-brain-area-rules.ts');
const {CATALOG_TARGETS} = await import('../server/advisor/fish-brain-catalog.ts');
const {DOOR_REGIONS} = await import('../server/advisor/fish-brain-door.ts');
const importer = await import('../scripts/advisor/import-rules.mjs');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NOW = Date.parse('2026-12-13T18:00:00Z');
const COLS = 'id,region,jurisdiction,species_key,species_label,season_open,season_close,bag_limit,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at';
function rows(t, list) {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  const put = sql.prepare(`INSERT INTO advisor_rules(${COLS}) VALUES(${COLS.split(',').map(() => '?').join(',')})`);
  list.forEach((r, i) => put.run(`r${i}`, r.region ?? '*', r.jurisdiction ?? 'california-central', r.species, r.label ?? r.species, r.open ?? null, r.close ?? null,
    r.bag ?? 5, 'test', 'https://example.org', '2026-12-01T00:00:00Z', r.due ?? '2027-06-30', r.status ?? 'active', 'test', '2026-12-01T00:00:00Z'));
  return db;
}
const one = (block, target) => block.targets.find(x => x.target === target);

test('wave 2 ar: the area\'s own today and tomorrow, across midnight UTC and the new year', async () => {
  assert.deepEqual([nextDay('2026-12-13'), nextDay('2026-12-31'), nextDay('2028-02-28')], ['2026-12-14', '2027-01-01', '2028-02-29']);
  // 06:30 UTC on Dec 14 is still Dec 13 on the California coast.
  assert.deepEqual((await areaRules(null, 'san-diego', Date.parse('2026-12-14T06:30:00Z'))).dates, ['2026-12-13', '2026-12-14']);
  assert.deepEqual((await areaRules(null, 'san-diego', Date.parse('2026-12-14T08:30:00Z'))).dates, ['2026-12-14', '2026-12-15']);
  assert.deepEqual((await areaRules(null, 'crescent-city', Date.parse('2026-12-31T20:00:00Z'))).dates, ['2026-12-31', '2027-01-01']);
});

test('wave 2 ar: no table or a failed read is no reading with the reason; an unknown area is null', async () => {
  const none = await areaRules(null, 'morro-bay', NOW);
  assert.deepEqual([none.version, none.label, none.region_id, none.region_name, none.jurisdiction, none.targets],
    [AREA_RULES_VERSION, 'early, unproven', 'morro-bay', 'Morro Bay & Avila', 'california-central', null]);
  assert.match(none.missing, /could not be read: no fish is confirmed open/);
  const broken = {prepare() { throw new Error('D1 down'); }};
  const failed = await areaRules(broken, 'morro-bay', NOW);
  assert.equal(failed.targets, null);
  assert.match(failed.missing, /could not be read/);
  assert.equal(await areaRules(null, 'morro-bay-x', NOW), null);
  assert.equal(await areaRules(null, 'constructor', NOW), null);
  assert.deepEqual([isArea('morro-bay'), isArea(''), isArea('toString')], [true, false, false]);
});

dbTest('wave 2 ar: open only when every row is reviewed, in date and open; closed only when every row is closed', async t => {
  const db = rows(t, [
    {species: 'jacksmelt'},                                                       // year-round, active
    {species: 'cabezon', open: '01-01', close: '12-31'}, {species: 'cabezon', label: 'cabezon boat', open: '04-01', close: '12-31'},
    {species: 'bonito', open: '03-15', close: '06-15'}, {species: 'bonito', label: 'bonito b', open: '03-01', close: '06-30'},
    {species: 'surfperch', due: '2026-12-31'},                                    // its review day ends today
    {species: 'lingcod', status: 'review'},
    {species: 'kelp-greenling', jurisdiction: 'california-southern'},              // another area's row only
    {species: 'halibut', region: 'morro-bay'},                                     // a row for this region only
    {species: 'rockfish'},                                                         // a parent group's row only, for vermilion
    // A known closure beside a row in review, in both label orders (lookupRules sorts by label): never open, never closed.
    {species: 'yellowtail', label: 'a closed', open: '03-15', close: '06-15'}, {species: 'yellowtail', label: 'b review', status: 'review'},
    {species: 'kelp-bass', label: 'b closed', open: '03-15', close: '06-15'}, {species: 'kelp-bass', label: 'a review', status: 'review'},
  ]);
  const b = await areaRules(db, 'morro-bay', Date.parse('2026-12-31T20:00:00Z'), ['jacksmelt', 'cabezon', 'bonito', 'surfperch', 'lingcod', 'kelp-greenling', 'halibut', 'vermilion',
    'yellowtail', 'kelp-bass']);
  assert.deepEqual(b.dates, ['2026-12-31', '2027-01-01']);
  assert.deepEqual(b.targets.map(x => [x.target, x.rows, x.checked, ...x.days]), [
    ['jacksmelt', 1, '2026-12-01', 'open', 'open'],
    // Both rows open on Dec 31; on Jan 1 the year-round row is open and the boat row closed: they disagree.
    ['cabezon', 2, '2026-12-01', 'open', 'double-check'],
    ['bonito', 2, '2026-12-01', 'closed', 'closed'],
    ['surfperch', 1, '2026-12-01', 'open', 'double-check'],
    ['lingcod', 1, '2026-12-01', 'double-check', 'double-check'],
    ['kelp-greenling', 0, null, 'double-check', 'double-check'],
    ['halibut', 1, '2026-12-01', 'open', 'open'],
    // The parent group's rockfish row is not vermilion's own: no row of its own, so never open and no row counted.
    ['vermilion', 0, null, 'double-check', 'double-check'],
    ['yellowtail', 2, '2026-12-01', 'double-check', 'double-check'],
    ['kelp-bass', 2, '2026-12-01', 'double-check', 'double-check'],
  ]);
  // The other jurisdiction's area reads its own row and not Morro Bay's.
  const south = await areaRules(db, 'san-diego', Date.parse('2026-12-31T20:00:00Z'), ['kelp-greenling', 'halibut']);
  assert.deepEqual(south.targets.map(x => [x.target, x.rows, ...x.days]), [['kelp-greenling', 1, 'open', 'open'], ['halibut', 0, 'double-check', 'double-check']]);
});

dbTest('wave 2 ar: on the dataset as the deploy seeds it, all 21 areas answer every catalog target (in review: double-check)', async t => {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
  assert.equal(DOOR_REGIONS.length, 21);
  for (const r of DOOR_REGIONS) {
    const b = await areaRules(db, r.id, NOW);
    assert.equal(b.jurisdiction, r.jurisdiction_id, r.id);
    assert.deepEqual(b.targets.map(x => x.target), CATALOG_TARGETS.map(x => x.id), r.id);
    assert.ok(b.targets.every(x => x.days.length === 2 && x.days.every(d => d === 'double-check')), `${r.id}: rows in review are never open`);
  }
  const morro = await areaRules(db, 'morro-bay', NOW);
  assert.deepEqual(['surfperch', 'rockfish'].map(s => one(morro, s).rows), [3, 11]);
  // Approved, the central surfperch rows read open both days.
  sql.exec("UPDATE advisor_rules SET status='active' WHERE jurisdiction='california-central' AND species_key='surfperch'");
  assert.deepEqual(one(await areaRules(db, 'morro-bay', NOW), 'surfperch').days, ['open', 'open']);
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-ar-')), 'ar.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {AreaRulesLine, AREA_RULES_COPY} from './web/admin/fish-brain-area-rules.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

dbTest('wave 2 ar: the trip controls show the producer\'s reading for the chosen fish, with its scope', async t => {
  const m = await loadUi();
  const db = rows(t, [
    {species: 'cabezon', open: '01-01', close: '12-31'}, {species: 'cabezon', label: 'cabezon boat', open: '04-01', close: '12-31'},
    {species: 'bonito', open: '03-15', close: '06-15'},
  ]);
  const block = await areaRules(db, 'morro-bay', Date.parse('2026-12-31T20:00:00Z'));
  const line = (rules, target) => text(m.render(m.h(m.AreaRulesLine, {rules, target, targetName: {cabezon: 'Cabezon', bonito: 'Pacific bonito', halibut: 'California halibut'}[target]})));
  const cab = line(block, 'cabezon');
  assert.match(cab, /Rules table, whole area Every way of fishing together \(choose a way of fishing to read its own rows\)\. Cabezon , Morro Bay & Avila \(2 rows, oldest checked 2026-12-01\): Today, Thu, Dec 31: open Tomorrow, Fri, Jan 1: double-check/);
  assert.match(cab, /Double-check: a row is in review or past its review day, or the rows disagree/);
  assert.match(cab, /The whole area's rules table for one way of fishing \(every way together when none is chosen\): not a place's own rules, a protected area, a size, bag or depth limit, or a trip call\. Early, unproven\./);
  const bon = line(block, 'bonito');
  assert.match(bon, /Pacific bonito , Morro Bay & Avila \(1 row, oldest checked 2026-12-01\): Today, Thu, Dec 31: closed Tomorrow, Fri, Jan 1: closed/);
  assert.doesNotMatch(bon, /Double-check:/);
  assert.match(line(block, 'halibut'), /The rules table has no California halibut row for Morro Bay & Avila: check the current CDFW rules\./);
  // No table: the producer's own no-reading block shows its reason and no day.
  const none = line(await areaRules(null, 'morro-bay', Date.parse('2026-12-31T20:00:00Z')), 'cabezon');
  assert.match(none, /No rules reading : the rules table could not be read: no fish is confirmed open/);
  assert.doesNotMatch(none, /: open|: closed|Today/);
  // The trip controls mount it for a chosen fish, except on the FB01 card's separate call (that card carries its own reading).
  const trip = readFileSync(new URL('../web/admin/fish-brain-trip.tsx', import.meta.url), 'utf8');
  assert.match(trip, /\{t && !general \? <AreaRulesToday read=\{rulesRead\} target=\{t\.id\} targetName=\{t\.name\} mode=\{mode\} modeLabel=\{m\?\.label\} \/> : null\}/);
  assert.match(trip, /const general = choice\?\.support === 'pilot-call';/);
});
