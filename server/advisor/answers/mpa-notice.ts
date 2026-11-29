// The marine protected area notice for "is it legal?" (fishing friend slice 6c, issue #3845; G 2026-11-28 ~13:4x: the legal
// check covers closures). The rules table says what may be kept; it does not say where fishing is not allowed at all. This
// module reads the hand-reviewed catalog/advisor/mpa-notice.json and gives, for one region, the named protected areas in that
// region's CDFW snapshot and what each kind means (short, so the rule rows keep their room in the tool result). It never says
// a spot is inside or outside an area: no position is checked against the boundaries on the reply path, so the friend names
// the areas and says to check the boundary before fishing near one (MPA_NOTE). A region without a reviewed list gets null
// (the caller sends nothing rather than an invented list).
import catalog from '../../../catalog/advisor/mpa-notice.json' with {type: 'json'};
import {regionConfig} from './regions.ts';

export interface MpaRegionEntry {
  region: string; snapshot_checked_at: string; areas: {name: string; type: string}[];
  source_name: string; source_url: string; checked: string; status: 'active' | 'review';
}
export interface MpaCatalog {types: Record<string, string>; types_source_url: string; regions: MpaRegionEntry[]}
export interface MpaNotice {areas: string[]; types: Record<string, string>; source_url: string; checked: string; review_required: boolean}

export const MPA_CATALOG = catalog as MpaCatalog;

/** How to say the notice (added to get_rules' note when the notice is sent): never "you are outside it". */
export const MPA_NOTE = 'mpa_notice: name the protected areas near their spot and what that kind means (types). Never say a spot is inside or outside one: say to check the boundary on the map or at its source_url first.';

/**
 * The protected-area notice for a region, or null for an unknown region, a region without a reviewed list, or a list that
 * names an area kind the catalog does not explain (it is not sent half-explained).
 */
export function mpaNotice(regionId: string | null | undefined, data: MpaCatalog = MPA_CATALOG): MpaNotice | null {
  if (!regionConfig(regionId)) return null;
  const entry = data.regions.find(r => r.region === regionId);
  if (!entry || !entry.areas.length) return null;
  const kinds = [...new Set(entry.areas.map(a => a.type))];
  if (!kinds.every(k => typeof data.types[k] === 'string')) return null;
  return {areas: entry.areas.map(a => a.name), types: Object.fromEntries(kinds.map(k => [k, data.types[k]!])),
    source_url: entry.source_url, checked: entry.checked, review_required: entry.status !== 'active'};
}
