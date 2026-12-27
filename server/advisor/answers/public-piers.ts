// CDFW's list of public fishing piers, jetties and breakwaters for get_approach in pier mode (AGE-3342): "no boat, where can I
// fish in Redondo Beach?". Reads catalog/advisor/public-piers.json. A place finds the structures that carry its name, then those
// in that town, then (a harbor we know, or their home port) the nearest ones. Two places named together are looked up one by one,
// and the one with none on the list is named as such; a place in another state is never a Californian one. The list says a structure is public, not that it is
// open today, and never by itself that no license is needed: PIER_NOTE says so with every answer.
import {publicPiers as catalog} from '../data/catalog.ts';
import {portPlace} from '../links.ts';
import {echoText} from '../tools/tool.ts';
import {findPort, fold, namesSaid} from './resolve.ts';

export interface PublicPier {
  id: number; name: string; kind: 'pier' | 'jetty' | 'breakwater'; county: string; towns: string[]; region: string; at: [number, number]; closed?: true; license_note?: string;
}
const LIST = catalog as unknown as {source_name: string; checked: string; piers: PublicPier[]};

/** How to say it (added to get_approach's note whenever piers is there). */
export const PIER_NOTE = 'piers is from CDFW\'s list of public fishing piers: give the listed names, and say which CDFW lists as closed. Say two things with them: listed does not mean open today, so check with whoever runs it; and size, bag and gear rules still apply there. The list is not by itself a license exemption: never say from it that no license is needed. Rules only from get_rules. near: these are within about 15 miles, not at that place. not_listed: say none is on the list there, never that there is no pier; none_listed_at: say the same for those places. outside_california: the list covers California only, so say we cannot name one there. need_place: ask which town or harbor.';

const MAX_LISTED = 6, NEAR_KM = 25;
/** Words that name no place on their own ("the pier", "the beach"). */
const COMMON = new Set('a an and any at bay beach boat breakwater ca california county fish fishing for from harbor in island jetty marina near no of off on park pier piers point public san santa south north east west the to wharf without'.split(' '));
/** Two such words side by side are a name after all: Harbor Island, South Beach. */
const NAME_OF_COMMON = /\b(?:bay|beach|east|harbor|island|marina|north|park|point|south|west) (?:bay|beach|harbor|island|marina|park|point)\b/;
/** A name as both sides are compared: "Stearns Wharf" is Stearn's Wharf. */
const plain = (text: string): string => fold(text.replace(/['’]/g, ''));
const TOWNS = [...new Set(LIST.piers.flatMap(p => p.towns.map(plain)))];
/** Islands offshore that share a mainland town's name: that town's pier is not on them. */
const OFFSHORE = /\b(?:(?:santa cruz|santa barbara|san clemente) islands?|coronado islands)\b/;
const holds = (long: string, short: string): boolean => short !== '' && ` ${long} `.includes(` ${short} `);
const km = (a: readonly [number, number], b: readonly [number, number]): number =>
  Math.hypot((a[0] - b[0]) * 110.54, (a[1] - b[1]) * 111.32 * Math.cos((a[0] + b[0]) / 2 * Math.PI / 180));
/** Open ones first, then piers before jetties; otherwise the order they were found in. */
const ranked = (piers: PublicPier[]): PublicPier[] => {
  const rank = (p: PublicPier): number => Number(Boolean(p.closed)) * 2 + Number(p.kind !== 'pier');
  return piers.map((p, i) => ({p, i})).sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i).map(x => x.p);
};
/** Coasts elsewhere, for names California shares (Newport, Long Beach, Venice); not "Washington Blvd". Inland states are left out: "Montaña de Oro" is ours. */
const ELSEWHERE = '(?:oregon|washington|alaska|hawaii|texas|louisiana|mississippi|alabama|florida|georgia|(?:north|south) carolina|virginia|maryland|delaware|new jersey|new york|connecticut|rhode island|massachusetts|new hampshire|maine|mexico|baja(?: california)?(?: sur)?|canada|british columbia)';
const IN_ELSEWHERE = new RegExp(`\\b${ELSEWHERE}\\b(?! (?:st|street|ave|avenue|blvd|boulevard|way|park|square)\\b)`), ONLY_ELSEWHERE = new RegExp(`^${ELSEWHERE}$`);
/** The postal codes people write after a town. "or" is Oregon only where nothing it could join follows. */
const CODES: Record<string, string> = {or: 'Oregon', wa: 'Washington', tx: 'Texas', ms: 'Mississippi', fl: 'Florida', ga: 'Georgia', nc: 'North Carolina', va: 'Virginia', md: 'Maryland', nj: 'New Jersey', ny: 'New York', ct: 'Connecticut', ri: 'Rhode Island'};
const CODE = new RegExp(`(?<=[\\s,])(${Object.keys(CODES).join('|')})\\.?(?=\\s*(?:$|[,;/&]|(?:and|or)\\b))`, 'gi');
const JOINED = /[/&+;]|\b(?:and|or|y|o)\b/i;
/** Short names for a wider area: after a town ("Venice, LA") they are no second place. */
const AREA = /^(?:usa?|united states|(?:la|slo|oc|sf|sd)(?: county)?|socal|norcal|bay area|(?:central|north|south) coast|(?:central|northern|southern) california)$/;
const closedLast = (piers: PublicPier[]): PublicPier[] => [...piers.filter(p => !p.closed), ...piers.filter(p => p.closed)];
const exact = (asked: string): PublicPier[] => LIST.piers.filter(p => plain(p.name) === asked);

/** The structures the words name, or null when the words name no place at all ("the pier"). */
function named(text: string): PublicPier[] | null {
  const asked = plain(text), own = exact(asked);
  if (own.length) return own;
  if (OFFSHORE.test(asked)) return [];
  if (asked.split(' ').every(w => !w || COMMON.has(w)) && !NAME_OF_COMMON.test(asked)) return null;
  // The place without "pier", "the" and the like: "the pier in Eureka" is Eureka.
  const place = asked.split(' ').filter(w => !/^(?:a|any|at|ca|california|fishing|in|near|off|on|piers?|public|the)$/.test(w)).join(' ');
  // A county, also without the word when no town has its name: "Del Norte" is Crescent City's county. "Del Norte pier" may be the one in Eureka too.
  const county = LIST.piers.filter(p => holds(asked, `${plain(p.county)} county`) || (plain(p.county) === place && !TOWNS.includes(place)));
  if (county.length) return [...ranked(county), ...(asked.endsWith(`${place} pier`) ? LIST.piers.filter(p => p.kind === 'pier' && !county.includes(p) && holds(plain(p.name), place)) : [])];
  const byName = LIST.piers.filter(p => holds(plain(p.name), asked) || holds(asked, plain(p.name)) || (!/^\d*$/.test(place) && holds(plain(p.name), place)));
  const said = namesSaid(asked, TOWNS), towns = said.size ? [...said] : TOWNS.filter(t => holds(t, place));
  const byTown = LIST.piers.filter(p => !byName.includes(p) && p.towns.some(t => towns.includes(plain(t))));
  return closedLast([...ranked(byName), ...ranked(byTown)]);
}

interface Asked {text: string; found: PublicPier[]; elsewhere: boolean}

/** Every place in the words with its structures; empty when they name none. At most eight, so a pasted text stays cheap. */
function placesIn(text: string): Asked[] {
  const asked = plain(text);
  if (LIST.piers.some(p => holds(plain(p.name), asked))) return lookUp([text]);   // "Barbara and Jay Vincent Park" is one name
  return text.replace(CODE, c => CODES[c.replace('.', '').toLowerCase()]!).split(JOINED).slice(0, 8).flatMap(part => {
    const names = part.split(',').slice(0, 8);
    // "Newport, Oregon": a state after a comma is about all that stands before it.
    return names.some(n => ONLY_ELSEWHERE.test(plain(n))) ? [{text: part.trim(), found: [], elsewhere: true}] : lookUp(names);
  });
}

/** Names set apart by commas: "Venice, Los Angeles" means the narrower one, "Cayucos, Avila" both. */
function lookUp(names: string[]): Asked[] {
  const all = names.flatMap((name): Asked[] => {
    if (IN_ELSEWHERE.test(plain(name))) return [{text: name.trim(), found: [], elsewhere: true}];
    const found = named(name);
    return found ? [{text: name.trim(), found, elsewhere: false}] : [];
  });
  return all.filter(a => !all.some(b => b !== a && b.found.length && (AREA.test(plain(a.text)) || (b.found.length < a.found.length && b.found.every(p => a.found.includes(p))))));
}

/** The lists by turns, so a long first one does not push the second place out. */
const byTurns = (lists: PublicPier[][]): PublicPier[] => [...new Set(Array.from({length: Math.max(0, ...lists.map(l => l.length))}, (_, i) => lists.flatMap(l => l[i] ?? [])).flat())];

const harbor = (place: string): string | null => OFFSHORE.test(plain(place)) ? null : findPort(place);

function nearest(port: string | null): PublicPier[] {
  const here = portPlace(port);
  return here ? LIST.piers.map(p => ({p, d: km(here, p.at)})).filter(x => x.d <= NEAR_KM).sort((a, b) => a.d - b.d).map(x => x.p) : [];
}

export interface PierAnswer {
  /** What get_approach sends as piers. */
  block: object;
  /** The region of the first structure, for a place that is no home port. */
  region: string | null;
  /** The words without any place outside California, for the harbor the rest of the answer is about; null when they name no place. */
  here: string | null;
}

/** The listed structures at the place they named, else near it when it is a harbor we know, else near their home port. */
export function publicPiersFor(place: string | null, homePort: string | null): PierAnswer {
  const asked = place === null ? [] : placesIn(place), source = {source_name: LIST.source_name, checked: LIST.checked};
  if (!asked.length && !portPlace(homePort)) return {block: {need_place: true}, region: null, here: null};
  const at = asked.filter(a => a.found.length);
  // None of them has one: the nearest to the first harbor among them, or to home when they named no place.
  const by = at.length ? undefined : asked.find(a => !a.elsewhere && nearest(harbor(a.text)).length);
  const found = at.length ? byTurns(at.map(a => a.found)) : nearest(asked.length ? by ? harbor(by.text) : null : homePort);
  const outside = asked.filter(a => a.elsewhere).map(a => echoText(a.text));
  const missed = asked.filter(a => !a.found.length && !a.elsewhere && a !== by).map(a => echoText(a.text));
  const here = asked.length ? asked.filter(a => !a.elsewhere).map(a => a.text).join(', ') : null;
  const also = {...(outside.length ? {outside_california: outside.slice(0, 3)} : {}), ...source};
  if (!found.length) return {block: {...(asked.length ? {place: echoText(place)} : {}), ...(missed.length || !asked.length ? {not_listed: true} : {}), ...also}, region: null, here};
  return {
    block: {
      ...(at.length ? {place: echoText(place)} : {near: by ? echoText(by.text) : 'their home port'}),
      listed: closedLast(found.slice(0, MAX_LISTED)).map(p => ({name: p.name, kind: p.kind, county: p.county, ...(p.closed ? {cdfw_lists_as: 'closed'} : {}), ...(p.license_note ? {license_note: p.license_note} : {})})),
      ...(found.length > MAX_LISTED ? {more_not_shown: found.length - MAX_LISTED} : {}),
      ...(missed.length ? {none_listed_at: missed.slice(0, 3)} : {}), ...also,
    },
    region: found[0]!.region, here,
  };
}
