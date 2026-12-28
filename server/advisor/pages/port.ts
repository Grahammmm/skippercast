// GET /ports/<port-id> (docs/plans/text-advisor/08-website.md § Public pages;
// WH-4, TA-W1): fishing-window conditions and a species-only summary of
// published, verified first-party reports. No stored Advisor prose, landing
// feed catches, boat identity or trip details. Only the annual CDFW area
// summary has numbers kept, separate from all recent reports.
import ports from '../../../catalog/home-ports.json' with {type: 'json'};
import coasts from '../../../catalog/coasts.json' with {type: 'json'};
import speciesPages from '../../../catalog/advisor/species-pages.json' with {type: 'json'};
import aliases from '../../../catalog/advisor/port-aliases.json' with {type: 'json'};
import {getTimes} from 'suncalc';

import {seasonOpen} from '../answers/reports.ts';
import {publicPagesSettings} from '../../pages-settings.ts';
import {feedReader} from '../data/feeds.ts';
import {portWeather} from './port-weather.ts';
import {marineForecastURL, portPlan} from './port-plan.ts';
import {portRatings} from './port-ratings.ts';
import {portChart} from './port-chart.ts';
import {PORT_PLAN_COPY} from '../../../web/advisor/port-plan-copy.ts';
import {ndbcStationURL, tidePredictionURL} from '../../../web/station-label.ts';
import {portHighlights} from './port-highlights.ts';
import {targetSpecies} from '../answers/confidence.ts';
import {jurisdictionFor, regionConfig} from '../data/regions.ts';
import {rulesFor, type RuleRow} from '../data/records.ts';
import {isStale, ruleKeys} from '../answers/rules.ts';
import {silentOn} from '../score/legal.ts';
import {addDays, localDate, realDate} from '../answers/time.ts';
import {portName, portRegion, PORT_IDS} from '../links.ts';
import {questionsBlock, questionsFor} from './questions.ts';
import {html, layout, copyFor, nextPageHour, brandTitle} from './render.ts';
import {PAGE_CATCH_DAYS, pageCatches} from './public-catches.ts';
import type {SiteSettings} from './render.ts';
import {ruleReviewDate, type PageDeps} from './data.ts';
import type {PageCopy, PageLanguage, RuleState} from '../../../web/advisor/copy.ts';
import type {Env} from '../../env.ts';
import {partnerCards, partnerReports} from '../../partner-reports.ts';

export const PORT_REPORT_DAYS = PAGE_CATCH_DAYS;
export const PORT_MAX_AGE = 300;          // 08: edge 5 min
const PAGES = speciesPages.species as Record<string, {names: {en: string; es: string}}>;
const COASTS = coasts.regions as {id: string; name: string; packages: string[]; targets: string[]}[];

/** The ports a page exists for: catalog ports whose region manifest is built (draft regions are not). */
export const portExists = (id: string): boolean => PORT_IDS.has(id) && Boolean(regionConfig(portRegion(id)));
/** Ports of active regions. */
export const activePortIds = (): string[] => ports.ports.filter(p => regionConfig(p.region)?.status === 'active').map(p => p.id);

// The ports whose pages passed the page check and the fact check (AGE-8471). A map region that turns active releases its
// map, not its port pages: a port joins this list only when its own page has passed.
const LAUNCH_PORTS = new Set(['morro-bay', 'port-san-luis', 'monterey', 'santa-cruz', 'pillar-point', 'bodega-bay']);
export const launchablePort = (id: string): boolean =>
  LAUNCH_PORTS.has(id) && ['active', 'preview'].includes(regionConfig(portRegion(id))?.status ?? '');

// This forecast point lies west of Point Santa Cruz, outside the bay. The map's name for it is part of a pinned map
// release (release/rebuild-a checks home-ports.json by hash), so the page corrects it here until that release is rebuilt.
const POINT_NAMES: Record<string, string> = {'Santa Cruz outer bay': 'Santa Cruz outer coast'};

const hasFreshForecast = (weather: Awaited<ReturnType<typeof portWeather>>): boolean =>
  weather.modelState === 'fresh' && weather.blocks.some(block => block.day);

/** Use the same point, local date and forecast rule as the page, not just the region status. */
export async function indexablePortIds(deps: PageDeps): Promise<string[]> {
  const now = (deps.clock ?? Date.now)(), read = feedReader(deps), feedsByUrl = new Map<string, ReturnType<typeof read>>();
  function feeds(url: string) {
    const pending = feedsByUrl.get(url) ?? read(url);
    feedsByUrl.set(url, pending);
    return pending;
  }
  const candidates = ports.ports.filter(port => launchablePort(port.id));
  const checked = await Promise.all(candidates.map(async ({id, region: regionId}) => {
    const region = regionConfig(regionId)!;
    // The station fallback supplies water display, not forecast eligibility.
    // Omit that feed role, not its URL: daily or intelligence may share it.
    const weather = await portWeather({...region, conditions_feed: undefined}, id, localDate(now, region.timezone), now, {feeds});
    return hasFreshForecast(weather) ? id : null;
  }));
  return checked.filter(id => id !== null);
}

/** The three nearest other ports (straight-line, by catalog match point) so every port page is linked from its neighbours. */
export function nearbyPorts(id: string, count = 3, launched = false): {id: string; name: string}[] {
  const here = ports.ports.find(p => p.id === id);
  if (!here) return [];
  const km = (a: number[], b: number[]) => {
    const rad = Math.PI / 180, dLat = (b[0]! - a[0]!) * rad, dLon = (b[1]! - a[1]!) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0]! * rad) * Math.cos(b[0]! * rad) * Math.sin(dLon / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(h));
  };
  return ports.ports.filter(p => p.id !== id && (launched ? launchablePort(p.id) : regionConfig(p.region)?.status === 'active'))
    .map(p => ({id: p.id, name: p.name, d: km(here.match, p.match)})).sort((a, b) => a.d - b.d || a.id.localeCompare(b.id))
    .slice(0, count).map(({id: other, name}) => ({id: other, name}));
}

/** Only whole aliases identifying exactly one existing port are redirectable. */
export function portPageKey(segment: string): string | null {
  const name = segment.trim().toLowerCase();
  if (!name || name.length > 200) return null;
  const matches = ports.ports.filter(p => [p.id, ...(aliases.ports as Record<string, {aliases: string[]; landing_names: string[]}>)[p.id]?.aliases ?? [],
    ...(aliases.ports as Record<string, {aliases: string[]; landing_names: string[]}>)[p.id]?.landing_names ?? []].some(v => v.toLowerCase() === name));
  return matches.length === 1 && portExists(matches[0]!.id) ? matches[0]!.id : null;
}

/** The coastal-directory targets for a region (catalog/coasts.json), else the region's own species list. */
export function regionTargets(regionId: string): string[] {
  return COASTS.find(c => c.packages.includes(regionId))?.targets ?? regionConfig(regionId)?.species ?? [];
}
/** The species-page keys a region's targets cover, in target order ('reef' is lingcod and rockfish). */
export function portSpeciesKeys(regionId: string): string[] {
  const out: string[] = [];
  for (const target of regionTargets(regionId)) for (const key of targetSpecies(target)) if (PAGES[key] && !out.includes(key)) out.push(key);
  return out;
}

/** Read all season chips together. A species' own rows take precedence over
 * its parent group, independently of what else is shown at the port. */
export async function portSeasons(db: D1Database, region: string, targets: string[], date: string, now: number): Promise<RuleState[]> {
  const sets = targets.map(ruleKeys);
  const keys = [...new Set(sets.flatMap(({species, group}) => [...species, ...group]))];
  // A later season's row says nothing before it opens; with it here the chip read "unknown" while the current season ran.
  const rows = (await rulesFor(db, {keys, region, jurisdiction: jurisdictionFor(region)})).filter(row => !silentOn(row, date));
  return sets.map(({species, group}) => {
    const own = rows.filter(row => species.includes(row.species_key));
    return ruleState(own.length ? own : rows.filter(row => group.includes(row.species_key)), date, now);
  });
}

function ruleState(applicable: RuleRow[], date: string, now: number): RuleState {
  if (!applicable.length) return 'unknown';
  if (applicable.some(r => isStale(r, date) || !ruleReviewDate(r, date, now) || !realDate(r.review_due))) return 'review';
  const seasons = new Set(applicable.map(row => {
    if (row.bag_limit === 0) return false;
    const {season_open: open, season_close: close} = row;
    if (!open || !close || open.length !== close.length) return null;
    const annual = open.length === 5;
    const valid = (d: string) => realDate(annual ? `${date.slice(0, 4)}-${d}` : d);
    if (!valid(open) || !valid(close) || (!annual && open > close)) return null;
    return seasonOpen(row, date);
  }));
  if (seasons.size !== 1 || seasons.has(null)) return 'unknown';
  return seasons.has(true) ? 'open' : 'closed';
}

async function recentSpecies(db: D1Database, port: string, date: string, language: PageLanguage, now: number) {
  const lines = await pageCatches(db, [port], addDays(date, 1 - PORT_REPORT_DAYS), date, now);
  const species = new Map<string, {key: string; name: string; age: number}>();
  for (const {key, age} of lines) {
    if (Object.hasOwn(PAGES, key) && !species.has(key)) species.set(key, {key, name: PAGES[key]!.names[language], age});
  }
  return [...species.values()];
}

const VERDICT = {nice: 'go', bumpy: 'maybe', rough: 'skip', unknown: 'unknown'} as const;
const dayVerdict = (ride: keyof typeof VERDICT, visibilityAt?: number) =>
  ride === 'nice' && visibilityAt !== undefined ? 'maybe' : VERDICT[ride];
export const rangeLabel = (range: [number, number] | undefined | null) =>
  range && range[0] >= 0 ? range[0] === range[1] ? String(range[0]) : range.join('–') : null;

function advisoryLead(weather: Awaited<ReturnType<typeof portWeather>>, t: PageCopy['portAdvisory'], list: Intl.ListFormat, earlier: boolean) {
  const alerts = new Map<string, Set<string>>();
  for (const {event, zone, expiredAt} of weather.warnings) {
    if ((expiredAt !== null) !== earlier) continue;
    // Never turn an unfamiliar alert or a watch into a warning.
    const name = t.events[event.trim().toLowerCase()] ?? t.other;
    const zones = alerts.get(name) ?? new Set<string>();
    zones.add(zone);
    alerts.set(name, zones);
  }
  // Mention shared waters once. Only use the whole area for an event
  // present in every checked zone alongside a more local alert.
  const groups = new Map<string, string[]>();
  const local = [...alerts.values()].some(zones => zones.size < weather.zones.length);
  for (const [name, zones] of alerts) {
    const where = local && zones.size === weather.zones.length ? t.area :
      list.format((['bay', 'coastal', 'offshore'] as const)
        .filter(kind => zones.has(weather.waters?.[kind] ?? '')).map(kind => t[kind]));
    groups.set(where, [...(groups.get(where) ?? []), name]);
  }
  const phrases = [...groups].map(([where, names]) => (list.format(names) + ' ' + where).trim());
  return phrases.length ? (earlier ? t.earlier : t.summary)(list.format(phrases)) : '';
}

/** Zero expiry keeps a noindex forecast out of both edge and browser caches. */
export async function portPage(env: Env, id: string, language: PageLanguage, settings: SiteSettings, deps: PageDeps = {}): Promise<{body: string; expiresAt: number} | null> {
  if (!portExists(id)) return null;
  const db = env.DB!, copy = copyFor(language), now = (deps.clock ?? Date.now)();
  const regionId = portRegion(id)!, region = regionConfig(regionId)!;
  const date = localDate(now, region.timezone), name = portName(id) ?? id;
  const keys = portSpeciesKeys(regionId);
  const [catches, states, weather] = await Promise.all([
    recentSpecies(db, id, date, language, now),
    portSeasons(db, regionId, keys, date, now),
    portWeather(region, id, date, now, deps),
  ]);
  const {blocks, warnings, feels, low, water, next, airF, airAt, coming, stations} = weather;
  const lang = language === 'es' ? '?lang=es' : '';
  const port = ports.ports.find(p => p.id === id)!;
  const switchedOn = publicPagesSettings(env).enabled;
  const nearby = nearbyPorts(id, 3, switchedOn);
  const faq = questionsBlock(questionsFor('ports', id, date), language);
  const advisor = 'enabled' in settings && settings.enabled === true;
  const locale = language === 'es' ? 'es-US' : 'en-US', timeZone = region.timezone;
  const time = new Intl.DateTimeFormat(locale, {hour: 'numeric', minute: '2-digit', timeZone, timeZoneName: 'short'});
  const clock = new Intl.DateTimeFormat(locale, {hour: 'numeric', minute: '2-digit', timeZone, hour12: language === 'en'});
  const hour = new Intl.DateTimeFormat(locale, {hour: 'numeric', timeZone, hour12: language === 'en'});
  const weekday = new Intl.DateTimeFormat(locale, {weekday: 'short', timeZone});
  const dayLabel = (on: string) => weekday.format(new Date(`${on}T20:00:00Z`));
  const stamp = (at: number) => `${localDate(at, timeZone)} · ${time.format(at)}`;
  const factTime = (at: number) => {
    // A spring day can be shorter than the prediction window. In fall,
    // two distinct instants can have the same Pacific wall-clock minute.
    const label = clock.format(at);
    const repeated = clock.format(at - 3600000) === label || clock.format(at + 3600000) === label;
    const zone = repeated ? time.formatToParts(at).find(part => part.type === 'timeZoneName')?.value : null;
    return label + (zone ? ' ' + zone : '') + (localDate(at, timeZone) === date ? '' : ' ' + weekday.format(at));
  };
  const {sunrise, sunset} = getTimes(new Date(`${date}T20:00:00Z`), port.match[0]!, port.match[1]!);
  const wind = rangeLabel(next?.day?.wind_kt), swell = rangeLabel(next?.day?.swell_ft), seas = rangeLabel(next?.day?.seas_ft);
  const period = next?.day?.swell_period_s;
  const facts = [sunrise && Number.isFinite(+sunrise) ? clock.format(sunrise) : null,
    low ? factTime(low.at) : null,
    airF === null ? null : `${airF} °F`, water ? `${water.value} °F` : null,
    wind ? `${wind} kt` : null, swell && period && period > 0 ? copy.swellRange(swell, period) : null];
  // Beside the swell in the same size: 0 ft of swell can sit under 10 ft of combined seas. A gap is named, never left out.
  const seasLine = next?.day ? copy.combinedSeas(seas) : null;
  const airLabel = airF === null ? '' : ` · ${factTime(airAt)}`;
  const window = next ? `${hour.format(next.from)}–${hour.format(next.to + 1)}` : null;
  const rideDetail = wind && swell && period && period > 0 && window ? copy.rideDetail(window, wind, swell, period, seas) : '';
  const title = rideDetail ? copy.portTitle(name) : copy.portGuideTitle(name);
  // Recency applies only to a report from this port and an open season for this species.
  const eligible = catches.filter(c => states[keys.indexOf(c.key)] === 'open' && c.age >= 0 && c.age < PORT_REPORT_DAYS).slice(0, 3);
  const open = [...eligible.map(c => c.key), ...keys.filter((_, i) => states[i] === 'open')];
  const target = eligible[0] ?? (open[0] ? {key: open[0], name: PAGES[open[0]]!.names[language]} : undefined);
  const scores = portRatings({id, date, sunrise, sunset, weather}, language, hour, target);
  const plan = portPlan({id, language, now, sunrise, sunset, clock, weather, open, marks: scores.marks});
  const verdict = plan?.late ? 'skip' : dayVerdict(feels, weather.visibilityAt);
  const days = [{date, verdict} as const, ...coming.map(d => ({date: d.date, verdict: dayVerdict(d.ride, d.visibilityAt)}))];
  const choppier = next?.ride === 'nice' ? weather.remaining.find(b => b.ride === 'rough' || b.ride === 'bumpy') : null;
  const missing = verdict === 'unknown' && !blocks.some(b => b.day) && weather.modelState !== 'held';
  const forecastUrl = marineForecastURL(weather.forecastZone);
  const hasHours = blocks.some(b => b.ride !== 'unknown');
  const highlights = portHighlights(id, language, advisor);
  const hasLaterDays = coming.some(d => d.ride !== 'unknown');
  const replaceToday = verdict === 'go' || verdict === 'maybe' ||
    (verdict === 'unknown' && weather.modelState === 'held');
  const tripCopy = PORT_PLAN_COPY[language];
  const hazards = [weather.barAt, ...coming.map(d => d.barAt)].filter(at => at !== undefined);
  const visibility = [weather.visibilityAt, ...coming.map(d => d.visibilityAt)].filter(at => at !== undefined);
  const list = new Intl.ListFormat(language);
  const lead = warnings.length ? [false, true].map(earlier => advisoryLead(weather, copy.portAdvisory, list, earlier)).filter(Boolean).join(' ')
    : weather.thunder ? copy.portThunder : !next ? copy.afterHours
    : plan?.late ? plan.late
    : weather.barAt !== undefined ? tripCopy.barHazard(hour.format(weather.barAt))
    : weather.visibilityAt !== undefined && feels !== 'rough' ? tripCopy.visibility(hour.format(weather.visibilityAt))
    : weather.expiredAt !== null && feels === 'unknown' ? copy.portAdvisory.stale
    : weather.modelState === 'held' && feels !== 'rough' ? copy.forecastHeld
    : choppier ? copy.bumpierBy(hour.format(choppier.from)) : copy.portFeel[feels];
  // A coastal forecast alone cannot answer for an offshore or bay alert.
  const reason = weather.expiredAt !== null
    ? html`${lead} <a href="${plan ? '#before-title' : forecastUrl}">${copy.portAdvisory.refresh}</a>`
    : missing ? html`${weather.visibilityAt !== undefined ? lead : ''} <a href="${forecastUrl}">${copy.checkForecast}</a>` : lead;
  const better = verdict === 'go' ? null : coming.find(d => d.ride === 'nice' && d.visibilityAt === undefined)
    ?? (feels === 'rough' ? coming.find(d => d.ride === 'bumpy' && d.barAt === undefined && d.visibilityAt === undefined) : null);
  const betterName = better && new Intl.DateTimeFormat(locale, {weekday: 'long', timeZone}).format(new Date(`${better.date}T20:00:00Z`));
  const anySeason = states.some(state => state === 'open' || state === 'closed');
  const reviewOnly = !anySeason && states.includes('review');
  const candidate = eligible[0];
  // The port selects a label. Without a view, every harbor in a region
  // opens at the same regional center. Use the directory's overview point.
  const mapUrl = `/map?${new URLSearchParams({region: regionId, port: id, view: `${port.match.join(',')},12`})}`;
  const betterNote = betterName ? (plan?.late || weather.visibilityAt !== undefined ? tripCopy.tryDay : copy.betterDay)(betterName)
    : hasLaterDays ? copy.noBetterDay : copy.noLaterDays;
  const good = days.find(d => d.verdict === 'go')?.date;
  const outlook = good ? tripCopy.watchNext(`${dayLabel(good)} · ${good}`) : tripCopy.watchNone;
  // Low tide, daylight and the source clocks can change between forecast hours.
  const until = Math.min(nextPageHour(now), now + PORT_MAX_AGE * 1000, weather.validUntil, low?.at ?? Infinity,
    plan?.windowStart ?? Infinity, sunset && +sunset > now ? +sunset : Infinity);
  const leadDays = switchedOn && launchablePort(id) && weather.modelState === 'fresh' && hasLaterDays && until > now;
  const calendar = new Intl.DateTimeFormat(locale, {weekday: 'short', month: 'short', day: 'numeric', timeZone});
  const nextDays = html`<section data-port-forecast class="adv-card" aria-labelledby="next-days-title">
<h2 id="next-days-title">${copy.nextDaysHeading}</h2>
${leadDays && weather.modelAge !== null ? html`<p class="adv-note">${copy.modelAge(weather.modelAge)}</p>` : ''}
${feels !== 'unknown' || hasLaterDays ? html`<ul class="adv-port-days">${days.map(d => {
    const label = leadDays ? calendar.format(new Date(`${d.date}T20:00:00Z`)) : dayLabel(d.date);
    const when = html`<time datetime="${d.date}">${label}</time>`;
    return html`<li class="adv-verdict-${d.verdict}">${leadDays && d.date !== date && d.verdict !== 'unknown'
      ? html`<a data-port-day-map href="${`${mapUrl}&day=${d.date}`}"><span class="adv-visually-hidden">${copy.openPortMap(name)} · </span>${when}</a>` : when}<strong>${d.verdict === 'unknown' ? copy.portRide.unknown : copy.portVerdict[d.verdict]}</strong></li>`;
  })}</ul>` : ''}
<p>${betterNote}</p>
</section>`;

  const body = html`<header class="adv-title">
<h1>${title}</h1>
<p class="adv-note"><time datetime="${date}">${date}</time> · ${time.format(now)} · ${plan?.scope}</p>
${region.status === 'preview' ? html`<p class="adv-note">${language === 'es'
  ? 'Región en vista previa: el mapa y la cobertura local son preliminares y pueden estar incompletos.'
  : 'Preview region: the map and local coverage are preliminary and may be incomplete.'}</p>` : ''}
</header>
<section class="adv-card adv-today adv-verdict-${verdict}" aria-labelledby="today-title">
<h2 id="today-title">${copy.todayHeading}</h2>
<p data-port-outlook><strong class="adv-port-verdict">${missing ? copy.noForecast : copy.portVerdict[verdict]}</strong> ${reason}</p>
${switchedOn ? html`<p class="adv-note" data-port-answer-source><a href="${forecastUrl}">NOAA / NWS</a> · <time datetime="${date}">${date}</time></p>
<p><a class="adv-button" href="${mapUrl}" data-port-map>${copy.openPortMap(name)}</a></p>` : ''}
<p hidden data-port-expired="${replaceToday ? 'replace' : 'keep'}" role="status"><strong class="${replaceToday ? 'adv-port-verdict' : ''}">${replaceToday ? tripCopy.expired : tripCopy.expiredTimes}</strong> <a href="/ports/${id}?lang=${language}">${tripCopy.recheck}</a><br>${scores.month}</p>
</section>
${leadDays ? nextDays : ''}
<p class="adv-watch-result" hidden data-watch-result data-until="${until}" data-reload="${tripCopy.watchRefresh}">${outlook}</p>
${highlights?.strip}
<div data-port-forecast class="adv-outlook-block">
${plan?.run}
${scores.ratings}
<dl class="adv-port-facts">${facts.map((value, i) => html`<div><dt>${copy.portFactNames[i]}${i === 2 ? airLabel : ''}</dt><dd>${value ?? '–'}${i === 1 && weather.tideHole ? html`<br>${copy.tideHole}` : ''}${i === 5 && seasLine ? html`<br>${seasLine}` : ''}</dd></div>`)}</dl>
<p class="adv-note adv-window">${window && next?.day ? copy.rideBasis(window) : copy.noWindow}</p>
<div class="adv-card adv-trip">
<div><strong>${copy.tripIdeaHeading}</strong>${verdict === 'skip' ? '' : plan?.mode}</div>
${verdict === 'skip' ? copy.tripSkip(betterName) : plan?.idea ?? copy.tripUnknown}
</div>
${portChart(weather, scores.marks, language, hour, now)}
</div>
<dl class="adv-card adv-port-lines">
<div class="adv-port-catches"><dt>${copy.caughtHeading}</dt><dd>${catches.length ? copy.recentCatch(list.format(catches.slice(0, 3).map(c => c.name)), name) : copy.reportsNone}</dd></div>
<div data-port-forecast><dt>${copy.feelHeading}</dt><dd>${hasHours ? copy.portFeel[feels] : html`<span class="adv-port-unknown">${copy.noHours}</span>`} ${rideDetail}</dd></div>
<div data-port-forecast><dt>${copy.bitingHeading}</dt><dd>${candidate && candidate.age < 7 ? copy.biteHint(list.format(eligible.filter(c => c.age < 7).map(c => c.name))) : copy.bitingUnknown}</dd></div>
</dl>
<details class="adv-card adv-evidence">
<summary>${copy.howWeKnow}</summary>
${scores.basis}
${hasHours ? html`<div data-port-forecast><ul class="adv-port-hours">${blocks.map(b => {
    const dim = b.visibilityAt !== undefined && b.ride === 'nice';
    return html`<li class="adv-port-${dim ? 'bumpy' : b.ride}"><span>${hour.format(b.from)}</span><strong>${dim ? copy.portVerdict.maybe : copy.portRide[b.ride]}</strong></li>`;
  })}</ul></div>` : ''}
<p>${copy.portRegion(region.name ?? regionId)}${weather.pointName ? ` · ${POINT_NAMES[weather.pointName] ?? weather.pointName}` : ''}. ${copy.forecastNote}</p>
${weather.modelAge !== null ? html`<p data-port-forecast>${copy.modelAge(weather.modelAge)}</p>` : ''}
${weather.modelState === 'held' ? html`<p data-port-forecast>${copy.forecastHeld}</p>` : ''}
${weather.thunder ? html`<p>${copy.portThunder} · NOAA GFS · ${date}</p>` : ''}
${visibility.length ? html`<p>${tripCopy.visibilityBasis} · NOAA GFS · ${visibility.map(stamp).join(' · ')}</p>` : ''}
<p>${copy.portFactNote}</p>
${airF !== null ? html`<p>${copy.portFactNames[2]} · NOAA GFS · ${stamp(airAt)}</p>` : ''}
${window && next?.day ? html`<p>${copy.portFactNames[4]} · ${copy.portFactNames[5]} · NOAA GFS / GFS-Wave · ${date} · ${window}</p>
<p>${copy.combinedSeasBasis} · NOAA GFS-Wave / ECMWF WAM · ${date} · ${window}</p>` : ''}
${stations?.nearshore_buoy ? html`<p>${copy.portFactNames[3]} · <a href="${ndbcStationURL(stations.nearshore_buoy)}">NOAA ${stations.nearshore_buoy} · ${stations.nearshore_buoy_name}</a>
· ${water ? stamp(water.at) : copy.readingMissing}</p>` : ''}
${stations?.tide ? html`<p>${copy.portFactNames[1]} · <a href="${tidePredictionURL(stations.tide)}">NOAA ${stations.tide} · ${stations.tide_name}</a>
· ${low ? html`${stamp(low.at)} (${copy.reviewed} ${stamp(low.retrieved)})` : copy.readingMissing}${weather.tideHole ? html` ${copy.tideHole}` : ''}</p>` : ''}
<p>${copy.comfortNote}</p>
${weather.limited ? html`<p>${copy.limitedRide}</p>` : ''}
<p><a href="https://www.weather.gov/marine/">${copy.marineForecast}</a>${weather.zones.map(zone => html` · <a href="${marineForecastURL(zone)}">${zone}</a>`)}
· ${weather.checkedAt ? stamp(Date.parse(weather.checkedAt)) : weather.expiredAt !== null && !warnings.some(w => w.expiredAt === weather.expiredAt)
    ? copy.portAdvisory.expired(stamp(weather.expiredAt)) : copy.uncheckedAlerts}</p>
${warnings.length ? html`<ul>${warnings.map(w => html`<li>${w.zone} · ${w.event}${w.expiredAt !== null ? ' · ' + copy.portAdvisory.expired(stamp(w.expiredAt)) : ''}</li>`)}</ul>` : ''}
${hazards.length ? html`<p>${tripCopy.entrance} · ${tripCopy.barBasis} ${hazards.map(stamp).join(' · ')}</p>` : ''}
${weather.barAt !== undefined && (warnings.length || weather.thunder || plan?.late) ? html`<p>${tripCopy.barHazard(hour.format(weather.barAt))}</p>` : ''}
<p>${copy.reportsHeading} · ${addDays(date, 1 - PORT_REPORT_DAYS)} – ${date}</p>
${plan?.evidence}
${highlights?.evidence}
</details>
${leadDays ? '' : nextDays}
${partnerCards(partnerReports(id, date, deps.partners))}
${plan?.spots}
<section class="adv-card" aria-labelledby="seasons-title">
<h2 id="seasons-title">${copy.seasonsHeading}</h2>
${scores.caption}
<ul data-rule-recheck="${copy.ruleState.unknown}" class="adv-seasons">${keys.map((key, i) => {
  const state = states[i]!, label = copy.ruleState[state];
  const age = state === 'open' ? catches.find(c => c.key === key)?.age : undefined;
  return html`<li>${advisor ? html`<a href="/species/${key}${lang}#rules">${PAGES[key]!.names[language]}${reviewOnly ? html`<span class="adv-visually-hidden"> ${label}</span>` : ''}</a>` : PAGES[key]!.names[language]} ${anySeason ? html`<span class="adv-state adv-state-${state}">${label}</span>` : ''}${scores.byFish(key, state === 'closed', age)}</li>`;
})}</ul>
<p class="adv-note">${reviewOnly ? html`<strong>${copy.ruleState.review}</strong> · ` : ''}${anySeason ? copy.seasonsNote : copy.noSeasons} <a href="https://wildlife.ca.gov/OceanSportfishMap">CDFW</a></p>
</section>
${plan?.cautions}
${plan?.access}
${faq.card}
${nearby.length ? html`<nav class="adv-card" aria-labelledby="nearby-ports-title">
<h2 id="nearby-ports-title">${copy.nearbyPortsHeading}</h2>
<ul>${nearby.map(n => html`<li><a href="/ports/${n.id}${lang}">${n.name}</a></li>`)}</ul>
</nav>` : ''}
<section class="adv-card" aria-labelledby="plan-title">
<h2 id="plan-title">${copy.portPlanHeading}</h2>
${!plan ? html`<p>${copy.portPlanNote}</p>` : ''}
${switchedOn ? '' : html`<p><a class="adv-button" href="${mapUrl}" data-port-map>${copy.openPortMap(name)}</a></p>`}
<p>${advisor ? html`<a class="adv-button" href="/chat.html${lang}">${copy.askFriend}</a>` : copy.askFriendOff}</p>
<div data-port-watch="${id}" hidden data-on="${tripCopy.watchOn}" data-off="${tripCopy.watchOff}" data-error="${tripCopy.watchError}">
<label class="adv-watch"><input type="checkbox" autocomplete="off" aria-describedby="watch-help">${tripCopy.watch(name)}</label>
<p id="watch-help" class="adv-note">${tripCopy.watchNote}</p>
<p class="adv-note" role="status"></p>
</div>
</section>`;
  const indexable = (switchedOn ? launchablePort(id) : region.status === 'active') && hasFreshForecast(weather);
  const noindex = !switchedOn || !indexable;
  const page = layout({language, kind: 'port', path: `/ports/${id}`, title: brandTitle(title), description: copy.portDescription(name, !!rideDetail),
    crumbs: [{name: copy.ports, path: '/ports'}, {name, path: `/ports/${id}`}], region: regionId,
    questions: faq.questions, about: {type: 'Place', name, region: region.name ?? regionId, geo: port.match as [number, number]},
    ctaMessage: copy.portCtaMessage(name), noindex, advisor, body}, settings);
  return {body: page, expiresAt: indexable ? until : 0};
}
