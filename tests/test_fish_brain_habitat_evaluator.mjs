// Fish Brain FB06 PR-B (specs/work-flow/work/SKIPPERCAST/fb06-habitat-footprints-1208.md, AGE-2296): the FB04 evaluator
// reads the dated habitat index (catalog/advisor/fish-brain-habitat.json) and bounds its search. Contracts: (1) without
// an index nothing changes but the two new fields; (2) a covered layer becomes a "Measured here" line with source and
// data age and replaces its unknown; (3) outside a footprint the place reads "Not measured here", carries no value, keeps
// the unknown and a go's evidence drops to 'insufficient'; (4) a record that claims coverage without the source, the
// wording or (for structure) a sea cell wholly inside the footprint of the reviewed window it names fails closed; (5) habitat never vetoes and never clears a hazard; (6) past
// the place-window cap the answer is "search incomplete" with no go and no place, and the week names no best; (7) the
// admin card and drawer show the lines, "Measured here" first, without repeating them as unknowns. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const WEEK = read('./fixtures/fish-brain-replay-1210/fish-brain-week.json');
const HABITAT = read('../catalog/advisor/fish-brain-habitat.json');
const {evaluateSpot, insideWindow, placeHabitat, SEARCH_CAP} = await import('../server/advisor/fish-brain-spot.ts');
const wk = await import('../server/advisor/fish-brain-week.ts');
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay

const RULES = ['rockfish', 'lingcod', 'surfperch'].map(species => ({species, checked: '2026-11-30'}));
const ENTRANCE = {'port-san-luis-launch': {source: 'test entrance review', reviewed_at: DAY.issued_at, applies: false}};
const surfCheck = (max_ft = 2) => ({'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft}))}});
const inputs = (over = {}) => ({index: INDEX, day: DAY, rules: RULES, entrance: ENTRANCE, ...over});
const shore = (place, over = {}) => ({mode: 'shore', place, date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3, ...over});
const SKIFF = {mode: 'boat', launch: 'port-san-luis-launch', date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1,
  max_gust_kt: 10, max_wave_ft: 8};
/** The habitat index with every record of the given places replaced by `f(record)`. */
const editHabitat = (ids, f) => ({...HABITAT, places: Object.fromEntries(Object.entries(HABITAT.places)
  .map(([id, p]) => [id, ids.includes(id) ? {...p, records: p.records.map(r => f(structuredClone(r)))} : p]))});
const notMeasured = r => ({...r, footprint: 'not-measured', value: null, covered_share: 0, text: `Not measured here: ${r.layer.replace(/_/g, ' ')} (test)`});
const cayucos = INDEX.shore.filter(s => s.habitat_id === 'cayucos-beach').map(s => s.id);
const sameAnswer = r => ({decision: r.decision, instruction: r.instruction, reasons: r.reasons, window: r.window, where: r.where, trip: r.trip});

test('FB06: without a habitat index the answer is FB04\'s, plus empty habitat and a complete search', () => {
  for (const [req, over] of [[shore('cayucos-beach'), {}], [shore('cayucos-beach'), {local_surf: surfCheck(2)}], [shore('morro-strand'), {}], [SKIFF, {}]]) {
    const plain = evaluateSpot(req, inputs(over)), withHab = evaluateSpot(req, inputs({...over, habitat: HABITAT}));
    assert.equal(plain.habitat, null);
    assert.equal(plain.data.habitat, null);
    assert.equal(withHab.data.habitat, HABITAT.version);
    assert.deepEqual(plain.search, {checked: plain.search.checked, cap: SEARCH_CAP, complete: true});
    assert.ok(plain.search.checked > 0);
    assert.deepEqual(sameAnswer(withHab), sameAnswer(plain), `${req.mode} ${req.place ?? req.launch}: habitat changes no decision, reason or place here`);
  }
  assert.equal(evaluateSpot(shore('cayucos-beach', {local_surf: surfCheck(2)}), inputs({local_surf: surfCheck(2)})).evidence, 'limited');
});

test('FB06: a covered layer is a dated "Measured here" line and replaces its unknown; a go keeps limited evidence', () => {
  const go = evaluateSpot(shore('cayucos-beach'), inputs({local_surf: surfCheck(2), habitat: HABITAT}));
  assert.equal(go.decision, 'go');
  assert.ok(cayucos.includes(go.habitat.place));
  const slope = go.habitat.records.find(r => r.layer === 'foreshore_slope');
  assert.equal(slope.footprint, 'covered');
  assert.match(slope.text, /^Measured here: foreshore about 1 in \d+ .*CoNED, compiled 2017$/);
  assert.equal(slope.source_id, 'usgs-coned-ca-8657');
  assert.equal(slope.data_age, 'compiled 2017');
  assert.equal(go.unknowns.some(u => u.id === 'slope'), false, 'the measured slope is no longer unknown');
  assert.equal(go.evidence, 'limited');
  for (const r of go.habitat.records) assert.deepEqual(Object.keys(r).sort(), ['data_age', 'footprint', 'layer', 'source_id', 'text'], 'no value or class leaves the index');

  const boat = evaluateSpot(SKIFF, inputs({habitat: HABITAT}));
  assert.equal(boat.decision, 'go');
  assert.equal(boat.habitat.place, INDEX.sea.find(c => c.sector === boat.where.sector).id);
  assert.match(boat.habitat.records.find(r => r.layer === 'depth_band').text, /^Measured here: depth about .* below NAVD88/);
  assert.equal(boat.evidence, 'limited');
  const structure = boat.habitat.records.find(r => r.layer === 'structure');
  assert.equal(structure.footprint, 'not-measured', 'no trial cell lies inside a reviewed structure window');
  assert.equal(boat.unknowns.find(u => u.id === 'structure').why, structure.text);
  assert.doesNotMatch(JSON.stringify(boat.habitat), /possible rocky structure/i);
});

test('FB06: outside every footprint the place reads "Not measured here", keeps its unknown and a go drops to insufficient evidence', () => {
  const hab = editHabitat(cayucos, notMeasured);
  const go = evaluateSpot(shore('cayucos-beach'), inputs({local_surf: surfCheck(2), habitat: hab}));
  assert.equal(go.decision, 'go', 'habitat never vetoes');
  assert.equal(go.evidence, 'insufficient');
  assert.ok(go.habitat.records.every(r => r.footprint === 'not-measured' && r.text.startsWith('Not measured here')));
  assert.match(go.unknowns.find(u => u.id === 'slope').why, /^Not measured here: foreshore slope/);
  // A place the index does not list at all: no lines, the FB04 unknown stays, and the go is insufficient.
  const empty = {...HABITAT, places: {}};
  const bare = evaluateSpot(shore('cayucos-beach'), inputs({local_surf: surfCheck(2), habitat: empty}));
  assert.equal(bare.habitat, null);
  assert.equal(bare.evidence, 'insufficient');
  assert.ok(bare.unknowns.some(u => u.id === 'slope'));
  // The live trial: Morro Strand's answered stretch is outside the slope footprint; Cayucos's is inside.
  const strand = evaluateSpot(shore('morro-strand'), inputs({habitat: HABITAT})), cay = evaluateSpot(shore('cayucos-beach'), inputs({habitat: HABITAT}));
  assert.equal(strand.habitat.records[0].footprint, 'not-measured');
  assert.equal(cay.habitat.records[0].footprint, 'covered');
});

test('FB06: a record that claims coverage without its source, wording or a reviewed window fails closed', () => {
  const claims = [
    r => ({...r, source_id: ''}),
    r => ({...r, text: 'foreshore about 1 in 30 (test, no "Measured here" wording)'}),
  ];
  for (const f of claims) {
    const go = evaluateSpot(shore('cayucos-beach'), inputs({local_surf: surfCheck(2), habitat: editHabitat(cayucos, f)}));
    assert.ok(go.habitat.records.every(r => r.footprint === 'not-measured' && r.text.startsWith('Not measured here')), JSON.stringify(go.habitat));
    assert.equal(go.evidence, 'insufficient');
  }
  const cells = INDEX.sea.map(c => c.id);
  const fake = (window, ids = cells) => editHabitat(ids, r => r.layer !== 'structure' ? notMeasured(r)
    : {...r, footprint: 'covered', window, value: {class: 'possible rocky structure'}, text: 'Measured here: possible rocky structure (test)'});
  // A valid, reviewed window id is not enough: both trial cells lie outside every window's footprint, so a record naming
  // one (or none, or an unknown one) stays "Not measured here".
  for (const window of [null, 'somewhere-else', 'point-buchon', 'piedras-blancas']) {
    const r = evaluateSpot(SKIFF, inputs({habitat: fake(window)}));
    const s = r.habitat.records.find(x => x.layer === 'structure');
    assert.equal(s.footprint, 'not-measured', `window ${window}`);
    assert.doesNotMatch(s.text, /possible rocky structure/);
    assert.ok(r.unknowns.some(u => u.id === 'structure'), `window ${window}: the structure unknown stays`);
    assert.equal(r.evidence, 'insufficient');
  }
  // A cell truly inside the Point Buchon footprint (a test copy of the index with the near cell moved there) may carry
  // the class, but only under the window it lies in.
  const [near] = INDEX.sea.filter(c => c.launch === SKIFF.launch).sort((a, b) => a.corridor_nmi - b.corridor_nmi);
  const buchon = HABITAT.sources.windows.find(w => w.id === 'point-buchon').footprint;
  const moved = {...INDEX, sea: INDEX.sea.map(c => c.id === near.id ? {...c, centre: buchon.centre} : c)};
  const inside = evaluateSpot(SKIFF, inputs({index: moved, habitat: fake('point-buchon', [near.id])}));
  assert.equal(inside.habitat.place, near.id);
  assert.equal(inside.habitat.records.find(x => x.layer === 'structure').footprint, 'covered', 'inside a reviewed window the class may show');
  assert.equal(inside.unknowns.some(u => u.id === 'structure'), false);
  const mismatched = evaluateSpot(SKIFF, inputs({index: moved, habitat: fake('piedras-blancas', [near.id])}));
  assert.equal(mismatched.habitat.records.find(x => x.layer === 'structure').footprint, 'not-measured', 'inside one window, claiming another');
});

test('FB06: the window check needs the whole cell inside the footprint, with a margin, and a well-formed footprint', () => {
  const f = HABITAT.sources.windows.find(w => w.id === 'point-buchon').footprint;
  const east = m => [f.centre[0] + m / (111_320 * Math.cos(f.centre[1] * Math.PI / 180)), f.centre[1]];
  assert.equal(insideWindow(HABITAT, 'point-buchon', {centre: f.centre, radius_m: 600}), true);
  assert.equal(insideWindow(HABITAT, 'point-buchon', {centre: east(800), radius_m: 600}), true, '100 m clear of the edge');
  assert.equal(insideWindow(HABITAT, 'point-buchon', {centre: east(950), radius_m: 600}), false, 'inside the edge but within the margin');
  assert.equal(insideWindow(HABITAT, 'point-buchon', {centre: east(1200), radius_m: 600}), false, 'the circle crosses the edge');
  assert.equal(insideWindow(HABITAT, 'piedras-blancas', {centre: f.centre, radius_m: 600}), false, 'another window');
  assert.equal(insideWindow(HABITAT, 'point-buchon', null), false, 'no place geometry (a shore stretch)');
  for (const footprint of [undefined, null, {centre: f.centre}, {centre: [f.centre[0], 'x'], half_m: 1600}, {centre: f.centre, half_m: -1}]) {
    const h = {...HABITAT, sources: {...HABITAT.sources, windows: [{id: 'point-buchon', footprint}]}};
    assert.equal(insideWindow(h, 'point-buchon', {centre: f.centre, radius_m: 600}), false, JSON.stringify(footprint));
  }
  // A shore place never carries structure: with no geometry the record reads "Not measured here".
  const stretch = INDEX.shore[0].id;
  const h = editHabitat([stretch], r => ({...r, layer: 'structure', window: 'point-buchon', footprint: 'covered', text: 'Measured here: possible rocky structure (test)'}));
  assert.ok(placeHabitat(h, stretch).records.every(r => r.footprint === 'not-measured'));
});

test('FB06: habitat never vetoes and never clears a hazard or a missing check', () => {
  const allCovered = HABITAT;
  const warned = {...DAY, alerts: Object.fromEntries(Object.entries(DAY.alerts).map(([k, z]) => [k, z.role !== 'coastal' ? z
    : {...z, alerts: [{event: 'Gale Warning', onset: `${DAY.date}T00:00:00-08:00`, ends: `${DAY.date}T23:00:00-08:00`}]}]))};
  const cases = [
    [shore('cayucos-beach'), {local_surf: surfCheck(4)}],
    [shore('cayucos-beach'), {}],
    [shore('morro-strand'), {}],
    [shore('cayucos-beach'), {day: warned, local_surf: surfCheck(2)}],
    [SKIFF, {day: warned}],
    [SKIFF, {entrance: undefined}],
    [{...SKIFF, fuel_gal: 5}, {}],
    [SKIFF, {rules: null}],
  ];
  for (const [req, over] of cases) {
    const plain = evaluateSpot(req, inputs(over)), hab = evaluateSpot(req, inputs({...over, habitat: allCovered}));
    assert.notEqual(plain.decision, 'go');
    assert.equal(hab.decision, plain.decision, JSON.stringify(over));
    assert.deepEqual(hab.reasons, plain.reasons);
    if (req.mode === 'boat') assert.equal(hab.habitat, null, 'a boat veto names no cell, so it shows no cell\'s habitat');
  }
});

test('FB06: at equal status a boat cell with a measured layer ranks first; with both measured, the nearer one', () => {
  const [near, far] = INDEX.sea.filter(c => c.launch === SKIFF.launch).sort((a, b) => a.corridor_nmi - b.corridor_nmi);
  const BIG = {...SKIFF, fuel_gal: 16};   // enough fuel for either sector
  assert.equal(evaluateSpot(BIG, inputs({habitat: HABITAT})).where.sector, near.sector);
  const r = evaluateSpot(BIG, inputs({habitat: editHabitat([near.id], notMeasured)}));
  assert.equal(r.decision, 'go');
  assert.equal(r.where.sector, far.sector);
  assert.equal(r.habitat.place, far.id);
});

test('FB06: past the place-window cap the answer is "search incomplete", with no go and no place', () => {
  for (const [req, over] of [[shore('cayucos-beach'), {local_surf: surfCheck(2)}], [SKIFF, {}]]) {
    const full = evaluateSpot(req, inputs({...over, habitat: HABITAT}));
    assert.equal(full.decision, 'go');
    const cap = full.search.checked - 1;
    const r = evaluateSpot(req, inputs({...over, habitat: HABITAT, search_cap: cap}));
    assert.deepEqual(r.search, {checked: cap, cap, complete: false});
    assert.equal(r.decision, 'cannot-recommend');
    assert.match(r.reasons[0], new RegExp(`^search incomplete: checked ${cap} place-windows`));
    assert.match(r.instruction, /search incomplete/);
    assert.equal(r.where, null); assert.equal(r.window, null); assert.equal(r.trip, null); assert.equal(r.habitat, null);
    assert.doesNotMatch(JSON.stringify(r), /"best"|Best /);
    assert.equal(evaluateSpot(req, inputs({...over, habitat: HABITAT, search_cap: full.search.checked})).decision, 'go', 'exactly at the cap completes');
  }
  assert.equal(SEARCH_CAP, 64 * 7 * 8);
});

test('FB06 week: one place-window budget for the week; a capped date means no best is named', () => {
  const base = {week: WEEK, index: INDEX, rules: RULES, entrance: ENTRANCE, habitat: HABITAT};
  const whole = wk.weekWindow({...SKIFF, date: undefined}, null, base);
  assert.ok(whole.best, 'the week has a go to lose');
  const used = whole.days.reduce((n, d) => n + (d.result?.search?.checked ?? 0), 0);
  assert.ok(used > 0 && used <= SEARCH_CAP);
  assert.ok(whole.days.every(d => !d.result || d.result.search === null || d.result.search.complete));
  const r = wk.weekWindow({...SKIFF, date: undefined}, null, {...base, search_cap: used - 1});
  assert.equal(r.best, null);
  assert.match(r.headline, /^Search incomplete on \d{4}-\d{2}-\d{2}: no best window is named; narrow your area or time\.$/);
  assert.match(r.reasons[0], /^search incomplete/);
  const capped = r.days.filter(d => d.result?.search?.complete === false);
  assert.ok(capped.length >= 1);
  assert.ok(r.days.reduce((n, d) => n + (d.result?.search?.checked ?? 0), 0) <= used - 1, 'the dates share one budget');
  const again = wk.weekWindow({...SKIFF, date: undefined}, null, {...base, search_cap: used}).best;
  assert.deepEqual([again.date, sameAnswer(again.result)], [whole.best.date, sameAnswer(whole.best.result)], 'exactly the week\'s need completes');
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-habitat-')), 'ui.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {WeekView, WEEK_COPY, FIRST_ASK, habitatLines, otherUnknowns} from './web/admin/fish-brain-week.tsx';
    export {SPOT_COPY} from './web/admin/fish-brain.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('FB06 admin: the card and the week drawer show "Measured here" first, then "Not measured here", without repeats', async () => {
  const m = await loadUi();
  assert.equal(m.SPOT_COPY.habitat, 'Measured here / Not measured here');
  assert.equal(m.WEEK_COPY.habitat, 'Measured here / Not measured here');
  const boat = evaluateSpot(SKIFF, inputs({habitat: HABITAT}));
  const lines = m.habitatLines(boat.habitat);
  assert.match(lines[0], /^Measured here:/);
  assert.ok(lines.slice(1).every(l => l.startsWith('Not measured here')));
  assert.equal(m.otherUnknowns(boat.unknowns, boat.habitat).some(u => u.id === 'structure'), false, 'shown once, as a habitat line');
  assert.deepEqual(m.habitatLines(null), []);

  const r = wk.weekWindow({...SKIFF, date: undefined}, null, {week: WEEK, index: INDEX, rules: RULES, entrance: ENTRANCE, habitat: HABITAT});
  const card = {...r, region_name: 'Morro Bay', precision: 'pilot grounds', preset: 'psl-skiff', trip: SKIFF,
    presets: [{id: 'psl-skiff', title: 'Port San Luis skiff', mode: 'boat', start: '06:30', end: '10:30'}], regions: [{id: 'morro-bay', name: 'Morro Bay', precision: 'pilot grounds'}]};
  const noop = () => {};
  const html = text(m.render(m.h(m.WeekView, {card, state: 'ready', ask: m.FIRST_ASK, asking: false, change: noop, setAsking: noop, confirm: noop, reset: noop})));
  assert.match(html, /Measured here \/ Not measured here Measured here: depth about .* CoNED, compiled 2017 Not measured here: structure/);
  assert.doesNotMatch(JSON.stringify([m.SPOT_COPY, m.WEEK_COPY, HABITAT]), /will catch|guaranteed|validated|best odds|hot bite|best spot/i);
});

test('FB06 admin: with no best (a live shore preset with no local surf check) each date in the drawer shows its place\'s lines', async () => {
  const m = await loadUi();
  const noop = () => {};
  for (const [place, line] of [['cayucos-beach', /Measured here: foreshore about 1 in \d+/], ['morro-strand', /Not measured here: foreshore slope/]]) {
    const req = {...shore(place), date: undefined};
    const r = wk.weekWindow(req, null, {week: WEEK, index: INDEX, rules: RULES, entrance: ENTRANCE, habitat: HABITAT});
    assert.equal(r.best, null, `${place}: no local surf check, so no go`);
    const answered = r.days.filter(d => d.result?.habitat);
    assert.ok(answered.length >= 1, `${place}: a daily non-go answer carries its place's habitat`);
    const card = {...r, region_name: 'Morro Bay', precision: 'pilot grounds', preset: place, trip: req,
      presets: [{id: place, title: place, mode: 'shore', start: '08:30', end: '11:30'}], regions: [{id: 'morro-bay', name: 'Morro Bay', precision: 'pilot grounds'}]};
    const raw = m.render(m.h(m.WeekView, {card, state: 'ready', ask: {...m.FIRST_ASK, preset: place}, asking: false, change: noop, setAsking: noop, confirm: noop, reset: noop}));
    const drawer = text(raw.slice(raw.indexOf('<details')));
    assert.match(drawer, line, `${place}: the drawer shows the answered place's line`);
    // Each answered date shows its own place's lines, right after its reason.
    for (const d of answered) assert.ok(drawer.includes(`${d.date} : ${m.WEEK_COPY.decisions[d.decision]} · ${d.why} ${m.habitatLines(d.result.habitat).join(' ')}`), `${place} ${d.date}`);
    assert.doesNotMatch(text(raw.slice(0, raw.indexOf('<details'))), /Measured here \/ Not measured here/, 'no best, so no headline lines');
  }
});
