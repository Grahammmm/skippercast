import {optedOut} from './opted-out.ts';
import type {Telemetry} from './telemetry.ts';

// Give a healthy load a short chance to initialize before the first render.
// After that, skip telemetry for this visit; don't buffer events or retry.
const STARTUP_BUDGET_MS = 150;
let startup: Promise<void> | undefined;
let active: Telemetry | null = null;

async function load(): Promise<void> {
  if (optedOut(navigator, window as {doNotTrack?: string | null}) || typeof navigator.sendBeacon !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Vite builds the map's lazy copy separately from the static page clients.
    // @ts-expect-error The Vite resource query is not a TypeScript module specifier.
    const module = import('./telemetry.ts?app') as Promise<typeof import('./telemetry.ts')>;
    const initTelemetry = await Promise.race([
      module.then(({initTelemetry}) => initTelemetry),
      new Promise<undefined>(resolve => { timer = setTimeout(resolve, STARTUP_BUDGET_MS); }),
    ]);
    if (initTelemetry) active = initTelemetry({views: true});
  } catch { /* The optional service must not prevent the map from opening. */ }
  finally { clearTimeout(timer); }
}

export function startOptionalTelemetry(): Promise<void> {
  return startup ??= load();
}

export function track(...args: Parameters<Telemetry['track']>): void {
  active?.track(...args);
}
