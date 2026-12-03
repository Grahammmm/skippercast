// F34: on tight curves MapLibre can draw the index stroke but place no line text.
// A horizontal label may still fit over a visible piece of that same stroke.
import type {MapView} from './engine.ts';

type XY = {x: number; y: number};
export type ScreenRect = {left: number; top: number; right: number; bottom: number};
export type LabelPoints = {type: 'FeatureCollection'; features: {type: 'Feature'; properties: {depth_ft: number};
  geometry: {type: 'Point'; coordinates: [number, number]}}[]};
type LonLat = [number, number];
type Bounds = {west: number; south: number; east: number; north: number};
type Part = {depth: number; line: readonly LonLat[]; bounds: Bounds};
const HALF_WIDTH = 24, HALF_HEIGHT = 10, MIN_RUN = 44;
const MAX_PROJECTED_VERTICES = 50_000, MAX_LABELS = 32;
const mix = (a: XY, b: XY, t: number): XY => ({x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t});

function boundsOf(line: readonly LonLat[]): Bounds {
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (const [lon, lat] of line) {
    west = Math.min(west, lon); south = Math.min(south, lat);
    east = Math.max(east, lon); north = Math.max(north, lat);
  }
  return {west, south, east, north};
}

/** Keep separate components separate. Minor contours, edges and areas never get these labels. */
export function indexParts(features: readonly Record<string, unknown>[]): Part[] {
  const parts: Part[] = [];
  for (const f of features) {
    const p = f.properties as Record<string, unknown>, g = f.geometry as {type: string; coordinates: unknown};
    if (p.kind !== 'contour' || p.index !== true || !Number.isInteger(p.depth_ft) || (p.depth_ft as number) <= 0) continue;
    const lines = g.type === 'LineString' ? [g.coordinates as LonLat[]] : g.type === 'MultiLineString' ? g.coordinates as LonLat[][] : [];
    // Cache per-component extents once for this tier, not on every camera idle.
    for (const line of lines) if (line.length >= 2) parts.push({depth: p.depth_ft as number, line, bounds: boundsOf(line)});
  }
  return parts;
}

/** Segment clip; a line crossing the viewport can have both vertices outside it. */
function clip(a: XY, b: XY, r: ScreenRect): [number, number] | null {
  let first = 0, last = 1;
  const dx = b.x - a.x, dy = b.y - a.y;
  for (const [d, span] of [[-dx, a.x - r.left], [dx, r.right - a.x], [-dy, a.y - r.top], [dy, r.bottom - a.y]] as const) {
    if (d === 0) { if (span < 0) return null; }
    else if (d < 0) first = Math.max(first, span / d);
    else last = Math.min(last, span / d);
    if (first >= last) return null;
  }
  return [first, last];
}

type Segment = {a: XY; b: XY; length: number; end: number};
/** Candidates are computed at a settled camera, after tier selection; they are never a new sounding. */
export function contourLabelPoints(parts: readonly Part[], view: Pick<MapView, 'project' | 'unproject'>,
  viewport: ScreenRect, chrome: readonly ScreenRect[], spacing: number): LabelPoints {
  const result: LabelPoints = {type: 'FeatureCollection', features: []};
  const names: (XY & {depth: number})[] = [];
  const r = {left: viewport.left + HALF_WIDTH, right: viewport.right - HALF_WIDTH,
    top: viewport.top + HALF_HEIGHT, bottom: viewport.bottom - HALF_HEIGHT};
  if (r.right <= r.left || r.bottom <= r.top || spacing <= 0) return result;
  // Compare geographic bounds before projecting vertices. Overlap is only a coarse
  // test: a crossing with both endpoints outside still needs exact screen clipping.
  const corners = [[r.left, r.top], [r.right, r.top], [r.left, r.bottom], [r.right, r.bottom]] as const;
  const visible = boundsOf(corners.map(([x, y]) => { const {lon, lat} = view.unproject(x, y); return [lon, lat]; }));
  let vertices = 0, probes = 0;
  for (const {depth, line, bounds} of parts) {
    if (result.features.length >= MAX_LABELS || probes >= 512) break;
    if (bounds.east < visible.west || bounds.west > visible.east || bounds.north < visible.south || bounds.south > visible.north) continue;
    if (line.length > MAX_PROJECTED_VERTICES - vertices) continue;
    vertices += line.length;
    let run: Segment[] = [], length = 0;
    const finishRun = () => {
      if (length >= MIN_RUN) {
        const bins = Math.max(1, Math.floor(length / spacing)), half = length / (2 * bins);
        for (let bin = 0; bin < bins && result.features.length < MAX_LABELS && probes < 512; bin++) {
          const center = (2 * bin + 1) * half;
          // Prefer the middle, then try at most 24 more positions on this same visible run.
          for (let i = 0; i <= 24 && probes < 512; i++, probes++) {
            const offset = Math.ceil(i / 2) * 8;
            if (offset >= half) break;
            const along = center + (i % 2 ? -offset : offset);
            let lo = 0, hi = run.length - 1;
            while (lo < hi) {
              const mid = (lo + hi) >>> 1;
              if (run[mid]!.end < along) lo = mid + 1;
              else hi = mid;
            }
            const s = run[lo]!;
            const {x, y} = mix(s.a, s.b, 1 + (along - s.end) / s.length);
            if (chrome.some(b => x + HALF_WIDTH > b.left && x - HALF_WIDTH < b.right
                && y + HALF_HEIGHT > b.top && y - HALF_HEIGHT < b.bottom)) continue;
            if (names.some(p => p.depth === depth && Math.hypot(p.x - x, p.y - y) < spacing / 2)) continue;
            const {lon, lat} = view.unproject(x, y);
            result.features.push({type: 'Feature', properties: {depth_ft: depth}, geometry: {type: 'Point', coordinates: [lon, lat]}});
            names.push({x, y, depth});
            break;
          }
        }
      }
      run = []; length = 0;
    };
    let prev = view.project(...line[0]!);
    for (let i = 1; i < line.length; i++) {
      const next = view.project(...line[i]!);
      const interval = clip(prev, next, r);
      if (!interval) finishRun();
      else {
        if (interval[0] > 0) finishRun();
        const a = mix(prev, next, interval[0]), b = mix(prev, next, interval[1]);
        const size = Math.hypot(a.x - b.x, a.y - b.y);
        if (size > 0) { length += size; run.push({a, b, length: size, end: length}); }
        if (interval[1] < 1) finishRun();
      }
      prev = next;
    }
    finishRun();
  }
  return result;
}
