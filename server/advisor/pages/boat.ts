// GET /boats/<slug> (docs/plans/charter-fleet/design.md § 13; K-17, K-26; PRODUCT-skippercast-paid 15.3): the boat, its landing,
// length and passengers, how to book with counted taps, and its port's forecast numbers and official warnings. And /boats/<slug>/fix,
// where its owner asks for a change or for the page to come down (fleet/page-requests.ts).
//
// No verdict on the day, and no trip, catch, position, crew, fare, photo or rating: nothing a customer or a tracker told us, and
// nothing that ties the boat to a date. A field we don't know is left out.
//
// No boat has a page before its owner said yes in writing and that yes is on record (fleet/display.ts writtenYesSql). Without it the
// address answers as an unknown boat's does. An admin can open the same page as a draft, at /admin/drafts/<vessel id>, to show it to
// the owner first. A verified advisor boat linked to a registry vessel has that vessel's page at its own address too: signing up by
// text, or a yes to its photos on social media, is not a yes to a page. All of it needs FLEET_ENABLED, where the yes, the counted
// link and the owner's requests live. Only displayable facts show (fleet/display.ts).
import {addDays, localDate, PACIFIC} from '../answers/time.ts';
import {regionConfig} from '../data/regions.ts';
import {portName, portRegion} from '../links.ts';
import {html, layout, copyFor, longDate} from './render.ts';
import type {Html, SiteSettings} from './render.ts';
import {publishedVessel, fleetProfile} from './data.ts';
import type {FleetProfile, FleetVesselRow, PageDeps} from './data.ts';
import {portExists, rangeLabel} from './port.ts';
import {portWeather} from './port-weather.ts';
import {marineForecastURL} from './port-plan.ts';
import {advisorPublicOn, advisorTextingOn} from '../gate.ts';
import {fleetSettings} from '../../fleet/settings.ts';
import {publicPagesSettings} from '../../pages-settings.ts';
import {FLEET_SLUG} from '../../fleet/display.ts';
import {anyVessel, MAX_REACH, MAX_WHAT} from '../../fleet/page-requests.ts';
import type {FormFault, Kind} from '../../fleet/page-requests.ts';
import type {PageLanguage} from '../../../web/advisor/copy.ts';
import type {Env} from '../../env.ts';

/** "(805) 555-0123" for a US E.164 number; others as stored. */
export const phoneText = (e164: string): string => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164; };

/** A boat and where its page stands. `main`: false for a second address of a boat and for a draft, which stay out of search. */
export interface BoatPlace {vessel: FleetVesselRow; path: string; draft: boolean; main: boolean}

type Find = (db: D1Database, by: 'slug' | 'id', key: string) => Promise<FleetVesselRow | null>;
/** The boat at an address: a verified advisor boat's vessel, else the registry vessel of that slug. */
async function boatAt(env: Env, slug: string, find: Find): Promise<BoatPlace | null> {
  if (!fleetSettings(env).enabled || !FLEET_SLUG.test(slug)) return null;
  const db = env.DB!, texting = advisorTextingOn(env);
  const boat = texting ? await db.prepare("SELECT fleet_vessel_id AS id FROM advisor_boats WHERE slug=? AND status='verified'").bind(slug).first<{id: string | null}>() : null;
  const vessel = !boat ? await find(db, 'slug', slug) : boat.id ? await find(db, 'id', boat.id) : null;
  if (!vessel) return null;
  const second = !boat && texting && await db.prepare("SELECT 1 AS x FROM advisor_boats WHERE fleet_vessel_id=? AND status='verified' LIMIT 1").bind(vessel.id).first();
  return {vessel, path: `/boats/${slug}`, draft: false, main: !second};
}
/** The boat whose page is published at this address, else null. */
export const publishedBoat = (env: Env, slug: string): Promise<BoatPlace | null> => boatAt(env, slug, publishedVessel);
/** The boat behind an address, published or not: only for the answer to a second tap on "remove". */
export const boatBehind = (env: Env, slug: string): Promise<BoatPlace | null> => boatAt(env, slug, anyVessel);
/** The draft of any boat in the registry. The route asks for the admin first. */
export async function draftBoat(env: Env, id: string): Promise<BoatPlace | null> {
  const vessel = /^[0-9a-f]{32}$/.test(id) ? await anyVessel(env.DB!, 'id', id) : null;
  return vessel && {vessel, path: `/admin/drafts/${id}`, draft: true, main: false};
}

const decimal = (n: number): string => String(Math.round(n * 10) / 10);
const draftNote = (place: BoatPlace, language: PageLanguage): Html | string => place.draft ? html`<p class="adv-draft">${copyFor(language).draftNote}</p>\n` : '';

export async function boatPage(env: Env, place: BoatPlace, language: PageLanguage, settings: SiteSettings, deps: PageDeps = {}): Promise<string> {
  const {vessel} = place, copy = copyFor(language), now = (deps.clock ?? Date.now)(), advisor = advisorPublicOn(env);
  const port = portName(vessel.port_id), lang = language === 'es' ? '?lang=es' : '';
  const [profile, water] = await Promise.all([fleetProfile(env.DB!, vessel), vessel.port_id && portExists(vessel.port_id) ? waterSections(vessel.port_id, language, now, deps) : '']);
  const where = profile.landing && port ? copy.landing(profile.landing, port) : profile.landing ?? port;
  // The port pages have their own switch (pagesGate): no link to a closed one (AGE-6621).
  const portLink = port && (advisor || publicPagesSettings(env).enabled) ? html` · <a href="/ports/${vessel.port_id}${lang}">${copy.portTitle(port)}</a>` : '';
  const facts = [profile.lengthFt !== null ? copy.lengthFt(decimal(profile.lengthFt)) : null, profile.passengers !== null ? copy.passengersMax(profile.passengers) : null].filter((v): v is string => v !== null);
  const body = html`${draftNote(place, language)}<header class="adv-title">
<h1>${vessel.name}</h1>
${where ? html`<p class="adv-sub">${where}${portLink}</p>` : ''}
</header>
${facts.length ? html`<section class="adv-card" aria-labelledby="about-title">
<h2 id="about-title">${copy.fleetAboutHeading}</h2>
<ul class="adv-list">${facts.map(f => html`<li>${f}</li>`)}</ul>
</section>` : ''}
${bookSection(profile, place.draft, language)}
${water}
<p><a class="adv-fix" href="${place.path}/fix${lang}">${copy.fixLink}</a></p>`;
  return layout({language, kind: 'boat', path: place.path, title: `${copy.fleetTitle(vessel.name)} · SkipperCast`, description: copy.fleetDescription(vessel.name, port ?? vessel.region), image: null,
    crumbs: [{name: copy.boats, path: null}, {name: vessel.name, path: place.path}], region: vessel.region, noindex: !place.main, advisor: false, light: true, body}, {...settings, number: null});   // no chat and no number: this page is about his boat
}

/** How to book. Links go through /go/, which counts the tap; on a draft, where /go/ answers 404, they open the same address and count nothing. */
function bookSection(p: FleetProfile, draft: boolean, language: PageLanguage): Html | string {
  const copy = copyFor(language), to = (t: 'booking' | 'website', url: URL): string => draft ? url.href : `/go/${p.vessel.slug}?t=${t}&p=profile`;
  if (!p.booking && !p.website && !p.phone) return '';
  return html`<section class="adv-card" aria-labelledby="fleet-book-title">
<h2 id="fleet-book-title">${copy.bookHeading}</h2>
<ul class="adv-list">
${p.booking ? html`<li><a href="${to('booking', p.booking)}" rel="nofollow">${copy.bookingLink}</a></li>` : ''}
${p.website ? html`<li><a href="${to('website', p.website)}" rel="nofollow">${copy.websiteLink}</a></li>` : ''}
${p.phone ? html`<li><a href="tel:${p.phone}">${copy.call(phoneText(p.phone))}</a></li>` : ''}
</ul>
</section>`;
}

/** The port's numbers for the next two hours of daylight, and the official warnings. Numbers only: no word on what they mean for a boat. */
async function waterSections(port: string, language: PageLanguage, now: number, deps: PageDeps): Promise<Html> {
  const copy = copyFor(language), region = regionConfig(portRegion(port))!, timeZone = region.timezone ?? PACIFIC, locale = language === 'es' ? 'es-US' : 'en-US', name = portName(port) ?? port;
  let date = localDate(now, timeZone), weather = await portWeather(region, port, date, now, deps);
  // After the last hours of today, tomorrow's first ones.
  if (!weather.next) { date = addDays(date, 1); weather = await portWeather(region, port, date, now, deps); }
  const {next} = weather, day = next?.day, format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, {timeZone, ...options});
  const hour = format({hour: 'numeric'}), time = format({weekday: 'short', hour: 'numeric', minute: '2-digit'});
  const wind = rangeLabel(day?.wind_kt), swell = rangeLabel(day?.swell_ft), seas = rangeLabel(day?.seas_ft), period = day?.swell_period_s;
  const gusts = next ? weather.hourly.filter(h => h.at >= next.from && h.at <= next.to).map(h => h.sample[2]) : [];
  const [, lowName, airName, waterName, windName, swellName] = copy.portFactNames as [string, string, string, string, string, string];
  const facts = ([
    [windName, wind && `${wind} kt`], [copy.gustName, wind && gusts.length && gusts.every(g => typeof g === 'number') ? `${Math.round(Math.max(...gusts as number[]))} kt` : null],
    [swellName, swell && period && period > 0 ? `${swell} ft @ ${period}s` : null], [copy.seasName, seas && `${seas} ft`],
    [airName, weather.airF === null ? null : `${weather.airF} °F`], [waterName, weather.water ? `${weather.water.value} °F` : null],
    [lowName, weather.low && !weather.tideHole ? time.format(weather.low.at) : null],
  ] as [string, string | null][]).filter((f): f is [string, string] => Boolean(f[1]));
  return html`<section class="adv-card" aria-labelledby="numbers-title">
<h2 id="numbers-title">${copy.numbersHeading(name)}</h2>
${wind && next ? html`<p><time datetime="${date}">${longDate(date, language)}</time> · ${hour.format(next.from)}–${hour.format(next.to + 1)}</p>` : html`<p>${copy.noForecast}.</p>`}
${facts.length ? html`<dl class="adv-numbers">${facts.map(([label, value]) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}</dl>` : ''}
${weather.modelState === 'held' && weather.modelAge !== null ? html`<p class="adv-note">${copy.modelAge(weather.modelAge)}</p>` : ''}
<p class="adv-note">${copy.numbersNote}</p>
</section>
<section class="adv-card" aria-labelledby="warnings-title">
<h2 id="warnings-title">${copy.warningsHeading}</h2>
${weather.warnings.length ? html`<ul class="adv-list">${weather.warnings.map(w => {
    const areas = (['bay', 'coastal', 'offshore'] as const).filter(k => weather.waters?.[k] === w.zone).map(k => copy.portAdvisory[k]).join(', ');
    const words = (copy.portAdvisory.events[w.event.trim().toLowerCase()] ?? w.event).replace(/^(?:an?|una?) /, '');
    return html`<li><strong>${words.charAt(0).toUpperCase() + words.slice(1)}</strong>${areas ? ` ${areas}` : ''}${w.end > now ? ` · ${copy.warningEnds(time.format(w.end))}` : ''}${w.expiredAt !== null ? ` · ${copy.portAdvisory.expired(time.format(w.expiredAt))}` : ''}</li>`;
  })}</ul>` : weather.checkedAt ? html`<p>${copy.warningsNone}</p>` : ''}
<p class="adv-note">${weather.checkedAt ? copy.warningsChecked(time.format(Date.parse(weather.checkedAt))) : copy.uncheckedAlerts} <a href="${marineForecastURL(weather.forecastZone)}" rel="noopener">${copy.marineForecast}</a></p>
</section>`;
}

/** What the "fix or remove" page shows: the form (with what was typed and its fault), the answer, or that this sender has sent enough today. */
export type FixView = {show: 'form'; kind?: Kind | null; what?: string; reach?: string; fault?: FormFault | null} | {show: Kind} | {show: 'enough'};

export function fixPage(place: BoatPlace, view: FixView, language: PageLanguage, settings: SiteSettings): string {
  const {vessel, path} = place, copy = copyFor(language), fix = copy.fix, lang = language === 'es' ? '?lang=es' : '';
  const title = fix.title(vessel.name), gone = view.show === 'remove' && !place.draft;   // no link back to a page that has come down
  const radio = (kind: Kind, label: string, help: string): Html => html`<label class="adv-choice"><input type="radio" name="kind" value="${kind}" required${view.show === 'form' && view.kind === kind ? html` checked` : ''}><span><strong>${label}</strong><br>${help}</span></label>`;
  const body = html`${draftNote(place, language)}<header class="adv-title"><h1>${title}</h1></header>
<section class="adv-card" aria-label="${title}">
${view.show !== 'form' ? html`<p role="status">${view.show === 'enough' ? fix.enough : view.show === 'fix' ? fix.fixSent : place.draft ? fix.draftRemoveSent : fix.removeSent}</p>`
  : html`${view.fault ? html`<p id="fix-fault" class="adv-warn" role="alert">${fix.faults[view.fault]}</p>` : ''}
<form method="post" action="${path}/fix${lang}" class="adv-form"${view.fault ? html` aria-describedby="fix-fault"` : ''}>
<fieldset><legend>${fix.question}</legend>
${radio('fix', fix.fixLabel, fix.fixHelp)}
${radio('remove', fix.removeLabel, fix.removeHelp)}
</fieldset>
<label for="fix-what">${fix.what}</label>
<textarea id="fix-what" name="what" rows="4" maxlength="${MAX_WHAT}">${view.what}</textarea>
<label for="fix-reach">${fix.reach}</label>
<input id="fix-reach" name="reach" type="text" maxlength="${MAX_REACH}" autocomplete="off" value="${view.reach ?? ''}">
<p class="adv-note">${fix.erase}</p>
<p class="adv-note">${fix.privacy}</p>
<button type="submit" class="adv-button">${fix.send}</button>
</form>`}
</section>
${gone ? '' : html`<p><a class="adv-fix" href="${path}${lang}">${fix.back(vessel.name)}</a></p>`}`;
  return layout({language, kind: 'boat', path: `${path}/fix`, title: `${title} · SkipperCast`, description: title, image: null, crumbs: [{name: vessel.name, path: gone ? null : path}, {name: copy.fixLink, path: `${path}/fix`}],
    region: vessel.region, noindex: true, advisor: false, light: true, body}, {...settings, number: null});
}
