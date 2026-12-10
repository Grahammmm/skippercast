#!/usr/bin/env node
// Fish Brain wave 2 slice e3 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice e): freeze NOAA CO-OPS high and low
// tide predictions for Port San Luis (9412110), the region's reference tide station, into
// catalog/advisor/fish-brain-tides.json, for the spot evaluator's offshore bar estimate at the Morro Bay entrance
// (server/advisor/fish-brain-bar.ts). Replays read this pinned file, never "latest".
//
//   node scripts/advisor/freeze-fish-brain-tides.mjs --fetched <ISO time> <predictions.json>
//
// The input is a saved CO-OPS datagetter response (product=predictions, interval=hilo, datum=MLLW, time_zone=gmt,
// units=english). Predictions are astronomical: computed from the station's published harmonic constants, the same
// whenever they are fetched, so a replay may read them for any as-of (unlike an observation or a forecast). Each event is
// kept as an ISO UTC time, H or L, and its height in feet; the response is bound by sha256. Public inputs only.
import {readFileSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const ROOT = new URL('../../', import.meta.url);
export const OUT = 'catalog/advisor/fish-brain-tides.json';
export const VERSION = 'fb-tides-v1';
export const STATION = {id: '9412110', name: 'Port San Luis', note: 'Reference water level; not a Morro Bay bar-current prediction.'};

const sha = t => createHash('sha256').update(t).digest('hex');
const iso = t => new Date(t).toISOString().replace('.000Z', 'Z');

/** The events of one saved hilo response: ISO UTC time, type and height, in time order. Throws on anything else. */
export function eventsOf(response) {
  const rows = response?.predictions;
  if (!Array.isArray(rows) || !rows.length) throw new Error(response?.error?.message ?? 'no predictions in the response');
  const events = rows.map(r => {
    const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/.exec(r.t ?? ''), ft = Number(r.v);
    if (!m || (r.type !== 'H' && r.type !== 'L') || !Number.isFinite(ft)) throw new Error(`not a GMT hilo prediction: ${JSON.stringify(r)}`);
    return {at: `${m[1]}T${m[2]}:00Z`, type: r.type, ft: Math.round(ft * 1000) / 1000};
  });
  for (let i = 1; i < events.length; i++) {
    if (!(events[i].at > events[i - 1].at)) throw new Error(`events out of order at ${events[i].at}`);
    if (events[i].type === events[i - 1].type) throw new Error(`two ${events[i].type} in a row at ${events[i].at}`);
  }
  return events;
}

/** The frozen tides file from the saved response text and its fetch time. */
export function freezeTides({text, fetchedAt}) {
  const events = eventsOf(JSON.parse(text));
  return {
    schema_version: 1, version: VERSION, label: 'early, unproven', station: STATION, datum: 'MLLW', units: 'ft',
    source: {name: 'NOAA CO-OPS tide predictions (high and low)', url: `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=predictions&interval=hilo&datum=MLLW&station=${STATION.id}&time_zone=gmt&units=english&format=json`,
      licence: 'US Government work, public domain'},
    method: 'High and low tide predictions for the region\'s reference station (scripts/advisor/freeze-fish-brain-tides.mjs), as NOAA computes them from the station\'s harmonic constants. The bar estimate reads only whether an hour is on the ebb (high to low) or flood, and mid-ebb; heights are kept for the record. Station water level, not a current at the Morro Bay entrance.',
    fetched_at: iso(fetchedAt), response_sha256: sha(text), from: events[0].at, to: events.at(-1).at, events,
  };
}

export const render = x => `${JSON.stringify(x, null, 1)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--fetched'), fetchedAt = i >= 0 ? args[i + 1] : null;
  const file = args.filter((_, j) => j !== i && j !== i + 1)[0];
  if (!fetchedAt || !Number.isFinite(Date.parse(fetchedAt)) || !file) {
    console.error('usage: node scripts/advisor/freeze-fish-brain-tides.mjs --fetched <ISO time> <predictions.json>');
    process.exit(2);
  }
  const out = freezeTides({text: readFileSync(file, 'utf8'), fetchedAt});
  writeFileSync(new URL(OUT, ROOT), render(out));
  console.log(`${OUT}: ${out.events.length} events ${out.from} .. ${out.to}, sha256 ${out.response_sha256}`);
}
