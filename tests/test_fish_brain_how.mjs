// Wave 2 bt (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice bt): "with what" when the card has no tide advice.
// Contracts: (1) an answer with no timing (nearshore rockfish, cabezon and kelp greenling from rock; the launch trips)
// carries `how`: its fish card's bait words and, from a launch only, its depth words, each with the card's confidence and
// sources, as copies; an answer with timing carries its bait there and gets no `how`; (2) `how` never changes the rest of
// the answer (census_bt on both replays); (3) the admin card shows the bait and depth lines on the first screen and their
// confidence and sources in Details; a beach answer still shows one bait line.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay
const {fishBrainSpotCard, howOf, SPOT_PLACES} = await import('../server/advisor/fish-brain-spot-card.ts');
const {cardFor} = await import('../server/advisor/answers/audience.ts');
const NOW = Date.parse('2026-12-10T16:00:00Z');
const ROCK = SPOT_PLACES.find(p => p.kind === 'shore' && p.fish?.includes('nearshore rockfish'));
const JETTY = SPOT_PLACES.find(p => p.kind === 'pier' && p.fish?.includes('cabezon'));
const said = (card, driver) => { const d = cardFor(card).drivers[driver]; return {said: d.value, confidence: d.confidence, sources: d.sources}; };

test('wave 2 bt: an answer with no timing carries its card bait (and from a launch its depth); one with timing none', async () => {
  for (const [place, target, card] of [[ROCK.id, 'nearshore rockfish', 'rockfish'], [ROCK.id, 'cabezon', 'cabezon'],
    [ROCK.id, 'kelp greenling', 'kelp-greenling'], [JETTY.id, 'cabezon', 'cabezon']]) {
    const a = (await fishBrainSpotCard(null, NOW, place, undefined, {target})).answers[0];
    assert.equal(a.timing, undefined, `${place} ${target}: no tide advice to time`);
    assert.deepEqual(a.how, {fish: target, bait: said(card, 'bait'), depth: null}, `${place} ${target}: no depth from shore`);
    assert.notEqual(a.how.bait.sources, cardFor(card).drivers.bait.sources, 'a copy: the answer never shares the catalog arrays');
  }
  for (const mode of [undefined, 'kayak']) {
    const a = (await fishBrainSpotCard(null, NOW, 'port-san-luis-launch', mode)).answers[0];
    assert.deepEqual(a.how, {fish: 'nearshore rockfish', bait: said('rockfish', 'bait'), depth: said('rockfish', 'depth')}, `launch ${mode}`);
    assert.match(a.how.depth.said, /gopher rockfish mostly 30-120 ft/);
  }
  for (const [place, target] of [['cayucos-beach', undefined], ['cayucos-beach', 'striped bass'], [SPOT_PLACES.find(p => p.kind === 'pier').id, undefined]]) {
    const a = (await fishBrainSpotCard(null, NOW, place, undefined, target ? {target} : undefined)).answers[0];
    assert.ok(a.timing?.bait, `${place} ${target}: bait rides on the timing`);
    assert.equal('how' in a, false, `${place} ${target}`);
  }
  // Trial trips: the two beaches are timed, the skiff and kayak carry how.
  const trial = (await fishBrainSpotCard(null, NOW)).answers;
  assert.deepEqual(trial.map(a => [a.id, 'how' in a]), [['cayucos-beach', false], ['morro-strand', false], ['psl-skiff', true], ['psl-kayak', true]]);
});

test('wave 2 bt: howOf reads only the card; timing, no fish, or no words is none', () => {
  const boat = {mode: 'boat', target: 'nearshore rockfish'}, shore = {mode: 'shore', target: 'cabezon'};
  assert.equal(howOf(boat, {bait: null}), null, 'an answer with timing');
  assert.equal(howOf({mode: 'boat', target: 'no such fish'}, null), null);
  assert.equal(howOf({mode: 'shore', target: 'kelp greenling'}, null).depth, null, 'shore: no depth');
  assert.deepEqual(howOf(shore, null), {fish: 'cabezon', bait: said('cabezon', 'bait'), depth: null});
  assert.deepEqual(howOf({...boat, mode: 'kayak'}, null).depth, said('rockfish', 'depth'));
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-how-')), 'ask.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {AnswerCard} from './web/admin/fish-brain-ask.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;|’/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
// Wave 2 fs: [the advice block (season, tide, bait and reading lines, collapsed under the recheck), Details, the first screen].
const split = html => { const a = html.indexOf('<details class="fb-answer-advice">'), d = html.indexOf('<details class="fb-answer-details">');
  return [a < 0 ? '' : text(html.slice(a, d)), text(html.slice(d)), text(html.slice(0, a < 0 ? d : a))]; };

test('wave 2 bt: the admin card shows bait and (launch) depth in the advice block, confidence and sources in Details', async () => {
  const m = await loadUi();
  const card = a => split(m.render(m.h(m.AnswerCard, {answer: a, day: '2026-12-10'})));
  const [cabAdvice, cabDetails, cabFirst] = card((await fishBrainSpotCard(null, NOW, ROCK.id, undefined, {target: 'cabezon'})).answers[0]);
  assert.doesNotMatch(cabFirst, /Bait \(driver card/);
  assert.match(cabAdvice, /Bait \(driver card, what cabezon eat\): Eat most anything that fits in the mouth/);
  assert.doesNotMatch(cabAdvice, /Depth \(driver card/);
  assert.match(cabDetails, /Bait \(driver card\) Eat most anything .* \(high confidence; https:\/\/marinespecies\.wildlife\.ca\.gov\/cabezon\/\)/);
  const [skiffAdvice, skiffDetails] = card((await fishBrainSpotCard(null, NOW, 'port-san-luis-launch')).answers[0]);
  assert.match(skiffAdvice, /Bait \(driver card, what nearshore rockfish eat\): Depends on the kind/);
  assert.match(skiffAdvice, /Depth \(driver card, nearshore rockfish\): Nearshore kinds live shallow: gopher rockfish mostly 30-120 ft/);
  assert.match(skiffDetails, /Depth \(driver card\) Nearshore kinds live shallow.* \(high confidence; https:\/\/marinespecies\.wildlife\.ca\.gov\/gopher-rockfish\/, /);
  const [perchAdvice] = card((await fishBrainSpotCard(null, NOW, 'cayucos-beach')).answers[0]);
  assert.equal(perchAdvice.match(/Bait \(driver card/g)?.length, 1, 'a timed beach answer shows its one bait line');
  assert.doesNotMatch(perchAdvice, /Depth \(driver card/);
});
