// The public record (K-16): what is written, when it may be written, and how it is scored. The 120 saved mornings of
// tests/fixtures/hour-rule/replay.json go through the archive and must give the hour rule's own counts and the same wrong calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {advisoryApplies, windowInstants} from '../server/alert-policy.ts';
import {BOATS, BUOYS, MODELS, ZONES, alertCounts, iso, makeCall, makeOutcome, morningDue, morningHours, pacific, pacificHour, scoreBoat, shift, stationRows, summarize} from '../server/public-record.ts';
import {recordContent, recordHtml, saidWords} from '../server/public-record-page.ts';
import {run} from '../scripts/public_record.mjs';
import {copy, save} from '../scripts/publish_public_record.mjs';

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
const outcome = (file, options, zones = NO_ALERTS) => makeOutcome(file.date, morningHours(file.date).at(-1) + 2 * HOUR, buoys(file.date, options), file, zones);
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
    writeFileSync(join(dir, 'outcomes', date + '.json'), JSON.stringify(makeOutcome(date, morningHours(date).at(-1) + 2 * HOUR, {46011: wind, 46215: sea}, file, NO_ALERTS)));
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
  assert.deepEqual(s.days, {scored: 119, waiting: 0, missing: 1, advisory: 0, advised: 0, unchecked: 0, unread: 0, late: 0});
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
  const gustless = makeOutcome(file.date, pacificHour(file.date, 15), rows, file, NO_ALERTS);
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
  assert.equal(summarize(date, pacificHour(date, 15), [call(date, flat(5), [])], []).days.unchecked, 1);
});

test('a call is refused from 6 am on, and that day reads late', () => {
  const start = morningHours('2027-01-25')[0];
  assert.throws(() => call('2027-01-25', flat(5), NO_ALERTS, start), /No call: late/);
  assert.throws(() => call('2027-01-25', flat(5), NO_ALERTS, evening('2027-01-25') - HOUR), /Too early/);
  assert.equal(said(call('2027-01-25', flat(5), NO_ALERTS, start - 1))[0], 'within');
  assert.deepEqual(summarize('2027-01-24', start + HOUR, [call('2027-01-24', flat(5))], []).mornings.map(m => m.date), ['2027-01-24'], 'a morning comes in when it is over');
  const s = summarize('2027-01-24', pacificHour('2027-01-25', 13), [call('2027-01-24', flat(5))], []);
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
    // The archive of all messages comes in pages. What the test put there stands on the second one.
    if (url.includes('api.weather.gov/alerts?')) return {type: 'FeatureCollection', features: (url.includes('cursor') ? world.archive ?? [] : [{id: 'old', event: 'Marine Weather Statement'}]).map(properties => ({properties})), pagination: url.includes('cursor') ? null : {next: url + '&cursor=x'}};
    if (url.includes('api.weather.gov')) return {type: 'FeatureCollection', features: (world.alerts ?? []).map(properties => ({properties}))};
    if (url.endsWith('46011.txt')) return ndbc(world.rows[46011], ['wind', 'gust']);
    if (url.endsWith('46215.txt')) return ndbc(world.rows[46215], ['sea']);
    if (world.servedOnly && !url.startsWith('https://skippercast.com/feeds/forecasts/')) throw Error('the old forecast branch is unavailable');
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
  const world = {now: evening('2027-01-22') - HOUR, rows: buoys('2027-01-22'), servedOnly: true}, {go, file, has} = start(t, world);
  assert.equal(await go(), false, 'before 6 pm nothing is due');
  assert.equal(has('summary.json'), false, 'and no page opens');
  world.now = evening('2027-01-22');
  assert.equal(await go(), true);
  const first = file('calls/2027-01-22.json'), saved = JSON.parse(first);
  assert.deepEqual(JSON.parse(file('summary.json')).mornings, [], 'the call is saved, and not on the page before its morning is over');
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
  assert.equal(has('outcomes/2027-01-22.json'), true);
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

test('an advisory that came after the call leaves the morning out, shown with what we said', () => {
  const date = '2027-01-25', start = morningHours(date)[0], end = morningHours(date).at(-1), file = call(date, flat(5));
  const small = {id: 'a', event: 'Small Craft Advisory', messageType: 'Alert', sent: iso(start - 4 * HOUR), onset: iso(start + HOUR), ends: iso(end + HOUR), expires: iso(end), references: []};
  const newer = (at, more = {}) => ({...small, id: 'b', messageType: 'Update', sent: iso(at), references: [{identifier: 'a'}], ...more});
  const with_ = (...alerts) => outcome(file, {wind: 30}, [{zone: 'PZZ645', read_at: end + HOUR, alerts: []}, {zone: 'PZZ670', read_at: end + HOUR, alerts}]), counts = (...alerts) => with_(...alerts).alerts.listed.map(a => a.counts);
  const result = with_(small), s = summarize(date, pacificHour(date, 15), [file], [result]);
  assert.deepEqual([said(file)[0], result.complete, result.boats.map(b => b.outcome)], ['within', true, Array(4).fill('not scored')]);
  assert.deepEqual([s.days.advised, s.days.scored, s.within.calls, s.within.wrong.wind, s.mornings[0].advisories], [1, 0, 0, 0, ['Small Craft Advisory']]);
  assert.match(recordContent(s), /An advisory came after our call\. The National Weather Service posted Small Craft Advisory\. Not scored\.[\s\S]*Within all trip<\/td><td>Not scored/);
  assert.match(recordContent(s), /Mornings not scored: 1 with an advisory that came after our call\./);
  // It has to have stood during the morning: not one that was cancelled or moved to the afternoon before 6 am, nor one sent after 1 pm.
  assert.deepEqual(counts(small, newer(start - HOUR, {messageType: 'Cancel'})), [false, false]);
  assert.deepEqual(counts(small, newer(start - HOUR, {onset: iso(end + HOUR), ends: iso(end + 5 * HOUR)})), [false]);
  assert.deepEqual(counts({...small, replacedAt: iso(start - HOUR)}), [false]);
  assert.deepEqual(counts({...small, sent: iso(end + 60)}), [false]);
  assert.deepEqual([counts(small, newer(start + 2 * HOUR, {messageType: 'Cancel'})), counts({...small, sent: iso(end - 60), onset: iso(end - 60)}), counts(null), counts({...small, event: 'Marine Weather Statement'})], [[true, false], [true], [true], []]);
  // `replacedAt` names the last message of a chain, the reference the next one.
  assert.deepEqual(counts({...small, replacedAt: iso(end)}, newer(start - HOUR, {messageType: 'Cancel'})), [false, false]);
  // With one zone unread nobody knows. An advisory in the other one still settles it.
  const half = alerts => outcome(file, {}, [{zone: 'PZZ670', read_at: end + HOUR, alerts}]);
  assert.deepEqual([half([]), half([small])].map(o => summarize(date, pacificHour(date, 15), [file], [o]).mornings[0].state), ['unread', 'advised']);
  assert.equal(half([]).boats[0].outcome, 'not scored');
});

test('an advisory counts only for the hours it stood: not when it was cancelled or replaced before it began', () => {
  const date = '2027-01-25', start = morningHours(date)[0], end = morningHours(date).at(-1), file = call(date, flat(5));
  const ten = {id: 'a', event: 'Small Craft Advisory', messageType: 'Alert', sent: iso(start - 4 * HOUR), onset: iso(start + 4 * HOUR), ends: iso(end + HOUR), references: []};
  const newer = (at, more) => ({...ten, id: 'b', messageType: 'Update', sent: iso(at), references: [{identifier: 'a'}], ...more}), cancel = at => newer(at, {messageType: 'Cancel'});
  const with_ = (...alerts) => outcome(file, {}, [NO_ALERTS[0], {zone: 'PZZ670', read_at: end + HOUR, alerts}]), counts = (...alerts) => with_(...alerts).alerts.listed.map(a => a.counts);
  // For 10 am, cancelled at 8, at 10 itself, and at 11.
  assert.deepEqual([2, 4, 5].map(h => counts(ten, cancel(start + h * HOUR))), [[false, false], [false, false], [true, false]]);
  assert.deepEqual([with_(ten, cancel(start + 2 * HOUR)), with_(ten, cancel(start + 5 * HOUR))].map(o => summarize(date, pacificHour(date, 15), [file], [o]).mornings[0].state), ['scored', 'advised']);
  // Replaced at 8 am by one for the evening, and by one for 11 am, which then counts itself.
  assert.deepEqual(counts(ten, newer(start + 2 * HOUR, {onset: iso(end + 4 * HOUR), ends: iso(end + 9 * HOUR)})), [false]);
  assert.deepEqual(counts(ten, newer(start + 2 * HOUR, {onset: iso(start + 5 * HOUR)})), [false, true]);
  assert.deepEqual(counts({...ten, replacedAt: iso(start + 2 * HOUR)}), [false]);
  // Without a beginning, or with one that can't be read, it stood from the start.
  assert.deepEqual([null, 'soon'].map(onset => counts({...ten, onset}, cancel(start + 2 * HOUR))[0]), [true, true]);
});

test('the page says on how many of the mornings an advisory left out a call of ours would have been wrong', () => {
  const dates = ['2027-01-25', '2027-01-26', '2027-01-27'], calls = dates.map(date => call(date, flat(5))), at = pacificHour(dates[2], 15);
  const later = date => [NO_ALERTS[0], {zone: 'PZZ670', read_at: 0, alerts: [{id: 'a', event: 'Small Craft Advisory', sent: iso(evening(date) + 9 * HOUR), onset: iso(morningHours(date)[0]), ends: iso(morningHours(date).at(-1))}]}];
  const of = (...options) => summarize(dates[0], at, calls, calls.map((c, i) => outcome(c, options[i], later(c.date))));
  // 13 knots is wrong for the smallest boat alone. A morning is counted once, however many boats it was wrong for.
  const s = of({wind: 13}, {wind: 30}, {});
  assert.deepEqual([s.days.advised, s.advised, s.within, s.days.scored], [3, {judged: 3, wrong: 2}, {calls: 0, wrong: {wind: 0, gust: 0, sea: 0}}, 0]);
  assert.match(recordContent(s), /Had we scored the mornings when an advisory came after our call, at least one of our calls would have been wrong on 2 of 3\.<\/p>/);
  assert.match(recordContent(of({}, {}, {})), /would have been wrong on 0 of 3\.<\/p>/);
  // With too many readings missing nobody can say, as on any other morning: it is named and in neither number.
  const gap = {wind: 30, drop: m => m > 200}, one = of(gap, {wind: 30}, {}), two = of(gap, {}, gap), none = of(gap, gap, gap);
  assert.deepEqual([one, two, none].map(x => [x.days.advised, x.advised]), [[3, {judged: 2, wrong: 1}], [3, {judged: 1, wrong: 0}], [3, {judged: 0, wrong: 0}]]);
  assert.match(recordContent(one), /would have been wrong on 1 of 2\. On 1 more the buoys sent too little to tell\.<\/p>/);
  assert.match(recordContent(two), /would have been wrong on 0 of 1\. On 2 more the buoys sent too little to tell\.<\/p>/);
  assert.match(recordContent(none), / On the 3 mornings when an advisory came after our call, the buoys sent too little to tell if a call of ours would have been wrong\.<\/p>/);
  const single = summarize(dates[0], pacificHour(dates[0], 15), calls.slice(0, 1), [outcome(calls[0], gap, later(dates[0]))]);
  assert.match(recordContent(single), / On the morning when an advisory came after our call, the buoys sent too little to tell if a call of ours would have been wrong\.<\/p>/);
  for (const x of [none, single]) assert.doesNotMatch(recordContent(x), /Had we scored|\d of 0/);
  assert.doesNotMatch(recordContent(record(3)), /Had we scored|too little to tell/);
});

test('alerts that can’t be read again hold the morning back, then it reads not scored', async t => {
  const world = {now: evening('2027-01-22'), rows: buoys('2027-01-22')}, {go, file, has} = start(t, world);
  await go(); world.now = pacificHour('2027-01-22', 15); world.down = /weather\.gov\/alerts\?/; await go();
  assert.equal(has('outcomes/2027-01-22.json'), false);
  assert.deepEqual(JSON.parse(file('summary.json')).mornings.map(m => m.state), ['waiting']);
  // Back within five days: read, and the overnight advisory counts.
  const other = start(t, world), night = {id: 'a', event: 'Gale Warning', messageType: 'Alert', sent: '2027-01-22T06:00:00Z', onset: '2027-01-22T17:00:00Z', ends: '2027-01-23T05:00:00Z'};
  world.down = undefined; world.now = evening('2027-01-22'); await other.go(); world.now = pacificHour('2027-01-25', 15); world.archive = [night]; await other.go('2027-01-22');
  assert.deepEqual([JSON.parse(other.file('outcomes/2027-01-22.json')).alerts.listed[0].counts, JSON.parse(other.file('summary.json')).days.advised], [true, 1]);
  // Later NWS answers with an empty list. That is not "no advisory".
  world.archive = []; world.now = pacificHour('2027-01-27', 6); await go();
  const late = JSON.parse(file('outcomes/2027-01-22.json')), s = JSON.parse(file('summary.json'));
  assert.deepEqual([late.alerts.zones.map(z => [z.read, z.why]), late.boats[0].outcome, s.days.unread, s.days.scored], [Array(2).fill([false, '5 days have passed']), 'not scored', 1, 0]);
  assert.match(recordContent(s), /The weather alerts for this morning could not be read again afterwards\. Not scored\./);
});

test('two buoy rows with the same time that differ are no reading, whichever comes first', () => {
  const rows = [{t: 1800000000, wind: 7, gust: 9}, {t: 1800000600, wind: 7, gust: 9}], text = ndbc(rows, ['wind', 'gust']), lines = text.trimEnd().split('\n'), row = lines[2], higher = row.replace(' 7 ', ' 12 ');
  assert.notEqual(row, higher);
  const wind = (...more) => { const list = stationRows([...lines.slice(0, 2), ...more, lines[3]].join('\n'), '46011'); return [list.length, list.at(-1).wind, list.at(-1).gust]; };
  assert.deepEqual([wind(row, higher), wind(higher, row), wind(row, higher, row)], Array(3).fill([2, null, 9]));
  assert.deepEqual(wind(row, row), [2, 7, 9], 'the same row twice is one reading');
  // Seven such pairs in a row are more than an hour without a reading.
  const date = '2027-01-25', good = buoys(date), mixed = ndbc(good[46011].flatMap((r, i) => i > 5 && i < 13 ? [r, {...r, wind: r.wind + 9}] : [r]), ['wind', 'gust']);
  assert.deepEqual(makeOutcome(date, pacificHour(date, 15), {...good, 46011: stationRows(mixed, '46011')}, call(date, flat(5)), NO_ALERTS).missing_minutes, {wind: 70, gust: 0, sea: 0});
});

test('after an outage longer than the buoy files reach back, the morning reads missing with its reason', async t => {
  const world = {now: evening('2027-01-22'), rows: buoys('2027-01-22')}, {go, file} = start(t, world);
  await go(); world.now = pacificHour('2027-03-20', 15); world.rows = buoys('2027-03-20'); await go();
  const lost = JSON.parse(file('outcomes/2027-01-22.json')), s = JSON.parse(file('summary.json'));
  assert.deepEqual([lost.complete, lost.why, lost.readings['46011'].length], [false, 'read too late: the buoy file no longer reached back to this morning', 0]);
  assert.deepEqual([s.days.missing, s.days.waiting, s.days.scored], [1, 0, 0]);
  const page = recordContent(summarize('2027-01-22', pacificHour('2027-01-22', 15), [JSON.parse(file('calls/2027-01-22.json'))], [lost]));
  assert.match(page, /Buoy readings missing\. We read the buoys too late/); assert.match(page, /Mornings not scored: 1 with buoy readings missing\./);
});

// ---- publishing, on a throwaway repository -----------------------------------------

process.env.GIT_CONFIG_GLOBAL = '/dev/null'; process.env.GIT_CONFIG_NOSYSTEM = '1';
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
/** An origin and a shallow checkout of it, as the job has. `world.r2` is what the site reads: the commit it was last given, unless `world.r2down`. */
function job(t, world) {
  const dir = folder(t), origin = join(dir, 'origin.git'), seed = join(dir, 'seed'), root = join(dir, 'checkout');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin); git(dir, 'init', '-q', '-b', 'main', seed); mkdirSync(join(seed, 'scripts'));
  copyFileSync(new URL('../scripts/publish_branch_snapshot.sh', import.meta.url), join(seed, 'scripts/publish_branch_snapshot.sh'));
  git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'one'); git(seed, 'push', '-q', 'file://' + origin, 'main');
  git(dir, 'clone', '-q', '--depth', '1', 'file://' + origin, root);
  const sh = (command, ...args) => {
    if (command === 'python') return;
    if (!args[0].endsWith('publish_branch_r2.sh')) { if (args[1] === 'data') world.beforeCopy?.(); return execFileSync(command, args, {cwd: root, stdio: 'pipe'}); }
    if (world.r2down) throw Error('R2 upload failed');
    world.r2 = git(join(root, 'var/published'), 'rev-parse', 'HEAD');
  };
  const go = async () => { const calls = await save({root, from: '2027-01-22', now: () => world.now, sh, wait: async () => world.onWait?.(), waits: [], get: sources(world), log: line => world.onLog?.(line)}); if (world.dies) throw Error('the run died'); if (calls) await copy({root, sh, wait: async () => {}}); return calls; };
  const files = branch => git(origin, 'ls-tree', '-r', '--name-only', branch).split('\n'), heads = () => git(origin, 'for-each-ref', '--format=%(refname) %(objectname)');
  /** Somebody else's commit: `change` gets the files of the branch. */
  const meddle = (branch, change, ...push) => { const other = mkdtempSync(join(dir, 'other-')); git(other, 'clone', '-q', '-b', branch, 'file://' + origin, '.'); change(other); git(other, 'add', '-A'); git(other, 'commit', '-qm', 'meddle', '--allow-empty'); git(other, 'push', '-q', ...push, 'origin', 'HEAD:' + branch); };
  /** What GitHub does with a push: `body` is shell, with the branch as $1 and the new commit as $3. Without it every push is taken. */
  const hook = body => { mkdirSync(join(origin, 'hooks'), {recursive: true}); writeFileSync(join(origin, 'hooks/update'), `#!/bin/sh\n${body ?? 'exit 0'}\n`, {mode: 0o755}); };
  return {go, origin, root, files, heads, meddle, hook};
}

test('a call whose push slips past 5:50 is not published; the outcome beside it is', async t => {
  const world = {now: evening('2027-01-22'), rows: buoys('2027-01-22')}, {go, origin, files} = job(t, world);
  await go();
  world.now = pacificHour('2027-01-23', 6) - 601;
  let written = 0; world.onLog = line => { if (/^Wrote calls/.test(line)) { written++; world.now = pacificHour('2027-01-23', 6) - 600; } };
  await go();
  assert.equal(written, 1, 'the call was written a second before 5:50');
  for (const [branch, at] of [['public-record', ''], ['data', 'public-record/']]) assert.deepEqual(files(branch), ['calls/2027-01-22.json', 'outcomes/2027-01-22.json', 'summary.json'].map(name => at + name), branch);
  assert.ok(!git(origin, 'log', '--format=%s', '--name-only', 'public-record').includes('calls/2027-01-23'), 'not in the history either');
  world.now = pacificHour('2027-01-23', 15); world.rows = buoys('2027-01-23'); await go();
  assert.equal(JSON.parse(git(origin, 'show', 'public-record:summary.json')).days.late, 1);
  // One that is already on the branch stays, also when the copy comes after 6 am.
  const other = {now: pacificHour('2027-01-22', 6) - 601, rows: buoys('2027-01-22')}, second = job(t, other);
  other.beforeCopy = () => { other.now = pacificHour('2027-01-22', 6) + 60; };
  await second.go();
  assert.ok(second.files('data').includes('public-record/calls/2027-01-22.json'));
  // At 5:50 itself none is written.
  const third = job(t, {now: pacificHour('2027-01-22', 6) - 600, rows: buoys('2027-01-22')});
  assert.equal(await third.go(), 0);
});

test('a call that GitHub took after we had stopped waiting reads late, and the record goes on', async t => {
  const world = {now: pacificHour('2027-01-22', 6) - 660, rows: buoys('2027-01-22')}, {go, origin, root, files, meddle, hook} = job(t, world), at = ref => git(origin, 'rev-parse', ref);
  // The push starts at 5:49 and we hear nothing. At 5:52 the call isn't there, and it is too late for another one.
  hook('echo "$3" > held; exit 1'); world.onWait = () => { world.now = pacificHour('2027-01-22', 6) - 480; };
  assert.equal(await go(), 0);
  hook(); world.onWait = undefined;
  git(root, 'push', '-q', 'origin', readFileSync(join(origin, 'held'), 'utf8').trim() + ':refs/heads/public-record');
  // The first run that finds it can't save its mark. The next one still knows that nobody saw the call in time.
  world.now = pacificHour('2027-01-22', 15); hook('[ "$1" != refs/heads/public-record ]'); await assert.rejects(go(), /could not be pushed/);
  hook(); await go();
  const json = name => JSON.parse(git(origin, 'show', 'public-record:' + name));
  assert.deepEqual(files('public-record'), ['calls/2027-01-22.json', 'late/2027-01-22.json', 'outcomes/2027-01-22.json', 'summary.json']);
  assert.deepEqual([json('late/2027-01-22.json'), json('outcomes/2027-01-22.json').boats, json('summary.json').days.late], [{schema_version: 1, date: '2027-01-22', found_at: iso(world.now)}, [], 1]);
  assert.match(recordContent(json('summary.json')), /No call: late\./); assert.doesNotMatch(recordContent(json('summary.json')), /Within all trip/);
  assert.equal(at('public-record-seen'), at('public-record'), 'once it is marked, the next calls can be seen again');
  world.now = evening('2027-01-23'); await go(); world.now = pacificHour('2027-01-23', 15); world.rows = buoys('2027-01-23'); await go();
  assert.deepEqual([json('summary.json').days.late, json('summary.json').days.scored], [1, 1]);
  meddle('public-record', dir => rmSync(join(dir, 'late/2027-01-22.json'))); await assert.rejects(go(), /late\/2027-01-22\.json is gone/);
});

test('a run that dies before it has read its call back: the next look before 6 am will do, a later one won’t', async t => {
  for (const [look, state] of [[pacificHour('2027-01-22', 6) - 1, 'scored'], [pacificHour('2027-01-22', 6), 'late']]) {
    const world = {now: evening('2027-01-22'), rows: buoys('2027-01-22')}, {go, origin, hook} = job(t, world);
    hook('[ "$1" != refs/heads/public-record-seen ]'); await assert.rejects(go(), /could not be pushed/); hook();
    world.now = look; await go(); world.now = pacificHour('2027-01-22', 15); await go();
    assert.deepEqual(JSON.parse(git(origin, 'show', 'public-record:summary.json')).mornings.map(m => m.state), [state]);
  }
});

test('a call that somebody adds after its morning reads late; without the branch that marks what was seen, scored mornings stand', async t => {
  const world = {now: pacificHour('2027-01-22', 7), rows: buoys('2027-01-22')}, {go, origin, meddle} = job(t, world), json = name => JSON.parse(git(origin, 'show', 'public-record:' + name));
  await go(); world.now = evening('2027-01-23'); await go(); world.now = pacificHour('2027-01-23', 15); world.rows = buoys('2027-01-23'); await go();
  const counts = () => { const s = json('summary.json'); return [s.days.late, s.days.scored, s.within.calls]; };
  assert.deepEqual(counts(), [1, 1, 4]);
  meddle('public-record', dir => writeFileSync(join(dir, 'calls/2027-01-22.json'), readFileSync(join(dir, 'calls/2027-01-23.json'), 'utf8').replaceAll('2027-01-23', '2027-01-22')));
  await go();
  assert.deepEqual([json('late/2027-01-22.json').date, counts()], ['2027-01-22', [1, 1, 4]]);
  git(origin, 'update-ref', '-d', 'refs/heads/public-record-seen'); await go();
  assert.deepEqual([counts(), git(origin, 'rev-parse', 'public-record-seen')], [[1, 1, 4], git(origin, 'rev-parse', 'public-record')]);
});

test('without the branch that marks what was seen, a call counts only when the copy an earlier run made holds it', async t => {
  const world = {now: pacificHour('2027-01-22', 7), rows: buoys('2027-01-22')}, {go, origin, files, heads, meddle} = job(t, world), show = name => git(origin, 'show', 'public-record:' + name), json = name => JSON.parse(show(name));
  const counts = () => { const s = json('summary.json'); return [s.days.late, s.days.scored, s.within.calls]; }, unmark = () => git(origin, 'update-ref', '-d', 'refs/heads/public-record-seen');
  const at = async (now, date) => { world.now = now; world.rows = buoys(date); return go(); }, afternoon = date => at(pacificHour(date, 15), date);
  // The very first run has no call, no outcome and no mark: one in the morning finds nothing due, one in the evening saves its call.
  const before = heads(); assert.deepEqual([await go(), heads()], [0, before]);
  const first = {now: evening('2027-01-22'), rows: buoys('2027-01-22')}, other = job(t, first); assert.equal(await other.go(), 1);
  assert.equal(git(other.origin, 'rev-parse', 'public-record-seen'), git(other.origin, 'rev-parse', 'public-record'));
  first.now = pacificHour('2027-01-22', 15); await other.go(); assert.equal(JSON.parse(git(other.origin, 'show', 'public-record:summary.json')).days.scored, 1);
  // January 22 has an outcome and no call.
  await afternoon('2027-01-22'); assert.deepEqual(json('outcomes/2027-01-22.json').boats, []);
  await at(evening('2027-01-23'), '2027-01-23'); await afternoon('2027-01-23'); assert.deepEqual(counts(), [1, 1, 4]);
  // Nothing but the mark is gone: not a byte of the record changes, and last night's call, still without an outcome, counts too.
  const saved = git(origin, 'rev-parse', 'public-record'); unmark(); await go();
  assert.deepEqual([git(origin, 'rev-parse', 'public-record'), git(origin, 'rev-parse', 'public-record-seen')], [saved, saved]);
  await at(evening('2027-01-24'), '2027-01-24'); unmark(); await afternoon('2027-01-24'); assert.deepEqual(counts(), [1, 2, 8]);
  // The mark is gone and somebody adds a call for the morning that had none.
  meddle('public-record', dir => writeFileSync(join(dir, 'calls/2027-01-22.json'), readFileSync(join(dir, 'calls/2027-01-23.json'), 'utf8').replaceAll('2027-01-23', '2027-01-22'))); unmark(); await go();
  assert.deepEqual([files('public-record').filter(name => name.startsWith('late/')), counts()], [['late/2027-01-22.json'], [1, 2, 8]]);
  // An honest call that never got its copy has no proof left either.
  world.dies = true; await assert.rejects(at(evening('2027-01-25'), '2027-01-25'), /the run died/); world.dies = false; unmark(); await afternoon('2027-01-25');
  assert.deepEqual([json('late/2027-01-25.json').date, counts()], ['2027-01-25', [2, 2, 8]]);
});

test('a record that is set back before its copy was made stops the run', async t => {
  const world = {now: evening('2027-01-22'), rows: buoys('2027-01-22')}, {go, origin, files, heads} = job(t, world);
  await go(); const old = git(origin, 'rev-parse', 'public-record');
  world.now = evening('2027-01-23'); world.dies = true; await assert.rejects(go(), /the run died/); world.dies = false;
  const lost = git(origin, 'rev-parse', 'public-record');
  assert.equal(files('data').some(name => name.includes('2027-01-23')), false, 'the copy knows nothing of the second call');
  for (const back of [['update-ref', 'refs/heads/public-record', old], ['update-ref', '-d', 'refs/heads/public-record']]) {
    git(origin, ...back); const before = heads();
    await assert.rejects(go(), new RegExp(`the branch was set back: commit ${lost.slice(0, 12)} was on it and is gone`)); assert.equal(heads(), before, 'nothing was pushed');
  }
  git(origin, 'update-ref', 'refs/heads/public-record', 'refs/heads/public-record-seen');
  assert.equal(await go(), 2, 'put back where it was, the record goes on');
});

test('a summary.json that was changed by hand is made again by the next run, in the record and in what the site reads', async t => {
  const world = {now: evening('2027-01-22'), rows: buoys('2027-01-22', {wind: 30})}, {go, origin, files, meddle} = job(t, world), lines = [], put = []; world.onLog = line => { lines.push(line); if (/summary\.json was not what|summary\.json on the data branch was not what/.test(line)) put.push(line); };
  await go(); world.now = pacificHour('2027-01-22', 15); await go(); world.now += HOUR; await go();
  assert.deepEqual(put, [], 'a run with nothing changed says nothing');
  const good = git(origin, 'show', 'public-record:summary.json'), nicer = JSON.parse(good); nicer.within.wrong.wind = 0;
  assert.equal(JSON.parse(good).within.wrong.wind, 4);
  // On the data branch, and another job has already given it to the site.
  meddle('data', dir => writeFileSync(join(dir, 'public-record/summary.json'), JSON.stringify(nicer) + '\n')); world.r2 = git(origin, 'rev-parse', 'data');
  assert.equal(await go(), 1);
  assert.deepEqual([git(origin, 'show', world.r2 + ':public-record/summary.json'), world.r2, put.length], [good, git(origin, 'rev-parse', 'data'), 1]);
  // In the record itself, and once so that it can't be read at all.
  for (const body of [JSON.stringify(nicer), JSON.stringify({...JSON.parse(good), made_at: '2030-01-01T00:00:00Z'}), '{']) {
    put.length = 0; world.now += 60; meddle('public-record', dir => writeFileSync(join(dir, 'summary.json'), body + '\n'));
    assert.equal(await go(), 1);
    const again = ['public-record:', world.r2 + ':public-record/'].map(where => JSON.parse(git(origin, 'show', where + 'summary.json')));
    for (const s of again) assert.deepEqual(s, {...JSON.parse(good), made_at: iso(world.now)});
    assert.equal(put.length, 1, body.slice(0, 20));
  }
  assert.ok(files('data').includes('public-record/outcomes/2027-01-22.json'));
});

test('a saved call that was changed or removed stops the run, and nothing is published', async t => {
  const world = {now: evening('2027-01-22'), rows: buoys('2027-01-22')}, {go, origin, files, heads, meddle} = job(t, world), name = 'calls/2027-01-22.json';
  await go(); world.now = evening('2027-01-23'); await go();
  const good = git(origin, 'show', 'public-record:' + name) + '\n', head = git(origin, 'rev-parse', 'public-record');
  world.now = evening('2027-01-24');
  const refused = async words => { const before = heads(); await assert.rejects(go(), words); assert.equal(heads(), before, 'nothing was pushed'); };
  const put = (dir, file, body) => writeFileSync(join(dir, file), body);
  // On the record itself: changed, then removed. Both stay in its history, and restoring the file is the repair.
  meddle('public-record', dir => put(dir, name, good.replaceAll('"within"', '"above"'))); await refused(/nothing is published: calls\/2027-01-22\.json was changed after it was saved/);
  meddle('public-record', dir => rmSync(join(dir, name))); await refused(/calls\/2027-01-22\.json is gone/);
  meddle('public-record', dir => put(dir, name, good));
  // On the copy alone.
  meddle('data', dir => put(dir, 'public-record/' + name, good.replaceAll('"within"', '"above"'))); await refused(/calls\/2027-01-22\.json differs on the data branch/);
  meddle('data', dir => put(dir, 'public-record/' + name, good));
  assert.equal(await go(), 3, 'once restored, the record goes on');
  // Another writer saves a call for the same morning first: that one stays, and ours is not pushed over it.
  const race = {now: evening('2027-01-22'), rows: buoys('2027-01-22')}, third = job(t, race); await third.go();
  race.now = evening('2027-01-23'); race.onLog = line => { if (/^Wrote calls/.test(line)) { race.onLog = undefined; third.meddle('public-record', dir => put(dir, 'calls/2027-01-23.json', good.replaceAll('2027-01-22', '2027-01-23').replaceAll('"within"', '"above"'))); } };
  await third.go();
  assert.deepEqual([said(JSON.parse(git(third.origin, 'show', 'public-record:calls/2027-01-23.json')))[0], git(third.origin, 'log', '--format=%s', '-1', 'public-record~1')], ['above', 'meddle']);
  // The record set back to an older commit: its own history looks whole, the copy gives it away. The other way round is repaired.
  meddle('public-record', dir => git(dir, 'reset', '-q', '--hard', head), '--force'); await refused(/calls\/2027-01-24\.json is on the data branch and not in the record/);
  const second = {now: evening('2027-01-22'), rows: buoys('2027-01-22')}, again = job(t, second);
  await again.go(); const old = git(again.origin, 'rev-parse', 'data'); second.now = evening('2027-01-23'); await again.go();
  git(again.origin, 'update-ref', 'refs/heads/data', old); await again.go();
  assert.ok(again.files('data').includes('public-record/calls/2027-01-23.json'));
  assert.ok(files('data').includes('public-record/' + name));
});

test('when the copy for the site fails, the next run makes it good with nothing new to write', async t => {
  const world = {now: evening('2027-01-22'), rows: buoys('2027-01-22'), r2down: true}, {go, origin, files, meddle} = job(t, world);
  await assert.rejects(go(), /R2 upload failed/);
  assert.equal(world.r2, undefined);
  const saved = git(origin, 'rev-parse', 'public-record');
  world.r2down = false; world.now += HOUR; await go();
  assert.deepEqual([world.r2, git(origin, 'rev-parse', 'public-record')], [git(origin, 'rev-parse', 'data'), saved]);
  // Another job publishes the data branch in between: its file and ours both stay.
  let once = true; world.now = evening('2027-01-23');
  world.beforeCopy = () => { if (once) { once = false; meddle('data', dir => writeFileSync(join(dir, 'latest.json'), '{}')); } };
  await go();
  assert.deepEqual(files('data').filter(name => !name.includes('outcomes')), ['latest.json', 'public-record/calls/2027-01-22.json', 'public-record/calls/2027-01-23.json', 'public-record/summary.json']);
});

test('before the first evening nothing is published at all', async t => {
  const world = {now: evening('2027-01-22') - 3 * 24 * HOUR, rows: buoys('2027-01-22')}, {go, heads} = job(t, world), before = heads();
  assert.deepEqual([await go(), heads()], [0, before]);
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
  for (const words of ['not at anyone’s launch', '46011', '46215', '1.093', 'Copyright © 2027 European Centre for Medium-Range Weather Forecasts', 'creativecommons.org/licenses/by/4.0', 'does not accept any liability', 'docs/public-record.md', 'commits/public-record', 'content="noindex"']) assert.ok(html.includes(words), words);
  const words = recordContent(record(12)).replace(/<[^>]*>/g, ' ');
  assert.doesNotMatch(words, /\b(safe|safely|safety|reliable|proven|accurate|trusted|guarantee|clear|price|free|member|subscribe|sign up|\$)\b/i);
  assert.equal(recordHtml(record(1), '<main></main>', 'https://skippercast.com'), null);
  assert.deepEqual([{said: 'within', near: null, passing: null}, {said: 'within-until', near: iso(pacificHour('2027-01-22', 11)), passing: iso(pacificHour('2027-01-22', 13))}, {said: 'within-until', near: iso(pacificHour('2027-01-22', 11)), passing: iso(pacificHour('2027-01-22', 11))}, {said: 'close', near: iso(pacificHour('2027-01-22', 7)), passing: null}].map(saidWords),
    ['Within all trip', 'Within until 11 am, above from 1 pm', 'Within until 11 am, then above', 'Close from 7 am']);
});

test('the boats are called invented first, and a call shows only once its morning is over', () => {
  const calls = ['2027-01-22', '2027-01-23'].map(date => call(date, flat(5))), at = now => summarize('2027-01-22', now, calls, [outcome(calls[0])]);
  assert.match(recordContent(at(evening('2027-01-23'))), /^<h1>[^<]*<\/h1>\n<p>The four boats on this page are invented\. /);
  assert.deepEqual([evening('2027-01-23'), pacificHour('2027-01-23', 13) - 1, pacificHour('2027-01-23', 13)].map(now => at(now).mornings.map(m => m.date)), [['2027-01-22'], ['2027-01-22'], ['2027-01-23', '2027-01-22']]);
  assert.doesNotMatch(recordContent(at(evening('2027-01-23'))), /Jan 23/);
  assert.match(recordContent(at(evening('2027-01-23'))), /It shows here once that morning is over\./);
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

test('the job has its first morning and keeps Pacific time', () => {
  const job = read('../.github/workflows/public-record.yml'), hourly = read('../.github/workflows/feed-freshness.yml');
  assert.match(job, /if: github\.ref == 'refs\/heads\/main'\n/); assert.doesNotMatch(job + hourly, /vars\.PUBLIC_RECORD/);
  assert.match(job, /\n          FROM: "2026-12-28"\n        run: /);
  assert.equal(job.match(/- cron:/g).length, job.match(/timezone: America\/Los_Angeles/g).length);
  assert.match(job, /publish_public_record\.mjs save --from "\$FROM"/);
  // The copy runs on every run that has a call, not only after a change, and only it holds the R2 key.
  assert.match(job, /Copy it to the data branch and R2\n\s+if: steps\.save\.outputs\.calls != '0'\n[\s\S]*publish_public_record\.mjs copy/); assert.doesNotMatch(job, /outputs\.changed/);
  assert.equal(job.slice(0, job.indexOf('Copy it to')).includes('secrets.'), false);
  assert.match(hourly, /Ask for the public record in its hours\n\s+if: always\(\)\n[\s\S]{0,300}gh workflow run public-record\.yml --ref main/);
  assert.deepEqual([MODELS.length, BOATS.map(b => Object.values(b).join('/'))], [4, ['10/15/5', '12/18/6', '15/20/8', '18/25/8']]);
  assert.equal(scoreBoat({...BOATS[0], said: 'could not check', near: null, passing: null}, []).outcome, 'not scored');
});
