// Fish Brain wave 2 ar (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice ar; DESIGN-BRAIN step 4 "the daily result
// remains available for every region/target/mode"): for any of the 21 areas, whether each catalog target is open, closed or
// to double-check today and tomorrow in the rules table. It reads the table the way the spot and week gates do
// (answers/rules.ts lookupGateRules, the gates' read of lookupRules, the one place the advisor reads a regulation, then
// score/legal.ts everyRowLegal): a day is
// open only when the target has a row and every one of its rows is reviewed, in date and open that day; closed only when
// every row says closed; otherwise double-check (a row in review or past its review day, no row, or rows that disagree, such
// as a boat closure beside a shore exemption). Area-wide: it never reads a place's own rules, a protected area, a size, bag
// or depth limit, and it is not a trip call. Lingcod, cabezon and kelp greenling also read the rockfish groundfish rows
// whose label names them (score/legal.ts bindsSpecies), and a sub-rule row (the southern white seabass spring limit) never
// decides a day alone (isSubRule): both read double-check rather than a definite open or closed. Served only to the
// signed-in admin (routes/admin.ts
// /api/admin/fish-brain/rules), private, no-store. Early, unproven.
// Wave 2 aw: each target also carries one reading per way of fishing the table names (shore, pier, boat), read the way the
// spot and week gates read it (everyRowLegal with the way, wave 2 rm): a row whose "Mode:" names only other ways is left
// out, so a shore angler in the central boat closure reads the shore rows. `modes` maps the catalog's ways of fishing to
// those readings (kayak and charter fish from a boat).
// Wave 2 sp: spearfishing reads the table's diving and spearfishing rows ("Mode: dive_spear.": the divers' groundfish,
// sheephead and lobster rows) instead of every way's rows together, so a diver is not told to double-check because of a
// boat closure or a hoop-net season.
import {fishBrainRegions} from './data/catalog.ts';
import {lookupGateRules, type Rule} from './answers/rules.ts';
import {localDate, PACIFIC} from './answers/time.ts';
import {jurisdictionFor} from './data/regions.ts';
import {appliesTo, bindsSpecies, everyRowLegal, TABLE_WAYS, type TableWay} from './score/legal.ts';
import {CATALOG_TARGETS} from './fish-brain-catalog.ts';

export const AREA_RULES_VERSION = 'ar-area-rules-v4';
export type AreaDay = 'open' | 'closed' | 'double-check';
/** One reading: the rule rows it read, the oldest one's review day and one reading per date (the block's `dates`). */
export interface AreaReading {rows: number; checked: string | null; days: AreaDay[]}
/** One target in one area: every way's rows together, and one reading per way of fishing the table names. */
export interface AreaRule extends AreaReading {target: string; ways: Record<TableWay, AreaReading>}
export interface AreaRules {
  version: typeof AREA_RULES_VERSION; label: 'early, unproven'; region_id: string; region_name: string; jurisdiction: string | null;
  /** The area's local date now and the next day, in the area's time zone (the page re-reads once its today is over). */
  dates: string[]; timezone: string;
  /** The catalog's ways of fishing to the reading each one uses in `ways`; null reads every way's rows together. */
  modes: Readonly<Record<string, TableWay | null>>;
  /** Every catalog target in catalog order, or null when the rules table could not be read (then `missing` says so). */
  targets: AreaRule[] | null; missing: string | null; scope: string;
}

type DoorArea = {id: string; name: string; timezone?: string};
const AREAS = (fishBrainRegions as {regions: DoorArea[]}).regions;
export const AREA_SCOPE = 'The whole area\'s rules table for one way of fishing (every way together when none is chosen): not a place\'s own rules, a protected area, a size, bag or depth limit, or a trip call.';
/** The catalog's ways of fishing (audience-playbook.json modes) to the table's ways (fish-brain-spot.ts ruleModeOf; a
 *  spearfisher reads the diving and spearfishing rows, wave 2 sp). */
export const MODE_RULE_WAY: Readonly<Record<string, TableWay | null>> = Object.freeze({private_boat: 'boat', charter: 'boat',
  kayak: 'boat', shore: 'shore', pier: 'pier', spear: 'dive_spear'});

/** The reading of one target's rows (`way` absent: every way's rows) over the dates. */
function reading(rows: readonly Rule[], target: string, dates: readonly string[], way?: TableWay): AreaReading {
  const legal = everyRowLegal(rows, target, dates, way);
  // The rows everyRowLegal reads: the target's own key (a parent group's rows carry the parent's key), and a host row
  // whose label names it (bindsSpecies, wave 2 ln), for this way.
  const own = rows.filter(r => bindsSpecies(r, target) && (!way || appliesTo(r, way))).length;
  // No row at all is double-check on every day in everyRowLegal, so `checked` is null only beside double-check.
  const days = dates.map((d): AreaDay => legal.closed?.includes(d) ? 'closed' : legal.double_check?.includes(d) ? 'double-check' : 'open');
  return {rows: own, checked: legal.checked, days};
}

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
    jurisdiction: jurisdictionFor(area.id), dates, timezone: area.timezone ?? PACIFIC, modes: MODE_RULE_WAY, scope: AREA_SCOPE} as const;
  const unread = {...block, targets: null, missing: 'the rules table could not be read: no fish is confirmed open'};
  if (!db) return unread;
  try {
    const rows = await Promise.all(targets.map(speciesKey => lookupGateRules(db, {region: area.id, speciesKey, now})));
    return {...block, missing: null, targets: targets.map((target, i) => ({target, ...reading(rows[i]!, target, dates),
      ways: Object.fromEntries(TABLE_WAYS.map(way => [way, reading(rows[i]!, target, dates, way)])) as Record<TableWay, AreaReading>}))};
  } catch { return unread; }
}
