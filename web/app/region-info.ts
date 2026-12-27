// The region the app has read (regions/<id>/region.json): its reader and the regionInfo signal, apart
// from the app shell (BF-landing-live). App.tsx re-exports them and keeps the loading lifecycle
// (loadRegion, retryRegion); the brief and the landing's live verdict (web/landing/live-verdict.ts)
// import them from here, so the landing does not reach the app's views and their funnel events
// (tests/test_v2_telemetry.mjs).
import {signal} from '@preact/signals';
import type {ReportLocalArea} from '../../packages/coast/src/state/report-binding.ts';
import {aerialBase, type AerialBase} from '../aerial-base.ts';
import {publicCharters} from '../../server/catch-boundary.ts';
import {chartFilesOf, contourReferenceOf, type ContourReference} from '../chart-files.ts';
import {startupAdmission} from '../landing/region-warm.ts';
import {tideRegion, type TideRegion} from '../tide-stations.ts';
import {unavailableTargets} from '../species.ts';
import {region} from '../state.ts';
import {DEFAULT_ZONE, validZone} from '../zone.ts';
import type {RulesRegion} from '../regs.ts';

/** What the masthead knows about the region: name, centre and zone from regions/<id>/region.json. */
export interface RegionInfo {
  readonly id: string; readonly name: string; readonly center: readonly [number, number]; readonly timezone: string;
  /** The reviewed local areas a coast report binds to (packages/coast resolveReportBinding). */
  readonly localAreas?: readonly ReportLocalArea[];
  /** Published display names indexed by forecast point ID; not used for point selection. */
  readonly forecastPointNames?: ReadonlyMap<string, string>;
  /** The aerial base the region's package offers (region.json `basemap.aerial`, FE-23); absent where none is. */
  readonly aerial?: AerialBase;
  /** The region's published charter grounds (region.json `assets.charters`), read by the Reports view; absent where none are
   *  published or the file is withheld (internal-only catch rows, server/catch-boundary.ts). */
  readonly charters?: string;
  readonly tide?: TideRegion;
  /** The NWS marine zones the region's daily feed checks for alerts (region.json `marine_zones`): one that is not in the feed was not checked. */
  readonly marineZones?: readonly string[];
  /** The targets the region names as outside its researched list (region.json `map.unavailable_targets`, CI6-02): id → reason. */
  readonly unavailableTargets?: Readonly<Record<string, string>>;
  /** The Chart side files the region publishes (region.json `chart_files`, RF0835-2); absent where it names none. */
  readonly chartFiles?: readonly string[];
  readonly reference?: ContourReference;
  /** The region.json fields web/regs.ts reads (SC-LAUNCH-3: the brief's lead states the target's legality). */
  readonly rules?: RulesRegion;
  /** The package's own lifecycle (region.json `status`), kept only when it is a recognized value; absent otherwise (SCB2222-14). */
  readonly status?: RegionStatus;
}
export type RegionStatus = 'active' | 'preview';
const regionStatus = (s: unknown): RegionStatus | null => s === 'active' || s === 'preview' ? s : null;
const zoneIds = (zones: unknown): string[] => zones && typeof zones === 'object' ? [...new Set(Object.values(zones).filter((z): z is string => typeof z === 'string' && /^[A-Z]{3}\d{3}$/.test(z)))] : [];
function forecastPointNamesOf(points: unknown): Map<string, string> {
  const names = new Map<string, string>();
  if (Array.isArray(points)) for (const point of points) {
    if (typeof point?.id === 'string' && point.id.trim() && typeof point.name === 'string' && point.name.trim()) {
      names.set(point.id, point.name.trim());
    }
  }
  return names;
}
export const regionInfo = signal<RegionInfo | null>(null);
export {DEFAULT_ZONE};
export const currentRegionInfo = (): RegionInfo | null => {
  const info = regionInfo.value;
  return info?.id === region.value ? info : null;
};
export const zone = (): string => currentRegionInfo()?.timezone ?? DEFAULT_ZONE;

/** One deadline covers headers and body; shared static reads remain cacheable. */
export const REGION_READ_TIMEOUT_MS = 10_000;
/** SCJ-7: the reader's answer when regions/<id>/region.json is a 404, so the region does not exist (not a failed read). */
export const REGION_MISSING = 'missing' as const;

/** RF1600-4: exactly two finite numbers, [latitude, longitude], inside the real coordinate ranges. No coercion or clamping. */
const validCenter = (c: unknown): c is [number, number] => Array.isArray(c) && c.length === 2
  && typeof c[0] === 'number' && typeof c[1] === 'number' && Number.isFinite(c[0]) && Number.isFinite(c[1])
  && Math.abs(c[0]) <= 90 && Math.abs(c[1]) <= 180;

/** Share parsed cold reads, not just headers: each admitted slot includes JSON consumption.
 * Caller cancellation withdraws publication without freeing an abort-ignoring task's slot. */
export function createRegionReader(fetchFn: typeof fetch, {limit = 4, timeoutMs = REGION_READ_TIMEOUT_MS} = {}) {
  const admission = startupAdmission<RegionInfo | typeof REGION_MISSING | null>(limit, timeoutMs);
  return (id: string, retry = false): Promise<RegionInfo | typeof REGION_MISSING | null> => admission.read(`${retry ? 'retry' : 'cached'}:${id}`, async signal => {
    const response = await fetchFn(`regions/${encodeURIComponent(id)}/region.json`, {signal, ...(retry ? {cache: 'reload' as const} : {})});
    if (!response.ok) { void response.body?.cancel().catch(() => {}); return response.status === 404 ? REGION_MISSING : null; }
    const json = await response.json() as {id?: unknown; name?: string; map?: {center?: [number, number]; local_areas?: unknown}; timezone?: string; assets?: {charters?: unknown}; chart_files?: unknown; contour_reference?: unknown; status?: unknown; marine_zones?: unknown; forecast_points?: unknown}
      & Omit<RulesRegion, 'id' | 'assets'>;
    if (!json || typeof json !== 'object' || Array.isArray(json) || json.id !== id) return null;
    const center = json.map?.center;
    if (typeof json.name !== 'string' || !validCenter(center)) return null;
    const timezone = json.timezone === undefined ? DEFAULT_ZONE : validZone(json.timezone) ? json.timezone : null;
    if (!timezone) return null;
    const areas = Array.isArray(json.map?.local_areas) ? json.map.local_areas as ReportLocalArea[] : [];
    const status = regionStatus(json.status);
    const aerial = aerialBase(json), tide = tideRegion(id, json), unavailable = unavailableTargets(json), chartFiles = chartFilesOf(json.chart_files);
    const reference = contourReferenceOf(json.contour_reference, chartFiles);
    const charters = publicCharters(json.assets?.charters), marineZones = zoneIds(json.marine_zones);
    const forecastPointNames = forecastPointNamesOf(json.forecast_points);
    return {id, name: json.name, center: [center[0], center[1]], timezone,
      ...status ? {status} : {}, ...tide ? {tide} : {}, ...chartFiles ? {chartFiles} : {}, ...reference ? {reference} : {},
      localAreas: areas.filter(a => typeof a?.id === 'string' && Array.isArray(a.bounds)), ...aerial ? {aerial} : {},
      ...charters ? {charters} : {}, marineZones, ...forecastPointNames.size ? {forecastPointNames} : {},
      ...Object.keys(unavailable).length ? {unavailableTargets: unavailable} : {},
      ...typeof json.jurisdiction_id === 'string' ? {rules: {id, timezone: json.timezone, species: json.species, jurisdiction_id: json.jurisdiction_id,
        regulatory_authority_hosts: json.regulatory_authority_hosts, assets: json.assets as RulesRegion['assets']}} : {}};
  });
}
