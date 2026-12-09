// Fish Brain card clarity (AGE-2433, specs/work-flow/work/SKIPPERCAST/fish-brain-card-clarity-1209.md): the admin's spot
// answer reads in five seconds. Contracts: (1) only HOW and then WHERE are asked; kayak and a kind with no indexed place say
// "can't tell" and why in one line, with no answer shown; (2) each answer leads with one headline (Go / Skip / Can't tell,
// the window on a go), at most three plain reasons and one assumed line taken from the request the server evaluated;
// (3) everything else sits in a collapsed Details block, and the first screen carries no decision codes or ids;
// (4) the early, unproven label and the recheck line stay.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {fishBrainSpotCard} from '../server/advisor/fish-brain-spot-card.ts';

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-ask-')), 'ask.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {AskView, AnswerCard, answerView, assumedLine, dayName, SPOT_COPY} from './web/admin/fish-brain-ask.tsx';
    export {SPOT_COPY as REEXPORTED} from './web/admin/fish-brain.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;|’/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const noop = () => {};
const firstScreen = html => text(html.split('<details')[0]);

test('AGE-2433: the trial trio leads with Skip / Can\'t tell, plain reasons, the assumed line, and collapsed details', async () => {
  const m = await loadUi();
  const card = await fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'));
  const html = m.render(m.h(m.AskView, {how: '', place: '', places: card.places, card, failed: false, setHow: noop, setPlace: noop, reset: noop}));
  const page = text(html);
  assert.match(page, /Ask Fish Brain How will you fish\? Shore Pier Kayak Boat/);
  assert.doesNotMatch(page, /Where\?/, 'where comes only after how');
  assert.match(page, /The three trial trips/);
  assert.equal(card.answers.length, 3);
  for (const a of card.answers) {
    const one = m.render(m.h(m.AnswerCard, {answer: a, day: card.frozen_day}));
    const top = firstScreen(one);
    const v = m.answerView(a);
    assert.ok(['Go', 'Skip', 'Can\'t tell'].includes(v.headline.replace('’', '\'')), v.headline);
    assert.ok(v.reasons.length >= 1 && v.reasons.length <= 3);
    assert.ok(v.reasons.every(r => /^[A-Z0-9]/.test(r)), 'each reason reads as a sentence');
    assert.match(top, new RegExp(`${m.dayName(card.frozen_day)}`));
    assert.match(top, /Assumed: free \d\d:\d\d-\d\d:\d\d · at least [\d.]+ h fishing/);
    assert.doesNotMatch(top, /cannot-recommend|do-not-target|no-call|departure_recheck|fb04|recipe|_/, 'no codes or ids on the first screen');
    assert.match(one, /<details class="fb-answer-details"><summary>/, 'details start collapsed (no open attribute)');
    assert.match(text(one), /check the current NWS marine alerts and CDFW rules again/);
  }
  const [cayucos, strand, skiff] = card.answers.map(a => m.answerView(a));
  assert.equal(strand.headline, 'Skip');
  assert.match(m.assumedLine(card.answers[0].request), /surfperch · surf up to 3 ft$/);
  assert.match(skiff.assumed, /a skiff at 12 kt · 20 nmi range · 12 gal fuel \(keep 4\) · gusts up to 10 kt · waves up to 8 ft/);
  assert.equal(cayucos.window, '', 'no window unless it is a go');
  assert.match(page, /early, unproven/);
  assert.equal(m.REEXPORTED, m.SPOT_COPY, 'fish-brain.tsx still exports the spot copy');
  assert.doesNotMatch(JSON.stringify(m.SPOT_COPY), /will catch|guaranteed|validated|best odds|hot bite|best spot/i);
});

test('AGE-2433: a go leads with its window and area; kayak and an empty kind say why in one line, with no answer', async () => {
  const m = await loadUi();
  const go = {id: 'x', title: 'Somewhere, surfperch from shore', request: {mode: 'shore', available: {start: '08:30', end: '11:30'}, fish_min: 90, target: 'surfperch', surf_limit_ft: 3},
    result: {decision: 'go', mode: 'shore', instruction: 'Fish here.', reasons: ['surf 2 ft, under your 3 ft limit', 'rules table open', 'light wind', 'fourth reason'],
      window: {start: '08:30', end: '10:30'}, where: {area: 'North end', sector: 'by the creek'}, data_age_h: 3, unknowns: [], exposure: null, habitat: null, data: {local_surf: null}}};
  const v = m.answerView(go);
  assert.deepEqual([v.headline, v.window, v.reasons.length, v.tone], ['Go', '08:30-10:30', 3, 'is-go']);
  const top = firstScreen(m.render(m.h(m.AnswerCard, {answer: go, day: '2026-12-10'})));
  assert.match(top, /Go 08:30-10:30 North end, by the creek Surf 2 ft/);
  assert.match(top, /at least 1.5 h fishing/);
  assert.doesNotMatch(top, /fourth reason/);

  const places = [{id: 'a', name: 'A Beach', kind: 'shore'}, {id: 'l', name: 'A Launch', kind: 'launch'}];
  const card = {label: 'early, unproven', recipe: 'r', frozen_day: '2026-12-10', issued_at: '2026-12-08T19:37:02Z', as_of: '2026-12-08T19:47:28Z', served_at: '', answers: [go]};
  const view = (how, place = '') => text(m.render(m.h(m.AskView, {how, place, places, card, failed: false, setHow: noop, setPlace: noop, reset: noop})));
  assert.match(view('kayak'), /Kayak answers are not built yet, so Fish Brain can't tell/);
  assert.doesNotMatch(view('kayak'), /Go 08:30/);
  assert.match(view('pier'), /No public places of this kind are indexed yet/);
  const boat = view('boat');
  assert.match(boat, /Where\? — choose a place — A Launch/);
  assert.doesNotMatch(boat, /A Beach|Go 08:30/, 'only that way\'s places, and no answer before a place');
  assert.match(view('shore', 'a'), /Start over .*Go 08:30-10:30/);
});
