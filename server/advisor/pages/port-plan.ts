// All alternatives are public, shared HTML. The browser can narrow this
// list to a saved fishing mode without sending us a location or profile.
import directory from '../../../catalog/advisor/port-access.json' with {type: 'json'};
import {publicGrounds} from '../data/catalog.ts';
import {portRegion} from '../links.ts';
import species from '../../../catalog/advisor/species-pages.json' with {type: 'json'};
import {PORT_PLAN_COPY} from '../../../web/advisor/port-plan-copy.ts';
import {FISHING_COPY} from '../../../web/advisor/fishing-copy.ts';
import type {portRatings} from './port-ratings.ts';
import type {Mode} from './fishing-score.ts';
import type {PageLanguage} from '../../../web/advisor/copy.ts';
import type {portWeather} from './port-weather.ts';
import {html, copyFor} from './render.ts';

interface Place {name: string; url: string}
interface Access {
  launch: Place & {kind: string};
  parking?: {kind: string; url?: string};
  shore: {name: string; url?: string; closed?: boolean} | null;
  beach: Place & {notice?: string; warning?: string};
  kayak: (Place & {kind: string}) | null;
  entrance: {caution: string; url: string};
  protected: {name: string; page: string};
  ground?: {name: string; miles: number[]};
}
interface Trip {
  id: string; language: PageLanguage; now: number; sunrise: Date | null; sunset: Date | null;
  clock: Intl.DateTimeFormat; weather: Awaited<ReturnType<typeof portWeather>>;
  open: string[];
  marks: ReturnType<typeof portRatings>['marks'];
}
const sites: Record<string, Access> = directory.ports;
const label = (table: Record<string, string>, key: string) => table[key];
const link = (place: Place) => html`<a href="${place.url}">${place.name}</a>`;
export const marineForecastURL = (zone?: string) => zone
  ? `https://marine.weather.gov/MapClick.php?zoneid=${encodeURIComponent(zone)}` : 'https://www.weather.gov/marine/';

export function portPlan({id, language, now, sunrise, sunset, clock, weather, open, marks}: Trip) {
  const site = sites[id], t = PORT_PLAN_COPY[language];
  if (!site) return null;
  const {launch, parking, ground, shore, beach, kayak, entrance} = site;
  const local = label(t.caution, entrance.caution);
  const hazard = weather.regulated && entrance.caution !== 'bar' ? `${local} ${t.caution.bar}` : local;
  const times = (from: number, to: number) => `${clock.format(from)}–${clock.format(to)}`;
  const start = Math.max(now, sunrise?.getTime() ?? NaN), end = sunset?.getTime() ?? NaN;
  const daylight = !Number.isFinite(start + end) ? t.untimed : start < end ? t.daylight(times(start, end)) : t.dark;
  // Only a complete, future, daylight block. Beach and launch conditions
  // cannot be inferred from a forecast for a midsize boat offshore.
  const rated = weather.feels === 'nice' || weather.feels === 'bumpy';
  // At the start itself, advice for that block would expire on first paint.
  const available = weather.remaining.filter(b => b.from > now && b.from >= start && b.to < end);
  const lowVisibility = weather.visibilityAt !== undefined;
  const block = rated && weather.barAt === undefined && !lowVisibility && available.find(b => b.ride === 'nice');
  // A Maybe also ends when the last full daylight block starts.
  const windowStart = block ? block.from : rated ? available.at(-1)?.from ?? null : null;
  const late = rated && !available.length && Number.isFinite(start + end)
    ? start < end ? t.late : t.dark : null;
  const hours = block ? t.boatTime(times(block.from, block.to + 1)) :
    lowVisibility ? t.checkVisibility : weather.barAt === undefined ? t.noTime : '';
  const region = portRegion(id) as keyof typeof publicGrounds.regions;
  const place = ground && publicGrounds.regions[region]?.find(p => p.name === ground.name &&
    p.species.length > 0 && p.species.every(key => Object.hasOwn(species.species, key)));
  const fishName = (key: string) => species.species[key as keyof typeof species.species].names[language];
  const target = open.find(key => place?.species.includes(key));
  const distance = ground && place && t.distance(ground.miles.join('–'));
  const area = ground && distance && html`${ground.name}, ${distance}.`;
  // The browser fills in the minutes with a speed the visitor saved.
  // No route or speed is inferred from the offshore forecast.
  const run = block && ground && area ? html`<p class="adv-note" data-trip-for="all boat">
<span data-port-run="${ground.miles.join(',')}" data-block="${(block.to + 1 - block.from) / 60000}"
 data-blocked="${t.blockedSpeed}" data-long="${t.longRun}" data-minutes="${t.minutes(ground.name)}">${t.needSpeed}</span></p>` : null;
  const caution = id === 'port-san-luis' ? t.diablo : '';
  const beachNote = beach.notice && label(t.notice, beach.notice);
  const pierNote = !shore ? t.noPier : shore.closed ? t.closed :
    id === 'port-san-luis' ? html`${link({name: t.harford, url: 'https://www.portsanluis.com/DocumentCenter/View/36/Chapter-18-Health-and-Safety-Regulations#page=3'})} ${t.pierCheck}` : t.pierCheck;
  const paddleNote = !kayak ? t.noKayak : kayak.kind === 'historic' ? t.historic :
    kayak.kind === 'rental' ? t.rental : id === 'santa-cruz' ? t.permit : t.kayakCheck;
  const mode = html`<label class="adv-trip-choice" data-trip-choice hidden>${t.mode}
<select>${(['all', 'boat', 'shore', 'pier', 'kayak'] as const).map(key => html`<option value="${key}">${t[key]}</option>`)}</select></label>`;
  const idea = html`<span data-trip-for="all boat">${t.boat} · ${run ? html`<span data-run-idea>${area} ${target ? t.target(fishName(target)) : t.noTarget} ${hours}</span><span data-run-slow hidden>${t.moreTime}</span> ${caution}` : hours} ${hazard}</span>
<span data-trip-for="all shore">${t.shore} · ${beach.name}. ${daylight} ${beachNote ?? t.shoreCheck}</span>
<span data-trip-for="pier" hidden>${shore && !shore.closed ? html`${shore.name}. ${daylight}` : ''} ${pierNote}</span>
<span data-trip-for="kayak" hidden>${kayak && kayak.kind !== 'historic' ? html`${kayak.name}. ${daylight}` : ''} ${paddleNote}</span>`;
  const score = (mode: Mode) => {
    const value = marks.find(m => m.result.mode === mode)!.result.value;
    const detail = mode === 'pier' && shore?.closed ? '0/10' : FISHING_COPY[language].spot + ' · ' + value + '/10';
    return html`<span data-port-forecast class="adv-spot-score">${copyFor(language).ratings[0]} · ${detail}</span>`;
  };
  const spots = html`<section class="adv-card adv-spots" aria-labelledby="spots-title">
<div class="adv-spots-head"><h2 id="spots-title">${t.spots}</h2>${weather.feels === 'rough' || late ? mode : ''}</div>
<p data-trip-for="all boat"><strong>${t.boat} ${ground && place ? html`· ${ground.name}` : ''}
${lowVisibility && rated ? html`<span data-port-forecast class="adv-mini adv-port-bumpy">${t.poorVisibility}</span>` :
    html`<span data-port-forecast class="adv-mini adv-port-${weather.feels}">${copyFor(language).portRide[weather.feels]}</span>`}</strong>
${score('boat')}
${distance && place ? html`${distance[0]!.toUpperCase()}${distance.slice(1)}. ${t.habitat(new Intl.ListFormat(language).format(place.species.map(fishName)))} ${caution}` : t.noGround}</p>
<p data-trip-for="all shore"><strong>${t.shore} · ${link(beach)}</strong>
${score('shore')}
${beach.warning && beachNote ? link({name: beachNote, url: beach.warning}) : beachNote ?? t.shoreCheck}</p>
<p data-trip-for="all pier"><strong>${t.pier}${shore ? html` · ${link({name: shore.name, url: shore.url ?? directory.shore_directory})}` : ''}</strong>
${score('pier')}
${pierNote}</p>
<p data-trip-for="all kayak"><strong>${t.kayak}${kayak ? html` · ${link(kayak)}` : ''}</strong>
${score('kayak')}
${paddleNote}</p>
<p class="adv-note" data-trip-for="all pier shore kayak">${t.caveat}</p>
</section>`;
  // Permanent links stay available when the forecast itself expires.
  const forecasts = (['bay', 'coastal', 'offshore'] as const).flatMap(kind => {
    const zone = weather.waters?.[kind];
    return zone ? [html` · ${link({name: t[kind], url: marineForecastURL(zone)})}`] : [];
  });
  const cautions = html`<section class="adv-card adv-cautions" aria-labelledby="before-title">
<h2 id="before-title">${t.cautions}</h2>
<p>${link({name: t.entrance, url: entrance.url})} · ${hazard}
${weather.regulated ? link({name: t.barSource, url: 'https://www.weather.gov/pqr/allbars'}) : ''}</p>
<p>${link({name: site.protected.name, url: directory.protected_directory + site.protected.page})} · ${t.mpa} <a href="https://wildlife.ca.gov/OceanSportfishMap">${t.map}</a></p>
<p>${weather.warnings.some(w => w.expiredAt === null) ? t.advisory : !weather.checkedAt ? t.unknown : ''} <a href="https://www.weather.gov/marine/">${t.alerts}</a></p>
${forecasts.length ? html`<p>${t.forecasts}${forecasts}</p>` : ''}
</section>`;
  const parkingNote = label(t.parking, parking?.kind ?? 'unknown') ?? t.parking.unknown;
  const access = html`<section class="adv-card" aria-labelledby="access-title">
<h2 id="access-title">${t.gettingThere}</h2>
<p>${label(t.launch, launch.kind)} · ${link(launch)}. ${parking?.url ? link({name: parkingNote, url: parking.url}) : parkingNote}</p>
<p class="adv-note">${t.footnote}</p>
</section>`;
  const evidence = html`<p>${t.accessDate} · ${directory.reviewed_at}.</p>
${area ? html`<p>${t.groundGuide} · ${publicGrounds.reviewed_at}. ${t.groundNote} ${run ? t.runNote : ''}</p>` : ''}`;
  return {scope: t.scope, mode, idea, spots, cautions, access, evidence, late, run, windowStart};
}
