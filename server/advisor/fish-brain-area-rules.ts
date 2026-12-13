// Fish Brain wave 2 ar (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice ar; DESIGN-BRAIN step 4 "the daily result
// remains available for every region/target/mode"): for any of the 21 areas, whether each catalog target is open, closed or
// to double-check today and tomorrow in the rules table. It reads the table the way the spot and week gates do
// (answers/rules.ts lookupGateRules, the gates' read of lookupRules, the one place the advisor reads a regulation, then
// score/legal.ts everyRowLegal): a day is
// open only when the target has a row and every one of its rows is reviewed, in date and open that day; closed only when
// every row says closed; otherwise double-check (a row in review or past its review day, no row, or rows that disagree, such
// as a boat closure beside a shore exemption). Area-wide and mode-blind: it never reads a place's own rules, a protected
// area, a size, bag or depth limit, and it is not a trip call. Lingcod, cabezon and kelp greenling also read the rockfish
// groundfish rows whose label names them (score/legal.ts bindsSpecies), and a sub-rule row (the southern white seabass
// spring limit) never decides a day alone (isSubRule): both read double-check rather than a definite open or closed. Served
// only to the signed-in admin (routes/admin.ts
// /api/admin/fish-brain/rules), private, no-store. Early, unproven.
import {fishBrainRegions} from './data/catalog.ts';
import {lookupGateRules} from './answers/rules.ts';
import {localDate, PACIFIC} from './answers/time.ts';
import {jurisdictionFor} from './data/regions.ts';
import {bindsSpecies, everyRowLegal} from './score/legal.ts';
import {CATALOG_TARGETS} from './fish-brain-catalog.ts';

export const AREA_RULES_VERSION = 'ar-area-rules-v2';
export type AreaDay = 'open' | 'closed' | 'double-check';
/** One target in one area: its own rule rows, the oldest row's review day and one reading per date (the block's `dates`). */
export interface AreaRule {target: string; rows: number; checked: string | null; days: AreaDay[]}
export interface AreaRules {
  version: typeof AREA_RULES_VERSION; label: 'early, unproven'; region_id: string; region_name: string; jurisdiction: string | null;
  /** The area's local date now and the next day, in the area's time zone (the page re-reads once its today is over). */
  dates: string[]; timezone: string;
  /** Every catalog target in catalog order, or null when the rules table could not be read (then `missing` says so). */
  targets: AreaRule[] | null; missing: string | null; scope: string;
}

type DoorArea = {id: string; name: string; timezone?: string};
const AREAS = (fishBrainRegions as {regions: DoorArea[]}).regions;
export const AREA_SCOPE = 'The whole area\'s rules table, every way of fishing together: not a place\'s own rules, a protected area, a size, bag or depth limit, or a trip call.';

/** The calendar day after a YYYY-MM-DD date. */
export function nextDay(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + 1)).toISOString().slice(0, 10);
}

/** Whether a region id is one of the door's 21 areas. */
export const isArea = (regionId: string): boolean => AREAS.some(a => a.id === regionId);

/**
 * The rules-table reading of every catalog target in one area for its local today and tomorrow, or null for an unknown
 * area. No table (`db` absent) or a failed read gives `targets: null` with the reason, never an open.
 */
export async function areaRules(db: D1Database | null | undefined, regionId: string, now: number,
    targets: readonly string[] = CATALOG_TARGETS.map(t => t.id)): Promise<AreaRules | null> {
  const area = AREAS.find(a => a.id === regionId);
  if (!area) return null;
  const today = localDate(now, area.timezone), dates = [today, nextDay(today)];
  const block = {version: AREA_RULES_VERSION, label: 'early, unproven', region_id: area.id, region_name: area.name,
    jurisdiction: jurisdictionFor(area.id), dates, timezone: area.timezone ?? PACIFIC, scope: AREA_SCOPE} as const;
  const unread = {...block, targets: null, missing: 'the rules table could not be read: no fish is confirmed open'};
  if (!db) return unread;
  try {
    const rows = await Promise.all(targets.map(speciesKey => lookupGateRules(db, {region: area.id, speciesKey, now})));
    return {...block, missing: null, targets: targets.map((target, i) => {
      const legal = everyRowLegal(rows[i]!, target, dates);
      // The rows everyRowLegal reads: the target's own key (a parent group's rows carry the parent's key), and a host row
      // whose label names it (bindsSpecies, wave 2 ln).
      const own = rows[i]!.filter(r => bindsSpecies(r, target)).length;
      // No row at all is double-check on every day in everyRowLegal, so `checked` is null only beside double-check.
      const days = dates.map((d): AreaDay => legal.closed?.includes(d) ? 'closed' : legal.double_check?.includes(d) ? 'double-check' : 'open');
      return {target, rows: own, checked: legal.checked, days};
    })};
  } catch { return unread; }
}
