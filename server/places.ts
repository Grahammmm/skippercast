// AGE-3645 (Duet task Grahammmm/duet-hermes#428): crawlable place pages. /places lists every port, public pier and
// launch in the repository's data, by CDFW management area. /places/<id> answers "fishing at <place>" where there are
// enough sourced facts for a page of its own (catalog/public-places.json); the rest stay rows on /places. Rendered in
// the readable shell, like /report and /about. English only. No catch, safety or price claim.
import places from './place-data.ts';
import checkedNearby from '../catalog/public-places-checked-nearby.json' with {type: 'json'};
import checkedGeography from '../catalog/public-places-checked-geography.json' with {type: 'json'};
import launchData from '../catalog/launch-points.json' with {type: 'json'};
import portData from '../catalog/home-ports.json' with {type: 'json'};
import accessData from '../catalog/advisor/port-access.json' with {type: 'json'};
import coasts from '../catalog/coasts.json' with {type: 'json'};
import speciesPages from '../catalog/advisor/species-pages.json' with {type: 'json'};
import speciesGuides from '../catalog/advisor/species-guides.json' with {type: 'json'};
import {escape as esc} from '../packages/coast/src/information.ts';
import {publicPageTags} from '../packages/coast/src/public-page.ts';
import type {portWeather} from './advisor/pages/port-weather.ts';
import {ANSWER_SPECIES} from './species-answers.ts';

const names = {...speciesPages.species, ...speciesGuides.species};
type SourceKey = keyof typeof places.sources;
interface Page {id: string; name: string; kind: string; ref?: number;
  /** A page for several small piers: the state list numbers it covers. It has no single position. */
  members?: number[];
  /** A page for several boat ramps, with no single position either. */
  several?: boolean;
  /** The position of each pier or ramp a group page covers. Distances use the closest of them, never one that stands for all. */
  member_points?: [number, number][];
  /** Inside San Francisco Bay, where no forecast point of ours lies. The page says so and shows no ocean forecast. */
  bay?: boolean; point?: [number, number]; launch?: string; county?: string; port: string;
  /** A forecast point of its own, for a place no home port covers (Catalina). Its button then opens the list of places. */
  point_id?: string;
  /** The forecast region of that point, when it is not the port's (Big Sur is in another marine zone than Monterey). */
  region?: string; title: string; description: string;
  /** A standing water-quality problem at the place, with the page that gives today's status. Never today's status itself. */
  water?: {words: string; url: string; link: string; sources: SourceKey[]};
  answer: string; answerSource: SourceKey; facts: [string, string, SourceKey][]; qa: [string, string, SourceKey][]}
// These four are waiting for an access-status recheck. Keep their source records, but do not link or serve their guides.
const PENDING_ACCESS = new Set(['cayucos-pier', 'crystal-pier', 'hermosa-beach-pier', 'manhattan-beach-pier']);
const ALL_PAGES = places.pages as unknown as Page[];
const PAGES = ALL_PAGES.filter(page => !PENDING_ACCESS.has(page.id));
const PIERS = places.piers as unknown as [number, string, string, string, true?][];
/** A pier's note on /places. One that stops being true at a known moment (`at`) has the words that hold from then on. */
const NOTICES = new Map((places.notices as [number, string, string, string?, string?][]).map(([id, words, url, at, later]) => [id, {words, url, at, later}]));
/** A dated coast warning, shown on every page in its counties until this moment, then dropped. */
const WARNINGS = places.coast_warnings as {counties: string[]; until: string; words: string; source: SourceKey}[];
/** Words on a page that stop being true at a known moment (`at`), with the words that hold from then on. */
type Dated = {places: string[]; at: string; old: string; new: string};
const DATED = places.dated_lines as Dated[];
/** The same for a fact's label, matched whole: a label such as "Parking closed" states the claim as much as its value does. */
const DATED_LABELS = places.dated_labels as Dated[];
const PAGE_BY_PIER = new Map(PAGES.flatMap(p => [...p.ref ? [p.ref] : [], ...p.members ?? []].map(ref => [ref, p] as const)));
const ACCESS = accessData.ports as Record<string, {launch: {name: string; url?: string} | null; beach: {name: string; url: string} | null}>;
const BAY = new Set(['Alameda', 'Contra Costa', 'Marin', 'Napa', 'San Francisco', 'San Mateo', 'Solano', 'Sonoma']);
const NORTH = new Set(['Del Norte', 'Humboldt', 'Mendocino']);
export const PLACES_UPDATED = places.updated;
export const PLACE_PATHS: readonly string[] = ['/places', ...PAGES.map(p => `/places/${p.id}`)];
export const placePage = (id: string): Page | null => ALL_PAGES.find(p => p.id === id) ?? null;
export const publicPlacePage = (id: string): Page | null => PENDING_ACCESS.has(id) ? null : placePage(id);

/** The page as it reads at `now`: every dated line past its moment has its later words, wherever the page shows it. */
export function placeAt(p: Page, now: number): Page {
  const due = (list: Dated[]) => list.filter(d => d.places.includes(p.id) && Date.parse(d.at) <= now), lines = due(DATED), labels = due(DATED_LABELS);
  if (!lines.length && !labels.length) return p;
  const said = (words: string) => lines.reduce((text, d) => text.replaceAll(d.old, () => d.new), words);
  const label = (words: string) => said(labels.reduce((text, d) => text === d.old ? d.new : text, words));
  return {...p, title: said(p.title), description: said(p.description), answer: said(p.answer), ...p.water ? {water: {...p.water, words: said(p.water.words)}} : {},
    facts: p.facts.map(([k, v, s]) => [label(k), said(v), s]), qa: p.qa.map(([q, a, s]) => [said(q), said(a), s])};
}
const nextAfter = (moments: (string | undefined)[], now: number) => Math.min(...moments.map(at => Date.parse(at ?? '')).filter(at => at > now));
/** The next moment a warning or a dated line on this page changes. No copy of the page may be reused after it. */
export const nextPlaceChange = (p: Page, now: number): number => nextAfter([...[...DATED, ...DATED_LABELS].filter(d => d.places.includes(p.id)).map(d => d.at),
  ...WARNINGS.filter(w => w.counties.includes(countyOf(p))).map(w => w.until)], now);
/** The next moment a note on /places changes. */
export const nextIndexChange = (now: number): number => nextAfter([...NOTICES.values()].map(n => n.at), now);

const link = (url: string, text: string) => `<a href="${esc(url)}"${url.startsWith('/') ? '' : ' rel="noopener"'}>${esc(text)}</a>`;
/** A link that stands in a list: its box is at least 24 px high (WCAG 2.2, 2.5.8) with a gap to the next line. */
const row = (url: string, text: string) => link(url, text).replace('<a ', '<a style="display:inline-block;line-height:24px;margin:2px 0" ');
const day = (iso: string) => new Intl.DateTimeFormat('en-US', {dateStyle: 'medium', timeZone: 'UTC'}).format(new Date(`${iso}T12:00:00Z`));
const planner = (port: string) => `/?place=${port}&view=port`;
/** One page for several places: no single position, so none is shown. */
const grouped = (p: Page) => Boolean(p.members || p.several);
/** No home port of ours stands for this place, so its links name none. */
const portless = (p: Page) => Boolean(p.point_id || p.bay);
const plan = (p: Page) => portless(p) ? '/?view=places' : planner(p.port);
const portName = (id: string) => portData.ports.find(p => p.id === id)?.name ?? id;
const launchOf = (p: Page) => launchData.launch_points.find(l => l.id === p.launch);
/** [latitude, longitude] of the place in its own source record. */
export function placePoint(p: Page): [number, number] {
  if (p.point) return p.point; // CDFW ds3090
  const launch = launchOf(p)!;
  return [launch.latitude, launch.longitude];
}
const countyOf = (p: Page) => p.county ?? PIERS.find(row => row[0] === p.ref)?.[2] ?? 'San Luis Obispo';
/** The NWS office that issues beach and coastal flood alerts for the county. */
const officeOf = (p: Page): [string, string] => NORTH.has(countyOf(p)) ? ['https://www.weather.gov/eka/', 'NWS Eureka'] : ['Monterey', 'Santa Cruz'].includes(countyOf(p)) || BAY.has(countyOf(p)) ? ['https://www.weather.gov/mtr/', 'NWS San Francisco Bay Area'] : ['Orange', 'San Diego'].includes(countyOf(p)) ? ['https://www.weather.gov/sgx/', 'NWS San Diego'] : ['https://www.weather.gov/lox/', 'NWS Los Angeles'];
/** Fish guides to read next, not what bites here: the first three whose range covers the latitude (facts.range in
 * species-guides.json; those with no limit here live along the whole coast). `at` limits a fish to piers, beaches or launches. */
const GUIDES: {key: keyof typeof names; south?: number; north?: number; at: string}[] = [{key: 'pacific-mackerel', north: 34.45, at: 'pier'}, {key: 'california-corbina', north: 34.45, at: 'beach'},
  {key: 'barred-surfperch', north: 38.35, at: 'pier beach'}, {key: 'striped-bass', south: 35.44, north: 38.25, at: 'pier beach'}, {key: 'kelp-bass', north: 34.45, at: 'boat'},
  {key: 'halibut', at: 'pier beach boat'}, {key: 'lingcod', at: 'pier beach boat'}, {key: 'rockfish', at: 'boat'}, {key: 'cabezon', at: 'pier beach'}];
export function fishGuides(p: Page): {key: string; name: string}[] {
  const [lat] = placePoint(p), at = p.kind === 'pier' || p.kind === 'beach' ? p.kind : 'boat';
  return GUIDES.filter(g => g.at.split(' ').includes(at) && lat >= (g.south ?? 0) && lat <= (g.north ?? 90)).slice(0, 3).map(({key}) => ({key, name: names[key].names.en}));
}
const miles = (a: [number, number], b: [number, number]) =>
  Math.hypot((a[0] - b[0]) * 69.05, (a[1] - b[1]) * 69.17 * Math.cos((a[0] + b[0]) * Math.PI / 360));
/** Between two pages: the closest pair of the places they cover. */
const pointsOf = (p: Page) => grouped(p) ? p.member_points ?? [] : [placePoint(p)];
const apart = (a: Page, b: Page) => Math.min(...pointsOf(a).flatMap(x => pointsOf(b).map(y => miles(x, y))));
const far = (n: number) => n < 0.1 ? 'next to it' : `${n < 10 ? n.toFixed(1) : Math.round(n)} mi`;
// AGE-3645: labels independently checked against the December 26 candidate.
// Keep related links, but omit any label not checked on this page or changed by new coordinates.
const reviewLabels: Record<string, Record<string, string>> = checkedNearby;
const showDistance = (a: Page, b: Page, d: number) => reviewLabels[a.id]?.[b.id] === far(d);
const reviewGeography: Record<string, {points: number[][]; position?: boolean; areas?: Record<string, number>}> = checkedGeography;
const geographyOf = (p: Page) => {
  const reviewed = reviewGeography[p.id], points = pointsOf(p);
  return reviewed && reviewed.points.length === points.length && points.every(([lat, lon], i) =>
    lat === reviewed.points[i]?.[0] && lon === reviewed.points[i]?.[1]) ? reviewed : undefined;
};

export type Weather = Awaited<ReturnType<typeof portWeather>>;
const span = (range: readonly number[] | null | undefined, unit: string) => range ? `${[...new Set(range)].join('–')} ${unit}` : 'not available';
/** The next daylight two-hour blocks near the port, today or (after 6 pm) tomorrow. Marine zones only: a beach alert is never cleared here. */
function forecast(p: Page, w: Weather | null): string {
  if (p.bay) return `<h2>Is there a wind forecast for ${esc(p.name)}?</h2><p>Not on this page. Our forecasts are for the open ocean, and wind and waves inside San Francisco Bay can be very different. Read the bay zone at ${link('https://www.weather.gov/marine/', 'NWS marine forecasts')}, and check ${link(...officeOf(p))} for coastal flood alerts before you go. Planning aid, not a navigation chart.</p>`;
  const head = `<h2>What are the wind and swell near ${esc(p.name)}?</h2>`;
  const beach = `<p class="small">These are marine zone alerts. Beach and coastal flood alerts are issued separately: check ${link(...officeOf(p))} before fishing from shore or a pier. Planning aid, not a navigation chart.</p>`;
  const dated = new Intl.DateTimeFormat('en-US', {weekday: 'long', month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles'});
  const time = new Intl.DateTimeFormat('en-US', {hour: 'numeric', timeZone: 'America/Los_Angeles'});
  const rows = (w?.modelState === 'fresh' ? w.remaining : []).filter(b => b.day?.wind_kt || b.day?.swell_ft || b.day?.seas_ft);
  // A renewal supersedes an expired bulletin only for the same event in the same zone.
  const label = (a: {event: string; zone: string}) => `${a.event} (${a.zone})`;
  const events = (lapsed: boolean) => [...new Set((w?.warnings ?? []).filter(a => (typeof a.expiredAt === 'number') === lapsed).map(label))];
  const alerts = events(false), lapsed = events(true).filter(event => !alerts.includes(event));
  // An alert that starts after the hours in the table still counts: name it with its start, never "no alert".
  const at = new Intl.DateTimeFormat('en-US', {weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles'});
  const later = [...new Set((w?.later ?? []).map(a => `${label(a)}, from ${at.format(a.start)}${typeof a.expiredAt === 'number' ? ' (bulletin now expired; check for an update)' : ''}`))];
  const named = [alerts.length ? `Alerts in effect or due: ${alerts.join('; ')}.` : '',
    lapsed.length ? `In the last bulletin, now expired: ${lapsed.join('; ')}. Check for an update.` : '', later.length ? `Starting later: ${later.join('; ')}.` : ''].filter(Boolean).join(' ');
  const alert = named ? `<p><strong>${esc(named)}</strong>${w!.checked ? '' : ' The alert check is incomplete, so there may be others.'} Read the full text for zones ${esc(w!.zones.join(' and '))} at ${link('https://www.weather.gov/marine/', 'NWS marine forecasts')}.</p>`
    : w?.checked ? `<p>No alert was listed for marine zones ${esc(w.zones.join(' and '))} at the last check.</p>`
    : `<p>Marine alerts could not be checked just now. Read them at ${link('https://www.weather.gov/marine/', 'NWS marine forecasts')}.</p>`;
  if (!w || !rows.length) return `${head}${alert}<p>No current forecast could be read here. ${link(plan(p), 'Open the planner')} for the next days.</p>${beach}`;
  return `${head}${alert}<p>NOAA model forecast for ${dated.format(rows[0]!.from)} at ${esc(w.pointName ?? portName(p.port))}, on open water. It can differ from the water at the ${p.kind === 'pier' || p.kind === 'beach' ? p.kind : 'launch'}. Combined seas are swell and wind waves together, from the higher of the NOAA and ECMWF wave models. They can be rough while the main swell is small.</p>
<div class="forecast-table-wrap" role="region" tabindex="0" aria-label="Wind, combined seas and swell forecast"><table><thead><tr><th scope="col">Time (Pacific)</th><th scope="col">Wind</th><th scope="col">Combined seas</th><th scope="col">Main swell</th></tr></thead><tbody>${rows.map(b =>
    `<tr><td>${time.format(b.from)} – ${time.format(b.to + 1)}</td><td>${span(b.day!.wind_kt, 'kt')}</td><td>${span(b.day!.seas_ft, 'ft')}</td><td>${span(b.day!.swell_ft, 'ft')}${b.day!.swell_period_s ? ` at ${b.day!.swell_period_s} s` : ''}</td></tr>`).join('')}</tbody></table></div>
<p class="small">Page read <time datetime="${new Date(w.now).toISOString()}">${new Intl.DateTimeFormat('en-US', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Los_Angeles'}).format(w.now)} Pacific</time>${w.modelAge === null ? '' : `; model run about ${Math.round(w.modelAge)} hours old`}.</p>${beach}`;
}

const source = (key: SourceKey) => { const s = places.sources[key]; return `${link(s.url, s.name)}, read ${day(s.checked)}`; };
const json = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value).replaceAll('<', '\\u003c')}</script>`;
export interface PlaceContent {title: string; heading: string; description: string; path: string; content: string; data: string}
interface PlaceLinks {advisor?: boolean; port?: (id: string) => boolean}

export function placeContent(page: Page, weather: Weather | null, origin: string, now = weather?.now ?? Date.now(), {advisor = true, port = () => true}: PlaceLinks = {}): PlaceContent {
  const p = placeAt(page, now);
  // Keep planner locations for these launches without displaying unverified facility details on their guides.
  const here = placePoint(p), launch = ['port-san-luis-launch', 'olde-port-beach'].includes(p.id) ? undefined : launchOf(p), path = `/places/${p.id}`, county = countyOf(p);
  const coast = coasts.regions.find(c => c.packages.includes(portData.ports.find(o => o.id === p.port)?.region ?? ''))?.id;
  const geography = geographyOf(p), located = geography?.position === true;
  const near = PAGES.filter(o => o.id !== p.id).map(o => ({o, d: apart(p, o)})).filter(({d}) => Number.isFinite(d)).sort((a, b) => a.d - b.d).slice(0, 5)
    .map(({o, d}) => ({o, d, show: showDistance(p, o, d)}));
  const warnings = WARNINGS.filter(n => n.counties.includes(county) && now < Date.parse(n.until));
  const pier = p.kind === 'pier', used = new Set<SourceKey>([p.answerSource, ...p.facts.map(f => f[2]), ...p.qa.map(q => q[2]), ...p.water?.sources ?? [], ...warnings.map(n => n.source), 'cdfw-mpas', pier ? 'cdfw-pier-rule' : p.kind === 'beach' ? 'cdfw-license' : 'dbw', ...pier ? ['cdfw-piers' as const] : []]);
  const facts: [string, string][] = [['Type', p.members ? 'Public piers' : p.several ? 'Boat ramps' : pier ? 'Public pier' : p.kind === 'ramp' ? 'Boat ramp' : p.kind === 'hoist' ? 'Boat launch and hoist' : p.kind === 'beach' ? 'Beach' : 'Beach launch'],
    ...p.facts.map(([label, words]) => [label, words] as [string, string]),
    ...launch ? [['Address', launch.address], ...launch.trailer_parking ? [['Trailer spaces', String(launch.trailer_parking)]] : [], ...launch.boarding_floats ? [['Boarding floats', String(launch.boarding_floats)]] : [],
      ...launch.services.length ? [['Services', launch.services.map(s => s.replaceAll('-', ' ')).join(', ')]] : [], ...launch.phone ? [['Phone', launch.phone]] : []] as [string, string][] : [['County', county] as [string, string]],
    ['License', pier ? 'Not required on public pier sections open for fishing; limits, sizes and seasons still apply' : 'Required from age 16'],
    ...grouped(p) || !located ? [] : [['Approximate position', here.map(n => n.toFixed(3)).join(', ')]] as [string, string][]];
  const mpas = (places.protected_areas as unknown as Record<string, [string, number][]>)[p.id]!.map(([name, d]) =>
    ({name, label: geography?.areas?.[name] === d ? d === 0 ? 'the place is inside it' : d < 0.1 ? 'at its edge' : `about ${far(d)} away` : ''}));
  const fishLinks = fishGuides(p).flatMap(({key, name}) => {
    const slug = advisor ? key : ANSWER_SPECIES.find(species => species.keys.includes(key))?.slug;
    return slug ? [`<li>${row(`/species/${slug}`, name)}</li>`] : [];
  });
  const [a, ...others] = p.qa, faq = [...pier ? [['Do you need a fishing license here?', `California does not require a license on parts of a qualifying public pier that are open for fishing. Size limits, bag limits, report cards and seasons still apply, and you may use no more than two rods or lines. Return any crab or lobster you hook on a rod.`, 'cdfw-pier-rule'] as [string, string, SourceKey]] : [], ...others];
  const content = `<p class="small">${link('/places', 'Places to fish')} · ${coast === 'northern' ? 'Northern coast' : coast === 'mendocino' ? 'Mendocino coast' : BAY.has(county) ? 'San Francisco coast' : ['San Luis Obispo', 'Monterey', 'Santa Cruz'].includes(county) ? 'Central California' : 'Southern California'} · Updated <time datetime="${places.updated}">${day(places.updated)}</time></p>
<h1>${esc(p.name)}</h1>
<p><strong>${esc(p.answer)}</strong></p>
<p class="small">Source: ${source(p.answerSource)}.</p>
${warnings.map(n => `<p><strong>${esc(n.words)}</strong> ${link(places.sources[n.source].url, 'Read the current alerts')} before you go.</p>\n`).join('')}${p.water ? `<p><strong>${esc(p.water.words)}</strong> ${link(p.water.url, p.water.link)} before you go in or fish from the sand.</p>\n` : ''}<p><a class="button" href="${esc(plan(p))}">${portless(p) ? 'Choose a place in the planner' : `See this week near ${esc(portName(p.port))} in the planner`}</a></p>
${forecast(p, weather)}
<h2>Key facts</h2><dl>${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
<h2>${esc(a![0])}</h2><p>${esc(a![1])}</p>
<h2>Which protected areas are near ${esc(p.name)}?</h2>
<ul>${mpas.map(({name, label}) => `<li>${esc(name)}${label ? `: ${label}` : ''}</li>`).join('')}</ul>
<p>${mpas.some(({label}) => label) ? `Distances are straight lines ${grouped(p) ? `from the closest of these ${pier ? 'piers' : 'ramps'} ` : ''}to the mapped boundary. ` : ''}Each area has its own rules: check the ${link('https://wildlife.ca.gov/Conservation/Marine/MPAs', 'CDFW protected area pages')} and ${link('https://wildlife.ca.gov/OceanSportfishMap', 'current ocean seasons and limits')} before you fish.</p>
<h2>Common questions</h2>${faq.map(([q, words]) => `<h3>${esc(q)}</h3><p>${esc(words)}</p>`).join('')}
${near.length ? `<h2>Other places nearby</h2><ul>${near.map(({o, d, show}) => `<li>${row(`/places/${o.id}`, o.name)}${show ? `: ${far(d)}` : ''}</li>`).join('')}</ul>\n` : ''}${near.some(({o, show}) => show && (grouped(p) || grouped(o))) ? '<p class="small">A page that covers several places is measured from the closest one.</p>\n' : ''}<p>${portless(p) || !port(p.port) ? link('/ports', 'Forecasts for California ports') : link(`/ports/${p.port}`, `${portName(p.port)}: wind, tides and seasons`)}</p>
${fishLinks.length || advisor ? `<h2>Which fish guides should you read next?</h2>
<p>These cover identification and rules. They are not a report of what is biting here.</p>
<ul>${fishLinks.join('')}${advisor ? `<li>${row('/species', 'All fish guides')}</li>` : ''}</ul>` : ''}
<h2>Sources and dates</h2><ul>${[...used].map(key => `<li>${source(key)}</li>`).join('')}</ul>
<p class="small">An owner can close a pier or launch at any time. This page is not its live status.</p>`;
  return {title: `${p.title} · SkipperCast`, heading: p.name, description: p.description, path, content, data: (grouped(p) || !located ? '' : json({'@context': 'https://schema.org', '@type': 'Place', name: p.name, url: origin + path,
    geo: {'@type': 'GeoCoordinates', latitude: Number(here[0].toFixed(3)), longitude: Number(here[1].toFixed(3))}, containedInPlace: {'@type': 'AdministrativeArea', name: `${county} County, California`}}))
    + json({'@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, words]) => ({'@type': 'Question', name: q, acceptedAnswer: {'@type': 'Answer', text: words}}))})};
}

export function placesIndex(now = Date.now(), {advisor = true, port = () => true}: PlaceLinks = {}): PlaceContent {
  const area = (region: string, county: string) => coasts.regions.find(c => c.packages.includes(region))?.id ?? (region === 'outer-islands-borderland' ? 'southern' : BAY.has(county) ? 'san-francisco' : 'southern');
  const pierRow = ([ref, name, county, region, closed]: typeof PIERS[number]) => {
    const page = PAGE_BY_PIER.get(ref), notice = NOTICES.get(ref);
    const note = notice ? ` · ${row(notice.url, notice.at && Date.parse(notice.at) <= now ? notice.later! : notice.words)}` : closed ? ' · CDFW lists it as closed' : '';
    const location = ref === 6 || ref === 13 ? `${county} County (Catalina Island)` : `${county} County`;
    return `<li>${page ? row(`/places/${page.id}`, name) : esc(name)} · ${esc(location)}${note}${region ? '' : ' · outside our forecast area'}</li>`;
  };
  const sections = coasts.regions.map(c => {
    const ports = portData.ports.filter(p => area(p.region, '') === c.id), piers = PIERS.filter(p => area(p[3], p[2]) === c.id);
    const launches = PAGES.filter(p => p.kind !== 'pier' && p.kind !== 'beach' && ports.some(o => o.id === p.port));
    const beaches = PAGES.filter(p => p.kind === 'beach' && ports.some(o => o.id === p.port));
    return `<h2 id="${c.id}">${esc(c.name)} coast</h2>
<h3>Ports, launches and beaches</h3><ul>${ports.map(p => { const {launch, beach} = ACCESS[p.id]!;
      return `<li>${row(planner(p.id), p.name)}${port(p.id) ? ` · ${row(`/ports/${p.id}`, 'port page')}` : ''}${launch?.url ? ` · launch: ${row(launch.url, launch.name)}` : ''}${beach ? ` · beach: ${row(beach.url, beach.name)}` : ''}</li>`; }).join('')}</ul>
${launches.length ? `<h3>Launch guides</h3><ul>${launches.map(p => `<li>${row(`/places/${p.id}`, p.name)}</li>`).join('')}</ul>` : ''}
${beaches.length ? `<h3>Beach fishing guides</h3><ul>${beaches.map(p => `<li>${row(`/places/${p.id}`, p.name)}</li>`).join('')}</ul>` : ''}
${piers.length ? `<h3>Public piers</h3><ul>${piers.map(pierRow).join('')}</ul>` : ''}`;
  });
  const heading = 'Places to fish on the California coast';
  return {title: 'California fishing piers, ports and ramps · SkipperCast', heading, path: '/places', data: '',
    description: 'A regional directory of selected California fishing piers, launch ramps, beaches and ports, with closure notices and links to port forecasts.',
    content: `<h1>${heading}</h1>
<p><strong>This directory lists ${PIERS.length} selected pier, jetty and breakwater locations. California’s public pier license exception applies at qualifying locations when accessible. Fishing limits and seasons still apply.</strong></p>
<p class="small">Sources: ${source('cdfw-piers')}; ${source('cdfw-pier-rule')}. Updated <time datetime="${places.updated}">${day(places.updated)}</time>.</p>
<p><a class="button" href="/?view=places">Choose a place in the planner</a></p>
<p>Also here: ${link('/ports', 'port pages')}${advisor ? ` · ${link('/species', 'fish guides')}` : ''}</p>
<h2>Where can you fish in California without a license?</h2>
<p>On a public pier, in ocean or bay waters. California does not require a license there. Some publicly owned jetties and breakwaters count too, but only the outermost one protecting an ocean harbor. Beaches, other jetties and boats need a license from age 16. Everywhere, size limits, bag limits and seasons still apply.</p>
<p>Jump to: ${coasts.regions.map(c => link(`#${c.id}`, c.name).replace(' rel="noopener"', '')).join(' · ')}.</p>
${sections.join('\n')}
<h2 id="notes">About this list</h2><p>Piers come from CDFW’s public pier records. Closure notes were read ${day(places.notices_checked)} to ${day(places.updated)}. An owner can close a pier or launch at any time, so check its page before you travel. ${link('/coverage', 'See which areas have forecasts and maps')}, or read ${link('/methodology', 'how the forecasts work')}.</p>`};
}

/** The page in the readable shell; null when the shell lost its slot. Relative shell links are made absolute: these pages sit one level down. */
export function placeHtml(page: PlaceContent, template: string, origin: string): string | null {
  if (template.split('<!--COAST_REPORT-->').length !== 2) return null;
  const url = origin + page.path;
  const head = `<title>${esc(page.title)}</title><meta name="description" content="${esc(page.description)}"><link rel="canonical" href="${esc(url)}">`
    + publicPageTags(url, page.title, page.heading, page.description, page.path === '/places' ? [] : [{name: 'Places to fish', url: `${origin}/places`}]) + page.data;
  return template.replace('<meta name="robots" content="noindex">', '').replace(/\b(href|src)="(?![/#]|[a-z]+:)(?:\.\/)?/g, '$1="/')
    .replace(/<title>[^<]*<\/title>/, () => head).replace('<!--COAST_REPORT-->', () => page.content);
}
