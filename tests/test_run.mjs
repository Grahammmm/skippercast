// Roadmap P2: the Boat brief's fishing time and return. The run model
// (web/brief/run.ts) over synthetic windows, the device-only cruise speed with
// no default (web/limits.ts), the place it runs to (web/brief/Run.tsx
// runPlace), and the line rendered to a string for each state: missing speed,
// missing window (stale forecast, alert, own limits), passed, no time, ok.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {rendererPlugins} from './helpers/esbuild-url.mjs';

const {planRun, runMinutes, noWindowReason, durationText} = await import('../web/brief/run.ts');
const {configureStore, STORAGE_KEYS} = await import('../web/state.ts');
const cruise = await import('../web/limits.ts');

const ROOT = new URL('..', import.meta.url).pathname;
const TZ = 'America/Los_Angeles';
/** 7 am to noon PDT on 2026-10-12: the owner's sunrise-to-noon morning, invented values. */
const WINDOW = {start: '2026-10-12T14:00:00.000Z', end: '2026-10-12T19:00:00.000Z', label: 'Lower wind & offshore seas', confidence: 'Low', reasons: [], wind: 8, gust: 12, wave: 3, period: 10};
const tile = (state = 'fresh') => ({id: 'wind', state});
const brief = (over = {}) => ({profile: 'boat', windows: [WINDOW], alerts: [], missing: [], tiles: [tile()], limits: {custom: false}, ...over});
const PLACE = {name: 'North reef', nm: 7.4};
const at = iso => new Date(iso);

test('a lightweight run estimate uses the same saved speed and rounding as the Boat brief', async () => {
  const {storedCruise} = await import('../web/cruise.ts');
  const {CRUISE_KEY, areaRun} = await import('../web/advisor/port-run.ts');
  assert.equal(CRUISE_KEY, STORAGE_KEYS.cruise);
  for (const value of [null, '20', 'null', '{oops', '{}', '{"knots":true}', '{"knots":61}', '{"knots":1}'])
    assert.equal(storedCruise(value), null);
  for (const n of [2, 12.7, 20, 60]) {
    const speed = storedCruise(JSON.stringify({knots: n}));
    assert.equal(speed, cruise.parseCruise(n));
    const {from, to} = areaRun(1, 5, speed, 120);
    assert.equal(from, runMinutes(1, speed));
    assert.equal(to, runMinutes(5, speed));
  }
  assert.deepEqual(areaRun(3, 6, 20, 120), {from: 10, to: 20, tooLong: false});
  assert.deepEqual(areaRun(1, 5, 5, 120), {from: 15, to: 60, tooLong: true}, 'two rounded legs take the whole window');
  for (const args of [[5, 1, 20, 120], [1, NaN, 20, 120], [1, 5, null, 120], [1, 5, 20, 0]]) assert.equal(areaRun(...args), null);
});

test('run minutes round up to 5 and need a usable distance and speed', () => {
  assert.equal(runMinutes(7.4, 20), 25, '22.2 min rounds up');
  assert.equal(runMinutes(0.1, 30), 5, 'never under one step');
  assert.equal(runMinutes(10, 20), 30, 'an exact step stays');
  for (const [nm, kt] of [[NaN, 20], [-1, 20], [5, 0], [5, NaN], [5, -3]]) assert.equal(runMinutes(nm, kt), null);
  assert.deepEqual([durationText(45), durationText(120), durationText(110)], ['45 min', '2 h', '1 h 50 min']);
});

test('before the window: leave at its start, turn back so the run ends at its end, fishing time between', () => {
  const run = planRun(brief(), PLACE, 20, at('2026-10-12T12:00:00Z'));
  assert.equal(run.kind, 'ok');
  assert.equal(run.runMin, 25);
  assert.equal(run.depart, '2026-10-12T14:00:00.000Z');
  assert.equal(run.arrive, '2026-10-12T14:25:00.000Z');
  assert.equal(run.turnBack, '2026-10-12T18:35:00.000Z');
  assert.equal(run.back, WINDOW.end, 'in by the window\'s end');
  assert.equal(run.fishMin, 250);
});

test('inside the window: leave now (rounded up), so fishing time shrinks; past the turn-back time the window is over', () => {
  const open = planRun(brief(), PLACE, 20, at('2026-10-12T15:02:00Z'));
  assert.equal(open.depart, '2026-10-12T15:05:00.000Z');
  assert.equal(open.fishMin, 185);
  assert.equal(planRun(brief(), PLACE, 20, at('2026-10-12T18:40:00Z')).kind, 'over');
  // The first window's turn-back time has passed: the next window is planned.
  const later = {...WINDOW, start: '2026-10-12T20:00:00.000Z', end: '2026-10-12T23:00:00.000Z'};
  const next = planRun(brief({windows: [WINDOW, later]}), PLACE, 20, at('2026-10-12T18:40:00Z'));
  assert.equal(next.kind, 'ok');
  assert.equal(next.window, later);
});

test('a run that fills the window leaves no fishing time; it never reads as a negative or zero-minute stop', () => {
  const short = {...WINDOW, end: '2026-10-12T15:00:00.000Z'};
  const run = planRun(brief({windows: [short]}), {name: 'Far reef', nm: 10}, 20, at('2026-10-12T12:00:00Z'));
  assert.equal(run.kind, 'no-time');
  assert.equal(run.runMin, 30);
  // A short first window the run fills does not hide a later window with fishing time.
  const later = {...WINDOW, start: '2026-10-12T18:00:00.000Z', end: '2026-10-13T00:00:00.000Z'};
  const next = planRun(brief({windows: [short, later]}), {name: 'Far reef', nm: 10}, 20, at('2026-10-12T12:00:00Z'));
  assert.equal(next.kind, 'ok');
  assert.equal(next.window, later);
  assert.equal(next.fishMin, 300);
});

test('no speed, no place: the run asks rather than assumes; no default speed exists', () => {
  assert.deepEqual(planRun(brief(), PLACE, null, at('2026-10-12T12:00:00Z')), {kind: 'no-speed'});
  assert.deepEqual(planRun(brief(), PLACE, 0, at('2026-10-12T12:00:00Z')), {kind: 'no-speed'});
  assert.deepEqual(planRun(brief(), null, 20, at('2026-10-12T12:00:00Z')), {kind: 'no-place'});
});

test('no window: the reason names the missing input, the most material first', () => {
  const none = over => planRun(brief({windows: [], ...over}), PLACE, 20, at('2026-10-12T12:00:00Z'));
  assert.equal(none({alerts: [{event: 'Small Craft Advisory'}]}).reason, 'No return time while a marine alert is in effect.');
  assert.equal(none({tiles: [tile('stale')]}).reason, 'No return time from a stale forecast.');
  assert.equal(none({tiles: [tile('unavailable')]}).reason, 'No return time without a forecast for this day.');
  assert.equal(none({missing: ['Current marine alert check unavailable']}).reason, 'No return time while the marine alert check is unavailable.');
  assert.equal(none({missing: ['Wave period missing for some forecast hours']}).reason, 'No return time: some forecast hours are incomplete.');
  assert.equal(none({limits: {custom: true}}).reason, 'No lower-exposure window within your limits, so no return time.');
  assert.equal(none({}).reason, 'No lower-exposure window for this day, so no return time.');
  // A missing window outranks a missing speed: the speed would not give a return time.
  assert.equal(planRun(brief({windows: []}), PLACE, null, at('2026-10-12T12:00:00Z')).kind, 'no-window');
  assert.equal(noWindowReason(brief({tiles: []})), 'No lower-exposure window for this day, so no return time.');
});

test('cruise speed: device only, no default, bounded, and storage failure keeps it for the page', () => {
  const data = new Map();
  configureStore({storage: {getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v)}});
  assert.equal(cruise.loadCruise(), null, 'nothing stored: no speed');
  assert.equal(cruise.saveCruise('20'), 20);
  assert.equal(JSON.parse(data.get(STORAGE_KEYS.cruise)).knots, 20);
  cruise.cruiseSpeed.value = null;
  assert.equal(cruise.loadCruise(), 20, 'reloads from the device');
  assert.equal(cruise.saveCruise('22.3'), 22.5, 'rounds to the half knot');
  for (const bad of ['', ' ', 'fast', '1', '61', NaN]) assert.equal(cruise.parseCruise(bad), null, `${JSON.stringify(bad)} is no speed`);
  assert.equal(cruise.saveCruise(''), null, 'blank clears it');
  assert.equal(cruise.loadCruise(), null);
  data.set(STORAGE_KEYS.cruise, '{oops');
  assert.equal(cruise.loadCruise(), null, 'unreadable storage: no speed');
  configureStore({storage: {getItem() { throw new Error('blocked'); }, setItem() { throw new Error('quota'); }}});
  assert.equal(cruise.saveCruise('18'), 18);
  assert.equal(cruise.cruiseSpeed.peek(), 18, 'blocked storage still holds the speed for the page');
  configureStore({storage: null});
  cruise.cruiseSpeed.value = null;
});

let mod;
async function load() {
  if (mod) return mod;
  const out = join(await mkdtemp(join(tmpdir(), 'run-')), 'run.mjs');
  await build({
    stdin: {resolveDir: ROOT, loader: 'ts', contents: `
      export {RunLine, runPlace, runText, runBasis} from './web/brief/Run.tsx';
      export {LimitsForm} from './web/app/LimitsPanel.tsx';
      export {cruiseSpeed} from './web/limits.ts';
      export {wantedHours} from './web/limits.ts';
      export {regsData} from './web/regs.ts';
      export {species} from './web/state.ts';
      export {regionInfo} from './web/app/App.tsx';
      export {profile, selection, habitat} from './web/state.ts';
      export {render} from 'preact-render-to-string';
      export {h} from 'preact';`},
    bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact',
    plugins: rendererPlugins,
  });
  mod = await import(pathToFileURL(out).href);
  return mod;
}

const pick = (id, nm, kind = 'spot') => ({id, kind, name: `Reef ${id}`, distance: `${nm} nm`, nm, depth: '~60–90 ft', fit: 'Fits', reason: 'Hard bottom.'});
const RANKING = {source: 'atlas', label: 'Survey reef atlas', basis: '', picks: [pick('a', 7.4), pick('b', 3.1)], empty: '', harbor: 'Morro Bay'};

// The place comes from the routed list as painted (WhereToLook listedBoatPicks); these are its picks.
const listed = (...picks) => picks.map(p => ({...p, basis: 'straight'}));

test('the place: the selected listed pick, else the first listed, said so; none without a usable distance', async () => {
  const {runPlace} = await load(), picks = listed(pick('a', 7.4), pick('b', 3.1));
  assert.deepEqual(runPlace(picks, 'b', null), {name: 'Reef b', nm: 3.1, basis: 'straight', chosen: true, unranked: false});
  assert.deepEqual(runPlace(picks, 'elsewhere', null), {name: 'Reef a', nm: 7.4, basis: 'straight', chosen: false, unranked: true}, 'a selection outside the listed picks falls back to the first listed pick, flagged');
  assert.deepEqual(runPlace(picks, null, null), {name: 'Reef a', nm: 7.4, basis: 'straight', chosen: false, unranked: false});
  assert.deepEqual(runPlace(listed(pick('h1', 2, 'habitat')), null, 'h1'), {name: 'Reef h1', nm: 2, basis: 'straight', chosen: true, unranked: false});
  assert.equal(runPlace([], null, null), null);
  // The list's own distance, basis and reason are copied, not computed again.
  assert.deepEqual(runPlace([{...pick('w', 5.5), basis: 'water'}], null, null), {name: 'Reef w', nm: 5.5, basis: 'water', chosen: false, unranked: false});
  assert.deepEqual(runPlace([{...pick('f', 5.5), basis: 'straight', why: 'no-route'}], null, null), {name: 'Reef f', nm: 5.5, basis: 'straight', why: 'no-route', chosen: false, unranked: false});
  // Reef places are never selected by a habitat id, and a spot never by a habitat's id.
  assert.deepEqual(runPlace(listed(pick('r1', 2, 'reef'), pick('a', 1)), null, 'r1'), {name: 'Reef r1', nm: 2, basis: 'straight', chosen: false, unranked: true});
  assert.equal(runPlace(listed(pick('h1', 2, 'habitat'), pick('a', 1)), 'h1', null).chosen, false);
  // A distance that is not a usable number is no place, never a run: for the first pick and for a selected one.
  for (const nm of [null, undefined, NaN, Infinity, -Infinity, -0.5]) {
    assert.equal(runPlace(listed({...pick('a', 1), nm}), null, null), null, String(nm));
    assert.equal(runPlace(listed(pick('b', 2), {...pick('a', 1), nm}), 'a', null), null, `selected ${nm}`);
  }
});

test('the line renders each state for Boat only, with times in the region\'s zone and the method in a basis', async () => {
  const m = await load();
  const {RunLine, render, h, cruiseSpeed, profile, selection} = m;
  m.regionInfo.value = {id: 'morro-bay', name: 'Morro Bay', center: [35.34, -120.965], timezone: TZ};
  profile.value = 'boat';
  selection.value = null;
  const now = at('2026-10-12T12:00:00Z');
  const line = (over = {}, speed = 20) => { cruiseSpeed.value = speed; return render(h(RunLine, {brief: brief(over), ranking: RANKING, now})); };

  const ok = line();
  assert.match(ok, /data-state="ok"/);
  assert.match(ok, /Up to 4 h 10 min fishing at Reef a\./);
  assert.match(ok, /Leave 7 am · there 7:25 am · turn back 11:35 am · in by 12 pm · window 7 am–12 pm/);
  assert.doesNotMatch(ok, /app-run-note|outside the ranked list/);
  assert.match(ok, /7\.4 nm straight line \(water route not computed yet\) · at least 25 min each way at 20 kt · top pick/);
  assert.match(ok, /<details class="ui-popover"[^>]*>.*Run time is the distance from Morro Bay at the cruise speed you set/s, 'the method sits in the basis');

  const ask = line({}, null);
  assert.match(ask, /data-state="no-speed"/);
  assert.match(ask, /Set your cruise speed to see run time and when to turn back\./);
  assert.match(ask, /aria-haspopup="dialog"[^>]*>.*Set cruise speed<\/button>/s);
  assert.doesNotMatch(ask, /\d+ kt/, 'no speed is shown or assumed');

  assert.match(line({windows: [], tiles: [tile('stale')]}), /No return time from a stale forecast\./);
  // A window the bar reads caution or unknown at keeps that note beside the run time.
  const bar = 'Morro Bay: bar caution or unknown at departure or return (estimate); check the bar status';
  assert.match(line({windows: [{...WINDOW, reasons: ['Harbor entrance and full return route need a separate check', bar]}]}), /<p class="app-run-note">Morro Bay: bar caution or unknown at departure or return \(estimate\); check the bar status\.<\/p>/);
  // A selection outside the ranked list: the lead says whose times these are.
  selection.value = 'elsewhere';
  assert.match(line(), /Your selected place is outside the ranked list, so times are for the top pick\. Up to 4 h 10 min fishing at Reef a\./);
  selection.value = null;
  // Range removed every place the ranking found: said plainly, with no times; it is not a missing harbor.
  const ranged = render(h(RunLine, {brief: brief(), ranking: {...RANKING, reach: 5, picks: [pick('a', 7.4), pick('b', 8)]}, now}));
  assert.match(ranged, /data-state="no-place"/);
  assert.match(ranged, /No listed place is within your range, so no run time\./);
  assert.doesNotMatch(ranged, /No harbor position|Leave|turn back|each way/);
  assert.match(render(h(RunLine, {brief: brief(), ranking: {...RANKING, reach: 5, picks: [pick('a', 7.4), pick('b', 3.1)]}, now})), /fishing at Reef b\./, 'the range keeps the place inside it, and the run names it');
  // Places with no distance (no harbor position): said plainly.
  assert.match(render(h(RunLine, {brief: brief(), ranking: {...RANKING, picks: [{...pick('a', 1), nm: null}]}, now})), /No harbor position to measure from, so no run time\./);
  assert.match(line({windows: [{...WINDOW, end: '2026-10-12T14:30:00.000Z'}]}), /The run to Reef a and back fills the 7 am–7:30 am window at 20 kt\./);
  assert.match(render(h(RunLine, {brief: brief(), ranking: RANKING, now: at('2026-10-12T18:50:00Z')})), /Turn-back time for the 7 am–12 pm window has passed\./);
  assert.match(render(h(RunLine, {brief: brief(), ranking: {...RANKING, picks: []}, now})), /Run time shows once a place to look is listed\./);

  // Loading, and the other profiles: nothing.
  assert.equal(render(h(RunLine, {brief: null, ranking: RANKING, now})), '');
  profile.value = 'shore';
  assert.equal(render(h(RunLine, {brief: {...brief(), profile: 'shore'}, ranking: RANKING, now})), '');
  profile.value = 'kayak';
  assert.equal(render(h(RunLine, {brief: {...brief(), profile: 'kayak'}, ranking: RANKING, now})), '');
  profile.value = 'boat';
  cruiseSpeed.value = null;
});

test('the Boat limits form carries the cruise speed field, blank with no default; other profiles do not', async () => {
  const {LimitsForm, render, h, cruiseSpeed} = await load();
  cruiseSpeed.value = null;
  const boat = render(h(LimitsForm, {profile: 'boat'}));
  assert.match(boat, /Cruise speed <span class="ui-mono">\(kt\)<\/span>/);
  assert.match(boat, /<input[^>]*name="cruise"[^>]*value(?:="")? aria-describedby/, 'blank until the user types one');
  assert.match(boat, /No default · 2–60 · run times only/);
  cruiseSpeed.value = 21;
  assert.match(render(h(LimitsForm, {profile: 'boat'})), /name="cruise"[^>]*value="21"/);
  for (const p of ['shore', 'spear', 'kayak']) assert.doesNotMatch(render(h(LimitsForm, {profile: p})), /name="cruise"/);
  cruiseSpeed.value = null;
});


test('fishing-hours sentence: daylight, selected-target closure, unknown rules and bar wording', async () => {
  const m = await load();
  const fixture = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('./fixtures/regulations/fe61-v1.json', import.meta.url)));
  const rules = fixture.region, d = structuredClone(fixture.regulations), now = at('2026-10-12T12:00:00Z');
  d.reviewed_at = now.toISOString(); d.rules_review_status = 'reviewed';
  for (const [id, source] of Object.entries(d.sources)) {
    source.approved_content_sha256 = 'a'.repeat(64);
    d.checks[id] = {url: source.url, normalization: source.normalization, status: 'unchanged', source_status: 'ok', content_sha256: source.approved_content_sha256, data_retrieved_at: d.reviewed_at};
  }
  d.species.lingcod.windows = [{start: '2026-10-12', end: '2026-10-31', start_at: '2026-10-12T08:00:00-07:00'}];
  d.species.salmon.windows = [];
  m.regionInfo.value = {id: rules.id, timezone: TZ, rules}; m.regsData.value = {region: rules.id, data: d};
  m.profile.value = 'boat'; m.species.value = 'lingcod'; m.cruiseSpeed.value = 20; m.wantedHours.value = 4;
  const line = over => m.render(m.h(m.RunLine, {brief: brief({sunrise: '2026-10-12T06:52:00-07:00', sunset: '2026-10-12T17:21:00-07:00', ...over}), ranking: RANKING, now}));
  assert.match(line(), /4 h wanted · 3 h 35 min available, 25 min short — ended by the legal opening at 8 am/);
  assert.match(line(), /Daylight 6:52 am–5:21 pm/);
  assert.doesNotMatch(line({sunrise: null}), /Daylight/);
  m.species.value = 'salmon';
  const closed = line();
  assert.match(closed, /is closed that day: Outside the reviewed local season/);
  assert.match(closed, /href="https:\/\/wildlife.ca.gov/);
  assert.doesNotMatch(closed, /Up to|\d+ (?:h|min) available/);
  m.species.value = 'lingcod'; d.species.lingcod.windows[0].start_at = '2026-10-12T06:00:00-07:00';
  assert.match(line(), /data-kind="enough"/);
  const bar = 'Morro Bay: bar caution or unknown at departure or return (estimate); check the bar status';
  assert.match(line({windows: [{...WINDOW, reasons: [bar]}]}), /data-kind="enough">Morro Bay:.*check the bar.*4 h wanted/);
  d.rules_review_status = 'pending'; assert.match(line(), /Rules not confirmed/); assert.doesNotMatch(line(), /data-kind="enough"/);
  m.wantedHours.value = null; assert.match(line(), /Set hours I want/);
  const form = m.render(m.h(m.LimitsForm, {profile: 'boat', focusWanted: true}));
  assert.match(form, /name="wanted"/); assert.match(form, /No default · 1–12 hours/);
  for (const p of ['shore', 'spear', 'kayak']) assert.doesNotMatch(m.render(m.h(m.LimitsForm, {profile: p})), /name="wanted"/);
  assert.doesNotMatch(line(), /\b(?:Go|Confidence|best|bite|chance|guarantee)\b|%/);
  m.species.value = null; m.cruiseSpeed.value = null; m.regsData.value = null;
});
