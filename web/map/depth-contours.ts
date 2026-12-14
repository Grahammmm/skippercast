// Shelf depth contours on the Chart (CI6-13, docs/plans/front-end/design.md § 9):
// the region's contours traced from its reviewed survey grids by
// scripts/build_depth_contours.py and published by the platform build
// (src/skippercast/platform/depth_contours.py) as
// dist/regions/<id>/depth-contours.geojson, with an overview form the Chart
// draws below DETAIL_ZOOM, as the coastline does (coastline.ts `shorelineFor`).
// Always on, at every zoom, Chart only. The ENC chart base (zoom ≥ 10) is drawn
// as it was; these lines are a separate overlay above the fields and under the
// protected areas.
//
// Every line carries its survey, survey date and vertical datum; a click opens
// a card with them. The dashed survey edge is where the reviewed grid stops,
// so a missing line past it never reads as flat or shallow water. The file is
// checked before it draws (region, units, interval, sources) and withheld from
// its `review_expires` date (the layer's age limit). A region without a
// published file draws nothing (404).
//
// Erasable syntax only: tests/test_depth_contours.mjs imports this file by type stripping.
import {computed, effect, signal, type ReadonlySignal} from '@preact/signals';
import type * as MapLibre from 'maplibre-gl';
import type {StringId} from '../i18n.ts';
import {copyText, cp, type MarkCopyPart} from '../mark-copy.ts';
import {layers, region} from '../state.ts';
import {chartFileListed, chartFilesPending, publishedChartFiles, REFERENCE_FILES, sameContourPins, type ContourPins, type ContourReference, type SavedChart} from '../chart-files.ts';
import {currentPair, pinnedContours, pointerSources, previousChart, previousRelease, refreshedCharts, reviewedRelease, watchReference} from './contour-reference.ts';
import type {ChartMark} from './coastline.ts';
import {ZOOM_OFFSET, type Engine, type Overlay} from './engine.ts';
import {DEPTH_CONTOURS_SOURCE, depthLinesOn, layerEntry} from './layers.ts';
import {MPA_FILL} from './mpa.ts';
import {kitZoom, type NearshoreStyle} from './nearshore-paint.ts';
import {CONTOUR_TIERS, NEARSHORE_STYLE} from './nearshore-style.gen.ts';
import {reliefLook} from './relief-data.ts';
import {readPalette, sknColor, type Palette} from './palette.ts';
import {camera} from './stage.ts';
import {LABEL_FONT, PLACE_LABELS, mapControl} from './style.ts';
import {paintEdits} from './theme-restyle.ts';
import {contourLabelPoints, indexParts, type LabelPoints, type ScreenCover} from './contour-label-points.ts';

const REGISTRY_ID = 'depth-contours';
/** EC6 (docs/seafloor-ec.md): where the survey could not be verified, a muted area under a dashed outline. */
export const DEPTH_UNRESOLVED_FILL = 'depth-contours-unresolved-fill';
export const DEPTH_UNRESOLVED_LINE = 'depth-contours-unresolved-line';
export const DEPTH_EDGE = 'depth-contours-edge';
/** The minor contours, then the index contours above them (kit `overlays.draw_order`: contours minor < contours index). */
export const DEPTH_LINE = 'depth-contours-line';
export const DEPTH_LINE_INDEX = 'depth-contours-line-index';
/** A transparent wide line over every contour, edge and unresolved outline: the click target (the area's fill is one too). */
export const DEPTH_HIT = 'depth-contours-hit';
/** Labels on the index contours only, at every zoom (MSK-2, G's nearshore kit). */
export const DEPTH_LABEL = 'depth-contours-label';
export const DEPTH_LABEL_FALLBACK = 'depth-contours-label-fallback';
const LABEL_POINTS_SOURCE = 'depth-contours-label-points';
const NO_LABELS: LabelPoints = {type: 'FeatureCollection', features: []};
/** The overlay's bottom layer: the fields below it (water temperature, swell) draw under it (§ 9 order). */
export const DEPTH_BOTTOM = DEPTH_UNRESOLVED_FILL;
/** The MapLibre zoom the full contours load from (depth_contours.py OVERVIEW_MAX_ZOOM); `?view=` zooms are ZOOM_OFFSET more. */
export const DETAIL_ZOOM = 12;
/** depth_contours.py INTERVAL_FT and INDEX_FT. */
export const INTERVAL_FT = 30;
export const INDEX_FT = 150;
// MB-03's ft-v2 contract uses app zooms, not MapLibre zooms. At z14 native
// lines replace the corresponding coarse runs; other coarse runs stay visible.
const FT_V2 = 'ft-v2';
const FT_V3 = 'ft-v3';
const M_V1 = 'm-v1';
type TierRule = {name: string; min_zoom: number; minor_ft: number; max_cell_m: number;
  index_ft?: readonly number[]; index_every_ft?: number};
type TierSet = {pier: string; tiers: readonly TierRule[]};
const tiersByDigest: Readonly<Partial<Record<string, TierSet>>> = CONTOUR_TIERS;
const V2_INDEX = [60, 150, 300];
const V2_NATIVE = 14, V2_FINE = 15, V2_NATIVE_CELL = 2, V2_LIMIT = 300;
const V2_INTERVALS = [
  {minzoom: 8, depths_ft: [60, 120, 180, 240, 300]},
  {minzoom: 11, depths_ft: [30, 90, 150, 210, 270]},
  {minzoom: 13, depths_ft: [10, 20, 40, 50, 70, 80, 100]},
  {minzoom: V2_FINE, depths_ft: [5, 15, 25], native_max_cell_m: V2_NATIVE_CELL},
];
const V2_START = new Map(V2_INTERVALS.flatMap(row => row.depths_ft.map(depth => [depth, row.minzoom] as const)));
// Above the last detail tier the camera only magnifies the same projection,
// including the survey edges and unresolved areas.
const V2_ZOOMS = [V2_FINE, V2_NATIVE, 13, 11, 8];
const KINDS = ['contour', 'survey-edge', 'unresolved-area'];
/** seafloor_ec.py PROVENANCE_CLASSES and UNRESOLVED_REASONS. */
const PROVENANCE = ['measured', 'filled', 'verified'];
const REASONS = ['hole', 'conflict', 'ring-range', 'datum-suspect', 'nodata'];

export const depthContoursURL = (id: string): string => `regions/${encodeURIComponent(id)}/depth-contours.geojson`;
export const depthContoursOverviewURL = (id: string): string => `regions/${encodeURIComponent(id)}/depth-contours-overview.geojson`;
/**
 * The contour file the Chart draws at a `?view=` zoom: the overview below the detail zoom, unless the full one already loaded.
 * RF0035-8: a region.json that lists exactly one form gets that form at every zoom; no list (or both) keeps the zoom rule.
 */
export const contoursFor = (id: string, viewZoom: number, detail = false): string => {
  const overview = chartFileListed(id, 'depth-contours-overview.geojson'), full = chartFileListed(id, 'depth-contours.geojson');
  if (overview !== full) return full ? depthContoursURL(id) : depthContoursOverviewURL(id);
  return detail || viewZoom - ZOOM_OFFSET >= DETAIL_ZOOM ? depthContoursURL(id) : depthContoursOverviewURL(id);
};

type Json = Record<string, unknown>;
export interface ContourSource {
  readonly source_id: string; readonly name: string; readonly url: string; readonly attribution: string;
  readonly survey_date: string; readonly vertical_datum: string;
}
export interface ContourCollection {readonly type: 'FeatureCollection'; readonly features: readonly Json[];
  readonly set?: typeof FT_V2 | typeof FT_V3 | typeof M_V1; readonly tierSet?: TierSet}
/** A bound survey the file does not draw, with its catalog review_status (provenance `sources_omitted`). */
export interface OmittedSource {readonly source_id: string; readonly review_status: string}
/** drawn: checked and current; none: the region publishes none; withheld: past its age limit; failed: did not load or failed its check. */
export type ContourStatus = 'idle' | 'loading' | 'drawn' | 'none' | 'withheld' | 'failed';
export interface ContourAssessment {
  readonly status: 'drawn' | 'withheld' | 'failed';
  readonly data: ContourCollection | null;
  readonly sources: readonly ContourSource[];
  readonly expires: string | null;
  readonly omitted: readonly OmittedSource[];
}
export interface ContourState {
  readonly status: ContourStatus; readonly note: string; readonly sources: readonly ContourSource[]; readonly omitted: readonly OmittedSource[];
  readonly set?: ContourCollection['set'];
}

export const NOTES = {
  none: '',
  withheld: 'Depth contours withheld: their source review is past its one-year age limit.',
  failed: 'Depth contours did not load, so none are drawn.',
  loading: 'Loading depth contours.',
} as const;
const IDLE: ContourState = Object.freeze({status: 'idle', note: '', sources: [], omitted: []});
const FAILED: ContourAssessment = Object.freeze({status: 'failed', data: null, sources: [], expires: null, omitted: []});
const cid = (key: string): StringId => `mark.layer.contour.${key}` as StringId;
/** RMSC-36: the producer's token for a source that states no survey date (platform/depth_contours.py UNSTATED_SURVEY_DATE). */
export const UNSTATED_SURVEY_DATE = 'unstated';
/** Report omission counts, not source identities. When all omissions are approved, no notice is needed. */
export function omittedCopy(omitted: readonly OmittedSource[]): MarkCopyPart[] {
  const n = omitted.filter(o => o.review_status !== 'approved').length, m = omitted.length - n;
  if (!n) return [];
  return [cp(cid(n === 1 ? 'omitted.one' : 'omitted.many'), {n}),
    ...m ? [' ', cp(cid(m === 1 ? 'untraced.one' : 'untraced.many'), {n: m})] : []];
}
export const omittedNote = (omitted: readonly OmittedSource[]): string => copyText(omittedCopy(omitted), 'en');
/** What the legend shows for the contours. */
export const contourState = signal<ContourState>(IDLE);

const obj = (v: unknown): Json | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Json : null;
const text = (v: unknown): string => typeof v === 'string' ? v.trim() : '';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A real UTC calendar date: the parse must be finite and round-trip to the same spelling (Date.parse alone normalizes 2026-11-31). */
const realDay = (day: string): boolean => { const t = Date.parse(`${day}T00:00:00Z`); return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === day; };
const points = (l: unknown, min: number): l is unknown[][] =>
  Array.isArray(l) && l.length >= min && l.every(p => Array.isArray(p) && p.length >= 2 && p.every(n => Number.isFinite(n)));
const line = (g: Json | null): boolean => {
  const type = text(g?.type), c = g?.coordinates, ok = (l: unknown): boolean => points(l, 2);
  return type === 'LineString' ? ok(c) : type === 'MultiLineString' && Array.isArray(c) && c.length > 0 && c.every(ok);
};
/** A (Multi)Polygon whose every ring has at least 4 finite points and ends where it starts. */
const area = (g: Json | null): boolean => {
  // The renderer receives the original geometry and requires canonical GeoJSON type names.
  const type = g?.type, c = g?.coordinates;
  const ring = (r: unknown): boolean => points(r, 4) && JSON.stringify(r[0]) === JSON.stringify(r.at(-1));
  const rings = (p: unknown): boolean => Array.isArray(p) && p.length > 0 && p.every(ring);
  return type === 'Polygon' ? rings(c) : type === 'MultiPolygon' && Array.isArray(c) && c.length > 0 && c.every(rings);
};

/**
 * Check a published contour file for `id` at `today` (YYYY-MM-DD, UTC): its region, units, the interval contract, a
 * listed source with survey date and datum on every line, line geometry, and `review_expires`. Past that date
 * the contours are withheld; any other gap fails the whole file (nothing partial draws).
 */
export function assessContours(data: unknown, id: string, today: string, pointer?: unknown): ContourAssessment {
  const failed = FAILED;
  const d = obj(data), p = obj(d?.provenance), list = d?.features;
  if (d?.type !== 'FeatureCollection' || !p || p.region_id !== id || !Array.isArray(list)) return failed;
  const v2 = p.set === FT_V2;
  const v3 = p.set === FT_V3;
  const metre = p.set === M_V1;
  if (p.units !== (metre ? 'm' : 'ft')) return failed;
  if (metre && ('shelf_limit_ft' in p || 'publication_held' in p || 'publication_held' in d)) return failed;
  const anchor = obj(pointer);
  const digest = anchor?.region === id && anchor.private === false && anchor.status === 'reviewed' && reliefLook(anchor) !== null
    ? obj(anchor.style)?.contours : null;
  const tierSet = (v3 || metre) && typeof digest === 'string' && Object.hasOwn(tiersByDigest, digest) ? tiersByDigest[digest] : undefined;
  if (v3 || metre ? !tierSet || p.contours !== digest || (metre ? p.shelf_limit_m !== 90 : p.shelf_limit_ft !== V2_LIMIT) || p.publication_held === true
    : v2 ? p.shelf_limit_ft !== V2_LIMIT || p.publication_held === true || p.interval_ft !== undefined
    || !sameNumbers(p.index_depths_ft, V2_INDEX) || !v2IntervalsMatch(p.intervals)
    : p.set !== undefined || p.interval_ft !== INTERVAL_FT) return failed;
  const expires = text(p.review_expires);
  if (!DAY.test(expires) || !realDay(expires)) return failed;
  const entries = (Array.isArray(p.sources) ? p.sources : []).map(obj).filter((s): s is Json => !!s);
  const nativeCells = new Map(entries.map(s => [text(s.source_id), s.native_cell_m]));
  const sources = entries.map(s => ({
    source_id: text(s.source_id), name: text(s.name), url: text(s.url), attribution: text(s.attribution),
    survey_date: text(s.survey_date), vertical_datum: text(s.vertical_datum)}));
  if (!sources.length || sources.some(s => !s.source_id || !s.name || !s.survey_date || !s.vertical_datum)) return failed;
  // The bound surveys this file leaves out: required, each named with its review status (an empty list is valid).
  const omitted = Array.isArray(p.sources_omitted)
    ? p.sources_omitted.map(o => ({source_id: text(obj(o)?.source_id), review_status: text(obj(o)?.review_status)})) : null;
  if (!omitted || omitted.some(o => !o.source_id || !o.review_status)) return failed;
  const byId = new Map(sources.map(s => [s.source_id, s]));
  const valid = list.every(f => {
    const feature = obj(f), props = obj(feature?.properties), s = byId.get(text(props?.source_id));
    // The kind is matched exactly, as the layer filters match it: a padded kind would pass here and draw nowhere.
    if (!props || !s || !KINDS.includes(props.kind as string) || props.survey_date !== s.survey_date || props.vertical_datum !== s.vertical_datum) return false;
    if (metre && feature && ('publication_held' in feature || 'publication_held' in props)) return false;
    const depth = props.depth_ft;
    if (metre && tierSet ? !validMetreFeature(props, tierSet) : tierSet ? !validV3Feature(props, tierSet)
      : v2 ? !validV2Feature(props, nativeCells.get(s.source_id))
      : props.kind === 'contour' && !(Number.isInteger(depth) && (depth as number) > 0 && (depth as number) % INTERVAL_FT === 0)) return false;
    if (props.provenance !== undefined && !PROVENANCE.includes(props.provenance as string)) return false;
    // An unresolved area is a polygon with a known reason; only a conflict carries the shallower reading.
    if (props.kind !== 'unresolved-area') return line(obj(obj(f)?.geometry));
    const hint = props.shoal_hint_ft, conflict = props.reason === 'conflict';
    if (!REASONS.includes(props.reason as string)) return false;
    if (conflict ? !(Number.isInteger(hint) && (hint as number) > 0) : hint !== undefined) return false;
    return area(obj(obj(f)?.geometry));
  });
  if (!valid) return failed;
  if (today > expires) return {status: 'withheld', data: null, sources, expires, omitted};
  return {status: 'drawn', data: {type: 'FeatureCollection', features: list as Json[],
    ...metre ? {set: M_V1} : tierSet ? {set: FT_V3, tierSet} : v2 ? {set: FT_V2} : {}}, sources, expires, omitted};
}

const transientRead = (status: number): boolean => status === 429 || (status >= 500 && status <= 599);

async function readPointer(id: string, fetchFn: typeof fetch, page: string, cache: RequestCache = 'no-cache'): Promise<unknown> {
  const response = await fetchFn(new URL(`catalog/relief/${encodeURIComponent(id)}.json`, page).href,
    {signal: AbortSignal.timeout(20000), cache});
  // Both Chart and the planner already handle interrupted reads. A temporary
  // failure of the second fetch must reach the same retry path as a timeout.
  if (transientRead(response.status)) throw new Error('Relief pointer temporarily unavailable');
  return response.ok ? await response.json() : undefined;
}

/** Only kit contour sets require the reviewed relief pointer. */
export async function assessContourResponse(data: unknown, id: string, today: string, fetchFn: typeof fetch, page: string, pins?: ContourPins): Promise<ContourAssessment> {
  if (![FT_V3, M_V1].includes(obj(obj(data)?.provenance)?.set as string)) return assessContours(data, id, today);
  const pointer = await readPointer(id, fetchFn, page);
  if (pins && !currentPair(id, pointer, pins, data)) return FAILED;
  return assessContours(data, id, today, pointer);
}

const sameNumbers = (got: unknown, want: readonly number[]): boolean =>
  Array.isArray(got) && got.length === want.length && want.every((n, i) => got[i] === n);
function v2IntervalsMatch(value: unknown): boolean {
  return Array.isArray(value) && value.length === V2_INTERVALS.length && V2_INTERVALS.every((want, i) => {
    const got = obj(value[i]);
    return got?.minzoom === want.minzoom && sameNumbers(got.depths_ft, want.depths_ft) && got.native_max_cell_m === want.native_max_cell_m;
  });
}

function validV2Feature(p: Json, cell: unknown): boolean {
  if (p.kind !== 'contour') return p.minzoom === 8 && p.maxzoom === undefined && p.index === false;
  const depth = p.depth_ft as number, start = V2_START.get(depth);
  if (start === undefined || p.index !== V2_INDEX.includes(depth) || p.estimated !== true) return false;
  const native = typeof cell === 'number' && cell > 0 && cell <= V2_NATIVE_CELL;
  if (p.minzoom === Math.max(V2_NATIVE, start) && native) {
    return p.maxzoom === undefined && (p.provenance === undefined || p.provenance === 'measured');
  }
  return start < V2_NATIVE && p.minzoom === start && (p.maxzoom === undefined || native && p.maxzoom === V2_NATIVE);
}

function validV3Feature(p: Json, set: TierSet): boolean {
  if (p.kind !== 'contour') return p.minzoom === set.tiers[0]?.min_zoom && p.index === false && p.maxzoom === undefined;
  const tier = set.tiers.find(t => t.name === p.tier), cell = p.native_cell_m, depth = p.depth_ft;
  if (!tier || typeof cell !== 'number' || !(cell > 0 && cell <= (tier.name === set.pier ? Math.min(tier.max_cell_m, 1) : tier.max_cell_m))
    || typeof depth !== 'number' || !Number.isInteger(depth) || depth <= 0 || depth > V2_LIMIT
    || p.minzoom !== tier.min_zoom || p.estimated !== true) return false;
  const index = tier.index_ft?.includes(depth) ?? (tier.index_every_ft !== undefined && depth % tier.index_every_ft === 0);
  const next = tier.name === set.pier ? undefined : set.tiers.find(t => t.name !== set.pier && t.min_zoom > tier.min_zoom && cell <= t.max_cell_m);
  return p.index === index && (index || depth % tier.minor_ft === 0) && p.maxzoom === next?.min_zoom;
}

function validMetreFeature(p: Json, set: TierSet): boolean {
  if (p.kind !== 'contour') return p.kind === 'survey-edge' && p.minzoom === set.tiers[0]?.min_zoom
    && p.index === false && p.maxzoom === undefined && p.depth_m === undefined && p.depth_ft === undefined;
  const depth = p.depth_m, cell = p.native_cell_m;
  return typeof depth === 'number' && Number.isInteger(depth) && depth > 0 && depth <= 90
    && (depth <= 10 || depth % 5 === 0) && p.depth_ft === undefined && p.index === (depth % 5 === 0)
    && p.tier === 'metre' && typeof cell === 'number' && cell > 0 && cell <= 16
    && typeof p.minzoom === 'number' && Number.isInteger(p.minzoom) && p.minzoom >= 8 && p.minzoom <= 24
    && p.maxzoom === undefined && p.estimated === true;
}

const visibleAt = (p: Json, zoom: number): boolean =>
  zoom >= (p.minzoom as number) && (p.maxzoom === undefined || zoom < (p.maxzoom as number));
function contoursAt(data: ContourCollection, zoom: number, inPierWindow?: (feature: Json) => boolean): ContourCollection {
  // One projection for paint, labels and picking. Only rerun at a zoom tier, not on every pan or fractional camera change.
  const {tierSet, ...collection} = data;
  return {...collection, features: data.features.filter(f => {
    const p = f.properties as Json; // checked by assessContours
    return visibleAt(p, zoom) && (!tierSet || p.tier !== tierSet.pier || inPierWindow?.(f) === true);
  })};
}

/** Unresolved areas (muted, dashed outline), survey edge (dashed), minor then index contours (verified heavier, filled dashed),
 * the click target, then the index labels in feet. MSK-2: contour ink, widths, opacities and labels are G's nearshore kit
 * (web/map/nearshore-style.gen.ts), the same in both themes; `style` is that module unless a test hands in an edited copy. */
export function contoursOverlay(p: Palette, data: ContourCollection, style: NearshoreStyle = NEARSHORE_STYLE): Overlay {
  return {
    sources: {[DEPTH_CONTOURS_SOURCE]: {type: 'geojson', data, attribution: layerEntry(REGISTRY_ID).attribution} as MapLibre.SourceSpecification,
      ...data.set === FT_V3 ? {[LABEL_POINTS_SOURCE]: {type: 'geojson', data: NO_LABELS}} : {}},
    layers: contourLayers(p, style, data.set === FT_V3, data.set === M_V1),
    themePaint: palette => paintEdits(contourLayers(palette, style, data.set === FT_V3, data.set === M_V1)),
  };
}

function contourLayers(p: Palette, style: NearshoreStyle, fallback: boolean, metre: boolean): MapLibre.LayerSpecification[] {
  const contour = ['==', ['get', 'kind'], 'contour'], index = ['==', ['get', 'index'], true];
  const unresolved = ['==', ['get', 'kind'], 'unresolved-area'];
  const c = style.contours, type = style.typography;
  const labelLayout = {'text-field': ['concat', ['to-string', ['get', 'depth_ft']], ' ft'], 'text-font': [LABEL_FONT],
    'text-size': kitZoom(type.contour_label.size_px)};
  const labelPaint = {'text-color': sknColor(p, type.ink), 'text-halo-color': sknColor(p, type.halo), 'text-halo-width': type.contour_label.halo_px};
  const wk = mapControl(p.mapContourWidth, 'map-contour-width', 'positive') * (metre ? 0.75 : 1);
  // A zoom curve must stay the outermost expression, so the verified factor multiplies each stop.
  const width = (pairs: readonly (readonly [number, number])[]) => {
    const w = kitZoom(pairs), heavier = (v: unknown) => ['*', v, ['case', ['==', ['get', 'provenance'], 'verified'], 1.25 * wk, wk]];
    return Array.isArray(w) ? [...w.slice(0, 3), ...w.slice(3).map((v, i) => i % 2 ? heavier(v) : v)] : heavier(w);
  };
  const dash = ['case', ['==', ['get', 'provenance'], 'filled'], ['literal', [4, 3]], ['literal', [1, 0]]];
  const line = (id: string, filter: unknown[], color: string, tier: typeof c.minor | typeof c.index) => ({id, type: 'line', source: DEPTH_CONTOURS_SOURCE,
    filter: ['all', contour, filter], layout: {'line-join': 'round', 'line-cap': 'round'},
    paint: {'line-color': color, 'line-width': width(tier.width_px), 'line-dasharray': dash, 'line-opacity': kitZoom(metre ? tier.opacity.map(([z, v]) => [z, v * 0.75] as const) : tier.opacity)}});
  return [
    {id: DEPTH_UNRESOLVED_FILL, type: 'fill', source: DEPTH_CONTOURS_SOURCE, filter: unresolved, paint: {'fill-color': p.mapLabel, 'fill-opacity': 0.18}},
    {id: DEPTH_UNRESOLVED_LINE, type: 'line', source: DEPTH_CONTOURS_SOURCE, filter: unresolved, layout: {'line-join': 'round'},
      paint: {'line-color': p.mapLabel, 'line-width': 1, 'line-dasharray': [1, 2]}},
    {id: DEPTH_EDGE, type: 'line', source: DEPTH_CONTOURS_SOURCE, filter: ['==', ['get', 'kind'], 'survey-edge'], layout: {'line-join': 'round'},
      paint: {'line-color': p.mapLabel, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.8, 14, 1.4], 'line-dasharray': [2, 2], 'line-opacity': 0.8}},
    line(DEPTH_LINE, ['!', index], sknColor(p, c.ink), c.minor),
    line(DEPTH_LINE_INDEX, index, sknColor(p, c.index_ink), c.index),
    {id: DEPTH_HIT, type: 'line', source: DEPTH_CONTOURS_SOURCE, paint: {'line-color': p.mapContour, 'line-width': 12, 'line-opacity': 0}},
    // Native text retains priority; fallback symbols do not bypass ordinary map collisions.
    ...fallback ? [{id: DEPTH_LABEL_FALLBACK, type: 'symbol', source: LABEL_POINTS_SOURCE, layout: labelLayout, paint: labelPaint}] : [],
    // Labels on index lines only (kit `contours.tiers[].label`); DM Sans Medium stays the map font (kit conflict C13).
    ...metre ? [] : [{id: DEPTH_LABEL, type: 'symbol', source: DEPTH_CONTOURS_SOURCE, filter: ['all', contour, index],
      layout: {...labelLayout, 'symbol-placement': 'line', 'symbol-spacing': c.label.symbol_spacing_px, 'text-max-angle': 30}, paint: labelPaint}],
  ] as MapLibre.LayerSpecification[];
}

const CONTOUR_ORDER = [PLACE_LABELS, MPA_FILL];

/** Loading a checked file into MapLibre still takes a worker round trip. Prepare
 * just the two transparent strokes at the first settled phone view. At a miss
 * show them only until the ordinary chart settles. It owns picks and labels. */
function readyStrokes(e: Engine, palette: () => Palette, data: ContourCollection) {
  const metre = data.set === M_V1;
  const name = metre ? 'depth-metre-strokes' : 'depth-reference-strokes';
  const level = () => Math.floor(camera.peek()?.zoom ?? 0);
  let zoom = level();
  const source = {type: 'geojson', data: contoursAt(data, zoom)} as MapLibre.SourceSpecification;
  let open = true, ready = false, switching = false;
  let active: Overlay | undefined;
  function style(p: Palette, enabled: boolean, standby: boolean) {
    return contourLayers(p, NEARSHORE_STYLE, !metre, metre).flatMap((l): MapLibre.LayerSpecification[] => {
      if (l.type !== 'line' || (l.id !== DEPTH_LINE && l.id !== DEPTH_LINE_INDEX)) return standby ? [] : [l];
      return [{...l, ...standby ? {id: name + '-' + l.id, source: name} : {},
        paint: {...l.paint, 'line-opacity-transition': {duration: 0}, ...enabled ? {} : {'line-opacity': 0}}}];
    });
  }
  function place(enabled: boolean, foreground?: Overlay) {
    const paint = (p: Palette) => style(p, enabled, !foreground);
    e.setOverlay(foreground ? REGISTRY_ID : name, {sources: foreground?.sources ?? {[name]: source},
      layers: paint(palette()), syncLineOpacity: true, themePaint: p => paintEdits(paint(p))}, CONTOUR_ORDER);
  }
  function hide() {
    if (active) {
      place(true, active);
      place(false);
    }
    active = undefined;
  }
  place(false);
  return {
    span(area: [[number, number], [number, number]], limit: number, panels: readonly ScreenCover[]) {
      if (!open || !ready || zoom !== level()) return;
      return e.strokeSpan?.([DEPTH_LINE, DEPTH_LINE_INDEX].map(id => name + '-' + id), area, limit, panels);
    },
    length(area: [[number, number], [number, number]], limit: number, panels: readonly ScreenCover[]) {
      if (!open || !ready || zoom !== level()) return;
      return e.strokeLength?.([DEPTH_LINE, DEPTH_LINE_INDEX].map(id => name + '-' + id), area, limit, panels);
    },
    covers(area: [[number, number], [number, number]]) {
      if (!open || !ready || zoom !== level()) return;
      return [DEPTH_LINE, DEPTH_LINE_INDEX].some(id => e.rendered(name + '-' + id, area) > 0);
    },
    show(engine: Engine, foreground: Overlay) {
      if (!open || engine !== e || zoom !== level()) return;
      switching = true;
      active = foreground;
      place(true);
      place(false, foreground);
      return hide;
    },
    settled: () => ready && !switching && zoom === level(),
    settle() {
      hide();
      if (!open) return;
      switching = false;
      ready = zoom === level();
      if (!ready) {
        zoom = level();
        e.setData(name, contoursAt(data, zoom) as never);
      }
    },
    close() {
      open = false; active = undefined;
      e.setOverlay(name, null);
    },
  };
}

/** What a contour run's provenance adds to its card, and the card's reading for each unresolved reason (EC6). */
const PROVENANCE_READING = new Map([
  ['filled', ' Dashed: a small gap here was filled with the shallowest neighbouring depth; not measured at this spot.'],
  ['verified', ' Two independent surveys agree here within the published tolerance.']]);
const REASON_ID = new Map([['hole', 'reading.hole'], ['ring-range', 'reading.ringRange'], ['datum-suspect', 'reading.datumSuspect'], ['nodata', 'reading.nodata']]);
const UNRESOLVED_READING = new Map([
  ['hole', 'The survey has no usable measurement here; the gap is too large to fill safely.'],
  ['conflict', 'Two surveys disagree here; the shallower reading is <shoal_hint_ft> ft. Treat as a possible shoal.'],
  ['ring-range', 'A small gap on a steep or rough bottom; not filled.'],
  ['datum-suspect', 'The two surveys may use different vertical datums; not compared.'],
  ['nodata', 'No data.']]);

/** The card for a clicked line: depth, interval, survey date and datum, then the anonymous omission summary. */
export function contourMark(properties: Record<string, unknown> | null | undefined, sources: readonly ContourSource[], omitted: readonly OmittedSource[] = [], v2Zoom?: number, tierSet?: TierSet, metre = false): ChartMark | null {
  const p = properties ?? {}, s = sources.find(x => x.source_id === p.source_id);
  if (!s || !KINDS.includes(p.kind as string)) return null;
  const v2 = v2Zoom !== undefined;
  if (v2 && !visibleAt(p, v2Zoom) || tierSet && p.tier === tierSet.pier) return null;
  // RMSC-36: a source that states no date says so where the date would be; no year comes from its id, name, file or URL.
  const unstated = s.survey_date === UNSTATED_SURVEY_DATE;
  const source = unstated ? `Survey date not stated by the source · ${s.vertical_datum}` : `Surveyed ${s.survey_date} · ${s.vertical_datum}`;
  // The v1 basis describes 16 m blocks and the old 600 ft shelf limit; neither applies to v2.
  const basis = v2 ? 'Not for navigation.' : layerEntry(REGISTRY_ID).basis;
  const terms = /^https:\/\//.test(s.url) ? [{href: s.url, label: 'Survey data release'}] : undefined;
  const omission = omittedCopy(omitted), moreCopy = omission.length ? [' ', ...omission] : [];
  const more = copyText(moreCopy, 'en');
  const sourceCopy = [unstated ? cp(cid('sourceUnstated'), {datum: s.vertical_datum}) : cp(cid('source'), {date: s.survey_date, datum: s.vertical_datum})];
  const common = {source: sourceCopy, basis: [cp(v2 ? 'brief.skill.nav' : 'layer.depth-contours.basis')]};
  const copyTerms = terms ? {copyTerms: [[cp(cid('release'))]]} : {};
  if (p.kind === 'unresolved-area') {
    const hint = Number(p.shoal_hint_ft), reason = String(p.reason), reading = UNRESOLVED_READING.get(reason);
    if (!reading || (reason === 'conflict' && !(Number.isInteger(hint) && hint > 0))) return null;
    return {
      id: `depth-contours:${s.source_id}:unresolved:${reason}`, name: 'Unverified / no data', kind: 'Where the survey could not be verified',
      reading: `${reading.replace('<shoal_hint_ft>', String(hint))}${more}`, source, basis, ...(terms ? {terms} : {}), ...copyTerms,
      copy: {name: [cp(cid('unverified'))], kind: [cp(cid('unverifiedKind'))], ...common,
        reading: [reason === 'conflict' ? cp(cid('reading.conflict'), {depth: String(hint)}) : cp(cid(REASON_ID.get(reason)!)), ...moreCopy]},
    };
  }
  // m-v1 can continue past the measured edge with estimated fallback lines, so its edge never says nothing is drawn beyond.
  if (p.kind === 'survey-edge' && metre) return {
    id: `depth-contours:${s.source_id}:edge`, name: 'Survey edge', kind: 'Where measured survey coverage ends',
    reading: `Measured survey coverage ends at this line. Any depth lines beyond it are estimated from other elevation data and are less certain; a blank area means missing data, not flat water.${more}`,
    source, basis, ...(terms ? {terms} : {}), ...copyTerms,
    copy: {name: [cp(cid('edge'))], kind: [cp(cid('metre.edgeKind'))], ...common, reading: [cp(cid('metre.edgeReading')), ...moreCopy]},
  };
  if (p.kind === 'survey-edge') return {
    id: `depth-contours:${s.source_id}:edge`, name: 'Survey edge', kind: 'Where the reviewed survey grid stops',
    reading: `No reviewed grid continues past this line, so no contours are drawn beyond it; that is missing data, not flat water.${more}`,
    source, basis, ...(terms ? {terms} : {}), ...copyTerms,
    copy: {name: [cp(cid('edge'))], kind: [cp(cid('edgeKind'))], ...common, reading: [cp(cid('edgeReading')), ...moreCopy]},
  };
  if (metre) {
    const depth = p.depth_m;
    if (typeof depth !== 'number' || !Number.isInteger(depth) || depth <= 0) return null;
    return {id: `depth-contours:${s.source_id}:${depth}m`, name: `${depth} m depth contour`, kind: p.index ? 'Index contour' : 'Depth contour',
      reading: `Estimated: ${depth} m below the survey's ${s.vertical_datum}; not a sounding or chart depth.${more}`,
      source, basis, ...(terms ? {terms} : {}), ...copyTerms,
      copy: {name: [cp(cid('metre.name'), {depth})], kind: [cp(cid(p.index ? 'metre.index' : 'metre.minor'))], ...common,
        reading: [cp(cid('metre.reading'), {depth, datum: s.vertical_datum}), ...moreCopy]}};
  }
  const depth = Number(p.depth_ft);
  if (!Number.isInteger(depth) || depth <= 0) return null;
  const index = tierSet ? p.index === true : !v2 && depth % INDEX_FT === 0;
  // In v2 the index depths are not equally spaced. State the active contour
  // interval in the tapped depth band rather than implying an index interval.
  const interval = tierSet ? tierSet.tiers.find(t => t.name === p.tier)?.minor_ft : v2 ? v2Zoom < 11 ? 60 : v2Zoom < 13 || depth > 100 ? 30
    : v2Zoom >= V2_FINE && (p.minzoom as number) >= V2_NATIVE && depth <= 30 ? 5 : 10
    : index ? INDEX_FT : INTERVAL_FT;
  if (interval === undefined) return null;
  const name = index ? 'Index contour' : 'Depth contour';
  const reading = v2 ? `Estimated: ${depth} ft below the survey's ${s.vertical_datum}; not a sounding or a chart depth.`
    : `${depth} ft below the survey's ${s.vertical_datum}, traced from 16 m averaged blocks of the survey grid; not a sounding or a chart depth.`;
  const readingCopy = v2 ? [`Estimado: ${depth} ft bajo el datum ${s.vertical_datum} del levantamiento; no es un sondeo ni una profundidad de carta.`]
    : [cp(cid('reading.base'), {depth, datum: s.vertical_datum})];
  return {
    id: `depth-contours:${s.source_id}:${depth}`, name: `${depth} ft depth contour`,
    kind: `${name} · every ${interval} ft`,
    reading: `${reading}${PROVENANCE_READING.get(p.provenance as string) ?? ''}${more}`,
    source, basis, ...(terms ? {terms} : {}), ...copyTerms,
    copy: {name: [cp(cid('name'), {depth})], kind: [cp(cid(index ? 'index' : 'minor'), {n: interval})], ...common,
      reading: [...readingCopy, ...p.provenance === 'filled' || p.provenance === 'verified' ? [cp(cid(`prov.${p.provenance}`))] : [], ...moreCopy]},
  };
}

export interface DepthContourOptions {
  engine: ReadonlySignal<Engine | null>;
  fetchFn?: typeof fetch; page?: () => string; palette?: () => Palette; now?: () => number;
  /** The Chart's host: with diagnostics on, its `data-contours-drawn` reports the click targets MapLibre drew in view at the last idle. */
  host?: HTMLElement;
  /** Report that count; defaults to the page URL's exact `diagnostics=1` opt-in, as web/map/chart.ts. */
  diagnostics?: boolean;
}

/** SC1737-04: a dropped read (no answer, 429 or 5xx) is asked again on the first camera move this long after it. */
export const CONTOUR_RETRY_MS = 60_000;
type Loaded = {region: string; path: string; result: ContourAssessment | 'none'; retryAt?: number; reference?: ContourReference; refreshed?: boolean; saved?: SavedChart; verified?: unknown};

/** Only the settled view is sampled. Read the chrome boxes once, not once per label candidate. */
function watchLabelPoints(e: Engine, host: HTMLElement, visible: ContourCollection) {
  const parts = indexParts(visible.features);
  let key = '';
  const stop = e.view.on('idle', () => {
    const rect = host.getBoundingClientRect();
    const doc = host.ownerDocument;
    const local = (box: DOMRect) => ({left: box.left - rect.left, top: box.top - rect.top,
      right: box.right - rect.left, bottom: box.bottom - rect.top});
    // A native label on one stroke must not suppress a different stroke's
    // fallback. Native symbols are placed first by the layer order above.
    const data = !rect.width || !rect.height || !parts.length ? NO_LABELS
      : contourLabelPoints(parts, e.view, {left: Math.max(0, -rect.left), top: Math.max(0, -rect.top),
        right: Math.min(rect.width, doc.documentElement.clientWidth - rect.left),
        bottom: Math.min(rect.height, doc.documentElement.clientHeight - rect.top)},
        Array.from(doc.querySelectorAll('.app-top, .ui-sheet, .app-dock, .app-rail, .maplibregl-ctrl'),
          element => element.getBoundingClientRect()).filter(box => box.width && box.height).map(local),
        NEARSHORE_STYLE.contours.label.symbol_spacing_px);
    const next = data.features.length ? JSON.stringify(data.features) : '';
    // setData triggers another idle; never publish the same point set again.
    if (next !== key) { key = next; e.setData(LABEL_POINTS_SOURCE, data); }
  });
  return () => { stop(); if (key) e.setData(LABEL_POINTS_SOURCE, NO_LABELS); };
}

/** Loads, checks and draws the region's contours; created with the Chart (web/app/MapStage.tsx `layers`). */
export function createDepthContours({engine, fetchFn = (...a) => fetch(...a), page = () => location.href, palette = () => readPalette(), now = () => Date.now(), host, diagnostics}: DepthContourOptions) {
  // Unrelated layers (for example, Stations) must not discard the active chart or its cached read.
  const enabled = computed(() => depthLinesOn(layers.value));
  const loaded = signal<Loaded | null>(null);
  // The validated read belongs to one primary object, including its form, visit and pins.
  // Turning Depth off stops the observer and clears the overlay. Keep its read for an
  // offline return, even during a fetch. watchReference checks both expiries on reuse.
  type Attempt = {
    retryAt: number; sawAdjacent?: boolean;
    pending?: Promise<unknown>; pinned?: unknown;
    result?: Promise<ContourAssessment | null>; verified?: {doc: unknown; expires: string};
  };
  const readings = new WeakMap<Loaded, Attempt>();
  const previous = signal<{primary: Loaded; result: ContourAssessment} | null>(null);
  const staged = new WeakMap<ContourCollection, ReturnType<typeof readyStrokes>>();
  const active = computed<Loaded | null>(() => {
    const primary = loaded.value, other = previous.value;
    // A visit can span the last day of the source review. Recheck the
    // primary too when the user asks to put it back on the chart.
    const r = primary?.result;
    if (primary && r && r !== 'none' && r.status === 'drawn' && r.expires && enabled.value && day() > r.expires)
      return {...primary, result: {...r, status: 'withheld', data: null}};
    return primary && other?.primary === primary ? {...primary, result: other.result} : primary;
  });
  const counting = !!host && (diagnostics ?? new URL(page()).searchParams.get('diagnostics') === '1');

  const tier = computed(() => {
    const zoom = camera.value?.zoom ?? 0;
    const result = active.value?.result;
    const rules = result && result !== 'none' ? result.data?.tierSet : undefined;
    if (result && result !== 'none' && result.data?.set === M_V1) return Math.floor(zoom);
    if (rules) return Math.max(0, ...rules.tiers.filter(t => t.min_zoom <= zoom).map(t => t.min_zoom));
    return V2_ZOOMS.find(z => z <= zoom) ?? 0;
  });
  let asked = '', detailRegion: string | null = null, drawn = false, drawnOn: Engine | null = null, alive = true, stopIdle: (() => void) | null = null;
  // A committed rollback can restore the old list while the current read
  // is from a newer offline pack. Track the publication, including unpaired lists.
  let requested: typeof publishedChartFiles.value = null;
  let lastSet: ContourCollection['set'];
  let visit: string | null = null, generation = 0;
  const day = () => new Date(now()).toISOString().slice(0, 10);
  async function readFeet(id: string, pins: ContourPins, overview: boolean, prepare: boolean, saved?: SavedChart) {
    const leaf = REFERENCE_FILES[overview ? 1 : 0];
    const path = `regions/${encodeURIComponent(id)}/${leaf}`;
    const response = saved ? await saved.read(leaf) : await fetchFn(new URL(path, page()).href, {
      signal: AbortSignal.timeout(20000), priority: prepare ? 'low' : 'auto',
    });
    if (!response) return null;
    if (transientRead(response.status)) throw new Error('Previous chart temporarily unavailable');
    return pinnedContours(response, pins, overview, true);
  }
  function rememberFeet(attempt: Attempt, result: ContourAssessment) {
    if (result.status === 'drawn' && result.data?.set === FT_V3 && result.expires)
      attempt.verified = {doc: attempt.pinned, expires: result.expires};
    attempt.pinned = undefined;
    return attempt.verified ? result : null;
  }
  // A deploy can leave the exact other member of the pair at the pointer
  // URL. It can justify one reload, never a render. Defer a speculative
  // reload to a real miss. A held, unrelated or expired chart cannot retry.
  async function checkPinned(id: string, pins: ContourPins, doc: unknown, {mode, first, other, attempt, companion}: {
    mode?: 'rollback' | 'prepare'; first?: unknown; other?: unknown; attempt?: Attempt; companion?: Attempt;
  } = {}) {
    const expected = mode === 'rollback' ? previousChart : currentPair;
    // Only replacement metres can introduce new sources. The prior feet
    // still have to match their own release, including its omitted surveys.
    const adjacent = (p: unknown, d: unknown) => mode === 'rollback' ? currentPair(id, p, pins, d)
      : obj(obj(d)?.provenance)?.set === M_V1 ? previousRelease(id, p, pins) : previousChart(id, p, pins, d);
    const docs = other === undefined ? [doc] : [doc, other];
    let ptr = first ?? await readPointer(id, fetchFn, page(), attempt?.sawAdjacent ? 'reload' : 'no-cache');
    const eligible = () => docs.every(d => expected(id, ptr, pins, d));
    if (!eligible()) {
      if (attempt?.sawAdjacent || !docs.every(d => adjacent(ptr, d) && assessContours(d, id, day(), ptr).status === 'drawn')) return FAILED;
      // A timeout can leave valid bytes without any answer about their
      // generation. Only seeing the adjacent release uses up this retry.
      if (attempt) attempt.sawAdjacent = true;
      if (mode === 'prepare') throw new Error('Previous chart pointer out of sync');
      ptr = await readPointer(id, fetchFn, page(), 'reload');
      if (!eligible()) return FAILED;
    }
    if (other !== undefined && assessContours(other, id, day(), ptr).status !== 'drawn') return FAILED;
    const result = assessContours(doc, id, day(), ptr);
    if (result.status === 'drawn' && companion?.pinned) {
      // Both byte checks finished before this request. The previous chart
      // must pass its own review, sources and expiry under the same pointer.
      const feet = currentPair(id, ptr, pins, companion.pinned)
        ? assessContours(companion.pinned, id, day(), ptr) : FAILED;
      companion.result = Promise.resolve(rememberFeet(companion, feet));
    }
    return result;
  }
  // Retry region details can confirm a listing the Chart already recovered.
  // The pinned documents share their feature arrays with the rendered data.
  // Preserve this observer and its ink only while both forms still qualify.
  async function recheck(primary: Loaded, pins: ContourPins, feet: unknown) {
    const {region: id, path} = primary, request = generation;
    let retryAt: number | undefined;
    try {
      const result = await checkPinned(id, pins, primary.verified, {other: feet});
      if (result.status === 'drawn') return;
    } catch { retryAt = now() + CONTOUR_RETRY_MS; }
    if (alive && generation === request && loaded.peek() === primary)
      loaded.value = {region: id, path, result: FAILED, retryAt, reference: pins};
  }
  async function load(id: string, path: string, reference?: ContourReference): Promise<void> {
    const request = ++generation;
    const saved = requested?.saved;
    let result: Loaded['result'], retryAt: number | undefined, refreshed = false;
    const current = () => alive && request === generation && region.peek() === id && asked === path;
    let verified: unknown;
    const overview = path === depthContoursOverviewURL(id);
    let companion: Attempt | undefined;
    const prior = loaded.peek()?.result;
    const beganInFeet = prior && prior !== 'none' && prior.data?.set === FT_V3;
    async function primary(response: Response | undefined): Promise<Loaded['result']> {
      if (!response || reference === 'invalid') return FAILED;
      if (saved) {
        // Recheck the committed bytes and current eligibility. A second
        // network download can still belong to the preceding deployment.
        const doc = await pinnedContours(response, saved.pins, overview, saved.rollback);
        if (!doc || !current()) return FAILED;
        if (!saved.rollback) verified = doc;
        return checkPinned(id, saved.pins, doc, {mode: saved.rollback ? 'rollback' : undefined});
      }
      if (!response.ok) return !reference && response.status === 404 ? 'none' : FAILED;
      if (reference) {
        // A phone at peek will need the second overview even if it goes
        // offline before opening Layers. Overlap it with the primary body.
        if (overview && enabled.peek() && current() && chartFileListed(id, REFERENCE_FILES[1]) &&
            host?.ownerDocument.querySelector('.app-sheet[data-detent="peek"]')) {
          companion = {retryAt: 0, pending: readFeet(id, reference, true, true).catch(() => undefined)};
        }
        const doc = await pinnedContours(response, reference, overview, 'primary');
        if (!doc || !current()) return FAILED;
        if (obj(obj(doc)?.provenance)?.set === FT_V3) {
          if (await refreshedCharts(id, fetchFn, page(), reference) !== null || !current()) return FAILED;
          const result = await checkPinned(id, reference, doc, {mode: 'rollback'});
          reference = undefined;
          return result;
        }
        verified = doc;
        if (companion?.pending) {
          // Limit the wait for the second overview to a quarter second.
          // A late response needs its own fresh pointer. Never cache one.
          let timer: ReturnType<typeof setTimeout> | undefined;
          companion.pinned = await Promise.race([companion.pending,
            new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 250); })]);
          clearTimeout(timer);
          if (!current()) return FAILED;
          if (companion.pinned) delete companion.pending;
        }
        return checkPinned(id, reference, doc, {companion});
      }
      return withoutPins(response);
    }
    async function withoutPins(response: Response): Promise<ContourAssessment> {
      // An old tab can read replacement metres on its first zoom, including
      // from a newer offline save. Retain the response bytes for SHA-256.
      const copy = response.clone?.();
      const data: unknown = await response.json();
      if (obj(obj(data)?.provenance)?.set !== M_V1) return assessContourResponse(data, id, day(), fetchFn, page());
      const pointer = await readPointer(id, fetchFn, page());
      if (!current() || !reviewedRelease(id, pointer)) return FAILED;
      const previous = pointer.previous;
      if (beganInFeet || !pointerSources(id, pointer, data) || (previous != null && obj(obj(previous)?.style)?.contours !== null)) {
        const pins = await refreshedCharts(id, fetchFn, page());
        if (!current() || !copy || !pins || pins === 'invalid') return FAILED;
        const checked = await pinnedContours(copy, pins, overview, false);
        if (!checked) return FAILED;
        reference = pins;
        refreshed = true;
        verified = checked;
        return checkPinned(id, pins, checked, {first: pointer});
      }
      return assessContours(data, id, day(), pointer);
    }
    try {
      const response = saved ? await saved.read(path.slice(path.lastIndexOf('/') + 1))
        : await fetchFn(new URL(path, page()).href, {signal: AbortSignal.timeout(20000)});
      if (response && transientRead(response.status)) retryAt = now() + CONTOUR_RETRY_MS;
      result = await primary(response);
    } catch { result = FAILED; retryAt = now() + CONTOUR_RETRY_MS; }
    if (current()) {
      const entry = {region: id, path, result, retryAt, reference, refreshed, saved,
        verified: result !== 'none' && result.status === 'drawn' ? verified : undefined};
      if (companion && entry.verified) readings.set(entry, companion);
      loaded.value = entry;
    }
  }
  const disposers = [
    // The overview until the camera reaches the detail zoom, then the full contours for the rest of the visit.
    effect(() => {
      const e = engine.value, id = region.value, c = camera.value;
      // A return visit can ask for the same path. Invalidate the old read
      // even when the intervening region is still waiting for its file list.
      if (visit !== id) {
        visit = id; generation++; asked = ''; detailRegion = null; loaded.value = null;
      }
      if (!e || !id || !c) return;
      // RF0850-2: nothing is asked while this region's region.json is loading; the effect runs again once its list is known.
      if (chartFilesPending(id)) { if (loaded.peek()?.region !== id) contourState.value = {status: 'loading', note: NOTES.loading, sources: [], omitted: []}; return; }
      const path = contoursFor(id, c.zoom, detailRegion === id);
      const list = publishedChartFiles.value;
      const offer = list?.region === id ? list : null;
      const reference = offer?.reference;
      if (path === depthContoursURL(id)) detailRegion = id;
      // SC1737-04: a dropped read is asked again once its back-off has passed; the failed note stays until the answer replaces it.
      if (path === asked && offer === requested) {
        const f = loaded.peek();
        if (!f || f.region !== id || f.path !== path || f.retryAt === undefined || now() < f.retryAt) return;
        loaded.value = {...f, retryAt: undefined}; return void load(id, path, reference);
      }
      // A region that publishes none is not asked again for its full form.
      const l = loaded.peek();
      if (l && l.region === id && l.result === 'none' && offer === requested) return;
      if (offer !== requested) {
        generation++; requested = offer;
        const feet = l && readings.get(l)?.verified;
        if (l?.region === id && l.path === path && path === asked && feet && l.verified && !offer?.saved
          && reference && reference !== 'invalid' && l.reference && l.reference !== 'invalid' && sameContourPins(l.reference, reference)
          && l.result !== 'none' && l.result.expires && day() <= l.result.expires && day() <= feet.expires)
          return void recheck(l, reference, feet.doc);
        loaded.value = null;
      }
      // RF0850-2: a file the loaded region.json does not list settles as none, as its 404 would, with no request.
      if (!chartFileListed(id, path.slice(path.lastIndexOf('/') + 1))) { asked = path; loaded.value = {region: id, path, result: 'none'}; return; }
      asked = path;
      if (!loaded.peek() || l?.region !== id) contourState.value = {status: 'loading', note: NOTES.loading, sources: [], omitted: []};
      void load(id, path, reference);
    }),
    // Resolve the reference before the legend and foreground see a re-enabled layer.
    // The primary owns its lifetime. A late completion from another region, form,
    // generation or disabled layer cannot change paint, the legend or a mark.
    effect(() => {
      const e = engine.value, primary = loaded.value, pins = primary?.reference;
      if (!e || !host || !primary || !pins || pins === 'invalid' || primary.region !== region.value ||
          primary.result === 'none' || primary.result.data?.set !== M_V1) return;
      const id = primary.region, overview = primary.path === depthContoursOverviewURL(id);
      const leaf = REFERENCE_FILES[overview ? 1 : 0];
      const expires = primary.result.expires;
      const attempt: Attempt = readings.get(primary) ?? {retryAt: 0};
      readings.set(primary, attempt);
      const read = async (prepare: boolean) => {
        // The primary's pins come from a complete four-file list, possibly
        // newer than the one the tab read at startup.
        if (!primary.refreshed && !chartFileListed(id, leaf)) return null;
        if (attempt.pending) {
          const pending = attempt.pending;
          delete attempt.pending;
          attempt.pinned = await pending;
          // Null is a rejected file. A dropped preparation (undefined)
          // leaves the first on-demand read available, even mid-slide.
          if (attempt.pinned === null) return null;
          if (!attempt.pinned && prepare) throw new Error('Previous chart preparation interrupted');
        }
        attempt.pinned ??= await readFeet(id, pins, overview, prepare, primary.saved);
        if (!attempt.pinned) return null;
        // A dropped eligibility request does not invalidate the digest. Reassess
        // the same bytes against the current pointer before allowing any render.
        const result = await checkPinned(id, pins, attempt.pinned, {mode: prepare ? 'prepare' : undefined, attempt});
        return rememberFeet(attempt, result);
      };
      let warm: ContourAssessment | undefined;
      const documents: ContourCollection[] = [];
      const metres = primary.result.data;
      const discard = () => {
        warm = undefined;
        for (const data of documents.splice(0)) { staged.get(data)?.close(); staged.delete(data); }
      };
      const current = (result: ContourAssessment) => {
        const date = day();
        return !!expires && date <= expires && !!result.expires && date <= result.expires;
      };
      // Removing the foreground can itself leave the map busy, depending on
      // which effect runs first. Only an actual camera move discards at once.
      let moving = false;
      const motion = [e.view.on('movestart', () => { moving = true; }), e.view.on('idle', () => { moving = false; })];
      const toggle = effect(() => {
        if (warm && !current(warm)) discard();
        if (!enabled.value) {
          // No observing the sheet, reads, labels or pick layer while off.
          // Keep only settled transparent strokes for this stationary camera.
          if (!warm || moving || documents.some(data => !staged.get(data)?.settled())) return discard();
          const move = e.view.on('movestart', discard), resize = e.view.on('resize', discard);
          // A move that began before this primary sent no movestart here.
          // While the map is still busy, keep the strokes only after an idle
          // at the same camera.
          let wait: (() => void) | undefined;
          if (e.view.busy()) {
            const at = camera.peek();
            wait = e.view.on('idle', () => { wait?.(); wait = undefined; if (camera.peek() !== at) discard(); });
          }
          return () => { move(); resize(); if (wait) { wait(); discard(); } };
        }
        if (!expires || day() > expires) return;
        let open = true;
        // Put the ordinary strokes back before the idle observer tests the visible opening.
        const finish = e.view.on('idle', () => documents.forEach(data => staged.get(data)?.settle()));
        const stop = watchReference<ContourAssessment>(e, host, [DEPTH_LINE, DEPTH_LINE_INDEX], prepare => {
          attempt.result ??= read(prepare).catch(error => { delete attempt.result; throw error; });
          return attempt.result.then(result => {
            if (open && result?.data && current(result) && !documents.length &&
                (prepare || host.ownerDocument.querySelector('.app-sheet'))) {
              warm = result;
              documents.push(metres, result.data);
              for (const data of documents) staged.set(data, readyStrokes(e, palette, data));
            }
            return result;
          });
        }, result => { previous.value = result ? {primary, result} : null; }, current, now, CONTOUR_RETRY_MS, attempt,
          (form, area) => {
            const data = form === 'metres' ? metres : documents[1];
            return data && staged.get(data)?.covers(area);
          }, warm, (form, area, limit, panels) => {
            const data = form === 'metres' ? metres : documents[1];
            return data && staged.get(data)?.span(area, limit, panels);
          }, (form, area, limit, panels) => {
            const data = form === 'metres' ? metres : documents[1];
            return data && staged.get(data)?.length(area, limit, panels);
          });
        return () => { open = false; finish(); stop(); };
      });
      return () => { toggle(); discard(); for (const off of motion) off(); };
    }),
    effect(() => {
      const l = active.value, id = region.value;
      if (!l || l.region !== id) return;
      // MB-13: with Depth lines off the legend row goes too (no key for lines that are not drawn).
      if (!enabled.value) { contourState.value = IDLE; return; }
      const r = l.result;
      contourState.value = r === 'none' ? {status: 'none', note: NOTES.none, sources: [], omitted: []}
        : {status: r.status, note: r.status === 'drawn' ? omittedNote(r.omitted) : NOTES[r.status], sources: r.sources, omitted: r.omitted,
          ...r.data?.set ? {set: r.data.set} : {}};
    }),
    effect(() => {
      const e = engine.value, l = active.value, id = region.value;
      if (!e) return;
      const data = l && l.region === id && l.result !== 'none' && l.result.status === 'drawn' && enabled.value ? l.result.data : null;
      if (!data) { if (drawn || e !== drawnOn) e.setOverlay(REGISTRY_ID, null); drawn = false; drawnOn = e; return; }
      // No pier vector layer is delivered in this batch, so no pier window qualifies.
      const visible = data.set ? contoursAt(data, tier.value) : data;
      // § 9 draw order: above the water temperature, chlorophyll and swell fields, under the basemap's place labels (the kit's top slot) and the protected areas.
      let hidePrepared: (() => void) | undefined;
      if (!drawn || e !== drawnOn || lastSet !== data.set) {
        // A different set is a different file: install it afresh.
        if (drawn && e === drawnOn) e.setOverlay(REGISTRY_ID, null);
        const overlay = contoursOverlay(palette(), visible);
        hidePrepared = staged.get(data)?.show(e, overlay);
        if (!hidePrepared) e.setOverlay(REGISTRY_ID, overlay, CONTOUR_ORDER);
        lastSet = data.set;
      }
      // A newly mounted foreground has the exact same projection as its
      // prepared strokes. Avoid sending it to the map worker twice.
      if (!hidePrepared) e.setData(DEPTH_CONTOURS_SOURCE, visible as never);
      drawn = true; drawnOn = e;
      if (host?.getBoundingClientRect && data.set === FT_V3) {
        const labels = watchLabelPoints(e, host, visible);
        return () => { hidePrepared?.(); labels(); };
      }
      return hidePrepared;
    }),
    // Diagnostics only (the count is a rendered-feature query): what a click can pick, as MapLibre last drew it.
    effect(() => {
      const e = engine.value;
      stopIdle?.(); stopIdle = null;
      if (e && host && counting) stopIdle = e.view.on('idle', () => { host.dataset.contoursDrawn = String(drawn ? e.rendered(DEPTH_HIT) : 0); });
    }),
  ];
  return {
    destroy() { alive = false; for (const dispose of disposers) dispose(); stopIdle?.(); if (host) delete host.dataset.contoursDrawn; contourState.value = IDLE; },
    pick: {layers: [DEPTH_HIT, DEPTH_UNRESOLVED_FILL] as const, ordered: true, mark: (_layer: string, properties: Record<string, unknown> | null): ChartMark | null => {
      const l = active.peek();
      return enabled.peek() && l && l.region === region.peek() && l.result !== 'none' && l.result.status === 'drawn'
        ? contourMark(properties, l.result.sources, l.result.omitted, l.result.data?.set ? tier.peek() : undefined, l.result.data?.tierSet, l.result.data?.set === M_V1) : null;
    }},
  };
}
