// Fish Brain FB02 (specs 014 FB02, AGE-2058): one versioned, read-only data door for every fishing region. For a region it
// returns the dated inputs the Fish Brain reads today, where each came from and how old it is, and what is missing and why:
//   {version, label, as_of, date, region_id, region_name, status, precision, feed_region, inputs[], missing[]}.
// The 21 regions come from catalog/advisor/fish-brain-regions.json (scripts/advisor/build-fish-brain-regions.mjs). A region
// reads only its own published feed; a draft region (no feed of its own) reads its named broader region's feed (the
// southern-california umbrella) at its own forecast point and NWS zones, and says so in `missing`. No region ever reads
// another fishing region's inputs (no pilot-port substitution); a feed for another region is rejected by data/feeds.ts.
// Computed on read from the current feeds (a new local date is a new answer); alert checks are re-dated on every read.
// The FB01 card and the get_best_bets tool read their forecast and daily feeds through doorFeeds below, so both see the
// same dated inputs the door reports. Served only to the signed-in admin (routes/admin.ts /api/admin/fish-brain/door),
// private, no-store. Early, unproven: inputs, not a score (scoring is FB04).
import {fishBrainRegions as catalog, bestBetGrounds} from './data/catalog.ts';
import {dailyFeed, feedReader, intelligenceFeed, type FeedReader} from './data/feeds.ts';
import {forecastClock} from './answers/forecast-clock.ts';
import {advisoryCheckTime} from './answers/conditions.ts';
import {alertCheckCurrent, ALERT_CHECK_MAX_HOURS} from './score/best-bets.ts';
import {localDate} from './answers/time.ts';
import type {ExternalJSON, Region} from '../types.ts';

export const FISH_BRAIN_DOOR_VERSION = 'fb02-door-v1';
export const DOOR_LABEL = 'early, unproven' as const;
export const COARSE = 'coarse regional estimate — no served map';
export type Precision = 'pilot grounds' | 'regional, no reviewed grounds' | typeof COARSE;

interface FeedRef {region_id: string; name: string; jurisdiction_id: string | null; daily_feed: string; intelligence_feed: string}
export interface DoorRegion {
  id: string; name: string; status: string; timezone: string; jurisdiction_id: string | null; marine_zones: string[];
  forecast_point: {id: string; name: string} | null; feed: FeedRef | null; broader: {id: string; name: string} | null; relief_pointer: boolean;
}
export interface DoorInput {id: string; name: string; source: string; as_of: string | null; age_hours: number | null; state: string; detail?: unknown}
export interface DoorMissing {id: string; why: string}
export interface DoorPayload {
  version: string; label: typeof DOOR_LABEL; as_of: string; date: string; region_id: string; region_name: string; status: string;
  precision: Precision; feed_region: string | null; broader: {id: string; name: string} | null; inputs: DoorInput[]; missing: DoorMissing[];
}

/** Every fishing region the door serves (21 today), in catalog order. */
export const DOOR_REGIONS: readonly DoorRegion[] = Object.freeze((catalog as {regions: DoorRegion[]}).regions);
const GROUNDS = (bestBetGrounds as {regions: Record<string, unknown[]>}).regions;
const doorRegion = (id: string): DoorRegion | null => DOOR_REGIONS.find(r => r.id === id) ?? null;

const precisionOf = (r: DoorRegion): Precision =>
  (GROUNDS[r.id]?.length ?? 0) > 0 && !r.broader ? 'pilot grounds' : r.relief_pointer && r.feed && !r.broader ? 'regional, no reviewed grounds' : COARSE;

/** The door's region list: id, name, status, precision and which feed each reads. */
export const doorRegions = () => DOOR_REGIONS.map(r => ({id: r.id, name: r.name, status: r.status, precision: precisionOf(r),
  feed_region: r.feed?.region_id ?? null, broader: r.broader}));

/**
 * A region's forecast (intelligence) and daily feeds through the door: its own, or for a draft its named broader region's;
 * [null, null] when it has none. data/feeds.ts rejects a feed published for another region.
 */
export async function doorFeeds(regionId: string, read: FeedReader): Promise<[ExternalJSON | null, ExternalJSON | null]> {
  const feed = doorRegion(regionId)?.feed;
  if (!feed) return [null, null];
  const source = {id: feed.region_id, daily_feed: feed.daily_feed, intelligence_feed: feed.intelligence_feed} as unknown as Region;
  return Promise.all([intelligenceFeed(source, read), dailyFeed(source, read)]);
}

const HOUR = 3_600_000;
type Daily = {sources?: Record<string, unknown>; reports?: unknown[]; regulations?: {revision?: string; reviewed_at?: string; valid_through?: string;
  jurisdiction_id?: string; review_required?: unknown[]}};
type Intel = {forecast?: {requested_points?: unknown[]; models?: {gfs_global?: {meta?: {last_run_initialisation_time?: unknown}; data?: ({hourly?: {time?: unknown}} | null)[]}}}};

/** The door's answer for one region now, or null for an unknown region. `deps.feeds` is a test seam (production: the published feeds). */
export async function fishBrainDoor(regionId: string, deps: {feeds?: (url: string) => Promise<unknown>; now: () => number}): Promise<DoorPayload | null> {
  const r = doorRegion(regionId);
  if (!r) return null;
  const now = deps.now(), date = localDate(now, r.timezone);
  const age = (t: string | null | undefined): number | null => t && Number.isFinite(Date.parse(t)) ? Math.round((now - Date.parse(t)) / HOUR * 10) / 10 : null;
  const [intel, daily] = await doorFeeds(r.id, feedReader(deps.feeds ? {feeds: deps.feeds} : null)) as [Intel | null, Daily | null];
  const inputs: DoorInput[] = [], missing: DoorMissing[] = [];
  const feedName = r.feed?.name ?? r.name;

  if (r.broader) missing.push({id: 'regional_feed', why: `no published ${r.name} feed: inputs come from the broader ${r.broader.name} feed at this region's own forecast point and zones`});
  if (!r.feed) missing.push({id: 'regional_feed', why: `no published feed for ${r.name} or a broader region`});

  // Forecast: the feed's GFS / GFS-Wave runs (ECMWF second opinion) at this region's own forecast point.
  const point = r.forecast_point;
  const pointIndex = point ? (intel?.forecast?.requested_points ?? []).findIndex(p => Array.isArray(p) && p[0] === point.id) : -1;
  const clock = intel ? forecastClock(intel, now) : null;
  const run = intel?.forecast?.models?.gfs_global?.meta?.last_run_initialisation_time;
  const hours = pointIndex >= 0 ? intel?.forecast?.models?.gfs_global?.data?.[pointIndex]?.hourly?.time : undefined;
  if (!intel) missing.push({id: 'forecast', why: `no readable forecast feed for ${feedName}`});
  else if (!point || pointIndex < 0) missing.push({id: 'forecast', why: `the ${feedName} forecast has no point for ${point?.name ?? r.name}`});
  else if (clock!.state === 'unusable') missing.push({id: 'forecast', why: 'the forecast run is too old or its run time cannot be read'});
  else if (!Array.isArray(hours) || !hours.length) missing.push({id: 'forecast', why: `the ${feedName} forecast has no hours at ${point.name}`});
  else inputs.push({id: 'forecast', name: 'wind and sea forecast (GFS, GFS-Wave; ECMWF second opinion)', source: `${feedName} forecast feed, ${point.name} point`,
    as_of: typeof run === 'number' ? new Date(run * 1000).toISOString() : null, age_hours: clock!.ageHours, state: clock!.state === 'fresh' ? 'current' : 'held'});

  // NWS marine alerts for this region's own zones, from the daily feed's check (dated; the app re-checks live alerts).
  const zones = r.marine_zones, checked = daily ? advisoryCheckTime(daily.sources, zones) : null;
  if (!daily) missing.push({id: 'marine_alerts', why: `no readable daily feed for ${feedName}`});
  else if (!alertCheckCurrent(daily.sources, zones, now)) missing.push({id: 'marine_alerts', why: `the NWS alert check for ${zones.join(', ')} is missing or older than ${ALERT_CHECK_MAX_HOURS} h`});
  else {
    const active = zones.flatMap(zone => ((daily.sources?.[`alerts-${zone}`] as {data?: {alerts?: {event?: string; ends?: string; expires?: string}[]}}).data?.alerts ?? [])
      .filter(a => typeof a.event === 'string' && !(Date.parse(a.ends ?? a.expires ?? '') < now)).map(a => ({event: a.event!, zone, ends: a.ends ?? a.expires ?? null})));
    inputs.push({id: 'marine_alerts', name: 'NWS marine alerts', source: `NWS zones ${zones.join(', ')} (${feedName} daily feed)`, as_of: checked, age_hours: age(checked),
      state: 'current', detail: {active}});
  }

  // Season source: the feed's dated, reviewed rules summary for this region's own jurisdiction.
  const rules = daily?.regulations;
  if (!daily) missing.push({id: 'season', why: `no readable daily feed for ${feedName}`});
  else if (!rules?.valid_through) missing.push({id: 'season', why: 'no dated rules summary in the feed'});
  else if (rules.jurisdiction_id !== r.jurisdiction_id) missing.push({id: 'season', why: `the feed's rules summary is for ${rules.jurisdiction_id ?? 'an unnamed jurisdiction'}, not ${r.jurisdiction_id}`});
  else if (date > rules.valid_through) missing.push({id: 'season', why: `the rules summary expired ${rules.valid_through}`});
  else inputs.push({id: 'season', name: 'CDFW sport fishing rules summary', source: `${rules.jurisdiction_id}, reviewed revision ${rules.revision ?? 'unnamed'}`,
    as_of: rules.reviewed_at ?? null, age_hours: age(rules.reviewed_at), state: rules.review_required?.length ? 'review due: official sources changed since review' : 'current',
    detail: {valid_through: rules.valid_through}});

  // Optional: satellite sea surface temperature (a lagged surface product, not a sighting); omitted when old.
  const sst = daily?.sources?.sst as {status?: string; name?: string; max_age_hours?: number; data?: {sample_at?: string}} | undefined;
  const sstAge = age(sst?.data?.sample_at);
  if (sst?.status === 'ok' && sstAge !== null && sstAge >= -1 && sstAge <= (sst.max_age_hours ?? 72)) inputs.push({id: 'sst', name: 'sea surface temperature (satellite, surface only)',
    source: `${sst.name ?? 'satellite SST'} (${feedName} daily feed)`, as_of: sst.data!.sample_at!, age_hours: sstAge, state: 'lagged product'});
  else missing.push({id: 'sst', why: 'satellite sea surface temperature is missing or too old'});

  // Local evidence and place: landing reports, reviewed grounds and the relief map pointer.
  if (r.broader) missing.push({id: 'landings', why: 'no local landing reports (broader feed)'});
  else if (!daily?.reports?.length) missing.push({id: 'landings', why: 'no landing reports in the feed window'});
  else inputs.push({id: 'landings', name: 'landing reports', source: `${feedName} daily feed`, as_of: null, age_hours: null, state: 'reported', detail: {count: daily.reports.length}});
  const grounds = r.broader ? 0 : GROUNDS[r.id]?.length ?? 0;
  if (grounds) inputs.push({id: 'grounds', name: 'reviewed public reef grounds', source: 'catalog/advisor/best-bet-grounds.json', as_of: null, age_hours: null, state: 'reviewed', detail: {count: grounds}});
  else missing.push({id: 'grounds', why: 'no reviewed public grounds: no place is named'});
  if (r.relief_pointer && !r.broader) inputs.push({id: 'relief_map', name: 'reviewed relief map pointer', source: `catalog/relief/${r.id}.json`, as_of: null, age_hours: null,
    state: 'pointer only: not 1 m habitat coverage'});
  else missing.push({id: 'relief_map', why: 'no served map'});

  return {version: FISH_BRAIN_DOOR_VERSION, label: DOOR_LABEL, as_of: new Date(now).toISOString(), date, region_id: r.id, region_name: r.name, status: r.status,
    precision: precisionOf(r), feed_region: r.feed?.region_id ?? null, broader: r.broader, inputs, missing};
}
