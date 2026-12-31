// The day planner's state and actions (FE-51, #602): v2 signals over the
// shared export contract, replacing v1's dist/export-ui.js closure. The draft
// keeps v1's key and shape (trip-export.js `draftKey`, `readDraft`), so a plan
// saved before the port opens unchanged; selection, ranking, the protected-area
// screen and the GPX bytes are the same modules (trip-export.js, gpx.js,
// spot-ranking.js, reef-trip-data.js). web/app/Planner.tsx renders it; web/trip.ts
// builds it on first use with the region's atlas, screen and the Chart's view.
//
// A selection revision guards the slow calls: a change made while Best available
// or a restore loads wins over that call's answer, as in v1.
//
// CI6-01B: Best available and a restore first load the region's land/water check
// (web/land-water.ts); only spots it confirms as water are ranked or restored, and
// the status counts the ones it withheld.
//
// SC2207-04: with a chosen port, the maximum one-way distance applies to the water route (web/route.ts) where one is
// computed, as Where to look's `routedPicks` does (web/ranking.ts): at most ROUTE_BUDGET routes a click, a route past the
// range drops the reef and the next eligible one fills its place, and a reef without a route keeps its labelled straight line.
//
// Erasable syntax only: the node tests import this file by type stripping.
import {batch, computed, effect, signal, untracked} from '@preact/signals';
import {buildExport, draftKey, exportPresetTargets, isMeasuredTarget, offlineNotes, protectedPlanHits, protectedPlanNotes, readDraft, userWaypoints, userWaypointTarget} from '../dist/trip-export.js';
import {loadReefTrip} from '../dist/reef-trip-data.js';
import {bestSpots, distanceNm, waypointTitle} from '../dist/spot-ranking.js';
import {HOME_PORT_KEY} from '../dist/home-port.js';
import {browserStorage} from '../dist/browser-storage.js';
import {track} from './optional-telemetry.ts';
import {ensureLandWater, landWater as landWaterState, loadLandWaterLines, withheldNote, type LandWaterLines, type LandWaterModel, type Place} from './land-water.ts';
import {ROUTE_BUDGET, type RouteFn} from './ranking.ts';
import {waterRoute, type RouteFailure} from './route.ts';
import {buildProtectedRoute, ROUTE_WARNING, RouteError, type RouteScreen} from './protected-route.ts';
import {clearPlanningRoute, publishPlanningRoute} from './map/planning-route.ts';
import {choosePresentation} from './map/stage.ts';
import {language, t} from './i18n.ts';
import type {RouteStatus} from './planner-copy.ts';
import {coordinates, region as activeRegion} from './state.ts';
import {checkGpx} from './gpx-check.ts';
import {placeRefused, screenPlace, type PlaceVerdict} from '../dist/geo-screen.js';
import {session} from './account.ts';
import {verdictLine} from './waypoint-placement.ts';
import {launchPoints, loadLaunchPoints, type LaunchPoint} from './launches.ts';
import {launchChoice} from './reach.ts';
import {assessContourResponse, depthContoursURL, NOTES} from './map/depth-contours.ts';
import {chartFileListed} from './chart-files.ts';
import {loadPorts, plannerPort, portChoice} from './ports.ts';
import {activeBoatFactors, savedBoat} from '../dist/boat-handling.js';
import {hasOwnLimits, limitsFor} from './limits.ts';
import {DEFAULT_TIMING, parseTiming, timingInputs, type TripTimingInputs} from './trip-times.ts';
import {profile as activeProfile} from './state.ts';
import {emptyFloatPlan, validateFloatPlan, type FloatPlanFields, type FloatPlanRecord} from './float-plan.ts';
import {buildAlertPlan, MSG as ALERT_MSG, postTrip, type AlertLegs, type AlertPlan, type AlertSettings, type AlertStop} from './planner-alerts.ts';

export type Layers = {waypoints: boolean; outlines: boolean; alignments: boolean; exclusions: boolean};
export type LayerKey = keyof Layers;
export type TripSpecies = 'reef' | 'lingcod' | 'rockfish';
export type RankedDraft = {manualOrder?: boolean; sha256: string; species: TripSpecies; priorities: {id: string; rank: number}[]};
export type UserWaypoint = {id: string; name: string; category: string; latitude: number; longitude: number};
export type Draft = {launchId?: string; /** SC2252-04: browser-only trip timing; never exported, shared or saved as an alert. */ timing?: TripTimingInputs; ids: string[]; userWaypoints?: UserWaypoint[]; rankedPlan: RankedDraft | null; name: string; date: string; avoidScope: 'map' | 'region'; layers: Layers};
export type Target = {
  id: string; label: string; name?: string; latitude: number; longitude: number; habitat_grade?: string; canonical_habitat?: boolean;
  trip_rank?: number; trip_fit?: number; trip_species?: string; evidence_confidence?: {percent: number};
  neighborhood_depth_ft?: number[]; center_depth_ft?: number | null; terrain_interpretation?: string; species_fit?: Record<string, number>;
  /** SC2052-08: the numbers behind a loaded reef's terrain line (metres, hectares; null when absent), for a display in the page's language. */
  terrain_display?: {reliefM: number | null; areaHa: number | null};
  /** SC2207-04: set on a ranked spot by Best available (in the page only, never saved): the one-way distance from the chosen port and what it is measured on. */
  distance_nm?: number | null; distance_basis?: 'water' | 'straight'; distance_why?: RouteFailure;
  /** BF-closures-everywhere: set on every ranked place `selectBest` returns. */
  screen?: PlaceVerdict;
};
export type Area = {id: string};
export type ProtectedHit = {id: string; label: string; inside: boolean; reef: boolean; matches: {name: string; url: string; agency: string; inside: boolean}[]};
export type Publication = {export_sha256?: string} & Record<string, unknown>;
export type Atlas = {targets: Target[]; areas: Area[]; drifts?: unknown[]; publication?: Publication; source_validation_date?: string};
export type Reefs = {targets: Target[]; areas: Area[]; publication: Publication & {export_sha256: string}; source_validation_date?: string};
/** The 2D-map calls the planner makes (web/trip.ts `mapView`). */
export type MapView = {
  getSize(): {x: number; y: number};
  getBounds(): {getWest(): number; getEast(): number; getNorth(): number; getSouth(): number; contains(p: [number, number]): boolean};
};
export type Port = {id: string; name: string; region: string; match: [number, number]};
export type Filters = {species: TripSpecies; limit: number; depth: number; scope: 'region' | 'map'; port: string; distance: number};
export type Preset = 'map' | 'filtered' | 'region' | 'none';
export type RankedDetail = {targets: Target[]; areas: Area[]; publication?: Publication; fit?: boolean};
export type Summary =
  | {ok: true; counts: {waypoints: number; tracks: number; outlines: number; alignments: number; exclusions: number; trackPoints: number; largestTrack: number; contours?: number}}
  | {ok: false; message: string};
/** `species` and `forecast_points` are the alert metadata of the region file (SC1822-04); a region without them cannot save an alert. */
type Region = {id: string; timezone: string; mpa: {bounds: number[]}; species?: string[]; forecast_points?: {id: string; name: string; latitude: number; longitude: number}[]};

export interface PlannerDeps {
  atlas: Atlas;
  /** dist/protected-areas.js's screen, passed through to the export contract. */
  screen: unknown;
  /** v1's region object (dist/region.js `getRegion`), which the export contract reads. */
  region: Region;
  map: MapView;
  /** The atlas targets the Chart shows now. */
  getVisible(): Target[];
  nav: {open(): void; showMap(): void; conditions(date: string): void; chooseWaypoint?(pick: (at: {latitude: number; longitude: number}) => void): void;
    /** SC1407-15: move the Chart to show these points (the route preview), after `showMap`. */
    fit?(points: readonly {latitude: number; longitude: number}[]): void};
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  now?: () => Date;
  loadReefs?: (region: string) => Promise<Reefs>;
  loadPorts?: () => Promise<{ports?: Port[]} | null>;
  /** The region's published depth-contour file, checked (U4); `loadContourFile` by default. */
  loadContours?: (region: string, today: string) => Promise<ContourFile>;
  /** The Boat range to consider saved on this device (web/reach.ts, #644): the distance filter starts from it; 20 nm without one. */
  reachNm?: number | null;
  /** The ranked set the Chart draws (web/trip.ts listens for `skippercast:trip-ranked`). */
  emit?: (detail: RankedDetail) => void;
  /** The region's land/water check for these spots (web/land-water.ts `ensureLandWater`). */
  landWater?: (region: string, spots: readonly Target[]) => Promise<Place>;
  /** The day the app shows (web/state.ts `day`, "YYYY-MM-DD", null = today): an empty planner opens dated to it (SCJ-8). */
  viewDay?: () => string | null;
  /** SC2207-04: the water route for a place (web/route.ts `waterRoute` by default); null = not computed, so the labelled straight line. */
  route?: RouteFn;
  /** SC2207-04: the land/water product and lines the routes run on for `region`; the loaded, matching state by default (loads the shared lines file once when it is not asked for yet). */
  routeContext?: (region: string) => Promise<RouteContext>;
  /** SC0022-11: the request the signed-in person's saved-spot list is read with (fetch by default); tests pass a fixture. */
  savedSpotsFetch?: typeof fetch;
  /** SC1822-04: the request the explicit trip-alert save is sent with (fetch by default); tests pass a fixture. */
  alertFetch?: typeof fetch;
  /** SC1822-04: the profile, limits and boat read once per explicit attempt (this device's own by default). */
  alertSettings?: () => AlertSettings;
}
/** SC1822-04: the stop-by-stop legs for the alert's snapshot, computed where the dialog's route context lives (web/app/Planner.tsx). */
export type AlertLegsFn = (stops: AlertStop[]) => AlertLegs;
export const ALERT_STORAGE_NOTE = 'Saved in this browser. Alert me for this trip saves a separate snapshot to your account.';
const deviceAlertSettings = (): AlertSettings => {
  const p = activeProfile.peek();
  return {profile: p, ownBoatLimits: p === 'boat' && hasOwnLimits('boat'), limits: limitsFor(p), factors: activeBoatFactors(), boat: savedBoat()?.boat ?? null};
};
/** SC0022-11: a saved spot as the picker holds it: the source id, a display name and a position. Never its note, owner or date. */
export type SavedSpot = {id: string; name: string; latitude: number; longitude: number};
export type SavedSpotsState = 'idle' | 'loading' | 'ready' | 'failed';
export type SavedSpotRow = SavedSpot & {refused: boolean; reading: string};
export type RouteContext = {model: LandWaterModel | null; lines: LandWaterLines | null | false};

/** Only the ready product of `region` (and its lines); another region's, a loading or a failed one is no product. */
async function loadedRouteContext(region: string): Promise<RouteContext> {
  const none: RouteContext = {model: null, lines: null}, ready = (): RouteContext => {
    const s = landWaterState.peek();
    return s.region === region && s.state === 'ready' && s.model ? {model: s.model, lines: s.lines} : none;
  };
  const first = ready();
  if (!first.model || first.lines !== null) return first;
  await loadLandWaterLines(region);
  const again = ready();
  return again.model === first.model ? again : none;
}

/** The one published file the opt-in depth contour tracks read: `{collection: null}` when the region publishes none; `retry` when the read dropped (asked again on the next toggle). */
export type ContourFile = {collection: unknown} | {refused: string; retry?: true};
export async function loadContourFile(id: string, today: string, fetchFn: typeof fetch = (...a) => fetch(...a), page: () => string = () => location.href): Promise<ContourFile> {
  if (!chartFileListed(id, 'depth-contours.geojson')) return {collection: null}; // unpublished: same as a 404, no request (RF0935-1)
  const refused = (note: string, retry = false): ContourFile => ({refused: `${note} Turn off depth contour tracks to export.`, ...(retry ? {retry: true as const} : {})});
  try {
    const response = await fetchFn(new URL(depthContoursURL(id), page()).href);
    if (response.status === 404) return {collection: null};
    if (!response.ok) return refused(NOTES.failed, response.status === 429 || (response.status >= 500 && response.status < 600));
    const json: unknown = await response.json(), status = (await assessContourResponse(json, id, today, fetchFn, page())).status;
    if (status !== 'drawn') return refused(NOTES[status]);
    if ((json as {provenance?: {set?: unknown}})?.provenance?.set === 'm-v1') return refused('Metre contour tracks are not supported.');
    return {collection: json};
  } catch { return refused(NOTES.failed, true); }
}
/** Shown under Best available while the port list is unavailable (SC1737-05). */
export const PORTS_FAILED_NOTE = 'Port list unavailable, so Best available has no distance limit. It is asked again when you select Best available.';

const LOADING = 'Loading current screened reefs…';
const STORAGE_OK = 'Saved on this browser for each region. Separate from your account’s trip alerts.';
const FLOAT_INVALID = 'The float plan has a problem. Fix it or clear it before downloading the notes.';
const ROUTE_CHANGED = 'Plan or boundary check changed while routing. Try again.';
const ROUTE_HOUR = 36 * 3600_000;
const FLOAT_CHANGED = 'The float plan changed while the notes were being prepared. Download the notes again.';
/** dist/trip-export.js's own refusal for contour tracks past their source review (`today > review_expires`, UTC day). */
const CONTOURS_LAPSED = 'Depth contours cannot be exported: source review expired or undated. Turn off depth contour tracks or reload the region.';
const STORAGE_OFF = 'Browser storage is unavailable. Keep this page open until you download your plan.';
const RANKED_LAYERS: Layers = {waypoints: true, outlines: true, alignments: false, exclusions: false};
const SPOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPOT_CLEAR = 'No protected-area boundary found in this screen. Not a legal clearance.';
const SPOT_UNAVAILABLE = 'Saved spot unavailable. Open the planner and try again.';
const SPOT_CAP = 'Your plan can keep at most 100 user waypoints. Remove one first.';
const SPOT_ADDED = 'Added to this browser’s plan. Private notes are not copied.';

/** The next Friday on or after `today` (YYYY-MM-DD). Best available no longer moves the date there (SCJ-8). */
export function nextFriday(today: string): string {
  const d = new Date(today + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + (5 - d.getUTCDay() + 7) % 7);
  return d.toISOString().slice(0, 10);
}

/** The evidence-confidence percent every ranked spot shares, or null when they differ, one is missing or non-finite, or fewer than two are ranked (SC0122-03). */
export function sharedConfidence(spots: readonly Target[]): number | null {
  const ranked = spots.filter(t => t.trip_rank);
  const first = ranked[0]?.evidence_confidence?.percent;
  if (ranked.length < 2 || typeof first !== 'number' || !Number.isFinite(first)) return null;
  return ranked.every(t => t.evidence_confidence?.percent === first) ? first : null;
}

/** The ranked fit for the plan's species: lingcod, reef rockfish, or the weaker of the two. */
export function planFit(t: Target, species: TripSpecies): number | undefined {
  const fit = t.species_fit ?? {};
  return species === 'lingcod' ? fit.lingcod : species === 'rockfish' ? fit['rockfish-reef'] : Math.min(fit.lingcod ?? NaN, fit['rockfish-reef'] ?? NaN);
}

type RunPoint = {latitude: number; longitude: number};
/**
 * SC2052-09: a shorter order for the chosen stops, by straight-line `distanceNm` (the planner's own leg measure). `start` and `end` are fixed
 * anchors the legs run from and to (the home port, the launch ramp); with no `start` the first stop is pinned, or, with only an `end`, the path
 * is solved from that end and read backwards (leg lengths are symmetric). Nearest neighbour (ties: lower original position) improved by 2-opt on
 * the free stops; the result replaces the incumbent only when strictly shorter, so a tie or an already-shortest order is returned unchanged.
 * Module-private (so the closures guard's planner.ts export list is unchanged) and offered on the planner model as `shorterRunOrder`.
 * Straight line, not `waterRoute`: that is asynchronous, needs the shoreline lines and a request budget, and is for the legs, not for ordering.
 */
function shorterRunOrder<S extends RunPoint & {id: string}>(stops: readonly S[], ends: {start?: RunPoint | null; end?: RunPoint | null} = {}): {ids: string[]; changed: boolean; beforeNm: number; afterNm: number} {
  const {start = null, end = null} = ends, total = (order: readonly RunPoint[]): number => [start, ...order, end].filter((p): p is RunPoint => !!p).reduce((sum, p, i, all) => i ? sum + distanceNm(all[i - 1]!, p) : 0, 0);
  const beforeNm = total(stops), ids = stops.map(s => s.id), same = {ids, changed: false, beforeNm, afterNm: beforeNm};
  if (stops.length < 2) return same;
  const backwards = !start && !!end, head = backwards ? end : start, tail = backwards ? null : end;
  const pool = stops.map((s, at) => ({p: s as RunPoint, at}));
  const seq: {p: RunPoint; at: number}[] = head ? [{p: head, at: -1}] : [pool.shift()!];
  while (pool.length) {
    let best = 0, bestNm = Infinity;
    pool.forEach((c, i) => { const nm = distanceNm(seq.at(-1)!.p, c.p); if (nm < bestNm || (nm === bestNm && c.at < pool[best]!.at)) { best = i; bestNm = nm; } });
    seq.push(...pool.splice(best, 1));
  }
  if (tail) seq.push({p: tail, at: -1});
  const last = seq.length - 1 - (tail ? 1 : 0), d = (i: number, j: number): number => i < 0 || j >= seq.length ? 0 : distanceNm(seq[i]!.p, seq[j]!.p);
  for (let pass = 0, again = true; again && pass < 100; pass++) {
    again = false;
    for (let i = 1; i < last; i++) for (let j = i + 1; j <= last; j++) {
      if (d(i - 1, j) + d(i, j + 1) - d(i - 1, i) - d(j, j + 1) < -1e-9) { seq.splice(i, j - i + 1, ...seq.slice(i, j + 1).reverse()); again = true; }
    }
  }
  const order = seq.filter(s => s.at >= 0).map(s => stops[s.at]!);
  if (backwards) order.reverse();
  const afterNm = total(order);
  return afterNm < beforeNm - 1e-9 ? {ids: order.map(s => s.id), changed: true, beforeNm, afterNm} : same;
}

// The shared JavaScript modules type their option bags from their defaults, too narrowly to call with real values.
type Loose<T> = (...args: unknown[]) => T;
const presetTargets = exportPresetTargets as unknown as Loose<Target[]>;
const rankBest = bestSpots as unknown as Loose<Target[]>;
const reefTrip = loadReefTrip as unknown as (region: string) => Promise<Reefs>;

const dispatch = (detail: RankedDetail): void => { document.dispatchEvent(new CustomEvent('skippercast:trip-ranked', {detail})); };

export type Planner = ReturnType<typeof createPlanner>;

export function createPlanner(deps: PlannerDeps) {
  const {atlas, screen, region, map} = deps;
  const storage = deps.storage === undefined ? browserStorage() : deps.storage;
  const now = deps.now ?? (() => new Date());
  const loadReefs = deps.loadReefs ?? reefTrip;
  const emit = deps.emit ?? dispatch;
  const landWater = deps.landWater ?? ((id: string, spots: readonly Target[]) => ensureLandWater(id, spots));
  const waterRouteFor = deps.route ?? waterRoute, routeContext = deps.routeContext ?? loadedRouteContext;
  const today = new Intl.DateTimeFormat('en-CA', {timeZone: region.timezone, year: 'numeric', month: '2-digit', day: '2-digit'}).format(now());
  let raw: string | null = null;
  try { raw = storage?.getItem(draftKey(region.id)) ?? null; } catch { /* storage blocked */ }
  let savedPort: string | null = null;
  try { savedPort = storage?.getItem(HOME_PORT_KEY) ?? null; } catch { /* storage blocked */ }

  const initial = readDraft(raw, atlas, today) as Draft;
  try { const id = JSON.parse(raw ?? 'null')?.launchId; if (typeof id === 'string') initial.launchId = id; } catch { /* invalid draft */ }
  try { const saved = JSON.parse(raw ?? 'null')?.timing; if (saved !== undefined) initial.timing = timingInputs(saved); } catch { /* invalid draft */ }
  const waypointPosition = signal<{latitude: number; longitude: number} | null>(null);
  const draft = signal<Draft>(initial);
  const tripAtlas = signal<Atlas>({...atlas, targets: [...atlas.targets], areas: [...atlas.areas]});
  const ranked = signal(false), filtersDirty = signal(false), restorePending = signal(!!initial.rankedPlan);
  const contourTracks = signal(false), contourFile = signal<ContourFile | null>(null);
  let contourLoad: Promise<void> | null = null;
  const allowResearch = signal(false), search = signal(''), loading = signal(false), portsReady = signal(false), portsFailed = signal(false);
  const filters = signal<Filters>({species: 'reef', limit: 20, depth: 300, scope: 'region', port: '', distance: deps.reachNm ?? 20});
  const ports = signal<Port[]>([]);
  /** SC2052-09: what the last Shorter run order tap said when it moved nothing, tied to the `ids` array it was about. */
  const shorterNote = signal<{ids: string[]; key: 'planner.order.shorterSame' | 'planner.order.shorterRefused'} | null>(null);
  const scopeStatus = signal(''), actionStatus = signal(''), storageNote = signal(storage ? STORAGE_OK : STORAGE_OFF);
  /** Bumped when the screen's age or the map may have changed (open, boundaries, each minute while open). */
  const tick = signal(0);
  let revision = 0, restoring = false, canonical: Reefs | null = null;

  const persist = (next: Draft): void => {
    draft.value = next;
    try { if (!storage) throw Error('no storage'); storage.setItem(draftKey(region.id), JSON.stringify(next)); storageNote.value = STORAGE_OK; } catch { storageNote.value = STORAGE_OFF; }
  };
  // An included launch resolves to exactly the explicit current choice, else the saved id: never the first listed point (RF0814-7).
  // Only the unchecked optional control keeps the first-point default.
  const launch = computed(() => {
    const list: readonly LaunchPoint[] = launchPoints.value?.region === region.id ? launchPoints.value.points : [], found = list.find(p => p.id === (launchChoice.value[region.id] ?? draft.value.launchId));
    return draft.value.launchId ? found : found ?? list[0];
  });
  // Untracked: the counts depend on exportKey (id and resolved point), never on a plan name or date keystroke.
  const launchUnresolved = (): boolean => untracked(() => !!draft.value.launchId && !launch.value);
  const launchPoint = (): UserWaypoint[] => draft.value.launchId && launch.value ? userWaypoints([{...launch.value, id: `user:launch-${launch.value.id.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 72)}`, name: `Launch · ${launch.value.name}`.slice(0, 80), category: 'other'}]) as UserWaypoint[] : [];
  const exportDraft = (): Draft => { const d = draft.value, l = launchPoint(); return {...d, ids: [...d.ids, ...l.map(p => p.id)], userWaypoints: [...(d.userWaypoints ?? []), ...l]}; };
  function setLaunch(on: boolean): void { revision++; persist({...draft.value, launchId: on ? launch.value?.id : undefined}); }
  if (typeof location !== 'undefined') void loadLaunchPoints(region.id);
  const selected = (): Target[] => {
    const d = exportDraft(), targets = [...tripAtlas.value.targets, ...(d.userWaypoints ?? []).map(userWaypointTarget)];
    return d.ids.map(id => targets.find(t => t.id === id)).filter((t): t is Target => !!t);
  };
  const orderedStops = computed(selected);
  const rankedDetail = (): RankedDetail => ({targets: selected(), areas: tripAtlas.value.areas.filter(a => draft.value.ids.includes(a.id)), publication: tripAtlas.value.publication});
  const unrank = (): void => { ranked.value = false; emit({targets: [], areas: []}); };

  /** The export contract's request for the draft; throws what blocks an export. */
  function request(d: Draft = exportDraft()) {
    if (activeRegion.value && activeRegion.value !== region.id) throw Error('Region changed. Open the planner again before exporting.');
    if (launchUnresolved()) throw Error('Included launch ramp is unavailable. Uncheck it or choose a listed launch before exporting.');
    if (restorePending.value) throw Error('Saved ranked plan needs current reef data. Restore it or select Best available again.');
    if (filtersDirty.value) throw Error('Trip filters changed. Select Best available again before exporting.');
    if (d.layers.exclusions && d.avoidScope === 'map' && !map.getSize().x) throw Error('Open the map to choose its coverage first, or choose Whole selected region for protected-area outlines.');
    const b = map.getBounds(), on = contourTracks.value, file = contourFile.value;
    if (on && !file) throw Error('Loading depth contours…');
    if (on && file && 'refused' in file) throw Error(file.refused);
    return {...(on && file && 'collection' in file ? {contours: file} : {}), allowResearch: allowResearch.value, atlas: tripAtlas.value, userWaypoints: d.userWaypoints ?? [], screen, ids: d.ids, layers: d.layers, region, title: `${d.name || 'My fishing day'} · ${d.date || today}`,
      bounds: d.avoidScope === 'region' ? region.mpa.bounds : [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]};
  }

  /** What the counts depend on: a plan name or date keystroke never re-runs the screen or redraws the Chart. */
  const exportKey = computed(() => { const d = draft.value; return JSON.stringify([d.ids, d.layers, d.avoidScope, d.userWaypoints, d.launchId, launch.value]); });
  const summary = computed<Summary>(() => {
    void tick.value; void exportKey.value; void activeRegion.value;
    try { return {ok: true, counts: (buildExport(request(untracked(exportDraft))) as {counts: Extract<Summary, {ok: true}>['counts']}).counts}; } catch (error) { return {ok: false, message: (error as Error).message}; }
  });
  const protectedHits = computed<ProtectedHit[]>(() => {
    void tick.value;
    return protectedPlanHits(screen, selected(), tripAtlas.value.areas) as ProtectedHit[];
  });
  const notesReady = computed(() => {
    if (summary.value.ok) return true;
    try { return !!protectedPlanNotes(request(), draft.value); } catch { return false; }
  });
  const spots = computed<Target[]>(() => {
    const q = search.value.trim().toLowerCase(), r = ranked.value, ids = draft.value.ids, research = allowResearch.value;
    return tripAtlas.value.targets
      .filter(t => (isMeasuredTarget(t) || research || ids.includes(t.id)) && (!r || t.trip_rank) && `${t.id} ${t.label} ${t.habitat_grade}`.toLowerCase().includes(q))
      .sort((a, b) => r ? (a.trip_rank ?? 0) - (b.trip_rank ?? 0) : 0);
  });
  /** While ranked, every valid change redraws the ranked set on the Chart. */
  const stopRanked = effect(() => { if (ranked.value && summary.value.ok) emit(untracked(rankedDetail)); });
  // SCJ-2c: the brief measures from this same port (web/ports.ts `plannerPort`).
  const stopPort = effect(() => { plannerPort.value = {region: region.id, id: filters.value.port}; });

  // web/ports.ts `loadPorts` by default (10 s timeout, schema check, cleared on failure); a failed or missing list sets `portsFailed`.
  const portSource: () => Promise<{ports?: Port[]} | null> = deps.loadPorts ?? (() => loadPorts().then(list => ({ports: list.map(p => ({...p, match: [p.match[0], p.match[1]]}))})));
  const loadPortList = (): Promise<void> => Promise.resolve().then(portSource).then(d => {
    if (!Array.isArray(d?.ports)) throw Error('Port list unavailable');
    const list = d.ports.filter(p => p.region === region.id), chosen = filters.value.port;
    batch(() => { ports.value = list; portsFailed.value = false; filters.value = {...filters.value, port: portChoice(list, chosen, savedPort)}; });
  }).catch(() => { portsFailed.value = true; }).finally(() => { portsReady.value = true; });
  const portsLoaded = loadPortList();

  function setFilter<K extends keyof Filters>(key: K, value: Filters[K]): void {
    revision++;
    filters.value = {...filters.value, [key]: value};
    if (ranked.value) { filtersDirty.value = true; scopeStatus.value = 'Trip filters changed. Select Best available again to apply them.'; }
  }
  function edit(patch: Partial<Pick<Draft, 'name' | 'date' | 'avoidScope'>>): void { revision++; persist({...draft.value, ...patch}); }
  /** SC2252-04: the leave-port time and minutes fishing, kept in this browser's draft only. No ranking or filter change. */
  function editTiming(patch: Partial<TripTimingInputs>): boolean {
    const next = parseTiming(patch.leavePortAt ?? (draft.value.timing ?? DEFAULT_TIMING).leavePortAt, patch.fishMin ?? (draft.value.timing ?? DEFAULT_TIMING).fishMin);
    if (!next) return false;
    persist({...draft.value, timing: next});
    return true;
  }
  function setLayer(key: LayerKey, on: boolean): void { revision++; persist({...draft.value, layers: {...draft.value.layers, [key]: on}}); }
  function toggleSpot(id: string, on: boolean): void {
    revision++;
    const ids = draft.value.ids;
    persist({...draft.value, ids: on ? [...new Set([...ids, id])] : ids.filter(x => x !== id)});
  }
  // Remove only recommendation presentation; keep the publication and habitat evidence.
  const withoutRank = (t: Target): Target => {
    const {trip_rank, trip_fit, trip_species, distance_nm, distance_basis, distance_why, ...plain} = t;
    return {...plain, ...(trip_rank ? {name: t.label || t.id} : {})};
  };
  /** The one manual-order commit (Move up/down, Shorter run order): unrank, keep the evidence, persist and mark `manualOrder`. */
  function commitOrder(d: Draft, ids: string[]): void {
    revision++;
    batch(() => {
      unrank();
      tripAtlas.value = {...tripAtlas.value, targets: tripAtlas.value.targets.map(withoutRank)};
      persist({...d, ids, rankedPlan: d.rankedPlan ? {...d.rankedPlan, manualOrder: true} : null});
      scopeStatus.value = 'Your own stop order.';
    });
  }
  function moveStop(id: string, direction: 'up' | 'down'): boolean {
    const d = draft.value, at = d.ids.indexOf(id), to = at + (direction === 'up' ? -1 : 1);
    if (disposed || restorePending.value || id.startsWith('user:launch-') || at < 0 || to < 0 || to >= d.ids.length) return false;
    const ids = [...d.ids];
    [ids[at], ids[to]] = [ids[to]!, ids[at]!];
    commitOrder(d, ids);
    return true;
  }
  /**
   * SC2052-09: only when tapped. The home port (when listed) is where the legs start and the launch ramp (when chosen) is where they end;
   * with neither, the first stop stays first. Never adds, drops or re-screens a stop: an unresolved, unplaced or repeated stop, a pending
   * restore or an unresolved launch refuses without touching the plan. Returns what happened.
   */
  function shortenRun(): 'moved' | 'same' | 'refused' {
    const result = tryShortenRun(), at = draft.peek().ids;
    shorterNote.value = result === 'moved' ? null : {ids: at, key: result === 'same' ? 'planner.order.shorterSame' : 'planner.order.shorterRefused'};
    return result;
  }
  function tryShortenRun(): 'moved' | 'same' | 'refused' {
    const d = draft.value, byId = new Map(selected().map(t => [t.id, t])), stops = d.ids.map(id => byId.get(id));
    if (disposed || restorePending.value || launchUnresolved() || d.ids.length < 2 || new Set(d.ids).size !== d.ids.length
      || !stops.every(t => t && Number.isFinite(t.latitude) && Number.isFinite(t.longitude))) return 'refused';
    const port = portsFailed.value ? undefined : ports.value.find(p => p.id === filters.value.port), home = port ? {latitude: port.match[0], longitude: port.match[1]} : null;
    const ramp = d.launchId ? launch.value : undefined, run = shorterRunOrder(stops as Target[], {start: home, end: ramp ?? home});
    if (!run.changed) return 'same';
    commitOrder(d, run.ids);
    return 'moved';
  }
  function setContourTracks(on: boolean): void {
    contourTracks.value = on;
    if (contourLoad || (!on && contourFile.value)) return;
    contourFile.value = null; // "Loading depth contours…" until it settles
    contourLoad = Promise.resolve().then(() => (deps.loadContours ?? loadContourFile)(region.id, now().toISOString().slice(0, 10)))
      .catch((): ContourFile => ({refused: `${NOTES.failed} Turn off depth contour tracks to export.`, retry: true}))
      .then(file => { contourFile.value = file; if ('retry' in file && file.retry) contourLoad = null; });
  }
  function setResearch(on: boolean): void {
    revision++;
    allowResearch.value = on;
    scopeStatus.value = on ? 'Research-coordinate export enabled for this session. Review the evidence class for each selected point.'
      : 'Research-coordinate export disabled. Saved research selections are retained but cannot be downloaded.';
    persist(draft.value);
  }
  function preset(scope: Preset): void {
    if (scope === 'filtered' && !allowResearch.value) { scopeStatus.value = 'Enable Research-coordinate export to use filtered research references.'; return; }
    // No map width: nothing changes but the message, so the page keeps the ranked plan and both export blockers storage would restore.
    if (scope === 'map' && !map.getSize().x) { scopeStatus.value = 'Open the map to choose an area first. Your selection is retained.'; return; }
    revision++;
    batch(() => { filtersDirty.value = false; restorePending.value = false; unrank(); draft.value = {...draft.value, rankedPlan: null}; });
    const targets = presetTargets({scope, targets: tripAtlas.value.targets, visible: deps.getVisible(), allowResearch: allowResearch.value,
      contains: (t: Target) => map.getBounds().contains([t.latitude, t.longitude])});
    batch(() => {
      persist({...draft.value, ids: targets.map(t => t.id)});
      scopeStatus.value = `${targets.length} spots selected. ${scope === 'region' ? 'Whole-region selection ignores map filters. Review individual spots below.' : 'Your previous selection has been replaced.'}`;
    });
  }
  function add(id: string): void {
    const t = tripAtlas.value.targets.find(x => x.id === id);
    if (!t) return;
    revision++;
    batch(() => {
      if (ranked.value && !t.trip_rank) unrank();
      if (!isMeasuredTarget(t) && !allowResearch.value) scopeStatus.value = 'Saved research reference. Enable Research-coordinate export to include it in a download.';
      if (!draft.value.ids.includes(id)) { persist({...draft.value, ids: [...draft.value.ids, id]}); track('spot_saved'); } else persist(draft.value);
    });
  }
  function open(): void { deps.nav.open(); tick.value++; }
  function chooseWaypoint(): void {
    deps.nav.chooseWaypoint?.(at => { waypointPosition.value = at; open(); });
  }
  function saveWaypoint(name: string, category: string): void {
    const at = waypointPosition.value;
    if (!at) return;
    const candidate = {id: `user:${crypto.randomUUID()}`, name, category, ...at}, verdict = screenPlace(screen, at);
    if (placeRefused(verdict)) { actionStatus.value = `Not saved: ${verdictLine(verdict)}.`; return; }
    const points = userWaypoints([...(draft.value.userWaypoints ?? []), candidate]) as UserWaypoint[];
    if (!points.some(t => t.id === candidate.id)) { actionStatus.value = 'Choose a name (up to 80 characters), a listed category and a valid map position. Limit: 100 waypoints.'; return; }
    revision++;
    batch(() => {
      if (ranked.value) unrank();
      persist({...draft.value, userWaypoints: points, ids: [...draft.value.ids, candidate.id]});
      waypointPosition.value = null;
      actionStatus.value = 'User waypoint saved on this browser. Category is your label, not verified habitat or navigation guidance.';
    });
  }
  /**
   * SCJ-1: a recommended habitat place joins the trip as a user waypoint with a stable id (`user:habitat-<id>`, the id's
   * characters outside the user-waypoint id rule as `-`), through saveWaypoint's validation. Again for the same place adds nothing.
   */
  function addPlace(p: {id: string; name: string; latitude: number; longitude: number; shore?: boolean}): string | null {
    const verdict = screenPlace(screen, p);
    if (placeRefused(verdict)) { actionStatus.value = `Not saved: ${verdictLine(verdict)}.`; return null; }
    const id = `user:${p.id.startsWith('survey:') ? 'survey' : 'habitat'}-${p.id.replace(/^(habitat|survey):/, '').replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 72)}`;
    const saved: UserWaypoint[] = draft.value.userWaypoints ?? [], known = saved.some((t: UserWaypoint) => t.id === id);
    const points: UserWaypoint[] = known ? saved : userWaypoints([...saved, {id, name: p.name.slice(0, 80), category: p.shore ? 'other' : 'reef', latitude: p.latitude, longitude: p.longitude}]) as UserWaypoint[];
    if (!points.some((t: UserWaypoint) => t.id === id)) { actionStatus.value = 'Choose a name (up to 80 characters), a listed category and a valid map position. Limit: 100 waypoints.'; return null; }
    if (known && draft.value.ids.includes(id)) return id;
    revision++;
    batch(() => {
      if (ranked.value) unrank();
      persist({...draft.value, userWaypoints: points, ids: [...draft.value.ids, id]});
      actionStatus.value = 'User waypoint saved on this browser. Category is your label, not verified habitat or navigation guidance.';
    });
    return id;
  }
  function removeWaypoint(id: string): void {
    if (launchPoint().some(p => p.id === id)) { setLaunch(false); return; }
    revision++;
    persist({...draft.value, userWaypoints: (draft.value.userWaypoints ?? []).filter(t => t.id !== id), ids: draft.value.ids.filter(x => x !== id)});
  }

  async function selectBest(): Promise<void> {
    const mine = ++revision, f = filters.value, b = map.getBounds();
    loading.value = true;
    scopeStatus.value = LOADING;
    try {
      await portsLoaded;
      if (portsFailed.value) await loadPortList(); // one retry per click; still failed: no distance limit
      const loaded = await loadReefs(region.id);
      if (mine !== revision) return;
      // Distances run from the chosen listed port (web/ranking.ts `Origin`), never the device position; no port, no distance.
      const port = ports.value.find(p => p.id === filters.value.port);
      if (f.scope === 'map' && !map.getSize().x) throw Error('Open the map first to choose its area.');
      if (f.depth > 300 || f.depth < 25 || !Number.isFinite(f.distance) || f.distance <= 0) throw Error('Choose a depth from 25–300 ft and a positive distance.');
      const place = await landWater(region.id, loaded.targets), stats = {withheld: 0};
      if (mine !== revision) return;
      const origin = port ? {latitude: port.match[0], longitude: port.match[1]} : null;
      // The water routes of this click (SC2207-04): the context is read once, and no port means no routing at all.
      const context: RouteContext = origin ? await routeContext(region.id).catch((): RouteContext => ({model: null, lines: null})) : {model: null, lines: null};
      if (mine !== revision) return;
      let routes = 0;
      const distanceFor = origin ? (t: Target, straightNm: number) => {
        const r = routes < ROUTE_BUDGET ? (routes++, waterRouteFor(context.model, context.lines, origin, t)) : null;
        return r?.ok ? {nm: r.nm, basis: 'water' as const} : {nm: straightNm, basis: 'straight' as const, ...(r && !r.ok ? {why: r.reason} : {})};
      } : undefined;
      const best = rankBest(loaded, screen, {species: f.species, count: f.limit, maxDepth: f.depth, maxDistanceNm: f.distance,
        bounds: f.scope === 'map' ? [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()] : null,
        origin, place, stats, distanceFor});
      for (const t of best) t.screen = screenPlace(screen, t);
      const held = withheldNote(stats.withheld);
      if (!best.length) throw Error(`No ranked reefs meet these filters and current checks.${held ? ` ${held}` : ''} Widen the area or distance; no weaker spots were added.`);
      canonical = loaded;
      const d = draft.value, ids = best.map(t => t.id);
      const name = d.name === 'My fishing day' ? 'Lingcod + rockfish' : d.name, date = d.date;
      batch(() => {
        tripAtlas.value = {...tripAtlas.value, publication: loaded.publication, source_validation_date: loaded.source_validation_date,
          targets: [...atlas.targets, ...loaded.targets.map(t => best.find(s => s.id === t.id) ?? t)], areas: [...atlas.areas, ...loaded.areas]};
        filtersDirty.value = false; restorePending.value = false;
        persist({...d, ids, name, date, layers: {...RANKED_LAYERS},
          rankedPlan: {sha256: loaded.publication.export_sha256, species: f.species, priorities: best.map(t => ({id: t.id, rank: t.trip_rank!}))}});
        ranked.value = true;
        scopeStatus.value = `${best.length} distinct reef spots ranked. Waypoints + reef outlines only. ${best.length < f.limit ? 'Fewer than your requested limit qualified. ' : ''}${held ? `${held} ` : ''}Check conditions for ${date} before committing to the trip.`;
      });
    } catch (error) {
      if (mine === revision) scopeStatus.value = (error as Error).message;
    } finally {
      loading.value = false;
      if (mine !== revision && scopeStatus.value === LOADING) scopeStatus.value = 'Selection changed while loading. Select Best available again to apply it.';
    }
  }

  /** SCJ-8: an empty planner opens ranked, dated the viewed day when it is a real day from today on, else today. Places or a saved ranked plan stay as they are. */
  function openReady(): void {
    if (ranked.value || restorePending.value || loading.value || draft.value.ids.length) return;
    const v = deps.viewDay?.() ?? null, at = new Date(`${v}T12:00:00Z`);
    const ok = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === v && v >= today;
    draft.value = {...draft.value, date: ok ? v : today}; // in the page only: selectBest saves it with the ranked places
    void selectBest();
  }

  /** A saved ranked plan, re-applied from the current publication only when it is the one the plan ranked. */
  async function restore(): Promise<void> {
    if (!restorePending.value || restoring || loading.value) return;
    restoring = true;
    const mine = revision;
    try {
      const loaded = await loadReefs(region.id), plan = draft.value.rankedPlan;
      if (!restorePending.value || !plan || mine !== revision) return;
      if (plan.sha256 !== loaded.publication.export_sha256) throw Error('Saved reef data changed. Select Best available again; your saved selections have been retained for review.');
      if (plan.priorities.some(p => !loaded.targets.some(t => t.id === p.id))) throw Error('Saved reefs are unavailable. Select Best available again.');
      const saved = loaded.targets.filter(t => plan.priorities.some(p => p.id === t.id)), place = await landWater(region.id, saved);
      if (!restorePending.value || mine !== revision) return;
      if (saved.some(t => place(t).state !== 'water')) throw Error('A saved spot is not confirmed on water by the current land/water check. Select Best available again.');
      canonical = loaded;
      batch(() => {
        tripAtlas.value = {...tripAtlas.value, publication: loaded.publication, source_validation_date: loaded.source_validation_date, areas: [...atlas.areas, ...loaded.areas],
          targets: [...atlas.targets, ...loaded.targets.map(t => {
            const p = plan.priorities.find(x => x.id === t.id);
            if (plan.manualOrder) return withoutRank(t);
            if (!p) return t;
            const s: Target = {...t, trip_rank: p.rank, trip_fit: planFit(t, plan.species), trip_species: plan.species};
            s.name = waypointTitle(s) as string;
            return s;
          })]};
        filters.value = {...filters.value, species: plan.species};
        restorePending.value = false;
        ranked.value = !plan.manualOrder && draft.value.ids.every(id => plan.priorities.some(p => p.id === id));
        scopeStatus.value = plan.manualOrder ? 'Your own stop order.' : 'Saved ranked reefs restored from the current publication. Check your trip conditions before departure.';
      });
    } catch (error) {
      if (mine === revision) scopeStatus.value = (error as Error).message;
    } finally { restoring = false; }
  }

  /** The file for `kind`, after the publication and every boundary are checked again. */
  async function exportFile(kind: 'gpx' | 'notes', guard: {current?: () => boolean} = {}): Promise<File> {
    // SC1407-14: the float plan and the plan/file key are captured before any wait; a notes file never carries fields from another opening, edit, date or plan.
    // `guard.current` lets the caller recheck the same snapshot right before it saves the file.
    const float = kind === 'notes' ? floatSnapshot() : null;
    if (float) guard.current = () => floatCurrent(float);
    if (draft.value.ids.some(id => tripAtlas.value.targets.find(t => t.id === id)?.canonical_habitat)) {
      const latest = await loadReefs(region.id);
      if (latest.publication.export_sha256 !== canonical?.publication.export_sha256) throw Error('Reef data changed. Select Best available again before exporting.');

    }
    // Repeat the authoritative screen here, even if the preview count was valid moments ago.
    const d = draft.value;
    if (kind === 'notes') {
      if (float && !floatCurrent(float)) throw Error(FLOAT_CHANGED);
      const context = protectedPlanNotes(request(), {...d, date: d.date || today}, float?.record ?? null);
      if (context) return new File([context], `SkipperCast-${region.id}-${d.date || today}-boundary-context.html`, {type: 'text/html'});
    }
    const result = buildExport(request()) as {gpx: string; counts: {waypoints: number}};
    if (kind === 'gpx') { const c = checkGpx(result.gpx, {waypoints: result.counts.waypoints}, screen ?? null); if (!c.ok) throw Error(`The GPX file failed its own check: ${c.problems[0]}. Nothing was handed over.`); }
    const base = `SkipperCast-${region.id}-${d.date || today}-${result.counts.waypoints}wp`;
    return kind === 'notes'
      ? new File([offlineNotes(result, region, {...d, date: d.date || today}, coordinates.value, float?.record ?? null) as string], `${base}.html`, {type: 'text/html'})
      : new File([result.gpx], `${base}.gpx`, {type: 'application/gpx+xml'});
  }
  // SC1407-14: the float plan lives here, in memory, for one opening of the dialog. Never in the draft, storage, the file key, GPX, the alert or telemetry.
  const floatPlan = signal<FloatPlanFields>(emptyFloatPlan()), floatBackAuto = signal(true), floatOpen = signal(false);
  let floatGen = 0, floatRev = 0;
  const floatCheck = () => validateFloatPlan(floatPlan.value, draft.value.date || today, region.timezone);
  const floatErrors = computed(() => { const c = floatCheck(); return c.ok ? {} : c.errors; });
  function floatSnapshot(): {record: FloatPlanRecord | null; gen: number; rev: number; date: string; key: string} {
    const c = floatCheck();
    if (!c.ok) throw Error(FLOAT_INVALID);
    return {record: c.record, gen: floatGen, rev: floatRev, date: draft.value.date || today, key: fileKey()};
  }
  const floatCurrent = (s: {gen: number; rev: number; date: string; key: string}): boolean => !disposed && s.gen === floatGen && s.rev === floatRev && s.date === (draft.value.date || today) && s.key === fileKey();
  function setFloatPlanOpen(on: boolean, seed?: {fields: FloatPlanFields; backAuto: boolean}): void {
    if (on === floatOpen.peek()) return;
    floatGen++; floatRev++;
    batch(() => { floatOpen.value = on; floatPlan.value = on && seed ? {...seed.fields} : emptyFloatPlan(); floatBackAuto.value = on ? (seed?.backAuto ?? true) : true; });
  }
  function editFloatPlan(patch: Partial<FloatPlanFields>): void {
    if (!floatOpen.peek()) return;
    floatRev++;
    batch(() => { floatPlan.value = {...floatPlan.value, ...patch}; if ('backBy' in patch) floatBackAuto.value = false; });
  }
  /** A date change: an untouched automatic Be back by is re-evaluated by the view; this sets it without marking it the person's own. */
  function reseedFloatBackBy(backBy: string): void {
    if (!floatOpen.peek() || !floatBackAuto.peek() || floatPlan.peek().backBy === backBy) return;
    floatRev++; floatPlan.value = {...floatPlan.value, backBy};
  }
  const save = (file: File): void => {
    const url = URL.createObjectURL(file), a = document.createElement('a');
    a.href = url; a.download = file.name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };
  const routing = signal(false), routeView = signal<RouteStatus>('');
  /** The status line as English text, exactly as it was written before the page worded it itself (check time as stored, refusal message as thrown); the page reads `routeView`. */
  const routeStatus = computed(() => {
    const s = routeView.value;
    if (typeof s === 'string') return s;
    return s.kind === 'checked' ? `Boundary check: ${s.checkedAt} · ${s.nm.toFixed(1)} nm planning route. ${ROUTE_WARNING}` : s.message;
  });
  /** A refusal as data: a known one keeps its code and variables, any other keeps its message as written. */
  const refusedStatus = (error: unknown): RouteStatus => ({kind: 'error', message: (error as Error).message, ...(error instanceof RouteError ? {refusal: error.refusal} : {})});
  /** The one route calculation: the download and Show route on Chart each call it for themselves, with every export gate. */
  async function buildPlanningRoute() {
    const key = fileKey();
    // Retain all existing consent, publication, whole-reef and export guards.
    await exportFile('gpx');
    await landWater(region.id, selected());
    const context = await routeContext(region.id);
    if (disposed || key !== fileKey()) throw new RouteError('Plan changed while routing. Try again.', {code: 'planChanged'});
    buildExport(request());
    const stops = selected();
    // The optional launch is stored last by the legacy waypoint export, but is
    // the starting stop for this separate route. The remaining selection keeps its order.
    if (launchPoint().length && stops.length) stops.unshift(stops.pop()!);
    const screenKey = JSON.stringify((screen as RouteScreen).exportExclusions());
    const r = buildProtectedRoute({...context, screen: screen as RouteScreen, stops,
      title: `${draft.value.name} · ${draft.value.date || today}`, now: now()});
    return {r, context, screenKey};
  }
  async function exportRouteFile(): Promise<File> {
    const {r} = await buildPlanningRoute();
    routeView.value = {kind: 'checked', checkedAt: r.checkedAt, nm: r.nm};
    return new File([r.gpx], `SkipperCast-${region.id}-${draft.value.date || today}-planning-route.gpx`, {type:'application/gpx+xml'});
  }
  async function deliverRoute(): Promise<void> {
    if (disposed || routing.value) return;
    routing.value = true; routeView.value = '';
    try { const file = await exportRouteFile(); if (!disposed) save(file); }
    catch (error) { if (!disposed) routeView.value = refusedStatus(error); }
    finally { routing.value = false; }
  }
  // SC1407-15: Show route on Chart. The route is drawn from its own calculation (buildPlanningRoute) and lives in memory only, owned here.
  // It is removed the moment anything it was built from changes (stops, their order, region, the boundary screen, the water data) or
  // buildProtectedRoute would now refuse; it is never rebuilt or restored on its own, and the download never reads it.
  const routeToken = {};
  let routeGen = 0, routeAttempt = 0, routeLive: {checkedAt: string; screenKey: string; points: readonly {latitude: number; longitude: number}[]; water: {state: unknown; region: unknown; model: unknown; lines: unknown}} | null = null;
  let routeExpiry: ReturnType<typeof setTimeout> | undefined, routeHealth: ReturnType<typeof setInterval> | undefined, routeWatching = false;
  const routeKey = (): string => JSON.stringify([selected().map(t => [t.id, t.latitude, t.longitude]), launch.value, draft.value.layers, draft.value.avoidScope, activeRegion.value,
    allowResearch.value, contourTracks.value, contourFile.value, filtersDirty.value, restorePending.value, tripAtlas.value.publication?.export_sha256]);
  /** Re-read the complete boundary snapshot and the whole line's coverage, not just its check time. A throw is a refusal. */
  function routeScreenOk(checkedAt: string, screenKey: string, points: readonly {latitude: number; longitude: number}[]): boolean {
    try {
      const sc = screen as RouteScreen | null, age = now().getTime() - Date.parse(checkedAt);
      const snapshot = sc?.exportExclusions?.(), geometry = {type: 'LineString', coordinates: points.map(p => [p.longitude, p.latitude])};
      return !!sc?.ready?.() && snapshot?.checked_at === checkedAt && JSON.stringify(snapshot) === screenKey
        && Number.isFinite(age) && age >= -300_000 && age <= ROUTE_HOUR
        && sc.coversGeometry(geometry) === true && sc.geometryAllowed(geometry) === true;
    } catch { return false; }
  }
  /** The page's events where it has them (a test stand-in or a worker may not). */
  const pageEvents = (): Pick<Document, 'addEventListener' | 'removeEventListener'> | null => typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : null;
  const stopRouteWatch = (): void => {
    clearTimeout(routeExpiry); clearInterval(routeHealth); routeExpiry = routeHealth = undefined;
    if (routeWatching) pageEvents()?.removeEventListener('visibilitychange', checkRoutePreview);
    routeWatching = false;
  };
  /** Remove the line and everything that watches it. `say`: tell the person it went. */
  function dropRoute(say = true): void {
    routeGen++;
    if (routeLive && say && !disposed) routeView.value = t('planner.route.removed', language.peek());
    routeLive = null; stopRouteWatch(); clearPlanningRoute(routeToken);
  }
  /** Minute health check, resume from background and the first millisecond past checked_at + 36 h: no request, no new route search. */
  function checkRoutePreview(): void {
    if (!routeLive) return;
    const other = activeRegion.peek() && activeRegion.peek() !== region.id;
    if (disposed || other || !routeScreenOk(routeLive.checkedAt, routeLive.screenKey, routeLive.points)) { dropRoute(); return; }
    armRouteExpiry(routeLive.checkedAt);
  }
  function armRouteExpiry(checkedAt: string): void {
    clearTimeout(routeExpiry);
    const left = Date.parse(checkedAt) + ROUTE_HOUR + 1 - now().getTime();
    routeExpiry = setTimeout(checkRoutePreview, Math.min(Math.max(left, 0), 2 ** 31 - 1));
    (routeExpiry as {unref?: () => void}).unref?.();
  }
  let lastRouteKey = '';
  const stopRouteKey = effect(() => { const key = routeKey(); if (key !== lastRouteKey) { lastRouteKey = key; untracked(() => dropRoute()); } });
  const stopRouteWater = effect(() => {
    const s = landWaterState.value;
    untracked(() => { const w = routeLive?.water; if (w && (s.state !== w.state || s.region !== w.region || s.model !== w.model || s.lines !== w.lines)) dropRoute(); });
  });
  const onBoundaries = (): void => dropRoute();
  pageEvents()?.addEventListener('skippercast:boundaries', onBoundaries);
  /** Draws the planning route on the Chart; returns whether a line is now drawn. A refusal draws nothing and shows its message. */
  async function showRouteOnChart(): Promise<boolean> {
    if (disposed || routing.value) return false;
    dropRoute(false);
    const attempt = ++routeAttempt, mine = routeGen, key = routeKey();
    routing.value = true; routeView.value = '';
    try {
      const {r, context, screenKey} = await buildPlanningRoute();
      const water = landWaterState.peek();
      if (disposed || mine !== routeGen || key !== routeKey()) throw Error(ROUTE_CHANGED);
      if (!deps.routeContext && (water.model !== context.model || water.lines !== context.lines)) throw Error(ROUTE_CHANGED);
      if (!routeScreenOk(r.checkedAt, screenKey, r.points)) throw Error('Protected-area boundaries changed. Try routing again.');
      publishPlanningRoute(routeToken, {region: region.id, points: r.points, nm: r.nm, checkedAt: r.checkedAt});
      routeLive = {checkedAt: r.checkedAt, screenKey, points: r.points, water: {state: water.state, region: water.region, model: water.model, lines: water.lines}};
      armRouteExpiry(r.checkedAt);
      routeHealth = setInterval(checkRoutePreview, 60_000); (routeHealth as {unref?: () => void}).unref?.();
      const events = pageEvents();
      if (events) { events.addEventListener('visibilitychange', checkRoutePreview); routeWatching = true; }
      routeView.value = {kind: 'checked', checkedAt: r.checkedAt, nm: r.nm};
      deps.nav.showMap(); choosePresentation('chart'); deps.nav.fit?.(r.points);
      return true;
    } catch (error) {
      dropRoute(false);
      if (!disposed && attempt === routeAttempt) routeView.value = refusedStatus(error);
      return false;
    } finally { if (attempt === routeAttempt) routing.value = false; }
  }
  const preparing = signal(false);
  // `contours`: the review_expires day of the contour file the bytes were built with ('' when undated); absent without contour tracks.
  let prepared: {file: File; key: string; at: number; hash?: string; contours?: string} | null = null, pending: Promise<void> | null = null, disposed = false, attempted = '';
  const fileKey = (): string => JSON.stringify([draft.value, tick.value, allowResearch.value, contourTracks.value, contourFile.value, filtersDirty.value, restorePending.value, launch.value, activeRegion.value]);
  const contourReview = (): {contours?: string} => {
    const file = contourFile.peek(), expires = contourTracks.peek() && file && 'collection' in file && file.collection ? (file.collection as {provenance?: {review_expires?: unknown}}).provenance?.review_expires ?? '' : null;
    return expires === null ? {} : {contours: typeof expires === 'string' ? expires : ''};
  };
  function prepare(): Promise<void> {
    if (pending) return pending;
    const key = fileKey(), review = contourReview(); attempted = key; preparing.value = true; prepared = null;
    // A result for a key that has since changed is dropped and its key forgotten, so a plan that returns to it is prepared again.
    const stale = (): boolean => { if (disposed || key === fileKey()) return disposed; if (attempted === key) attempted = ''; return true; };
    pending = exportFile('gpx').then(file => { if (!stale()) prepared = {file, key, at: now().getTime(), hash: canonical?.publication.export_sha256, ...review}; })
      .catch(error => { if (!stale()) actionStatus.value = (error as Error).message; })
      .finally(() => { pending = null; preparing.value = false; });
    return pending;
  }
  const stopPrepare = effect(() => { const key = fileKey(), ok = summary.value.ok; void preparing.value;
    if (prepared?.key !== key) prepared = null;
    if (!disposed && ok && !prepared && !pending && attempted !== key) untracked(() => { void prepare(); });
  });
  function deliver(kind: 'gpx' | 'share' | 'notes'): Promise<void> {
    if (disposed) return Promise.resolve();
    if (kind === 'notes') {
      // SC1407-14: the notes snapshot (float generation, revision, date and plan/file key) is rechecked immediately before the file is saved.
      const guard: {current?: () => boolean} = {};
      return exportFile('notes', guard).then(file => {
        if (disposed) return;
        if (guard.current && !guard.current()) { actionStatus.value = FLOAT_CHANGED; return; }
        save(file); actionStatus.value = `Download requested: ${file.name}. Find it in Downloads or your chosen save location.`;
      }).catch(error => { actionStatus.value = (error as Error).message; });
    }
    if (!summary.value.ok) { actionStatus.value = (summary.value as {message: string}).message; return Promise.resolve(); }
    if (!prepared || prepared.key !== fileKey() || now().getTime() - prepared.at >= 60000) {
      prepared = null;
      return prepare().then(() => { if (prepared) actionStatus.value = 'File ready — tap Share again'; });
    }
    // The plan key does not change at UTC midnight: contour tracks prepared before their review lapsed are discarded, not handed over after it.
    const c = prepared.contours, file = prepared.file;
    const contoursLapsed = (): boolean => c !== undefined && !(/^\d{4}-\d{2}-\d{2}$/.test(c) && now().toISOString().slice(0, 10) <= c);
    const refuseLapsed = (): void => { if (prepared?.file === file) prepared = null; actionStatus.value = CONTOURS_LAPSED; };
    if (contoursLapsed()) { refuseLapsed(); return Promise.resolve(); }
    const fallback = (error: unknown): void => {
      if ((error as Error).name === 'AbortError') { actionStatus.value = 'Share cancelled. Your plan is retained.'; return; }
      if (contoursLapsed()) { refuseLapsed(); return; }
      save(file); actionStatus.value = `This browser could not open the share sheet, so the file was downloaded: ${file.name}.`;
    };
    try {
      if (kind === 'share' && navigator.canShare?.({files: [file]})) return navigator.share({files: [file], title: draft.value.name}).then(() => {
        actionStatus.value = 'File handed to the share sheet. Confirm the import inside your chartplotter app.';
      }, fallback);
      save(file); actionStatus.value = `Download requested: ${file.name}. Find it in Downloads or your chosen save location.${kind === 'share' ? ' This browser cannot share this file directly.' : ''}`;
    } catch (error) { fallback(error); }
    return Promise.resolve();
  }

  function showOnMap(): void {
    if (!ranked.value || filtersDirty.value) return;
    deps.nav.showMap();
    emit({...rankedDetail(), fit: true});
  }
  const checkConditions = (): void => { deps.nav.conditions(draft.value.date); };

  // SC0022-11: the signed-in person's saved spots offered as stops. Read only while the planner is open and the session is signed in;
  // only an id, a display name and a position are kept (never the note, owner or date), and a copy enters the plan as an ordinary user waypoint.
  const NO_SPOTS: SavedSpot[] = [];
  const savedRaw = signal<SavedSpot[]>(NO_SPOTS), savedSpotsState = signal<SavedSpotsState>('idle'), savedSpotsOpen = signal(false), savedSpotsStatus = signal('');
  let spotsGen = 0, spotsAbort: AbortController | null = null, spotsFor: unknown = null;
  const localBySource = new Map<string, string>();
  const spotsActive = (): boolean => !disposed && savedSpotsOpen.value && session.value.state === 'signed-in' && activeRegion.value === region.id;
  const dropSpots = (): void => {
    spotsGen++; spotsAbort?.abort(); spotsAbort = null; spotsFor = null; localBySource.clear();
    batch(() => { savedRaw.value = NO_SPOTS; savedSpotsState.value = 'idle'; savedSpotsStatus.value = ''; });
  };
  /** The list answer as rows; anything else than a bounded list of valid, unique spots throws, so the picker fails closed. */
  const projectSpots = (data: unknown): SavedSpot[] => {
    const list = (data as {spots?: unknown} | null)?.spots, seen = new Set<string>();
    if (!Array.isArray(list) || list.length > 100) throw Error('malformed');
    return list.map((raw: unknown): SavedSpot => {
      const r = raw as {id?: unknown; name?: unknown; lat?: unknown; lon?: unknown} | null;
      if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !SPOT_ID.test(r.id) || seen.has(r.id) || typeof r.name !== 'string' || r.name.length > 80
        || typeof r.lat !== 'number' || !(r.lat > -90 && r.lat < 90) || typeof r.lon !== 'number' || !(r.lon > -180 && r.lon < 180)) throw Error('malformed');
      seen.add(r.id);
      return {id: r.id, name: r.name.replace(/[\u0000-\u001f\ufffe\uffff]/g, '').trim() || 'Waypoint', latitude: r.lat, longitude: r.lon};
    });
  };
  async function loadSavedSpots(): Promise<void> {
    const mine = ++spotsGen, ctl = new AbortController();
    spotsAbort?.abort(); spotsAbort = ctl; spotsFor = session.value;
    batch(() => { savedRaw.value = NO_SPOTS; savedSpotsState.value = 'loading'; savedSpotsStatus.value = ''; });
    const timer = setTimeout(() => ctl.abort(), 20000);
    const stopped = new Promise<never>((_, reject) => ctl.signal.addEventListener('abort', () => reject(Error('stopped'))));
    try {
      const rows = await Promise.race([(async () => {
        const response = await (deps.savedSpotsFetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a)))('/api/spots', {credentials: 'same-origin', cache: 'no-store', signal: ctl.signal});
        if (!response.ok) throw Error('refused');
        return projectSpots(await response.json());
      })(), stopped]);
      if (mine === spotsGen) batch(() => { savedRaw.value = rows; savedSpotsState.value = 'ready'; });
    } catch { if (mine === spotsGen) batch(() => { savedRaw.value = NO_SPOTS; savedSpotsState.value = 'failed'; }); }
    finally { clearTimeout(timer); }
  }
  const stopSpots = effect(() => {
    const s = session.value; void savedSpotsOpen.value; void activeRegion.value;
    untracked(() => { if (!spotsActive()) { if (spotsFor) dropSpots(); } else if (spotsFor !== s) void loadSavedSpots(); });
  });
  /** A spot's own reading: only a screen that says what area it covers speaks for it, in the region the planner is open for; else not checked. */
  const spotVerdict = (p: SavedSpot): PlaceVerdict => {
    const sc = screen as {coversGeometry?: unknown} | null;
    if (activeRegion.value !== region.id || typeof sc?.coversGeometry !== 'function') return {inside: false, name: null, distanceM: null, screened: false};
    return screenPlace(screen, {latitude: p.latitude, longitude: p.longitude});
  };
  const savedSpots = computed<SavedSpotRow[]>(() => {
    void tick.value;
    return savedRaw.value.map(p => { const v = spotVerdict(p); return {...p, refused: placeRefused(v), reading: verdictLine(v) ?? SPOT_CLEAR}; });
  });
  function setSavedSpotsOpen(on: boolean): void { savedSpotsOpen.value = on; }
  function refreshSavedSpots(): Promise<void> { return spotsActive() ? loadSavedSpots() : Promise.resolve(); }
  /** Copies one listed spot into this browser's plan as an ordinary user waypoint, after its screen is read again; repeat clicks add nothing. */
  function addSavedSpot(id: string): void {
    const row = spotsActive() && spotsFor === session.value && savedSpotsState.value === 'ready' ? savedRaw.value.find(p => p.id === id) : undefined;
    if (!row) { savedSpotsStatus.value = SPOT_UNAVAILABLE; return; }
    const verdict = spotVerdict(row);
    if (placeRefused(verdict)) { savedSpotsStatus.value = `Not added: ${verdictLine(verdict)}.`; return; }
    const saved: UserWaypoint[] = draft.value.userWaypoints ?? [], mapped = localBySource.get(row.id);
    const same = saved.find(w => w.id === mapped) ?? saved.find(w => w.name === row.name && w.category === 'other' && w.latitude === row.latitude && w.longitude === row.longitude);
    const local = same?.id ?? `user:${crypto.randomUUID()}`;
    const points = same ? saved : userWaypoints([...saved, {id: local, name: row.name, category: 'other', latitude: row.latitude, longitude: row.longitude}]) as UserWaypoint[];
    if (!points.some(w => w.id === local)) { savedSpotsStatus.value = SPOT_CAP; return; }
    localBySource.set(row.id, local);
    if (!draft.value.ids.includes(local)) {
      revision++;
      batch(() => { if (ranked.value) unrank(); persist({...draft.value, userWaypoints: points, ids: [...draft.value.ids, local]}); });
    }
    savedSpotsStatus.value = SPOT_ADDED;
  }

  // SC1822-04: an explicit, signed-in-only save of the current plan with the alert POST. Nothing is sent until the click; every refusal says why.
  const alertOpen = signal(false), alertStatus = signal(''), alertBusy = signal(false), alertSaved = signal(''), /** The request the saved-trip form has to take over, as JSON (K-11). */ alertForm = signal(''), alertSavedKeys = signal<string[]>([]);
  let alertGen = 0, alertAbort: AbortController | null = null, alertFor: unknown = null;
  const alertActive = (): boolean => !disposed && alertOpen.value && session.value.state === 'signed-in' && activeRegion.value === region.id;
  const resetAlert = (): void => {
    alertGen++; alertAbort?.abort(); alertAbort = null; alertFor = null;
    batch(() => { alertBusy.value = false; alertStatus.value = ''; alertForm.value = ''; alertSaved.value = ''; alertSavedKeys.value = []; });
  };
  const stopAlert = effect(() => {
    const s = session.value; void alertOpen.value; void activeRegion.value;
    untracked(() => { if (!alertActive()) { if (alertFor) resetAlert(); } else if (alertFor !== s) { if (alertFor) resetAlert(); alertFor = s; } });
  });
  /** The plan as an alert request (or the sentence that refuses it), from the checked stops in order, the launch last; unchecked and unresolved ids are never sent. */
  function alertPlan(legs: AlertLegsFn): AlertPlan {
    const d = exportDraft(), pool = [...tripAtlas.value.targets, ...(d.userWaypoints ?? []).map(userWaypointTarget)], launchId = launchPoint()[0]?.id, seen = new Set<string>(), stops: AlertStop[] = [];
    // A checked launch must resolve to exactly the saved launch: a list still loading, unavailable, or without the id refuses the whole save (never the first point).
    const wanted = launchChoice.value[region.id] ?? draft.value.launchId, listed = launchPoints.value?.region === region.id ? launchPoints.value.points : null;
    let unresolved = !!draft.value.launchId && (!listed || !listed.some(p => p.id === wanted));
    for (const id of d.ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const t = pool.find(x => x.id === id);
      if (t) stops.push({id, name: t.name || t.label || '', lat: t.latitude, lon: t.longitude, ...(id === launchId ? {launch: true} : {})}); else unresolved = true;
    }
    let settings: AlertSettings;
    try { settings = (deps.alertSettings ?? deviceAlertSettings)(); } catch { return {ok: false, message: ALERT_MSG.settings, code: 'plan'}; }
    // A screen that does not speak for the point, a wrong region or one that throws is "not checked", never clear.
    const refused = (s: AlertStop): boolean => { try { return placeRefused(spotVerdict({id: s.id, name: s.name, latitude: s.lat, longitude: s.lon})); } catch { return true; } };
    return buildAlertPlan({region, now: now().getTime(), date: draft.value.date, stops, unresolved, species: filters.value.species, settings, legs, refused});
  }
  /** What the section shows: null unless the planner is open for a signed-in person in a region with alert data. */
  function alertPreview(legs: AlertLegsFn): AlertPlan | null {
    void tick.value;
    if (!alertActive()) return null;
    const plan = alertPlan(legs);
    return !plan.ok && plan.code === 'region' ? null : plan;
  }
  async function saveAlert(legs: AlertLegsFn): Promise<void> {
    if (alertBusy.peek() || !alertActive()) return; // one request per click: the guard is set before anything is awaited
    const first = alertPlan(legs);
    if (!first.ok) { alertStatus.value = first.message; return; }
    const key = JSON.stringify(first.body);
    if (alertSavedKeys.peek().includes(key)) { alertStatus.value = ALERT_MSG.again; return; }
    const mine = ++alertGen, rev = revision, who = session.value, ctl = new AbortController();
    alertAbort?.abort(); alertAbort = ctl;
    batch(() => { alertBusy.value = true; alertStatus.value = ''; alertForm.value = ''; });
    try {
      // The same gates as a GPX download (restore, filters, research, publication recheck), without handing the file over.
      try { await exportFile('gpx'); } catch (error) { if (mine === alertGen) alertStatus.value = (error as Error).message; return; }
      if (mine !== alertGen) return;
      if (rev !== revision || session.value !== who || !alertActive()) { alertStatus.value = ALERT_MSG.changed; return; }
      const again = alertPlan(legs);
      if (!again.ok) { alertStatus.value = again.message; return; }
      if (JSON.stringify(again.body) !== key) { alertStatus.value = ALERT_MSG.changed; return; }
      const result = await postTrip(again.body, deps.alertFetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a)), ctl);
      if (mine !== alertGen) return;
      batch(() => { alertStatus.value = result.message; alertForm.value = result.form ? key : ''; if (result.ok) { alertSaved.value = key; alertSavedKeys.value = [...alertSavedKeys.peek(), key]; } });
    } finally { if (mine === alertGen) alertBusy.value = false; }
  }
  /** The form has the trip now: what was said of it here is over. */
  function alertTaken(): void { batch(() => { alertStatus.value = ''; alertForm.value = ''; }); }
  function setAlertOpen(on: boolean): void { alertOpen.value = on; }

  return {
    today, region, draft, launch, setLaunch, preparing, tripAtlas, ranked, filtersDirty, restorePending, allowResearch, search, loading, portsReady, portsFailed, filters, ports,
    scopeStatus, actionStatus, storageNote, tick, summary, spots, protectedHits, notesReady, waypointPosition,
    chooseWaypoint, saveWaypoint, removeWaypoint, addPlace,
    savedSpots, savedSpotsState, savedSpotsStatus, setSavedSpotsOpen, refreshSavedSpots, addSavedSpot,
    alertStatus, alertBusy, alertSaved, alertIsSaved: (body: unknown): boolean => alertSavedKeys.value.includes(JSON.stringify(body)), alertForm, alertTaken, setAlertOpen, alertPreview, saveAlert,
    floatPlan, floatBackAuto, floatErrors, setFloatPlanOpen, editFloatPlan, reseedFloatBackBy,
    setFilter, edit, editTiming, setLayer, contourTracks, setContourTracks, toggleSpot, moveStop, shortenRun, shorterNote, shorterRunOrder, orderedStops, setResearch, preset, add, review(id: string) { add(id); open(); }, open,
    selectBest, openReady, restore, exportFile, deliver, showOnMap, checkConditions,
    routing, routeStatus, routeView, exportRouteFile, deliverRoute, showRouteOnChart, checkRoutePreview,
    /** Stop subscriptions and invalidate in-flight ranking and restore. */
    dispose: () => { disposed = true; revision++; dropRoute(false); stopRouteKey(); stopRouteWater(); pageEvents()?.removeEventListener('skippercast:boundaries', onBoundaries); floatGen++; floatPlan.value = emptyFloatPlan(); floatOpen.value = false; prepared = null; stopPrepare(); stopRanked(); stopPort(); stopSpots(); dropSpots(); stopAlert(); resetAlert(); },
  };
}
