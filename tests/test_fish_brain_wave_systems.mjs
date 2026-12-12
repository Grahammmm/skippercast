// Fish Brain wave 2 slice e6 (AGE-2378, WAVE2-PLAN.md e6): every wave system at Port San Luis from the same GFS-Wave run's
// station bulletin (scripts/advisor/freeze-fish-brain-day.mjs parseBulletin / --systems; server/advisor/fish-brain-harbor.ts).
// Contracts: (1) the parser reads the published 46215 bulletin of the pinned run (point, run, every hourly row, systems
// left out) and fails loudly on anything else; (2) the bulletin's direction is where waves travel TOWARD: frozen as FROM,
// its systems agree with the same run's GRIB trains at avila; (3) a bulletin system from the open side at the 8 ft mark,
// scaled up to the harbor point's total seas, is a skip; under it a go names it; (4) a complete bulletin row answers for a
// train the harbor point leaves out or gives without direction, and the go names the bulletin; (5) fails closed: a row
// with a system left out, a row that breaks the table's shape (its hour gets no systems), an hour with no row, another
// run or another point; (6) frozen without the bulletin, the day is as
// before. Offline: the fixture is the published gfswave.46215.bull of run 2026-12-08 12Z (noaa-gfs-bdp-pds).
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const BULL = readFileSync(new URL('./fixtures/fish-brain-replay-1210/gfswave.46215.bull', import.meta.url), 'utf8');
const {parseBulletin, freezeDay} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {freezeWeek} = await import('../scripts/advisor/freeze-fish-brain-week.mjs');
const {harborExposure} = await import('../server/advisor/fish-brain-harbor.ts');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const card = await import('../server/advisor/fish-brain-spot-card.ts');
const {pinReplay, rulesWatched} = await import('./_fish_brain_replay.mjs');
await pinReplay();

const PSL = 'port-san-luis-launch';
const AT = 'the GFS-Wave run 2026-12-08T12:00:00Z bulletin at point 46215 (35.20N 120.86W)';
const after = new Date(Date.parse(card.HARBOR[PSL].reviewed_at) + 3600_000).toISOString();
const OPEN_REEF = [{species: 'rockfish', checked: '2026-11-30'}, {species: 'lingcod', checked: '2026-11-30'}];
const SKIFF = {mode: 'boat', launch: PSL, date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1,
  max_gust_kt: 40, max_wave_ft: 30};
const KAYAK = {mode: 'kayak', launch: PSL, date: DAY.date, available: {start: '08:00', end: '13:00'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], paddle_kt: 2.5, range_nmi: 6, max_wind_kt: 20, max_wave_ft: 9.5};
const run = (req, day) => evaluateSpot(req, {index: INDEX, day, rules: OPEN_REEF, entrance: card.ENTRANCE, launch_hours: card.LAUNCH_HOURS,
  harbor: card.HARBOR, as_of: after});
/** The pinned day with avila's hours changed at the listed local hours (all when none). */
const dayWith = (fn, at = null, base = DAY) => {
  const d = structuredClone(base);
  d.points.avila.hours = d.points.avila.hours.map(h => !at || at.includes(h.t.slice(11, 16)) ? fn(structuredClone(h)) : h);
  return d;
};
/** An hour's bulletin row with these systems (ft, from) and the harbor point's own total unless given. */
const rowOf = (fields, {total = null, unlisted = 0} = {}) => h => ({...h, systems: {at: AT, total_ft: total ?? h.wave_ft, unlisted,
  fields: fields.map(([ft, from, s = 14]) => ({ft, s, from}))}});
const CALM = [[7, 292, 16], [0.7, 204]];

const FAR_MPA = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
const TRAINS = {'swell': 'swell_wave', 'secondary swell': 'secondary_swell_wave', 'wind sea': 'wind_wave'};
/** The two published feeds that carry the pinned day's forecast hours as frozen (the wind sea at avila is not given
 *  before 17:00), issued and checked at `at`, on the day's own model runs. */
function feedsOf(day, at) {
  const pts = Object.entries(day.points);
  const waves = pts.map(([, p]) => {
    const hourly = {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)};
    for (const [kind, k] of Object.entries(TRAINS)) {
      const part = h => h.parts.find(x => x.kind === kind) ?? null;
      hourly[`${k}_height`] = p.hours.map(h => part(h)?.ft ?? null);
      hourly[`${k}_period`] = p.hours.map(h => part(h)?.s ?? null);
      hourly[`${k}_direction`] = p.hours.map(h => part(h)?.from ?? null);
    }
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
const angle = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
/** A bulletin row in the published layout: day and hour, the "Hst n x" cell, and six system cells (blank past the list). */
const rowText = (dh, hst, cells) => ` | ${dh} | ${hst} |${[...cells, ...Array(6 - cells.length).fill('')].map(c => ` ${c.padStart(15)} |`).join('')}`;
/** The pinned bulletin with its 2026-12-10 16Z row (08:00 at Port San Luis) changed. */
const BULL_0800 = fn => BULL.split('\n').map(l => (l.startsWith(' | 10 16 |') ? fn(l) : l)).join('\n');

test('the parser reads the published 46215 bulletin of the pinned run: point, run, every hourly row, systems left out', () => {
  const b = parseBulletin(BULL);
  assert.deepEqual([b.station, b.latitude, b.longitude, b.position, b.run], ['46215', 35.2, -120.86, '35.20N 120.86W', '2026-12-08T12:00:00Z']);
  assert.equal(DAY.models.waves.run, b.run, 'the same GFS-Wave run as the pinned day');
  const t = [...b.rows.keys()], run0 = Date.parse(b.run) / 1000;
  assert.equal(t.length, 385);
  t.forEach((x, i) => assert.equal(x, run0 + 3600 * i, `row ${i} is hourly from the run`));
  assert.deepEqual(b.rows.get(Date.parse('2026-12-10T12:00:00Z') / 1000), {total_m: 2.18, n: 2, unlisted: 0, fields: [
    {m: 2.17, s: 16.6, toward: 112, local_wind: false}, {m: 0.22, s: 14.3, toward: 24, local_wind: false}]});
  // A system left out, a local-wind mark, a month turning over, and a row with no total (no row for that hour).
  const head = BULL.split('\n').slice(0, 7).join('\n').replace('20261208 12 UTC', '20261231 23 UTC');
  const s = parseBulletin(`${head}\n${rowText('31 23', '1.30  7 1', ['0.82 11.6 116', '* 0.64  6.3 124', '0.30  9.0 200', '0.20 12.0 250', '0.10  8.0 300', '0.06  5.0  10'])}\n`
    + `${rowText(' 1  0', '1.31  2  ', ['0.82 11.6 116', '0.20 17.9  46'])}\n${rowText(' 1  1', '      0  ', [])}\n${rowText(' 1  2', '1.32  1  ', ['1.32 11.6 116'])}\n`);
  assert.deepEqual([...s.rows.keys()], ['2026-12-31T23:00:00Z', '2027-01-01T00:00:00Z', '2027-01-01T02:00:00Z'].map(x => Date.parse(x) / 1000));
  assert.deepEqual([s.rows.get(Date.parse('2026-12-31T23:00:00Z') / 1000).unlisted, s.rows.get(Date.parse('2026-12-31T23:00:00Z') / 1000).fields[1].local_wind], [1, true]);
  assert.deepEqual(s.rejected, []);
  // Anything it cannot read throws, so a changed format never reads as calm.
  const east = parseBulletin(BULL.replace('(35.20N 120.86W)', '( 8.33S  72.66E)'));
  assert.deepEqual([east.latitude, east.longitude, east.position], [-8.33, 72.66, '8.33S 72.66E'], 'padded positions, other hemispheres');
  assert.throws(() => parseBulletin(BULL.replace(/Cycle.*\n/, '\n')), /no Location or Cycle/);
  assert.throws(() => parseBulletin(BULL.replace('|   2.17 16.6 112 |', '|   2.17 16.6 E   |')), /cell "2\.17 16\.6 E" cannot be read/);
  assert.throws(() => parseBulletin(BULL.replace('| 10 12 |', '| 10 15 |')), /cannot be read/, 'a row out of hourly order');
  assert.throws(() => parseBulletin(head), /no rows/);
});

test('the bulletin gives the direction waves travel TOWARD: frozen as FROM, it agrees with the same run\'s trains at avila', () => {
  const day = freezeDay({...feedsOf(DAY, after), systemsText: BULL});
  const hours = day.points.avila.hours;
  assert.equal(hours.length, 14);
  for (const h of hours) {
    assert.ok(h.systems, h.t);
    const big = h.systems.fields.reduce((a, b) => (b.ft > a.ft ? b : a)), swell = h.parts.find(p => p.kind === 'swell');
    assert.ok(angle(big.from, swell.from) <= 3, `${h.t}: largest system from ${big.from}, swell from ${swell.from}`);
    const second = h.systems.fields.find(f => f !== big), sec = h.parts.find(p => p.kind === 'secondary swell');
    assert.ok(angle(second.from, sec.from) <= 3, `${h.t}: second system from ${second.from}, secondary swell from ${sec.from}`);
    // Within a quarter foot of the harbor point's trains (the bulletin point is ~11 km west).
    assert.ok(Math.abs(big.ft - swell.ft) <= 0.25 && Math.abs(h.systems.total_ft - h.wave_ft) <= 0.25, h.t);
  }
  assert.deepEqual(hours[0].systems, {at: AT, total_ft: 7.15, unlisted: 0, fields: [{ft: 7.12, s: 16.6, from: 292}, {ft: 0.72, s: 14.3, from: 204}]});
  assert.equal(day.sources.systems.sha256, '0fc5ca5d2adef960bb815c40dae49b49494792c1a36a8cb4cd5a32c1d5c18e47');
  assert.deepEqual([day.sources.systems.station, day.sources.systems.run, day.sources.systems.for_point], ['46215', '2026-12-08T12:00:00Z', 'avila']);
  assert.equal(day.sources.systems.path, 'noaa-gfs-bdp-pds gfs.20261208/12/wave/station/gfswave.t12z.bull_tar: gfswave.46215.bull');
  assert.match(day.method, /Wave systems: the same GFS-Wave run's station bulletin at point 46215/);
  for (const name of ['north', 'central', 'south']) assert.ok(day.points[name].hours.every(h => !Object.hasOwn(h, 'systems')), name);
});

test('the real path: with the pinned run\'s bulletin the 12-10 Port San Luis trips go and name the bulletin; without it they cannot be recommended', () => {
  const feeds = feedsOf(DAY, after);
  const withB = rulesWatched(freezeDay({...feeds, systemsText: BULL})), without = rulesWatched(freezeDay(feeds));
  for (const req of [SKIFF, KAYAK]) {
    const a = run(req, withB), b = run(req, without);
    assert.equal(b.decision, 'cannot-recommend', `${req.mode} without: ${b.reasons.join(' | ')}`);
    assert.match(b.reasons[0], /^the forecast gives no wind sea at \d\d:00, so a wave train of 8 ft or more from/);
    assert.equal(a.decision, 'go', `${req.mode} with: ${a.reasons.join(' | ')}`);
    const why = a.unknowns.find(u => u.id === 'harbor_exposure').why;
    assert.match(why, /^the forecast at Port San Luis Boat Launch Facility leaves out a wave train's height or direction at \d\d:00 and \d+ more hours, so its wave systems were read from the GFS-Wave run 2026-12-08T12:00:00Z bulletin at point 46215 \(35\.20N 120\.86W\), offshore of the harbor, and none from the open side reaches 8 ft: no source publishes a safe height, so ask the Harbor Patrol on VHF 12 or the harbormaster on VHF-FM 16 before leaving$/, req.mode);
  }
});

test('a bulletin system from the open side at the mark is a skip, scaled up to the harbor point\'s total; under it a go names it', () => {
  const skip = run(SKIFF, dayWith(rowOf([...CALM, [8, 180]]), ['08:00']));
  assert.equal(skip.decision, 'skip', skip.reasons.join(' | '));
  assert.equal(skip.reasons[0], `the wave system from 180° reaches 8 ft (14 s) by 08:00 in ${AT}, at or above 8 ft from the harbor's open side during your trip`);
  assert.match(skip.reasons[1], /^Port San Luis Boat Launch Facility is open to south and southeast weather/);
  assert.equal(run(KAYAK, dayWith(rowOf([...CALM, [9, 150]]), ['09:00'])).decision, 'skip', 'kayak');
  // The bulletin's total is 10% under the harbor point's: a 7.5 ft system counts as 8.25 ft.
  const scaled = run(SKIFF, dayWith(h => rowOf([...CALM, [7.5, 170]], {total: h.wave_ft / 1.1})(h), ['08:00']));
  assert.equal(scaled.decision, 'skip', scaled.reasons.join(' | '));
  assert.equal(scaled.reasons[0], `the wave system from 170° reaches 8.3 ft (14 s) by 08:00 in ${AT}, scaled up to the total seas at the harbor's forecast point, at or above 8 ft from the harbor's open side during your trip`);
  // Never scaled down: a bulletin total above the harbor point's leaves 7.5 ft under the mark, named on a go.
  const named = run(SKIFF, dayWith(h => rowOf([...CALM, [7.5, 170]], {total: h.wave_ft * 1.1})(h)));
  assert.equal(named.decision, 'go', named.reasons.join(' | '));
  assert.match(named.unknowns.find(u => u.id === 'harbor_exposure').why, /^the wave system from 170° reaches 7\.5 ft \(14 s\) by \d\d:00 on Port San Luis Boat Launch Facility's open side; the forecast at Port San Luis/);
  // From outside the open side, or under a foot, nothing is named for it.
  const calm = run(SKIFF, dayWith(rowOf([...CALM, [7.9, 300], [0.9, 180]])));
  assert.equal(calm.decision, 'go', calm.reasons.join(' | '));
  assert.doesNotMatch(calm.unknowns.find(u => u.id === 'harbor_exposure').why, /wave system from/);
  // A hazard in a row that leaves systems out still counts.
  assert.equal(run(SKIFF, dayWith(rowOf([...CALM, [8, 180]], {unlisted: 2}), ['08:00'])).decision, 'skip');
});

test('a complete row answers for a train given without direction; at the mark from the open side it is still a skip', () => {
  const aimless = h => ({...h, undirected: [{kind: 'wind sea', ft: 8.5, s: 5}]});
  assert.equal(run(SKIFF, dayWith(aimless, ['08:00'])).decision, 'cannot-recommend', 'no bulletin: as e5');
  const go = run(SKIFF, dayWith(h => rowOf(CALM)(aimless(h))));
  assert.equal(go.decision, 'go', go.reasons.join(' | '));
  assert.match(go.unknowns.find(u => u.id === 'harbor_exposure').why, /leaves out a wave train's height or direction at \d\d:00 and \d+ more hours, so its wave systems were read from/);
  assert.equal(run(SKIFF, dayWith(h => rowOf([...CALM, [8.5, 160]])(aimless(h)), ['08:00'])).decision, 'skip');
});

test('fails closed: a row that leaves a system out, an hour with no row, no total, another run or another point', () => {
  const GAP = /^the forecast gives no wind sea at 08:00, so a wave train of 8 ft or more from Port San Luis Boat Launch Facility's open side could not be ruled out$/;
  const everyHour = (opts, but = null) => dayWith(h => (h.t.slice(11, 16) === but ? h : rowOf(CALM, opts)(h)));
  assert.equal(run(SKIFF, everyHour({})).decision, 'go', 'control: every hour has a complete row');
  for (const [tag, day] of [['a system left out', everyHour({unlisted: 1})], ['no row at 08:00', everyHour({}, '08:00')],
    ['no bulletin total', everyHour({total: 0})], ['no harbor total', dayWith(h => (h.t.slice(11, 16) === '08:00' ? {...h, wave_ft: null} : h), null, everyHour({}))]]) {
    const r = tag === 'no harbor total' ? harborExposure(card.HARBOR[PSL], day.points.avila.hours.filter(h => h.t.slice(11, 16) === '08:00'), Date.parse(after), 'Port San Luis Boat Launch Facility')
      : run(SKIFF, day);
    if (tag === 'no harbor total') { assert.equal(r.status, 'missing', tag); continue; }
    assert.equal(r.decision, 'cannot-recommend', `${tag}: ${r.reasons.join(' | ')}`);
    assert.match(r.reasons[0], tag === 'no row at 08:00' ? GAP : /^the forecast gives no wind sea at \d\d:00, so a wave train/, tag);
  }
  const feeds = feedsOf(DAY, after);
  const later = feedsOf({...DAY, models: {...DAY.models, waves: {...DAY.models.waves, run: '2026-12-08T18:00:00Z'}}}, after);
  assert.throws(() => freezeDay({...later, systemsText: BULL}),
    /the wave bulletin is from run 2026-12-08T12:00:00Z, not the GFS-Wave run 2026-12-08T18:00:00Z the day reads/);
  assert.throws(() => parseBulletin(BULL.replace('20261208 12 UTC', '20261208 6 UTC')), /first row "\|  8 12 \|.*" is not its run time$/);
  assert.throws(() => freezeDay({...feeds, systemsText: BULL.replace('46215      (35.20N', '46011      (34.88N')}), /the wave bulletin is for point 46011, not 46215/);
});

test('fails closed: a bulletin row that breaks the table\'s shape gives its hour no systems, so that trip cannot be recommended', () => {
  const feeds = feedsOf(DAY, after), AT0800 = '2026-12-10T16:00:00Z';
  const GAP = /^the forecast gives no wind sea at 08:00, so a wave train of 8 ft or more from Port San Luis Boat Launch Facility's open side could not be ruled out$/;
  const line = BULL.split('\n').find(l => l.startsWith(' | 10 16 |'));
  assert.equal(line, ' | 10 16 | 2.14  2   |   2.12 16.5 112 |   0.22 14.0  24 |                 |                 |                 |                 |');
  const control = rulesWatched(freezeDay({...feeds, systemsText: BULL}));
  assert.ok(control.points.avila.hours.find(h => h.t.slice(11, 16) === '08:00').systems, 'control: the 08:00 row is read');
  assert.equal(run(SKIFF, control).decision, 'go', 'control');
  for (const [tag, fn, why] of [
    ['the second of n = 2 systems blanked', l => l.replace('|   0.22 14.0  24 |', '|                 |'), 'it lists 1 systems of the 2 it counts'],
    ['the first system blanked', l => l.replace('|   2.12 16.5 112 |', '|                 |'), 'a system cell before a listed one is blank'],
    ['cut off after the first system', l => l.slice(0, l.indexOf('|   0.22') + 1), 'it has 1 system cells, not 6'],
    ['cut off with no closing bar', l => l.slice(0, l.lastIndexOf('|')), 'it has 5 system cells, not 6'],
    ['a seventh system with no closing bar', l => `${l}   0.30  9.0 180`, 'it has 7 system cells, not 6'],
    ['n raised over the list', l => l.replace('2.14  2   |', '2.14  3   |'), 'it lists 2 systems of the 3 it counts'],
    ['x with no system past the sixth', l => l.replace('2.14  2   |', '2.14  2 1 |'), 'it counts 1 systems left out of 2, more than past the sixth'],
    ['a direction over 360', l => l.replace('2.12 16.5 112', '2.12 16.5 472'), 'a direction is over 360°'],
  ]) {
    const text = BULL_0800(fn);
    assert.deepEqual(parseBulletin(text).rejected, [{at: AT0800, why}], tag);
    const day = rulesWatched(freezeDay({...feeds, systemsText: text}));
    const hours = day.points.avila.hours;
    assert.ok(!Object.hasOwn(hours.find(h => h.t.slice(11, 16) === '08:00'), 'systems'), `${tag}: 08:00 has no systems`);
    assert.ok(hours.filter(h => h.t.slice(11, 16) !== '08:00').every(h => h.systems), `${tag}: every other hour keeps its row`);
    const r = run(SKIFF, day);
    assert.equal(r.decision, 'cannot-recommend', `${tag}: ${r.reasons.join(' | ')}`);
    assert.match(r.reasons[0], GAP, tag);
  }
  // A direction of exactly 360 (published: 0-360) is read, as 180 FROM.
  const north = freezeDay({...feeds, systemsText: BULL_0800(l => l.replace('0.22 14.0  24', '0.22 14.0 360'))});
  assert.deepEqual(north.points.avila.hours.find(h => h.t.slice(11, 16) === '08:00').systems.fields[1], {ft: 0.72, s: 14, from: 180});
});

test('frozen without the bulletin, the day and week are as before', () => {
  const feeds = feedsOf(DAY, after);
  const day = freezeDay(feeds);
  assert.ok(Object.values(day.points).every(p => p.hours.every(h => !Object.hasOwn(h, 'systems'))));
  assert.ok(!Object.hasOwn(day.sources, 'systems'));
  assert.doesNotMatch(day.method, /Wave systems/);
  const {intelText, dailyText} = feeds;
  const week = freezeWeek({intelText, dailyText}), weekB = freezeWeek({intelText, dailyText, systemsText: BULL});
  assert.ok(!Object.hasOwn(week.sources, 'systems'));
  assert.equal(weekB.sources.systems.sha256, '0fc5ca5d2adef960bb815c40dae49b49494792c1a36a8cb4cd5a32c1d5c18e47');
  const d10 = weekB.dates.find(d => d.date === DAY.date);
  assert.ok(d10.points.avila.hours.every(h => h.systems && h.systems.at === AT));
  // Only the systems differ.
  const strip = w => JSON.stringify({...w, method: '', sources: {...w.sources, systems: undefined},
    dates: w.dates.map(d => ({...d, points: d.points && Object.fromEntries(Object.entries(d.points).map(([n, p]) => [n, {...p, hours: p.hours.map(({systems: _s, ...h}) => h)}]))}))});
  assert.equal(strip(weekB), strip(week));
});
