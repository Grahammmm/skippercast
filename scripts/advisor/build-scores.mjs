#!/usr/bin/env node
// Offline "best bets" score file for one region (server/advisor/score/best-bets.ts, issue #3845).
// Reads local copies of the region's intelligence feed (forecast models) and daily feed
// (NWS alerts), the reviewed region manifest, the public-grounds allowlist, the charter
// grounds and the atlas targets; writes the score file and prints the top three bets.
// No network, no model call, no D1.
//
//   node scripts/advisor/build-scores.mjs --intel intel.json --daily latest.json [--region morro-bay]
//        [--now 2026-11-28T16:00:00Z] [--days 7] [--out scores.json]
//
// --grounds-out <file> instead writes the region's entry of the reply-path ground catalog
// (catalog/advisor/best-bet-grounds.json: name, ground id, forecast point, habitat part; no
// coordinate, no target id), keeping the other regions; tests/test_advisor_score.mjs fails on drift.
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {parseArgs} from 'node:util';

const root = new URL('../../', import.meta.url);
const read = p => JSON.parse(readFileSync(p instanceof URL ? p : new URL(p, root)));
const {values: args} = parseArgs({options: {
  intel: {type: 'string'}, daily: {type: 'string'}, region: {type: 'string', default: 'morro-bay'},
  now: {type: 'string'}, days: {type: 'string', default: '7'}, out: {type: 'string'}, 'grounds-out': {type: 'string'},
}});
if (!args['grounds-out'] && (!args.intel || !args.daily)) {
  console.error('usage: build-scores.mjs --intel <intelligence.json> --daily <latest.json> [--region id] [--now ISO] [--days N] [--out file]\n' +
    '       build-scores.mjs --grounds-out <catalog.json> [--region id]');
  process.exit(2);
}
const region = read(`regions/${args.region}/region.json`);
globalThis.REGIONS = {[region.id]: region};
const {buildScores, bestBets, groundCatalog, reefGrounds} = await import('../../server/advisor/score/best-bets.ts');
const {addDays, localDate} = await import('../../server/advisor/answers/time.ts');

const grounds = reefGrounds(region, read('catalog/advisor/public-grounds.json').regions[region.id] ?? [], read('dist/data/charter-grounds.json').grounds);
const targets = read('dist/data/atlas.json').targets;
if (args['grounds-out']) {
  const path = args['grounds-out'];
  const prior = existsSync(path) ? JSON.parse(readFileSync(path)) : {regions: {}};
  const catalog = {
    schema_version: 1,
    method: 'Reply-path input for get_best_bets: each based reef place (catalog/advisor/public-grounds.json public_basis), its nearest coastal forecast point and its habitat part from dist/data/atlas.json, computed by scripts/advisor/build-scores.mjs --grounds-out. No coordinate, no target id. Terrain grade measures structure, not fish.',
    regions: {...prior.regions, [region.id]: groundCatalog(grounds, targets)},
  };
  writeFileSync(path, `${JSON.stringify(catalog, null, 2)}\n`);
  console.log(`${region.id}: ${catalog.regions[region.id].length} grounds -> ${path}`);
  process.exit(0);
}

const now = args.now ? Date.parse(args.now) : Date.now();
const days = Math.max(1, Math.min(7, Number.parseInt(args.days, 10) || 7));
const today = localDate(now, region.timezone);
const file = buildScores({
  region, intel: JSON.parse(readFileSync(args.intel)), daily: JSON.parse(readFileSync(args.daily)),
  grounds, targets, now,
  dates: Array.from({length: days}, (_, i) => addDays(today, i)),
});
if (args.out) writeFileSync(args.out, `${JSON.stringify(file, null, 1)}\n`);
const open = file.rows.filter(r => r.rank !== null).length;
console.log(`${file.region_id} ${file.weights_version}: ${file.rows.length} rows (${open} open), forecast ${file.forecast_issued ?? 'unknown'} (${file.forecast_age_hours ?? '?'} h old), alerts checked: ${file.advisories_checked}`);
for (const r of bestBets(file)) {
  console.log(`  ${r.date} ${r.block.padEnd(9)} ${r.area.padEnd(16)} rank ${r.rank.toFixed(3)}  C ${r.conditions.value} (${r.conditions.comfort}; ${r.conditions.reasons.join('; ')})  H ${r.habitat.value}  evidence ${r.evidence}`);
}
