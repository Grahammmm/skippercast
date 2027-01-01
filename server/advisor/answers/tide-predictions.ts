// Tide source selection and extrema shared by the port page and the Advisor tool.
import {dailyFeed, type FeedReader} from '../data/feeds.ts';
import {tideRegionFor} from '../data/regions.ts';
import {readingState, sourceStation, stationClock, STATION_PREDICTION_STALE_HOURS} from '../../../web/station-label.ts';
import type {ExternalJSON, ForecastPoint, Region} from '../../types.ts';
import {tideEvents} from './bar.ts';

const LIMIT = STATION_PREDICTION_STALE_HOURS * 3600000;

// Use the same exclusive deadline as the open page. Keep the shared
// station check for unreadable and future timestamps.
export const freshForPage = (at: unknown, now: number, limit: number) =>
  readingState(at, now, limit) === 'fresh' && stationClock(at) + limit > now;

/** A height no California tide reaches means the series is broken, so its times are not used either (the guest app's rule). */
const plausibleTides = (rows: {height_ft?: unknown}[]): boolean => rows.every(row => {
  // Preserve the page's numeric coercion, including single-element JSON arrays.
  // Leave non-coercible rows to tideTurnSeries for the unreadable-row diagnosis.
  try {
    return !(Math.abs(Number(row?.height_ft)) >= 30);
  } catch {
    return true;
  }
});

function unavailable(reason: string) {
  return {reason, tides: null, retrieved: null, snapshotFresh: false, validUntil: Infinity};
}

export async function tidePrediction(feed: ExternalJSON, tide: string | undefined, region: Region, point: ForecastPoint | undefined, now: number, read: FeedReader) {
  if (!tide) return unavailable('no_tide_station');
  const primary = feed?.sources?.tides;
  // Southern California's daily feed covers San Diego tides. For other
  // references use only the tide from the matching local daily package.
  const local = point && tide !== region.stations?.tide && primary?.data?.station !== tide
    ? tideRegionFor(point, tide) : null;
  const extra = local ? await dailyFeed(local, read) : null;
  if (local && !extra) return unavailable('missing_predictions');
  if (local && !freshForPage(extra?.generated_at, now, LIMIT)) return unavailable('stale_predictions');
  const selected = local ? extra : feed;
  const tides = selected?.sources?.tides;
  if (tides?.status !== 'ok' || tides.kind !== 'prediction') return unavailable('missing_predictions');
  if (tides.data?.station !== tide || sourceStation(tides, tides.data.station)?.id !== tide)
    return unavailable('station_mismatch');
  if (tides.data.timezone !== 'UTC' || !Array.isArray(tides.data.predictions)) return unavailable('unreadable_predictions');
  if (!plausibleTides(tides.data.predictions)) return unavailable('implausible_height');
  const retrieved = tides.data_retrieved_at ?? tides.checked_at;
  if (!freshForPage(retrieved, now, LIMIT)) return unavailable('stale_predictions');
  return {reason: null, tides, retrieved: stationClock(retrieved),
    snapshotFresh: freshForPage(selected?.generated_at, now, LIMIT),
    validUntil: Math.min(stationClock(retrieved), extra ? stationClock(extra.generated_at) : Infinity) + LIMIT};
}

/** Sort and deduplicate; conflicting heights or kinds at one instant invalidate that turn. */
export function tideTurnSeries(tides: ExternalJSON) {
  const events = tideEvents({sources: {tides}});
  let unreadable = events.length !== tides?.data?.predictions?.length;
  const extrema = new Map<number, [number, 'H' | 'L', number]>();
  for (const {at, type, heightFt} of events) {
    const when = stationClock(at) / 1000;
    if (!Number.isFinite(when)) {
      unreadable = true;
      continue;
    }
    const prior = extrema.get(when);
    const conflict = prior && (prior[1] !== type || prior[2] !== heightFt);
    extrema.set(when, [when, type, conflict ? NaN : heightFt]);
  }
  return {unreadable, turns: [...extrema.values()].sort((a, b) => a[0] - b[0])};
}
