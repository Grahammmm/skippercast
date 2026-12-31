// The NWS alerts of a trip's marine zones as they are when somebody asks. The daily feed reads them once a day, so a
// warning posted after that was missing from the answer while it said the alerts were checked (AGE-6621: December 30, a
// Small Craft Advisory of 2:12 pm). The feed's own copy stands in only for a zone NWS did not answer for.
import type {FeedReader} from './feeds.ts';
import type {ExternalJSON} from '../../types.ts';

const ACTIVE = 'https://api.weather.gov/alerts/active?zone=';
/** The cancellations of the last week, newest first. One expires after about 15 minutes, so the active list cannot tell it later. */
const CANCELLED = 'https://api.weather.gov/alerts?message_type=cancel&zone=';
/** How long an answer waits for NWS. */
const WAIT_MS = 2500;
/** How old the feed's own check may be and still count as one when NWS does not answer. */
export const FEED_CHECK_MAX_MS = 3600000;

/** The wind and sea bulletins of a zone replace each other (a Small Craft Advisory after a Gale Warning). Fog, a thunderstorm or surf comes beside them. */
const WIND = /small craft|gale|storm (?:warning|watch)|hurricane|hazardous seas|brisk wind/i;
const replaces = (next: ExternalJSON, prior: ExternalJSON) => next.event === prior.event || (WIND.test(next.event) && WIND.test(prior.event));

/** One zone now. `whole` is false when NWS says that its list goes on (readFeed throws then, with what there was as `partial`). Null: no answer. */
async function zoneNow(zone: string, read: FeedReader): Promise<{alerts: ExternalJSON[]; whole: boolean} | null> {
  const answer = await read(ACTIVE + zone).catch((error: {partial?: unknown} | null) => ({type: 'FeatureCollection', features: error?.partial, pagination: {next: true}}));
  if (answer?.type !== 'FeatureCollection' || !Array.isArray(answer.features)) return null;
  // A notice that cannot be read, or is for other zones, stays without its event: advisoryCheckTime then calls the zone unchecked.
  const ours = (p: ExternalJSON) => !Array.isArray(p?.geocode?.UGC) || p.geocode.UGC.includes(zone);
  const notices: ExternalJSON[] = answer.features.map((feature: ExternalJSON) => ours(feature?.properties) ? feature?.properties ?? {} : {});
  return {whole: answer.pagination?.next == null, alerts: notices.filter(p => (p.status ?? 'Actual') === 'Actual' && p.messageType !== 'Cancel')
    .map(({event, headline, sent, onset, effective, ends, expires}) => ({event, headline, sent, onset, effective, ends, expires}))};
}

/** Those of `overdue` that NWS has not cancelled since `checked`. A cancellation keeps the end time of its hazard. Without an answer all stay. */
async function notCancelled(overdue: ExternalJSON[], zone: string, checked: string, read: FeedReader): Promise<ExternalJSON[]> {
  const answer = await read(CANCELLED + zone).catch(() => null);
  const gone: ExternalJSON[] = Array.isArray(answer?.features) ? answer.features.map((feature: ExternalJSON) => feature?.properties)
    .filter((p: ExternalJSON) => p?.status === 'Actual' && p.messageType === 'Cancel' && Date.parse(p.sent) > Date.parse(checked)) : [];
  return overdue.filter(a => !gone.some(p => p.event === a.event && Date.parse(p.ends) === Date.parse(a.ends)));
}

/**
 * The daily feed's `alerts-<zone>` sources, read now, for advisoriesFrom and advisoryCheckTime. A zone NWS did not answer
 * for keeps the notices the feed knew (a warning is never dropped), but counts as checked only while the feed's own check
 * is at most `maxAge` old, and never when NWS says that its own list goes on. A bulletin of the feed that ran out before its hazard ends (NWS can be late with the
 * next one) stays too, until NWS lists a newer one of its kind for the zone or has cancelled it.
 */
export async function currentAlerts(daily: ExternalJSON, zones: readonly string[], now: number, read: FeedReader, maxAge = FEED_CHECK_MAX_MS): Promise<{sources: Record<string, unknown>}> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<null>(resolve => { timer = setTimeout(resolve, WAIT_MS, null); });
  try {
    return {sources: Object.fromEntries(await Promise.all(zones.map(async zone => {
      const key = `alerts-${zone}`, held = daily?.sources?.[key], live = await Promise.race([zoneNow(zone, read), late]);
      const known: ExternalJSON[] = Array.isArray(held?.data?.alerts) ? held.data.alerts : [];
      if (live?.whole) {
        const newer = live.alerts.filter(a => Date.parse(a.sent ?? a.effective) > Date.parse(held?.checked_at));
        const overdue = known.filter(a => Date.parse(a?.expires) <= now && Date.parse(a?.ends) > now && !newer.some(next => replaces(next, a)));
        const kept = overdue.length ? await Promise.race([notCancelled(overdue, zone, held.checked_at, read), late]) ?? overdue : [];
        return [key, {status: 'ok', checked_at: new Date(now).toISOString(), data: {alerts: [...live.alerts, ...kept]}}];
      }
      if (live) return [key, {status: 'partial', data: {alerts: [...live.alerts, ...known]}}];
      return [key, Math.abs(now - Date.parse(held?.checked_at)) <= maxAge ? held : {...held, status: 'old'}];
    })))};
  } finally { clearTimeout(timer); }
}
