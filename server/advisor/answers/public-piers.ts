// CDFW's list of public fishing piers, jetties and breakwaters for get_approach in pier mode (AGE-3342): "no boat, where can I
// fish in Redondo Beach?". Reads catalog/advisor/public-piers.json. A place finds the structures that carry its name, then those
// in that town, then (a harbor we know, or their home port) the nearest ones. The list says a structure is public, not that it is
// open today, and never by itself that no license is needed: PIER_NOTE says so with every answer.
import {publicPiers as catalog} from '../data/catalog.ts';
import {portPlace} from '../links.ts';
import {echoText} from '../tools/tool.ts';
import {findPort, fold} from './resolve.ts';

export interface PublicPier {
  id: number; name: string; kind: 'pier' | 'jetty' | 'breakwater'; county: string; towns: string[]; region: string; at: [number, number]; closed?: true; license_note?: string;
}
const LIST = catalog as unknown as {source_name: string; checked: string; piers: PublicPier[]};

/** How to say it (added to get_approach's note whenever piers is there). */
export const PIER_NOTE = 'piers is from CDFW\'s list of public fishing piers: give the listed names, and say which CDFW lists as closed. Say two things with them: listed does not mean open today, so check with whoever runs it; and size, bag and gear rules still apply there. The list is not by itself a license exemption: never say from it that no license is needed. Rules only from get_rules. near: these are within about 15 miles, not at that place. not_listed: say none is on the list there, never that there is no pier. need_place: ask which town or harbor.';

const MAX_LISTED = 6, NEAR_KM = 25;
/** Words that name no place on their own ("the pier", "the beach"). */
const COMMON = new Set('a an and any at bay beach boat breakwater ca california county fish fishing for from harbor in island jetty marina near no of off on park pier piers point public san santa south north east west the to wharf without'.split(' '));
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
const exact = (asked: string): PublicPier[] => LIST.piers.filter(p => plain(p.name) === asked);

/** The structures the words name, or null when the words name no place at all ("the pier"). */
function named(text: string): PublicPier[] | null {
  const asked = plain(text), own = exact(asked);
  if (own.length) return own;
  if (OFFSHORE.test(asked)) return [];
  if (asked.split(' ').every(w => !w || COMMON.has(w))) return null;
  const county = LIST.piers.filter(p => holds(asked, `${plain(p.county)} county`));
  if (county.length) return ranked(county);
  // The place without "pier", "the" and the like: "the pier in Eureka" is Eureka.
  const place = asked.split(' ').filter(w => !/^(?:a|any|at|ca|california|fishing|in|near|off|on|piers?|public|the)$/.test(w)).join(' ');
  const byName = LIST.piers.filter(p => holds(plain(p.name), asked) || holds(asked, plain(p.name)) || (!/^\d*$/.test(place) && holds(plain(p.name), place)));
  // "South San Francisco" holds "San Francisco" too, but is only itself.
  const said = TOWNS.filter(t => holds(asked, t));
  const towns = said.length ? said.filter(t => !said.some(o => o !== t && holds(o, t))) : TOWNS.filter(t => holds(t, place));
  const byTown = LIST.piers.filter(p => !byName.includes(p) && p.towns.some(t => towns.includes(plain(t))));
  const found = [...ranked(byName), ...ranked(byTown)];
  if (found.length) return [...found.filter(p => !p.closed), ...found.filter(p => p.closed)];
  return ranked(LIST.piers.filter(p => plain(p.county) === place));
}

const harbor = (place: string | null): string | null => OFFSHORE.test(plain(place ?? '')) ? null : findPort(place);

function nearest(port: string | null): PublicPier[] {
  const here = portPlace(port);
  return here ? LIST.piers.map(p => ({p, d: km(here, p.at)})).filter(x => x.d <= NEAR_KM).sort((a, b) => a.d - b.d).map(x => x.p) : [];
}

export interface PierAnswer {
  /** What get_approach sends as piers. */
  block: object;
  /** The region of the first structure, for a place that is no home port. */
  region: string | null;
}

/** The listed structures at the place they named, else near it when it is a harbor we know, else near their home port. */
export function publicPiersFor(place: string | null, homePort: string | null): PierAnswer {
  const byWords = place === null ? null : named(place);
  if (!byWords && !portPlace(homePort)) return {block: {need_place: true}, region: null};
  const at = Boolean(byWords?.length), found = at ? byWords! : nearest(byWords ? harbor(place) : homePort);
  const source = {source_name: LIST.source_name, checked: LIST.checked};
  if (!found.length) return {block: {...(byWords ? {place: echoText(place)} : {}), not_listed: true, ...source}, region: null};
  return {
    block: {
      ...(at ? {place: echoText(place)} : {near: byWords ? echoText(place) : 'their home port'}),
      listed: found.slice(0, MAX_LISTED).map(p => ({name: p.name, kind: p.kind, county: p.county, ...(p.closed ? {cdfw_lists_as: 'closed'} : {}), ...(p.license_note ? {license_note: p.license_note} : {})})),
      ...(found.length > MAX_LISTED ? {more_not_shown: found.length - MAX_LISTED} : {}), ...source,
    },
    region: found[0]!.region,
  };
}
