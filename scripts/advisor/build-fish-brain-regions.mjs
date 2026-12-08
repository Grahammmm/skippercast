#!/usr/bin/env node
// Fish Brain FB02 (specs 014, AGE-2058): the region list behind the private data door (server/advisor/fish-brain-door.ts),
// computed from the reviewed regions/*/region.json and catalog/relief/*.json and written to
// catalog/advisor/fish-brain-regions.json. tests/test_fish_brain_door.mjs fails when the committed file drifts.
//
//   node scripts/advisor/build-fish-brain-regions.mjs            # rewrite the catalog file
//
// Every fishing region is listed; an umbrella (a region whose fishing bounds contain two or more others,
// southern-california) is not a fishing region of its own. A draft region publishes no feed, so it reads a
// named broader region's feed: the umbrella that contains its fishing bounds and carries its own forecast
// point (same id, same position). A draft with no such umbrella gets no feed (every feed input missing).
// Nothing here borrows another fishing region's inputs.
import {existsSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const ROOT = new URL('../../', import.meta.url);
export const OUT = 'catalog/advisor/fish-brain-regions.json';

const contains = (outer, inner) => outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3];
const samePoint = (a, b) => a && b && a.id === b.id && a.latitude === b.latitude && a.longitude === b.longitude;
/** The region's default forecast point: default_forecast_point, else its first coastal (not offshore) point. */
const homePoint = r => r.forecast_points.find(p => p.id === r.default_forecast_point) ?? r.forecast_points.find(p => !p.offshore) ?? null;
const feedOf = r => ({region_id: r.id, name: r.name, jurisdiction_id: r.jurisdiction_id ?? null, daily_feed: r.daily_feed, intelligence_feed: r.intelligence_feed});

/** The door's region list from a checkout (`root`, a file URL or path ending in /). */
export function fishBrainRegions(root = ROOT) {
  const at = p => new URL(p, root);
  const all = readdirSync(at('regions/')).filter(id => existsSync(at(`regions/${id}/region.json`))).sort()
    .map(id => JSON.parse(readFileSync(at(`regions/${id}/region.json`), 'utf8')));
  const umbrella = r => all.filter(o => o.id !== r.id && contains(r.fishing_bounds, o.fishing_bounds)).length >= 2;
  const umbrellas = all.filter(umbrella);
  const regions = all.filter(r => !umbrella(r)).map(r => {
    const point = homePoint(r);
    const broader = r.status === 'draft'
      ? umbrellas.find(u => u.status !== 'draft' && contains(u.fishing_bounds, r.fishing_bounds) && u.forecast_points.some(p => samePoint(p, point))) ?? null
      : null;
    return {
      id: r.id, name: r.name, status: r.status, timezone: r.timezone, jurisdiction_id: r.jurisdiction_id ?? null,
      marine_zones: [...new Set(Object.values(r.marine_zones ?? {}))],
      forecast_point: point ? {id: point.id, name: point.name} : null,
      feed: r.status !== 'draft' ? feedOf(r) : broader ? feedOf(broader) : null,
      broader: broader ? {id: broader.id, name: broader.name} : null,
      relief_pointer: existsSync(at(`catalog/relief/${r.id}.json`)),
    };
  });
  return {
    schema_version: 1,
    method: 'Fish Brain FB02 data door region list, computed by scripts/advisor/build-fish-brain-regions.mjs from regions/*/region.json and catalog/relief/*.json. A draft region reads its named broader region\'s feed, never another fishing region\'s. A relief pointer is not 1 m habitat coverage.',
    umbrellas: umbrellas.map(u => u.id),
    regions,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = fishBrainRegions();
  writeFileSync(new URL(OUT, ROOT), JSON.stringify(out, null, 2) + '\n');
  console.log(`${OUT}: ${out.regions.length} regions (${out.regions.filter(r => r.broader).length} on a broader feed, ${out.regions.filter(r => !r.feed).length} with none); umbrellas ${out.umbrellas.join(', ')}`);
}
