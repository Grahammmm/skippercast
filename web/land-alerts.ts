// K-23: the region's beach and coastal land-zone notices for the Kayak, Shore and Spear screens, read from
// /api/land-alerts beside the brief's other sources. The daily feed carries the marine zones only, once a day.
// Read again every 10 minutes while the page is visible, so a posted notice reaches the screen within 15.
// Nothing is saved: an old reading is not a check, and offline the brief says the alerts were not checked.
//
// Erasable syntax only: Node tests import this file by type stripping.
import {effect, signal} from '@preact/signals';
import type {LandReading} from './brief/model.ts';
import {profile, region} from './state.ts';

export const LAND_READ_MS = 10 * 60_000;
/** A read that failed, or left a zone unchecked, is tried again this soon. */
export const LAND_RETRY_MS = 60_000;
type Zone = LandReading['zones'][number];
type Held = LandReading & {region: string};
export const landAlerts = signal<Held | null>(null);
let asked: {region: string; at: number} | null = null, sequence = 0, bound = false;

/** The reading for region `id`, or null before one: never another region's. */
export const landReading = (id: string | null | undefined): LandReading | null => landAlerts.value && landAlerts.value.region === id ? landAlerts.value : null;

const seconds = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;
const event = (e: Zone['events'][number] | null): boolean => !!e && typeof e.name === 'string' && !!e.name && seconds(e.from) && seconds(e.until);
/** The answer's zones, or null when any part of it cannot be read. */
function zonesOf(body: {schema_version?: unknown; region_id?: unknown; zones?: unknown} | null, id: string): Zone[] | null {
  const zones = body?.zones as Zone[] | undefined;
  return body?.schema_version === 1 && body.region_id === id && Array.isArray(zones) && zones.length > 0
    && zones.every(z => z && typeof z.zone === 'string' && (z.checked === null || seconds(z.checked)) && Array.isArray(z.events) && z.events.every(event)) ? zones : null;
}

/** Read the zones of region `id`. A failed or partial read keeps the notices already known and is marked as one. */
export async function loadLandAlerts(id: string, fetchFn: typeof fetch = fetch, now = Date.now()): Promise<void> {
  const mine = ++sequence;
  asked = {region: id, at: now};
  let zones: Zone[] | null = null;
  try {
    const response = await fetchFn(`/api/land-alerts?region=${encodeURIComponent(id)}`, {signal: AbortSignal.timeout(12_000)});
    if (response.ok) zones = zonesOf(await response.json(), id);
  } catch { /* said on the brief: not checked */ }
  if (mine !== sequence) return;
  const before = landAlerts.peek()?.region === id ? landAlerts.peek()!.zones : [];
  if (zones) {
    // An omitted zone wasn't checked. Carry it forward without discarding the returned zones.
    const returned = new Set(zones.map(z => z.zone));
    zones = [...zones, ...before.filter(z => !returned.has(z.zone)).map(z => ({...z, checked: null}))];
  }
  const known = (z: Zone): Zone => {
    if (z.checked !== null) return z;
    const lost = before.find(b => b.zone === z.zone)?.events.filter(b => !z.events.some(e => e.name === b.name && e.from === b.from && e.until === b.until)) ?? [];
    return {...z, events: [...z.events, ...lost]};
  };
  landAlerts.value = zones ? {region: id, zones: zones.map(known), failed: false} : {region: id, zones: before, failed: true};
  if (!zones?.every(z => z.checked !== null)) asked = {region: id, at: now - LAND_READ_MS + LAND_RETRY_MS};
}

/** Read now when the page shows a beach profile and its region's zones are due. */
export function readLandIfDue(now = Date.now(), fetchFn: typeof fetch = fetch): Promise<void> | null {
  const id = region.peek();
  if (!id || profile.peek() === 'boat' || (asked?.region === id && now - asked.at < LAND_READ_MS)) return null;
  return loadLandAlerts(id, fetchFn, now);
}

/** Follow the region and profile for the page's life. */
export function bindLandAlerts(): void {
  if (bound) return;
  bound = true;
  const again = () => { if (document.visibilityState === 'visible') void readLandIfDue(); };
  effect(() => { void region.value; void profile.value; void readLandIfDue(); });
  setInterval(again, LAND_RETRY_MS);
  document.addEventListener('visibilitychange', again);
}
