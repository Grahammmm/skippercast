import {FISHING_COPY} from '../../../web/advisor/fishing-copy.ts';
import {PORT_PLAN_COPY} from '../../../web/advisor/port-plan-copy.ts';
import {copyFor, html} from './render.ts';
import {fishingSeason, MONTH_REVIEWED, MONTH_SOURCE} from './fishing-season.ts';
import {FISHING_MODES, fishingOutlook} from './fishing-score.ts';
import {PROTECTED} from '../vision/species.ts';
import type {PageLanguage} from '../../../web/advisor/copy.ts';

type Context = Parameters<typeof fishingOutlook>[0];
type Target = {key: string; name: string; age?: number};
const color = (n: number | null) => n === null ? 'no-rating' : n < 4 ? 'low-rating' : n < 7 ? 'mid-rating' : 'high-rating';

/** The cache sees a single page. The existing mode picker on this device
 * switches Fishing. Comfort always describes the reference boat. */
export function portRatings(ctx: Context, language: PageLanguage, hour: Intl.DateTimeFormat, target?: Target) {
  const {weather} = ctx, {comfort} = weather;
  const copy = copyFor(language), t = FISHING_COPY[language], labels = PORT_PLAN_COPY[language];
  const block = weather.next ?? weather.blocks.at(-1)!;
  const window = `${hour.format(block.from)}–${hour.format(block.to + 1)}`;
  const fmt = new Intl.NumberFormat(language, {maximumFractionDigits: 1});
  const marks = FISHING_MODES.map(mode => {
    const shore = mode === 'shore' || mode === 'pier';
    const result = fishingOutlook(ctx, mode, shore ? undefined : target);
    const {value, season, used, recent} = result;
    const zone = season.district ?? t.region[season.area as keyof typeof t.region];
    const fish = season.target && target ? target.name : t.mixedFish;
    const measured = weather.hourly.find(h => h.at === used.at)!;
    const values = [season.points, used.water, used.light, recent, -used.penalty, used.cap];
    const explanation = values.map((v, i) => t.parts[i] + ' ' + fmt.format(v || 0)).join(' · ');
    const match = mode === 'boat' ? 'all boat' : mode;
    const hide = mode === 'boat' ? '' : html` hidden`;
    return {result, match, hide,
      rating: html`<div class="${color(value)}" data-trip-for="${match}"${hide}><dt>${copy.ratings[0]}</dt><dd>${value}<small>/10</small></dd></div>`,
      label: html`<span data-trip-for="${match}"${hide}>${labels[mode]} · ${weather.next ? window : t.finished}</span>`,
      basis: html`<p data-trip-for="${match}"${hide}><strong>${labels[mode]} · ${fish} · ${zone}</strong><br>
${season.district ? '' : t.regional} ${shore ? t.shore : t.boats}
${recent ? t.evidence : t.noEvidence} ${measured.comfort === null || used.partial ? t.weatherGap : ''} ${used.tide ? '' : t.noTide}<br>
${hour.format(used.at)} · ${explanation}</p>`};
  });
  // An expired tab can still show a dated, mixed-fish seasonal reference.
  // Use no hourly or report bonuses. Keep any caution ceiling in force.
  const month = marks.map(({result: {mode, used}, match, hide}) => {
    const shore = mode === 'shore' || mode === 'pier';
    const points = fishingSeason(ctx.date, undefined, ctx.id, shore).points;
    const ceiling = weather.warnings.length || weather.thunder || (!shore && weather.barAt !== undefined)
      ? used.cap : 10;
    return html`<span data-trip-for="${match}"${hide}>${copy.ratings[0]} · ${Math.round(Math.min(points, ceiling))}/10 · ${t.monthOnly} · ${ctx.date.slice(0, 7)}</span>`;
  });
  const ratings = html`<dl class="adv-port-ratings">${marks.map(m => m.rating)}
<div class="${color(comfort)}"><dt>${copy.ratings[1]}</dt><dd>${comfort ?? '–'}<small>/10</small></dd></div></dl>
<p class="adv-note adv-outlook">${t.monthly} · ${marks.map(m => m.label)} <a href="#score-basis" aria-label="${t.info}"><svg aria-hidden="true" width="21" height="21" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="10" cy="10" r="8"/><path d="M10 9.5v4M10 6.5v.1"/></svg></a></p>`;
  const basis = html`<section id="score-basis" data-port-forecast tabindex="-1" aria-labelledby="score-title">
<h3 id="score-title">${t.monthly}</h3>
<p>${copy.fishingNote}</p>
${marks.map(m => m.basis)}
<p>${t.timing} ${t.costs}</p>
<p>${t.history} <a href="${MONTH_SOURCE}">${t.credit}</a> · ${MONTH_REVIEWED}</p>
</section>`;
  // The fish links compare the same block as the headline. Group equal
  // readings so a single mixed estimate need not render four times.
  const caption = html`<p data-port-forecast class="adv-note">${copy.ratings[0]} · ${marks.map(m => m.label)}<br>${t.fishSeason}</p>`;
  // Only the chart needs all twelve hours. Each fish compares the same
  // two readings as the headline, including the last block after 6 pm.
  const hourly = weather.hourly.filter(h => h.at >= block.from && h.at <= block.to);
  const comparison = {...ctx, weather: {...weather, hourly}};
  function byFish(key: string, closed: boolean, age?: number) {
    if (closed || PROTECTED.some(p => p.key === key && p.must_release)) return html`<span data-port-forecast>0/10</span>`;
    const entries = new Map<string, string[]>();
    for (const {result: {mode}, match} of marks) {
      const {value, season} = fishingOutlook(comparison, mode, {key, age});
      const note = !season.target ? t.mixedFish : !season.district ? t.wider : '';
      const label = value + '/10' + (note ? ' · ' + note : '');
      const modes = entries.get(label) ?? [];
      modes.push(match);
      entries.set(label, modes);
    }
    return [...entries].map(([label, modes], i) =>
      html`<span data-port-forecast data-trip-for="${modes.join(' ')}"${i ? html` hidden` : ''}>${label}</span>`);
  }
  return {ratings, basis, marks, month, caption, byFish};
}
