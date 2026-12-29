// One local 6 am to 6 pm outlook per port. Only use the port's bound forecast point,
// marine zones and station identities. Unavailable inputs never become calm.
import {alertOrder} from '../../../packages/coast/src/alert-order.ts';
import {ADVISORY, marineNotices, advisoryCheckTime, forecastPointsMatch, forecastSample, readHour, windowsAt, windowEpochs, withForecastClock} from '../answers/conditions.ts';
import {COMFORT_WORD} from '../answers/comfort.ts';
import {advisorBarWindow, BAR_PORTS, tideEvents} from '../answers/bar.ts';
import {forecastClock, forecastDeadline} from '../answers/forecast-clock.ts';
import {ALERT_CHECK_MAX_HOURS, alertCheckCurrent} from '../score/best-bets.ts';
import {dailyFeed, intelligenceFeed, feedReader, type FeedReader} from '../data/feeds.ts';
import {tideRegionFor} from '../data/regions.ts';
import {addDays} from '../answers/time.ts';
import {portForecastPoint} from '../links.ts';
import {readingState, sourceStation, stationClock, STATION_OBSERVATION_STALE_HOURS, STATION_PREDICTION_STALE_HOURS} from '../../../web/station-label.ts';
import {longPeriodEvidence, periodAtHeight, rateComfort, THRESHOLDS} from '../../../web/score.ts';
import {weights} from '../../../web/fishing-score.ts';
import type {ExternalJSON, ForecastPoint, Region, RegionStations} from '../../types.ts';
import {tideHole} from './tide-gap.ts';
import type {PageDeps} from './data.ts';

const HOUR = 3600000;
const HOURS = [6, 8, 10, 12, 14, 16] as const;
// Open-Meteo's hourly weather code table includes 97 (heavy thunderstorm).
const THUNDER = new Set([95, 96, 97, 99]);
// Remaining NWS Marine Weather Message products for the port outlook.
// A zone advisory can disagree with the hourly model at one point.
// https://www.weather.gov/marine/mwwinfo
const PORT_ALERTS = new Set([
  'dense fog advisory', 'dense smoke advisory', 'low water advisory', 'ashfall advisory',
  'brisk wind advisory', 'freezing spray advisory', 'heavy freezing spray watch', 'heavy freezing spray warning',
  'storm watch', 'tropical storm watch', 'hurricane watch', 'hurricane warning', 'storm surge watch', 'storm surge warning',
]);
// Lead with warnings across all zones, then advisories and watches (NWSI 10-315, p. 23).
// Preserve the feed reader's ordering for ties.
export {alertOrder};

export type Ride = 'nice' | 'bumpy' | 'rough' | 'unknown';

/**
 * Combined seas of one hour, for every page and the widget: the higher wave model, as the ride rating reads them.
 * The second model never fills a gap in the first, so a missing or negative NOAA height is null, not a lower number.
 */
export const combinedSeas = (h: Pick<ReturnType<typeof readHour>, 'sea' | 'other_sea'>): number | null =>
  h.sea !== null && h.sea >= 0 ? Math.max(h.sea, h.other_sea ?? 0) : null;

type Bulletin = {event: string; zone: string; start: number; end: number; expires: number};
type Hazard = Omit<Bulletin, 'expires'>;
const bulletinTime = (value: unknown): number => typeof value === 'string' ? Date.parse(value) : NaN;
const coversRemaining = (next: Hazard, prior: Hazard, now: number): boolean =>
  next.zone === prior.zone && next.event === prior.event && next.start <= Math.max(prior.start, now) && next.end >= prior.end;

async function currentBulletins(zones: readonly string[], now: number, read: FeedReader): Promise<Bulletin[]> {
  // Use the existing anonymous NWS feed cache and transport checks. Wait
  // at most 2.5 seconds before falling back to the known warning.
  const checks = Promise.all(zones.filter(zone => /^PZZ\d{3}$/.test(zone)).map(async zone => {
    const feed = await read('https://api.weather.gov/alerts/active?zone=' + zone).catch(() => null);
    if (feed?.type !== 'FeatureCollection' || !Array.isArray(feed.features) || feed.pagination?.next != null) return [];
    const features: ExternalJSON[] = feed.features;
    return features.flatMap(feature => {
      const p = feature?.properties;
      if (p?.status !== 'Actual' || !['Alert', 'Update'].includes(p.messageType) || typeof p.event !== 'string' ||
          !Array.isArray(p.geocode?.UGC) || !p.geocode.UGC.includes(zone)) return [];
      if (!ADVISORY.test(p.event) && !PORT_ALERTS.has(p.event.trim().toLowerCase())) return [];
      const start = bulletinTime(p.onset ?? p.effective), end = bulletinTime(p.ends), expires = bulletinTime(p.expires);
      if (!Number.isFinite(start) || !(expires > now) || (Number.isFinite(end) && end <= Math.max(start, now))) return [];
      return [{zone, event: p.event, start, end, expires}];
    });
  }));
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<Bulletin[][]>(resolve => { timer = setTimeout(resolve, 2500, []); });
  try { return (await Promise.race([checks, deadline])).flat(); }
  finally { clearTimeout(timer); }
}

// NWS CAP: expires is the deadline for a replacement bulletin. Only ends
// gives an expected end to the hazard. Never infer a good day from expiry.
async function portAlerts(daily: ExternalJSON, zones: string[], now: number, read: FeedReader) {
  const stamp = advisoryCheckTime(daily?.sources, zones);
  const due = Date.parse(stamp ?? '') + ALERT_CHECK_MAX_HOURS * HOUR;
  const known = marineNotices(daily, zones, PORT_ALERTS).map(a => ({event: a.event, zone: a.zone,
    start: Date.parse(a.onset ?? a.effective ?? ''), end: Date.parse(a.ends ?? ''), expires: Date.parse(a.expires ?? '')}));
  const lapsed = known.filter(a => a.expires <= now && a.end > now);
  const updated = lapsed.length ? await currentBulletins([...new Set(lapsed.map(a => a.zone))], now, read) : [];
  const visible = known.map(prior => {
    // A new bulletin can replace this copy only when it covers the same
    // remaining hazard. A missing update never removes the prior caution.
    const replacement = lapsed.includes(prior) ? updated.find(a => coversRemaining(a, prior, now)) : undefined;
    return replacement ?? prior;
  });
  // A refreshed zone can also name a newer hazard, such as a Storm Warning
  // that starts after the Small Craft Advisory ends.
  for (const notice of updated) {
    if (!visible.some(a => a.zone === notice.zone && a.event === notice.event && a.start === notice.start && Object.is(a.end, notice.end))) {
      visible.push(notice);
    }
  }
  let validUntil = due > now ? due : Infinity, unconfirmed = Infinity;
  const records = visible.map(({event, zone, start, end, expires}) => {
    for (const at of [start, end, expires]) if (at > now) validUntil = Math.min(validUntil, at);
    // Without an end time, also withhold future recommendations beyond
    // the bulletin. Keep an ongoing hazard visible while awaiting an update.
    if (Number.isFinite(expires) && (!Number.isFinite(end) || (expires <= now && end > now))) {
      unconfirmed = Math.min(unconfirmed, expires);
    }
    return {event, zone, start, end, expiredAt: expires <= now ? expires : null,
      stop: Number.isFinite(end) ? end : expires};
  });
  const expiredAt = unconfirmed <= now ? unconfirmed : null;
  // A refresh adds the warnings it can confirm without certifying a full alert check.
  const checked = updated.length === 0 && expiredAt === null && due > now && alertCheckCurrent(daily?.sources, zones, now);
  const during = (from: number, to: number) => records.filter(a => !(a.start > to || a.stop <= from));
  // Keep an earlier bulletin in the lead until the event ends or a fresh
  // check replaces it. Its expiry alone cannot describe a later ride.
  const mentions = (to: number) => records.filter(a => !(a.start > to || a.end <= now));
  const after = (to: number) => records.filter(a => a.start > to);
  return {validUntil, checked, checkedAt: checked ? stamp : null, expiredAt, unconfirmed, during, mentions, after};
}

// Use the same exclusive deadline as the open page. Keep the shared
// station check for unreadable and future timestamps.
const freshForPage = (at: unknown, now: number, limit: number) =>
  readingState(at, now, limit) === 'fresh' && stationClock(at) + limit > now;

/** Don't turn the region default into a reading for another coast or a failover station. */
function waterAt(obs: ExternalJSON, stations: RegionStations | undefined, now: number) {
  const buoy = stations?.nearshore_buoy;
  let water: {at: number; value: number; id: string; name: string} | null = null;
  if (buoy && obs?.status === 'ok' && obs.kind === 'observation' && obs.data?.station === buoy &&
      sourceStation(obs, obs.data.station)?.id === buoy && obs.data.units?.WTMP === 'degC' && Array.isArray(obs.data.observations)) {
    for (const row of obs.data.observations) {
      if (!freshForPage(row?.time, now, STATION_OBSERVATION_STALE_HOURS * HOUR) || !Number.isFinite(row.WTMP) || row.WTMP < -3 || row.WTMP >= 45) continue;
      const at = stationClock(row.time);
      if (!water || at > water.at) water = {at, value: Math.round(row.WTMP * 1.8 + 32), id: buoy, name: stations.nearshore_buoy_name ?? ''};
    }
  }
  return water;
}

/** A height no California tide reaches means the series is broken, so its times are not used either (the guest app's rule). */
const plausibleTides = (rows: unknown): boolean => Array.isArray(rows) && rows.every(row => !(Math.abs(row?.height_ft) >= 30));

async function readings(feed: ExternalJSON, stations: RegionStations | undefined, region: Region, point: ForecastPoint | undefined, now: number, read: FeedReader) {
  const buoy = stations?.nearshore_buoy, tide = stations?.tide, primary = feed?.sources?.tides;
  // Southern California's daily feed covers San Diego tides. For other
  // references use only the tide from the matching local daily package.
  const local = point && tide && tide !== region.stations?.tide && primary?.data?.station !== tide
    ? tideRegionFor(point, tide) : null;
  const prediction = local && dailyFeed(local, read);
  let water = waterAt(buoy && feed?.sources?.[`buoy-${buoy}`], stations, now);
  let snapshot = Infinity;
  // The daily collector uses the region's default buoy. The existing live
  // feed also carries each local station. Older regions name the row "diablo".
  if (!water && buoy && region.conditions_feed) {
    const live = await read(region.conditions_feed).catch(() => null);
    if (live?.region_id === region.id && live.schema_version === 1 &&
        freshForPage(live.generated_at, now, STATION_OBSERVATION_STALE_HOURS * HOUR)) {
      water = waterAt(live.sources?.[`buoy-${buoy}`] ?? live.sources?.diablo, stations, now);
      snapshot = stationClock(live.generated_at);
    }
  }
  let nextLowAt: number | undefined;
  let lowClashes = false;
  const extra = await prediction;
  const limit = STATION_PREDICTION_STALE_HOURS * HOUR;
  const tides = !local ? primary : freshForPage(extra?.generated_at, now, limit) ? extra?.sources?.tides : null;
  const retrieved = tides?.data_retrieved_at ?? tides?.checked_at;
  const matched = tide && tides?.status === 'ok' && tides.kind === 'prediction' && tides.data?.station === tide &&
      sourceStation(tides, tides.data.station)?.id === tide && tides.data.timezone === 'UTC' && plausibleTides(tides.data.predictions)
      && freshForPage(retrieved, now, limit);
  if (tide && matched) {
    const predictions: ({type?: unknown; time?: unknown} | null)[] = tides.data.predictions;
    for (const row of predictions) {
      const at = stationClock(row?.time);
      if (row?.type === 'L' && at > now && at < now + 24 * HOUR && (nextLowAt === undefined || at < nextLowAt)) {
        nextLowAt = at;
      }
    }
    // A time-only high can contradict the first low too. Keep that low as the cutoff for gap checks and expiry.
    lowClashes = nextLowAt !== undefined && predictions.some(row => row?.type === 'H' && stationClock(row.time) === nextLowAt);
  }
  const low = tide && nextLowAt !== undefined && !lowClashes
    ? {at: nextLowAt, retrieved: stationClock(retrieved), id: tide, name: stations?.tide_name ?? ''} : null;
  return {water, low, nextLowAt, tides: matched ? tides : null, validUntil: Math.min(
    lowClashes ? nextLowAt ?? Infinity : Infinity,
    water ? Math.min(snapshot, water.at) + STATION_OBSERVATION_STALE_HOURS * HOUR : Infinity,
    matched ? Math.min(stationClock(retrieved), extra ? stationClock(extra.generated_at) : Infinity) + limit : Infinity)};
}

function dailyRide(rides: Ride[]): Ride {
  if (rides.includes('rough')) return 'rough';
  if (!rides.length || rides.includes('unknown')) return 'unknown';
  return rides.includes('bumpy') ? 'bumpy' : 'nice';
}

export async function portWeather(region: Region, port: string, date: string, now: number, deps: PageDeps, pointId?: string) {
  const read = feedReader(deps);
  const [daily, intel] = await Promise.all([dailyFeed(region, read), intelligenceFeed(region, read)]);
  const point = pointId ?? portForecastPoint(port), points = region.forecast_points ?? [];
  const index = points.findIndex(p => p.id === point), location = points[index];
  const area = location?.context ? region.contexts?.[location.context] : region;
  const waters = area?.marine_zones;
  const zones = [...new Set(Object.values(waters ?? {}))];
  // Use the bay forecast where the port has one. Still check every
  // applicable zone for warnings, including the offshore waters.
  const forecastZone = waters?.bay ?? waters?.coastal;
  const alerts = await portAlerts(daily, zones, now, read);
  const {checked, checkedAt, expiredAt} = alerts;
  const clock = forecastClock(intel, now, 'at');
  const conditions = intel && location && clock.state !== 'unusable' ? windowsAt(intel, region, location.id) : null;
  const models = intel?.forecast?.models, model = models?.gfs_global;
  const airModel = location && clock.state === 'fresh' && !model?.error && forecastPointsMatch(intel, region) ? model?.data?.[index] : null;
  const sample = (at: number, field: string, unit: string) =>
    forecastSample(airModel, field, at / 1000, unit, Number.isFinite(model?.meta?.data_end_time) ? model.meta.data_end_time : null);
  // Only a fresh, indexed row that covers this hour can have a lost cell.
  // A missing model, a point it doesn't serve or an hour outside its run is not a gap.
  const indexedAt = (id: 'ecmwf_ifs025' | 'ecmwf_wam', time: number): boolean => {
    const second = models?.[id], times = second?.data?.[index]?.hourly?.time;
    const issued = second?.meta?.last_run_initialisation_time;
    const end = second?.meta?.data_end_time;
    return !!airModel && !second?.error && !clock.stale.includes(id) && Array.isArray(times) &&
      Number.isFinite(issued) && issued * 1000 <= now + HOUR &&
      (!Number.isFinite(end) || time <= end) && times.includes(time);
  };
  const hourAt = (at: number) => {
    const time = at / 1000, h = readHour(intel, index, time);
    const code = sample(at, 'weather_code', 'wmo code');
    const rain = sample(at, 'precipitation', 'mm'), temp = sample(at, 'temperature_2m', '°F');
    const primaryUnread = {wind: h.wind === null || h.wind < 0 || h.gust === null || h.gust < h.wind,
      height: h.sea === null || h.sea < 0 || h.swell === null || h.swell < 0,
      period: !((h.sea_period ?? 0) > 0 && (h.swell_period ?? 0) > 0),
      sky: code === null || !Number.isInteger(code) || code < 0 || code > 99};
    // Comfort can still describe valid measurements with its existing limited estimate.
    const complete = !Object.values(primaryUnread).some(Boolean) &&
      [h.chop, h.other_wind, h.other_sea].every(v => v === null || v >= 0) &&
      rain !== null && rain >= 0 && temp !== null;
    // Fishing counts a lost secondary cell as the worst it could be, even when Comfort can still be rated.
    const secondWindUnread = indexedAt('ecmwf_ifs025', time) && (h.other_wind === null || h.other_gust === null || h.other_gust < h.other_wind);
    const secondHeightUnread = indexedAt('ecmwf_wam', time) && h.other_sea === null;
    const unread = {...primaryUnread, wind: primaryUnread.wind || secondWindUnread, height: primaryUnread.height || secondHeightUnread};
    return {h, complete, unread, rain, temp, visibility: sample(at, 'visibility', 'm'),
      fog: code === 45 || code === 48, thunder: code !== null && THUNDER.has(code)};
  };
  const observations = await readings(daily, area?.stations, region, location, now, read);
  const regulated = BAR_PORTS.has(port);
  const daylight = {start: HOURS[0], end: 17};
  const dates = [1, 2, 3].map(offset => addDays(date, offset));
  // Without a validated tide the shared estimate can still flag hazardous seas.
  const estimate = regulated && point && airModel ? advisorBarWindow({region, port, pointId: point,
    date, window: daylight, intel, daily: {sources: {tides: observations.tides}}}, dates.at(-1)) : null;
  const blocksOn = (on: string) => {
    // All daytime slots follow the Pacific clock change. Resolve the first local hour once per day.
    const [start] = windowEpochs(on, region.timezone, daylight);
    return HOURS.map(hour => {
      const window = {start: hour, end: hour + 1}, from = start + (hour - HOURS[0]) * HOUR, to = from + 2 * HOUR - 1;
      const advisory = alerts.during(to >= now ? Math.max(from, now) : from, to)[0];
      const covered = checked && to < alerts.unconfirmed;
      const hours = airModel ? [hourAt(from), hourAt(from + HOUR)] : [];
      const thunder = hours.some(h => h.thunder);
      // Use the same visibility bands as Fishing. A fog code is separate
      // evidence, even when the numeric visibility is missing or disagrees.
      const dim = hours.findIndex(({fog, visibility}, i) => from + (i + 1) * HOUR > now &&
        (fog || (visibility !== null && visibility >= 0 && weights.visibilityM.some(limit => visibility < limit))));
      const visibilityAt = dim < 0 ? undefined : from + dim * HOUR;
      const barAt = estimate?.hazards.find(at => at >= from && at <= to && at + HOUR > now);
      let ride: Ride = advisory || thunder ? 'rough' : 'unknown';
      const day = conditions ? withForecastClock(conditions(on, window, null, [], covered, clock.stale), clock) : null;
      if (day?.available && !advisory && !thunder) {
        if (day.comfort === COMFORT_WORD['no-go']) ride = 'rough';
        else if (covered && hours.length === 2 && hours.every(h => h.complete)) {
          if (day.comfort === COMFORT_WORD.go) ride = barAt === undefined ? 'nice' : 'bumpy';
          else if (day.comfort === COMFORT_WORD.marginal) ride = 'bumpy';
        }
      }
      // A two-hour label must not hide a missing reading behind the other hour.
      const wind = hours.every(({h}) => h.wind !== null && h.wind >= 0);
      const swell = hours.every(({h}) => h.swell !== null && h.swell >= 0 && h.swell_period !== null && h.swell_period > 0);
      // One swell train can be small under a big wind sea. day.seas_ft is the range of combinedSeas over the block.
      const seas = hours.every(({h}) => combinedSeas(h) !== null);
      return {hour, from, to, ride, thunder, barAt, visibilityAt, hours, day: day?.available && hours.length === 2 ? {
        wind_kt: wind ? day.wind_kt : null, swell_ft: swell ? day.swell_ft : null, swell_period_s: swell ? day.swell_period_s : null,
        seas_ft: seas ? day.seas_ft : null,
      } : null};
    });
  };
  const blocks = blocksOn(date), remaining = blocks.filter(b => b.to >= now);
  const barAt = remaining.find(b => b.barAt !== undefined)?.barAt;
  const visibilityAt = remaining.find(b => b.visibilityAt !== undefined)?.visibilityAt;
  // The chart stops at 6 pm. An active warning still leads outside its hours and without model data.
  // Keep each affected area for the port's lead and source list.
  const through = Math.max(now, blocks.at(-1)!.to);
  const warnings = alerts.mentions(through)
    .sort((a, b) => alertOrder(a.event) - alertOrder(b.event) || Number(a.expiredAt !== null) - Number(b.expiredAt !== null))
    .filter((a, _, rows) => a.expiredAt === null || !rows.some(b => b.expiredAt === null && coversRemaining(b, a, now)))
    .filter((a, i, rows) => rows.findIndex(b => a.zone === b.zone && a.event === b.event &&
      (a.expiredAt === null) === (b.expiredAt === null)) === i);
  const feels = alerts.during(now, through).length ? 'rough' : dailyRide(remaining.map(b => b.ride));
  const coming = dates.map(on => {
    const day = blocksOn(on);
    return {date: on, ride: dailyRide(day.map(b => b.ride)), barAt: day.find(b => b.barAt !== undefined)?.barAt,
      visibilityAt: day.find(b => b.visibilityAt !== undefined)?.visibilityAt};
  });
  const next = remaining[0];
  const airAt = Math.ceil(now / HOUR) * HOUR, air = sample(airAt, 'temperature_2m', '°F');
  // A planning index, not a probability. Rate the two hours shown in the facts,
  // using the shared ride rubric and a small, disclosed wet/cold/hot penalty.
  const thunder = remaining.some(b => b.thunder);
  // Keep conflicting turns as unknown boundaries. Dropping one could
  // make the turns either side look like one long rising or falling tide.
  const extrema = new Map<number, [number, 'H' | 'L', number]>();
  for (const {at, type, heightFt} of tideEvents({sources: {tides: observations.tides}})) {
    const when = stationClock(at) / 1000;
    if (!Number.isFinite(when)) continue;
    const prior = extrema.get(when);
    const conflict = prior && (prior[1] !== type || prior[2] !== heightFt);
    extrema.set(when, [when, type, conflict ? NaN : heightFt]);
  }
  const turns = [...extrema.values()].sort((a, b) => a[0] - b[0]);
  // The next low tide is only the next one if no turn before it is lost.
  const holed = tideHole(turns, now / 1000, (observations.nextLowAt ?? now + 24 * HOUR) / 1000, area?.stations?.tide);
  const ratedHours = blocks.flatMap(block => [0, 1].map(i => {
    const at = block.from + i * HOUR;
    const row = block.hours[i], h = row?.h;
    const rating = h && rateComfort(h);
    const evidence = h && longPeriodEvidence(h);
    const long = !!evidence && evidence !== 'separate';
    const limited = !!rating?.limited || clock.stale.length > 0;
    const hold: 'alert' | 'thunder' | 'longSwell' | 'oldForecast' | 'bumpyWindow' | null =
      warnings.length ? 'alert' : thunder || row?.thunder ? 'thunder' : long ? 'longSwell' :
      clock.stale.length ? 'oldForecast' : block.ride === 'bumpy' ? 'bumpyWindow' : null;
    const cap = hold === 'alert' || hold === 'thunder' ? THRESHOLDS.capHazard : hold ? THRESHOLDS.capLimited : 10;
    const wet = row?.rain != null && row.rain > 0;
    const temp = row?.temp != null && (row.temp < 50 || row.temp > 80) ? row.temp : null;
    const beforeCap = rating ? rating.score - Number(wet) - Number(temp !== null) : null;
    const value = checked && row?.complete && block.day && block.ride !== 'unknown' &&
      beforeCap !== null && row.temp !== null && row.rain !== null ? Math.floor(Math.max(0, Math.min(cap, beforeCap))) : null;
    const basis = value !== null && rating && h && beforeCap !== null ? {at, h, rating, wet, temp,
      hold: beforeCap > cap ? hold : rating.score < rating.uncapped ? 'missingReadings' as const : null} : null;
    // With no seas, or no wind, there is no ride rating. The higher of the two models still counts for the other one.
    const most = (...values: (number | null | undefined)[]) => values.reduce<number | null>((a, v) => typeof v === 'number' && (a === null || v > a) ? v : a, null);
    const sea = rating?.sea ?? most(h?.sea, h?.other_sea);
    const sample = [at / 1000, rating?.wind ?? most(h?.wind, h?.other_wind), rating?.gust ?? most(h?.gust, h?.other_gust),
      h && h.wind === (rating?.wind ?? most(h.wind, h.other_wind)) ? h.wind_from : null, sea, h ? periodAtHeight(h, sea) : null,
      h?.swell ?? null, h?.swell_period ?? null, row?.visibility ?? null] as const;
    return {basis, hour: {at, comfort: value, limited, sample, longSea: long,
      unread: row?.unread ?? {wind: true, height: true, period: true, sky: true}, fog: row?.fog ?? false,
      rough: block.ride === 'rough', thunder: row?.thunder ?? false}};
  }));
  const hourly = ratedHours.map(r => r.hour);
  const scores = next ? hourly.filter(h => h.at >= next.from && h.at <= next.to) : [];
  const comfort = scores.length === 2 && scores.every(h => h.comfort !== null) ? Math.min(...scores.map(h => h.comfort!)) : null;
  const comfortBasis = !next || comfort === null ? null : ratedHours.find(({hour}) =>
    hour.at >= next.from && hour.at <= next.to && hour.comfort === comfort)?.basis ?? null;
  // The edge and the on-device reminder must both stop using a verdict
  // when its evidence expires, even between two forecast hours.
  const validUntil = Math.min(observations.validUntil, forecastDeadline(intel, now), alerts.validUntil);
  // A page that says "no alert" must also know of one that starts after the last block, such as tonight.
  const later = alerts.after(through).sort((a, b) => a.start - b.start);
  return {forecastZone, now, checked, turns, tideHole: holed, blocks, hourly, remaining, warnings, later, thunder, regulated, barAt, feels, coming, next, comfort, comfortBasis, limited: comfort !== null && scores.some(s => s.limited),
    waters, visibilityAt, expiredAt,
    airAt, airF: air === null ? null : Math.round(air),
    modelAge: clock.ageHours, modelState: clock.state, pointName: location?.name, zones, checkedAt,
    stations: area?.stations, water: observations.water, low: observations.low, validUntil};
}
