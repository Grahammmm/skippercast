// Rules that end on their own date (fishing friend slice 6b, issue #3845; G 2026-11-28 ~13:4x: the legal check is dated and
// exact). The reviewed rules table (answers/rules.ts) has no end date per rule, so an emergency rule that lapses before the
// table's own review date would be stated as current after it ends, or dropped silently if it is extended. This module reads
// the hand-reviewed catalog/advisor/dated-rules.json and says, for one region and one trip day, which of those rules the
// friend must mention and how: 'in_force' up to and including valid_through, then 'check_cdfw' (it may have ended or been
// extended), never "allowed now". A rule not yet in force on the day is left out. Scope is the rule's state and a latitude
// line: a region wholly on the rule's side gets applies 'yes', a region the line crosses (or without bounds) gets 'may', a
// region wholly on the other side (its south edge on or above the line) gets nothing. An entry with north_of_lat too is a
// band (a management area between two lines): wholly inside 'yes', crossing either line 'may', wholly outside nothing. An
// entry with a species list (a groundfish season) is said only for those species and their sub-species (vermilion ->
// rockfish); without a species asked it is left out. An entry with say_from is said only for trip days on or after it: a
// season the reviewed table rows already carry is added only near its end, where its 'extension' (what comes next) matters,
// so it does not crowd those rows out of the tool result before then. An entry with 'excluded' never opens those species
// (a zero limit): asked about one, the friend gets only the excluded sentence, never the season one (#3950 RETURN 1).
import {datedRules as catalog} from '../data/catalog.ts';
import {regionConfig} from '../data/regions.ts';
import {isDate} from '../score/legal.ts';
import {canonicalSpecies, reportSpeciesKey} from '../vision/species.ts';

export interface DatedRuleEntry {
  id: string; title: string; rule: string; rule_wording?: string; jurisdiction: string; south_of_lat: number; line_name: string;
  north_of_lat?: number; species?: string[]; say_from?: string; excluded?: {species: string[]; rule: string};
  /** Said by the photo ID reply beside the table row it quotes, for these species only (photoNotes). `check` replaces the limit past valid_through. */
  photo_note?: {species: string[]; en: string; es: string; check: {en: string; es: string}};
  valid_from: string; valid_through: string; extension: string | null; regulation: string;
  source_name: string; source_url: string; checked: string; status: 'active' | 'review';
}
export interface DatedRule {
  id: string; title: string; rule: string; applies: 'yes' | 'may'; status: 'in_force' | 'check_cdfw';
  valid_through: string; extension: string | null; source_name: string; source_url: string; checked: string; review_required: boolean;
}

export const DATED_RULES = (catalog as {rules: DatedRuleEntry[]}).rules;

/** Where a region sits against a rule's line (or band): wholly inside 'yes', crossing or unknown 'may', wholly outside null. */
function scope(entry: DatedRuleEntry, bounds: unknown): 'yes' | 'may' | null {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(n => typeof n === 'number' && Number.isFinite(n))) return 'may';
  const [, south, , north] = bounds as number[];
  const floor = typeof entry.north_of_lat === 'number' && Number.isFinite(entry.north_of_lat) ? entry.north_of_lat : null;
  if (south! >= entry.south_of_lat || (floor !== null && north! <= floor)) return null;
  return north! <= entry.south_of_lat && (floor === null || south! >= floor) ? 'yes' : 'may';
}

/** Whether a species-scoped entry is about the species asked (its sub-species count as the group); unscoped: always. */
function forSpecies(entry: DatedRuleEntry, speciesKey: string | null | undefined): boolean {
  if (!Array.isArray(entry.species)) return true;
  if (typeof speciesKey !== 'string' || !speciesKey) return false;
  const key = canonicalSpecies(speciesKey);
  return entry.species.includes(key) || entry.species.includes(reportSpeciesKey(key));
}

/**
 * The sentence the friend gets for the species asked: excluded.rule for a species the entry never opens (a zero limit), so
 * the season sentence ("open April 1 ...") never reaches the model for it; otherwise the entry's rule. undefined = an
 * excluded species with no readable sentence: the entry is left out (fail closed; the table rows carry the zero bag).
 */
function sentenceFor(entry: DatedRuleEntry, speciesKey: string | null | undefined): string | undefined {
  const ex = entry.excluded;
  if (!ex || typeof speciesKey !== 'string' || !speciesKey) return entry.rule;
  const list = Array.isArray(ex.species) ? ex.species : [];
  if (!list.includes(canonicalSpecies(speciesKey))) return entry.rule;
  return typeof ex.rule === 'string' && ex.rule.trim() ? ex.rule : undefined;
}

/**
 * The dated rules the friend must mention for a region on a trip day (YYYY-MM-DD), in catalog order. An unknown region or a
 * day that is not a real date gets none (the caller still has the rules table); a region outside the rule's state or wholly
 * outside its line or band gets none; a day before valid_from gets none; a species-scoped rule needs that species asked.
 */
export function datedRules(regionId: string | null | undefined, date: string, entries: readonly DatedRuleEntry[] = DATED_RULES, speciesKey?: string | null): DatedRule[] {
  const region = regionConfig(regionId);
  if (!region || !isDate(date)) return [];
  const state = (region.jurisdiction_id ?? '').split('-')[0];
  const out: DatedRule[] = [];
  for (const e of entries) {
    if (e.jurisdiction !== state || !isDate(e.valid_from) || date < e.valid_from || !forSpecies(e, speciesKey)) continue;
    // An unreadable say_from never hides a rule (the rule is then said from valid_from).
    if (typeof e.say_from === 'string' && isDate(e.say_from) && date < e.say_from) continue;
    const applies = scope(e, (region as {bounds?: unknown}).bounds);
    if (!applies) continue;
    const rule = sentenceFor(e, speciesKey);
    if (rule === undefined) continue;
    // An unreadable end date is never "in force": the friend says to check CDFW.
    const status = isDate(e.valid_through) && date <= e.valid_through ? 'in_force' : 'check_cdfw';
    out.push({id: e.id, title: e.title, rule, applies, status, valid_through: e.valid_through, extension: e.extension,
      source_name: e.source_name, source_url: e.source_url, checked: e.checked, review_required: e.status !== 'active'});
  }
  return out;
}

/**
 * The photo ID reply quotes one table row, not these entries. A limit that row does not carry (Northern vermilion beyond
 * 3 miles from 2027, under a row that says bag 4) is added from the entry's photo_note, with the entry's own source.
 * Past the entry's end date (or with an unreadable one) the number is not repeated: its `check` sentence is said instead.
 */
export function photoNotes(regionId: string | null | undefined, date: string, speciesKey: string, language: 'en' | 'es', entries: readonly DatedRuleEntry[] = DATED_RULES): {label: string; name: string; url: string; checked: string}[] {
  return datedRules(regionId, date, entries, speciesKey).flatMap(d => {
    const note = entries.find(e => e.id === d.id)?.photo_note;
    if (!note?.species.includes(canonicalSpecies(speciesKey))) return [];
    return [{label: (d.status === 'in_force' ? note : note.check)[language], name: d.source_name, url: d.source_url, checked: d.checked}];
  });
}
