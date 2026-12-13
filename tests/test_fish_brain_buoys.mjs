// Fish Brain wave 2 ob (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice ob): what the measuring wave buoys near
// the place recorded before the day. Contracts: (1) the day freeze keeps the daily feed's CDIP wave buoy records
// (sources wave-buoys) only when ok, for the listed buoys only, in ft, oldest first; its retrieval never moves the as-of;
// a feed without it freezes exactly as before; the week drops them; (2) buoyOf reads every buoy within the day's near_km,
// nearest first, so the sheltered Avila Beach nearshore buoy is read only beside a usable open-coast (Diablo Canyon)
// record; a record after the read time, one older than the source's limit, a retrieval after the read time or no buoy
// near is a stated unknown, never a reading; (3) every answer on a day with buoy records carries `buoy` and nothing else
// moves (the pinned 12-10 replay has none); (4) the admin card shows the line first and the buoys, product and
// retrieval in Details. Offline.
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
const SERVED = read('../catalog/advisor/fish-brain-day.json');
const STATIONS = read('../catalog/station-locations.json').stations;
const {freezeDay, buoysOf, BUOYS, BUOY_NEAR_KM} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {freezeWeek} = await import('../scripts/advisor/freeze-fish-brain-week.mjs');
const {buoyOf, buoyReadAt} = await import('../server/advisor/fish-brain-buoy.ts');
const {fishBrainSpotCard, SPOT_PLACES} = await import('../server/advisor/fish-brain-spot-card.ts');
const {useReplay} = await import('../server/advisor/fish-brain-week.ts');
const NOW = Date.parse('2026-12-10T16:00:00Z');
const DAY = replay1210().day;

/** The two published feeds for the pinned day (as test_fish_brain_water.mjs), `buoys` added to the daily feed when given. */
function feedsOf(day, buoys = null) {
  const pts = Object.entries(day.points), at = day.as_of;
  const waves = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)}}));
  const winds = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wind_speed_10m: p.hours.map(h => h.wind_kt),
    wind_gusts_10m: p.hours.map(h => h.gust_kt), wind_direction_10m: p.hours.map(h => h.wind_from)}}));
  const runs = s => ({last_run_initialisation_time: Date.parse(s) / 1000});
  const intel = {region_id: day.region_id, generated_at: at, forecast: {requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]),
    models: {gfs_global: {meta: runs(day.models.wind.run), data: winds}, ncep_gfswave016: {meta: runs(day.models.waves.run), data: waves}}}};
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const far = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [far]}}}, ...(buoys ? {'wave-buoys': buoys} : {})}};
  return {intelText: JSON.stringify(intel), dailyText: JSON.stringify(daily), date: day.date};
}
const rec = (time, hs, tp = 14.29, dp = 269.34) => ({time, waveHs: hs, waveTp: tp, waveDp: dp, waveTa: 9.1});
const feedBuoys = (over = {}) => ({id: 'wave-buoys', name: 'CDIP real-time wave buoys (Scripps)', kind: 'wave-buoy', url: 'https://thredds.cdip.ucsd.edu/test',
  checked_at: DAY.as_of, max_age_hours: 6, status: 'ok', data_retrieved_at: DAY.as_of,
  data: {sample_at: '2026-12-08T19:00:00Z', stations: [
    {site: '076p1', wmo: '46215', name: 'DIABLO CANYON, CA', observations: [rec('2026-12-08T19:00:00Z', 2.0), rec('2026-12-08T18:30:00Z', 2.5), rec('2026-12-08T18:00:00Z', null)]},
    {site: '285p1', wmo: '46286', name: 'AVILA BEACH NEARSHORE, CA', observations: [rec('2026-12-08T19:00:00Z', 0.9, 14.29, 213)]},
    {site: '999p1', wmo: '46999', name: 'ELSEWHERE', observations: [rec('2026-12-08T19:00:00Z', 9)]}]}, ...over});

test('wave 2 ob: the day freeze keeps the listed buoys\' records in ft; a later retrieval never moves the as-of; the week drops them', () => {
  const kept = buoysOf(JSON.parse(feedsOf(DAY, feedBuoys()).dailyText));
  assert.deepEqual(kept.stations.map(s => s.wmo), ['46215', '46286'], 'only the listed buoys');
  assert.deepEqual(kept.stations[0].obs, [{t: '2026-12-08T18:30:00Z', ft: 8.2, tp_s: 14.29, from: 269.34}, {t: '2026-12-08T19:00:00Z', ft: 6.56, tp_s: 14.29, from: 269.34}],
    'a record with no height left out; oldest first; metres to ft');
  assert.deepEqual({...kept, stations: undefined}, {id: 'wave-buoys', name: 'CDIP real-time wave buoys (Scripps)', url: 'https://thredds.cdip.ucsd.edu/test',
    checked_at: DAY.as_of, retrieved_at: DAY.as_of, max_age_hours: 6, near_km: BUOY_NEAR_KM, stations: undefined});
  for (const bad of [{status: 'stale'}, {data: {stations: 'x'}}, {data: {stations: [{wmo: '46999', observations: [rec('2026-12-08T19:00:00Z', 1)]}]}}])
    assert.equal(buoysOf({sources: {'wave-buoys': feedBuoys(bad)}}), null, JSON.stringify(bad));
  assert.equal(buoysOf({sources: {}}), null);
  const wet = freezeDay(feedsOf(DAY, feedBuoys())), dry = freezeDay(feedsOf(DAY));
  assert.match(wet.method, / Wave buoys: buoys is the daily feed's CDIP real-time wave buoy records \(Diablo Canyon, CDIP 076; Avila Beach nearshore, CDIP 285\) .* its retrieval never moves as_of\.$/);
  assert.equal('buoys' in dry, false);
  const strip = d => ({...d, method: '', buoys: undefined, sources: {...d.sources, daily: {...d.sources.daily, sha256: ''}}});
  assert.deepEqual(strip(wet), strip(dry), 'the buoy records (and the input they came in) are the only difference');
  const later = new Date(Date.parse(DAY.as_of) + 3_600_000).toISOString().replace('.000Z', 'Z');
  const late = freezeDay(feedsOf(DAY, feedBuoys({data_retrieved_at: later})));
  assert.equal(late.as_of, dry.as_of, 'a later buoy retrieval never moves the evaluator\'s as-of');
  assert.equal(late.buoys.retrieved_at, later);
  const weekOf = b => { const f = feedsOf(DAY, b); return freezeWeek({intelText: f.intelText, dailyText: f.dailyText}); };
  const ww = weekOf(feedBuoys()), wd = weekOf(null);
  assert.equal('buoys' in ww, false, 'the week answers never read them');
  assert.deepEqual({...ww, sources: {...ww.sources, daily: {...ww.sources.daily, sha256: ''}}}, {...wd, sources: {...wd.sources, daily: {...wd.sources.daily, sha256: ''}}});
});

test('wave 2 ob: the buoy list agrees with the repository station list and the NDBC pages it cites', () => {
  const diablo = BUOYS.find(b => b.wmo === '46215');
  assert.deepEqual(diablo.lonlat, [STATIONS['ndbc:46215'].longitude, STATIONS['ndbc:46215'].latitude]);
  assert.ok(BUOYS.every(b => b.page === `https://www.ndbc.noaa.gov/station_page.php?station=${b.wmo}`));
  assert.equal(BUOYS.some(b => b.wmo === '46028'), false, 'Cape San Martin is far offshore');
});

// A frozen buoy block like the served day's, 12-11 21:00 PST records.
const B = {id: 'wave-buoys', name: 'CDIP real-time wave buoys (Scripps)', url: 'https://thredds.cdip.ucsd.edu/test', checked_at: '2026-12-12T05:30:47Z',
  retrieved_at: '2026-12-12T05:36:10Z', max_age_hours: 6, near_km: 25, stations: [
    {...BUOYS[0], obs: [{t: '2026-12-12T00:00:00Z', ft: 8.01, tp_s: 14.29, from: 269.34}, {t: '2026-12-12T02:00:00Z', ft: 8.76, tp_s: 10.53, from: 283.41}, {t: '2026-12-12T05:00:00Z', ft: 7.38, tp_s: 9.88, from: 279.1}]},
    {...BUOYS[1], obs: [{t: '2026-12-12T05:00:00Z', ft: 2.99, tp_s: 14.29, from: 213.09}]}]};
const AS_OF = '2026-12-12T05:36:04Z';
const AVILA = [-120.73, 35.177], MORRO = [-120.86, 35.375], CAYUCOS = [-120.906, 35.448], OCEANO = [-120.63, 35.03];

test('wave 2 ob: buoyOf names every buoy near the place, nearest first, with its exposure; the bay buoy never alone', () => {
  const m = buoyOf(B, AS_OF, '2026-12-13', [MORRO], buoyReadAt(B, AS_OF));
  assert.equal(m.said, 'the Diablo Canyon buoy (open coast, 19 km from this place) measured 7.4 ft, peak period 10 s from the W (279°) at Fri, Dec 11, 9:00 PM, 2 days before your day; up to 8.8 ft in the 6 h before');
  assert.deepEqual(m.buoys.map(b => [b.wmo, b.km, b.measured.ft, b.high_ft]), [['46215', 19, 7.38, 8.8]]);
  assert.deepEqual([m.retrieved_at, m.after_as_of], ['2026-12-12T05:36:10Z', true], 'read as of the retrieval, 6 s after the as-of: said so');
  const a = buoyOf(B, AS_OF, '2026-12-13', [AVILA], buoyReadAt(B, AS_OF));
  assert.deepEqual(a.buoys.map(b => b.wmo), ['46286', '46215'], 'inside the bay: the bay buoy first, the open-coast buoy too');
  assert.deepEqual(buoyOf({...B, stations: [...B.stations].reverse()}, AS_OF, '2026-12-13', [AVILA], buoyReadAt(B, AS_OF)), a, 'buoys stored in the other order: the same answer');
  assert.match(a.said, /^the Avila Beach nearshore buoy \(inside San Luis Obispo Bay, in the lee of Point San Luis, 2 km from this place\) measured 3 ft, peak period 14 s from the SSW \(213°\) at Fri, Dec 11, 9:00 PM, 2 days before your day\. Also, the Diablo Canyon buoy \(open coast, 12 km from this place\) measured 7\.4 ft/);
  const launch = buoyOf(B, AS_OF, '2026-12-13', [CAYUCOS, MORRO], buoyReadAt(B, AS_OF));
  assert.match(launch.said, /^the Diablo Canyon buoy \(open coast, 19 km from this launch's fishing areas\)/, 'a launch: the distance to its nearest fishing area');
  assert.equal(buoyOf(B, AS_OF, '2026-12-12', [MORRO]).said.includes('before your day'), false, 'trip on the record\'s own date: no days-before');
  assert.ok(![m, a, launch].some(x => /-?12\d\.\d{2}|35\.\d{2}/.test(JSON.stringify(x))), 'no coordinate in the answer');
  assert.equal(buoyOf(undefined, AS_OF, '2026-12-13', [MORRO]), null, 'a day frozen without buoys: no line');
  assert.equal(buoyOf(B, AS_OF, '2026-12-13', []), null, 'no point: no line');
});

test('wave 2 ob: a record or retrieval after the read time, a stale record or no buoy near is an unknown, never a reading', () => {
  assert.deepEqual(buoyOf(B, AS_OF, '2026-12-13', [MORRO]), {said: 'no wave buoy record was read by this replay\'s time', buoys: [],
    product: B.name, source: B.url, retrieved_at: B.retrieved_at, after_as_of: true}, 'read as of the as-of: the retrieval 6 s later is refused');
  assert.equal(buoyOf({...B, retrieved_at: null}, AS_OF, '2026-12-13', [MORRO], buoyReadAt({...B, retrieved_at: null}, AS_OF)).said, 'no wave buoy record was read by this replay\'s time');
  assert.equal(buoyReadAt({...B, retrieved_at: '2026-12-12T05:00:00Z'}, AS_OF), AS_OF, 'an earlier retrieval: read as of the as-of');
  const early = buoyOf(B, AS_OF, '2026-12-13', [MORRO], '2026-12-12T05:36:10Z');
  assert.equal(early.buoys[0].measured.t, '2026-12-12T05:00:00Z');
  const before = buoyOf({...B, retrieved_at: '2026-12-12T01:00:00Z'}, '2026-12-12T01:00:00Z', '2026-12-13', [MORRO]);
  assert.deepEqual([before.buoys[0].measured.t, before.buoys[0].high_ft, before.after_as_of], ['2026-12-12T00:00:00Z', 8, false], 'a record after the read time is not read');
  const stale = buoyOf({...B, retrieved_at: '2026-12-12T11:00:00Z'}, '2026-12-12T11:00:01Z', '2026-12-13', [MORRO]);
  assert.equal(stale.said, 'the Diablo Canyon buoy (open coast, 19 km from this place): its last record (Fri, Dec 11, 9:00 PM) was older than its 6 h limit when read');
  assert.equal(stale.buoys[0].measured, null);
  assert.ok(buoyOf({...B, retrieved_at: '2026-12-12T11:00:00Z'}, '2026-12-12T11:00:00Z', '2026-12-13', [MORRO]).buoys[0].measured, 'exactly 6 h old still counts');
  assert.equal(buoyOf(B, '2026-12-11T23:00:00Z', '2026-12-13', [MORRO], '2026-12-12T05:36:10Z').buoys.length, 1);
  assert.equal(buoyOf({...B, retrieved_at: '2026-12-11T23:00:00Z'}, '2026-12-11T23:00:00Z', '2026-12-13', [MORRO]).said,
    'the Diablo Canyon buoy (open coast, 19 km from this place) has no record by this replay\'s time');
  const none = buoyOf(B, AS_OF, '2026-12-13', [CAYUCOS], buoyReadAt(B, AS_OF));
  assert.deepEqual([none.said, none.buoys], ['no open-coast wave buoy within 25 km of this place', []]);
  const lee = buoyOf(B, AS_OF, '2026-12-13', [OCEANO], buoyReadAt(B, AS_OF));
  assert.deepEqual([lee.said, lee.buoys], ['no open-coast wave buoy within 25 km of this place; the Avila Beach nearshore buoy (18 km) is sheltered (inside San Luis Obispo Bay, in the lee of Point San Luis), so it is not read alone', []],
    'only the bay buoy near: its calmer record is not shown as this beach\'s sea');
});

test('wave 2 ob: the bay buoy is never read beside an open-coast buoy that has no usable record', () => {
  const [diablo, avila] = B.stations;
  const at = buoyReadAt(B, AS_OF), not = '; the Avila Beach nearshore buoy (2 km) is sheltered (inside San Luis Obispo Bay, in the lee of Point San Luis), so it is not read without a usable open-coast record';
  const withDiablo = obs => ({...B, stations: [{...diablo, obs}, avila]});
  const stale = buoyOf(withDiablo([{t: '2026-12-11T20:00:00Z', ft: 8.01, tp_s: 14.29, from: 269.34}]), AS_OF, '2026-12-13', [AVILA], at);
  assert.deepEqual([stale.said, stale.buoys.map(b => [b.wmo, b.measured])], [
    `the Diablo Canyon buoy (open coast, 12 km from this place): its last record (Fri, Dec 11, 12:00 PM) was older than its 6 h limit when read${not}`, [['46215', null]]],
    'Diablo stale, Avila fresh: Avila\'s calm reading is not shown');
  const later = buoyOf(withDiablo([{t: '2026-12-12T05:36:11Z', ft: 8.01, tp_s: 14.29, from: 269.34}]), AS_OF, '2026-12-13', [AVILA], at);
  assert.deepEqual([later.said, later.buoys.map(b => [b.wmo, b.measured])], [
    `the Diablo Canyon buoy (open coast, 12 km from this place) has no record by this replay's time${not}`, [['46215', null]]],
    'Diablo\'s only record 1 s after the read time, Avila fresh: Avila\'s calm reading is not shown');
  const on = buoyOf(withDiablo([{t: '2026-12-12T05:36:10Z', ft: 8.01, tp_s: 14.29, from: 269.34}]), AS_OF, '2026-12-13', [AVILA], at);
  assert.deepEqual(on.buoys.map(b => [b.wmo, b.measured?.ft]), [['46286', 2.99], ['46215', 8.01]], 'Diablo recorded at the read time: both read');
  assert.ok(![stale, later].some(x => /2\.99|3 ft/.test(JSON.stringify(x))), 'the bay reading appears nowhere in the answer');
});

const asks = SPOT_PLACES.flatMap(p => (p.kind === 'launch' ? [[p, undefined, undefined], [p, 'kayak', undefined]] : (p.fish ?? []).map(t => [p, undefined, t])));
const all = async () => Promise.all(asks.map(async ([p, mode, target]) => (await fishBrainSpotCard(null, NOW, p.id, mode, target ? {target} : undefined)).answers[0]));

test('wave 2 ob: every answer on a day with buoy records carries buoy; nothing else moves; the pinned day has none', async () => {
  const before = await all();
  assert.ok(before.every(a => !('buoy' in a)), 'the pinned 12-10 day has no buoy records');
  // The served day's records moved back by the gap between the two days' read times, so each keeps its age at the read
  // time on any morning's re-freeze (a fixed shift lands a later day's records after the pinned day's read time).
  const gap = Date.parse(SERVED.as_of) - Date.parse(DAY.as_of);
  const r = replay1210(), shift = s => ({...s, obs: s.obs.map(o => ({...o, t: new Date(Date.parse(o.t) - gap).toISOString().replace('.000Z', 'Z')}))});
  const buoys = {...SERVED.buoys, retrieved_at: DAY.as_of, stations: SERVED.buoys.stations.map(shift)};
  useReplay({...r, day: {...r.day, buoys}});
  try {
    const after = await all();
    assert.deepEqual(after.map(({buoy: _b, ...a}) => a), before, 'advice only: decisions, reasons and windows unchanged');
    assert.ok(after.every(a => a.buoy && !a.buoy.after_as_of));
    const read = after.filter(a => a.buoy.buoys.some(b => b.measured)).length;
    assert.ok(read > 0 && after.filter(a => /^no open-coast wave buoy within 25 km/.test(a.buoy.said)).length > 0, 'both kinds occur');
    assert.ok(after.every(a => !a.buoy.buoys.some(b => b.setting !== 'open coast') || a.buoy.buoys.some(b => b.setting === 'open coast' && b.measured)),
      'never the bay buoy without a measured open-coast buoy');
  } finally { useReplay(replay1210()); }
});

test('wave 2 ob: through the card, a stale open-coast buoy keeps the fresh bay buoy out of every answer, in either stored order', async () => {
  const r = replay1210(), iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z'), at = Date.parse(DAY.as_of);
  const [diablo, avila] = SERVED.buoys.stations;
  const stations = [{...diablo, obs: [{t: iso(at - 10 * 3_600_000), ft: 8.01, tp_s: 14.29, from: 269.34}]}, {...avila, obs: [{t: iso(at - 3_600_000), ft: 2.99, tp_s: 14.29, from: 213.09}]}];
  for (const order of [stations, [...stations].reverse()]) {
    useReplay({...r, day: {...r.day, buoys: {...SERVED.buoys, retrieved_at: DAY.as_of, stations: order}}});
    try {
      const after = await all();
      assert.ok(after.every(a => a.buoy && !a.buoy.buoys.some(b => b.measured || b.setting !== 'open coast')), 'no reading and no bay buoy in any answer');
      assert.ok(after.every(a => !/measured/.test(a.buoy.said)));
      assert.ok(after.some(a => a.buoy.said.endsWith('so it is not read without a usable open-coast record')), 'the bay-side places say why');
    } finally { useReplay(replay1210()); }
  }
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-buoy-')), 'ask.mjs');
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

test('wave 2 ob: the admin card shows the buoy line in the advice block, the buoys, product and retrieval in Details', async () => {
  const m = await loadUi();
  const r = replay1210();
  useReplay({...r, day: {...r.day, buoys: {...B, retrieved_at: '2026-12-08T19:47:30Z', stations: B.stations.map(s => ({...s, obs: [{...s.obs.at(-1), t: '2026-12-08T19:00:00Z'}]}))}}});
  try {
    const card = a => split(m.render(m.h(m.AnswerCard, {answer: a, day: '2026-12-10'})));
    const [advice, details, first] = card((await fishBrainSpotCard(null, NOW, 'morro-bay-north-t-pier')).answers[0]);
    assert.doesNotMatch(first, /Buoy:/);
    assert.match(advice, /Buoy: the Diablo Canyon buoy \(open coast, 18 km from this place\) measured 7\.4 ft, peak period 10 s from the W \(279°\) at Tue, Dec 8, 11:00 AM, 2 days before your day\./);
    assert.match(details, /Wave buoy \(measured\) Diablo Canyon, CDIP 076 \(NDBC 46215\), 27 m deep, open coast \(https:\/\/www\.ndbc\.noaa\.gov\/station_page\.php\?station=46215\)\. CDIP real-time wave buoys \(Scripps\) \(https:\/\/thredds\.cdip\.ucsd\.edu\/test\), retrieved 2026-12-08T19:47:30Z, after the as-of/);
  } finally { useReplay(replay1210()); }
  const [plain] = split(m.render(m.h(m.AnswerCard, {answer: (await fishBrainSpotCard(null, NOW, 'cayucos-beach')).answers[0], day: '2026-12-10'})));
  assert.doesNotMatch(plain, /Buoy:/, 'no buoy records in the day: no line');
});
