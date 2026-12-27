// AGE-3645: the weekly California ocean report. Reads the daily region files the site already publishes (data branch:
// regions/<id>/history/<date>.json, regions/morro-bay/history.json) and adds one week to catalog/weekly-reports.json.
// Each daily file holds one day of readings and the files are made at different times, so hours fall between them. NOAA's
// own 45-day station files fill those. Same inputs, same output: nothing is read from the clock. Past weeks are never
// rewritten without --replace.
//   node scripts/build_weekly_report.mjs --week 2026-51 [--source <folder or https base>] [--replace]
import {closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {readHour} from '../server/advisor/answers/conditions.ts';
import {rateComfort} from '../web/score.ts';

const OUT = new URL('../catalog/weekly-reports.json', import.meta.url);
const BRANCH = 'https://raw.githubusercontent.com/Grahammmm/skippercast/data';
const NDBC = 'https://www.ndbc.noaa.gov/data/realtime2';
const DAY = 86400000, HOUR = 3600000, ZONE = 'America/Los_Angeles';
/** One buoy and one forecast point stand for each CDFW area. `wind` names a second buoy when the first has no wind sensor. */
export const AREAS = [
  {id: 'northern', name: 'Northern', region: 'humboldt-bay-cape-mendocino', buoy: '46022', buoyName: 'Eel River', point: 'Outside Humboldt Bay'},
  {id: 'mendocino', name: 'Mendocino', region: 'shelter-cove-north-mendocino', buoy: '46014', buoyName: 'Point Arena', point: 'Shelter Cove outer coast'},
  {id: 'san-francisco', name: 'San Francisco', region: 'point-reyes-pigeon', buoy: '46026', buoyName: 'San Francisco', point: 'Half Moon Bay outer coast'},
  {id: 'central', name: 'Central', region: 'morro-bay', buoy: '46028', buoyName: 'Cape San Martin', point: 'Estero Bay'},
  {id: 'southern', name: 'Southern', region: 'san-diego', buoy: '46258', buoyName: 'Mission Bay West', wind: '46086', windName: 'San Clemente Basin', point: 'La Jolla / Point Loma'},
];
/** A week needs readings in at least this share of its 168 hours before it is summarized. */
export const MIN_HOURS = 118;

const local = new Intl.DateTimeFormat('sv-SE', {timeZone: ZONE, dateStyle: 'short', timeStyle: 'medium'});
export const localDay = ms => local.format(ms).slice(0, 10);
const localHour = ms => Number(local.format(ms).slice(11, 13));
const shift = (date, n) => new Date(Date.parse(date + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10);
/** The Monday of ISO week yyyy-ww; throws for a week that does not exist. */
export function monday(week) {
  const [, y, w] = /^(\d{4})-(\d{2})$/.exec(week) ?? [];
  const jan4 = Date.UTC(Number(y), 0, 4), first = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY, start = first + (Number(w) - 1) * 7 * DAY;
  if (!y || Number(w) < 1 || new Date(start + 3 * DAY).getUTCFullYear() !== Number(y)) throw Error('No such ISO week: ' + week);
  return new Date(start).toISOString().slice(0, 10);
}
/** Midnight Pacific. A week with a clock change is an hour short or long. */
const midnight = date => [7, 8].map(h => Date.parse(`${date}T0${h}:00:00Z`)).find(at => localDay(at) === date && localHour(at) === 0);
const round = (n, d = 0) => n === null ? null : Math.round(n * 10 ** d) / 10 ** d;
const mean = list => list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;

/** A station's 45-day text file as the rows the daily files hold: metres, metres a second and Celsius, MM for no reading. */
export function stationRows(text) {
  const lines = (text ?? '').split('\n').map(l => l.trim().split(/\s+/)), head = lines[0] ?? [];
  if (!text) return [];
  const at = Object.fromEntries(['WVHT', 'WSPD', 'WTMP'].map(k => [k, head.indexOf(k)]));
  if (head.slice(0, 5).join(' ') !== '#YY MM DD hh mm' || Object.values(at).some(i => i < 0)) throw Error('Unfamiliar NDBC station file');
  return lines.filter(l => /^\d{4}$/.test(l[0]) && l.length === head.length).map(l => ({time: `${l[0]}-${l[1]}-${l[2]}T${l[3]}:${l[4]}:00Z`,
    ...Object.fromEntries(Object.entries(at).map(([k, i]) => [k, l[i] === 'MM' ? null : Number(l[i])]))}));
}

/** Hourly means of one reading over the week, so a buoy that reports every ten minutes does not outweigh one that reports hourly. */
function hourly(files, stations, buoy, key, scale, days) {
  const seen = new Map();
  for (const rows of [...files.map(f => f?.sources?.[`buoy-${buoy}`]?.data?.observations ?? []), stations.get(buoy) ?? []]) for (const row of rows) {
    const at = Date.parse(row.time);
    if (Number.isFinite(row[key]) && Number.isFinite(at) && days.has(localDay(at))) seen.set(at, scale(row[key]));
  }
  const hours = new Map();
  for (const [at, value] of seen) { const h = Math.floor(at / HOUR); hours.set(h, [...hours.get(h) ?? [], value]); }
  return [...hours].sort((a, b) => a[0] - b[0]).map(([h, values]) => ({at: h * HOUR, value: mean(values)}));
}
function week(rows, digits) {
  if (rows.length < MIN_HOURS) return null;
  const peak = rows.reduce((a, b) => b.value > a.value ? b : a);
  return {mean: round(mean(rows.map(r => r.value)), digits), max: round(peak.value, digits), max_at: new Date(peak.at).toISOString(), hours: rows.length};
}
const feet = m => m * 3.28084, knots = ms => ms * 1.94384, fahrenheit = c => c * 1.8 + 32;

/** The higher of the two models, so a figure never reads calmer than one of them. */
const higher = (...values) => values.some(Number.isFinite) ? Math.max(...values.filter(Number.isFinite)) : null;
/** Hours 6 a.m. to 6 p.m., both ends included, and the lightest four-hour block in them. */
function ahead(file, point, days) {
  const model = id => { const d = file?.sources?.[`model-${id}`]?.data; return d ? [[id, {data: d.points, meta: d.meta}]] : []; };
  const models = Object.fromEntries(['gfs_global', 'ncep_gfswave016', 'ecmwf_ifs025', 'ecmwf_wam'].flatMap(model));
  const index = file?.sources?.['model-ncep_gfswave016']?.data?.requested_points?.findIndex(p => p.name === point) ?? -1;
  if (index < 0) return null;
  const list = [], windows = [];
  for (const date of days) {
    const noon = Date.parse(date + 'T20:00:00Z'), hours = [];
    for (let at = noon - 16 * HOUR; at <= noon + 16 * HOUR; at += HOUR) if (localDay(at) === date && localHour(at) >= 6 && localHour(at) <= 18) {
      const h = readHour({forecast: {models}}, index, at / 1000);
      // The model gives no wind waves in the calmest hours. The app's score caps an hour with a missing part, so a calm block would
      // lose to a windier one. Compare the scores before that cap.
      const score = rateComfort(h)?.uncapped ?? null;
      if (h.wind !== null && h.sea !== null && score !== null) hours.push({at, wind: higher(h.wind, h.other_wind), sea: higher(h.sea, h.other_sea), score});
    }
    if (hours.length < 13) continue;
    const top = key => round(Math.max(...hours.map(h => h[key])));
    list.push({date, wind_kt: top('wind'), sea_ft: round(Math.max(...hours.map(h => h.sea)), 1)});
    for (const from of [0, 4, 8]) {
      const part = hours.slice(from, from + 5);
      windows.push({date, from: localHour(part[0].at), to: localHour(part[4].at), score: Math.min(...part.map(h => h.score)),
        wind_kt: round(Math.max(...part.map(h => h.wind))), sea_ft: round(Math.max(...part.map(h => h.sea)), 1)});
    }
  }
  if (!list.length) return null;
  const best = windows.reduce((a, b) => b.score > a.score ? b : a), {score, ...window} = best;
  return {point, run: file.sources['model-ncep_gfswave016'].data.sample_at, days: list, lightest: {...window, comfort: round(score, 1)}};
}

/** Every alert that a check made during the week listed, or that ran in the week, and how many of the seven daily checks read
 *  every zone. A daily file only counts for a check made on its own date, so one check carried in seven files counts once. `begins` is set when an alert was issued for a day after the week. No alert means nothing without the checks. */
function alertsIn(files, dates, zones, from, to) {
  const events = new Map(), inside = at => at >= from && at < to;
  let checks = 0;
  for (const [i, file] of files.entries()) {
    let read = 0;
    const own = source => { const at = Date.parse(source?.checked_at); return Number.isFinite(at) && localDay(at) === dates[i]; };
    for (const zone of zones) {
      const source = file?.sources?.[`alerts-${zone}`], checked = inside(Date.parse(source?.checked_at)), rows = source?.data?.alerts;
      if (source?.status === 'ok' && own(source) && Array.isArray(rows)) read++;
      for (const a of Array.isArray(rows) ? rows : []) {
        const start = Date.parse(a?.onset ?? a?.effective ?? ''), end = Date.parse(a?.ends ?? a?.expires ?? ''), issued = Date.parse(a?.sent ?? a?.effective ?? '');
        if (typeof a?.event !== 'string' || end <= from || !(checked || inside(issued) || start < to)) continue;
        const held = events.get(a.event) ?? {zones: new Set(), start: Infinity};
        events.set(a.event, {zones: held.zones.add(zone), start: Math.min(held.start, Number.isFinite(start) ? start : from)});
      }
    }
    if (i < 7 && read === zones.length) checks++;
  }
  return {alerts: [...events].sort(([a], [b]) => a < b ? -1 : 1).map(([event, e]) => ({event, zones: [...e.zones].sort(), ...e.start >= to && {begins: localDay(e.start)}})), alert_checks: checks};
}
const zonesOf = region => Object.values(JSON.parse(readFileSync(new URL(`../regions/${region}/region.json`, import.meta.url), 'utf8')).marine_zones);

/** One week from its daily files. `read(path)` returns parsed JSON, or null when the file is not there. `station(buoy)` returns
 *  NOAA's 45-day text file for the buoy, or null. */
export async function weeklyReport(id, read, station = async () => null) {
  const start = monday(id), days = Array.from({length: 7}, (_, i) => shift(start, i)), next = days.map(d => shift(d, 7));
  const during = new Set(days), history = await read('regions/morro-bay/history.json');
  const from = midnight(days[0]), to = midnight(next[0]), areas = [], stations = new Map();
  for (const buoy of new Set(AREAS.flatMap(a => [a.buoy, a.wind ?? a.buoy]))) stations.set(buoy, stationRows(await station(buoy)));
  let made = '';
  for (const area of AREAS) {
    const files = await Promise.all([...days, next[0]].map(d => read(`regions/${area.region}/history/${d}.json`)));
    const last = files.at(-1);
    if (last?.generated_at > made) made = last.generated_at;
    const water = week(hourly(files, stations, area.buoy, 'WTMP', fahrenheit, during), 1);
    const normal = history?.stations?.find(s => s.stationId === area.buoy)?.baseline;
    const month = normal?.months?.find(m => m.metric === 'waterTempF' && m.month === Number(days[3].slice(5, 7)));
    areas.push({id: area.id, name: area.name, region: area.region, buoy: area.buoy, buoy_name: area.buoyName,
      ...area.wind && {wind_buoy: area.wind, wind_buoy_name: area.windName},
      water_f: water, normal_f: water && month ? {median: round(month.median, 1), high: round(month.max, 1), month: month.month, label: normal.label.replace('Recorded seasonal history · ', '')} : null,
      wave_ft: week(hourly(files, stations, area.buoy, 'WVHT', feet, during), 1), wind_kt: week(hourly(files, stations, area.wind ?? area.buoy, 'WSPD', knots, during), 0),
      ...alertsIn(files, [...days, next[0]], zonesOf(area.region), from, to), files: files.slice(0, 7).filter(Boolean).length,
      ahead: ahead(last, area.point, next)});
  }
  if (!areas.some(a => a.water_f || a.wave_ft || a.wind_kt)) throw Error('No usable readings for ' + id);
  return {week: id, from: days[0], to: days[6], week_hours: (to - from) / HOUR, ahead_to: next[6], generated_at: made || new Date(Date.parse(next[0])).toISOString(), areas};
}

const pause = new Int32Array(new SharedArrayBuffer(4));
/** Read the archive, check the week and write it while holding one lock, so two runs cannot both pass the check or drop each
 *  other's week. The file is replaced whole. */
export function saveReport(report, {out = OUT, replace = false, wait = 10000} = {}) {
  const lock = new URL(out.href + '.lock'), swap = (file, text) => { const next = new URL(file.href + '.new'); writeFileSync(next, text); renameSync(next, file); };
  for (let waited = 0; ; waited += 25) {
    try { closeSync(openSync(lock, 'wx')); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (waited >= wait) throw Error(`Another run holds ${lock.pathname}. If none is running, delete that file.`);
      Atomics.wait(pause, 0, 0, 25);
    }
  }
  try {
    const held = JSON.parse(readFileSync(out, 'utf8'));
    if (held.reports.some(r => r.week === report.week) && !replace) throw Error(report.week + ' is published. Past weeks stay as they were; use --replace to correct one.');
    const reports = [report, ...held.reports.filter(r => r.week !== report.week)].sort((a, b) => b.week.localeCompare(a.week));
    swap(out, '{\n"schema_version": 1,\n"reports": [\n' + reports.map(r => JSON.stringify(r)).join(',\n') + '\n]\n}\n');
  } finally { rmSync(lock); }
}

const reader = (base, parse = JSON.parse) => async path => {
  if (!/^https:/.test(base)) { try { return parse(readFileSync(`${base}/${path}`, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
  const response = await fetch(`${base}/${path}`, {signal: AbortSignal.timeout(60000)});
  if (response.status === 404) return null;
  if (!response.ok) throw Error(`${path}: HTTP ${response.status}`);
  return parse(await response.text());
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = name => { const i = process.argv.indexOf('--' + name); return i < 0 ? undefined : process.argv[i + 1]; };
  const id = arg('week');
  if (!id) throw Error('Name the week: --week 2026-51');
  const source = arg('source'), text = reader(source ? source + '/ndbc' : NDBC, t => t);
  const report = await weeklyReport(id, reader(source ?? BRANCH), buoy => text(buoy + '.txt'));
  saveReport(report, {replace: process.argv.includes('--replace')});
  console.log(`Wrote ${id}: ${report.from} to ${report.to}, ${report.areas.length} areas.`);
}
