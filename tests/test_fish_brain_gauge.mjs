// Fish Brain wave 2 wl (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice wl): how NOAA's tide gauge at the
// predictions' own station read the last high and low waters before the day, against those predictions. Contracts: (1)
// the day freeze keeps the daily feed's observed water level (sources water-level, D0094) only when ok and named, oldest
// first; its retrieval never moves the as-of; a feed without it freezes exactly as before; the week drops it; (2) gaugeOf
// reads, for each predicted high (low) water inside the readings, the highest (lowest) hourly reading within an hour of it,
// only with a reading on each side; a reading after the read time, a last reading older than the source's limit, a
// retrieval after the read time, another station or datum, or no bracketed tide is a stated unknown, never a number;
// (3) every answer on a day with readings carries `gauge` and nothing else moves (the pinned 12-10 replay has none);
// (4) the admin card shows the line first and each tide, product and retrieval in Details. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const {replay1210, pinReplay} = await import('./_fish_brain_replay.mjs');
await pinReplay();
const {freezeDay, gaugeOf: freezeGauge} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {freezeWeek} = await import('../scripts/advisor/freeze-fish-brain-week.mjs');
const {gaugeOf, gaugeReadAt, spread} = await import('../server/advisor/fish-brain-gauge.ts');
const {fishBrainSpotCard, SPOT_PLACES} = await import('../server/advisor/fish-brain-spot-card.ts');
const {useReplay} = await import('../server/advisor/fish-brain-week.ts');
const NOW = Date.parse('2026-12-10T16:00:00Z');
const DAY = replay1210().day;
const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
const HOUR = 3_600_000;

/** The two published feeds for the pinned day (as test_fish_brain_buoys.mjs), `level` added to the daily feed when given. */
function feedsOf(day, level = null) {
  const pts = Object.entries(day.points), at = day.as_of;
  const waves = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)}}));
  const winds = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wind_speed_10m: p.hours.map(h => h.wind_kt),
    wind_gusts_10m: p.hours.map(h => h.gust_kt), wind_direction_10m: p.hours.map(h => h.wind_from)}}));
  const runs = s => ({last_run_initialisation_time: Date.parse(s) / 1000});
  const intel = {region_id: day.region_id, generated_at: at, forecast: {requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]),
    models: {gfs_global: {meta: runs(day.models.wind.run), data: winds}, ncep_gfswave016: {meta: runs(day.models.waves.run), data: waves}}}};
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const far = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [far]}}}, ...(level ? {'water-level': level} : {})}};
  return {intelText: JSON.stringify(intel), dailyText: JSON.stringify(daily), date: day.date};
}
const feedLevel = (over = {}, data = {}) => ({id: 'water-level', name: 'NOAA 9412110 observed water level', kind: 'water-level',
  url: 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=water_level&station=9412110', checked_at: DAY.as_of, max_age_hours: 6,
  status: 'ok', data_retrieved_at: DAY.as_of, data: {station: '9412110', datum: 'MLLW', units: 'ft', timezone: 'UTC', sample_at: '2026-12-08T19:00:00Z',
    latest_ft: 5.1, observations: [{time: '2026-12-08T19:00:00Z', height_ft: 5.1, quality: 'p'}, {time: '2026-12-08T18:00:00Z', height_ft: 5.9, quality: 'p'},
      {time: 'not a time', height_ft: 1}, {time: '2026-12-08T17:00:00Z', height_ft: null}], ...data}, ...over});

test('wave 2 wl: the day freeze keeps the gauge readings oldest first; a later retrieval never moves the as-of; the week drops them', () => {
  const kept = freezeGauge(JSON.parse(feedsOf(DAY, feedLevel()).dailyText));
  assert.deepEqual(kept, {id: 'water-level', name: 'NOAA 9412110 observed water level',
    url: 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=water_level&station=9412110', station: '9412110', datum: 'MLLW',
    checked_at: DAY.as_of, retrieved_at: DAY.as_of, max_age_hours: 6, obs: [{t: '2026-12-08T18:00:00Z', ft: 5.9}, {t: '2026-12-08T19:00:00Z', ft: 5.1}]},
  'a reading with no time or height left out; oldest first');
  for (const [over, data] of [[{status: 'stale'}, {}], [{}, {station: 9412110}], [{}, {datum: null}], [{}, {observations: 'x'}], [{}, {observations: [{time: 'x', height_ft: 1}]}]])
    assert.equal(freezeGauge({sources: {'water-level': feedLevel(over, data)}}), null, JSON.stringify([over, data]));
  assert.equal(freezeGauge({sources: {}}), null);
  const wet = freezeDay(feedsOf(DAY, feedLevel())), dry = freezeDay(feedsOf(DAY));
  assert.match(wet.method, / Tide gauge: water_level is the daily feed's NOAA CO-OPS observed water level at station 9412110 \(MLLW, ft\) as published: .* its retrieval never moves as_of\.$/);
  assert.equal('water_level' in dry, false);
  const strip = d => ({...d, method: '', water_level: undefined, sources: {...d.sources, daily: {...d.sources.daily, sha256: ''}}});
  assert.deepEqual(strip(wet), strip(dry), 'the gauge readings (and the input they came in) are the only difference');
  const later = iso(Date.parse(DAY.as_of) + HOUR);
  const late = freezeDay(feedsOf(DAY, feedLevel({data_retrieved_at: later})));
  assert.equal(late.as_of, dry.as_of, 'a later gauge retrieval never moves the evaluator\'s as-of');
  assert.equal(late.water_level.retrieved_at, later);
  const weekOf = l => { const f = feedsOf(DAY, l); return freezeWeek({intelText: f.intelText, dailyText: f.dailyText}); };
  const ww = weekOf(feedLevel()), wd = weekOf(null);
  assert.equal('water_level' in ww, false, 'the week answers never read them');
  assert.deepEqual({...ww, sources: {...ww.sources, daily: {...ww.sources.daily, sha256: ''}}}, {...wd, sources: {...wd.sources, daily: {...wd.sources.daily, sha256: ''}}});
});

const TIDES = {version: 'test', station: {id: '9412110', name: 'Port San Luis'}, datum: 'MLLW', events: [
  {at: '2026-12-12T07:40:00Z', type: 'L', ft: 2.0}, // before the first reading: not read
  {at: '2026-12-12T10:30:00Z', type: 'H', ft: 5.0},
  {at: '2026-12-12T12:20:00Z', type: 'L', ft: 4.5}, // the 13:00 reading is missing: no reading after it within an hour
  {at: '2026-12-12T14:40:00Z', type: 'L', ft: 2.0}, // the 14:00 reading is missing: no reading before it within an hour
  {at: '2026-12-12T16:45:00Z', type: 'L', ft: 1.0},
  {at: '2026-12-12T20:00:00Z', type: 'H', ft: 6.0}, // after the last reading: not read
]};
const READ = {8: 3.1, 9: 5.2, 10: 5.6, 11: 5.7, 12: 4.9, 15: 1.1, 16: 1.4, 17: 1.3, 18: 2.2}; // 15:00 is 1 h 45 min from the 16:45 low
const OBS = Object.entries(READ).map(([h, ft]) => ({t: `2026-12-12T${String(h).padStart(2, '0')}:00:00Z`, ft}));
const G = {id: 'water-level', name: 'NOAA 9412110 observed water level', url: 'https://example.test/wl', station: '9412110', datum: 'MLLW',
  checked_at: '2026-12-12T18:05:00Z', retrieved_at: '2026-12-12T18:06:00Z', max_age_hours: 6, obs: OBS};
const AS_OF = '2026-12-12T18:30:00Z';

test('wave 2 wl: each bracketed predicted high (low) water reads the highest (lowest) hourly reading within an hour of it', () => {
  const g = gaugeOf(G, TIDES, AS_OF);
  assert.deepEqual(g.tides, [
    {type: 'H', predicted_at: '2026-12-12T10:30:00Z', predicted_ft: 5.0, measured_at: '2026-12-12T11:00:00Z', measured_ft: 5.7, diff_ft: 0.7},
    {type: 'L', predicted_at: '2026-12-12T16:45:00Z', predicted_ft: 1.0, measured_at: '2026-12-12T17:00:00Z', measured_ft: 1.3, diff_ft: 0.3}],
  'the 09:00 reading is 90 min from the 10:30 high (not read); the gap and both edges leave their tides out');
  assert.equal(g.said, 'NOAA\'s Port San Luis tide gauge (9412110) read 0.3 to 0.7 ft above the predicted height at each of the 2 high and low waters'
    + ' predicted from Sat, Dec 12, 2:30 AM to Sat, Dec 12, 8:45 AM (the highest or lowest hourly reading within an hour of each); the tide times and'
    + ' heights in this answer are those predictions');
  assert.deepEqual([g.station, g.datum, g.product, g.source, g.retrieved_at, g.after_as_of], ['9412110', 'MLLW', G.name, G.url, G.retrieved_at, false]);
  assert.deepEqual(gaugeOf({...G, obs: [...OBS].reverse()}, TIDES, AS_OF), g, 'the readings in either stored order');
  const one = gaugeOf(G, {...TIDES, events: TIDES.events.slice(0, 2)}, AS_OF);
  assert.equal(one.said, 'NOAA\'s Port San Luis tide gauge (9412110) read 0.7 ft above the predicted height at the high water predicted for Sat, Dec 12,'
    + ' 2:30 AM (the highest or lowest hourly reading within an hour of each); the tide times and heights in this answer are those predictions');
  const lows = gaugeOf({...G, obs: OBS.map(o => ({...o, ft: o.ft - 1}))}, {...TIDES, events: TIDES.events.filter(e => e.at === '2026-12-12T16:45:00Z')}, AS_OF);
  assert.match(lows.said, /read 0\.7 ft below the predicted height at the low water predicted for Sat, Dec 12, 8:45 AM/);
  assert.equal(spread([-0.24, 0.31]), 'from 0.2 ft below to 0.3 ft above the predicted height');
  assert.equal(spread([-0.04, 0.02]), 'at the predicted height');
  assert.equal(spread([-0.6, -0.2]), '0.2 to 0.6 ft below the predicted height');
  assert.equal(spread([0, 0.4]), '0 to 0.4 ft above the predicted height');
});

test('wave 2 wl: a reading after the read time, a stale last reading, a later retrieval, another station or datum are stated, never a number', () => {
  const at = gaugeOf(G, TIDES, '2026-12-12T17:30:00Z', '2026-12-12T18:06:00Z');
  assert.equal(at.tides.length, 2, 'read as of the retrieval (later than the as-of): both tides');
  assert.equal(at.after_as_of, true);
  assert.equal(gaugeReadAt(G, '2026-12-12T17:30:00Z'), '2026-12-12T18:06:00Z');
  assert.equal(gaugeReadAt(G, AS_OF), AS_OF);
  const early = gaugeOf({...G, retrieved_at: '2026-12-12T16:50:00Z'}, TIDES, '2026-12-12T16:55:00Z');
  assert.deepEqual(early.tides.map(t => t.predicted_at), ['2026-12-12T10:30:00Z'], 'the 17:00 reading is after the read time, so the 16:45 low is not bracketed');
  const none = gaugeOf(G, TIDES, '2026-12-12T18:05:59Z');
  assert.deepEqual([none.said, none.tides], ['no NOAA\'s Port San Luis tide gauge (9412110) reading was retrieved by this replay\'s time', []]);
  const stale = gaugeOf(G, TIDES, '2026-12-13T00:00:01Z');
  assert.deepEqual([stale.said, stale.tides], ['NOAA\'s Port San Luis tide gauge (9412110): its last reading (Sat, Dec 12, 10:00 AM) was older than its 6 h limit when read', []]);
  assert.equal(gaugeOf(G, TIDES, '2026-12-13T00:00:00Z').tides.length, 2, 'exactly at the limit: read');
  for (const [g, t] of [[{...G, station: '9412111'}, TIDES], [{...G, datum: 'NAVD'}, TIDES], [G, {...TIDES, datum: undefined}]]) {
    const x = gaugeOf(g, t, AS_OF);
    assert.deepEqual([x.tides, /so they are not read$/.test(x.said)], [[], true], JSON.stringify([g.station, g.datum, t.datum]));
  }
  const empty = gaugeOf({...G, obs: OBS.filter(o => Date.parse(o.t) > Date.parse('2026-12-12T17:00:00Z'))}, TIDES, AS_OF);
  assert.deepEqual([empty.said, empty.tides], ['no predicted high or low water falls inside NOAA\'s Port San Luis tide gauge (9412110)\'s readings (Sat, Dec 12,'
    + ' 10:00 AM to Sat, Dec 12, 10:00 AM) with a reading on each side', []]);
  assert.equal(gaugeOf(undefined, TIDES, AS_OF), null, 'a day frozen without readings: no line');
});

/** Hourly readings from the pinned tides (cosine between highs and lows) raised by `up` ft, over the 24 h before the pinned as-of. */
function pinnedReadings(tides, up) {
  const ev = tides.events.map(e => ({ms: Date.parse(e.at), ft: e.ft})), end = Math.floor(Date.parse(DAY.as_of) / HOUR) * HOUR;
  const at = ms => { const i = ev.findIndex(e => e.ms > ms), a = ev[i - 1], b = ev[i]; return a.ft + (b.ft - a.ft) * (1 - Math.cos(Math.PI * (ms - a.ms) / (b.ms - a.ms))) / 2; };
  return Array.from({length: 24}, (_, k) => end - (23 - k) * HOUR).map(ms => ({t: iso(ms), ft: Math.round((at(ms) + up) * 1000) / 1000}));
}
const asks = SPOT_PLACES.flatMap(p => (p.kind === 'launch' ? [[p, undefined, undefined], [p, 'kayak', undefined]] : (p.fish ?? []).map(t => [p, undefined, t])));
const all = async () => Promise.all(asks.map(async ([p, mode, target]) => (await fishBrainSpotCard(null, NOW, p.id, mode, target ? {target} : undefined)).answers[0]));

test('wave 2 wl: every answer on a day with gauge readings carries gauge; nothing else moves; the pinned day has none', async () => {
  const before = await all();
  assert.ok(before.every(a => !('gauge' in a)), 'the pinned 12-10 day has no gauge readings');
  const r = replay1210();
  // The freezer's own output (from a feed carrying the readings newest first, as CO-OPS lists them reversed here) is what
  // the card reads.
  const water_level = freezeGauge({sources: {'water-level': feedLevel({}, {observations: pinnedReadings(r.tides, 0.7).reverse()
    .map(o => ({time: o.t, height_ft: o.ft, quality: 'p'}))})}});
  assert.equal(water_level.obs.length, 24);
  useReplay({...r, day: {...r.day, water_level}});
  try {
    const after = await all();
    assert.deepEqual(after.map(({gauge: _g, ...a}) => a), before, 'advice only: decisions, reasons and windows unchanged');
    assert.ok(after.every(a => a.gauge && a.gauge.said === after[0].gauge.said), 'one station for the region: the same line on every answer');
    const g = after[0].gauge;
    assert.deepEqual(g.tides.map(t => [t.type, t.predicted_at]), [['L', '2026-12-07T23:31:00Z'], ['H', '2026-12-08T06:19:00Z'], ['L', '2026-12-08T10:12:00Z'],
      ['H', '2026-12-08T16:29:00Z']]);
    // Hourly readings sit just inside each turn of the tide, so each reads a little under 0.7 ft above at a high and a
    // little over at a low.
    assert.ok(g.tides.every(t => t.diff_ft >= 0.6 && t.diff_ft <= 0.8 && (t.type === 'H' ? t.diff_ft <= 0.7 : t.diff_ft >= 0.7)), JSON.stringify(g.tides));
    assert.match(g.said, /^NOAA's Port San Luis tide gauge \(9412110\) read 0\.7 to 0\.8 ft above the predicted height at each of the 4 high and low waters/);
  } finally { useReplay(replay1210()); }
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-gauge-')), 'ask.mjs');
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

test('wave 2 wl: the admin card shows the gauge line in the advice block, each tide, product and retrieval in Details', async () => {
  const m = await loadUi();
  const r = replay1210();
  useReplay({...r, day: {...r.day, water_level: {...G, retrieved_at: DAY.as_of, obs: pinnedReadings(r.tides, 0.7)}}});
  try {
    const card = a => split(m.render(m.h(m.AnswerCard, {answer: a, day: '2026-12-10'})));
    const [advice, details, first] = card((await fishBrainSpotCard(null, NOW, 'cayucos-beach')).answers[0]);
    assert.doesNotMatch(first, /Tide gauge:/);
    assert.match(advice, /Tide gauge: NOAA's Port San Luis tide gauge \(9412110\) read 0\.7 to 0\.8 ft above the predicted height at each of the 4 high and low waters predicted from Mon, Dec 7, 3:31 PM to Tue, Dec 8, 8:29 AM .* those predictions\./);
    assert.match(details, /Tide gauge \(measured\) low water predicted 2026-12-07T23:31:00Z at -0\.586 ft, read 0\.\d+ ft at 2026-12-0[78]T\d\d:00:00Z \(\+0\.\d+ ft\); high water predicted 2026-12-08T06:19:00Z/);
    assert.match(details, /NOAA 9412110 observed water level, station 9412110, ft above MLLW, preliminary \(https:\/\/example\.test\/wl\), retrieved 2026-12-08T19:47:28Z/);
  } finally { useReplay(replay1210()); }
  const [plain] = split(m.render(m.h(m.AnswerCard, {answer: (await fishBrainSpotCard(null, NOW, 'cayucos-beach')).answers[0], day: '2026-12-10'})));
  assert.doesNotMatch(plain, /Tide gauge:/, 'no gauge readings in the day: no line');
});
