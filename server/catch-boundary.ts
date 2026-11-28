// Charter catch rows from the dock-totals publisher are internal-only: the
// public site, its /feeds/ paths and every Worker reader (pages, API, advisor)
// get the daily feeds without them. Covers the current feed and every dated
// history snapshot, for the default alias and each region. Set
// HIDE_RESTRICTED_CATCH to false to serve the stored bytes again.
import type {ExternalJSON} from './types.ts';

export const HIDE_RESTRICTED_CATCH = true;

/** Cache namespace part for answers built from a daily feed, so copies made before withholding are never replayed. */
export const CATCH_CACHE_NAMESPACE = HIDE_RESTRICTED_CATCH ? 'catch-withheld-v1' : '';

const DAILY = /^data\/(?:regions\/[a-z0-9-]+\/)?(?:latest|history\/\d{4}-\d{2}-\d{2})\.json$/;

/** True for a daily data feed key (latest or a dated history snapshot) whose catch rows are withheld. */
export const withholdsCatch = (logicalKey: string): boolean => HIDE_RESTRICTED_CATCH && DAILY.test(logicalKey);

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const catchSource = (id: string, value: unknown): boolean => id.startsWith('catches-') || (record(value) && value.kind === 'charter-reports');

/** The feed without trip rows, catch sources or the charter stale flag; the area reads as not covered.
 *  Throws for anything but a JSON object, so an unexpected shape is never passed through. */
export function withoutCatch(feed: ExternalJSON): ExternalJSON {
  if (!record(feed)) throw Error('Daily feed is not an object');
  const out: Record<string, unknown> = {...feed, reports: [], report_ports: []};
  delete out.charter_reports;
  if (record(feed.sources)) out.sources = Object.fromEntries(Object.entries(feed.sources).filter(([id, value]) => !catchSource(id, value)));
  if (record(feed.health)) {
    const health: Record<string, unknown> = {...feed.health};
    delete health.recent_report_days_ok;
    if (Array.isArray(health.issues)) health.issues = health.issues.filter(id => !(typeof id === 'string' && id.startsWith('catches-')));
    out.health = health;
  }
  return out;
}
