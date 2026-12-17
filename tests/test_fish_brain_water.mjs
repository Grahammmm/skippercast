// Fish Brain wave 2 wt (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice wt): how warm the sea surface was near the
// place. Contracts: (1) the day freeze keeps the daily feed's satellite SST (sources.sst) only when it is ok and in degrees
// C: water cells of the analysis time within 10 km of an index place; its retrieval time never moves the as-of (the
// evaluator's boundary), so a later retrieval is an unknown line and no call changes; a feed without it freezes exactly
// as before; (2) waterOf reads each point's nearest cell within the day's near_km and says
// the reading with its analysis date, beside the card's range only when the card uses one; an analysis or retrieval after
// the as-of, one older than the product's limit at the as-of, or a point with no cell is a stated unknown, never a reading;
// (3) every beach, pier and launch answer on a day frozen with SST carries `water`, and nothing else in the answer moves
// (the pinned 12-10 replay has none: no answer gains it); (4) the admin card shows the water line first and the product
// and card words in Details. Offline.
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
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const SERVED = read('../catalog/advisor/fish-brain-day.json');
/** The served grid as frozen into the 16 December day: a later re-freeze whose feed SST is not ok carries none, so the
 *  grid tests read this pinned copy instead of the served file. */
const PINNED_SST = read('./fixtures/fish-brain-sst-1216.json').sst;
const {freezeDay, sstOf, SST_NEAR_KM} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {waterOf} = await import('../server/advisor/fish-brain-water.ts');
const {fishBrainSpotCard, SPOT_PLACES} = await import('../server/advisor/fish-brain-spot-card.ts');
const {useReplay} = await import('../server/advisor/fish-brain-week.ts');
const {cardFor} = await import('../server/advisor/answers/audience.ts');
const NOW = Date.parse('2026-12-10T16:00:00Z');
const DAY = replay1210().day;

const PERCH = cardFor('surfperch').drivers.water_temp, ROCK = cardFor('rockfish').drivers.water_temp, CAB = cardFor('cabezon').drivers.water_temp;
const SST = {id: 'sst', name: 'NOAA Geo-Polar Blended night SST, 5 km', url: 'https://coastwatch.noaa.gov/test', sample_at: '2026-12-09T12:00:00Z',
  checked_at: '2026-12-11T07:18:53Z', retrieved_at: '2026-12-11T07:23:17Z', max_age_hours: 72, near_km: 10, units: 'degree_C',
  cells: [[-120.875, 35.375, 19.31], [-120.825, 35.425, 12.2], [-121.5, 35.0, 30]]};
const AS_OF = '2026-12-11T07:23:17Z';
const P = [-120.868, 35.37];   // a point about 1 km from the first cell
/** The same grid analysed before the pinned 12-10 day's as-of (2026-12-08T19:47:28Z), so the pinned replay may read it. */
const SST_1210 = {sample_at: '2026-12-07T12:00:00Z', checked_at: '2026-12-08T07:00:00Z', retrieved_at: '2026-12-08T07:00:00Z'};

/** The two published feeds for the pinned day (as test_fish_brain_rain.mjs), `sst` added to the daily feed when given. */
function feedsOf(day, sst = null) {
  const pts = Object.entries(day.points), at = day.as_of;
  const waves = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)}}));
  const winds = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wind_speed_10m: p.hours.map(h => h.wind_kt),
    wind_gusts_10m: p.hours.map(h => h.gust_kt), wind_direction_10m: p.hours.map(h => h.wind_from)}}));
  const runs = s => ({last_run_initialisation_time: Date.parse(s) / 1000});
  const intel = {region_id: day.region_id, generated_at: at, forecast: {requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]),
    models: {gfs_global: {meta: runs(day.models.wind.run), data: winds}, ncep_gfswave016: {meta: runs(day.models.waves.run), data: waves}}}};
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const far = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [far]}}}, ...(sst ? {sst} : {})}};
  return {intelText: JSON.stringify(intel), dailyText: JSON.stringify(daily), date: day.date};
}
const pier = INDEX.pier.find(p => p.id === 'cayucos-pier').centre;
const sample = (lon, lat, v, extra = {}) => ({time: '2026-12-08T12:00:00Z', latitude: lat, longitude: lon, analysed_sst: v, mask: 1, ...extra});
const feedSst = (over = {}, samples = null) => ({status: 'ok', name: SST.name, url: SST.url, checked_at: DAY.as_of, data_retrieved_at: DAY.as_of, max_age_hours: 72,
  data: {sample_at: '2026-12-08T12:00:00Z', units: {analysed_sst: 'degree_C'}, dataset: 'test.nc', license: 'test licence', native_resolution_degrees: [0.05, 0.05],
    samples: samples ?? [sample(pier[0] + 0.01, pier[1], 18.234), sample(pier[0] + 0.02, pier[1], 18.5, {mask: 2}), sample(pier[0] + 0.03, pier[1], null),
      sample(pier[0] + 0.04, pier[1], 17, {time: '2026-12-07T12:00:00Z'}), sample(-125, 30, 21)]}, ...over});

test('wave 2 wt: the day freeze keeps the feed SST cells near the index places, and nothing without it', () => {
  const kept = sstOf(JSON.parse(feedsOf(DAY, feedSst()).dailyText), INDEX);
  assert.deepEqual(kept.cells, [[Math.round((pier[0] + 0.01) * 1e3) / 1e3, Math.round(pier[1] * 1e3) / 1e3, 18.23]],
    'only a water cell (mask 1) with a reading, of the analysis time, within 10 km of a place');
  assert.equal(SST_NEAR_KM, 10);
  assert.deepEqual({...kept, cells: undefined}, {id: 'sst', name: SST.name, url: SST.url, dataset: 'test.nc', licence: 'test licence', sample_at: '2026-12-08T12:00:00Z',
    checked_at: DAY.as_of, retrieved_at: DAY.as_of, max_age_hours: 72, cell_deg: [0.05, 0.05], near_km: 10, units: 'degree_C', cells: undefined});
  for (const bad of [{status: 'stale'}, {data: {...feedSst().data, units: {analysed_sst: 'kelvin'}}}, {data: {...feedSst().data, samples: undefined}}])
    assert.equal(sstOf({sources: {sst: feedSst(bad)}}, INDEX), null, JSON.stringify(Object.keys(bad)));
  assert.equal(sstOf({sources: {}}, INDEX), null);
  const wet = freezeDay(feedsOf(DAY, feedSst())), dry = freezeDay(feedsOf(DAY));
  assert.equal(wet.sst.cells.length, 1);
  assert.match(wet.method, / Water: sst is the daily feed's satellite sea surface temperature analysis .* not the water in a bay, harbour or the surf, nor at depth\.$/);
  assert.equal('sst' in dry, false);
  assert.doesNotMatch(dry.method, /Water:/);
  const strip = d => ({...d, method: '', sst: undefined, sources: {...d.sources, daily: {...d.sources.daily, sha256: ''}}});
  assert.deepEqual(strip(wet), strip(dry), 'the SST (and the input it came in) is the only difference');
  const later = new Date(Date.parse(DAY.as_of) + 3_600_000).toISOString().replace('.000Z', 'Z');
  const late = freezeDay(feedsOf(DAY, feedSst({data_retrieved_at: later})));
  assert.equal(late.as_of, dry.as_of, 'a later SST retrieval never moves the evaluator\'s as-of');
  assert.equal(late.sst.retrieved_at, later, 'it is kept, and waterOf reads it as after the as-of');
});

test('wave 2 wt: an SST retrieved after the day\'s checks changes no call across a real alert boundary; its line is an unknown', async () => {
  const LATE = '2026-12-12T01:00:00Z';
  const frozen = freezeDay(feedsOf(DAY, feedSst({data_retrieved_at: LATE})));
  assert.equal(frozen.as_of, DAY.as_of);
  const asks = SPOT_PLACES.flatMap(p => (p.kind === 'launch' ? [[p, undefined, undefined], [p, 'kayak', undefined]] : (p.fish ?? []).map(t => [p, undefined, t])));
  const all = async () => Promise.all(asks.map(async ([p, mode, target]) => (await fishBrainSpotCard(null, NOW, p.id, mode, target ? {target} : undefined)).answers[0]));
  const before = await all();
  const r = replay1210(), sst = {...PINNED_SST, ...SST_1210, retrieved_at: frozen.sst.retrieved_at};
  try {
    // The counterfactual (the retrieval counted toward the as-of): the alert checks age past their limit and calls change.
    useReplay({...r, day: {...r.day, as_of: LATE, sst}});
    const moved = await all();
    const jetty = i => asks[i][0].id === 'morro-bay-north-jetty' && asks[i][2] === 'cabezon';
    const j = asks.findIndex((_, i) => jetty(i));
    assert.deepEqual([before[j].result.decision, moved[j].result.decision], ['skip', 'cannot-recommend'], 'the case crosses a real boundary');
    useReplay({...r, day: {...r.day, as_of: frozen.as_of, sst}});
    const after = await all();
    assert.deepEqual(after.map(({water: _w, ...a}) => a), before, 'decisions, reasons and windows unchanged');
    assert.deepEqual([...new Set(after.map(a => a.water?.said))], ['no satellite water temperature was read by this replay\'s time']);
  } finally { useReplay(replay1210()); }
});

test('wave 2 wt: waterOf says the nearest reading with its date, and the card range only when the card uses one', () => {
  const w = waterOf(SST, AS_OF, '2026-12-12', [P], 'surfperch', PERCH);
  assert.equal(w.said, 'about 67 F (19.3 C) at the open-coast sea surface within 1 km of this place (satellite analysis for Dec 9, 3 days before your day); inside the surfperch card\'s 54-72 F range');
  assert.deepEqual([w.c, w.f, w.near_km, w.analysis, w.product, w.source], [[19.3, 19.3], [67, 67], 0.8, SST.sample_at, SST.name, SST.url]);
  assert.deepEqual(w.card, {said: PERCH.value, confidence: 'medium', sources: PERCH.sources, range_f: [54, 72], inside: true});
  assert.notEqual(w.card.sources, PERCH.sources, 'a copy');
  const cold = waterOf({...SST, cells: [[-120.875, 35.375, 11.9]]}, AS_OF, '2026-12-12', [P], 'surfperch', PERCH);
  assert.match(cold.said, /about 53 F \(11\.9 C\).*; outside the surfperch card's 54-72 F range$/);
  const two = waterOf(SST, AS_OF, '2026-12-12', [P, [-120.83, 35.42]], 'nearshore rockfish', ROCK);
  assert.equal(two.said, 'about 54-67 F (12.2-19.3 C) at the open-coast sea surface over this launch\'s fishing areas (satellite analysis for Dec 9, 3 days before your day)',
    'a launch: the range over its fishing areas; the rockfish card does not use temperature, so no range');
  assert.equal(two.card.range_f, null);
  const span = waterOf({...SST, cells: [[-120.875, 35.375, 11.0], [-120.825, 35.425, 19.31]]}, AS_OF, '2026-12-12', [P, [-120.83, 35.42]], 'surfperch', PERCH);
  assert.match(span.said, /; partly inside the surfperch card's 54-72 F range$/);
  assert.equal(waterOf({...SST, cells: [...SST.cells].reverse()}, AS_OF, '2026-12-12', [[-120.83, 35.42], P], 'nearshore rockfish', ROCK).said, two.said,
    'cells and points in the other order: the same line');
  const none = waterOf(SST, AS_OF, '2026-12-12', [P], 'cabezon', CAB);
  assert.deepEqual(none.card, {said: CAB.missing, confidence: 'none', sources: [], range_f: null, inside: null}, 'a card with no temperature keeps its words');
  assert.equal(waterOf(SST, AS_OF, '2026-12-09', [P], 'surfperch', PERCH).said.includes('before your day'), false, 'same day: no days-before');
});

test('wave 2 wt: a reading from the replay\'s future, too old, or with no cell near is an unknown, never a reading', () => {
  const unknown = (sst, points = [P], asOf = AS_OF) => { const w = waterOf(sst, asOf, '2026-12-12', points, 'surfperch', PERCH); assert.equal(w.c, null); assert.equal(w.f, null); return w.said; };
  assert.equal(unknown({...SST, sample_at: '2026-12-11T08:00:00Z'}), 'no satellite water temperature was read by this replay\'s time');
  assert.equal(unknown({...SST, retrieved_at: '2026-12-11T07:23:18Z'}), 'no satellite water temperature was read by this replay\'s time', 'retrieved 1 s after the as-of');
  assert.equal(unknown({...SST, retrieved_at: null, checked_at: null}), 'no satellite water temperature was read by this replay\'s time');
  assert.equal(unknown(SST, [P], '2026-12-12T12:00:01Z'), 'the satellite water temperature (Dec 9) was older than its 72 h limit when read');
  assert.ok(waterOf(SST, '2026-12-12T12:00:00Z', '2026-12-12', [P], 'surfperch', PERCH).c, 'exactly 72 h old still counts');
  assert.equal(unknown(SST, [[-120.5, 35.6]]), 'no satellite water temperature within 10 km of this place');
  assert.equal(unknown(SST, [P, [-120.5, 35.6]]), 'no satellite water temperature within 10 km of every fishing area here', 'one launch area without a cell');
  assert.equal(waterOf(undefined, AS_OF, '2026-12-12', [P], 'surfperch', PERCH), null, 'a day frozen without SST: no line');
  assert.equal(waterOf(SST, AS_OF, '2026-12-12', [], 'surfperch', PERCH), null, 'no point: no line');
});

test('wave 2 wt: every answer on a day with SST carries water; nothing else moves; the pinned day has none', async () => {
  const asks = SPOT_PLACES.flatMap(p => (p.kind === 'launch' ? [[p, undefined, undefined], [p, 'kayak', undefined]] : (p.fish ?? []).map(t => [p, undefined, t])));
  const all = async () => Promise.all(asks.map(async ([p, mode, target]) => (await fishBrainSpotCard(null, NOW, p.id, mode, target ? {target} : undefined)).answers[0]));
  const before = await all();
  assert.ok(before.every(a => !('water' in a)), 'the pinned 12-10 day has no SST');
  // The pinned 16 December grid always; the served grid too whenever the served day carries one, so a re-freeze whose
  // grid loses the cells near a place fails here.
  const grids = [['pinned 12-16', PINNED_SST], ...('sst' in SERVED ? [['served', SERVED.sst]] : [])];
  for (const [name, grid] of grids) {
    useReplay({...replay1210(), day: {...replay1210().day, sst: {...grid, ...SST_1210}}});
    try {
      const after = await all();
      const missing = after.filter(a => !a.water?.f).map(a => a.id);
      assert.deepEqual(missing, [], `every beach, pier and launch reads a cell within 10 km on the ${name} grid`);
      assert.deepEqual(after.map(({water: _w, ...a}) => a), before, 'water is advice only: decisions, reasons and windows unchanged');
      const launch = after.find(a => a.request.mode === 'boat');
      assert.match(launch.water.said, /over this launch's fishing areas/);
      assert.ok(after.every(a => !/-?1[12]\d\.\d{3}|3[45]\.\d{3}/.test(JSON.stringify(a.water))), 'no coordinate in the water line');
    } finally { useReplay(replay1210()); }
  }
});

test('wave 2 wt: a frozen day\'s SST is the feed grid near the places, read by its own as-of; the served day may have none', () => {
  const sstOk = (s, asOf) => {
    assert.equal(s.units, 'degree_C');
    assert.ok(s.cells.length > 0 && s.cells.every(c => c.length === 3 && c.every(Number.isFinite)));
    assert.ok(Date.parse(s.retrieved_at) <= Date.parse(asOf) && Date.parse(s.sample_at) <= Date.parse(asOf));
    assert.ok(Date.parse(asOf) - Date.parse(s.sample_at) <= s.max_age_hours * 3_600_000, 'inside its own age limit at the as-of');
  };
  sstOk(PINNED_SST, read('./fixtures/fish-brain-sst-1216.json').from.as_of);
  // A re-freeze whose daily feed SST was not ok (say 'retained') keeps none: the served day then has no `sst` at all.
  if ('sst' in SERVED) sstOk(SERVED.sst, SERVED.as_of);
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-water-')), 'ask.mjs');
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

test('wave 2 wt: the admin card shows the water line in the advice block, the product and card words in Details', async () => {
  const m = await loadUi();
  useReplay({...replay1210(), day: {...replay1210().day, sst: {...SST, ...SST_1210}}});
  try {
    const card = a => split(m.render(m.h(m.AnswerCard, {answer: a, day: '2026-12-10'})));
    const [advice, details, first] = card((await fishBrainSpotCard(null, NOW, 'morro-bay-north-t-pier')).answers[0]);
    assert.doesNotMatch(first, /Water:/);
    assert.match(advice, /Water: about 67 F \(19\.3 C\) at the open-coast sea surface within \d km of this place \(satellite analysis for Dec 7, 3 days before your day\); inside the surfperch card's 54-72 F range\./);
    assert.match(details, /Water \(satellite; driver card\) NOAA Geo-Polar Blended night SST, 5 km, 2026-12-07T12:00:00Z \(https:\/\/coastwatch\.noaa\.gov\/test\)\. Common in about 54-73 F water .* \(https:\/\/www\.nature\.com\//);
    const [, cabDetails] = card((await fishBrainSpotCard(null, NOW, 'morro-bay-north-jetty', undefined, {target: 'cabezon'})).answers[0]);
    assert.match(cabDetails, /\(https:\/\/coastwatch\.noaa\.gov\/test\)\. CDFW gives no temperature range for cabezon\. /, 'a card with no temperature: its words, no sources');
  } finally { useReplay(replay1210()); }
  const [plain] = split(m.render(m.h(m.AnswerCard, {answer: (await fishBrainSpotCard(null, NOW, 'cayucos-beach')).answers[0], day: '2026-12-10'})));
  assert.doesNotMatch(plain, /Water:/, 'no SST in the day: no line');
});
