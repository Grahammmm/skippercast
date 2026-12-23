// Charter catch rows from the dock-totals publisher are internal-only: the
// public site, its /feeds/ paths and every Worker reader (pages, API, advisor)
// get the daily feeds without them. Covers the current feed and every dated
// history snapshot, for the default alias and each region, and the coast
// report (/feeds/ product and /api/coast/report, whichever source built it). Set
// HIDE_RESTRICTED_CATCH to false to serve the stored bytes again.
import type {ExternalJSON} from './types.ts';

export const HIDE_RESTRICTED_CATCH = true;

/** Cache namespace part for answers built from a daily feed, so copies made before withholding are never replayed. */
export const CATCH_CACHE_NAMESPACE = HIDE_RESTRICTED_CATCH ? 'catch-withheld-v1' : '';

const DAILY = /^data\/(?:regions\/[a-z0-9-]+\/)?(?:latest|history\/\d{4}-\d{2}-\d{2})\.json$/;
const COAST_REPORT = /^conditions\/regions\/[a-z0-9-]+\/coast-report\.json$/;

/** What the public reads where the charter reports used to be. */
export const NO_LOCAL_REPORTS = 'No local charter reports are available for this area.';

/** True for a key whose catch rows are withheld: a daily data feed (latest or a dated history snapshot) or a region's coast report. */
export const withholdsCatch = (logicalKey: string): boolean => HIDE_RESTRICTED_CATCH && (DAILY.test(logicalKey) || COAST_REPORT.test(logicalKey));

/** The stored JSON at a withheld key, without its catch rows. */
export const withoutCatchAt = (logicalKey: string, value: ExternalJSON): ExternalJSON =>
  COAST_REPORT.test(logicalKey) ? withoutReportCatch(value) : withoutCatch(value);

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const catchSource = (id: string, value: unknown): boolean => id.startsWith('catches-') || (record(value) && value.kind === 'charter-reports');

const PREFIXES = ['catches-', 'charter_reports', 'charter-reports'];
const catchMarker = (value: unknown): boolean => typeof value === 'string' && PREFIXES.some(prefix => value.startsWith(prefix));

/** The feed without trip rows, catch sources or charter health markers; the area reads as not covered.
 *  Throws for anything but a JSON object, so an unexpected shape is never passed through. */
export function withoutCatch(feed: ExternalJSON): ExternalJSON {
  if (!record(feed)) throw Error('Daily feed is not an object');
  const out: Record<string, unknown> = {...feed, reports: [], report_ports: []};
  delete out.charter_reports;
  if (record(feed.sources)) out.sources = Object.fromEntries(Object.entries(feed.sources).filter(([id, value]) => !catchSource(id, value)));
  if (record(feed.health)) {
    const health: Record<string, unknown> = {...feed.health};
    delete health.recent_report_days_ok;
    for (const field of ['issues', 'degraded_reasons']) {
      const entries = health[field];
      if (Array.isArray(entries)) health[field] = entries.filter(value => !catchMarker(value));
    }
    out.health = health;
  }
  return out;
}

/** Static files built from the same reports: never shipped to the public site (scripts/client-build.mjs). The grounds file has left
 *  the repository and Morro's daily evidence has lost its trip rows (K-17); the names stay here so neither is published again. */
export const WITHHELD_CATCH_ASSETS: readonly string[] = HIDE_RESTRICTED_CATCH ? ['data/charter-grounds.json', 'data/daily-evidence.json'] : [];

/** Static files made from vessel tracking: the audit that named boats (AGE-5688), and the commercial vessel layer with its page (K-17).
 *  Apart from the flag above on purpose: serving catch rows again must not publish these. They have left the repository. The last name
 *  is the page's address without its ending, which the host also answers. */
export const WITHHELD_BOAT_ASSETS: readonly string[] = ['data/ais-evidence.json', 'data/commercial-ais-effort.geojson', 'data/commercial-ais-metadata.json',
  'commercial-ais.html', 'commercial-ais'];

/** A coast report (forecasts, tides, alerts, catches) without its trip rows, their context or the landing-reports source row;
 *  every other part is kept, and a report that holds none of them is returned as it is. Throws for anything but a JSON object. */
export function withoutReportCatch(report: ExternalJSON): ExternalJSON {
  if (!record(report)) throw Error('Coast report is not an object');
  const restricted = (s: unknown) => record(s) && typeof s.id === 'string' && (s.id === 'landing-reports' || s.id.startsWith('catches-'));
  const rows = report.catches, sources = report.sources;
  const holds = 'catchContext' in report || (Array.isArray(rows) ? rows.length > 0 : rows !== undefined) || (Array.isArray(sources) && sources.some(restricted));
  if (!holds) return report;
  const out: Record<string, unknown> = {...report, catches: [], catchStatus: NO_LOCAL_REPORTS};
  delete out.catchContext;
  if (Array.isArray(sources)) out.sources = sources.filter(s => !restricted(s));
  return out;
}
