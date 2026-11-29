// The marine protected area notice for "is it legal?" (fishing friend slice 6c-1, issue #3845; G 2026-11-28 ~13:4x: the legal
// check covers closures). The rules table says what may be kept; it does not say where fishing is not allowed at all. This
// module reads the hand-reviewed catalog/advisor/mpa-notice.json and gives, for one region, the named protected areas in that
// region's CDFW snapshot and what each kind means (short, so the rule rows keep their room in the tool result). It is a
// partial list for the whole region, not a check of anyone's spot: no position is checked against the boundaries.
// get_rules sends it only with settings.mpaNotice, which no deployment sets: a reply path that cannot clear an unchecked
// named spot is its own later slice (6c-2) and must land before the notice reaches the model. A region without a reviewed
// list, or whose map port is not in that region, gets null (nothing invented, no dead link).
import catalog from '../../../catalog/advisor/mpa-notice.json' with {type: 'json'};
import {regionConfig} from './regions.ts';
import {portRegion} from '../links.ts';

export interface MpaRegionEntry {
  region: string; snapshot_checked_at: string; areas: {name: string; type: string}[]; map_port: string;
  source_name: string; source_url: string; checked: string; status: 'active' | 'review';
}
export interface MpaCatalog {types: Record<string, string>; types_source_url: string; regions: MpaRegionEntry[]}
export interface MpaNotice {
  coverage: 'partial'; spot_checked: false; areas: string[]; types: Record<string, string>; map_link: string;
  source_url: string; checked: string; review_required: boolean;
}

export const MPA_CATALOG = catalog as MpaCatalog;

/** How to say the notice (added to get_rules' note when the notice is sent). */
export const MPA_NOTE = 'mpa_notice is a partial list for the whole region; no spot was checked against any boundary (spot_checked false): say so and give map_link to check the boundaries. Never say an area is near, at, inside or outside their spot, or that a spot is fine or legal to fish. Give rules only as "if you are outside every protected area, ...". You may name the areas and what each kind means (types).';

/**
 * The protected-area notice for a region, or null for an unknown region, a region without a reviewed list, a list that
 * names an area kind the catalog does not explain (it is not sent half-explained), or a map port outside the region.
 */
export function mpaNotice(regionId: string | null | undefined, data: MpaCatalog = MPA_CATALOG): MpaNotice | null {
  if (!regionConfig(regionId)) return null;
  const entry = data.regions.find(r => r.region === regionId);
  if (!entry || !entry.areas.length || portRegion(entry.map_port) !== regionId) return null;
  const kinds = [...new Set(entry.areas.map(a => a.type))];
  if (!kinds.every(k => typeof data.types[k] === 'string')) return null;
  return {coverage: 'partial', spot_checked: false, areas: entry.areas.map(a => a.name),
    types: Object.fromEntries(kinds.map(k => [k, data.types[k]!])), map_link: `{{link:map:${entry.map_port}}}`,
    source_url: entry.source_url, checked: entry.checked, review_required: entry.status !== 'active'};
}
