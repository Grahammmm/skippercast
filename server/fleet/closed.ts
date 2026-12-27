// The boats we hid by hand or were asked to remove, by name: for words that somebody else wrote (a landing's report) or that were saved before (K-26).
// What asks by a boat's own row uses display.ts mayNameSql. Not in display.ts: that imports nothing, so the outreach module can reach no sender through it.
import {portRegion} from '../advisor/links.ts';
import {CLOSED, publicVesselSql} from './display.ts';

/** SQL: a texting boat's name as the registry compares names (name_norm). */
const NORM = "upper(replace(replace(replace(replace(replace(b.name,' ',''),'''',''),'’',''),'-',''),'.',''))";
/** Only the words of a text, without accents, capitals or signs. */
const plainWords = (text: string): string => ` ${text.replace(/\\[nrt]/g, ' ').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
/** `named`: words that were saved at `at` name a closed boat of this port or region. `is`: this is the name of one. */
export interface ClosedBoats {named(words: string, at: string, place: {port?: string; region?: string}): boolean; is(name: string, port: string): boolean}
/**
 * The boats that were hidden by hand or removed, by every name we know: as texting boats and as they stand in the registry, unless a boat of that name and
 * port is listed. For `named`, words made after a boat was closed don't count: they were made without it, and a boat can be called like a fish.
 */
export async function closedBoats(db: D1Database): Promise<ClosedBoats> {
  const boats = (await db.prepare(`SELECT b.name,b.port,b.region,v.updated_at AS at FROM advisor_boats b JOIN fleet_vessels v ON v.id=b.fleet_vessel_id WHERE ${CLOSED}
      AND NOT EXISTS (SELECT 1 FROM fleet_vessels w WHERE w.name_norm=${NORM} AND w.port_id=b.port AND ${publicVesselSql('w')})
    UNION ALL SELECT n.name,v.port_id,NULL,v.updated_at FROM fleet_vessels v JOIN (SELECT id,name,name_norm AS norm FROM fleet_vessels UNION ALL SELECT vessel_id,alias,alias_norm FROM fleet_aliases) n ON n.id=v.id
      WHERE v.port_id IS NOT NULL AND ${CLOSED} AND NOT EXISTS (SELECT 1 FROM fleet_vessels w WHERE w.name_norm=n.norm AND w.port_id=v.port_id AND ${publicVesselSql('w')})`).all<{name: string; port: string; region: string | null; at: string}>()).results
    .map(b => ({...b, region: b.region ?? portRegion(b.port), name: plainWords(b.name), at: Date.parse(b.at)})).filter(b => b.name.trim());
  return {
    named(words, at, {port, region}) {
      const near = boats.filter(b => (port === undefined || b.port === port) && (region === undefined || b.region === region) && !(b.at < Date.parse(at))), text = near.length ? plainWords(words) : '';
      return near.some(b => text.includes(b.name));
    },
    is: (name, port) => boats.some(b => b.port === port && b.name === plainWords(name)),
  };
}
