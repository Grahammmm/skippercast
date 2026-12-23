// The Fleet view's data (FE-53, docs/plans/front-end/design.md § 6 and § 9):
// the admin filter form's choices and values, ported from dist/fleet-activity.js
// (`FILTERS`, `filterOptions`, `readFilters`) as data rather than HTML.
//
// v1's module is not imported here: it reads v1's region and chart modules, and
// the app entry must not carry them for a visitor. tests/test_fleet_view.mjs pins
// these names and labels to v1's own. The queries themselves stay v1's
// (`layerQuery` through `fetchLayer`, web/map/fleet.ts), so a filter reaches the
// map API exactly as v1 sends it.
//
// Privacy: the choices exist only once the server admitted the viewer (the map
// API's filters probe is admin only and a 404 while either fleet flag is off), so
// no boat name reaches a visitor's view. A visitor gets no link to a list of boats
// either: no public page has one (K-17).
//
// Erasable syntax only: Node tests import this file by type stripping.
/** v1's query names, in its form's order (dist/fleet-activity.js `FILTERS`). */
export const FILTERS = ['vessel', 'port', 'class', 'trip_type', 'kind', 'from', 'to', 'season', 'season_part'] as const;
export type FilterName = typeof FILTERS[number];
export type Filters = Partial<Record<FilterName, string>>;
/** The form's labels (v1's dist/index.html `#fleet-filters`). */
export const FILTER_LABELS: Readonly<Record<FilterName, string>> = {vessel: 'Boat', port: 'Port', class: 'Vessel class', trip_type: 'Trip type',
  kind: 'Activity type', from: 'From', to: 'To', season: 'Season', season_part: 'Season part'};
/** v1's event labels (dist/fleet-activity.js `EVENT_STYLE`). */
const KIND_LABELS: Readonly<Record<string, string>> = {'drift-anchor': 'Drift or anchor', 'troll-slow': 'Slow troll', 'troll-pelagic': 'Offshore troll'};
export const VESSELS_NOTE = 'The boat list shows the first 500 boats by name.';
export const PLANNING_LABEL = 'Leave out NOAA planning-only rows';
export const HOW_INFERRED = 'Stops and segment kinds come from AIS speed and track shape. Drift or anchor stops are filled circles; troll stops are rings. Dates are each trip\'s local departure date. Heat cells hold no boat, port, class, trip type or source.';

export interface Choice {readonly value: string; readonly label: string}
export type SelectName = Exclude<FilterName, 'from' | 'to'>;

const label = (v: unknown): string => v ? String(v).replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase()) : '—';
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];

/** The selects' options from GET /api/fleet/map/filters, as v1's `filterOptions` builds them. */
export function filterChoices(data: Record<string, unknown> | null): Record<SelectName, Choice[]> {
  const any: Choice = {value: '', label: 'Any'};
  const named = (key: string, text: (v: string) => string = label) => [any, ...list(data?.[key]).map(v => ({value: String(v), label: text(String(v))}))];
  return {
    vessel: [any, ...list(data?.vessels).map(v => { const b = v as {id: string; name?: string}; return {value: String(b.id), label: String(b.name || b.id)}; })],
    port: named('ports'), class: named('classes'), trip_type: named('trip_types'),
    kind: named('kinds', v => KIND_LABELS[v] ?? label(v)),
    season: named('seasons', v => v),
    season_part: [{value: '', label: 'Whole season'}, ...list(data?.season_parts).map(v => ({value: String(v), label: label(v)}))],
  };
}

/** The date inputs' bounds from the probe (`dates.min`, `dates.max`). */
export function dateBounds(data: Record<string, unknown> | null): {min?: string; max?: string} {
  const d = data?.dates as {min?: unknown; max?: unknown} | undefined;
  return {...typeof d?.min === 'string' ? {min: d.min} : {}, ...typeof d?.max === 'string' ? {max: d.max} : {}};
}

/** The form's values by name, trimmed, empty ones left out (v1's `readFilters`). */
export function readFilters(values: Readonly<Record<string, unknown>>): Filters {
  const out: Filters = {};
  for (const name of FILTERS) {
    const value = String(values[name] ?? '').trim();
    if (value) out[name] = value;
  }
  return out;
}

/** The ladder's rungs as people read them (server/fleet/evidence-ladder.ts `RUNGS`; tests/test_evidence_ladder.mjs pins the names). */
export const RUNG_LABELS: Readonly<Record<string, string>> = {'named-report': 'One named report', 'repeated-report': 'Repeated reports',
  'ais-linger': 'AIS linger', 'ais-linger-verified': 'AIS linger, boat confirmed'};
export interface FleetClaim {readonly rung: string; readonly count: number; readonly caveat: string}

/** One claim as a sentence: rung, evidence count and the coverage caveat, always together. A claim without a known rung is not shown. */
export function claimLine(claim: FleetClaim): string | null {
  if (!Object.hasOwn(RUNG_LABELS, claim.rung)) return null; // `toString`, `constructor`… are inherited, not rungs
  const name = RUNG_LABELS[claim.rung];
  if (!name || !(claim.count > 0) || !claim.caveat) return null;
  return `${name} (${claim.count} ${claim.count === 1 ? 'piece' : 'pieces'} of evidence). ${claim.caveat}`;
}
