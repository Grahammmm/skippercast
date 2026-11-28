// Capture mode (?embed=1): a headless browser can open the live map without the
// app chrome, the first-run card or the Chart flyover, and with the phone sheet
// held at a detent named in the URL. It is a way to photograph the forecast.
// It is not a navigation product, a share mode or a second shell.
//
// The address is the only switch. A single embed=1 turns it on; anything else,
// including a repeated key, leaves the ordinary app. sheet= is read only then,
// and only as peek, half or full. Share links do not carry either key.
//
// Erasable syntax only: tests/test_embed.mjs imports this file by type stripping.
import {signal} from '@preact/signals';

/** Phone sheet detents a capture link may pin. The same three the sheet uses. */
export const EMBED_SHEETS = ['peek', 'half', 'full'] as const;
export type EmbedSheet = (typeof EMBED_SHEETS)[number];

/** True while the address (or a test) has turned capture on. */
export const embedMode = signal(false);
/** The detent a capture link pins, or null when the phone's own choice stands. */
export const embedSheet = signal<EmbedSheet | null>(null);

export function currentHref(): string {
  try { return typeof location === 'undefined' ? '' : location.href; } catch { return ''; }
}

/** A single embed=1. Repeated, empty or any other value is the ordinary app. */
export function embedCapture(href: string): boolean {
  try {
    const values = new URL(href, 'https://skippercast.invalid/').searchParams.getAll('embed');
    return values.length === 1 && values[0] === '1';
  } catch { return false; }
}

/** The pinned detent when capture is on and sheet= names one detent once; otherwise null. */
export function embedSheetValue(href: string): EmbedSheet | null {
  if (!embedCapture(href)) return null;
  try {
    const values = new URL(href, 'https://skippercast.invalid/').searchParams.getAll('sheet');
    if (values.length !== 1) return null;
    const value = values[0];
    return (EMBED_SHEETS as readonly string[]).includes(value ?? '') ? value as EmbedSheet : null;
  } catch { return null; }
}

/** True when the signal or the address says this page is a capture. */
export function captureOn(href: string = currentHref()): boolean {
  return embedMode.peek() || embedCapture(href);
}

/** Read embed and sheet from href into the signals. Called from the URL sync. */
export function syncEmbed(href: string): void {
  embedMode.value = embedCapture(href);
  embedSheet.value = embedSheetValue(href);
}

/**
 * The detent to show. A URL pin replaces the phone's own choice (keyboard,
 * drag, a view that would otherwise open the sheet). Without a pin, the
 * phone's choice stands, including peek when nothing else asked.
 */
export function sheetDetent(pinned: EmbedSheet | null, chosen: EmbedSheet): EmbedSheet {
  return pinned ?? chosen;
}

/** Numbered habitat marks (fit badges and clusters). Off in a capture; the rail's spots-off marker still hides them otherwise. */
export function drawHabitatPins(capture: boolean, spots: boolean): boolean {
  return !capture && spots;
}

/**
 * Feature counts on the map (diagnostics=1) never turn on during a capture,
 * even when a caller passes an explicit true. Outside a capture, an explicit
 * boolean wins and an omitted one reads the address.
 */
export function diagnosticsEnabled(href: string, explicit?: boolean): boolean {
  if (embedCapture(href)) return false;
  if (typeof explicit === 'boolean') return explicit;
  try { return new URL(href, 'https://skippercast.invalid/').searchParams.get('diagnostics') === '1'; } catch { return false; }
}
