// Fish Brain FB03 (specs 014 FB03, AGE-2152): the driver and mode catalog the Fish Brain reads, through the FB02 door.
// It adds no new facts: it composes the two catalogs already reviewed for the Fishing Friend (spec 012):
//  - catalog/advisor/species-drivers.json: the ten FR2 targets, (wave 2 B5) cabezon, (wave 2 kg) kelp greenling and
//    (wave 2 js) jacksmelt, each driver with its value, source
//    URLs and the date a person checked it (as_of); a driver with no value is listed in `missing` with the card's own
//    reason. Rules are never copied
//    into a card: the rules driver only names the topics, and the legal check reads the rules table (FB02 door `rules`);
//  - catalog/advisor/audience-playbook.json: the six ways of fishing, each with its safety gate and the checks it needs; a
//    check with no SkipperCast feed is missing in the playbook's own words (spear: no underwater visibility report).
// Every region x target x mode (21 x 13 x 6 = 1,638 choices) gets one support level, the conservative fallback per area:
//  - pilot-call: the FB01 card's boat/reef call (fish-brain.ts): only a region with reviewed grounds, private boat, rockfish
//    or lingcod (Morro Bay today);
//  - seasonal-card: the mode lists the target for the region's group (North, Central, South): the card's drivers only, no
//    trip call yet (FB04 scores);
//  - insufficient-evidence: no reviewed profile for that target, mode and area: no call.
// No other choice ever gets the pilot boat call (charter, kayak, shore, pier, spear, another region). Early, unproven:
// drivers and profiles, not a score, catch odds or legal or navigational clearance. Pure: no I/O, no clock.
import launchPoints from '../../catalog/launch-points.json' with {type: 'json'};
import {audiencePlaybook, bestBetGrounds, fishBrainSpots, homePorts, publicGrounds, speciesDrivers} from './data/catalog.ts';
import {REEF_SPECIES} from './score/legal.ts';
import {regionFit, type FitBand, type MonthTable, type RegionFit} from './fish-brain-fit.ts';
import fishingMonths from '../../catalog/advisor/fishing-months.json' with {type: 'json'};

const MONTH_TABLE = fishingMonths as unknown as MonthTable;

export const FISH_BRAIN_CATALOG_VERSION = 'fb03-catalog-v6';   // v3: wave 2 B5 adds the cabezon card; v4: kg the kelp greenling card; v5: js the jacksmelt card; v6: rf a dated month band per region choice (AGE-2378)
export type Support = 'pilot-call' | 'seasonal-card' | 'insufficient-evidence';

interface RawDriver {value?: string | null; missing?: string; sources?: string[]; source_kind?: string; checked_at?: string; confidence?: string;
  via?: string; topics?: string[]}
interface RawCard {id: string; name: string; region_groups: string[]; drivers: Record<string, RawDriver>}
interface RawCheck {label: string; data: string | null; missing_say: string}
interface RawMode {label: string; safety: {gate: string}; check_first: string[]; species: Record<string, string[]>; never?: string[]}
interface Playbook {checks: Record<string, RawCheck>; modes: Record<string, RawMode>; region_groups: Record<string, {label: string; regions: string[]}>}

export interface CatalogDriver {id: string; value: string; sources: string[]; source_kind: string | null; as_of: string; confidence: string | null}
export interface CatalogMissing {id: string; why: string}
export interface CatalogTarget {id: string; name: string; region_groups: string[]; drivers: CatalogDriver[]; missing: CatalogMissing[];
  rules: {via: string; topics: string[]} | null}
export interface CatalogCheck {id: string; label: string; data: string | null}
export interface CatalogMode {id: string; label: string; safety_gate: string; checks: CatalogCheck[]; missing: CatalogMissing[]; never: string[]}
export interface CatalogChoice {target: string; mode: string; support: Support; why: string;
  /** Wave 2 rf: the region's RecFIN month band for the date the door read (catalogFor with a date); never a gate. */
  fit?: RegionFit}

const PLAYBOOK = audiencePlaybook as unknown as Playbook;
const CARDS = (speciesDrivers as unknown as {species: RawCard[]}).species;
const GROUNDS = (bestBetGrounds as {regions: Record<string, unknown[]>}).regions;
/** A caller-named key's own value; inherited keys such as `constructor` are not catalog names. */
const own = <T>(o: Record<string, T>, k: string): T | undefined => (Object.hasOwn(o, k) ? o[k] : undefined);
/** The mode whose call the FB01 card makes (get_best_bets' reference small boat). */
export const PILOT_MODE = 'private_boat';

function target(card: RawCard): CatalogTarget {
  const drivers: CatalogDriver[] = [], missing: CatalogMissing[] = [];
  let rules: CatalogTarget['rules'] = null;
  for (const [id, d] of Object.entries(card.drivers)) {
    if (d.via) { rules = {via: d.via, topics: d.topics ?? []}; continue; }
    // A driver is shown only with a value, a source and the date it was checked; anything less is missing, never filled in.
    if (typeof d.value === 'string' && d.value && d.sources?.length && d.checked_at) {
      drivers.push({id, value: d.value, sources: d.sources, source_kind: d.source_kind ?? null, as_of: d.checked_at, confidence: d.confidence ?? null});
    } else missing.push({id, why: d.missing ?? `no sourced, dated ${id} driver for ${card.name}`});
  }
  return {id: card.id, name: card.name, region_groups: card.region_groups, drivers, missing, rules};
}

function mode(id: string, m: RawMode): CatalogMode {
  const checks: CatalogCheck[] = [], missing: CatalogMissing[] = [];
  for (const c of m.check_first) {
    const check = PLAYBOOK.checks[c];
    if (!check) { missing.push({id: c, why: `no reviewed check named ${c}`}); continue; }
    checks.push({id: c, label: check.label, data: check.data});
    if (check.data === null) missing.push({id: c, why: `${check.label}: ${check.missing_say}`});
  }
  return {id, label: m.label, safety_gate: m.safety.gate, checks, missing, never: m.never ?? []};
}

/** The thirteen targets and six modes, in catalog order. */
export const CATALOG_TARGETS: readonly CatalogTarget[] = Object.freeze(CARDS.map(target));
export const CATALOG_MODES: readonly CatalogMode[] = Object.freeze(Object.entries(PLAYBOOK.modes).map(([id, m]) => mode(id, m)));

/** The playbook region group (North, Central, South) a fishing region belongs to, or null. */
export function regionGroup(regionId: string): string | null {
  return Object.entries(PLAYBOOK.region_groups).find(([, g]) => g.regions.includes(regionId))?.[0] ?? null;
}

/**
 * One choice's support level and why. Unknown region, target or mode, or a region in no group: insufficient evidence. Only the
 * pilot (a region with reviewed grounds, private boat, a reef fish) gets the FB01 boat call; nothing else borrows it.
 */
export function catalogChoice(regionId: string, targetId: string, modeId: string): CatalogChoice {
  const t = CATALOG_TARGETS.find(x => x.id === targetId), m = own(PLAYBOOK.modes, modeId), group = regionGroup(regionId);
  const no = (why: string): CatalogChoice => ({target: targetId, mode: modeId, support: 'insufficient-evidence', why});
  if (!t) return no(`no reviewed driver card for ${targetId}`);
  if (!m) return no(`no reviewed mode profile for ${modeId}`);
  if (!group) return no(`${regionId} is in no reviewed region group`);
  if (!t.region_groups.includes(group)) return no(`the ${t.name} card's sourced range does not cover the ${group} group`);
  if (!(m.species[group] ?? []).includes(targetId)) return no(`no reviewed ${m.label} profile for ${t.name} in the ${group} group`);
  if (modeId === PILOT_MODE && (REEF_SPECIES as readonly string[]).includes(targetId) && (own(GROUNDS, regionId)?.length ?? 0) > 0) {
    return {target: targetId, mode: modeId, support: 'pilot-call', why: 'the FB01 boat/reef call for this region\'s reviewed grounds (/api/admin/fish-brain/today)'};
  }
  return {target: targetId, mode: modeId, support: 'seasonal-card', why: `${m.label} profile and the ${t.name} card for the ${group} group: drivers only, no trip call yet`};
}

/** A public place a trip control can offer: an id, its public name and kind; never a coordinate. */
export interface CatalogPlace {id: string; name: string; kind: string}
export interface CatalogPlaces {entrances: CatalogPlace[]; launches: CatalogPlace[]; ports: CatalogPlace[]; destinations: CatalogPlace[];
  missing: CatalogMissing[]}

const LAUNCHES = (launchPoints as {launch_points: {id: string; region: string; name: string; kind: string}[]}).launch_points;
const PORTS = (homePorts as {ports: {id: string; region: string; name: string}[]}).ports;
const SPOTS = fishBrainSpots as unknown as {region_id: string; shore: {habitat_id: string; area: string; substrate: string}[]};
const SHORE_KIND: Record<string, string> = {sand: 'sandy beach', gravel: 'sand and gravel beach', rocky: 'rocky shore'};
/** Wave 2 (AGE-2378): the public shore places of the spot index (one per place, index order) for its region. */
const ENTRANCES: CatalogPlace[] = [...new Map(SPOTS.shore.map(s => [s.habitat_id,
  {id: s.habitat_id, name: s.area, kind: SHORE_KIND[s.substrate] ?? 'shore'}])).values()];
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * The public places the session-only trip controls (fish-brain-trip.ts) offer for a region: launches (the DBW facility list),
 * charter ports (catalog/home-ports.json) and named public grounds as destinations (public-grounds.json, the only place names
 * the advisor may say). Foot entrances are the spot index's public shore places (wave 2, AGE-2378) where it has a region;
 * elsewhere entrances is empty and missing.
 */
export function placesFor(regionId: string): CatalogPlaces {
  const grounds = own((publicGrounds as {regions: Record<string, {name: string; kind: string}[]>}).regions, regionId) ?? [];
  const places: CatalogPlaces = {
    entrances: regionId === SPOTS.region_id ? ENTRANCES.map(e => ({...e})) : [],
    launches: LAUNCHES.filter(l => l.region === regionId).map(l => ({id: l.id, name: l.name, kind: l.kind})),
    ports: PORTS.filter(p => p.region === regionId).map(p => ({id: p.id, name: p.name, kind: 'port'})),
    destinations: grounds.map(g => ({id: slug(g.name), name: g.name, kind: g.kind})),
    missing: [],
  };
  if (!places.entrances.length) places.missing.push({id: 'entrances', why: 'no reviewed list of public foot entrances for this area yet: shore, pier and spear trips cannot be placed'});
  if (!places.launches.length) places.missing.push({id: 'launches', why: 'no reviewed public launch for this area: no boat or kayak trip can start'});
  if (!places.ports.length) places.missing.push({id: 'ports', why: 'no reviewed charter port for this area'});
  if (!places.destinations.length) places.missing.push({id: 'destinations', why: 'no named public ground for this area: destination is open'});
  return places;
}

export interface CatalogBlock {version: string; region_id: string; region_group: string | null; targets: CatalogTarget[]; modes: CatalogMode[];
  choices: CatalogChoice[]; counts: Record<Support, number>; places: CatalogPlaces;
  /** Wave 2 rf: the date the choices' month bands read (absent without a date) and how many choices have each band. */
  month_of?: string; fit_counts?: Record<FitBand | 'none', number>}

/** The catalog block the door serves for a region: all thirteen targets, six modes, the region's 78 choices and its public places.
 *  Wave 2 rf (AGE-2378): with the door's local `date`, every choice with a card or the pilot call also carries that month's
 *  RecFIN band for the region (fish-brain-fit.ts regionFit), advice only: it never changes a support level. */
export function catalogFor(regionId: string, date?: string): CatalogBlock {
  const dated = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null;
  const choices = CATALOG_TARGETS.flatMap(t => CATALOG_MODES.map(m => {
    const c = catalogChoice(regionId, t.id, m.id);
    const fit = dated && c.support !== 'insufficient-evidence' ? regionFit(regionId, t.id, m.id, dated, MONTH_TABLE) : null;
    return fit ? {...c, fit} : c;
  }));
  const counts = {'pilot-call': 0, 'seasonal-card': 0, 'insufficient-evidence': 0} as Record<Support, number>;
  for (const c of choices) counts[c.support]++;
  const block: CatalogBlock = {version: FISH_BRAIN_CATALOG_VERSION, region_id: regionId, region_group: regionGroup(regionId), targets: [...CATALOG_TARGETS],
    modes: [...CATALOG_MODES], choices, counts, places: placesFor(regionId)};
  if (!dated) return block;
  const fitCounts = {favorable: 0, mixed: 0, poor: 0, none: 0} as Record<FitBand | 'none', number>;
  for (const c of choices) if (c.fit) fitCounts[c.fit.band ?? 'none']++;
  return {...block, month_of: dated, fit_counts: fitCounts};
}
