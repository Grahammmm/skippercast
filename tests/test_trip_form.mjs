// K-07: the trip form with the skipper's own limits. The contracts: only his own boat has limits; a blank limit is never filled in, judged or passed
// over in silence; the mornings beside a limit match the buoy's own file; and the table can hold a blank without touching a trip that is already in it.
// Made-up trips and people; the buoy rows are NDBC's (tests/fixtures/buoy-mornings). No network.
import './helpers/spanish-ready.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {Hono} from 'hono';
import * as form from '../web/trip-form.ts';
import * as alerts from '../web/alerts.ts';
import {weekendDigest} from '../web/digest.ts';
import {tripCalendar} from '../web/trip-calendar.ts';
import {t as say} from '../web/i18n.ts';
import {EBB, WAVE, WIND, assess, feed, region, rules, trip} from './fixtures/hour-rule/trips.mjs';
import {clock, notice, bars, HOUR, TICK} from './helpers/trip-clock.mjs';
import * as policy from '../server/alert-policy.ts';
import {ClientError} from '../server/errors.ts';
const {validateTrip, tripSpan} = await import('../server/trips.ts');
const {trips: routes} = await import('../server/routes/trips.ts');
const {TRIP_TERMS} = await import('../web/trip-page-terms.ts');

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8'), ROOT = new URL('..', import.meta.url).pathname, LA = 'America/Los_Angeles';
const buoys = JSON.parse(read('../web/buoy-mornings.json')), pst = s => Date.parse(s + '-08:00'), pdt = s => Date.parse(s + '-07:00');
const OTHERS = ['kayak', 'shore', 'dive', 'charter'], LIMITS = form.LIMIT_KEYS, BLANK = Object.fromEntries(LIMITS.map(k => [k, null]));
const dir = await mkdtemp(join(tmpdir(), 'trip-form-'));
test.after(() => rm(dir, {recursive: true, force: true}));
await build({stdin: {resolveDir: ROOT, loader: 'ts', contents: `export {TripForm} from './web/app/TripForm.tsx'; export {h} from 'preact'; export {render} from 'preact-render-to-string'; export {prepareCatalogue} from './web/i18n.ts';`},
  bundle: true, format: 'esm', platform: 'node', outfile: join(dir, 'form.mjs'), logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
const ui = await import(pathToFileURL(join(dir, 'form.mjs')).href);
await ui.prepareCatalogue('es');
const RANGE = {min: '2027-01-20', max: '2027-04-20'}, SPECIES = [{id: 'reef', name: 'Reef', group: 'Rockfish'}];
const typed = more => ({...form.newDraft('2027-01-23', 'reef'), point: 'central', ...more});
const boat = more => typed({travel_mode: 'boat', launch_point: form.MORRO_BAY_LAUNCH, boat_length_ft: '26', ...more});
const draw = (draft, lang = 'en', reg = region) => ui.render(ui.h(ui.TripForm, {region: reg, lang, draft, change() {}, onSubmit() {}, range: RANGE, species: SPECIES, problem: null, disabled: false, form: null}));
// What is hidden only to keep its room is not on the page.
const text = html => html.replace(/<div data-off[^>]*>.*?<\/div>/gs, ' ').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
const problem = draft => form.draftProblem(draft, region, RANGE);
const body = draft => JSON.parse(JSON.stringify(form.tripRequest(draft, region)));
const NOW = pst('2027-01-20T12:00:00'), accept = input => validateTrip(input, NOW);

test('acceptance: kayak, shore, dive and charter trips never show limits or an offer', () => {
  const typedBefore = {wind_limit: '12', gust_limit: '18', sea_limit: '6', chop_limit: '2', boat_length_ft: '26', morning_hour: '4'};
  for (const mode of OTHERS) {
    for (const lang of ['en', 'es']) {
      const html = draw(typed({travel_mode: mode, ...typedBefore}), lang);
      assert.doesNotMatch(html, /name="(wind|gust|sea|chop)_limit"|name="boat_length_ft"|name="morning_hour"|trip-mornings/, `${mode} ${lang}`);
      assert.ok(html.includes(say('alerts.mode.numbers', lang).replace(/'/g, '&#39;')) || text(html).includes(say('alerts.mode.numbers', lang)), `${mode} ${lang}: it says what they get`);
    }
    const sent = body(typed({travel_mode: mode, ...typedBefore}));
    assert.deepEqual([...LIMITS, 'boat_length_ft', 'morning_hour'].map(k => sent[k]), [null, null, null, null, null, null], `${mode}: what was typed before the answer changed is not sent`);
    assert.equal(accept(sent).travel_mode, mode);
    // In a gale the trip gets numbers, whatever the row holds.
    for (const row of [BLANK, {wind_limit: 40, gust_limit: 40, sea_limit: 10}]) {
      const a = assess(policy, [{...trip, ...row, travel_mode: mode, launch_point: form.LAUNCH_ELSEWHERE}, feed([[WIND, 'wind_speed_10m', 'all', 38]])]), message = policy.alertMessage(trip, region, a, 'initial');
      assert.deepEqual([a.status, a.call.result, a.call.blocks, a.values.wind], ['numbers only', null, ['numbers-only'], 38], mode);
      assert.match(message, /We aren't checking your limits/); assert.match(message, /Wind 38\.0 kt/); assert.doesNotMatch(message, /within|above|close to/i, mode);
    }
  }
  // No forecast to read is never passed off as "just numbers".
  const kayak = {...trip, ...BLANK, travel_mode: 'kayak'};
  assert.match(policy.alertMessage(kayak, region, policy.assessTrip(kayak, region, null, rules, [], NOW), 'initial'), /\nCould not check this trip\. We aren't checking your limits/);
  const all = [form.newDraft('2027-01-23', 'reef'), boat(), ...OTHERS.map(m => typed({travel_mode: m}))].flatMap(d => [draw(d), draw(d, 'es')]).map(text).join(' ');
  assert.doesNotMatch(all, /\$|price|offer|precio|oferta|\bsafe\b|segur[oa]|recommend|recomend/i);
});

test('acceptance: a Morro Bay trip needs a boat length, a Port San Luis trip does not', () => {
  assert.deepEqual(problem(boat({boat_length_ft: ''})), {field: 'boat_length_ft', id: 'alerts.problem.length'});
  assert.equal(problem(boat()), null);
  assert.equal(problem(boat({launch_point: form.PORT_SAN_LUIS_LAUNCH, boat_length_ft: ''})), null);
  assert.deepEqual(problem(boat({launch_point: ''})), {field: 'launch_point', id: 'alerts.problem.launch'});
  for (const bad of ['5', '121', 'x']) assert.equal(problem(boat({launch_point: form.PORT_SAN_LUIS_LAUNCH, boat_length_ft: bad})).field, 'boat_length_ft', bad);
  // The server asks for the same, also when nobody says where the boat launches.
  const sent = body(boat());
  assert.equal(accept(sent).boat_length_ft, 26);
  for (const launch_point of [form.MORRO_BAY_LAUNCH, null, 'another-ramp']) assert.throws(() => accept({...sent, launch_point, boat_length_ft: null}), /boat length required at Morro Bay/, String(launch_point));
  assert.equal(accept({...sent, launch_point: form.PORT_SAN_LUIS_LAUNCH, boat_length_ft: null}).boat_length_ft, null);
});

test('acceptance: each limit shows last year\'s mornings that met it, month by month, matching a hand count for one month', () => {
  assert.equal(buoys.year, 2025, 'a table for a new year: put that year\'s rows into tests/fixtures/buoy-mornings and count them by hand again');
  // Another way than scripts/build_buoy_mornings.mjs: January is PST all month and June PDT, so 6 am to 1 pm is a fixed span of UTC hours (the fixture holds
  // only those rows), and the limit is turned into the buoy's own unit: 12 kt at 10 m is 5.6 m/s at the buoy, 15 kt 7.0 m/s, 6 ft 1.82 m.
  const count = (file, column, most, enough) => {
    const days = new Map();
    for (const row of read('fixtures/buoy-mornings/' + file).trim().split('\n').slice(2).map(l => l.split(' '))) if (Number(row[column]) < 99) days.set(row[2], [...days.get(row[2]) ?? [], Number(row[column])]);
    const full = [...days.values()].filter(v => v.length >= enough);
    return [full.filter(v => v.every(x => x <= most)).length, full.length];
  };
  const wind = count('46011-2025-01.txt', 5, 5.6, 37), gust = count('46011-2025-01.txt', 6, 7.0, 37), sea = count('46215-2025-06.txt', 5, 1.82, 12);
  assert.deepEqual([wind, gust, sea], [[14, 31], [11, 31], [13, 21]]);
  const html = draw(boat({wind_limit: '12', gust_limit: '15', sea_limit: '6'})), months = html.match(/<ol>.*?<\/ol>/gs).map(ol => ol.match(/<li>.*?<\/li>/gs).map(text));
  assert.equal(months.length, 3); for (const m of months) assert.equal(m.length, 12);
  assert.deepEqual([months[0][0], months[1][0], months[2][5]].map(s => s.trim()), ['Jan 14 of 31', 'Jan 11 of 31', 'Jun 13 of 21']);
  assert.match(text(html), /Not counted, too few readings: Jun 18, 23–30; Jul 1–21; Oct 21\./, 'days with too few readings are named');
  assert.match(text(html), /Mornings in 2025 when wind stayed at 12 kt or less:/);
  assert.match(text(html), /It is what happened at a buoy, not a forecast and not advice\./);
  assert.match(text(draw(boat({wind_limit: '12'}), 'es')), /ene 14 de 31/);
  assert.deepEqual([buoys.wind.station, buoys.gust.station, buoys.sea.station, buoys.year], ['46011', '46011', '46215', 2025]);
  for (const [id, s] of Object.entries(buoys.sources)) { assert.equal(s.url, `https://www.ndbc.noaa.gov/data/historical/stdmet/${id}h2025.txt.gz`); assert.match(s.sha256, /^[0-9a-f]{64}$/); }
  assert.doesNotMatch(draw(boat({wind_limit: '12'}), 'en', {...region, id: 'elsewhere'}), /trip-mornings|46011/, 'another coast has no count');
});

test('limits start blank: no number is filled in, suggested or shown as an example, and a blank says it won\'t be judged', () => {
  const html = draw(boat());
  for (const key of LIMITS) assert.match(html, new RegExp(`<input name="${key}" value(="")?[ />]`), key);
  assert.doesNotMatch(html, /placeholder/);
  const ask = text(html.slice(html.indexOf('What was the roughest day')));
  for (const what of ['wind', 'gusts', 'seas', 'chop']) assert.ok(ask.includes(`Blank: ${what} won't be judged.`), what);
  assert.ok(ask.includes(say('alerts.blank.all', 'en')), 'all three blank: numbers only');
  assert.doesNotMatch(ask.replace(say('alerts.met.source', 'en'), ''), /\d/, 'no number stands anywhere near a blank limit');
  assert.ok(!text(draw(boat({sea_limit: '4'}))).includes('numbers only'));
  assert.ok(text(draw(boat({chop_limit: '2'}))).includes('numbers only'), 'chop alone judges nothing');
  // Nothing of the device is read, but for the boat's own length in the sheet (e2e/trip-form-seen.spec.ts): no saved limits, no profile.
  assert.match(read('../web/app/TripAlerts.tsx'), /import \{savedBoat\} from '\.\.\/\.\.\/dist\/boat-handling\.js';/);
  for (const file of ['app/TripForm.tsx', 'app/TripAlerts.tsx', 'trip-form.ts', 'app/brief-alert-prefill.ts']) assert.doesNotMatch(read('../web/' + file).replace(/import \{savedBoat\} from .*/, ''), /boat-handling|limits\.ts'|tripDefaults|profileTripDefaults|ownLimits/, file);
  assert.deepEqual([problem(boat({wind_limit: '31'})), problem(boat({gust_limit: '0'})), problem(boat({sea_limit: '10.5'})), problem(boat({chop_limit: '0.4'})), problem(boat({wind_limit: '12', gust_limit: '11'}))].map(p => p.id),
    ['windRange', 'gustRange', 'seaRange', 'chopRange', 'gust'].map(x => 'alerts.problem.' + x));
  assert.equal(problem(boat({gust_limit: '1'})), null, 'a gust limit without a wind limit is complete');
});

test('a blank wind limit with a gale forecast is never "within your limits" by silence', () => {
  const gale = feed([[WIND, 'wind_speed_10m', 9, 34], [WIND, 'wind_gusts_10m', 'all', 12]]), t = {...trip, travel_mode: 'boat', wind_limit: null, gust_limit: 40};
  const a = assess(policy, [t, gale]), message = policy.alertMessage(t, region, a, 'initial');
  assert.deepEqual([a.status, a.call.result, a.not_judged], ['within limits', 'within', ['wind', 'chop']]);
  assert.match(message, /^.*\nwithin limits for gusts and seas\. Wind and chop not judged: no limit set\. Window/); assert.match(message, /Wind 34\.0 kt/);
  assert.ok(a.call.say.includes('Not judged, no limit set: wind, chop'), 'the paid text can\'t leave it out either');
  assert.match(policy.alertMessage(t, region, assess(policy, [{...t, sea_limit: 1}, gale]), 'update'), /above limits\. Wind and chop not judged: no limit set/);
  const saved = {...t, id: 'a', region: region.id, date: '2027-01-23', last_assessment: JSON.stringify(a)}, names = alerts.alertNames(region);
  assert.match(weekendDigest([saved], names, '2027-01-20').days[0].lines[0], /within your saved limits \(wind, chop not judged: no limit set\)/);
  // An hour counts as checked when each limit that is set has a reading (1.1); without any of the three, nothing is judged.
  assert.equal(assess(policy, [t, feed([[WIND, 'wind_speed_10m', 9, null]])]).status, 'within limits');
  assert.equal(assess(policy, [t, feed([[WAVE, 'wave_height', 9, null]])]).status, 'unverified');
  const none = assess(policy, [{...t, ...BLANK, chop_limit: .5}, gale]);
  assert.deepEqual([none.status, none.call.result, none.not_judged], ['numbers only', null, undefined]);
  assert.match(policy.alertMessage({...t, ...BLANK}, region, none, 'initial'), /We aren't checking your limits: you set none/);
  assert.equal(assess(policy, [{...trip, travel_mode: 'boat', chop_limit: 1, boat_sea: 2.6}, feed([['ncep_gfswave016', 'wind_wave_height', 9, 1.2]])]).status, 'above limits', 'the chop limit is the one he typed, not his saved boat\'s');
});

test('a 26 ft boat from Morro Bay under a restriction is held; the entrance is only for who crosses it', async () => {
  const now = pst('2026-11-11T12:00:00'), {readBars, nextBarState} = await import('../server/bar-report.ts');
  const state = words => nextBarState(null, readBars(bars(now - HOUR, 'Restricted', words), now), now), rough = feed([['ncep_gfswave016', 'wave_height', 'all', 7]]);
  const see = (t, words = '30 FT') => { const row = {...trip, sea_limit: 10, point: 'central', travel_mode: 'boat', ...t}, a = assess(policy, [row, rough, [], rules, EBB], state(words)); return {a, message: policy.alertMessage(row, region, a, 'initial')}; };
  const held = see({launch_point: form.MORRO_BAY_LAUNCH, boat_length_ft: 26});
  assert.deepEqual([held.a.call.result, held.a.call.blocks.includes('coast-guard')], [null, true]); assert.match(held.message, /RESTRICTS boats 30 ft or less at Morro Bay \(yours 26\)/);
  assert.equal(see({launch_point: form.MORRO_BAY_LAUNCH, boat_length_ft: 32}).a.entrance.blocks, false);
  const crosses = (mode, launch_point, point = 'central') => 'entrance' in see({travel_mode: mode, launch_point, point}).a;
  for (const mode of ['kayak', 'dive', 'charter']) {
    assert.deepEqual([crosses(mode, form.MORRO_BAY_LAUNCH), crosses(mode, null), crosses(mode, null, 'avila'), crosses(mode, form.LAUNCH_ELSEWHERE), crosses(mode, form.PORT_SAN_LUIS_LAUNCH)], [true, true, true, false, false], mode);
    assert.match(draw(typed({travel_mode: mode})), /Do you launch from Morro Bay\?/);
  }
  assert.deepEqual([crosses(null, null), crosses(null, null, 'avila'), crosses('boat', form.PORT_SAN_LUIS_LAUNCH)], [true, false, false], 'trips already saved, and Port San Luis, as before');
  const shore = see({travel_mode: 'shore', launch_point: form.MORRO_BAY_LAUNCH});
  assert.equal('entrance' in shore.a, false); assert.doesNotMatch(shore.message, /entrance|\bbar\b|Coast Guard/i, 'no entrance line from shore');
  assert.doesNotMatch(draw(typed({travel_mode: 'shore'})), /launch_point/);
  // An answer goes when the question changes with the way of going; it never travels unseen.
  const luis = form.editDraft(boat({launch_point: form.PORT_SAN_LUIS_LAUNCH}), 'travel_mode', 'kayak', region);
  assert.equal(luis.launch_point, ''); assert.equal(form.editDraft(boat(), 'travel_mode', 'kayak', region).launch_point, form.MORRO_BAY_LAUNCH);
});

test('an overnight trip on March 13 to 14, 2027 has its hours across midnight and the clock change', async t => {
  const night = {...trip, travel_mode: 'boat', launch_point: form.PORT_SAN_LUIS_LAUNCH, date: '2027-03-13', start_hour: 20, end_hour: 5, plan: null}, hours = policy.tripTimes(night, LA);
  assert.deepEqual(hours.map(h => h * 1000), [...[20, 21, 22, 23].map(h => pst(`2027-03-13T${h}:00:00`)), pst('2027-03-14T00:00:00'), pst('2027-03-14T01:00:00'), ...[3, 4, 5].map(h => pdt(`2027-03-14T0${h}:00:00`))]);
  assert.deepEqual(tripSpan(night, LA), {launch: pst('2027-03-13T20:00:00'), end: pdt('2027-03-14T05:00:00')});
  assert.equal(policy.tripTimes({...night, end_hour: 2}, LA).at(-1) * 1000, pdt('2027-03-14T03:00:00'), 'a return at the hour that is skipped is the hour after it');
  assert.equal(policy.tripTimes({...night, end_hour: 20}, LA).length, 24, 'the same hour is the next day');
  assert.equal(policy.tripTimes({...night, date: '2027-11-06', end_hour: 2}, LA).length, 8, 'the hour that comes twice counts twice');
  assert.deepEqual(policy.tripTimes({...night, travel_mode: null}, LA), [], 'never for a trip from before the question');
  // Both days must be in season.
  const season = until => ({...rules, species: {rockfish: {source_ids: [], windows: [{start: '2027-01-01', end: until}]}}}), legal = until => policy.assessTrip(night, region, null, season(until), [], NOW).legal;
  assert.ok(legal('2027-03-13')); const at = pst('2027-03-13T12:00:00'), s = clock(t, at), row = r => policy.assessTrip(night, region, {}, r, [], at);
  assert.equal(row(season('2027-03-13')).legal, 'unverified', 'no forecast here'); s.trip('nina', '2027-03-13', 20, 5, {travel_mode: 'boat', launch_point: form.PORT_SAN_LUIS_LAUNCH, boat_length_ft: 26});
  // The wind comes up for 4 am while she is out: the forecast hours after midnight are still hers.
  s.alerts.PZZ645 = undefined; await s.tick(at);
  assert.equal(s.stored('nina').status, 'within limits'); assert.equal(s.stored('nina').call.launch * 1000, pst('2027-03-13T20:00:00'));
  const checks = async from => { s.nwsReads.length = 0; await s.tick(from); return s.nwsReads.length > 0; };
  assert.deepEqual([await checks(pst('2027-03-14T00:15:00')), await checks(pdt('2027-03-14T04:45:00')), await checks(pdt('2027-03-14T05:00:00')), await checks(pdt('2027-03-14T05:15:00'))], [true, true, true, false], 'checked until she is back, then no more');
  assert.match(policy.alertMessage(night, region, assess(policy, [night, feed()]), 'initial'), /Window 20:00–5:00 the next day America/);
  const saved = {...night, id: 'n', region: region.id, limits: ''}, names = alerts.alertNames(region);
  assert.match(alerts.tripLine(saved, names), /20:00–5:00 \(next day\)/);
  assert.match(tripCalendar(saved, {speciesNames: [], limits: '', appUrl: 'https://x.test', now: new Date(at)}), /DTSTART:20270314T040000Z\r\nDTEND:20270314T120000Z/);
  assert.equal(alerts.tripRecaps([saved], [], [], '2027-03-14').upcoming.length, 1, 'still ahead on the morning she comes back');
  assert.ok(text(draw(boat({date: '2027-03-13', start_hour: '20', end_hour: '5'}))).includes('You return the next day, Sun 14 Mar.'));
  assert.equal(accept({...body(boat({start_hour: '20', end_hour: '5'}))}).end_hour, 5);
});

test('an overnight trip back late on its second day is checked until then, also once it is the day after in UTC', async t => {
  const s = clock(t, pdt('2027-03-14T12:00:00')); s.trip('omar', '2027-03-13', 20, 19, {travel_mode: 'boat', launch_point: form.PORT_SAN_LUIS_LAUNCH, boat_length_ft: 26});
  const checks = async at => { s.nwsReads.length = 0; await s.tick(at); return s.nwsReads.length > 0; };
  // 5 pm PDT is midnight UTC: from then on the trip's date is two UTC days back.
  assert.deepEqual([await checks(pdt('2027-03-14T16:45:00')), await checks(pdt('2027-03-14T17:15:00')), await checks(pdt('2027-03-14T19:00:00')), await checks(pdt('2027-03-14T19:15:00'))], [true, true, true, false]);
});

test('an overnight trip is out of season when either day is', () => {
  const night = {...trip, travel_mode: 'boat', date: '2026-11-12', start_hour: 20, end_hour: 5}, on = (...windows) => assess(policy, [night, feed(), [], {...rules, species: {rockfish: {source_ids: [], windows}}}]).legal;
  assert.equal(on({start: '2026-11-01', end: '2026-11-12'}), 'closed'); assert.equal(on({start: '2026-11-13', end: '2026-12-01'}), 'closed');
  assert.equal(on({start: '2026-11-01', end: '2026-11-13'}), 'reviewed season'); assert.equal(on({start: '2026-11-01', end: '2026-11-12'}, {start: '2026-11-13', end: '2026-12-01', restriction: 'Two hooks.'}), 'restricted');
});

test('the morning hour is two hours before launch unless they change it, and may fall on the evening before', () => {
  assert.deepEqual([6, 2, 1, 0, 23].map(form.usualMorningHour), [4, 0, 23, 22, 21]);
  assert.deepEqual([[4, 6], [6, 6], [7, 6], [19, 6], [23, 1], [18, 1], [19, 20]].map(a => form.morningDay(...a)), ['launch day', null, null, 'evening before', 'evening before', null, 'launch day']);
  assert.equal(body(boat({start_hour: '6'})).morning_hour, 4); assert.equal(body(boat({start_hour: '6', morning_hour: '3'})).morning_hour, 3);
  assert.equal(problem(boat({start_hour: '6', morning_hour: '9'})).id, 'alerts.problem.morning'); assert.throws(() => accept({...body(boat()), morning_hour: 12}), /invalid morning_hour/);
  assert.match(text(draw(boat({start_hour: '1', date: '2027-01-23'}))), /23:00 on Fri 22 Jan\./);
});

const api = (sql, owner = 'dave') => {
  // Saving and changing a trip asks for the terms (tests/test_email_sign_in.mjs).
  if (sql.prepare("SELECT 1 FROM sqlite_master WHERE name='terms_acceptance'").get()) sql.prepare("INSERT OR IGNORE INTO terms_acceptance(id,account,version,words,language,accepted_at) VALUES(?,?,?,'made up','en','2026-01-01')").run('tick-' + owner, owner, TRIP_TERMS.version);
  const DB = {prepare: q => { const s = sql.prepare(q); let args = []; return {bind(...a) { args = a; return this; }, first: async () => s.get(...args) ?? null, all: async () => ({results: s.all(...args)}), run: async () => ({meta: {changes: Number(s.run(...args).changes)}})}; }};
  const app = new Hono(); app.use(async (c, next) => { c.set('owner', owner); await next(); }); app.route('/', routes);
  app.onError((e, c) => c.json({error: e.message}, e instanceof ClientError ? 400 : 500));
  return async (method, input) => { const r = await app.request('/api/trips', {method, ...(input ? {body: JSON.stringify(input), headers: {'Content-Type': 'application/json'}} : {})}, {DB}); return [r.status, await r.json()]; };
};
const journal = JSON.parse(read('../drizzle/meta/_journal.json')).entries, migration = tag => read(`../drizzle/${tag}.sql`);
const database = last => { const sql = new DatabaseSync(':memory:'); sql.exec('PRAGMA foreign_keys=ON'); for (const {tag, idx} of journal) if (idx <= last) sql.exec(migration(tag)); if (last === Infinity) sql.exec("INSERT INTO users(id,created_at) VALUES('dave','x')"); return sql; };
const tomorrow = new Intl.DateTimeFormat('en-CA', {timeZone: LA}).format(Date.now() + 2 * 86400000);

test('an old client with three limits and no travel mode saves what it always did; limits with a kayak are refused', async () => {
  const sql = database(Infinity), call = api(sql), old = {region: 'morro-bay', point: 'central', species: 'reef', date: tomorrow, start_hour: 7, end_hour: 13, wind_limit: 8, gust_limit: 12, sea_limit: 3, boat: {name: 'Skiff', sea: .7, wind: .8, chop_period: 4.2}};
  assert.equal((await call('POST', old))[0], 201);
  const row = sql.prepare('SELECT * FROM trips').get();
  assert.deepEqual([row.wind_limit, row.gust_limit, row.sea_limit, row.boat_sea, row.boat_name, row.travel_mode, row.chop_limit, row.boat_length_ft, row.morning_hour], [8, 12, 3, .7, 'Skiff', null, null, null, null]);
  for (const missing of ['wind_limit', 'gust_limit', 'sea_limit']) assert.deepEqual(await call('POST', {...old, [missing]: undefined}), [400, {error: 'invalid ' + missing}], 'a limit that is missing is a mistake, not a blank');
  assert.equal((await call('POST', {...old, end_hour: 5}))[0], 400, 'and its trips end the same day');
  for (const mode of OTHERS) assert.deepEqual(await call('POST', {...old, travel_mode: mode}), [400, {error: 'limits are only for your own boat'}], mode);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM trips').get().n, 1, 'nothing refused was stored');
  // The new form's trip, a blank limit in it, reads back blank in the list and never as a number.
  assert.equal((await call('POST', {...body(boat({wind_limit: '12'})), date: tomorrow}))[0], 201);
  const listed = (await call('GET'))[1].trips.find(t => t.travel_mode);
  assert.deepEqual([listed.wind_limit, listed.gust_limit, listed.sea_limit, listed.chop_limit, listed.boat_length_ft, listed.morning_hour, listed.launch_point, listed.boat_sea], [12, null, null, null, 26, 5, form.MORRO_BAY_LAUNCH, null]);
  assert.equal(alerts.savedTripLimits(listed), 'Saved limits: wind 12 kt · gust no limit, not judged · sea no limit, not judged · chop no limit, not judged');
  assert.equal(alerts.savedTripLimits({...listed, travel_mode: 'kayak', ...BLANK}), 'Numbers only: no limits checked');
  assert.match(read('../server/routes/account.ts'), /trips: \(await d\.prepare\('SELECT \* FROM trips WHERE owner=\?'\)/, 'the account export hands out the row as it is, blanks as null');
});

test('Use again copies a blank as a blank, and never a limit the old form had filled in', () => {
  const saved = {id: 'a', region: region.id, point: 'central', species: 'reef', date: '2027-01-02', start_hour: 6, end_hour: 13, wind_limit: 12, gust_limit: null, sea_limit: 5, chop_limit: null, travel_mode: 'boat', launch_point: form.MORRO_BAY_LAUNCH, boat_length_ft: 26, morning_hour: 4};
  assert.deepEqual(alerts.reuseTrip(saved, region), {species: 'reef', omitted: [], fields: {travel_mode: 'boat', point: 'central', start_hour: 6, end_hour: 13, launch_point: form.MORRO_BAY_LAUNCH, boat_length_ft: 26, morning_hour: 4, wind_limit: 12, sea_limit: 5}});
  assert.deepEqual(alerts.reuseTrip({...saved, travel_mode: null}, region), {species: 'reef', omitted: ['limits'], fields: {point: 'central', start_hour: 6, end_hour: 13}});
  assert.deepEqual(alerts.reuseTrip({...saved, travel_mode: 'kayak', launch_point: 'stop-3'}, region).fields, {travel_mode: 'kayak', point: 'central', start_hour: 6, end_hour: 13});
});

test('the table takes a blank limit without moving a trip: rows, alerts and receipts stay byte for byte, also if it stops halfway', () => {
  const own = journal.findIndex(e => e.tag.endsWith('_trip_own_limits')), steps = migration(journal[own].tag).split('--> statement-breakpoint');
  const fill = () => {
    const sql = database(own - 1);
    // Nothing points at a trip today. A table that did, with its rows deleted along with their trip, is what a dropped table would empty.
    sql.exec("CREATE TABLE child(id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE)");
    const add = (table, row) => sql.prepare(`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
    for (const [i, [wind, gust, sea]] of [[8, 12, 3], [12.5, 17.25, .5], [30, 40, 10], [1, 1, 2.5]].entries()) {
      add('trips', {id: 't' + i, owner: 'o' + i, region: 'morro-bay', point: 'central', species: 'reef', date: '2027-01-2' + i, start_hour: 6, end_hour: 13, wind_limit: wind, gust_limit: gust, sea_limit: sea, created_at: 'x', boat_name: i ? 'Señor "Sol"' : null, boat_sea: i ? .7 : null, last_assessment: '{"status":"within limits"}', travel_mode: i === 3 ? 'kayak' : null, boat_length_ft: i === 2 ? 26 : null});
      add('alert_events', {id: 'e' + i, trip_id: 't' + i, owner: 'o' + i, kind: 'final', message: 'Día\nseas 3.0 ft', created_at: 'x', status: 'delivered'}); add('delivery_receipts', {id: 'r' + i, event_id: 'e' + i, subscription_id: 's', status: 'accepted', attempt_at: 'x'}); add('child', {id: 'c' + i, trip_id: 't' + i});
    }
    return sql;
  };
  const dump = sql => Object.fromEntries(['alert_events', 'delivery_receipts', 'child'].map(table => [table, sql.prepare(`SELECT * FROM ${table} ORDER BY id`).all()]));
  const before = fill(), rows = before.prepare('SELECT * FROM trips ORDER BY id').all(), rest = dump(before);
  for (let stop = 0; stop <= steps.length; stop++) {
    const sql = fill(); for (const step of steps.slice(0, stop)) sql.exec(step);
    const now = sql.prepare('SELECT * FROM trips ORDER BY id').all();
    assert.deepEqual(dump(sql), rest, `after ${stop} statements`); assert.equal(now.length, rows.length);
    for (const [i, row] of rows.entries()) for (const [key, value] of Object.entries(row)) assert.deepEqual(now[i][key] ?? now[i][key + '_0027'] ?? null, value, `after ${stop} statements: ${key} of ${row.id}`);
  }
  before.exec('BEGIN'); before.exec(steps.join('')); before.exec('COMMIT');
  assert.deepEqual(before.prepare(`SELECT ${Object.keys(rows[0])} FROM trips ORDER BY id`).all(), rows); assert.deepEqual(before.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(before.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='trips' AND sql IS NOT NULL ORDER BY name").all().map(r => r.name), ['trip_due', 'trip_owner']);
  assert.deepEqual(Object.values(before.prepare('SELECT chop_limit,morning_hour FROM trips LIMIT 1').get()), [null, null], 'nothing is made up for a trip from before');
  before.prepare('UPDATE trips SET wind_limit=NULL,gust_limit=NULL,sea_limit=NULL WHERE id=?').run('t0');
});

// From the first independent review of the form.
test('an edit cannot bring a boat without a length to the Morro Bay entrance', async () => {
  const sql = database(Infinity), call = api(sql), save = more => call('POST', {...body(boat({wind_limit: '12', ...more})), date: tomorrow});
  const [, {id}] = await save({launch_point: form.PORT_SAN_LUIS_LAUNCH, boat_length_ft: ''}), launch = () => sql.prepare('SELECT launch_point FROM trips WHERE id=?').get(id).launch_point;
  assert.deepEqual(await call('PATCH', {id, launch_point: form.MORRO_BAY_LAUNCH}), [400, {error: 'boat length required at Morro Bay'}]);
  assert.equal(launch(), form.PORT_SAN_LUIS_LAUNCH); assert.equal((await call('PATCH', {id, status: 'done'}))[0], 200);
  const [, long] = await save({launch_point: form.PORT_SAN_LUIS_LAUNCH, boat_length_ft: '26'});
  assert.equal((await call('PATCH', {id: long.id, launch_point: form.MORRO_BAY_LAUNCH}))[0], 200);
});

test('the opening time of the second day counts on an overnight trip', () => {
  const night = {...trip, travel_mode: 'boat', date: '2026-11-12', start_hour: 20, end_hour: 5}, on = (t, ...windows) => assess(policy, [t, feed(), [], {...rules, species: {rockfish: {source_ids: [], windows}}}]).legal;
  const before = {start: '2026-11-01', end: '2026-11-12'}, opens = hour => ({start: '2026-11-13', end: '2026-12-01', start_at: `2026-11-13T0${hour}:00:00-08:00`});
  assert.deepEqual([on(night, before, opens(6)), on(night, before, opens(0))], ['closed', 'reviewed season']);
  // One window for both days: its opening time is the first evening's.
  const one = hour => ({start: '2026-11-12', end: '2026-12-01', start_at: `2026-11-12T${hour}:00:00-08:00`});
  assert.deepEqual([on(night, one(21)), on(night, one(20)), on(trip, one('07')), on(trip, one('06'))], ['closed', 'reviewed season', 'closed', 'reviewed season']);
});

test('the hour rule names a blank chop limit where the skipper was asked for one', () => {
  const say = t => assess(policy, [{...trip, ...t}, feed()]).call.say.filter(line => line.startsWith('Not judged'));
  assert.deepEqual([say({travel_mode: 'boat', chop_limit: null}), say({travel_mode: 'boat', chop_limit: null, gust_limit: null}), say({travel_mode: 'boat', chop_limit: 2}), say({})],
    [['Not judged, no limit set: chop'], ['Not judged, no limit set: gusts, chop'], [], []], 'an old trip was never asked');
});

test('the weekend list gives a trip without limits its numbers, and says every warning first', () => {
  const names = alerts.alertNames(region), line = (row, a, lang = 'en') => weekendDigest([{...trip, id: 'a', region: region.id, date: '2027-01-23', ...row, last_assessment: JSON.stringify(a)}], names, '2027-01-20', lang).days[0].lines[0].split(' — ')[1];
  const gale = feed([[WIND, 'wind_speed_10m', 'all', 34], [WAVE, 'wave_height', 'all', null]]);
  for (const mode of OTHERS) {
    const row = {...BLANK, travel_mode: mode, launch_point: form.LAUNCH_ELSEWHERE}, a = assess(policy, [{...trip, ...row}, gale]);
    assert.match(line(row, {...a, warnings: ['Beach Hazards Statement', 'Gale Warning']}), /^NWS: Beach Hazards Statement, Gale Warning\. numbers only, no limits checked\. Highest: wind 34\.0 kt, gusts 34\.0 kt, seas not available\. Not checked: /, mode);
    assert.match(line(row, {...a, warnings: ['Gale Warning']}, 'es'), /^NWS: Gale Warning\. solo números, sin comprobar límites\. Máximo: viento 34\.0 kt, ráfagas 34\.0 kt, oleaje sin dato\. /, mode);
    assert.match(line(row, assess(policy, [{...trip, ...row}, feed(), null])), /^NWS warnings could not be checked\. numbers only/, mode);
    assert.doesNotMatch(line(row, a), /NWS/);
  }
  // What holds a boat or a kayak at the entrance comes right after the warnings; a restriction for smaller boats holds nobody and is not said here.
  const held = {blocks: true, text: 'ENTRANCE: Coast Guard 11 am RESTRICTS boats 30 ft or less at Morro Bay (no length saved for yours).'}, kayak = {...BLANK, travel_mode: 'kayak', launch_point: form.MORRO_BAY_LAUNCH}, still = assess(policy, [{...trip, ...kayak}, feed()]);
  assert.ok(line(kayak, {...still, warnings: ['Gale Warning'], entrance: held}).startsWith('NWS: Gale Warning. ' + held.text + ' numbers only'));
  assert.doesNotMatch(line(kayak, {...still, entrance: {...held, blocks: false}}), /RESTRICTS/);
  // Our estimate is read at the ramp. It is said also when the trip's own water has no note about it, after the Coast Guard's line.
  const {hazards: _, ...quiet} = still, rough = {...held, estimate: {hazardous: NOW / 1000, judged: true}}, ours = lang => say('digest.entrance.estimate', lang);
  assert.ok(line(kayak, {...quiet, entrance: rough}).startsWith(`${held.text} ${ours('en')} numbers only`)); assert.ok(line(kayak, {...quiet, entrance: {...rough, blocks: false}}, 'es').startsWith(ours('es') + ' solo números'));
  assert.ok(!line(kayak, {...quiet, entrance: {...rough, estimate: {hazardous: null, judged: false}}}).includes(ours('en')));
  const own = assess(policy, [trip, feed(), [{}]]);
  assert.match(line({}, {...own, warnings: ['Gale Warning']}), /^NWS: Gale Warning\. check incomplete/); assert.doesNotMatch(line({}, own), /Highest/, 'a trip with limits keeps its answer');
});

test('a chop limit gets no count, and the form says why', () => {
  assert.ok(text(draw(boat({chop_limit: '2'}))).includes(say('alerts.met.chop', 'en'))); assert.ok(!text(draw(boat({}))).includes(say('alerts.met.chop', 'en')), 'a blank one says that it is not judged');
});
