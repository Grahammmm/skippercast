// BF-stale-never-calmer: aged forecast data never wears a calm label. One age ladder on every
// surface that can say calm (brief verdict, coast assessment, trip alert policy, text-advisor
// comfort word); the exact limit of each is pinned, and aging never turns a non-calm result calm.
// Synthetic feeds, values invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {boatVerdict, feedReader, ALERT_CHECK_MISSING} from '../web/brief/verdict.ts';
import {assess} from '../packages/coast/src/assessment.ts';
import {slo} from '../packages/coast/src/counties.ts';
import {answerWords, assessTrip} from '../server/alert-policy.ts';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
const {forecastClock, SECOND_STALE} = await import('../server/advisor/answers/forecast-clock.ts');
const {withForecastClock, windowConditions} = await import('../server/advisor/answers/conditions.ts');
const {COMFORT_WORD} = await import('../server/advisor/answers/comfort.ts');
const {tripConditions} = await import('../server/advisor/answers/planning.ts');
const {dailyInputs, conditionsText} = await import('../server/advisor/answers/reports.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');

const H = 3600;
const LADDER = [['0 h', 0], ['17:59:59', 18 * H - 1], ['18 h', 18 * H], ['18 h + 1 s', 18 * H + 1], ['35:59:59', 36 * H - 1], ['36 h', 36 * H], ['36 h + 1 s', 36 * H + 1], ['2 h ahead', -2 * H]];
const LIMIT = (limit, calm, other, beyond = other) => LADDER.map(([, age]) => age < 0 ? beyond : age <= limit ? calm : age <= 36 * H ? other : beyond);

/** Run the ladder; check the pinned labels and that, by age, nothing after a non-calm rung is calm again. */
function ladder(surface, run, expected, calm) {
  const got = LADDER.map(([, age]) => run(age));
  for (const [i, [rung]] of LADDER.entries()) console.log(`${surface.padEnd(22)} ${rung.padEnd(11)} → ${got[i]}`);
  assert.deepEqual(got, expected, surface);
  const aged = LADDER.map(([, age], i) => [age, got[i]]).filter(([age]) => age >= 0).sort((a, b) => a[0] - b[0]);
  const first = aged.findIndex(([, label]) => label !== calm);
  if (first >= 0) assert.ok(aged.slice(first).every(([, label]) => label !== calm), `${surface}: aging turned a non-calm result calm`);
  assert.notEqual(got.at(-1), calm, `${surface}: a run dated ahead is never fresh`);
}

// ---- brief verdict (tests/test_brief_verdict.mjs forecast()) ----
const TZ = 'America/Los_Angeles', DATE = '2026-10-13', NOW = new Date('2026-10-13T12:00:00Z');
const START = Date.parse('2026-10-13T07:00:00Z') / 1000, TIMES = Array.from({length: 48}, (_, i) => START + i * 3600);
const BASE = {wind_speed_10m: 6, wind_gusts_10m: 9, wind_direction_10m: 315, ecmwf_wind: 6, ecmwf_gust: 9, wave_height: 2.5, wave_period: 11, wind_wave_height: 0.3, wind_wave_period: 4,
  swell_wave_height: 2.4, swell_wave_period: 11, swell_wave_direction: 300, secondary_swell_wave_height: 0.5, secondary_swell_wave_direction: 200, wam: 2.5};
const ROUGH = {wind_speed_10m: 28, wind_gusts_10m: 36, ecmwf_wind: 28, ecmwf_gust: 36, wave_height: 10, wam: 10, wind_wave_height: 6, wind_wave_period: 5};
const UNITS = {wind_speed_10m: 'kn', wind_gusts_10m: 'kn', wind_direction_10m: '°', wave_height: 'ft', wave_period: 's', wind_wave_height: 'ft', wind_wave_period: 's',
  swell_wave_height: 'ft', swell_wave_period: 's', swell_wave_direction: '°', secondary_swell_wave_height: 'ft', secondary_swell_wave_direction: '°'};
function forecast(ageS, {over = {}, ages = {}} = {}) {
  const v = {...BASE, ...over};
  const series = keys => ({utc_offset_seconds: 0, hourly_units: {time: 'unixtime', ...Object.fromEntries(keys.map(([k]) => [k, UNITS[k]]))}, hourly: {time: TIMES, ...Object.fromEntries(keys.map(([k, src]) => [k, TIMES.map(() => v[src ?? k])]))}});
  const run = (id, keys) => ({id, issued: NOW.getTime() / 1000 - (ages[id] ?? ageS), end: TIMES.at(-1), data: series(keys)});
  return {region: 'morro-bay', retrieved: NOW.getTime(), point: {id: 'morro-bay', lat: 35.37, lon: -120.9}, models: {
    gfs_global: run('gfs_global', [['wind_speed_10m'], ['wind_gusts_10m'], ['wind_direction_10m']]),
    ncep_gfswave016: run('ncep_gfswave016', ['wave_height', 'wave_period', 'wind_wave_height', 'wind_wave_period', 'swell_wave_height', 'swell_wave_period', 'swell_wave_direction', 'secondary_swell_wave_height', 'secondary_swell_wave_direction'].map(k => [k])),
    ecmwf_ifs025: run('ecmwf_ifs025', [['wind_speed_10m', 'ecmwf_wind'], ['wind_gusts_10m', 'ecmwf_gust']]),
    ecmwf_wam: run('ecmwf_wam', [['wave_height', 'wam']])}};
}
const brief = (over = {}) => ({profile: 'boat', date: DATE, sunrise: '2026-10-13T14:10:00Z', sunset: '2026-10-14T01:30:00Z', alerts: [], missing: [], bar: null, shore: null, spear: null, kayak: null, tiles: [], ...over});
const briefAt = (age, opts, b = brief()) => boatVerdict(b, forecast(age, opts), NOW, TZ).verdict;
const feedReaderOldest = f => feedReader(f, NOW).oldestMs;

// ---- coast assessment (tests/fixtures/coast/skippercast-report.json, its advisory removed) ----
const REPORT = read('./fixtures/coast/skippercast-report.json'), AREA = slo.areas.find(a => a.id === 'central');
const COAST_NOW = new Date(Date.parse(REPORT.generatedAt) + 10 * 60_000), ago = s => new Date(COAST_NOW.getTime() - s * 1000).toISOString();
function coastAt({issued = H, fetched = 600, alerts = 600} = {}) {
  const sources = REPORT.sources.map(s => s.id === 'nws-alerts' ? {...s, fetchedAt: ago(alerts)} : s.id.startsWith('nws-') ? {...s, issuedAt: ago(issued), fetchedAt: ago(fetched)} : s);
  const forecasts = REPORT.forecasts.map(f => ({...f, hours: f.hours.map(h => ({...h, waveFt: 3}))}));   // the fixture's 4.003 ft is just over the boat limit
  const a = assess({...REPORT, forecasts, alerts: [], sources}, AREA, 'boat', COAST_NOW, slo.timezone);
  return a.status === 'Unknown' ? 'Unknown' : a.windows.length ? 'calm' : a.status;
}

// ---- trip alert policy (tests/test_alert_dst_window.mjs intel, completed) ----
const REGION = {id: 'r', timezone: TZ, forecast_points: [{id: 'p', latitude: 1, longitude: 2}]}, P_NOW = Date.parse('2026-10-31T20:00:00Z');
const TRIP = {point: 'p', date: '2026-10-31', species: 'rockfish', start_hour: 7, end_hour: 12, wind_limit: 15, gust_limit: 20, sea_limit: 6};
const RULES = {valid_from: '2026-01-01', valid_through: '2026-12-31', species: {rockfish: {windows: [{start: '2026-01-01', end: '2026-12-31'}], source_ids: []}}};
const P_TIMES = Array.from({length: 14}, (_, i) => Date.parse('2026-10-31T10:00:00Z') / 1000 + i * 3600);
function policyIntel(ageS, {completed = 600, ages = {}, values = {}} = {}) {
  const pt = (units, values) => [{hourly_units: {time: 'unixtime', ...units}, hourly: {time: P_TIMES, ...Object.fromEntries(Object.entries(values).map(([k, x]) => [k, P_TIMES.map(() => x)]))}}];
  const wind = pt({wind_speed_10m: 'kn', wind_gusts_10m: 'kn', visibility: 'm', weather_code: 'wmo code'}, {wind_speed_10m: 5, wind_gusts_10m: 8, visibility: 20000, weather_code: 0, ...values});
  const wave = pt({wave_height: 'ft', wave_period: 's', wind_wave_height: 'ft'}, {wave_height: 2, wave_period: 10, wind_wave_height: 0.5});
  const ids = ['gfs_global', 'ecmwf_ifs025', 'ncep_gfswave016', 'ecmwf_wam'];
  return {region_id: 'r', completed_at: new Date(P_NOW - completed * 1000).toISOString(), sources: Object.fromEntries(ids.map(id => [`model-${id}`, {status: 'ok'}])),
    forecast: {requested_points: [['p', 1, 2]], models: Object.fromEntries(ids.map((id, i) => [id, {data: i < 2 ? wind : wave, error: null, meta: {last_run_initialisation_time: P_NOW / 1000 - (ages[id] ?? ageS), data_end_time: P_TIMES.at(-1) + 86400}}]))}};
}
const policy = intel => assessTrip(TRIP, REGION, intel, RULES, [], P_NOW);

// ---- text advisor (tests/fixtures/feeds/intelligence.json, re-timed to the morning window) ----
const A_NOW = Date.parse('2026-09-28T12:00:00Z'), A_DATE = '2026-09-28';   // 5 am in Morro Bay
const A_TIMES = Array.from({length: 10}, (_, i) => Date.parse('2026-09-28T13:00:00Z') / 1000 + i * 3600);   // 6 am-2 pm plus the 3 pm end gust
const CALM = {wind_speed_10m: 5, wind_gusts_10m: 7, wind_direction_10m: 315, wave_height: 2, wave_period: 11, wind_wave_height: 0.3, wind_wave_period: 4,
  swell_wave_height: 1.9, swell_wave_period: 11, swell_wave_direction: 290, secondary_swell_wave_height: 0.3, secondary_swell_wave_direction: 200};
const A_ROUGH = {...CALM, wind_speed_10m: 28, wind_gusts_10m: 36, wave_height: 10, wind_wave_height: 6, wind_wave_period: 5};
function intelAt(ageS, {values = CALM, ages = {}, completed = A_NOW, edit = () => {}} = {}) {
  const intel = read('./fixtures/feeds/intelligence.json');
  intel.completed_at = new Date(completed).toISOString();
  for (const [id, m] of Object.entries(intel.forecast.models)) {
    for (const point of m.data) for (const key of Object.keys(point.hourly)) point.hourly[key] = key === 'time' ? A_TIMES : A_TIMES.map(() => values[key] ?? 0);
    m.meta.last_run_initialisation_time = A_NOW / 1000 - (ages[id] ?? ageS);
  }
  edit(intel);
  return intel;
}
const quietDaily = () => {
  const d = read('./fixtures/feeds/daily-latest.json'), first = d.sources['alerts-PZZ645'];
  first.data.alerts = [];
  first.checked_at = new Date(A_NOW).toISOString();
  // SC0237-01: a complete empty check for both configured zones, so the missing-alert-check hold does not show.
  d.sources['alerts-PZZ670'] = {...first, id: 'alerts-PZZ670', name: 'NWS PZZ670 advisories', url: first.url.replace('PZZ645', 'PZZ670')};
  return d;
};   // no advisory: one in the window now reads rough (SC2007-05), whatever the model run's age
const feeds = intel => async url => /intelligence\.json$/.test(url) ? intel : /latest\.json$/.test(url) ? quietDaily() : Promise.reject(Error('no feed'));
const trip = (intel, date = A_DATE) => tripConditions({port: 'morro-bay', date}, {now: A_NOW, language: 'en', deps: {feeds: feeds(intel)}, contact: null, settings: advisorSettings({})});
const stmt = {bind: () => stmt, all: async () => ({results: []}), first: async () => null, run: async () => ({meta: {changes: 0}})};
const daily = intel => dailyInputs({DB: {prepare: () => stmt}}, 'morro-bay', A_DATE, {feeds: feeds(intel)}, A_NOW);
const advisorWord = async (age, opts) => { const d = (await trip(intelAt(age, opts))).days[0]; return d.available ? d.comfort : 'unavailable'; };

test('brief verdict: Comfortable through 18 h, Marginal to 36 h, Unknown after and for a run dated ahead', () => {
  ladder('brief verdict', age => briefAt(age), LIMIT(18 * H, 'comfortable', 'marginal', 'unknown'), 'comfortable');
  assert.match(boatVerdict(brief(), forecast(18 * H + 1), NOW, TZ).held, /forecast run is 18 h old/);
  ladder('brief, alert check gone', age => briefAt(age, {}, brief({missing: [ALERT_CHECK_MISSING]})), LIMIT(-1, 'comfortable', 'marginal', 'unknown'), 'comfortable');
});

test('coast assessment: a window through 18 h, Unknown past it or ahead; the alert check at 2 h ± 1 s', () => {
  ladder('coast assessment', age => coastAt({issued: age}), LIMIT(18 * H, 'calm', 'Unknown'), 'calm');
  assert.deepEqual([2 * H - 1, 2 * H, 2 * H + 1, -2 * H].map(alerts => coastAt({alerts})), ['calm', 'calm', 'Unknown', 'Unknown'], 'nws-alerts age');
  assert.deepEqual([2 * H, 2 * H + 1].map(fetched => coastAt({fetched})), ['calm', 'Unknown'], 'forecast fetch age');
});

test('trip alert policy: within limits through 18 h, unverified past it or ahead; the feed clock at 3 h ± 1 s', () => {
  ladder('trip alert policy', age => policy(policyIntel(age)).status, LIMIT(18 * H, 'within limits', 'unverified'), 'within limits');
  // Providers down: the feed is rebuilt from saved tiles and has a new completed_at, but its runs stay old. The numbers stay, the word goes.
  const kept = policy(policyIntel(20 * H, {completed: 0}));
  assert.deepEqual([kept.issues, kept.values.wind, kept.values.sea], [['Forecast run is over 18 hours old'], 5, 2]);
  assert.equal(policy(policyIntel(20 * H, {values: {wind_speed_10m: 30}})).status, 'above limits', 'an old run still says above');
  // What the messages, the trip page and the letter say comes from `call`: it holds the same.
  const said = a => [a.call.result, a.call.blocks, answerWords(a, TRIP)];
  assert.deepEqual(said(kept).slice(0, 2), [null, ['unchecked']]); assert.doesNotMatch(said(kept)[2], /^within/i);
  assert.equal(policy(policyIntel(18 * H)).call.result, 'within'); assert.equal(policy(policyIntel(20 * H, {values: {wind_speed_10m: 30}})).call.result, 'above');
  // A limit he left blank is not judged, so the age of its reading holds nothing.
  const noSeas = assessTrip({...TRIP, sea_limit: null}, REGION, policyIntel(H, {ages: {ncep_gfswave016: 20 * H, ecmwf_wam: 20 * H}}), RULES, [], P_NOW);
  assert.deepEqual([noSeas.status, noSeas.call.result], ['within limits', 'within']);
  // One recent run of each pair is enough: ECMWF's age reaches 20 h on a normal day. Without a recent run for the seas, the wind's does not help.
  const at = ages => policy(policyIntel(H, {ages})).status;
  assert.equal(at({ecmwf_ifs025: 20 * H, ecmwf_wam: 20 * H}), 'within limits');
  assert.equal(at({gfs_global: 20 * H, ncep_gfswave016: 20 * H}), 'within limits');
  assert.equal(at({ncep_gfswave016: 20 * H, ecmwf_wam: 20 * H}), 'unverified');
  // A recent run that lacks one hour does not vouch for that hour.
  const gap = policyIntel(H, {ages: {ecmwf_ifs025: 20 * H}}), hourly = structuredClone(gap.forecast.models.gfs_global.data);
  hourly[0].hourly.wind_gusts_10m[P_TIMES.indexOf(Date.parse('2026-10-31T16:00:00Z') / 1000)] = null; gap.forecast.models.gfs_global.data = hourly;
  assert.deepEqual([policy(gap).status, policy(gap).issues], ['unverified', ['Forecast run is over 18 hours old']]);
  assert.deepEqual([3 * H - 1, 3 * H, 3 * H + 1, -2 * H].map(completed => policy(policyIntel(H, {completed})).status), ['within limits', 'within limits', 'unverified', 'unverified'], 'feed completed_at');
  // A cached feed rebuilt now still flags the old runs.
  assert.ok(policy(policyIntel(40 * H, {completed: 0})).issues.includes('No wind, gust, sea forecast from either model for part of the trip'));
});

test('text advisor: comfortable through 18 h, held at unknown to 36 h, unavailable after and for a run dated ahead', async () => {
  const words = [];
  for (const [, age] of LADDER) words.push(await advisorWord(age));
  ladder('text advisor', age => words[LADDER.findIndex(([, a]) => a === age)], LIMIT(18 * H, 'comfortable', 'unknown', 'unavailable'), 'comfortable');
  const held = await trip(intelAt(20 * H));
  assert.equal(held.days[0].comfort_held, 'forecast run is 20 h old');
  assert.deepEqual([held.forecast_age_hours, (await trip(intelAt(H))).forecast_age_hours], [20, 1]);
  const gone = (await trip(intelAt(40 * H))).days[0];
  assert.deepEqual([gone.available, gone.wind_kt, gone.comfort, gone.reason], [false, null, 'unknown', 'forecast run is more than 36 hours old or has no run time']);
  // The daily inputs read the same clock.
  assert.equal((await daily(intelAt(H))).conditions.day.comfort, 'comfortable');
  assert.deepEqual((await daily(intelAt(20 * H))).conditions.day, {...(await daily(intelAt(H))).conditions.day, comfort: 'unknown', comfort_held: 'forecast run is 20 h old'});
  assert.deepEqual((await daily(intelAt(40 * H))).conditions, {available: false, advisories: (await daily(intelAt(H))).conditions.advisories, day: null});
});

test('mixed ages (advisor eval F1): the GFS runs govern; an old second-opinion run is never a hold and never vouches for calm; an errored model is missing', async () => {
  // ECMWF IFS/WAM run 00Z/12Z and reach the feed ~8 h late, so their age cycles 8-20 h while GFS stays current.
  const ages = {gfs_global: 11 * H, ecmwf_ifs025: 19 * H, ncep_gfswave016: 11 * H, ecmwf_wam: 19 * H};
  assert.equal(briefAt(H, {ages: {...ages, ecmwf_wam: 20 * H}}), 'marginal', 'the brief (web) keeps its oldest-run rule; unchanged here');
  assert.deepEqual(forecastClock(intelAt(H, {ages}), A_NOW), {state: 'fresh', ageHours: 11, stale: ['ecmwf_ifs025', 'ecmwf_wam']});
  const fresh = (await trip(intelAt(H))).days[0], day = (await trip(intelAt(H, {ages}))).days[0];
  assert.deepEqual([fresh.comfort, fresh.models_agree], ['comfortable', true], 'control: all four runs current');
  assert.deepEqual([day.available, day.wind_kt, day.seas_ft, day.comfort, day.comfort_held, day.models_agree],
    [true, fresh.wind_kt, fresh.seas_ft, 'bumpy', SECOND_STALE, null], 'rated, same readings; the old second opinion vouches for no calm word or agreement');
  // The old second opinion still counts toward rough: ECMWF/WAM rough at 19 h with GFS calm is a rough day, never Bumpy.
  const ecmwfRough = intelAt(H, {ages, edit: i => { for (const id of ['ecmwf_ifs025', 'ecmwf_wam']) for (const p of i.forecast.models[id].data)
    for (const k of Object.keys(p.hourly)) if (k !== 'time') p.hourly[k] = p.hourly[k].map(() => k.startsWith('wave') ? 12 : k.startsWith('wind_speed') ? 30 : k.startsWith('wind_gusts') ? 38 : p.hourly[k][0]); }});
  assert.equal((await trip(ecmwfRough)).days[0].comfort, 'rough');
  // Checker RETURN 1 at 2bcc5f12: a calm old WAM never stands in for missing GFS-Wave seas (no model, or no samples): Unknown, as with no WAM at all.
  for (const cut of [i => { delete i.forecast.models.ncep_gfswave016; }, i => { for (const p of i.forecast.models.ncep_gfswave016.data) p.hourly.wave_height = p.hourly.wave_height.map(() => null); }]) {
    const lone = (await trip(intelAt(H, {ages, edit: cut}))).days[0], none = (await trip(intelAt(H, {ages, edit: i => { cut(i); delete i.forecast.models.ecmwf_wam; }}))).days[0];
    assert.deepEqual([lone.comfort, none.comfort], ['unknown', 'unknown']);
  }
  const errored = intelAt(H, {ages, edit: i => { for (const id of ['ecmwf_ifs025', 'ecmwf_wam']) i.forecast.models[id].error = 'timeout'; }});
  assert.deepEqual(forecastClock(errored, A_NOW), {state: 'fresh', ageHours: 11, stale: []});
  assert.deepEqual(forecastClock(intelAt(H, {ages: {ecmwf_wam: 20 * H}}), A_NOW), {state: 'fresh', ageHours: 1, stale: ['ecmwf_wam']});
  // A GFS run past the hold still holds the whole forecast, whatever ECMWF says; the cause is named.
  const old = intelAt(H, {ages: {gfs_global: 19 * H}});
  assert.deepEqual(forecastClock(old, A_NOW), {state: 'held', ageHours: 19, stale: []});
  assert.equal((await trip(old)).days[0].comfort_held, 'forecast run is 19 h old');
  assert.deepEqual(forecastClock(intelAt(H, {edit: i => { for (const m of Object.values(i.forecast.models)) m.error = 'down'; }}), A_NOW), {state: 'unusable', ageHours: null, stale: []});
  assert.deepEqual(forecastClock(intelAt(H, {edit: i => { for (const id of ['gfs_global', 'ncep_gfswave016']) i.forecast.models[id].error = 'down'; }}), A_NOW).state, 'unusable', 'ECMWF alone is never the reading');
});

test('conditions text (checker RETURN 2 at 26d88f8d): a stale-only sea rejected for scoring is never shown as a current height; a rough one still is', () => {
  // GFS wind 6 kt from an 11 h run; GFS-Wave per case; ECMWF WAM from a 19 h (stale) or 11 h (current) run. Synthetic, values invented.
  const region = REGIONS['morro-bay'], date = '2026-09-28', now = Date.parse(`${date}T12:00:00Z`);
  const time = Array.from({length: 24}, (_, i) => Date.parse(`${date}T07:00:00Z`) / 1000 + i * H);
  const model = (age, key, value) => ({meta: {last_run_initialisation_time: now / 1000 - age},
    data: region.forecast_points.map(() => ({hourly: {time, [key]: time.map((_, i) => typeof value === 'function' ? value(i) : value)}, hourly_units: {time: 'unixtime', [key]: key === 'wave_height' ? 'ft' : 'kn'}}))});
  const render = ({wam = null, wamAge = 19 * H, wave = null}) => {
    const models = {gfs_global: model(11 * H, 'wind_speed_10m', 6)};
    if (wam !== null) models.ecmwf_wam = model(wamAge, 'wave_height', wam);
    if (wave !== null) models.ncep_gfswave016 = model(11 * H, 'wave_height', wave);
    const intel = {region_id: region.id, forecast: {requested_points: region.forecast_points.map(p => [p.id, p.latitude, p.longitude]), models}};
    const clock = forecastClock(intel, now);
    const day = withForecastClock(windowConditions(intel, region, 'central', date, undefined, null, [], true, clock.stale), clock);
    return {seas: day.seas_ft, comfort: day.comfort, en: conditionsText({available: day.available, advisories: [], day}, 'en'), es: conditionsText({available: day.available, advisories: [], day}, 'es')};
  };
  const mixed = i => i >= 6 && i <= 8 ? 4 : null;
  // (a) calm stale WAM alone: the same text as no WAM at all - no seas, no calm word.
  const calm = render({wam: 2}), none = render({});
  assert.deepEqual(calm, none);
  assert.equal(calm.seas, null);
  assert.doesNotMatch(calm.en, /seas/);
  // (b) mixed coverage: only the covered hours' 4 ft, never the rejected 2 ft.
  const part = render({wam: 2, wave: mixed});
  assert.deepEqual(part, render({wave: mixed}));
  assert.deepEqual(part.seas, [4, 4]);
  assert.doesNotMatch(part.en, /\b2\b/);
  // (c) a rough stale WAM alone still shows its height and reads rough (a warning stays conservative).
  const rough = render({wam: 12});
  assert.equal(rough.comfort, 'rough');
  assert.equal(rough.seas?.[1], 12);
  assert.match(rough.en, /12 ft/);
  // (d) control: a current WAM filling in for missing GFS-Wave is unchanged (shown).
  assert.deepEqual(render({wam: 2, wamAge: 11 * H}).seas, [2, 2]);
});

test('missing clock: no meta or a non-finite run time on a model with data is unusable, never fresh', async () => {
  for (const edit of [i => { delete i.forecast.models.gfs_global.meta; }, i => { i.forecast.models.ecmwf_wam.meta.last_run_initialisation_time = NaN; },
    i => { i.forecast.models.ncep_gfswave016.meta.last_run_initialisation_time = '1790618400'; }]) {
    assert.deepEqual(forecastClock(intelAt(H, {edit}), A_NOW), {state: 'unusable', ageHours: null, stale: []});
    assert.equal(await advisorWord(H, {edit}), 'unavailable');
  }
});

test('cached and out-of-order feeds: completed_at never makes old runs new; the oldest run counts, not the first', async () => {
  assert.deepEqual(forecastClock(intelAt(20 * H, {completed: A_NOW}), A_NOW).state, 'held');
  assert.deepEqual(forecastClock(intelAt(40 * H, {completed: A_NOW}), A_NOW).state, 'unusable');
  assert.deepEqual(forecastClock(intelAt(H, {completed: A_NOW - 30 * H}), A_NOW), {state: 'fresh', ageHours: 1, stale: []}, 'an old completed_at does not age fresh runs');
  const reversed = intelAt(H, {ages: {gfs_global: 19 * H}, edit: i => { i.forecast.models = Object.fromEntries(Object.entries(i.forecast.models).reverse()); }});
  assert.deepEqual(forecastClock(reversed, A_NOW), {state: 'held', ageHours: 19, stale: []});
  assert.deepEqual(forecastClock(intelAt(H, {ages: {ecmwf_wam: -2 * H}}), A_NOW).state, 'unusable', 'one run dated ahead');
  assert.equal(feedReaderOldest(forecast(H, {ages: {ecmwf_wam: -2 * H}})), H * 1000, 'the brief reads a run dated ahead as missing, not as the freshest');
});

test('a rough day stays rough or unknown as it ages; never comfortable or bumpy', async () => {
  assert.deepEqual([H, 20 * H, 40 * H].map(age => briefAt(age, {over: ROUGH})), ['rough', 'rough', 'unknown']);
  const words = [];
  for (const age of [H, 20 * H, 40 * H]) words.push(await advisorWord(age, {values: A_ROUGH}));
  assert.deepEqual(words, ['rough', 'rough', 'unavailable']);
});

test('no calm word by another route: held and unusable results carry no "comfortable"; the note is unchanged', async () => {
  const fresh = await trip(intelAt(H));
  for (const age of [20 * H, 40 * H]) {
    const out = await trip(intelAt(age));
    const bare = JSON.stringify({...out, days: out.days.map(({reason, comfort_held, ...d}) => d)});
    assert.doesNotMatch(bare, /comfortable/i, `trip ${age / H} h`);
    assert.equal(out.note, fresh.note, 'note byte-identical');
    const {comfort_held, ...day} = (await daily(intelAt(age))).conditions.day ?? {};
    assert.doesNotMatch(JSON.stringify(day), /comfortable/i, `daily ${age / H} h`);
  }
  assert.ok(!Object.values(COMFORT_WORD).includes('go'));
});

test('two dates in one turn each get their own result; the clock is pure', () => {
  const day = date => Object.freeze({date, window: '06:00-14:00', available: true, wind_kt: [5, 5], wind_from: 'NW', gusts_kt: 7, seas_ft: [2, 2], sea_period_s: 11, swell_ft: [2, 2], swell_period_s: 11, swell_from: 'W', comfort: 'comfortable', comfort_for: 'x', models_agree: true});
  const a = day('2026-09-28'), b = day('2026-09-29');
  const held = withForecastClock(a, {state: 'held', ageHours: 20, stale: []}), fresh = withForecastClock(b, {state: 'fresh', ageHours: 1, stale: []});
  assert.deepEqual([held.comfort, held.comfort_held, fresh.comfort, fresh.comfort_held, a.comfort], ['unknown', 'forecast run is 20 h old', 'comfortable', undefined, 'comfortable']);
  const intel = intelAt(20 * H);
  assert.deepEqual(forecastClock(intel, A_NOW), forecastClock(intel, A_NOW));
  assert.deepEqual(forecastClock(intel, A_NOW - 10 * H * 1000), {state: 'fresh', ageHours: 10, stale: []}, 'nothing cached from the call before');
});
