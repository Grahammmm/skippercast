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
// by its centre and radius): `inside` (wholly in one), `touches` (part in or within 200 m) or clear. The two input files are bound
// by sha256. Public inputs only: no profile, request or private place.
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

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

/** Closure screen for each place: [{name, how: 'inside' | 'touches'}], empty when clear. */
export function closureScreen(mpas, habitat, sea) {
  const out = {};
  for (const f of habitat.features) {
    const pts = (f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates).flat();
    out[f.properties.id] = mpas.flatMap(m => {
      const flags = pts.map(q => inside(q, m.geometry) ? 'in' : edgeMetres(q, m.geometry) <= NEAR_M ? 'near' : 'out');
      return flags.every(x => x === 'in') ? [{name: m.properties.NAME, how: 'inside'}] : flags.some(x => x !== 'out') ? [{name: m.properties.NAME, how: 'touches'}] : [];
    });
  }
  for (const c of sea) {
    out[c.id] = mpas.flatMap(m => {
      const d = edgeMetres(c.centre, m.geometry), isIn = inside(c.centre, m.geometry);
      return isIn && d > c.radius_m ? [{name: m.properties.NAME, how: 'inside'}] : isIn || d <= c.radius_m + NEAR_M ? [{name: m.properties.NAME, how: 'touches'}] : [];
    });
  }
  return out;
}

/** The frozen day from the two published feeds (parsed) and their raw texts. */
export function freezeDay({intelText, dailyText, date, root = ROOT}) {
  const intel = JSON.parse(intelText), daily = JSON.parse(dailyText);
  const region = JSON.parse(readFileSync(new URL(`regions/${intel.region_id}/region.json`, root), 'utf8'));
  const index = JSON.parse(readFileSync(new URL('catalog/advisor/fish-brain-spots.json', root), 'utf8'));
  const reviewed = JSON.parse(readFileSync(new URL(`catalog/shore-habitat/${intel.region_id}.geojson`, root), 'utf8'));
  // Wave 2 (AGE-2378): the public shore places the index adds are screened too (catalog/advisor/fish-brain-shore-public.geojson).
  const pub = JSON.parse(readFileSync(new URL('catalog/advisor/fish-brain-shore-public.geojson', root), 'utf8'));
  const habitat = {...reviewed, features: [...reviewed.features, ...(pub.regionId === intel.region_id ? pub.features : [])]};
  const f = intel.forecast, names = f.requested_points.map(p => p[0]);
  const wind = f.models[WIND_MODEL], wave = f.models[WAVE_MODEL];
  if (!wind || !wave) throw new Error('the intelligence feed has no GFS wind or GFS-Wave model');
  const points = {};
  for (const name of POINTS) {
    const i = names.indexOf(name);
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
      hours.push({t: t.iso, epoch: s.time[j],
        wind_kt: k < 0 ? null : num(w.wind_speed_10m[k]), gust_kt: k < 0 ? null : num(w.wind_gusts_10m[k]), wind_from: k < 0 ? null : num(w.wind_direction_10m[k]),
        wave_ft: num(s.wave_height[j]),
        parts: given.filter(p => p.from !== null), ...(undirected.length ? {undirected} : {})});
    }
    if (!hours.length) throw new Error(`no ${date} hours at ${name}`);
    const [, lat, lon] = f.requested_points[i];
    points[name] = {latitude: lat, longitude: lon, hours};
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
  const closuresChecked = mpa.data.checked_at ?? mpa.checked_at ?? null;
  // The replay time: the latest of the forecast issue and every check the day carries, so no check is from its future.
  const asOf = iso(Math.max(...[intel.generated_at, daily.generated_at, closuresChecked, ...Object.values(alerts).map(a => a.checked_at)]
    .filter(Boolean).map(t => Date.parse(t) / 1000)));
  return {
    schema_version: 1, version: VERSION, region_id: intel.region_id, label: 'early, unproven', date, timezone: TZ,
    issued_at: intel.generated_at, as_of: asOf,
    method: 'One as-issued public forecast day for the FB04 spot evaluator (scripts/advisor/freeze-fish-brain-day.mjs), copied from the published intelligence and daily feeds without change. Directions are degrees true the wind or waves come FROM. Offshore model waves, not surf; alerts as audited by the daily feed, not a live check; closures screened against the published CDFW geometry, not a legal finding. as_of is the latest of the forecast issue, the daily feed and its alert and closure checks: replays run as of it.',
    sources: {
      intelligence: {path: `feeds/regions/${intel.region_id}/intelligence.json`, generated_at: intel.generated_at, sha256: sha(intelText)},
      daily: {path: `feeds/regions/${intel.region_id}/daily.json`, generated_at: daily.generated_at, sha256: sha(dailyText)},
      spots: {path: 'catalog/advisor/fish-brain-spots.json', version: index.version},
    },
    models: {
      wind: {id: WIND_MODEL, run: iso(wind.meta.last_run_initialisation_time)},
      waves: {id: WAVE_MODEL, run: iso(wave.meta.last_run_initialisation_time)},
    },
    direction: 'from', units: {height: 'ft', period: 's', speed: 'kn', direction: 'deg true'},
    points, alerts,
    closures: {source: 'CDFW DS582', checked_at: closuresChecked, places: closureScreen(features, habitat, [...index.sea, ...(index.pier ?? [])])},
  };
}

export const render = day => `${JSON.stringify(day, null, 1)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [intelPath, dailyPath, date] = process.argv.slice(2);
  if (!intelPath || !dailyPath || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) throw new Error('usage: freeze-fish-brain-day.mjs <intelligence.json> <daily.json> <YYYY-MM-DD>');
  const day = freezeDay({intelText: readFileSync(intelPath, 'utf8'), dailyText: readFileSync(dailyPath, 'utf8'), date});
  writeFileSync(new URL(OUT, ROOT), render(day));
  console.log(`${OUT}: ${date}, issued ${day.issued_at}; wind run ${day.models.wind.run}, waves run ${day.models.waves.run}`);
  for (const [name, p] of Object.entries(day.points)) console.log(`  ${name}: ${p.hours.length} hours`);
  for (const [place, hits] of Object.entries(day.closures.places)) if (hits.length) console.log(`  closure ${place}: ${hits.map(h => `${h.how} ${h.name}`).join(', ')}`);
}
