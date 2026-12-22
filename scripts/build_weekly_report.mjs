// AGE-3645: the weekly California ocean report. Reads the daily region files the site already publishes (data branch:
// regions/<id>/history/<date>.json, regions/morro-bay/history.json) and adds one week to catalog/weekly-reports.json.
// Same inputs, same output: nothing is read from the clock. Past weeks are never rewritten without --replace.
//   node scripts/build_weekly_report.mjs --week 2026-51 [--source <folder or https base>] [--replace]
import {readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {readHour, rateHour} from '../server/advisor/answers/conditions.ts';

const OUT = new URL('../catalog/weekly-reports.json', import.meta.url);
const SITEMAP = new URL('../dist/sitemap.xml', import.meta.url);
const BRANCH = 'https://raw.githubusercontent.com/Grahammmm/skippercast/data';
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
const round = (n, d = 0) => n === null ? null : Math.round(n * 10 ** d) / 10 ** d;
const mean = list => list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;

/** Hourly means of one reading over the week, so a buoy that reports every ten minutes does not outweigh one that reports hourly. */
function hourly(files, buoy, key, scale, days) {
  const seen = new Map();
  for (const file of files) for (const row of file?.sources?.[`buoy-${buoy}`]?.data?.observations ?? []) {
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

function ahead(file, point, days) {
  const model = id => { const d = file?.sources?.[`model-${id}`]?.data; return d ? [[id, {data: d.points, meta: d.meta}]] : []; };
  const models = Object.fromEntries(['gfs_global', 'ncep_gfswave016', 'ecmwf_ifs025', 'ecmwf_wam'].flatMap(model));
  const index = file?.sources?.['model-ncep_gfswave016']?.data?.requested_points?.findIndex(p => p.name === point) ?? -1;
  if (index < 0) return null;
  const list = [], windows = [];
  for (const date of days) {
    const noon = Date.parse(date + 'T20:00:00Z'), hours = [];
    for (let at = noon - 16 * HOUR; at <= noon + 16 * HOUR; at += HOUR) if (localDay(at) === date && localHour(at) >= 6 && localHour(at) < 18) {
      const h = readHour({forecast: {models}}, index, at / 1000), score = rateHour(h);
      if (h.wind !== null && h.sea !== null && score !== null) hours.push({at, wind: h.wind, sea: h.sea, score});
    }
    if (hours.length < 12) continue;
    const top = key => round(Math.max(...hours.map(h => h[key])));
    list.push({date, wind_kt: top('wind'), sea_ft: round(Math.max(...hours.map(h => h.sea)), 1)});
    for (const from of [0, 4, 8]) {
      const part = hours.slice(from, from + 4);
      windows.push({date, from: localHour(part[0].at), to: localHour(part[3].at) + 1, score: Math.min(...part.map(h => h.score)),
        wind_kt: round(Math.max(...part.map(h => h.wind))), sea_ft: round(Math.max(...part.map(h => h.sea)), 1)});
    }
  }
  if (!list.length) return null;
  const best = windows.reduce((a, b) => b.score > a.score ? b : a), {score, ...window} = best;
  return {point, run: file.sources['model-ncep_gfswave016'].data.sample_at, days: list, lightest: {...window, comfort: round(score, 1)}};
}

/** One week from its daily files. `read(path)` returns parsed JSON, or null when the file is not there. */
export async function weeklyReport(id, read) {
  const start = monday(id), days = Array.from({length: 7}, (_, i) => shift(start, i)), next = days.map(d => shift(d, 7));
  const during = new Set(days), history = await read('regions/morro-bay/history.json');
  const areas = [];
  let made = '';
  for (const area of AREAS) {
    const files = await Promise.all([...days, next[0]].map(d => read(`regions/${area.region}/history/${d}.json`)));
    const last = files.at(-1);
    if (last?.generated_at > made) made = last.generated_at;
    const water = week(hourly(files, area.buoy, 'WTMP', fahrenheit, during), 1);
    const normal = history?.stations?.find(s => s.stationId === area.buoy)?.baseline;
    const month = normal?.months?.find(m => m.metric === 'waterTempF' && m.month === Number(days[3].slice(5, 7)));
    const events = new Map();
    for (const file of files) for (const [key, source] of Object.entries(file?.sources ?? {})) if (/^alerts-PZZ\d{3}$/.test(key)) for (const a of source?.data?.alerts ?? []) {
      const from = Date.parse(a.onset ?? a.effective ?? '');
      if (typeof a.event === 'string' && during.has(localDay(from || 0))) events.set(a.event, new Set([...events.get(a.event) ?? [], key.slice(7)]));
    }
    areas.push({id: area.id, name: area.name, region: area.region, buoy: area.buoy, buoy_name: area.buoyName,
      ...area.wind && {wind_buoy: area.wind, wind_buoy_name: area.windName},
      water_f: water, normal_f: water && month ? {median: round(month.median, 1), high: round(month.max, 1), month: month.month, label: normal.label.replace('Recorded seasonal history · ', '')} : null,
      wave_ft: week(hourly(files, area.buoy, 'WVHT', feet, during), 1), wind_kt: week(hourly(files, area.wind ?? area.buoy, 'WSPD', knots, during), 0),
      alerts: [...events].sort().map(([event, zones]) => ({event, zones: [...zones].sort()})), files: files.slice(0, 7).filter(Boolean).length,
      ahead: ahead(last, area.point, next)});
  }
  if (!areas.some(a => a.water_f || a.wave_ft || a.wind_kt)) throw Error('No usable readings for ' + id);
  return {week: id, from: days[0], to: days[6], ahead_to: next[6], generated_at: made || new Date(Date.parse(next[0])).toISOString(), areas};
}

const reader = base => async path => {
  if (!/^https:/.test(base)) { try { return JSON.parse(readFileSync(`${base}/${path}`, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
  const response = await fetch(`${base}/${path}`, {signal: AbortSignal.timeout(60000)});
  if (response.status === 404) return null;
  if (!response.ok) throw Error(`${path}: HTTP ${response.status}`);
  return response.json();
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = name => { const i = process.argv.indexOf('--' + name); return i < 0 ? undefined : process.argv[i + 1]; };
  const id = arg('week');
  if (!id) throw Error('Name the week: --week 2026-51');
  const held = JSON.parse(readFileSync(OUT, 'utf8'));
  if (held.reports.some(r => r.week === id) && !process.argv.includes('--replace')) throw Error(id + ' is published. Past weeks stay as they were; use --replace to correct one.');
  const report = await weeklyReport(id, reader(arg('source') ?? BRANCH));
  const reports = [report, ...held.reports.filter(r => r.week !== id)].sort((a, b) => b.week.localeCompare(a.week));
  writeFileSync(OUT, '{\n"schema_version": 1,\n"reports": [\n' + reports.map(r => JSON.stringify(r)).join(',\n') + '\n]\n}\n');
  const xml = readFileSync(SITEMAP, 'utf8').replace(/  <url><loc>[^<]*\/report\/weekly\/[^<]*<\/loc>.*\n/g, '');
  writeFileSync(SITEMAP, xml.replace(/(  <url><loc>([^<]*\/report\/weekly)<\/loc><\/url>\n)/, (all, line, url) => line + reports.map(r => `  <url><loc>${url}/${r.week}</loc><lastmod>${r.generated_at.slice(0, 10)}</lastmod></url>\n`).join('')));
  console.log(`Wrote ${id}: ${report.from} to ${report.to}, ${report.areas.length} areas.`);
}
