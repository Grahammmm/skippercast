// get_species (docs/plans/text-advisor/04-advisor-engine.md § Tools, 06 § fish ID
// step 4): what the catalogs say about a species: catalog/species.json claims
// (each with its source and confidence), its depth note, look-alikes with their
// cues from catalog/advisor/lookalikes.json, and the release note from
// catalog/advisor/protected.json. A sub-species (vermilion) gets its parent
// group's claims. No rule, no catch claim: rules come only from get_rules.
// TA-A6: the cues are in the reply language (lookalikes.json cues_es).
// #3845 F3: life_history = the reviewed species-kb.json facts (each with its CDFW
// source; a fact no reviewed source gives stays null), labelled as life history,
// not where fish are today. The result stays within one read: claims go first.
import {echoText, TOOL_RESULT_MAX, type AdvisorTool} from './tool.ts';
import {kbFor} from '../score/species-kb.ts';
import catalog from '../../../catalog/species.json' with {type: 'json'};
import extra from '../../../catalog/advisor/species-extra.json' with {type: 'json'};
import lookalikes from '../../../catalog/advisor/lookalikes.json' with {type: 'json'};
import {PROTECTED, canonicalSpecies} from '../vision/species.ts';
import {resolveSpecies} from '../answers/resolve.ts';

interface Claim {claim: string; source_url: string; confidence?: string}
interface CatalogSpecies {id: string; name: string; scientific_name?: string; claims?: Claim[]; depth_strategy?: string}
interface Extra {key: string; name: string; scientific_name?: string; parent: string | null}
const SPECIES = new Map((catalog.species as CatalogSpecies[]).map(s => [s.id, s] as const));
const EXTRA = new Map((extra.species as Extra[]).map(e => [e.key, e] as const));
type Cues = {cues: string[]; cues_es?: string[]; lookalikes: string[]; source: string};
const CUES = lookalikes.species as Record<string, Cues>;
/** TA-A6: the cues in the reply language (cues_es for Spanish when present). */
const cuesIn = (c: Cues | null, language: string | undefined): string[] => !c ? [] : language === 'es' && c.cues_es?.length ? c.cues_es : c.cues;
const nameOf = (key: string): string => SPECIES.get(key)?.name ?? EXTRA.get(key)?.name ?? key;

/** Cues for a key, or for a synonym that shares it (halibut uses california-halibut's). */
function cuesFor(key: string): Cues | null {
  if (CUES[key]) return CUES[key]!;
  const synonym = Object.keys(CUES).find(k => canonicalSpecies(k) === key);
  return synonym ? CUES[synonym]! : null;
}

const KB_FIELDS = ['primary_depth', 'common_depth', 'adult_habitat', 'seasonal_movement', 'spawning', 'prey', 'season', 'tactics', 'temperature'] as const;
export const LIFE_HISTORY_NOTE = 'Life history from CDFW, not where fish are today; null means no reviewed source says, so do not fill it in.';
const FIT = TOOL_RESULT_MAX - 100;

/** The KB facts for a species or group member ({value, unit, source} or null); null when the KB knows none (a group, an unlisted fish). */
function lifeHistory(key: string, asked: string): Record<string, unknown> | null {
  // A member the resolver folds into its group (olive rockfish -> rockfish) still gets its own KB facts.
  const member = kbFor(asked.trim().toLowerCase().replace(/\s+/g, '-'));
  const rec = member && member.group === key ? member : kbFor(key);
  if (!rec) return null;
  const facts: Record<string, unknown> = {};
  for (const name of KB_FIELDS) {
    const f = rec.facts[name];
    facts[name] = f ? {value: f.value, unit: f.unit === 'text' ? undefined : f.unit, source: f.source_url} : null;
  }
  return Object.values(facts).some(Boolean) ? {note: LIFE_HISTORY_NOTE, about: rec.key, ...facts} : null;
}

export const getSpecies: AdvisorTool = {
  name: 'get_species',
  description: "What SkipperCast knows about a species: habitat, depth, season notes and look-alikes with how to tell them apart.",
  input_schema: {type: 'object', additionalProperties: false, required: ['species_key'], properties: {species_key: {type: 'string'}}},
  roles: ['angler', 'skipper', 'crew'],
  intent: 'species',
  async run(input, ctx) {
    const key = resolveSpecies(String(input.species_key ?? ''))?.key;
    if (!key) return {result: {error: 'unknown species', asked: echoText(input.species_key)}};
    const own = SPECIES.get(key), parentKey = EXTRA.get(key)?.parent ?? null, parent = parentKey ? SPECIES.get(parentKey) : undefined;
    const source = own ?? parent;
    const cue = cuesFor(key);
    const prot = PROTECTED.find(p => p.key === key);
    const result = {
      species_key: key, name: nameOf(key), scientific_name: own?.scientific_name ?? EXTRA.get(key)?.scientific_name ?? null,
      group: parentKey && parentKey !== key ? {species_key: parentKey, name: nameOf(parentKey)} : null,
      claims: (source?.claims ?? []).slice(0, 3).map(c => ({claim: c.claim, source: c.source_url, confidence: c.confidence ?? null, about: source === own ? key : parentKey})),
      depth_note: source?.depth_strategy ?? null,
      life_history: lifeHistory(key, String(input.species_key ?? '')),
      identify: cue ? {cues: cuesIn(cue, ctx?.language), source: cue.source} : null,
      lookalikes: (cue?.lookalikes ?? []).map(canonicalSpecies).filter(k => k !== key).map(k => ({species_key: k, name: nameOf(k), cues: cuesIn(cuesFor(k), ctx?.language)})),
      protected: prot ? {must_release: prot.must_release, note: prot.note, source: prot.source} : null,
      rules: 'Not here: call get_rules for size, bag and season.',
      link: `{{link:species:${key}}}`,
    };
    while (result.claims.length && JSON.stringify(result).length > FIT) result.claims.pop();
    return {result};
  },
};
