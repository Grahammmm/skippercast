// Rules that end on their own date (fishing friend slice 6b, issue #3845; G 2026-11-28 ~13:4x: the legal check is dated and
// exact). The reviewed rules table (answers/rules.ts) has no end date per rule, so an emergency rule that lapses before the
// table's own review date would be stated as current after it ends, or dropped silently if it is extended. This module reads
// the hand-reviewed catalog/advisor/dated-rules.json and says, for one region and one trip day, which of those rules the
// friend must mention and how: 'in_force' up to and including valid_through, then 'check_cdfw' (it may have ended or been
// extended), never "allowed now". A rule not yet in force on the day is left out. Scope is the rule's state and a latitude
// line: a region wholly on the rule's side gets applies 'yes', a region the line crosses (or without bounds) gets 'may', a
// region wholly on the other side (its south edge on or above the line) gets nothing.
import catalog from '../../../catalog/advisor/dated-rules.json' with {type: 'json'};
import {regionConfig} from './regions.ts';
import {isDate} from '../score/legal.ts';

export interface DatedRuleEntry {
  id: string; title: string; rule: string; rule_wording?: string; jurisdiction: string; south_of_lat: number; line_name: string;
  valid_from: string; valid_through: string; extension: string | null; regulation: string;
  source_name: string; source_url: string; checked: string; status: 'active' | 'review';
}
export interface DatedRule {
  id: string; title: string; rule: string; applies: 'yes' | 'may'; status: 'in_force' | 'check_cdfw';
  valid_through: string; extension: string | null; source_name: string; source_url: string; checked: string; review_required: boolean;
}

export const DATED_RULES = (catalog as {rules: DatedRuleEntry[]}).rules;

/** Where a region sits against a rule's line: wholly south 'yes', crossing or unknown 'may', wholly north null. */
function scope(entry: DatedRuleEntry, bounds: unknown): 'yes' | 'may' | null {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(n => typeof n === 'number' && Number.isFinite(n))) return 'may';
  const [, south, , north] = bounds as number[];
  if (north! <= entry.south_of_lat) return 'yes';
  return south! < entry.south_of_lat ? 'may' : null;
}

/**
 * The dated rules the friend must mention for a region on a trip day (YYYY-MM-DD), in catalog order. An unknown region or a
 * day that is not a real date gets none (the caller still has the rules table); a region outside the rule's state or wholly
 * north of its line gets none; a day before valid_from gets none.
 */
export function datedRules(regionId: string | null | undefined, date: string, entries: readonly DatedRuleEntry[] = DATED_RULES): DatedRule[] {
  const region = regionConfig(regionId);
  if (!region || !isDate(date)) return [];
  const state = (region.jurisdiction_id ?? '').split('-')[0];
  const out: DatedRule[] = [];
  for (const e of entries) {
    if (e.jurisdiction !== state || !isDate(e.valid_from) || date < e.valid_from) continue;
    const applies = scope(e, (region as {bounds?: unknown}).bounds);
    if (!applies) continue;
    // An unreadable end date is never "in force": the friend says to check CDFW.
    const status = isDate(e.valid_through) && date <= e.valid_through ? 'in_force' : 'check_cdfw';
    out.push({id: e.id, title: e.title, rule: e.rule, applies, status, valid_through: e.valid_through, extension: e.extension,
      source_name: e.source_name, source_url: e.source_url, checked: e.checked, review_required: e.status !== 'active'});
  }
  return out;
}
