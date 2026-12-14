#!/usr/bin/env node
// Fish Brain FB04 (specs 014 FB04 r2, AGE-2155): freeze one as-issued forecast day for the spot evaluator's first trial
// (server/advisor/fish-brain-spot.ts) from the published public feeds, as they were published, into
// catalog/advisor/fish-brain-day.json. Replays read this pinned file, never "latest".
//
//   node scripts/advisor/freeze-fish-brain-day.mjs <intelligence.json> <daily.json> <YYYY-MM-DD>
//
// Kept per forecast point the first trial reads (north, central and south shore points, avila for Port San Luis), for
// local hours 04:00-17:00 of the day: GFS 10 m wind and gust (kn, direction FROM, deg true) and GFS-Wave total height plus
// each wave partition (swell, secondary swell, wind sea: ft, s, direction FROM). Both model runs and the feed's issue time
// are kept, so the evaluator can say how old the forecast was when it was issued. Alerts: the daily feed's NWS active-alert
// audit for the region's coastal and offshore zones, as checked. Closures: every index place screened against the daily
// feed's CDFW DS582 protected-area polygons (a shore place by every vertex of its public beach line, a sea cell or a pier
// by its centre and radius): `inside` (wholly in one), `touches` (part in or within 200 m) or clear. Wave 2 (m): a shore
// place that only touches one also gets each of its stretches screened on its own segments (closures.stretches), and each
// clear stretch its two ends (closures.ends), so the evaluator can answer for that stretch. The two input files are bound
// by sha256. Public inputs only: no profile, request or private place.
//
// Wave 2 e6 (AGE-2378): optionally (`--systems <gfswave.46215.bull>`) the GFS-Wave station bulletin of the same model run
// (noaa-gfs-bdp-pds gfs.<date>/<hh>/wave/station/gfswave.t<hh>z.bull_tar), bound by sha256: each avila hour gets
// `systems`, every wave system the run lists at its point 46215 (Hs over 0.05 m) with period and direction FROM, plus the
// count of systems over 0.15 m the table left out. The bulletin's direction is where the waves travel TOWARD (checked
// against the same run's GRIB swell at avila and the 46215 buoy), so it is turned round here. Without it the day is
// frozen exactly as before.
//
// Wave 2 rn (AGE-2378): when the intelligence feed publishes GFS `precipitation` (mm over the preceding hour), each hour
// keeps it as `rain_mm`, so pier and shore answers can say whether the model has rain around the window.
//
// Wave 2 tl (AGE-2378): when the feed publishes GFS `weather_code` (WMO), each hour keeps it as `wx_code`, so a kayak or
// boat trip can skip an hour the model marks as a thunderstorm.
//
// Wave 2 wt (AGE-2378): when the daily feed carries its satellite sea surface temperature (sources.sst, NOAA Geo-Polar
// Blended night SST 5 km, the FB01 door's SST input) with status ok, the day keeps it as `sst`: the analysis time, the
// feed's check and retrieval times and every water cell within SST_NEAR_KM of an index place, so a beach, pier or launch
// answer can say how warm the water was near it. A feed without it freezes exactly as before.
//
// Wave 2 cw (AGE-2378): when the daily feed carries the NWS coastal waters forecast (sources coastal-forecast-PZZ645) with
// status ok, the day keeps it as `cwf` (cwfOf), so a launch answer can show what the forecaster wrote for its time. A feed
// without it freezes exactly as before.
//
// Wave 2 np (AGE-2378): optionally (`--near <intelligence.json>`) the same pipeline run's intelligence feed for the
// region north of Point Estero (regions/cambria-san-simeon), bound by sha256: each forecast point the index names as a
// place's nearer_point is frozen from it exactly as this region's points are. Its GFS and GFS-Wave runs must be the main
// feed's, so the whole day reads one run. Without it the day is frozen exactly as before and those places are read at
// their own point.
//
// Wave 2 hr (AGE-2378): when the daily feed carries its NOAA HRRR 3 km wind read (sources hrrr-wind, registry D0090) with
// status ok, each hour the run covers at a forecast point with the same coordinates (a sea cell) keeps the run's wind and
// gust as `hrrr` (hrrrOf), and the day keeps the run as `hrrr`, so pier, kayak and boat limits can read the higher of the
// two models. A feed without it freezes exactly as before.
//
// Wave 2 ec (AGE-2378): when the intelligence feed carries ECMWF IFS 0.25 degree wind and ECMWF WAM waves (the second
// opinion the app's comfort rating already reads), each hour keeps their values at the same time as `ecmwf` (ecmwfOf) and
// the day keeps the runs as `ecmwf`, so pier, kayak and boat limits can read the rougher model. A feed without it freezes
// exactly as before.
//
// Wave 2 ob (AGE-2378): when the daily feed carries its CDIP real-time wave buoys (sources wave-buoys, registry D0075)
// with status ok, the day keeps the records of the region's measuring buoys as `buoys` (buoysOf), so an answer can say
// what the nearest buoy measured before the day. A feed without it freezes exactly as before.
//
// Wave 2 wl (AGE-2378): when the daily feed carries its NOAA CO-OPS observed water level (sources water-level, registry
// D0094) with status ok, the day keeps the station's readings as `water_level` (gaugeOf), so an answer can say how the
// measured high and low waters compared with the tide predictions it reads. A feed without it freezes exactly as before.
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {stretchLines, NEAR_REGION} from './build-fish-brain-spots.mjs';

const ROOT = new URL('../../', import.meta.url);
export const OUT = 'catalog/advisor/fish-brain-day.json';
export const VERSION = 'fb04-day-v1';
const TZ = 'America/Los_Angeles', POINTS = ['north', 'central', 'south', 'avila'], FIRST_HOUR = 4, LAST_HOUR = 17, NEAR_M = 200;
const WIND_MODEL = 'gfs_global', WAVE_MODEL = 'ncep_gfswave016';

const rad = d => d * Math.PI / 180;
const local = new Intl.DateTimeFormat('en-CA', {timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'longOffset'});
/** {date: 'YYYY-MM-DD', hour, iso: local ISO with offset} for an epoch second. */
function localTime(epoch) {
  const p = Object.fromEntries(local.formatToParts(new Date(epoch * 1000)).map(x => [x.type, x.value]));
  const hour = +p.hour % 24, offset = p.timeZoneName.replace('GMT', '') || '+00:00';
  return {date: `${p.year}-${p.month}-${p.day}`, hour, iso: `${p.year}-${p.month}-${p.day}T${String(hour).padStart(2, '0')}:${p.minute}:00${offset}`};
}
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const iso = s => new Date(s * 1000).toISOString().replace('.000Z', 'Z');

/** Metres from point q to segment ab, all [lon, lat], in local metres about q. */
function segMetres(q, a, b) {
  const kx = 111_320 * Math.cos(rad(q[1])), ky = 110_540;
  const [ax, ay, bx, by] = [(a[0] - q[0]) * kx, (a[1] - q[1]) * ky, (b[0] - q[0]) * kx, (b[1] - q[1]) * ky];
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy, t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}
const inRing = ([x, y], ring) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
const polygons = g => (g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : []);
const inside = (q, g) => polygons(g).some(([outer, ...holes]) => inRing(q, outer) && !holes.some(h => inRing(q, h)));
const edgeMetres = (q, g) => Math.min(...polygons(g).flat().flatMap(r => r.slice(1).map((p, i) => segMetres(q, r[i], p))));

/** Wave 2 (m): metres between segments pq and ab (all [lon, lat]) in local metres about p; 0 when they meet (or lie on
 *  one line, which is counted as meeting). The scale (111 320 m x cos(lat) per degree of longitude, 110 540 m per degree
 *  of latitude) is a little under the WGS84 lengths on this coast, so a distance is never overstated. */
export function segSegMetres(p, q, a, b) {
  const kx = 111_320 * Math.cos(rad(p[1])), ky = 110_540;
  const xy = r => [(r[0] - p[0]) * kx, (r[1] - p[1]) * ky];
  const [P, Q, A, B] = [[0, 0], xy(q), xy(a), xy(b)];
  const side = (o, u, v) => (u[0] - o[0]) * (v[1] - o[1]) - (u[1] - o[1]) * (v[0] - o[0]);
  if (side(P, Q, A) * side(P, Q, B) <= 0 && side(A, B, P) * side(A, B, Q) <= 0) return 0;
  const toSeg = (r, u, v) => {
    const dx = v[0] - u[0], dy = v[1] - u[1], l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((r[0] - u[0]) * dx + (r[1] - u[1]) * dy) / l2)) : 0;
    return Math.hypot(u[0] + t * dx - r[0], u[1] + t * dy - r[1]);
  };
  return Math.min(toSeg(P, A, B), toSeg(Q, A, B), toSeg(A, P, Q), toSeg(B, P, Q));
}

/** Wave 2 (m): one shore line (or several, never joined) against every protected area by its segments, not by sampled
 *  points, so a boundary that passes between two vertices is never missed: `inside` (every vertex in one and no segment
 *  meeting its edge), `touches` (a vertex in one, or a segment within NEAR_M of its edge) or nothing. */
export function lineScreen(mpas, lines) {
  const pts = lines.flat(), segs = lines.flatMap(l => (l.length > 1 ? l.slice(1).map((q, i) => [l[i], q]) : [[l[0], l[0]]]));
  return mpas.flatMap(m => {
    let near = Infinity;
    edges: for (const r of polygons(m.geometry).flat()) for (let i = 1; i < r.length; i++) for (const [p, q] of segs) {
      near = Math.min(near, segSegMetres(p, q, r[i - 1], r[i]));
      if (near === 0) break edges;
    }
    const ins = pts.map(q => inside(q, m.geometry));
    return ins.every(Boolean) && near > 0 ? [{name: m.properties.NAME, how: 'inside'}]
      : ins.some(Boolean) || near <= NEAR_M ? [{name: m.properties.NAME, how: 'touches'}] : [];
  });
}

const r5 = ([lon, lat]) => [Math.round(lon * 1e5) / 1e5, Math.round(lat * 1e5) / 1e5];

/**
 * Wave 2 (m, AGE-2378): for each shore place the place screen says only touches a protected area (part in or within
 * NEAR_M, none wholly inside), every one of its index stretches (or pieces) screened on its own segments (lineScreen):
 * `stretches[id]` empty is a stretch at least NEAR_M outside every area on the published geometry, and `ends[id]` gives
 * that clear stretch's two ends (lon, lat, 5 decimals) so an answer can name it. The stretch's points come from the
 * spots builder's own cut (stretchLines; a piece is its piece_of.vertices slice); a stretch the cut does not give back
 * with its vertex count is an error, never a clear stretch.
 */
export function stretchScreen(mpas, habitat, shore, places) {
  const stretches = {}, ends = {};
  for (const f of habitat.features) {
    const hits = places[f.properties.id];
    if (!hits?.length || hits.some(h => h.how === 'inside')) continue;
    const lines = new Map(stretchLines(f).map(s => [s.sid, s.points]));
    for (const s of shore.filter(x => x.habitat_id === f.properties.id)) {
      const line = lines.get(s.piece_of?.id ?? s.id);
      const pts = !line ? null : s.piece_of ? line.slice(s.piece_of.vertices[0], s.piece_of.vertices[1] + 1) : line;
      if (!pts || pts.length !== s.vertices) throw new Error(`stretch ${s.id} is not the spots builder's cut of ${f.properties.id}`);
      stretches[s.id] = lineScreen(mpas, [pts]);
      if (!stretches[s.id].length) ends[s.id] = [r5(pts[0]), r5(pts[pts.length - 1])];
    }
  }
  return {stretches, ends};
}

/** Closure screen for each place: [{name, how: 'inside' | 'touches'}], empty when clear. Wave 2 (m): a shore place by
 *  the segments of its public beach line (lineScreen), not by its vertices alone. */
export function closureScreen(mpas, habitat, sea) {
  const out = {};
  for (const f of habitat.features) {
    out[f.properties.id] = lineScreen(mpas, f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates);
  }
  for (const c of sea) {
    out[c.id] = mpas.flatMap(m => {
      const d = edgeMetres(c.centre, m.geometry), isIn = inside(c.centre, m.geometry);
      return isIn && d > c.radius_m ? [{name: m.properties.NAME, how: 'inside'}] : isIn || d <= c.radius_m + NEAR_M ? [{name: m.properties.NAME, how: 'touches'}] : [];
    });
  }
  return out;
}

/** The bulletin point each forecast point reads its wave systems from (wave 2 e6): 46215 is GFS-Wave's nearest point to
 *  Port San Luis (CDIP 076 Diablo Canyon). */
export const SYSTEMS_POINT = {point: 'avila', station: '46215'};
const M_TO_FT = 1 / 0.3048;
const r2 = x => Math.round(x * 100) / 100;

/** A GFS-Wave station bulletin (WAVEWATCH III `.bull`): station, position, model run and, by epoch second, the total
 *  height (m), the count of systems over 0.15 m not in the table and every listed system (m, s, direction TOWARD).
 *  Throws on anything it cannot read, so a changed format never reads as calm; a row that breaks the table's shape is
 *  left out (its hour has no systems) and listed in `rejected`. */
export function parseBulletin(text) {
  const loc = /Location\s*:\s*(\S+)\s+\(\s*(\d+(?:\.\d+)?)([NS])\s+(\d+(?:\.\d+)?)([EW])\s*\)/.exec(text);
  const cyc = /Cycle\s*:\s*(\d{4})(\d\d)(\d\d)\s+(\d{1,2})\s+UTC/.exec(text);
  if (!loc || !cyc) throw new Error('the wave bulletin has no Location or Cycle line');
  const [y, mo, d, hh] = cyc.slice(1).map(Number);
  const run = Date.UTC(y, mo - 1, d, hh) / 1000;
  const rows = new Map(), rejected = [];
  let last = run - 3600, seen = false;
  for (const line of text.split('\n')) {
    const cells = line.trim().split('|').map(s => s.trim());
    const dh = /^(\d{1,2})\s+(\d{1,2})$/.exec(cells[1] ?? '');
    if (cells[0] !== '' || !dh) continue;
    // The row's day of month and hour, on the first such instant after the previous row (a bulletin spans < 17 days).
    let t = null;
    for (let k = 0; k < 40 && t === null; k++) {
      const c = new Date((last + 3600 * (k + 1)) * 1000);
      if (c.getUTCDate() === +dh[1] && c.getUTCHours() === +dh[2]) t = last + 3600 * (k + 1);
    }
    const head = /^(?:(\d+\.\d+)\s+)?(\d+)(?:\s+(\d+))?$/.exec(cells[2] ?? '');
    if (t === null || !head) throw new Error(`the wave bulletin row "${line.trim()}" cannot be read`);
    if (!seen && t !== run) throw new Error(`the wave bulletin's first row "${line.trim()}" is not its run time`);
    seen = true; last = t;
    // A row with no total (the model has no sea state at the point that hour) gives the hour no row: it fails closed.
    if (head[1] === undefined) continue;
    const sys = cells.slice(3, -1), listed = sys.filter(Boolean);
    const fields = listed.map(c => {
      const m = /^(\*\s*)?(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+)$/.exec(c);
      if (!m) throw new Error(`the wave bulletin cell "${c}" cannot be read`);
      return {m: +m[2], s: +m[3], toward: +m[4], local_wind: !!m[1]};
    });
    // The table's shape: six system cells; the n systems over 0.05 m listed up to six, with no blank cell before a listed
    // one; x (systems over 0.15 m left out) only past the sixth; directions 0-360. Every row with a total in the 918
    // points of the 2026-12-10 00Z run keeps it. A row that breaks it gives its hour no systems (it fails closed, as an
    // hour with no row), since a blanked or cut-off system could be the one from the open side.
    const n = +head[2], unlisted = head[3] === undefined ? 0 : +head[3];
    const why = cells.length !== 10 || cells[9] !== '' ? `it has ${cells.length - 4 + (cells[cells.length - 1] === '' ? 0 : 1)} system cells, not 6`
      : sys.some((c, i) => !c && sys.slice(i + 1).some(Boolean)) ? 'a system cell before a listed one is blank'
        : listed.length !== Math.min(n, 6) ? `it lists ${listed.length} systems of the ${n} it counts`
          : unlisted > Math.max(0, n - 6) ? `it counts ${unlisted} systems left out of ${n}, more than past the sixth`
            : fields.some(f => f.toward > 360) ? 'a direction is over 360°' : null;
    if (why) { rejected.push({at: iso(t), why}); continue; }
    rows.set(t, {total_m: +head[1], n, unlisted, fields});
  }
  if (!rows.size) throw new Error('the wave bulletin has no rows');
  const lat = +loc[2] * (loc[3] === 'S' ? -1 : 1), lon = +loc[4] * (loc[5] === 'W' ? -1 : 1);
  return {station: loc[1], latitude: lat, longitude: lon, position: `${loc[2]}${loc[3]} ${loc[4]}${loc[5]}`, run: iso(run), rows, rejected};
}

/** One hour's systems from a bulletin row: heights in ft, direction FROM (the bulletin gives TOWARD). */
const systemsOf = (row, at) => ({at, total_ft: r2(row.total_m * M_TO_FT), unlisted: row.unlisted,
  fields: row.fields.map(f => ({ft: r2(f.m * M_TO_FT), s: f.s, from: (f.toward + 180) % 360}))});

/** Wave 2 wt: how far from an index place a satellite cell is kept (the 5 km grid's cells next to the shore are land). */
export const SST_NEAR_KM = 10;
/** Kilometres between two [lon, lat] points (the scale segMetres uses, a little short on this coast). */
const km = (a, b) => Math.hypot((a[0] - b[0]) * 111.32 * Math.cos(rad((a[1] + b[1]) / 2)), (a[1] - b[1]) * 110.54);

/**
 * Wave 2 wt (AGE-2378): the daily feed's satellite sea surface temperature for the day, or null when the feed has none
 * (missing, not ok, no samples, or not in degrees C). Kept: each cell of the analysis time that is water (mask 1 when the
 * mask is given) with a reading, within SST_NEAR_KM of an index place (a shore stretch's ends, a pier's or sea cell's
 * centre), as [lon, lat, deg C]; a cell from another time is never kept.
 */
export function sstOf(daily, index) {
  const src = daily.sources?.sst, d = src?.data;
  if (src?.status !== 'ok' || !Array.isArray(d?.samples) || d.units?.analysed_sst !== 'degree_C' || !d.sample_at) return null;
  const places = [...index.shore.flatMap(s => s.ends ?? []), ...(index.pier ?? []).map(p => p.centre), ...index.sea.map(c => c.centre)];
  const cells = d.samples.filter(c => c.time === d.sample_at && (c.mask === undefined || c.mask === 1)
    && [c.longitude, c.latitude, c.analysed_sst].every(v => num(v) !== null))
    .map(c => [Math.round(c.longitude * 1e3) / 1e3, Math.round(c.latitude * 1e3) / 1e3, r2(c.analysed_sst)])
    .filter(c => places.some(p => km(p, c) <= SST_NEAR_KM));
  return {id: 'sst', name: src.name, url: src.url, dataset: d.dataset ?? null, licence: d.license ?? null, sample_at: d.sample_at,
    checked_at: src.checked_at ?? null, retrieved_at: src.data_retrieved_at ?? src.checked_at ?? null, max_age_hours: src.max_age_hours ?? null,
    cell_deg: d.native_resolution_degrees ?? null, near_km: SST_NEAR_KM, units: 'degree_C', cells};
}

/** Wave 2 cw: the NWS coastal waters forecast zones kept: PZZ645, Point Piedras Blancas to Point Sal out to 10 NM, the
 *  zone every launch's fishing areas lie in (tests/test_fish_brain_marine.mjs checks the index against 10 NM). */
export const CWF_ZONES = ['PZZ645'];

/**
 * Wave 2 cw (AGE-2378): the daily feed's NWS coastal waters forecast for each CWF_ZONES zone (sources
 * coastal-forecast-<zone>, the forecaster's text as published), or null when none is ok. Kept per zone: its name, office,
 * issue, expiry and retrieval times, headlines and every period whose name, start, end and text are given, with the
 * feed's parsed wind, gust and seas numbers (null when the text gives none). A zone missing or not ok is left out.
 */
export function cwfOf(daily) {
  const zones = {};
  for (const zone of CWF_ZONES) {
    const src = daily.sources?.[`coastal-forecast-${zone}`], d = src?.data;
    if (src?.status !== 'ok' || d?.zone !== zone || !d.issued_at || !Array.isArray(d.periods)) continue;
    const periods = d.periods.filter(p => typeof p?.name === 'string' && typeof p.text === 'string' && p.text.trim()
      && Number.isFinite(Date.parse(p.start)) && Number.isFinite(Date.parse(p.end)))
      .map(p => ({name: p.name, start: p.start, end: p.end, text: p.text.trim(), wind_kt: [num(p.wind_kt_min), num(p.wind_kt_max)],
        gust_kt: num(p.gust_kt), seas_ft: [num(p.seas_ft_min), num(p.seas_ft_max)]}));
    if (!periods.length) continue;
    zones[zone] = {zone, zone_name: d.zone_name ?? zone, office: d.office ?? null, url: src.url, issued_at: d.issued_at,
      expires_at: d.expires_at ?? null, retrieved_at: src.data_retrieved_at ?? src.checked_at ?? null,
      headlines: (d.headlines ?? []).filter(h => typeof h === 'string' && h.trim()), periods};
  }
  return Object.keys(zones).length ? zones : null;
}

/** Wave 2 hr: the daily feed's HRRR source (registry D0090), and how far apart two of its steps may be for an hour
 *  between them to read them (its steps are hourly to 17 h, then 3-hourly to 48 h). */
export const HRRR_SOURCE = 'hrrr-wind';
const HRRR_GAP_S = 3 * 3600;

/**
 * Wave 2 hr (AGE-2378): the daily feed's NOAA HRRR 3 km wind and gust (sources hrrr-wind, one statewide NOMADS read of
 * one synoptic run) at this region's forecast points, or null when the feed has none ok. A point is read only when the
 * feed gives the same coordinates and a sea cell (a land cell's wind is over land). Each hour of a read point gets `hrrr`
 * when the run covers it: the run's wind and gust at that hour, or, between two steps at most 3 h apart, the higher of the
 * two (so a gust between steps is never under-read). An hour past the run's last step, before its first, or with either
 * value missing gets none; nor do points not read (nearer points from another feed, a land cell). Mutates `points`.
 */
export function hrrrOf(daily, f, points) {
  const src = daily.sources?.[HRRR_SOURCE], d = src?.data;
  if (src?.status !== 'ok' || !Number.isFinite(Date.parse(d?.cycle)) || !Array.isArray(d.points)) return null;
  const read = {};
  let last = null;
  for (const name of POINTS) {
    const rp = f.requested_points.find(p => p[0] === name);
    const hp = rp && d.points.find(p => p?.cell === 'sea' && num(p.latitude) === rp[1] && num(p.longitude) === rp[2] && Array.isArray(p.hours));
    if (!hp) continue;
    const steps = hp.hours.map(h => ({t: Date.parse(h?.time) / 1000, wind: num(h?.wind_kn), gust: num(h?.gust_kn)}))
      .filter(s => Number.isFinite(s.t)).sort((a, b) => a.t - b.t);
    if (!steps.length) continue;
    const top = (a, b, k) => (a[k] === null || b[k] === null ? null : Math.max(a[k], b[k]));
    for (const h of points[name].hours) {
      const i = steps.findIndex(s => s.t >= h.epoch), s = steps[i];
      const [a, b] = !s ? [] : s.t === h.epoch ? [s, s] : i > 0 && s.t - steps[i - 1].t <= HRRR_GAP_S ? [steps[i - 1], s] : [];
      const wind = a ? top(a, b, 'wind') : null, gust = a ? top(a, b, 'gust') : null;
      if (wind !== null && gust !== null) h.hrrr = {wind_kt: wind, gust_kt: gust};
    }
    read[name] = {name: typeof hp.name === 'string' ? hp.name : null, latitude: rp[1], longitude: rp[2]};
    last = Math.max(last ?? -Infinity, steps.at(-1).t);
  }
  if (!Object.keys(read).length) return null;
  return {id: HRRR_SOURCE, name: src.name ?? null, url: src.url ?? null, run: iso(Date.parse(d.cycle) / 1000),
    checked_at: src.checked_at ?? null, retrieved_at: Number.isFinite(Date.parse(src.data_retrieved_at)) ? src.data_retrieved_at : null, last_step: iso(last), points: read};
}

/** Wave 2 ec: the second-opinion models the app's comfort rating already reads (web/score.ts rateComfort: the rougher
 *  of NOAA and ECMWF wind, seas and consistent gust), and the units the feed must give each value in. */
export const EC_WIND = 'ecmwf_ifs025', EC_WAVE = 'ecmwf_wam';
const EC_ROLES = [['wind', EC_WIND, {wind_speed_10m: 'kn', wind_gusts_10m: 'kn'}], ['waves', EC_WAVE, {wave_height: 'ft'}]];

/** Wave 2 ec: the ECMWF runs an intelligence feed's forecast block `f` carries ({wind, waves}: id, run, available_at),
 *  each null when the model is absent or gives no run start. */
export function ecmwfRuns(f) {
  return Object.fromEntries(EC_ROLES.map(([role, id]) => {
    const m = f?.models?.[id], run = m?.meta?.last_run_initialisation_time, avail = m?.meta?.last_run_availability_time;
    return [role, Number.isFinite(run) && Array.isArray(m.data) ? {id, run: iso(run), available_at: Number.isFinite(avail) ? iso(avail) : null} : null];
  }));
}

/**
 * Wave 2 ec (AGE-2378): the same feed's ECMWF IFS 0.25 degree wind and gust and ECMWF WAM wave height at the named
 * points, on each frozen hour with the same timestamp: `ecmwf` = {wind_kt, gust_kt, wave_ft}, each null where that model
 * has no value or is not read, set only when one is a number. A model is read at a point only when it gives the hour
 * times and its values in kn / ft there; `points` keeps each read point's grid cell [lat, lon] per model (the 0.25
 * degree cell nearest the point, as the feed returned it) and `retrieved_at`, the time the feed these values came in was
 * generated (`retrievedAt`; null when it gives none), which the limits check against the time they are evaluated as of
 * (ecmwfCheck). Null when no point is read. Mutates `points`.
 */
export function ecmwfOf(f, names, points, retrievedAt = null) {
  const runs = ecmwfRuns(f), read = {};
  for (const name of names) {
    const i = f.requested_points.findIndex(p => p[0] === name);
    if (i < 0) continue;
    const series = {};
    for (const [role, id, units] of EC_ROLES) {
      const d = runs[role] && f.models[id].data[i];
      if (d && Array.isArray(d.hourly?.time) && Object.entries(units).every(([k, u]) => d.hourly_units?.[k] === u && Array.isArray(d.hourly[k])))
        series[role] = {h: d.hourly, cell: [num(d.latitude), num(d.longitude)]};
    }
    if (!Object.keys(series).length) continue;
    const at = (role, k, t) => { const s = series[role], j = s ? s.h.time.indexOf(t) : -1; return j < 0 ? null : num(s.h[k][j]); };
    for (const h of points[name].hours) {
      const e = {wind_kt: at('wind', 'wind_speed_10m', h.epoch), gust_kt: at('wind', 'wind_gusts_10m', h.epoch), wave_ft: at('waves', 'wave_height', h.epoch)};
      if (e.wind_kt !== null || e.gust_kt !== null || e.wave_ft !== null) h.ecmwf = e;
    }
    read[name] = {...Object.fromEntries(Object.entries(series).map(([role, s]) => [role, s.cell])),
      retrieved_at: Number.isFinite(Date.parse(retrievedAt)) ? retrievedAt : null};
  }
  return Object.keys(read).length ? {...runs, points: read} : null;
}

/** Wave 2 ob: the measuring wave buoys a place may read (CDIP Waverider buoys the daily feed's wave-buoys source carries in
 *  this region), with position, depth and exposure from their NDBC station pages (read 2026-12-12). 46286 sits inside
 *  San Luis Obispo Bay in the lee of Point San Luis (catalog/station-failover.json rejects it as a backup for the open
 *  coast for that reason); it is marked sheltered and read only beside an open-coast buoy, so it never stands alone for a
 *  place. NDBC 46028 (Cape San Martin) is 55 NM WNW of Morro Bay, farther than BUOY_NEAR_KM from every place, so it is
 *  not listed. */
export const BUOYS = [
  {wmo: '46215', cdip: '076', name: 'Diablo Canyon', lonlat: [-120.859, 35.204], depth_m: 27, setting: 'open coast',
    page: 'https://www.ndbc.noaa.gov/station_page.php?station=46215'},
  {wmo: '46286', cdip: '285', name: 'Avila Beach nearshore', lonlat: [-120.737, 35.164], depth_m: 15, setting: 'inside San Luis Obispo Bay, in the lee of Point San Luis',
    sheltered: true, page: 'https://www.ndbc.noaa.gov/station_page.php?station=46286'},
];
/** Wave 2 ob: the farthest a place may be from the buoy it reads. */
export const BUOY_NEAR_KM = 25;

/**
 * Wave 2 ob (AGE-2378): what the region's measuring wave buoys recorded (the daily feed's CDIP real-time wave buoys,
 * sources wave-buoys, registry D0075, good-QC records of its last 6 h), or null when the source is not ok or carries none
 * of BUOYS. Kept per buoy: its BUOYS entry and every record with a time and a height, as {t, ft (significant height),
 * tp_s (peak period), from (peak direction FROM, deg true)}, oldest first; plus the source's check and retrieval times
 * and age limit. Its retrieval never moves as_of.
 */
export function buoysOf(daily) {
  const src = daily.sources?.['wave-buoys'], st = src?.data?.stations;
  if (src?.status !== 'ok' || !Array.isArray(st)) return null;
  const stations = BUOYS.flatMap(b => {
    const s = st.find(x => x?.wmo === b.wmo);
    const obs = (Array.isArray(s?.observations) ? s.observations : [])
      .filter(o => Number.isFinite(Date.parse(o?.time)) && num(o.waveHs) !== null)
      .map(o => ({t: iso(Date.parse(o.time) / 1000), ft: r2(o.waveHs * M_TO_FT), tp_s: num(o.waveTp), from: num(o.waveDp)}))
      .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
    return obs.length ? [{...b, obs}] : [];
  });
  if (!stations.length) return null;
  return {id: 'wave-buoys', name: src.name ?? null, url: src.url ?? null, checked_at: src.checked_at ?? null,
    retrieved_at: Number.isFinite(Date.parse(src.data_retrieved_at)) ? src.data_retrieved_at : null, max_age_hours: num(src.max_age_hours) ?? 6,
    near_km: BUOY_NEAR_KM, stations};
}

/**
 * Wave 2 wl (AGE-2378): the daily feed's observed water level at the region's tide station (sources water-level, registry
 * D0094: NOAA CO-OPS preliminary 6-minute readings, kept on the hour plus the latest), or null when the source is not ok,
 * names no station or datum, or carries no reading. Kept: the station and datum, every reading with a time and a height
 * as {t, ft} oldest first, and the source's check and retrieval times and age limit, so an answer can say how the
 * measured high and low waters compared with the predictions it reads (server/advisor/fish-brain-gauge.ts). Its
 * retrieval never moves as_of.
 */
export function gaugeOf(daily) {
  const src = daily.sources?.['water-level'], d = src?.data;
  if (src?.status !== 'ok' || typeof d?.station !== 'string' || typeof d.datum !== 'string' || !Array.isArray(d.observations)) return null;
  const obs = d.observations.filter(o => Number.isFinite(Date.parse(o?.time)) && num(o.height_ft) !== null)
    .map(o => ({t: iso(Date.parse(o.time) / 1000), ft: o.height_ft})).sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  if (!obs.length) return null;
  return {id: 'water-level', name: src.name ?? null, url: src.url ?? null, station: d.station, datum: d.datum, checked_at: src.checked_at ?? null,
    retrieved_at: Number.isFinite(Date.parse(src.data_retrieved_at)) ? src.data_retrieved_at : null, max_age_hours: num(src.max_age_hours) ?? 6, obs};
}

/** Wave 2 rw: the daily feed source that watches CDFW's In-season changes page. */
export const RULES_PAGE_SOURCE = 'rules-inseason';
/** Wave 2 gw: the daily feed source that watches CDFW's Groundfish Summary page. */
export const GROUNDFISH_PAGE_SOURCE = 'rules-groundfish';
/** Wave 2 mw: the daily feed sources that watch CDFW's protected-area pages (server/advisor/fish-brain-rules-watch.ts MPA_PAGES). */
export const MPA_PAGE_SOURCES = Object.freeze(['mpa-buchon', 'mpa-cambria']);
/** Wave 2 bk: the daily feed sources that watch the CDFW booklet and General ocean fishing rules page (BOOK_PAGES). */
export const BOOK_PAGE_SOURCES = Object.freeze(['rules-book', 'rules-gear']);

/**
 * Wave 2 rw (AGE-2378): the daily feed's watch of CDFW's In-season changes page (a page watch: the status, retrieval and
 * hash of the page's text and links, never a reading of it). Kept as published whatever its status, so an answer can say
 * why it cannot use it; a feed without the source gives status 'missing' (no answer from that day reaches go, and the
 * method names no watch). Its retrieval never moves as_of. Wave 2 gw: the same for another page-watch `source` (the
 * Groundfish Summary page).
 */
export function rulesPageOf(daily, source = RULES_PAGE_SOURCE) {
  const src = daily.sources?.[source];
  if (!src || typeof src !== 'object') return {id: source, name: null, url: null, status: 'missing', checked_at: null, retrieved_at: null,
    max_age_hours: 36, normalization: null, content_sha256: null};
  const d = src.data ?? {};
  return {id: source, name: src.name ?? null, url: src.url ?? null, status: typeof src.status === 'string' ? src.status : 'missing',
    checked_at: src.checked_at ?? null, retrieved_at: Number.isFinite(Date.parse(src.data_retrieved_at)) ? src.data_retrieved_at : null,
    max_age_hours: num(src.max_age_hours) ?? 36, normalization: typeof d.normalization === 'string' ? d.normalization : null,
    content_sha256: typeof d.content_sha256 === 'string' ? d.content_sha256 : null};
}

/** One forecast point's hours of `date` (local FIRST_HOUR-LAST_HOUR) from an intelligence feed's forecast block `f`:
 *  GFS wind and gust, GFS-Wave total and partitions, and rain and weather code when published. Throws when the point or
 *  its hours are missing ("no <date> hours at <point>" when the run has none for the date). */
function pointHours(f, name, date) {
  const wind = f.models[WIND_MODEL], wave = f.models[WAVE_MODEL];
  const i = f.requested_points.map(p => p[0]).indexOf(name);
  if (i < 0) throw new Error(`no forecast point ${name}`);
  const w = wind.data[i]?.hourly, s = wave.data[i]?.hourly;
  if (!w || !s) throw new Error(`no hourly data at ${name}`);
  const hours = [];
  for (let j = 0; j < s.time.length; j++) {
    const t = localTime(s.time[j]);
    if (t.date !== date || t.hour < FIRST_HOUR || t.hour > LAST_HOUR) continue;
    const k = w.time.indexOf(s.time[j]);
    const part = (kind, h, p, d) => (num(s[h]?.[j]) === null ? null : {kind, ft: num(s[h][j]), s: num(s[p]?.[j]), from: num(s[d]?.[j])});
    const given = [part('swell', 'swell_wave_height', 'swell_wave_period', 'swell_wave_direction'),
      part('secondary swell', 'secondary_swell_wave_height', 'secondary_swell_wave_period', 'secondary_swell_wave_direction'),
      part('wind sea', 'wind_wave_height', 'wind_wave_period', 'wind_wave_direction')].filter(Boolean);
    // Wave 2 e5 (AGE-2378): a train with a height but no direction keeps its height in `undirected` (only when there is
    // one, so a complete hour is frozen as before); a train with no height is not given at all.
    const undirected = given.filter(p => p.from === null).map(({kind, ft, s: period}) => ({kind, ft, s: period}));
    // Wave 2 rn (AGE-2378): the same GFS run's rain (mm over the hour before t), kept only when the feed publishes it,
    // so a feed without it freezes exactly as before.
    const rain = Array.isArray(w.precipitation) ? {rain_mm: k < 0 ? null : num(w.precipitation[k])} : {};
    // Wave 2 tl (AGE-2378): the same GFS run's WMO weather code for the hour, kept only when the feed publishes it.
    const wx = Array.isArray(w.weather_code) ? {wx_code: k < 0 ? null : num(w.weather_code[k])} : {};
    hours.push({t: t.iso, epoch: s.time[j],
      wind_kt: k < 0 ? null : num(w.wind_speed_10m[k]), gust_kt: k < 0 ? null : num(w.wind_gusts_10m[k]), wind_from: k < 0 ? null : num(w.wind_direction_10m[k]),
      ...rain, ...wx, wave_ft: num(s.wave_height[j]),
      parts: given.filter(p => p.from !== null), ...(undirected.length ? {undirected} : {})});
  }
  if (!hours.length) throw new Error(`no ${date} hours at ${name}`);
  const [, lat, lon] = f.requested_points[i];
  return {latitude: lat, longitude: lon, hours};
}

/** The frozen day from the two published feeds (parsed) and their raw texts (and, optionally, the wave bulletin's and,
 *  wave 2 np, the same run's Cambria and San Simeon intelligence feed). */
export function freezeDay({intelText, dailyText, date, root = ROOT, systemsText = null, nearText = null}) {
  const intel = JSON.parse(intelText), daily = JSON.parse(dailyText);
  const region = JSON.parse(readFileSync(new URL(`regions/${intel.region_id}/region.json`, root), 'utf8'));
  const index = JSON.parse(readFileSync(new URL('catalog/advisor/fish-brain-spots.json', root), 'utf8'));
  const reviewed = JSON.parse(readFileSync(new URL(`catalog/shore-habitat/${intel.region_id}.geojson`, root), 'utf8'));
  // Wave 2 (AGE-2378): the public shore places the index adds are screened too (catalog/advisor/fish-brain-shore-public.geojson).
  const pub = JSON.parse(readFileSync(new URL('catalog/advisor/fish-brain-shore-public.geojson', root), 'utf8'));
  const habitat = {...reviewed, features: [...reviewed.features, ...(pub.regionId === intel.region_id ? pub.features : [])]};
  const f = intel.forecast;
  const wind = f.models[WIND_MODEL], wave = f.models[WAVE_MODEL];
  if (!wind || !wave) throw new Error('the intelligence feed has no GFS wind or GFS-Wave model');
  const points = {};
  for (const name of POINTS) points[name] = pointHours(f, name, date);
  // Wave 2 np: every nearer point the index names, from the same run's feed for the region north of Point Estero.
  let near = null;
  if (nearText !== null) {
    const ni = JSON.parse(nearText), nf = ni.forecast;
    if (ni.region_id !== NEAR_REGION) throw new Error(`the --near feed is for ${ni.region_id}, not ${NEAR_REGION}`);
    const nw = nf?.models?.[WIND_MODEL], nv = nf?.models?.[WAVE_MODEL];
    if (!nw || !nv) throw new Error('the --near feed has no GFS wind or GFS-Wave model');
    if (nw.meta.last_run_initialisation_time !== wind.meta.last_run_initialisation_time || nv.meta.last_run_initialisation_time !== wave.meta.last_run_initialisation_time)
      throw new Error('the --near feed is from other GFS or GFS-Wave runs than the main feed');
    const ids = [...new Set([...index.shore, ...(index.pier ?? [])].map(p => p.nearer_point?.id).filter(Boolean))].sort();
    for (const id of ids) {
      if (Object.hasOwn(points, id)) throw new Error(`nearer point ${id} is also a ${intel.region_id} point`);
      points[id] = pointHours(nf, id, date);
    }
    near = {path: `feeds/regions/${NEAR_REGION}/intelligence.json`, generated_at: ni.generated_at, sha256: createHash('sha256').update(nearText).digest('hex'), points: ids};
  }
  const zones = region.marine_zones ?? {}, alerts = {};
  for (const [role, zone] of Object.entries(zones)) {
    const src = daily.sources[`alerts-${zone}`];
    alerts[zone] = {role, checked_at: src?.data?.issued_at ?? null, status: src?.status ?? 'missing',
      alerts: (src?.data?.alerts ?? []).map(a => ({event: a.event, severity: a.severity ?? null, onset: a.onset ?? a.effective ?? null, ends: a.ends ?? a.expires ?? null}))};
  }
  const mpa = daily.sources['mpa-boundaries'];
  const features = mpa?.data?.geojson?.features ?? [];
  if (!features.length) throw new Error('the daily feed has no DS582 protected-area geometry');
  const sha = text => createHash('sha256').update(text).digest('hex');
  // Wave 2 e6: the same run's wave systems at the bulletin point, on the forecast point that reads them.
  let systems = null;
  if (systemsText !== null) {
    const b = parseBulletin(systemsText), waveRun = iso(wave.meta.last_run_initialisation_time);
    if (b.station !== SYSTEMS_POINT.station) throw new Error(`the wave bulletin is for point ${b.station}, not ${SYSTEMS_POINT.station}`);
    if (b.run !== waveRun) throw new Error(`the wave bulletin is from run ${b.run}, not the GFS-Wave run ${waveRun} the day reads`);
    const at = `the GFS-Wave run ${b.run} bulletin at point ${b.station} (${b.position})`;
    for (const h of points[SYSTEMS_POINT.point].hours) {
      const row = b.rows.get(h.epoch);
      if (row) h.systems = systemsOf(row, at);
    }
    const [, y, mo, d, hh] = /^(\d{4})-(\d\d)-(\d\d)T(\d\d)/.exec(b.run);
    systems = {path: `noaa-gfs-bdp-pds gfs.${y}${mo}${d}/${hh}/wave/station/gfswave.t${hh}z.bull_tar: gfswave.${b.station}.bull`,
      station: b.station, latitude: b.latitude, longitude: b.longitude, run: b.run, for_point: SYSTEMS_POINT.point, sha256: sha(systemsText)};
  }
  const closuresChecked = mpa.data.checked_at ?? mpa.checked_at ?? null;
  const rainKept = Object.values(points).some(p => p.hours.some(h => Object.hasOwn(h, 'rain_mm')));
  const wxKept = Object.values(points).some(p => p.hours.some(h => Object.hasOwn(h, 'wx_code')));
  const places = closureScreen(features, habitat, [...index.sea, ...(index.pier ?? [])]);
  const sst = sstOf(daily, index);
  const cwf = cwfOf(daily);
  const hrrr = hrrrOf(daily, f, points);
  // Wave 2 ec: the same feed's ECMWF second opinion at this region's points, and at the nearer points only when the --near
  // feed carries the same ECMWF runs (otherwise those points have none, and the answer says so). Each point keeps the
  // generation time of the feed its values came in: a matching run published upstream before as_of does not show these
  // values were retrieved by then, so a --near feed generated after as_of keeps its later time and the limits read it
  // only when evaluated as of that time or later (ecmwfCheck); it never moves as_of.
  let ecmwf = ecmwfOf(f, POINTS, points, intel.generated_at);
  if (near && ecmwf) {
    const nf = JSON.parse(nearText).forecast, nr = ecmwfRuns(nf), mr = ecmwfRuns(f), same = r => JSON.stringify(nr[r]) === JSON.stringify(mr[r]);
    const ne = same('wind') && same('waves') ? ecmwfOf(nf, near.points, points, near.generated_at) : null;
    if (ne) ecmwf = {...ecmwf, points: {...ecmwf.points, ...ne.points}};
  }
  const buoys = buoysOf(daily), gauge = gaugeOf(daily);
  const rulesWatch = rulesPageOf(daily), groundfishWatch = rulesPageOf(daily, GROUNDFISH_PAGE_SOURCE);
  const mpaWatch = MPA_PAGE_SOURCES.map(s => rulesPageOf(daily, s)), bookWatch = BOOK_PAGE_SOURCES.map(s => rulesPageOf(daily, s));
  // The replay time: the latest of the forecast issue and every check the day carries, so no check is from its future.
  // Wave 2 wt: the advice-only SST retrieval does not count, so it never moves the evaluator's boundary (MPA definition
  // reviews, alert and surf checks); waterOf shows a retrieval after the as-of as an unknown instead. Wave 2 cw: nor does
  // the advice-only coastal waters forecast's; marineOf shows one issued or retrieved after the as-of as an unknown.
  // Wave 2 np: nor does the --near feed's: its hours are the main feed's GFS and GFS-Wave runs (refused otherwise), so
  // a Cambria feed published later never moves the boundary that picks the surf issue and alerts in force. Wave 2 hr:
  // nor does the HRRR read's, so a later retrieval never moves the boundary of the alert, surf and closure gates. A
  // retrieval after it is kept as its own, later evaluation time for the wind limits only (wind_as_of); the limits read
  // the HRRR only when it was retrieved by the time they are evaluated as of (windCheck), never on an undated one. Wave 2
  // ob: nor does the advice-only wave buoy read's; the buoy line names a retrieval after the as-of. Wave 2 wl: nor does the
  // advice-only tide gauge read's, named the same way. Wave 2 rw: nor does
  // the rules page watch's; a served answer reads it as of the time it is served, a replay as of its replay time.
  const asOf = iso(Math.max(...[intel.generated_at, daily.generated_at, closuresChecked, ...Object.values(alerts).map(a => a.checked_at)]
    .filter(Boolean).map(t => Date.parse(t) / 1000)));
  const windAsOf = hrrr?.retrieved_at && Date.parse(hrrr.retrieved_at) > Date.parse(asOf) ? hrrr.retrieved_at : null;
  return {
    schema_version: 1, version: VERSION, region_id: intel.region_id, label: 'early, unproven', date, timezone: TZ,
    issued_at: intel.generated_at, as_of: asOf, ...(windAsOf ? {wind_as_of: windAsOf} : {}),
    method: 'One as-issued public forecast day for the FB04 spot evaluator (scripts/advisor/freeze-fish-brain-day.mjs), copied from the published intelligence and daily feeds without change. Directions are degrees true the wind or waves come FROM. Offshore model waves, not surf; alerts as audited by the daily feed, not a live check; closures screened against the published CDFW geometry, not a legal finding. as_of is the latest of the forecast issue, the daily feed and its alert and closure checks: replays run as of it.'
      + (systems ? ` Wave systems: the same GFS-Wave run's station bulletin at point ${systems.station} (sources.systems), every system it lists over 0.05 m per hour, heights in ft and its TOWARD direction turned to FROM; unlisted counts systems over 0.15 m the table left out; an hour whose row breaks the table's shape has no systems.` : '')
      + (rainKept ? ' Rain: rain_mm is the same GFS run\'s precipitation in mm over the hour before each hour\'s time, a model forecast, not a radar or gauge reading.' : '')
      + (wxKept ? ' Weather code: wx_code is the same GFS run\'s WMO weather code for each hour as Open-Meteo publishes it (derived from the model\'s cloud, precipitation and convection fields; 95, 96 and 99 are thunderstorms), a model reading, not an NWS forecast.' : '')
      + (sst ? ` Water: sst is the daily feed's satellite sea surface temperature analysis (${sst.name}) for ${sst.sample_at}, every water cell within ${SST_NEAR_KM} km of an index place as [lon, lat, deg C]; the open-coast sea surface of the grid, not the water in a bay, harbour or the surf, nor at depth.` : '')
      + (cwf ? ` Coastal waters: cwf is the daily feed's NWS coastal waters forecast text for ${Object.keys(cwf).join(', ')} as issued (periods, headlines, and the feed's wind, gust and seas numbers read from the text), a forecaster's zone forecast for the waters, not the surf.` : '')
      + (near ? ` Nearer points: ${near.points.join(', ')} are the same runs' hours at the ${NEAR_REGION} feed's near-shore points (sources.near_intelligence), for the places nearer to them than to this region's points.` : '')
      + (hrrr ? ` HRRR: hrrr is the daily feed's NOAA HRRR 3 km model wind and gust (run ${hrrr.run}, last step ${hrrr.last_step}) at the same coordinates' sea cell for ${Object.keys(hrrr.points).join(', ')}: the run's value at the hour, or the higher of the two steps around it (at most 3 h apart); absent past its last step. A second model forecast, not an observation; its retrieval (data_retrieved_at, retrieved_at) does not move as_of, and the limits read it only when it was retrieved by the time they are evaluated as of: as_of, or wind_as_of (the retrieval, later than as_of) for the wind limits alone.` : '')
      + (ecmwf ? ` ECMWF: ecmwf is the same intelligence feed's ECMWF IFS 0.25 degree wind and gust (run ${ecmwf.wind?.run ?? 'none'}) and ECMWF WAM wave height (run ${ecmwf.waves?.run ?? 'none'}) at the hour, at the 0.25 degree cells the feed returned for ${Object.keys(ecmwf.points).join(', ')} (ecmwf.points); null where a model has no value. The second opinion the app's comfort rating reads; a model forecast, not an observation. It never moves as_of; each point keeps the generation time of the feed its values came in (ecmwf.points[].retrieved_at: this feed's, or the --near feed's for the nearer points), and the limits read a point's values only when evaluated as of that time or later.` : '')
      + (buoys ? ` Wave buoys: buoys is the daily feed's CDIP real-time wave buoy records (${buoys.stations.map(s => `${s.name}, CDIP ${s.cdip}`).join('; ')}) as published: significant height in ft, peak period and peak direction FROM; position, depth and exposure from each buoy's NDBC station page. Measurements before the day, not a forecast; advice only, and its retrieval never moves as_of.` : '')
      + (gauge ? ` Tide gauge: water_level is the daily feed's NOAA CO-OPS observed water level at station ${gauge.station} (${gauge.datum}, ft) as published: preliminary readings on the hour plus the latest, before the day; advice only beside the tide predictions, and its retrieval never moves as_of.` : '')
      + (rulesWatch.status !== 'missing' ? ` Rules watch: rules_watch is the daily feed's watch of CDFW's In-season changes page (${RULES_PAGE_SOURCE}: status, retrieval and the hash of its text and links), not a reading of the page; open rules reach go only while that hash is the pinned one, and its retrieval never moves as_of.` : '')
      + (groundfishWatch.status !== 'missing' ? ` Groundfish watch: groundfish_watch is the daily feed's watch of CDFW's Groundfish Summary page (${GROUNDFISH_PAGE_SOURCE}), kept the same way; a groundfish answer reaches go only while that hash is the pinned one, and its retrieval never moves as_of.` : '')
      + (mpaWatch.some(w => w.status !== 'missing') ? ` Protected-area watch: mpa_watch is the daily feed's watches of CDFW's protected-area pages (${MPA_PAGE_SOURCES.join(', ')}), kept the same way, one per page; a shore or pier answer at a place the closure screen found in or next to one of a page's areas reaches go only while that page's hash is the pinned one, and their retrieval never moves as_of.` : '')
      + (bookWatch.some(w => w.status !== 'missing') ? ` Booklet watch: book_watch is the daily feed's watches of CDFW's ocean sport fishing booklet and General ocean fishing rules page (${BOOK_PAGE_SOURCES.join(', ')}; the booklet's hash is of the file's bytes), kept the same way, one per source; every answer reaches go only while both hashes are the pinned ones, and their retrieval never moves as_of.` : ''),
    sources: {
      intelligence: {path: `feeds/regions/${intel.region_id}/intelligence.json`, generated_at: intel.generated_at, sha256: sha(intelText)},
      daily: {path: `feeds/regions/${intel.region_id}/daily.json`, generated_at: daily.generated_at, sha256: sha(dailyText)},
      spots: {path: 'catalog/advisor/fish-brain-spots.json', version: index.version},
      ...(systems ? {systems} : {}),
      ...(near ? {near_intelligence: near} : {}),
    },
    models: {
      wind: {id: WIND_MODEL, run: iso(wind.meta.last_run_initialisation_time)},
      waves: {id: WAVE_MODEL, run: iso(wave.meta.last_run_initialisation_time)},
    },
    direction: 'from', units: {height: 'ft', period: 's', speed: 'kn', direction: 'deg true'},
    points, alerts,
    closures: {source: 'CDFW DS582', checked_at: closuresChecked, places, ...stretchScreen(features, habitat, index.shore, places)},
    ...(sst ? {sst} : {}),
    ...(cwf ? {cwf} : {}),
    ...(hrrr ? {hrrr} : {}),
    ...(ecmwf ? {ecmwf} : {}),
    ...(buoys ? {buoys} : {}),
    ...(gauge ? {water_level: gauge} : {}),
    rules_watch: rulesWatch,
    groundfish_watch: groundfishWatch,
    mpa_watch: mpaWatch,
    book_watch: bookWatch,
  };
}

export const render = day => `${JSON.stringify(day, null, 1)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), at = args.indexOf('--systems');
  const systemsPath = at < 0 ? null : args.splice(at, 2)[1];
  const nt = args.indexOf('--near'), nearPath = nt < 0 ? null : args.splice(nt, 2)[1];
  const [intelPath, dailyPath, date] = args;
  if (!intelPath || !dailyPath || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || (at >= 0 && !systemsPath) || (nt >= 0 && !nearPath))
    throw new Error('usage: freeze-fish-brain-day.mjs <intelligence.json> <daily.json> <YYYY-MM-DD> [--systems <gfswave.46215.bull>] [--near <cambria-san-simeon intelligence.json>]');
  const day = freezeDay({intelText: readFileSync(intelPath, 'utf8'), dailyText: readFileSync(dailyPath, 'utf8'), date,
    systemsText: systemsPath ? readFileSync(systemsPath, 'utf8') : null, nearText: nearPath ? readFileSync(nearPath, 'utf8') : null});
  writeFileSync(new URL(OUT, ROOT), render(day));
  console.log(`${OUT}: ${date}, issued ${day.issued_at}; wind run ${day.models.wind.run}, waves run ${day.models.waves.run}`);
  for (const r of systemsPath ? parseBulletin(readFileSync(systemsPath, 'utf8')).rejected : []) console.log(`  wave bulletin row ${r.at} left out: ${r.why}`);
  for (const [name, p] of Object.entries(day.points)) console.log(`  ${name}: ${p.hours.length} hours${p.hours.some(h => h.systems) ? `, ${p.hours.filter(h => h.systems).length} with wave systems` : ''}`);
  for (const [place, hits] of Object.entries(day.closures.places)) if (hits.length) console.log(`  closure ${place}: ${hits.map(h => `${h.how} ${h.name}`).join(', ')}`);
  console.log(day.sst ? `  sst: ${day.sst.cells.length} cells, analysis ${day.sst.sample_at}` : '  sst: none in the daily feed');
  console.log(day.cwf ? `  cwf: ${Object.values(day.cwf).map(z => `${z.zone} issued ${z.issued_at}, ${z.periods.length} periods`).join('; ')}` : '  cwf: none in the daily feed');
  console.log(day.hrrr ? `  hrrr: run ${day.hrrr.run} to ${day.hrrr.last_step} at ${Object.keys(day.hrrr.points).join(', ')}` : '  hrrr: none in the daily feed');
  console.log(day.ecmwf ? `  ecmwf: IFS run ${day.ecmwf.wind?.run ?? 'none'}, WAM run ${day.ecmwf.waves?.run ?? 'none'} at ${Object.keys(day.ecmwf.points).join(', ')}` : '  ecmwf: none in the intelligence feed');
  console.log(`  rules_watch: ${day.rules_watch.status} ${day.rules_watch.retrieved_at} ${String(day.rules_watch.content_sha256).slice(0, 12)}`);
  console.log(`  groundfish_watch: ${day.groundfish_watch.status} ${day.groundfish_watch.retrieved_at} ${String(day.groundfish_watch.content_sha256).slice(0, 12)}`);
  for (const w of day.mpa_watch) console.log(`  mpa_watch ${w.id}: ${w.status} ${w.retrieved_at} ${String(w.content_sha256).slice(0, 12)}`);
  for (const w of day.book_watch) console.log(`  book_watch ${w.id}: ${w.status} ${w.retrieved_at} ${String(w.content_sha256).slice(0, 12)}`);
  console.log(day.buoys ? `  buoys: ${day.buoys.stations.map(s => `${s.wmo} ${s.obs.length} records to ${s.obs.at(-1).t}`).join('; ')}` : '  buoys: none in the daily feed');
  console.log(day.water_level ? `  water_level: ${day.water_level.station} ${day.water_level.obs.length} readings to ${day.water_level.obs.at(-1).t}` : '  water_level: none in the daily feed');
}
