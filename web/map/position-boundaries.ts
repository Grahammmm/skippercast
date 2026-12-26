// The position check owns its region binding: the planner's v1 module binds its query on first import.
// All reads are for a region or the whole coast; a device position is never a request parameter.
import {loadDailyPart} from '../../dist/daily-feed.js';
import {geometryCoveredByBounds} from '../../dist/geo-screen.js';
import {readLiveMpa, createLiveMpaReader} from '../../dist/live-mpa.js';
import {FEDERAL_GROUNDFISH_ASSET, FEDERAL_GROUNDFISH_FEED} from '../../dist/offline-core.js';
import {covers, mpaQuery, snapshotEnvelope, validMpas, type RegionMpaConfig} from './mpa.ts';
import {sharedFetch} from '../shared-fetch.ts';

export type BoundaryFeature = {properties?: {NAME?: string; FULLNAME?: string}; geometry: unknown; conditional?: boolean};
export type Clock = 'ok' | 'old' | 'future' | 'unknown';
export type HeldScreen = {
  heldBoundaries?(): {current: boolean; missing?: readonly string[]; clock?: Clock; checked_at: string | null; features: readonly BoundaryFeature[]; requireCurrentOutside?: boolean} | null;
  coversGeometry?(geometry: unknown): boolean;
};

function boundaryClock(at: string | null, now: number): Clock {
  const age = now - Date.parse(at ?? '');
  return !Number.isFinite(age) ? 'unknown' : age < -300_000 ? 'future' : age > 36 * 3_600_000 ? 'old' : 'ok';
}

const STATE_ASSET = /^(?:data|regions\/[a-z0-9-]+)\/[a-z0-9.-]+\.geojson$/;
const STATE = 'mpa-boundaries';
const FEDERAL = 'federal-groundfish';

type Layer = {features: BoundaryFeature[]; checkedAt: string | null; retained?: boolean};
type GcaType = 'GEA' | 'CCA' | 'YRCA';
const gcaType = (s: unknown): s is GcaType => s === 'GEA' || s === 'CCA' || s === 'YRCA';

function validPolygon(value: unknown): boolean {
  const g = value as {type?: string; coordinates?: unknown};
  if (!g || !['Polygon', 'MultiPolygon'].includes(g.type ?? '') || !geometryCoveredByBounds(g, [-180, -89, 180, 89], 0)) return false;
  const polygons = (g.type === 'Polygon' ? [g.coordinates] : g.coordinates) as number[][][][];
  return polygons.every(p => p.every(r => r.length >= 4 && r[0]![0] === r.at(-1)![0] && r[0]![1] === r.at(-1)![1]));
}

function federal(value: unknown): Layer | null {
  const d = value as {type?: string; schema_version?: number; scope?: string; status?: string; retrieved_at?: string;
    feature_count?: number; source_layers?: {layer_id: number; area_type: GcaType; feature_count: number}[];
    features?: {type?: string; properties?: {id?: string; name?: string; area_type?: GcaType; source_layer_id?: number}; geometry?: unknown}[]};
  if (d?.type !== 'FeatureCollection' || d.schema_version !== 1 || d.scope !== 'noaa-west-coast-groundfish-conservation-areas'
      || !['ok', 'retained'].includes(d.status ?? '') || !Array.isArray(d.features) || d.feature_count !== d.features.length || !Array.isArray(d.source_layers)) return null;
  const layers = new Map<number, {category: GcaType; count: number}>(), ids = new Set<string>();
  for (const s of d.source_layers) {
    if (!Number.isInteger(s?.layer_id) || layers.has(s.layer_id) || !gcaType(s.area_type) || !Number.isInteger(s.feature_count) || s.feature_count < 1) return null;
    layers.set(s.layer_id, {category: s.area_type, count: s.feature_count});
  }
  const inventory = [...layers.values()].map(s => s.category);
  if (inventory.filter(c => c === 'GEA').length < 10 || inventory.filter(c => c === 'CCA').length < 2 || inventory.filter(c => c === 'YRCA').length < 10) return null;
  const features: BoundaryFeature[] = [];
  for (const f of d.features) {
    const p = f?.properties, s = layers.get(p?.source_layer_id ?? -1);
    if (f?.type !== 'Feature' || !p || !s || s.category !== p.area_type || s.count < 1 || typeof p.id !== 'string' || ids.has(p.id)
        || typeof p.name !== 'string' || !p.name.trim() || !validPolygon(f.geometry)) return null;
    s.count--;
    ids.add(p.id);
    const name = s.category === 'GEA' ? `${p.name} Groundfish Exclusion Area` : p.name;
    features.push({geometry: f.geometry, properties: {FULLNAME: name}, conditional: s.category !== 'GEA'});
  }
  if ([...layers.values()].some(s => s.count !== 0)) return null;
  return {features, checkedAt: typeof d.retrieved_at === 'string' ? d.retrieved_at : null, retained: d.status === 'retained'};
}

function state(value: unknown, checkedAt: unknown, minimum: unknown): Layer | null {
  if (!validMpas(value, minimum)) return null;
  const {features} = value as {features: BoundaryFeature[]};
  return features.every(f => validPolygon(f.geometry)) ? {features, checkedAt: typeof checkedAt === 'string' ? checkedAt : null} : null;
}

export async function loadPositionBoundaries(id: string, fetchFn = sharedFetch, now = Date.now): Promise<HeldScreen | null> {
  async function json(path: string, cache?: RequestCache): Promise<unknown> {
    try {
      const response = await fetchFn(path, {cache, signal: AbortSignal.timeout(10000)});
      return response.ok ? await response.json() : null;
    } catch { return null; }
  }
  const config = await json(`/regions/${encodeURIComponent(id)}/region.json`) as (RegionMpaConfig & {id?: string}) | null;
  const bounds = config?.mpa?.bounds, minimum = config?.mpa?.minimum_features;
  if (config?.id !== id || !bounds || !Number.isInteger(minimum) || !minimum || minimum < 1) return null;
  const current = (layer: Layer | null): boolean => !!layer && !layer.retained && boundaryClock(layer.checkedAt, now()) === 'ok';
  const stateLayer = async (): Promise<Layer | null> => {
    const asset = config.assets?.protected_areas;
    const [daily, saved] = await Promise.all([
      loadDailyPart(STATE, {fetch: fetchFn, region: config}).catch(() => null),
      typeof asset === 'string' && STATE_ASSET.test(asset) ? json(`/${asset}`) : null,
    ]);
    const record = daily?.sources?.[STATE], snapshot = saved as {region_id?: string; source_url?: string; checked_at?: string} | null;
    const envelope = snapshotEnvelope(snapshot?.source_url);
    const local = snapshot && (snapshot.region_id === undefined || snapshot.region_id === id) && envelope && covers(envelope, bounds)
      ? state(saved, snapshot.checked_at, minimum) : null;
    const published = record?.status === 'ok' && covers(snapshotEnvelope(record.url) ?? [], bounds)
      ? state(record.data?.geojson, record.data_retrieved_at, minimum) : null;
    if (current(published)) return published;
    if (current(local)) return local;
    try {
      const live = fetchFn === sharedFetch ? readLiveMpa : createLiveMpaReader({fetchFn, now});
      const answer = await live(mpaQuery(bounds));
      const verified = state(answer.data, answer.checkedAt, minimum);
      if (current(verified)) return verified;
    } catch { /* Preserve the last dated map; do not turn it into a current check. */ }
    return published ?? local;
  };
  const federalLayer = async (): Promise<Layer | null> => {
    if (config.assets?.federal_groundfish !== FEDERAL_GROUNDFISH_ASSET) return null;
    const [fresh, saved] = await Promise.all([json(FEDERAL_GROUNDFISH_FEED, 'no-cache'), json(`/${FEDERAL_GROUNDFISH_ASSET}`)]);
    return federal(fresh) ?? federal(saved);
  };
  const [stateMap, federalMap] = await Promise.all([stateLayer(), federalLayer()]);
  const layers = [stateMap, federalMap].filter((layer): layer is Layer => !!layer);
  if (!layers.length) return null;
  const missing = [...(!stateMap ? [STATE] : []), ...(!federalMap ? [FEDERAL] : [])];
  const features = layers.flatMap(layer => layer.features);
  return {
    coversGeometry: g => geometryCoveredByBounds(g, bounds),
    heldBoundaries: () => {
      const time = now(), clocks = layers.map(l => boundaryClock(l.checkedAt, time));
      const clock = (['unknown', 'future', 'old'] as const).find(c => clocks.includes(c)) ?? 'ok';
      const dates = layers.map(l => Date.parse(l.checkedAt ?? '')).filter(Number.isFinite);
      return {features, missing, clock, checked_at: dates.length ? new Date(Math.min(...dates)).toISOString() : null,
        current: !missing.length && !layers.some(l => l.retained) && clock === 'ok', requireCurrentOutside: true};
    },
  };
}
