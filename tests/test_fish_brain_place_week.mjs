// Wave 2 w (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice w): "Which day this week?" for the place, way and fish
// the angler picked. Contracts: (1) POST /api/admin/fish-brain/week takes {place, mode?, <the spot ask's corrections>}
// instead of {preset}, read by the spot ask's own reader (the same 400s), never both, and only for the frozen week's
// region; (2) the week's trip is exactly the spot ask's evaluated request (placeRequest + the same corrections) without
// its date, so the week asks the same question on each covered date; the card names the place's title and the fields
// changed; a pier trip is asked as a pier; (3) the admin page's week button sends the same body as the corrected spot ask
// (a POST, nothing in a URL), shows one line per date, and a reply that comes after the ask changed is dropped.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay
const wk = await import('../server/advisor/fish-brain-week.ts');
const {fishBrainSpotCard, readSpotAsk, SPOT_PLACES} = await import('../server/advisor/fish-brain-spot-card.ts');
const NOW = Date.parse('2026-12-10T16:00:00Z');
const PIER = SPOT_PLACES.find(p => p.kind === 'pier' && p.substrate === 'pier');
const ROCK = SPOT_PLACES.find(p => p.kind === 'shore' && p.fish?.includes('nearshore rockfish'));

test('wave 2 w: the week ask takes one place as the spot ask reads it, never with a preset, only in its region', () => {
  assert.deepEqual(wk.readWeekAsk({place: 'cayucos-beach', target: 'striped bass', start: '06:00', days: null}),
    {region: 'morro-bay', preset: null, place: {place: 'cayucos-beach', set: {target: 'striped bass', start: '06:00'}}, days: null, start: null, end: null,
      too_far: {below_nmi: null, places: []}});
  assert.deepEqual(wk.readWeekAsk({region: 'morro-bay', place: 'port-san-luis-launch', mode: 'kayak', range_nmi: 4}).place,
    readSpotAsk({place: 'port-san-luis-launch', mode: 'kayak', range_nmi: 4}));
  const preset = wk.readWeekAsk({region: 'morro-bay', preset: 'cayucos-beach'});
  assert.equal('place' in preset, false, 'a preset ask is read as before');
  for (const [body, why] of [
    [{place: 'nowhere'}, /unknown place/],
    [{place: 'cayucos-beach', preset: 'psl-skiff'}, /preset or place, not both/],
    [{place: 'cayucos-beach', region: 'san-diego'}, /not indexed for this region/],
    [{place: 'cayucos-beach', target: 'nearshore rockfish'}, /target: surfperch or striped bass/],
    [{place: 'cayucos-beach', speed_kt: 10}, /speed_kt: not a field for this place/],
    [{place: 'cayucos-beach', bogus: 1}, /unknown field/],
    [{place: 'cayucos-beach', start: '11:00', end: '10:00'}, /end: not after start/],
    [{place: 'cayucos-beach', days: ['soon']}, /days: up to seven/],
  ]) assert.throws(() => wk.readWeekAsk(body), why, JSON.stringify(body));
});

test('wave 2 w: the week asks exactly what the spot answer asked, on each covered date', async () => {
  const asks = [
    {place: 'cayucos-beach', target: 'striped bass', start: '06:00', end: '09:30'},
    {place: ROCK.id, target: 'nearshore rockfish'},
    {place: PIER.id, max_gust_kt: 15},
    {place: 'port-san-luis-launch', mode: 'kayak', paddle_kt: 2},
    {place: 'port-san-luis-launch', range_nmi: 8},
  ];
  for (const body of asks) {
    const ask = wk.readWeekAsk(body);
    const spot = (await fishBrainSpotCard(null, NOW, ask.place.place, ask.place.mode, ask.place.set)).answers[0];
    const card = await wk.fishBrainWeekCard(null, NOW, ask);
    const {date: _d, ...asked} = spot.request;
    assert.deepEqual(card.trip, asked, JSON.stringify(body));
    assert.deepEqual(card.place, {id: body.place, title: spot.title, changed: spot.changed}, JSON.stringify(body));
    assert.equal(card.preset, null);
    const called = card.days.filter(d => d.result);
    assert.ok(called.length >= 5, `${body.place}: most dates are asked`);
    for (const d of called) assert.equal(d.result.mode, spot.request.mode, `${body.place} ${d.date}`);
  }
  const pier = await wk.fishBrainWeekCard(null, NOW, wk.readWeekAsk({place: PIER.id}));
  assert.equal(pier.trip.mode, 'pier');
  assert.equal(pier.trip.surf_limit_ft, 3, 'the pier request as placeRequest builds it');
  const preset = await wk.fishBrainWeekCard(null, NOW, wk.readWeekAsk({region: 'morro-bay', preset: 'cayucos-beach'}));
  assert.equal(preset.place, null);
  assert.equal(preset.preset, 'cayucos-beach');
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-place-week-')), 'ask.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {AskView, PlaceWeekView, placeWeekAsk, postPlaceWeek, weekLines, SPOT_COPY} from './web/admin/fish-brain-ask.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;|’/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('wave 2 w: the week button posts the corrected spot ask and shows one line per date', async () => {
  const m = await loadUi();
  const card = await wk.fishBrainWeekCard(null, NOW, wk.readWeekAsk({place: 'cayucos-beach', target: 'striped bass'}));
  const lines = m.weekLines(card);
  assert.equal(lines.length, 7);
  assert.match(lines[0], /^Tue, Dec 8: Your free time on this date had passed by the replay time/);
  assert.match(lines[1], /^Wed, Dec 9: Skip: an NWS High Surf Advisory/);
  const go = {...card, days: [{date: '2026-12-12', state: 'call', decision: 'go', why: '', result: {decision: 'go', reasons: ['r'], window: {start: '07:00', end: '09:00'}}}]};
  assert.deepEqual(m.weekLines(go), ['Sat, Dec 12: Go 07:00-09:00']);
  const shown = text(m.render(m.h(m.PlaceWeekView, {state: 'ready', card, ask: () => {}})));
  assert.ok(shown.includes(card.headline), shown);
  assert.match(shown, /Season, tide and light lines are for the day above only/);
  assert.doesNotMatch(shown, /Which day this week\?/, 'asked: no second button');
  assert.match(text(m.render(m.h(m.PlaceWeekView, {state: 'idle', card: null, ask: () => {}}))), /Which day this week\?/);
  assert.match(text(m.render(m.h(m.PlaceWeekView, {state: 'failed', card: null, ask: () => {}}))), /Which day this week\? The week did not load\./);

  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push({url: String(url), init}); return new Response(JSON.stringify(card), {status: 200}); };
  try {
    await m.postPlaceWeek('port-san-luis-launch', 'kayak', {range_nmi: 4});
    await m.postPlaceWeek('cayucos-beach', 'shore', {target: 'striped bass'});
  } finally { globalThis.fetch = real; }
  assert.deepEqual(sent.map(s => [s.url, s.init.method, s.init.cache, JSON.parse(s.init.body)]), [
    ['/api/admin/fish-brain/week', 'POST', 'no-store', {place: 'port-san-luis-launch', mode: 'kayak', range_nmi: 4}],
    ['/api/admin/fish-brain/week', 'POST', 'no-store', {place: 'cayucos-beach', target: 'striped bass'}],
  ]);
  // Each body is one the server reads as the same place ask.
  for (const s of sent) assert.ok(wk.readWeekAsk(JSON.parse(s.init.body)).place);
});

test('wave 2 w: the button shows under one asked place only, and a reply after the ask changed is dropped', async () => {
  const m = await loadUi();
  const spot = await fishBrainSpotCard(null, NOW, 'cayucos-beach');
  const base = {places: spot.places, placesState: 'ready', card: spot, state: 'ready', setHow: () => {}, setPlace: () => {}, reset: () => {}, correct: () => {}};
  assert.match(text(m.render(m.h(m.AskView, {...base, place: 'cayucos-beach', how: 'shore', asked: spot.answers[0].request}))), /Which day this week\?/);
  const trial = await fishBrainSpotCard(null, NOW);
  assert.doesNotMatch(text(m.render(m.h(m.AskView, {...base, card: trial, place: '', how: ''}))), /Which day this week\?/, 'not on the trial trips');
  assert.doesNotMatch(text(m.render(m.h(m.AskView, {...base, place: 'port-san-luis-launch', how: ''}))), /Which day this week\?/, 'not before How');

  let release;
  const snaps = [];
  const asker = m.placeWeekAsk('cayucos-beach', 'shore', {}, () => new Promise(r => { release = r; }), s => snaps.push(s.state));
  asker.ask();
  asker.stop();   // the place, way or corrections changed: AskView remounts the button
  release({days: []});
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(snaps, ['loading'], 'the late reply is dropped');
  const failed = [];
  m.placeWeekAsk('cayucos-beach', 'shore', {}, () => Promise.reject(new Error('HTTP 500')), s => failed.push(s.state)).ask();
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(failed, ['loading', 'failed']);
});

test('wave 2 w (#4249 RETURN): a date the forecast covers only in part keeps "the rest is unknown", beside a Go on another date', async () => {
  const m = await loadUi();
  const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
  const WEEK = read('./fixtures/fish-brain-replay-1210/fish-brain-week.json');
  const [, , d3] = WEEK.dates.slice(1).map(d => d.date);
  // As test_fish_brain_week.mjs: d3's hours stop at 08:00, and a 1 kt gust limit skips the covered hours of both sectors.
  const short = WEEK.dates.map(d => d.date !== d3 ? d
    : {...d, points: Object.fromEntries(Object.entries(d.points).map(([k, p]) => [k, {...p, hours: p.hours.filter(h => h.t.slice(11, 13) < '08')}]))});
  const SKIFF = {mode: 'boat', launch: 'port-san-luis-launch', available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
    target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1,
    max_gust_kt: 1, max_wave_ft: 8};
  const r = wk.weekWindow(SKIFF, [d3], {week: {...WEEK, dates: short}, index: read('../catalog/advisor/fish-brain-spots.json'),
    rules: ['rockfish', 'lingcod'].map(species => ({species, checked: '2026-11-30'})),
    entrance: {'port-san-luis-launch': {source: 'test entrance review', reviewed_at: WEEK.issued_at, applies: false}}});
  const part = r.days.find(d => d.date === d3);
  assert.equal(part.result.decision, 'skip');
  const go = {date: '2026-12-12', state: 'call', decision: 'go', why: '', result: {decision: 'go', reasons: ['r'], window: {start: '07:00', end: '09:00'}}};
  const lines = m.weekLines({days: [go, part]});
  assert.equal(lines[0], 'Sat, Dec 12: Go 07:00-09:00');
  assert.ok(lines[1].endsWith('(the forecast covers only 04:00-08:00 of this date: the rest of your free time is unknown)'), lines[1]);
  assert.ok(lines[1].includes(`Skip: ${part.result.reasons[0]}`), lines[1]);
  // A fully covered skip gets no qualifier.
  assert.doesNotMatch(m.weekLines({days: [{...part, why: part.result.reasons[0]}]})[0], /covers only/);
});

test('wave 2 wk: a day line keeps the week\'s "the rest is unknown" qualifier for a local surf check that ends inside the free time', async () => {
  const m = await loadUi();
  const tail = ' (the checks issued so far do not reach part of your free time on this date: the rest of your free time is unknown)';
  const day = {date: '2026-12-15', state: 'call', decision: 'cannot-recommend', why: `Cannot recommend surfperch from Cayucos Beach on 2026-12-15: x.${tail}`,
    result: {decision: 'cannot-recommend', reasons: ['the local surf check does not cover your whole free time']}};
  const [line] = m.weekLines({days: [day]});
  assert.ok(line.endsWith(`the local surf check does not cover your whole free time${tail}`), line);
  assert.doesNotMatch(m.weekLines({days: [{...day, why: 'x'}]})[0], /the rest of your free time is unknown/);
});

test('wave 2 wk: a hazard on the checked hours outranks the unreached ones, and the week line from the producer says the rest is unknown', async () => {
  const m = await loadUi();
  const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
  const WEEK = read('./fixtures/fish-brain-replay-1210/fish-brain-week.json');
  const d2 = WEEK.dates[2].date, pts = WEEK.dates[2].points, hours = pts[Object.keys(pts)[0]].hours.map(h => h.t);
  const seven = hours.find(t => t.slice(11, 13) === '07');
  // Test-only check: 60 ft on d2 up to 07:00-08:00 only; 30 min windows never straddle its end.
  const check = {'cayucos-beach': {source: 'test surf check', issued_at: WEEK.issued_at, hours: hours.filter(t => t <= seven).map(t => ({t, max_ft: 60})), through: seven}};
  const shore = {mode: 'shore', place: 'cayucos-beach', available: {start: '06:00', end: '12:00'}, fish_min: 30, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 50};
  const r = wk.weekWindow(shore, [d2], {week: WEEK, index: read('../catalog/advisor/fish-brain-spots.json'), rules: [{species: 'surfperch', checked: '2026-11-30'}], local_surf: check});
  const day = r.days.find(d => d.date === d2);
  assert.deepEqual([day.state, day.decision], ['call', 'skip'], day.why);
  assert.ok(day.result.search.uncovered > 0, JSON.stringify(day.result.search));
  assert.match(r.headline, new RegExp(`^The forecast covers only part of your free time on ${d2} \\(the rest is unknown, not ruled out\\); no compatible window in its covered hours: the local surf check reaches 60 ft`));
  const [line] = m.weekLines({days: [day]});
  assert.ok(line.includes('Skip: the local surf check reaches 60 ft, above your 50 ft limit'), line);
  assert.ok(line.endsWith(' (the checks issued so far do not reach part of your free time on this date: the rest of your free time is unknown)'), line);
  // The same check without its end: the unreached hours are a missing check, which outranks the hazard (cannot recommend).
  const {through: _t, ...blind} = check['cayucos-beach'];
  const b = wk.weekWindow(shore, [d2], {week: WEEK, index: read('../catalog/advisor/fish-brain-spots.json'), rules: [{species: 'surfperch', checked: '2026-11-30'}], local_surf: {'cayucos-beach': blind}});
  const bd = b.days.find(d => d.date === d2);
  assert.deepEqual([bd.decision, bd.result.search.uncovered], ['cannot-recommend', undefined]);
  assert.doesNotMatch(m.weekLines({days: [bd]})[0], /the rest of your free time is unknown/);
});
