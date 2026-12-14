// Optional chart retained from the immediately preceding reviewed release.
// A style digest can be shared by two generations and both depth units.
import {chartFilesOf, contourReferenceOf, sameContourPins, type ContourPins} from '../chart-files.ts';
import type {Engine} from './engine.ts';
import type {ScreenCover} from './contour-label-points.ts';
import {NEARSHORE_STYLE} from './nearshore-style.gen.ts';
import {reliefLook, resolveRelief} from './relief-data.ts';

const label = NEARSHORE_STYLE.typography.contour_label;
const textHeight = Math.min(...label.size_px.map(([, height]) => height));
const labelHeight = textHeight + 2 * label.halo_px;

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
// A desktop legend and dock are inset from the map's edges. Each still closes that side of the opening.
const covers = '.app-top, .app-sheet, .ui-sheet, .app-dock, .app-rail, .app-legend';

function contains(outer: Rect, [[l, t], [r, b]]: Rect): boolean {
  return outer[0][0] <= l && outer[0][1] <= t && outer[1][0] >= r && outer[1][1] >= b;
}

// The new chart must reach the centres of exposed CSS pixels. The earlier
// chart keeps its full opening, including its antialiased edges.
function centres([[x, y], [r, b]]: Rect): Rect {
  return [[x + .5, y + .5], [r - .5, b - .5]];
}

/** The sheet is translated, never resized. The running CSS transition already
 * knows its final offset. Use only an actual vertical move of the bottom cover. */
function destination(host: HTMLElement, area: Rect): Rect | null {
  const sheet = host.ownerDocument.querySelector('.app-sheet');
  const motion = sheet?.getAnimations?.().find(a => a.playState === 'running' &&
    'transitionProperty' in a && a.transitionProperty === 'transform');
  if (!sheet || !motion || typeof KeyframeEffect === 'undefined' || typeof DOMMatrixReadOnly === 'undefined'
      || !(motion.effect instanceof KeyframeEffect) || motion.effect.target !== sheet) return null;
  const end = motion.effect.getKeyframes().at(-1)?.transform;
  const last = typeof end === 'string' && /^translateY\((-?\d+(?:\.\d+)?)px\)$/.exec(end);
  if (!last) return null;
  const current = new DOMMatrixReadOnly(getComputedStyle(sheet).transform);
  if (!current.is2D || current.a !== 1 || current.b || current.c || current.d !== 1 || current.e) return null;
  const top = sheet.getBoundingClientRect().top - host.getBoundingClientRect().top;
  if (Math.floor(top) !== area[1][1]) return null;
  const bottom = Math.floor(top - current.f + Number(last[1]));
  return bottom > area[0][1] && bottom <= host.getBoundingClientRect().height && bottom !== area[1][1]
    ? [area[0], [area[1][0], bottom]] : null;
}

/** The presentation switch and notices cover only part of the opening.
 * Keep the gaps between them and the water outside their rounded corners.
 * A desktop Layers rail that does not reach an edge of the opening covers part of it the same way. */
export function chartPanels(host: HTMLElement): ScreenCover[] {
  const doc = host.ownerDocument, stack = doc.querySelector('.app-presentation');
  const rect = host.getBoundingClientRect(), panels: ScreenCover[] = [];
  for (const child of [...stack?.children ?? [], ...doc.querySelectorAll('.app-stage > .app-rail')]) {
    const box = child.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    const style = doc.defaultView?.getComputedStyle(child);
    if (style?.visibility === 'hidden' || style?.opacity === '0') continue;
    const radius = Math.min(box.width / 2, box.height / 2, parseFloat(style?.borderTopLeftRadius ?? '') || 0);
    panels.push({left: box.left - rect.left, top: box.top - rect.top, right: box.right - rect.left,
      bottom: box.bottom - rect.top, radius});
  }
  return panels;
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
      else if (el.matches('.app-sheet, .ui-sheet, .app-dock')) b = Math.min(b, c.top);
    } else if (c.height >= rect.height / 2) {
      if (c.left - rect.left <= rect.right - c.right) l = Math.max(l, c.right);
      else r = Math.min(r, c.left);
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
 * Without a sheet, prepare it only when the metre lines in view are short in total; otherwise wait for a miss.
 * On either, a fourfold longer prior line, or a twofold longer one that spans the opening, replaces sparse metre lines.
 * Retain a valid result per form. Switching changes the data
 * source and causes another idle. A miss in both forms restores metres and stops there. */
export function watchReference<T>(engine: Engine, host: HTMLElement, ink: readonly string[],
  read: (prepare: boolean) => Promise<T | null>, choose: (reference: T | null) => void, current: (data: T) => boolean,
  now: () => number, backoff: number, attempt: {retryAt: number; prepared?: boolean},
  prepared: (form: 'metres' | 'feet', rect: Rect) => boolean | undefined, resume?: T,
  span?: (form: 'metres' | 'feet', rect: Rect, limit: number, panels: readonly ScreenCover[]) => number | undefined,
  length?: (form: 'metres' | 'feet', rect: Rect, limit: number, panels: readonly ScreenCover[]) => number | undefined) {
  const {view} = engine;
  let closed = false, moving = false, reading = false, settled = false;
  let wake: ReturnType<typeof setTimeout> | undefined;
  let cache: T | null = null, attempted = false, missedArea: Rect | null = null, last = '';
  let panels: ScreenCover[] = [];
  const strokes = (area: Rect) => ink.some(layer => engine.rendered(layer, area) > 0);
  // Compare settled, already checked forms only. A cropped loop can break
  // into flecks even when it spans the text alone. Keep metres once any
  // run reaches the smallest label height including its halo (16 CSS px).
  // Below the text height require a prior run at least that tall and twice
  // as long. Once text fits, nearby short lines can read as a group. Only
  // switch for a fourfold gain. Never request a chart for this comparison.
  function clearerPrior(area: Rect): boolean {
    if (!span || !cache || !current(cache)) return false;
    if (fuller(area)) return true;
    const size = span('metres', centres(area), labelHeight, panels);
    if (size === undefined || size >= labelHeight) return false;
    // A rendered hit can be entirely behind a panel. Check the outer
    // half-pixel too: it can still carry a visible antialiased stroke.
    // With no exposed metre segment, even a short reference beats a blank.
    if (size === 0 && panels.length) {
      const edge = span('metres', area, 1, panels);
      if (edge === undefined) return false;
      if (edge === 0) return (span('feet', area, 1, panels) ?? 0) > 0;
    }
    const need = size < textHeight ? Math.max(textHeight, 2 * size) : 4 * size;
    return (span('feet', area, need, panels) ?? 0) >= need;
  }
  const preferPrior = (area: Rect) => prepared('metres', centres(area)) === false || clearerPrior(area);
  // An opening can hold one small metre loop where the prior chart draws long labelled lines: a steep
  // desktop slope, or a phone overview whose metre lines start at a later zoom. The opening's shorter
  // side is the most metre line that still counts as sparse there. Switch for a fourfold gain in total
  // visible length, or for a twofold gain once the prior line at least spans that shorter side.
  // Phones already prepare the prior chart; a desktop reads it only when sparse.
  const sheet = () => !!host.ownerDocument.querySelector('.app-sheet');
  const sparseLimit = ([[l, t], [r, b]]: Rect) => Math.min(r - l, b - t);
  function sparse(area: Rect): boolean {
    if (sheet() || !engine.strokeLength) return false;
    const shown = engine.strokeLength([...ink], centres(area), sparseLimit(area), chartPanels(host));
    return shown !== undefined && shown < sparseLimit(area);
  }
  function fuller(area: Rect): boolean {
    if (!length) return false;
    const limit = sparseLimit(area);
    const shown = length('metres', centres(area), limit, panels);
    if (shown === undefined || shown === 0 || shown >= limit) return false;
    const need = Math.min(4 * shown, Math.max(limit, 2 * shown));
    return (length('feet', area, need, panels) ?? 0) >= need;
  }
  function restore() {
    if (missedArea) { missedArea = null; choose(null); }
  }
  function measure() {
    if (closed || moving || !settled || view.busy()) return;
    const exposed = chartOpening(host);
    panels = exposed && cache && current(cache) ? chartPanels(host) : [];
    let area = exposed, sliding = false;
    if (exposed && cache && current(cache)) {
      const end = destination(host, exposed);
      sliding = !!end;
      // Get ahead of the sliding cover only when the checked reference reaches
      // the destination. While lowering leave visible strokes in place.
      if (end && contains(end, exposed) && missedArea && strokes(exposed)) return;
      if (end && prepared('feet', end) && (contains(exposed, end) || preferPrior(end))) area = end;
    }
    const key = JSON.stringify([area, panels]);
    const changed = key !== last;
    if (changed) {
      last = key;
      // The two checked forms can answer a question about geometry without
      // removing the working chart. This includes re-enabling while raised.
      // An unready source is unknown, so keep the normal primary-first rule.
      if (missedArea && area && !contains(missedArea, area) && preferPrior(area))
        missedArea = area;
      // A transition can end before the sheet finishes moving. If metres
      // missed the larger opening, they cannot gain ink inside a subset of it.
      // Still check the feet strokes and their expiry in the smaller opening.
      if (!missedArea || !area || !contains(missedArea, area)) {
        attempted = false;
        if (missedArea) { restore(); return; }
      }
    }
    if (!area) return;
    const drawn = strokes(missedArea ? area : centres(area));
    if (missedArea) {
      // A smaller opening can cover the longer prior line and leave flecks on both charts.
      if (!drawn || !cache || !current(cache) || (changed && prepared('metres', centres(area)) && !clearerPrior(area))) restore();
      return;
    }
    if (reading || attempted) return;
    // Layers can already be open at the first idle. Prepare once at either
    // phone opening, or once where a desktop opening shows little metre line.
    // A dropped speculative read still needs a real miss to retry.
    const prepare = drawn && !cache && !attempt.prepared && !attempt.retryAt && (sheet() || sparse(area));
    if (drawn && !prepare && !clearerPrior(area)) return;
    if (cache && current(cache)) {
      const ready = prepared('feet', area);
      if (ready === false) return;
      attempted = true; missedArea = area; choose(cache);
      // With reduced motion the whole detent changes at once. Flush its
      // selected strokes before a frame of the newly exposed chart is shown.
      // A sliding sheet already gives the normal map frame time to paint.
      if (ready && !sliding) queueMicrotask(() => {
        if (!closed && missedArea && !moving) engine.redraw?.();
      });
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
  // A stationary Depth toggle can reuse the two settled sources. The sheet
  // may have moved in the meantime. Query its actual opening again before
  // selecting either foreground, without waiting for a worker round trip.
  if (resume && current(resume)) {
    cache = resume;
    const area = chartOpening(host);
    panels = chartPanels(host);
    if (area && preferPrior(area) && prepared('feet', area)) {
      attempted = true; missedArea = area; choose(cache);
    }
  }
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
  // Transform-only detents do not resize either the sheet or the map. Include reduced motion.
  const attributes = typeof MutationObserver === 'undefined' ? null : new MutationObserver(measure);
  for (const element of doc.querySelectorAll(covers)) {
    resize?.observe(element);
    attributes?.observe(element, {attributes: true, attributeFilter: ['class', 'data-detent', 'style']});
  }
  const stack = doc.querySelector('.app-presentation');
  if (stack) {
    resize?.observe(stack);
    attributes?.observe(stack, {subtree: true, childList: true, characterData: true});
  }
  doc.addEventListener('transitionrun', measure);
  doc.addEventListener('transitioncancel', measure);
  doc.addEventListener('transitionend', measure);
  return () => {
    closed = true; clearTimeout(wake); for (const off of stop) off();
    doc.removeEventListener('transitionrun', measure);
    doc.removeEventListener('transitioncancel', measure);
    resize?.disconnect(); attributes?.disconnect(); doc.removeEventListener('transitionend', measure);
    restore();
  };
}
