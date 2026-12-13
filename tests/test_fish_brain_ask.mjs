// Fish Brain card clarity (AGE-2433, specs/work-flow/work/SKIPPERCAST/fish-brain-card-clarity-1209.md): the admin's spot
// answer reads in five seconds. Contracts: (1) only WHERE and then HOW are asked (G 12-09, AGE-2481 journey): the places
// come grouped by kind, a kind with none indexed is named in one line, How offers only the ways that place allows (a
// beach: shore, chosen for you; a launch: kayak or boat, wave 2 kayak #4168) and no answer shows until both are known;
// a places list still loading or failed says so instead;
// (2) each answer leads with one headline (Go / Skip / Can't tell, the window on a go), at most three plain reasons, one
// assumed line taken from the request the server evaluated and the full before-you-leave recheck (alerts, closures and
// conditions); (3) everything else sits in a collapsed Details block, and the first screen carries no decision codes or
// ids; (4) an answer only ever shows under the place it was asked for: a new place hides the old answer at once and a
// late reply for an older place is dropped; (5) the early, unproven label stays.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {fishBrainSpotCard, placeRequest, SHORE_FISH, SPOT_PLACES} from '../server/advisor/fish-brain-spot-card.ts';
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-ask-')), 'ask.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {adviceLines, AskView, AnswerCard, answerView, askSession, assumedLine, correctionFields, CorrectForm, dayName, getSpotTrial, readCorrection, SHORE_FISH, SPOT_COPY, waysFor} from './web/admin/fish-brain-ask.tsx';
    export {SPOT_COPY as REEXPORTED} from './web/admin/fish-brain.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;|’/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const noop = () => {};
const handlers = {setHow: noop, setPlace: noop, reset: noop};
const firstScreen = html => text(html.split('<details')[0]);
// Wave 2 fs: the advice block (empty when the answer has none) and the Details block, each as text.
const ADVICE = '<details class="fb-answer-advice">', DETAILS = '<details class="fb-answer-details">';
const adviceOf = html => (html.includes(ADVICE) ? text(html.slice(html.indexOf(ADVICE), html.indexOf(DETAILS))) : '');
const detailsOf = html => text(html.slice(html.indexOf(DETAILS)));
const RECHECK = /Before you leave, get a fresh official check of alerts, closures and conditions \(current NWS marine alerts and CDFW rules\): this answer replays one frozen forecast day\./;

const go = {id: 'x', title: 'Somewhere, surfperch from shore', request: {mode: 'shore', available: {start: '08:30', end: '11:30'}, fish_min: 90, target: 'surfperch', surf_limit_ft: 3},
  result: {decision: 'go', mode: 'shore', instruction: 'Fish here.', reasons: ['surf 2 ft, under your 3 ft limit', 'rules table open', 'light wind', 'fourth reason'],
    window: {start: '08:30', end: '10:30'}, where: {area: 'North end', sector: 'by the creek'}, data_age_h: 3, unknowns: [], exposure: null, habitat: null, data: {local_surf: null}}};
const skip = {...go, id: 'y', title: 'Elsewhere, surfperch from shore', result: {...go.result, decision: 'skip', window: null, where: null, reasons: ['surf 7 ft, above your 3 ft limit']}};
const PLACES = [{id: 'a', name: 'A Beach', kind: 'shore'}, {id: 'b', name: 'B Beach', kind: 'shore'}, {id: 'l', name: 'A Launch', kind: 'launch'}];
const cardOf = (answers, places = PLACES) => ({label: 'early, unproven', recipe: 'r', frozen_day: '2026-12-10', issued_at: '2026-12-08T19:37:02Z', as_of: '2026-12-08T19:47:28Z',
  served_at: '', answers, places});

test('AGE-2433: the trial trips lead with Skip / Can\'t tell, plain reasons, the assumed line, the recheck, and collapsed details', async () => {
  const m = await loadUi();
  const card = await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'));
  const html = m.render(m.h(m.AskView, {how: '', place: '', places: card.places, placesState: 'ready', card, state: 'ready', ...handlers}));
  const page = text(html);
  assert.match(page, /Ask Fish Brain Where will you fish\? — choose a place — /);
  assert.match(html, /<optgroup label="Beaches">/, 'places are grouped by kind');
  assert.doesNotMatch(page, /How will you fish\?/, 'how comes only after where');
  assert.match(page, /The trial trips/);
  assert.deepEqual(card.answers.map(a => a.id), ['cayucos-beach', 'morro-strand', 'psl-skiff', 'psl-kayak'], 'the Estero Bay pair, the skiff and (wave 2 b, AGE-2378) the kayak');
  for (const a of card.answers) {
    const one = m.render(m.h(m.AnswerCard, {answer: a, day: card.frozen_day}));
    const top = firstScreen(one);
    const v = m.answerView(a);
    assert.ok(['Go', 'Skip', 'Can\'t tell'].includes(v.headline.replace('’', '\'')), v.headline);
    assert.ok(v.reasons.length >= 1 && v.reasons.length <= 3);
    assert.ok(v.reasons.every(r => /^[A-Z0-9]/.test(r)), 'each reason reads as a sentence');
    assert.match(top, new RegExp(`${m.dayName(card.frozen_day)}`));
    assert.match(top, /Assumed: free \d\d:\d\d-\d\d:\d\d · at least [\d.]+ h fishing/);
    assert.match(top, RECHECK, 'the full recheck is on the first screen');
    assert.doesNotMatch(top, /cannot-recommend|do-not-target|no-call|departure_recheck|fb04|recipe|_/, 'no codes or ids on the first screen');
    assert.match(one, /<details class="fb-answer-details"><summary>/, 'details start collapsed (no open attribute)');
  }
  const [cayucos, strand, skiff, kayak] = card.answers.map(a => m.answerView(a));
  assert.equal(strand.headline, 'Skip');
  assert.match(m.assumedLine(card.answers[0].request), /surfperch · surf up to 3 ft$/);
  assert.match(skiff.assumed, /a skiff at 12 kt · 20 nmi range · 12 gal fuel \(keep 4\) · gusts up to 10 kt · waves up to 8 ft/);
  // The kayak trip says its own limits (paddle speed, wind), never a skiff's.
  assert.match(kayak.assumed, /paddling at 2.5 kt · 6 nmi range · wind up to 10 kt · waves up to 4 ft$/);
  assert.doesNotMatch(kayak.assumed, /skiff|fuel/);
  assert.equal(cayucos.window, '', 'no window unless it is a go');
  assert.match(page, /early, unproven/);
  assert.equal(m.REEXPORTED, m.SPOT_COPY, 'fish-brain.tsx still exports the spot copy');
  assert.doesNotMatch(JSON.stringify(m.SPOT_COPY), /will catch|guaranteed|validated|best odds|hot bite|best spot/i);
});

test('AGE-2433: a go leads with its window and area; where comes first, then only the ways that place allows; a loading or failed places list says why', async () => {
  const m = await loadUi();
  const v = m.answerView(go);
  assert.deepEqual([v.headline, v.window, v.reasons.length, v.tone], ['Go', '08:30-10:30', 3, 'is-go']);
  const top = firstScreen(m.render(m.h(m.AnswerCard, {answer: go, day: '2026-12-10'})));
  assert.match(top, /Go 08:30-10:30 North end, by the creek Surf 2 ft/);
  assert.match(top, /at least 1.5 h fishing/);
  assert.doesNotMatch(top, /fourth reason/);

  const card = cardOf([go]);
  const view = (how, place = '', placesState = 'ready', places = PLACES) =>
    text(m.render(m.h(m.AskView, {how, place, places, placesState, card, state: 'ready', ...handlers})));
  assert.match(view(''), /Where will you fish\? — choose a place — A Beach B Beach A Launch No piers are indexed yet\./);
  assert.doesNotMatch(view(''), /How will you fish/);
  const launch = view('', 'l');
  assert.match(launch, /How will you fish\? Kayak Boat /, 'a launch asks kayak or boat');
  assert.doesNotMatch(launch, /Shore|Pier |Go 08:30/, 'only that place\'s ways, and no answer before a way');
  assert.match(view('kayak', 'l'), /How will you fish\? Kayak Boat .*Start over .*Go 08:30-10:30/);
  assert.match(view('shore', 'a'), /How will you fish\? Shore .*Start over .*Go 08:30-10:30/);
  assert.doesNotMatch(view('shore', 'a'), /Kayak|Boat/);
  assert.match(view('', '', 'ready', []), /No public places are indexed yet, so Fish Brain can't tell/);
  const loading = view('', '', 'loading', []);
  assert.match(loading, /Loading the places/);
  assert.doesNotMatch(loading, /indexed yet|Where will/, 'loading is not "none indexed"');
  const failed = view('', '', 'failed', []);
  assert.match(failed, /The list of places did not load, so Fish Brain can't ask where yet/);
  assert.doesNotMatch(failed, /indexed yet|Where will/, 'a failed list is not "none indexed"');
  assert.deepEqual([m.waysFor('shore'), m.waysFor('pier'), m.waysFor('launch'), m.waysFor(undefined)], [['shore'], ['pier'], ['kayak', 'boat'], []]);
});

test('AGE-2433 session: a new place hides the old answer at once; a late reply for an older place is dropped', async () => {
  const m = await loadUi();
  const pending = [];
  const get = (place, how) => new Promise((resolve, reject) => pending.push({place, how, resolve, reject}));
  let snap = null;
  const s = m.askSession(get, x => { snap = x; });
  const shown = () => text(m.render(m.h(m.AskView, {...snap, ...handlers})));
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));

  s.start();
  assert.deepEqual([snap.state, snap.placesState], ['loading', 'loading']);
  assert.match(shown(), /Loading the places/, 'before the index arrives, where says loading');
  pending.shift().resolve(cardOf([skip, skip])); await settle();
  assert.equal(snap.placesState, 'ready');
  assert.match(shown(), /Where will you fish\? — choose a place — A Beach B Beach A Launch/);

  s.setPlace('a');
  const askA = pending.shift();
  assert.deepEqual([askA.place, askA.how, snap.how], ['a', 'shore', 'shore'], 'a beach takes its only way, shore');
  s.setPlace('b');                                  // changed before A answered
  assert.deepEqual([snap.place, snap.state, snap.card], ['b', 'loading', null]);
  askA.resolve(cardOf([go])); await settle();      // A's late Go must not show under B
  assert.deepEqual([snap.place, snap.state, snap.card], ['b', 'loading', null]);
  assert.doesNotMatch(shown(), /Go 08:30/);
  pending.shift().resolve(cardOf([skip])); await settle();
  assert.equal(snap.state, 'ready');
  assert.match(shown(), /Elsewhere, surfperch from shore .* Skip/);

  s.setPlace('a');                                  // the shown Skip goes away at once while A loads
  assert.deepEqual([snap.state, snap.card], ['loading', null]);
  assert.doesNotMatch(shown(), /Skip|Go 08:30/);
  pending.shift().resolve(cardOf([go])); await settle();
  assert.match(shown(), /Somewhere, surfperch from shore .* Go 08:30-10:30/);

  s.setPlace('b');                                  // a failed reply for the current place says so; an old one is ignored
  pending.shift().reject(new Error('HTTP 500')); await settle();
  assert.equal(snap.state, 'failed');
  assert.equal(snap.placesState, 'ready', 'a failed answer does not lose the loaded index');
  s.reset();
  assert.deepEqual([snap.how, snap.place, snap.state], ['', '', 'loading']);

  // A, B, A before anything settles: the newer A settles first, then B, then the older A last (a Go, then a failure).
  // Neither the stale Go nor the stale failure may replace the newer A's Skip.
  for (const late of ['resolve', 'reject']) {
    pending.shift()?.resolve(cardOf([skip])); await settle();
    s.setPlace('a'); const oldA = pending.shift();
    s.setPlace('b'); const midB = pending.shift();
    s.setPlace('a'); const newA = pending.shift();
    assert.deepEqual([oldA.place, midB.place, newA.place], ['a', 'b', 'a']);
    newA.resolve(cardOf([skip])); await settle();
    assert.equal(snap.state, 'ready');
    midB.resolve(cardOf([go])); await settle();
    if (late === 'resolve') oldA.resolve(cardOf([go])); else oldA.reject(new Error('HTTP 500'));
    await settle();
    assert.deepEqual([snap.place, snap.state], ['a', 'ready'], `older A (${late}) is dropped`);
    assert.match(shown(), /Elsewhere, surfperch from shore .* Skip/);
    assert.doesNotMatch(shown(), /Go 08:30/);
    s.reset(); pending.shift()?.resolve(cardOf([skip])); await settle();
  }

  const t = m.askSession(get, x => { snap = x; });  // the first index read fails: where says failed, not "none indexed"
  t.start();
  pending.at(-1).reject(new Error('HTTP 503')); await settle();
  assert.deepEqual([snap.state, snap.placesState], ['failed', 'failed']);
  assert.match(shown(), /The list of places did not load/);

  // Where first, then How: a launch waits for kayak or boat (nothing asked, no answer), a way the place does not allow
  // is ignored, and the way goes with the place: a launch asked by kayak is a kayak ask, by boat a boat ask.
  const u = m.askSession(get, x => { snap = x; });
  u.start(); pending.at(-1).resolve(cardOf([skip])); await settle();
  u.setHow('kayak');
  assert.equal(snap.how, '', 'no how before where');
  const before = pending.length;
  u.setPlace('l');
  assert.deepEqual([pending.length, snap.place, snap.how, snap.card], [before, 'l', '', null], 'a launch waits for how');
  assert.match(shown(), /How will you fish\? Kayak Boat /);
  assert.doesNotMatch(shown(), /Skip|The trial trips/, 'no answer while how is open');
  u.setHow('kayak');
  assert.deepEqual([pending.at(-1).place, pending.at(-1).how], ['l', 'kayak']);
  u.setHow('boat');
  assert.deepEqual([pending.at(-1).place, pending.at(-1).how], ['l', 'boat']);
  const n = pending.length;
  u.setHow('shore');
  assert.deepEqual([pending.length, snap.how], [n, 'boat'], 'shore is not a way at a launch');
  u.setPlace('a');                                  // a beach switches to shore
  const beach = pending.at(-1);
  assert.deepEqual([beach.place, beach.how], ['a', 'shore']);
  u.setPlace('l');                                  // back to the launch: shore does not carry over, and the beach's
  beach.resolve(cardOf([go])); await settle();     // late Go is dropped
  assert.deepEqual([snap.place, snap.how, snap.card], ['l', '', null]);
  assert.doesNotMatch(shown(), /Go 08:30/);
});

test('wave 2 kayak: only a launch asked by kayak sends mode=kayak; the trial and boat asks send no mode', async () => {
  const m = await loadUi();
  const urls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async url => { urls.push(String(url)); return new Response(JSON.stringify(cardOf([])), {status: 200}); };
  try {
    await m.getSpotTrial();
    await m.getSpotTrial('', 'kayak');
    await m.getSpotTrial('port-san-luis-launch', 'kayak');
    await m.getSpotTrial('port-san-luis-launch', 'boat');
    await m.getSpotTrial('cayucos-beach', 'shore');
  } finally { globalThis.fetch = real; }
  assert.deepEqual(urls, ['/api/admin/fish-brain/spot', '/api/admin/fish-brain/spot', '/api/admin/fish-brain/spot?place=port-san-luis-launch&mode=kayak',
    '/api/admin/fish-brain/spot?place=port-san-luis-launch', '/api/admin/fish-brain/spot?place=cayucos-beach']);
});

test('wave 2 e3: a Morro Bay boat answer names its bar estimate in Details, never on the first screen', async () => {
  const m = await loadUi();
  const card = await fishBrainSpotCard(null, Date.parse('2026-12-09T22:00:00Z'), 'morro-bay-public-launch');
  const a = card.answers[0];
  assert.match(a.result.data.bar, /^Morro Bay entrance: offshore bar estimate/);
  const one = m.render(m.h(m.AnswerCard, {answer: a, day: card.frozen_day}));
  const details = detailsOf(one);
  assert.match(details, /Bar estimate \(not a Coast Guard bar status\) Morro Bay entrance: offshore bar estimate \(Port San Luis 9412110 tide predictions, fb-tides-v1\)/);
  assert.doesNotMatch(firstScreen(one), /Bar estimate/);
  const psl = (await fishBrainSpotCard(null, Date.parse('2026-12-09T22:00:00Z'), 'port-san-luis-launch')).answers[0];
  assert.doesNotMatch(m.render(m.h(m.AnswerCard, {answer: psl, day: card.frozen_day})), /Bar estimate/, 'no regulated bar at Port San Luis');
});

test('wave 2 e4: the served Morro Bay card says in Details what the Coast Guard bar report on file read, and whether it was used', async () => {
  const m = await loadUi();
  const spotCard = await import('../server/advisor/fish-brain-spot-card.ts');
  const cat = name => JSON.parse(readFileSync(new URL(`../catalog/advisor/fish-brain-${name}.json`, import.meta.url), 'utf8'));
  const served = {day: cat('day'), surf: cat('surf'), beach_alerts: cat('beach-alerts'), tides: cat('tides'), bar_report: cat('bar-report')};
  const r = served.bar_report.reports['morro-bay-public-launch'];
  const later = Date.parse(r.observed_at) > Date.parse(served.day.as_of ?? served.day.issued_at);
  spotCard.useSpotReplay(served);   // the catalog files the site serves, as they are committed
  try {
    for (const how of ['kayak', 'boat']) {
      const card = await spotCard.fishBrainSpotCard(null, Date.parse('2026-12-09T22:00:00Z'), 'morro-bay-public-launch', how);
      const one = m.render(m.h(m.AnswerCard, {answer: card.answers[0], day: card.frozen_day}));
      const details = detailsOf(one);
      assert.ok(details.includes(`read ${r.status}${r.restrictions ? ` (${r.restrictions})` : ''} at ${r.observed_local.slice(11, 16)} on ${r.observed_local.slice(0, 10)} Pacific`), `${how}: ${details}`);
      if (later) assert.match(details, /later than this replay, so it is not used: check the bar status before crossing/, how);
      assert.doesNotMatch(firstScreen(one), /Coast Guard bar report/, `${how}: Details only`);
    }
  } finally { await (await import('./_fish_brain_replay.mjs')).pinReplay(); }
});

test('AGE-2433 check 4: the assumed defaults are correctable for the chosen way only, marked yours, and sent in a POST body', async () => {
  const m = await loadUi();
  const trial = await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'));
  const req = id => trial.answers.find(a => a.id === id).request;
  const ids = (how, r) => m.correctionFields(how, r).map(f => f.id);
  assert.deepEqual(ids('shore', req('cayucos-beach')), ['target', 'start', 'end', 'surf_limit_ft']);
  assert.deepEqual(ids('boat', req('psl-skiff')), ['start', 'end', 'speed_kt', 'range_nmi', 'fuel_gal', 'max_gust_kt', 'max_wave_ft']);
  assert.deepEqual(ids('kayak', req('psl-kayak')), ['start', 'end', 'paddle_kt', 'range_nmi', 'max_wind_kt', 'max_wave_ft']);
  const pier = {mode: 'pier', available: {start: '07:00', end: '10:00'}, fish_min: 60, target: 'perch', max_gust_kt: 20, speed_kt: 12};
  assert.deepEqual(ids('pier', pier), ['target', 'start', 'end', 'max_gust_kt'], 'a pier with no surf limit gets no surf box, and never a skiff\'s');
  assert.deepEqual(ids('shore', undefined), []);
  // A plain pier never reads its surf limit (the server refuses it there), a jetty or breakwater does: real places.
  const place = id => trial.places.find(p => p.id === id);
  for (const [id, surf] of [['cayucos-pier', false], ['port-san-luis-breakwater', true]]) {
    const r = (await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'), id)).answers[0].request;
    assert.equal(typeof r.surf_limit_ft, 'number', `${id} request carries a surf limit`);
    assert.equal(m.correctionFields('pier', r, place(id)).some(f => f.id === 'surf_limit_ft'), surf, `${id} surf box`);
    assert.equal(/surf up to/.test(m.assumedLine(r, [], place(id))), surf, `${id} assumed surf`);
  }

  // Only what the angler changed (or already set) is sent; an empty box is the default again; a bad box is refused here.
  const f = m.correctionFields('kayak', req('psl-kayak'));
  const range = f.find(x => x.id === 'range_nmi');
  assert.deepEqual(m.readCorrection(f, {}, {}), {limits: {}});
  assert.deepEqual(m.readCorrection(f, {range_nmi: '3', start: '05:30'}, {}), {limits: {start: '05:30', range_nmi: 3}});
  assert.deepEqual(m.readCorrection(f, {}, {range_nmi: Number(range.value)}), {limits: {range_nmi: Number(range.value)}}, 'a set value stays set');
  assert.deepEqual(m.readCorrection(f, {range_nmi: ' '}, {range_nmi: 3}), {limits: {}}, 'an empty box goes back to the default');
  assert.match(m.readCorrection(f, {range_nmi: 'far'}, {}).error, /^Range \(nmi\): enter a number/);
  assert.match(m.readCorrection(f, {end: '25:00'}, {}).error, /^Free until: enter a time/);

  const line = m.assumedLine({...req('psl-kayak'), range_nmi: 3}, ['range_nmi', 'start']);
  assert.match(line, /^free \d\d:\d\d-\d\d:\d\d \(yours\) · /);
  assert.match(line, /3 nmi range \(yours\)/);
  assert.doesNotMatch(line, /paddling at [\d.]+ kt \(yours\)|wind up to \d+ kt \(yours\)/, 'only the set values are marked');
  assert.doesNotMatch(m.assumedLine(req('psl-kayak')), /yours/);

  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => { calls.push([String(url), init.method ?? 'GET', init.body ?? null]); return new Response(JSON.stringify(cardOf([])), {status: 200}); };
  try {
    await m.getSpotTrial('port-san-luis-launch', 'kayak', {range_nmi: 3});
    await m.getSpotTrial('port-san-luis-launch', 'boat', {speed_kt: 15});
    await m.getSpotTrial('cayucos-beach', 'shore', {surf_limit_ft: 4, start: '06:00'});
    await m.getSpotTrial('cayucos-beach', 'shore', {});
    await m.getSpotTrial('', '', {surf_limit_ft: 4});
  } finally { globalThis.fetch = real; }
  assert.deepEqual(calls, [
    ['/api/admin/fish-brain/spot', 'POST', '{"place":"port-san-luis-launch","mode":"kayak","range_nmi":3}'],
    ['/api/admin/fish-brain/spot', 'POST', '{"place":"port-san-luis-launch","speed_kt":15}'],
    ['/api/admin/fish-brain/spot', 'POST', '{"place":"cayucos-beach","surf_limit_ft":4,"start":"06:00"}'],
    ['/api/admin/fish-brain/spot?place=cayucos-beach', 'GET', null],
    ['/api/admin/fish-brain/spot', 'GET', null],
  ], 'a correction is a POST with the values in the body, never in the URL; no correction is the plain GET');
});

test('AGE-2433 check 4 session: a correction asks again for this place and way; a refusal says why; a new place drops it', async () => {
  const m = await loadUi();
  const pending = [];
  const get = (place, how, limits) => new Promise((resolve, reject) => pending.push({place, how, limits, resolve, reject}));
  let snap = null;
  const s = m.askSession(get, x => { snap = x; });
  const props = () => ({...snap, ...handlers, correct: s.correct});
  const shown = () => m.render(m.h(m.AskView, props()));
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const shoreReq = surf => ({mode: 'shore', available: {start: '08:30', end: '11:30'}, fish_min: 90, target: 'surfperch', surf_limit_ft: surf});
  const answer = (surf, changed) => ({...go, request: shoreReq(surf), ...(changed ? {changed} : {})});

  s.start(); pending.shift().resolve(cardOf([skip])); await settle();
  assert.doesNotMatch(shown(), /Change what was assumed/, 'the trial trips are not correctable');
  s.correct({surf_limit_ft: 4});
  assert.equal(pending.length, 0, 'no correction without a place and a way');

  s.setPlace('a');
  assert.deepEqual(pending.at(-1).limits, {});
  pending.shift().resolve(cardOf([answer(3)])); await settle();
  let html = shown();
  assert.match(html, /<details class="fb-correct"><summary>Change what was assumed<\/summary>/, 'collapsed until opened');
  assert.match(html, /name="surf_limit_ft" value="3"/);
  assert.match(text(html), /Change any of these below\. Alerts, closures, the rules table and bar or entrance checks never move\./);
  assert.doesNotMatch(text(html), /Use the defaults/);

  s.correct({surf_limit_ft: 4});
  const ask4 = pending.shift();
  assert.deepEqual([ask4.place, ask4.how, ask4.limits, snap.state, snap.card], ['a', 'shore', {surf_limit_ft: 4}, 'loading', null]);
  assert.match(shown(), /name="surf_limit_ft" value="3"/, 'the boxes stay while it asks again');
  s.correct({surf_limit_ft: 5});                    // asked again before 4 answered: 4's late reply is dropped
  const ask5 = pending.shift();
  ask5.resolve(cardOf([answer(5, ['surf_limit_ft'])])); await settle();
  ask4.resolve(cardOf([answer(4, ['surf_limit_ft'])])); await settle();
  html = shown();
  assert.match(text(html), /surf up to 5 ft \(yours\)/);
  assert.match(html, /<details class="fb-correct" open/, 'open while the angler has set a value');
  assert.match(text(html), /Surf limit \(ft\) \(yours\)/);
  assert.match(text(html), /Use the defaults/);

  s.correct({surf_limit_ft: 99});                   // the server refuses: say why, keep the boxes
  pending.shift().reject(Object.assign(new Error('surf_limit_ft out of bounds'), {status: 400})); await settle();
  assert.deepEqual([snap.state, snap.placesState], ['failed', 'ready']);
  html = shown();
  assert.match(text(html), /Fish Brain did not take that change \(surf_limit_ft out of bounds\)\. Fix it or use the defaults\./);
  assert.match(html, /name="surf_limit_ft"/);
  s.correct({surf_limit_ft: 4});                    // anything but a 400 is a plain load failure
  pending.shift().reject(Object.assign(new Error('boom'), {status: 500})); await settle();
  assert.doesNotMatch(text(shown()), /did not take that change|boom/);

  s.correct({});                                     // the defaults again
  assert.deepEqual(pending.at(-1).limits, {});
  pending.shift().resolve(cardOf([answer(3)])); await settle();
  s.correct({surf_limit_ft: 4}); pending.shift().resolve(cardOf([answer(4, ['surf_limit_ft'])])); await settle();

  s.setPlace('l');                                   // a new place drops the corrections (and a launch waits for how)
  assert.deepEqual([snap.limits, snap.asked, snap.refused], [{}, undefined, '']);
  assert.doesNotMatch(shown(), /Change what was assumed/, 'no boxes before how');
  s.setHow('kayak');
  assert.deepEqual(pending.at(-1).limits, {});
  pending.shift().resolve(cardOf([{...go, request: {mode: 'kayak', available: {start: '07:00', end: '10:00'}, fish_min: 60, target: 'rockfish', paddle_kt: 2.5, range_nmi: 6}}])); await settle();
  s.correct({range_nmi: 3}); pending.shift();
  s.setHow('boat');                                  // a new way drops them too
  assert.deepEqual([pending.at(-1).how, pending.at(-1).limits], ['boat', {}]);
  s.reset();
  assert.deepEqual([snap.limits, snap.place, snap.how], [{}, '', '']);
});

test('wave 2 t: a beach or pier answer can be asked for another fish; it says the season, marked as a guess', async () => {
  const m = await loadUi();
  assert.deepEqual(m.SHORE_FISH, SHORE_FISH.map(f => f.target), 'the UI offers exactly the server\'s fish, default first');
  const plain = (await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'), 'cayucos-beach')).answers[0];
  const sand = (await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'))).places.find(p => p.id === 'cayucos-beach');
  const [fish] = m.correctionFields('shore', plain.request, sand);
  assert.deepEqual(fish, {id: 'target', label: 'Fish', kind: 'choice', value: 'surfperch', options: ['surfperch', 'striped bass', 'California halibut', 'leopard shark', 'bat ray', 'jacksmelt']});
  assert.deepEqual(m.correctionFields('boat', {mode: 'boat', available: {start: '06:00', end: '10:00'}, fish_min: 90, target: 'nearshore rockfish', speed_kt: 12})
    .map(f => f.id), ['start', 'end', 'speed_kt'], 'a launch never offers the fish');
  const fields = m.correctionFields('shore', plain.request, sand);
  assert.deepEqual(m.readCorrection(fields, {target: 'striped bass'}, {}), {limits: {target: 'striped bass'}});
  assert.deepEqual(m.readCorrection(fields, {target: 'surfperch'}, {}), {limits: {}}, 'the default again is no change');
  assert.deepEqual(m.readCorrection(fields, {}, {target: 'surfperch'}), {limits: {target: 'surfperch'}}, 'a set fish stays set');
  assert.match(m.readCorrection(fields, {target: 'halibut'}, {}).error, /^Fish: choose surfperch or striped bass or California halibut or leopard shark or bat ray or jacksmelt\.$/);

  // The default answer already names its fish's season; the corrected one names the new fish, marked yours.
  assert.deepEqual(plain.season && [plain.season.fish, plain.season.peak, plain.season.month, plain.season.inside], ['surfperch', 'Oct-May', 'December', true]);
  const bass = {...plain, title: 'Cayucos Beach, striped bass from shore', changed: ['target'], request: {...plain.request, target: 'striped bass'},
    season: {fish: 'striped bass', peak: 'Apr-Sep', month: 'December', inside: false, said: 'Peak beach months in Central California are April to September.', sources: ['https://example.org/guide']}};
  const html = m.render(m.h(m.AnswerCard, {answer: bass, day: '2026-12-10', correctable: true}));
  assert.match(adviceOf(html), /Season: December is outside the peak months for striped bass \(Apr-Sep\)\. Only a seasonal guess\./);
  assert.doesNotMatch(firstScreen(html), /Season:/);
  assert.match(firstScreen(html), /striped bass \(yours\)/);
  assert.match(text(html), /Season \(driver card\) Peak beach months in Central California are April to September\. \(https:\/\/example\.org\/guide\)/);
  assert.doesNotMatch(text(m.render(m.h(m.AnswerCard, {answer: {...bass, season: undefined}, day: '2026-12-10'}))), /Season:|Season \(driver card\)/, 'no card months: no season line');

  // The fish is a select in the correction box, and is sent in the POST body like any other correction.
  const form = m.render(m.h(m.CorrectForm, {fields, limits: {target: 'striped bass'}, refused: '', correct: noop}));
  assert.match(form, /<select name="target"><option selected value="surfperch">surfperch<\/option><option value="striped bass">striped bass<\/option><option value="California halibut">California halibut<\/option><option value="leopard shark">leopard shark<\/option><option value="bat ray">bat ray<\/option><option value="jacksmelt">jacksmelt<\/option><\/select>/);
  assert.match(text(form), /Fish \(yours\)/);
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => { calls.push([String(url), init.method ?? 'GET', init.body ?? null]); return new Response(JSON.stringify(cardOf([])), {status: 200}); };
  try { await m.getSpotTrial('cayucos-pier', 'pier', {target: 'striped bass'}); } finally { globalThis.fetch = real; }
  assert.deepEqual(calls, [['/api/admin/fish-brain/spot', 'POST', '{"place":"cayucos-pier","target":"striped bass"}']]);
});

test('wave 2 t2: the Fish choice lists the place\'s own fish: rockfish only on rock, a jetty or a breakwater', async () => {
  const m = await loadUi();
  const card = await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'), 'estero-bluffs');
  const place = id => card.places.find(p => p.id === id);
  const rocky = m.correctionFields('shore', card.answers[0].request, place('estero-bluffs'))[0];
  assert.deepEqual(rocky.options, ['surfperch', 'striped bass', 'nearshore rockfish', 'cabezon', 'kelp greenling', 'monkeyface prickleback', 'jacksmelt']);
  const jetty = m.correctionFields('pier', {...card.answers[0].request, mode: 'pier', max_gust_kt: 20}, place('morro-bay-south-jetty'))[0];
  assert.deepEqual(jetty.options, ['surfperch', 'striped bass', 'nearshore rockfish', 'cabezon', 'kelp greenling', 'Pacific bonito', 'white seabass', 'white croaker', 'monkeyface prickleback', 'jacksmelt']);
  const sand = m.correctionFields('shore', card.answers[0].request, place('morro-strand'));
  assert.match(m.readCorrection(sand, {target: 'nearshore rockfish'}, {}).error, /^Fish: choose surfperch or striped bass or California halibut or leopard shark or bat ray or jacksmelt\.$/, 'refused here, before asking');
  assert.deepEqual(m.readCorrection([rocky], {target: 'nearshore rockfish'}, {}), {limits: {target: 'nearshore rockfish'}});
  const form = m.render(m.h(m.CorrectForm, {fields: [rocky], limits: {}, refused: '', correct: noop}));
  assert.match(form, /<option value="nearshore rockfish">nearshore rockfish<\/option><option value="cabezon">cabezon<\/option><option value="kelp greenling">kelp greenling<\/option><option value="monkeyface prickleback">monkeyface prickleback<\/option><option value="jacksmelt">jacksmelt<\/option><\/select>/);
  // The server never asks a place for a fish it does not offer: the default fish, not a guess.
  assert.equal(placeRequest('morro-strand', undefined, 'nearshore rockfish').request.target, 'surfperch');
  assert.equal(placeRequest('estero-bluffs', undefined, 'nearshore rockfish').request.target, 'nearshore rockfish');
  // Wave 2 B5: cabezon likewise only from rock, a jetty or a breakwater, asked through its own rules key.
  assert.equal(placeRequest('morro-strand', undefined, 'cabezon').request.target, 'surfperch');
  assert.deepEqual([placeRequest('estero-bluffs', undefined, 'cabezon').request.target, placeRequest('estero-bluffs', undefined, 'cabezon').request.species], ['cabezon', ['cabezon']]);
  // Wave 2 kg: kelp greenling too (CDFW: rocky coasts, jetties, kelp beds), through its own rules key.
  assert.equal(placeRequest('morro-strand', undefined, 'kelp greenling').request.target, 'surfperch');
  assert.deepEqual(placeRequest('morro-bay-south-jetty', undefined, 'kelp greenling').request.species, ['kelp-greenling']);
  // Wave 2 js: jacksmelt from every beach and pier (CDFW: bays, kelp canopy, sandy beaches; piers and jetties), its own rules key.
  for (const id of ['morro-strand', 'estero-bluffs', 'cayucos-pier', 'morro-bay-south-jetty'])
    assert.deepEqual([placeRequest(id, undefined, 'jacksmelt').request.target, placeRequest(id, undefined, 'jacksmelt').request.species], ['jacksmelt', ['jacksmelt']], id);
  // Wave 2 hb: California halibut only from a sand beach or a pier (its card: sand and mud bottom), its own rules key
  // `halibut`; rock, gravel, a jetty or a breakwater keep the default fish.
  for (const id of ['morro-strand', 'cayucos-pier', 'pismo-beach-pier'])
    assert.deepEqual([placeRequest(id, undefined, 'California halibut').request.target, placeRequest(id, undefined, 'California halibut').request.species], ['California halibut', ['halibut']], id);
  for (const id of ['estero-bluffs', 'morro-bay-south-jetty', 'port-san-luis-breakwater'])
    assert.equal(placeRequest(id, undefined, 'California halibut').request.target, 'surfperch', id);
  assert.equal(placeRequest('morro-strand', undefined, 'halibut').request.target, 'surfperch', 'the rules key is not a fish name');
  assert.deepEqual(rocky.options.includes('California halibut') || jetty.options.includes('California halibut'), false);
  assert.ok(SPOT_PLACES.filter(p => p.substrate === 'gravel').every(p => !p.fish.includes('California halibut')), 'not from a gravel beach');
});

test('wave 2 h: a beach or pier answer says when inside its time the card\'s tide and light advice holds, and the bait; advice only', async () => {
  const m = await loadUi();
  // From the server on the pinned 12-10 replay: Cayucos, surfperch, free 08:30-11:30 (a skip that day).
  const plain = (await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'), 'cayucos-beach')).answers[0];
  assert.deepEqual([plain.timing.span, plain.timing.rising, plain.timing.sunrise, plain.timing.sunset, plain.timing.light],
    [{start: '08:30', end: '11:30', of: 'free time'}, [{start: '08:30', end: '09:33'}], '07:02', '16:51', []]);
  const html = m.render(m.h(m.AnswerCard, {answer: plain, day: '2026-12-10'}));
  assert.match(adviceOf(html), /Timing in your free time 08:30-11:30 \(beach-guide advice, low confidence\): rising tide 08:30-09:33; sunrise 07:02, sunset 16:51\./);
  assert.doesNotMatch(firstScreen(html), /Timing|Bait/);
  assert.match(adviceOf(html), /Bait \(driver card, what surfperch eat\): Sand crabs \(Pacific mole crabs\) and amphipods\./);
  assert.match(text(html), /Tide and light \(driver card\) Beach-guide advice, not a catch study: fish bite more on an incoming high tide.*\(https:\/\/caseagrant\.ucsd\.edu\//);
  assert.match(text(html), /Tides read Port San Luis 9412110 tide predictions \(fb-tides-v1\)/);
  assert.match(text(html), /Bait \(driver card\) Sand crabs .*\(https:\/\/marinespecies\.wildlife\.ca\.gov\//);

  // A go reads its window; light and both are named when the window holds them; unknown parts are said, not guessed.
  const go = {...plain, result: {...plain.result, decision: 'go', window: {start: '15:00', end: '17:00'}},
    timing: {...plain.timing, span: {start: '15:00', end: '17:00', of: 'go window'}, rising: [{start: '15:00', end: '16:00'}],
      light: [{start: '15:51', end: '16:51'}], both: [{start: '15:51', end: '16:00'}]}};
  assert.match(adviceOf(m.render(m.h(m.AnswerCard, {answer: go, day: '2026-12-10'}))),
    /Timing in your go window 15:00-17:00 \(beach-guide advice, low confidence\): rising tide 15:00-16:00; sunrise 07:02, sunset 16:51 \(first or last hour of light: 15:51-16:51\); both at once 15:51-16:00\./);
  const blind = {...plain, timing: {...plain.timing, rising: null, sunrise: null, sunset: null, light: null, both: null, bait: null}};
  const blindHtml = m.render(m.h(m.AnswerCard, {answer: blind, day: '2026-12-10'}));
  assert.match(adviceOf(blindHtml), /: no tide predictions for your free time; sun not timed here\./);
  assert.doesNotMatch(text(blindHtml), /Bait/, 'no bait words on the card: no bait line');
  assert.match(adviceOf(m.render(m.h(m.AnswerCard, {answer: {...plain, timing: {...plain.timing, rising: []}}, day: '2026-12-10'}))), /: no rising tide; sunrise/);
  assert.doesNotMatch(text(m.render(m.h(m.AnswerCard, {answer: {...plain, timing: undefined}, day: '2026-12-10'}))), /Timing|Bait|Tides read/);

  // A launch trip has no timing; the striped bass answer reads its own card.
  const launch = (await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'), 'port-san-luis-launch')).answers[0];
  assert.equal(launch.timing, undefined);
  const bass = (await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'), 'cayucos-pier', undefined, {target: 'striped bass'})).answers[0];
  assert.deepEqual([bass.timing.fish, bass.timing.span.of, bass.timing.sunrise, bass.timing.sunset], ['striped bass', 'free time', '07:02', '16:51'], 'a pier is timed at its own centre');
  assert.match(adviceOf(m.render(m.h(m.AnswerCard, {answer: bass, day: '2026-12-10'}))), /Bait \(driver card, what striped bass eat\): Anchovies and shrimp/);
  assert.equal(bass.result.decision, (await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'), 'cayucos-pier')).answers[0].result.decision);

  // The served answer reads the replay's own tide predictions: a replay without them names that, then the pin returns.
  const {useSpotReplay} = await import('../server/advisor/fish-brain-spot-card.ts');
  const {replay1210, pinReplay} = await import('./_fish_brain_replay.mjs');
  const files = replay1210();
  try {
    useSpotReplay({...files, tides: {...files.tides, events: []}});
    const none = (await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'), 'cayucos-beach')).answers[0];
    assert.deepEqual([none.timing.rising, none.timing.both, none.timing.sunrise], [null, null, '07:02']);
  } finally { await pinReplay(); }
});

test('wave 2 js2: a jacksmelt answer names the Central beach guide\'s peak months; month edges in and out; shown, never decisive', async () => {
  const {seasonOf} = await import('../server/advisor/fish-brain-spot-card.ts');
  const ask = date => seasonOf({mode: 'pier', place: 'cayucos-pier', date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'jacksmelt', species: ['jacksmelt'], max_gust_kt: 20});
  assert.deepEqual([['2027-03-31', false], ['2027-04-01', true], ['2027-08-31', true], ['2027-09-01', false]].map(([d]) => [d, ask(d).inside]),
    [['2027-03-31', false], ['2027-04-01', true], ['2027-08-31', true], ['2027-09-01', false]]);
  assert.deepEqual([ask('2026-12-13').peak, ask('2026-12-13').month, ask('2026-12-13').sources[0]], ['Apr-Aug', 'December', 'https://caseagrant.ucsd.edu/sites/default/files/C.CAsurfbro.pdf']);
  assert.equal(ask('2026-13-01'), null, 'no month, no season line');
  const m = await loadUi();
  const a = (await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'), 'cayucos-pier', undefined, {target: 'jacksmelt'})).answers[0];
  const plain = (await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'), 'cayucos-pier')).answers[0];
  assert.equal(a.result.decision, plain.result.decision, 'the season never moves the decision');
  const html = m.render(m.h(m.AnswerCard, {answer: a, day: '2026-12-10', correctable: true}));
  assert.match(adviceOf(html), /Season: December is outside the peak months for jacksmelt \(Apr-Aug\)\. Only a seasonal guess\./);
  assert.match(text(html), /Season \(driver card\) Peak beach months in Central California are April to August \(CDFG beach guide\)\./);
});

test('wave 2 fs: the first screen is the call, its reasons and one summary line; the advice lines sit folded under the recheck', async () => {
  const m = await loadUi();
  const full = {...go, result: {...go.result, fit: 'favorable', evidence: 'limited', rain: 'no rain in the model for your window',
      fit_basis: {band: 'favorable', said: 'December ranks 3rd of 12 months for Barred Surfperch', source: 'https://example.org/recfin', reviewed_at: '2026-12-11'}},
    season: {fish: 'surfperch', peak: 'Oct-May', month: 'December', inside: true, said: 'Peak months.', sources: []},
    timing: {fish: 'surfperch', span: {start: '08:30', end: '10:30', of: 'go window'}, rising: [], tides: 't', sunrise: '07:02', sunset: '16:51',
      light: [], both: [], tide_said: '', light_said: '', confidence: 'low', sources: [], bait: {said: 'Sand crabs.', sources: []}},
    how: {fish: 'surfperch', bait: {said: 'Worms.', confidence: 'high', sources: []}, depth: {said: 'Shallow.', confidence: 'high', sources: []}},
    water: {said: 'about 55 F near this place', product: 'p', source: 's', analysis: 'a', card: null},
    marine: {said: 'NWS coastal waters forecast for Thursday: W wind 5 kt', product: 'p', source: 's'},
    buoy: {said: 'the Diablo Canyon buoy measured 7 ft', buoys: [], product: null, source: null, retrieved_at: null, after_as_of: false},
    gauge: {said: 'the gauge read 0.7 ft above the predictions', tides: [], station: '9412110', datum: 'MLLW', product: null, source: null, retrieved_at: null, after_as_of: false}};
  const html = m.render(m.h(m.AnswerCard, {answer: full, day: '2026-12-10'}));
  const top = firstScreen(html), advice = adviceOf(html);
  assert.match(top, /Go 08:30-10:30 .* Light wind Favorable month · limited evidence · forecast 3 h old at the replay · early, unproven Assumed:/,
    'the summary line under the reasons, before the assumed line');
  assert.match(top, RECHECK);
  assert.doesNotMatch(top, /Season:|Month:|Timing|Bait|Depth|Rain:|Water:|NWS coastal|Buoy:|Tide gauge:/, 'no advice line on the first screen');
  // Every advice line, in the order they used to stand on the first screen.
  const lines = ['Season: December is inside', 'Month: December ranks 3rd', 'Timing in your go window', 'Bait (driver card, what surfperch eat): Sand crabs.',
    'Bait (driver card, what surfperch eat): Worms.', 'Depth (driver card, surfperch): Shallow.', 'Rain: no rain', 'Water: about 55 F', 'NWS coastal waters forecast',
    'Buoy: the Diablo Canyon buoy', 'Tide gauge: the gauge read'];
  assert.equal(m.adviceLines(full).length, lines.length);
  let at = -1;
  for (const l of lines) { const i = advice.indexOf(l); assert.ok(i > at, `${l} after the line before it`); at = i; }
  assert.match(html, /<details class="fb-answer-advice"><summary>Season, tide, bait and readings \(11\): advice only, none of them change the answer<\/summary>/,
    'collapsed (no open attribute), counted, said once');
  assert.doesNotMatch(text(html), /does not change the answer|Advice only:/, 'not repeated on each line');
  assert.ok(html.indexOf('fb-answer-recheck') < html.indexOf(ADVICE) && html.indexOf(ADVICE) < html.indexOf(DETAILS), 'under the recheck, above Details');
  assert.doesNotMatch(detailsOf(html), /Season:|Tide gauge:/, 'Details keeps its own rows only');
  assert.ok(!m.render(m.h(m.AnswerCard, {answer: go, day: '2026-12-10'})).includes(ADVICE), 'no advice lines: no block');

  // The summary's words: the band (no band is "not rated", never poor), a go's evidence only, the forecast age, the label.
  const summary = r => m.answerView({...go, result: {...go.result, ...r}}).summary;
  assert.equal(summary({fit: 'mixed', evidence: 'insufficient'}), 'Mixed month · insufficient evidence · forecast 3 h old at the replay · early, unproven');
  assert.equal(summary({fit: 'poor', evidence: 'limited', data_age_h: 12.5}), 'Poor month · limited evidence · forecast 12.5 h old at the replay · early, unproven');
  assert.equal(summary({fit: 'insufficient evidence', evidence: 'limited', data_age_h: null}), 'Month not rated · limited evidence · forecast age unknown · early, unproven');
  assert.equal(summary({decision: 'skip', fit: 'favorable', evidence: 'insufficient'}), 'Favorable month · forecast 3 h old at the replay · early, unproven', 'evidence only behind a go');
  assert.equal(summary({decision: 'cannot-recommend', fit: 'favorable', evidence: 'insufficient'}), 'Favorable month · forecast 3 h old at the replay · early, unproven');
  assert.equal(summary({}), 'Month not rated · forecast 3 h old at the replay · early, unproven', 'an answer without fit or evidence');

  // A served answer carries both fields; Cayucos Beach surfperch in December is a favorable month (wave 2 sf).
  const cay = (await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'), 'cayucos-beach')).answers[0];
  assert.ok(['limited', 'insufficient'].includes(cay.result.evidence), cay.result.evidence);
  assert.equal(cay.result.fit, 'favorable');
  assert.match(firstScreen(m.render(m.h(m.AnswerCard, {answer: cay, day: '2026-12-10'}))), /Favorable month · (limited evidence · )?forecast [\d.]+ h old at the replay · early, unproven/);
});
