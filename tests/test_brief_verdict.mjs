// #616: the day verdict (web/brief/verdict.ts). The boat verdict is the one
// conditions model's worst hour from sunrise to noon over the regional
// dual-model feed; caps hold a Comfortable window at Marginal and say why; a
// marine alert makes the day Rough; no forecast reads Unknown. Synthetic feeds,
// values invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import {boatVerdict, briefVerdict, profileVerdict, windowHours, feedReader, limitReasons, ALERT_CHECK_MISSING, NO_ALERT_CHECK, NO_DAYLIGHT, VERDICT_WORD} from '../web/brief/verdict.ts';
import {verdictCopy} from '../web/brief/verdict-copy.ts';
import {kayakHours} from '../packages/coast/src/kayak.ts';
import {shoreVerdict} from '../packages/coast/src/shore-conditions.ts';
import {spearVerdict} from '../packages/coast/src/spear.ts';
import {rateComfort, verdictFor, THRESHOLDS} from '../web/score.ts';

const TZ = 'America/Los_Angeles';
const DATE = '2026-10-13';
const NOW = new Date('2026-10-13T12:00:00Z'); // 5 am PDT
const SUNRISE = '2026-10-13T14:10:00Z', SUNSET = '2026-10-14T01:30:00Z'; // 7:10 am, 6:30 pm PDT
const START = Date.parse('2026-10-13T07:00:00Z') / 1000;
const TIMES = Array.from({length: 48}, (_, i) => START + i * 3600);

const BASE = {
  wind_speed_10m: 6, wind_gusts_10m: 9, wind_direction_10m: 315,
  ecmwf_wind: 6, ecmwf_gust: 9, wave_height: 2.5, wave_period: 11, wind_wave_height: 0.3, wind_wave_period: 4,
  swell_wave_height: 2.4, swell_wave_period: 11, swell_wave_direction: 300, secondary_swell_wave_height: 0.5, secondary_swell_wave_direction: 200, wam: 2.5,
};
const UNITS = {wind_speed_10m: 'kn', wind_gusts_10m: 'kn', wind_direction_10m: '°', wave_height: 'ft', wave_period: 's', wind_wave_height: 'ft', wind_wave_period: 's',
  swell_wave_height: 'ft', swell_wave_period: 's', swell_wave_direction: '°', secondary_swell_wave_height: 'ft', secondary_swell_wave_direction: '°'};

/** A parsed ConditionsForecast at one point; `at(epoch)` overrides values per hour; `drop` leaves models out; runs issued `runAgeH` before NOW. */
function forecast({over = {}, at = () => ({}), drop = [], runAgeH = 4} = {}) {
  const v = epoch => ({...BASE, ...over, ...at(epoch)});
  const series = keys => ({utc_offset_seconds: 0, hourly_units: {time: 'unixtime', ...Object.fromEntries(keys.map(([k]) => [k, UNITS[k]]))},
    hourly: {time: TIMES, ...Object.fromEntries(keys.map(([k, src]) => [k, TIMES.map(t => v(t)[src ?? k])]))}});
  const run = (id, keys) => ({id, issued: NOW.getTime() / 1000 - runAgeH * 3600, end: TIMES.at(-1), data: series(keys)});
  const models = {
    gfs_global: run('gfs_global', [['wind_speed_10m'], ['wind_gusts_10m'], ['wind_direction_10m']]),
    ncep_gfswave016: run('ncep_gfswave016', ['wave_height', 'wave_period', 'wind_wave_height', 'wind_wave_period', 'swell_wave_height', 'swell_wave_period', 'swell_wave_direction', 'secondary_swell_wave_height', 'secondary_swell_wave_direction'].map(k => [k])),
    ecmwf_ifs025: run('ecmwf_ifs025', [['wind_speed_10m', 'ecmwf_wind'], ['wind_gusts_10m', 'ecmwf_gust']]),
    ecmwf_wam: run('ecmwf_wam', [['wave_height', 'wam']]),
  };
  for (const id of drop) delete models[id];
  return {region: 'morro-bay', retrieved: NOW.getTime(), point: {id: 'morro-bay', lat: 35.37, lon: -120.9}, models};
}

const brief = (over = {}) => ({profile: 'boat', date: DATE, sunrise: SUNRISE, sunset: SUNSET, alerts: [], missing: [], bar: null, shore: null, spear: null, kayak: null, tiles: [], ...over});
const hourAt = h => Date.parse(`2026-10-13T${String(h + 7).padStart(2, '0')}:00:00Z`) / 1000; // local hour h → epoch

test('the window runs from the first whole hour after sunrise to noon, from the current hour on; past noon it is the rest of the daylight', () => {
  const ms = TIMES.map(t => t * 1000);
  const morning = windowHours(ms, DATE, TZ, SUNRISE, SUNSET, NOW);
  assert.equal(morning.label, '8 am–noon', 'sunrise 7:10: the 7 am hour starts in the dark');
  assert.equal(morning.hours.length, 4);
  assert.equal(windowHours(ms, DATE, TZ, '2026-10-13T14:00:00Z', SUNSET, NOW).label, '7 am–noon', 'a sunrise on the hour starts the window');
  assert.equal(windowHours(ms, DATE, TZ, null, null, NOW).label, '6 am–noon', 'no sunrise: 6 am');
  const late = windowHours(ms, DATE, TZ, SUNRISE, SUNSET, new Date('2026-10-13T17:30:00Z')); // 10:30 am
  assert.equal(late.label, '10 am–noon');
  const afternoon = windowHours(ms, DATE, TZ, SUNRISE, SUNSET, new Date('2026-10-13T20:30:00Z')); // 1:30 pm
  assert.equal(afternoon.label, '1 pm–6 pm', 'sunset 6:30: the 6 pm hour ends after dark and is left out');
  const dark = windowHours(ms, DATE, TZ, SUNRISE, SUNSET, new Date('2026-10-14T02:30:00Z')); // 7:30 pm
  assert.deepEqual([dark.hours, dark.label, dark.covered], [[], null, true]);
  assert.equal(boatVerdict(brief(), forecast(), new Date('2026-10-14T02:30:00Z'), TZ).limit, NO_DAYLIGHT);
});

test('each verdict maps to the disclosed score bands over the worst hour', () => {
  for (const wind of [5, 10, 14, 18, 24, 30]) {
    const f = forecast({over: {wind_speed_10m: wind, ecmwf_wind: wind, wind_gusts_10m: wind + 5, ecmwf_gust: wind + 5}});
    const v = boatVerdict(brief(), f, NOW, TZ);
    const {read, times} = feedReader(f, NOW);
    const worst = Math.min(...windowHours(times, DATE, TZ, SUNRISE, SUNSET, NOW).hours.map(ms => rateComfort(read(ms)).score));
    const expected = {go: 'comfortable', marginal: 'marginal', 'no-go': 'rough'}[verdictFor({conditions: worst})];
    assert.equal(v.verdict, expected, `wind ${wind} kt scores ${worst}`);
    assert.equal(v.score, worst);
    assert.equal(v.held, null);
  }
  const calm = boatVerdict(brief(), forecast(), NOW, TZ);
  assert.equal(calm.verdict, 'comfortable');
  assert.ok(calm.score >= THRESHOLDS.go);
  assert.equal(calm.limit, 'Wind to 6 kt and seas to 2.5 ft through noon.');
});

test('the brief discloses independent wind and gust peaks in either language', async () => {
  const {prepareCatalogue} = await import('../web/i18n-catalogue.ts');
  await prepareCatalogue('es');
  const f = forecast({over: {wind_speed_10m: 19, wind_gusts_10m: 21, ecmwf_wind: 17, ecmwf_gust: 28}});
  assert.match(boatVerdict(brief(), f, NOW, TZ).limit, /19 kt wind, peak gust 28 kt from another model/i);
  assert.match(boatVerdict(brief(), f, NOW, TZ, undefined, 'es').limit, /ráfaga máxima de 28 kt de otro modelo/i);
});

test('the limit sentence names the worst input at its hour', () => {
  const windy = boatVerdict(brief(), forecast({at: t => t === hourAt(10) ? {wind_speed_10m: 20, ecmwf_wind: 19} : t === hourAt(11) ? {wind_gusts_10m: 26, ecmwf_gust: 25} : {}}), NOW, TZ);
  assert.equal(windy.verdict, 'marginal');
  assert.match(windy.limit, /^20 kt wind gusting 26 at 10 am\.$/);
  const seas = boatVerdict(brief(), forecast({over: {wave_height: 7.4, wam: 7, wave_period: 8, swell_wave_height: 6.5}}), NOW, TZ);
  assert.match(seas.limit, /^7\.4 ft seas at 8 s at 8 am/);
  // GFS-Wave's period is named only with GFS-Wave's height; WAM's period is not in the feed.
  const wam = boatVerdict(brief(), forecast({over: {wave_height: 7, wam: 7.4, wave_period: 8, swell_wave_height: 6.5}}), NOW, TZ);
  assert.match(wam.limit, /^7\.4 ft seas at 8 am/);
  const chop = boatVerdict(brief(), forecast({over: {wind_wave_height: 2.2, wind_wave_period: 3, wind_speed_10m: 12, ecmwf_wind: 12, wind_gusts_10m: 15, ecmwf_gust: 15}}), NOW, TZ);
  assert.match(chop.limit, /short, steep wind chop/);
  // A crossing swell alone costs 0.7: the day stays Comfortable and the sentence gives the range.
  const cross = boatVerdict(brief(), forecast({over: {secondary_swell_wave_height: 3, secondary_swell_wave_direction: 200, wave_height: 3.5, wam: 3.5}}), NOW, TZ);
  assert.deepEqual([cross.verdict, cross.limit], ['comfortable', 'Wind to 6 kt and seas to 3.5 ft through noon.']);
});

// SC-LAUNCH-3b: the limit shown is the charge the model actually took. The score charges the larger
// of the wind and wave burdens in full and THRESHOLDS.overlap of the smaller; the wave burden is the
// larger of seas and wind chop, so the other one costs nothing; the crossing-swell and short-chop
// penalties are flat. Derived here from the rubric, reconciled against the model's own score, and
// never read from verdict.ts.
const KIND = {wind: /\d kt wind/, seas: /\d ft seas/, chop: /ft of (?:short, steep )?wind chop/, cross: /ft cross swell/};
function modelCharges(costs) {
  const wave = Math.max(costs.seas, costs.chop), windFull = costs.wind >= wave, share = THRESHOLDS.overlap;
  const waveTaken = windFull ? share * wave : wave, seasPicked = costs.seas >= costs.chop;
  return {wind: windFull ? costs.wind : share * costs.wind, seas: seasPicked ? waveTaken : 0,
    chop: (seasPicked ? 0 : waveTaken) + costs.short, cross: costs.crossing};
}

test('the limit names the charges the model took off the worst hour, largest first, a second only when it took a point', () => {
  let rated = 0, seconds = 0, dropped = 0;
  for (const wind of [6, 10, 14, 18, 24]) for (const sea of [2.5, 3.5, 5, 7]) for (const chop of [0.3, 1.2, 2.2]) for (const secondary of [0.5, 3]) {
    const f = forecast({over: {wind_speed_10m: wind, ecmwf_wind: wind, wind_gusts_10m: wind + 4, ecmwf_gust: wind + 4,
      wave_height: sea, wam: sea, swell_wave_height: sea - 0.5, wind_wave_height: chop, wind_wave_period: 3, secondary_swell_wave_height: secondary}});
    const v = boatVerdict(brief(), f, NOW, TZ);
    const {read, times} = feedReader(f, NOW);
    const hours = windowHours(times, DATE, TZ, SUNRISE, SUNSET, NOW).hours.map(ms => rateComfort(read(ms)));
    const worst = hours.reduce((a, b) => b.uncapped < a.uncapped ? b : a);
    const taken = modelCharges(worst.costs);
    const label = `wind ${wind}, seas ${sea}, chop ${chop}, secondary ${secondary}`;
    // The derivation is the model's: what it took off adds up to the score it gave.
    if (worst.uncapped > 0) assert.ok(Math.abs(10 - Object.values(taken).reduce((a, b) => a + b, 0) - worst.uncapped) <= 0.05 + 1e-9, `${label}: charges reconcile with ${worst.uncapped}`);
    if (v.verdict === 'comfortable') continue;
    const ranked = Object.entries(taken).filter(([, cost]) => cost > 0).sort((a, b) => b[1] - a[1]);
    const named = Object.entries(KIND).filter(([, re]) => re.test(v.limit)).sort((a, b) => v.limit.search(a[1]) - v.limit.search(b[1])).map(([kind]) => kind);
    const expected = [ranked[0][0], ...(ranked[1] && ranked[1][1] >= 1 ? [ranked[1][0]] : [])];
    assert.deepEqual(named, expected, `${label}: "${v.limit}" against the model's charges ${JSON.stringify(taken)}`);
    rated++;
    if (expected.length === 2) seconds++;
    if (ranked[1] && ranked[1][1] < 1 && worst.costs[ranked[1][0] === 'cross' ? 'crossing' : ranked[1][0]] >= 1) dropped++;
  }
  assert.ok(rated >= 40 && seconds >= 5 && dropped >= 5, `the grid reaches named, second and overlap-share charges (${rated}, ${seconds}, ${dropped})`);
  // The case that drifted: 14 kt gusting 18 took 3.3 points; 3.5 ft seas cost 1.4 on their own but the model took 0.45 of that.
  const windy = boatVerdict(brief(), forecast({over: {wind_speed_10m: 14, ecmwf_wind: 14, wind_gusts_10m: 18, ecmwf_gust: 18, wave_height: 3.5, wam: 3.5}}), NOW, TZ);
  assert.deepEqual([windy.verdict, windy.limit], ['marginal', '14 kt wind gusting 18 at 8 am.']);
});

test('the limited cap: partial detail, missing hours, an old run or no alert check hold Comfortable at Marginal and say why', () => {
  const noEcmwf = boatVerdict(brief(), forecast({drop: ['ecmwf_ifs025', 'ecmwf_wam']}), NOW, TZ);
  assert.equal(noEcmwf.verdict, 'marginal');
  assert.ok(noEcmwf.score <= THRESHOLDS.capLimited);
  assert.match(noEcmwf.held, /^Held at Marginal: forecast detail is partial\.$/);
  const gap = boatVerdict(brief(), forecast({at: t => t === hourAt(9) ? {wind_speed_10m: null, ecmwf_wind: null} : {}}), NOW, TZ);
  assert.equal(gap.verdict, 'marginal');
  assert.match(gap.held, /1 of 4 hours have no forecast/);
  const old = boatVerdict(brief(), forecast({runAgeH: 20}), NOW, TZ);
  assert.equal(old.verdict, 'marginal');
  assert.match(old.held, /forecast run is 20 h old/);
  const noCheck = boatVerdict(brief({missing: [ALERT_CHECK_MISSING]}), forecast(), NOW, TZ);
  assert.equal(noCheck.verdict, 'marginal');
  assert.match(noCheck.held, /marine alert check is unavailable/);
  const bar = boatVerdict(brief({bar: {hazardous: [{at: '2026-10-13T16:00:00Z'}]}}), forecast(), NOW, TZ);
  assert.match(bar.held, /bar estimate reads hazardous at 9 am/);
  // On a day that is already Marginal the missing alert check is still said.
  const windy = forecast({over: {wind_speed_10m: 16, ecmwf_wind: 16, wind_gusts_10m: 22, ecmwf_gust: 22}});
  const marginal = boatVerdict(brief({missing: [ALERT_CHECK_MISSING]}), windy, NOW, TZ);
  assert.deepEqual([marginal.verdict, marginal.held], ['marginal', null]);
  assert.ok(marginal.limit.endsWith(` ${NO_ALERT_CHECK}`));
  // A cap only holds a Comfortable window; a Rough one stays Rough without a held line.
  const rough = boatVerdict(brief({missing: [ALERT_CHECK_MISSING]}), forecast({over: {wind_speed_10m: 30, ecmwf_wind: 30, wind_gusts_10m: 38, ecmwf_gust: 38}}), NOW, TZ);
  assert.deepEqual([rough.verdict, rough.held], ['rough', null]);
  assert.match(rough.limit, /No current marine alert check\.$/);
});

test('runs over 36 h old are not used, and with none left the verdict is Unknown', () => {
  assert.equal(boatVerdict(brief(), forecast({runAgeH: 40}), NOW, TZ).verdict, 'unknown');
});

test('a marine alert makes the day Rough and leads the sentence', () => {
  const v = boatVerdict(brief({alerts: [{event: 'Small Craft Advisory'}]}), forecast(), NOW, TZ);
  assert.equal(v.verdict, 'rough');
  assert.match(v.limit, /^Small Craft Advisory in effect\. /);
  assert.equal(v.score, null, 'under an alert no hour score is shown');
});

test('the most serious alert leads the day, and one that starts later hides nothing (AGE-5688)', () => {
  const sca = {event: 'Small Craft Advisory', effective: '2026-10-13T10:00:00Z', expires: null}, gale = {event: 'Gale Warning', effective: '2026-10-13T10:00:00Z', expires: null};
  const shoreDay = {profile: 'shore', shore: {hours: TIMES.map(t => ({at: new Date(t * 1000).toISOString(), verdict: 'Calmer', reasons: ['Small surf']}))}};
  for (const [name, limit] of [['boat', alerts => boatVerdict(brief({alerts}), forecast(), NOW, TZ).limit], ['shore', alerts => profileVerdict(brief({...shoreDay, alerts}), NOW, TZ).limit]]) {
    assert.match(limit([sca, gale]), /^Gale Warning in effect\. /, name);
    // At 5 am the first rated hour is 8 am. A 7 am warning is still in the future.
    const later = {...gale, onset: '2026-10-13T14:00:00Z'};
    assert.match(limit([sca, later]), /^Gale Warning from 7 am\. Small Craft Advisory in effect\. /, name);
    assert.match(limit([later]), /^Gale Warning from 7 am\. (?!.*in effect)/, name);
    assert.match(limit([{...gale, onset: NOW.toISOString()}]), /^Gale Warning in effect\. /, name);
    assert.match(limit([sca, {...gale, onset: '2026-10-14T03:00:00Z'}]), /^Gale Warning from 8 pm\. Small Craft Advisory in effect\. /, name);
    assert.match(limit([{...gale, onset: '2026-10-14T03:00:00Z'}]), /^Gale Warning from 8 pm\. (?!.*in effect)/, name);
    assert.match(limit([{event: 'Gale Watch'}, sca]), /^Small Craft Advisory in effect\. /, name);
  }
});

test('Unknown without a forecast, or with no wind and seas in the window', () => {
  const none = boatVerdict(brief(), null, NOW, TZ);
  assert.deepEqual([none.verdict, none.limit], ['unknown', 'No forecast for this day yet.']);
  const blank = boatVerdict(brief(), forecast({over: {wind_speed_10m: null, ecmwf_wind: null}}), NOW, TZ);
  assert.equal(blank.verdict, 'unknown');
  assert.equal(briefVerdict(null, forecast(), NOW, TZ), null);
  assert.equal(VERDICT_WORD.unknown, 'Unknown');
});

test('buoy readings never enter the verdict: a stale buoy tile cannot raise it', () => {
  const f = forecast({over: {wind_speed_10m: 16, ecmwf_wind: 16, wind_gusts_10m: 22, ecmwf_gust: 22}});
  const fresh = boatVerdict(brief({tiles: [{id: 'water', state: 'fresh'}]}), f, NOW, TZ);
  const stale = boatVerdict(brief({tiles: [{id: 'water', state: 'stale'}], gaps: [{id: 'buoy', status: 'stale'}]}), f, NOW, TZ);
  assert.deepEqual(stale, fresh);
});

test('Shore, Spear and Kayak take their own hourly grade: the roughest hour in the window, Calmer read as Comfortable', () => {
  const at = h => `2026-10-13T${String(h + 7).padStart(2, '0')}:00:00Z`;
  const hours = [8, 9, 10, 11].map(h => ({at: at(h), verdict: h === 10 ? 'Marginal' : 'Calmer', reasons: h === 10 ? ['moderate wind (12 kt) onshore', 'large seas (3 ft at 8 s)'] : ['light wind']}));
  const kayak = profileVerdict(brief({profile: 'kayak', kayak: {hours}}), NOW, TZ);
  assert.deepEqual([kayak.verdict, kayak.limit, kayak.basis], ['marginal', 'Large seas (3 ft at 8 s), moderate wind (12 kt) onshore at 10 am.', 'kayak']);
  const calm = profileVerdict(brief({profile: 'shore', shore: {hours: hours.map(h => ({...h, verdict: 'Calmer', reasons: ['small surf']}))}}), NOW, TZ);
  assert.deepEqual([calm.verdict, calm.limit], ['comfortable', 'Small surf through noon.']);
  const thin = profileVerdict(brief({profile: 'spear', spear: {hours: hours.map((h, i) => ({...h, verdict: i ? 'Calmer' : 'Unknown'}))}}), NOW, TZ);
  assert.equal(thin.verdict, 'marginal');
  assert.match(thin.held, /1 of 4 hours are unknown/);
  assert.equal(profileVerdict(brief({profile: 'shore', shore: null}), NOW, TZ).verdict, 'unknown');
});

test('the real kayak grader: a calm morning after a 7:10 sunrise reads Comfortable, not Rough for the dark 7 am hour', () => {
  const at = h => `2026-10-13T${String(h + 7).padStart(2, '0')}:00:00Z`;
  const fc = [6, 7, 8, 9, 10, 11, 12].map(h => ({at: at(h), windKnots: 4, gustKnots: 6, waveFt: 1.5, wavePeriodS: 10, windDirectionDeg: 270}));
  const hours = kayakHours({hours: fc, site: undefined, seawardDeg: 225, alerts: [], sunrise: SUNRISE, sunset: SUNSET});
  assert.equal(hours.find(h => h.at === at(7)).daylight, false, 'the grader marks the 7 am hour dark');
  const v = profileVerdict(brief({profile: 'kayak', kayak: {hours}}), NOW, TZ);
  assert.equal(v.verdict, 'comfortable');
  assert.equal(v.window, '8 am–noon');
});

test('a graded hour names what costs it most, from the grader\'s own reasons; bonuses are never the limit', () => {
  // Shore, real grader: large surf decides the hour; offshore wind, a falling tide and dawn are in its favour.
  const shore = shoreVerdict({band: 'Large', heightFt: 7, periodS: 9, basis: 'nearshore', longPeriodS: null, sneaker: false, sneakerScore: 0},
    {band: 'Light', side: 'offshore'}, {phase: 'falling', bonus: false, veryLow: false, heightFt: 2}, true);
  assert.equal(shore.verdict, 'Rough');
  assert.deepEqual(limitReasons('shore', {...shore, surf: {sneakerScore: 0}}, 'rough'), ['Large surf (7 ft at 9 s)']);
  // Spear, real grader: only the clarity estimate costs anything.
  const spear = spearVerdict({band: 'Low', energy: 1, heightFt: 1, periodS: 8, basis: 'nearshore'}, {band: 'Light', windKnots: 4, gustKnots: 6},
    {band: 'Likely poor', drivers: [], missing: [], gaps: []}, false);
  assert.equal(spear.verdict, 'Marginal');
  assert.deepEqual(limitReasons('spear', spear, 'marginal'), ['clarity estimate likely poor']);
  // Kayak: heavy seas and strong wind outrank one point of chop; fog or darkness decides on its own.
  assert.deepEqual(limitReasons('kayak', {reasons: ['strong wind (25 kt) onshore', 'heavy seas (9 ft at 8 s)', 'short-period chop']}, 'rough'),
    ['strong wind (25 kt) onshore', 'heavy seas (9 ft at 8 s)']);
  assert.deepEqual(limitReasons('kayak', {reasons: ['light wind (4 kt) onshore', 'small seas (1 ft)', 'surf at the launch']}, 'marginal'), ['surf at the launch']);
  assert.deepEqual(limitReasons('kayak', {reasons: ['light wind (4 kt) onshore', 'small seas (1 ft)', 'fog alert']}, 'rough'), ['fog alert']);
  assert.deepEqual(limitReasons('kayak', {reasons: ['light wind (4 kt) offshore', 'small seas (1 ft)']}, 'marginal'), ['light wind (4 kt) offshore']);
  assert.deepEqual(limitReasons('kayak', {reasons: ['light wind', 'small seas', 'fog alert']}, 'comfortable'), ['light wind', 'small seas']);
});

test('the real kayak grader in the afternoon: the hour straddling sunset is left out, so a calm afternoon is not Rough', () => {
  const at = h => `2026-10-13T${String((h + 7) % 24).padStart(2, '0')}:00:00Z`.replace('13T0', h + 7 >= 24 ? '14T0' : '13T0');
  const fc = [13, 14, 15, 16, 17, 18].map(h => ({at: at(h), windKnots: 4, gustKnots: 6, waveFt: 1.5, wavePeriodS: 10, windDirectionDeg: 270}));
  const hours = kayakHours({hours: fc, site: undefined, seawardDeg: 225, alerts: [], sunrise: SUNRISE, sunset: SUNSET});
  const v = profileVerdict(brief({profile: 'kayak', kayak: {hours}}), new Date('2026-10-13T20:30:00Z'), TZ);
  assert.deepEqual([v.verdict, v.window], ['comfortable', '1 pm–6 pm']);
  // The missing alert check is said on the profile path too.
  const rough = profileVerdict(brief({profile: 'kayak', kayak: {hours: hours.map(h => ({...h, verdict: 'Rough'}))}, missing: [ALERT_CHECK_MISSING]}), new Date('2026-10-13T20:30:00Z'), TZ);
  assert.ok(rough.limit.endsWith(NO_ALERT_CHECK));
});

// SC1222-05: the sentence uses the chosen wind and height units; every decision stays on kt and ft.
const U = (wind, height) => ({temp: 'F', wind, height});
const calmSeas = ft => ({wave_height: ft, wam: ft, swell_wave_height: ft / 2});
test('SC1222-05 km/h and mph wind: the tiles\' rounding; the default stays in kt', () => {
  const f = forecast({at: t => t === hourAt(10) ? {wind_speed_10m: 22, ecmwf_wind: 22} : t === hourAt(11) ? {wind_gusts_10m: 30, ecmwf_gust: 30} : {}});
  const say = u => boatVerdict(brief(), f, NOW, TZ, undefined, 'en', u).limit;
  assert.equal(say(undefined), '22 kt wind gusting 30 at 10 am.');
  assert.equal(say(U('kt', 'ft')), '22 kt wind gusting 30 at 10 am.');
  assert.equal(say(U('kmh', 'ft')), '41 km/h wind gusting 56 at 10 am.');
  assert.equal(say(U('mph', 'm')), '25 mph wind gusting 35 at 10 am.');
});
test('SC1222-05 metres round up: a printed seas maximum is never below the rule\'s value', () => {
  const calm = (ft, u = U('kt', 'm')) => boatVerdict(brief(), forecast({over: calmSeas(ft)}), NOW, TZ, undefined, 'en', u).limit;
  assert.equal(calm(2), 'Wind to 6 kt and seas to 0.7 m through noon.', '2.0 ft = 0.6096 m: nearest would print 0.6');
  assert.equal(calm(3), 'Wind to 6 kt and seas to 1 m through noon.');
  assert.equal(calm(2, U('kmh', 'ft')), 'Wind to 11 km/h and seas to 2 ft through noon.');
  assert.equal(calm(2.5, U('kt', 'ft')), 'Wind to 6 kt and seas to 2.5 ft through noon.');
  // a charged seas hour: 7.31 ft = 2.228 m prints 2.3, not 2.2
  const seas = boatVerdict(brief(), forecast({over: {wave_height: 7.31, wam: 7, wave_period: 8, swell_wave_height: 6.5}}), NOW, TZ, undefined, 'en', U('kt', 'm'));
  assert.equal(seas.limit, '2.3 m seas at 8 s at 8 am.');
});
test('SC1222-05 long-period held reason uses the explicit height unit', () => {
  const f = forecast({over: {wave_height: 3, wam: 3, wave_period: 16, swell_wave_period: 16}});
  const metres = boatVerdict(brief(), f, NOW, TZ, undefined, 'en', U('kt', 'm'));
  assert.equal(metres.limit, 'Wind to 6 kt and seas to 1 m through noon.');
  assert.equal(metres.held, 'Held at Marginal: NOAA long-period seas (0.9 m at 16 s) at 8 am.');
  assert.equal(boatVerdict(brief(), f, NOW, TZ, undefined, 'en', U('kt', 'ft')).held, 'Held at Marginal: NOAA long-period seas (3 ft at 16 s) at 8 am.');
});
test('SC1222-05 chop in metres, and the decisions are the same for every unit choice', () => {
  const f = forecast({over: {wind_wave_height: 2.2, wind_wave_period: 3, ...{wind_speed_10m: 12, ecmwf_wind: 12, wind_gusts_10m: 15, ecmwf_gust: 15}}});
  assert.equal(boatVerdict(brief(), f, NOW, TZ, undefined, 'en', U('mph', 'm')).limit, '14 mph wind gusting 17 at 8 am, with 0.7 m of short, steep wind chop.');
  const key = u => { const v = boatVerdict(brief(), f, NOW, TZ, undefined, 'en', u); return JSON.stringify([v.verdict, v.score, v.window, v.held, v.limit.split(/ at /)[1] ? 1 : 0, v.limit.match(/wind|chop/g)]); };
  for (const w of ['kt', 'mph', 'kmh']) for (const h of ['ft', 'm']) assert.equal(key(U(w, h)), key(U('kt', 'ft')), `${w}/${h}`);
});
test('SC1222-05 English converts only fully recognized profile reasons', () => {
  const copy = verdictCopy('en', U('kmh', 'm'));
  for (const raw of ['Gigantic surf (30 ft)', 'Gigantic wind (30 kt)', 'Gigantic seas (30 ft)', 'Large surf (30 ft) unexpected', 'strong wind (25 kt) custom']) {
    assert.equal(copy.profileReason(raw), raw);
  }
  assert.equal(copy.profileReason('Large surf (30 ft, offshore estimate)'), 'Large surf (9.1 m, offshore estimate)');
  assert.equal(copy.profileReason('strong wind (25 kt, gust 31) onshore'), 'strong wind (46 km/h, gust 57) onshore');
  assert.equal(copy.profileReason('heavy seas (9 ft at 8 s)'), 'heavy seas (2.7 m at 8 s)');
});
test('SC1222-05 profile reason numbers convert, wording and decisions kept; unknown reasons stay as given', () => {
  const at = h => `2026-10-13T${String(h + 7).padStart(2, '0')}:00:00Z`;
  const day = reasons => brief({profile: 'kayak', kayak: {hours: [8, 9, 10, 11].map(h => ({at: at(h), verdict: 'Rough', reasons}))}});
  const b = day(['strong wind (25 kt, gust 31) onshore', 'heavy seas (9 ft at 8 s)']);
  assert.equal(profileVerdict(b, NOW, TZ).limit, 'Strong wind (25 kt, gust 31) onshore, heavy seas (9 ft at 8 s) at 8 am.');
  assert.equal(profileVerdict(b, NOW, TZ, 'en', U('kmh', 'm')).limit, 'Strong wind (46 km/h, gust 57) onshore, heavy seas (2.7 m at 8 s) at 8 am.');
  assert.equal(profileVerdict(b, NOW, TZ, 'en', U('mph', 'ft')).limit, 'Strong wind (29 mph, gust 36) onshore, heavy seas (9 ft at 8 s) at 8 am.');
  assert.equal(profileVerdict(day(['sea state uncertain (5 kt, 9 ft)']), NOW, TZ, 'en', U('kmh', 'm')).limit, 'Sea state uncertain (5 kt, 9 ft) at 8 am.');
  assert.equal(profileVerdict(b, NOW, TZ, 'en', U('kmh', 'm')).verdict, profileVerdict(b, NOW, TZ).verdict);
});

// ---- an hour one model's list lacks ----

test('an hour the wind model skips still counts in the brief and the hourly table, and an hour in neither model is said to be missing', async () => {
  const {hourlyTable} = await import('../web/hourly-table.ts');
  const ten = hourAt(10), rough = {at: t => t === ten ? {wave_height: 12, wam: 12, wind_wave_height: 11} : {}};
  const edit = (f, ids, change) => { for (const id of ids) { const h = f.models[id].data.hourly, n = h.time.indexOf(ten); for (const k of Object.keys(h)) h[k] = change(h[k], n); } return f; };
  const cut = (values, n) => values.filter((_, i) => i !== n), models = ['gfs_global', 'ncep_gfswave016', 'ecmwf_ifs025', 'ecmwf_wam'];
  const say = f => boatVerdict(brief(), f, NOW, TZ);
  assert.equal(say(forecast(rough)).verdict, 'rough');
  for (const [name, change] of [['missing', cut], ['repeated', (v, n) => [...v.slice(0, n + 1), ...v.slice(n)]], ['reversed', v => v.toReversed()], ['the list ends there', (v, n) => v.slice(0, n)]]) {
    const f = edit(forecast(rough), ['gfs_global'], change), seen = say(f);
    assert.deepEqual([seen.verdict, seen.window], ['rough', '8 am–noon'], name); assert.match(seen.limit, /10 am/, name);
    const {rows} = hourlyTable(f, null, DATE, TZ, NOW);
    assert.deepEqual([rows.length, rows[10].seas], [24, 12], name);
  }
  const gap = edit(forecast(), models, cut), held = say(gap);
  assert.deepEqual([held.verdict, held.window], ['marginal', '8 am–noon']); assert.match(held.held, /1 of 4 hours/);
  const row = hourlyTable(gap, null, DATE, TZ, NOW).rows[10];
  assert.deepEqual([row.seas, row.wind, row.score], [null, null, null]);
  // One broken timestamp invents no hours; with no wind model at all the brief is as before.
  assert.equal(feedReader(edit(forecast(), ['ncep_gfswave016'], v => [...v, 9e11]), NOW).times.length <= TIMES.length + 1, true);
  assert.deepEqual(feedReader(forecast({drop: ['gfs_global', 'ecmwf_ifs025']}), NOW).times, []);
});

test('a morning only the other models cover is rated on them, and one no model finishes is said to be missing', async () => {
  const {hourlyTable} = await import('../web/hourly-table.ts');
  const ten = hourAt(10), noaa = ['gfs_global', 'ncep_gfswave016'], ecmwf = ['ecmwf_ifs025', 'ecmwf_wam'];
  const end = (f, ids, n = f.models.gfs_global.data.hourly.time.indexOf(ten)) => { for (const id of ids) { const h = f.models[id].data.hourly; for (const k of Object.keys(h)) h[k] = h[k].slice(0, n); } return f; };
  const say = f => boatVerdict(brief(), f, NOW, TZ);
  for (const [name, values] of [['WAM seas', {wam: 12}], ['ECMWF wind', {ecmwf_wind: 32, ecmwf_gust: 40}]]) {
    const f = end(forecast({at: t => t === ten ? values : {}}), noaa), seen = say(f);
    assert.deepEqual([seen.verdict, seen.window], ['rough', '8 am–noon'], name); assert.match(seen.limit, /10 am/, name);
    const {rows} = hourlyTable(f, null, DATE, TZ, NOW);
    assert.equal(rows.length, 24, name); assert.deepEqual([verdictFor({conditions: rows[10].score}), rows[10].limited, rows[10].seas], ['no-go', true, null], name);
  }
  assert.equal(say(end(forecast(), noaa)).verdict, 'marginal', 'one calm model alone is a limited estimate');
  assert.equal(say(end(forecast({at: t => t === ten ? {wam: 12, wave_height: 12} : {}}), ['gfs_global', 'ecmwf_ifs025'])).verdict, 'marginal', 'the score needs a wind: seas alone leave the hours missing, never Comfortable');
  const short = say(end(forecast(), [...noaa, ...ecmwf]));
  assert.deepEqual([short.verdict, short.window], ['marginal', '8 am–noon']); assert.match(short.held, /2 of 4 hours/);
});

test('a kayak or shore morning whose graded hours stop early or skip one is said to be missing them', () => {
  const graded = keep => TIMES.filter((_, i) => keep(i)).map(t => ({at: new Date(t * 1000).toISOString(), verdict: 'Calmer', reasons: ['Light wind']}));
  for (const profile of ['kayak', 'shore', 'spear']) {
    const say = keep => profileVerdict(brief({profile, [profile]: {hours: graded(keep)}}), NOW, TZ);
    assert.deepEqual([say(() => true).verdict, say(() => true).held], ['comfortable', null], profile);
    for (const [keep, count] of [[i => i < 10, 2], [i => i !== 10, 1]]) {
      const v = say(keep);
      assert.deepEqual([v.verdict, v.window], ['marginal', '8 am–noon'], profile); assert.match(v.held, new RegExp(`${count} of 4`), profile);
    }
  }
});
