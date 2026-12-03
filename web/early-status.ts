// F49 residual 1 (G136): what /map says before the app's code arrives.
//
// On a slow phone the page's small early script (web/app/early.ts) runs about a second after the link opens, but the
// app (web/app/main.tsx and everything it imports) takes many seconds more; until it renders, the static shell in
// dist/app.html was the only thing on screen ("Loading the map shell."). This module lets the early script turn that
// shell line into a status that is true at once and names the place as soon as the region's own region.json has
// answered: "Loading the forecast for Morro Bay & Avila…".
//
// Rules (tests/test_early_status.mjs):
// - Loading words only. Nothing here ever says a verdict, a reading, a time or an age: those need the app's data and
//   its rules, so a status written before data can never be mistaken for an answer.
// - The place name comes only from the answer for the region the address names (same id); any other answer, a
//   failed read or a malformed name leaves the unnamed line. Failures are the app's to report (web/early-reads.ts).
// - The line is written with textContent, never markup.
// - It writes only while the shell line is still on the page. The app's first render replaces the shell, and from
//   then on only the app speaks; a late region.json answer changes nothing.
//
// Erasable syntax only and no imports: the node tests import it by type stripping, and the early chunk stays its own.

/** The attribute on the static shell's status line in dist/app.html. */
export const BOOT_STATUS_ATTR = 'data-boot-status';

/** Longest place name the shell shows; a longer one is not a region name and is left out. */
export const BOOT_NAME_MAX = 80;

/** The status before the app runs: loading words and, once known, the place. */
export function bootStatusText(name: string | null): string {
  return name ? `Loading the forecast for ${name}…` : 'Loading the forecast…';
}

/** The region's display name from its region.json body, only when the body is that region's own (same id). */
export function bootRegionName(id: string, data: unknown): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const {id: own, name} = data as {id?: unknown; name?: unknown};
  if (own !== id || typeof name !== 'string') return null;
  const clean = name.replace(/\s+/g, ' ').trim();
  return clean && clean.length <= BOOT_NAME_MAX ? clean : null;
}

/** The status line, as much of an element as this module touches. */
export interface BootLine {textContent: string | null; readonly isConnected: boolean}
/** The page, as much of a document as this module touches. */
export interface BootDoc {
  readonly readyState: string;
  querySelector(selector: string): BootLine | null;
  addEventListener(type: 'DOMContentLoaded', listener: () => void, options?: {once?: boolean}): void;
}

/**
 * Show the loading status in the shell's `[data-boot-status]` line of `#app` for region `id`, and name the place once
 * `region` (a copy of the early region.json answer) has given the region's own name. Does nothing without the line.
 * Returns a promise that settles when the name has been tried (for tests; the page ignores it).
 */
export function showBootStatus(doc: BootDoc, id: string, region: Promise<Response> | null): Promise<void> {
  let name: string | null = null;
  let line: BootLine | null = null;
  const write = (): void => { if (line && line.isConnected) line.textContent = bootStatusText(name); };
  const attach = (): void => { line = doc.querySelector(`#app [${BOOT_STATUS_ATTR}]`); write(); };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', attach, {once: true}); else attach();
  if (!region) return Promise.resolve();
  return region
    .then(answer => (answer.ok ? answer.json() : null))
    .then(data => { name = bootRegionName(id, data); write(); }, () => { /* the app reports a failed read */ });
}
