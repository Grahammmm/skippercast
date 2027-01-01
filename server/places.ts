// AGE-3645: English place guides in the readable shell. The directory and sitemap list only publishable guides.
import places from './place-data.ts';
import planning from '../catalog/place-planning.json' with {type: 'json'};
import checkedNearby from '../catalog/public-places-checked-nearby.json' with {type: 'json'};
import checkedGeography from '../catalog/public-places-checked-geography.json' with {type: 'json'};
import launchData from '../catalog/launch-points.json' with {type: 'json'};
import portData from '../catalog/home-ports.json' with {type: 'json'};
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
// Keep source records, but don't serve or link a guide without explicit publication clearance.
const PENDING_ACCESS = new Set(['cayucos-pier', 'crystal-pier', 'hermosa-beach-pier', 'manhattan-beach-pier']);
const PUBLIC_GUIDES = new Set(['channel-islands-harbor-ramp', 'doran-regional-park', 'goleta-pier', 'hearts-desire-beach', 'morro-bay-north-t-pier', 'oceanside-pier',
  'oyster-point-ramp', 'pillar-point-launch-ramp', 'russian-gulch-state-park', 'samoa-boat-ramp', 'san-simeon-pier', 'ventura-harbor-ramp', 'westside-regional-park']);
const ALL_PAGES = places.pages as unknown as Page[];
const PAGES = ALL_PAGES.filter(page => !PENDING_ACCESS.has(page.id));
const PUBLIC_PAGES = new Map(PAGES.filter(p => PUBLIC_GUIDES.has(p.id)).map(p => [p.id, p]));
const PIERS = places.piers as unknown as [number, string, string, string, true?][];
/** A dated coast warning, shown on every page in its counties until this moment, then dropped. */
const WARNINGS = places.coast_warnings as {counties: string[]; until: string; words: string; source: SourceKey}[];
/** Words on a page that stop being true at a known moment (`at`), with the words that hold from then on. */
type Dated = {places: string[]; at: string; old: string; new: string};
const DATED = places.dated_lines as Dated[];
/** The same for a fact's label, matched whole: a label such as "Parking closed" states the claim as much as its value does. */
const DATED_LABELS = places.dated_labels as Dated[];

const BAY = new Set(['Alameda', 'Contra Costa', 'Marin', 'Napa', 'San Francisco', 'San Mateo', 'Solano', 'Sonoma']);
const NORTH = new Set(['Del Norte', 'Humboldt', 'Mendocino']);
export const PLACES_UPDATED = places.updated;
export const PLACES_INDEX_UPDATED = planning.checked > PLACES_UPDATED ? planning.checked : PLACES_UPDATED;
export const PLACE_PATHS: readonly string[] = ['/places', ...[...PUBLIC_PAGES.keys()].map(id => `/places/${id}`)];
export const placePage = (id: string): Page | null => ALL_PAGES.find(p => p.id === id) ?? null;
export const publicPlacePage = (id: string): Page | null => PUBLIC_PAGES.get(id) ?? null;
export const placeSource = (key: SourceKey) => places.sources[key];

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
  // The shared reader has already removed expired copies covered by a renewal.
  const label = (a: {event: string; zone: string}) => `${a.event} (${a.zone})`;
  const events = (lapsed: boolean) => [...new Set((w?.warnings ?? []).filter(a => (typeof a.expiredAt === 'number') === lapsed).map(label))];
  const alerts = events(false), lapsed = events(true);
  // An alert that starts after the hours in the table still counts: name it with its start, never "no alert".
  const at = new Intl.DateTimeFormat('en-US', {weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles'});
  const later = [...new Set((w?.later ?? []).map(a => `${label(a)}, from ${at.format(a.start)}${typeof a.expiredAt === 'number' ? ' (bulletin now expired; check for an update)' : ''}`))];
  const expiredLead = lapsed.some(event => alerts.includes(event)) ? 'An earlier bulletin expired' : 'In the last bulletin, now expired';
  const named = [alerts.length ? `Alerts in effect or due: ${alerts.join('; ')}.` : '',
    lapsed.length ? `${expiredLead}: ${lapsed.join('; ')}. Check for an update.` : '', later.length ? `Starting later: ${later.join('; ')}.` : ''].filter(Boolean).join(' ');
  const alert = named ? `<p><strong>${esc(named)}</strong>${w!.checked ? '' : ' The alert check is incomplete, so there may be others.'} Read the full text for zones ${esc(w!.zones.join(' and '))} at ${link('https://www.weather.gov/marine/', 'NWS marine forecasts')}.</p>`
    : w?.checked ? `<p>No alert was listed for marine zones ${esc(w.zones.join(' and '))} at the last check.</p>`
    : `<p>Marine alerts could not be checked just now. Read them at ${link('https://www.weather.gov/marine/', 'NWS marine forecasts')}.</p>`;
  if (!w || !rows.length) return `${head}${alert}<p>No current forecast could be read here. ${link(plan(p), 'Open the planner')} for the next days.</p>${beach}`;
  return `${head}${alert}<p>NOAA model forecast for ${dated.format(rows[0]!.from)} at ${esc(w.pointName ?? portName(p.port))}, on open water. It can differ from the water at the ${p.kind === 'pier' || p.kind === 'beach' ? p.kind : 'launch'}. Combined seas are swell and wind waves together, from the higher of the NOAA and ECMWF wave models. They can be rough while the main swell is small.</p>
<div class="forecast-table-wrap" role="region" tabindex="0" aria-label="Wind, combined seas and swell forecast"><table><thead><tr><th scope="col">Time (Pacific)</th><th scope="col">Wind</th><th scope="col">Combined seas</th><th scope="col">Main swell</th></tr></thead><tbody>${rows.map(b =>
    `<tr><td>${time.format(b.from)} – ${time.format(b.to + 1)}</td><td>${span(b.day!.wind_kt, 'kt')}</td><td>${span(b.day!.seas_ft, 'ft')}</td><td>${span(b.day!.swell_ft, 'ft')}${b.day!.swell_period_s ? ` · longest period ${b.day!.swell_period_s} s` : ''}</td></tr>`).join('')}</tbody></table></div>
<p class="small">Page read <time datetime="${new Date(w.now).toISOString()}">${new Intl.DateTimeFormat('en-US', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Los_Angeles'}).format(w.now)} Pacific</time>${w.modelAge === null ? '' : `; model run about ${Math.round(w.modelAge)} hours old`}.</p>${beach}`;
}

const source = (key: SourceKey) => { const s = places.sources[key]; return `${link(s.url, s.name)}, read ${day(s.checked)}`; };
const json = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value).replaceAll('<', '\\u003c')}</script>`;
export interface PlaceContent {title: string; heading: string; description: string; path: string; content: string; data: string}
interface PlaceLinks {advisor?: boolean; port?: (id: string) => boolean; draft?: boolean}

export function placeContent(page: Page, weather: Weather | null, origin: string, now = weather?.now ?? Date.now(), {advisor = true, port = () => true, draft = false}: PlaceLinks = {}): PlaceContent {
  const p = placeAt(page, now);
  // Keep planner locations for these launches without displaying unverified facility details on their guides.
  const here = placePoint(p), launch = ['port-san-luis-launch', 'olde-port-beach'].includes(p.id) ? undefined : launchOf(p), path = `/places/${p.id}`, county = countyOf(p);
  const coast = coasts.regions.find(c => c.packages.includes(portData.ports.find(o => o.id === p.port)?.region ?? ''))?.id;
  const geography = geographyOf(p), located = geography?.position === true;
  const near = PAGES.filter(o => o.id !== p.id).map(o => ({o, d: apart(p, o)})).filter(({d}) => Number.isFinite(d)).sort((a, b) => a.d - b.d).slice(0, 5)
    // Omit withheld neighbors without replacing them with unaudited pairs.
    .filter(({o}) => draft || PUBLIC_PAGES.has(o.id))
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

type Reference = {label: string; url: string};
type Entry = {title: string; text: string; sources: Reference[]; schedule?: {start: string; end?: string; location: string}[]};
const references = (sources: Reference[]) => sources.map(s => row(s.url, s.label)).join(' · ');
const checked = `Sources checked <time datetime="${esc(planning.checked)}">${day(planning.checked)}</time>.`;
const back = row('#browse', 'Back to sections');

// Each dated statement travels with the authority or organizer that published it.
const sourced = (item: Entry) => Boolean(item.sources?.length && item.sources.every(s => s.label?.trim() && s.url?.startsWith('https://')));
const eventDate = (iso: string) => `<time datetime="${esc(iso)}">${new Date(iso).toLocaleDateString('en-US',{month:'long',day:'numeric',timeZone:'UTC'})}</time>`;
function entryBody(item: Entry): string {
  const dates = item.schedule?.map(({start,end,location}) =>
    `<li>${eventDate(start)}${end ? ` to ${eventDate(end)}` : ''} · ${esc(location)}</li>`).join('');
  return `<p>${esc(item.text)}</p>${dates ? `<ul>${dates}</ul>` : ''}<p class="small">${references(item.sources)}</p>`;
}
const entries = (items: Entry[]) => items.filter(sourced).map(item => `<article><h3>${esc(item.title)}</h3>${entryBody(item)}</article>`).join('\n');

function startingPoints(): string {
  const forecasts: Record<string, Reference> = planning.zones;
  return planning.starts.filter(sourced).map(item => {
    const {tide, service} = item;
    const tideLink = row(`https://tidesandcurrents.noaa.gov/noaatidepredictions.html?id=${tide.id}`, `NOAA tides · ${tide.name} (${tide.id})`);
    const zones = item.zones.map(id => {
      const zone = forecasts[id]!;
      return row(zone.url, `NWS PZZ${id} · ${zone.label}`);
    });
    return `<details class="credit-group"><summary>${esc(item.title)}</summary>
${entryBody(item)}
<p>${tideLink}${tide.reference ? ` · Reference station ${esc(tide.reference)}` : ''}${tide.scope ? `<br>${esc(tide.scope)}` : ''}</p>
<p>${zones.join('<br>')}</p>
<p>${row(`/?place=area-${item.region}&view=map`, 'Regional map')}${service ? ` · ${row(planner(service), `Regional port · ${portName(service)}`)}` : ''}</p>
</details>`;
  }).join('\n');
}

export function placesIndex(): PlaceContent {
  const heading = 'California fishing dates and access';
  return {title: '2027 California fishing calendar and access · SkipperCast', heading, path: '/places', data: '',
    description: 'Check California fishing dates, report card deadlines and tournaments for 2027. Find coastal starting points, pier notices and official sources.',
    content: `<h1>${heading}</h1>
<p><strong>Check the rules for your date and waters, then confirm access with the operator. A listed launch or pier can close at any time.</strong></p>
<p class="small">${references(planning.rules)} · ${checked}</p>
<nav id="browse" aria-label="Fishing dates and access">
<a href="#fishing-calendar">2027 calendar</a><a href="#tournaments">Tournaments</a>
<a href="#starting-points">Starting points</a><a href="#pier-access">Pier access</a><a href="#guides">Local guides</a>
</nav>
<p><a class="button" href="/?view=places">Choose a place in the planner</a></p>
<section id="fishing-calendar">
<h2>2027 fishing calendar</h2>
<p>Check the California Department of Fish and Wildlife (CDFW) for changes. A report card deadline is not a fishing date.</p>
${entries(planning.calendar)}
${back}</section>
<section id="tournaments">
<h2>2027 tournaments and events</h2>
<p>Confirm eligibility, dates and ramps with the organizer. Check fishing rules and protected areas separately. ${checked}</p>
${entries(planning.events)}
${back}</section>
<section id="starting-points">
<h2>Coastal starting points</h2>
<p>Choose a starting point to see access, tide and weather links. Keep your launch, regional port and fishing destination separate. Check protected waters and get permission before crossing private property.</p>
<p class="small">${checked} Maps are for orientation only. Not for navigation.</p>
${sourced(planning.tides) ? entryBody(planning.tides) : ''}
${startingPoints()}
${back}</section>
<section id="pier-access">
<h2>Pier access and nearby launches</h2>
<p>Check the approach, the pier and any launch separately. Follow signs and current directions on site.</p>
<p class="small">${row('https://wildlife.ca.gov/Fishing/Ocean/Beach-Fishing', 'CDFW public pier list')} · ${checked}</p>
${entries(planning.notices)}
${back}</section>
<section id="guides">
<h2>Which place guides can you browse?</h2><p>Pick a pier, beach or boat launch:</p><ul>${[...PUBLIC_PAGES.values()].map(p => `<li>${row(`/places/${p.id}`, p.name)}</li>`).join('')}</ul>
<p class="small">Official reference: ${source('cdfw-piers')}.</p>
${back}</section>
<p>${link('/ports', 'Port forecasts')} · ${link('/coverage', 'Forecast and map coverage')} · ${link('/methodology', 'How the forecasts work')}</p>`};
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
