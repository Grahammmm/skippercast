// Fish Brain wave 2 ar, review return (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice ar; PR #4489 RETURN at
// 4dd550fc): the area rules line must not give a definite open or closed where the table's coverage is known to be
// incomplete or misread, and must not show a reading after the area's today is over. Contracts: (1) on the real dataset
// seeded as the deploy seeds it, every row approved, a January day in the central boat closure never reads lingcod, cabezon
// or kelp greenling open (their season rows are the rockfish rows whose label names them) and December stays open; (2) the
// southern white seabass row, the spring 1-fish sub-rule with no statewide row beside it, reads double-check all year, not
// closed outside spring, and with a statewide row beside it the day reads as that row does; (3) a sub-rule never decides a
// day alone, in either row order; (4) a mounted line across the area's midnight never shows yesterday's Today, re-reads the
// table and shows the new day; a block with no time zone is never shown. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
globalThis.REGIONS ??= {};
for (const id of readdirSync(new URL('../regions/', import.meta.url))) {
  if (existsSync(new URL(`../regions/${id}/region.json`, import.meta.url))) globalThis.REGIONS[id] ??= read(`../regions/${id}/region.json`);
}
const {areaRules} = await import('../server/advisor/fish-brain-area-rules.ts');
const {everyRowLegal, isSubRule} = await import('../server/advisor/score/legal.ts');
const importer = await import('../scripts/advisor/import-rules.mjs');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const SEEDED = Date.parse('2026-12-10T16:00:00Z');
const seeded = t => {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.datasetRows(SEEDED), {origin: importer.DATASET_ORIGIN}));
  sql.exec("UPDATE advisor_rules SET status='active'");
  return {db, sql};
};
const one = (block, target) => block.targets.find(x => x.target === target);

dbTest('the real table, every row approved: no January boat-closure open for lingcod, cabezon or kelp greenling', async t => {
  const {db} = seeded(t);
  const fish = ['lingcod', 'cabezon', 'kelp-greenling'];
  const jan = await areaRules(db, 'morro-bay', Date.parse('2027-01-15T18:00:00Z'), fish);
  assert.deepEqual(jan.dates, ['2027-01-15', '2027-01-16']);
  for (const target of fish) {
    const x = one(jan, target);
    assert.deepEqual(x.days, ['double-check', 'double-check'], `${target}: the boat season row names it and leaves January out`);
    assert.ok(x.rows > 1, `${target}: its own statewide row and the groundfish rows naming it (${x.rows})`);
  }
  const dec = await areaRules(db, 'morro-bay', Date.parse('2026-12-14T18:00:00Z'), fish);
  for (const target of fish) assert.deepEqual(one(dec, target).days, ['open', 'open'], `${target}: December is open`);
});

dbTest('the real table, every row approved: southern white seabass is double-check outside spring, not closed', async t => {
  const {db, sql} = seeded(t);
  const at = async (region, iso) => one(await areaRules(db, region, Date.parse(iso), ['white-seabass']), 'white-seabass');
  const south = await at('san-diego', '2026-12-13T18:00:00Z');
  assert.deepEqual([south.rows, ...south.days], [1, 'double-check', 'double-check'], 'the spring sub-rule alone never reads closed');
  assert.deepEqual((await at('morro-bay', '2026-12-13T18:00:00Z')).days, ['open', 'open'], 'the central 3-fish row is a season');
  // Once the rules owner adds the statewide row for the south, a December day reads as that row does.
  sql.exec(`INSERT INTO advisor_rules(id, region, jurisdiction, species_key, species_label, size_min_in, size_max_in, bag_limit, bag_notes,
    depth_limit_ft, gear_notes, season_open, season_close, area_notes, source_name, source_url, reviewed_at, review_due, status, updated_by, updated_at)
    SELECT 'ws-south-statewide', region, 'california-southern', species_key, species_label, size_min_in, size_max_in, bag_limit, bag_notes,
    depth_limit_ft, gear_notes, season_open, season_close, area_notes, source_name, source_url, reviewed_at, review_due, status, updated_by, updated_at
    FROM advisor_rules WHERE species_key = 'white-seabass' AND jurisdiction = 'california-central'`);
  const both = await at('san-diego', '2026-12-13T18:00:00Z');
  assert.deepEqual([both.rows, ...both.days], [2, 'open', 'open']);
});

test('a sub-rule never decides a day alone, in either row order', () => {
  const row = (label, extra = {}) => ({species_key: 'white-seabass', species_label: label, applies_as: 'species', season_open: null, season_close: null,
    bag_limit: 3, stale: false, review_due: '2027-06-30', reviewed_at: '2026-12-06T00:00:00.000Z', area_notes: null, ...extra});
  const sub = row('White seabass', {season_open: '03-15', season_close: '06-15', bag_limit: 1,
    area_notes: 'South of Point Conception Mode: all. Seasonal sub-rule of the statewide 3-fish rule.'});
  const statewide = row('White seabass', {season_open: '01-01', season_close: '12-31', area_notes: 'Statewide Mode: all.'});
  const closedAll = row('White seabass closed', {bag_limit: 0});
  const DEC = '2026-12-13', APR = '2027-04-01';
  assert.ok(isSubRule(sub) && !isSubRule(statewide) && !isSubRule(row('x', {area_notes: 'Subrules elsewhere'})));
  assert.deepEqual(everyRowLegal([sub], 'white-seabass', [DEC, APR]), {species: 'white-seabass', checked: '2026-12-06', double_check: [DEC, APR]},
    'alone: never closed outside its window, never open inside it');
  for (const rows of [[sub, statewide], [statewide, sub]]) {
    assert.deepEqual(everyRowLegal(rows, 'white-seabass', [DEC, APR]), {species: 'white-seabass', checked: '2026-12-06'}, 'beside a season row: open');
  }
  for (const rows of [[sub, closedAll], [closedAll, sub]]) {
    assert.deepEqual(everyRowLegal(rows, 'white-seabass', [DEC, APR]), {species: 'white-seabass', checked: '2026-12-06', closed: [DEC], double_check: [APR]},
      'outside its window the sub-rule drops out and the closure decides; inside, the two disagree');
  }
  assert.deepEqual(everyRowLegal([{...sub, stale: true}, statewide], 'white-seabass', [APR]).double_check, [APR], 'a sub-rule in review inside its window');
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const root = fileURLToPath(new URL('..', import.meta.url));
  const page = join(root, 'web/admin/fish-brain-area-rules.tsx');
  const out = join(await mkdtemp(join(tmpdir(), 'fb-ar-day-')), 'ar.mjs');
  await build({stdin: {resolveDir: root, loader: 'ts', contents: `
    export {AreaRulesToday, AREA_RULES_COPY, DAY_CHECK_MS, areaToday, isCurrent} from './web/admin/fish-brain-area-rules.tsx';
    export * from './tests/fixtures/fish_brain_area_rules/runtime.mjs';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact',
  plugins: [{name: 'area-rules-hooks', setup(b) {
    b.onResolve({filter: /^preact\/hooks$/}, args => args.importer === page ? {path: join(root, 'tests/fixtures/fish_brain_area_rules/runtime.mjs')} : undefined);
  }}]});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

function harness(t, m) {
  const saved = {fetch: globalThis.fetch, now: Date.now, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval};
  const clock = {now: 0}, timers = new Map(), reads = [];
  let next = 1;
  globalThis.fetch = url => new Promise((resolve, reject) => reads.push({url, resolve: body => resolve({ok: true, json: async () => body}), reject}));
  Date.now = () => clock.now;
  globalThis.setInterval = (fn, ms) => { timers.set(next, {fn, ms}); return next++; };
  globalThis.clearInterval = id => { timers.delete(id); };
  m.reset();
  t.after(() => { m.cleanup(); Object.assign(globalThis, {fetch: saved.fetch, setInterval: saved.setInterval, clearInterval: saved.clearInterval}); Date.now = saved.now; });
  const render = () => {
    m.runtime.cursor = 0;
    const html = m.render(m.h(m.AreaRulesToday, {region: 'morro-bay', target: 'cabezon', targetName: 'Cabezon'}));
    for (const effect of m.runtime.effects.splice(0)) effect();
    return text(html);
  };
  const settle = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); return render(); };
  const tick = () => { for (const {fn} of [...timers.values()]) fn(); };
  return {clock, timers, reads, render, settle, tick};
}

dbTest('a line left open across the area\'s midnight never shows yesterday\'s Today; it re-reads and shows the new day', async t => {
  const m = await loadUi();
  const {db} = seeded(t);
  const h = harness(t, m);
  // 23:50 on Dec 31 in Morro Bay (PST, UTC-8).
  h.clock.now = Date.parse('2027-01-01T07:50:00Z');
  const dec31 = await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']);
  assert.deepEqual([dec31.dates, dec31.timezone, m.areaToday(dec31.timezone, h.clock.now)], [['2026-12-31', '2027-01-01'], 'America/Los_Angeles', '2026-12-31']);
  assert.match(h.render(), /Reading the rules table/);
  assert.equal(h.reads.length, 1);
  h.reads[0].resolve(dec31);
  const before = await h.settle();
  assert.match(before, /Today, Thu, Dec 31: open Tomorrow, Fri, Jan 1: double-check/);
  assert.equal(h.timers.size, 1);
  assert.equal([...h.timers.values()][0].ms, m.DAY_CHECK_MS);
  // Before midnight the check changes nothing.
  h.tick();
  assert.match(await h.settle(), /Today, Thu, Dec 31: open/);
  assert.equal(h.reads.length, 1);
  // 00:00:30 on Jan 1: any render before the check fires already withholds the old reading.
  h.clock.now = Date.parse('2027-01-01T08:00:30Z');
  const stale = h.render();
  assert.match(stale, new RegExp(m.AREA_RULES_COPY.stale.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(stale, /Today|Tomorrow|: open|: closed/);
  h.tick();
  const pending = await h.settle();
  assert.equal(h.reads.length, 2, 'the check reads the table again');
  assert.match(h.reads[1].url, /\/api\/admin\/fish-brain\/rules\?region=morro-bay$/);
  assert.doesNotMatch(pending, /Dec 31|: open/);
  h.reads[1].resolve(await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']));
  assert.match(await h.settle(), /Today, Fri, Jan 1: double-check Tomorrow, Sat, Jan 2: double-check/);
  // A server that still answers with the old day (its clock behind) is withheld too, and read again at the next check.
  h.clock.now = Date.parse('2027-01-02T08:00:30Z');
  h.tick();
  await h.settle();
  h.reads[2].resolve(dec31);
  assert.doesNotMatch(await h.settle(), /Today|: open/);
});

test('a block with no time zone (or one that cannot be read) is never shown as today', async t => {
  const m = await loadUi();
  const h = harness(t, m);
  h.clock.now = Date.parse('2026-12-31T20:00:00Z');
  h.render();
  const block = {region_name: 'Morro Bay & Avila', dates: ['2026-12-31', '2027-01-01'], scope: 's', missing: null,
    targets: [{target: 'cabezon', rows: 1, checked: '2026-12-01', days: ['open', 'open']}]};
  h.reads[0].resolve(block);
  assert.doesNotMatch(await h.settle(), /Today|: open/);
  assert.equal(m.areaToday('Not/AZone', h.clock.now), null);
  assert.equal(m.areaToday('America/Los_Angeles', h.clock.now), '2026-12-31');
  // The cutoff is the area's own midnight: one second before, at and after it (PST, UTC-8).
  const la = {...block, timezone: 'America/Los_Angeles'};
  assert.deepEqual(['2027-01-01T07:59:59Z', '2027-01-01T08:00:00Z', '2027-01-01T08:00:01Z'].map(iso => m.isCurrent(la, Date.parse(iso))), [true, false, false]);
  assert.equal(m.isCurrent({...la, dates: ['2027-01-01', '2027-01-02']}, Date.parse('2027-01-01T08:00:00Z')), true);
});
