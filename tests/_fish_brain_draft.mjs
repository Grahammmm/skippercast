// San Diego has been an indexed preview since 2026-12-09 (AGE-1668), so no committed fishing region is a draft now.
// Fish Brain tests still exercise the draft path (a region with no feed of its own reads its named umbrella's feed and
// takes none of its layers) on San Diego's own door entry, reshaped exactly as build-fish-brain-regions.mjs wrote it while
// San Diego was a draft: status draft, the southern-california feed, broader = southern-california. Restored afterwards.
import {readFileSync} from 'node:fs';

const SOCAL = JSON.parse(readFileSync(new URL('../regions/southern-california/region.json', import.meta.url)));

export async function asDraft(door, fn) {
  const sd = door.DOOR_REGIONS.find(r => r.id === 'san-diego');
  const saved = {status: sd.status, feed: sd.feed, broader: sd.broader};
  Object.assign(sd, {status: 'draft', broader: {id: 'southern-california', name: SOCAL.name},
    feed: {region_id: 'southern-california', name: SOCAL.name, jurisdiction_id: 'california-southern',
      daily_feed: SOCAL.daily_feed, intelligence_feed: SOCAL.intelligence_feed}});
  try { return await fn(); } finally { Object.assign(sd, saved); }
}
