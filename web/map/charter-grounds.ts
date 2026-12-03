// Charter grounds on the Chart (FE-21, docs/plans/front-end/design.md § 9): the
// public part of the Charter fleet rail entry. The region's published charter
// evidence (region.json `assets.charters`, data/charter-grounds.json, the file
// dist/charter-grounds.js draws for v1) as hatched outlines in the --fleet
// (--amber) family, a name at zoom 11 and one mark card per ground.
//
// v1's rules are kept (dist/charter-grounds.js `matchingGrounds` and `draw`):
// broad regional names have no outline; only grounds reported for the target's
// species draw (the layer covers lingcod and rockfish only); the profile's depth
// limit applies to the outline's deepest survey depth; and v1's run-time
// protected-area screen (dist/protected-areas.js `pointAllowed` and
// `geometryAllowed`, the reef marks' screen, web/map/habitat.ts, #489) must be
// ready with the ground's anchor outside and its outline clear of every area.
// The basis sentences are v1's own, copied verbatim. Nothing here infers a
// boat position, a catch or a bite: the outlines are search windows around
// named grounds from published trip records.
//
// Erasable syntax only: tests/test_fleet_public_layers.mjs imports it by type stripping.
import {computed, effect, signal, type ReadonlySignal} from '@preact/signals';
import type * as MapLibre from 'maplibre-gl';
import {closureHits, pointGeometry} from '../../dist/geo-screen.js';
import {matchesTargetSpecies} from '../../dist/target-groups.js';
import type {StringId} from '../i18n.ts';
import {cp} from '../mark-copy.ts';
import {PROFILE_TABLE, withinDepth, type Profile} from '../profile.ts';
import {layers, profile, region, species} from '../state.ts';
import {chartersWithheld} from '../../server/catch-boundary.ts';
import type {ChartMark} from './coastline.ts';
import {cloudLayerIds} from './clouds.ts';
import type {Engine, Overlay} from './engine.ts';
import type {MarkScreen} from './habitat.ts';
import {layerEntry, overlayFeatures, setRailNote, setTerrainLayer} from './layers.ts';
import {MARK_PICK, chartPick, markData, markMetadataFailed, markScreen, screenedAvailability, type OverlayAvailability} from './marks.ts';
import {readPalette, type Palette} from './palette.ts';
import {camera} from './stage.ts';
import {sp, type StatusCopy, type StatusPart} from './status-copy.ts';
import {LABEL_FONT} from './style.ts';
import {paintEdits} from './theme-restyle.ts';

const REGISTRY_ID = 'charter-grounds';
export const GROUNDS_SOURCE = 'charter-grounds';
export const HATCH_SOURCE = 'charter-grounds-hatch';
/** A transparent fill: the click target for a ground's card. */
export const GROUNDS_FILL = 'charter-grounds-fill';
export const GROUNDS_HATCH = 'charter-grounds-hatch';
export const GROUNDS_LINE = 'charter-grounds-line';
export const GROUNDS_LABEL = 'charter-grounds-label';
/** Hatch spacing in degrees of longitude plus latitude: about 200 m. */
export const HATCH_STEP = 0.002;
/** At app z10 the outline gains hatching and a name. */
export const LABEL_MIN_ZOOM = 10;
export const BROAD = 'Broad regional name';
/** Commercial AIS's layers (web/map/commercial-ais.ts): the grounds draw under them. */
export const AIS_HEAT = 'commercial-ais-heat';
export const AIS_LINE = 'commercial-ais-line';
export const AIS_LAYERS = [AIS_HEAT, AIS_LINE] as const;
/** The admin fleet activity layers (web/map/fleet.ts, FE-24), bottom to top: heat, tracks, dashed tracks, events. */
export const ACTIVITY_LAYERS = ['fleet-heat', 'fleet-tracks', 'fleet-tracks-dashed', 'fleet-events'] as const;
/** § 9: fleet layers draw under the cloud frames, the marks, the selection and the coastline. */
export const fleetBefore = (): string[] => [...cloudLayerIds(), MARK_PICK];
/** Commercial AIS draws under the fleet activity layers (§ 9: grounds, AIS, heat, tracks, events). */
export const aisBefore = (): string[] => [...ACTIVITY_LAYERS, ...fleetBefore()];

/** v1's lines (dist/charter-grounds.js) for what is not drawn. */
export const NOTES = {
  none: 'No charter grounds verified for this region',
  failed: 'Reports unavailable · see evidence',
  species: 'Only lingcod and rockfish are supported by this layer.',
  loading: 'Loading charter grounds.',
  filtered: 'Charter grounds · filtered',
  withheld: 'Local charter reports: coming soon',
} as const;
/** SC1352-07: a catalogue id for this module's card and status words (mark.layer.grounds.<key>). */
const gid = (key: string): StringId => `mark.layer.grounds.${key}` as StringId;
/** The catalogue parts of each NOTES line (display only; the English strings above stay what the state holds). */
export const NOTE_COPY: Readonly<Record<keyof typeof NOTES, readonly StatusPart[]>> = {
  none: [sp(gid('status.none'))], failed: [sp(gid('status.failed'))], species: [sp(gid('status.species'))],
  loading: [sp(gid('status.loading'))], filtered: [sp(gid('status.filtered'))], withheld: [sp(gid('status.withheld'))],
};

type Json = Record<string, unknown>;
export interface Ground {
  id: string; label: string; precision: string; location_confidence: string; boundary_note: string; reported_ground: string;
  map_species: string[]; report_count: number; report_dates: string[]; boats: string[]; latest_report: string;
  reports: {species: string[]}[]; latitude: number; longitude: number; geometry: {type: string; coordinates: unknown};
  area_km2: number; depth_ft: [number, number]; survey_year: number; datum: string;
}
export interface Evidence {audit_date: string; grounds: Ground[]}
type Geometry = {type: string; coordinates: unknown};
type Feature = {type: 'Feature'; geometry: Geometry; properties: Json};
export type Collection = {type: 'FeatureCollection'; features: Feature[]};

/** v1's run-time screen for a feature: ready, its anchor outside every area and its outline clear of them (`pointAllowed && geometryAllowed`). */
export function screened(at: {latitude: number; longitude: number}, geometry: unknown, screen: MarkScreen): boolean {
  return screen.status === 'ready' && !closureHits([pointGeometry(at.longitude, at.latitude), geometry], screen.boundaries).length;
}

/** The grounds that draw for `target` and `profile` under `screen` (v1's `matchingGrounds` with its area and search filters left to the Fleet view). */
export function shownGrounds(evidence: Evidence | null, target: string, p: Profile, screen: MarkScreen): Ground[] {
  return (evidence?.grounds ?? []).filter(g => g.precision !== BROAD && g.map_species.some(id => matchesTargetSpecies(id, target)) &&
    g.reports.some(r => r.species.some(id => matchesTargetSpecies(id, target))) && withinDepth(p, g.depth_ft[1]) && screened(g, g.geometry, screen));
}

const position = (p: unknown): boolean => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
const ringOk = (r: unknown): boolean => Array.isArray(r) && r.length >= 4 && r.every(position);
const polygonOk = (c: unknown): boolean => Array.isArray(c) && c.length > 0 && c.every(ringOk);
/** A ground's outline must be a Polygon or MultiPolygon with real coordinates: the hatching and the screen read them directly, so a shell is a failed file. */
export const groundGeometryOk = (g: unknown): boolean => {
  const {type, coordinates} = (g ?? {}) as Partial<Geometry>;
  return type === 'Polygon' ? polygonOk(coordinates) : type === 'MultiPolygon' && Array.isArray(coordinates) && coordinates.length > 0 && coordinates.every(polygonOk);
};

const rings = (g: Geometry): number[][][] => g.type === 'Polygon' ? g.coordinates as number[][][] : g.type === 'MultiPolygon' ? (g.coordinates as number[][][][]).flat() : [];

/**
 * Diagonal hatch lines clipped to a polygon (even-odd across all its rings, so holes stay open): the lines
 * lon + lat = c every `step`, cut where they cross the outline. MapLibre has no hatch fill without an image.
 */
export function hatchLines(geometry: Geometry, step = HATCH_STEP): number[][][] {
  const edges = rings(geometry).flatMap(r => r.slice(1).map((q, i) => [r[i]!, q] as const));
  if (!edges.length) return [];
  const sums = edges.flatMap(([p]) => [p[0]! + p[1]!]);
  const lines: number[][][] = [];
  const low = Math.min(...sums), high = Math.max(...sums);
  for (let k = Math.floor(low / step) + 1; k * step < high; k++) {
    const c = k * step;
    const cuts: number[][] = [];
    for (const [p, q] of edges) {
      const a = p[0]! + p[1]! - c, b = q[0]! + q[1]! - c;
      if ((a > 0) === (b > 0)) continue;
      const t = a / (a - b);
      cuts.push([p[0]! + t * (q[0]! - p[0]!), p[1]! + t * (q[1]! - p[1]!)]);
    }
    cuts.sort((x, y) => x[0]! - y[0]!);
    for (let i = 0; i + 1 < cuts.length; i += 2) lines.push([cuts[i]!, cuts[i + 1]!]);
  }
  return lines;
}

/** The outline source shared by the Chart and the terrain drape. */
function groundOutlines(grounds: readonly Ground[]): Collection {
  return {type: 'FeatureCollection', features: grounds.map(g => ({type: 'Feature', geometry: g.geometry, properties: {id: g.id, label: g.label}}))};
}

/** The outlines and their hatching, as the two Chart GeoJSON sources. */
export function groundCollections(grounds: readonly Ground[], zoom?: number): {outlines: Collection; hatch: Collection} {
  return {
    outlines: groundOutlines(grounds),
    hatch: {type: 'FeatureCollection', features: grounds.map(g => {
      // Convert the 16 px perpendicular gap into lon+lat degrees at the ground's
      // latitude in Web Mercator. Only the integer zoom bucket changes the mesh.
      const step = zoom === undefined ? HATCH_STEP : 16 * 360 / (256 * 2 ** zoom) * Math.hypot(1, Math.cos(g.latitude * Math.PI / 180));
      return {type: 'Feature', geometry: {type: 'MultiLineString', coordinates: hatchLines(g.geometry, step)}, properties: {id: g.id}};
    })},
  };
}

function groundsLayers(p: Palette): MapLibre.LayerSpecification[] {
  return [
    {id: GROUNDS_FILL, type: 'fill', source: GROUNDS_SOURCE, paint: {'fill-color': p.amber, 'fill-opacity': 0}},
    {id: GROUNDS_HATCH, type: 'line', source: HATCH_SOURCE, minzoom: LABEL_MIN_ZOOM - 1,
      paint: {'line-color': p.amber, 'line-width': 1.2, 'line-opacity': 0.4}},
    {id: GROUNDS_LINE, type: 'line', source: GROUNDS_SOURCE, layout: {'line-join': 'round'}, paint: {'line-color': p.amber, 'line-width': 2, 'line-dasharray': [4, 2]}},
    {id: GROUNDS_LABEL, type: 'symbol', source: GROUNDS_SOURCE, minzoom: LABEL_MIN_ZOOM - 1,
      layout: {'text-field': ['concat', ['get', 'label'], ' charter area'], 'text-font': [LABEL_FONT], 'text-size': 12, 'text-max-width': 8},
      paint: {'text-color': p.amber, 'text-halo-color': p.bg, 'text-halo-width': 1.2}},
  ];
}

/** The sources and layers: a transparent pick fill, the hatch, a dashed outline and the name, in the --fleet colour. */
export function groundsOverlay(p: Palette, data: {outlines: Collection; hatch: Collection}): Overlay {
  return {
    sources: {[GROUNDS_SOURCE]: {type: 'geojson', data: data.outlines} as MapLibre.SourceSpecification, [HATCH_SOURCE]: {type: 'geojson', data: data.hatch} as MapLibre.SourceSpecification},
    layers: groundsLayers(p),
    themePaint: palette => paintEdits(groundsLayers(palette)),
  };
}

const date = (s: string): string => new Date(`${s}T12:00:00Z`).toLocaleDateString('en-US', {month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC'});
/** The same date-only (UTC) form in Spanish; the English text when the date is not one, so no date is invented. */
const esDate = (s: string): string => {
  const at = new Date(`${s}T12:00:00Z`);
  return Number.isNaN(+at) ? date(s) : new Intl.DateTimeFormat('es', {month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC'}).format(at);
};

/**
 * The mark card for a ground: v1's card lines (dist/charter-grounds.js `select`), without boat names or report links.
 * The depths are the survey raster's nominal values: the published file says its datum is unverified, so no datum is named here.
 */
export function groundMark(g: Ground, evidence: Evidence): ChartMark {
  const trips = g.report_count === 1 ? cp(gid('tripsOne')) : cp(gid('trips'), {n: g.report_count}), boats = g.boats.length === 1 ? cp(gid('boat.one')) : cp(gid('boat.many'), {n: g.boats.length});
  return {
    id: `charter:${g.id}`, name: g.label, kind: `Charter-reported ground · ${g.precision}`,
    reading: `${g.report_count} reported trips · ${g.boats.length} boat${g.boats.length === 1 ? '' : 's'} · latest report ${date(g.latest_report)}. Outline survey depths ${g.depth_ft.join('–')} ft (nominal, ${g.survey_year} survey)`,
    source: `Published trip reports · research checked ${date(evidence.audit_date)}`,
    basis: `${layerEntry(REGISTRY_ID).basis} Reported area, exact stops unknown. Captains named “${g.reported_ground}”; they did not publish GPS positions or fishing depths. `
      + `Location precision: ${g.location_confidence}. Report counts are not catch rates or a popularity ranking. ${g.boundary_note}`,
    // SC1352-07: Spanish wording, resolved by the card; the published label, precision, confidence, ground and boundary note stay as published.
    copy: {
      kind: [cp(gid('kind'), {precision: g.precision})],
      reading: [cp(gid('reading'), {trips, boats, date: esDate(g.latest_report), range: g.depth_ft.join('–'), year: g.survey_year})],
      source: [cp(gid('source'), {date: esDate(evidence.audit_date)})],
      basis: [cp(gid('basis'), {basis: cp('layer.charter-grounds.basis'), ground: g.reported_ground, confidence: g.location_confidence, note: g.boundary_note})],
    },
  };
}

export interface GroundsState {readonly drawn: number; readonly note: string; readonly audit: string | null; readonly copy?: StatusCopy}
/** What the Fleet entry's legend row shows for the grounds. */
export const groundsState = signal<GroundsState>({drawn: 0, note: '', audit: null});
const groundsCheck = signal<OverlayAvailability | null>(null);
export const groundsAvailability: ReadonlySignal<OverlayAvailability | null> = groundsCheck;

export interface FleetLayerOptions {engine: ReadonlySignal<Engine | null>; fetchFn?: typeof fetch; page?: () => string; palette?: () => Palette}

/** Load a region asset once per path; null when it fails. A dropped read (throw or timeout, before or after the headers; 429, 5xx) is asked
 *  again on the next call; a 404, other refusal, malformed JSON or invalid file stays remembered. */
export function assetLoader<T>(fetchFn: typeof fetch, page: () => string, valid: (d: unknown) => boolean) {
  const cache = new Map<string, Promise<T | null>>();
  return (path: string): Promise<T | null> => {
    let p = cache.get(path), retry = false;
    if (!p) cache.set(path, p = Promise.resolve().then(() => fetchFn(new URL(path, page()).href, {signal: AbortSignal.timeout(15000)}))
      .then(r => r.ok ? r.json().catch((e: unknown) => (retry = !(e instanceof SyntaxError), null)) : (retry = r.status === 429 || (r.status >= 500 && r.status < 600), null), () => (retry = true, null))
      .then(d => valid(d) ? d as T : null, () => null)
      .then(d => { if (retry && cache.get(path) === p) cache.delete(path); return d; }));
    return p;
  };
}

/** Draws the grounds while the Fleet entry is on; created with the Chart (web/map/chart.ts `layers`).
 *  `withheld` names grounds files that are internal-only (default: the catch boundary's list); tests of drawing pass none. */
export function createCharterGrounds({engine, fetchFn = (...a) => fetch(...a), page = () => location.href, palette = () => readPalette(),
  withheld: isWithheld = chartersWithheld}: FleetLayerOptions & {withheld?: (path: unknown) => boolean}) {
  const load = assetLoader<Evidence>(fetchFn, page, d => Array.isArray((d as Evidence | null)?.grounds) && (d as Evidence).grounds.every(g =>
    typeof g?.id === 'string' && Number.isFinite(g.latitude) && Number.isFinite(g.longitude) && Array.isArray(g.depth_ft)
    && Array.isArray(g.map_species) && Array.isArray(g.reports) && g.reports.every(r => Array.isArray(r?.species)) && groundGeometryOk(g.geometry)));
  const loaded = signal<{binding: NonNullable<typeof markData.value>; data: Evidence | null} | null>(null);
  const on = computed(() => layers.value.includes('fleet'));
  const binding = computed(() => { const m = markData.value; return m?.region.id === region.value ? m : null; });
  // A withheld grounds file (internal-only catch rows) is never fetched; the note says local reports are coming.
  const named = computed(() => binding.value ? binding.value.region.assets?.charters ?? '' : null);
  const withheld = computed(() => isWithheld(named.value));
  const path = computed(() => withheld.value ? '' : named.value);
  const evidence = computed(() => { const e = loaded.value; return e?.binding === binding.value ? e : null; });
  const target = computed(() => species.value ?? PROFILE_TABLE[profile.value].defaultTarget);
  const shown = computed(() => {
    const e = evidence.value;
    return e?.data ? shownGrounds(e.data, target.value, profile.value, markScreen.value) : [];
  });
  const hatchZoom = computed(() => {
    const view = camera.value;
    return view ? Math.max(LABEL_MIN_ZOOM, Math.min(17, Math.round(view.zoom))) : undefined;
  });
  let sentGrounds: Ground[] | null = null;
  let drawn = false, drawnOn: Engine | null = null;
  const disposers = [
    effect(() => {
      const p = path.value, b = binding.value;
      if (!on.value || !p || !b || evidence.peek()?.data) return;
      let current = true;
      void load(p).then(data => { if (current) loaded.value = {binding: b, data}; });
      return () => { current = false; };
    }),
    effect(() => {
      const p = path.value, e = evidence.value, list = shown.value, ready = !!e;
      const supported = ['lingcod', 'rockfish'].some(s => matchesTargetSpecies(s, target.value)), screen = markScreen.value;
      groundsCheck.value = p === null ? (markMetadataFailed.value ? 'failed' : null) : !p ? 'no-product'
        : !e ? null : !e.data ? 'failed' : screenedAvailability(e.data.grounds.length, list.length, screen);
      const key: keyof typeof NOTES | 'screen' | '' = !on.value ? '' : p === null ? 'loading' : !p ? (withheld.value ? 'withheld' : 'none') : !ready ? 'loading' : !e.data ? 'failed'
        : !supported ? 'species' : screen.status !== 'ready' ? 'screen' : list.length ? '' : 'filtered';
      const note = key === '' ? '' : key === 'screen' ? screen.note : NOTES[key];
      // SC1352-07: the same line as catalogue parts (a borrowed screen note keeps the screen's own parts, or none).
      const noteCopy = key === '' ? undefined : key === 'screen' ? screen.noteCopy as readonly StatusPart[] | undefined : NOTE_COPY[key];
      const count = list.length === 1 ? sp(gid('status.count.one'), {n: 1}) : sp(gid('status.count.many'), {n: list.length});
      groundsState.value = {drawn: on.value ? list.length : 0, note, audit: ready && e.data ? e.data.audit_date : null, ...(noteCopy ? {copy: {note: noteCopy}} : {})};
      setRailNote('fleet', on.value && list.length ? `${list.length} charter ground${list.length === 1 ? '' : 's'}` : note, on.value && list.length ? [count] : noteCopy);
    }),
    effect(() => {
      const e = engine.value, list = on.value ? shown.value : [];
      if (!e) return;
      if (!list.length) { if (drawn || e !== drawnOn) e.setOverlay(REGISTRY_ID, null); drawn = false; drawnOn = e; return; }
      const data = groundCollections(list, hatchZoom.value);
      // § 9 draw order: above the seafloor, under commercial AIS, the cloud frames and the marks.
      const install = !drawn || e !== drawnOn;
      if (install) e.setOverlay(REGISTRY_ID, groundsOverlay(palette(), data), [...AIS_LAYERS, ...aisBefore()]);
      if (install || list !== sentGrounds) e.setData(GROUNDS_SOURCE, data.outlines);
      e.setData(HATCH_SOURCE, data.hatch);
      drawn = true; drawnOn = e; sentGrounds = list;
    }),
    // FE-82: the same grounds drape on the terrain (outline and a faint fill; the drape has no hatch); a pick opens the ground's card.
    effect(() => {
      const list = on.value ? shown.value : [];
      setTerrainLayer(REGISTRY_ID, list.length ? {features: overlayFeatures(groundOutlines(list).features, f => f.properties.id as string),
        pick: id => { const mark = groundPick(id); return mark && chartPick(null, null, mark); }} : null);
    }),
  ];
  const groundPick = (id: unknown): ChartMark | null => {
    const e = evidence.peek(), g = shown.peek().find(x => x.id === id);
    return g && e?.data ? groundMark(g, e.data) : null;
  };
  return {
    destroy() { for (const dispose of disposers) dispose(); groundsCheck.value = null; setTerrainLayer(REGISTRY_ID, null); groundsState.value = {drawn: 0, note: '', audit: null}; setRailNote('fleet', ''); },
    pick: {layers: [GROUNDS_FILL] as const, ordered: true, mark: (_layer: string, properties: Record<string, unknown> | null): ChartMark | null => groundPick(properties?.id)},
  };
}
