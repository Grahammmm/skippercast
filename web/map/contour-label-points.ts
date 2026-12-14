// F34: on tight curves MapLibre can draw the index stroke but place no line text.
// A horizontal label may still fit over a visible piece of that same stroke.
import type {MapView} from './engine.ts';

type XY = {x: number; y: number};
export type ScreenRect = {left: number; top: number; right: number; bottom: number};
export type ScreenCover = ScreenRect & {radius: number};
export type LabelPoints = {type: 'FeatureCollection'; features: {type: 'Feature'; properties: {depth_ft: number};
  geometry: {type: 'Point'; coordinates: [number, number]}}[]};
type LonLat = [number, number];
type Bounds = {west: number; south: number; east: number; north: number};
type Block = {start: number; end: number; bounds: Bounds};
type Part = {depth: number; line: readonly LonLat[]; ground: XY[]; blocks: Block[]; bounds: Bounds};
const HALF_WIDTH = 24, HALF_HEIGHT = 10, MIN_RUN = 44;
export const MAX_PROJECTED_VERTICES = 50_000;
const MAX_LABELS = 32;
const BLOCK_SEGMENTS = 64, GROUND_PAD = 1e-9;
const mix = (a: XY, b: XY, t: number): XY => ({x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t});

// The Chart uses flat Web Mercator without world copies. Ground segments are
// straight in Mercator, not in raw lon/lat. Units here are degrees at the equator.
const RAD = Math.PI / 180;
function groundPoint(lon: number, lat: number): XY {
  return {x: lon, y: Math.asinh(Math.tan(lat * RAD)) / RAD};
}

function boundsOf(line: readonly XY[], start = 0, end = line.length - 1): Bounds {
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (let i = start; i <= end; i++) {
    const {x, y} = line[i]!;
    west = Math.min(west, x); south = Math.min(south, y);
    east = Math.max(east, x); north = Math.max(north, y);
  }
  return {west, south, east, north};
}

function disjoint(a: Bounds, b: Bounds): boolean {
  return a.east < b.west - GROUND_PAD || a.west > b.east + GROUND_PAD
    || a.north < b.south - GROUND_PAD || a.south > b.north + GROUND_PAD;
}

/** Keep separate components separate. Minor contours, edges and areas never get these labels. */
export function indexParts(features: readonly Record<string, unknown>[]): Part[] {
  const parts: Part[] = [];
  for (const f of features) {
    const p = f.properties as Record<string, unknown>, g = f.geometry as {type: string; coordinates: unknown};
    if (p.kind !== 'contour' || p.index !== true || !Number.isInteger(p.depth_ft) || (p.depth_ft as number) <= 0) continue;
    const lines = g.type === 'LineString' ? [g.coordinates as LonLat[]] : g.type === 'MultiLineString' ? g.coordinates as LonLat[][] : [];
    // Cache Mercator geometry and small blocks once per tier. Adjacent blocks
    // share an endpoint, so neither skips their joining segment.
    for (const line of lines) if (line.length >= 2) {
      const ground = line.map(([lon, lat]) => groundPoint(lon, lat));
      const blocks: Block[] = [];
      for (let start = 0; start < line.length - 1; start += BLOCK_SEGMENTS) {
        const end = Math.min(start + BLOCK_SEGMENTS, line.length - 1);
        blocks.push({start, end, bounds: boundsOf(ground, start, end)});
      }
      parts.push({depth: p.depth_ft as number, line, ground, blocks, bounds: boundsOf(ground)});
    }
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

// A segment meets a convex panel in at most one interval. At a rounded
// corner, move the box entry/exit to the corresponding circle intersection.
function covered(a: XY, b: XY, panel: ScreenCover): [number, number] | null {
  if (Math.max(a.x, b.x) < panel.left || Math.min(a.x, b.x) > panel.right
    || Math.max(a.y, b.y) < panel.top || Math.min(a.y, b.y) > panel.bottom) return null;
  const box = clip(a, b, panel), r = panel.radius;
  if (!box || !r) return box;
  const dx = b.x - a.x, dy = b.y - a.y, length2 = dx * dx + dy * dy;
  function trim(t: number, sign: number) {
    const p = mix(a, b, t);
    const x = p.x - Math.max(panel.left + r, Math.min(panel.right - r, p.x));
    const y = p.y - Math.max(panel.top + r, Math.min(panel.bottom - r, p.y));
    const outside = x * x + y * y - r * r;
    if (outside <= 0) return t;
    const dot = x * dx + y * dy, d = dot * dot - length2 * outside;
    if (d <= 0) return NaN;
    return t + (sign * Math.sqrt(d) - dot) / length2;
  }
  const first = Math.max(box[0], trim(box[0], -1)), last = Math.min(box[1], trim(box[1], 1));
  return first < last ? [first, last] : null;
}

/** Greatest width or height of a single visible run, in CSS pixels.
 * A corner sliver can have a long diagonal but little ink on either axis.
 * Do not add the perimeter of a tiny loop or bridge a gap behind the sheet. */
export function lineSpan(line: number[][], project: (lon: number, lat: number) => XY, rect: ScreenRect, limit: number,
  panels: readonly ScreenCover[] = []): number {
  if (line.length < 2) return 0;
  let prev: XY | undefined, best = 0;
  const first = line[0]!, last = line[line.length - 1]!;
  let wraps = first[0] === last[0] && first[1] === last[1], head: ScreenRect | undefined;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  function gap() {
    // A loop can start halfway along a visible run. Only its first and
    // last pieces can join, and only if that shared vertex is exposed.
    if (wraps && left <= right) head = {left, right, top, bottom};
    wraps = false;
    left = top = Infinity; right = bottom = -Infinity;
  }
  for (const p of line) {
    const next = project(p[0]!, p[1]!);
    if (prev) {
      const interval = clip(prev, next, rect);
      if (!interval) gap();
      else {
        const end = interval[1];
        let start = interval[0];
        if (start > 0) gap();
        const cuts: [number, number][] = [];
        for (const panel of panels) {
          const cut = covered(prev, next, panel);
          if (cut && cut[1] > start && cut[0] < end) cuts.push(cut);
        }
        if (cuts.length > 1) cuts.sort((a, b) => a[0] - b[0]);
        cuts.push([end, end]);
        for (const [from, to] of cuts) {
          if (from > start) {
            const a = mix(prev, next, start), b = mix(prev, next, from);
            left = Math.min(left, a.x, b.x); right = Math.max(right, a.x, b.x);
            top = Math.min(top, a.y, b.y); bottom = Math.max(bottom, a.y, b.y);
            best = Math.max(best, right - left, bottom - top);
            if (best >= limit) return limit;
          }
          if (to > from) gap();
          start = Math.max(start, to);
        }
        if (end < 1) gap();
      }
    }
    prev = next;
  }
  if (head && left <= right) best = Math.max(best,
    Math.max(head.right, right) - Math.min(head.left, left), Math.max(head.bottom, bottom) - Math.min(head.top, top));
  return Math.min(best, limit);
}

/** Total visible length of a line in CSS pixels, outside the panels, capped at limit.
 * Unlike lineSpan this adds every visible piece, so it measures how much line a chart shows in a large opening. */
export function lineLength(line: number[][], project: (lon: number, lat: number) => XY, rect: ScreenRect, limit: number,
  panels: readonly ScreenCover[] = []): number {
  let prev: XY | undefined, total = 0;
  for (const p of line) {
    const next = project(p[0]!, p[1]!);
    if (prev) {
      const interval = clip(prev, next, rect);
      if (interval) {
        const [start, end] = interval, cuts: [number, number][] = [];
        for (const panel of panels) {
          const cut = covered(prev, next, panel);
          if (cut && cut[1] > start && cut[0] < end) cuts.push([Math.max(start, cut[0]), Math.min(end, cut[1])]);
        }
        cuts.sort((a, b) => a[0] - b[0]);
        // Overlapping panels hide one stretch once.
        let hidden = 0, from = start;
        for (const [a, b] of cuts) {
          if (b > from) { hidden += b - Math.max(a, from); from = b; }
        }
        total += (end - start - hidden) * Math.hypot(next.x - prev.x, next.y - prev.y);
        if (total >= limit) return limit;
      }
    }
    prev = next;
  }
  return Math.min(total, limit);
}

/** Inward half-planes of the viewport in the Chart's flat ground projection. */
function groundEdges(corners: readonly XY[]) {
  const edges = corners.map((a, i) => {
    const b = corners[(i + 1) % corners.length]!, dx = b.x - a.x, dy = b.y - a.y;
    const length = Math.hypot(dx, dy);
    return {a, nx: -dy / length, ny: dx / length};
  });
  const mid = corners.reduce((sum, p) => ({x: sum.x + p.x / 4, y: sum.y + p.y / 4}), {x: 0, y: 0});
  const {a, nx, ny} = edges[0]!;
  const side = Math.sign(nx * (mid.x - a.x) + ny * (mid.y - a.y));
  // If the ground window cannot be trusted, leave visibility to screen clipping.
  if (!side || edges.some(({a, nx, ny}) => !Number.isFinite(nx + ny)
    || corners.some(p => side * (nx * (p.x - a.x) + ny * (p.y - a.y)) < -GROUND_PAD))) return null;
  return edges.map(({a, nx, ny}) => ({a, nx: side * nx, ny: side * ny}));
}

function crossesGroundView(a: XY, b: XY, edges: NonNullable<ReturnType<typeof groundEdges>>): boolean {
  let first = 0, last = 1;
  for (const {a: origin, nx, ny} of edges) {
    const d0 = nx * (a.x - origin.x) + ny * (a.y - origin.y) + GROUND_PAD;
    const d1 = nx * (b.x - origin.x) + ny * (b.y - origin.y) + GROUND_PAD;
    if (d0 < 0 && d1 < 0) return false;
    if (d0 < 0) first = Math.max(first, d0 / (d0 - d1));
    else if (d1 < 0) last = Math.min(last, d0 / (d0 - d1));
    if (first > last) return false;
  }
  return true;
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
  const pixels = [[r.left, r.top], [r.right, r.top], [r.right, r.bottom], [r.left, r.bottom]] as const;
  const corners = pixels.map(([x, y]) => { const {lon, lat} = view.unproject(x, y); return groundPoint(lon, lat); });
  const edges = groundEdges(corners), visible = edges && boundsOf(corners);
  let vertices = 0, probes = 0;
  for (const {depth, line, ground, blocks, bounds} of parts) {
    if (result.features.length >= MAX_LABELS || probes >= 512 || vertices >= MAX_PROJECTED_VERTICES) break;
    if (visible && disjoint(bounds, visible)) continue;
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
    let prev: XY | undefined;
    scan: for (const block of blocks) {
      if (visible && disjoint(block.bounds, visible)) { finishRun(); prev = undefined; continue; }
      for (let i = block.start + 1; i <= block.end; i++) {
        const ga = ground[i - 1]!, gb = ground[i]!;
        if (ga.x === gb.x && ga.y === gb.y) continue;
        // A part (or even a segment) can have overlapping bounds without ever
        // entering the view. Only actual crossings spend projection budget.
        if (edges && !crossesGroundView(ga, gb, edges)) { finishRun(); prev = undefined; continue; }
        if (vertices + (prev ? 1 : 2) > MAX_PROJECTED_VERTICES) break scan;
        if (!prev) { prev = view.project(...line[i - 1]!); vertices++; }
        const next = view.project(...line[i]!); vertices++;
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
        if (result.features.length >= MAX_LABELS || probes >= 512) break scan;
      }
    }
    finishRun();
  }
  return result;
}
