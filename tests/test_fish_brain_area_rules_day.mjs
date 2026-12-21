// Fish Brain wave 2 ar, review return (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice ar; PR #4489 RETURN at
// 4dd550fc): the area rules line must not give a definite open or closed where the table's coverage is known to be
// incomplete or misread, and must not show a reading after the area's today is over. Contracts: (1) on the real dataset
// seeded as the deploy seeds it, every row approved, a January day in the central boat closure never reads lingcod, cabezon
// or kelp greenling open (their season rows are the rockfish rows whose label names them) and December stays open; (2) the
// southern white seabass rows, the spring 1-fish sub-rule beside the statewide 3-fish row (AGE-915), read open all year;
// the sub-rule alone reads double-check, not closed outside spring, and with a statewide row beside it the day reads as
// that row does; (3) a sub-rule never decides a
// day alone, in either row order; (4) a mounted line drops yesterday's Today at the area's own midnight (clock-change days
// too) with nothing else redrawing it, re-reads the table and shows the new day; a background tab whose timers ran late
// does the same as soon as it is back; a block with no time zone is never shown. PR #4489 RETURN at 6266b13e. Wave 2 aw:
// (5) the mounted line reads the chosen way's rows (from shore, open through the central boat closure) on both sides of
// the area's midnight. Wave 2 ad (the read is the trip's useAreaRules): (6) a re-read that fails after midnight shows the
// failure, never yesterday's rows, and is tried again at the next check; (7) a new area is loading, never the old area's
// rows, and the old block's timers stop. Offline.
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

dbTest('the real table, every row approved: southern white seabass is open all year, in and out of spring', async t => {
  const {db, sql} = seeded(t);
  const at = async (region, iso) => one(await areaRules(db, region, Date.parse(iso), ['white-seabass']), 'white-seabass');
  // AGE-915 (99baf72a): the statewide 3-fish row now covers the south too, beside the spring 1-fish sub-rule, so no day
  // reads closed or double-check: CDFW 14 CCR 28.35 "(b) Season: Open all year", only the bag drops Mar 15-Jun 15. The
  // rows fall due for review 90 days after their check (2027-03-06), so the spring days are read as if re-confirmed.
  sql.exec("UPDATE advisor_rules SET review_due = '2027-12-31' WHERE species_key = 'white-seabass'");
  // The statewide row cites the approved 2027 language read 2026-12-20 (#4677), so the December day is after that check.
  for (const iso of ['2026-12-21T18:00:00Z', '2027-03-14T18:00:00Z', '2027-04-15T18:00:00Z', '2027-06-15T18:00:00Z']) {
    const south = await at('san-diego', iso);
    assert.deepEqual([south.rows, ...south.days], [2, 'open', 'open'], `${iso}: the 3-fish row and the spring sub-rule`);
  }
  assert.deepEqual((await at('morro-bay', '2026-12-21T18:00:00Z')).days, ['open', 'open'], 'the central 3-fish row is a season');
  // The southern copy is the statewide row itself: the same fields as the central copy but the jurisdiction (the importer
  // gives each table row its own id).
  const copies = sql.prepare(`SELECT jurisdiction, species_label, size_min_in, bag_limit, bag_notes, season_open, season_close, area_notes,
    source_url FROM advisor_rules WHERE species_key = 'white-seabass' AND bag_limit = 3 ORDER BY jurisdiction`).all();
  assert.deepEqual(copies.map(r => r.jurisdiction), ['california-central', 'california-mendocino', 'california-northern', 'california-san-francisco', 'california-southern']);
  for (const r of copies) assert.deepEqual({...r, jurisdiction: null}, {...copies[0], jurisdiction: null}, r.jurisdiction);
  // Without that row the spring sub-rule alone never reads closed outside its window (wave 2 ar).
  sql.exec(`DELETE FROM advisor_rules WHERE species_key = 'white-seabass' AND bag_limit = 3 AND jurisdiction = 'california-southern'`);
  const alone = await at('san-diego', '2026-12-13T18:00:00Z');
  assert.deepEqual([alone.rows, ...alone.days], [1, 'double-check', 'double-check'], 'the spring sub-rule alone never reads closed');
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
  const trip = join(root, 'web/admin/fish-brain-trip.tsx');
  const out = join(await mkdtemp(join(tmpdir(), 'fb-ar-day-')), 'ar.mjs');
  await build({stdin: {resolveDir: root, loader: 'ts', contents: `
    export {AreaRulesToday, AREA_RULES_COPY, DAY_CHECK_MS, areaToday, dayEndsAt, isCurrent} from './web/admin/fish-brain-area-rules.tsx';
    import {AreaRulesToday as Line, useAreaRules as useRead} from './web/admin/fish-brain-area-rules.tsx';
    import {h as mk} from 'preact';
    // Wave 2 ad: the trip controls hold the area's one rules read (useAreaRules) and pass it to the line.
    export function Mounted({region, ...rest}) { return mk(Line, {...rest, read: useRead(region, true)}); }
    // Wave 2 ad review RETURN at c88dac66: the trip's day line and sea block as TripControls draws them, from the trip's
    // door read (useDoor) and its rules read (tests/test_fish_brain_area_day.mjs pins the same calls in TripControls).
    import {useDoor, SEA_FRESH_MS, seaEndsAt, isSeaFresh} from './web/admin/fish-brain-trip.tsx';
    import {areaDay, AreaDayLines} from './web/admin/fish-brain-area-day.tsx';
    import {SeaToday} from './web/admin/fish-brain-sea.tsx';
    export {SEA_FRESH_MS, seaEndsAt, isSeaFresh};
    export function MountedTrip({region, target, targetName, mode}) {
      const door = useDoor(region), read = useRead(region, true), row = door.row;
      if (!row) return mk('p', null, 'door ' + door.state);
      const rows = areaDay({areaName: row.region_name, target, targetName, mode, read, sea: row.sea ?? null, seaOld: !door.seaFresh,
        support: {support: 'seasonal-card', why: 'drivers only'}});
      return mk('div', null, mk(AreaDayLines, {rows}), row.sea ? mk(SeaToday, {sea: row.sea, old: !door.seaFresh, mode}) : null);
    }
    export * from './tests/fixtures/fish_brain_area_rules/runtime.mjs';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact',
  plugins: [{name: 'area-rules-hooks', setup(b) {
    b.onResolve({filter: /^preact\/hooks$/}, args => args.importer === page || args.importer === trip ? {path: join(root, 'tests/fixtures/fish_brain_area_rules/runtime.mjs')} : undefined);
  }}]});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

function harness(t, m, props = {}, view_ = 'Mounted') {
  const saved = {fetch: globalThis.fetch, now: Date.now, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, add: globalThis.addEventListener, remove: globalThis.removeEventListener,
    document: Object.getOwnPropertyDescriptor(globalThis, 'document')};
  const clock = {now: 0}, timers = new Map(), reads = [], listeners = [];
  let next = 1;
  globalThis.fetch = url => new Promise((resolve, reject) => reads.push({url, resolve: body => resolve({ok: true, json: async () => body}), reject}));
  Date.now = () => clock.now;
  const later = repeat => (fn, ms = 0) => { timers.set(next, {fn, at: clock.now + Math.max(0, ms), every: repeat ? ms : 0}); return next++; };
  globalThis.setInterval = later(true);
  globalThis.setTimeout = later(false);
  globalThis.clearInterval = globalThis.clearTimeout = id => { timers.delete(id); };
  const listen = on => (type, fn) => { listeners.push({on, type, fn}); };
  const unlisten = on => (type, fn) => { const i = listeners.findIndex(l => l.on === on && l.type === type && l.fn === fn); if (i >= 0) listeners.splice(i, 1); };
  const doc = {visibilityState: 'visible', addEventListener: listen('document'), removeEventListener: unlisten('document')};
  Object.defineProperty(globalThis, 'document', {value: doc, configurable: true, writable: true});
  globalThis.addEventListener = listen('window');
  globalThis.removeEventListener = unlisten('window');
  m.reset();
  t.after(() => {
    m.cleanup();
    Object.assign(globalThis, {fetch: saved.fetch, setInterval: saved.setInterval, clearInterval: saved.clearInterval, setTimeout: saved.setTimeout,
      clearTimeout: saved.clearTimeout, addEventListener: saved.add, removeEventListener: saved.remove});
    Date.now = saved.now;
    if (saved.document) Object.defineProperty(globalThis, 'document', saved.document); else delete globalThis.document;
  });
  // The mounted line: drawn once, then redrawn only when one of its own setters changed a value (as Preact does), or when
  // the test changes its props (`props`, then mount() again: the parent drew it with a new area).
  let view = '';
  const frames = [];
  const draw = () => {
    m.runtime.cursor = 0;
    m.runtime.dirty = false;
    view = text(m.render(m.h(m[view_], {region: 'morro-bay', target: 'cabezon', targetName: 'Cabezon', ...props})));
    frames.push(view);
    for (const effect of m.runtime.effects.splice(0)) effect();
  };
  const flush = async () => { for (let i = 0; i < 16; i++) { await Promise.resolve(); if (m.runtime.dirty) draw(); } return view; };
  const mount = async () => { draw(); return flush(); };
  // Moves the clock to `to`, firing each due timer at its own instant; {timers: false} is a throttled background tab.
  const advance = async (to, {timers: fire = true} = {}) => {
    for (;;) {
      const due = fire ? [...timers.entries()].filter(([, x]) => x.at <= to).sort((a, b) => a[1].at - b[1].at)[0] : undefined;
      if (!due) break;
      const [id, x] = due;
      clock.now = x.at;
      if (x.every) x.at += x.every; else timers.delete(id);
      x.fn();
      await flush();
    }
    clock.now = to;
    return flush();
  };
  const emit = async type => { for (const l of listeners.filter(x => x.type === type)) l.fn(); return flush(); };
  const timeouts = () => [...timers.values()].filter(x => !x.every).map(x => new Date(x.at).toISOString());
  const polls = () => [...timers.values()].filter(x => x.every).map(x => [x.every, new Date(x.at).toISOString()]);
  // Moves every pending timeout by `ms`: a timer that runs ahead of (or behind) the wall clock.
  const shift = ms => { for (const x of timers.values()) if (!x.every) x.at += ms; };
  return {clock, timers, reads, listeners, doc, mount, flush, advance, emit, timeouts, polls, shift, props, frames};
}
const at = iso => Date.parse(iso);
const LOADING = /Reading the rules table/;
const DEC31 = /Today, Thu, Dec 31: open Tomorrow, Fri, Jan 1: double-check/;
const JAN1 = /Today, Fri, Jan 1: double-check Tomorrow, Sat, Jan 2: double-check/;

test('the area\'s day ends at its own midnight, on clock-change days too', async () => {
  const m = await loadUi();
  const LA = 'America/Los_Angeles';
  const ends = (zone, iso) => { const x = m.dayEndsAt(zone, at(iso)); return x === null ? null : new Date(x).toISOString(); };
  assert.equal(ends(LA, '2027-01-01T07:50:20Z'), '2027-01-01T08:00:00.000Z', '23:50:20 PST: the next PST midnight');
  assert.equal(ends(LA, '2027-01-01T07:59:59.999Z'), '2027-01-01T08:00:00.000Z');
  assert.equal(ends(LA, '2027-01-01T08:00:00Z'), '2027-01-02T08:00:00.000Z', 'at midnight the new day runs to the next one');
  assert.equal(ends(LA, '2027-03-14T09:00:00Z'), '2027-03-15T07:00:00.000Z', 'spring forward: a 23-hour day, 22 hours left at 01:00 PST');
  assert.equal(ends(LA, '2027-11-07T08:00:00Z'), '2027-11-08T08:00:00.000Z', 'fall back: a 25-hour day, 24 hours left at 01:00 PDT');
  assert.equal(ends('UTC', '2027-01-01T07:50:20Z'), '2027-01-02T00:00:00.000Z');
  assert.equal(ends(undefined, '2027-01-01T07:50:20Z'), null);
  assert.equal(ends('Not/AZone', '2027-01-01T07:50:20Z'), null);
});

dbTest('a mounted line drops yesterday\'s Today at the area\'s midnight itself, with nothing else redrawing it', async t => {
  const m = await loadUi();
  const {db} = seeded(t);
  const h = harness(t, m);
  // 23:50:20 on Dec 31 in Morro Bay (PST, UTC-8), so the minute check falls at :20, never on midnight.
  h.clock.now = at('2027-01-01T07:50:20Z');
  const dec31 = await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']);
  assert.deepEqual([dec31.dates, dec31.timezone], [['2026-12-31', '2027-01-01'], 'America/Los_Angeles']);
  assert.match(await h.mount(), LOADING);
  assert.equal(h.reads.length, 1);
  h.reads[0].resolve(dec31);
  assert.match(await h.flush(), DEC31);
  assert.deepEqual(h.timeouts(), ['2027-01-01T08:00:00.000Z'], 'one timer, set for the area\'s midnight');
  assert.deepEqual(h.polls(), [[m.DAY_CHECK_MS, '2027-01-01T07:51:20.000Z']], 'the minute check stays as a backstop');
  assert.deepEqual(h.listeners.map(l => `${l.on}:${l.type}`).sort(), ['document:visibilitychange', 'window:focus', 'window:pageshow']);
  // Every minute check before midnight changes nothing.
  assert.match(await h.advance(at('2027-01-01T07:59:59.999Z')), DEC31);
  assert.equal(h.reads.length, 1);
  // At 00:00:00.000 the line itself drops the reading and reads the table again; the next minute check is still 20 s away.
  const midnight = await h.advance(at('2027-01-01T08:00:00Z'));
  assert.doesNotMatch(midnight, /Today|Tomorrow|Dec 31|: open|: closed/);
  assert.match(midnight, LOADING);
  assert.equal(h.reads.length, 2, 'the midnight timer reads the table again');
  assert.match(h.reads[1].url, /\/api\/admin\/fish-brain\/rules\?region=morro-bay$/);
  assert.deepEqual(h.polls().map(([, iso]) => iso), ['2027-01-01T08:00:20.000Z']);
  // The answer takes 5 s, so from here the minute check falls at :05.
  await h.advance(at('2027-01-01T08:00:05Z'));
  h.reads[1].resolve(await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']));
  assert.match(await h.flush(), JAN1);
  assert.deepEqual(h.timeouts(), ['2027-01-02T08:00:00.000Z'], 'the new day sets its own midnight');
  // A server that still answers with the old day (its clock behind) is withheld, and read again at the next minute
  // check, not at once.
  await h.advance(at('2027-01-02T08:00:00Z'));
  assert.equal(h.reads.length, 3);
  h.reads[2].resolve(dec31);
  const withheld = await h.flush();
  assert.doesNotMatch(withheld, /Today|: open/);
  assert.match(withheld, /The rules reading was for another day: reading the rules table again/);
  assert.deepEqual([h.reads.length, h.timeouts()], [3, []], 'no re-read loop and no midnight for a day already over');
  await h.advance(h.clock.now + m.DAY_CHECK_MS);
  assert.equal(h.reads.length, 4);
  m.cleanup();
  assert.deepEqual([h.timers.size, h.listeners.length], [0, 0], 'unmounting clears the timers and the listeners');
});

dbTest('a background tab whose timers ran late drops the old reading as soon as it is back', async t => {
  const m = await loadUi();
  const {db} = seeded(t);
  const h = harness(t, m);
  h.clock.now = at('2027-01-01T07:50:20Z');
  await h.mount();
  h.reads[0].resolve(await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']));
  assert.match(await h.flush(), DEC31);
  // Coming back before midnight changes nothing and keeps one midnight timer.
  assert.match(await h.emit('focus'), DEC31);
  assert.deepEqual([h.reads.length, h.timeouts()], [1, ['2027-01-01T08:00:00.000Z']]);
  // Hidden past midnight with no timer firing; a hidden tab's own event reads nothing.
  h.doc.visibilityState = 'hidden';
  await h.advance(at('2027-01-01T08:30:00Z'), {timers: false});
  await h.emit('visibilitychange');
  assert.equal(h.reads.length, 1);
  h.doc.visibilityState = 'visible';
  const back = await h.emit('visibilitychange');
  assert.doesNotMatch(back, /Today|Dec 31|: open/);
  assert.equal(h.reads.length, 2, 'back in front: read again at once');
  h.reads[1].resolve(await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']));
  assert.match(await h.flush(), JAN1);
  // A window brought back to focus, or a page restored from the back-forward cache, does the same.
  await h.advance(at('2027-01-02T09:00:00Z'), {timers: false});
  assert.doesNotMatch(await h.emit('focus'), /Today/);
  assert.equal(h.reads.length, 3);
  h.reads[2].resolve(await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']));
  await h.flush();
  await h.advance(at('2027-01-03T09:00:00Z'), {timers: false});
  assert.doesNotMatch(await h.emit('pageshow'), /Today/);
  assert.equal(h.reads.length, 4);
});

test('a midnight timer that fires early (the wall clock moved) waits for the real midnight; unmounting clears it', async t => {
  const m = await loadUi();
  const h = harness(t, m);
  const block = (dates, days) => ({region_name: 'Morro Bay & Avila', dates, timezone: 'America/Los_Angeles', scope: 's', missing: null,
    targets: [{target: 'cabezon', rows: 1, checked: '2026-12-01', days}]});
  h.clock.now = at('2027-01-01T07:50:20Z');
  await h.mount();
  h.reads[0].resolve(block(['2026-12-31', '2027-01-01'], ['open', 'double-check']));
  assert.match(await h.flush(), DEC31);
  h.shift(-30_000);
  assert.deepEqual(h.timeouts(), ['2027-01-01T07:59:30.000Z'], 'the timer runs 30 s ahead of the wall clock');
  assert.match(await h.advance(at('2027-01-01T07:59:59.999Z')), DEC31);
  assert.deepEqual([h.reads.length, h.timeouts()], [1, ['2027-01-01T08:00:00.000Z']], 'it fired early, changed nothing and set itself again');
  assert.match(await h.advance(at('2027-01-01T08:00:00Z')), LOADING);
  assert.equal(h.reads.length, 2);
  h.reads[1].resolve(block(['2027-01-01', '2027-01-02'], ['double-check', 'double-check']));
  assert.match(await h.flush(), JAN1);
  assert.deepEqual(h.timeouts(), ['2027-01-02T08:00:00.000Z']);
  m.cleanup();
  assert.deepEqual([h.timers.size, h.listeners.length], [0, 0], 'unmounting clears the midnight timer, the minute check and the listeners');
});

dbTest('wave 2 aw: the mounted line reads the chosen way, before and after the area\'s midnight', async t => {
  const m = await loadUi();
  const {db} = seeded(t);
  const h = harness(t, m, {mode: 'shore', modeLabel: 'Shore'});
  h.clock.now = at('2027-01-01T07:50:20Z');
  await h.mount();
  h.reads[0].resolve(await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']));
  // Every way together reads double-check on Jan 1 (DEC31); from shore the central boat closure is not the angler's row.
  const before = await h.flush();
  assert.match(before, /For Shore: the rows for fishing from shore .* Today, Thu, Dec 31: open Tomorrow, Fri, Jan 1: open/);
  assert.doesNotMatch(before, DEC31);
  await h.advance(at('2027-01-01T08:00:05Z'));
  assert.equal(h.reads.length, 2);
  h.reads[1].resolve(await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']));
  assert.match(await h.flush(), /For Shore: the rows for fishing from shore .* Today, Fri, Jan 1: open Tomorrow, Sat, Jan 2: open/);
});

dbTest('wave 2 ad: a re-read that fails after midnight shows the failure, never yesterday\'s rows, and is tried again at the next check', async t => {
  const m = await loadUi();
  const {db} = seeded(t);
  const h = harness(t, m);
  h.clock.now = at('2027-01-01T07:50:20Z');
  await h.mount();
  const dec31 = await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']);
  h.reads[0].resolve(dec31);
  assert.match(await h.flush(), DEC31);
  await h.advance(at('2027-01-01T08:00:00Z'));
  assert.equal(h.reads.length, 2);
  h.reads[1].reject(new Error('HTTP 503'));
  const failed = await h.flush();
  assert.match(failed, /The rules table reading did not load/);
  assert.doesNotMatch(failed, /Today|Dec 31|: open/);
  // The kept block's minute check is still running (08:00:20), so the read is tried again without a reload.
  assert.deepEqual(h.polls().map(([, iso]) => iso), ['2027-01-01T08:00:20.000Z']);
  await h.advance(at('2027-01-01T08:00:20Z'));
  assert.equal(h.reads.length, 3);
  h.reads[2].resolve(await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']));
  assert.match(await h.flush(), JAN1);
});

dbTest('wave 2 ad: a new area is loading, never the old area\'s rows, and the old area\'s midnight timer stops', async t => {
  const m = await loadUi();
  const {db} = seeded(t);
  const h = harness(t, m);
  h.clock.now = at('2027-01-01T07:50:20Z');
  await h.mount();
  h.reads[0].resolve(await areaRules(db, 'morro-bay', h.clock.now, ['cabezon']));
  assert.match(await h.flush(), /Cabezon , Morro Bay & Avila/);
  h.props.region = 'san-diego';
  const before = h.frames.length;
  const switched = await h.mount();
  assert.match(switched, LOADING);
  // Every frame drawn for the new area, the first one included (before its read starts), says loading.
  assert.ok(h.frames.slice(before).every(f => LOADING.test(f) && !/Morro Bay|Today/.test(f)), JSON.stringify(h.frames.slice(before)));
  assert.deepEqual([h.reads.length, h.timeouts(), h.polls()], [2, [], []], 'one read for the new area; no timer left for the old block');
  assert.match(h.reads[1].url, /region=san-diego$/);
  h.reads[1].resolve(await areaRules(db, 'san-diego', h.clock.now, ['cabezon']));
  assert.match(await h.flush(), /Cabezon , San Diego.*Today, Thu, Dec 31/);
  assert.deepEqual(h.timeouts(), ['2027-01-01T08:00:00.000Z'], 'the new area\'s own midnight');
});

test('a block with no time zone (or one that cannot be read) is never shown as today', async t => {
  const m = await loadUi();
  const h = harness(t, m);
  h.clock.now = at('2026-12-31T20:00:00Z');
  await h.mount();
  const block = {region_name: 'Morro Bay & Avila', dates: ['2026-12-31', '2027-01-01'], scope: 's', missing: null,
    targets: [{target: 'cabezon', rows: 1, checked: '2026-12-01', days: ['open', 'open']}]};
  h.reads[0].resolve(block);
  assert.doesNotMatch(await h.flush(), /Today|: open/);
  assert.deepEqual([h.reads.length, h.timeouts()], [1, []]);
  assert.equal(m.areaToday('Not/AZone', h.clock.now), null);
  assert.equal(m.areaToday('America/Los_Angeles', h.clock.now), '2026-12-31');
  // The cutoff is the area's own midnight: one second before, at and after it (PST, UTC-8).
  const la = {...block, timezone: 'America/Los_Angeles'};
  assert.deepEqual(['2027-01-01T07:59:59Z', '2027-01-01T08:00:00Z', '2027-01-01T08:00:01Z'].map(iso => m.isCurrent(la, at(iso))), [true, false, false]);
  assert.equal(m.isCurrent({...la, dates: ['2027-01-01', '2027-01-02']}, at('2027-01-01T08:00:00Z')), true);
});

// Wave 2 ad review RETURN at c88dac66: the trip's day line and sea block from its door read (useDoor) and rules read. The
// bodies stand in for the door and rules routes (the real blocks are read in tests/test_fish_brain_area_day.mjs).
const seaBlock = (dates, calls) => ({dates, scope: 'Sea scope.', forecast_issued: null, forecast_age_hours: null, advisories_checked: true, missing: null,
  modes: {private_boat: 'small_boat'}, not_cleared: {spear: 'not cleared'},
  departures: [{from: 'Morro Bay', kind: 'harbor', point: {id: 'mb', name: 'Morro Bay point'}, note: null, missing: null,
    calls: {small_boat: dates.map((date, i) => ({date, call: calls[i], why: [calls[i] === 'day-over' ? 'the day is over' : calls[i] === 'no-go' ? 'rough' : 'calm']})),
      charter: [], kayak: [], shore: []}}]});
const rulesOf = dates => ({region_name: 'Morro Bay & Avila', dates, timezone: 'America/Los_Angeles', scope: 's', missing: null,
  targets: [{target: 'cabezon', rows: 1, checked: '2026-12-01', days: ['open', 'open']}]});
const doorOf = sea => ({region_id: 'morro-bay', region_name: 'Morro Bay & Avila', catalog: {}, sea});
const pending = (h, kind) => h.reads.filter(r => r.url.includes(`/fish-brain/${kind}?`));
/** Answers the latest read of `kind` ('door' or 'rules'). */
const answer = (h, kind, body) => pending(h, kind).at(-1).resolve(body);
const D31 = ['2026-12-31', '2027-01-01'], J1 = ['2027-01-01', '2027-01-02'];

test('wave 2 ad: the mounted trip drops the sea when a fishing block ends and reads it again; a failed re-read is tried again', async t => {
  const m = await loadUi();
  const h = harness(t, m, {mode: 'private_boat'}, 'MountedTrip');
  assert.deepEqual([m.SEA_FRESH_MS, new Date(m.seaEndsAt(at('2027-01-01T00:50:20Z'))).toISOString(), new Date(m.seaEndsAt(at('2027-01-01T01:00:00Z'))).toISOString()],
    [900_000, '2027-01-01T01:00:00.000Z', '2027-01-01T01:15:00.000Z'], 'the next whole hour, or 15 minutes');
  assert.deepEqual(['2027-01-01T00:50:19Z', '2027-01-01T00:59:59.999Z', '2027-01-01T01:00:00Z'].map(iso => m.isSeaFresh(at('2027-01-01T00:50:20Z'), at(iso))), [false, true, false]);
  h.clock.now = at('2027-01-01T00:50:20Z');   // 16:50:20 PST on Dec 31: the evening block ends at 17:00
  assert.match(await h.mount(), /door loading/);
  assert.deepEqual(h.reads.map(r => r.url), ['/api/admin/fish-brain/door?region=morro-bay', '/api/admin/fish-brain/rules?region=morro-bay']);
  answer(h, 'door', doorOf(seaBlock(D31, ['go', 'go'])));
  answer(h, 'rules', rulesOf(D31));
  const open = await h.flush();
  assert.match(open, /Today, Thu, Dec 31: No trip call — Cabezon is open in the rules table\. Sea open from Morro Bay\. Drivers only\./);
  assert.match(open, /Morro Bay \(Morro Bay point\) Today, Thu, Dec 31: Sea open — calm/);
  assert.deepEqual(h.timeouts().sort(), ['2027-01-01T01:00:00.000Z', '2027-01-01T08:00:00.000Z'], 'the sea at the hour, the rules at midnight');
  assert.match(await h.advance(at('2027-01-01T00:59:59.999Z')), /Sea open from Morro Bay/);
  assert.equal(h.reads.length, 2, 'the minute checks before the hour read nothing');
  // At 17:00:00 the sea stops being used with nothing else redrawing the page, and the door is read again.
  const before = h.frames.length;
  const hour = await h.advance(at('2027-01-01T01:00:00Z'));
  assert.ok(h.frames.length > before && h.frames.slice(before).every(f => !/Sea open/.test(f)), JSON.stringify(h.frames.slice(before)));
  assert.match(hour, /Today, Thu, Dec 31: Can.t tell — The sea reading is out of date \(a fishing block ended, or it is over 15 minutes old\): reading the sea again\. Cabezon is open/);
  assert.match(hour, /Sea where a boat leaves from The sea reading is out of date .*so it is not shown/);
  assert.deepEqual([pending(h, 'door').length, pending(h, 'rules').length], [2, 1]);
  await h.advance(at('2027-01-01T01:00:05Z'));
  answer(h, 'door', doorOf(seaBlock(D31, ['day-over', 'go'])));
  const over = await h.flush();
  assert.match(over, /Today, Thu, Dec 31: Day over — The day is over\. Cabezon is open in the rules table\. Tomorrow, Fri, Jan 1: No trip call/);
  assert.deepEqual(h.timeouts().sort(), ['2027-01-01T01:15:00.000Z', '2027-01-01T08:00:00.000Z'], 'a read started at the hour is used for 15 minutes');
  // A re-read that fails keeps the row with its sea old, never the last calls, and the next minute check tries again.
  await h.advance(at('2027-01-01T01:15:00Z'));
  assert.equal(pending(h, 'door').length, 3);
  pending(h, 'door')[2].reject(new Error('HTTP 503'));
  const failed = await h.flush();
  assert.match(failed, /Today, Thu, Dec 31: Can.t tell — The sea reading is out of date/);
  assert.doesNotMatch(failed, /Day over|Sea open|door failed/);
  await h.advance(at('2027-01-01T01:15:05Z'));
  assert.equal(pending(h, 'door').length, 4);
  answer(h, 'door', doorOf(seaBlock(D31, ['day-over', 'go'])));
  assert.match(await h.flush(), /Today, Thu, Dec 31: Day over/);
  // A background tab whose timers did not run is read again as soon as it is back, and shows no old sea before that.
  h.doc.visibilityState = 'hidden';
  await h.advance(at('2027-01-01T02:40:00Z'), {timers: false});
  h.doc.visibilityState = 'visible';
  const back = await h.emit('visibilitychange');
  assert.doesNotMatch(back, /Day over|Sea open/);
  assert.equal(pending(h, 'door').length, 5);
  m.cleanup();
  assert.deepEqual([h.timers.size, h.listeners.length], [0, 0], 'unmounting clears the sea timer, both minute checks and the listeners');
});

for (const first of ['rules', 'door']) {
  test(`wave 2 ad: at the area's midnight the mounted trip labels no day from yesterday's sea (the ${first} read lands first)`, async t => {
    const m = await loadUi();
    const h = harness(t, m, {mode: 'private_boat'}, 'MountedTrip');
    h.clock.now = at('2027-01-01T07:50:20Z');   // 23:50:20 PST on Dec 31
    await h.mount();
    answer(h, 'door', doorOf(seaBlock(D31, ['no-go', 'go'])));
    answer(h, 'rules', rulesOf(D31));
    assert.match(await h.flush(), /Today, Thu, Dec 31: Skip — Stay in from Morro Bay \(rough\)\. Cabezon is open in the rules table\. Tomorrow, Fri, Jan 1: No trip call/);
    assert.deepEqual(h.timeouts(), ['2027-01-01T08:00:00.000Z', '2027-01-01T08:00:00.000Z'], 'the sea and the rules both end at midnight');
    // At 00:00:00 neither read is for the area's today: no line labels yesterday's days, the old stay-in decides nothing.
    const before = h.frames.length;
    const midnight = await h.advance(at('2027-01-01T08:00:00Z'));
    assert.ok(h.frames.slice(before).every(f => !/Dec 31|Skip|Stay in|Sea open|No trip call/.test(f)), JSON.stringify(h.frames.slice(before)));
    assert.match(midnight, /This area, today and tomorrow No line yet/);
    assert.deepEqual([pending(h, 'door').length, pending(h, 'rules').length], [2, 2]);
    await h.advance(at('2027-01-01T08:00:03Z'));
    if (first === 'rules') {
      answer(h, 'rules', rulesOf(J1));
      const x = await h.flush();
      assert.match(x, /Today, Fri, Jan 1: Can.t tell — The sea reading is out of date.*Tomorrow, Sat, Jan 2: Can.t tell — The sea reading is out of date/);
      assert.doesNotMatch(x, /Dec 31|Skip|Sea open|No trip call/);
    } else {
      answer(h, 'door', doorOf(seaBlock(J1, ['go', 'go'])));
      const x = await h.flush();
      assert.match(x, /Today, Fri, Jan 1: Can.t tell — The rules table is still loading\. Sea open from Morro Bay\. Tomorrow, Sat, Jan 2: Can.t tell/);
      assert.doesNotMatch(x, /Dec 31|Skip|No trip call/);
    }
    answer(h, first === 'rules' ? 'door' : 'rules', first === 'rules' ? doorOf(seaBlock(J1, ['go', 'go'])) : rulesOf(J1));
    assert.match(await h.flush(), /Today, Fri, Jan 1: No trip call — Cabezon is open in the rules table\. Sea open from Morro Bay\. Drivers only\. Tomorrow, Sat, Jan 2: No trip call/);
  });
}
