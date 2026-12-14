// MapLibre init for the Chart presentation (FE-11, docs/plans/front-end/design.md
// § 3, § 3A.2): the PMTiles protocol and the worker URL registered once, a
// north-up map (no rotation or pitch by any gesture or key; only the first-view
// flyover, #646, tilts and turns it and always returns it north up and flat), a nautical scale,
// zoom buttons, the one "Sources" link (G 2026-11-18: no source text on the map), resize with its host, and error
// routing: a failing source marks only the registry layer that owns it
// (web/map/layers.ts), so one broken feed never blanks the chart.
//
// The library is passed in (web/map/maplibre.js loads it by dynamic import), so
// this file never imports MapLibre at run time and tests/test_map_layers.mjs
// drives it with a fake map. Erasable syntax only.
import type * as MapLibre from 'maplibre-gl';
import {FRAME_PROTOCOL, frameProtocol} from './frames.ts';
import {t, type Language} from '../i18n.ts';
import {sourceLayer} from './layers.ts';
import type {FieldTexture} from './field.ts';
import type {ArchiveReader} from './seafloor.ts';
import {BASEMAP_SOURCE, PARK_MIN_ZOOM} from './style.ts';
import {lineLength, lineSpan, MAX_PROJECTED_VERTICES, type ScreenCover} from './contour-label-points.ts';
import {readPalette} from './palette.ts';
import {basemapThemePaint, restyle, type Provider, type Restylable} from './theme-restyle.ts';

/** What web/map/maplibre.js provides: the ESM build, its worker's URL, the PMTiles protocol and its archive reader. */
export interface MapLibraryModule {
  readonly lib: Pick<typeof MapLibre, 'Map' | 'NavigationControl' | 'ScaleControl' | 'setWorkerUrl' | 'addProtocol'>;
  readonly workerUrl: string;
  readonly Protocol: new () => {tile: MapLibre.AddProtocolAction};
  /** Reads archives the Chart decodes itself (the seafloor publication, web/map/seafloor.ts). */
  readonly PMTiles: new (url: string) => ArchiveReader;
}

/** A camera in the `?view=` convention (web/map/stage.ts): 256 px web-map zoom, as v1's chart writes it. */
export interface EngineCamera {readonly latitude: number; readonly longitude: number; readonly zoom: number}
/** MapLibre's zoom uses 512 px tiles: its zoom z shows what a 256 px web map shows at z + 1. */
export const ZOOM_OFFSET = 1;
/** RF2205-5: how long a click waits for a double-tap zoom before it picks (MapLibre's tap interval is 500 ms). */
export const PICK_SETTLE_MS = 550;
/** The span-to-zoom rule's range (stage.ts zoomForSpan), in `?view=` zoom. */
export const VIEW_ZOOM = {min: 7, max: 18} as const;

export interface EngineOptions {
  host: HTMLElement;
  style: MapLibre.StyleSpecification;
  camera: EngineCamera;
  /** After every settled move, in `?view=` zoom. */
  onMove(camera: EngineCamera): void;
  /** A source error, routed to the registry layer that owns the source. */
  onLayerError(layer: string, error: unknown): void;
  /** A loaded tile from the same source and context in which its request began. */
  onSourceTileLoaded?(sourceId: string): void;
  /** Changes invalidate pending tile recovery (for example, on a region change). */
  sourceContext?(): unknown;
  /** RF2205-5: a delayed pick is dropped unless this still returns the identity it had at the click (separate from sourceContext, so gesture state never resets tile recovery). Null means picking is closed: it never accepts a pick, even when null at both the click and the dispatch. */
  pickContext?(): unknown;
  /** A click: the first feature under it in `pickLayers`, or null for empty water, and where it fell. */
  onPick?(layer: string | null, properties: Record<string, unknown> | null, at: {lon: number; lat: number} | null): void;
  pickLayers?: readonly string[];
  /** Run-time layers asked before `pickLayers` (FE-27's nearshore rings, which draw under the protected areas); read at each click. */
  pickFirst?: () => readonly string[];
  /** The map has settled and drawn every tile in view (MapLibre `idle`). */
  onIdle?(): void;
  /** A still backdrop (the landing's night map, FE-25): no gesture, key, control or label fade; no corner link either: the page carries the footer's Sources link. */
  still?: boolean;
  /** SC2052-04: the page's ready language for the map's own words (Sources link, zoom buttons, canvas name); read once at creation, English when absent. */
  language?: Language | string;
}

/** One leg of the flyover (#646, web/map/flyover.ts): the tilt and turn to reach, in degrees, over `duration` milliseconds. */
export interface FlyLeg {readonly pitch: number; readonly bearing: number; readonly duration: number}
/** Input that stops a flyover: the visitor took the map. */
export const FLY_STOPPERS = ['pointerdown', 'touchstart', 'wheel', 'keydown'] as const;

/** What a GeoJSON source accepts: a URL or GeoJSON. */
export type SourceData = Parameters<MapLibre.GeoJSONSource['setData']>[0];

/** What a canvas overlay (web/map/currents.ts, FE-15) reads from the map; the Chart stays north up. */
export interface MapView {
  /** The map's canvas container: an overlay canvas added here sits above the map and under its controls. */
  container(): HTMLElement;
  /** The map's size in CSS pixels. */
  size(): {width: number; height: number};
  project(lon: number, lat: number): {x: number; y: number};
  unproject(x: number, y: number): {lon: number; lat: number};
  /** True while the camera moves, or before every tile in view has loaded (the next `idle` settles it). */
  busy(): boolean;
  /** The basemap's land polygons in the loaded tiles, as [lon, lat] rings, for clipping an overlay. */
  land(): number[][][];
  /** `idle`: the map has settled and drawn every tile in view. */
  on(type: 'movestart' | 'idle' | 'resize', listener: () => void): () => void;
}

/** A registry layer's sources and MapLibre layers added after the style (FE-22's cloud frames). */
export interface Overlay extends Provider {
  readonly sources: Readonly<Record<string, MapLibre.SourceSpecification>>;
  readonly layers: readonly MapLibre.LayerSpecification[];
  /** For an immediate line handoff, apply the supplied opacity even on retained layers without a theme observer. */
  readonly syncLineOpacity?: boolean;
  readonly pattern?: {readonly id: string; readonly image: ImageData; readonly pixelRatio: number};
  readonly control?: HTMLElement;
  /** Open-water fallback, after the existing Chart pick and its waypoint handling. */
  readonly inspect?: {readonly layer: string; readonly alongside?: string; show(properties: Record<string, unknown>): void};
  /** RF1935-3: the first source error removes this overlay's layers and sources and is reported once; nothing re-adds the same object. */
  readonly stopOnError?: boolean;
}

export interface Engine {
  /** Flush pending paint after an immediate change outside MapLibre's frame. */
  redraw?(): void;
  setCamera(camera: EngineCamera): void;
  /** Show or hide a style layer; before the style has loaded, the latest call per layer waits for it. */
  setVisible(layerId: string, visible: boolean): void;
  /** Replace a GeoJSON source's data; before the style has loaded, the latest data per source waits for it. */
  setData(sourceId: string, data: SourceData): void;
  /** Viewport query count. Within an opening, exclude collapsed line fragments that cannot paint. */
  rendered(layerId: string, within?: Opening): number;
  /** Greatest width or height of any continuous visible run in this opening, capped at limit CSS pixels. */
  strokeSpan?(layers: string[], within: Opening, limit: number, panels: readonly ScreenCover[]): number | undefined;
  /** Total visible line length in this opening outside the panels, capped at limit CSS pixels. */
  strokeLength?(layers: string[], within: Opening, limit: number, panels: readonly ScreenCover[]): number | undefined;
  /** Unique scalar values of this property from features intersecting the rendered viewport. */
  renderedValues(layerId: string, property: string): ReadonlySet<string>;
  readonly view: MapView;
  /**
   * Draw registry layer `layer`'s overlay under map layer `before`, or under the first drawn layer of
   * a list (on top when none is); null removes it. Ids already drawn stay as they are, tiles included;
   * ids no longer listed are removed. Errors on its sources mark `layer` unavailable. Before the style
   * has loaded, the latest overlay per layer waits for it.
   */
  setOverlay(layer: string, overlay: Overlay | null, before?: string | readonly string[]): void;
  /** A raster layer's opacity (FE-22 shows one cloud frame at a time; the others keep loading); before the style has loaded, the latest call per layer waits for it. */
  setRasterOpacity(layerId: string, opacity: number): void;
  /**
   * Replace an overlay's image source with `texture` and its corners (FE-16's water temperature): the
   * pixels go straight to MapLibre, with no request. Before the style has loaded, the latest per source waits for it.
   */
  setImage(sourceId: string, texture: FieldTexture): void;
  /**
   * Fly `legs` in order around the current centre and zoom (#646), then call `done(true)`. Any input on the
   * host, setCamera, stopFlyover or destroy stops it early (`done(false)`); either way the Chart ends north up
   * and flat, with gestures still unable to tilt or turn it.
   */
  flyover(legs: readonly FlyLeg[], done?: (finished: boolean) => void): void;
  stopFlyover(): void;
  /** MapLibre's padding (RF0905-1: the phone's open band); the centre stays put. A library without setPadding ignores it. */
  setPadding(p: {top: number; bottom: number; left: number; right: number}): void;
  destroy(): void;
}

const prepared = new WeakSet<object>();
/** Reuse the exact same vector tile and PMTiles fetch/cache for the derived layer. */
export function basemapProtocol(tile: MapLibre.AddProtocolAction): MapLibre.AddProtocolAction {
  return async (request, controller) => {
    const reply = await tile(request, controller);
    const xyz = /\/feeds\/tiles\/basemap\/[A-Za-z0-9._-]+\.pmtiles\/(\d+)\/\d+\/\d+$/.exec(request.url);
    if (request.type === 'json' || !xyz || Number(xyz[1]) < PARK_MIN_ZOOM || !(reply.data instanceof Uint8Array) || !reply.data.length) return reply;
    try {
      const {addDryParks} = await import('./dry-parks.js');
      controller.signal.throwIfAborted();
      return {...reply, data: addDryParks(reply.data)};
    } catch {
      // A cosmetic derivation must not disable the base or put raw parks back above the relief.
      controller.signal.throwIfAborted();
      return reply;
    }
  };
}

/** Registers the worker URL, the pmtiles:// and the Clouds frame protocols once per library instance. */
export function prepareLibrary(module: MapLibraryModule): void {
  if (prepared.has(module.lib)) return;
  module.lib.setWorkerUrl(module.workerUrl);
  module.lib.addProtocol('pmtiles', basemapProtocol(new module.Protocol().tile));
  module.lib.addProtocol(FRAME_PROTOCOL, frameProtocol());
  prepared.add(module.lib);
}

/** Where the map's one Sources link goes: the generated list of every data source (dist/sources.html, scripts/build_sources_register.py). */
export const SOURCES_HREF = '/sources#data-sources';

/**
 * The map's only source-related chrome (MAP-SOURCES-PAGE-1, G 2026-11-18): a small link to the Sources page.
 * It replaces MapLibre's attribution control, so no source, survey or credit text is drawn on the map;
 * the sources themselves are listed on /sources. It is a plain control object so MapLibre owns its place in the corner.
 */
export class SourcesLinkControl {
  private container: HTMLElement | null = null;
  /** `lang` is the page's ready language (SC2052-04): the label is the footer's own `brief.sources`; the destination and the page stay as they are. */
  private readonly lang: Language | string;
  constructor(lang: Language | string = 'en') { this.lang = lang; }
  onAdd(): HTMLElement {
    const div = document.createElement('div'), link = document.createElement('a');
    div.className = 'maplibregl-ctrl map-sources-link';
    link.href = SOURCES_HREF; link.textContent = t('brief.sources', this.lang); link.setAttribute('data-sources-link', '');
    div.append(link);
    return this.container = div;
  }
  onRemove(): void { this.container?.remove(); this.container = null; }
}

/** The Map constructor's options: north up, no pitch, `?view=` zoom range, the stage's own accessible name; a still map takes no input. `lang` (SC2052-04) words the canvas name and the zoom buttons' title and aria-label, which MapLibre's NavigationControl reads from this locale. */
export function mapOptions(host: HTMLElement, style: MapLibre.StyleSpecification, camera: EngineCamera, still = false, lang: Language | string = 'en'): MapLibre.MapOptions {
  return {
    ...still ? {interactive: false, fadeDuration: 0} : {},
    container: host, style,
    center: [camera.longitude, camera.latitude], zoom: camera.zoom - ZOOM_OFFSET,
    minZoom: VIEW_ZOOM.min - ZOOM_OFFSET, maxZoom: VIEW_ZOOM.max - ZOOM_OFFSET,
    dragRotate: false, pitchWithRotate: false, touchPitch: false, rollEnabled: false, maxPitch: 0,
    // The host follows its own size (a ResizeObserver), including when the stage shows it again.
    trackResize: false, attributionControl: false, renderWorldCopies: false,
    locale: {'Map.Title': t('stage.chart', lang), 'NavigationControl.ZoomIn': t('stage.zoomIn', lang), 'NavigationControl.ZoomOut': t('stage.zoomOut', lang)},
  };
}

// Tile quantization can put every vertex of a short contour at the same point.
// The rendered-feature query still finds it. A closed loop with intermediate
// vertices can paint, and separate collapsed parts must not form a new line.
function hasSpan(line: number[][]): boolean {
  const first = line[0];
  return !!first && line.some(([x, y]) => x !== first[0] || y !== first[1]);
}

type Opening = [[number, number], [number, number]];
type Pixel = {x: number; y: number};

// A contour has round caps and joins. If its centreline misses the rectangle,
// the closest pair includes either a segment endpoint or a rectangle corner.
function reaches(a: Pixel, b: Pixel, [[left, top], [right, bottom]]: Opening, radius: number): boolean {
  const dx = b.x - a.x, dy = b.y - a.y, length2 = dx * dx + dy * dy;
  if (!length2) return false;
  const xGap = Math.max(left - Math.max(a.x, b.x), Math.min(a.x, b.x) - right);
  const yGap = Math.max(top - Math.max(a.y, b.y), Math.min(a.y, b.y) - bottom);
  if (xGap > radius || yGap > radius) return false;
  const touches = ({x, y}: Pixel) => Math.hypot(Math.max(0, left - x, x - right), Math.max(0, top - y, y - bottom)) <= radius;
  if (touches(a) || touches(b)) return true;
  let lo = Infinity, hi = -Infinity;
  for (const x of [left, right]) for (const y of [top, bottom]) {
    const cross = dx * (y - a.y) - dy * (x - a.x);
    lo = Math.min(lo, cross); hi = Math.max(hi, cross);
    const along = dx * (x - a.x) + dy * (y - a.y);
    if (along >= 0 && along <= length2 && cross * cross <= radius * radius * length2) return true;
  }
  // Overlap on both screen axes and on the normal to the segment.
  return xGap <= 0 && yGap <= 0 && lo <= 0 && hi >= 0;
}

export function createEngine(module: MapLibraryModule, options: EngineOptions): Engine {
  prepareLibrary(module);
  const {lib} = module, {host} = options;
  const lang = options.language ?? 'en';
  const map = new lib.Map(mapOptions(host, options.style, options.camera, options.still, lang));
  map.keyboard.disableRotation();
  map.touchZoomRotate.disableRotation();
  if (!options.still) {
    map.addControl(new lib.NavigationControl({showCompass: false}), 'bottom-right');
    map.addControl(new lib.ScaleControl({unit: 'nautical', maxWidth: 120}), 'bottom-right');
    map.addControl(new SourcesLinkControl(lang), 'bottom-right');
  }

  // The overlays drawn now, by registry layer (FE-22), so their source errors route to that layer.
  const overlays = new Map<string, Overlay>();
  const patternIds = new Map<string, readonly string[]>();
  const controls = new Map<string, MapLibre.IControl>();
  function removeControl(layer: string): void {
    const control = controls.get(layer);
    if (control) { map.removeControl(control); controls.delete(layer); }
  }
  const overlayOf = (sourceId: string | undefined): string | null =>
    sourceId === undefined ? null : [...overlays].find(([, o]) => sourceId in o.sources)?.[0] ?? null;

  // RF1935-3: overlays that failed (stopOnError) are detached for good; their source ids stay known so late errors are dropped.
  const failed = new WeakSet<Overlay>();
  const retired = new Set<string>();
  let destroyed = false;
  // Declared below with the other overlay helpers; hoisted function so the error handler can use it.
  function retire(layer: string, overlay: Overlay): void {
    failed.add(overlay);
    for (const l of overlay.layers) if (map.getLayer(l.id)) map.removeLayer(l.id);
    for (const id of Object.keys(overlay.sources)) { if (map.getSource(id)) map.removeSource(id); retired.add(id); }
    removePatterns(layer);
    removeControl(layer);
    overlays.delete(layer);
  }

  map.on('error', (event: MapLibre.ErrorEvent & {sourceId?: string}) => {
    if (destroyed) return;
    const own = overlayOf(event.sourceId);
    if (own === null && event.sourceId !== undefined && retired.has(event.sourceId)) return;
    const stop = own === null ? undefined : overlays.get(own);
    if (own !== null && stop?.stopOnError) { retire(own, stop); options.onLayerError(own, event.error); return; }
    const layer = own ?? sourceLayer(event.sourceId);
    if (layer) options.onLayerError(layer, event.error);
    else console.error('Chart error', event.error);
  });
  // Metadata, idle and errored tiles are not recovery. Keep the request's actual
  // source object and context so late events cannot recover a replacement view.
  const tileRequests = new WeakMap<object, {id: string; source: unknown; context: unknown}>();
  map.on('sourcedataloading', event => {
    if (!options.onSourceTileLoaded || !event.tile || typeof event.tile !== 'object') return;
    const source = map.getSource(event.sourceId);
    if (source) tileRequests.set(event.tile, {id: event.sourceId, source, context: options.sourceContext?.()});
  });
  map.on('sourcedata', event => {
    if (!event.tile || typeof event.tile !== 'object') return;
    const request = tileRequests.get(event.tile);
    tileRequests.delete(event.tile);
    if (request && event.tile.state === 'loaded' && request.id === event.sourceId &&
        request.source === map.getSource(event.sourceId) && request.context === options.sourceContext?.()) {
      options.onSourceTileLoaded?.(event.sourceId);
    }
  });
  map.on('moveend', () => {
    const c = map.getCenter();
    options.onMove({latitude: c.lat, longitude: c.lng, zoom: map.getZoom() + ZOOM_OFFSET});
  });
  // RF2205-5: a click settles for PICK_SETTLE_MS before it picks, so a double-tap zoom never selects the mark under the finger.
  // dblclick, zoomstart and movestart (native touch zoom may fire no dblclick) drop the pending pick; clicks during a camera gesture are ignored until moveend.
  let cancelPick = (): void => {};
  let moving = false;
  if (options.onPick) {
    const pick = options.onPick;
    let timer: ReturnType<typeof setTimeout> | undefined;
    cancelPick = () => { clearTimeout(timer); timer = undefined; };
    const gestureStart = (): void => { moving = true; cancelPick(); };
    map.on('dblclick', cancelPick);
    map.on('zoomstart', gestureStart);
    map.on('movestart', gestureStart);
    map.on('moveend', () => { moving = false; });
    map.on('click', (event: MapLibre.MapMouseEvent) => {
      cancelPick();
      if (moving || destroyed) return;
      const query = (ids: readonly string[]) => { const layers = ids.filter(id => map.getLayer(id)); return layers.length ? map.queryRenderedFeatures(event.point, {layers})[0] : undefined; };
      const feature = query(options.pickFirst?.() ?? []) ?? query(options.pickLayers ?? []);
      const layer = feature?.layer.id ?? null, properties = feature ? feature.properties as Record<string, unknown> : null;
      let inspect: (() => void) | undefined;
      for (const [owner, {inspect: candidate}] of overlays) {
        if (feature && candidate?.alongside !== layer) continue;
        const hit = candidate && query([candidate.layer]);
        if (hit) {
          inspect = () => { if (overlays.get(owner)?.inspect === candidate) candidate.show(hit.properties); };
          break;
        }
      }
      const at = event.lngLat ? {lon: event.lngLat.lng, lat: event.lngLat.lat} : null;
      // A pickContext that answers null means picking is closed (Chart hidden, or not the shown view): it never accepts a pick, at the click or at dispatch.
      const gated = !!options.pickContext, context = options.pickContext?.();
      if (gated && context === null) return;
      timer = setTimeout(() => {
        timer = undefined;
        const now = options.pickContext?.();
        if (destroyed || moving || (gated && now === null) || now !== context) return;
        pick(layer, properties, at);
        if (inspect && options.pickContext?.() === context) inspect();
      }, PICK_SETTLE_MS);
    });
  }
  if (options.onIdle) map.on('idle', options.onIdle);
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => map.resize()) : null;
  resize?.observe(host);
  // The style gate (FE-14), this file's one deferral: a style's layers and sources exist only
  // once MapLibre fires `style.load`. Until then setVisible keeps the latest visibility per
  // layer, setData the latest data per source, setOverlay the latest overlay per registry layer
  // (MapLibre refuses run-time sources and layers earlier), setRasterOpacity the latest
  // opacity per layer and setImage the latest texture per image source; all apply once when it
  // fires, overlays first so the others find their layers and sources. Afterwards (or for a
  // layer or source that already exists) every call applies at once. Layers route their
  // visibility, data and overlays through these calls rather than adding a deferral.
  let early: {
    visible: Map<string, boolean>; data: Map<string, SourceData>;
    overlays: Map<string, {overlay: Overlay | null; before?: string | readonly string[]}>; opacity: Map<string, number>; images: Map<string, FieldTexture>;
  } | null = {visible: new Map(), data: new Map(), overlays: new Map(), opacity: new Map(), images: new Map()};
  const themeRoot = !options.still && typeof document !== 'undefined' ? document.documentElement : undefined;
  let paintedTheme = themeRoot?.dataset.theme;
  const restylable: Restylable = {
    hasLayer: id => !!map.getLayer(id),
    setPaintProperty: (id, property, value) => {
      // The structural provider keeps this property/value pair independent of MapLibre's types.
      map.setPaintProperty(id, property as Parameters<MapLibre.Map['setPaintProperty']>[1], value as Parameters<MapLibre.Map['setPaintProperty']>[2]);
    },
    hasImage: id => map.hasImage(id),
    updateImage: (id, image) => { map.updateImage(id, image); },
    addImage: (id, image, config) => { map.addImage(id, image, config); },
  };
  const applyTheme = (): void => {
    if (!themeRoot || early || destroyed || themeRoot.dataset.theme === paintedTheme) return;
    restyle(restylable, readPalette(), [{themePaint: basemapThemePaint}, ...overlays.values()]);
    paintedTheme = themeRoot.dataset.theme;
  };
  // The effective choice lives on the root, including OS changes while Auto is selected.
  const themeObserver = themeRoot && typeof MutationObserver === 'function' ? new MutationObserver(applyTheme) : null;
  if (themeRoot) themeObserver?.observe(themeRoot, {attributes: true, attributeFilter: ['data-theme']});

  function removePatterns(layer: string, keep: readonly string[] = []): void {
    for (const id of patternIds.get(layer) ?? []) if (!keep.includes(id) && map.hasImage(id)) map.removeImage(id);
    if (keep.length) patternIds.set(layer, keep); else patternIds.delete(layer);
  }
  const show = (layerId: string, visible: boolean): void => { if (map.getLayer(layerId)) map.setLayoutProperty(layerId, 'visibility', visible ? 'visible' : 'none'); };
  const fill = (sourceId: string, data: SourceData): void => { (map.getSource(sourceId) as MapLibre.GeoJSONSource | undefined)?.setData(data); };
  type Layout = Readonly<Record<string, unknown>>;
  // Visibility belongs to show()/setVisible; every other layout property that changed is applied to the mounted layer.
  const relayout = (id: string, was: Layout = {}, next: Layout = {}): void => {
    for (const key of new Set([...Object.keys(was), ...Object.keys(next)])) {
      if (key === 'visibility' || JSON.stringify(was[key]) === JSON.stringify(next[key])) continue;
      (map.setLayoutProperty as (id: string, name: string, value: unknown) => void)(id, key, next[key] ?? null);
    }
  };
  const draw = (layer: string, overlay: Overlay | null, before?: string | readonly string[]): void => {
    if (overlay && failed.has(overlay)) return;
    for (const id of Object.keys(overlay?.sources ?? {})) retired.delete(id);
    const old = overlays.get(layer), next = overlay ?? {sources: {}, layers: []};
    for (const l of old?.layers ?? []) if (!next.layers.some(n => n.id === l.id) && map.getLayer(l.id)) map.removeLayer(l.id);
    // Read at installation, not when a region request (or a deferred overlay) started.
    const palette = themeRoot && (overlay?.themePaint || overlay?.themePatterns) ? readPalette() : undefined;
    const themed = palette ? overlay?.themePatterns?.(palette) ?? [] : [];
    const pattern = overlay?.pattern;
    removePatterns(layer, [...pattern ? [pattern.id] : [], ...themed.map(({id}) => id)]);
    if (pattern && !map.hasImage(pattern.id)) map.addImage(pattern.id, pattern.image, {pixelRatio: pattern.pixelRatio});
    if (palette && themed.length) restyle(restylable, palette, [{themePatterns: () => themed}]);
    for (const id of Object.keys(old?.sources ?? {})) if (!(id in next.sources) && map.getSource(id)) map.removeSource(id);
    for (const [id, source] of Object.entries(next.sources)) if (!map.getSource(id)) map.addSource(id, source);
    const under = ([] as string[]).concat(before ?? []).find(id => map.getLayer(id));
    for (const l of next.layers) {
      if (!map.getLayer(l.id)) { map.addLayer(l, under); continue; }
      // A kept layer follows its new layout (a label's text after a language change); paint is restyled below.
      const was = old?.layers.find(o => o.id === l.id);
      if (was) relayout(l.id, (was as {layout?: Layout}).layout, (l as {layout?: Layout}).layout);
      if (!palette && overlay?.syncLineOpacity && l.type === 'line' && l.paint?.['line-opacity'] !== undefined)
        map.setPaintProperty(l.id, 'line-opacity', l.paint['line-opacity']);
    }
    if (palette && overlay?.themePaint) restyle(restylable, palette, [{themePaint: overlay.themePaint.bind(overlay)}]);
    if (old?.control !== overlay?.control) {
      removeControl(layer);
      const element = overlay?.control;
      if (element) {
        const control = {onAdd: () => element, onRemove: () => element.remove()};
        map.addControl(control, 'top-right');
        controls.set(layer, control);
      }
    }
    if (overlay) overlays.set(layer, overlay); else overlays.delete(layer);
  };
  const fade = (layerId: string, opacity: number): void => { if (map.getLayer(layerId)) map.setPaintProperty(layerId, 'raster-opacity', opacity); };
  const paint = (sourceId: string, t: FieldTexture): void => {
    const image = typeof ImageData === 'function' ? new ImageData(t.data, t.width, t.height) : t as unknown as ImageData;
    (map.getSource(sourceId) as MapLibre.ImageSource | undefined)?.updateImage({image, coordinates: t.coordinates});
  };
  // The queue being flushed by `style.load`, so a texture an overlay writes while it is installed (its `themePaint`
  // repainting for a theme that changed before the style loaded) replaces the older queued one rather than being overwritten by it.
  let flushing: {images: Map<string, FieldTexture>} | null = null;
  map.on('style.load', () => {
    const pending = early;
    early = null;
    flushing = pending;
    try {
      applyTheme();
      pending?.overlays.forEach(({overlay, before}, layer) => draw(layer, overlay, before));
      pending?.visible.forEach((visible, layerId) => show(layerId, visible));
      pending?.data.forEach((data, sourceId) => fill(sourceId, data));
      pending?.opacity.forEach((opacity, layerId) => fade(layerId, opacity));
      pending?.images.forEach((texture, sourceId) => paint(sourceId, texture));
    } finally { flushing = null; }
  });

  // The flyover (#646): max pitch rises only while it flies; each leg starts at the last one's moveend.
  let flight: (() => void) | null = null;
  const smooth = (t: number): number => t * t * (3 - 2 * t);
  function flyover(legs: readonly FlyLeg[], done?: (finished: boolean) => void): void {
    flight?.();
    const center = map.getCenter(), zoom = map.getZoom();
    let next = 0, over = false;
    const finish = (finished: boolean): void => {
      if (over) return;
      over = true; flight = null;
      map.off('moveend', step);
      for (const type of FLY_STOPPERS) host.removeEventListener?.(type, stop, true);
      if (!finished) map.stop();
      if (map.getPitch() || map.getBearing()) map.jumpTo({bearing: 0, pitch: 0});
      map.setMaxPitch(0);
      done?.(finished);
    };
    const stop = (): void => finish(false);
    function step(): void {
      if (over) return;
      const leg = legs[next++];
      if (!leg) { finish(true); return; }
      map.easeTo({center, zoom, pitch: leg.pitch, bearing: leg.bearing, duration: leg.duration, easing: smooth});
    }
    flight = stop;
    map.setMaxPitch(Math.max(0, ...legs.map(l => l.pitch)));
    for (const type of FLY_STOPPERS) host.addEventListener?.(type, stop, {capture: true, passive: true});
    map.on('moveend', step);
    step();
  }

  return {
    flyover,
    redraw() { if (!destroyed && !early) map.redraw(); },
    stopFlyover() { flight?.(); },
    setPadding(p) { if (typeof map.setPadding === 'function') map.setPadding(p); },
    setCamera(c) { flight?.(); cancelPick(); map.jumpTo({center: [c.longitude, c.latitude], zoom: c.zoom - ZOOM_OFFSET}); },
    setVisible(layerId, visible) {
      if (early && !map.getLayer(layerId)) early.visible.set(layerId, visible);
      else { early?.visible.delete(layerId); show(layerId, visible); }
    },
    setData(sourceId, data) {
      if (early && !map.getSource(sourceId)) early.data.set(sourceId, data);
      else { early?.data.delete(sourceId); fill(sourceId, data); }
    },
    rendered(layerId, within) {
      if (!map.getLayer(layerId)) return 0;
      const options = {layers: [layerId]};
      if (!within) return map.queryRenderedFeatures(options).length;
      return map.queryRenderedFeatures(within, options).filter(feature => {
        if (feature.layer.type !== 'line') return true;
        const g = feature.geometry;
        if (g.type === 'LineString') return hasSpan(g.coordinates);
        if (g.type !== 'MultiLineString') return true;
        const parts: number[][][] = g.coordinates.filter(hasSpan);
        if (!parts.length) return false;
        if (parts.length === g.coordinates.length) return true;
        // MapLibre returns the whole feature even if only a collapsed part
        // touched the opening. Recheck just these mixed features in CSS pixels.
        const width = feature.layer.paint?.['line-width'];
        const radius = (typeof width === 'number' ? width : 1) / 2;
        return parts.some(line => {
          let previous: Pixel | undefined;
          for (const p of line) {
            const point = map.project([p[0]!, p[1]!]);
            if (previous && reaches(previous, point, within, radius)) return true;
            previous = point;
          }
          return false;
        });
      }).length;
    },
    strokeSpan(layers, within, limit, panels) {
      if (layers.some(id => !map.getLayer(id))) return;
      const [[left, top], [right, bottom]] = within;
      const project = (lon: number, lat: number) => map.project([lon, lat]);
      let best = 0, budget = MAX_PROJECTED_VERTICES;
      for (const f of map.queryRenderedFeatures(within, {layers})) {
        const g = f.geometry;
        const lines = g.type === 'MultiLineString' ? g.coordinates : g.type === 'LineString' ? [g.coordinates] : [];
        for (const line of lines) {
          // No partial result can establish that all the visible runs are short.
          budget -= line.length;
          if (budget < 0) return;
          best = Math.max(best, lineSpan(line, project, {left, top, right, bottom}, limit, panels));
          if (best >= limit) return limit;
        }
      }
      return best;
    },
    strokeLength(layers, within, limit, panels) {
      if (layers.some(id => !map.getLayer(id))) return;
      const [[left, top], [right, bottom]] = within;
      const project = (lon: number, lat: number) => map.project([lon, lat]);
      let total = 0, budget = MAX_PROJECTED_VERTICES;
      // GeoJSON results are clipped per tile, so a line split at tile edges adds up to about its own length.
      for (const f of map.queryRenderedFeatures(within, {layers})) {
        const g = f.geometry;
        const lines = g.type === 'MultiLineString' ? g.coordinates : g.type === 'LineString' ? [g.coordinates] : [];
        for (const line of lines) {
          budget -= line.length;
          if (budget < 0) return;
          total += lineLength(line, project, {left, top, right, bottom}, limit - total, panels);
          if (total >= limit) return limit;
        }
      }
      return total;
    },
    renderedValues(layerId, property) {
      const values = new Set<string>();
      if (map.getLayer(layerId)) for (const feature of map.queryRenderedFeatures({layers: [layerId]})) {
        const value = feature.properties[property];
        if (typeof value === 'string') values.add(value);
      }
      return values;
    },
    view: {
      container: () => map.getCanvasContainer(),
      size: () => ({width: host.clientWidth, height: host.clientHeight}),
      project: (lon, lat) => map.project([lon, lat]),
      unproject: (x, y) => { const p = map.unproject([x, y]); return {lon: p.lng, lat: p.lat}; },
      busy: () => map.isMoving() || !map.loaded(),
      land: () => map.getSource(BASEMAP_SOURCE) ? map.querySourceFeatures(BASEMAP_SOURCE, {sourceLayer: 'earth'}).flatMap(f =>
        f.geometry.type === 'Polygon' ? f.geometry.coordinates : f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates.flat() : []) : [],
      on: (type, listener) => { map.on(type, listener); return () => { map.off(type, listener); }; },
    },
    setOverlay(layer, overlay, before) {
      if (early) early.overlays.set(layer, {overlay, before});
      else draw(layer, overlay, before);
    },
    setRasterOpacity(layerId, opacity) {
      if (early && !map.getLayer(layerId)) early.opacity.set(layerId, opacity);
      else { early?.opacity.delete(layerId); fade(layerId, opacity); }
    },
    setImage(sourceId, texture) {
      if (early && !map.getSource(sourceId)) early.images.set(sourceId, texture);
      else { early?.images.delete(sourceId); flushing?.images.delete(sourceId); paint(sourceId, texture); }
    },
    destroy() { destroyed = true; cancelPick(); retired.clear(); flight?.(); resize?.disconnect(); themeObserver?.disconnect(); map.remove(); },
  };
}
