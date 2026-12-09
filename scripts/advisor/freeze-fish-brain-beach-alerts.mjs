#!/usr/bin/env node
// Fish Brain wave 2 slice e2 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice e): freeze the NWS coastal hazard
// alerts (D0356: High Surf Warning/Advisory, Beach Hazards Statement, Rip Current Statement, Coastal Flood products) for
// the beach zones the local surf check uses (CAZ340, CAZ346), as they were issued, into
// catalog/advisor/fish-brain-beach-alerts.json, for the spot evaluator's beach hazard gate
// (server/advisor/fish-brain-beach-alerts.ts). Replays read this pinned file, never "latest".
//
//   node scripts/advisor/freeze-fish-brain-beach-alerts.mjs --fetched <ISO time> <alerts.json>...
//
// Inputs are saved api.weather.gov alert collections (/alerts?zone=<UGC>&limit=500, GeoJSON), one per zone, and the time
// they were fetched. The service keeps about a week of messages, so a saved collection holds every message sent from its
// earliest one to the fetch: `window_from` .. `fetched_at`. Each kept message is reduced to its id, send time, event and
// P-VTEC (office, phenomenon, significance, event number, action, begin, end); a message without P-VTEC keeps its own
// onset/ends. Only Actual messages of the kept phenomena are kept; the others are counted by event name, never guessed.
// Public inputs only: no profile, request or private place.
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const ROOT = new URL('../../', import.meta.url);
export const OUT = 'catalog/advisor/fish-brain-beach-alerts.json';
export const VERSION = 'fb-beach-alerts-v1';
export const ZONES = ['CAZ340', 'CAZ346'];
/** The coastal hazard phenomena kept (NWS P-VTEC codes): what makes the waterline, rocks or jetties dangerous. */
export const PHENOMENA = {SU: 'High Surf', BH: 'Beach Hazards', RP: 'Rip Current', CF: 'Coastal Flood'};

const sha = t => createHash('sha256').update(t).digest('hex');
const iso = t => new Date(t).toISOString().replace('.000Z', 'Z');

/** One P-VTEC string ("/O.CON.KLOX.SU.Y.0029.000000T0000Z-261213T0500Z/") read; null when it is not one. Times are
 *  ISO UTC, or null for NWS's all-zero "already in effect" (begin) or "until further notice" (end). */
export function vtec(s) {
  const m = /^\/[OTEX]\.([A-Z]{3})\.([A-Z]{4})\.([A-Z]{2})\.([A-Z])\.(\d{4})\.(\d{6}T\d{4}Z)-(\d{6}T\d{4}Z)\/$/.exec(s ?? '');
  if (!m) return null;
  const at = x => x === '000000T0000Z' ? null : `20${x.slice(0, 2)}-${x.slice(2, 4)}-${x.slice(4, 6)}T${x.slice(7, 9)}:${x.slice(9, 11)}:00Z`;
  return {action: m[1], office: m[2], phenomenon: m[3], significance: m[4], etn: m[5], begin: at(m[6]), end: at(m[7])};
}

/** The kept messages of one saved collection for one zone, and what was left out by event name. */
export function messagesOf(collection, zone) {
  const kept = [], ignored = {};
  for (const f of collection.features ?? []) {
    const p = f.properties ?? {};
    if (!(p.geocode?.UGC ?? []).includes(zone)) throw new Error(`${p.id}: not a ${zone} message`);
    const raw = (p.parameters?.VTEC ?? []).find(s => vtec(s)?.phenomenon in PHENOMENA) ?? null, v = vtec(raw);
    const phen = v?.phenomenon ?? Object.entries(PHENOMENA).find(([, name]) => String(p.event ?? '').startsWith(name))?.[0] ?? null;
    if (p.status !== 'Actual' || !phen) { ignored[p.event ?? 'unnamed'] = (ignored[p.event ?? 'unnamed'] ?? 0) + 1; continue; }
    kept.push({id: p.id, sent: iso(p.sent), event: p.event,
      key: v ? `${v.office}.${v.phenomenon}.${v.significance}.${v.etn}` : p.id,
      phenomenon: phen, significance: v?.significance ?? null, action: v?.action ?? (p.messageType === 'Cancel' ? 'CAN' : 'NEW'),
      begin: v ? v.begin : p.onset ? iso(p.onset) : null, end: v ? v.end : p.ends ? iso(p.ends) : p.expires ? iso(p.expires) : null,
      vtec: raw});
  }
  kept.sort((a, b) => a.sent.localeCompare(b.sent) || a.id.localeCompare(b.id));
  return {messages: kept, ignored: Object.fromEntries(Object.entries(ignored).sort())};
}

/** The frozen alerts file from saved collections ({zone, text}) and their fetch time. */
export function freezeBeachAlerts({collections, fetchedAt, root = ROOT}) {
  const surf = JSON.parse(readFileSync(new URL('catalog/advisor/fish-brain-surf.json', root), 'utf8'));
  const fetched = iso(fetchedAt);
  const zones = ZONES.map(id => {
    const c = collections.find(x => x.zone === id);
    if (!c) throw new Error(`zone ${id} not given`);
    const all = (JSON.parse(c.text).features ?? []).map(f => iso(f.properties.sent)).sort();
    if (all.length && all.at(-1) > fetched) throw new Error(`${id}: a message was sent after the fetch time`);
    const {messages, ignored} = messagesOf(JSON.parse(c.text), id);
    return {id, name: surf.zones.find(z => z.id === id)?.name ?? null, fetched_at: fetched, window_from: all[0] ?? fetched,
      response_sha256: sha(c.text), messages, ignored};
  });
  return {
    schema_version: 1, version: VERSION, label: 'early, unproven', timezone: 'America/Los_Angeles', surf: surf.version,
    source: {id: 'D0356', name: 'NWS coastal hazard alerts (High Surf, Beach Hazards, Rip Current, Coastal Flood)', office: 'WFO Los Angeles/Oxnard (LOX)',
      url: 'https://api.weather.gov/alerts?zone=<UGC>', licence: 'US Government work, public domain'},
    phenomena: PHENOMENA,
    method: `As-issued NWS alert messages for ${ZONES.join(' and ')} (scripts/advisor/freeze-fish-brain-beach-alerts.mjs), reduced to send time, event and P-VTEC. A saved collection holds every message sent from window_from to fetched_at. The evaluator rebuilds each event (office, phenomenon, significance, event number) as of a check time from the last message sent by then: cancelled, expired or upgraded is over; otherwise it is in force from its P-VTEC begin (all zeros: already in effect) to its end (all zeros: until further notice). Places use the surf file's beach zones. A record of what NWS issued for the zone, not a measurement at the beach; not a safety clearance.`,
    zones,
  };
}

export const render = x => `${JSON.stringify(x, null, 1)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), collections = [];
  let fetchedAt = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--fetched') fetchedAt = args[++i];
    else {
      const text = readFileSync(args[i], 'utf8');
      const zone = ZONES.find(z => (JSON.parse(text).features ?? []).every(f => (f.properties?.geocode?.UGC ?? []).includes(z)) && args[i].includes(z));
      if (!zone) { console.error(`${args[i]}: name the zone (${ZONES.join(', ')}) in the file name`); process.exit(2); }
      collections.push({zone, text});
    }
  }
  if (!fetchedAt || !Number.isFinite(Date.parse(fetchedAt)) || !collections.length) {
    console.error('usage: node scripts/advisor/freeze-fish-brain-beach-alerts.mjs --fetched <ISO time> <alerts_CAZ340.json> <alerts_CAZ346.json>');
    process.exit(2);
  }
  const out = freezeBeachAlerts({collections, fetchedAt});
  writeFileSync(new URL(OUT, ROOT), render(out));
  console.log(`${OUT}: ${out.zones.map(z => `${z.id} ${z.messages.length} kept (${z.window_from} .. ${z.fetched_at}), ignored ${JSON.stringify(z.ignored)}`).join(' | ')}`);
}
