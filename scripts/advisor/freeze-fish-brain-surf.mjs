#!/usr/bin/env node
// Fish Brain wave 2 slice e1 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md): freeze the NWS Surf Zone Forecast (SRF)
// issues for the San Luis Obispo and Santa Barbara Central Coast beach zones as they were issued, into
// catalog/advisor/fish-brain-surf.json, for the spot evaluator's local surf check (server/advisor/fish-brain-surf.ts).
// Replays read this pinned file, never "latest".
//
//   node scripts/advisor/freeze-fish-brain-surf.mjs --zone <zone.json>... <product.json>...
//
// Inputs are saved api.weather.gov records: products (/products/<id>, product code SRF) and forecast zones
// (/zones/forecast/<UGC>, with geometry). For each issue the segment whose UGC line names a zone kept here is copied
// verbatim (text, issue time, UGC expiry) and parsed: each period (".TODAY...", ".THURSDAY...", ".THIS AFTERNOON THROUGH
// WEDNESDAY...") becomes Pacific local hours (a named day is 06:00-18:00, a night 18:00-06:00, "today", "this afternoon"
// start at the issue hour) and its "Surf Height" lines (one per beach facing, or one for every beach) keep the highest
// number each line gives, in feet. A period or line this parser cannot read is dropped and named, never guessed. Each public
// place in the spot index is put in the beach zone that holds (or lies within ZONE_NEAR_M of) every vertex of its shore
// line; a place that matches no zone or two is left out and named. Public inputs only: no profile, request or private place.
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const ROOT = new URL('../../', import.meta.url);
export const OUT = 'catalog/advisor/fish-brain-surf.json';
export const VERSION = 'fb-surf-v1';
export const ZONES = ['CAZ340', 'CAZ346'];
const TZ = 'America/Los_Angeles', ZONE_NEAR_M = 1500, DAY_START = 6, DAY_END = 18;
const WEEKDAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
/** Compass words NWS uses for beach facings, in degrees true the beach faces. */
const FACING = {NORTH: 0, NORTHEAST: 45, EAST: 90, SOUTHEAST: 135, SOUTH: 180, SOUTHWEST: 225, WEST: 270, NORTHWEST: 315};

const sha = t => createHash('sha256').update(t).digest('hex');
const rad = d => d * Math.PI / 180;
const local = new Intl.DateTimeFormat('en-CA', {timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'longOffset'});
/** Pacific wall time of an epoch ms: {date, hour, minute, iso} (iso on the hour, like the frozen day's hour keys). */
function wall(ms) {
  const p = Object.fromEntries(local.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const hour = +p.hour % 24, offset = p.timeZoneName.replace('GMT', '') || '+00:00';
  return {date: `${p.year}-${p.month}-${p.day}`, hour, minute: +p.minute, iso: `${p.year}-${p.month}-${p.day}T${String(hour).padStart(2, '0')}:00:00${offset}`};
}
const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const weekday = date => new Date(`${date}T12:00:00Z`).getUTCDay();
const key = (date, hour) => `${date}T${String(hour).padStart(2, '0')}`;

/** Zones a UGC line names ("CAZ340-346-100000-", "CAZ340>342-100000-") and its expiry (ddhhmm UTC). */
export function ugc(line) {
  const parts = line.replace(/-$/, '').split('-');
  const expiry = /^\d{6}$/.test(parts.at(-1) ?? '') ? parts.pop() : null;
  const zones = [];
  let prefix = null;
  for (const p of parts) {
    const m = /^([A-Z]{2}Z)?(\d{3})(?:>(\d{3}))?$/.exec(p);
    if (!m) return null;
    prefix = m[1] ?? prefix;
    if (!prefix) return null;
    for (let n = +m[2]; n <= +(m[3] ?? m[2]); n++) zones.push(`${prefix}${String(n).padStart(3, '0')}`);
  }
  return {zones, expiry};
}
/** The UGC expiry as an instant: the first day-of-month dd at hh:mm UTC on or after the issue. */
function expiryAt(ddhhmm, issuedAt) {
  const t = new Date(issuedAt), [dd, hh, mm] = [ddhhmm.slice(0, 2), ddhhmm.slice(2, 4), ddhhmm.slice(4, 6)].map(Number);
  for (let k = 0; k < 2; k++) {
    const x = Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + k, dd, hh, mm);
    if (x >= t.getTime() - 3600_000) return new Date(x).toISOString().replace('.000Z', 'Z');
  }
  return null;
}

/** Local [start, end) hour keys of one period name as of the issue (null: not a name this parser reads). */
export function periodSpan(name, issuedAt) {
  const at = wall(Date.parse(issuedAt));
  const through = name.split(' THROUGH ');
  if (through.length === 2) {
    const a = periodSpan(through[0], issuedAt), b = periodSpan(through[1], issuedAt);
    return a && b && a.start < b.end ? {start: a.start, end: b.end} : null;
  }
  const issueHour = at.minute ? at.hour + 1 : at.hour;
  if (name === 'TODAY') return issueHour < DAY_END ? {start: key(at.date, Math.max(DAY_START, issueHour)), end: key(at.date, DAY_END)} : null;
  if (name === 'THIS AFTERNOON' || name === 'REST OF TODAY') return issueHour < DAY_END ? {start: key(at.date, issueHour), end: key(at.date, DAY_END)} : null;
  if (name === 'TONIGHT' || name === 'THIS EVENING' || name === 'REST OF TONIGHT' || name === 'OVERNIGHT') {
    const night = at.hour < DAY_START ? addDays(at.date, -1) : at.date;
    return {start: key(night, Math.max(DAY_END, night === at.date ? issueHour : 0)), end: key(addDays(night, 1), DAY_START)};
  }
  const m = /^([A-Z]+)( NIGHT)?$/.exec(name), w = m ? WEEKDAYS.indexOf(m[1]) : -1;
  if (w < 0) return null;
  const date = addDays(at.date, (w - weekday(at.date) + 7) % 7);
  return m[2] ? {start: key(date, DAY_END), end: key(addDays(date, 1), DAY_START)} : {start: key(date, DAY_START), end: key(date, DAY_END)};
}

/** Every local hour (frozen-day key form) in [start, end), DST-safe: walks real instants around the issue. */
function hoursOf(span, issuedAt) {
  const t0 = Date.parse(issuedAt) - 2 * 86_400_000, out = [];
  for (let ms = t0 - (t0 % 3600_000); ms < t0 + 10 * 86_400_000; ms += 3600_000) {
    const w = wall(ms), k = key(w.date, w.hour);
    if (k >= span.start && k < span.end && w.minute === 0) out.push(w.iso);
  }
  return out;
}

/** One "Surf Height" sub-line: {facing, facing_deg, text, max_ft} or null when it gives no height in feet. */
export function surfLine(text) {
  const t = text.trim().replace(/\.$/, '');
  const m = /^([A-Za-z ]+?) Facing Beaches\s*-\s*(.+)$/i.exec(t);
  const facing = m ? m[1].trim() : null, value = m ? m[2] : t;
  const nums = [...value.matchAll(/\d+(?:\.\d+)?/g)].map(x => +x[0]);
  if (!/\bfeet|\bfoot|\bft\b/i.test(value) || !nums.length) return null;
  const deg = facing === null ? null : FACING[facing.toUpperCase().replace(/\s+/g, '')] ?? null;
  return {facing, facing_deg: deg, text: t, max_ft: Math.max(...nums)};
}

/** The periods of one SRF segment's text: {name, start, end, hours, lines} plus what could not be read. A period whose name
 *  reads but whose surf height does not is also kept in `unread` ({name, hours}): its other lines (wave 2 th: the
 *  thunderstorm line) still cover those hours. */
export function parseSegment(text, issuedAt) {
  const periods = [], dropped = [], unread = [];
  const blocks = text.split(/\n(?=\.[A-Z][A-Z ]*\.\.\.\s*\n)/).slice(1);
  for (const block of blocks) {
    const name = /^\.([A-Z][A-Z ]*?)\.\.\./.exec(block)[1].trim();
    const span = periodSpan(name, issuedAt);
    if (!span) { dropped.push(`${name}: period name not read`); continue; }
    const rows = block.split('\n'), at = rows.findIndex(r => /^Surf Height\.{2,}/.test(r));
    if (at < 0) { dropped.push(`${name}: no surf height`); unread.push({name, hours: hoursOf(span, issuedAt)}); continue; }
    const raw = [rows[at].replace(/^Surf Height\.+/, '')];
    // A wrapped row continues the line above it unless it starts a new facing ("Southwest Facing Beaches - ..."): NWS wraps
    // "12 to 16 feet with local sets\n    to 18 feet today, decreasing to 10 to 15 feet Thursday." mid-sentence.
    for (let i = at + 1; i < rows.length && /^\s{4,}\S/.test(rows[i]) && !/\.{3,}/.test(rows[i]); i++) {
      if (/^\s*[A-Za-z ]+? Facing Beaches\s*-/i.test(rows[i])) raw.push(rows[i]); else raw[raw.length - 1] += ` ${rows[i].trim()}`;
    }
    const lines = raw.map(surfLine);
    if (lines.some(l => l === null)) { dropped.push(`${name}: surf height not read`); unread.push({name, hours: hoursOf(span, issuedAt)}); continue; }
    periods.push({name, start: span.start, end: span.end, hours: hoursOf(span, issuedAt), lines});
  }
  return {periods, dropped, unread};
}

/** The kept zones' segment of one saved api.weather.gov SRF product record, parsed; null when it has none. */
export function issueOf(product) {
  if (product.productCode !== 'SRF') throw new Error(`${product.id}: not an SRF product`);
  const text = product.productText.replace(/\r/g, '');
  for (const seg of text.split(/\n\$\$/)) {
    const m = /^([A-Z]{2}Z[\d>-]+-)\s*$/m.exec(seg), u = m ? ugc(m[1]) : null;
    if (!u || !u.zones.some(z => ZONES.includes(z))) continue;
    const body = seg.slice(m.index).replace(/\n&&[\s\S]*$/, '').trim();
    const {periods, dropped, unread} = parseSegment(body, product.issuanceTime);
    return {id: product.id, office: product.issuingOffice, issued_at: new Date(product.issuanceTime).toISOString().replace('.000Z', 'Z'),
      expires: u.expiry ? expiryAt(u.expiry, product.issuanceTime) : null, zones: u.zones.filter(z => ZONES.includes(z)),
      product_sha256: sha(product.productText), text: body, periods, dropped, ...(unread.length ? {unread} : {})};
  }
  return null;
}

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
const near = (q, g) => polygons(g).some(([outer, ...holes]) => inRing(q, outer) && !holes.some(h => inRing(q, h)))
  || Math.min(...polygons(g).flat().flatMap(r => r.slice(1).map((p, i) => segMetres(q, r[i], p)))) <= ZONE_NEAR_M;

/** Each place's beach zone: the one zone holding (or near) every vertex of its shore line; else left out with why. */
export function placeZones(features, zones) {
  const places = {}, unzoned = {};
  for (const f of features) {
    const pts = (f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates).flat();
    const hit = zones.filter(z => pts.every(q => near(q, z.geometry))).map(z => z.id);
    if (hit.length === 1) places[f.properties.id] = hit[0];
    else unzoned[f.properties.id] = hit.length ? `lies in or near ${hit.join(' and ')}` : 'no kept NWS beach zone holds its whole shore line';
  }
  return {places, unzoned};
}

/** The frozen surf file from saved product and zone records (parsed). */
export function freezeSurf({products, zones, root = ROOT}) {
  const read = p => readFileSync(new URL(p, root), 'utf8');
  const index = JSON.parse(read('catalog/advisor/fish-brain-spots.json'));
  const shore = [JSON.parse(read('catalog/shore-habitat/morro-bay.geojson')), JSON.parse(read('catalog/advisor/fish-brain-shore-public.geojson'))];
  const wanted = new Set(index.shore.map(s => s.habitat_id));
  const features = [...shore.flatMap(c => c.features).filter(f => wanted.has(f.properties.id)),
    // Wave 2 (b): each listed pier, jetty or breakwater by its CDFW point.
    ...(index.pier ?? []).map(p => ({properties: {id: p.id}, geometry: {type: 'LineString', coordinates: [p.centre]}}))];
  const zoneRecs = zones.map(z => ({id: z.properties.id, name: z.properties.name, effective: z.properties.effectiveDate, geometry: z.geometry}));
  for (const id of ZONES) if (!zoneRecs.some(z => z.id === id)) throw new Error(`zone ${id} not given`);
  const issues = products.map(issueOf).filter(Boolean).sort((a, b) => a.issued_at.localeCompare(b.issued_at));
  if (!issues.length) throw new Error(`no product has a ${ZONES.join('/')} segment`);
  const {places, unzoned} = placeZones(features, zoneRecs);
  return {
    schema_version: 1, version: VERSION, label: 'early, unproven', timezone: TZ, spots: index.version,
    source: {id: 'D0355', name: 'NWS Surf Zone Forecast (SRF)', office: 'WFO Los Angeles/Oxnard (LOX)', url: 'https://api.weather.gov/products/types/SRF/locations/LOX', licence: 'US Government work, public domain'},
    method: `As-issued NWS Surf Zone Forecast segments for ${ZONES.join(' and ')} (scripts/advisor/freeze-fish-brain-surf.mjs), copied verbatim and parsed: a named day is local ${DAY_START}:00-${DAY_END}:00, a night ${DAY_END}:00-${DAY_START}:00, "today" and "this afternoon" start at the issue hour; each Surf Height line keeps its highest number in feet. A place is in the beach zone holding every vertex of its public shore line (within ${ZONE_NEAR_M} m). The evaluator uses the latest issue made by the replay time and not past its UGC expiry, and the lines whose facing (+-45 degrees) meets the place's measured stretch facings; when none or not every line has a facing, the highest line. A forecast for the zone, not a measurement at the beach; not a safety clearance.`,
    zones: zoneRecs.map(z => ({id: z.id, name: z.name, effective: z.effective, geometry_sha256: sha(JSON.stringify(z.geometry))})),
    places, unzoned, issues,
  };
}

export const render = surf => `${JSON.stringify(surf, null, 1)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), zones = [], products = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--zone') zones.push(JSON.parse(readFileSync(args[++i], 'utf8')));
    else products.push(JSON.parse(readFileSync(args[i], 'utf8')));
  }
  if (!zones.length || !products.length) {
    console.error('usage: node scripts/advisor/freeze-fish-brain-surf.mjs --zone <zone.json>... <product.json>...');
    process.exit(2);
  }
  const surf = freezeSurf({products, zones});
  writeFileSync(new URL(OUT, ROOT), render(surf));
  console.log(`${OUT}: ${surf.issues.length} issues (${surf.issues.map(i => `${i.issued_at} ${i.periods.length} periods${i.dropped.length ? `, dropped ${i.dropped.join('; ')}` : ''}`).join(' | ')}); ${Object.keys(surf.places).length} places zoned, ${Object.keys(surf.unzoned).length} left out`);
}
