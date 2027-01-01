import {getTimes} from 'suncalc';
import {parseTripDate, windowEpochs} from '../answers/conditions.ts';
import {addDays, localDate, pacificMinute, PACIFIC} from '../answers/time.ts';
import {tidePrediction, tideTurnSeries} from '../answers/tide-predictions.ts';
import {dailyFeed, feedReader} from '../data/feeds.ts';
import {regionConfig} from '../data/regions.ts';
import {PORT_IDS, portForecastPoint, portName, portPlace, portRegion} from '../links.ts';
import {tideHole} from '../pages/tide-gap.ts';
import type {AdvisorTool} from './tool.ts';

const zone = new Intl.DateTimeFormat('en-US', {timeZone: PACIFIC, timeZoneName: 'short'});
const localClock = (at: number) => ({
  local_time: pacificMinute(at),
  zone: zone.formatToParts(at).find(part => part.type === 'timeZoneName')?.value,
});

function daylight(date: string, place: ReturnType<typeof portPlace>) {
  if (!place) return {sunrise: null, sunset: null};
  // Same date anchor and port coordinates as pages/port.ts.
  const {sunrise, sunset} = getTimes(new Date(`${date}T20:00:00Z`), ...place);
  const onDay = (at: Date | null): at is Date => at !== null && Number.isFinite(+at) && localDate(+at) === date;
  if (!onDay(sunrise) || !onDay(sunset) || +sunset <= +sunrise) return {sunrise: null, sunset: null};
  return {sunrise: localClock(+sunrise), sunset: localClock(+sunset)};
}

const noTide = (reason: string) => ({available: false, reason});

function tidesOn(date: string, prediction: Awaited<ReturnType<typeof tidePrediction>>, stations: {tide?: string; tide_name?: string} | undefined) {
  if (!prediction.tides || prediction.retrieved === null) return noTide(prediction.reason ?? 'missing_predictions');
  if (!prediction.snapshotFresh) return noTide('stale_predictions');
  const {turns, unreadable} = tideTurnSeries(prediction.tides);
  if (unreadable) return noTide('unreadable_predictions');
  const first = turns[0], last = turns.at(-1);
  if (!first || !last || date < localDate(first[0] * 1000) || date > localDate(last[0] * 1000))
    return noTide('outside_stored_predictions');
  const startOf = (day: string) => windowEpochs(day, PACIFIC, {start: 0, end: 0})[0] / 1000;
  const from = startOf(date), to = startOf(addDays(date, 1));
  const inDay = turns.filter(([at]) => at >= from && at < to);
  const before = turns.findLast(([at]) => at < from), after = turns.find(([at]) => at >= to);
  if ([before, ...inDay, after].some(turn => turn && !Number.isFinite(turn[2])) || tideHole(turns, from, to, stations?.tide))
    return noTide('missing_or_conflicting_turn');
  return {available: true, station: {id: stations?.tide, name: stations?.tide_name ?? null},
    retrieved_at: new Date(prediction.retrieved).toISOString(),
    events: inDay.map(([at, type, height_ft]) => ({...localClock(at * 1000), type: type === 'H' ? 'high' : 'low', height_ft}))};
}

export const getTides: AdvisorTool = {
  name: 'get_tides',
  description: 'NOAA high and low tide predictions in local Pacific time and feet, plus local sunrise and sunset. Use the exact port ID. If the port is unclear, ask which port. Report when tides are unavailable and why, and give daylight when available.',
  input_schema: {type: 'object', additionalProperties: false, required: ['port'], properties: {
    port: {type: 'string', enum: [...PORT_IDS]},
    date: {type: 'string', description: 'YYYY-MM-DD or the person’s words, such as Saturday, this weekend or mañana'},
  }},
  roles: ['angler', 'skipper', 'crew'],
  intent: 'tides',
  async run(input, ctx) {
    const {port} = input;
    if (typeof port !== 'string' || !PORT_IDS.has(port)) throw new Error('unknown port');
    const asked = typeof input.date === 'string' ? input.date.trim() : '';
    const when = parseTripDate(asked, ctx.now);
    if (asked && !when.parsed) return {result: {error: 'date not understood'}};
    const head = {port, port_name: portName(port), timezone: PACIFIC,
      note: 'These are tide predictions. They do not report water depth or the condition of a harbor entrance.'};
    const place = portPlace(port);
    const region = regionConfig(portRegion(port));
    const point = region?.forecast_points?.find(p => p.id === portForecastPoint(port));
    const stations = point?.context ? region?.contexts?.[point.context]?.stations : point ? region?.stations : undefined;
    const read = feedReader(ctx.deps);
    const prediction = !when.past && region && stations?.tide
      ? await tidePrediction(await dailyFeed(region, read), stations.tide, region, point, ctx.now, read) : null;
    return {result: {...head, days: when.dates.map(date => ({date, ...daylight(date, place),
      tide: when.past ? noTide('date_has_passed') : prediction ? tidesOn(date, prediction, stations) : noTide('no_tide_station'),
    }))}};
  },
};
