// Hour by hour (BF-hourly-table): web/hourly-table.ts's rows for the dock's
// day, below the Conditions chart. The dock's hour is the current row
// (aria-current), kept in view inside the table's own scroll box, so the page
// never jumps; scrolling is instant, never smooth. Each row's time is a button
// that moves the dock (and so the chart cursor and the map) to that hour.
import {useEffect, useRef} from 'preact/hooks';
import {activeBoatFactors} from '../../../dist/boat-handling.js';
import type {Series} from '../../../packages/coast/src/charts/series.ts';
import {FAMILIES, type ConditionsForecast} from '../../conditions.ts';
import {hourlyCells, hourlyTable, limitText, NO_FORECAST, overLimits} from '../../hourly-table.ts';
import {language, localeOf, t, type Language, type StringId} from '../../i18n.ts';
import {hasOwnLimits, limitsFor} from '../../limits.ts';
import {profile} from '../../state.ts';
import type {BoatFactors} from '../../score.ts';
import {units} from '../../unit-choice.ts';
import {WIND_SPEED} from '../../units.ts';
import {hourText, localParts, selectHour, zoneName} from '../TimeDock.tsx';
import '../../brief/brief-print.css';
import './hourly-table.css';

const HEADERS: readonly StringId[] = ['hourly.h.wind', 'hourly.h.gust', 'hourly.h.seas', 'hourly.h.swell', 'hourly.h.second', 'hourly.h.chop', 'hourly.h.tide', 'hourly.h.vis', 'hourly.h.score'];
// Heading and cell switch together for the feet-only print layout.
const screenAndPrint = (screen: string, print?: string) => print && print !== screen
  ? <><span class="app-screen-height">{screen}</span><span class="app-print-height">{print}</span></>
  : screen;
/** Direction words come from hourlyCells; Spanish writes the decimal comma, the digits unchanged. */
const cellText = (cell: string, lang: Language): string => lang === 'en' ? cell : cell.replace(/(\d)\.(\d)/g, '$1,$2');

export function HourlyTable({forecast, tide, at, tz, now}: {forecast: ConditionsForecast | null; tide: Series | null; at: number; tz: string; now: Date}) {
  const lang = language.value, {wind, height} = units.value;
  const box = useRef<HTMLDivElement>(null);
  const local = localParts(new Date(at), tz), {rows, note} = hourlyTable(forecast, tide, local.day, tz, now, activeBoatFactors() as BoatFactors);
  useEffect(() => {
    const el = box.current, row = el?.querySelector<HTMLElement>('tr[aria-current="true"]');
    if (!el || !row) return;
    const b = el.getBoundingClientRect(), r = row.getBoundingClientRect(), head = el.querySelector('thead')?.getBoundingClientRect().height ?? 0;
    const up = r.top - b.top - head, down = r.bottom - b.bottom;
    if (up < 0) el.scrollTop += up; else if (down > 0) el.scrollTop += down;
  }, [at, rows.length]);
  const limits = hasOwnLimits(profile.value) ? limitsFor(profile.value) : null;
  const marked = rows.map(r => overLimits(r, limits)), anyMarked = marked.some(m => m.wind || m.gust || m.seas);
  const hourOf = (ms: number) => localParts(new Date(ms), tz).hour;
  const label = (ms: number) => rows.filter(x => hourOf(x.ms) === hourOf(ms)).length > 1 ? `${hourText(hourOf(ms), lang)} ${zoneName(new Date(ms), tz)}` : hourText(hourOf(ms), lang);
  const day = lang === 'en' ? local.weekday : new Intl.DateTimeFormat(localeOf(lang), {timeZone: tz, weekday: 'long'}).format(new Date(at));
  const caption = <caption>{t('hourly.caption', lang, {day})}</caption>;
  if (!rows.length) return <div class="app-hourly"><table>{caption}</table><p class="app-empty">{note === NO_FORECAST ? t('hourly.none', lang) : note}</p></div>;
  return (
    <div class="app-hourly">
      <p id="app-hourly-source" class="app-hourly-note">{t('hourly.source', lang, {model: FAMILIES.gfs.label})}</p>
      <div class="app-hourly-box" ref={box} role="region" aria-label={t('hourly.aria', lang)} aria-describedby="app-hourly-source" tabIndex={0}>
        <table>
          {caption}
          <thead><tr><th scope="col">{t('hourly.time', lang)}</th>{HEADERS.map(h => {
            const label = (unit: string) => t(h, lang, {wind: WIND_SPEED[wind].label, height: unit});
            return <th key={h} scope="col">{screenAndPrint(label(height), height === 'm' ? label('ft') : undefined)}</th>;
          })}</tr></thead>
          <tbody>
            {rows.map((r, ri) => {
              const feet = height === 'm' ? hourlyCells(r, lang, wind) : null;
              return (
                <tr key={r.at} data-at={r.at} aria-current={r.ms === at ? 'true' : undefined} class={r.ms === at ? 'is-current' : undefined}>
                  <th scope="row"><button type="button" onClick={() => selectHour(now, tz, r.ms)}>{label(r.ms)}</button></th>
                  {hourlyCells(r, lang, wind, height).map((c, i) => {
                    const f = (['wind', 'gust', 'seas'] as const)[i];
                    const print = feet?.[i];
                    const reading = screenAndPrint(cellText(c, lang), print && cellText(print, lang));
                    return <td key={i} class="ui-mono">{reading}{f && limits && marked[ri]![f] ? <span class="app-hourly-over" role="img" aria-label={t(`hourly.over.${f}`, lang, {limit: limitText(f, limits[f], lang, wind, height)})}> ▲</span> : null}</td>;
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {anyMarked ? <p class="app-hourly-note">{t('hourly.limits', lang)}</p> : null}
      {rows.some(r => r.limited && r.score !== null) ? <p class="app-hourly-note">* {t('hourly.limited', lang)}</p> : null}
    </div>
  );
}
