// AGE-3645: the weekly ocean report is built only from the daily files, the same way every time, and says what is missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AREAS, MIN_HOURS, monday, weeklyReport} from '../scripts/build_weekly_report.mjs';
import {REPORTS, WEEKLY_PATHS, chart, highlights, meaning, weekPage, weeklyHtml, weeklyIndex, weeklyRss} from '../server/weekly-report.ts';

const HOUR = 3600000, origin = 'https://skippercast.com', read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const text = html => html.replace(/<[^>]*>/g, ' ').replaceAll('&amp;', '&').replace(/\s+/g, ' ');
// Week 2026-03 is January 12 to 18. Every value is invented: 2 m waves, one hour of 5 m, 10 m/s wind, 12 °C water.
const START = Date.parse('2026-01-12T08:00:00Z'), END = START + 7 * 24 * HOUR;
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
    'alerts-PZZ645': {data: {alerts: [{event: 'Gale Warning', onset: '2026-01-14T10:00:00-08:00'}, {event: 'Storm Watch', onset: '2026-01-20T10:00:00-08:00'}]}},
    'model-gfs_global': model({wind_speed_10m: 'kn', wind_gusts_10m: 'kn'}, (k, t) => t >= calm && t < calm + 4 * 3600 ? 3 : 20),
    'model-ncep_gfswave016': model({wave_height: 'ft', wave_period: 's'}, (k, t) => k === 'wave_period' ? 12 : t >= calm && t < calm + 4 * 3600 ? 2 : 11),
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
  assert.deepEqual(central.alerts, [{event: 'Gale Warning', zones: ['PZZ645']}], 'an alert that starts after the week is not in it');
  assert.equal(central.ahead.days.length, 7);
  assert.deepEqual([central.ahead.lightest.date, central.ahead.lightest.from, central.ahead.lightest.to, central.ahead.lightest.sea_ft], ['2026-01-21', 10, 14, 2]);
  assert.match(highlights(report).join(' '), /averaged 53\.8 °F, 3\.8 °F above its January median of 50 °F for 1983–2025\. That is warmer than any January hour in that record/);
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

test('ISO weeks are checked', () => {
  assert.equal(monday('2026-51'), '2026-12-14');
  assert.equal(monday('2026-53'), '2026-12-28');
  assert.equal(monday('2027-01'), '2027-01-04');
  for (const bad of ['2027-53', '2026-00', '2026-54', '2026-W51', 'latest']) assert.throws(() => monday(bad), /No such ISO week/);
});

test('every saved report is a complete page, listed once, and in the feed', () => {
  assert.deepEqual(REPORTS.map(r => r.week), [...new Set(REPORTS.map(r => r.week))].sort().reverse());
  const listed = [...read('dist/sitemap.xml').matchAll(/<loc>https:\/\/skippercast\.com(\/report\/weekly[^<]*)<\/loc>/g)].map(m => m[1]);
  assert.deepEqual(listed, [...WEEKLY_PATHS]);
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
  for (const r of REPORTS) {
    assert.ok(rss.includes(`${origin}/report/weekly/${r.week}</link>`));
    const page = weekPage(r, origin), article = JSON.parse(page.data.match(/>(.*)<\/script>/)[1]);
    assert.equal(article.headline, page.heading);
    for (const sentence of highlights(r)) assert.ok(text(page.content).includes(sentence), sentence);
    for (const kind of ['waves', 'water']) { assert.match(chart(r, kind), /^<svg xmlns/); assert.ok(page.content.includes(`src="/report/weekly/${r.week}/${kind}.svg"`)); }
  }
});
