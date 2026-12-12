// The same Pacific hours and score components as the headline. Never
// connect across a missing weather reading. Server HTML includes every
// mark and an equivalent text description even without the slider.
import type {portRatings} from './port-ratings.ts';
import type {portWeather} from './port-weather.ts';
import type {PageLanguage} from '../../../web/advisor/copy.ts';
import {FISHING_COPY} from '../../../web/advisor/fishing-copy.ts';
import {copyFor, html} from './render.ts';

type Mark = number | null;
function trace(values: Mark[]) {
  const path = values.map((n, i) => n === null ? '' : (values[i - 1] == null ? 'M' : 'L') + i * 24 + ' ' + (100 - n * 10).toFixed(1)).join('');
  // Wider spacing for comfort dots leaves the solid Fishing line visible
  // when both series are at the same level.
  const dots = values.flatMap((n, i) => n === null ? [] : [`M${i * 24} ${(100 - n * 10).toFixed(1)}h0.01`]);
  return html`<svg aria-hidden="true" viewBox="0 0 264 100" preserveAspectRatio="none">
<path d="${path}"/><path d="${dots.join('')}"/></svg>`;
}

export function portChart(weather: Awaited<ReturnType<typeof portWeather>>, marks: ReturnType<typeof portRatings>['marks'],
  language: PageLanguage, hour: Intl.DateTimeFormat, now: number) {
  const t = FISHING_COPY[language], copy = copyFor(language);
  const labels = weather.hourly.map(h => hour.format(h.at));
  const initial = Math.max(0, weather.hourly.filter(h => h.at <= now).length - 1);
  const series = (values: Mark[], label: string) => {
    const detail = labels.map((text, i) => text + ' ' + (values[i] ?? t.noValue)).join(', ');
    return html`<span role="img" aria-label="${label} · ${detail}" data-points="${values.join(',')}">${trace(values)}</span>`;
  };
  const riding = weather.hourly.map(h => h.comfort);
  const available = riding.some(n => n !== null);
  return html`<section class="adv-card adv-chart" aria-labelledby="water-title" data-chart data-hours="${labels.join('|')}">
<div class="adv-plot-head"><h2 id="water-title">${copy.waterToday}</h2><strong data-hour></strong></div>
<div class="adv-legend">
<span>${copy.ratings[0]} <b data-fish></b></span>
${available ? html`<span>${copy.ratings[1]} <b data-comfort></b></span>` : ''}
</div>
<div class="adv-axis"><div aria-hidden="true"><span>10</span><span>5</span><span>0</span></div>
<div class="adv-lines">${marks.map(m => html`<div data-trip-for="${m.match}"${m.hide}>${series(m.result.hours.map(h => h.value), copy.ratings[0]!)}</div>`)}
${available ? html`<div class="adv-comfort-line">${series(riding, copy.ratings[1]!)}</div>` : ''}
<svg class="adv-cursor" viewBox="0 0 264 100" preserveAspectRatio="none" aria-hidden="true"><line y1="0" y2="100"/></svg>
<input type="range" hidden min="0" max="${labels.length - 1}" value="${initial}" aria-label="${t.hour}" data-missing="${t.noValue}">
</div></div>
<div class="adv-clock" aria-hidden="true">${[0, 3, 6, 9, 11].map(i => html`<span>${labels[i]}</span>`)}</div>
<p class="adv-note" hidden data-scrub-help>${t.scrub}</p>
</section>`;
}
