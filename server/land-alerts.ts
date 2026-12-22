// The NWS notices for a region's beach and coastal land zones (K-23): /map names the surf, beach and
// coastal flood ones on Kayak, Shore and Spear. The zone table, the request and the parsing are the front
// planner's own (release/rebuild-a/server/worker/regions.mjs, #4748), so the two apps cannot disagree.
import {landZones, regionalReads} from '../release/rebuild-a/server/worker/regions.mjs';

export interface LandNotice {name: string; from: number; until: number; expires: number}
/** `checked` is when NWS answered for this zone (epoch seconds), or null when the check did not complete. */
export interface LandZone {zone: string; name: string; checked: number | null; events: LandNotice[]}

const none = (): Promise<Response> => Promise.resolve(new Response(null, {status: 503}));

/** The region's land zones as NWS has them now, or null when the check failed outright. Never an empty all-clear. */
export async function landAlerts(region: string, request: (r: Request) => Promise<Response> = r => fetch(r), clock?: () => number): Promise<LandZone[] | null> {
  const zones = landZones.get(region);
  if (!zones?.length) return null;
  // The shared reader also asks for the forecast and the marine zones. Only the land request leaves here.
  const url = 'https://api.weather.gov/alerts/active?zone=' + [...zones].sort().join(',');
  const read = regionalReads({areas: [{region, zones: [], point: '', xy: [0, 0]}], ports: []}, ((r: Request) => r.url === url ? request(r) : none()) as typeof fetch, clock);
  const pack = await read(region) as {shore?: LandZone[]} | null;
  return pack?.shore?.length ? pack.shore : null;
}
