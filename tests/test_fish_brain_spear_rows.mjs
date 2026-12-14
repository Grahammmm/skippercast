// Fish Brain wave 2 sp (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice sp): spearfishing reads the rules table's
// diving and spearfishing rows ("Mode: dive_spear.") in the area rules line and the area's day line, instead of every
// way's rows together. Contracts: (1) on the committed table with every row approved, January rockfish, lingcod, cabezon,
// kelp greenling and sheephead read open for a diver in Morro Bay while every row together and the boat rows stay
// double-check, and the divers' lobster rows read as the hoop-net rows do; (2) a dive-only closure closes a diver and not a
// boat angler; a "shore, pier, dive_spear" or "all" row binds a diver, a boat-only row does not; a fish with no row for
// divers is double-check with 0 rows; (3) the spot and week gates keep the three ways they have trips for; (4) a closure
// for divers leads the spearfisher's day line as a skip. Offline.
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
const {areaRules} = await import('../server/advisor/fish-brain-area-rules.ts');
const {RULE_MODES, TABLE_WAYS} = await import('../server/advisor/score/legal.ts');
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
const days = x => [x.rows, ...x.days];

dbTest('wave 2 sp: on the committed table, January groundfish and sheephead are open for a diver, not from a boat', async t => {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(Date.parse('2026-12-10T16:00:00Z')), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active'");
  const fish = ['rockfish', 'lingcod', 'cabezon', 'kelp-greenling', 'sheephead'];
  const jan = await areaRules(db, 'morro-bay', Date.parse('2027-01-15T20:00:00Z'), [...fish, 'lobster']);
  for (const f of fish) {
    const x = one(jan, f);
    // Every row together disagrees; the boat rows are a double-check (groundfish: the closure window is in words) or closed
    // (sheephead: the boat season opens Mar 1).
    assert.deepEqual([x.days, x.ways.dive_spear.days], [['double-check', 'double-check'], ['open', 'open']], f);
    assert.ok(!x.ways.boat.days.includes('open'), `${f} boat ${x.ways.boat.days}`);
    // Only the rows that bind a diver: fewer than every row together.
    assert.ok(x.ways.dive_spear.rows > 0 && x.ways.dive_spear.rows < x.rows, `${f} ${JSON.stringify(x)}`);
  }
  // The divers' lobster rows carry the same season as the hoop-net rows: the reading does not change.
  const lobster = one(jan, 'lobster');
  assert.deepEqual(lobster.ways.dive_spear.days, lobster.days);
});

dbTest('wave 2 sp: a dive-only row binds a diver and not a boat; "all" and the shore and dive exemption bind a diver', async t => {
  const db = rows(t, [
    // A dive season closed on Jan 1 beside a year-round boat row.
    {species: 'cabezon', label: 'a boat', notes: 'Mode: boat.'}, {species: 'cabezon', label: 'b dive', open: '04-01', close: '12-31', notes: 'Mode: dive_spear.'},
    // A boat closure beside the shore and dive exemption: a diver reads the exemption alone.
    {species: 'lingcod', label: 'a boat', open: '04-01', close: '12-31', notes: 'Mode: boat.'}, {species: 'lingcod', label: 'b exempt', notes: 'Mode: shore, pier, dive_spear.'},
    // "all" binds every way; a boat-only fish has no row for a diver.
    {species: 'sheephead', notes: 'Mode: all.'}, {species: 'halibut', notes: 'Mode: boat.'},
  ]);
  const b = await areaRules(db, 'morro-bay', NEW_YEAR, ['cabezon', 'lingcod', 'sheephead', 'halibut']);
  assert.deepEqual(b.dates, ['2026-12-31', '2027-01-01']);
  assert.deepEqual([days(one(b, 'cabezon').ways.dive_spear), days(one(b, 'cabezon').ways.boat)], [[1, 'open', 'closed'], [1, 'open', 'open']]);
  assert.deepEqual([days(one(b, 'lingcod').ways.dive_spear), days(one(b, 'lingcod').ways.boat), days(one(b, 'lingcod').ways.shore)],
    [[1, 'open', 'open'], [1, 'open', 'closed'], [1, 'open', 'open']]);
  assert.deepEqual(days(one(b, 'sheephead').ways.dive_spear), [1, 'open', 'open']);
  const h = one(b, 'halibut').ways.dive_spear;
  assert.deepEqual([...days(h), h.checked], [0, 'double-check', 'double-check', null]);
  assert.equal(b.modes.spear, 'dive_spear');
});

test('wave 2 sp: the spot and week gates keep their three ways; the area line reads the fourth', () => {
  assert.deepEqual(RULE_MODES, ['shore', 'pier', 'boat']);
  assert.deepEqual(TABLE_WAYS, ['shore', 'pier', 'boat', 'dive_spear']);
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-sp-')), 'sp.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {areaDay} from './web/admin/fish-brain-area-day.tsx';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}

dbTest('wave 2 sp: a closure for divers leads the spearfisher\'s day line as a skip; a boat angler reads the boat rows', async t => {
  const m = await loadUi();
  const db = rows(t, [{species: 'cabezon', label: 'a boat', notes: 'Mode: boat.'}, {species: 'cabezon', label: 'b dive', open: '04-01', close: '12-31', notes: 'Mode: dive_spear.'}]);
  const rules = await areaRules(db, 'morro-bay', NEW_YEAR, ['cabezon']);
  const day = mode => m.areaDay({areaName: 'Morro Bay & Avila', target: 'cabezon', targetName: 'Cabezon', mode, read: {region: 'morro-bay', rules, state: 'ready'},
    sea: null, support: {support: 'seasonal-card', why: 'drivers only'}});
  const spear = day('spear');
  assert.deepEqual(spear.map(r => [r.decision, r.headline]), [['cannot-recommend', 'Can’t tell'], ['do-not-target', 'Skip']]);
  assert.equal(spear[1].reasons[0], 'Cabezon by diving or spearfishing is closed in the Morro Bay & Avila rules table');
  // Open for divers today, but no sea reading: can't tell, the missing check first.
  assert.deepEqual(spear[0].reasons, ['No sea reading for this area', 'Cabezon by diving or spearfishing is open in the rules table']);
  assert.deepEqual(day('private_boat').map(r => r.decision), ['cannot-recommend', 'cannot-recommend']);
});

dbTest('wave 2 sp: the other order, with a sea read out of date: the diver closure still leads, the open day waits for the sea', async t => {
  const m = await loadUi();
  // Closed for divers on Dec 31, open from Jan 1: the reverse of the test above.
  const db = rows(t, [{species: 'cabezon', label: 'a boat', notes: 'Mode: boat.'}, {species: 'cabezon', label: 'b dive', open: '01-01', close: '12-30', notes: 'Mode: dive_spear.'}]);
  const rules = await areaRules(db, 'morro-bay', NEW_YEAR, ['cabezon']);
  // A sea block for the same days whose door read is out of date (seaOld); it is never read past its dates.
  const day = mode => m.areaDay({areaName: 'Morro Bay & Avila', target: 'cabezon', targetName: 'Cabezon', mode, read: {region: 'morro-bay', rules, state: 'ready'},
    sea: {dates: [...rules.dates]}, seaOld: true, support: {support: 'seasonal-card', why: 'drivers only'}});
  const spear = day('spear');
  assert.deepEqual(spear.map(r => [r.date, r.decision, r.headline]), [['2026-12-31', 'do-not-target', 'Skip'], ['2027-01-01', 'cannot-recommend', 'Can’t tell']]);
  assert.deepEqual(spear[0].reasons, ['Cabezon by diving or spearfishing is closed in the Morro Bay & Avila rules table', 'The sea reading is out of date (a fishing block ended, or it is over 15 minutes old): reading the sea again']);
  assert.deepEqual(spear[1].reasons, ['The sea reading is out of date (a fishing block ended, or it is over 15 minutes old): reading the sea again', 'Cabezon by diving or spearfishing is open in the rules table']);
  // A boat angler reads the year-round boat row: open both days, and still no call while the sea is old.
  assert.deepEqual(day('private_boat').map(r => r.decision), ['cannot-recommend', 'cannot-recommend']);
});
