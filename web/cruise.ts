// Shared by the Boat brief and port guide. Callers supply the device
// value. Importing this file reads no storage or map state.

/** The range a cruise speed may take (knots); outside it, nothing is saved. */
export const CRUISE_BOUNDS = Object.freeze({min: 2, max: 60, step: 0.5});

/** A cruise speed inside CRUISE_BOUNDS rounded to its step, else null. A blank or unreadable value is null, never a default. */
export function parseCruise(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < CRUISE_BOUNDS.min || n > CRUISE_BOUNDS.max) return null;
  return Math.round(n / CRUISE_BOUNDS.step) * CRUISE_BOUNDS.step;
}

export function storedCruise(raw: string | null): number | null {
  try { return parseCruise((JSON.parse(raw ?? 'null') as {knots?: unknown} | null)?.knots); }
  catch { return null; }
}

/** Times round to this many minutes: the run up, the turn-back time down, so fishing time is never overstated. */
export const ROUND_MIN = 5;
const up = (min: number) => Math.ceil(min / ROUND_MIN) * ROUND_MIN;

/** Minutes for a one-way run of `nm` at `speedKn`, rounded up to ROUND_MIN; null when either is unusable. */
export function runMinutes(nm: number, speedKn: number): number | null {
  if (!Number.isFinite(nm) || nm < 0 || !Number.isFinite(speedKn) || speedKn <= 0) return null;
  return Math.max(ROUND_MIN, up(nm / speedKn * 60));
}
