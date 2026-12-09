// Fish Brain FB06 PR-C (specs/work-flow/work/SKIPPERCAST/fb06-habitat-footprints-1208.md, AGE-2296; DESIGN-BRAIN.md
// "Cache only neutral intermediate features"): one per-isolate Map of neutral per-(place, hour) shore exposure, the part of
// a shore answer that depends only on the public place index and the frozen forecast hour. Every gate (alerts, closures,
// rules, surf limit, free time) is still computed on every answer, so a cache hit can never carry an old winner.
//
// Key: the input revision (spot recipe, cache recipe, as-of, frozen day version/date/issue, spots version, habitat version,
// the coastal alert zone's checked_at + status + events, closures checked_at + a digest of the screened places, the rules
// table's check dates) + place id + hour. No request
// or profile field is ever part of a key or a value: two anglers asking about the same beach share entries, and nothing
// says who asked. Expiry: the earliest input expiry (the alert check's 36 h limit) or the next Pacific midnight,
// whichever comes first. At most CACHE_MAX entries, oldest evicted first. Values are frozen. Early, unproven.
import type {SpotInputs, StretchExposure} from './fish-brain-spot.ts';
import {PACIFIC as TZ} from './answers/time.ts';

export const CACHE_RECIPE = 'fb06-cache-v1';
export const CACHE_MAX = 4096;
/** Same limit as the evaluator's alert gate: an alert check older than this is no check. */
const ALERT_MAX_MS = 36 * 3600_000;

/** The input revision every entry of one answer shares, and when it stops being usable. */
export interface Revision {key: string; expires: number}

const HOUR = new Intl.DateTimeFormat('en-US', {timeZone: TZ, hourCycle: 'h23', hour: '2-digit'});
const CLOCK = new Intl.DateTimeFormat('en-US', {timeZone: TZ, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit'});
const hourOf = (ms: number) => +HOUR.format(ms);
/** FNV-1a of a string, as 8 hex digits: a short revision of the closure screen's places (a change or withdrawal re-keys). */
function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}
/** The next Pacific midnight after `now` (ms). */
export function nextPacificMidnight(now: number): number {
  const p = Object.fromEntries(CLOCK.formatToParts(now).map(x => [x.type, x.value]));
  const into = ((+p.hour! * 60 + +p.minute!) * 60 + +p.second!) * 1000 + now % 1000;
  const guess = now - into + 86_400_000;
  // A daylight-saving day is 23 or 25 hours long: step to the hour that is local midnight.
  const h = hourOf(guess);
  return h === 23 ? guess + 3600_000 : h === 1 ? guess - 3600_000 : guess;
}

/** The revision of one answer's inputs at wall-clock `now`; `recipe` is the evaluator's recipe id. The alert check's
 *  remaining life is measured on the answer's own as-of clock (a frozen replay keeps its check's age) and then counted
 *  from `now`; an expired or missing check gives a revision that is never stored (the gate already fails closed). */
export function revisionOf(inp: SpotInputs, now: number, recipe: string): Revision {
  const asOf = inp.as_of ?? inp.day.as_of ?? inp.day.issued_at;
  const zone = Object.values(inp.day.alerts).find(z => z.role === 'coastal') ?? null;
  const alerts = zone ? [zone.checked_at, zone.status, ...zone.alerts.map(a => `${a.event}@${a.onset}-${a.ends}`)] : ['no-zone'];
  // The rules table's revision: its check dates only (the species asked for are a request field and stay out of the key).
  const rules = inp.rules ? [...new Set(inp.rules.map(r => `${r.checked}:${(r.closed ?? []).join(',')}:${(r.double_check ?? []).join(',')}`))].sort() : ['no-rules'];
  const key = JSON.stringify([recipe, CACHE_RECIPE, asOf, inp.day.version, inp.day.date, inp.day.issued_at, inp.index.version, inp.habitat?.version ?? null,
    alerts, inp.day.closures.checked_at, fnv(JSON.stringify(inp.day.closures.places)), rules]);
  const left = zone?.checked_at ? Date.parse(zone.checked_at) + ALERT_MAX_MS - Date.parse(asOf) : NaN;
  const expires = Math.min(nextPacificMidnight(now), Number.isFinite(left) && left > 0 ? now + left : now);
  return {key, expires};
}

function freeze<T>(x: T): T {
  if (x && typeof x === 'object') { Object.values(x).forEach(freeze); Object.freeze(x); }
  return x;
}

export class ExposureCache {
  readonly #map = new Map<string, {value: StretchExposure; expires: number}>();
  hits = 0;
  misses = 0;
  readonly max: number;
  readonly clock: () => number;
  constructor(max = CACHE_MAX, clock: () => number = Date.now) { this.max = max; this.clock = clock; }
  get size(): number { return this.#map.size; }
  /** Every key held, for tests (no request field may appear in one). */
  keys(): string[] { return [...this.#map.keys()]; }

  /** One place's exposure at one hour under `rev`: the held value if it is current, else `compute()` (stored unless already expired). */
  exposure(rev: Revision, place: string, hour: string, compute: () => StretchExposure): StretchExposure {
    const now = this.clock(), key = `${rev.key}|${place}|${hour}`;
    const held = this.#map.get(key);
    if (held && held.expires > now) { this.hits++; return held.value; }
    if (held) this.#map.delete(key);
    this.misses++;
    const value = freeze(compute());
    if (rev.expires > now) {
      while (this.#map.size >= this.max) this.#map.delete(this.#map.keys().next().value!);
      this.#map.set(key, {value, expires: rev.expires});
    }
    return value;
  }
}

/** The isolate's one cache, shared by the admin spot card and week window. */
export const FISH_BRAIN_CACHE = new ExposureCache();
