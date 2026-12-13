// Optional chart retained from the immediately preceding reviewed release.
// A style digest can be shared by two generations and both depth units.
import {chartFilesOf, contourReferenceOf, sameContourPins, type ContourPins} from '../chart-files.ts';
import type {Engine} from './engine.ts';
import {reliefLook, resolveRelief} from './relief-data.ts';

const record = (o: unknown): o is Record<string, unknown> => !!o && typeof o === 'object' && !Array.isArray(o);
const clear = (o: unknown): o is Record<string, unknown> => record(o) && !('publication_held' in o);

/** Both file forms are bound to exact published bytes. Check the response after HTTP decoding. */
export async function pinnedContours(response: Response, pins: ContourPins, overview: boolean, role: boolean | 'primary'): Promise<unknown> {
  if (!response.ok) return null;
  const raw = await response.arrayBuffer();
  if (!raw.byteLength || raw.byteLength > (overview ? 300000 : 3000000)) return null;
  const sum = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)),
    n => n.toString(16).padStart(2, '0')).join('');
  // At the primary URL the exact previous bytes can signal rollback. A
  // fresh region listing and that chart's own pointer are still required.
  const prior = overview ? pins.feet_overview : pins.feet;
  const feet = role === 'primary' ? sum === prior : role;
  if (sum !== (feet ? prior : overview ? pins.metre_overview : pins.metre)) return null;
  const body: unknown = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(raw));
  if (!clear(body) || !clear(body.provenance) || !Array.isArray(body.features) ||
      !body.features.every(f => clear(f) && clear(f.properties) &&
        !((feet ? 'depth_m' : 'depth_ft') in f.properties))) return null;
  return body.provenance.set === (feet ? 'ft-v3' : 'm-v1') ? body : null;
}

/** When the first zoom contradicts the open tab, read the region list.
 * Reload once if the complete old listing is still in place. Neither a
 * partial list nor an unrelated replacement qualifies for a retry. */
export async function refreshedCharts(id: string, fetchFn: typeof fetch, page: string, rollback?: ContourPins) {
  async function read(cache: RequestCache) {
    const response = await fetchFn(new URL(`regions/${encodeURIComponent(id)}/region.json`, page).href,
      {cache, signal: AbortSignal.timeout(20000)});
    if (response.status === 429 || response.status >= 500) throw new Error('Chart list temporarily unavailable');
    const config = response.ok ? await response.json() : null;
    const files = chartFilesOf(config?.chart_files);
    if (!clear(config) || config.id !== id || !files?.includes('depth-contours.geojson') || !files.includes('depth-contours-overview.geojson'))
      return 'invalid' as const;
    return contourReferenceOf(config.contour_reference, files) ?? null;
  }
  const first = await read('no-cache');
  if (first === 'invalid') return first;
  const stale = rollback ? first && sameContourPins(rollback, first) : first === null;
  return stale ? read('reload') : first;
}

/** The usual per-feature checks and age limit still apply to each form. */
export function currentPair(id: string, ptr: unknown, pins: ContourPins, doc: unknown): boolean {
  if (!clear(ptr) || ptr.schema !== 'sc-relief-pointer/1' || ptr.status !== 'reviewed'
    || ptr.generation !== pins.generation || !clear(ptr.previous) || ptr.previous.generation !== pins.previous_generation
    || !record(ptr.style) || !record(ptr.previous.style) || ptr.style.contours !== ptr.previous.style.contours
    || reliefLook(ptr) === null || reliefLook(ptr.previous) === null) return false;
  return pointerSources(id, ptr, doc);
}

/** An earlier release may predate a new survey. Its identity and public
 * rights permit checking again, never displaying a file on their own. */
export function reviewedRelease(id: string, ptr: unknown): ptr is Record<string, unknown> {
  return clear(ptr) && ptr.schema === 'sc-relief-pointer/1' && ptr.status === 'reviewed'
    && reliefLook(ptr) !== null && resolveRelief(id, ptr).status === 'ready';
}

export function previousRelease(id: string, ptr: unknown, pins: ContourPins): boolean {
  return reviewedRelease(id, ptr) && ptr.generation === pins.previous_generation;
}

/** On rollback the two old files move back to the primary URLs. Their own
 * reviewed pointer, not the new pointer with the same style, is required. */
export function previousChart(id: string, ptr: unknown, pins: ContourPins, doc: unknown): boolean {
  return previousRelease(id, ptr, pins) && pointerSources(id, ptr, doc);
}

/** A pre-chart list cannot retire a later chart. On a first save of an
 * unpaired chart there is no generation pin, so still require real lineage. */
export function chartWithdrawn(id: string, ptr: unknown, expected?: string): boolean {
  return clear(ptr) && ptr.schema === 'sc-relief-pointer/1' && ptr.status === 'reviewed'
    && typeof ptr.generation === 'string' && /^[a-f0-9]{64}$/.test(ptr.generation)
    && clear(ptr.previous) && typeof ptr.previous.generation === 'string' && /^[a-f0-9]{64}$/.test(ptr.previous.generation)
    && ptr.generation !== ptr.previous.generation && (expected === undefined || ptr.previous.generation === expected)
    && record(ptr.previous.style) && ptr.previous.style.contours !== null && reliefLook(ptr.previous) !== null
    && record(ptr.style) && ptr.style.contours === null && reliefLook(ptr) !== null
    && resolveRelief(id, ptr).status === 'ready';
}

export function pointerSources(id: string, ptr: unknown, doc: unknown): boolean {
  if (!clear(ptr) || ptr.schema !== 'sc-relief-pointer/1' || ptr.status !== 'reviewed'
    || !clear(doc) || !clear(doc.provenance)) return false;
  const checked = resolveRelief(id, ptr);
  if (checked.status !== 'ready') return false;
  const sources = new Set(checked.archive.sources.map(s => s.id));
  return [doc.provenance.sources, doc.provenance.sources_omitted].every(rows => Array.isArray(rows)
    && rows.every(row => clear(row) && typeof row.source_id === 'string' && sources.has(row.source_id)));
}

type Rect = [[number, number], [number, number]];
const covers = '.app-top, .app-sheet, .ui-sheet, .app-dock, .app-rail';

function contains(outer: Rect, [[l, t], [r, b]]: Rect): boolean {
  return outer[0][0] <= l && outer[0][1] <= t && outer[1][0] >= r && outer[1][1] >= b;
}

/** Keep the real camera, including the padding set before the sheet was raised. */
export function chartOpening(host: HTMLElement): Rect | null {
  const rect = host.getBoundingClientRect(), doc = host.ownerDocument;
  let t = Math.max(0, rect.top), b = Math.min(doc.documentElement.clientHeight, rect.bottom);
  let l = Math.max(0, rect.left), r = Math.min(doc.documentElement.clientWidth, rect.right);
  for (const el of doc.querySelectorAll(covers)) {
    const c = el.getBoundingClientRect();
    if (!c.width || !c.height || c.left >= rect.right || c.right <= rect.left || c.bottom <= rect.top || c.top >= rect.bottom) continue;
    if (Math.min(c.right, rect.right) - Math.max(c.left, rect.left) >= rect.width / 2) {
      if (el.matches('.app-top')) t = Math.max(t, c.bottom);
      else if (el.matches('.app-sheet, .ui-sheet')) b = Math.min(b, c.top);
    } else if (c.height >= rect.height / 2) {
      if (c.left <= rect.left) l = Math.max(l, c.right);
      else if (c.right >= rect.right) r = Math.min(r, c.left);
    }
  }
  // Query only complete, exposed CSS pixels. A half-covered row can intersect
  // a stroke that leaves no ink in the first fully visible row.
  const x = Math.ceil(l - rect.left), y = Math.ceil(t - rect.top);
  const end = Math.floor(r - rect.left), bottom = Math.floor(b - rect.top);
  return end > x && bottom > y ? [[x, y], [end, bottom]] : null;
}

/** Check actual index and minor line layers at idle. Never count the wide, transparent pick layer,
 * survey edges, labels or ink under the sheet. Try metres again for a new camera or newly exposed water.
 * On phones, once metres settle, prepare the matching prior form before Layers can cover those lines.
 * Elsewhere wait for a miss. Retain a valid result per form. Switching changes the data
 * source and causes another idle. A miss in both forms restores metres and stops there. */
export function watchReference<T>(engine: Engine, host: HTMLElement, ink: readonly string[],
  read: (prepare: boolean) => Promise<T | null>, choose: (reference: T | null) => void, current: (data: T) => boolean,
  now: () => number, backoff: number, attempt: {retryAt: number; prepared?: boolean}) {
  const {view} = engine;
  let closed = false, moving = false, reading = false, settled = false;
  let wake: ReturnType<typeof setTimeout> | undefined;
  let cache: T | null = null, attempted = false, missedArea: Rect | null = null, last = '';
  function restore() {
    if (missedArea) { missedArea = null; choose(null); }
  }
  function measure() {
    if (closed || moving || !settled || view.busy()) return;
    const area = chartOpening(host);
    const key = JSON.stringify(area);
    if (key !== last) {
      last = key;
      // A transition can end before the sheet finishes moving. If metres
      // missed the larger opening, they cannot gain ink inside a subset of it.
      // Still check the feet strokes and their expiry in the smaller opening.
      if (!missedArea || !area || !contains(missedArea, area)) {
        attempted = false;
        if (missedArea) { restore(); return; }
      }
    }
    if (!area) return;
    // MapLibre can return an edge contact without painting even one full row.
    // Require the new chart to reach the centres of exposed CSS pixels. Keep
    // the existing chart's full opening, including its antialiased edges.
    const [[x, y], [r, b]] = area;
    const query: Rect = missedArea ? area : [[x + .5, y + .5], [r - .5, b - .5]];
    const drawn = ink.some(layer => engine.rendered(layer, query) > 0);
    if (missedArea) {
      if (!drawn || !cache || !current(cache)) restore();
      return;
    }
    if (reading || attempted) return;
    // Losing service between the first settled phone view and raising Layers
    // must not require a new download. Never draw on the basis of this hint.
    // Only a real miss can retry a dropped read or select the checked chart.
    const prepare = drawn && !cache && !attempt.prepared && !attempt.retryAt && !!doc.querySelector('.app-sheet[data-detent="peek"]');
    if (drawn && !prepare) return;
    if (cache && current(cache)) {
      attempted = true; missedArea = area; choose(cache);
    } else if (!cache && Number.isFinite(attempt.retryAt)) {
      const wait = attempt.retryAt - now();
      // No new idle event is guaranteed for a stationary Chart. The timer
      // rechecks actual visible ink before asking for anything.
      if (wait > 0) {
        wake ??= setTimeout(() => { wake = undefined; measure(); }, wait);
        return;
      }
      // Give a dropped speculative read one chance on demand, even if the
      // sheet changed while it was in flight. Never repeat the speculation.
      if (prepare) attempt.prepared = true;
      reading = true;
      void read(prepare).then(value => {
        reading = false; cache = value;
        if (!value) attempt.retryAt = Infinity;
        else measure();
      }, () => { reading = false; if (!prepare) attempt.retryAt = now() + backoff; measure(); });
    }
  }
  function reset() {
    settled = false; attempted = false; restore();
  }
  const stop = [view.on('movestart', () => { moving = true; reset(); }), view.on('resize', reset),
    view.on('idle', () => { moving = false; settled = true; measure(); })];
  const doc = host.ownerDocument;
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
  // Transform-only detents do not resize either the sheet or the map. Include reduced motion.
  const attributes = typeof MutationObserver === 'undefined' ? null : new MutationObserver(measure);
  for (const element of doc.querySelectorAll(covers)) {
    resize?.observe(element);
    attributes?.observe(element, {attributes: true, attributeFilter: ['class', 'data-detent', 'style']});
  }
  doc.addEventListener('transitionend', measure);
  return () => {
    closed = true; clearTimeout(wake); for (const off of stop) off();
    resize?.disconnect(); attributes?.disconnect(); doc.removeEventListener('transitionend', measure);
    restore();
  };
}
