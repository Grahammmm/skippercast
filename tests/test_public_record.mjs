// The public record (K-16): what is written, when it may be written, and how it is scored. The 120 saved mornings of
// tests/fixtures/hour-rule/replay.json go through the archive and must give the hour rule's own counts and the same wrong calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {advisoryApplies, windowInstants} from '../server/alert-policy.ts';
import {BOATS, BUOYS, MODELS, ZONES, alertCounts, iso, makeCall, makeOutcome, morningDue, morningHours, pacific, pacificHour, scoreBoat, shift, stationRows, summarize} from '../server/public-record.ts';
import {recordContent, recordHtml, saidWords} from '../server/public-record-page.ts';
import {run} from '../scripts/public_record.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const MORNINGS = JSON.parse(read('./fixtures/hour-rule/replay.json')), KEYS = ['wind', 'gust', 'sea'], ZONE = 'America/Los_Angeles', HOUR = 3600;
const folder = t => { const dir = mkdtempSync(join(tmpdir(), 'public-record-')); t.after(() => rmSync(dir, {recursive: true, force: true})); return dir; };
const NO_ALERTS = ZONES.map(zone => ({zone, read_at: 0, alerts: []}));
const evening = date => pacificHour(shift(date, -1), 18) + 300;
/** Both models at every hour of the morning: `noaa` and `ecmwf` hold eight numbers for each of wind, gust and sea. */
function reads(date, noaa, ecmwf = noaa) {
  const time = morningHours(date), ready = evening(date) - 2 * HOUR, run = ready - 5 * HOUR, of = (model, values) => ({model, run, ready, time, ...values});
  return [of('gfs_global', {wind: noaa.wind, gust: noaa.gust}), of('ecmwf_ifs025', {wind: ecmwf.wind, gust: ecmwf.gust}), of('ncep_gfswave016', {sea: noaa.sea}), of('ecmwf_wam', {sea: ecmwf.sea})];
}
const flat = (wind, gust = wind, sea = 2) => ({wind: Array(8).fill(wind), gust: Array(8).fill(gust), sea: Array(8).fill(sea)});
const call = (date, forecast, zones = NO_ALERTS, now = evening(date)) => makeCall(date, now, reads(date, forecast), zones);
const said = file => file.boats.map(b => b.said);
/** Buoy rows every 10 and 30 minutes from 6 am to 1 pm, in knots at 10 m and feet; `set` lays [key, minutes after 6 am, value] over them, `drop` leaves readings out. */
function buoys(date, {wind = 5, gust = 6, sea = 2, set = [], drop = () => false} = {}) {
  const start = morningHours(date)[0], rows = (every, keys, base) => Array.from({length: 420 / every + 1}, (_, i) => i * every).filter(m => !drop(m, every)).map(m => ({t: start + m * 60, ...Object.fromEntries(keys.map(k => [k, base[k] / BUOYS[k].factor]))}));
  const out = {46011: rows(10, ['wind', 'gust'], {wind, gust}), 46215: rows(30, ['sea'], {sea})};
  for (const [key, m, value] of set) { const list = out[BUOYS[key].station], at = start + m * 60; let row = list.find(r => r.t === at); if (!row) list.push(row = {t: at}); row[key] = value / BUOYS[key].factor; }
  for (const list of Object.values(out)) list.sort((a, b) => a.t - b.t);
  return out;
}
const outcome = (file, options) => makeOutcome(file.date, morningHours(file.date).at(-1) + 2 * HOUR, buoys(file.date, options), file);
/** NDBC's own text for a list of rows, newest first, as the realtime files are. */
function ndbc(rows, columns) {
  const head = '#YY MM DD hh mm WDIR WSPD GST WVHT DPD', units = '#yr mo dy hr mn degT m/s m/s m sec';
  return [head, units, ...rows.toSorted((a, b) => b.t - a.t).map(r => { const [d, c] = new Date(r.t * 1000).toISOString().split('T'), v = k => columns.includes(k) && r[k] != null ? r[k] : 'MM'; return `${d.replaceAll('-', ' ')} ${c.slice(0, 2)} ${c.slice(3, 5)} MM ${v('wind')} ${v('gust')} ${v('sea')} MM`; })].join('\n') + '\n';
}

test('the archive of 120 real mornings gives the hour rule’s counts and the same wrong calls', t => {
  const dir = folder(t), midnight = row => pacificHour(row.date, 6) - 6 * HOUR;
  // The clocks changed on March 8, so a minute of the Pacific day is counted from 6 am.
  const rows = (id, keys) => MORNINGS.flatMap(row => row[id].map(([m, ...values]) => ({t: midnight(row) + m * 60, ...Object.fromEntries(keys.map((k, i) => [k, values[i]]))})));
  const wind = stationRows(ndbc(rows(46011, ['wind', 'gust']), ['wind', 'gust']), '46011'), sea = stationRows(ndbc(rows(46215, ['sea']), ['sea']), '46215');
  for (const kind of ['calls', 'outcomes']) mkdirSync(join(dir, kind));
  for (const {date, noaa, ecmwf} of MORNINGS) {
    const file = makeCall(date, evening(date), reads(date, noaa, ecmwf), NO_ALERTS);
    writeFileSync(join(dir, 'calls', date + '.json'), JSON.stringify(file));
    writeFileSync(join(dir, 'outcomes', date + '.json'), JSON.stringify(makeOutcome(date, morningHours(date).at(-1) + 2 * HOUR, {46011: wind, 46215: sea}, file)));
  }
  const load = kind => readdirSync(join(dir, kind)).sort().map(name => JSON.parse(readFileSync(join(dir, kind, name), 'utf8'))), calls = load('calls'), outcomes = load('outcomes');
  const count = {};
  for (const boat of calls.flatMap(c => c.boats)) count[boat.said] = (count[boat.said] ?? 0) + 1;
  assert.deepEqual(count, {within: 117, 'within-until': 32, close: 32, 'close-then-above': 42, above: 257});

  // The replay's own test for a wrong call, on its own data, beside the archive's score.
  const K02 = {wind: 1.943844 * 1.093, gust: 1.943844 * 1.093, sea: 3.28084}, allowed = {wind: 2, gust: 2, sea: 1}, wrong = {wind: 0, gust: 0, sea: 0, above: 0};
  for (const [i, row] of MORNINGS.entries()) for (const [b, boat] of calls[i].boats.entries()) {
    const values = {wind: row[46011].map(r => [r[0], r[1]]), gust: row[46011].map(r => [r[0], r[2]]), sea: row[46215]}, within = boat.said.startsWith('within'), until = boat.near === null || !within ? Infinity : 360 + (Date.parse(boat.near) / 1000 - morningHours(row.date)[0]) / 60;
    const over = KEYS.filter(k => values[k].some(([m, v]) => v !== null && m >= 360 && m <= 780 && m < until && v * K02[k] > boat[k] + (within ? allowed[k] : 0)));
    if (within) for (const k of over) wrong[k]++; else if (boat.said !== 'close' && !over.length) wrong.above++;
    if (row.date === '2026-04-12') { assert.deepEqual(outcomes[i].boats[b], {outcome: 'not scored', over: []}); continue; }
    assert.deepEqual(outcomes[i].boats[b].over.map(o => o.what), over, `${row.date} boat ${b}`);
    assert.equal(outcomes[i].boats[b].outcome, boat.said === 'close' ? 'not counted' : within === over.length > 0 ? 'wrong' : 'right', `${row.date} boat ${b}`);
  }
  const s = summarize('2026-02-01', pacificHour('2026-05-31', 15), calls, outcomes);
  t.diagnostic(`all 120 mornings: ${JSON.stringify(wrong)}; page: ${JSON.stringify({days: s.days, within: s.within, above: s.above, close: s.close})}`);
  assert.deepEqual({wind: wrong.wind, gust: wrong.gust, sea: wrong.sea}, {wind: 6, gust: 2, sea: 0}, 'the wrong calls the replay names');
  // April 12 lacks 70 minutes at 46011, so its four boats are in no count.
  assert.deepEqual(outcomes.filter(o => !o.complete).map(o => [o.date, o.missing_minutes]), [['2026-04-12', {wind: 70, gust: 70, sea: 0}]]);
  assert.deepEqual(s.days, {scored: 119, waiting: 0, missing: 1, advisory: 0, unchecked: 0, late: 0});
  assert.equal(s.within.calls + s.above.calls + s.close.calls, 119 * 4);
  assert.equal(s.mornings.length, 30);
});

test('one hour of missing readings is allowed, 61 minutes are not', () => {
  const file = call('2027-01-25', flat(5)), gap = to => outcome(file, {drop: (m, every) => every === 10 && m > 120 && m < 190, set: to ? [['wind', 191, 5], ['gust', 191, 6]] : []});
  // 8:00 and then 9:10: six readings of ten minutes are gone.
  assert.deepEqual([gap().missing_minutes.wind, gap().complete, gap().boats[0].outcome], [60, true, 'right']);
  const late = outcome(file, {drop: (m, every) => every === 10 && m > 120 && m < 200, set: [['wind', 191, 5], ['gust', 191, 6]]});
  assert.deepEqual([late.missing_minutes.wind, late.complete, late.boats.map(b => b.outcome)], [61, false, Array(4).fill('not scored')]);
  // The other buoy, the ends of the morning, and a gust column that stops while the wind goes on.
  assert.equal(outcome(file, {drop: (m, every) => every === 30 && m > 60 && m < 180}).missing_minutes.sea, 90);
  assert.equal(outcome(file, {drop: m => m < 80}).missing_minutes.wind, 70);
  assert.equal(outcome(file, {drop: m => m > 340}).complete, false);
  assert.equal(outcome(file, {drop: () => true}).missing_minutes.sea, 390);
  const rows = buoys(file.date); for (const r of rows[46011].slice(10, 18)) r.gust = null;
  const gustless = makeOutcome(file.date, pacificHour(file.date, 15), rows, file);
  assert.deepEqual([gustless.missing_minutes, gustless.complete], [{wind: 0, gust: 80, sea: 0}, false]);
  assert.equal(summarize(file.date, pacificHour(file.date, 15), [file], [late]).days.missing, 1);
});

test('a "within until 11" answers for the readings before 11 only', () => {
  const file = call('2027-01-25', {...flat(5), wind: [5, 5, 5, 5, 5, 8, 8, 8]}), at = m => outcome(file, {set: [['wind', m, 13]]}).boats[0];
  assert.deepEqual([file.boats[0].said, pacific(Date.parse(file.boats[0].near) / 1000).hour], ['within-until', 11]);
  assert.deepEqual([at(290).outcome, at(290).over.map(o => o.what)], ['wrong', ['wind']]); // 10:50
  assert.deepEqual([at(310).outcome, at(300).outcome], ['right', 'right']); // 11:10, and 11:00 itself
});

test('a "within" is wrong above 2 knots or 1 foot over, not at it', () => {
  const file = call('2027-01-25', flat(5)), of = (key, value) => outcome(file, {set: [[key, 60, value]]}).boats[0].outcome;
  assert.deepEqual([of('wind', 12), of('wind', 12.01), of('gust', 17), of('gust', 17.01), of('sea', 6), of('sea', 6.01)], ['right', 'wrong', 'right', 'wrong', 'right', 'wrong']);
  assert.equal(outcome(file, {set: [['wind', 420, 13]]}).boats[0].outcome, 'wrong', '1 pm itself counts');
});

test('an "above" is wrong only when every reading stayed inside; "close" is never counted', () => {
  const file = call('2027-01-25', flat(20, 24)), inside = outcome(file), over = outcome(file, {set: [['gust', 200, 15.1]]});
  assert.deepEqual(said(file), ['above', 'above', 'above', 'above']);
  assert.deepEqual([inside.boats[0], over.boats[0].outcome, over.boats[1].outcome], [{outcome: 'wrong', over: []}, 'right', 'wrong']);
  assert.equal(outcome(file, {set: [['wind', 200, 10]]}).boats[0].outcome, 'wrong', 'at the limit is inside');
  const close = call('2027-01-25', flat(8)), s = summarize('2027-01-25', pacificHour('2027-01-25', 15), [close], [outcome(close, {wind: 20})]);
  assert.deepEqual([said(close)[0], s.mornings[0].boats[0].outcome, s.close.calls, s.within.calls, s.within.wrong.wind], ['close', 'not counted', 1, 3, 2]);
  const later = call('2027-01-25', {...flat(8), wind: [8, 8, 11, 11, 11, 11, 11, 11]});
  assert.deepEqual([said(later)[0], outcome(later).boats[0].outcome], ['close-then-above', 'wrong']);
});

test('an advisory during the morning leaves all four boats without a call', () => {
  const date = '2027-01-25', start = morningHours(date)[0], end = morningHours(date).at(-1);
  const zones = alert => [{zone: 'PZZ645', read_at: evening(date), alerts: []}, {zone: 'PZZ670', read_at: evening(date), alerts: [alert]}];
  const small = {event: 'Small Craft Advisory', onset: iso(start + HOUR), ends: iso(end + HOUR), expires: iso(start - 5 * HOUR)};
  for (const forecast of [flat(5), flat(30)]) assert.deepEqual(said(call(date, forecast, zones(small))), Array(4).fill('no call: advisory'));
  const file = call(date, flat(5), zones(small)), s = summarize(date, pacificHour(date, 15), [file], [outcome(file, {wind: 30})]);
  assert.deepEqual([s.days.advisory, s.days.scored, s.within.calls, s.mornings[0].advisories, s.mornings[0].highest.wind], [1, 0, 0, ['Small Craft Advisory'], 30]);
  assert.match(recordContent(s), /No call: advisory\. The National Weather Service had posted Small Craft Advisory\. Not scored\./);
  // Over before 6 am, or a statement: a call is made. Anything that can't be read counts, as for a saved trip.
  assert.equal(said(call(date, flat(5), zones({...small, onset: iso(start - 9 * HOUR), ends: iso(start - HOUR)})))[0], 'within');
  assert.equal(said(call(date, flat(5), zones({...small, event: 'Marine Weather Statement'})))[0], 'within');
  assert.equal(said(call(date, flat(5), zones(null)))[0], 'no call: advisory');
  const alerts = [small, {...small, ends: null}, {...small, ends: 'soon'}, {...small, onset: null, ends: iso(start)}, {...small, onset: iso(end)}, {...small, onset: iso(end + 60)}, {event: 'Gale Watch'}, null, []];
  for (const a of alerts) assert.equal(alertCounts(a, start, end), advisoryApplies(a, start * 1000, end * 1000), JSON.stringify(a));
});

test('what could not be read is never guessed', () => {
  const date = '2027-01-25', now = evening(date), fine = reads(date, flat(5)), fail = (...ids) => fine.map(m => ids.includes(m.model) ? {model: m.model, failed: 'HTTP 503'} : m), of = (models, zones = NO_ALERTS) => said(makeCall(date, now, models, zones));
  // One model down: the other one's hours stand (1.1). Both down for the same number: nothing can be said.
  assert.equal(of(fail('gfs_global', 'ecmwf_wam'))[0], 'within');
  assert.deepEqual(of(fail('gfs_global', 'ecmwf_ifs025')), Array(4).fill('could not check'));
  assert.deepEqual(of(fail('ncep_gfswave016', 'ecmwf_wam')), Array(4).fill('could not check'));
  assert.deepEqual(of([]), Array(4).fill('could not check'));
  const hole = structuredClone(fine); for (const m of hole) if (m.sea) m.sea[3] = null;
  assert.deepEqual(of(hole), Array(4).fill('could not check'));
  for (const zones of [[], NO_ALERTS.slice(1), [NO_ALERTS[0], {zone: 'PZZ670', read_at: now, alerts: null, failed: 'HTTP 500'}]]) assert.deepEqual(of(reads(date, flat(30)), zones), Array(4).fill('could not check'));
  // Too old, without a run time, or newer than the evening's own forecast.
  const with_ = change => fine.map(m => ({...m, ...change}));
  assert.deepEqual([of(with_({run: now - 37 * HOUR}))[0], of(with_({ready: undefined}))[0], of(with_({ready: evening(date) + HOUR}))[0]], Array(3).fill('could not check'));
  const night = makeCall(date, now + 5 * HOUR, fine.map((m, i) => i ? m : {...m, ready: now + 3 * HOUR}), NO_ALERTS);
  assert.deepEqual([said(night)[0], night.forecast[0].used, night.forecast[0].why], ['could not check', false, 'newer than the evening forecast']);
  assert.equal(said(makeCall(date, now + 5 * HOUR, fine, NO_ALERTS))[0], 'within', 'a late run that still finds the evening forecast');
  assert.equal(summarize(date, now, [call(date, flat(5), [])], []).days.unchecked, 1);
});

test('a call is refused from 6 am on, and that day reads late', () => {
  const start = morningHours('2027-01-25')[0];
  assert.throws(() => call('2027-01-25', flat(5), NO_ALERTS, start), /No call: late/);
  assert.throws(() => call('2027-01-25', flat(5), NO_ALERTS, evening('2027-01-25') - HOUR), /Too early/);
  assert.equal(said(call('2027-01-25', flat(5), NO_ALERTS, start - 1))[0], 'within');
  const s = summarize('2027-01-24', start + HOUR, [call('2027-01-24', flat(5))], []);
  assert.deepEqual(s.mornings.map(m => [m.date, m.state]), [['2027-01-25', 'late'], ['2027-01-24', 'waiting']]);
  assert.match(recordContent(s), /No call: late\./);
  // A start date moved later can't take a bad morning out.
  assert.equal(summarize('2027-02-10', start, [call('2027-01-24', flat(5))], []).from, '2027-01-24');
});

test('6 pm and 6 am are Pacific, also when the clocks change on March 14', () => {
  assert.deepEqual(['2027-03-14T01:59:00Z', '2027-03-14T02:00:00Z', '2027-03-14T12:59:00Z', '2027-03-14T13:00:00Z', '2027-03-15T00:59:00Z', '2027-03-15T01:00:00Z'].map(at => morningDue(Date.parse(at) / 1000)), [null, '2027-03-14', '2027-03-14', null, null, '2027-03-15']);
  assert.deepEqual(call('2027-03-14', flat(5)).hours.map(at => at.slice(11, 13)), ['13', '14', '15', '16', '17', '18', '19', '20']);
  for (const date of ['2027-03-13', '2027-03-14', '2027-03-15', '2027-11-07', '2027-11-08']) assert.deepEqual(morningHours(date), windowInstants(date, ZONE, 6, 13), date);
  assert.equal(shift('2027-03-13', 1), '2027-03-14');
});

// ---- the whole script, on made-up tiles --------------------------------------------

const int16 = values => Buffer.from(Int16Array.from(values).buffer).toString('base64');
/** What every source answers. `world` holds the clock, one steady forecast in m/s and m, alerts, buoy rows, and the addresses that fail. */
function sources(world) {
  return async url => {
    world.asked = (world.asked ?? 0) + 1;
    if (world.down?.test(url)) throw Error('HTTP 503');
    if (url.includes('api.weather.gov')) return {type: 'FeatureCollection', features: (world.alerts ?? []).map(properties => ({properties}))};
    if (url.endsWith('46011.txt')) return ndbc(world.rows[46011], ['wind', 'gust']);
    if (url.endsWith('46215.txt')) return ndbc(world.rows[46215], ['sea']);
    const cycle = Math.floor(world.now / 21600) * 21600 - 21600, times = Array.from({length: 97}, (_, i) => cycle + i * HOUR);
    if (url.endsWith('manifest.json')) return {cycle, built_at: iso(cycle + 4 * HOUR), tiles: ['34_-121', '35_-121']};
    const [, lat] = /tiles\/(\d+)_-121\.json$/.exec(url), field = value => ({scale: .01, data: int16(times.flatMap(() => Array(4).fill(value * 100)))});
    return {cycle: cycle - (world.torn ? 21600 : 0), times, lat0: Number(lat), lon0: -121, dlat: 1, dlon: 1, nlat: 2, nlon: 2, sea: Buffer.from([0xF0]).toString('base64'),
      fields: url.includes('wave') || url.includes('wam') ? {wave_height: field(world.sea ?? .5)} : {u10: field(world.wind ?? 2), v10: field(0), gust: field(world.gust ?? 3)}};
  };
}
const quiet = {waits: [], log: () => {}};
const start = (t, world) => { const archive = folder(t), get = sources(world); return {archive, go: (from = '2027-01-22') => run({archive, from, now: () => world.now, get, ...quiet}), file: name => readFileSync(join(archive, name), 'utf8'), has: name => existsSync(join(archive, name))}; };

test('an evening and the next afternoon, and nothing twice', async t => {
  const world = {now: evening('2027-01-22') - HOUR, rows: buoys('2027-01-22')}, {go, file, has} = start(t, world);
  assert.equal(await go(), false, 'before 6 pm nothing is due');
  assert.equal(has('summary.json'), false, 'and no page opens');
  world.now = evening('2027-01-22');
  assert.equal(await go(), true);
  const first = file('calls/2027-01-22.json'), saved = JSON.parse(first);
  assert.deepEqual([said(saved), saved.written_at, saved.forecast.map(m => m.used)], [Array(4).fill('within'), iso(world.now), Array(4).fill(true)]);
  assert.deepEqual([saved.forecast[0].wind[0], saved.forecast[2].sea[0]], [3.9, 1.64], 'knots and feet, as the site samples them');
  world.now += HOUR; world.wind = 20; world.asked = 0;
  assert.equal(await go(), false, 'a second run with another forecast changes nothing');
  assert.deepEqual([file('calls/2027-01-22.json'), world.asked], [first, 0]);
  world.now = pacificHour('2027-01-22', 15);
  assert.equal(await go(), true);
  const result = file('outcomes/2027-01-22.json');
  assert.deepEqual([JSON.parse(result).readings['46011'].length, JSON.parse(result).readings['46215'].length, JSON.parse(result).read_at], [43, 15, iso(world.now)]);
  world.rows = buoys('2027-01-22', {wind: 40}); world.now += HOUR;
  assert.equal(await go(), false, 'a reading NOAA corrected later changes nothing');
  assert.deepEqual([file('outcomes/2027-01-22.json'), file('calls/2027-01-22.json')], [result, first]);
  assert.equal(JSON.parse(file('summary.json')).days.scored, 1);
});

test('before the first evening, on a late start and on a failed source', async t => {
  const world = {now: evening('2027-01-21'), rows: buoys('2027-01-22')}, {go, file, has} = start(t, world);
  assert.equal(await go(), false, 'the evening before the first one');
  world.now = pacificHour('2027-01-22', 6); assert.equal(await go(), false);
  assert.equal(has('calls/2027-01-22.json'), false, 'after 6 am the call is refused');
  world.now = evening('2027-01-23'); world.down = /api\.weather\.gov.*670/;
  await go();
  const saved = JSON.parse(file('calls/2027-01-23.json'));
  assert.deepEqual([said(saved)[0], saved.alerts.zones.map(z => z.read), saved.alerts.zones[1].why], ['could not check', [true, false], 'HTTP 503']);
  assert.equal(JSON.parse(file('summary.json')).mornings.find(m => m.date === '2027-01-22').state, 'late');
  world.now = evening('2027-01-24'); world.down = undefined; world.torn = true; await go();
  assert.equal(said(JSON.parse(file('calls/2027-01-24.json')))[0], 'could not check', 'a manifest and a tile from different runs');
  await assert.rejects(go('January 22'), /first morning/);
});

test('a call whose morning begins while the sources are read is not written', async t => {
  const world = {now: pacificHour('2027-01-22', 6) - 5, rows: buoys('2027-01-22')}, archive = folder(t), get = sources(world);
  await run({archive, from: '2027-01-22', now: () => world.now, get: async url => { const body = await get(url); world.now += 1; return body; }, ...quiet});
  assert.equal(existsSync(join(archive, 'calls/2027-01-22.json')), false);
});

test('a morning with a gap waits a day for late readings, then reads missing; a dead buoy file waits', async t => {
  const world = {now: evening('2027-01-22'), rows: buoys('2027-01-22', {drop: m => m > 200})}, {go, file, has} = start(t, world);
  await go(); world.now = pacificHour('2027-01-22', 15); world.down = /ndbc/; await go();
  world.down = undefined; await go();
  assert.equal(has('outcomes/2027-01-22.json'), false);
  world.now = pacificHour('2027-01-23', 13); await go();
  assert.equal(JSON.parse(file('outcomes/2027-01-22.json')).complete, false);
  assert.match(recordContent(JSON.parse(file('summary.json'))), /Buoy readings missing: 210 minutes of wind, 210 minutes of gusts, and 210 minutes of seas\. Not scored\./);
});

test('an unfamiliar buoy file is refused, and MM is no reading', () => {
  const rows = [{t: 1800000000, wind: 7, gust: null}], text = ndbc(rows, ['wind', 'gust']);
  assert.deepEqual(stationRows(text, '46011'), rows);
  for (const bad of ['', '<html>', text.replace('WSPD', 'WSPX'), text.replace('m/s', 'kts'), text.split('\n').slice(0, 2).join('\n')]) assert.throws(() => stationRows(bad, '46011'));
  assert.deepEqual(stationRows(text.replace(' 7 ', ' 99.0 '), '46011')[0].wind, null);
});

// ---- the page ----------------------------------------------------------------------

const days = n => Array.from({length: n}, (_, i) => shift('2027-01-22', i));
const record = n => { const calls = days(n).map(date => call(date, flat(5))); return summarize('2027-01-22', n ? pacificHour(days(n).at(-1), 15) : pacificHour('2027-01-21', 18), calls, calls.map(c => outcome(c, {set: c.date === '2027-01-23' ? [['gust', 60, 30]] : []}))); };

test('no percentage before 30 mornings', () => {
  const page = n => recordContent(record(n));
  assert.match(page(0), /No morning is scored yet\. The record starts on January 22, 2027\. We give percentages once there are 30\./);
  assert.match(page(1), /1 morning scored since January 22, 2027/);
  assert.match(page(29), /29 mornings scored since January 22, 2027.*percentages once there are 30/);
  assert.match(page(29), /wrong for gusts<\/th><td>4 of 116<\/td>/); assert.doesNotMatch(page(29), /\d%/);
  assert.match(page(30), /wrong for gusts<\/th><td>4 of 120 \(3\.3%\)<\/td>/); assert.doesNotMatch(page(30), /percentages once/);
  // The counts go back to the first morning; the list holds the last 30, newest first.
  const forty = record(40);
  assert.deepEqual([forty.mornings.length, forty.mornings[0].date, forty.within.calls, forty.within.wrong.gust], [30, days(40).at(-1), 160, 4]);
});

test('the page says where its numbers come from and nothing it may not say', () => {
  const html = recordHtml(record(12), read('../dist/coast-readable.html'), 'https://skippercast.com');
  for (const words of ['not at anyone’s launch', '46011', '46215', '1.093', 'Copyright © 2027 European Centre for Medium-Range Weather Forecasts', 'creativecommons.org/licenses/by/4.0', 'does not accept any liability', 'docs/public-record.md', 'data/public-record', 'content="noindex"']) assert.ok(html.includes(words), words);
  const words = recordContent(record(12)).replace(/<[^>]*>/g, ' ');
  assert.doesNotMatch(words, /\b(safe|safely|safety|reliable|proven|accurate|trusted|guarantee|clear|price|free|member|subscribe|sign up|\$)\b/i);
  assert.equal(recordHtml(record(1), '<main></main>', 'https://skippercast.com'), null);
  assert.deepEqual([{said: 'within', near: null, passing: null}, {said: 'within-until', near: iso(pacificHour('2027-01-22', 11)), passing: iso(pacificHour('2027-01-22', 13))}, {said: 'within-until', near: iso(pacificHour('2027-01-22', 11)), passing: iso(pacificHour('2027-01-22', 11))}, {said: 'close', near: iso(pacificHour('2027-01-22', 7)), passing: null}].map(saidWords),
    ['Within all trip', 'Within until 11 am, above from 1 pm', 'Within until 11 am, then above', 'Close from 7 am']);
});

test('/record answers 404 until the first call is published, then the page', async () => {
  const json = path => JSON.parse(read(path));
  Object.assign(globalThis, {REGIONS: {'morro-bay': json('../regions/morro-bay/region.json')}, DEPLOYMENT: json('../deployments/production.json'), SHELLS: {'/coast-readable.html': '/coast-readable.0123456789.html'}, BUILD_ID: 'build-test'});
  const {default: worker} = await import('../server/index.ts'), shell = read('../dist/coast-readable.html');
  const ASSETS = {fetch: async request => new URL(request.url).pathname.startsWith('/coast-readable') ? new Response(shell) : new Response('no page', {status: 404})};
  const ask = (summary, method = 'GET') => worker.fetch(new Request('https://skippercast.com/record', {method}), {ASSETS, FEEDS: {get: async key => summary && key === 'data/public-record/summary.json' ? {json: async () => summary} : null}});
  assert.equal((await ask(null)).status, 404);
  const page = await ask(record(12)), html = await page.text();
  assert.deepEqual([page.status, page.headers.get('Content-Type'), page.headers.get('Cache-Control')], [200, 'text/html;charset=utf-8', 'public, max-age=300']);
  assert.match(html, /12 mornings scored since January 22, 2027/); assert.match(html, /<link rel="canonical" href="https:\/\/skippercast\.com\/record">/);
  assert.equal(await (await ask(record(12), 'HEAD')).text(), '');
});

test('the job is off without its variable and keeps Pacific time', () => {
  const job = read('../.github/workflows/public-record.yml'), hourly = read('../.github/workflows/feed-freshness.yml');
  assert.match(job, /if: github\.ref == 'refs\/heads\/main' && vars\.PUBLIC_RECORD_FROM != ''/);
  assert.equal(job.match(/- cron:/g).length, job.match(/timezone: America\/Los_Angeles/g).length);
  assert.match(hourly, /if: always\(\) && vars\.PUBLIC_RECORD_FROM != ''[\s\S]{0,300}gh workflow run public-record\.yml --ref main/);
  assert.deepEqual([MODELS.length, BOATS.map(b => Object.values(b).join('/'))], [4, ['10/15/5', '12/18/6', '15/20/8', '18/25/8']]);
  assert.equal(scoreBoat({...BOATS[0], said: 'could not check', near: null, passing: null}, []).outcome, 'not scored');
});
