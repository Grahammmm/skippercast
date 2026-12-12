// Shared evidence for port and species pages. Keep the report table indexed
// by port and date. Collapse duplicates for each day and skip empty lines.
import {exactSpecies, resolveSpecies} from '../answers/resolve.ts';
import {PROTECTED} from '../vision/species.ts';

export const PAGE_CATCH_DAYS = 14;
const release = new Set(PROTECTED.filter(p => p.must_release).map(p => p.key));

interface Catch {port: string; key: string; exact: string | null; age: number}

/** Newest first. No report text, counts, trip dates or boat identities reach
 * either renderer. The first twelve lines match the public report reader. */
export async function pageCatches(db: D1Database, ports: string[], from: string, to: string, now: number): Promise<Catch[]> {
  if (!ports.length) return [];
  // Without planner statistics SQLite otherwise searches every published
  // report. likely() favors the port/date range without requiring an index.
  // countLines discards malformed labels before its cap. Zero counts and
  // protected releases still use one of the twelve places in their report.
  // Compare intake ISO and SQLite UTC clocks before grouping duplicates.
  // A bare calendar date is usable only after that local day has passed.
  const {results} = await db.prepare(`SELECT port, json_extract(item,'$.species_key') AS species_key,
      substr(json_extract(item,'$.label'),1,40) AS label, age
    FROM (
      SELECT r.port, line.value AS item, CAST(julianday(?) - julianday(r.report_date) AS INTEGER) AS age,
        max(strftime('%Y-%m-%dT%H:%M:%fZ',r.published_at), strftime('%Y-%m-%dT%H:%M:%fZ',r.updated_at)) AS available,
        row_number() OVER (PARTITION BY r.port, r.id ORDER BY line.key) AS position
      FROM advisor_reports r JOIN advisor_boats b ON b.id=r.boat_id
      JOIN json_each(CASE WHEN json_valid(r.counts_json) THEN
        CASE WHEN json_type(r.counts_json)='array' THEN r.counts_json END END) line
      WHERE r.port IN (SELECT value FROM json_each(?)) AND r.report_date BETWEEN ? AND ?
        AND date(r.report_date,'+0 days')=r.report_date
        AND likely(r.status='published') AND r.verified=1 AND b.status='verified' AND r.source IN ('text','count-board')
        AND r.published_at IN (datetime(r.published_at,'+0 days'),strftime('%Y-%m-%dT%H:%M:%fZ',r.published_at,'+0 days'),
          CASE WHEN r.published_at < ? THEN date(r.published_at,'+0 days') END)
        AND r.updated_at IN (datetime(r.updated_at,'+0 days'),strftime('%Y-%m-%dT%H:%M:%fZ',r.updated_at,'+0 days'),
          CASE WHEN r.updated_at < ? THEN date(r.updated_at,'+0 days') END)
        AND CASE WHEN line.type='object' THEN json_type(line.value,'$.label')='text' END
    ) AS labeled
    WHERE available <= ? AND position <= 12 AND
        ((json_type(item,'$.kept')='integer' AND json_extract(item,'$.kept')>0)
         OR (json_type(item,'$.released')='integer' AND json_extract(item,'$.released')>0))
      GROUP BY 1,2,3,4 ORDER BY age, min(position), species_key, label`)
    .bind(to, JSON.stringify(ports), from, to, to, to, new Date(now).toISOString())
    .all<{port: string; species_key: unknown; label: string; age: number}>();
  const found: Catch[] = [];
  for (const {port, species_key, label, age} of results) {
    const key = typeof species_key === 'string' ? species_key : 'other';
    // Intake stores yelloweye and other release-only fish as "rockfish".
    // A partial name can veto a line, but only an exact name can add a fish.
    const exact = exactSpecies(label)?.key ?? null;
    if (release.has(key) || release.has(exact ?? resolveSpecies(label)?.key ?? '')) continue;
    found.push({port, key, exact, age});
  }
  return found;
}
