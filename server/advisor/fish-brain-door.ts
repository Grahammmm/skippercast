// Fish Brain FB02 (specs 014 FB02, AGE-2058): one versioned, read-only data door for every fishing region. For a region it
// returns the dated inputs the Fish Brain reads today, where each came from and how old it is, and what is missing and why:
//   {version, label, as_of, date, region_id, region_name, status, precision, feed_region, inputs[], missing[]}.
// The 21 regions come from catalog/advisor/fish-brain-regions.json (scripts/advisor/build-fish-brain-regions.mjs). A region
// reads only its own published feed; a draft region (no feed of its own) reads its named broader region's feed (the
// southern-california umbrella) at its own forecast point and NWS zones, and says so in `missing`. No region ever reads
// another fishing region's inputs (no pilot-port substitution); a feed for another region is rejected by data/feeds.ts.
// Computed on read from the current feeds (a new local date is a new answer); alert checks are re-dated on every read.
// The FB01 card and the get_best_bets tool read their forecast and daily feeds through doorFeeds, and their rules through
// reefLegal, below, so both see the same dated inputs the door reports; the card shares one rules read between its door and
// the tool (sharedReefLegal). The door's forecast is reported at the points the card scores (each reviewed ground's point and
// the departure point), rated as the scorer rates them (blockCoverage), and its rules input is the rules table the card's legal
// call reads; the feed's rules summary is a separate, display-only input (Terra RETURN at c6dd2a70). Served only to the
// signed-in admin (routes/admin.ts /api/admin/fish-brain/door), private, no-store. Early, unproven: inputs, not a score (FB04).
import {fishBrainRegions as catalog, bestBetGrounds} from './data/catalog.ts';
import {dailyFeed, feedReader, intelligenceFeed, type FeedReader} from './data/feeds.ts';
import {regionConfig} from './data/regions.ts';
import {PORT_IDS, portForecastPoint, portName, portRegion} from './links.ts';
import {forecastClock} from './answers/forecast-clock.ts';
import {advisoryCheckTime, forecastPointsMatch, windowEpochs} from './answers/conditions.ts';
import {lookupGateRules} from './answers/rules.ts';
import {alertCheckCurrent, ALERT_CHECK_MAX_HOURS, BLOCKS, blockCoverage} from './score/best-bets.ts';
import {everyRowLegal, REEF_SPECIES, shutDays, type SpeciesLegal} from './score/legal.ts';
import {localDate} from './answers/time.ts';
import {FISH_BRAIN_INTAKE_VERSION, intakeLayers, nearshoreSource, oceanModelSource, WCOFS_LAYER, type IntakeLayer} from './fish-brain-intake.ts';
import {regionSea, type RegionSea} from './fish-brain-sea.ts';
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
  /** Feed intake (AGE-2170): the daily feed's public data layers, each dated and freshness-checked; stale or absent = unknown. */
  intake: {version: string; layers: IntakeLayer[]};
  /** Wave 2 rs (AGE-2378): the sea where a boat leaves from, today and tomorrow (fish-brain-sea.ts); the admin door only. */
  sea?: RegionSea;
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

/**
 * A region's published CDIP MOP nearshore feed (the live loop's nearshore.json beside its intelligence feed on the
 * conditions branch) for the intake's D0077 layer, or null: a draft, a region with no reviewed MOP sites, or an unreadable
 * feed. Read only, as the coast report reads it; nothing is republished.
 */
export async function doorNearshore(r: DoorRegion, read: FeedReader): Promise<unknown> {
  const config = regionConfig(r.feed?.region_id) as (Region & {nearshore_model?: unknown}) | null;
  if (r.broader || !r.feed || !config?.nearshore_model || !/\/intelligence\.json$/.test(r.feed.intelligence_feed)) return null;
  try { return await read(r.feed.intelligence_feed.replace(/intelligence\.json$/, 'nearshore.json')); } catch { return null; }
}

const OCEAN_TILE = /^habitat-tiles\/[a-z0-9-]+-[a-f0-9]{16}\.json$/;
/**
 * A region's published WCOFS surface forecast for the intake's D0036 layer: the habitat-dynamics.json manifest beside its
 * intelligence feed and the forecast layer's tiles (at most 64, each a content-named habitat-tiles/ object in that same
 * folder; an unreadable or oddly named tile is null, so the layer says a tile failed), or null for a draft or an
 * unreadable manifest. Read only, as the map reads them; nothing is republished.
 */
export async function doorOcean(r: DoorRegion, read: FeedReader): Promise<{manifest: unknown; tiles: unknown[]} | null> {
  if (r.broader || !r.feed || !/\/intelligence\.json$/.test(r.feed.intelligence_feed)) return null;
  const folder = r.feed.intelligence_feed.replace(/intelligence\.json$/, '');
  let manifest: unknown;
  try { manifest = await read(`${folder}habitat-dynamics.json`); } catch { return null; }
  const refs = (manifest as {layers?: Record<string, {tiles?: unknown}>} | null)?.layers?.[WCOFS_LAYER]?.tiles;
  if (!Array.isArray(refs) || refs.length > 64) return {manifest, tiles: []};
  const tiles = await Promise.all(refs.map(ref => {
    const path = (ref as {path?: unknown} | null)?.path;
    return typeof path === 'string' && OCEAN_TILE.test(path) ? read(`${folder}${path}`).catch(() => null) : Promise.resolve(null);
  }));
  return {manifest, tiles};
}

export type ReefLegal = {legal: SpeciesLegal[]; shut: Set<string>};
export type ReefRules = (db: D1Database | null | undefined, region: string, dates: readonly string[], now: number) => Promise<ReefLegal | null>;
/**
 * Each reef fish's rule status per trip day from the rules table (answers/rules.ts lookupRules, the one place the advisor
 * reads a regulation) and the days its seasons leave out every reef fish, or null when the table cannot be read. The
 * get_best_bets legal call and the door's `rules` input both come from here. Every one of the fish's own rows counts
 * (everyRowLegal, as the spot and week cards read them), not the first by label: the first central rockfish row is a gear
 * rule with no season, which read open through the Jan-Mar boat closure (wave 2, AGE-2378). Lingcod's own rows include the
 * rockfish groundfish rows whose label names it (lookupGateRules, wave 2 ln): its one statewide row has no season.
 */
export const reefLegal: ReefRules = async (db, region, dates, now) => {
  if (!db) return null;
  try {
    const rules = await Promise.all(REEF_SPECIES.map(speciesKey => lookupGateRules(db, {region, speciesKey, now})));
    return {legal: REEF_SPECIES.map((species, i) => everyRowLegal(rules[i]!, species, dates)), shut: shutDays(rules, REEF_SPECIES, dates)};
  } catch { return null; }
};

/**
 * One rules read for one card (Terra RETURN 2 at 5357459a): the first ask reads the table once and every later ask gets that
 * same answer, so the door's `rules` input and get_best_bets' legal call can never come from two reads (one failed, or the
 * table changed between them). An ask for another region or other days than the first gets null (no rules: no go), never
 * a second read.
 */
export function sharedReefLegal(read: ReefRules = reefLegal): ReefRules {
  let first: {key: string; answer: Promise<ReefLegal | null>} | null = null;
  return (db, region, dates, now) => {
    const key = `${region}|${dates.join(',')}`;
    first ??= {key, answer: read(db, region, dates, now)};
    return first.key === key ? first.answer : Promise.resolve(null);
  };
}

/**
 * The forecast points the card scores for a region, each with what it is used for: every reviewed ground's point and the
 * departure point of the harbor (`port`) or of each of the region's harbors. A region without reviewed grounds is not
 * scored yet: its own forecast point.
 */
export function scoredPoints(r: DoorRegion, port?: string | null): {id: string; used_for: string[]}[] {
  const used = new Map<string, string[]>();
  const add = (id: string | null | undefined, why: string) => { if (id && !used.get(id)?.includes(why)) used.set(id, [...used.get(id) ?? [], why]); };
  const grounds = r.broader ? [] : (GROUNDS[r.id] ?? []) as {point: string}[];
  if (!grounds.length) { add(r.forecast_point?.id, `${r.name} forecast point`); return [...used].map(([id, used_for]) => ({id, used_for})); }
  // A ground's point says only "reef ground": a veto card carries the door and must name no ground (fish-brain.ts).
  for (const g of grounds) add(g.point, 'reef ground');
  const ports = port ? [port] : [...PORT_IDS].filter(id => portRegion(id) === r.id);
  for (const p of ports) add(portForecastPoint(p), `departure from ${portName(p) ?? p}`);
  return [...used].map(([id, used_for]) => ({id, used_for}));
}

const HOUR = 3_600_000;
type Daily = {sources?: Record<string, unknown>; reports?: unknown[]; regulations?: {revision?: string; reviewed_at?: string; valid_through?: string;
  jurisdiction_id?: string; review_required?: unknown[]}};
type Intel = {region_id?: string; forecast?: {requested_points?: unknown[]; models?: {gfs_global?: {meta?: {last_run_initialisation_time?: unknown}; data?: ({hourly?: {time?: unknown}} | null)[]}}}};
type Today = 'open' | 'closed' | 'double-check';

/**
 * The door's answer for one region now, or null for an unknown region. `deps.feeds` is a test seam (production: the published
 * feeds); `deps.db` is the rules table (absent: the rules input is missing, as the card then makes no legal call) and
 * `deps.rules` the read of it (the card passes its one shared read, sharedReefLegal); `port` (the card's harbor) limits the
 * forecast's departure point to that harbor. `deps.nearshore` (the admin door only): also read the region's published
 * nearshore feed for the intake's D0077 layer, and `deps.ocean` its published WCOFS forecast (doorOcean) for D0036; the card
 * reads neither, so it keeps one read per feed. `deps.sea` (the admin door only, wave 2 rs): also the sea where a boat
 * leaves from, today and tomorrow, over the same forecast and daily feeds (regionSea; no further read).
 */
export async function fishBrainDoor(regionId: string, deps: {feeds?: (url: string) => Promise<unknown>; now: () => number; db?: D1Database | null; rules?: ReefRules;
    nearshore?: boolean; ocean?: boolean; sea?: boolean},
    port: string | null = null): Promise<DoorPayload | null> {
  const r = doorRegion(regionId);
  if (!r) return null;
  const now = deps.now(), date = localDate(now, r.timezone);
  const age = (t: string | null | undefined): number | null => t && Number.isFinite(Date.parse(t)) ? Math.round((now - Date.parse(t)) / HOUR * 10) / 10 : null;
  const read = feedReader(deps.feeds ? {feeds: deps.feeds} : null);
  const [[intel, daily], reef, nearshore, ocean] = await Promise.all([doorFeeds(r.id, read) as Promise<[Intel | null, Daily | null]>,
    (deps.rules ?? reefLegal)(deps.db, r.id, [date], now), deps.nearshore ? doorNearshore(r, read) : null,
    deps.ocean ? doorOcean(r, read) : null]);
  const inputs: DoorInput[] = [], missing: DoorMissing[] = [];
  const feedName = r.feed?.name ?? r.name;

  if (r.broader) missing.push({id: 'regional_feed', why: `no published ${r.name} feed: inputs come from the broader ${r.broader.name} feed at this region's own forecast point and zones`});
  if (!r.feed) missing.push({id: 'regional_feed', why: `no published feed for ${r.name} or a broader region`});

  // Forecast: the feed's GFS / GFS-Wave runs (ECMWF second opinion) at every point the card scores (scoredPoints), each rated
  // as the scorer rates it (score/best-bets.ts blockCoverage: every hour of a fishing block read and rated under the forecast
  // clock, for the blocks left today). A scored point with no fully rated block left today is missing on its own, so the
  // door never says the forecast is current for a point the card cannot rate (Terra RETURN 1 at 5357459a: timestamps
  // without wind or sea values are not a forecast).
  const clock = intel ? forecastClock(intel, now) : null;
  const run = intel?.forecast?.models?.gfs_global?.meta?.last_run_initialisation_time;
  const release = regionConfig(r.feed?.region_id);
  const pointName = (id: string) => release?.forecast_points.find(p => p.id === id)?.name ?? (r.forecast_point?.id === id ? r.forecast_point.name : id);
  const wanted = scoredPoints(r, port);
  const blocks = BLOCKS.map(b => windowEpochs(date, r.timezone, {start: b.start, end: b.end})).filter(([, to]) => to >= now);
  if (!intel) missing.push({id: 'forecast', why: `no readable forecast feed for ${feedName}`});
  else if (release && (intel.region_id !== release.id || !forecastPointsMatch(intel as never, release))) {
    missing.push({id: 'forecast', why: `the ${feedName} forecast locations do not match this regional release`});
  } else if (!wanted.length) missing.push({id: 'forecast', why: `no forecast point for ${r.name}`});
  else if (clock!.state === 'unusable') missing.push({id: 'forecast', why: 'the forecast run is too old or its run time cannot be read'});
  else if (!blocks.length) missing.push({id: 'forecast', why: 'today\'s fishing blocks (06:00-18:00) have ended: nothing is left to rate today'});
  else {
    // The rated series: the regional release's points (checked above to be the feed's), or for a draft the feed's own list.
    const rated = (release ?? {forecast_points: (intel.forecast?.requested_points ?? []).map(q => ({id: Array.isArray(q) ? q[0] : null}))}) as Region;
    const points: {id: string; name: string; used_for: string[]; blocks_rated: string; hours_rated: number; hours: number}[] = [];
    for (const p of wanted) {
      const name = pointName(p.id), why = p.used_for.join('; ');
      const cover = blocks.map(([from, to]) => blockCoverage(intel, rated, p.id, from, to, clock!.stale));
      const full = cover.filter(c => c.rated === c.expected).length;
      const hours = cover.reduce((n, c) => n + c.expected, 0), hoursRated = cover.reduce((n, c) => n + c.rated, 0);
      if (!rated.forecast_points.some(q => q.id === p.id)) missing.push({id: 'forecast', why: `the ${feedName} forecast has no point for ${name} (${why})`});
      else if (!full) missing.push({id: 'forecast', why: `the ${feedName} forecast rates no whole fishing block left today at ${name}: ${hoursRated} of ${hours} hours rated (${why})`});
      else points.push({id: p.id, name, used_for: p.used_for, blocks_rated: `${full} of ${blocks.length}`, hours_rated: hoursRated, hours});
    }
    const fresh = clock!.state === 'fresh' ? 'current' : 'held';
    if (points.length) inputs.push({id: 'forecast', name: 'wind and sea forecast (GFS, GFS-Wave; ECMWF second opinion)',
      source: `${feedName} forecast feed, ${points.map(p => p.name).join(', ')}`, as_of: typeof run === 'number' ? new Date(run * 1000).toISOString() : null,
      age_hours: clock!.ageHours, state: points.length < wanted.length ? `${fresh} at ${points.length} of ${wanted.length} scored points` : fresh, detail: {points}});
  }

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

  // Rules: the rules table the card's legal call reads (reefLegal, the same read get_best_bets makes), each reef fish's
  // status today and the date a person last checked its row. Unreadable or without a row: missing, and the card makes no go.
  const species = reef?.legal.map(l => ({species: l.species, checked: l.checked,
    today: (l.closed?.includes(date) ? 'closed' : l.double_check?.includes(date) || !l.checked ? 'double-check' : 'open') as Today}));
  const checkedDates = (species ?? []).map(s => s.checked).filter((d): d is string => !!d).sort();
  if (!reef) missing.push({id: 'rules', why: 'the rules table could not be read: no reef fish is confirmed open, so the card makes no go'});
  else if (!checkedDates.length) missing.push({id: 'rules', why: `no ${REEF_SPECIES.join(' or ')} row in the rules table for ${r.name}`});
  else inputs.push({id: 'rules', name: `rules table: ${REEF_SPECIES.join(', ')} (the legal check behind the card)`, source: `advisor rules table, ${r.jurisdiction_id ?? r.id}`,
    as_of: checkedDates[0]!, age_hours: null, state: species!.map(s => `${s.species} ${s.today}`).join(', '), detail: {species}});

  // Rules summary: the feed's dated, reviewed summary for this region's own jurisdiction. Display only: the card's legal
  // call reads the rules table above, never this summary, so the two can disagree and both are shown.
  const summary = daily?.regulations;
  if (!daily) missing.push({id: 'rules_summary', why: `no readable daily feed for ${feedName}`});
  else if (!summary?.valid_through) missing.push({id: 'rules_summary', why: 'no dated rules summary in the feed'});
  else if (summary.jurisdiction_id !== r.jurisdiction_id) missing.push({id: 'rules_summary', why: `the feed's rules summary is for ${summary.jurisdiction_id ?? 'an unnamed jurisdiction'}, not ${r.jurisdiction_id}`});
  else if (date > summary.valid_through) missing.push({id: 'rules_summary', why: `the rules summary expired ${summary.valid_through}`});
  else inputs.push({id: 'rules_summary', name: 'CDFW rules summary in the daily feed (display only; the card\'s legal check is the rules table)',
    source: `${summary.jurisdiction_id}, reviewed revision ${summary.revision ?? 'unnamed'}`, as_of: summary.reviewed_at ?? null, age_hours: age(summary.reviewed_at),
    state: summary.review_required?.length ? 'review due: official sources changed since review' : 'current', detail: {valid_through: summary.valid_through}});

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
    precision: precisionOf(r), feed_region: r.feed?.region_id ?? null, broader: r.broader, inputs, missing,
    intake: {version: FISH_BRAIN_INTAKE_VERSION, layers: intakeLayers(daily, now, r.broader?.name ?? null,
      {'nearshore-model': r.feed ? nearshoreSource(nearshore, r.feed.region_id) : undefined,
       'ocean-model': r.feed && ocean ? oceanModelSource(ocean.manifest, ocean.tiles, r.feed.region_id) : undefined})},
    ...(deps.sea ? {sea: regionSea({regionId: r.id, regionName: r.name, fallback: r.forecast_point, release, intel, daily, date, now})} : {})};
}
