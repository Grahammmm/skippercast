// AGE-3645: the weekly ocean report is built only from the daily files, the same way every time, and says what is missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {AREAS, MIN_HOURS, monday, saveReport, stationRows, weeklyReport} from '../scripts/build_weekly_report.mjs';
import {REPORTS, alertLine, chart, highlights, meaning, span, weekPage, weeklyHtml, weeklyIndex, weeklyRss} from '../server/weekly-report.ts';

const HOUR = 3600000, origin = 'https://skippercast.com', read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const text = html => html.replace(/<[^>]*>/g, ' ').replaceAll('&amp;', '&').replace(/\s+/g, ' ');
// Week 2026-03 is January 12 to 18. Every value is invented: 2 m waves, one hour of 5 m, 10 m/s wind, 12 °C water.
const START = Date.parse('2026-01-12T08:00:00Z'), END = START + 7 * 24 * HOUR;
const ZONES = AREAS.flatMap(a => Object.values(JSON.parse(read(`regions/${a.region}/region.json`)).marine_zones));
function dailyFile(date, {buoys = true} = {}) {
  const day = Date.parse(date + 'T08:00:00Z'), hours = Array.from({length: 24 * 8}, (_, i) => END / 1000 + i * 3600);
  const observations = Array.from({length: 24}, (_, i) => new Date(day + i * HOUR)).map(at => ({time: at.toISOString(), WVHT: +at === START + 50 * HOUR ? 5 : 2, WSPD: 10, WTMP: 12}));
  // Ten-minute reports in one calm hour must not outweigh the hourly ones.
  if (date === '2026-01-13') for (let m = 10; m < 60; m += 10) observations.push({time: new Date(day + m * 60000).toISOString(), WVHT: 2, WSPD: 10, WTMP: 30});
  const model = (units, value) => ({data: {sample_at: '2026-01-19T06:00:00Z', meta: {data_end_time: hours.at(-1)}, requested_points: AREAS.map(a => ({name: a.point})),
    points: AREAS.map(() => ({hourly_units: {time: 'unixtime', ...units}, hourly: {time: hours, ...Object.fromEntries(Object.keys(units).map(k => [k, hours.map(t => value(k, t))]))}}))}});
  const calm = Date.parse('2026-01-21T18:00:00Z') / 1000; // Wednesday 10 am Pacific
  return {generated_at: date + 'T20:00:00Z', sources: {
    ...buoys && Object.fromEntries(AREAS.flatMap(a => [a.buoy, a.wind]).filter(Boolean).map(id => [`buoy-${id}`, {data: {observations}}])),
    ...Object.fromEntries(ZONES.map(zone => [`alerts-${zone}`, {status: 'ok', checked_at: date + 'T20:00:00Z', data: {alerts: []}}])),
    'alerts-PZZ645': {status: 'ok', checked_at: date + 'T20:00:00Z', data: {alerts: [{event: 'Gale Warning', onset: '2026-01-14T10:00:00-08:00'}, {event: 'Storm Watch', onset: '2026-01-20T10:00:00-08:00'}]}},
    'model-gfs_global': model({wind_speed_10m: 'kn', wind_gusts_10m: 'kn'}, (k, t) => t >= calm && t <= calm + 4 * 3600 ? 3 : 20),
    'model-ncep_gfswave016': model({wave_height: 'ft', wave_period: 's'}, (k, t) => k === 'wave_period' ? 12 : t >= calm && t <= calm + 4 * 3600 ? 2 : 11),
  }};
}
const reader = (skip = () => false, options) => async path => {
  if (path.endsWith('/history.json')) return {stations: [{stationId: '46028', baseline: {label: 'Recorded seasonal history · 1983–2025', months: [{month: 1, metric: 'waterTempF', median: 50, max: 52}]}}]};
  const date = path.match(/history\/(.+)\.json$/)[1];
  return skip(date) ? null : dailyFile(date, options);
};

test('a week comes out the same each time, from hourly means of its own days', async () => {
  const report = await weeklyReport('2026-03', reader());
  assert.deepEqual(await weeklyReport('2026-03', reader()), report);
  assert.deepEqual([report.from, report.to, report.ahead_to, report.generated_at], ['2026-01-12', '2026-01-18', '2026-01-25', '2026-01-19T20:00:00Z']);
  const central = report.areas.find(a => a.id === 'central');
  assert.equal(central.wave_ft.hours, 168);
  assert.deepEqual([central.wave_ft.max, central.wave_ft.max_at], [16.4, '2026-01-14T10:00:00.000Z']);
  assert.equal(central.wind_kt.max, 19);
  assert.equal(central.water_f.mean, 53.8, 'one busy hour counts once');
  assert.deepEqual(central.normal_f, {median: 50, high: 52, month: 1, label: '1983–2025'});
  assert.deepEqual(central.alerts, [{event: 'Gale Warning', zones: ['PZZ645']}, {event: 'Storm Watch', zones: ['PZZ645'], begins: '2026-01-20'}]);
  assert.equal(alertLine(central), 'Gale Warning and Storm Watch (from Jan 20)');
  assert.equal(alertLine(report.areas[0]), 'none in seven daily checks');
  assert.match(highlights(report)[0], /^The highest hourly wave height of Jan 12 to Jan 18, 2026 was 16\.4 ft, .* 2 AM\.$/);
  assert.equal(central.ahead.days.length, 7);
  assert.deepEqual([central.ahead.lightest.date, central.ahead.lightest.from, central.ahead.lightest.to, central.ahead.lightest.sea_ft], ['2026-01-21', 10, 14, 2]);
  assert.match(highlights(report).join(' '), /averaged 53\.8 °F, 3\.8 °F above its January median of 50 °F for 1983–2025, with some years missing\. That is warmer than any January hour in that record/);
  assert.match(meaning(report).join(' '), /Seas of 10 ft or more are in the forecast for the Northern, Mendocino, San Francisco, Central, and Southern areas/);
});

test('a week without usable readings is refused, and one area can be missing', async () => {
  await assert.rejects(weeklyReport('2026-03', reader(() => false, {buoys: false})), /No usable readings/);
  const all = reader(), partial = await weeklyReport('2026-03', async path => { const f = await all(path); if (path.includes(AREAS[0].region)) delete f.sources['buoy-46022']; return f; });
  const page = weekPage(partial, origin);
  assert.match(text(page.content), /Northern Eel River 46022 Too few readings/);
  assert.match(chart(partial, 'waves'), /Too few readings/);
  assert.match(page.content, /Northern too few readings/);
  const gap = await weeklyReport('2026-03', async path => path.includes(AREAS[0].region) && /2026-01-1[456]/.test(path) ? null : all(path));
  assert.ok(168 - 72 < MIN_HOURS);
  assert.deepEqual([gap.areas[0].wave_ft, gap.areas[0].water_f, gap.areas[0].files, gap.areas[1].wave_ft.hours], [null, null, 4, 168], 'three missing days are not filled in');
  const late = await weeklyReport('2026-03', reader(date => date === '2026-01-19'));
  assert.ok(late.areas.every(a => a.ahead === null));
  assert.match(text(weekPage(late, origin).content), /No complete forecast was saved/);
});

// NOAA's station file: newest first, a row every ten minutes, MM for a missing reading.
const station = (rows, head = '#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP') => [head, '#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC',
  ...rows.map(([at, wind, wave, water]) => `${new Date(at).toISOString().slice(0, 16).replace(/[-T:]/g, ' ')} 320 ${wind ?? 'MM'} 15.0 ${wave ?? 'MM'} 13 8.4 316 1021.9 10.9 ${water ?? 'MM'}`)].join('\n') + '\n';

test('hours that fall between daily files come from the NOAA station file, and a storm in them is not missed', async () => {
  // Northern loses five hours of Wednesday, as daily files made at different times do. The storm is in the third.
  const lost = at => at >= START + 58 * HOUR && at < START + 63 * HOUR, storm = START + 60 * HOUR, all = reader();
  const cut = async path => { const f = await all(path); if (path.includes(AREAS[0].region) && f.sources) f.sources['buoy-46022'].data.observations = f.sources['buoy-46022'].data.observations.filter(o => !lost(Date.parse(o.time))); return f; };
  const hours = Array.from({length: 5}, (_, i) => START + (58 + i) * HOUR);
  const rows = hours.flatMap(at => [50, 40].map(m => [at + m * 60000, at === storm ? 20 : 10, m === 40 ? (at === storm ? 8 : 2) : null, 12]));
  const partial = await weeklyReport('2026-03', cut), whole = await weeklyReport('2026-03', cut, async buoy => buoy === '46022' ? station(rows) : null);
  assert.deepEqual([partial.week_hours, partial.areas[0].wind_kt.hours, partial.areas[0].wind_kt.max], [168, 163, 19]);
  assert.deepEqual([whole.areas[0].wind_kt.hours, whole.areas[0].wind_kt.max, whole.areas[0].wind_kt.max_at], [168, 39, new Date(storm).toISOString()]);
  assert.deepEqual([whole.areas[0].wave_ft.max, whole.areas[0].wave_ft.max_at], [26.2, new Date(storm).toISOString()]);
  assert.match(highlights(whole).join(' '), /The strongest hourly wind was 39 kt, at NOAA buoy 46022/);
  assert.doesNotMatch(weekPage(whole, origin).content, /of 168 hours|readings we have/);
  // Without the station file nothing may be called the week's highest, and the count is on the page, the chart and its text.
  const [wave, wind] = highlights(partial), words = text(weekPage(partial, origin).content);
  assert.match(wave, /^The highest hourly wave height in the readings we have for /);
  assert.match(wind, /^The strongest hourly wind in the readings we have was 19 kt/);
  assert.match(wind, /That buoy has readings for 163 of 168 hours\.$/);
  assert.match(words, /Northern Eel River 46022 .*?163 of 168 hours.*?163 of 168 hours.*?163 of 168 hours/);
  for (const kind of ['waves', 'water']) assert.match(chart(partial, kind), />163 of 168 hours</);
  assert.match(weekPage(partial, origin).content, /alt="Highest waves recorded by area[^"]*Northern [\d.]+ ft \(163 of 168 hours\)/);
  // The top buoy can be whole while another is not.
  const other = structuredClone(partial); other.areas[1].wave_ft.max = 30; other.areas[1].wind_kt.max = 50;
  for (const line of highlights(other).slice(0, 2)) assert.match(line, /in the readings we have .* One other buoy has gaps\.$/);
});

test('a station file is read by its header, and an unfamiliar one is refused', () => {
  assert.deepEqual(stationRows(station([[START, 10, null, 12]])), [{time: '2026-01-12T08:00:00Z', WVHT: null, WSPD: 10, WTMP: 12}]);
  assert.deepEqual(stationRows(null), []);
  for (const bad of ['<html>', station([], '#YY MM DD hh mm WDIR')]) assert.throws(() => stationRows(bad), /Unfamiliar NDBC/);
});

test('an alert counts when a check in the week listed it or it ran in the week, not only when it began then', async () => {
  const all = reader(), zone = 'alerts-PZZ645';
  const week = async edit => (await weeklyReport('2026-03', async path => { const f = await all(path), date = path.match(/history\/(.+)\.json$/)?.[1]; if (date) { f.sources[zone].data.alerts = []; edit(f.sources[zone], date); } return f; })).areas.find(a => a.id === 'central');
  const names = a => a.alerts.map(x => [x.event, x.begins]);
  // Already out when the week began.
  assert.deepEqual(names(await week((s, d) => { if (d === '2026-01-12') s.data.alerts = [{event: 'Gale Warning', onset: '2026-01-10T10:00:00-08:00', ends: '2026-01-12T20:00:00-08:00'}]; })), [['Gale Warning', undefined]]);
  // Issued on Thursday for the next Monday, then moved earlier.
  assert.deepEqual(names(await week((s, d) => { if (d === '2026-01-15') s.data.alerts = [{event: 'Gale Watch', onset: '2026-01-19T00:00:00-08:00', ends: '2026-01-21T00:00:00-08:00'}]; })), [['Gale Watch', '2026-01-19']]);
  assert.deepEqual(names(await week((s, d) => { if (d >= '2026-01-15') s.data.alerts = [{event: 'Gale Watch', onset: `2026-01-${d === '2026-01-15' ? 19 : 18}T00:00:00-08:00`, ends: '2026-01-21T00:00:00-08:00'}]; })), [['Gale Watch', undefined]]);
  // The next Monday's check: one that ran on Sunday, one issued on Sunday, one that is new.
  const monday = (onset, sent) => week((s, d) => { if (d === '2026-01-19') s.data.alerts = [{event: 'Gale Warning', onset, sent, ends: '2026-01-21T00:00:00-08:00'}]; });
  assert.deepEqual(names(await monday('2026-01-18T22:00:00-08:00', '2026-01-18T22:00:00-08:00')), [['Gale Warning', undefined]]);
  assert.deepEqual(names(await monday('2026-01-20T22:00:00-08:00', '2026-01-18T22:00:00-08:00')), [['Gale Warning', '2026-01-20']]);
  assert.deepEqual(names(await monday('2026-01-19T01:00:00-08:00', '2026-01-19T01:00:00-08:00')), []);
  // A held-over list from before the week.
  assert.deepEqual(names(await week((s, d) => { if (d === '2026-01-12') Object.assign(s, {status: 'stale', checked_at: '2026-01-11T20:00:00Z', data: {alerts: [{event: 'Gale Warning', onset: '2026-01-10T10:00:00-08:00', ends: '2026-01-11T21:00:00-08:00'}]}}); })), []);
});

test('a failed, stale or missing alert check is never reported as none', async () => {
  const all = reader(), zones = Object.values(JSON.parse(read('regions/san-diego/region.json')).marine_zones);
  const south = async spoil => { const report = await weeklyReport('2026-03', async path => { const f = await all(path), date = path.match(/san-diego\/history\/(.+)\.json$/)?.[1]; if (date) for (const z of zones) spoil(f.sources, `alerts-${z}`, date, z); return f; });
    const area = report.areas.find(a => a.id === 'southern'); return {area, words: text(weekPage(report, origin).content).match(/Which marine alerts were out last week\?.* Southern: (.*?) From one check/)[1]}; };
  const failed = (s, k) => { s[k] = {...s[k], status: 'error', data: null}; };
  for (const spoil of [failed, (s, k) => { delete s[k]; }, (s, k) => { s[k].status = 'stale'; }, (s, k) => { s[k].checked_at = '2026-01-11T20:00:00Z'; }, (s, k) => { s[k].data = {}; }]) {
    const {area, words} = await south(spoil);
    assert.equal(area.alert_checks, 0);
    assert.match(words, /^not checked\. Our daily alert checks failed or are missing/);
    assert.doesNotMatch(words, /none/);
  }
  // Two days failed, one of them in a single zone.
  const some = await south((s, k, date, zone) => { if (date === '2026-01-13' || (date === '2026-01-14' && zone === zones[0])) failed(s, k); });
  assert.match(some.words, /^none listed, but only 5 of 7 daily checks were complete/);
  const warned = await south((s, k, date) => { if (date === '2026-01-13') failed(s, k); if (date === '2026-01-16') s[k].data.alerts = [{event: 'Gale Warning', onset: '2026-01-16T10:00:00-08:00', ends: '2026-01-17T10:00:00-08:00'}]; });
  assert.equal(alertLine(warned.area), 'Gale Warning. Only 6 of 7 daily checks were complete, so others may be missing');
});

test('one check carried in several daily files counts for its own day only', async () => {
  const all = reader(), zones = new Set(ZONES);
  const week = async (checked, alerts) => weeklyReport('2026-03', async path => { const f = await all(path), date = path.match(/history\/(.+)\.json$/)?.[1];
    if (date) for (const zone of zones) Object.assign(f.sources[`alerts-${zone}`], {checked_at: checked(date), data: {alerts}}); return f; });
  const monday = '2026-01-12T20:00:00Z', gale = {event: 'Gale Warning', onset: '2026-01-12T10:00:00-08:00', ends: '2026-01-13T10:00:00-08:00'};
  // Every file carries Monday's check, with status ok.
  for (const area of (await week(() => monday, [])).areas) {
    assert.equal(area.alert_checks, 1, area.id);
    assert.equal(alertLine(area), 'none listed, but only 1 of 7 daily checks were complete');
  }
  for (const area of (await week(() => monday, [gale])).areas) assert.equal(alertLine(area), 'Gale Warning. Only 1 of 7 daily checks were complete, so others may be missing', area.id);
  // One file carries the day before's check; a check made late in a Pacific day belongs to that day.
  for (const area of (await week(d => d === '2026-01-15' ? '2026-01-14T20:00:00Z' : d + 'T20:00:00Z', [])).areas) assert.equal(area.alert_checks, 6, area.id);
  // One zone alone repeating Monday's check is enough to lose the other days.
  const one = await weeklyReport('2026-03', async path => { const f = await all(path); if (f.sources) f.sources['alerts-PZZ645'].checked_at = monday; return f; });
  assert.equal(one.areas.find(a => a.id === 'central').alert_checks, 1);
});

test('the forecast gives the higher model, counts 6 p.m., and an hour too calm for wind waves keeps its place', async () => {
  const all = reader(), hour = t => Number(new Intl.DateTimeFormat('en-US', {timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23'}).format(t * 1000));
  const report = await weeklyReport('2026-03', async path => { const f = await all(path); if (!f.sources) return f;
    const set = (id, units, value) => { const base = f.sources['model-gfs_global'].data; f.sources[`model-${id}`] = {data: {...base, points: base.points.map(() => ({hourly_units: {time: 'unixtime', ...units}, hourly: {time: base.points[0].hourly.time, ...Object.fromEntries(Object.keys(units).map(k => [k, base.points[0].hourly.time.map(t => value(k, hour(t), t < Date.parse('2026-01-20T08:00:00Z') / 1000))]))}}))}}; };
    // 10 to 2 is calmest, and the wave model gives no wind waves then. 2 to 6 is windier. On the first day 6 p.m. is the peak.
    const wind = (h, first) => h === 14 || (h >= 10 && h < 14) ? 5 : h > 14 && h < 18 ? 8 : h === 18 ? (first ? 22 : 8) : 20;
    set('gfs_global', {wind_speed_10m: 'kn', wind_gusts_10m: 'kn'}, (k, h, first) => wind(h, first) + (k === 'wind_speed_10m' ? 0 : 2));
    set('ecmwf_ifs025', {wind_speed_10m: 'kn', wind_gusts_10m: 'kn'}, (k, h, first) => wind(h, first) + (k === 'wind_speed_10m' ? 1 : 3));
    set('ncep_gfswave016', {wave_height: 'ft', wave_period: 's', wind_wave_height: 'ft', wind_wave_period: 's', swell_wave_height: 'ft', swell_wave_direction: '°'}, (k, h) => ({wave_height: 1, wave_period: 12, wind_wave_height: h >= 10 && h < 14 ? null : 0.3, wind_wave_period: h >= 10 && h < 14 ? null : 3, swell_wave_height: 1, swell_wave_direction: 270})[k]);
    set('ecmwf_wam', {wave_height: 'ft'}, () => 2);
    f.sources['model-ncep_gfswave016'].data = {...f.sources['model-ncep_gfswave016'].data, requested_points: AREAS.map(a => ({name: a.point}))};
    return f; });
  for (const {ahead} of report.areas) {
    assert.deepEqual([ahead.lightest.from, ahead.lightest.to, ahead.lightest.wind_kt, ahead.lightest.sea_ft], [10, 14, 6, 2]);
    assert.deepEqual([ahead.days[0].wind_kt, ahead.days[0].sea_ft], [23, 2], 'the 6 p.m. peak, from the higher model');
  }
});

test('runs that overlap cannot lose a week or rewrite a published one', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'weekly-')), out = pathToFileURL(join(dir, 'reports.json'));
  t.after(() => rmSync(dir, {recursive: true}));
  writeFileSync(out, '{"schema_version": 1, "reports": []}');
  const script = new URL('../scripts/build_weekly_report.mjs', import.meta.url).href;
  const save = (week, writer) => new Promise(done => execFile(process.execPath, ['--input-type=module', '-e',
    `import {saveReport} from ${JSON.stringify(script)}; saveReport({week: ${JSON.stringify(week)}, writer: ${writer}, generated_at: '2026-01-19T20:00:00Z'}, {out: new URL(${JSON.stringify(out.href)})});`],
  (error, _, stderr) => done(error ? stderr : 'saved')));
  const same = Array.from({length: 4}, (_, i) => ['2026-03', i]), results = await Promise.all([...same, ['2026-04', 9], ['2026-05', 9], ['2026-06', 9]].map(args => save(...args)));
  const winner = results.slice(0, 4).indexOf('saved');
  assert.equal(results.slice(0, 4).filter(r => r === 'saved').length, 1, 'one of four runs for the same week');
  for (const [i, r] of results.slice(0, 4).entries()) if (i !== winner) assert.match(r, /2026-03 is published/);
  assert.deepEqual(results.slice(4), ['saved', 'saved', 'saved']);
  const {reports} = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(reports.map(r => [r.week, r.writer]), [['2026-06', 9], ['2026-05', 9], ['2026-04', 9], ['2026-03', winner]]);
  assert.deepEqual(readdirSync(dir).sort(), ['reports.json'], 'no lock or half file is left');
  // A held lock stops a run without touching the file. --replace is still the only way to correct a week.
  writeFileSync(new URL(out.href + '.lock'), '');
  assert.throws(() => saveReport({week: '2026-07', generated_at: '2026-01-19T20:00:00Z'}, {out, wait: 50}), /Another run holds/);
  rmSync(new URL(out.href + '.lock'));
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).reports.length, 4);
  saveReport({week: '2026-03', writer: 'fixed', generated_at: '2026-01-19T20:00:00Z'}, {out, replace: true});
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).reports.at(-1).writer, 'fixed');
});

test('ISO weeks are checked', () => {
  assert.equal(monday('2026-51'), '2026-12-14');
  assert.equal(monday('2026-53'), '2026-12-28');
  assert.equal(monday('2027-01'), '2027-01-04');
  for (const bad of ['2027-53', '2026-00', '2026-54', '2026-W51', 'latest']) assert.throws(() => monday(bad), /No such ISO week/);
});

test('every saved report is a complete page and in the feed', () => {
  assert.deepEqual(REPORTS.map(r => r.week), [...new Set(REPORTS.map(r => r.week))].sort().reverse());
  const rss = weeklyRss(origin), shell = read('dist/coast-readable.html');
  for (const page of [weeklyIndex(), ...REPORTS.map(r => weekPage(r, origin))]) {
    assert.ok(page.description.length <= 160, page.description);
    const html = weeklyHtml(page, shell, origin), words = text(page.content);
    assert.ok(html.includes(`<link rel="canonical" href="${origin}${page.path}">`));
    assert.equal(html.match(/<h1>/g).length, 1);
    assert.doesNotMatch(html, /(?:href|src)="(?:\.|[a-z][^:"]*\.(?:css|svg|js)")|noindex/);
    assert.match(words, /Forecast data, not a safety assessment\. Not for navigation\./);
    assert.doesNotMatch(words, /\bfree\b|guarantee|all.clear|hotspot|will catch|\bsafe to\b|null|undefined|NaN/i);
  }
  const first = REPORTS.find(r => r.week === '2026-51'), southern = first.areas.find(a => a.id === 'southern');
  // NOAA's record for 46022 peaks at 39.5 kt on Sunday, 1 p.m., in hours the daily files miss. San Diego's files list a gale for Monday.
  assert.deepEqual([first.areas[0].wind_kt.max, first.areas[0].wind_kt.max_at, first.areas[0].wind_kt.hours], [40, '2026-12-20T21:00:00.000Z', 168]);
  assert.equal(alertLine(southern), 'Gale Warning (from Dec 21), Gale Watch (from Dec 21), and Small Craft Advisory (from Dec 22)');
  for (const r of REPORTS) {
    assert.ok(rss.includes(`${origin}/report/weekly/${r.week}</link>`));
    const page = weekPage(r, origin), article = JSON.parse(page.data.match(/>(.*)<\/script>/)[1]);
    assert.equal(article.headline, page.heading);
    for (const sentence of highlights(r)) assert.ok(text(page.content).includes(sentence), sentence);
    for (const kind of ['waves', 'water']) { assert.match(chart(r, kind), /^<svg xmlns/); assert.ok(page.content.includes(`src="/report/weekly/${r.week}/${kind}.svg"`)); }
  }
});

test('a week across New Year names both years', () => {
  assert.equal(monday('2026-53'), '2026-12-28');
  assert.equal(span({from: '2026-12-28', to: '2027-01-03'}), 'Dec 28, 2026 to Jan 3, 2027');
  assert.equal(span({from: '2026-12-14', to: '2026-12-20'}), 'Dec 14 to Dec 20, 2026');
});
