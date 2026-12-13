// Fish Brain wave 2 cw (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice cw): what the NWS forecaster wrote for a
// launch trip's waters. Contracts: (1) the day freeze keeps the daily feed's coastal waters forecast for PZZ645 only when
// it is ok and its zone matches, every period with a name, times and text; its retrieval never moves the as-of (the
// evaluator's boundary); a feed without it freezes exactly as before; (2) marineOf shows the periods overlapping the trip's
// free time with the issue time and the zone's headlines, and names each of the angler's own limits the forecast's
// numbers go over; a forecast issued or retrieved after the as-of, expired by it, or not reaching the free time is a stated
// unknown, never a reading, and any part of the free time no period covers is named as unknown, the limits judged only
// where it covers, the zone's headlines kept; (3) every boat and kayak answer on a day frozen with it carries `marine`, beaches and piers
// none, and nothing else in any answer moves (the pinned 12-10 replay has none); every launch's fishing areas lie inside
// the zone's 10 NM; (4) the admin card shows the line first and the product in Details. Offline.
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
const {freezeDay, cwfOf, CWF_ZONES} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {marineOf} = await import('../server/advisor/fish-brain-marine.ts');
const {fishBrainSpotCard, SPOT_PLACES, SPOT_PRESETS, LAUNCH_CWF_ZONE} = await import('../server/advisor/fish-brain-spot-card.ts');
const {useReplay} = await import('../server/advisor/fish-brain-week.ts');
const NOW = Date.parse('2026-12-10T16:00:00Z');
const DAY = replay1210().day;

/** A test forecast for the pinned day (Thursday 10 December; its as-of 2026-12-08T19:47:28Z), issued before that as-of. */
const period = (name, start, end, text, wind, gust, seas) => ({name, start, end, text, wind_kt: wind, gust_kt: gust, seas_ft: seas});
const ZONE = {zone: 'PZZ645', zone_name: 'Point Piedras Blancas to Point Sal westward out to 10 NM', office: 'KLOX',
  url: 'https://tgftp.nws.noaa.gov/test/pzz645.txt', issued_at: '2026-12-08T15:00:00Z', expires_at: '2026-12-08T23:00:00Z',
  retrieved_at: '2026-12-08T19:47:28Z', headlines: [],
  periods: [period('WED NIGHT', '2026-12-10T02:00:00Z', '2026-12-10T14:00:00Z', 'NW wind 10 to 15 kt. Seas 5 to 6 ft.', [10, 15], null, [5, 6]),
    period('THU', '2026-12-10T14:00:00Z', '2026-12-11T02:00:00Z', 'W wind 5 to 10 kt. Seas 3 to 5 ft. Wave Detail: W 4 ft at 13 seconds.', [5, 10], null, [3, 5])]};
const CWF = {PZZ645: ZONE};
const AS_OF = DAY.as_of;
const SKIFF = {start: '06:30', end: '10:30'};

/** The two published feeds for the pinned day (as test_fish_brain_water.mjs), `cwf` added to the daily feed when given. */
function feedsOf(day, cwf = null) {
  const pts = Object.entries(day.points), at = day.as_of;
  const waves = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)}}));
  const winds = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wind_speed_10m: p.hours.map(h => h.wind_kt),
    wind_gusts_10m: p.hours.map(h => h.gust_kt), wind_direction_10m: p.hours.map(h => h.wind_from)}}));
  const runs = s => ({last_run_initialisation_time: Date.parse(s) / 1000});
  const intel = {region_id: day.region_id, generated_at: at, forecast: {requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]),
    models: {gfs_global: {meta: runs(day.models.wind.run), data: winds}, ncep_gfswave016: {meta: runs(day.models.waves.run), data: waves}}}};
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const far = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [far]}}}, ...(cwf ? {'coastal-forecast-PZZ645': cwf} : {})}};
  return {intelText: JSON.stringify(intel), dailyText: JSON.stringify(daily), date: day.date};
}
/** The feed's shape of the test forecast (sources.coastal-forecast-PZZ645), with a period the freeze must leave out. */
const feedCwf = (over = {}, data = {}) => ({status: 'ok', url: ZONE.url, checked_at: AS_OF, data_retrieved_at: AS_OF, ...over,
  data: {zone: 'PZZ645', zone_name: ZONE.zone_name, office: 'KLOX', issued_at: ZONE.issued_at, expires_at: ZONE.expires_at,
    headlines: ['SMALL CRAFT ADVISORY IN EFFECT THROUGH SATURDAY EVENING', ' '],
    periods: [...ZONE.periods.map(p => ({name: p.name, start: p.start, end: p.end, text: ` ${p.text} `, wind_kt_min: p.wind_kt[0], wind_kt_max: p.wind_kt[1],
      gust_kt: p.gust_kt, seas_ft_min: p.seas_ft[0], seas_ft_max: p.seas_ft[1]})), {name: 'THU NIGHT', start: 'later', end: '2026-12-11T14:00:00Z', text: 'x'}],
    ...data}});

test('wave 2 cw: the day freeze keeps the PZZ645 forecast as issued, and nothing without it', () => {
  assert.deepEqual(CWF_ZONES, ['PZZ645']);
  const kept = cwfOf(JSON.parse(feedsOf(DAY, feedCwf()).dailyText));
  assert.deepEqual(kept, {PZZ645: {...ZONE, headlines: ['SMALL CRAFT ADVISORY IN EFFECT THROUGH SATURDAY EVENING']}},
    'texts trimmed, blank headlines and a period without a valid start left out');
  for (const [over, data] of [[{status: 'stale'}, {}], [{}, {zone: 'PZZ670'}], [{}, {issued_at: null}], [{}, {periods: [{name: 'THU', text: 'x'}]}]])
    assert.equal(cwfOf({sources: {'coastal-forecast-PZZ645': feedCwf(over, data)}}), null, JSON.stringify([over, data]));
  assert.equal(cwfOf({sources: {}}), null);
  const wet = freezeDay(feedsOf(DAY, feedCwf())), dry = freezeDay(feedsOf(DAY));
  assert.match(wet.method, / Coastal waters: cwf is the daily feed's NWS coastal waters forecast text for PZZ645 as issued .* not the surf\.$/);
  assert.equal('cwf' in dry, false);
  assert.doesNotMatch(dry.method, /Coastal waters:/);
  const strip = d => ({...d, method: '', cwf: undefined, sources: {...d.sources, daily: {...d.sources.daily, sha256: ''}}});
  assert.deepEqual(strip(wet), strip(dry), 'the forecast (and the input it came in) is the only difference');
  const later = '2026-12-12T01:00:00Z';
  const late = freezeDay(feedsOf(DAY, feedCwf({data_retrieved_at: later})));
  assert.equal(late.as_of, dry.as_of, 'a later retrieval never moves the evaluator\'s as-of');
  assert.equal(late.cwf.PZZ645.retrieved_at, later, 'it is kept, and marineOf reads it as after the as-of');
  const fromFreeze = marineOf(wet.cwf, 'PZZ645', wet.as_of, wet.date, SKIFF, {gust_kt: 10, seas_ft: 4});
  assert.equal(fromFreeze.said, marineOf({PZZ645: {...ZONE, headlines: kept.PZZ645.headlines}}, 'PZZ645', AS_OF, DAY.date, SKIFF, {gust_kt: 10, seas_ft: 4}).said,
    'the freeze output read through marineOf: the same line as the fixture');
  assert.match(fromFreeze.said, /Small Craft Advisory in effect through Saturday evening\. Over your limits: seas up to 5 ft \(your limit 4 ft\)$/);
  assert.equal(marineOf(late.cwf, 'PZZ645', late.as_of, late.date, SKIFF, {}).said, 'No NWS coastal waters forecast was read by this replay\'s time');
});

test('wave 2 cw: marineOf shows the periods in the free time with the issue time, headlines and the limits passed', () => {
  const skiff = marineOf(CWF, 'PZZ645', AS_OF, '2026-12-10', SKIFF, {gust_kt: 10, seas_ft: 8});
  assert.equal(skiff.said, 'NWS coastal waters forecast for Thursday (issued 7:00 a.m. Dec 8): W wind 5 to 10 kt. Seas 3 to 5 ft. Wave Detail: W 4 ft at 13 seconds');
  assert.deepEqual(skiff.over, [], 'wind 10 kt is not over a 10 kt gust limit; seas 5 ft under 8 ft');
  assert.deepEqual([skiff.zone, skiff.product, skiff.source, skiff.issued_at],
    ['PZZ645', 'NWS coastal waters forecast, PZZ645 Point Piedras Blancas to Point Sal westward out to 10 NM, issued 7:00 a.m. Dec 8', ZONE.url, ZONE.issued_at]);
  const kayak = marineOf(CWF, 'PZZ645', AS_OF, '2026-12-10', {start: '07:00', end: '12:00'}, {wind_kt: 8, seas_ft: 4});
  assert.match(kayak.said, /seconds\. Over your limits: wind up to 10 kt \(your limit 8 kt\); seas up to 5 ft \(your limit 4 ft\)$/);
  const early = marineOf(CWF, 'PZZ645', AS_OF, '2026-12-10', {start: '05:00', end: '07:00'}, {gust_kt: 12, seas_ft: 8});
  assert.match(early.said, /^NWS coastal waters forecast for Wednesday night and Thursday \(issued 7:00 a\.m\. Dec 8\): NW wind 10 to 15 kt\. Seas 5 to 6 ft\. W wind 5/,
    'a free time across the 6 a.m. period change reads both periods, in order');
  assert.deepEqual(early.over, ['wind up to 15 kt (your gust limit 12 kt)'], 'no gust given: sustained wind over the gust limit still counts');
  assert.deepEqual(marineOf({PZZ645: {...ZONE, periods: [...ZONE.periods].reverse()}}, 'PZZ645', AS_OF, '2026-12-10', {start: '05:00', end: '07:00'}, {gust_kt: 12, seas_ft: 8}), early,
    'periods stored in the other order: the same line');
  const gusty = {PZZ645: {...ZONE, headlines: ['...GALE WARNING REMAINS IN EFFECT THROUGH THURSDAY MORNING...'],
    periods: [{...ZONE.periods[1], gust_kt: 25, text: 'Seas 9 ft'}, ZONE.periods[0]]}};
  assert.equal(marineOf(gusty, 'PZZ645', AS_OF, '2026-12-10', SKIFF, {gust_kt: 20, seas_ft: 8}).said,
    'NWS coastal waters forecast for Thursday (issued 7:00 a.m. Dec 8): Seas 9 ft. Gale Warning remains in effect through Thursday morning. Over your limits: gusts to 25 kt (your gust limit 20 kt)',
    'a text without a full stop gets one; the product name keeps its capitals; seas 5 ft (the parsed number) under 8 ft');
  assert.equal(marineOf(CWF, 'PZZ645', AS_OF, '2026-12-10', SKIFF, {}).over.length, 0, 'no limits: nothing is over');
  assert.deepEqual(marineOf(CWF, 'PZZ645', AS_OF, '2026-12-10', SKIFF, {wind_kt: 10, seas_ft: 5}).over, [], 'equal to a limit is not over it');
  const dst = {PZZ645: {...ZONE, issued_at: '2026-03-07T12:00:00Z', retrieved_at: '2026-03-07T12:00:00Z', expires_at: null,
    periods: [period('SUN', '2026-03-08T13:00:00Z', '2026-03-08T13:30:00Z', 'A.', [1, 1], null, [1, 1]),
      period('SUN AFTERNOON', '2026-03-08T17:30:00Z', '2026-03-09T01:00:00Z', 'B.', [1, 1], null, [1, 1])]}};
  assert.equal(marineOf(dst, 'PZZ645', '2026-03-07T13:00:00Z', '2026-03-08', SKIFF, {}).said.includes('Sunday ('), false,
    'on the spring-forward day 06:30-10:30 is 13:30-17:30 UTC, so neither edge period overlaps');
  assert.match(marineOf(dst, 'PZZ645', '2026-03-07T13:00:00Z', '2026-03-08', {start: '06:00', end: '07:00'}, {}).said,
    /for Sunday \(issued 4:00 a\.m\. Mar 7\): A\. It does not cover 6:30 a\.m\. to 7:00 a\.m\. of your free time, so that part is unknown$/,
    'A runs 6:00-6:30 a.m. PDT: the rest of the hour is unknown');
});

test('wave 2 cw: a forecast from the replay\'s future, expired, or not reaching the free time is an unknown, never a reading', () => {
  const said = (cwf, asOf = AS_OF, avail = SKIFF) => marineOf(cwf, 'PZZ645', asOf, '2026-12-10', avail, {gust_kt: 1, seas_ft: 1});
  const unknown = (m, text) => { assert.equal(m.said, text); assert.deepEqual(m.over, [], 'no limit judged on an unknown'); };
  const notRead = 'No NWS coastal waters forecast was read by this replay\'s time';
  unknown(said({PZZ645: {...ZONE, issued_at: '2026-12-08T19:47:29Z'}}), notRead);
  unknown(said({PZZ645: {...ZONE, retrieved_at: '2026-12-08T19:47:29Z'}}), notRead);
  assert.equal(said({PZZ645: {...ZONE, retrieved_at: '2026-12-08T19:47:29Z'}}).issued_at, null);
  unknown(said({PZZ645: {...ZONE, retrieved_at: null}}), notRead);
  assert.ok(said(CWF).over.length, 'retrieved exactly at the as-of: a reading');
  unknown(said(CWF, '2026-12-08T23:00:00Z'), 'The NWS coastal waters forecast read (issued 7:00 a.m. Dec 8) had expired by this replay\'s time');
  assert.ok(said(CWF, '2026-12-08T22:59:59Z').over.length, '1 s before it expires: a reading');
  unknown(said(CWF, AS_OF, {start: '18:30', end: '20:00'}), 'The NWS coastal waters forecast read (issued 7:00 a.m. Dec 8) does not cover your free time, so it is unknown');
  unknown(said({PZZ645: {...ZONE, headlines: ['GALE WARNING IN EFFECT THROUGH THURSDAY EVENING']}}, AS_OF, {start: '18:30', end: '20:00'}),
    'The NWS coastal waters forecast read (issued 7:00 a.m. Dec 8) does not cover your free time, so it is unknown. Gale Warning in effect through Thursday evening');
  assert.equal(said(undefined), null, 'a day frozen without the forecast: no line');
  assert.equal(marineOf(CWF, 'PZZ670', AS_OF, '2026-12-10', SKIFF, {}), null, 'another zone: no line');
});

test('wave 2 cw: a free time the periods cover only in part names the uncovered stretch and judges limits only where covered', () => {
  const at = (cwf, avail, limits = {gust_kt: 8, seas_ft: 4}) => marineOf(cwf, 'PZZ645', AS_OF, '2026-12-10', avail, limits);
  const thu = 'NWS coastal waters forecast for Thursday (issued 7:00 a.m. Dec 8): W wind 5 to 10 kt. Seas 3 to 5 ft. Wave Detail: W 4 ft at 13 seconds.';
  const end = at(CWF, {start: '16:30', end: '20:00'});
  assert.equal(end.said, `${thu} It does not cover 6:00 p.m. to 8:00 p.m. of your free time, so that part is unknown. Over your limits where it covers: wind up to 10 kt (your gust limit 8 kt); seas up to 5 ft (your limit 4 ft)`,
    'Thursday ends at 6 p.m.: the last two hours are named as unknown');
  assert.deepEqual(end.over, ['wind up to 10 kt (your gust limit 8 kt)', 'seas up to 5 ft (your limit 4 ft)']);
  const thuOnly = {PZZ645: {...ZONE, headlines: ['SMALL CRAFT ADVISORY IN EFFECT THROUGH SATURDAY EVENING'], periods: [ZONE.periods[1]]}};
  assert.equal(at(thuOnly, {start: '05:00', end: '07:00'}, {}).said,
    `${thu} It does not cover 5:00 a.m. to 6:00 a.m. of your free time, so that part is unknown. Small Craft Advisory in effect through Saturday evening`,
    'the first period starts at 6 a.m.: the first hour is unknown; the headline kept');
  const morning = period('THU MORNING', '2026-12-10T14:00:00Z', '2026-12-10T18:00:00Z', 'Seas 3 ft.', [5, 5], null, [3, 3]);
  const afternoon = period('THU AFTERNOON', '2026-12-10T20:00:00Z', '2026-12-11T02:00:00Z', 'Seas 6 ft.', [5, 5], null, [6, 6]);
  const holed = {PZZ645: {...ZONE, periods: [afternoon, ZONE.periods[0], morning]}};
  assert.equal(at(holed, {start: '08:00', end: '14:00'}, {seas_ft: 4}).said,
    'NWS coastal waters forecast for Thursday morning and Thursday afternoon (issued 7:00 a.m. Dec 8): Seas 3 ft. Seas 6 ft. It does not cover 10:00 a.m. to 12:00 p.m. of your free time, so that part is unknown. Over your limits where it covers: seas up to 6 ft (your limit 4 ft)',
    'a period missing inside the free time: only that stretch is unknown');
  assert.match(at(holed, {start: '05:00', end: '23:00'}, {}).said, /It does not cover 10:00 a\.m\. to 12:00 p\.m\. or 6:00 p\.m\. to 11:00 p\.m\. of your free time, so that part is unknown$/,
    'two stretches, in order');
  assert.doesNotMatch(at(holed, {start: '07:00', end: '10:00'}, {}).said, /does not cover/, 'ending exactly at a period end: fully covered');
  assert.match(at(holed, {start: '07:00', end: '10:01'}, {}).said, /It does not cover 10:00 a\.m\. to 10:01 a\.m\. of your free time/, 'one minute past it: named');
  assert.doesNotMatch(at(holed, {start: '12:00', end: '13:00'}, {}).said, /does not cover/, 'starting exactly at a period start: fully covered');
  assert.match(at(holed, {start: '11:59', end: '13:00'}, {}).said, /It does not cover 11:59 a\.m\. to 12:00 p\.m\. of your free time/, 'one minute before it: named');
  const overlapping = {PZZ645: {...ZONE, periods: [ZONE.periods[0], {...morning, start: '2026-12-10T13:00:00Z'}, ZONE.periods[1]]}};
  assert.doesNotMatch(at(overlapping, {start: '05:00', end: '17:00'}, {}).said, /does not cover/, 'overlapping periods leave no gap');
  const frozen = cwfOf(JSON.parse(feedsOf(DAY, feedCwf({}, {periods: feedCwf().data.periods.map((p, i) => (i === 1 ? {...p, start: 'later'} : p))})).dailyText));
  assert.equal(frozen.PZZ645.periods.length, 1, 'the freeze leaves out the Thursday period with no valid start');
  assert.match(at(frozen, {start: '05:00', end: '07:00'}, {seas_ft: 5}).said,
    /^NWS coastal waters forecast for Wednesday night \(issued 7:00 a\.m\. Dec 8\): NW wind 10 to 15 kt\. Seas 5 to 6 ft\. It does not cover 6:00 a\.m\. to 7:00 a\.m\. of your free time, so that part is unknown\. Small Craft Advisory in effect through Saturday evening\. Over your limits where it covers: seas up to 6 ft \(your limit 5 ft\)$/,
    'the freeze output with a dropped period read through marineOf: the hole is named');
});

const asks = SPOT_PLACES.flatMap(p => (p.kind === 'launch' ? [[p, undefined, undefined], [p, 'kayak', undefined]] : (p.fish ?? []).map(t => [p, undefined, t])));
const all = async () => [...(await fishBrainSpotCard(null, NOW)).answers,
  ...await Promise.all(asks.map(async ([p, mode, target]) => (await fishBrainSpotCard(null, NOW, p.id, mode, target ? {target} : undefined)).answers[0]))];

test('wave 2 cw: every boat and kayak answer on a day with the forecast carries it; beaches and piers none; nothing else moves', async () => {
  const before = await all();
  assert.ok(before.every(a => !('marine' in a)), 'the pinned 12-10 day has no forecast');
  useReplay({...replay1210(), day: {...replay1210().day, cwf: CWF}});
  try {
    const after = await all();
    const launch = after.filter(a => a.request.mode === 'boat' || a.request.mode === 'kayak');
    assert.ok(launch.length >= 6, 'the two presets and both launches by skiff and kayak');
    assert.ok(launch.every(a => /^NWS coastal waters forecast for Thursday \(issued 7:00 a\.m\. Dec 8\): W wind 5 to 10 kt\./.test(a.marine.said)), 'each launch answer reads it');
    assert.ok(after.filter(a => a.request.mode === 'shore' || a.request.mode === 'pier').every(a => !('marine' in a)), 'no beach or pier carries it');
    assert.deepEqual(after.map(({marine: _m, ...a}) => a), before, 'advice only: decisions, reasons and windows unchanged');
    const kayak = launch.find(a => a.request.mode === 'kayak');
    assert.deepEqual(kayak.marine.over, ['seas up to 5 ft (your limit 4 ft)'], 'the kayak preset\'s own 4 ft limit');
  } finally { useReplay(replay1210()); }
  const short = {PZZ645: {...ZONE, periods: [ZONE.periods[0], {...ZONE.periods[1], end: '2026-12-10T16:00:00Z'}]}};
  useReplay({...replay1210(), day: {...replay1210().day, cwf: short}});
  try {
    const after = await all(), launch = after.filter(a => a.request.mode === 'boat' || a.request.mode === 'kayak');
    const kayak = launch.find(a => a.request.mode === 'kayak' && a.request.available.end === '12:00');
    assert.match(kayak.marine.said, /It does not cover 8:00 a\.m\. to 12:00 p\.m\. of your free time, so that part is unknown\. Over your limits where it covers: seas up to 5 ft/,
      'through the spot card: the kayak preset (7 a.m.-12 p.m.) on a forecast ending at 8 a.m.');
    assert.ok(launch.every(a => /does not cover/.test(a.marine.said)), 'every launch preset runs past 8 a.m.');
    assert.deepEqual(after.map(({marine: _m, ...a}) => a), before, 'still advice only with a hole');
  } finally { useReplay(replay1210()); }
});

test('wave 2 cw: every launch fishing area lies inside PZZ645\'s 10 NM (within 10 NM of a shore point of the index)', () => {
  assert.equal(LAUNCH_CWF_ZONE, 'PZZ645');
  const km = (a, b) => Math.hypot((a[0] - b[0]) * 111.32 * Math.cos((a[1] + b[1]) / 2 * Math.PI / 180), (a[1] - b[1]) * 110.54);
  const shore = [...INDEX.shore.flatMap(s => s.ends ?? []), ...(INDEX.pier ?? []).map(p => p.centre)];
  const far = INDEX.sea.filter(c => Math.min(...shore.map(p => km(p, c.centre))) > 18.52).map(c => c.id ?? c.launch);
  assert.deepEqual(far, [], 'a shore point is on the coast, so this bounds the distance to the coastline');
  assert.ok(INDEX.sea.every(c => c.centre[1] < 35.67 && c.centre[1] > 34.9), 'between Point Piedras Blancas and Point Sal');
});

test('wave 2 cw: the served day carries the feed forecast, read and in force at its own as-of', async () => {
  const z = SERVED.cwf.PZZ645, at = Date.parse(SERVED.as_of);
  assert.ok(Date.parse(z.issued_at) <= at && Date.parse(z.retrieved_at) <= at && Date.parse(z.expires_at) > at);
  assert.ok(z.periods.length > 0 && z.periods.every(p => p.text && Date.parse(p.end) > Date.parse(p.start)));
  useReplay({day: SERVED, week: read('../catalog/advisor/fish-brain-week.json'), surf: read('../catalog/advisor/fish-brain-surf.json'),
    beach_alerts: read('../catalog/advisor/fish-brain-beach-alerts.json'), tides: read('../catalog/advisor/fish-brain-tides.json')});
  // Expected from the served data itself (the day is re-frozen often): the periods over the kayak preset's free time on the
  // served date, their top wind and seas against the preset's own limits.
  const kayak = SPOT_PRESETS.find(p => p.id === 'psl-kayak').request;
  const hhmm = new Intl.DateTimeFormat('en-GB', {timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
  const wall = t => ['-08:00', '-07:00'].map(o => Date.parse(`${SERVED.date}T${t}:00${o}`)).find(ms => hhmm.format(ms) === t);
  const s = wall(kayak.available.start), e = wall(kayak.available.end);
  const cover = z.periods.filter(p => Date.parse(p.start) < e && Date.parse(p.end) > s);
  assert.ok(cover.length > 0 && Math.min(...cover.map(p => Date.parse(p.start))) <= s && Math.max(...cover.map(p => Date.parse(p.end))) >= e,
    'the served forecast covers the whole kayak free time');
  const weekday = new Date(`${SERVED.date}T12:00:00Z`).toLocaleDateString('en-US', {weekday: 'long', timeZone: 'UTC'});
  assert.ok(cover.some(p => p.name.includes(weekday.slice(0, 3).toUpperCase())), 'a period is named for the served date');
  const top = xs => Math.max(...xs.filter(x => x !== null && x !== undefined));
  const wind = top(cover.map(p => p.wind_kt[1] ?? p.wind_kt[0])), seas = top(cover.map(p => p.seas_ft[1] ?? p.seas_ft[0]));
  const over = [...(wind > kayak.max_wind_kt ? [`wind up to ${wind} kt (your limit ${kayak.max_wind_kt} kt)`] : []),
    ...(seas > kayak.max_wave_ft ? [`seas up to ${seas} ft (your limit ${kayak.max_wave_ft} ft)`] : [])];
  try {
    const a = (await fishBrainSpotCard(null, NOW, 'port-san-luis-launch', 'kayak')).answers[0];
    assert.ok(a.marine.said.startsWith('NWS coastal waters forecast for ') && a.marine.said.includes(weekday), a.marine.said);
    for (const p of cover) assert.ok(a.marine.said.includes(p.text.replace(/\s*\.?\s*$/, '')), p.text);
    for (const h of z.headlines) assert.ok(a.marine.said.toLowerCase().includes(h.trim().replace(/^[.\s]+|[.\s]+$/g, '').toLowerCase()), h);
    assert.deepEqual(a.marine.over, over);
    assert.ok(over.length ? a.marine.said.endsWith(`Over your limits: ${over.join('; ')}`) : !a.marine.said.includes('Over your limits'));
  } finally { useReplay(replay1210()); }
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-marine-')), 'ask.mjs');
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

test('wave 2 cw: the admin card shows the forecast line in the advice block and the product in Details', async () => {
  const m = await loadUi();
  useReplay({...replay1210(), day: {...replay1210().day, cwf: CWF}});
  try {
    const [advice, details, first] = split(m.render(m.h(m.AnswerCard, {answer: (await fishBrainSpotCard(null, NOW, 'port-san-luis-launch', 'kayak')).answers[0], day: '2026-12-10'})));
    assert.doesNotMatch(first, /NWS coastal waters forecast for/);
    assert.match(advice, /NWS coastal waters forecast for Thursday \(issued 7:00 a\.m\. Dec 8\): W wind 5 to 10 kt\. .* Over your limits: seas up to 5 ft \(your limit 4 ft\)\./);
    assert.match(details, /Coastal waters NWS coastal waters forecast, PZZ645 Point Piedras Blancas to Point Sal westward out to 10 NM, issued 7:00 a\.m\. Dec 8 \(https:\/\/tgftp\.nws\.noaa\.gov\/test\/pzz645\.txt\)/);
  } finally { useReplay(replay1210()); }
  const [plain] = split(m.render(m.h(m.AnswerCard, {answer: (await fishBrainSpotCard(null, NOW, 'port-san-luis-launch')).answers[0], day: '2026-12-10'})));
  assert.doesNotMatch(plain, /coastal waters/i, 'no forecast in the day: no line');
});
