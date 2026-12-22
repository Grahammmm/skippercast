// AGE-3645: the conditions widget other sites embed (docs/widget.md). GET /widget/<port-id> answers one small,
// self-contained HTML document with no script, font, image, cookie or third-party request. It shows the port page's own
// reads (server/advisor/pages/port-weather.ts), so a stale or missing source is a labelled gap here too, never calm water.
import {getTimes} from 'suncalc';
import {compass, forecastPointsMatch, readHour} from './advisor/answers/conditions.ts';
import {forecastClock} from './advisor/answers/forecast-clock.ts';
import {localDate} from './advisor/answers/time.ts';
import {intelligenceFeed, feedReader} from './advisor/data/feeds.ts';
import {regionConfig} from './advisor/data/regions.ts';
import {PORT_IDS, portForecastPoint, portName, portPlace, portRegion} from './advisor/links.ts';
import type {PageDeps} from './advisor/pages/data.ts';
import {marineForecastURL} from './advisor/pages/port-plan.ts';
import {alertOrder, combinedSeas, portWeather} from './advisor/pages/port-weather.ts';
import {html, raw} from './advisor/pages/render.ts';
import type {Html} from './advisor/pages/render.ts';

export const WIDGET_SIZES = ['compact', 'wide'] as const;
export const WIDGET_THEMES = ['auto', 'light', 'dark'] as const;
export type WidgetSize = typeof WIDGET_SIZES[number];
export type WidgetTheme = typeof WIDGET_THEMES[number];
export interface WidgetLook {size: WidgetSize; theme: WidgetTheme}
/** Seconds an edge copy may be reused, and the longest an open widget waits before it loads a new one. */
export const WIDGET_MAX_AGE = 300;
/** The longest an open copy that could not refresh stays readable, in seconds. A data deadline covers it sooner (`timed`). */
export const WIDGET_EXPIRES = 900;
/** A copy whose deadline has already passed is covered at once and tries again after this many seconds. */
export const WIDGET_RETRY = 30;
export const DISCLAIMER = 'Forecast data, not a safety assessment.';
const ORIGIN = 'https://skippercast.com', HOUR = 3600000;

/** An unknown value falls back to the default, so a mistyped embed still shows conditions. */
export function widgetLook(search: URLSearchParams): WidgetLook {
  const pick = <T extends string>(all: readonly T[], name: string): T => all.find(v => v === search.get(name)) ?? all[0]!;
  return {size: pick(WIDGET_SIZES, 'size'), theme: pick(WIDGET_THEMES, 'theme')};
}
export const widgetExists = (port: string): boolean => PORT_IDS.has(port) && Boolean(regionConfig(portRegion(port)));

/** The port's page while public pages are on, else the map at that port (/ports/* answers 404 while they are off). */
export function widgetTarget(port: string, publicPages: boolean): string {
  if (publicPages) return `${ORIGIN}/ports/${port}`;
  return `${ORIGIN}/map?${new URLSearchParams({region: portRegion(port)!, port, view: `${portPlace(port)!.join(',')},12`})}`;
}

/** `old` says which run is past its limit, in the warning colour. */
interface Row {label: string; value: string | null; missing: string; note: string; old?: string}
export interface WidgetData {name: string; at: string; rows: Row[]; alert: Html;
  /** When a shared copy stops being handed out. */ expiresAt: number;
  /** When something shown stops being true: the forecast hour, a tide turn or a source or alert limit. */ deadline: number}

export async function widgetData(port: string, deps: PageDeps = {}): Promise<WidgetData> {
  const now = (deps.clock ?? Date.now)(), region = regionConfig(portRegion(port))!, timeZone = region.timezone;
  // One read per feed: the outlook and the current hour share it.
  const read = feedReader(deps), held = new Map<string, Promise<unknown>>();
  const once = (url: string) => { const known = held.get(url) ?? read(url); held.set(url, known); return known; };
  const date = localDate(now, timeZone);
  const [weather, intel] = await Promise.all([portWeather(region, port, date, now, {...deps, feeds: once}), intelligenceFeed(region, once as typeof read)]);

  const clock = new Intl.DateTimeFormat('en-US', {hour: 'numeric', minute: '2-digit', timeZone});
  const hourOf = new Intl.DateTimeFormat('en-US', {hour: 'numeric', timeZone});
  const weekday = new Intl.DateTimeFormat('en-US', {weekday: 'short', timeZone});
  const day = (at: number, format: Intl.DateTimeFormat) => `${localDate(at, timeZone) === date ? '' : `${weekday.format(at)} `}${format.format(at)}`;

  // The current hour of the same model runs the port page reads.
  const index = (region.forecast_points ?? []).findIndex(p => p.id === portForecastPoint(port));
  const runs = forecastClock(intel, now, 'at');
  const usable = intel && index >= 0 && runs.state !== 'unusable' && forecastPointsMatch(intel, region);
  const at = Math.floor(now / HOUR) * HOUR, h = usable ? readHour(intel, index, at / 1000) : null;
  const old = runs.state === 'held';
  const basis = (model: string, lead = 'Forecast'): string => {
    const issued = intel?.forecast?.models?.[model]?.meta?.last_run_initialisation_time;
    return `${lead} for ${hourOf.format(at)}${Number.isFinite(issued) ? `, run ${day(issued * 1000, hourOf)}` : ''}`;
  };
  const OLD = 'Old forecast run';
  const from = (degrees: number | null) => degrees === null ? '' : ` from ${compass(degrees)}`;
  const wind = h && h.wind !== null && h.wind >= 0 ? `${Math.round(h.wind)} kt${from(h.wind_from)}` : null;
  const swell = h && h.swell !== null && h.swell >= 0 && h.swell_period !== null && h.swell_period > 0
    ? `${h.swell.toFixed(1)} ft at ${Math.round(h.swell_period)} s${from(h.swell_from)}` : null;

  // One swell train can be small under a big wind sea, so the combined height is always beside it, by the port page's own
  // rule: the higher of the two wave models. A gap is named, also when the swell itself is missing.
  // An old ECMWF run still counts, because it can only add height, so its age is said wherever it was compared.
  const sea = h && combinedSeas(h), second = h && h.other_sea !== null && h.other_sea >= 0 ? h.other_sea : null, oldSecond = runs.stale.includes('ecmwf_wam');
  const fromSecond = sea !== null && second !== null && second > h!.sea!;
  const secondRun = fromSecond ? `ECMWF, ${oldSecond ? 'old ' : ''}run ${day(intel!.forecast.models.ecmwf_wam.meta.last_run_initialisation_time * 1000, hourOf)}` : '';
  const seas = sea === null ? 'No combined seas reading. ' : `Combined seas ${sea.toFixed(1)} ft, ${second === null ? 'from one model only'
    : fromSecond ? `higher of two models${oldSecond ? '' : `: ${secondRun}`}`
    : `higher of two models${oldSecond ? ', the other from an old run' : ''}`}. `;

  const turn = (type: 'H' | 'L') => weather.turns.find(([s, kind, height]) => kind === type && s * 1000 > now && s * 1000 < now + 26 * HOUR && Number.isFinite(height));
  const next = [turn('H'), turn('L')].filter(t => t !== undefined).sort((a, b) => a[0] - b[0]);
  const tide = next.length === 2 ? next.map(([s, kind, height]) => `${kind === 'H' ? 'High' : 'Low'} ${day(s * 1000, clock)} (${height.toFixed(1)}\u00a0ft)`).join(', ') : null;
  const {water, stations} = weather;

  const window = calmerWindow(weather, port, date);
  const rows: Row[] = [
    {label: 'Wind', value: wind, missing: 'No current forecast', note: wind ? basis('gfs_global') : '', old: old && wind !== null ? OLD : ''},
    {label: 'Swell', value: swell, missing: 'No current forecast', note: swell || sea !== null ? `${seas}${basis('ncep_gfswave016', fromSecond ? 'NOAA forecast' : undefined)}` : '',
      old: [old && (swell !== null || sea !== null) && OLD, oldSecond && fromSecond && `Seas: ${secondRun}`].filter(Boolean).join('. ')},
    {label: 'Next tides', value: tide, missing: 'No current prediction', note: tide ? `NOAA prediction, ${stations?.tide_name ?? stations?.tide}` : ''},
    {label: 'Water', value: water ? `${water.value} °F` : null, missing: 'No recent reading',
      note: water ? `${water.name || 'NOAA buoy'} (${water.id}), ${day(water.at, clock)}` : stations?.nearshore_buoy ? `NOAA buoy ${stations.nearshore_buoy}` : ''},
    {label: 'Easier boat ride', missing: 'Can’t tell yet', note: 'Daylight outlook for a midsize boat', value: window === null ? null
      : window === 'none' ? 'None clear in the next 3 days'
      : 'from' in window ? `Today, ${hourOf.format(window.from)}–${hourOf.format(window.to)}`
      : new Intl.DateTimeFormat('en-US', {weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC'}).format(new Date(`${window.date}T12:00:00Z`))},
  ];

  const nws = html`<a href="${marineForecastURL(weather.forecastZone)}" target="_blank" rel="noopener">NWS marine forecast</a>`;
  const names = (list: readonly {event: string}[]) => [...new Set(list.map(a => a.event))];
  const brief = (events: string[]) => `${events.slice(0, 2).join(', ')}${events.length > 2 ? ` and ${events.length - 2} more` : ''}`;
  const active = names(weather.warnings.filter(w => w.expiredAt === null)), lapsed = names(weather.warnings.filter(w => w.expiredAt !== null));
  // A gale that starts tonight is not "none listed". Every later alert is named with its first start, the most serious first,
  // so a small craft advisory that starts sooner never hides it.
  const upcoming = names([...weather.later].sort((a, b) => alertOrder(a.event) - alertOrder(b.event) || a.start - b.start)).filter(event => !active.includes(event))
    .map(event => ({event, start: Math.min(...weather.later.filter(a => a.event === event).map(a => a.start))}));
  const none = !active.length && !upcoming.length && !lapsed.length;
  const lines = [
    active.length ? html`<strong>${brief(active)}</strong> in effect or expected. ` : '',
    ...upcoming.map(({event, start}) => html`<strong>${event}</strong> from ${day(start, clock)}. `),
    lapsed.length ? html`<strong>${brief(lapsed)}</strong> was in the last bulletin, now expired. Check for an update. ` : '',
    !none ? '' : weather.checkedAt ? html`No marine alerts listed at ${day(Date.parse(weather.checkedAt), clock)}. ` : 'Marine alerts could not be checked. ',
  ];
  const quiet = weather.checkedAt !== null && none;
  const alert = html`<p class="${quiet ? 'alert' : 'alert on'}">${lines}${nws}</p><p class="alert">Beach and coastal flood alerts are separate.</p>`;
  const stamp = new Intl.DateTimeFormat('en-US', {weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone, timeZoneName: 'short'});
  const deadline = Math.min(at + HOUR, weather.validUntil, next[0] ? next[0][0] * 1000 : Infinity);
  return {name: portName(port)!, at: stamp.format(now), rows, alert, deadline, expiresAt: Math.min(now + WIDGET_MAX_AGE * 1000, deadline)};
}

/** The port page's own rule for a clear window: a fully rated daylight block with no rough, bar or visibility flag that day. */
export function calmerWindow(weather: Pick<Awaited<ReturnType<typeof portWeather>>, 'now' | 'feels' | 'remaining' | 'coming' | 'barAt' | 'visibilityAt'>, port: string, date: string): {from: number; to: number} | {date: string} | 'none' | null {
  const {now, feels, remaining, coming} = weather, [lat, lng] = portPlace(port)!;
  const {sunrise, sunset} = getTimes(new Date(`${date}T20:00:00Z`), lat, lng);
  const start = Math.max(now, sunrise?.getTime() ?? NaN), end = sunset?.getTime() ?? NaN;
  if ((feels === 'nice' || feels === 'bumpy') && weather.barAt === undefined && weather.visibilityAt === undefined) {
    const block = remaining.find(b => b.ride === 'nice' && b.from > now && b.from >= start && b.to < end);
    if (block) return {from: block.from, to: block.to + 1};
  }
  const later = coming.find(d => d.ride === 'nice' && d.barAt === undefined && d.visibilityAt === undefined);
  if (later) return {date: later.date};
  return coming.some(d => d.ride === 'unknown') || (remaining.length > 0 && feels === 'unknown') ? null : 'none';
}

// The site's own colours (web/tokens.css; tests/test_widget.mjs compares them) in one inline sheet the policy allows by hash.
const LIGHT = '--bg:#f4f8f9;--panel:#ffffff;--line:#cfdbe2;--text:#0b2530;--muted:#4a6373;--mint:#087354;--blue:#0b5ea8;--amber:#8a5a00;color-scheme:light';
const DARK = '--bg:#07131d;--panel:#0e1d2b;--line:#223849;--text:#e6eff4;--muted:#8ba5b7;--mint:#69e0bc;--blue:#73bfff;--amber:#eabd76;color-scheme:dark';
/** The sheet of a copy that covers itself after `cover` seconds. */
export const widgetCss = (cover: number): string => `:root{${DARK}}
@media (prefers-color-scheme:light){.auto{${LIGHT}}}
.light{${LIGHT}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.35 "DM Sans",system-ui,sans-serif}
main{position:relative;padding:12px 14px;border:1px solid var(--line);background:var(--panel);min-height:100vh}
h1{margin:0;font-size:16px;line-height:1.25}
p,dl,dd{margin:0}
a{color:var(--blue)}
a:focus-visible{outline:2px solid var(--mint);outline-offset:2px}
small,dt,.alert,.foot{color:var(--muted);font-size:12px}
small{display:block}
.alert{margin-top:6px}
.on{padding-left:8px;border-left:3px solid var(--amber);color:var(--text)}
dl{margin:8px 0}
dl div{padding:5px 0;border-top:1px solid var(--line)}
dd{font-weight:600}
dd small{font-weight:400}
.gap{color:var(--muted);font-weight:400}
.old{color:var(--amber)}
.foot b a{display:inline-block;padding:4px 0;font-size:13px}
@media (min-width:560px){.wide dl{display:grid;grid-template-columns:repeat(5,1fr);gap:0 12px}}
@media (min-width:300px) and (max-width:559px){.wide dl{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}}
.expired{position:absolute;inset:0;display:grid;place-content:center;padding:16px;background:var(--panel);text-align:center;visibility:hidden;animation:expire 0s ${cover}s forwards}
@keyframes expire{to{visibility:visible}}`;
export const WIDGET_CSS = widgetCss(WIDGET_EXPIRES);
const refreshTag = (seconds: number): string => `<meta http-equiv="refresh" content="${seconds}">`;

/**
 * A page as it is handed to one visitor `left` ms before its deadline, with the sheet it now carries. The cover appears at
 * the deadline and the reload follows a second later, when the server has the next hour. A document cannot tell how old it
 * is, so this runs for every answer, edge copies included, and the answer is never stored by a browser.
 */
export function timed(page: string, left: number): {body: string; css: string} {
  if (!Number.isFinite(left)) left = 0;   // an unreadable deadline has passed
  const cover = Math.min(WIDGET_EXPIRES, Math.max(0, Math.floor(left / 1000))), css = widgetCss(cover);
  const refresh = left > 0 ? Math.min(WIDGET_MAX_AGE, cover + 1) : WIDGET_RETRY;
  return {css, body: page.replace(WIDGET_CSS, () => css).replace(refreshTag(WIDGET_MAX_AGE), refreshTag(refresh))};
}

function page(look: WidgetLook, title: string, body: Html): string {
  return html`<!doctype html>
<html lang="en" class="${look.theme} ${look.size}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
${raw(refreshTag(WIDGET_MAX_AGE))}
<title>${title}</title>
<style>${raw(WIDGET_CSS)}</style>
</head>
<body><main>
${body}
</main></body>
</html>
`.value;
}
const credit = (href: string) => html`<b><a class="credit" href="${href}" target="_blank" rel="noopener">Conditions by SkipperCast</a></b>`;

export function widgetPage(data: WidgetData, look: WidgetLook, href: string): string {
  return page(look, `${data.name} conditions`, html`<h1>${data.name} conditions</h1>
<small>Updated ${data.at}</small>
${data.alert}
<dl>${data.rows.map(r => html`<div><dt>${r.label}</dt><dd>${r.value ?? html`<span class="gap">${r.missing}</span>`}${r.old ? html`<small class="old">${r.old}</small>` : ''}${r.note ? html`<small>${r.note}</small>` : ''}</dd></div>`)}</dl>
<p class="foot">${DISCLAIMER}<br>${credit(href)}</p>
<p class="expired">This copy is out of date. Reload the page for current conditions.${credit(href)}</p>`);
}

/** An unknown place, a busy moment or a failed read: a plain card, never a blank frame or old numbers. */
export const widgetNotice = (look: WidgetLook, title: string, text: string): string =>
  page(look, title, html`<h1>${title}</h1>\n<p class="alert">${text}</p>\n<p class="foot">${credit(`${ORIGIN}/`)}</p>`);
