#!/usr/bin/env node
// Fish Brain wave 2 slice (b) pier (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md): the public piers, jetties and
// breakwaters of the morro-bay coast from CDFW's Public Piers and Jetties layer (ds3090, registry D0359, CC BY 4.0), into
// catalog/advisor/fish-brain-piers.json for the pier mode of the spot evaluator (server/advisor/fish-brain-spot.ts).
//
//   node scripts/advisor/import-fish-brain-piers.mjs <ds3090.geojson> <receipt.json>
//
// Input: one saved ArcGIS query of the layer (GeoJSON, WGS84) and its receipt ({url, fetched_at, sha256, bytes}); the
// response must match the receipt. Kept per record, factual fields only: the CDFW name (a trailing "(Closed)" becomes
// listed_closed), kind (pier, jetty or breakwater, from the name), CDFW's licence-note code (L, L2, B, W: a licence is
// needed on that adjacent structure), the county, the point (internal to the closure screen and the surf-zone match,
// never served) and the nearest coastal forecast point of regions/morro-bay/region.json with its distance. CDFW makes no
// accuracy guarantee and a listing is not the owner's current status: every pier keeps an unknown saying so.
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const ROOT = new URL('../../', import.meta.url);
export const OUT = 'catalog/advisor/fish-brain-piers.json';
export const VERSION = 'fb-piers-v1';
export const REGION = 'morro-bay';
const FAR_POINT_KM = 15;
/** CDFW ds3090 notes key (metadata DS3090): where a licence is needed on a structure next to the public pier. */
export const LICENCE_NOTES = {
  L: 'a fishing licence is needed on the adjacent rock wall touching land',
  L2: 'a fishing licence is needed on the adjacent rock wall and on the harbor jetty',
  B: 'a fishing licence is needed on the adjacent breakwater',
  W: 'a fishing licence is needed on the adjacent walking bridge',
};

const sha = t => createHash('sha256').update(t).digest('hex');
const rad = d => d * Math.PI / 180;
const km = (a, b) => Math.hypot((a[0] - b[0]) * 111.32 * Math.cos(rad((a[1] + b[1]) / 2)), (a[1] - b[1]) * 110.54);
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const round = (x, n = 1) => Math.round(x * 10 ** n) / 10 ** n;

/** One ds3090 feature as a pier record (null for a record with no point or name). */
export function pierRecord(f, points) {
  const p = f.properties ?? {}, c = f.geometry?.type === 'Point' ? f.geometry.coordinates : null;
  const raw = typeof p.pier === 'string' ? p.pier.trim() : '';
  if (!raw || !c) return null;
  const notes = String(p.notes ?? '').trim();
  const codes = notes.split(/[\s,;]+/).filter(x => x in LICENCE_NOTES);
  const closed = /\(closed\)\s*$/i.test(raw) || /\bclosed\b/i.test(notes);
  const name = raw.replace(/\s*\(closed\)\s*$/i, '');
  const kind = /breakwater/i.test(name) ? 'breakwater' : /jetty/i.test(name) ? 'jetty' : 'pier';
  const near = points.map(q => ({id: q.id, name: q.name, km: round(km(c, [q.longitude, q.latitude]))})).sort((a, b) => a.km - b.km)[0];
  const unknowns = [
    {id: 'owner_status', why: 'CDFW\'s list is not the owner\'s current status, and the owner may close a pier at any time: check its notice'},
    {id: 'rain', why: 'rain is not in the frozen forecast'},
  ];
  if (near.km > FAR_POINT_KM) unknowns.push({id: 'forecast_point', why: `the nearest forecast point (${near.name}) is ${near.km} km away`});
  return {id: slug(name), name, kind, listed_closed: closed, licence_notes: codes.map(k => LICENCE_NOTES[k]), county: p.county ?? null,
    source_objectid: p.OBJECTID ?? null, point: [round(c[0], 5), round(c[1], 5)], forecast_point: near.id, forecast_km: near.km, unknowns};
}

/** The pier file from the saved response and receipt texts. */
export function importPiers({dataText, receipt, root = ROOT}) {
  if (sha(dataText) !== receipt.sha256 || Buffer.byteLength(dataText) !== receipt.bytes) throw new Error('the saved response does not match its receipt');
  const region = JSON.parse(readFileSync(new URL(`regions/${REGION}/region.json`, root), 'utf8'));
  const points = region.forecast_points.filter(p => !p.offshore);
  const piers = JSON.parse(dataText).features.map(f => pierRecord(f, points)).filter(Boolean).sort((a, b) => b.point[1] - a.point[1]);
  const ids = piers.map(p => p.id);
  if (new Set(ids).size !== ids.length) throw new Error('two piers share an id');
  return {
    schema_version: 1, version: VERSION, region_id: REGION, label: 'early, unproven',
    source: {id: 'D0359', name: 'CDFW Public Piers and Jetties (ds3090)', url: receipt.url, fetched_at: receipt.fetched_at, sha256: receipt.sha256,
      licence: 'CC BY 4.0', attribution: 'California Department of Fish and Wildlife', metadata: 'https://filelib.wildlife.ca.gov/Public/BDB/GIS/BIOS/metadata/DS3090.html'},
    method: 'Every CDFW ds3090 record in the morro-bay bounding box (scripts/advisor/import-fish-brain-piers.mjs), factual fields only. A record named "(Closed)" is listed_closed. Kind comes from the name. A public pier needs no fishing licence (14 CCR 1.88; every other rule applies); licence_notes name CDFW\'s codes for adjacent structures. point is internal to the closure screen and surf-zone match and never served. CDFW makes no accuracy guarantee; a listing is not the owner\'s current status.',
    piers,
  };
}

export const render = x => `${JSON.stringify(x, null, 1)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [data, rec] = process.argv.slice(2);
  if (!data || !rec) { console.error('usage: node scripts/advisor/import-fish-brain-piers.mjs <ds3090.geojson> <receipt.json>'); process.exit(2); }
  const out = importPiers({dataText: readFileSync(data, 'utf8'), receipt: JSON.parse(readFileSync(rec, 'utf8'))});
  writeFileSync(new URL(OUT, ROOT), render(out));
  for (const p of out.piers) console.log(`${p.id.padEnd(30)} ${p.kind.padEnd(10)} ${p.listed_closed ? 'CLOSED' : 'open  '} ${p.forecast_point} ${p.forecast_km} km ${p.licence_notes.join('; ')}`);
}
