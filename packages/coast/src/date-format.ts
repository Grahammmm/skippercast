// SC1407-04 (#1762 R2): hot per-hour and per-render paths reuse one Intl.DateTimeFormat per locale, zone and
// options instead of constructing a new one on every call. Shared by packages/coast and the web app through direct
// relative imports. The formatter is exactly `new Intl.DateTimeFormat(locale, {...options, timeZone})`, so every
// formatted string is unchanged; a locale or zone Intl rejects throws the native error and is never cached.
// At most 64 formatters are kept (the cap web/zone.ts uses); the oldest inserted one is dropped first.
const CAP = 64;
const formatters = new Map<string, Intl.DateTimeFormat>();

export function dateTimeFormat(locale: string, timeZone: string, options: Readonly<Omit<Intl.DateTimeFormatOptions, 'timeZone'>>): Intl.DateTimeFormat {
  const pattern = Object.entries(options).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const key = JSON.stringify([locale, timeZone, pattern]);
  let format = formatters.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, {...options, timeZone});
    if (formatters.size >= CAP) formatters.delete(formatters.keys().next().value!);
    formatters.set(key, format);
  }
  return format;
}

/** The local calendar day ("YYYY-MM-DD"), hour (0-23) and short English weekday of one instant. */
export interface ZonedHour {readonly day: string; readonly hour: number; readonly weekday: string}

// #1762 R2: opening /map asks for the same few hundred hours thousands of times, and formatToParts was the largest cost in
// our own code there. An instant never changes its local hour, so each answer is kept by exact millisecond and zone. The
// answers are shared, so they are frozen. A full table is emptied rather than grown.
const HOURS_CAP = 4096;
const zonedHours = new Map<string, Map<number, ZonedHour>>();
let kept = 0;

/** `ms` in `timeZone`. An invalid instant or zone throws Intl's own error and is never kept. */
export function zonedHour(ms: number, timeZone: string): ZonedHour {
  let hours = zonedHours.get(timeZone);
  const known = hours?.get(ms);
  if (known) return known;
  const part: Record<string, string> = {};
  for (const {type, value} of dateTimeFormat('en-US', timeZone, {year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short'}).formatToParts(new Date(ms))) part[type] = value;
  const answer = Object.freeze({day: `${part.year}-${part.month}-${part.day}`, hour: Number(part.hour) % 24, weekday: part.weekday ?? ''});
  if (kept >= HOURS_CAP) { zonedHours.clear(); kept = 0; hours = undefined; }
  if (!hours) zonedHours.set(timeZone, hours = new Map());
  hours.set(ms, answer); kept++;
  return answer;
}
