// Wave 2 fw (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice fw): what the fish was found eating. Contracts:
// (1) a driver card's `diet` sits outside the nine drivers (the Fishing Friend's driver list never reads it); every
// measured row names who, what, where, when, method and a public https source re-read on a date, and a card without a
// measured row says what was not measured; (2) a beach or pier answer carries its fish card diet (wave 2 bt: a launch answer
// its nearshore rockfish card's), and the diet changes nothing else in the answer; (3) the admin card shows each study with
// its place and years in Details, never on the first screen.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay
const {fishBrainSpotCard, dietOf, SHORE_FISH, SPOT_PLACES} = await import('../server/advisor/fish-brain-spot-card.ts');
const {cardFor, driversFor} = await import('../server/advisor/answers/audience.ts');
const NOW = Date.parse('2026-12-10T16:00:00Z');
const CARDS = JSON.parse(await readFile(new URL('../catalog/advisor/species-drivers.json', import.meta.url), 'utf8')).species;
const ROCK = SPOT_PLACES.find(p => p.kind === 'shore' && p.fish?.includes('nearshore rockfish'));
const PIER = SPOT_PLACES.find(p => p.kind === 'pier' && p.substrate === 'pier');

test('wave 2 fw: diet rows are sourced, dated and placed; outside the nine drivers', () => {
  const withDiet = CARDS.filter(c => c.diet);
  assert.deepEqual(withDiet.map(c => c.id).sort(), ['bonito', 'cabezon', 'halibut', 'jacksmelt', 'kelp-greenling', 'rockfish', 'striped-bass', 'surfperch', 'white-croaker', 'white-seabass', 'leopard-shark', 'bat-ray', 'monkeyface-prickleback'].sort());
  for (const c of withDiet) {
    assert.equal('diet' in c.drivers, false, c.id);
    assert.ok(c.diet.measured.length || c.diet.not_measured, `${c.id}: a study or what is not measured`);
    for (const r of c.diet.measured) {
      for (const k of ['who', 'ate', 'where', 'when', 'method']) assert.ok(typeof r[k] === 'string' && r[k].length > 3, `${c.id}.${k}`);
      assert.ok(r.n === null || (Number.isInteger(r.n) && r.n > 0), `${c.id}.n`);
      assert.match(r.source, /^https:\/\//, c.id);
      // Review r1 (#4255): `when` is when the fish were sampled (a year), never a publication date.
      assert.match(r.when, /\b(19|20)\d\d\b/, `${c.id}.when names the sampling years`);
      assert.doesNotMatch(r.when, /publish/i, `${c.id}.when is not a publication date`);
      assert.match(r.checked_at, /^\d{4}-\d{2}-\d{2}$/, c.id);
    }
    if (c.diet.not_measured) for (const s of c.diet.not_measured.sources) assert.match(s, /^https:\/\//, c.id);
    assert.equal(JSON.stringify(driversFor(cardFor(c.id))).includes('stomach'), false, `${c.id}: the Friend's drivers do not carry the diet`);
  }
  const rock = CARDS.find(c => c.id === 'rockfish').diet.measured[0];
  assert.equal(rock.n, 710);
  assert.match(rock.where, /Piedras Blancas and Point Buchon/);
  assert.match(rock.where, /from boats/, 'boat-caught fish are named as such on a shore answer');
  assert.match(CARDS.find(c => c.id === 'surfperch').diet.measured[0].ate, /from almost none to most of the stomach diet depending on the beach/);
  assert.match(CARDS.find(c => c.id === 'surfperch').diet.measured[0].where, /not the Central Coast/);
  assert.deepEqual(CARDS.find(c => c.id === 'striped-bass').diet.measured, []);
  assert.match(CARDS.find(c => c.id === 'striped-bass').diet.not_measured.said, /Delta/);
  // Wave 2 B5 made cabezon a shore fish: O'Connell 1953 (CDFG Fish Bulletin 93), 138 stomachs, Central California only.
  const cab = CARDS.find(c => c.id === 'cabezon').diet.measured[0];
  assert.equal(cab.n, 138);
  assert.match(cab.where, /applies only to Central California/);
  assert.match(cab.when, /July 1950 - July 1951/);
  assert.match(cab.ate, /fish \(about a quarter by weight\) and molluscs \(about a sixth/);   // 26% and 17% in the paper
  // Wave 2 kg: no measured California stomach study of kelp greenling was found; the CDFW lists carry no amounts.
  const kg = CARDS.find(c => c.id === 'kelp-greenling').diet;
  assert.deepEqual(kg.measured, []);
  assert.match(kg.not_measured.said, /without amounts/);
  assert.ok(kg.not_measured.sources.includes('https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=34409&inline'));
});

test('wave 2 fw: beach, pier and (bt) launch answers carry their fish card diet; nothing else moves', async () => {
  for (const [place, target, card] of [['cayucos-beach', undefined, 'surfperch'], ['cayucos-beach', 'striped bass', 'striped-bass'],
    [ROCK.id, 'nearshore rockfish', 'rockfish'], [ROCK.id, 'cabezon', 'cabezon'], [ROCK.id, 'kelp greenling', 'kelp-greenling'], [PIER.id, undefined, 'surfperch'], [PIER.id, 'jacksmelt', 'jacksmelt'], ['cayucos-beach', 'jacksmelt', 'jacksmelt'],
    [PIER.id, 'California halibut', 'halibut'], ['cayucos-beach', 'California halibut', 'halibut'], [PIER.id, 'Pacific bonito', 'bonito'], [PIER.id, 'white seabass', 'white-seabass'], [PIER.id, 'white croaker', 'white-croaker'], [PIER.id, 'leopard shark', 'leopard-shark'], ['cayucos-beach', 'bat ray', 'bat-ray'], [ROCK.id, 'monkeyface prickleback', 'monkeyface-prickleback']]) {
    const a = (await fishBrainSpotCard(null, NOW, place, undefined, target ? {target} : undefined)).answers[0];
    const want = cardFor(card).diet;
    assert.deepEqual(a.diet, {fish: target ?? 'surfperch', measured: want.measured, not_measured: want.not_measured}, `${place} ${target}`);
    assert.deepEqual(dietOf(a.request), a.diet);
    assert.notEqual(a.diet.measured, want.measured, 'a copy: the answer never shares the catalog arrays');
  }
  // Wave 2 bt: a launch trip asks for nearshore rockfish, so it carries the rockfish card's studies (boat-caught gophers).
  const rock = cardFor('rockfish').diet;
  for (const mode of [undefined, 'kayak']) {
    const a = (await fishBrainSpotCard(null, NOW, 'port-san-luis-launch', mode)).answers[0];
    assert.deepEqual(a.diet, {fish: 'nearshore rockfish', measured: rock.measured, not_measured: rock.not_measured}, `launch ${mode}`);
  }
  // Trial trips: every answer carries a diet (census_bt: nothing else moves).
  for (const a of (await fishBrainSpotCard(null, NOW)).answers) assert.ok(a.diet, a.id);
  assert.equal(dietOf({mode: 'shore', target: 'no such fish'}), null);
  assert.ok(SHORE_FISH.every(f => cardFor(f.card)?.diet), 'every shore fish card has a diet or says what is not measured');
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-diet-')), 'ask.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {AnswerCard, answerView} from './web/admin/fish-brain-ask.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;|’/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('wave 2 fw: the admin card shows each study with its place and years, in Details only', async () => {
  const m = await loadUi();
  const rock = (await fishBrainSpotCard(null, NOW, ROCK.id, undefined, {target: 'nearshore rockfish'})).answers[0];
  const html = m.render(m.h(m.AnswerCard, {answer: rock, day: '2026-12-10'}));
  const details = html.slice(html.indexOf('<details'));
  assert.match(text(details), /Found eating \(stomach studies, not a sign of what is there today\)/);
  assert.match(text(details), /Gopher rockfish \(710 fish\): Crabs most of all .* Piedras Blancas and Point Buchon, caught by hook and line from boats, summer and fall, 2007-2009; stomach contents\. \(https:\/\/escholarship\.org\/uc\/item\/6xc5t2zm\)/);
  assert.doesNotMatch(text(html.slice(0, html.indexOf('<details'))), /Found eating|Gopher/, 'not on the first screen');
  // fw2: Fish Bulletin 177 (central California, mostly 1978-1985), re-read 12-10 in the full text.
  assert.match(text(details), /Nearshore rockfish, 11 species \(392 fish\): Bottom crabs, mostly Cancer crabs, came first .*; grass rockfish ate mostly fish .*; kelp rockfish ate crustaceans most often, then young rockfish; .* Central California \(some China rockfish from Point Arena\), mostly 1978-1985 .*Fish Bulletin 177\)\. \(https:\/\/escholarship\.org\/content\/qt6xs37508\/qt6xs37508\.pdf\)/);
  const bass = (await fishBrainSpotCard(null, NOW, 'cayucos-beach', undefined, {target: 'striped bass'})).answers[0];
  const shown = text(m.render(m.h(m.AnswerCard, {answer: bass, day: '2026-12-10'})));
  assert.match(shown, /Found eating .* No measured diet from the California surf or coast was found; .* \(https:\/\/filelib\.wildlife\.ca\.gov\//);
  const perch = (await fishBrainSpotCard(null, NOW, 'cayucos-beach')).answers[0];
  const perchShown = text(m.render(m.h(m.AnswerCard, {answer: perch, day: '2026-12-10'})));
  // fw2: Fish Bulletin 109 (Southern California, 1953-1956), re-read 12-10 in the full text.
  assert.match(perchShown, /Barred surfperch \(479 fish\): Almost entirely sand crabs; .* Six Southern California beaches, Carpinteria to San Diego; not the Central Coast, fish seined year-round during the 1953-1956 beach-seine study .*\(https:\/\/escholarship\.org\/content\/qt9fh0623k\/qt9fh0623k\.pdf\)/);
  assert.match(text(m.render(m.h(m.AnswerCard, {answer: perch, day: '2026-12-10'}))), /Barred surfperch, young and adult: Sand crabs .* Santa Rosa Island beaches \(Channel Islands\), not the Central Coast, beaches sampled once each, 8-14 September 2018 \(the paper gives no separate dates for the fish\); stomach contents and stable isotopes\./);
  const launch = (await fishBrainSpotCard(null, NOW, 'port-san-luis-launch')).answers[0];
  const launchHtml = m.render(m.h(m.AnswerCard, {answer: launch, day: '2026-12-10'}));
  assert.match(text(launchHtml.slice(launchHtml.indexOf('<details'))), /Found eating .* Gopher rockfish \(710 fish\): .* caught by hook and line from boats/);
  assert.doesNotMatch(text(launchHtml.slice(0, launchHtml.indexOf('<details'))), /Found eating/, 'not on the first screen');
});
