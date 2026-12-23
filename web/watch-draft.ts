// A trip begun on the home page (K-11), kept on this device through the sign-in and the terms until it is saved, for a day at most. No account, no request:
// the saved-trip form starts from it. Everything read back is checked again. Erasable syntax only: Node tests import this file by type stripping.
import {dateRange, validAlertDate} from './alerts.ts';
import {launches, TRAVEL_MODES, type DraftField, type TravelMode} from './trip-form.ts';
import type {Port} from './ports.ts';
import {DEFAULT_ZONE} from './zone.ts';

export const WATCH_KEY = 'skippercast-watch-draft-v1';
const DAY = 86400000;
export type WatchDraft = {region: string; port: string; point: string; date: string; start: number; end: number; how: TravelMode};
type Kept = WatchDraft & {at: number; /** The home page has gone on to the form with it once. */ resumed?: true};
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const device = (): Store | null => { try { return localStorage; } catch { return null; } };

const id = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value);
const hour = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 23;
/** The ports the home page watches: those of a region whose own settings say it is active. */
export const watchPorts = (ports: readonly Port[]): Port[] => ports.filter(port => port.status === 'active');
export const goodDraft = (d: Partial<WatchDraft>, now = Date.now()): boolean =>
  id(d.region) && id(d.port) && id(d.point) && typeof d.date === 'string' && validAlertDate(d.date, dateRange(DEFAULT_ZONE, now)) && hour(d.start) && hour(d.end) && d.start !== d.end && TRAVEL_MODES.includes(d.how as TravelMode);

/** False where the browser keeps nothing: the form then opens empty. */
export function keepWatch(draft: WatchDraft, now = Date.now(), store = device()): boolean {
  try { if (!store || !goodDraft(draft, now)) return false; store.setItem(WATCH_KEY, JSON.stringify({...draft, at: now})); return true; } catch { return false; }
}
export function keptWatch(now = Date.now(), store = device()): Kept | null {
  try {
    const kept = JSON.parse(store?.getItem(WATCH_KEY) ?? 'null') as Kept | null;
    if (kept && typeof kept === 'object' && typeof kept.at === 'number' && kept.at <= now && now - kept.at < DAY && goodDraft(kept, now)) return kept;
    if (kept !== null) store!.removeItem(WATCH_KEY);
  } catch { /* storage blocked, or not ours */ }
  return null;
}
export function dropWatch(store = device()): void { try { store?.removeItem(WATCH_KEY); } catch { /* storage blocked */ } }
/** Once, for a visitor whose home page goes straight on to his saved port: back from the sign-in, he goes on to the form. */
export function resumeWatch(now = Date.now(), store = device()): string | null {
  const kept = keptWatch(now, store);
  if (!kept || kept.resumed) return null;
  try { store!.setItem(WATCH_KEY, JSON.stringify({...kept, resumed: true})); } catch { return null; }
  return watchURL(kept);
}
export const watchURL = (draft: WatchDraft): string => `/map?${new URLSearchParams({region: draft.region, port: draft.port, profile: draft.how === 'dive' ? 'spear' : draft.how === 'charter' ? 'boat' : draft.how})}#alerts`;

/** What the form starts with. His limits stay blank: they are his to type. */
export function watchFields(draft: WatchDraft): Partial<Record<DraftField, string | number>> {
  const ramps = launches({id: draft.region} as Parameters<typeof launches>[0], draft.how), launch = ramps.find(ramp => ramp.startsWith(draft.port + '-')) ?? ramps.find(ramp => ramp === 'elsewhere');
  return {travel_mode: draft.how, point: draft.point, start_hour: draft.start, end_hour: draft.end, ...(launch ? {launch_point: launch} : {})};
}
