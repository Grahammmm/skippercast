// AGE-3645 (Duet task Grahammmm/duet-hermes#434): the weekly California ocean report. scripts/build_weekly_report.mjs
// writes one entry a week to catalog/weekly-reports.json from the published daily files; every sentence, table and chart
// here comes from those numbers by fixed rules. Past weeks stay as they were. No catch or safety claim.
import file from '../catalog/weekly-reports.json' with {type: 'json'};
import {escape as esc} from '../packages/coast/src/information.ts';
import {publicPageTags} from '../packages/coast/src/public-page.ts';
import {ndbcStationURL} from '../web/station-label.ts';

interface Reading {mean: number; max: number; max_at: string; hours: number}
interface Day {date: string; wind_kt: number; sea_ft: number}
export interface Area {id: string; name: string; region: string; buoy: string; buoy_name: string; wind_buoy?: string; wind_buoy_name?: string;
  water_f: Reading | null; normal_f: {median: number; high: number; month: number; label: string} | null; wave_ft: Reading | null; wind_kt: Reading | null;
  alerts: {event: string; zones: string[]; begins?: string}[]; alert_checks: number; files: number;
  ahead: {point: string; run: string; days: Day[]; lightest: {date: string; from: number; to: number; wind_kt: number; sea_ft: number; comfort: number}} | null}
export interface Week {week: string; from: string; to: string; week_hours: number; ahead_to: string; generated_at: string; areas: Area[]}
export const REPORTS = (file as unknown as {reports: Week[]}).reports;
export const WEEKLY = '/report/weekly', WEEKLY_FEED = '/report/weekly/feed.xml';
export const WEEKLY_PATHS: readonly string[] = [WEEKLY, ...REPORTS.map(r => `${WEEKLY}/${r.week}`)];
export const weekOf = (id: string): Week | null => REPORTS.find(r => r.week === id) ?? null;

const PT = 'America/Los_Angeles';
const date = (iso: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', ...options}).format(new Date(`${iso}T12:00:00Z`));
const short = (iso: string) => date(iso, {month: 'short', day: 'numeric'});
const weekday = (iso: string) => date(iso, {weekday: 'long', month: 'short', day: 'numeric'});
const when = (iso: string) => new Intl.DateTimeFormat('en-US', {timeZone: PT, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric'}).format(new Date(iso));
const clock = (h: number) => `${h % 12 || 12} ${h < 12 || h === 24 ? 'a.m.' : 'p.m.'}`;
/** "Dec 14 to Dec 20, 2026"; a week across New Year names both years. */
export const span = (r: Pick<Week, 'from' | 'to'>) => `${short(r.from)}${r.from.slice(0, 4) === r.to.slice(0, 4) ? '' : `, ${r.from.slice(0, 4)}`} to ${short(r.to)}, ${r.to.slice(0, 4)}`;
const list = (names: string[]) => new Intl.ListFormat('en-US').format(names);
const buoy = (id: string, name: string) => `<a href="${esc(ndbcStationURL(id)!)}" rel="noopener">${esc(name)} ${id}</a>`;
/** "157 of 168 hours" when a buoy missed some, else nothing. */
const gaps = (r: Week, reading: Reading) => reading.hours < r.week_hours ? `${reading.hours} of ${r.week_hours} hours` : '';
/** Only a full set of readings from every area can name the week's highest or strongest. */
const peak = (r: Week, key: 'wave_ft' | 'wind_kt', a: Area, whole: string, part: string) => {
  const own = gaps(r, a[key]!), short = r.areas.filter(x => x !== a && (!x[key] || gaps(r, x[key]))).length, full = !own && !short;
  return [full ? whole : part, full ? '' : own ? ` That buoy has readings for ${own.replace(' hours', '')} hours.` : short === 1 ? ' One other buoy has gaps.' : ` ${short} other buoys have gaps.`] as const;
};
const top = (r: Week, key: 'wave_ft' | 'wind_kt') => r.areas.filter(a => a[key]).sort((a, b) => b[key]!.max - a[key]!.max)[0];

/** The week in dated sentences that can be quoted alone. */
export function highlights(r: Week): string[] {
  const out: string[] = [], wave = top(r, 'wave_ft'), wind = top(r, 'wind_kt');
  if (wave) { const [start, note] = peak(r, 'wave_ft', wave, `The highest hourly wave height of ${span(r)}`, `The highest hourly wave height in the readings we have for ${span(r)}`);
    out.push(`${start} was ${wave.wave_ft!.max} ft, at NOAA buoy ${wave.buoy} (${wave.buoy_name}) on ${when(wave.wave_ft!.max_at)}.${note}`); }
  if (wind) { const [start, note] = peak(r, 'wind_kt', wind, 'The strongest hourly wind', 'The strongest hourly wind in the readings we have');
    out.push(`${start} was ${wind.wind_kt!.max} kt, at NOAA buoy ${wind.wind_buoy ?? wind.buoy} (${wind.wind_buoy_name ?? wind.buoy_name}) on ${when(wind.wind_kt!.max_at)}.${note}`); }
  for (const a of r.areas) if (a.water_f && a.normal_f) {
    const gap = Math.round((a.water_f.mean - a.normal_f.median) * 10) / 10, month = date(`2026-${String(a.normal_f.month).padStart(2, '0')}-01`, {month: 'long'});
    out.push(`Water at NOAA buoy ${a.buoy} (${a.buoy_name}) averaged ${a.water_f.mean} °F, ${gap === 0 ? 'the same as' : `${Math.abs(gap)} °F ${gap > 0 ? 'above' : 'below'}`} its ${month} median of ${a.normal_f.median} °F for ${a.normal_f.label}, with some years missing.${
      a.water_f.mean > a.normal_f.high ? ` That is warmer than any ${month} hour in that record, which peaked at ${a.normal_f.high} °F.` : ''}`);
  }
  return out;
}
/** What the numbers mean for a trip, by rule. */
export function meaning(r: Week): string[] {
  const ahead = r.areas.filter(a => a.ahead), rough = ahead.filter(a => Math.max(...a.ahead!.days.map(d => d.sea_ft)) >= 10), out: string[] = [];
  if (rough.length) out.push(`Seas of 10 ft or more are in the forecast for the ${list(rough.map(a => a.name))} area${rough.length === 1 ? '' : 's'} on at least one day through ${short(r.ahead_to)}.`);
  else if (ahead.length) out.push(`No area has seas of 10 ft or more in the daytime forecast through ${short(r.ahead_to)}.`);
  const best = ahead.sort((a, b) => b.ahead!.lightest.comfort - a.ahead!.lightest.comfort)[0];
  if (best) { const w = best.ahead!.lightest; out.push(`By our comfort score, the lightest four hours in the forecast are in the ${best.name} area on ${weekday(w.date)}, ${clock(w.from)} to ${clock(w.to)}: wind up to ${w.wind_kt} kt and seas up to ${w.sea_ft} ft.`); }
  for (const a of r.areas) if (a.water_f && a.normal_f && a.water_f.mean > a.normal_f.high) out.push(`The water at ${a.buoy_name} is well above its usual range for the month. That says nothing about which fish are there, or about the other areas.`);
  return out;
}

const SVG = {width: 640, row: 44, left: 128, right: 72, ink: '#e6eff4', muted: '#8ba5b7', line: '#223849', mark: '#73bfff', ground: '#07131d'};
/** One horizontal chart, one row per area: bars from zero for waves, dots for water temperature. A missing area says so. */
export function chart(r: Week, kind: 'waves' | 'water'): string {
  const key = kind === 'waves' ? 'wave_ft' : 'water_f', rows = r.areas.map(a => ({name: a.name, value: a[key] ? (kind === 'waves' ? a[key]!.max : a[key]!.mean) : null, normal: kind === 'water' ? a.normal_f?.median ?? null : null, hours: a[key] ? gaps(r, a[key]!) : ''}));
  const values = rows.flatMap(x => [x.value, x.normal]).filter(v => v !== null) as number[], step = 5;
  const low = kind === 'waves' ? 0 : Math.floor(Math.min(...values) / step) * step, high = Math.max(low + step, Math.ceil(Math.max(...values) / step) * step);
  const x = (v: number) => Math.round(SVG.left + (v - low) / (high - low) * (SVG.width - SVG.left - SVG.right)), base = 44 + rows.length * SVG.row, unit = kind === 'waves' ? 'ft' : '°F';
  const ticks = Array.from({length: (high - low) / step + 1}, (_, i) => low + i * step);
  const text = (tx: number, y: number, words: string, fill = SVG.ink, anchor = 'start', size = 14) => `<text x="${tx}" y="${y}" fill="${fill}" font-size="${size}" text-anchor="${anchor}">${esc(words)}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SVG.width} ${base + 34}" font-family="system-ui,sans-serif"><rect width="100%" height="100%" fill="${SVG.ground}"/>${
    text(8, 24, `${kind === 'waves' ? 'Highest waves recorded (hourly mean), ft' : 'Average water temperature, °F'} · ${span(r)}`, SVG.ink, 'start', 15)}${
    ticks.map(t => `<path d="M${x(t)} 40V${base}" stroke="${SVG.line}"/>${text(x(t), base + 18, String(t), SVG.muted, 'middle', 12)}`).join('')}${
    rows.map((row, i) => { const y = 44 + i * SVG.row + SVG.row / 2;
      const normal = row.normal === null ? '' : `<path d="M${x(row.normal)} ${y - 11}v22" stroke="${SVG.ink}" stroke-width="2"/>${text(x(row.normal) + 6, y - 5, 'normal', SVG.muted, 'start', 12)}`;
      if (row.value === null) return text(SVG.left - 10, y + 5, row.name, SVG.ink, 'end') + text(SVG.left + 6, y + 5, 'Too few readings', SVG.muted);
      const end = x(row.value), mark = kind === 'waves' ? `<path d="M${SVG.left} ${y - 10}H${end - 4}q4 0 4 4v12q0 4-4 4H${SVG.left}z" fill="${SVG.mark}"/>` : `<circle cx="${end}" cy="${y}" r="6" fill="${SVG.mark}"/>`;
      return text(SVG.left - 10, row.hours ? y - 1 : y + 5, row.name, SVG.ink, 'end') + (row.hours && text(SVG.left - 10, y + 14, row.hours, SVG.muted, 'end', 11)) + normal + mark + text(end + 12, y + 5, `${row.value} ${unit}`); }).join('')}</svg>`;
}
const chartAlt = (r: Week, kind: 'waves' | 'water') => `${kind === 'waves' ? 'Highest waves recorded' : 'Average water temperature'} by area, ${span(r)}: ` +
  r.areas.map(a => { const x = kind === 'waves' ? a.wave_ft : a.water_f, note = x && gaps(r, x); return `${a.name} ${!x ? 'too few readings' : `${kind === 'waves' ? `${x.max} ft` : `${x.mean} °F`}${note && ` (${note})`}`}`; }).join(', ') + '.';

const table = (label: string, head: string[], rows: string[][]) => `<div class="forecast-table-wrap" role="region" tabindex="0" aria-label="${esc(label)}"><table><thead><tr>${head.map(h => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${
  rows.map(cells => `<tr>${cells.map((c, i) => i ? `<td>${c}</td>` : `<th scope="row">${c}</th>`).join('')}</tr>`).join('')}</tbody></table></div>`;
/** A missing check is never "none": the line says how many of the seven daily checks were read. */
export function alertLine(a: Area): string {
  const some = `${a.alert_checks} of 7 daily checks`, names = a.alerts.map(x => x.begins ? `${x.event} (from ${short(x.begins)})` : x.event);
  if (names.length) return list(names) + (a.alert_checks < 7 ? `. Only ${some} were complete, so others may be missing` : '');
  return a.alert_checks === 7 ? 'none in seven daily checks' : a.alert_checks ? `none listed, but only ${some} were complete` : 'not checked. Our daily alert checks failed or are missing';
}
export interface WeeklyPage {path: string; title: string; heading: string; description: string; content: string; data: string}
const NOTE = '<p class="small"><strong>Forecast data, not a safety assessment.</strong> Not for navigation. Check current National Weather Service alerts and conditions before any trip.</p>';

export function weekPage(r: Week, origin: string): WeeklyPage {
  const path = `${WEEKLY}/${r.week}`, heading = `California ocean report: ${span(r)}`, lead = highlights(r), none = '<span class="small">Too few readings</span>';
  const description = `California ocean conditions for ${span(r)}: waves, wind and water temperature from NOAA buoys, plus the forecast through ${short(r.ahead_to)}.`;
  const under = (...notes: string[]) => notes.filter(Boolean).map(n => `<br><span class="small">${n}</span>`).join('');
  const past = table('Last week by area', ['Area', 'Highest waves recorded', 'Strongest wind recorded', 'Average water'], r.areas.map(a => [`${esc(a.name)}<br><span class="small">${buoy(a.buoy, a.buoy_name)}${a.wind_buoy ? `; wind ${buoy(a.wind_buoy, a.wind_buoy_name!)}` : ''}</span>`,
    a.wave_ft ? `${a.wave_ft.max} ft${under(when(a.wave_ft.max_at), gaps(r, a.wave_ft))}` : none, a.wind_kt ? `${a.wind_kt.max} kt${under(when(a.wind_kt.max_at), gaps(r, a.wind_kt))}` : none, a.water_f ? `${a.water_f.mean} °F${under(gaps(r, a.water_f))}` : none]));
  const ahead = r.areas.filter(a => a.ahead), days = ahead[0]?.ahead!.days.map(d => d.date) ?? [];
  const next = ahead.length ? table('Forecast by day', ['Area', ...days.map(d => date(d, {weekday: 'short', day: 'numeric'}))], ahead.map(a => [`${esc(a.name)}<br><span class="small">${esc(a.ahead!.point)}</span>`,
    ...days.map(d => { const x = a.ahead!.days.find(y => y.date === d); return x ? `${x.sea_ft}&nbsp;ft<br>${x.wind_kt}&nbsp;kt` : none; })])) : '<p>No complete forecast was saved with this report.</p>';
  const light = ahead.map(a => { const w = a.ahead!.lightest; return `<li><strong>${esc(a.name)}:</strong> ${weekday(w.date)}, ${clock(w.from)} to ${clock(w.to)}, with wind up to ${w.wind_kt} kt and seas up to ${w.sea_ft} ft.</li>`; }).join('');
  const alerts = r.areas.map(a => `<li><strong>${esc(a.name)}:</strong> ${esc(alertLine(a))}</li>`).join('');
  const content = `<p class="small"><a href="${WEEKLY}">Weekly ocean report</a> · Made <time datetime="${esc(r.generated_at)}">${when(r.generated_at)}</time> Pacific</p>
<h1>${esc(heading)}</h1>
<ul>${lead.map(s => `<li><strong>${esc(s)}</strong></li>`).join('')}</ul>${NOTE}
<p><a class="button" href="/?view=places">Check your port today</a></p>
<h2>How rough was the California coast last week?</h2>
<p><img src="${path}/waves.svg" width="640" height="298" loading="lazy" style="max-width:100%;height:auto" alt="${esc(chartAlt(r, 'waves'))}"></p>
${past}
<h2>How warm is the water?</h2>
<p><img src="${path}/water.svg" width="640" height="298" loading="lazy" style="max-width:100%;height:auto" alt="${esc(chartAlt(r, 'water'))}"></p>
<p class="small">“Normal” is the buoy’s median for the month. We hold that history for the Central area only, and some years are missing from it.</p>
<h2>What is the forecast through ${short(r.ahead_to)}?</h2>
<p>Highest seas and wind from 6 a.m. to 6 p.m., the higher of the NOAA and ECMWF models, from the runs saved with this report. It is not updated: open the planner for today’s forecast.</p>
${next}
${light ? `<h3>Lightest four hours in each area</h3><ul>${light}</ul>` : ''}
<h2>What does this mean for anglers?</h2>${meaning(r).map(s => `<p>${esc(s)}</p>`).join('')}
<h2>Which marine alerts were out last week?</h2><ul>${alerts}</ul>
<p class="small">From one check a day of the marine zones on each area’s part of the coast, so a short alert can be missed. A date shows an alert issued last week for a later day. Beach alerts are not included. Season and closure changes are on the <a href="https://wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason" rel="noopener">CDFW in-season page</a>.</p>
<h2>Sources and method</h2>
<p>Readings are hourly means from <a href="https://www.ndbc.noaa.gov/" rel="noopener">NOAA National Data Buoy Center</a> buoys. One buoy stands for each area, so conditions elsewhere in it can differ. Forecast figures are the higher of NOAA (GFS and GFS-Wave) and ECMWF. Wave heights are significant wave height, so single waves can be higher. The lightest hours are the best of three blocks a day (6 to 10, 10 to 2 and 2 to 6), picked with our <a href="/methodology">comfort score</a>. Alerts are from the <a href="https://www.weather.gov/marine/" rel="noopener">National Weather Service</a>. A buoy with readings in under 70% of the week’s hours is left out. Where any hours are missing, the page gives the count, and the real peak may be higher.</p>
<p>To cite this page: SkipperCast, “${esc(heading)}”, ${esc(origin + path)}. <a href="${WEEKLY_FEED}">Weekly RSS feed</a> · <a href="/coverage">Coverage</a></p>`;
  return {path, title: `${heading} · SkipperCast`, heading, description, content, data: `<script type="application/ld+json">${JSON.stringify({'@context': 'https://schema.org', '@type': 'Article', headline: heading, description, url: origin + path,
    datePublished: r.generated_at, dateModified: r.generated_at, inLanguage: 'en', image: 'https://skippercast.com/skippercast-preview.jpg', author: {'@type': 'Organization', name: 'SkipperCast', url: 'https://skippercast.com/'}, publisher: {'@type': 'Organization', name: 'SkipperCast', url: 'https://skippercast.com/'}}).replaceAll('<', '\\u003c')}</script>`};
}

export function weeklyIndex(): WeeklyPage {
  const latest = REPORTS[0]!, heading = 'Weekly California ocean report';
  return {path: WEEKLY, title: `${heading} for anglers · SkipperCast`, heading, data: '', description: 'A dated weekly summary of waves, wind and water temperature along the California coast, from NOAA buoys and forecasts. Every past report stays online.',
    content: `<h1>${heading}</h1><h2>What happened on the California coast last week?</h2><p>The latest report covers ${span(latest)}.</p><ul>${highlights(latest).map(s => `<li>${esc(s)}</li>`).join('')}</ul>
<p><a class="button" href="${WEEKLY}/${latest.week}">Read the full report</a></p>${NOTE}<h2>All reports</h2><ul>${REPORTS.map(r => `<li><a href="${WEEKLY}/${r.week}">${span(r)}</a></li>`).join('')}</ul>
<p class="small">Sources: NOAA National Data Buoy Center, NOAA GFS and GFS-Wave, ECMWF and the National Weather Service. <a href="${WEEKLY_FEED}">RSS feed</a> · <a href="/methodology">Methods</a> · <a href="/coverage">Coverage</a></p>`};
}
export const weeklyRss = (origin: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>SkipperCast weekly California ocean report</title><link>${origin}${WEEKLY}</link><atom:link href="${origin}${WEEKLY_FEED}" rel="self" type="application/rss+xml"/><description>Waves, wind and water temperature along the California coast. Not a safety assessment.</description><language>en-us</language>${
  REPORTS.slice(0, 20).map(r => `<item><title>${esc(`California ocean report: ${span(r)}`)}</title><link>${origin}${WEEKLY}/${r.week}</link><guid isPermaLink="true">${origin}${WEEKLY}/${r.week}</guid><pubDate>${new Date(r.generated_at).toUTCString()}</pubDate><description>${esc(highlights(r).join(' '))}</description></item>`).join('')}</channel></rss>`;

/** The page in the readable shell; null when the shell lost its slot. These pages sit below the top level, so relative shell links become absolute. */
export function weeklyHtml(page: WeeklyPage, template: string, origin: string): string | null {
  if (template.split('<!--COAST_REPORT-->').length !== 2) return null;
  const url = origin + page.path, head = `<title>${esc(page.title)}</title><meta name="description" content="${esc(page.description)}"><link rel="canonical" href="${esc(url)}">` + publicPageTags(url, page.title, page.heading, page.description) + page.data;
  return template.replace('<meta name="robots" content="noindex">', '').replace(/\b(href|src)="(?![/#]|[a-z]+:)(?:\.\/)?/g, '$1="/')
    .replace(/<title>[^<]*<\/title>/, () => head).replace('<!--COAST_REPORT-->', () => page.content);
}
