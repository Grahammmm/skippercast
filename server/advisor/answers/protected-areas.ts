// Named marine protected areas for get_rules `area` (AGE-3342): "can I keep a lingcod in Point Buchon SMCA?". Reads
// catalog/advisor/protected-areas.json, every area and special closure of 14 CCR 632(b) with the sentences that let a
// recreational visitor take something. A name is matched to one area only when it can mean no other: many names belong to two
// or three areas side by side with opposite rules (Point Buchon SMR and Point Buchon SMCA), and a place name alone (Dana Point)
// is a town, a harbor or a stretch of coast, not the area; then the answer is a question, never a rule. Nothing here checks a
// position.
import {protectedAreas as catalog} from '../data/catalog.ts';
import {regionConfig} from '../data/regions.ts';
import {fold} from './resolve.ts';

export type AreaKind = 'SMR' | 'SMCA' | 'SMP' | 'SMRMA' | 'closure';
export interface ProtectedArea {
  n: number; name: string; kind: AreaKind; county: string; region: string; allowed: string[]; also?: string[]; aka?: string[]; no_fish_rows?: true; page: string;
}
export interface AreaCatalog {
  checked: string; review_due: string; status: 'active' | 'review'; kinds: Record<AreaKind, string>; terms: Record<string, string>; areas: ProtectedArea[];
}
export const AREA_CATALOG = catalog as unknown as AreaCatalog;

/** How to say an area's rule, an unclear name and an unknown one (added to get_rules' note). */
const WHERE = 'protected_area is the official rule inside that area, not a check of where they are: never say a spot is inside, outside or near it; give map_link for the boundary. ';
const SOURCE = 'Say what also says when it touches their question. Name the section and the checked date; review_required: add "double-check with CDFW".';
export const AREA_NOTE = 'First settle from protected_area.allowed whether their fish may be taken there at all; if not, the answer is no, and no limit or season of that fish goes with it. ' + WHERE
  + 'Only what allowed lists may be taken there, only by the method and from the place it names; never stretch it to another fish or method. It opens no season: the fish\'s own season, size, bag and gear rules still apply. ' + SOURCE;
/** A special closure keeps people, boats or gear out; which fish may be taken is not in it, either way. */
export const CLOSURE_NOTE = 'Say what the special closure closes (entry, boats or gear) and when. It bans no fish by itself and gives no leave to fish there: the ordinary rules and any reserve around it do that; state no limit. ' + WHERE + SOURCE;
export const ASK_NOTE = 'protected_area.which: protected areas with that name, or a name like it; the place by itself is not the protected area. Ask if they mean inside one of these, by full name; state no rule for any of them yet.';
export const UNKNOWN_NOTE = 'protected_area.not_found: no area by that name is in the list. Say so, ask for its name as CDFW\'s map shows it, and never say the place is not protected.';

/** The kind a person named. "Reserve" and "closure" alone count: a wrong guess finds no area of that kind and asks. */
const KINDS: readonly [AreaKind, RegExp][] = [
  ['SMRMA', /\bsmrmas?\b|\b(?:state )?(?:marine )?recreational management area\b/g],
  ['closure', /\b(?:special )?closures?\b/g],
  ['SMCA', /\bsmcas?\b|\b(?:state )?(?:marine )?conservation area\b/g],
  ['SMP', /\bsmps?\b|\b(?:state )?marine park\b/g],
  ['SMR', /\bsmrs?\b|\b(?:state )?(?:marine )?reserve\b/g],
];
/** The federal reserves round the Channel Islands share names with state areas, have other rules and are not in the list. */
const FEDERAL = /\bfederal\b|\bfm(?:r|ca)s?\b/;
/** Words that say they mean the protected area, whatever its kind. */
const PROTECTED = /\bmpas?\b|\b(?:marine )?(?:protected|managed) area\b|\bno take (?:area|zone)\b/g;
const FILLER = /\b(?:no take|the|a|in|inside|at|of|to|off|near|islands?)\b/g;
/** A phrase of these words alone ("the bay") names no area, unless it is a whole name (South Point). */
const COMMON = /^(?:(?:bay|beach|canyon|cove|estuary|head|lagoon|north|point|reef|river|rock|slough|south|state|marine)(?: |$))+$/;
/** A name as both sides are compared: no apostrophes, "Pt" as "Point", one spelling of the Farallones. */
const plain = (text: string): string => fold(text.replace(/['’]/g, '')).replace(/\bpt\b/g, 'point').replace(/\bsaint\b/g, 'st')
  .replace(/\bse\b/g, 'southeast')
  .replace(/\bfarr?all?on(?:e?s)?\b/g, 'farallon').replace(FILLER, ' ').replace(/\s+/g, ' ').trim();
const holds = (long: string, short: string): boolean => ` ${long} `.includes(` ${short} `);
const names = (a: ProtectedArea): string[] => [a.name, ...(a.aka ?? [])].map(plain);
const fullName = (a: ProtectedArea, c: AreaCatalog): string => `${a.name} ${c.kinds[a.kind]}`;

/** More candidates than this is no name at all ("the bay", "Point"). */
const MAX_WHICH = 6;
export type AreaMatch = {area: ProtectedArea} | {which: ProtectedArea[]} | null;

/**
 * The one area a person named, the areas to ask about, or null.
 * One area is an answer only when they said they mean a protected area (its kind, or "MPA") and the name fits no other of
 * that kind, or is its whole name. A place name alone, two kinds ("SMR or SMCA"), a federal area, or a kind no area of that
 * name has, is asked about.
 */
export function findArea(text: string, c: AreaCatalog = AREA_CATALOG): AreaMatch {
  let rest = fold(text.replace(/['’]/g, ''));
  const said: AreaKind[] = [], federal = FEDERAL.test(rest);
  for (const [k, words] of KINDS) if (rest.search(words) >= 0) { said.push(k); rest = rest.replace(words, ' '); }
  const kind = said.length === 1, meant = !federal && (kind || (!said.length && rest.search(PROTECTED) >= 0)), asked = plain(rest.replace(PROTECTED, ' '));
  if (!asked || (COMMON.test(asked) && !c.areas.some(a => names(a).includes(asked)))) return null;
  // Part of an official name is enough to ask with; another name for an area must be given whole ("Catalina" is not Cat Harbor).
  let found = c.areas.filter(a => holds(plain(a.name), asked) || names(a).includes(asked));
  if (!found.length) {   // their words hold a whole area name; one name inside another ("Cabrillo" in "Point Cabrillo") gives way
    const held = c.areas.flatMap(a => names(a).filter(name => holds(asked, name)).map(name => ({a, name})));
    found = [...new Set(held.filter(h => !held.some(o => o.name !== h.name && holds(o.name, h.name))).map(h => h.a))];
  }
  if (!found.length) return null;
  const ofKind = said.length ? found.filter(a => said.includes(a.kind)) : found;
  const whole = ofKind.filter(a => plain(a.name) === asked), one = ofKind.length === 1 ? ofKind[0] : kind && whole.length === 1 ? whole[0] : undefined;
  if (one && meant) return {area: one};
  const which = ofKind.length ? ofKind : found;
  return which.length <= MAX_WHICH ? {which} : null;
}

export interface AreaAnswer {
  /** What get_rules sends as protected_area, whole. */
  block: object; note: string;
  /** The region whose fish rules apply there, when one area matched, a visitor may take something in it and those rules cover it. */
  region: string | null; matched: boolean;
}

/** The get_rules block for a named area on the trip day (review_required once the list's review date has passed). */
export function areaAnswer(text: string, day: string, c: AreaCatalog = AREA_CATALOG): AreaAnswer {
  const match = findArea(text, c);
  if (!match) return {block: {not_found: true}, note: UNKNOWN_NOTE, region: null, matched: false};
  if ('which' in match) return {block: {which: match.which.map(a => `${fullName(a, c)} (${a.county} County)`)}, note: ASK_NOTE, region: null, matched: false};
  const a = match.area, own = plain(a.name);
  // The areas it is mistaken for: next to it on the same CDFW page, or with a name that holds this one or is held by it.
  const others = c.areas.filter(b => b !== a && (b.page === a.page || holds(plain(b.name), own) || holds(own, plain(b.name)))).map(b => fullName(b, c));
  const terms = Object.entries(c.terms).filter(([term]) => a.allowed.some(s => ` ${fold(s)} `.includes(` ${term} `)
    && !(term === 'finfish' && fold(s).includes('pelagic finfish') && !/(?<!pelagic )\bfinfish\b/.test(fold(s)))));
  const rule = a.kind === 'closure' ? 'also states what is closed here: entry, boats or gear, and when. It does not say which fish may be taken: the ordinary rules and any reserve around it do.'
    : a.allowed.length ? 'Nothing may be taken there except what allowed lists; any other gear stays out of the water, even passing through or at anchor.'
      : 'Nothing may be taken there by a recreational visitor: no fishing of any kind, and gear stays out of the water, even passing through or at anchor.';
  return {
    block: {
      name: fullName(a, c), county: a.county, rule, ...(a.kind === 'closure' ? {} : {allowed: a.allowed}), ...(a.also ? {also: a.also} : {}),
      ...(terms.length ? {terms: Object.fromEntries(terms)} : {}), ...(others.length ? {separate_areas: others} : {}),
      left_out: 'commercial, tribal and permit exceptions', section: `14 CCR 632(b)(${a.n})`, source_name: 'California Department of Fish and Wildlife',
      checked: c.checked, review_required: c.status !== 'active' || day > c.review_due, ...(regionConfig(a.region) ? {map_link: `{{link:map:${a.region}}}`} : {}),
    },
    note: a.kind === 'closure' ? CLOSURE_NOTE : AREA_NOTE, region: a.allowed.length && !a.no_fish_rows ? a.region : null, matched: true,
  };
}
