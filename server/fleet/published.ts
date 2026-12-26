// Which boat's page stands at an address now (K-26). The rule for a boat is display.ts hasPageSql; this adds what an address needs: the
// switches, and a verified texting boat's own address. The page, its form and every text that carries a link to the page ask here, so no
// text sends anybody to an address that answers "not found".
import {hasPageSql, FLEET_SLUG} from './display.ts';
import {fleetSettings} from './settings.ts';
import {advisorTextingOn} from '../advisor/gate.ts';
import type {Env} from '../env.ts';

export interface FleetVesselRow {
  id: string; region: string; slug: string; name: string; port_id: string | null; passengers_max: number | null; length_ft: number | null;
  website: string | null; booking_url: string | null; phone_business: string | null;
}
export const VESSEL_COLUMNS = 'id,region,slug,name,port_id,passengers_max,length_ft,website,booking_url,phone_business';

/** A boat and where its page stands. `main`: false for a second address of a boat and for a draft, which stay out of search. */
export interface BoatPlace {vessel: FleetVesselRow; path: string; draft: boolean; main: boolean}

/** The boat whose page is published at this address, else null: a verified texting boat's registry boat, else the registry boat of that slug. */
export async function publishedBoat(env: Env, slug: string, db: D1Database = env.DB!): Promise<BoatPlace | null> {
  if (!fleetSettings(env).enabled || !FLEET_SLUG.test(slug)) return null;
  const texting = advisorTextingOn(env);
  const find = (by: 'slug' | 'id', key: string) => db.prepare(`SELECT ${VESSEL_COLUMNS} FROM fleet_vessels v WHERE v.${by}=? AND ${hasPageSql()}`).bind(key).first<FleetVesselRow>();
  const boat = texting ? await db.prepare("SELECT fleet_vessel_id AS id FROM advisor_boats WHERE slug=? AND status='verified'").bind(slug).first<{id: string | null}>() : null;
  const vessel = !boat ? await find('slug', slug) : boat.id ? await find('id', boat.id) : null;
  if (!vessel) return null;
  const second = !boat && texting && await db.prepare("SELECT 1 AS x FROM advisor_boats WHERE fleet_vessel_id=? AND status='verified' LIMIT 1").bind(vessel.id).first();
  return {vessel, path: `/boats/${slug}`, draft: false, main: !second};
}

const BOAT_LINK = /\{\{\s*link:boat:([a-z0-9-]{1,80})\s*\}\}/gi;
/** `text` with the link of every boat that has no page now made void: resolveLinks (advisor/links.ts) then drops it with its lead-in. */
export async function openBoatLinks(env: Env, text: string, db: D1Database = env.DB!): Promise<string> {
  const closed = new Set<string>();
  for (const slug of new Set([...text.matchAll(BOAT_LINK)].map(m => m[1]!.toLowerCase()))) if (!await publishedBoat(env, slug, db)) closed.add(slug);
  return closed.size ? text.replace(BOAT_LINK, (link, slug: string) => closed.has(slug.toLowerCase()) ? '{{link:none}}' : link) : text;
}
