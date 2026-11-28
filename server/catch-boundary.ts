// Charter catch rows from the dock-totals publisher are internal-only: the
// public site, its /feeds/ paths and every Worker reader (pages, API, advisor)
// get the daily feeds without them. Covers the current feed and every dated
// history snapshot, for the default alias and each region. Set
// HIDE_RESTRICTED_CATCH to false to serve the stored bytes again.
import type {ExternalJSON} from './types.ts';

export const HIDE_RESTRICTED_CATCH = true;

const DAILY = /^data\/(?:regions\/[a-z0-9-]+\/)?(?:latest|history\/\d{4}-\d{2}-\d{2})\.json$/;

/** True for a daily data feed key (latest or a dated history snapshot) whose catch rows are withheld. */
export const withholdsCatch = (logicalKey: string): boolean => HIDE_RESTRICTED_CATCH && DAILY.test(logicalKey);

const catchSource = (id: string, value: unknown): boolean =>
  id.startsWith('catches-') || (!!value && typeof value === 'object' && (value as {kind?: unknown}).kind === 'charter-reports');

/** The feed without trip rows, catch sources or the charter stale flag; the area reads as not covered. */
export function withoutCatch(feed: ExternalJSON): ExternalJSON {
  if (!feed || typeof feed !== 'object' || Array.isArray(feed)) return feed;
  const out: Record<string, unknown> = {...feed, reports: [], report_ports: []};
  delete out.charter_reports;
  if (feed.sources && typeof feed.sources === 'object' && !Array.isArray(feed.sources)) {
    out.sources = Object.fromEntries(Object.entries(feed.sources).filter(([id, value]) => !catchSource(id, value)));
  }
  if (feed.health && typeof feed.health === 'object' && !Array.isArray(feed.health)) {
    const health: Record<string, unknown> = {...feed.health};
    delete health.recent_report_days_ok;
    if (Array.isArray(health.issues)) health.issues = health.issues.filter(id => !(typeof id === 'string' && id.startsWith('catches-')));
    out.health = health;
  }
  return out as ExternalJSON;
}
