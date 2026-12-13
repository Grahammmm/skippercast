#!/usr/bin/env node
// Fish Brain FB05 (specs 014 FB05, AGE-2238): freeze today plus the next six Pacific dates from ONE published forecast issue
// for the week selector (server/advisor/fish-brain-week.ts), into catalog/advisor/fish-brain-week.json. Each date is FB04's
// frozen day (scripts/advisor/freeze-fish-brain-day.mjs freezeDay, unchanged) from the same two feed files, so every date
// shares one issue time, one as-of clock, one alert audit and one closure screen; only the hours differ. A date the issue
// has no hours for is kept as "no forecast" with its reason: the week never stretches a shorter model or today's data
// to a later date. Replays read this pinned file, never "latest".
//
//   node scripts/advisor/freeze-fish-brain-week.mjs <intelligence.json> <daily.json>
//
// "Today" is the Pacific date of the forecast issue. Public inputs only: no profile, request or private place.
// Wave 2 np (AGE-2378): `--near <intelligence.json>` passes the same run's Cambria and San Simeon feed to every date's
// freezeDay, so each date carries the index's nearer points too.
import {readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {freezeDay} from './freeze-fish-brain-day.mjs';

const ROOT = new URL('../../', import.meta.url);
export const OUT = 'catalog/advisor/fish-brain-week.json';
export const VERSION = 'fb05-week-v1';
export const WEEK_DAYS = 7;
const TZ = 'America/Los_Angeles';
const NO_HOURS = /^no \d{4}-\d{2}-\d{2} hours at /;
export const NO_FORECAST = 'the issued forecast has no hours for this date';

const dateIn = new Intl.DateTimeFormat('en-CA', {timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'});
/** The Pacific date of an instant. */
export const pacificDate = iso => dateIn.format(new Date(iso));
/** A calendar date n days after `date` (YYYY-MM-DD). */
export const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The frozen week from the two published feeds' raw texts (and, optionally, the same run's wave bulletin: wave 2 e6;
 *  and its Cambria and San Simeon feed: wave 2 np). */
export function freezeWeek({intelText, dailyText, root = ROOT, systemsText = null, nearText = null}) {
  const intel = JSON.parse(intelText);
  const today = pacificDate(intel.generated_at);
  const dates = [];
  let shared = null;
  for (let i = 0; i < WEEK_DAYS; i++) {
    const date = addDays(today, i);
    let day;
    try {
      day = freezeDay({intelText, dailyText, date, root, systemsText, nearText});
    } catch (e) {
      if (!NO_HOURS.test(e.message)) throw e;
      dates.push({date, points: null, why: NO_FORECAST});
      continue;
    }
    // Wave 2 ob: the buoy records are the day card's advice line only; the week answers never read them. Wave 2 wl: nor
    // the tide gauge readings.
    const {points, date: _date, version: dayVersion, method: _method, buoys: _buoys, water_level: _gauge, ...rest} = day;
    shared ??= {day_version: dayVersion, ...rest};
    dates.push({date, points});
  }
  if (!shared) throw new Error(`the issued forecast covers none of ${today} and the next ${WEEK_DAYS - 1} dates`);
  const {schema_version: _s, label: _l, timezone: _t, ...rest} = shared;
  return {
    schema_version: 1, version: VERSION, label: 'early, unproven', timezone: TZ, today, horizon_days: WEEK_DAYS, ...rest,
    method: `Today plus the next ${WEEK_DAYS - 1} Pacific dates from one as-issued public forecast (scripts/advisor/freeze-fish-brain-week.mjs), each date frozen by FB04's freezeDay from the same published intelligence and daily feeds without change. Offshore model waves, not surf; alerts as audited by the daily feed at issue time, not a live check for later dates; closures screened against the published CDFW geometry, not a legal finding. A date the issue has no hours for is no forecast. as_of is the latest of the forecast issue and its alert and closure checks: replays run as of it.`
      + (rest.sources.systems ? ` Wave systems at avila: the same GFS-Wave run's station bulletin at point ${rest.sources.systems.station} (sources.systems), as in freezeDay.` : '')
      + (rest.sources.near_intelligence ? ` Nearer points: ${rest.sources.near_intelligence.points.join(', ')} from the same runs' Cambria and San Simeon feed (sources.near_intelligence), as in freezeDay.` : '')
      + (dates.some(d => d.points && Object.values(d.points).some(p => p.hours.some(h => Object.hasOwn(h, 'rain_mm'))))
        ? ' Rain: rain_mm is the GFS run\'s precipitation in mm over the hour before each hour\'s time, as in freezeDay.' : '')
      + (dates.some(d => d.points && Object.values(d.points).some(p => p.hours.some(h => Object.hasOwn(h, 'wx_code'))))
        ? ' Weather code: wx_code is the GFS run\'s WMO weather code for each hour, as in freezeDay.' : '')
      + (rest.hrrr ? ` HRRR: hrrr is the daily feed's NOAA HRRR 3 km wind and gust (run ${rest.hrrr.run}, last step ${rest.hrrr.last_step}) on the hours it covers, as in freezeDay (its retrieval does not move as_of; one later than as_of is wind_as_of, the wind limits' own evaluation time).` : '')
      + (rest.ecmwf ? ` ECMWF: ecmwf is the same feed's ECMWF IFS wind and gust (run ${rest.ecmwf.wind?.run ?? 'none'}) and WAM wave height (run ${rest.ecmwf.waves?.run ?? 'none'}) on each hour, as in freezeDay.` : '')
      + (rest.rules_watch && rest.rules_watch.status !== 'missing' ? ' Rules watch: rules_watch is the daily feed\'s watch of CDFW\'s In-season changes page, as in freezeDay.' : '')
      + (rest.groundfish_watch && rest.groundfish_watch.status !== 'missing' ? ' Groundfish watch: groundfish_watch is the daily feed\'s watch of CDFW\'s Groundfish Summary page, as in freezeDay.' : '')
      + (Array.isArray(rest.mpa_watch) && rest.mpa_watch.some(w => w.status !== 'missing') ? ' Protected-area watch: mpa_watch is the daily feed\'s watches of CDFW\'s protected-area pages, as in freezeDay.' : '')
      + (Array.isArray(rest.book_watch) && rest.book_watch.some(w => w.status !== 'missing') ? ' Booklet watch: book_watch is the daily feed\'s watches of CDFW\'s ocean sport fishing booklet and General ocean fishing rules page, as in freezeDay.' : ''),
    dates,
  };
}

export const render = week => `${JSON.stringify(week, null, 1)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), at = args.indexOf('--systems');
  const systemsPath = at < 0 ? null : args.splice(at, 2)[1];
  const nt = args.indexOf('--near'), nearPath = nt < 0 ? null : args.splice(nt, 2)[1];
  const [intelPath, dailyPath] = args;
  if (!intelPath || !dailyPath || (at >= 0 && !systemsPath) || (nt >= 0 && !nearPath))
    throw new Error('usage: freeze-fish-brain-week.mjs <intelligence.json> <daily.json> [--systems <gfswave.46215.bull>] [--near <cambria-san-simeon intelligence.json>]');
  const week = freezeWeek({intelText: readFileSync(intelPath, 'utf8'), dailyText: readFileSync(dailyPath, 'utf8'),
    systemsText: systemsPath ? readFileSync(systemsPath, 'utf8') : null, nearText: nearPath ? readFileSync(nearPath, 'utf8') : null});
  writeFileSync(new URL(OUT, ROOT), render(week));
  console.log(`${OUT}: from ${week.today}, issued ${week.issued_at}, as of ${week.as_of}`);
  for (const d of week.dates) console.log(`  ${d.date}: ${d.points ? Object.entries(d.points).map(([n, p]) => `${n} ${p.hours.length} h`).join(', ') : d.why}`);
}
