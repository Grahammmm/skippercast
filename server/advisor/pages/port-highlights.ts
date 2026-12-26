// Annual public statistics only. Never mix trip reports into a total, or
// treat the reporting fleet as a directory of boats available to book.
import annual from '../../../catalog/advisor/port-highlights.json' with {type: 'json'};
import guides from '../../../catalog/advisor/species-pages.json' with {type: 'json'};
import access from '../../../catalog/advisor/port-access.json' with {type: 'json'};
import {HIGHLIGHT_COPY} from '../../../web/advisor/highlight-copy.ts';
import type {PageLanguage} from '../../../web/advisor/copy.ts';
import {peakMonths, MONTH_REVIEWED, MONTH_SOURCE} from './fishing-season.ts';
import {html} from './render.ts';

export function portHighlights(id: string, language: PageLanguage, speciesLinks = true) {
  const area = annual.areas.find(a => a.ports.includes(id));
  const site = access.ports[id as keyof typeof access.ports];
  if (!area || !site) return null;
  const t = HIGHLIGHT_COPY[language], es = language === 'es';
  const locale = es ? 'es-US' : 'en-US';
  const peak = peakMonths(id, area.guides[0]!);
  const month = new Intl.DateTimeFormat(locale, {month: 'short', timeZone: 'UTC'});
  const months = peak && new Intl.ListFormat(locale).format(peak.months.map(i => month.format(Date.UTC(2000, i, 1))));
  const number = new Intl.NumberFormat(locale).format(area.kept);
  const name = (key: string) => guides.species[key as keyof typeof guides.species].names[language];
  const fish = name(area.guides[0]!).toLocaleLowerCase(locale);
  const {launch, shore, kayak} = site;
  const facilities = [launch.kind === 'ramp' ? t.ramp : launch.kind === 'hoist' ? t.hoist : t.tractor,
    shore && ('closed' in shore && shore.closed ? t.closed : shore.kind === 'pier' ? t.pier : t.jetty),
    kayak?.kind === 'launch' && t.kayak].filter(Boolean).join(' · ');
  const strip = html`<section class="adv-highlights" aria-labelledby="highlights-title">
<div><h2 id="highlights-title">${t.title}</h2><a href="${annual.source}">CDFW · ${annual.year}</a></div>
<p><strong>${annual.nearby_only.includes(id) ? t.nearby + ' · ' : ''}${area.area}</strong><br>${t.landings(area.boats, number, fish)}</p>
<ul>${area.guides.map(key => html`<li>${speciesLinks ? html`<a href="/species/${key}${es ? '?lang=es' : ''}">${name(key)}</a>` : name(key)}</li>`)}</ul>
${months ? html`<p>${t.peak(months)}</p>` : ''}
<p class="adv-note">${t.listed} · ${facilities}</p>
</section>`;
  const evidence = html`<p><a href="${annual.guide}">${t.source}</a> · ${annual.year} · ${area.area} · ${annual.reviewed_at}. ${t.note}</p>
${peak ? html`<p>${t.basis(fish, peak.district)} <a href="${MONTH_SOURCE}">RecFIN CTE001</a> · ${MONTH_REVIEWED}</p>` : ''}`;
  return {strip, evidence};
}
