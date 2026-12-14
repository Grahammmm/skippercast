// The Chart side files the loaded region publishes (region.json `chart_files`, RF0835-2), so the
// land-water index, the poster and the offline pack skip a file the region does not publish
// (Cambria: no 404). Anything unknown fails open: before region.json loads, for another region,
// or when the key is absent or malformed, every file is still requested. App.tsx publishes it;
// RF0850-2: on a region change App.tsx first marks the list pending, and the Chart's coastline and
// contours wait for it (chartFilesPending) rather than ask; a failed region.json read fails open.
// This module imports nothing from the app, so leaf modules avoid an import cycle.
// Erasable syntax only: Node tests import it.
import {effect, signal} from '@preact/signals';

/** The published list for the region whose region.json last loaded; `files` is null when unknown.
 * `pending` (RF0850-2): App.tsx is loading this region's region.json, so its list is not known yet. */
export const publishedChartFiles = signal<Readonly<ChartOffer & {region: string; pending?: boolean}> | null>(null);

export const REFERENCE_FILES = ['depth-reference.geojson', 'depth-reference-overview.geojson'] as const;
const PINS = ['generation', 'previous_generation', 'metre', 'metre_overview', 'feet', 'feet_overview'] as const;
export type ContourPins = Readonly<Record<typeof PINS[number], string>>;
export type ContourReference = ContourPins | 'invalid';

export function sameContourPins(a: ContourPins, b: ContourPins): boolean {
  return PINS.every(key => a[key] === b[key]);
}

/** An older region has no reference. A partial declaration must never select a chart by style alone. */
export function contourReferenceOf(raw: unknown, files: readonly string[] | null): ContourReference | undefined {
  if (raw === undefined && !files?.some(name => REFERENCE_FILES.some(f => name === f))) return undefined;
  if (!files || ![...REFERENCE_FILES, 'depth-contours.geojson', 'depth-contours-overview.geojson'].every(f => files.includes(f))
    || !raw || typeof raw !== 'object' || Object.keys(raw).length !== PINS.length) return 'invalid';
  const pins = raw as ContourPins;
  if (!PINS.every(key => Object.hasOwn(pins, key) && typeof pins[key] === 'string' && /^[0-9a-f]{64}$/.test(pins[key]))
    || new Set(PINS.map(k => pins[k])).size !== PINS.length) return 'invalid';
  return Object.freeze({...pins});
}

/** RF0850-2: true while `region`'s region.json is loading. It reads the signal, so an effect that asks
 * runs again once the list is published (or the load fails, and every file fails open). */
export function chartFilesPending(region: string): boolean {
  const published = publishedChartFiles.value;
  return published?.region === region && published.pending === true;
}

/** Only the current visit can read these forms from its own committed pack.
 * captureChartOffer deliberately omits the reader from the next save. */
export type SavedChart = {readonly pins: ContourPins; readonly rollback: boolean; read(leaf: string): Promise<Response | undefined>};
export type ChartOffer = {files: readonly string[] | null; reference?: ContourReference; saved?: SavedChart};

/**
 * Capture a ready list and its pins before the first await or wait once for `id`'s Chart metadata when it is pending as a save begins: resolves a frozen copy of the settled list (null: it named
 * none, fail open). Another region or a null replacement, or an abort (its own reason), rejects, so a superseded save is abandoned, never revived.
 */
export async function captureChartOffer(id: string, signal: AbortSignal): Promise<ChartOffer> {
  const snapshot = ({files, reference}: ChartOffer) => ({
    files: Array.isArray(files) ? Object.freeze([...files]) : null, reference,
  });
  const start = publishedChartFiles.peek();
  if (start?.region !== id) return {files: null};
  if (!start.pending) return snapshot(start);
  return new Promise((resolve, reject) => {
    let done = false, stop: (() => void) | undefined;
    const end = (settle: () => void): void => { if (done) return; done = true; signal.removeEventListener('abort', onAbort); stop?.(); settle(); };
    const onAbort = (): void => end(() => reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError')));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, {once: true});
    stop = effect(() => {
      const published = publishedChartFiles.value;
      if (done || published?.region === id && published.pending === true) return;
      end(() => published?.region === id ? resolve(snapshot(published)) : reject(new DOMException('The region changed while its files were pending', 'AbortError')));
    });
    if (done) stop();
  });
}

// Match the chart_files enum in schemas/region.schema.json.
export const CHART_FILE_NAMES: readonly string[] = Object.freeze([
  'depth-contours-overview.geojson',
  'depth-contours.geojson',
  ...REFERENCE_FILES,
  'land-water-lines.json',
  'land-water.json',
  'poster.svg',
  'shoreline-overview.geojson',
  'shoreline.geojson',
]);

/** A frozen copy of a valid manifest list, or null if the whole list is unknown. */
export function chartFilesOf(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw)) return null;
  const names = new Set<string>();
  for (const name of raw) {
    if (typeof name !== 'string' || !CHART_FILE_NAMES.includes(name) || names.has(name)) return null;
    names.add(name);
  }
  return Object.freeze([...names]);
}

/** Terrain-only regions (Monterey, Santa Cruz): false only when `region`'s published list is known and names
 * neither contour file, so the menu shows Depth lines as not published. Reads the signal: a view re-renders when
 * the list arrives. Unknown, pending or another region's list fails open (true). */
export function contoursPublished(region: string | null): boolean {
  const published = publishedChartFiles.value;
  return !(region && published?.region === region && !published.pending && Array.isArray(published.files)
    && !published.files.includes('depth-contours.geojson') && !published.files.includes('depth-contours-overview.geojson'));
}

/** False only when `region`'s published list is known and lacks `name`; true otherwise (fail open). */
export function chartFileListed(region: string, name: string): boolean {
  const published = publishedChartFiles.peek();
  return !(published?.region === region && Array.isArray(published.files) && !published.files.includes(name));
}
