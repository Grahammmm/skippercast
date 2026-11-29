// Seafloor candidates and cells in the Chart (FE-14, docs/plans/front-end/design.md § 9):
// the region's seafloor publication (docs/seafloor.md "Regional publication
// contract (M4)") read from its PMTiles archive with v1's gate, decoder and
// wording (dist/seafloor-data.js). Fail closed, as v1: nothing draws unless the
// manifest is ready and unexpired, and a refresh or expiry hides what is drawn
// before anything is fetched (the #395 race fix). Two further gates bind each
// feature to the publication: its reach must be "habitat-screened" in the
// regional ledger whose SHA-256 the manifest names (a held reach never draws),
// and a candidate needs a passed whole-polygon screen, no hold reason and its
// source rights. Every drawn feature carries its basis sentence and rights.
// Candidates are terrain screening from surveys, never evidence of fish; depth
// is nominal in each survey's own vertical reference.
//
// Erasable syntax only: tests/test_seafloor_layer.mjs imports this file by type stripping.
import {computed, effect, signal, untracked} from '@preact/signals';
import {
  FIT_STYLE, GRADE_STYLE, HABITAT_LABEL, archiveURL, decodeTile, dedupeById, habitatDetails, ledgerURL, loadManifest,
  sourceRightsDetails, tileFeatures, tilesForBounds,
} from '../../dist/seafloor-data.js';
import {gradeAllows, type GradeFilter} from '../grade.ts';
import type {StringId} from '../i18n.ts';
import {cp, joinParts, type CopyVar, type MarkCopyPart} from '../mark-copy.ts';
import {PROFILE_TABLE, depthLimitFt, ownSpearDepthFt, withinDepth, type Profile} from '../profile.ts';
import {grade, layers, profile, region, species} from '../state.ts';
import type {ChartMark} from './coastline.ts';
import {SEAFLOOR_SOURCE} from './layers.ts';
import type {Palette} from './palette.ts';
import {camera, coastSpecies, shownPresentation, type Camera} from './stage.ts';

export {SEAFLOOR_SOURCE};
export const SEAFLOOR_CELLS = 'seafloor-cells';
export const SEAFLOOR_FILL = 'seafloor-fill';
export const SEAFLOOR_LINE = 'seafloor-line';
export const SEAFLOOR_UNRANKED = 'seafloor-unranked';
/** Every MapLibre layer the Seafloor rail entry turns on and off, bottom to top. */
export const SEAFLOOR_LAYERS = [SEAFLOOR_CELLS, SEAFLOOR_FILL, SEAFLOOR_LINE, SEAFLOOR_UNRANKED] as const;
/** Candidates, search areas and interpreted areas are selectable; cells are not. */
export const SEAFLOOR_PICK = SEAFLOOR_FILL;
/** v1's data zoom, the `?view=` zoom it draws from and its tile cap (dist/seafloor-layer.js). */
export const TILE_ZOOM = 12, MIN_VIEW_ZOOM = 10, MAX_TILES = 64;
/** R4-SC-09: seafloor tile ranges in flight at once (see createSeafloor's slot()). */
export const TILE_PARALLEL = 2;
/**
 * R4-SC-09-F1c: the zoom read first from a rough-first archive (its manifest names `rough_first`): habitat outlines only,
 * generalised up to about 17 m, labelled until the TILE_ZOOM detail has drawn. The opening Morro Bay view is two z10 tiles.
 */
export const ROUGH_ZOOM = 10;
export const RETRY_DELAYS = [30000, 60000, 120000, 240000, 300000] as const;
/** The only ledger status whose reach may draw (src/skippercast/seafloor/publish.py). */
export const SCREENED = 'habitat-screened';
/** v1's messages (dist/seafloor-data.js manifestState, dist/seafloor-layer.js). */
export const EXPIRED = 'Seafloor screening has expired and is being refreshed';
export const INCOMPLETE = 'Seafloor publication is incomplete';
export const NO_PUBLICATION = 'No seafloor publication for this region';
const RETRY_STATES = new Set(['updating', 'unavailable']);
const MAX_DELAY = 2147483647;

export type Tone = 'strong' | 'moderate' | 'some' | 'unknown' | 'search' | 'interpreted' | 'cell';
export interface SourceRight {readonly id: string; readonly credit: string; readonly notice: string; readonly policyURL: string}
type Geometry = {readonly type: 'MultiPolygon'; readonly coordinates: number[][][][]};
export interface TileFeature {readonly properties?: Record<string, unknown>; readonly geometry: Geometry}
export interface SeafloorFeature {
  readonly id: string;
  readonly kind: 'candidate' | 'search' | 'interpreted' | 'cell';
  readonly reach: string;
  readonly properties: Record<string, unknown>;
  readonly geometry: Geometry;
  /** The depth survey (the first source) and its year. */
  readonly survey: {readonly id: string; readonly year: number | 'unknown'};
  readonly basis: string;
  /** SC0922-10: the basis sentence as catalogue parts for the card's language; display only, absent on a feature built by hand. */
  readonly basisCopy?: readonly MarkCopyPart[];
  readonly rights: readonly SourceRight[];
}
/** What the publication admits beyond its manifest: the screened reaches and the credits every cell carries. */
export interface Publication {readonly screened: ReadonlySet<string>; readonly rights: readonly SourceRight[]}

const parse = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
};
const KINDS: Readonly<Record<string, SeafloorFeature['kind']>> = {habitat: 'candidate', 'search-area': 'search', 'classified-area': 'interpreted'};
const NOTICE = 'Planning only. Not a navigation chart. Check current CDFW regulations.';
const sid = (key: string): StringId => `mark.layer.seafloor.${key}` as StringId;
/** A value the data left as the code default 'unknown' reads as the language's word for it; everything else is carried as is. */
const known = (v: string | number, word: StringId = 'mark.layer.unknown'): CopyVar => v === 'unknown' ? {id: word} : v;
const SIZE: StringId = 'mark.layer.unknownSize';
/**
 * A coverage cell's basis (#422 FE-14 follow-up). The public cell carries no year, datum or revision, so those stay
 * unknown. It names no survey: survey identifiers are not shown on the map (MAP-SOURCES-PAGE-1), only the
 * measurement and uncertainty facts. `sourceId` is kept so callers and the cell record are unchanged.
 */
export function cellBasis(_sourceId?: string): string {
  return 'Surveyed 250 m cell (year and vertical datum not recorded for this cell): at least a quarter of its provisional reference band has valid original survey depth; coverage only, with no habitat rank.';
}

/** The cell basis as catalogue parts (SC0922-10). */
export const cellBasisCopy = (_sourceId?: string): MarkCopyPart[] => [cp(sid('basis.cell'))];

/** A habitat feature that may draw, with its basis and rights, or null for anything held, unscreened or uncredited. */
export function admitHabitat(feature: TileFeature, pub: Publication): SeafloorFeature | null {
  const p = feature.properties ?? {};
  const {id, reach, status} = p;
  if (typeof id !== 'string' || !id || typeof reach !== 'string' || !pub.screened.has(reach)) return null;
  if (typeof status !== 'string' || !Object.hasOwn(KINDS, status)) return null;
  const screen = parse(p.screen) as {status?: unknown} | null, holds = parse(p.hold_reasons);
  if (screen?.status !== 'pass' || !Array.isArray(holds) || holds.length || p.habitat_quality_hold) return null;
  const rights = sourceRightsDetails(p.source_rights) as SourceRight[];
  if (!rights.length) return null;
  const kind = KINDS[status]!, d = habitatDetails(p);
  const survey = {id: d.source.ids[0] ?? 'unknown', year: d.source.year};
  const grid = `survey data, ${survey.year}, on a ${d.source.resolution} grid`;
  const coarse = Number(p.resolution_m) > 4 ? ' Broad area, not an individual pile.' : '';
  const basis = kind === 'candidate'
    ? `${HABITAT_LABEL}. Nominal depth (${d.source.datum}); verify on your sounder.${coarse} Terrain screening of ${grid}; fish presence is unverified.`
    : kind === 'search'
      ? `Measured rough-bottom search area, unranked: surrounding measurements cannot support a terrain grade. Nominal depth (${d.source.datum}); search with your sounder. From ${grid}; fish presence is unverified.`
      : `${d.title}, unranked: terrain grade and species fit are unknown. Within the nominal 25–300 ft band (vertical datum ${d.source.datum}); verify on your sounder. From the publisher's interpretation of its survey; fish presence is unverified.`;
  const where = {year: known(survey.year), resolution: known(d.source.resolution, SIZE)}, datum = known(d.source.datum);
  const basisCopy = [kind === 'candidate' ? cp(sid(coarse ? 'basis.candidateCoarse' : 'basis.candidate'), {datum, ...where})
    : kind === 'search' ? cp(sid('basis.search'), {datum, ...where})
      : cp(sid('basis.interpreted'), {title: {id: sid(d.classifiedBedrock ? 'title.bedrock' : 'title.rugose')}, datum})];
  return {id, kind, reach, properties: p, geometry: feature.geometry, survey, basis, basisCopy, rights};
}

/** A coverage cell (tier 1 or more) of a screened reach, carrying the publication's credits; blank water stays blank. */
export function admitCell(feature: TileFeature, pub: Publication): SeafloorFeature | null {
  const p = feature.properties ?? {};
  if (typeof p.id !== 'string' || !p.id || typeof p.reach !== 'string' || !pub.screened.has(p.reach)) return null;
  if (!(Number(p.tier) >= 1) || !pub.rights.length) return null;
  const id = typeof p.source_id === 'string' && p.source_id ? p.source_id : 'unknown';
  return {id: `cell:${p.id}`, kind: 'cell', reach: p.reach, properties: p, geometry: feature.geometry,
    survey: {id, year: 'unknown'}, basis: cellBasis(id), basisCopy: cellBasisCopy(id), rights: pub.rights};
}

/** The publication's credits from its manifest, for the coverage cells. */
export function publicationRights(manifest: Pick<Manifest, 'source_attribution' | 'source_use_notice'>): SourceRight[] {
  const credits = Array.isArray(manifest.source_attribution) ? manifest.source_attribution : [];
  const notice = typeof manifest.source_use_notice === 'string' ? manifest.source_use_notice : '';
  if (!notice || !credits.length || credits.some(c => typeof c !== 'string' || !c)) return [];
  return credits.map(credit => ({id: 'publication', credit: credit as string, notice, policyURL: ''}));
}

export async function sha256(bytes: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** The habitat-screened reaches of the publication's own ledger, or null unless the ledger's bytes match `ledger_sha256`. */
export async function screenedReaches(id: string, manifest: Pick<Manifest, 'ledger_sha256'>, fetchFn: typeof fetch): Promise<Set<string> | null> {
  try {
    const response = await fetchFn(ledgerURL(id), {cache: 'no-store'});
    if (!response.ok || typeof manifest.ledger_sha256 !== 'string') return null;
    const bytes = await response.arrayBuffer();
    if (await sha256(bytes) !== manifest.ledger_sha256) return null;
    const ledger = JSON.parse(new TextDecoder().decode(bytes)) as {region?: unknown; reaches?: unknown};
    if (ledger.region !== id || !Array.isArray(ledger.reaches)) return null;
    return new Set(ledger.reaches.filter(r => r?.region === id && r?.status === SCREENED && typeof r.id === 'string').map(r => r.id as string));
  } catch { return null; }
}

const RANK: Readonly<Record<string, Tone>> = {A: 'strong', B: 'moderate', C: 'some', 3: 'strong', 2: 'moderate', 1: 'some'};
/** A feature's colour role: terrain grade or the fit key's value for candidates; a fixed role otherwise. */
export function toneOf(f: SeafloorFeature, view: string): Tone {
  if (f.kind !== 'candidate') return f.kind;
  const value = String(view === 'terrain' ? f.properties.terrain_grade : f.properties[view]);
  return Object.hasOwn(RANK, value) ? RANK[value]! : 'unknown';
}

/**
 * The habitat features the rail's grade filter keeps (#620): candidates by their terrain grade; unranked search and
 * interpreted areas only while every grade is shown, since an unranked area cannot claim A or B.
 */
export function gradeFiltered<F extends Pick<SeafloorFeature, 'kind' | 'properties'>>(features: readonly F[], filter: GradeFilter): F[] {
  return features.filter(f => filter === 'all' || f.kind === 'candidate' && gradeAllows(filter, f.properties.terrain_grade));
}

/** The publication's species-fit key for a target (`fit_lingcod`), or null for a target without one. */
export function fitKey(target: string | null, p: Profile): string | null {
  const group = coastSpecies(target, p);
  return group === 'all' ? null : `fit_${group.replace(/-/g, '_')}`;
}
const fitName = (key: string): string => key.slice(4).replace(/_/g, ' ');

export type SeafloorCollection = {type: 'FeatureCollection'; features: {type: 'Feature'; properties: {id: string; tone: Tone}; geometry: Geometry}[]};
export const EMPTY: SeafloorCollection = Object.freeze({type: 'FeatureCollection', features: []}) as SeafloorCollection;
export const collection = (features: readonly SeafloorFeature[], view: string): SeafloorCollection =>
  ({type: 'FeatureCollection', features: features.map(f => ({type: 'Feature', properties: {id: f.id, tone: toneOf(f, view)}, geometry: f.geometry}))});

/** The empty GeoJSON source the Chart style starts with. */
export const seafloorSource = () => ({type: 'geojson' as const, data: EMPTY});

/** The four layers, hidden until the publication admits something; the depth ramp ranks grade and fit (strongest brightest). */
export function seafloorLayers(p: Palette) {
  const color = ['match', ['get', 'tone'], 'strong', p.depth0, 'moderate', p.depth1, 'some', p.depth2, 'search', p.amber, 'interpreted', p.blue, p.mapLabel];
  const of = (tones: Tone[]) => ['in', ['get', 'tone'], ['literal', tones]];
  const layout = {visibility: 'none'};
  return [
    {id: SEAFLOOR_CELLS, type: 'fill', source: SEAFLOOR_SOURCE, filter: of(['cell']), layout, paint: {'fill-color': p.depth3, 'fill-opacity': 0.35}},
    {id: SEAFLOOR_FILL, type: 'fill', source: SEAFLOOR_SOURCE, filter: ['!', of(['cell'])], layout,
      paint: {'fill-color': color, 'fill-opacity': ['match', ['get', 'tone'], ['search', 'interpreted'], 0.12, 'unknown', 0.2, 0.5]}},
    {id: SEAFLOOR_LINE, type: 'line', source: SEAFLOOR_SOURCE, filter: of(['strong', 'moderate', 'some', 'unknown']), layout, paint: {'line-color': color, 'line-width': 1}},
    {id: SEAFLOOR_UNRANKED, type: 'line', source: SEAFLOOR_SOURCE, filter: of(['search', 'interpreted']), layout,
      paint: {'line-color': color, 'line-width': 1.5, 'line-dasharray': [3, 2]}},
  ];
}

/** The legend's key for a view, in v1's words (dist/seafloor-data.js GRADE_STYLE, FIT_STYLE). */
export function legendKey(view: 'terrain' | 'fit'): [Tone, string][] {
  const ranked: [Tone, string][] = view === 'terrain'
    ? [['strong', GRADE_STYLE.A.label], ['moderate', GRADE_STYLE.B.label], ['some', GRADE_STYLE.C.label]]
    : [['strong', FIT_STYLE[3].label], ['moderate', FIT_STYLE[2].label], ['some', FIT_STYLE[1].label], ['unknown', 'Fit unknown']];
  return [...ranked, ['search', 'Rough-bottom search area · unranked'], ['interpreted', 'Interpreted rock habitat · unranked'], ['cell', 'Surveyed 250 m cell']];
}

const SURVEY = /^(.*) \((\d{4}|unknown)\)$/;
/**
 * The legend's survey note, "4 surveys, 2006–2010" (#697): the drawn surveys counted with their year range,
 * since their ids are source file names. The ids stay in the basis popover (`surveyList`).
 */
export function surveySummary(surveys: readonly string[]): string {
  const parsed = surveys.map(s => s.match(SURVEY)), ids = new Set(parsed.map((m, i) => m ? m[1] : surveys[i]));
  const years = parsed.map(m => Number(m?.[2])).filter(Number.isFinite).sort((a, b) => a - b);
  const undated = parsed.some(m => !m || m[2] === 'unknown'), first = years[0], last = years.at(-1);
  const range = first === undefined ? '' : first === last ? `, ${first}` : `, ${first}–${last}`;
  return `${ids.size} ${ids.size === 1 ? 'survey' : 'surveys'}${range}${undated ? (range ? ', some undated' : ', undated') : ''}`;
}
/** Every drawn survey with its year, for the basis popover: "Surveys drawn: a (2010), b (2008)." */
export const surveyList = (surveys: readonly string[]): string => `Surveys drawn: ${surveys.join(', ')}.`;

/** Each distinct https policy page once: the link and its words. */
function termLinks(rights: readonly SourceRight[]): {terms: {href: string; label: string}[]; copyTerms: MarkCopyPart[][]} {
  const pages = rights.filter((r, i, all) => r.policyURL && all.findIndex(o => o.policyURL === r.policyURL) === i);
  return {
    terms: pages.map(r => ({href: r.policyURL, label: 'Publisher terms'})),
    copyTerms: pages.map(() => [cp(sid('terms'))]),
  };
}
/** The basis with the notice, as the card joins them; the notice is the publication's own text or the code default. Source credits are on the Sources page, not the card. */
const basisParts = (f: SeafloorFeature, notice: string | null): MarkCopyPart[] | undefined =>
  f.basisCopy && joinParts([f.basisCopy, notice === null ? [cp(sid('notice'))] : notice], ' ');

/** The mark card for a drawn feature: what it is, its nominal depth, its survey year and grid, and its basis. */
export function seafloorMark(f: SeafloorFeature, view: string): ChartMark {
  const d = habitatDetails(f.properties), fit = view === 'terrain' ? null : f.properties[view];
  const kind = f.kind === 'candidate'
    ? [`Terrain grade ${d.grade}`, view === 'terrain' ? '' : [1, 2, 3].includes(fit as number) ? `fits ${fitName(view)} habitat ${fit} of 3` : `${fitName(view)} fit unknown`].filter(Boolean).join(' · ')
    : f.kind === 'search' ? 'Rough-bottom search area · unranked' : 'Interpreted rock habitat · unranked';
  const supplied = typeof f.properties.planning_notice === 'string';
  const notice = supplied ? f.properties.planning_notice as string : NOTICE;
  // v1's "Publisher terms" (#488 dropped it): one link per distinct https page; no source name on the card (MAP-SOURCES-PAGE-1).
  const {terms, copyTerms} = termLinks(f.rights);
  const kindCopy = f.kind === 'candidate'
    ? joinParts([[cp(sid('kind.grade'), {grade: known(d.grade, 'mark.layer.unknownF')})], view === 'terrain' ? null
      : [1, 2, 3].includes(fit as number) ? [cp(sid('kind.fit'), {species: fitName(view), n: fit as number})] : [cp(sid('kind.fitUnknown'), {species: fitName(view)})]], ' · ')
    : [cp(sid(f.kind === 'search' ? 'kind.search' : 'kind.interpreted'))];
  const range = /^(.+) ft nominal$/.exec(d.depth)?.[1];
  const basis = basisParts(f, supplied ? notice : null);
  return {
    id: `seafloor:${f.id}`, name: f.kind === 'candidate' ? HABITAT_LABEL : d.title, kind, reading: d.depth,
    source: `Surveyed ${f.survey.year} · ${d.source.resolution} grid`,
    basis: [f.basis, notice].join(' '),
    ...(terms.length ? {terms, copyTerms} : {}),
    copy: {
      name: [cp(sid(d.classifiedBedrock ? 'title.bedrock' : d.classifiedArea ? 'title.rugose' : d.searchArea ? 'title.search' : 'title.candidate'))],
      kind: kindCopy,
      reading: [d.classifiedArea ? cp(sid('depth.band')) : range ? cp(sid('depth.range'), {range}) : cp(sid('depth.unknown'))],
      source: [cp(sid('source'), {year: known(f.survey.year), resolution: known(d.source.resolution, SIZE)})],
      ...(basis ? {basis} : {}),
    },
  };
}

/**
 * The mark card for a drawn coverage cell (#706): what it is and that the cell records neither
 * year nor vertical datum. Coverage only: no depth, grade or fit is read from it.
 */
export function cellMark(f: SeafloorFeature): ChartMark {
  const {terms, copyTerms} = termLinks(f.rights), basis = basisParts(f, null);
  return {
    id: `seafloor:${f.id}`, name: 'Surveyed 250 m cell', kind: 'Survey coverage · no habitat rank', reading: 'Depth not given for this cell',
    source: 'Year and vertical datum not recorded for this cell',
    basis: [f.basis, NOTICE].join(' '),
    ...(terms.length ? {terms, copyTerms} : {}),
    copy: {
      name: [cp(sid('cell.name'))], kind: [cp(sid('cell.kind'))], reading: [cp(sid('cell.reading'))],
      source: [cp(sid('cell.source'))],
      ...(basis ? {basis} : {}),
    },
  };
}

/** Whether (lon, lat) falls inside a MultiPolygon: even-odd over every ring, so holes stay out. */
export function insideGeometry(g: Geometry, lon: number, lat: number): boolean {
  let inside = false;
  for (const polygon of g.coordinates) for (const ring of polygon) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi = 0, yi = 0] = ring[i]!, [xj = 0, yj = 0] = ring[j]!;
      if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** The map's [west, south, east, north] for a north-up camera (`?view=` zoom, 256 px tiles) and a size in CSS pixels. */
export function viewBounds(c: Camera, width: number, height: number): [number, number, number, number] {
  const world = 256 * 2 ** c.zoom, s = Math.sin(c.latitude * Math.PI / 180);
  const x = (c.longitude + 180) / 360 * world, y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * world;
  const lon = (px: number) => px / world * 360 - 180, lat = (py: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * py / world))) * 180 / Math.PI;
  return [lon(x - width / 2), lat(y + height / 2), lon(x + width / 2), lat(y - height / 2)];
}

export type SeafloorStatus = 'off' | 'checking' | 'ready' | 'held' | 'updating' | 'expired' | 'unavailable';
export interface SeafloorState {
  readonly status: SeafloorStatus;
  readonly note: string;
  /** The view drawn and the target's fit name when the drawn candidates carry it ("lingcod"). */
  readonly view: 'terrain' | 'fit';
  readonly fit: string | null;
  /** Depth surveys of the drawn features with their years ("csumb-scc-block11-2m-native (2010)"). */
  readonly surveys: readonly string[];
  readonly credits: readonly string[];
  readonly drawn: number;
}
const OFF: SeafloorState = Object.freeze({status: 'off', note: '', view: 'terrain', fit: null, surveys: [], credits: [], drawn: 0});
export const seafloorState = signal<SeafloorState>(OFF);
/** The region whose seafloor gate last said "no publication" (not a fetch failure). Kept while the layer is off (a preset
 * or profile that drops Seafloor type does not make the region publish one); cleared when that region's gate answers
 * anything else (ready or transient), so new uncertainty fails open. */
export const seafloorAbsent = signal<string | null>(null);
/** The current region has no seafloor publication at all: the menu shows Seafloor type as not published, and the depth
 * colours are not dimmed for a layer that cannot draw. Another region fails open. */
export const seafloorUnpublished = computed(() => seafloorAbsent.value !== null && seafloorAbsent.value === region.value);
/** The region whose seafloor gate last said its publication is held for screening review: nothing draws, so the menu shows
 * Seafloor type as held (not pressed) and the depth colours are not dimmed. Kept and cleared exactly like `seafloorAbsent`. */
export const seafloorHeldFor = signal<string | null>(null);
export const seafloorHeld = computed(() => seafloorHeldFor.value !== null && seafloorHeldFor.value === region.value);
/** R4-SC-09-F1c: true while the drawn seafloor is a rough-first archive's rough layer and its full detail has not drawn (the stage labels it). */
export const seafloorRough = signal(false);
/** Whether a manifest publishes a rough-first archive whose rough layer this layer can read first (src/skippercast/seafloor/rough_first.py). */
export function roughFirst(manifest: Pick<Manifest, 'rough_first'> | null | undefined): boolean {
  const r = manifest?.rough_first as {maxzoom?: unknown; detail_minzoom?: unknown} | null | undefined;
  return !!r && typeof r === 'object' && typeof r.maxzoom === 'number' && r.maxzoom >= ROUGH_ZOOM && r.maxzoom < TILE_ZOOM
    && r.detail_minzoom === TILE_ZOOM;
}
/** Whether a feature's outline reaches into a [west, south, east, north] box (its coordinates' extent). */
function touches(f: TileFeature, [w = 0, s = 0, e = 0, n = 0]: readonly number[]): boolean {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const polygon of f.geometry.coordinates) for (const ring of polygon) for (const [x = 0, y = 0] of ring) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  return x1 >= w && x0 <= e && y1 >= s && y0 <= n;
}
/** Terrain grade or the target's species fit; species fit draws only where the publication carries it. */
export const seafloorView = signal<'terrain' | 'fit'>('fit');

export interface ArchiveHeader {readonly minLon: number; readonly minLat: number; readonly maxLon: number; readonly maxLat: number; readonly maxZoom: number}
export interface ArchiveReader {getHeader(): Promise<ArchiveHeader>; getZxy(z: number, x: number, y: number): Promise<{data: ArrayBuffer} | undefined>}
export interface SeafloorEngine {setVisible(layerId: string, visible: boolean): void; setData(sourceId: string, data: SeafloorCollection): void}
export interface SeafloorOptions {
  engine: SeafloorEngine;
  /** SCB-12: a reactive startup-only gate; publication checks still run unchanged when released. */
  startReady?: () => boolean;
  /** A PMTiles reader for the archive's absolute URL. */
  open(url: string): ArchiveReader;
  /** The Chart's size in CSS pixels. */
  size(): {width: number; height: number};
  fetchFn?: typeof fetch;
  page?: () => string;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  /** Called whenever drawn features leave the map, so a card showing one can close. */
  onHide?: () => void;
}
/** The manifest fields this layer reads (docs/seafloor.md "URLs and layers"). */
export interface Manifest {
  readonly region: string; readonly archive_sha256: string; readonly expires_at: string;
  readonly ledger_sha256?: unknown; readonly source_attribution?: unknown; readonly source_use_notice?: unknown;
  /** R4-SC-09-F1c: present when the archive is rough-first (`{maxzoom: 11, detail_minzoom: 12}`). */
  readonly rough_first?: unknown;
}
type Gate = {state: string; reason: string; published?: boolean; manifest?: Manifest};
type Tile = {habitat: TileFeature[]; cells: TileFeature[]};

export function createSeafloor(o: SeafloorOptions): {mark(id: string): ChartMark | null; cellAt(at: {lon: number; lat: number}): ChartMark | null; destroy(): void} {
  const {engine, fetchFn = (...a) => fetch(...a), page = () => location.href, now = Date.now} = o;
  const setTimer = o.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms) as unknown as {unref?: () => void}; t.unref?.(); return t; });
  const clearTimer = o.clearTimer ?? (t => clearTimeout(t as ReturnType<typeof setTimeout>));
  let state: SeafloorStatus = 'off', enabling = 0, loading = 0, attempt = 0, timer: unknown = null, alive = true, shown = false;
  let manifest: Gate['manifest'] | null = null, pub: Publication | null = null, archive: ArchiveReader | null = null, header: ArchiveHeader | null = null;
  // `drawn` holds the selectable features; `filled` says whether the source holds anything, cells included.
  // `cells` holds the drawn coverage cells, read only by a click that picks nothing else (#706).
  let archiveKey = '', drawn = new Map<string, SeafloorFeature>(), cells: SeafloorFeature[] = [], view = 'terrain', filled = false, marked = false;
  // R4-SC-09-F1c: whether this archive's TILE_ZOOM detail has drawn; until then a rough-first archive draws its rough layer first.
  let detailed = false, markedDetail = false;
  const tiles = new Map<string, Promise<Tile>>();
  // R4-SC-09: the tile ranges in flight and those waiting for a slot.
  let active = 0;
  const waiting: {key: string; rank: number; start: () => void}[] = [];
  const publish = (s: Partial<SeafloorState>) => { seafloorState.value = {...OFF, ...s}; };
  const cancel = () => { if (timer !== null) clearTimer(timer); timer = null; };
  const schedule = (ms: number) => { cancel(); timer = setTimer(() => { timer = null; void enable(true); }, ms); };
  function hide(): void {
    if (shown) for (const id of SEAFLOOR_LAYERS) engine.setVisible(id, false);
    if (shown || filled) { engine.setData(SEAFLOOR_SOURCE, EMPTY); o.onHide?.(); }
    shown = false; filled = false; drawn = new Map(); cells = []; detailed = false; seafloorRough.value = false;
  }
  function drop(): void { archive = null; header = null; archiveKey = ''; tiles.clear(); detailed = false; }
  function fail(status: SeafloorStatus, reason: string, retry: boolean): void {
    state = status; drop(); hide();
    const delay = retry ? RETRY_DELAYS[attempt++] : undefined;
    if (delay !== undefined) schedule(delay);
    publish({status, note: delay !== undefined ? `${reason} · retrying in ${delay / 1000}s` : retry ? `${reason} · toggle layer to retry` : reason});
  }
  /** v1's currentPublication: past `expires_at`, hide everything before any refresh. */
  function current(): boolean {
    if (state !== 'ready' || !manifest) return false;
    if (Date.parse(manifest.expires_at) > now()) return true;
    state = 'expired'; ++loading; drop(); hide();
    publish({status: 'expired', note: EXPIRED});
    return false;
  }

  async function enable(retry = false): Promise<void> {
    if (!alive) return;
    cancel();
    const request = ++enabling; ++loading;
    // A pending refresh must never leave an old publication visible (v1, #395).
    state = 'checking'; hide();
    const id = region.peek();
    if (!on.peek() || !id) { state = 'off'; publish(OFF); return; }
    if (!retry) attempt = 0;
    publish({status: 'checking', note: 'Checking seafloor publication…'});
    if (o.startReady && !o.startReady()) return;
    const gate = await loadManifest(id, fetchFn, now()) as Gate;
    if (request !== enabling) return;
    if (gate.published === false) seafloorAbsent.value = id;
    else if (seafloorAbsent.peek() === id) seafloorAbsent.value = null;
    if (gate.published !== false && gate.state === 'held') seafloorHeldFor.value = id;
    else if (seafloorHeldFor.peek() === id) seafloorHeldFor.value = null;
    if (gate.state !== 'ready' || !gate.manifest) {
      if (gate.published === false) fail('unavailable', NO_PUBLICATION, false);
      else fail(gate.state as SeafloorStatus, gate.reason, RETRY_STATES.has(gate.state));
      return;
    }
    const screened = await screenedReaches(id, gate.manifest, fetchFn);
    if (request !== enabling) return;
    if (!screened) { fail('unavailable', INCOMPLETE, true); return; }
    const key = `${id}:${gate.manifest.archive_sha256}`;
    if (key !== archiveKey) drop();
    manifest = gate.manifest;
    pub = {screened, rights: publicationRights(manifest)};
    let head: ArchiveHeader;
    try {
      archive ??= o.open(new URL(archiveURL(id), page()).href);
      archiveKey = key;
      // Read into a local: a header from a request that was superseded while it was in flight must not touch `header`.
      head = await archive.getHeader();
    } catch {
      if (request === enabling) fail('unavailable', 'Seafloor layer unavailable · try again later', false);
      return;
    }
    if (request !== enabling) return;
    header = head;
    attempt = 0; state = 'ready';
    if (!current()) return;
    schedule(Math.min(Date.parse(manifest.expires_at) - now(), MAX_DELAY));
    if (!shown) { for (const layer of SEAFLOOR_LAYERS) engine.setVisible(layer, true); shown = true; }
    await draw();
  }

  async function draw(): Promise<void> {
    // Even a view that cannot draw supersedes pending renders; their tiles can still be cached.
    const token = ++loading;
    if (!alive || state !== 'ready' || !current() || shownPresentation.peek() !== 'chart') return;
    const at = camera.peek(), head = header, reader = archive, admit = pub;
    if (!at || !head || !reader || !admit) return;
    const ready = (note: string, more: Partial<SeafloorState> = {}) => publish({status: 'ready', note, ...more});
    const clear = (note: string) => { seafloorRough.value = false; if (filled) { engine.setData(SEAFLOOR_SOURCE, EMPTY); filled = false; drawn = new Map(); cells = []; o.onHide?.(); } ready(note); };
    // v1's status lines (dist/seafloor-layer.js before FE-61), with v2's "candidates": the counts, and the caveat in view.
    // The candidate count is the publisher's per-status habitat_counts.habitat; layers.habitat also counts unranked areas.
    const m = manifest as {habitat_counts?: {habitat?: number}; reach_inputs?: Record<string, unknown>} | null;
    const reaches = Object.keys(m?.reach_inputs ?? {}).length;
    const screenedCount = m?.habitat_counts?.habitat;
    if (at.zoom < MIN_VIEW_ZOOM) return clear(['Zoom in to see seafloor candidates',
      Number.isFinite(screenedCount) && reaches ? `${screenedCount} screened candidates across ${reaches} published reach inputs` : ''].filter(Boolean).join(' · '));
    const {width, height} = o.size();
    const [w, s, e, n] = viewBounds(at, width, height);
    const box: [number, number, number, number] = [Math.max(w, head.minLon), Math.max(s, head.minLat), Math.min(e, head.maxLon), Math.min(n, head.maxLat)];
    if (box[0] >= box[2] || box[1] >= box[3]) return clear('No published seafloor survey in this view · the rest of the coast is not assessed');
    const wanted = tilesForBounds(box, Math.min(TILE_ZOOM, head.maxZoom)) as [number, number, number][];
    if (wanted.length > MAX_TILES) return clear('Zoom in to load seafloor candidates');
    // R4-SC-09: this view's ranges outrank any older view's still waiting, and the centre's go first (asked in that
    // order; read back in tilesForBounds' order, so the drawn features are the same as before).
    // R4-SC-09-F1c: until this archive's detail has drawn once, a rough-first archive's rough tiles for the view are
    // asked first and outrank the detail ones; they draw, labelled, while the detail loads, and the detail replaces them.
    const base = token * (2 * MAX_TILES + 1);
    const roughWanted = !detailed && roughFirst(manifest) && head.maxZoom >= TILE_ZOOM
      ? tilesForBounds(box, ROUGH_ZOOM) as [number, number, number][] : [];
    const roughParts = roughWanted.length && roughWanted.length <= MAX_TILES
      ? Promise.all(roughWanted.map((t, i) => tile(reader, t[0], t[1], t[2], base + 2 * MAX_TILES - i))) : null;
    const zw = Math.min(TILE_ZOOM, head.maxZoom), span = 2 ** zw, lat = ((box[1] + box[3]) / 2) * Math.PI / 180;
    const tx = ((box[0] + box[2]) / 2 + 180) / 360 * span, ty = (1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2 * span;
    const asked = new Map<[number, number, number], Promise<Tile>>();
    [...wanted].sort((a, b) => Math.hypot(a[1] + 0.5 - tx, a[2] + 0.5 - ty) - Math.hypot(b[1] + 0.5 - tx, b[2] + 0.5 - ty))
      .forEach((t, i) => asked.set(t, tile(reader, t[0], t[1], t[2], base + MAX_TILES - i)));
    const full = Promise.all(wanted.map(t => asked.get(t)!));
    let roughDrawn = false;
    if (roughParts) {
      let fullDone = false;
      full.then(() => { fullDone = true; }, () => { /* read below */ });
      let rough: Tile[] | null = null;
      try { rough = await roughParts; } catch { rough = null; /* no rough view; the detail still loads */ }
      if (token !== loading || !current()) return;
      if (rough && !fullDone) {
        // Only the outlines that reach into the view, so the counts stay "in view"; rough tiles carry no cells.
        render(rough.map(t => ({habitat: t.habitat.filter(f => touches(f, box)), cells: []})), true);
        roughDrawn = true;
      }
    }
    let parts: Tile[];
    try {
      parts = await full;
    } catch {
      if (token !== loading) return;
      // A failed detail read leaves the rough view and its label up; say the detail did not load.
      if (roughDrawn) publish({...seafloorState.peek(), note: `${seafloorState.peek().note} · full detail could not load · try again`});
      else ready('Seafloor candidates could not load · try again');
      return;
    }
    if (token !== loading || !current()) return;
    render(parts, false);
  }

  /** Draw one view's tiles: the rough layer of a rough-first archive (`rough`), or the TILE_ZOOM detail. */
  function render(parts: Tile[], rough: boolean): void {
    const admit = pub!;
    const m = manifest as {reach_inputs?: Record<string, unknown>} | null;
    const reaches = Object.keys(m?.reach_inputs ?? {}).length;
    const p = profile.peek(), limit = depthLimitFt(p);
    const admitted = (dedupeById(parts.flatMap(t => t.habitat)) as TileFeature[]).map(f => admitHabitat(f, admit)).filter(f => f !== null);
    const inDepth = admitted.filter(f => withinDepth(p, Number.isFinite(f.properties.depth_min_ft) ? f.properties.depth_min_ft as number : null));
    const g = grade.peek(), habitat = gradeFiltered(inDepth, g);
    const admittedCells = (dedupeById(parts.flatMap(t => t.cells)) as TileFeature[]).map(f => admitCell(f, admit)).filter(f => f !== null);
    const key = fitKey(species.peek(), p), fit = key && habitat.some(f => f.kind === 'candidate' && Object.hasOwn(f.properties, key)) ? key : null;
    view = seafloorView.peek() === 'fit' && fit ? fit : 'terrain';
    drawn = new Map(habitat.map(f => [f.id, f])); cells = admittedCells;
    engine.setData(SEAFLOOR_SOURCE, collection([...cells, ...habitat], view));
    filled = cells.length + habitat.length > 0;
    seafloorRough.value = rough;
    if (!rough) detailed = true;
    // R4-SC-09: when the first view's seafloor is handed to the map (the speed runs read it beside the Chart's first idle).
    if (!marked) { marked = true; try { performance.mark('skippercast-seafloor-drawn'); } catch { /* no timing API */ } }
    // R4-SC-09-F1c: when the first view's full detail is handed to the map, after a rough view or without one.
    if (!rough && !markedDetail) { markedDetail = true; try { performance.mark('skippercast-seafloor-detail'); } catch { /* no timing API */ } }
    const ranked = habitat.filter(f => f.kind === 'candidate').length, deeper = admitted.length - inDepth.length, graded = inDepth.length - habitat.length;
    const search = habitat.filter(f => f.kind === 'search').length, interpreted = habitat.filter(f => f.kind === 'interpreted').length;
    const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
    publish({status: 'ready', note: [rough ? 'Rough outlines; full detail loading' : '', `${plural(ranked, 'candidate')} in view`,
      search ? plural(search, 'unranked search area') : '',
      interpreted ? plural(interpreted, 'unranked interpreted area') : '', 'unverified; nominal depth',
      deeper ? `${deeper} deeper than the ${PROFILE_TABLE[p].label} limit (${limit} ft nominal) left out` : '',
      graded ? `${graded} below grade ${g === 'a' ? 'A' : 'B'} or unranked left out` : '',
      reaches ? `${reaches} published reach inputs in this region` : ''].filter(Boolean).join(' · '),
      view: view === 'terrain' ? 'terrain' : 'fit', fit: fit ? fitName(fit) : null, drawn: habitat.length + cells.length,
      surveys: [...new Set(habitat.map(f => `${f.survey.id} (${f.survey.year})`))].sort(),
      credits: [...new Set([...habitat, ...cells].flatMap(f => f.rights.map(r => r.credit)))],
    });
  }

  function tile(reader: ArchiveReader, z: number, x: number, y: number, rank = 0): Promise<Tile> {
    const key = `${z}/${x}/${y}`;
    let pending = tiles.get(key);
    if (pending) { const queued = waiting.find(w => w.key === key); if (queued && queued.rank < rank) queued.rank = rank; }
    else {
      pending = slot(key, rank).then(() => {
        if (!alive) throw new Error('Seafloor layer destroyed');
        return reader.getZxy(z, x, y);
      }).finally(release).then(t => {
        if (!t) return {habitat: [], cells: []};
        const decoded = decodeTile(new Uint8Array(t.data));
        return {habitat: tileFeatures(decoded, 'habitat', z, x, y) as TileFeature[], cells: tileFeatures(decoded, 'cells', z, x, y) as TileFeature[]};
      });
      const mine = pending;
      mine.catch(() => { if (tiles.get(key) === mine) tiles.delete(key); });
      tiles.set(key, mine);
    }
    return pending;
  }
  /**
   * R4-SC-09: at most TILE_PARALLEL tile ranges in flight, so the first view's seafloor (one 609 KB Morro Bay tile among
   * nine) does not crowd the map's own base tiles off a slow link. A waiting range with the higher rank goes first: the
   * latest view's ranges before an older view's, and nearer the view's centre before farther.
   */
  function slot(key: string, rank: number): Promise<void> {
    if (active < TILE_PARALLEL) { active++; return Promise.resolve(); }
    return new Promise(start => { waiting.push({key, rank, start}); });
  }
  function release(): void {
    if (!waiting.length) { active--; return; }
    let best = 0;
    for (let i = 1; i < waiting.length; i++) if (waiting[i]!.rank > waiting[best]!.rank) best = i;
    waiting.splice(best, 1)[0]!.start();
  }

  const on = computed(() => layers.value.includes('seafloor'));
  const disposers = [
    effect(() => { on.value; region.value; o.startReady?.(); untracked(() => void enable()); }),
    effect(() => { camera.value; shownPresentation.value; profile.value; ownSpearDepthFt.value; species.value; grade.value; seafloorView.value; untracked(() => void draw()); }),
  ];
  // Re-judged at the click: an expired publication or another presentation reads nothing.
  const canRead = () => current() && shownPresentation.peek() === 'chart';
  return {
    mark(id) {
      if (!canRead()) return null;
      const f = drawn.get(id);
      return f ? seafloorMark(f, view) : null;
    },
    cellAt(at) {
      if (!canRead()) return null;
      const f = cells.find(c => insideGeometry(c.geometry, at.lon, at.lat));
      return f ? cellMark(f) : null;
    },
    destroy() {
      if (!alive) return;
      alive = false; ++enabling; ++loading; cancel();
      for (const dispose of disposers) dispose();
      drop(); drawn = new Map(); cells = []; seafloorState.value = OFF; seafloorRough.value = false;
    },
  };
}
