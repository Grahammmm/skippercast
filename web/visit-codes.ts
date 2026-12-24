// The one list of links a visit can come by (K-18), shared by the browser, the server and the scorecard. A code stands in a link of ours as `?s=<code>`.
// Neutral on purpose: which forum or shop a code belongs to is in no file here. The scorecard's labels come from a setting (server/visits.ts labelsOf).
// Erasable syntax only: Node tests import this file by type stripping.

/** Where a browser keeps its mark and its code (visit.ts). */
export const VISIT_KEY = 'skippercast-visit-v1';
/** The links there were before the count: the advisor's texts, Instagram, Facebook, the printed QR code. Page telemetry knows these and no others. */
export const SOURCES = ['txt', 'ig', 'fb', 'qr'] as const;
/** Forums, shop counters, the club, the ramp. */
export const LINKS = [...SOURCES, 'f1', 'f2', 'f3', 'f4', 'f5', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'club', 'ramp'] as const;
/** What is counted: a link, a search engine, or a link with a code we don't know. */
export const CODES = [...LINKS, 'search', 'other'] as const;
export const PAGES = ['home', 'port', 'opener', 'offer'] as const;
export const PHONES = ['iphone', 'android', 'other'] as const;
/** `other`: diving, or riding on a charter. */
export const WAYS = ['boat', 'kayak', 'shore', 'other'] as const;
export type Code = typeof CODES[number];
export type VisitPage = typeof PAGES[number];
export type Phone = typeof PHONES[number];
export type Way = typeof WAYS[number];

/** The code itself, or `other`: a text that isn't on the list goes nowhere. */
export const codeOf = (text: unknown): Code => (CODES as readonly unknown[]).includes(text) ? text as Code : 'other';
