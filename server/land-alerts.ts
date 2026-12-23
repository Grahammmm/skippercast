// The NWS notices for a region's beach and coastal land zones (K-23): /map names the surf, beach and
// coastal flood ones on Kayak, Shore and Spear. The zone table, the request and the parsing are the front
// planner's own (release/rebuild-a/server/worker/regions.mjs, #4748), so the two apps cannot disagree.
import {landZones, regionalReads} from '../release/rebuild-a/server/worker/regions.mjs';

export interface LandNotice {name: string; from: number; until: number; expires: number}
/** `checked` is when NWS answered for this zone (epoch seconds), or null when the check did not complete. */
export interface LandZone {zone: string; name: string; checked: number | null; events: LandNotice[]}

const none = (): Promise<Response> => Promise.resolve(new Response(null, {status: 503}));

/** Southern California is one region here and six areas in the front planner's table: it reads all six. */
const AREAS = new Map([['southern-california', ['santa-barbara-channel', 'channel-islands-north', 'santa-monica-palos-verdes', 'san-pedro-orange-county', 'outer-islands-borderland', 'san-diego']]]);
const areasOf = (region: string): string[] => AREAS.get(region) ?? [region];
/** A region's land zones, each once; none for a region the table does not know. */
export const zonesFor = (region: string): string[] => [...new Set(areasOf(region).flatMap(area => landZones.get(area) ?? []))];

async function readArea(area: string, request: (r: Request) => Promise<Response>, clock?: () => number): Promise<LandZone[]> {
  const zones = landZones.get(area) ?? [];
  // The shared reader also asks for the forecast and the marine zones. Only the land request leaves here.
  const url = 'https://api.weather.gov/alerts/active?zone=' + [...zones].sort().join(',');
  const read = regionalReads({areas: [{region: area, zones: [], point: '', xy: [0, 0]}], ports: []}, ((r: Request) => r.url === url ? request(r) : none()) as typeof fetch, clock);
  const pack = zones.length ? await read(area) as {shore?: LandZone[]} | null : null;
  return pack?.shore?.length ? pack.shore : zones.map(zone => ({zone, name: zone, checked: null, events: []}));
}

/** The region's land zones as NWS has them now, or null when the check failed outright. Never an empty all-clear. */
export async function landAlerts(region: string, request: (r: Request) => Promise<Response> = r => fetch(r), clock?: () => number): Promise<LandZone[] | null> {
  const rows = new Map<string, LandZone>();
  for (const row of (await Promise.all(areasOf(region).map(area => readArea(area, request, clock)))).flat()) {
    // Two areas can share a zone: the check that finished, or the one that knows a notice, stands for both.
    const have = rows.get(row.zone);
    if (!have || have.checked === null && (row.checked !== null || row.events.length)) rows.set(row.zone, row);
  }
  return [...rows.values()].some(row => row.checked !== null || row.events.length) ? [...rows.values()] : null;
}

/** Each region's newest read in this Worker instance: its place in the order the reads began, when that was, and its zones (null: it failed). */
const newest = new Map<string, {order: number; began: number; zones: LandZone[] | null}>();
let order = 0;

/** A reading young enough to answer with: a minute, or half that with a zone unchecked. */
export function heldLand(region: string): LandZone[] | null {
  const held = newest.get(region), age = held ? Date.now() - held.began : NaN;
  return held?.zones && age >= 0 && age < (held.zones.every(z => z.checked !== null) ? 60_000 : 30_000) ? held.zones : null;
}

/**
 * Read the zones now. Two reads can overlap: the one that began later stands for both, also when it failed, so a slow
 * all-clear never replaces a newer warning or a newer missing check. The shared edge cache cannot promise that order, so these answers are never put there.
 */
export async function readLand(region: string): Promise<LandZone[] | null> {
  const mine = ++order, began = Date.now(), zones = await landAlerts(region), held = newest.get(region);
  if (held && held.order > mine) return held.zones;
  newest.set(region, {order: mine, began, zones});
  return zones;
}
