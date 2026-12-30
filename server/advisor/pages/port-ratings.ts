import {FISHING_COPY} from '../../../web/advisor/fishing-copy.ts';
import {weights} from '../../../web/fishing-score.ts';
import {PORT_PLAN_COPY} from '../../../web/advisor/port-plan-copy.ts';
import {PORT_SCORE_COPY} from '../../../web/advisor/port-score-copy.ts';
import {chargedCosts, longPeriodEvidence, periodAtHeight, splitWind, THRESHOLDS} from '../../../web/score.ts';
import {copyFor, html} from './render.ts';
import {fishingSeason, MONTH_REVIEWED, MONTH_SOURCE} from './fishing-season.ts';
import {FISHING_MODES, fishingOutlook} from './fishing-score.ts';
import {PROTECTED} from '../vision/species.ts';
import type {PageLanguage} from '../../../web/advisor/copy.ts';

type Context = Parameters<typeof fishingOutlook>[0];
type Target = {key: string; name: string; age?: number};
const color = (n: number | null) => n === null ? 'no-rating' : n < 4 ? 'low-rating' : n < 7 ? 'mid-rating' : 'high-rating';

type Weather = Context['weather'];
type Reasons = typeof PORT_SCORE_COPY[PageLanguage];
const alertName = (weather: Weather, language: PageLanguage) => {
  const event = weather.warnings[0]?.event.toLowerCase().trim();
  const name = (event && copyFor(language).portAdvisory.events[event]) || PORT_SCORE_COPY[language].alert;
  return name[0]!.toLocaleUpperCase(language) + name.slice(1);
};

function comfortReason(weather: Weather, language: PageLanguage, hour: Intl.DateTimeFormat, fmt: Intl.NumberFormat, list: Intl.ListFormat) {
  const t = PORT_SCORE_COPY[language], {comfort, comfortBasis: basis} = weather;
  if (!weather.next) return t.last;
  if (!weather.checked) return t.unchecked;
  if (!basis || comfort === null) return t.unavailable;
  const {rating: r, h, wet, temp, hold} = basis;
  if (hold === 'alert') return t.comfortAlert(alertName(weather, language));
  const n = fmt.format;
  const period = (v: number | null) => v === null ? '' : t.period(n(v));
  const direction = (v: number | null) => v === null ? '' : t.from(t.directions[Math.round(v / 45) % 8]!);
  // Use only the period reported with this height.
  const seas = t.seas(n(r.sea)) + period(periodAtHeight(h, r.sea));
  // A gust valid for the lighter model can still be below the displayed wind.
  const gust = r.gust !== null && r.gust >= r.wind ? n(r.gust) : null;
  const wind = t.wind(n(r.wind), gust, splitWind(h, r)) +
    (r.wind === h.wind && (r.gust === null || r.gust === h.gust) ? direction(h.wind_from) : '');
  const costs = chargedCosts(r.costs);
  const factors: [number, string][] = [[costs.seas, seas], [costs.wind, wind],
    [costs.chop + costs.short, r.chop === null ? '' : t.chop(n(r.chop)) + period(h.chop_period)],
    [costs.crossing, t.crossing], [Number(wet), t.rain], [Number(temp !== null), temp === null ? '' : t.temp(n(temp))]];
  const main = factors.sort((a, b) => b[0] - a[0]).filter(([cost, text]) => cost > 0 && text).slice(0, 2).map(([, text]) => text);
  if (hold === 'longSwell') {
    const pair = longPeriodEvidence(h);
    if (pair && pair !== 'separate') {
      const label = pair.swell ?
        t.swell(n(pair.height)) + direction(h.swell_from) : t.seas(n(pair.height));
      main.unshift(label + period(pair.period));
    }
  }
  const at = hour.format(basis.at);
  if (!hold && main.length && Object.values(costs).every(cost => cost === 0)) return t.weather(at, list.format(main));
  const feel = comfort < THRESHOLDS.noGo ? 'rough' : comfort < THRESHOLDS.go ? 'choppy' : comfort < 9 ? 'bumpy' : 'calm';
  const note = hold === 'bumpyWindow' && weather.next.barAt !== undefined ? t.comfortHold.entrance :
    hold && hold !== 'longSwell' ? t.comfortHold[hold] : '';
  return [note, t.feel(at, list.format(main.length ? main.slice(0, 2) : [seas, wind]), t.ride[feel])].filter(Boolean).join(' ');
}

function fishingReason(result: ReturnType<typeof fishingOutlook>, fish: string, month: string, weather: Weather, alert: string, t: Reasons, list: Intl.ListFormat) {
  const {season, used} = result;
  if (used.limit === 'alert' || used.drivers.warning) return t.alertLimit(alert);
  if (used.limit) return used.limit === 'readings' && !weather.checked ? t.fishUnchecked : t.fishLimits[used.limit];
  if (!weather.next) return t.fishLast;
  if (!weather.checked) return t.fishUnchecked;
  const base = season.points, level = base < 3 ? 'slow' : base < 5 ? 'fair' : 'good';
  const seasonal = t.season[level](month, fish);
  if (used.partial || used.drivers.readings) return `${t.fishLimits.readings} ${seasonal}`;
  const costs = (['waves', 'wind', 'visibility'] as const).filter(k => used.drivers[k]).map(k => t.fishCosts[k]);
  // Weather costs are available only as a total. Keep them together rather
  // than claiming a more precise rank for each kind of weather.
  const factors: [number, string][] = [[Math.abs(base - weights.neutral), seasonal],
    [used.penalty, costs.length ? t.hurts(list.format(costs)) : ''],
    [used.water, t.tide], [used.light, t.light], [used.recent, t.reports]];
  if (result.value >= 7) factors.push([Infinity, t.promising]);
  return factors.filter(([weight, words]) => weight > 0 && words).sort((a, b) => b[0] - a[0])
    .slice(0, 2).map(([, words]) => words).join(' ') || seasonal;
}

/** The cache sees a single page. The existing mode picker on this device
 * switches Fishing. Comfort always describes the reference boat. */
export function portRatings(ctx: Context, language: PageLanguage, hour: Intl.DateTimeFormat, target?: Target) {
  const {weather} = ctx, {comfort} = weather;
  const copy = copyFor(language), t = FISHING_COPY[language], labels = PORT_PLAN_COPY[language], why = PORT_SCORE_COPY[language];
  const block = weather.next ?? weather.blocks.at(-1)!;
  const window = `${hour.format(block.from)}–${hour.format(block.to + 1)}`;
  const fmt = new Intl.NumberFormat(language, {maximumFractionDigits: 1}), list = new Intl.ListFormat(language);
  const monthName = new Intl.DateTimeFormat(language, {month: 'long', timeZone: 'UTC'}).format(new Date(ctx.date));
  const alert = alertName(weather, language);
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
      reason: html`<p class="adv-note" data-score-reason="fishing" data-trip-for="${match}"${hide}><strong>${copy.ratings[0]}:</strong> ${fishingReason(result, fish.toLocaleLowerCase(language), monthName, weather, alert, why, list)}</p>`,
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
    const ceiling = weather.warnings.length || !weather.checked || weather.thunder || (!shore && weather.barAt !== undefined)
      ? used.cap : 10;
    return html`<span data-trip-for="${match}"${hide}>${copy.ratings[0]} · ${Math.round(Math.min(points, ceiling))}/10 · ${t.monthOnly} · ${ctx.date.slice(0, 7)}</span>`;
  });
  const ratings = html`<dl class="adv-port-ratings">
<div class="${color(comfort)}"><dt>${copy.ratings[1]}</dt><dd>${comfort ?? '–'}<small>/10</small></dd></div>${marks.map(m => m.rating)}</dl>
<p class="adv-note">${t.monthly} · ${marks.map(m => m.label)}</p>
<p class="adv-note" data-score-reason="comfort"><strong>${copy.ratings[1]}:</strong> ${comfortReason(weather, language, hour, fmt, list)}</p>
${marks.map(m => m.reason)}
<p class="adv-note"><a href="#score-basis">${why.how}</a></p>`;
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
