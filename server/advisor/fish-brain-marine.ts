// Fish Brain wave 2 cw (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice cw): what the NWS forecaster wrote for a
// launch trip's waters. The frozen day carries the daily feed's coastal waters forecast text (catalog/advisor/
// fish-brain-day.json `cwf`, scripts/advisor/freeze-fish-brain-day.mjs cwfOf); a boat or kayak answer shows the periods
// that overlap its free time, the zone's headlines, and which of the angler's own limits the forecast's numbers pass.
// Advice only: it never vetoes, never makes a go and never moves a window (the evaluator reads the GFS model and the NWS
// alerts, not this text). A forecast issued or retrieved after the replay's as-of, or expired by then, is a stated
// unknown, never shown as current; so is one that does not reach the trip's free time, and any part of the free time no
// period covers (before its first period, after its last, or a period the freeze left out) is named as uncovered, the
// limits judged only where it covers.
import {localParts} from './answers/time.ts';

/** One forecast period as the freeze keeps it: the forecaster's text and the feed's numbers read from it (null: none given). */
export interface FrozenCwfPeriod {name: string; start: string; end: string; text: string; wind_kt: [number | null, number | null];
  gust_kt: number | null; seas_ft: [number | null, number | null]}
export interface FrozenCwfZone {zone: string; zone_name: string; office: string | null; url: string; issued_at: string; expires_at: string | null;
  retrieved_at: string | null; headlines: string[]; periods: FrozenCwfPeriod[]}
/** The frozen day's coastal waters forecasts by zone id. */
export type FrozenCwf = Record<string, FrozenCwfZone>;

/** The angler's own limits the forecast's numbers are compared with (a skiff: gusts and seas; a kayak: wind and seas). */
export interface MarineLimits {wind_kt?: number; gust_kt?: number; seas_ft?: number}
export interface SpotMarine {
  zone: string;
  /** One plain line for the first screen (a full sentence without its last full stop). */
  said: string;
  /** The product, zone and issue time, and its link, for Details. */
  product: string; source: string; issued_at: string | null;
  /** Each of the angler's limits the overlapping periods' numbers go over, in words; empty when none (or unknown). */
  over: string[];
}

const HOUR = 3_600_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS: Record<string, string> = {mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday'};
const WEEKDAYS = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/g;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Epoch ms of a Pacific wall time (`date` YYYY-MM-DD, `hm` HH:MM), or null when it does not exist that day. */
function wall(date: string, hm: string): number | null {
  const h = Number(hm.slice(0, 2)), base = Date.parse(`${date}T${hm}:00Z`);
  if (!Number.isFinite(base)) return null;
  for (const off of [8, 7]) { const e = base + off * HOUR, p = localParts(e); if (p.date === date && p.hour === h) return e; }
  return null;
}
/** "7:20 p.m." in Pacific time (the zone's offsets are whole hours, so the minute is the UTC minute). */
function hm(epoch: number): string {
  const p = localParts(epoch), m = new Date(epoch).getUTCMinutes(), h12 = p.hour % 12 || 12;
  return `${h12}:${String(m).padStart(2, '0')} ${p.hour < 12 ? 'a.m.' : 'p.m.'}`;
}
/** "7:20 p.m. Dec 10" in Pacific time. */
function clock(epoch: number): string {
  const p = localParts(epoch);
  return `${hm(epoch)} ${MONTHS[Number(p.date.slice(5, 7)) - 1]} ${Number(p.date.slice(8, 10))}`;
}
/** The stretches of [s, e) no period covers; `periods` overlap it and are sorted by start. */
function gapsOf(periods: FrozenCwfPeriod[], s: number, e: number): [number, number][] {
  const out: [number, number][] = [];
  let at = s;
  for (const p of periods) {
    const ps = Date.parse(p.start);
    if (ps > at) out.push([at, Math.min(ps, e)]);
    at = Math.max(at, Date.parse(p.end));
    if (at >= e) return out;
  }
  out.push([at, e]);
  return out;
}
/** "FRI NIGHT" -> "Friday night"; "TONIGHT" -> "Tonight". */
const periodName = (n: string) => cap(n.toLowerCase().replace(/\b(mon|tue|wed|thu|fri|sat|sun)\b/g, d => DAYS[d]!));
/** "SMALL CRAFT ADVISORY IN EFFECT THROUGH SATURDAY EVENING" -> "Small Craft Advisory in effect through Saturday evening":
 *  the product named before "in effect" keeps its capitals; the rest reads as a sentence. */
function headline(h: string): string {
  const words = h.trim().replace(/^[.\s]+|[.\s]+$/g, '').toLowerCase().replace(WEEKDAYS, cap);
  const m = /^(.*?)(\s+(?:now |remains |is )?in effect\b.*)$/.exec(words);
  return m ? `${m[1]!.replace(/\b[a-z]/g, c => c.toUpperCase())}${m[2]}` : cap(words);
}
const top = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x !== null); return v.length ? Math.max(...v) : null; };

/** The limits the overlapping periods go over, in words (only numbers the forecast gives). */
function overOf(periods: FrozenCwfPeriod[], limits: MarineLimits): string[] {
  const seas = top(periods.map(p => p.seas_ft[1] ?? p.seas_ft[0])), wind = top(periods.map(p => p.wind_kt[1] ?? p.wind_kt[0]));
  const gust = top(periods.map(p => p.gust_kt)), out: string[] = [];
  if (limits.wind_kt !== undefined && wind !== null && wind > limits.wind_kt) out.push(`wind up to ${wind} kt (your limit ${limits.wind_kt} kt)`);
  if (limits.gust_kt !== undefined) {
    if (gust !== null && gust > limits.gust_kt) out.push(`gusts to ${gust} kt (your gust limit ${limits.gust_kt} kt)`);
    else if (wind !== null && wind > limits.gust_kt) out.push(`wind up to ${wind} kt (your gust limit ${limits.gust_kt} kt)`);
  }
  if (limits.seas_ft !== undefined && seas !== null && seas > limits.seas_ft) out.push(`seas up to ${seas} ft (your limit ${limits.seas_ft} ft)`);
  return out;
}

/**
 * The marine line for one launch answer: `cwf` the frozen day's (absent in a day frozen before wave 2 cw: no line), `zone`
 * the zone the launch's fishing areas lie in, `asOf` the replay's as-of, `date` and `available` the trip's day and free
 * time (Pacific), `limits` the angler's own.
 */
export function marineOf(cwf: FrozenCwf | undefined, zone: string, asOf: string, date: string, available: {start: string; end: string},
  limits: MarineLimits): SpotMarine | null {
  const z = cwf?.[zone];
  if (!z) return null;
  const issued = Date.parse(z.issued_at), got = Date.parse(z.retrieved_at ?? ''), now = Date.parse(asOf);
  const read = Number.isFinite(issued) && Number.isFinite(got) && Number.isFinite(now) && issued <= now && got <= now;
  const product = `NWS coastal waters forecast, ${z.zone} ${z.zone_name}${read ? `, issued ${clock(issued)}` : ''}`;
  const base = {zone: z.zone, product, source: z.url, issued_at: read ? z.issued_at : null};
  const none = (why: string): SpotMarine => ({...base, said: why, over: []});
  if (!read) return none('No NWS coastal waters forecast was read by this replay\'s time');
  const expires = Date.parse(z.expires_at ?? '');
  if (Number.isFinite(expires) && expires <= now) return none(`The NWS coastal waters forecast read (issued ${clock(issued)}) had expired by this replay's time`);
  const s = wall(date, available.start), e = wall(date, available.end);
  if (s === null || e === null || e <= s) return null;
  const periods = z.periods.filter(p => Date.parse(p.start) < e && Date.parse(p.end) > s)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const heads = z.headlines.map(h => `${headline(h)}.`);
  if (!periods.length) {
    const said = [`The NWS coastal waters forecast read (issued ${clock(issued)}) does not cover your free time, so it is unknown.`, ...heads];
    return {...base, said: said.join(' ').replace(/\.$/, ''), over: []};
  }
  const over = overOf(periods, limits), gaps = gapsOf(periods, s, e);
  const parts = [`NWS coastal waters forecast for ${periods.map(p => periodName(p.name)).join(' and ')} (issued ${clock(issued)}): ${periods.map(p => p.text.replace(/\s*\.?\s*$/, '.')).join(' ')}`,
    ...(gaps.length ? [`It does not cover ${gaps.map(([a, b]) => `${hm(a)} to ${hm(b)}`).join(' or ')} of your free time, so that part is unknown.`] : []),
    ...heads,
    ...(over.length ? [`Over your limits${gaps.length ? ' where it covers' : ''}: ${over.join('; ')}.`] : [])];
  return {...base, said: parts.join(' ').replace(/\.$/, ''), over};
}
