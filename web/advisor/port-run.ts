import {runMinutes} from '../cruise.ts';

// Matches STORAGE_KEYS.cruise. Keep the map store out of this public entry
// and the cruise calculator out of the landing page’s first paint.
export const CRUISE_KEY = 'skippercast-cruise-v1';

/** Estimate the whole range. A round trip to its far end must leave
 * time to fish before the guide suggests this area. */
export function areaRun(near: number, far: number, speed: number, block: number) {
  if (!(near > 0 && near <= far && Number.isFinite(block) && block > 0)) return null;
  const from = runMinutes(near, speed), to = runMinutes(far, speed);
  if (!from || !to || !Number.isFinite(to)) return null;
  return {from, to, tooLong: to * 2 >= block};
}
