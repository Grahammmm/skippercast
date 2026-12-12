// Fishing Friend brain v1, check 2 (spec 012 FR-001/FR-002, ops tracker AGE-937): reads the reviewed
// catalog/advisor/audience-playbook.json (how to answer each way of fishing in each region group) and
// catalog/advisor/species-drivers.json (what drives each first-set species, each driver with its source and
// confidence). Pure lookups for get_approach; no condition, rule or catch value comes from here: conditions
// come from get_conditions, rules from get_rules, reports from get_port_report. A check with no SkipperCast feed
// carries its missing_say wording so the model says what is missing instead of guessing.
import {audiencePlaybook as playbook, speciesDrivers as drivers, speciesExtra as extra} from '../data/catalog.ts';
import {fold, resolveSpecies} from './resolve.ts';

const PARENT = new Map((extra.species as {key: string; parent: string | null}[]).filter(e => e.parent).map(e => [e.key, e.parent!] as const));

interface Check {label: string; data: string | null; missing_say: string}
interface Threshold {rule: string; source_url: string | null}
interface Mode {
  label: string; words: string[]; safety_angler: string | null; check_first: string[];
  safety: {gate: string; thresholds: Threshold[]; notes: string[]}; rules_topics: string[]; answer_order: string[];
  never: string[]; species: Record<string, string[]>;
}
/**
 * A driver's typed values for a rules-based score (species-drivers.json method): months 1-12, water temperature in F,
 * use: false = not a driver. basis says what a temperature range is: catch = tied to fishing success; range = only
 * where the fish is found or does well, never a reason fishing is better or worse. effect: 'none' = the source found no
 * effect of this driver (a tide card that says the tide does not matter).
 */
export interface Fit {months?: number[]; f?: [number, number]; basis?: 'catch' | 'range'; use?: boolean; effect?: 'none'}
interface Driver {value: string | null; missing?: string; fit?: Fit; sources?: string[]; confidence?: 'high' | 'medium' | 'low'; via?: string; topics?: string[]}
/** Wave 2 fw (AGE-2378): one measured diet study, re-read in its source (who was sampled, what they ate, where, when, how, how many). */
export interface DietRow {who: string; ate: string; where: string; when: string; method: string; n: number | null; source: string; checked_at: string}
/** Wave 2 fw: a card's measured diet, outside the nine drivers (the Friend's driver list never reads it); not a forecast of
 *  prey today and never a vote. `not_measured` says what was looked for and not found. */
export interface Diet {measured: DietRow[]; not_measured: {said: string; sources: string[]; checked_at: string} | null}
export interface Card {id: string; name: string; advisor_key: string | null; regulations_ref: string; region_groups: string[]; drivers: Record<string, Driver>; diet?: Diet}

const PLAYBOOK = playbook as unknown as {
  ask_mode: {question: string; rule: string}; region_groups: Record<string, {label: string; regions: string[]}>;
  checks: Record<string, Check>; modes: Record<string, Mode>;
};
const CARDS = (drivers as unknown as {species: Card[]}).species;
const CONFIDENCE_WORDS = (drivers as unknown as {confidence_words: Record<string, string>}).confidence_words;

/** The playbook's mode ids in its order: charter, private_boat, kayak, shore, pier, spear. */
export const MODE_IDS: readonly string[] = Object.freeze(Object.keys(PLAYBOOK.modes));
/** The one short question the Friend asks when the way they fish changes the answer and none is saved. */
export const ASK_MODE = PLAYBOOK.ask_mode.question;

const GROUP_OF = new Map<string, string>();
for (const [group, g] of Object.entries(PLAYBOOK.region_groups)) for (const r of g.regions) GROUP_OF.set(r, group);
/** The region group (North, Central, South) a region id belongs to, or null for a region the playbook does not list. */
export const regionGroup = (region: string | null | undefined): string | null => (region && GROUP_OF.get(region)) || null;

/** A single fishing preference, including the Spanish terms used in profile answers. */
export function exactMode(answer: string): string | null {
  const words = fold(answer);
  const spanish: Record<string, string> = {muelle: 'pier', orilla: 'shore', 'barco privado': 'private_boat'};
  const matches = MODE_IDS.filter(id => fold(id) === words || spanish[words] === id ||
    PLAYBOOK.modes[id]!.words.some(word => fold(word) === words));
  return matches.length === 1 ? matches[0]! : null;
}

/** A mode id from a mode id or the person's words ("spearfishing", "off the pier"), longest word first; null when none matches. */
export function modeFrom(text: string | null | undefined): string | null {
  const raw = String(text ?? '').trim().toLowerCase();
  if (MODE_IDS.includes(raw)) return raw;
  const hay = ` ${fold(raw)} `;
  const words = MODE_IDS.flatMap(id => PLAYBOOK.modes[id]!.words.map(w => [fold(w), id] as const)).sort((a, b) => b[0].length - a[0].length);
  return words.find(([w]) => w && hay.includes(` ${w} `))?.[1] ?? null;
}

/** "<label> (<mode id>)" for a saved mode, for the contact brief; null when none is saved or it is no longer a mode. */
export const modeLabel = (mode: string | null | undefined): string | null =>
  mode && MODE_IDS.includes(mode) ? `${PLAYBOOK.modes[mode]!.label} (${mode})` : null;

/**
 * The driver card for a species: the card id or its name before the bracket first ("striped bass", "surfperch",
 * which the advisor does not key yet, so "striped bass" never falls through to a shorter bass word), then
 * resolveSpecies to the card's advisor_key or that key's species-extra parent (vermilion -> rockfish).
 */
export function cardFor(text: string | null | undefined): Card | null {
  const hay = ` ${fold(text)} `;
  const named = CARDS.find(c => [c.id, c.name.split('(')[0]!].some(n => hay.includes(` ${fold(n)} `)));
  if (named) return named;
  const key = resolveSpecies(text)?.key;
  if (!key) return null;
  return CARDS.find(c => c.advisor_key === key) ?? CARDS.find(c => c.advisor_key !== null && c.advisor_key === PARENT.get(key)) ?? null;
}

const MISSING_CARD = "I don't have a driver card for that fish yet.";

/**
 * A card's drivers for the model: known ones with their value, confidence in words and first source; unknown ones with what to say; rules only as get_rules topics.
 * A driver in `brief` keeps its confidence but not its value (worth_it already carries what the card says for it).
 */
export function driversFor(card: Card, withSources = true, brief: ReadonlySet<string> = new Set()): Record<string, unknown> {
  const used: Record<string, unknown>[] = [], missing: Record<string, string>[] = [];
  let rules: unknown = null;
  for (const [name, d] of Object.entries(card.drivers)) {
    if (name === 'rules') { rules = {via: d.via ?? 'get_rules', topics: d.topics ?? []}; continue; }
    if (d.value === null) { missing.push({driver: name, say: d.missing ?? 'No reviewed source says.'}); continue; }
    used.push({driver: name, ...(brief.has(name) ? {} : {value: d.value}), confidence: d.confidence ? CONFIDENCE_WORDS[d.confidence] ?? null : null,
      ...(withSources && d.sources?.length ? {source: d.sources[0]} : {})});
  }
  return {species: card.id, name: card.name, region_groups: card.region_groups, used, missing, rules};
}

export interface Approach {
  mode: string | null; region: string; region_group: string | null; result: Record<string, unknown>;
}

/**
 * How to answer this person: the playbook entry for their mode in their region group (checks first, each with
 * the tool that feeds it or what to say when nothing does; the safety gate and its rules; rule topics for
 * get_rules; the answer order; what never to say; the species to talk about first), plus the driver card for
 * `species` when asked. With no mode: need_mode and the one question, plus the card (drivers do not depend on mode).
 * `worth` (get_approach's rules-based read, score/drivers.ts) goes in as worth_it.
 */
export function approachFor(mode: string | null, region: string, species: string | null, fit: number,
  worth: {drivers: readonly {driver: string; limit?: string}[]} | null = null): Approach {
  const group = regionGroup(region);
  const card = species ? cardFor(species) : null;
  const speciesPart = (withSources: boolean, brief: ReadonlySet<string>): Record<string, unknown> => !species ? {}
    : card ? {drivers: driversFor(card, withSources, brief), ...(group && !card.region_groups.includes(group) ? {out_of_range: `No reviewed source puts ${card.name} in the ${group} group; say so.`} : {})}
    : {drivers: null, drivers_missing: MISSING_CARD};
  const m = mode ? PLAYBOOK.modes[mode] : undefined;
  const base = {region, region_group: group, ...(group ? {} : {region_note: 'This region is not in the playbook yet: answer only generally and say so.'})};
  const build = (level: number): Record<string, unknown> => {
    const withWorth = worth !== null && level < 4;
    // A driver read with a limit keeps the card's wording: it says what the card's range is and is not.
    const brief = new Set(withWorth && level >= 3 ? worth.drivers.filter(d => !d.limit).map(d => d.driver) : []);
    const worthPart = withWorth ? {worth_it: worth} : {};
    if (!m) return {need_mode: true, ask: ASK_MODE, ask_rule: PLAYBOOK.ask_mode.rule, ...base, ...speciesPart(level < 1, brief), ...worthPart};
    return {
      mode, mode_label: m.label, ...base,
      check_first: m.check_first.map(id => {
        const c = PLAYBOOK.checks[id]!;
        return c.data ? {check: id, from: c.data} : {check: id, no_feed: true, say: c.missing_say};
      }),
      safety: {gate: m.safety.gate, rules: m.safety.thresholds.map(t => t.rule), ...(level < 5 ? {notes: m.safety.notes} : {})},
      rules_topics: m.rules_topics,
      answer_order: m.answer_order,
      never: m.never,
      ...(level < 2 ? {species_first: group ? m.species[group] ?? [] : []} : {}),
      ...speciesPart(level < 1, brief),
      ...worthPart,
    };
  };
  // Cut to one read: driver sources first, then the species list, then the card wording worth_it repeats, then
  // worth_it itself, safety notes last.
  let result = build(0);
  for (let level = 1; level <= 5 && JSON.stringify(result).length > fit; level++) result = build(level);
  return {mode: m ? mode : null, region, region_group: group, result};
}
