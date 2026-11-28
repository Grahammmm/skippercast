// Reef marks, survey habitat and geology on the Chart, and one selection for the mark
// card (FE-18, design § 9, § 3A.2). A region's layers (region.json `assets`) load once
// whatever the presentation, so a shared `?spot=` names its mark in 2D and 3D too. One
// selection at a time: a mark click writes `?spot=` and drops `?habitat=`, a terrain pick
// does the reverse (stage.ts `habitatHref`), an outline or coastline pick drops both. On
// the Chart a `?habitat=` the terrain has not restored resolves through packages/coast's
// `resolveHabitatSelection`, metadata only (coast-habitat.js). Each region's marks are
// screened again at run time as v1 does (dist/protected-areas.js `refresh`, #489): FE-19's
// loader reads the boundary snapshot and closures, the live ds582 query (else the daily
// feed's boundary record) replaces the snapshot, and the daily feed's check of NOAA's
// closure file renews the closures; habitat.ts decides what shows. Erasable syntax only.
// Survey fill ramps from zoom 9, its outline starts at 11, and depth labels at 12.
import {batch, computed, effect, signal} from '@preact/signals';
import {feedURL} from '../../dist/feeds.js';
import {dailyPartPath} from '../../dist/offline-core.js';
import {createLiveMpaReader, readLiveMpa} from '../../dist/live-mpa.js';
import {sharedFetch} from '../shared-fetch.ts';
import {mapMayLoad} from '../map-ready.ts';
import {hasCoastTerrain} from '../coast-context.ts';
import {PROFILE_TABLE, terrainDepthLimitFt} from '../profile.ts';
import {drawHabitatPins, embedMode} from '../embed.ts';
import {grade, habitat, layers, navigate, profile, region, selection, species, withParams} from '../state.ts';
import type {ChartMark} from './coastline.ts';
import {ZOOM_OFFSET} from './engine.ts';
import {
  CHECKING, EMPTY, acceptsFeed, assessScreen, atlasCard, closureCheckedAt, geologyCard, geologyFeatures, markFeatures, markShown, receiptCard, surveyCard,
  markAreas, surveyFeatures, terrainCard, terrainDetailCard, validDailyPart, withheld, withheldCard,
  type Atlas, type Collection, type DailyRecord, type Geology, type HabitatReceipt, type MarkData, type MarkScreen, type RegionData, type ScreenInputs, type Survey,
} from './habitat.ts';
import {DENSITY_SOURCE, GEOLOGY_SOURCE, MARKS_SOURCE, SELECTION_SOURCE, SURVEY_SOURCE, overlayFeatures, setTerrainLayer, spotsOn} from './layers.ts';
import {loadMpas, mpaQuery, validMpas} from './mpa.ts';
import type {Palette} from './palette.ts';
import {LABEL_FONT, mapControl} from './style.ts';
import {camera, coastSpecies, shownPresentation, terrainDetail, terrainMark} from './stage.ts';
import {atlasMarksURL} from '../startup-forms.ts';
import {regionAtlas} from '../species.ts';

/** The pickable layers: a 44 px transparent target under each mark ring, and the two kinds of outline. */
export const MARK_PICK = 'marks-target';
export const SURVEY_PICK = 'survey-habitat-fill';
export const GEOLOGY_PICK = 'geology-fill';
/** Habitat and marks draw from `?view=` zoom 10 (§ 9): MapLibre zoom 9. */
const MIN_ZOOM = 9;
/** The `?view=` zoom below which the marks read as a density instead (#620). */
export const DENSITY_BELOW_VIEW_ZOOM = MIN_ZOOM + 1;
/** App z12 is the first unclustered zoom and the first individual depth labels. */
const DETAIL_ZOOM = 12 - ZOOM_OFFSET;

/** The region's published layers; null while they load. */
export const markData = signal<MarkData | null>(null);
/** The region's run-time mark screen (habitat.ts `assessScreen`): checking until its boundary checks have answered. */
export const markScreen = signal<MarkScreen>(CHECKING);
/** A settled overlay verdict. Null means it has not been checked for the active region. */
export type OverlayAvailability = 'no-product' | 'empty' | 'failed' | 'held' | 'ready';
const atlasRefusal = signal<'no-product' | 'failed' | 'held' | null>(null);
const failedRegion = signal<string | null>(null);
export const markMetadataFailed = computed(() => failedRegion.value !== null && failedRegion.value === region.value);

/** A verified product with no items is empty even when the boundary check is pending. */
export function screenedAvailability(total: number, admitted: number, screen: MarkScreen): OverlayAvailability | null {
  if (!total) return 'empty';
  if (screen.status === 'checking') return null;
  if (screen.status === 'unavailable') return 'failed';
  if (screen.status === 'stale') return 'held';
  return admitted ? 'ready' : 'empty';
}
/** The `?habitat=` receipt the Chart restored without the terrain. */
export const habitatReceipt = signal<HabitatReceipt | null>(null);
/** Counts picks (never links), so the mark card takes focus only when someone chose a mark. */
export const picked = signal(0);
const target = computed(() => species.value ?? PROFILE_TABLE[profile.value].defaultTarget);
/** The terrain's selection while the link still names it (a mark click or Back drops `?habitat=`, and with it the card). */
const linked = computed(() => { const id = habitat.value, s = terrainMark.value; return id && s?.id === id ? s : null; });

/** The link's atlas mark while the screen shows it. */
const shownSpot = (id: string | null) => {
  const t = id ? markData.value?.atlas?.targets.find(x => x.id === id) : undefined;
  return t && !withheld(t, markScreen.value, markAreas(t, markData.value?.atlas)) ? t : null;
};
/** The legend's line for the screen where the region has reef marks for the target; empty elsewhere. */
export const markNote = computed(() => markData.value?.atlas?.targets.some(t => markShown(t, target.value)) ? markScreen.value.note : '');

const points = (at: readonly ({latitude: number; longitude: number} | null | undefined)[]): Collection => ({type: 'FeatureCollection',
  features: at.filter(p => !!p).map(p => ({type: 'Feature', geometry: {type: 'Point', coordinates: [p!.longitude, p!.latitude]}, properties: {}}))});

const shownMarks = computed(() => markFeatures(markData.value?.atlas, target.value, profile.value, markScreen.value, grade.value));
export const marksAvailability = computed<OverlayAvailability | null>(() => {
  if (markMetadataFailed.value) return 'failed';
  const data = markData.value;
  if (!data || data.region.id !== region.value) return null;
  return atlasRefusal.value ?? (data.atlas ? screenedAvailability(data.atlas.targets.length, shownMarks.value.features.length, markScreen.value) : null);
});
/**
 * The wide view's density (#620): the same screened, graded marks, weighted by grade and fit. Shore draws none:
 * its places are runs along the beach, not reefs.
 */
// MB-13: the menu's Spots row hides the marks and their density together (the `spots-off` marker in the rail list).
// A capture hides the numbered fit badges too: they are habitat marks, not a forecast reading.
const spotMarks = computed(() => drawHabitatPins(embedMode.value, spotsOn(layers.value)) ? shownMarks.value : EMPTY);
const densityMarks = computed(() => profile.value === 'shore' ? EMPTY : spotMarks.value);

/** Each FE-18 source's GeoJSON for the Chart. */
export const markSources: Readonly<Record<string, {readonly value: Collection}>> = {
  [SURVEY_SOURCE]: computed(() => surveyFeatures(markData.value, target.value, markScreen.value)),
  [GEOLOGY_SOURCE]: computed(() => geologyFeatures(markData.value, target.value)),
  [DENSITY_SOURCE]: densityMarks,
  [MARKS_SOURCE]: spotMarks,
  [SELECTION_SOURCE]: computed(() => points([shownSpot(selection.value), linked.value ?? habitatReceipt.value])),
};

/**
 * The density for the legend (#620): null unless the Chart is zoomed out below `?view=` zoom 10 for a reef profile
 * and the marks' screen is ready (the protected-areas row says why marks are withheld otherwise); else how many
 * marks it is drawn from, 0 meaning the target has none here.
 */
export const densityShown = computed<number | null>(() => {
  const c = camera.value;
  // A capture draws no density, and must not report that as "none mapped".
  if (embedMode.value || shownPresentation.value !== 'chart' || !c || c.zoom >= DENSITY_BELOW_VIEW_ZOOM || profile.value === 'shore') return null;
  return markData.value && markScreen.value.status === 'ready' ? densityMarks.value.features.length : null;
});

/**
 * The link's atlas mark as a card, or why the screen withholds it; null without one or when the atlas lacks it
 * (v1 ignores it too); undefined while the layers load.
 */
export const spotCard = computed<ChartMark | null | undefined>(() => {
  const id = selection.value, data = markData.value, screen = markScreen.value;
  if (!id) return null;
  const t = data?.atlas?.targets.find(x => x.id === id), w = t && withheld(t, screen, markAreas(t, data?.atlas));
  return !data ? undefined : !t ? null : w ? withheldCard(t, w, screen) : atlasCard(t, data, target.value);
});

/** The terrain's habitat selection as a card on the Chart: the renderer's evidence once it speaks, else its position, else the receipt. */
export const habitatCard = computed<ChartMark | null>(() => {
  const s = linked.value, detail = terrainDetail.value, receipt = habitatReceipt.value;
  // SCJ-1: the evidence card keeps the selection's position, so the place joins a trip as a user waypoint.
  if (s) return detail && detail.id === s.id ? {...terrainDetailCard(detail, coastSpecies(species.value, profile.value)), position: {latitude: s.latitude, longitude: s.longitude}} : terrainCard(s);
  return receipt && receipt.id === habitat.value ? receiptCard(receipt) : null;
});

/** `href` without the link's selections (`?spot=`, `?focus=`, `?habitat=`), or with `spot` as the only one. */
export function spotHref(href: string, spot: string | null): string {
  const url = new URL(withParams(href, {habitat: null}));
  url.searchParams.delete('focus');
  if (spot) url.searchParams.set('spot', spot); else url.searchParams.delete('spot');
  return url.href;
}

/**
 * One Chart click. A reef mark selects its spot (a history entry) and returns null;
 * a survey or geology outline, or `other` (the coastline's card), is the Chart's own
 * selection and drops the link's; empty water changes nothing in the link.
 */
export function chartPick(layer: string | null, properties: Record<string, unknown> | null, other: ChartMark | null = null, at?: {lat: number; lon: number} | null): ChartMark | null {
  const id = properties?.id, data = markData.peek();
  const find = <T extends Collection>(c: T | null | undefined) => c?.features.find(f => f.properties.id === id)?.properties;
  if (layer === MARK_PICK && typeof id === 'string') {
    picked.value++;
    if (selection.peek() !== id || habitat.peek()) navigate(spotHref(location.href, id));
    return null;
  }
  const survey = layer === SURVEY_PICK ? find(data?.survey) : undefined, geology = layer === GEOLOGY_PICK ? find(data?.geology) : undefined;
  const mark = survey ? surveyCard(survey, data!.survey!, data!.region, at ? {latitude: at.lat, longitude: at.lon} : undefined) : geology ? geologyCard(geology, data!.geology!, data!.region) : other;
  if (!mark) return null;
  if (selection.peek() || habitat.peek()) navigate(spotHref(location.href, null));
  picked.value++;
  return mark;
}

/**
 * The density below `?view=` zoom 10 (#620): a heatmap of the marks weighted by grade and fit, on the depth ramp
 * (strongest brightest, as the seafloor key), fading out as the marks come in so the two never compete.
 */
export function densityLayer(p: Palette) {
  return {id: 'marks-density', type: 'heatmap', source: DENSITY_SOURCE, maxzoom: MIN_ZOOM + 0.5, paint: {
    'heatmap-weight': ['coalesce', ['get', 'weight'], 0],
    'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 6, 10, 9, 32],
    'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 6, 0.8, 9, 1.6],
    'heatmap-color': ['interpolate', ['linear'], ['heatmap-density'], 0, 'transparent', 0.15, p.depth2, 0.5, p.depth1, 1, p.depth0],
    'heatmap-opacity': ['interpolate', ['linear'], ['zoom'], 6, 0.7, MIN_ZOOM - 0.5, 0.6, MIN_ZOOM + 0.5, 0],
  }};
}

/** The Chart's FE-18 sources and layers, coloured from the palette: habitat fills and geology go in § 9's habitat slot, the density, marks and the selection near the top. */
export function markStyle(p: Palette, phone = typeof matchMedia === 'function' && matchMedia('(width < 900px)').matches) {
  const source = () => ({type: 'geojson', data: EMPTY});
  const kind = ['match', ['get', 'kind'], 'rock', p.habRock, 'mixed', p.habMixed, 'sediment', p.habSoft, 'kelp', p.habKelp, p.habMixed];
  // The habitat fill multiplier (1 = the ramp below as drawn), never past 0.6.
  const k = mapControl(p.mapHabitatOpacity, 'map-habitat-opacity', 'positive'), fill = (o: number) => Math.min(0.6, o * k);
  return {
    sources: {[SURVEY_SOURCE]: source(), [GEOLOGY_SOURCE]: source(), [DENSITY_SOURCE]: source(),
      [MARKS_SOURCE]: {...source(), cluster: true, clusterMaxZoom: DETAIL_ZOOM - 1, clusterRadius: phone ? 50 : 42,
        // Give a cluster the same badge field as a spot; its badge is the count, not species fit.
        clusterProperties: {fit: ['+', 1]}}, [SELECTION_SOURCE]: source()},
    habitat: [
      {id: SURVEY_PICK, type: 'fill', source: SURVEY_SOURCE, minzoom: MIN_ZOOM, paint: {'fill-color': kind, 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 9, fill(0.12), 12, fill(0.22), 15, fill(0.3)]}},
      {id: 'survey-habitat-line', type: 'line', source: SURVEY_SOURCE, minzoom: 11,
        paint: {'line-color': kind, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 15, 1.6], 'line-opacity': 0.8}},
      {id: GEOLOGY_PICK, type: 'fill', source: GEOLOGY_SOURCE, minzoom: MIN_ZOOM, paint: {'fill-color': kind, 'fill-opacity': fill(0.06)}},
      {id: 'geology-line', type: 'line', source: GEOLOGY_SOURCE, minzoom: MIN_ZOOM, paint: {'line-color': kind, 'line-width': 1.2, 'line-dasharray': [3, 2]}},
    ],
    marks: [
      densityLayer(p),
      {id: MARK_PICK, type: 'circle', source: MARKS_SOURCE, minzoom: MIN_ZOOM, filter: ['!', ['has', 'point_count']],
        paint: {'circle-radius': 22, 'circle-color': p.bg, 'circle-opacity': 0}},
      {id: 'marks-ring', type: 'circle', source: MARKS_SOURCE, minzoom: MIN_ZOOM,
        paint: {'circle-radius': ['case', ['has', 'point_count'], ['step', ['get', 'point_count'], 13, 10, 17, 30, 22], 7],
          'circle-color': p.mapInkHalo, 'circle-opacity': 0.75, 'circle-stroke-color': p.markRing, 'circle-stroke-width': 2}},
      {id: 'marks-fit', type: 'symbol', source: MARKS_SOURCE, minzoom: MIN_ZOOM, filter: ['has', 'fit'],
        layout: {'text-field': ['get', 'fit'], 'text-font': [LABEL_FONT], 'text-size': 11, 'text-allow-overlap': true, 'text-ignore-placement': true},
        paint: {'text-color': p.mapInk}},
      {id: 'marks-depth', type: 'symbol', source: MARKS_SOURCE, minzoom: DETAIL_ZOOM, filter: ['has', 'depth'],
        layout: {'text-field': ['get', 'depth'], 'text-font': [LABEL_FONT], 'text-size': ['interpolate', ['linear'], ['zoom'], DETAIL_ZOOM, 10, 15, 12],
          'text-offset': [0, 1.6], 'text-anchor': 'top', 'text-optional': true},
        paint: {'text-color': p.mapInk, 'text-halo-color': p.mapInkHalo, 'text-halo-width': 1.2}},
      {id: 'selection-ring', type: 'circle', source: SELECTION_SOURCE, paint: {'circle-radius': 15, 'circle-opacity': 0, 'circle-stroke-color': p.mapInk, 'circle-stroke-width': 2.5}},
    ],
  };
}

type Resolver = typeof import('./coast-habitat.js');
type Props = Record<string, unknown>;
export interface MarksOptions {
  fetchFn?: typeof fetch;
  /** The page URL region files resolve against. */
  page?: () => string;
  /** A registry layer whose file failed (chart.ts `markUnavailable`). */
  onError?: (layer: string, error: unknown) => void;
  resolver?: () => Promise<Resolver>;
  now?: () => number;
  /** SC1407-06: the live ds582 read; default the page's shared reader (dist/live-mpa.js), or one of its own for an injected `fetchFn`. */
  liveMpaRead?: LiveMpaRead;
}
type LiveMpaRead = (url: string) => Promise<{readonly data: unknown; readonly checkedAt: string}>;

const isCollection = (d: {type?: unknown; features?: unknown; region_id?: unknown} | null, region: string): boolean =>
  d?.type === 'FeatureCollection' && Array.isArray(d.features) && (d.region_id === undefined || d.region_id === region);
const validAtlas = (d: Atlas | null): boolean => Array.isArray(d?.targets) && d.targets.every(t =>
  typeof t?.id === 'string' && typeof t.label === 'string' && Number.isFinite(t.latitude) && Number.isFinite(t.longitude)
  && (t.area_ids === undefined || (Array.isArray(t.area_ids) && t.area_ids.every(id => typeof id === 'string'))))
  && (d.areas === undefined || (Array.isArray(d.areas) && d.areas.every(a => typeof a?.id === 'string' && !!a.geometry)));

// Morro Bay is the only legacy atlas without region_id. Pin each reviewed artifact's own bytes;
// the startup form's derived_from.sha256 describes the *full* atlas, not the copy being loaded.
const morroAtlasDigests = new Map([
  ['data/atlas.json', '57e35ad2430f6ca48a9d79e4da4fa2db8ce88ab93758e8565d3d2565ec7529dd'],
  ['regions/morro-bay/atlas-marks.json', '6677776dec9044c55ae3bed983e4d66a246a5af362963083751d9a86cd8a9e2a'],
]);

async function matchesDigest(bytes: ArrayBuffer, expected: string): Promise<boolean> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map(b => b.toString(16).padStart(2, '0')).join('') === expected;
}

/** Loads each region's layers and restores a `?habitat=` on the Chart; created with the Chart (web/map/chart.ts). */
export function createMarks(options: MarksOptions = {}): {destroy(): void} {
  const {fetchFn = (...a) => fetch(...a), page = () => location.href, onError = () => {}, resolver = () => import('./coast-habitat.js'), now = Date.now} = options;
  // The Chart passes the page's sharedFetch (chart.ts `shareStatic(sharedFetch)` is that same function): it meets the planner on the page's reader.
  const liveRead: LiveMpaRead = options.liveMpaRead ?? (!options.fetchFn || options.fetchFn === sharedFetch ? readLiveMpa : createLiveMpaReader({fetchFn, now}));
  let run = 0, controller: AbortController | undefined, expiry: ReturnType<typeof setTimeout> | undefined, recheck: ReturnType<typeof setTimeout> | undefined;
  const fetchAsset = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const response = await fetchFn(new URL(path, page()).href, {...init, signal: AbortSignal.timeout(20000)});
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return response;
  };
  const json = async (path: string, init?: RequestInit): Promise<unknown> => (await fetchAsset(path, init)).json();
  /** Show the screen as of now, and assess it again once its oldest check passes the age limit. */
  const setScreen = (inputs: ScreenInputs): void => {
    clearTimeout(recheck);
    const s = markScreen.value = assessScreen(inputs, now());
    if (Number.isFinite(s.until)) recheck = setTimeout(() => setScreen(inputs), Math.min(Math.max(0, s.until - now()) + 1, 2 ** 31 - 1));
  };
  /** v1's `refresh` (dist/protected-areas.js) over FE-19's loader; never throws (a failed check withholds the marks). */
  async function screen(id: string, meta: RegionData, current: number): Promise<void> {
    const minimum = meta.mpa?.minimum_features, bounds = meta.mpa?.bounds, named = !!meta.assets?.closures;
    let whole: Promise<unknown> | undefined;
    // v1's `dailySection`: the Worker's part of the daily feed, else the whole feed (read once for both parts).
    const record = async (part: string): Promise<DailyRecord | null> => {
      try {
        const feed = await json(dailyPartPath(id, part), {cache: 'no-cache'}).then(d => validDailyPart(d as Props, part, id) ? d : Promise.reject(new Error(`${part} changed`)))
          .catch(() => whole ??= meta.daily_feed ? json(feedURL(meta.daily_feed)) : Promise.reject(new Error('No daily feed'))) as Props;
        return acceptsFeed(feed, id) ? (feed.sources as Record<string, DailyRecord> | undefined)?.[part] ?? null : null;
      } catch { return null; }
    };
    const boundaries = async (): Promise<Pick<ScreenInputs, 'areas' | 'checkedAt' | 'live'> | null> => {
      try {
        // SC1407-06: the planner's identical in-flight read is shared (dist/live-mpa.js); checked when the answer arrived.
        const live = bounds ? await liveRead(mpaQuery(bounds)) : null, areas = live?.data as Props | null | undefined;
        if (live && validMpas(areas, minimum)) return {areas: areas!.features as Props[], checkedAt: live.checkedAt, live: true};
      } catch { /* v1 then reads the daily feed's boundary record */ }
      // v1 takes a valid record's geometry with its retrieval time; one without a time is no current check (stale), never the snapshot's.
      const r = await record('mpa-boundaries'), geojson = r?.data?.geojson as Props | undefined;
      return r?.status === 'ok' && validMpas(geojson, minimum)
        ? {areas: geojson!.features as Props[], checkedAt: typeof r.data_retrieved_at === 'string' ? r.data_retrieved_at : null, live: false} : null;
    };
    const [first, fresh, check] = await Promise.all([loadMpas(id, fetchFn, page()), boundaries(), named ? record('additional-closures') : null]);
    if (current !== run) return;
    const c = named ? first.screen.closures ?? null : undefined;
    setScreen({areas: fresh?.areas ?? first.screen.areas, checkedAt: fresh ? fresh.checkedAt : first.screen.checkedAt, live: !!fresh?.live,
      closures: c && {...c, checkedAt: closureCheckedAt(c, check)}});
  }
  async function read(id: string, current: number): Promise<void> {
    const meta = await json(`regions/${encodeURIComponent(id)}/region.json`) as RegionData | null;
    if (current !== run) return;
    if (meta?.id !== id) throw new Error(`region.json is not ${id}'s metadata`);
    void screen(id, meta, current).catch(() => { if (current === run) setScreen({areas: null, checkedAt: null, live: false}); });
    const readAtlas = async (path: string): Promise<unknown> => {
      const expected = id === 'morro-bay' ? morroAtlasDigests.get(path) : undefined;
      const response = await fetchAsset(path);
      const bytes = expected ? await response.arrayBuffer() : undefined;
      const atlas = (bytes ? JSON.parse(new TextDecoder().decode(bytes)) : await response.json()) as {region_id?: unknown} | null;
      if (atlas?.region_id === id || (atlas?.region_id === undefined && bytes && expected && await matchesDigest(bytes, expected))) return atlas;
      throw new Error(`${path} is not ${id}'s atlas`);
    };
    const part = async <T>(key: string, layer: string, valid: (d: never) => boolean, light?: string, load = json): Promise<T | null> => {
      const path = meta.assets?.[key];
      if (!path) return null;
      // #617: the region's startup copy first (web/startup-forms.ts); the full file when the copy is missing or wrong.
      if (light) try { const d = await load(light); if (valid(d as never)) return d as T; } catch { /* the full file below */ }
      try {
        const d = await load(path);
        if (!valid(d as never)) throw new Error(`${path} is not ${id}'s ${key}`);
        return d as T;
      } catch (error) { if (current === run) onError(layer, error); return null; }
    };
    const [atlas, survey, geology] = await Promise.all([
      part<Atlas>('atlas', 'marks', validAtlas, atlasMarksURL(id), readAtlas),
      part<Survey>('survey_habitat', 'habitat', (d: Survey | null) => isCollection(d, id)),
      part<Geology>('geology', 'habitat', (d: Geology | null) => isCollection(d, id)),
    ]);
    if (current !== run) return;
    const binding = meta.assets?.atlas;
    // Only the existing reviewed Morro atlas is a public legacy marks product. Other atlases can
    // contain habitat candidates, not a ranked publication. Ranked pins still use their own gate.
    const held = !!atlas?.targets.length && !(id === 'morro-bay' && binding && morroAtlasDigests.has(binding));
    batch(() => {
      atlasRefusal.value = !binding ? 'no-product' : !atlas ? 'failed' : held ? 'held' : null;
      markData.value = {region: meta, atlas: held ? null : atlas, survey, geology};
      // CI6-02: the target picker says "ranked by mapped habitat" only where places can be ranked.
      regionAtlas.value = atlas && !held ? {region: id, marks: atlas.targets.length} : null;
    });
  }
  const disposers = [
    // A link naming both an atlas spot and a terrain habitat keeps the spot, which every presentation shows: one selection.
    effect(() => {
      if (!selection.value || !habitat.value) return;
      const spot = new URL(location.href).searchParams.get('spot');
      if (spot) navigate(spotHref(location.href, spot), {replace: true});
    }),
    effect(() => {
      const id = region.value, current = ++run;
      markData.value = null; atlasRefusal.value = null; failedRegion.value = null;
      regionAtlas.value = null; markScreen.value = CHECKING; clearTimeout(recheck);
      // SC2007-01: a failed region.json read ends the check as unavailable (marks withheld), never "Checking…" for the visit.
      // SCB-11: the marks, their protected-area screen and the live boundary query wait for the first verdict (web/map-ready.ts).
      if (id && mapMayLoad.value) read(id, current).catch(error => {
        if (current !== run) return;
        batch(() => { failedRegion.value = id; setScreen({areas: null, checkedAt: null, live: false}); });
        onError('marks', error);
      });
    }),
    effect(() => {
      const id = habitat.value, r = region.value, s = coastSpecies(species.value, profile.value), depthLimitFt = terrainDepthLimitFt(profile.value);
      const wanted = !!id && !!r && hasCoastTerrain(r) && shownPresentation.value === 'chart' && terrainMark.value?.id !== id;
      controller?.abort(); clearTimeout(expiry);
      habitatReceipt.value = null;
      if (!wanted) return;
      const c = controller = new AbortController();
      resolver().then(m => m.resolveHabitatSelection({id, species: s, depthLimitFt}, {signal: c.signal})).then(receipt => {
        const left = receipt ? Date.parse(receipt.expiresAt) - now() : 0;
        if (c.signal.aborted || !receipt || receipt.id !== id || !(left > 0)) return;
        habitatReceipt.value = receipt;
        expiry = setTimeout(() => { if (habitatReceipt.peek() === receipt) habitatReceipt.value = null; }, Math.min(left, 2 ** 31 - 1));
      }, () => {});
    }),
    // FE-82: the same screened marks drape on the terrain; a pick selects the spot as the Chart's click does.
    effect(() => {
      const features = overlayFeatures(markSources[MARKS_SOURCE]!.value.features, f => f.properties.id as string);
      setTerrainLayer('marks', {features, pick: id => chartPick(MARK_PICK, {id})});
    }),
  ];
  return {
    destroy() {
      run++; controller?.abort(); clearTimeout(expiry); clearTimeout(recheck);
      for (const dispose of disposers) dispose();
      batch(() => {
        markData.value = null; atlasRefusal.value = null; failedRegion.value = null; regionAtlas.value = null;
        habitatReceipt.value = null; markScreen.value = CHECKING; setTerrainLayer('marks', null);
      });
    },
  };
}
