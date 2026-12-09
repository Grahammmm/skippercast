// Fish Brain wave 2 slice (b) kayak (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md): a kayak trip from a launch through
// server/advisor/fish-brain-spot.ts evaluateBoat. Contracts: (1) a kayak paddles: its reach is a round-trip paddle against the
// angler's paddle range, and it never gets a boat range (no `trip`, no fuel); (2) NWS Small Craft Advisory strength
// (sustained wind 21 kt or more, or seas above 10 ft; S1550) vetoes a kayak whatever the angler's own limits; (3) under it the
// angler's sustained-wind and sea limits apply; (4) the launch gates are the boat's: Morro Bay's bar applies with no status
// on file, so a kayak there fails closed and says where to read it; the boat launch's hoist hours do not bind a hand launch,
// whose put-in and cold water stay unknowns; the trial answers daylight trips only; (5) the card offers the kayak as a preset, by
// ?place=<launch>&mode=kayak, and on the week. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const LAUNCHES = read('../catalog/advisor/fish-brain-launches.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const {evaluateSpot, SCA, sunAltitude} = await import('../server/advisor/fish-brain-spot.ts');
const {ENTRANCE, LAUNCH_HOURS, SPOT_PRESETS, placeRequest, isPlaceMode} = await import('../server/advisor/fish-brain-spot-card.ts');
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay
const OPEN_REEF = [{species: 'rockfish', checked: '2026-11-30'}, {species: 'lingcod', checked: '2026-11-30'}];
const KAYAK = SPOT_PRESETS.find(p => p.id === 'psl-kayak').request;
/** The frozen day replayed an hour after the launch review, with the avila point's hours edited by `edit`. */
const after = new Date(Date.parse(LAUNCHES.reviewed_at) + 3600_000).toISOString();
const dayWith = edit => ({...DAY, points: {...DAY.points, avila: {hours: DAY.points.avila.hours.map(h => ({...h, ...edit(h)}))}}});
const CALM = dayWith(() => ({wave_ft: 2.5}));   // the frozen wind (3-6 kt over 07:00-12:00) with small seas
const run = (req = {}, day = CALM) => evaluateSpot({...KAYAK, ...req}, {index: INDEX, day, rules: OPEN_REEF, entrance: ENTRANCE, launch_hours: LAUNCH_HOURS, as_of: after});
const BOATY = /gal|fuel|reserve|skiff/;

test('the card preset is a kayak from Port San Luis with the angler\'s own limits, and SCA is the NWS threshold', () => {
  assert.deepEqual(SPOT_PRESETS.map(p => p.id), ['cayucos-beach', 'morro-strand', 'psl-skiff', 'psl-kayak']);
  assert.deepEqual({mode: KAYAK.mode, launch: KAYAK.launch, paddle_kt: KAYAK.paddle_kt, range_nmi: KAYAK.range_nmi, max_wind_kt: KAYAK.max_wind_kt, max_wave_ft: KAYAK.max_wave_ft},
    {mode: 'kayak', launch: 'port-san-luis-launch', paddle_kt: 2.5, range_nmi: 6, max_wind_kt: 10, max_wave_ft: 4});
  for (const k of ['speed_kt', 'fuel_gal', 'reserve_gal', 'burn_gph', 'idle_gph', 'max_gust_kt']) assert.equal(KAYAK[k], undefined, k);
  assert.deepEqual(SCA, {wind_kt: 21, seas_ft: 10});
});

test('a go paddles to the nearer sector, names its paddle and never a boat range', () => {
  const r = run();
  assert.equal(r.decision, 'go', r.reasons.join(' | '));
  assert.equal(r.mode, 'kayak');
  assert.equal(r.trip, null);
  // 2.7 nmi each way at 2.5 kt = 65 min a leg; the 11.2 nmi farther sector is beyond the 6 nmi paddle range.
  assert.deepEqual(r.paddle, {round_trip_nmi: 5.4, paddle_min: 130, max_wind_kt: r.paddle.max_wind_kt, max_gust_kt: r.paddle.max_gust_kt, max_wave_ft: 2.5});
  assert.ok(r.paddle.max_wind_kt <= 10 && r.paddle.max_gust_kt >= r.paddle.max_wind_kt);
  assert.equal(r.reasons[0], 'a 5.4 nmi round-trip paddle at 2.5 kt (about 130 min), inside your 6 nmi paddle range');
  assert.match(r.reasons[1], /^sustained wind up to [\d.]+ kt \(gusts [\d.]+ kt\) through your return by \d\d:\d\d, under your 10 kt limit and below Small Craft Advisory strength$/);
  assert.match(r.reasons[2], /^offshore waves up to 2\.5 ft.*under your 4 ft limit; rockfish and lingcod open in the rules table$/);
  assert.match(r.instruction, /^From Port San Luis Boat Launch Facility, paddle to the public Diablo coast \(nearer sector, west of Point San Luis\) and bottom-fish on 2026-12-10, 08:20-09:50 Pacific; be back by 10:55\.$/);
  assert.deepEqual(r.window, {start: '08:20', end: '09:50', return_by: '10:55'});
  assert.doesNotMatch(JSON.stringify(r), BOATY);
  // A hand launch is not bound by the boat launch's hoist hours; where to put in and cold water stay unknowns.
  const ids = r.unknowns.map(u => u.id);
  assert.ok(ids.includes('kayak_launch') && ids.includes('cold_water') && ids.includes('departure_recheck'), ids.join());
  assert.ok(!ids.includes('launch_hours') && !ids.includes('launch_weather'), ids.join());
  assert.match(r.unknowns.find(u => u.id === 'cold_water').why, /1 minute of cold shock.*10 minutes of useful movement.*Division of Boating and Waterways/);
});

test('the kayak trial answers daylight trips only (sunrise 07:01, sunset 16:52 at Port San Luis on 10 Dec)', () => {
  const at = [-120.75, 35.17], t = hm => Date.parse(`2026-12-10T${hm}:00-08:00`) / 1000;
  // Published for Avila Beach on 10 Dec 2026: sunrise 7:00 AM, sunset 4:50 PM (the almanac is good to a few minutes).
  assert.ok(sunAltitude(t('06:50'), at) < -0.833 && sunAltitude(t('07:15'), at) > -0.833);
  assert.ok(sunAltitude(t('16:40'), at) > -0.833 && sunAltitude(t('17:05'), at) < -0.833);
  const dawn = run({available: {start: '05:00', end: '09:30'}});
  assert.equal(dawn.decision, 'skip');
  assert.equal(dawn.reasons[0], 'this paddle would launch at 05:15 and be back at 08:55, outside daylight: the kayak trial answers daylight trips only');
  const dusk = run({available: {start: '13:30', end: '18:00'}});
  assert.equal(dusk.decision, 'skip');
  assert.match(dusk.reasons[0], /be back at 1[78]:\d\d, outside daylight/);
  // A 05:15 launch, before the boat launch's 06:00 hoist hours, is refused for darkness, not for hoist hours.
  assert.doesNotMatch(dawn.reasons.join(' '), /launch runs/);
});

test('Small Craft Advisory strength vetoes a kayak whatever its own limits', () => {
  const loose = {max_wind_kt: 30, max_wave_ft: 15};
  // Sustained wind: 21 kt is advisory strength; 20.9 kt is not (the angler's 30 kt limit then governs).
  const wind = w => dayWith(h => ({wave_ft: 2.5, ...(h.t.slice(11, 13) === '09' ? {wind_kt: w, gust_kt: w + 3} : {})}));
  const gale = run(loose, wind(21));
  assert.equal(gale.decision, 'skip');
  assert.equal(gale.reasons[0], 'sustained wind reaches 21 kt by 09:00, Small Craft Advisory strength (21 kt or more): never a kayak trip');
  assert.equal(gale.where, null);
  assert.equal(run(loose, wind(20.9)).decision, 'go');
  // Seas: above 10 ft is advisory strength; 10 ft is not.
  const seas = run(loose, dayWith(() => ({wave_ft: 10.5})));
  assert.equal(seas.decision, 'skip');
  assert.equal(seas.reasons[0], 'offshore seas reach 10.5 ft during the paddle, Small Craft Advisory strength (above 10 ft): never a kayak trip');
  assert.equal(run(loose, dayWith(() => ({wave_ft: 10}))).decision, 'go');
});

test('under advisory strength the angler\'s own wind, sea and paddle limits apply', () => {
  const windy = run({}, dayWith(h => ({wave_ft: 2.5, ...(h.t.slice(11, 13) === '10' ? {wind_kt: 12} : {})})));
  assert.equal(windy.decision, 'skip');
  assert.equal(windy.reasons[0], 'sustained wind reaches 12 kt by 10:00 before you could be back, over your 10 kt limit');
  // The frozen day as issued: about 7 ft offshore.
  const rough = run({}, DAY);
  assert.equal(rough.decision, 'skip');
  assert.match(rough.reasons[0], /^offshore waves reach 7\.\d ft during the paddle, over your 4 ft limit$/);
  const short = run({range_nmi: 5});
  assert.equal(short.decision, 'skip');
  assert.equal(short.reasons[0], 'the nearest eligible sector is a 5.4 nmi round-trip paddle, beyond your 5 nmi paddle range');
  assert.equal(run({paddle_kt: 0}).reasons[0], 'your paddle speed, paddle range or wind and sea limits could not be read');
  assert.equal(run({max_wind_kt: undefined}).decision, 'skip');
  for (const r of [windy, rough, short]) { assert.equal(r.trip, null); assert.doesNotMatch(JSON.stringify(r), BOATY); }
});

test('Morro Bay: a kayak does not cross the bar without a status on file', () => {
  const r = run({launch: 'morro-bay-public-launch', max_wind_kt: 20, max_wave_ft: 9.5}, dayWith(() => ({wave_ft: 2.5})));
  assert.equal(r.decision, 'cannot-recommend');
  assert.match(r.reasons[0], new RegExp(`no bar status for ${DAY.date} is on file .*Broadcast Notice to Mariners.*before crossing`));
  assert.equal(r.reasons[1], 'paddle range, free time, alerts, wind and offshore waves otherwise fit; a trip is named only after that review');
  assert.equal(r.where, null);
  assert.match(r.instruction, /^Cannot recommend a nearshore rockfish kayak trip on /);
});

test('a launch is asked by kayak only with mode kayak; a shore place takes no mode', () => {
  assert.equal(placeRequest('port-san-luis-launch', 'kayak').request.mode, 'kayak');
  assert.equal(placeRequest('morro-bay-public-launch', 'kayak').request.launch, 'morro-bay-public-launch');
  assert.equal(placeRequest('port-san-luis-launch').request.mode, 'boat');
  assert.equal(placeRequest('cayucos-beach', 'kayak').request.mode, 'shore');
  assert.ok(isPlaceMode('port-san-luis-launch', 'kayak') && isPlaceMode('port-san-luis-launch', 'boat') && isPlaceMode('cayucos-beach', undefined));
  assert.ok(!isPlaceMode('cayucos-beach', 'kayak') && !isPlaceMode('port-san-luis-launch', 'pier') && !isPlaceMode('nowhere', 'kayak'));
});

test('the week answers the kayak preset with kayak answers and no boat range offer', async () => {
  const wk = await import('../server/advisor/fish-brain-week.ts');
  const card = await wk.fishBrainWeekCard(null, Date.parse('2026-12-09T02:00:00Z'), {region: 'morro-bay', preset: 'psl-kayak', days: null, start: null, end: null, too_far: {}});
  assert.equal(card.preset, 'psl-kayak');
  assert.equal(card.trip.mode, 'kayak');
  assert.equal(card.too_far, null);
  assert.ok(card.presets.some(p => p.id === 'psl-kayak' && p.mode === 'kayak'));
  const answered = card.days.filter(d => d.result);
  assert.ok(answered.length >= 1);
  for (const d of answered) { assert.equal(d.result.mode, 'kayak'); assert.equal(d.result.trip, null); }
  assert.doesNotMatch(JSON.stringify(card.days), BOATY);
});
