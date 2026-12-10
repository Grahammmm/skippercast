// Fish Brain wave 2 slice e5 (AGE-2378): Port San Luis is open to south and southeast weather (catalog/advisor/
// fish-brain-launches.json `exposure`; server/advisor/fish-brain-harbor.ts; the boat and kayak search in
// server/advisor/fish-brain-spot.ts). Contracts: (1) the record quotes its sources and has its own review time; the card
// hands the evaluator only the fields it reads; Morro Bay has none; (2) sustained wind from the open sector at or above the
// storm mark, or a wave train from it at or above the wave mark, over any hour of the trip is a skip by boat or kayak,
// whatever the angler's own limits, naming the hour and the source; (3) below the marks, or from outside the sector, the
// answer does not change, except that a material wave train from the open side is named as an unknown on a go; (4) fails
// closed: a record reviewed after the replay time, or an hour with no wind direction, cannot be recommended; (5) the
// pinned 12-10 replay (no south weather at Port San Luis) changes no decision or reason; (6) the served card and week card
// pass the input. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const LAUNCHES = read('../catalog/advisor/fish-brain-launches.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const {harborExposure, inSector} = await import('../server/advisor/fish-brain-harbor.ts');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const card = await import('../server/advisor/fish-brain-spot-card.ts');
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay

const PSL = 'port-san-luis-launch', MB = 'morro-bay-public-launch';
const X = LAUNCHES.launches[PSL].exposure;
const OPEN_REEF = [{species: 'rockfish', checked: '2026-11-30'}, {species: 'lingcod', checked: '2026-11-30'}];
// Limits the frozen day never reaches, so only the harbor exposure (and the reviewed entrance) decides.
const SKIFF = {mode: 'boat', launch: PSL, date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1,
  max_gust_kt: 40, max_wave_ft: 30};
const KAYAK = {mode: 'kayak', launch: PSL, date: DAY.date, available: {start: '08:00', end: '13:00'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], paddle_kt: 2.5, range_nmi: 6, max_wind_kt: 20, max_wave_ft: 9.5};
/** Replayed an hour after the exposure review (it is the latest of the launch reviews). */
const after = new Date(Date.parse(X.reviewed_at) + 3600_000).toISOString();
const run = (req, day = DAY, over = {}) => evaluateSpot(req, {index: INDEX, day, rules: OPEN_REEF, entrance: card.ENTRANCE, launch_hours: card.LAUNCH_HOURS,
  harbor: card.HARBOR, as_of: after, ...over});
/** The frozen day with Port San Luis's forecast point (avila) changed at the listed local hours (all hours when none). The
 *  base is the pinned day with every hour's forecast complete (a calm north-west wind sea added where it gives none), so
 *  only the change decides; the pinned day as frozen is tested on its own below. */
const dayWith = (fn, at = null, base = FULL) => {
  const d = structuredClone(base);
  d.points.avila.hours = d.points.avila.hours.map(h => !at || at.includes(h.t.slice(11, 16)) ? fn(structuredClone(h)) : h);
  return d;
};
const FULL = structuredClone(DAY);
for (const h of FULL.points.avila.hours) if (!h.parts.some(p => p.kind === 'wind sea')) h.parts.push({kind: 'wind sea', ft: 0.5, s: 4, from: 300});
const southWind = kt => h => ({...h, wind_from: 180, wind_kt: kt});
const southSwell = ft => h => ({...h, wave_ft: Math.max(h.wave_ft, ft), parts: [...h.parts, {kind: 'secondary swell', ft, s: 13, from: 195}]});

const {freezeDay} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
/** One protected area far from every place, so the closure screen clears them all. */
const FAR_MPA = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
const TRAINS = {'swell': 'swell_wave', 'secondary swell': 'secondary_swell_wave', 'wind sea': 'wind_wave'};
/** The two published feeds (intelligence and daily, as the day freeze reads them) that carry `day`'s forecast hours, issued
 *  and checked at `at`, with `edit(hourly, j, point)` changing a point's GFS-Wave arrays first. */
function feedsOf(day, at, edit) {
  const pts = Object.entries(day.points);
  const waves = pts.map(([name, p]) => {
    const hourly = {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)};
    for (const [kind, k] of Object.entries(TRAINS)) {
      const part = h => h.parts.find(x => x.kind === kind) ?? null;
      hourly[`${k}_height`] = p.hours.map(h => part(h)?.ft ?? null);
      hourly[`${k}_period`] = p.hours.map(h => part(h)?.s ?? null);
      hourly[`${k}_direction`] = p.hours.map(h => part(h)?.from ?? null);
    }
    p.hours.forEach((h, j) => edit(hourly, j, name));
    return {hourly};
  });
  const winds = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wind_speed_10m: p.hours.map(h => h.wind_kt),
    wind_gusts_10m: p.hours.map(h => h.gust_kt), wind_direction_10m: p.hours.map(h => h.wind_from)}}));
  const runs = s => ({last_run_initialisation_time: Date.parse(s) / 1000});
  const intel = {region_id: day.region_id, generated_at: at, forecast: {requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]),
    models: {gfs_global: {meta: runs(day.models.wind.run), data: winds}, ncep_gfswave016: {meta: runs(day.models.waves.run), data: waves}}}};
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [FAR_MPA]}}}}};
  return {intelText: JSON.stringify(intel), dailyText: JSON.stringify(daily), date: day.date};
}
/** At avila: 9 ft total seas with a 6 ft wind sea from `from` (null: the feed gives its height but not its direction). */
const windSea6 = from => (hourly, j, point) => {
  if (point !== 'avila') return;
  hourly.wave_height[j] = 9; hourly.wind_wave_height[j] = 6; hourly.wind_wave_period[j] = 5; hourly.wind_wave_direction[j] = from;
};

test('the record quotes its sources, has its own review time, and the card passes only what the evaluator reads', () => {
  assert.equal(LAUNCHES.version, 'fb-launches-v2');
  assert.ok(Date.parse(X.reviewed_at) > Date.parse(LAUNCHES.reviewed_at), 'reviewed after the entrance and hours');
  assert.deepEqual(X.open_from_deg, [112.5, 202.5]);
  assert.deepEqual([X.storm_wind_kt, X.storm_wave_ft], [13, 8]);
  assert.ok(X.basis.some(b => b.source === 'U.S. Coast Pilot 7, chapter 6, para (35)' && /exposed to weather from the south and\s+southeast/.test(b.text)));
  assert.ok(X.basis.some(b => /16\.410$/.test(b.source) && /15 -55 mph out of the south/.test(b.text) && /8'-10' breaking waves/.test(b.text)));
  for (const b of X.basis) assert.ok(b.text.trim() && b.source.trim() && b.url.startsWith('https://'));
  assert.deepEqual(Object.keys(card.HARBOR), [PSL], 'Morro Bay has no exposure record (its bar has its own gates)');
  assert.deepEqual(card.HARBOR[PSL], {source: X.source, reviewed_at: X.reviewed_at, open_from_deg: [112.5, 202.5], storm_wind_kt: 13, storm_wave_ft: 8,
    how_to_check: X.how_to_check});
});

test('the open sector is clockwise and inclusive, and may wrap north', () => {
  for (const d of [112.5, 135, 180, 202.5, 180 + 360, -180]) assert.ok(inSector(d, [112.5, 202.5]), String(d));
  for (const d of [112.4, 202.6, 300, 0]) assert.ok(!inSector(d, [112.5, 202.5]), String(d));
  assert.ok(inSector(10, [350, 20]) && inSector(355, [350, 20]) && !inSector(30, [350, 20]));
});

test('control: on the pinned day after the review, the skiff and the kayak go; a complete forecast names no exposure unknown', () => {
  for (const req of [SKIFF, KAYAK]) {
    const r = run(req, FULL);
    assert.equal(r.decision, 'go', `${req.mode}: ${r.reasons.join(' | ')}`);
    assert.ok(!r.unknowns.some(u => u.id === 'harbor_exposure'), req.mode);
    assert.match(r.data.harbor_exposure, /^open-harbor exposure: open from 112\.5-202\.5° true, storm marks 13 kt wind or 8 ft waves from that side \(reviewed 2026-12-10T01:55:00Z\)$/);
    // As frozen, the day gives no wind sea at avila before 17:00 (total seas about 7 ft): that train is not read as no wave.
    const asFrozen = run(req);
    assert.equal(asFrozen.decision, 'go', `${req.mode}: ${asFrozen.reasons.join(' | ')}`);
    assert.match(asFrozen.unknowns.find(u => u.id === 'harbor_exposure')?.why ?? '', /^the forecast gives no height or direction for the wind sea at \d\d:00, so a wave train up to the total seas of 7(\.\d)? ft from Port San Luis Boat Launch Facility's open side cannot be ruled out: no source publishes a safe height, so ask the Harbor Patrol on VHF 12 or the harbormaster on VHF-FM 16 before leaving$/, req.mode);
  }
});

test('storm-strength south wind over the trip is a skip by boat, whatever the angler\'s gust limit', () => {
  const r = run(SKIFF, dayWith(southWind(14), ['08:00']));
  assert.equal(r.decision, 'skip', r.reasons.join(' | '));
  assert.equal(r.reasons[0], 'sustained wind from 180° reaches 14 kt by 08:00, at or above 13 kt from the harbor\'s open side during your trip');
  assert.match(r.reasons[1], /^Port San Luis Boat Launch Facility is open to south and southeast weather: the Harbor District says southerly winter storms bring 15-55 mph winds/);
  assert.deepEqual([r.where, r.window, r.trip], [null, null, null]);
  // Unwired: the same day is a go (the gust limit of 40 kt does not stop it).
  assert.equal(run(SKIFF, dayWith(southWind(14), ['08:00']), {harbor: undefined}).decision, 'go');
});

test('the marks are inclusive and only the open side counts', () => {
  assert.equal(run(SKIFF, dayWith(southWind(13))).decision, 'skip', '13 kt is the mark');
  assert.equal(run(SKIFF, dayWith(southWind(12.9))).decision, 'go', 'under the mark');
  assert.equal(run(SKIFF, dayWith(h => ({...h, wind_from: 202.5, wind_kt: 13}))).decision, 'skip', 'the sector edge');
  assert.equal(run(SKIFF, dayWith(h => ({...h, wind_from: 100, wind_kt: 20}))).decision, 'go', 'east of the sector');
  assert.equal(run(SKIFF, dayWith(h => ({...h, wind_from: 300, wind_kt: 20}))).decision, 'go', 'the north-west the breakwater covers');
});

test('a wave train from the open side at the mark is a skip; under it a go names it as an unknown with where to ask', () => {
  const skip = run(SKIFF, dayWith(southSwell(8), ['08:00']));
  assert.equal(skip.decision, 'skip', skip.reasons.join(' | '));
  assert.equal(skip.reasons[0], 'the secondary swell from 195° reaches 8 ft (13 s) by 08:00, at or above 8 ft from the harbor\'s open side during your trip');
  const go = run(SKIFF, dayWith(southSwell(2.4), ['08:00']));
  assert.equal(go.decision, 'go', go.reasons.join(' | '));
  assert.equal(go.unknowns.find(u => u.id === 'harbor_exposure').why,
    'the secondary swell from 195° reaches 2.4 ft (13 s) by 08:00 on Port San Luis Boat Launch Facility\'s open side: no source publishes a safe height, so ask the Harbor Patrol on VHF 12 or the harbormaster on VHF-FM 16 before leaving');
  // Under a foot is not named; from the north-west it is not the open side.
  assert.ok(!run(SKIFF, dayWith(southSwell(0.9))).unknowns.some(u => u.id === 'harbor_exposure'));
  assert.ok(!run(SKIFF, dayWith(h => ({...h, parts: [...h.parts, {kind: 'secondary swell', ft: 5, s: 13, from: 290}]}))).unknowns.some(u => u.id === 'harbor_exposure'));
});

test('kayak: storm-strength south wind skips within the paddler\'s own limits', () => {
  const r = run(KAYAK, dayWith(southWind(15)));
  assert.equal(r.decision, 'skip', r.reasons.join(' | '));
  assert.match(r.reasons[0], /^sustained wind from 180° reaches 15 kt by \d\d:00, at or above 13 kt from the harbor's open side during your trip$/);
  assert.equal(r.paddle ?? null, null);
});

test('fails closed: an hour with no wind direction, or a review after the replay time, cannot be recommended', () => {
  const blind = run(SKIFF, dayWith(h => ({...h, wind_from: null})));
  assert.equal(blind.decision, 'cannot-recommend', blind.reasons.join(' | '));
  assert.match(blind.reasons[0], /^the forecast has no wind speed or direction for part of your trip, so Port San Luis Boat Launch Facility's exposure to south and southeast weather could not be checked$/);
  // Between the entrance review and the exposure review: the entrance passes, the exposure is not yet reviewed.
  const between = new Date(Date.parse(X.reviewed_at) - 60_000).toISOString();
  const early = run(SKIFF, DAY, {as_of: between});
  assert.equal(early.decision, 'cannot-recommend', early.reasons.join(' | '));
  assert.match(early.reasons[0], /open-harbor exposure review for Port San Luis Boat Launch Facility is missing or dated after the replay time/);
  // A record with no source is missing too.
  assert.equal(harborExposure({...card.HARBOR[PSL], source: ''}, DAY.points.avila.hours, Date.parse(after), 'x').status, 'missing');
});

test('the pinned replay: no south weather at Port San Luis on 12-10, so wiring the record changes no decision or reason', () => {
  for (const req of [SKIFF, {...SKIFF, max_gust_kt: 10, max_wave_ft: 8}, KAYAK, {...KAYAK, available: {start: '07:00', end: '12:00'}, max_wind_kt: 10, max_wave_ft: 4},
    {...SKIFF, launch: MB}, {...KAYAK, launch: MB}]) {
    for (const as_of of [after, undefined]) {
      const a = run(req, DAY, {as_of}), b = run(req, DAY, {as_of, harbor: undefined});
      // Only a Port San Luis go gains one unknown: the wind sea this day does not give (see the control test).
      const rest = r => r.unknowns.filter(u => u.id !== 'harbor_exposure');
      assert.deepEqual([a.decision, a.reasons, a.window, rest(a)], [b.decision, b.reasons, b.window, rest(b)], `${req.mode} ${req.launch} ${as_of}`);
      assert.equal(a.unknowns.length - rest(a).length, a.decision === 'go' && req.launch === PSL ? 1 : 0, `${req.mode} ${req.launch} ${as_of}`);
    }
  }
});

test('fails closed on a wave train the forecast does not give: at total seas of the mark it cannot be recommended', () => {
  const noWindSea = ft => h => ({...h, wave_ft: ft, parts: h.parts.filter(p => p.kind !== 'wind sea')});
  const blind = run(SKIFF, dayWith(noWindSea(8.5), ['08:00']));
  assert.equal(blind.decision, 'cannot-recommend', blind.reasons.join(' | '));
  assert.equal(blind.reasons[0], 'the forecast gives no height or direction for the wind sea at 08:00, with total seas of 8.5 ft, so a wave train of 8 ft or more from Port San Luis Boat Launch Facility\'s open side could not be ruled out');
  assert.equal(run(KAYAK, dayWith(noWindSea(8.5), ['09:00'])).decision, 'cannot-recommend', 'kayak');
  assert.equal(run(SKIFF, dayWith(noWindSea(8), ['08:00'])).decision, 'cannot-recommend', 'the mark is inclusive');
  assert.equal(run(SKIFF, dayWith(noWindSea(7.9), ['08:00'])).decision, 'go', 'under the mark');
  // The same seas with every train given, none from the open side: a go.
  assert.equal(run(SKIFF, dayWith(h => ({...h, wave_ft: 8.5}), ['08:00'])).decision, 'go');
  // Under the mark: a go that names it; under a foot of total seas: nothing to name.
  const named = run(SKIFF, dayWith(noWindSea(3), ['08:00']));
  assert.equal(named.decision, 'go', named.reasons.join(' | '));
  assert.match(named.unknowns.find(u => u.id === 'harbor_exposure').why, /^the forecast gives no height or direction for the wind sea at 08:00, so a wave train up to the total seas of 3 ft from/);
  const calm = h => ({...h, wave_ft: 0.8, parts: [{kind: 'swell', ft: 0.8, s: 12, from: 290}]});
  assert.ok(!run(SKIFF, dayWith(calm)).unknowns.some(u => u.id === 'harbor_exposure'));
  // An empty parts list is three trains not given, never no wave.
  assert.equal(run(SKIFF, dayWith(h => ({...h, wave_ft: 9, parts: []}), ['08:00'])).decision, 'cannot-recommend');
  // No total height either: missing, whatever the marks.
  const hour = {...FULL.points.avila.hours[4], wave_ft: null, parts: []};
  assert.match(harborExposure(card.HARBOR[PSL], [hour], Date.parse(after), 'x').why[0], /^the forecast gives no total wave height and no swell or secondary swell or wind sea at/);
});

test('the real path: a wind sea whose direction the feed leaves out is frozen as not given, and the skiff cannot be recommended', () => {
  // Each feed's avila hours carry 9 ft total seas with a 6 ft wind sea; only its direction differs.
  const blind = freezeDay(feedsOf(DAY, after, windSea6(null))), full = freezeDay(feedsOf(DAY, after, windSea6(300)));
  for (const h of blind.points.avila.hours) assert.deepEqual(h.parts.map(p => p.kind), ['swell', 'secondary swell'], h.t);
  for (const h of full.points.avila.hours) assert.deepEqual(h.parts.map(p => p.kind), ['swell', 'secondary swell', 'wind sea'], h.t);
  const no = run(SKIFF, blind), yes = run(SKIFF, full);
  assert.equal(no.decision, 'cannot-recommend', no.reasons.join(' | '));
  assert.match(no.reasons[0], /^the forecast gives no height or direction for the wind sea at \d\d:00, with total seas of 9 ft, so a wave train of 8 ft or more from Port San Luis Boat Launch Facility's open side could not be ruled out$/);
  assert.equal(yes.decision, 'go', yes.reasons.join(' | '));
  assert.ok(!yes.unknowns.some(u => u.id === 'harbor_exposure'));
});

test('the served cards pass the input: a Port San Luis ask carries the record', async () => {
  const c = await card.fishBrainSpotCard(null, Date.parse('2026-12-09T22:00:00Z'), PSL);
  assert.match(c.answers[0].result.data.harbor_exposure, /^open-harbor exposure: open from 112\.5-202\.5° true/);
  const mb = await card.fishBrainSpotCard(null, Date.parse('2026-12-09T22:00:00Z'), MB);
  assert.equal(mb.answers[0].result.data.harbor_exposure, undefined);
  const src = readFileSync(new URL('../server/advisor/fish-brain-week.ts', import.meta.url), 'utf8');
  assert.match(src, /harbor: HARBOR/);
  assert.match(src, /harbor: inp\.harbor/);
});
