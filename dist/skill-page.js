// Public forecast skill scorecard (dist/skill.html). The publisher script
// (scripts/publish_forecast_skill.py) writes data/forecast-skill.json: per active port and buoy, how often each
// forecast was within a stated tolerance of what the buoy then read, over a named rolling window, with its sample
// size. Like the status page, this only reads the published file in the visitor's browser: no polling, no second
// source. A figure is never shown without its sample size and window, or when the sample is below the minimum.
import {publicPageText, readPublicPageLanguage} from './public-page-language.js';
import {pageReader} from './public-page-data.js';
const t = (id, lang, vars) => publicPageText('skill.' + id, lang, vars);
export const WINDOWS = Object.freeze([7, 30]);
export const LEADS = Object.freeze({24: t('lead.24'), 48: t('lead.48'), 72: t('lead.72')});
export const VARIABLES = Object.freeze({wind_speed_10m: t('variable.wind_speed_10m'), wave_height: t('variable.wave_height')});
const FUTURE_TOLERANCE = 10 * 60_000;   // as dist/status-page.js: a stamp further ahead than this is a clock or stamp error
const MAX_AGE = 14 * 86_400_000; // Matches the map's forecast-skill freshness limit.

const text = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const clock = value => (typeof value === 'string' && /(Z|[+-]\d\d:?\d\d)$/.test(value) ? Date.parse(value) : NaN);
const whole = value => Number.isInteger(value) && value >= 0;
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Whole percent that never rounds a miss up to 100% or a hit down to 0%. */
export const percent = (within, n) => (within === n ? 100 : within === 0 ? 0 : Math.min(99, Math.max(1, Math.round(100 * within / n))));

const validRow = r => object(r) && typeof r.port === 'string' && typeof r.station === 'string' && Object.hasOwn(VARIABLES, r.variable) && Object.hasOwn(LEADS, r.lead_hours) &&
  WINDOWS.includes(r.window_days) && whole(r.n) && (r.within === null || (whole(r.within) && r.within <= r.n)) && typeof r.tolerance === 'string' && typeof r.enough === 'boolean';

// Older rows can omit distinct counts. A supplied count must be usable and meet any declared minimum.
const meetsSupport = (row, minima) => ['valid_times', 'days', 'runs'].every(key => {
  if (!Object.hasOwn(row, key)) return true;
  const count = row[key], minimum = minima[key];
  return Number.isSafeInteger(count) && count >= 0 &&
    (!Object.hasOwn(minima, key) || (Number.isSafeInteger(minimum) && minimum > 0 && count >= minimum));
});

/**
 * What the page may show, or null when the file or the region list cannot be trusted.
 * Ports missing from the region list and rows that do not read are left out and counted.
 */
export function readScorecard(file, index, now = Date.now()) {
  if (!object(file) || file.schema_version !== 1 || !Array.isArray(file.ports) || !Array.isArray(file.scores) || !object(file.minimum)) return null;
  const minimum = file.minimum.valid_times, generated = clock(file.generated_at);
  if (!whole(minimum) || minimum < 1 || !Number.isFinite(generated) || !Array.isArray(index?.regions)) return null;
  const known = new Set(index.regions.map(r => r?.id));
  const ports = file.ports.filter(p => object(p) && typeof p.id === 'string' && typeof p.name === 'string' && known.has(p.id));
  const valid = file.scores.filter(validRow);
  return {minimum, supportMinima: file.minimum, generated, future: generated - now > FUTURE_TOLERANCE, now, skippedPorts: file.ports.length - ports.length, skippedRows: file.scores.length - valid.length,
    ports: ports.map(p => ({id: p.id, name: p.name, stations: (Array.isArray(p.stations) ? p.stations : []).filter(s => object(s) && typeof s.id === 'string')
      .map(s => ({id: s.id, name: typeof s.name === 'string' ? s.name : s.id, rows: valid.filter(r => r.port === p.id && r.station === s.id)}))}))};
}

/** One table cell: the hit rate with its sample size and window, or "not enough data yet" and no percentage. */
export function cell(row, minimum, window, lang = 'en', supportMinima = {valid_times: minimum}) {
  const label = t('window', lang, {days: window});
  if (!row || !row.enough || row.within === null || row.n < minimum || !meetsSupport(row, supportMinima)) return `<td class="skill-none">${text(t('notEnough', lang))} <small>(${text(row ? t('checked', lang, {n: row.n, window: label}) : label)})</small></td>`;
  return `<td><strong>${percent(row.within, row.n)}%</strong> <small>(${text(t('hits', lang, {within: row.within, n: row.n, window: label}))})</small></td>`;
}

/** The HTML of the scorecard: one table per buoy of each port, one row per variable and lead time. */
export function renderScorecard(card, lang = 'en', {snapshot = false} = {}) {
  const stamp = card.future ? text(t('future', lang))
    : `${text(t('published', lang))} <time datetime="${text(new Date(card.generated).toISOString())}">${text(new Date(card.generated).toISOString().slice(0, 16).replace('T', ' '))} UTC</time>.`;
  const formatTime = ms => new Date(ms).toISOString().replace('T', ' ').replace(lang === 'en' ? /\.\d{3}Z$/ : /\.000Z$/, ' UTC').replace(/Z$/, ' UTC');
  const context = card.future ? '' : `<p>${text(t('anchored', lang))}</p>${!snapshot && card.now - card.generated > MAX_AGE ? `<p role="status"><strong>${text(t('stale', lang))}</strong></p>` : ''}`
    + WINDOWS.map(days => `<p>${text(t('bounds', lang, {days, start: formatTime(card.generated - days * 86_400_000), end: formatTime(card.generated)}))}</p>`).join('');
  const skipped = [card.skippedPorts && t('skippedPorts', lang, {n: card.skippedPorts}), card.skippedRows && t('skippedRows', lang, {n: card.skippedRows})].filter(Boolean);
  const body = card.ports.map(port => `<h2>${text(port.name)}</h2>\n${port.stations.map(station => {
    const find = (variable, lead, window) => station.rows.find(r => r.variable === variable && Number(r.lead_hours) === Number(lead) && r.window_days === window);
    const rows = Object.keys(VARIABLES).flatMap(variable => Object.keys(LEADS).filter(lead => WINDOWS.some(w => find(variable, lead, w))).map(lead => {
      const tolerance = (find(variable, lead, 7) || find(variable, lead, 30)).tolerance, id = 'tolerance.' + variable;
      // Only translate known publisher wording; never substitute a threshold the feed did not send.
      return `<tr><th scope="row">${text(t('variable.' + variable, lang))}</th><td>${text(t('lead.' + lead, lang))}</td><td>${text(tolerance === t(id) ? t(id, lang) : tolerance)}</td>${WINDOWS.map(w => cell(find(variable, lead, w), card.minimum, w, lang, card.supportMinima)).join('')}</tr>`;
    }));
    return `<h3>${text(station.name)} <small>(${text(t('buoy', lang, {id: station.id}))})</small></h3>\n${rows.length ? `<table class="evidence-table skill-table"><thead><tr>${['forecast', 'lead', 'tolerance', 'week', 'month'].map(key => `<th scope="col">${text(t('column.' + key, lang))}</th>`).join('')}</tr></thead><tbody>\n${rows.join('\n')}\n</tbody></table>` : `<p>${text(t('noScores', lang))}</p>`}`;
  }).join('\n') || `<p>${text(t('noBuoy', lang))}</p>`}`).join('\n');
  return `<p>${stamp}</p>${context}${skipped.length ? `<p>${text(skipped.join('; '))}.</p>` : ''}\n${body || `<p>${text(t('noRecord', lang))}</p>`}`;
}

const unreadable = lang => `<p>${text(t('unreadable', lang))}</p>`;
export const UNREADABLE = unreadable('en');

async function main() {
  const lang = await readPublicPageLanguage(document, 'skill');
  document.getElementById('skill-rows').querySelector?.('[data-i18n="skill.loading"]')?.removeAttribute('hidden');
  const load = pageReader();
  const [file, index] = await Promise.all([load('/data/forecast-skill.json'), load('/regions/index.json')]);
  const card = readScorecard(file, index, Date.now());
  document.getElementById('skill-rows').innerHTML = card ? renderScorecard(card, lang) : unreadable(lang);
}

if (typeof document !== 'undefined' && document.getElementById('skill-rows')) main();
