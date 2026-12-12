#!/usr/bin/env node
// Fish Brain FB04 (specs 014 FB04 r2, AGE-2155): the small public-place index behind the private spot evaluator
// (server/advisor/fish-brain-spot.ts), computed once from reviewed public inputs and written to
// catalog/advisor/fish-brain-spots.json. tests/test_fish_brain_spot.mjs fails when the committed file drifts.
//
//   node scripts/advisor/build-fish-brain-spots.mjs            # rewrite the catalog file
//
// Shore: every public beach line in catalog/shore-habitat/<region>.geojson (original NOAA ESI vertices, its reviewed
// substrate class and its California Coastal Commission public access points) is cut into stretches of about 400 m. For
// each stretch the tangent is the principal axis of its vertices in local metres (vertex order cannot flip it), and the
// seaward normal is the perpendicular whose side the published land-water screen (dist/regions/<region>/land-water*.json,
// web/land-water.ts) calls water while the other side is land; anything else leaves the aspect unknown. The spread of the
// stretch's 50 m chord normals is kept (wave 2 i: single digitised edges are finer than any swell sees). A 36-bearing
// fan is traced from three points just seaward of the stretch (both ends and
// the middle) toward each bearing the sea could come from: open (water to the ray's end, or out of the region's bounds
// after at least 5 km of water), blocked (200 m of land or shoreline within 20 km) or unknown; a NOAA tile with no served
// shoreline is crossed as what the served side is at its edge (wave 2 of). The three combine to open, blocked, mixed or
// unknown.
// Lee is "less direct", never "protected": the evaluator never turns a blocked fan into calm water.
// Sea: each launch listed below is joined to a few public sea cells inside a reviewed public area
// (catalog/advisor/public-grounds.json) by water-only legs, every 50 m checked water on the screen; the index keeps the
// corridor length each way, not the legs. A cell keeps an internal centre and radius for the evaluator's closure screen;
// the phone names only its public area. Nothing here is a fishing mark, a track or a navigation route.
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {landWaterModel, landWaterLines, placeOf} from '../../web/land-water.ts';

const ROOT = new URL('../../', import.meta.url);
export const OUT = 'catalog/advisor/fish-brain-spots.json';
export const VERSION = 'fb04-spots-v3';
/** Wave 2 slice (a) (AGE-2378): every other public shore place on this coast (scripts/advisor/import-fish-brain-shore.py). */
export const PUBLIC_SHORE = 'catalog/advisor/fish-brain-shore-public.geojson';
/** Wave 2 slice (b) (AGE-2378): CDFW's public piers, jetties and breakwaters (scripts/advisor/import-fish-brain-piers.mjs). */
export const PIERS = 'catalog/advisor/fish-brain-piers.json';
/** A pier's closure-screen radius about its CDFW point (the longest pier here is about 510 m; the point is not its end). */
const PIER_RADIUS_M = 300;
const FAR_POINT_KM = 15;
export const REGION = 'morro-bay';
/** Wave 2 np (AGE-2378): the region north of Point Estero whose near-shore (not offshore) forecast points a place is
 *  also measured against: a place nearer to one of them than to its own point gets `nearer_point`, and the evaluator
 *  reads it there when the frozen day carries that point (freeze-fish-brain-day.mjs --near). */
export const NEAR_REGION = 'cambria-san-simeon';
const STRETCH_M = 400, FAN_STEP = 10, RAY_M = 20_000, RAY_STEP = 100, OPEN_AFTER_M = 5_000, LAND_RUN = 2, SEAWARD_M = [150, 300];
/** Wave 2 (of): how close to an unserved tile's edge a ray's entry is found (metres; the shoreline band is 25 m). */
const EDGE_FIND_M = 1;
/** Wave 2 (i): the facing spread is measured over chords of CHORD_M slid along the stretch every CHORD_STEP_M, not over
 *  single digitised edges. A 10 s swell is about 150 m long in deep water, so a zigzag under 50 m (a digitising step or a
 *  boulder) is not a facing the swell sees. A stretch whose 50 m chords still span more than MAX_SPREAD_DEG keeps the
 *  aspect unknown. */
const CHORD_M = 50, CHORD_STEP_M = 10, MAX_SPREAD_DEG = 60;
/** Wave 2 (i2): a stretch still too curved for one facing is cut in two at the vertex where the two pieces' chord spreads
 *  add up least (a headland's tip, a cove's back; on an even curve, the middle), each piece at least MIN_PIECE_M long
 *  (about one 10 s swell length), and each piece is measured again; a piece that still spans more than MAX_SPREAD_DEG is
 *  cut again while it can be. A piece keeps the stretch's id with `.k` and names the stretch and vertex span it came from
 *  (piece_of). A piece shorter than two MIN_PIECE_M that is still too curved keeps the aspect unknown, as before. */
const MIN_PIECE_M = 150, TIE_DEG = 1;
const NM = 1852;

/**
 * Port San Luis to two cells of the public Diablo coast area (public-grounds.json), for the first boat trial. Legs run from
 * the launch record's departure point around Point San Luis; centres sit outside the 33 CFR 165.1155 Diablo Canyon
 * security zone (2,000 yd around 35°12'23"N 120°51'23"W), which the evaluator screens again on every read, with the CDFW
 * protected areas from the daily feed. Public reference positions for a broad sector, not a fishing mark.
 */
export const SEA = [
  {launch: 'port-san-luis-launch', cells: [
    {id: 'psl-diablo-near', area: 'Diablo coast', sector: 'nearer sector, west of Point San Luis', forecast_point: 'avila',
      legs: [[35.152, -120.746], [35.148, -120.762], [35.152, -120.790]], radius_m: 600},
    {id: 'psl-diablo-far', area: 'Diablo coast', sector: 'farther sector, toward Pecho Rock', forecast_point: 'avila',
      legs: [[35.152, -120.746], [35.148, -120.762], [35.165, -120.810], [35.185, -120.835]], radius_m: 600},
  ]},
  // Wave 2 (AGE-2378): Morro Bay to two broad sectors of the public "Morro Bay coast" area, legs from the launch record's
  // departure point outside the breakwater. Morro Bay's bar is regulated (33 CFR 165.1196) and no bar status is on file
  // (catalog/advisor/fish-brain-launches.json), so a boat answer from here fails closed. Public reference positions for a
  // broad sector, not a fishing mark.
  {launch: 'morro-bay-public-launch', cells: [
    {id: 'mb-coast-near', area: 'Morro Bay coast', sector: 'nearer sector, off Morro Rock and Morro Strand', forecast_point: 'central',
      legs: [[35.375, -120.895]], radius_m: 600},
    {id: 'mb-coast-far', area: 'Morro Bay coast', sector: 'farther sector, Estero Bay toward Point Estero', forecast_point: 'central',
      legs: [[35.375, -120.895], [35.420, -120.940]], radius_m: 600},
  ]},
];

const read = (root, p) => readFileSync(new URL(p, root), 'utf8');
const sha = text => createHash('sha256').update(text).digest('hex');
const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
const wrap360 = d => ((d % 360) + 360) % 360;
/** Signed difference a - b wrapped to (-180, 180]. */
export const diff = (a, b) => { const d = wrap360(a - b); return d > 180 ? d - 360 : d; };
const round = (x, n = 0) => Math.round(x * 10 ** n) / 10 ** n;

/** Local metres about a reference latitude (equirectangular; fine over a few km). */
const projector = lat0 => {
  const kx = 111_320 * Math.cos(rad(lat0)), ky = 110_540;
  return {xy: ([lon, lat]) => [lon * kx, lat * ky], ll: ([x, y]) => [x / kx, y / ky]};
};
/** The point `m` metres from [lon, lat] toward true bearing `b`. */
const offset = ([lon, lat], b, m) => [lon + m * Math.sin(rad(b)) / (111_320 * Math.cos(rad(lat))), lat + m * Math.cos(rad(b)) / 110_540];
const metres = (a, b) => Math.hypot((b[0] - a[0]) * 111_320 * Math.cos(rad((a[1] + b[1]) / 2)), (b[1] - a[1]) * 110_540);

/** A line in one canonical vertex order (its northern end first; west breaks a tie), so a reversed line cuts the same. */
const canonical = line => {
  const [a, z] = [line[0], line[line.length - 1]];
  return z[1] > a[1] || (z[1] === a[1] && z[0] < a[0]) ? [...line].reverse() : line;
};

/** Parts in one order whatever the input order: northern first vertex first, then west, then the same for the last vertex. */
const byEnds = (x, y) => {
  const a = [x[0][1], -x[0][0], x[x.length - 1][1], -x[x.length - 1][0]], b = [y[0][1], -y[0][0], y[y.length - 1][1], -y[y.length - 1][0]];
  for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return b[i] - a[i];
  return 0;
};

/** Cut a line at vertices into pieces of about STRETCH_M (each keeps at least two vertices; neighbours share the cut vertex). */
function stretches(line) {
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + metres(line[i - 1], line[i]));
  const total = cum[cum.length - 1], k = Math.max(1, Math.round(total / STRETCH_M)), cuts = [0];
  for (let j = 1; j < k; j++) {
    const want = total * j / k;
    let best = cuts[cuts.length - 1] + 1;
    for (let i = best; i < line.length - 1; i++) if (Math.abs(cum[i] - want) < Math.abs(cum[best] - want)) best = i;
    if (best < line.length - 1 && best > cuts[cuts.length - 1]) cuts.push(best);
  }
  cuts.push(line.length - 1);
  return cuts.slice(1).map((end, i) => ({points: line.slice(cuts[i], end + 1), length: cum[end] - cum[cuts[i]]}));
}

/** The tangent bearing (0-180) of the principal axis of the points, in local metres. */
function tangent(points) {
  const p = projector(points[0][1]), xy = points.map(p.xy);
  const mx = xy.reduce((s, q) => s + q[0], 0) / xy.length, my = xy.reduce((s, q) => s + q[1], 0) / xy.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const [x, y] of xy) { sxx += (x - mx) ** 2; syy += (y - my) ** 2; sxy += (x - mx) * (y - my); }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);   // from east, counter-clockwise
  return wrap360(90 - deg(theta)) % 180;
}

/** The middle of a polyline by length. */
function middle(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++) cum.push(cum[i - 1] + metres(points[i - 1], points[i]));
  const half = cum[cum.length - 1] / 2;
  const i = Math.max(1, cum.findIndex(c => c >= half));
  const t = cum[i] === cum[i - 1] ? 0 : (half - cum[i - 1]) / (cum[i] - cum[i - 1]);
  return [points[i - 1][0] + t * (points[i][0] - points[i - 1][0]), points[i - 1][1] + t * (points[i][1] - points[i - 1][1])];
}

/** The land-water screen for a region: (lon, lat) -> 'water' | 'land' | 'unknown:<reason>'. */
export function screen(root = ROOT, region = REGION) {
  const indexText = read(root, `dist/regions/${region}/land-water.json`), index = JSON.parse(indexText);
  const model = landWaterModel(index, region);
  const lines = model && landWaterLines(JSON.parse(read(root, `dist/regions/${region}/land-water-lines.json`)), model);
  if (!model || !lines) throw new Error(`no usable land-water screen for ${region}`);
  const at = ([lon, lat]) => { const p = placeOf(model, lines, {latitude: lat, longitude: lon}); return p.state === 'unknown' ? `unknown:${p.reason}` : p.state; };
  return {at, source: {path: `dist/regions/${region}/land-water.json`, shoreline_sha256: index.derived_from.sha256, lines_sha256: index.lines.sha256}};
}

/** What an unserved tile is, read where the ray enters it between `from` m (a served sample) and `to` m (in the tile).
 *  The screen is built only when no shoreline runs from a served tile into an unserved one (docs/land-water-method.md
 *  step 9), so an unserved tile is all one thing: what the served side is at their shared edge. The edge is found to
 *  within EDGE_FIND_M; a clean 'water' or 'land' point there is beyond the 25 m shoreline band, so no shoreline reaches
 *  the tile at that point. Anything else (the shoreline band, outside the region) leaves the tile unknown (null). */
function unservedFill(at, start, b, from, to) {
  while (to - from > EDGE_FIND_M) {
    const mid = (from + to) / 2;
    if (at(offset(start, b, mid)) === 'unknown:unserved-tile') to = mid; else from = mid;
  }
  const s = from > 0 ? at(offset(start, b, from)) : 'water';
  return s === 'water' || s === 'land' ? s : null;
}

/** One ray from `start` toward bearing `b`: 'o' open, 'x' blocked, 'u' unknown. Wave 2 (of): a ray passes through an
 *  unserved tile as what that tile is (unservedFill), so land beyond it still blocks and open sea is no longer unknown
 *  when the screen's served tiles end a few km out. */
function ray(at, start, b) {
  let land = 0, fill;
  for (let m = RAY_STEP; m <= RAY_M; m += RAY_STEP) {
    let s = at(offset(start, b, m));
    if (s === 'unknown:unserved-tile') s = (fill === undefined ? (fill = unservedFill(at, start, b, m - RAY_STEP, m)) : fill) ?? s;
    else fill = undefined;
    if (s === 'land' || s === 'unknown:edge') { if (++land >= LAND_RUN) return 'x'; continue; }
    land = 0;
    if (s !== 'water') return m > OPEN_AFTER_M && s === 'unknown:outside-bounds' ? 'o' : 'u';
  }
  return 'o';
}

/** A seaward start point near `p` along normal `n` that the screen calls water, or null. */
const seaward = (at, p, n) => SEAWARD_M.map(m => offset(p, n, m)).find(q => at(q) === 'water') ?? null;

/** The 36-bearing fan for a stretch: per bearing, open/blocked if all three starts agree, mixed if they differ, unknown if any is. */
function fan(at, points, n) {
  const starts = [points[0], middle(points), points[points.length - 1]].map(p => seaward(at, p, n));
  if (starts.some(s => !s)) return null;
  let out = '';
  for (let b = 0; b < 360; b += FAN_STEP) {
    const r = starts.map(s => ray(at, s, b));
    out += r.includes('u') ? 'u' : r.every(x => x === r[0]) ? r[0] : 'm';
  }
  return out;
}

/** The point `d` metres along a polyline with cumulative lengths `cum`. */
function along(points, cum, d) {
  let i = 1;
  while (i < points.length - 1 && cum[i] < d) i++;
  const t = cum[i] === cum[i - 1] ? 0 : Math.min(1, Math.max(0, (d - cum[i - 1]) / (cum[i] - cum[i - 1])));
  return [points[i - 1][0] + t * (points[i][0] - points[i - 1][0]), points[i - 1][1] + t * (points[i][1] - points[i - 1][1])];
}

/** Chords of CHORD_M starting every CHORD_STEP_M along the stretch (the whole stretch when it is shorter than a chord). */
function chords(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++) cum.push(cum[i - 1] + metres(points[i - 1], points[i]));
  const total = cum[cum.length - 1];
  if (total <= CHORD_M) return [[points[0], points[points.length - 1]]];
  const out = [];
  for (let s = 0; s + CHORD_M <= total + 1e-9; s += CHORD_STEP_M) out.push([along(points, cum, s), along(points, cum, s + CHORD_M)]);
  if ((total - CHORD_M) % CHORD_STEP_M > 1e-9) out.push([along(points, cum, total - CHORD_M), points[points.length - 1]]);
  return out;
}

/** The range [lo, hi] (degrees, lo <= 0 <= hi) of the chord normals about normal `n`, each oriented to n's side. It does not
 *  depend on which side of the tangent `n` is: the opposite normal turns every chord normal with it. */
function chordRange(points, n) {
  const devs = [];
  for (const [a0, b0] of chords(points)) {
    if (metres(a0, b0) < 1) continue;
    const p = projector(a0[1]), [x1, y1] = p.xy(a0), [x2, y2] = p.xy(b0);
    const e = wrap360(deg(Math.atan2(x2 - x1, y2 - y1)));
    const cands = [wrap360(e + 90), wrap360(e - 90)];
    devs.push(diff(Math.abs(diff(cands[0], n)) <= Math.abs(diff(cands[1], n)) ? cands[0] : cands[1], n));
  }
  return [Math.min(0, ...devs), Math.max(0, ...devs)];
}

/** The chord spread of a piece from its geometry alone (no land-water screen), for choosing where to cut. */
const spreadOf = points => { const [lo, hi] = chordRange(points, wrap360(tangent(points) + 90)); return hi - lo; };

/** Seaward normal and spread for a stretch, or the reason the aspect is unknown. */
function aspect(at, points) {
  const t = tangent(points), mid = middle(points);
  const side = n => [75, 150, 300].map(m => at(offset(mid, n, m)));
  const [a, b] = [wrap360(t + 90), wrap360(t + 270)];
  const sa = side(a), sb = side(b);
  const sea = (s, o) => s.filter(x => x === 'water').length >= 2 && !o.includes('water') && o.includes('land');
  const n = sea(sa, sb) ? a : sea(sb, sa) ? b : null;
  if (n === null) return {normal: null, why: `land-water screen does not separate land and sea across this stretch (${sa.join('/')} vs ${sb.join('/')})`};
  // Chord normals (CHORD_M chords) oriented to the chosen seaward side; their range about the stretch normal.
  const [lo, hi] = chordRange(points, n);
  return {normal: round(n), spread: [round(wrap360(n + lo)), round(wrap360(n + hi))], spread_deg: round(hi - lo)};
}

/** Wave 2 (i2): a stretch as measured pieces. One piece (the stretch itself) unless its facing is measured too curved and
 *  it is long enough to cut; then two at the best vertex, each measured (and cut) again. `from` is the first vertex's
 *  index in the stretch. */
function pieces(at, points, from = 0) {
  const a = aspect(at, points), whole = [{points, from, to: from + points.length - 1, a}];
  if (a.normal === null || a.spread_deg <= MAX_SPREAD_DEG) return whole;
  const cum = [0];
  for (let i = 1; i < points.length; i++) cum.push(cum[i - 1] + metres(points[i - 1], points[i]));
  const total = cum[cum.length - 1];
  const cands = [];
  for (let i = 1; i < points.length - 1; i++) {
    if (cum[i] < MIN_PIECE_M || total - cum[i] < MIN_PIECE_M) continue;
    cands.push({i, s: spreadOf(points.slice(0, i + 1)) + spreadOf(points.slice(i))});
  }
  if (!cands.length) return whole;
  // Sums within TIE_DEG of the least are a tie (an even curve adds up about the same anywhere, up to where its chords
  // fall): the vertex nearer the middle wins, then the earlier one.
  const least = Math.min(...cands.map(c => c.s)), off = i => Math.abs(cum[i] - total / 2);
  const best = cands.filter(c => c.s <= least + TIE_DEG).reduce((x, y) => (off(y.i) < off(x.i) ? y : x)).i;
  return [...pieces(at, points.slice(0, best + 1), from), ...pieces(at, points.slice(best), from + best)];
}

/** Wave 2 (m): the ~400 m stretches of one shore-habitat feature before any facing is measured, [{sid, points, length}]
 *  in index order (`<place>-<n>`). The day freeze screens a stretch's own vertices (or a piece's slice of them,
 *  piece_of.vertices) against the protected areas from these. */
export function stretchLines(f) {
  const parts = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates;
  const lines = parts.filter(l => l.length >= 2).map(canonical).sort((x, y) => byEnds(x, y));
  let n = 0;
  return lines.flatMap(line => stretches(line).map(s => ({sid: `${f.properties.id}-${++n}`, ...s})));
}

/** The stretches of one shore-habitat feature, with facing, spread, fan, substrate, public access and unknowns. */
export function shoreStretches(f, at) {
  const p = f.properties, out = [];
  for (const s of stretchLines(f)) {
    const sid = s.sid, ps = pieces(at, s.points);
    ps.forEach((q, k) => {
      const a = q.a, unknowns = [];
      const fanText = a.normal === null ? null : fan(at, q.points, a.normal);
      if (a.normal === null) unknowns.push({id: 'aspect', why: a.why});
      else if (a.spread_deg > MAX_SPREAD_DEG) unknowns.push({id: 'aspect', why: `${CHORD_M} m chord normals span ${a.spread_deg}° on this stretch: too curved for one facing`});
      if (a.normal !== null && !fanText) unknowns.push({id: 'shelter', why: 'no water start point just seaward of this stretch for the shelter fan'});
      unknowns.push({id: 'local_surf', why: 'no reviewed local surf forecast for this beach: offshore wave height is not surf'});
      unknowns.push({id: 'slope', why: 'no measured beach profile joined to this stretch'});
      // Wave 2 places (import-fish-brain-shore.py) say what was not reviewed by hand and how far the forecast is read from.
      if (p.accessReviewed === false) unknowns.push({id: 'access', why: 'public approach from the Coastal Commission inventory, not reviewed by hand for this place'});
      if (p.forecastPoint && p.forecastPoint.km > FAR_POINT_KM) unknowns.push({id: 'forecast_point', why: `the nearest forecast point (${p.forecastPoint.name}) is ${p.forecastPoint.km} km away: conditions here may differ`});
      let length = 0;
      for (let i = 1; i < q.points.length; i++) length += metres(q.points[i - 1], q.points[i]);
      out.push({id: ps.length === 1 ? sid : `${sid}.${k + 1}`, habitat_id: p.id, area: p.name, area_id: p.areaId, substrate: p.substrate, shore_class: p.shoreClass,
        substrate_source: `NOAA ESI ${p.sourceYear}`, length_m: round(ps.length === 1 ? s.length : length), vertices: q.points.length,
        ...(ps.length === 1 ? {} : {piece_of: {id: sid, vertices: [q.from, q.to]}}),
        // Wave 2 (n): the stretch's first and last vertex ([lon, lat], 5 decimals), so a go can name the part it assessed.
        ends: [q.points[0], q.points[q.points.length - 1]].map(([lon, lat]) => [round(lon, 5), round(lat, 5)]),
        normal_deg: a.normal, normal_spread_deg: a.normal === null ? null : a.spread, fan: fanText,
        access: (p.access ?? []).map(x => ({id: x.id, name: x.name, public: x.publicAccess === true, checked_at: x.checkedAt ?? null, note: x.note ?? null})),
        unknowns});
    });
  }
  return out;
}

/** Wave 2 np: the NEAR_REGION point nearest to `at` ([lon, lat]) as {id, name, km} (km to one decimal, as the importers
 *  give them) when it is nearer than `ownKm`, else null. */
export function nearerPoint(points, at, ownKm) {
  if (!Number.isFinite(ownKm)) throw new Error('a place has no distance to its own forecast point');
  const best = points.map(p => ({id: p.id, name: p.name, km: round(metres(at, [p.longitude, p.latitude]) / 1000, 1)})).sort((a, b) => a.km - b.km)[0];
  return best && best.km < ownKm ? best : null;
}

/** Wave 2 np: a shore place's nearer point, measured from the mean of all its vertices like import-fish-brain-shore.py;
 *  its own distance is the importer's forecastPoint.km, or (a reviewed place) the same measure to its areaId point. */
function shoreNearer(f, own, near) {
  const pts = (f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates).flat();
  const mid = [pts.reduce((s, c) => s + c[0], 0) / pts.length, pts.reduce((s, c) => s + c[1], 0) / pts.length];
  const p = own.find(x => x.id === f.properties.areaId);
  if (!p) throw new Error(`${f.properties.id}: no forecast point ${f.properties.areaId} in regions/${REGION}/region.json`);
  return nearerPoint(near, mid, f.properties.forecastPoint?.km ?? round(metres(mid, [p.longitude, p.latitude]) / 1000, 1));
}

/** The index from a checkout (`root`, a file URL ending in /). */
export function fishBrainSpots(root = ROOT) {
  const habitatText = read(root, `catalog/shore-habitat/${REGION}.geojson`), habitat = JSON.parse(habitatText);
  const publicText = read(root, PUBLIC_SHORE), pub = JSON.parse(publicText);
  if (pub.regionId !== REGION) throw new Error(`${PUBLIC_SHORE} is for ${pub.regionId}, not ${REGION}`);
  const reviewedIds = new Set(habitat.features.map(f => f.properties.id));
  for (const f of pub.features) if (reviewedIds.has(f.properties.id)) throw new Error(`${f.properties.id} is already a reviewed place`);
  const launchText = read(root, 'catalog/launch-points.json'), launches = JSON.parse(launchText).launch_points ?? JSON.parse(launchText);
  const groundsText = read(root, 'catalog/advisor/public-grounds.json'), grounds = JSON.parse(groundsText).regions[REGION] ?? [];
  const {at, source} = screen(root);
  const ownPoints = JSON.parse(read(root, `regions/${REGION}/region.json`)).forecast_points.filter(p => !p.offshore);
  const nearPoints = JSON.parse(read(root, `regions/${NEAR_REGION}/region.json`)).forecast_points.filter(p => !p.offshore);
  const shore = [];
  for (const f of [...habitat.features, ...pub.features]) {
    const nearer = shoreNearer(f, ownPoints, nearPoints);
    shore.push(...shoreStretches(f, at).map(s => (nearer ? {...s, nearer_point: nearer} : s)));
  }
  const sea = [];
  for (const {launch, cells} of SEA) {
    const l = launches.find(x => x.id === launch);
    if (!l?.departure) throw new Error(`launch ${launch} has no departure point`);
    for (const c of cells) {
      if (!grounds.some(g => g.name === c.area)) throw new Error(`cell ${c.id}: ${c.area} is not a reviewed public area`);
      const path = [[l.departure.longitude, l.departure.latitude], ...c.legs.map(([lat, lon]) => [lon, lat])];
      let m = 0, dry = 0, checked = 0;
      for (let i = 1; i < path.length; i++) {
        const d = metres(path[i - 1], path[i]);
        for (let s = 0; s <= d; s += 50, checked++) {
          const t = d === 0 ? 0 : s / d, q = [path[i - 1][0] + t * (path[i][0] - path[i - 1][0]), path[i - 1][1] + t * (path[i][1] - path[i - 1][1])];
          if (at(q) !== 'water') dry++;
        }
        m += d;
      }
      const ground = grounds.find(g => g.name === c.area);
      const [lat, lon] = c.legs[c.legs.length - 1];
      sea.push({id: c.id, launch, launch_name: l.name, area: c.area, sector: c.sector, forecast_point: c.forecast_point,
        corridor_nmi: round(m / NM, 2), corridor_check: dry ? `${dry} of ${checked} samples not water` : 'water',
        centre: [round(lon, 3), round(lat, 3)], radius_m: c.radius_m, general_depth_ft: ground.general_depth_ft, species: ground.species,
        unknowns: [{id: 'current', why: 'no tidal-current station covers this corridor: speed is the angler\'s conservative figure'},
          {id: 'entrance', why: 'no reviewed bar or harbor-entrance record for this launch: none applied, none cleared'},
          {id: 'structure', why: 'regional habitat only: no measured structure assigned to this cell'}]});
    }
  }
  const dates = [...habitat.features, ...pub.features].flatMap(f => (f.properties.access ?? []).map(x => x.checkedAt)).filter(Boolean).sort();
  const built = [habitat.builtAt, pub.builtAt].filter(Boolean).sort();
  const pierText = read(root, PIERS), piers = JSON.parse(pierText);
  if (piers.region_id !== REGION) throw new Error(`${PIERS} is for ${piers.region_id}, not ${REGION}`);
  const pier = piers.piers.map(p => {
    const nearer = nearerPoint(nearPoints, p.point, p.forecast_km);
    return {id: p.id, name: p.name, kind: p.kind, listed_closed: p.listed_closed, licence_notes: p.licence_notes,
      forecast_point: p.forecast_point, forecast_km: p.forecast_km, centre: p.point, radius_m: PIER_RADIUS_M, unknowns: p.unknowns, ...(nearer ? {nearer_point: nearer} : {})};
  });
  return {
    schema_version: 1, version: VERSION, region_id: REGION, label: 'early, unproven',
    as_of: built[built.length - 1] ?? null, access_checked_at: dates[dates.length - 1] ?? null,
    method: 'Public places for the FB04 spot evaluator (scripts/advisor/build-fish-brain-spots.mjs). normal_deg is the true bearing from land to sea of a beach stretch, from original NOAA ESI vertices and the published land-water screen; normal_spread_deg is the range of its 50 m chord normals, and a stretch whose range exceeds 60° is cut where its pieces bend least into pieces of at least 150 m (id <stretch>.k, piece_of names the stretch and vertex span), each measured again; a piece still over 60° keeps the aspect unknown; fan[i] is the shelter toward bearing i*10 (o open, x blocked within 20 km, m mixed along the stretch, u unknown). A blocked fan means less direct exposure, not protected water. Sea cells carry the water-only corridor length from the launch, each way; their centre is internal to the closure screen and never shown. Not a surf forecast, a fishing mark, a legal finding or a navigation route. nearer_point (wave 2 np) is a near-shore forecast point of regions/cambria-san-simeon nearer to the place than its own (a shore place measured from the mean of its vertices, a pier from its point; km to one decimal); the evaluator reads the place there only when the frozen day carries that point.',
    constants: {stretch_m: STRETCH_M, chord_m: CHORD_M, chord_step_m: CHORD_STEP_M, max_spread_deg: MAX_SPREAD_DEG, min_piece_m: MIN_PIECE_M, tie_deg: TIE_DEG, fan_step_deg: FAN_STEP, ray_m: RAY_M, land_run: LAND_RUN, open_after_m: OPEN_AFTER_M, edge_find_m: EDGE_FIND_M},
    built_from: {shore_habitat: {path: `catalog/shore-habitat/${REGION}.geojson`, sha256: sha(habitatText), source_year: habitat.sourceYear ?? null},
      shore_public: {path: PUBLIC_SHORE, sha256: sha(publicText), version: pub.version, source_year: pub.sourceYear ?? null},
      land_water: source, launch_points: {path: 'catalog/launch-points.json', sha256: sha(launchText)},
      public_grounds: {path: 'catalog/advisor/public-grounds.json', sha256: sha(groundsText), reviewed_at: JSON.parse(groundsText).reviewed_at ?? null},
      piers: {path: PIERS, sha256: sha(pierText), version: piers.version, fetched_at: piers.source.fetched_at},
      near_points: {path: `regions/${NEAR_REGION}/region.json`, points: nearPoints.map(p => p.id)}},
    shore, sea, pier,
  };
}

export const render = index => `${JSON.stringify(index, null, 1)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const index = fishBrainSpots();
  writeFileSync(new URL(OUT, ROOT), render(index));
  console.log(`${OUT}: ${index.shore.length} shore stretches, ${index.sea.length} sea cells`);
  for (const s of index.shore) console.log(`  ${s.id} ${s.length_m} m normal ${s.normal_deg} spread ${JSON.stringify(s.normal_spread_deg)} fan ${s.fan}`);
  for (const c of index.sea) console.log(`  ${c.id} ${c.corridor_nmi} nmi each way (${c.corridor_check})`);
}
