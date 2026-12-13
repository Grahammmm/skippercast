// Fish Brain wave 2 sf (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice sf; DESIGN-BRAIN step 3 "Rate only
// supported fit"): each answer's `fit` is the month's seasonal band from the reviewed RecFIN month ranks
// (catalog/advisor/fishing-months.json) for its fish, mode and CRFS district. Contracts: (1) the band is the rank's third
// (a zero median is poor; no number is no band); (2) a beach or pier reads the table's pier and jetty records, a boat or
// kayak its boat records, in the place's district (Rancho Guadalupe Dunes: Channel; every other place: Central), the
// fish's own row only: no row or too few observations keeps "insufficient evidence", never "poor"; (3) the evaluator
// without the table answers exactly as before, and with it only `fit` and `fit_basis` move: no decision, reason or window
// on any indexed place; (4) the week ranks gos favorable, mixed, insufficient evidence, poor; (5) the driver card's peak
// months are the same kind of evidence: a disagreement is said, the band stays; (6) the admin card shows the month line
// first (only with a band) and the source in Details. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const {replay1210, pinReplay} = await import('./_fish_brain_replay.mjs');
await pinReplay();
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const TABLE = read('../catalog/advisor/fishing-months.json');
const {bandOf, cardDisagrees, CHANNEL_PLACES, FIT_ROWS, seasonalFit} = await import('../server/advisor/fish-brain-fit.ts');
const {fishBrainSpotCard, MONTH_TABLE, placeRequest, seasonOf, SHORE_FISH, SPOT_PLACES} = await import('../server/advisor/fish-brain-spot-card.ts');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const {rankGo, weekWindow} = await import('../server/advisor/fish-brain-week.ts');
const NOW = Date.parse('2026-12-10T16:00:00Z');

test('wave 2 sf: the band is the third of the 2-7 rank scale; a zero median is poor; no number is no band', () => {
  for (const [p, b] of [[7, 'favorable'], [5.4, 'favorable'], [5.3, 'mixed'], [4.3, 'mixed'], [3.7, 'mixed'], [3.6, 'poor'], [2, 'poor'], [1, 'poor']]) {
    assert.equal(bandOf(p), b, `${p}`);
  }
  for (const p of [null, undefined, NaN, Infinity, 0, 1.5, 7.1, '6']) assert.equal(bandOf(p), null, `${p}`);
});

test('wave 2 sf: a beach or pier reads the district pier and jetty row, a launch the boat row, of its own fish only', () => {
  assert.deepEqual(MONTH_TABLE.districts, TABLE.districts, 'the served table is the catalog file');
  const ask = (o) => seasonalFit({date: '2026-12-10', ...o}, TABLE);
  const perch = ask({mode: 'shore', place: 'cayucos-beach', target: 'surfperch'});
  assert.equal(perch.band, 'favorable');
  assert.equal(perch.rank, 3);   // Central pier barred surfperch: Jul 7.0, Oct 6.5, Dec 6.1
  assert.equal(perch.of, 12);
  assert.equal(perch.said, 'December ranks 3rd of 12 months for Barred Surfperch caught from Central piers and jetties (standing in for beaches)'
    + ' (RecFIN catch estimates, 2017-19 and 2021-24; total catch, not per angler): a favorable month');
  assert.equal(perch.source, TABLE.report);
  const smelt = ask({mode: 'pier', place: 'pismo-beach-pier', target: 'jacksmelt'});
  assert.deepEqual([smelt.band, smelt.rank, smelt.of, smelt.records, smelt.district], ['mixed', 7, 12, 'pier', 'Central']);
  assert.doesNotMatch(smelt.said, /standing in for beaches/, 'a pier is its own record');
  const skiff = ask({mode: 'boat', launch: 'port-san-luis-launch', target: 'nearshore rockfish'});
  assert.deepEqual([skiff.band, skiff.rank, skiff.of, skiff.records, skiff.row], ['poor', 8, 10, 'boat', 'Rockfish Genus']);
  assert.match(skiff.said, /^December ranks 8th of 10 months for Rockfish Genus caught from Central private and rental boats /, 'of the supported months only');
  // Tied months (the table averages ties) share their place.
  const tied = {...TABLE, districts: [{district: 'Central', area: 'north', ports: [], boat: {}, pier: {'barred-surfperch': [7, 6.5, 6.5, 2, null, 3, 4, 5, 5.5, 6, 2.5, 3.5]}}]};
  const t = seasonalFit({mode: 'pier', place: 'cayucos-pier', target: 'surfperch', date: '2026-03-01'}, tied);
  assert.deepEqual([t.rank, t.of, t.band], [2, 11, 'favorable']);
  assert.equal(seasonalFit({mode: 'pier', place: 'cayucos-pier', target: 'surfperch', date: '2026-02-01'}, tied).rank, 2);
  assert.deepEqual(ask({mode: 'kayak', launch: 'morro-bay-public-launch', target: 'nearshore rockfish'}).band, 'poor', 'a kayak reads the boat records');
  const rancho = ask({mode: 'shore', place: 'rancho-guadalupe-dunes-county-park', target: 'surfperch'});
  assert.deepEqual([rancho.district, rancho.band, rancho.rank, rancho.of], ['Channel', 'favorable', 1, 10], 'Santa Barbara County: Channel district');
  assert.deepEqual(CHANNEL_PLACES, ['rancho-guadalupe-dunes-county-park']);
  // No row or too few observations: no band, said; a fish with no row key: nothing at all.
  const bass = ask({mode: 'shore', place: 'cayucos-beach', target: 'striped bass'});
  assert.equal(bass.band, null);
  assert.match(bass.said, /^RecFIN has no row for Striped Bass from Central piers and jetties .*: no seasonal band$/);
  assert.equal(ask({mode: 'shore', place: 'estero-bluffs', target: 'nearshore rockfish'}).band, null, 'the boat row never stands in for rock');
  const jan = seasonalFit({mode: 'boat', launch: 'port-san-luis-launch', target: 'nearshore rockfish', date: '2027-01-09'}, TABLE);
  assert.equal(jan.band, null);
  assert.match(jan.said, /too few January observations for Rockfish Genus/);
  assert.equal(ask({mode: 'shore', place: 'cayucos-beach', target: 'leopard shark'}), null);
  assert.equal(seasonalFit({mode: 'shore', place: 'cayucos-beach', target: 'surfperch', date: '2026-13-01'}, TABLE), null);
  assert.equal(seasonalFit({mode: 'shore', place: 'cayucos-beach', target: 'surfperch', date: 'Dec 10'}, TABLE), null);
  assert.equal(seasonalFit({mode: 'shore', place: 'cayucos-beach', target: 'surfperch', date: '2026-12'}, TABLE), null, 'a month alone is not a date');
  // Every row key names a row somewhere in the table, so no key is a typo that silently reads nothing.
  for (const key of Object.values(FIT_ROWS)) {
    assert.ok(TABLE.species[key] && TABLE.districts.some(d => d.boat[key] || d.pier[key]), key);
  }
  for (const target of Object.keys(FIT_ROWS)) assert.ok(SHORE_FISH.some(f => f.target === target), target);
});

test('wave 2 sf: without the table every answer is as before; with it only fit and fit_basis move, on every place', async () => {
  const {day} = replay1210();
  const index = read('../catalog/advisor/fish-brain-spots.json');
  let banded = 0;
  for (const p of SPOT_PLACES) {
    for (const mode of p.kind === 'launch' ? ['boat', 'kayak'] : [undefined]) {
      for (const target of p.kind === 'launch' ? [undefined] : p.fish) {
        const req = placeRequest(p.id, mode, target).request;
        const inp = {index, day, rules: null, served_at: new Date(NOW).toISOString()};
        const before = evaluateSpot(req, inp), after = evaluateSpot(req, {...inp, months: TABLE});
        assert.equal(before.fit, 'insufficient evidence');
        assert.equal('fit_basis' in before, false);
        const {fit, fit_basis, ...rest} = after;
        assert.deepEqual(rest, (({fit: _f, ...r}) => r)(before), `${p.id} ${mode ?? ''} ${target ?? ''}`);
        assert.equal(fit, fit_basis?.band ?? 'insufficient evidence');
        if (fit_basis?.band) banded++;
      }
    }
  }
  assert.ok(banded > 20, `answers with a band: ${banded}`);
});

test('wave 2 sf: the served card and week carry the band; the week ranks favorable, mixed, insufficient evidence, poor', async () => {
  const card = await fishBrainSpotCard(null, NOW, 'cayucos-beach');
  assert.equal(card.answers[0].result.fit, 'favorable');
  assert.equal(card.answers[0].result.fit_basis.rank, 3);
  assert.equal(card.answers[0].fit_card_disagrees, undefined, 'December is inside the surfperch card peak too');
  const skiff = (await fishBrainSpotCard(null, NOW, 'port-san-luis-launch')).answers[0].result;
  assert.equal(skiff.fit, 'poor');
  const res = (fit, o = {}) => ({fit, evidence: 'limited', trip: {round_trip_nmi: 5}, window: {start: '07:00'}, where: {area: 'b'}, ...o});
  const go = (date, fit) => ({date, result: res(fit)});
  const order = [go('2026-12-14', 'poor'), go('2026-12-13', 'insufficient evidence'), go('2026-12-12', 'mixed'), go('2026-12-15', 'favorable')]
    .sort(rankGo).map(x => x.result.fit);
  assert.deepEqual(order, ['favorable', 'mixed', 'insufficient evidence', 'poor']);
  // The week passes the table to each date's call (the evaluator seam sees it).
  const {week} = replay1210();
  const seen = [];
  weekWindow({...placeRequest('cayucos-beach').request}, null, {week, index: read('../catalog/advisor/fish-brain-spots.json'), rules: null, months: TABLE},
    {}, (req, inp) => { seen.push(inp.months === TABLE); return evaluateSpot(req, inp); });
  assert.ok(seen.length > 0 && seen.every(Boolean));
});

test('wave 2 sf: the driver card peak months that point the other way are said, and the band stays', () => {
  const july = {mode: 'shore', place: 'cayucos-beach', target: 'surfperch', date: '2027-07-10'};
  const fit = seasonalFit(july, TABLE), season = seasonOf(july);
  assert.equal(fit.band, 'favorable');   // Central pier barred surfperch: July ranks first
  assert.equal(season.inside, false);    // the card's beach peak is October to May
  assert.equal(cardDisagrees(fit, season.inside), true);
  assert.equal(cardDisagrees(fit, true), false);
  assert.equal(cardDisagrees({...fit, band: 'poor'}, true), true);
  assert.equal(cardDisagrees({...fit, band: 'mixed'}, false), false);
  assert.equal(cardDisagrees({...fit, band: null}, false), null);
  assert.equal(cardDisagrees(fit, null), null);
  assert.equal(cardDisagrees(null, true), null);
});

test('wave 2 sf: on a July day the served surfperch answer says the card points the other way, and keeps the band', async () => {
  const {useReplay} = await import('../server/advisor/fish-brain-week.ts');
  const r = replay1210();
  useReplay({...r, day: {...r.day, date: '2027-07-10'}});
  try {
    const a = (await fishBrainSpotCard(null, NOW, 'cayucos-beach')).answers[0];
    assert.equal(a.request.date, '2027-07-10');
    assert.equal(a.season.inside, false);
    assert.equal(a.result.fit, 'favorable');
    assert.equal(a.fit_card_disagrees, true);
    const smelt = (await fishBrainSpotCard(null, NOW, 'cayucos-beach', undefined, {target: 'jacksmelt'})).answers[0];
    assert.equal(smelt.season.inside, true);
    assert.equal(smelt.result.fit, 'favorable');
    assert.equal('fit_card_disagrees' in smelt, false, 'inside the card peak and a favorable month agree');
  } finally { useReplay(replay1210()); }
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-fit-')), 'ask.mjs');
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

test('wave 2 sf: the admin card says the month in the advice block (only with a band) and its source in Details', async () => {
  const m = await loadUi();
  const card = a => split(m.render(m.h(m.AnswerCard, {answer: a, day: '2026-12-10'})));
  const perch = (await fishBrainSpotCard(null, NOW, 'cayucos-beach')).answers[0];
  const [advice, details, first] = card(perch);
  assert.doesNotMatch(first, /Month: December/);
  assert.match(advice, /Month: December ranks 3rd of 12 months for Barred Surfperch caught from Central piers and jetties \(standing in for beaches\) .*: a favorable month\./);
  assert.doesNotMatch(advice, /say otherwise/);
  assert.match(details, /Usual month \(RecFIN\) December ranks 3rd .* \(https:\/\/reports\.psmfc\.org\/recfin\/f\?p=601:1, reviewed 2026-12-11\)/);
  const [againstAdvice] = card({...perch, fit_card_disagrees: true});
  assert.match(againstAdvice, /The driver card's peak months \(Oct-May\) say otherwise; both are seasonal records, so the card adds no second vote\./);
  const bass = (await fishBrainSpotCard(null, NOW, 'cayucos-beach', undefined, {target: 'striped bass'})).answers[0];
  const [bassAdvice, bassDetails] = card(bass);
  assert.doesNotMatch(bassAdvice, /Month:/, 'no band: no month line');
  assert.match(bassDetails, /Usual month \(RecFIN\) RecFIN has no row for Striped Bass/);
  const [shark, sharkDetails, sharkFirst] = card((await fishBrainSpotCard(null, NOW, 'cayucos-beach', undefined, {target: 'leopard shark'})).answers[0]);
  assert.doesNotMatch(shark + sharkDetails + sharkFirst, /Month:|Usual month/);
});
