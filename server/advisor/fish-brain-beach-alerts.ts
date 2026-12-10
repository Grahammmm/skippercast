// Fish Brain wave 2 slice e2 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice e): the beach hazard check for shore
// places and piers, from the frozen NWS coastal hazard alerts (catalog/advisor/fish-brain-beach-alerts.json,
// scripts/advisor/freeze-fish-brain-beach-alerts.mjs). Pure: for a replay time it rebuilds, per zoned place (the surf
// file's beach zones), each NWS event as of the check time from the last message sent by then, and gives the evaluator
// the events still in force (BeachAlertCheck, fish-brain-spot.ts). The check time is the replay time, or the fetch when the
// replay is later; a check time outside the saved window (or within a day after its start, when an older event could
// still be running unseen) gives no check, and the evaluator then cannot recommend. A record of what NWS issued for the
// zone, not a measurement at the beach; not a safety clearance. Early, unproven.
import type {BeachAlertCheck} from './fish-brain-spot.ts';

export interface BeachAlertMessage {
  id: string; sent: string; event: string; key: string; phenomenon: string; significance: string | null; action: string;
  begin: string | null; end: string | null; vtec: string | null;
}
export interface BeachAlertZone {id: string; name: string | null; fetched_at: string; window_from: string; response_sha256: string; messages: BeachAlertMessage[]; ignored: Record<string, number>}
export interface FrozenBeachAlerts {version: string; source: {id: string; name: string}; zones: BeachAlertZone[]}

/** An event's messages are only complete once the saved window has run this long (NWS reissues a running event within it). */
export const WINDOW_LEAD_H = 24;
const OVER = new Set(['CAN', 'EXP', 'UPG']);

/** The events in force in one zone as of `at` (ms): each event's last message sent by then, unless it ended the event. */
export function inForce(zone: BeachAlertZone, at: number): BeachAlertCheck['alerts'] {
  const last = new Map<string, BeachAlertMessage>();
  for (const m of zone.messages) if (Date.parse(m.sent) <= at && (!last.has(m.key) || Date.parse(last.get(m.key)!.sent) <= Date.parse(m.sent))) last.set(m.key, m);
  return [...last.values()].filter(m => !OVER.has(m.action) && (m.end === null || Date.parse(m.end) > at))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(m => ({event: m.event, phenomenon: m.phenomenon, significance: m.significance, begin: m.begin, end: m.end, sent: m.sent}));
}

/** The beach hazard checks as of a replay time, keyed by place id; a place with no zone or no covering window is absent. */
export function beachAlertsAt(alerts: FrozenBeachAlerts, places: Record<string, string>, asOf: string): Record<string, BeachAlertCheck> {
  const at = Date.parse(asOf), out: Record<string, BeachAlertCheck> = {};
  if (!Number.isFinite(at)) return out;
  for (const [place, id] of Object.entries(places)) {
    const zone = alerts.zones.find(z => z.id === id);
    if (!zone) continue;
    const checked = Math.min(at, Date.parse(zone.fetched_at));
    if (!(checked >= Date.parse(zone.window_from) + WINDOW_LEAD_H * 3600_000)) continue;
    out[place] = {source: `NWS coastal hazard alerts ${id}${zone.name ? ` (${zone.name})` : ''}`, checked_at: new Date(checked).toISOString().replace('.000Z', 'Z'),
      alerts: inForce(zone, checked)};
  }
  return out;
}
