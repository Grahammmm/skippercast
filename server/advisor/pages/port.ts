// GET /ports/<port-id> (docs/plans/text-advisor/08-website.md § Public pages;
// WH-4, TA-W1): fishing-window conditions and a species-only summary of
// published, verified first-party reports. No stored Advisor prose, landing
// feed catches, boat identity, trip-level detail or counts are rendered here.
import ports from '../../../catalog/home-ports.json' with {type: 'json'};
import coasts from '../../../catalog/coasts.json' with {type: 'json'};
import speciesPages from '../../../catalog/advisor/species-pages.json' with {type: 'json'};
import aliases from '../../../catalog/advisor/port-aliases.json' with {type: 'json'};
import {getTimes} from 'suncalc';

import {seasonOpen} from '../answers/reports.ts';
import {portWeather, type Ride} from './port-weather.ts';
import {portPlan} from './port-plan.ts';
import {ndbcStationURL, tidePredictionURL} from '../../../web/station-label.ts';
import {targetSpecies} from '../answers/confidence.ts';
import {resolveSpecies} from '../answers/resolve.ts';
import {PROTECTED} from '../vision/species.ts';
import {regionConfig} from '../data/regions.ts';
import {lookupRules} from '../answers/rules.ts';
import {addDays, localDate, daysBetween, realDate} from '../answers/time.ts';
import {portName, portRegion, PORT_IDS} from '../links.ts';
import {html, layout, copyFor, countLines} from './render.ts';
import type {SiteSettings} from './render.ts';
import {ruleReviewDate, type PageDeps} from './data.ts';
import type {PageLanguage, RuleState} from '../../../web/advisor/copy.ts';
import type {Env} from '../../env.ts';

export const PORT_REPORT_DAYS = 14;
export const PORT_MAX_AGE = 300;          // 08: edge 5 min
const PAGES = speciesPages.species as Record<string, {names: {en: string; es: string}}>;
const RELEASE_ONLY = new Set(PROTECTED.filter(p => p.must_release).map(p => p.key));
const COASTS = coasts.regions as {id: string; name: string; packages: string[]; targets: string[]}[];

/** The ports a page exists for: catalog ports whose region manifest is built (draft regions are not). */
export const portExists = (id: string): boolean => PORT_IDS.has(id) && Boolean(regionConfig(portRegion(id)));
/** Ports of active regions (the sitemap's list). */
export const activePortIds = (): string[] => ports.ports.filter(p => regionConfig(p.region)?.status === 'active').map(p => p.id);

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

/** Today's season state for one species in a region: stale rows are "under review", no row "check the rules". */
export async function ruleState(db: D1Database, region: string, key: string, date: string, now: number): Promise<RuleState> {
  const rows = await lookupRules(db, {region, speciesKey: key, now});
  const own = rows.filter(r => r.applies_as === 'species');
  const applicable = own.length ? own : rows;
  if (!applicable.length) return 'unknown';
  if (applicable.some(r => r.stale || !ruleReviewDate(r, date, now) || !realDate(r.review_due))) return 'review';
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

async function recentSpecies(db: D1Database, port: string, date: string, language: PageLanguage) {
  const {results} = await db.prepare(`SELECT r.counts_json,r.report_date FROM advisor_reports r JOIN advisor_boats b ON b.id=r.boat_id
      WHERE r.port=? AND r.status='published' AND r.verified=1 AND b.status='verified' AND r.source IN ('text','count-board')
      AND r.report_date>=? AND r.report_date<=? ORDER BY r.report_date DESC, r.published_at DESC, r.id LIMIT 60`)
    .bind(port, addDays(date, 1 - PORT_REPORT_DAYS), date).all<{counts_json: string; report_date: string}>();
  const species = new Map<string, {key: string; name: string; age: number}>();
  for (const report of results) for (const c of countLines(report.counts_json)) {
    // Intake files individual rockfish under their group. A protected
    // release cannot be the reason for recommending the group.
    if (RELEASE_ONLY.has(c.species_key) || RELEASE_ONLY.has(resolveSpecies(c.label)?.key ?? '')) continue;
    const page = Object.hasOwn(PAGES, c.species_key) ? PAGES[c.species_key] : undefined;
    if (page && !species.has(c.species_key) && realDate(report.report_date) && [c.kept, c.released].some(n => n !== null && Number.isInteger(n) && n > 0))
      species.set(c.species_key, {key: c.species_key, name: page.names[language], age: daysBetween(report.report_date, date)});
  }
  return [...species.values()];
}

const verdictForRide = (ride: Ride) => ride === 'nice' ? 'go' : ride === 'rough' ? 'skip' : ride === 'bumpy' ? 'maybe' : 'unknown';
const rangeLabel = (range: [number, number] | undefined | null) =>
  range && range[0] >= 0 ? range[0] === range[1] ? String(range[0]) : range.join('–') : null;

/** The page, or null for an unknown port. */
export async function portPage(env: Env, id: string, language: PageLanguage, settings: SiteSettings, deps: PageDeps = {}): Promise<string | null> {
  if (!portExists(id)) return null;
  const db = env.DB!, copy = copyFor(language), now = (deps.clock ?? Date.now)();
  const regionId = portRegion(id)!, region = regionConfig(regionId)!;
  const date = localDate(now, region.timezone), name = portName(id) ?? id;
  const keys = portSpeciesKeys(regionId);
  const [catches, states, weather] = await Promise.all([
    recentSpecies(db, id, date, language),
    Promise.all(keys.map(key => ruleState(db, regionId, key, date, now))),
    portWeather(region, id, date, now, deps),
  ]);
  const {blocks, warnings, feels, low, water, next, airF, airAt, comfort, coming, stations} = weather;
  const lang = language === 'es' ? '?lang=es' : '';
  const port = ports.ports.find(p => p.id === id)!;
  const verdict = verdictForRide(feels), advisor = 'enabled' in settings && settings.enabled === true;
  const locale = language === 'es' ? 'es-US' : 'en-US', timeZone = region.timezone;
  const time = new Intl.DateTimeFormat(locale, {hour: 'numeric', minute: '2-digit', timeZone, timeZoneName: 'short'});
  const clock = new Intl.DateTimeFormat(locale, {hour: 'numeric', minute: '2-digit', timeZone, hour12: language === 'en'});
  const hour = new Intl.DateTimeFormat(locale, {hour: 'numeric', timeZone, hour12: language === 'en'});
  const weekday = new Intl.DateTimeFormat(locale, {weekday: 'short', timeZone});
  const dayLabel = (on: string) => weekday.format(new Date(`${on}T20:00:00Z`));
  const stamp = (at: number) => `${localDate(at, timeZone)} · ${time.format(at)}`;
  const {sunrise, sunset} = getTimes(new Date(`${date}T20:00:00Z`), port.match[0]!, port.match[1]!);
  const wind = rangeLabel(next?.day?.wind_kt), swell = rangeLabel(next?.day?.swell_ft);
  const period = next?.day?.swell_period_s;
  const facts = [sunrise && Number.isFinite(+sunrise) ? clock.format(sunrise) : null,
    low ? `${clock.format(low.at)}${localDate(low.at, timeZone) !== date ? ' ' + dayLabel(addDays(date, 1)) : ''}` : null,
    airF === null ? null : `${airF} °F`, water ? `${water.value} °F` : null,
    wind ? `${wind} kt` : null, swell && period && period > 0 ? `${swell} ft @ ${period}s` : null];
  const airLabel = airF === null ? '' : ` · ${clock.format(airAt)}${localDate(airAt, timeZone) === date ? '' : ' ' + dayLabel(addDays(date, 1))}`;
  const window = next ? `${hour.format(next.from)}–${hour.format(next.to + 1)}` : null;
  const rideDetail = wind && swell && period && period > 0 && window ? copy.rideDetail(window, wind, swell, period) : '';
  const title = rideDetail ? copy.portTitle(name) : copy.portGuideTitle(name);
  const choppier = next?.ride === 'nice' ? weather.remaining.find(b => b.ride === 'rough' || b.ride === 'bumpy') : null;
  const missing = verdict === 'unknown' && !blocks.some(b => b.day) && weather.modelState !== 'held';
  const forecastUrl = weather.forecastZone ? `https://marine.weather.gov/MapClick.php?zoneid=${encodeURIComponent(weather.forecastZone)}` : 'https://www.weather.gov/marine/';
  const hasHours = blocks.some(b => b.ride !== 'unknown');
  const hasLaterDays = coming.some(d => d.ride !== 'unknown');
  const lead = warnings.length ? copy.portAdvisory : weather.thunder ? copy.portThunder : !next ? copy.afterHours
    : weather.modelState === 'held' && feels !== 'rough' ? copy.forecastHeld
    : choppier ? copy.bumpierBy(hour.format(choppier.from)) : copy.portFeel[feels];
  const better = feels === 'nice' ? null : coming.find(d => d.ride === 'nice')
    ?? (feels === 'rough' ? coming.find(d => d.ride === 'bumpy') : null);
  const betterName = better && new Intl.DateTimeFormat(locale, {weekday: 'long', timeZone}).format(new Date(`${better.date}T20:00:00Z`));
  const anySeason = states.some(state => state === 'open' || state === 'closed');
  const reviewOnly = !anySeason && states.includes('review');
  const list = new Intl.ListFormat(language);
  // Recency applies only to a report from this port and an open season for this species.
  const eligible = catches.filter(c => states[keys.indexOf(c.key)] === 'open' && c.age >= 0 && c.age < PORT_REPORT_DAYS).slice(0, 3);
  const candidate = eligible[0];
  const fishing = !candidate || comfort === null || verdict === 'skip' ? null :
    Math.floor(comfort / 2) + (candidate.age < 3 ? 5 : candidate.age < 7 ? 3 : 1);
  // The port selects a label. Without a view, every harbor in a region
  // opens at the same regional center. Use the directory's overview point.
  const mapUrl = `/map?${new URLSearchParams({region: regionId, port: id, view: `${port.match.join(',')},12`})}`;
  const plan = portPlan({id, language, now, sunrise, sunset, clock, weather,
    open: [...eligible.map(c => c.key), ...keys.filter((_, i) => states[i] === 'open')]});

  const body = html`<header class="adv-title">
<h1>${title}</h1>
<p class="adv-note"><time datetime="${date}">${date}</time> · ${time.format(now)} · ${plan?.scope}</p>
</header>
<section class="adv-card adv-today adv-verdict-${verdict}" aria-labelledby="today-title">
<h2 id="today-title">${copy.todayHeading}</h2>
<p><strong class="adv-port-verdict">${missing ? copy.noForecast : copy.portVerdict[verdict]}</strong> ${missing ? html`<a href="${forecastUrl}">${copy.checkForecast}</a>` : lead}</p>
</section>
<dl class="adv-port-ratings">${[fishing, comfort].map((n, i) => html`<div class="${n === null ? 'no-rating' : n < 4 ? 'low-rating' : n < 7 ? 'mid-rating' : 'high-rating'}"><dt>${copy.ratings[i]}</dt><dd>${n ?? '–'}<small>/10</small></dd></div>`)}</dl>
<dl class="adv-port-facts">${facts.map((value, i) => html`<div><dt>${copy.portFactNames[i]}${i === 2 ? airLabel : ''}</dt><dd>${value ?? '–'}</dd></div>`)}</dl>
<p class="adv-note adv-window">${window && next?.day ? copy.rideBasis(window) : copy.noWindow}</p>
<div class="adv-card adv-trip">
<div><strong>${copy.tripIdeaHeading}</strong>${verdict === 'skip' ? '' : plan?.mode}</div>
${verdict === 'skip' ? copy.tripSkip(betterName) : plan?.idea ?? copy.tripUnknown}
</div>
${hasHours ? html`<section class="adv-card" aria-labelledby="water-title">
<h2 id="water-title">${copy.waterToday}</h2>
<ul class="adv-port-hours">${blocks.map(b => html`<li class="adv-port-${b.ride}"><span>${hour.format(b.from)}</span><strong>${copy.portRide[b.ride]}</strong></li>`)}</ul>
</section>` : ''}
<dl class="adv-card adv-port-lines">
<div class="adv-port-catches"><dt>${copy.caughtHeading}</dt><dd>${catches.length ? copy.recentCatch(list.format(catches.slice(0, 3).map(c => c.name)), name) : copy.reportsNone}</dd></div>
<div><dt>${copy.feelHeading}</dt><dd>${hasHours ? copy.portFeel[feels] : html`<span class="adv-port-unknown">${copy.noHours}</span>`} ${rideDetail}</dd></div>
<div><dt>${copy.bitingHeading}</dt><dd>${candidate && candidate.age < 7 ? copy.biteHint(list.format(eligible.filter(c => c.age < 7).map(c => c.name))) : copy.bitingUnknown}</dd></div>
</dl>
<details class="adv-card adv-evidence">
<summary>${copy.howWeKnow}</summary>
<p>${copy.portRegion(region.name ?? regionId)}${weather.pointName ? ` · ${weather.pointName}` : ''}. ${copy.forecastNote}</p>
${weather.modelAge !== null ? html`<p>${copy.modelAge(weather.modelAge)}</p>` : ''}
${weather.modelState === 'held' ? html`<p>${copy.forecastHeld}</p>` : ''}
${weather.thunder ? html`<p>${copy.portThunder} · NOAA GFS · ${date}</p>` : ''}
<p>${copy.portFactNote}</p>
${airF !== null ? html`<p>${copy.portFactNames[2]} · NOAA GFS · ${stamp(airAt)}</p>` : ''}
${window && next?.day ? html`<p>${copy.portFactNames[4]} · ${copy.portFactNames[5]} · NOAA GFS / GFS-Wave · ${date} · ${window}</p>` : ''}
${stations?.nearshore_buoy ? html`<p>${copy.portFactNames[3]} · <a href="${ndbcStationURL(stations.nearshore_buoy)}">NOAA ${stations.nearshore_buoy} · ${stations.nearshore_buoy_name}</a>
· ${water ? stamp(water.at) : copy.readingMissing}</p>` : ''}
${stations?.tide ? html`<p>${copy.portFactNames[1]} · <a href="${tidePredictionURL(stations.tide)}">NOAA ${stations.tide} · ${stations.tide_name}</a>
· ${low ? html`${stamp(low.at)} (${copy.reviewed} ${stamp(low.retrieved)})` : copy.readingMissing}</p>` : ''}
<p>${copy.comfortNote}</p>
${weather.limited ? html`<p>${copy.limitedRide}</p>` : ''}
<p>${copy.fishingNote}</p>
<p><a href="https://www.weather.gov/marine/">${copy.marineForecast}</a> · ${weather.zones.join(', ')} · ${weather.checkedAt ? stamp(Date.parse(weather.checkedAt)) : copy.uncheckedAlerts}</p>
${warnings.length ? html`<ul>${warnings.map(w => html`<li>${w.zone} · ${w.event}</li>`)}</ul>` : ''}
<p>${copy.reportsHeading} · ${addDays(date, 1 - PORT_REPORT_DAYS)} – ${date}</p>
${plan?.evidence}
</details>
<section class="adv-card" aria-labelledby="next-days-title">
<h2 id="next-days-title">${copy.nextDaysHeading}</h2>
${feels !== 'unknown' || hasLaterDays ? html`<ul class="adv-port-days">${[{date, ride: feels}, ...coming].map(d => html`<li class="adv-port-${d.ride}"><time datetime="${d.date}">${dayLabel(d.date)}</time><strong>${d.ride === 'unknown' ? copy.portRide.unknown : copy.portVerdict[verdictForRide(d.ride)]}</strong></li>`)}</ul>` : ''}
<p>${betterName ? copy.betterDay(betterName) : hasLaterDays ? copy.noBetterDay : copy.noLaterDays}</p>
</section>
${plan?.spots}
<section class="adv-card" aria-labelledby="seasons-title">
<h2 id="seasons-title">${copy.seasonsHeading}</h2>
<ul class="adv-seasons">${keys.map((key, i) => {
  const state = states[i]!, label = copy.ruleState[state];
  return html`<li><a href="/species/${key}${lang}#rules">${PAGES[key]!.names[language]}${reviewOnly ? html`<span class="adv-visually-hidden"> ${label}</span>` : ''}</a> ${anySeason ? html`<span class="adv-state adv-state-${state}">${label}</span>` : ''}</li>`;
})}</ul>
<p class="adv-note">${reviewOnly ? html`<strong>${copy.ruleState.review}</strong> · ` : ''}${anySeason ? copy.seasonsNote : copy.noSeasons} <a href="https://wildlife.ca.gov/OceanSportfishMap">CDFW</a></p>
</section>
${plan?.cautions}
${plan?.access}
<section class="adv-card" aria-labelledby="plan-title">
<h2 id="plan-title">${copy.portPlanHeading}</h2>
${!plan ? html`<p>${copy.portPlanNote}</p>` : ''}
<p><a class="adv-button" href="${mapUrl}" data-port-map>${copy.openPortMap(name)}</a></p>
<p>${advisor ? html`<a class="adv-button" href="/chat.html${lang}">${copy.askFriend}</a>` : copy.askFriendOff}</p>
</section>`;
  return layout({language, kind: 'port', path: `/ports/${id}`, title: `${title} · SkipperCast`, description: copy.portDescription(name, !!rideDetail),
    crumbs: [{name: copy.ports, path: null}, {name, path: `/ports/${id}`}], region: regionId,
    about: {type: 'Place', name, region: region.name ?? regionId, geo: port.match as [number, number]},
    ctaMessage: copy.portCtaMessage(name), noindex: region.status !== 'active' || weather.modelState !== 'fresh' || !blocks.some(block => block.day), advisor, body}, settings);
}
