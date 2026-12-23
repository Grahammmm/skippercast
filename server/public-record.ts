// The public record: what we said each evening for four boats, what the buoys read the next morning, and how often we were wrong.
// Pure: readings in, archive files out. scripts/public_record.mjs reads the sources and writes the files, public-record-page.ts
// shows them. docs/public-record.md says every field and rule in words, so that anyone can recompute the page.
import {tripCall, type HourReading, type TripResult} from './trip-call.ts';
import {FT_PER_M, KN_PER_MS} from './units.js';

/** Wind, gust and sea limits: knots, knots, feet. */
export const BOATS = [{wind: 10, gust: 15, sea: 5}, {wind: 12, gust: 18, sea: 6}, {wind: 15, gust: 20, sea: 8}, {wind: 18, gust: 25, sea: 8}] as const;
/** Where each model is read: wind at buoy 46011, seas at each model's grid cell by buoy 46215 (as tests/fixtures/hour-rule/README.md). */
export const MODELS = [
  {id: 'gfs_global', name: 'NOAA GFS', kind: 'forecast', latitude: 34.937, longitude: -120.999},
  {id: 'ecmwf_ifs025', name: 'ECMWF IFS', kind: 'forecast', latitude: 34.937, longitude: -120.999},
  {id: 'ncep_gfswave016', name: 'NOAA GFS-Wave', kind: 'marine', latitude: 35.1667, longitude: -120.8333},
  {id: 'ecmwf_wam', name: 'ECMWF WAM', kind: 'marine', latitude: 35.25, longitude: -121},
] as const;
/** NWS marine zones: 46011 lies in PZZ670 (10 to 60 nautical miles out), the Diablo Canyon buoy and cells in PZZ645. */
export const ZONES = ['PZZ645', 'PZZ670'] as const;
const KEYS = ['wind', 'gust', 'sea'] as const;
export type Key = typeof KEYS[number];
/** The Santa Maria buoy measures wind about 4 m above the water, forecasts are for 10 m. */
const TO_10_M = 1.093;
/** One buoy column each: usual minutes between readings, and the factor to knots at 10 m or to feet. */
export const BUOYS = {
  wind: {station: '46011', column: 'WSPD', unit: 'm/s', every: 10, factor: KN_PER_MS * TO_10_M},
  gust: {station: '46011', column: 'GST', unit: 'm/s', every: 10, factor: KN_PER_MS * TO_10_M},
  sea: {station: '46215', column: 'WVHT', unit: 'm', every: 30, factor: FT_PER_M},
} as const;
/** A "within" is wrong only by more than this. */
const ALLOWED = {wind: 2, gust: 2, sea: 1} as const;
export const ENOUGH_MORNINGS = 30, MISSING_ALLOWED = 60;
const HOUR = 3600, DAY = 24 * HOUR, FIRST_HOUR = 6, LAST_HOUR = 13, EVENING = 18;

export type Said = TripResult | 'no call: advisory' | 'could not check';
/** A model as read. `failed` says why there are no numbers. Times are unix seconds. */
export interface ModelRead {model: string; run?: number; ready?: number; time?: number[]; wind?: (number | null)[]; gust?: (number | null)[]; sea?: (number | null)[]; failed?: string}
/** A zone's active NWS alerts, each one's `properties`; null when the read failed. */
export interface ZoneRead {zone: string; read_at: number; alerts: unknown[] | null; failed?: string}
interface ForecastRow {model: string; name: string; latitude: number; longitude: number; run: string | null; ready: string | null; used: boolean; why?: string; wind?: (number | null)[]; gust?: (number | null)[]; sea?: (number | null)[]}
export interface BoatCall {wind: number; gust: number; sea: number; said: Said; near: string | null; passing: string | null}
export interface CallFile {schema_version: 1; date: string; written_at: string; hours: string[]; forecast: ForecastRow[];
  alerts: {zones: {zone: string; read_at: string; read: boolean; why?: string}[]; listed: {zone: string; event: string | null; onset: string | null; ends: string | null; expires: string | null; sent: string | null; counts: boolean}[]}; boats: BoatCall[]}
export type BuoyRow = {t: number} & Partial<Record<Key, number | null>>;
/** An NWS message that names hours of the morning, as read afterwards. `until` is when a newer one took its place. */
interface LaterAlert {zone: string; event: string | null; type: string | null; sent: string | null; onset: string | null; ends: string | null; expires: string | null; until: string | null; counts: boolean}
interface Over {what: Key; value: number; at: string}
export interface Score {outcome: 'right' | 'wrong' | 'not counted' | 'not scored'; over: Over[]}
export interface OutcomeFile {schema_version: 1; date: string; read_at: string; readings: {'46011': [at: string, wind: number | null, gust: number | null][]; '46215': [at: string, sea: number | null][]};
  missing_minutes: Record<Key, number>; complete: boolean; why?: string; alerts: {zones: {zone: string; read_at: string; read: boolean; why?: string}[]; listed: LaterAlert[]} | null; boats: Score[]}

const known = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
export const iso = (t: number): string => new Date(t * 1000).toISOString().slice(0, 19) + 'Z';
const seconds = (at: string): number => Date.parse(at) / 1000;
const thousandth = (n: number) => Math.round(n * 1000) / 1000;

// ---- days and hours, always Pacific ------------------------------------------------

const CLOCK = new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
export function pacific(t: number): {date: string; hour: number; minute: number} {
  const [date, clock] = CLOCK.format(new Date(t * 1000)).split(' ') as [string, string];
  return {date, hour: Number(clock.slice(0, 2)), minute: Number(clock.slice(3, 5))};
}
/** The instant of a whole Pacific hour. Every hour used here comes after the clocks change at 2 am. */
export function pacificHour(date: string, hour: number): number {
  for (const offset of [7, 8]) {
    const t = Date.parse(date + 'T00:00:00Z') / 1000 + (hour + offset) * HOUR, there = pacific(t);
    if (there.date === date && there.hour === hour) return t;
  }
  throw Error(`No ${hour}:00 Pacific on ${date}`);
}
export const shift = (date: string, days: number): string => new Date(Date.parse(date + 'T12:00:00Z') + days * DAY * 1000).toISOString().slice(0, 10);
export const morningHours = (date: string): number[] => Array.from({length: LAST_HOUR - FIRST_HOUR + 1}, (_, i) => pacificHour(date, FIRST_HOUR) + i * HOUR);
/** The morning a call may be written for at this moment: tomorrow's from 6 pm, today's until 6 am, otherwise none. */
export function morningDue(now: number): string | null {
  const {date, hour} = pacific(now);
  return hour >= EVENING ? shift(date, 1) : hour < FIRST_HOUR ? date : null;
}

// ---- the evening call --------------------------------------------------------------

/** Undefined when absent, null when present but unreadable. */
const alertTime = (v: unknown): number | null | undefined => v === undefined || v === null || v === '' ? undefined : typeof v === 'string' && known(Date.parse(v)) ? Date.parse(v) / 1000 : null;
/** An advisory, watch or warning during the morning. Whatever can't be read counts, as it does for a saved trip. */
export function alertCounts(alert: unknown, start: number, end: number): boolean {
  if (typeof alert !== 'object' || alert === null || Array.isArray(alert)) return true;
  const a = alert as Record<string, unknown>;
  if (typeof a.event === 'string' && a.event && !/\b(advisory|watch|warning)\b/i.test(a.event)) return false;
  const onset = alertTime(a.onset), ends = alertTime(a.ends), over = ends === undefined ? alertTime(a.expires) : ends;
  return onset === null || over === null || (onset === undefined || onset <= end) && (over === undefined || over >= start);
}
const text = (v: unknown) => typeof v === 'string' && v ? v : null;
const fields = (v: unknown) => (typeof v === 'object' && v || {}) as Record<string, unknown>;
const zoneRow = (z: ZoneRead) => ({zone: z.zone, read_at: iso(z.read_at), read: Array.isArray(z.alerts), ...(z.failed ? {why: z.failed} : {})});
/** The messages about the morning in NWS's archive, which holds every one of the last seven days, also those that were replaced or
 * cancelled. One counts when its own hours, up to the message that replaced or cancelled it, touch the morning. It must be sent by 1 pm
 * and be no cancellation. NWS's `replacedAt` can name a much later message than the first that took its place, so the messages that
 * refer to it are asked too. */
function laterAlerts({zone, alerts}: ZoneRead, start: number, end: number): LaterAlert[] {
  const all = (alerts ?? []).map(fields), sent = all.map(a => alertTime(a.sent));
  return (alerts ?? []).flatMap((alert, i) => {
    if (!alertCounts(alert, start, end)) return [];
    const a = all[i]!, at = sent[i], id = text(a.id), next = sent.filter((_, j) => id !== null && Array.isArray(all[j]!.references) && (all[j]!.references as unknown[]).some(r => fields(r).identifier === id));
    const ended = [alertTime(a.replacedAt), ...next].filter(known), until = ended.length ? Math.min(...ended) : null;
    return [{zone, event: text(a.event), type: text(a.messageType), sent: text(a.sent), onset: text(a.onset), ends: text(a.ends), expires: text(a.expires), until: until === null ? null : iso(until), counts: a.messageType !== 'Cancel' && !(known(at) && at > end) && !(until !== null && until <= Math.max(start, alertTime(a.onset) ?? start))}];
  });
}
/** What the second look at the alerts says about a morning: `unread` as long as a zone could not be read and no other has an advisory. */
export const secondLook = ({alerts}: Pick<OutcomeFile, 'alerts'>): 'advised' | 'unread' | 'clear' => alerts?.listed.some(a => a.counts) ? 'advised' : alerts?.zones.some(z => !z.read) ? 'unread' : 'clear';
const higher = (...values: (number | null | undefined)[]): number | null => { const have = values.filter(known).filter(n => n >= 0); return have.length ? Math.max(...have) : null; };

/** The file of one evening. Throws when it is not that evening any more: a call is never written once its morning has begun. */
export function makeCall(date: string, now: number, models: ModelRead[], zones: ZoneRead[]): CallFile {
  const hours = morningHours(date), start = hours[0]!, end = hours.at(-1)!, evening = pacificHour(shift(date, -1), EVENING);
  if (now >= start) throw Error('No call: late. The morning of ' + date + ' has begun');
  if (now < evening) throw Error('Too early for the call of ' + date);
  let gone = false;
  const forecast = MODELS.map(({id, name, latitude, longitude}): ForecastRow => {
    const read = models.find(m => m.model === id) ?? {model: id, failed: 'not read'};
    // Evening messages go out from 6 to 7 pm. A run that came after that is not what we said, and would make a late call look better.
    const later = known(read.ready) && read.ready > evening + HOUR;
    const why = read.failed ?? (!known(read.run) || !known(read.ready) || read.run > now ? 'run time missing or wrong' : now - read.run > 36 * HOUR ? 'run over 36 hours old' : later ? 'newer than the evening forecast' : undefined);
    if (later && !read.failed) gone = true;
    const at = (values?: (number | null)[]) => values && hours.map(t => { const v = values[read.time?.indexOf(t) ?? -1]; return known(v) ? v : null; });
    return {model: id, name, latitude, longitude, run: known(read.run) ? iso(read.run) : null, ready: known(read.ready) ? iso(read.ready) : null, used: !why, ...(why ? {why} : {}),
      ...Object.fromEntries(KEYS.flatMap(k => { const list = at(read[k]); return list ? [[k, list]] : []; }))};
  });
  const used = forecast.filter(m => m.used), of = (key: Key, i: number) => higher(...used.map(m => m[key]?.[i]));
  const readings = hours.map((t, i): HourReading => { const wind = of('wind', i), gust = of('gust', i); return {t, wind, gust: gust === null ? null : higher(gust, wind), sea: of('sea', i), chop: null}; });
  const reads = ZONES.map(zone => zones.find(z => z.zone === zone) ?? {zone, read_at: now, alerts: null, failed: 'not read'});
  const listed = reads.flatMap(({zone, alerts}) => (alerts ?? []).map(alert => { const a = fields(alert);
    return {zone, event: text(a.event), onset: text(a.onset), ends: text(a.ends), expires: text(a.expires), sent: text(a.sent), counts: alertCounts(alert, start, end)}; }));
  const advised = listed.some(a => a.counts), alertsRead = reads.every(z => Array.isArray(z.alerts));
  const boats = BOATS.map((limits): BoatCall => {
    const call = tripCall({launch: start, hours: readings, limits: {...limits, chop: null}, conditions: {nws: advised, coastGuard: false, entrance: false, unchecked: !alertsRead || gone, numbersOnly: false}}, {hour: iso, hours: ts => ts.map(iso).join(', ')});
    // An advisory leaves the whole morning out, a boat the forecast puts above its limits included. With the alerts unread nobody knows whether it should be.
    return {...limits, said: advised ? 'no call: advisory' : !alertsRead ? 'could not check' : call.result ?? 'could not check', near: call.near === null ? null : iso(call.near), passing: call.passing === null ? null : iso(call.passing)};
  });
  return {schema_version: 1, date, written_at: iso(now), hours: hours.map(iso), forecast,
    alerts: {zones: reads.map(zoneRow), listed}, boats};
}

// ---- what the buoys read -----------------------------------------------------------

/** One NDBC realtime file as rows in time order, in the units NDBC printed. Two rows with the same time that differ are no reading,
 * whichever comes first. Throws on a file it doesn't recognise. */
export function stationRows(text: string, station: '46011' | '46215'): BuoyRow[] {
  const lines = text.split('\n').map(line => line.trim().split(/\s+/)), head = lines[0] ?? [], units = lines[1] ?? [];
  const columns = KEYS.filter(k => BUOYS[k].station === station).map(k => ({k, i: head.indexOf(BUOYS[k].column)}));
  if (head.slice(0, 5).join(' ') !== '#YY MM DD hh mm' || columns.some(({k, i}) => i < 0 || units[i] !== BUOYS[k].unit)) throw Error('Unfamiliar NDBC file for ' + station);
  const rows = new Map<number, BuoyRow>();
  for (const cells of lines) {
    if (!/^\d{4}$/.test(cells[0]!) || cells.length !== head.length) continue;
    const t = Date.UTC(Number(cells[0]), Number(cells[1]) - 1, Number(cells[2]), Number(cells[3]), Number(cells[4])) / 1000;
    const value = (i: number) => { const n = Number(cells[i]); return cells[i] === 'MM' || !Number.isFinite(n) || n < 0 || n >= 99 ? null : n; };
    if (!known(t)) continue;
    const twin = rows.get(t);
    rows.set(t, {t, ...Object.fromEntries(columns.map(({k, i}) => [k, twin && twin[k] !== value(i) ? null : value(i)]))});
  }
  if (!rows.size) throw Error('No readings in the NDBC file for ' + station);
  return [...rows.values()].sort((a, b) => a.t - b.t);
}
/** Minutes without a reading: in every gap, from 6 am to the first reading and from the last to 1 pm included, the time beyond the buoy's usual spacing. */
export function missingMinutes(times: number[], start: number, end: number, every: number): number {
  const points = [start, ...times, end];
  return points.slice(1).reduce((sum, t, i) => sum + Math.max(0, (t - points[i]!) / 60 - every), 0);
}
/** Every reading of the morning in knots at 10 m or feet, to a thousandth. */
const converted = (file: Pick<OutcomeFile, 'readings'>) => [
  ...file.readings['46011'].flatMap(([at, wind, gust]) => [{what: 'wind' as Key, at, raw: wind}, {what: 'gust' as Key, at, raw: gust}]),
  ...file.readings['46215'].map(([at, sea]) => ({what: 'sea' as Key, at, raw: sea})),
].flatMap(({what, at, raw}) => raw === null ? [] : [{what, at, value: thousandth(raw * BUOYS[what].factor)}]);
/** The highest reading of each kind over its bar, before `until`. */
const highest = (rows: Over[], bar: (key: Key) => number, until: number): Over[] =>
  KEYS.flatMap(k => rows.filter(r => r.what === k && r.value > bar(k) && seconds(r.at) < until).sort((a, b) => b.value - a.value).slice(0, 1));
/** Was the call right? "Within" answers for the hours before the one it named, "above" for the whole morning, "close" for nothing. */
export function scoreBoat(boat: BoatCall, rows: Over[]): Score {
  const {said} = boat, within = said === 'within' || said === 'within-until';
  if (uncalled(boat)) return {outcome: 'not scored', over: []};
  const over = highest(rows, k => boat[k] + (within ? ALLOWED[k] : 0), said === 'within-until' ? seconds(boat.near!) : Infinity);
  return {outcome: said === 'close' ? 'not counted' : (over.length > 0) === within ? 'wrong' : 'right', over};
}
const uncalled = (boat: BoatCall) => boat.said === 'no call: advisory' || boat.said === 'could not check';
/** The file of one afternoon, every reading from 6 am to 1 pm included. `call` is null when that evening left no call. `zones` holds
 * the alerts as read again after the morning: an advisory that came overnight leaves the morning out, and so do alerts nobody could read. */
export function makeOutcome(date: string, now: number, buoys: {'46011': BuoyRow[]; '46215': BuoyRow[]}, call: CallFile | null, zones: ZoneRead[]): OutcomeFile {
  const hours = morningHours(date), start = hours[0]!, end = hours.at(-1)!;
  if (now <= end) throw Error('The morning of ' + date + ' is not over');
  const during = (rows: BuoyRow[]) => rows.filter(r => r.t >= start && r.t <= end);
  const wind = during(buoys['46011']), sea = during(buoys['46215']);
  const readings: OutcomeFile['readings'] = {'46011': wind.map(r => [iso(r.t), r.wind ?? null, r.gust ?? null]), '46215': sea.map(r => [iso(r.t), r.sea ?? null])};
  const missing_minutes = Object.fromEntries(KEYS.map(k => [k, missingMinutes((k === 'sea' ? sea : wind).filter(r => known(r[k])).map(r => r.t), start, end, BUOYS[k].every)])) as Record<Key, number>;
  const complete = KEYS.every(k => missing_minutes[k] <= MISSING_ALLOWED), rows = converted({readings});
  // A morning without a single call has nothing to score, so its alerts don't matter any more.
  const reads = ZONES.map(zone => zones.find(z => z.zone === zone) ?? {zone, read_at: now, alerts: null, failed: 'not read'});
  const alerts = call && !call.boats.every(uncalled) ? {zones: reads.map(zoneRow), listed: reads.flatMap(z => laterAlerts(z, start, end))} : null, scored = complete && secondLook({alerts}) === 'clear';
  const gone = Object.values(buoys).some(list => list.length && list[0]!.t > end);
  return {schema_version: 1, date, read_at: iso(now), readings, missing_minutes, complete, ...(gone ? {why: 'read too late: the buoy file no longer reached back to this morning'} : {}), alerts,
    boats: (call?.boats ?? []).map(boat => scored ? scoreBoat(boat, rows) : {outcome: 'not scored', over: []})};
}

// ---- the page's numbers ------------------------------------------------------------

/** `advised`: an advisory that came after the call. `unread`: the alerts could not be read again. */
export type State = 'scored' | 'waiting' | 'missing' | 'advisory' | 'advised' | 'unchecked' | 'unread' | 'late';
export interface Morning {date: string; state: State; written_at: string | null; read_at: string | null; advisories: string[]; highest: Record<Key, number | null> | null; missing_minutes: Record<Key, number> | null; why: string | null; boats: (BoatCall & Score)[]}
export interface Summary {schema_version: 1; from: string; made_at: string; days: Record<State, number>;
  /** Of the mornings an advisory after the call left out: those with enough readings to judge, and of these the ones on which the rules
   * would have found a call wrong. */
  advised: {judged: number; wrong: number};
  within: {calls: number; wrong: Record<Key, number>}; above: {calls: number; wrong: number}; close: {calls: number}; mornings: Morning[]}

/** Everything the page shows, from the archive alone. Counts cover every morning since the first; `mornings` holds the last 30, newest
 * first. A morning comes in when it is over, at 1 pm: a call for a morning still ahead would read like advice. */
export function summarize(from: string, now: number, calls: CallFile[], outcomes: OutcomeFile[]): Summary {
  const callOf = new Map(calls.map(c => [c.date, c])), outcomeOf = new Map(outcomes.map(o => [o.date, o])), here = pacific(now);
  // A later start never hides a morning that is already in the archive.
  const first = [from, ...callOf.keys(), ...outcomeOf.keys()].sort()[0]!, last = here.hour >= LAST_HOUR ? here.date : shift(here.date, -1);
  const mornings: Morning[] = [];
  const advised = {judged: 0, wrong: 0};
  for (let date = first; date <= last; date = shift(date, 1)) {
    const call = callOf.get(date), outcome = outcomeOf.get(date), rows = outcome ? converted(outcome) : [], top = (k: Key) => higher(...rows.filter(r => r.what === k).map(r => r.value));
    const look = outcome && secondLook(outcome);
    const state: State = !call ? 'late' : call.boats.every(b => b.said === 'no call: advisory') ? 'advisory' : call.boats.every(b => b.said === 'could not check') ? 'unchecked' : !outcome ? 'waiting' : look === 'advised' ? 'advised' : !outcome.complete ? 'missing' : look === 'unread' ? 'unread' : 'scored';
    if (state === 'advised' && outcome!.complete) { advised.judged++; if (call!.boats.some(b => scoreBoat(b, rows).outcome === 'wrong')) advised.wrong++; }
    mornings.push({date, state, written_at: call?.written_at ?? null, read_at: outcome?.read_at ?? null, advisories: [...new Set([...(call?.alerts.listed ?? []), ...(outcome?.alerts?.listed ?? [])].filter(a => a.counts).map(a => a.event ?? 'NWS alert'))],
      highest: outcome ? {wind: top('wind'), gust: top('gust'), sea: top('sea')} : null, missing_minutes: outcome?.missing_minutes ?? null, why: outcome?.why ?? null,
      boats: (call?.boats ?? []).map((boat, i) => ({...boat, ...(outcome?.boats[i] ?? {outcome: 'not scored', over: []})}))});
  }
  const scored = mornings.filter(m => m.state === 'scored').flatMap(m => m.boats), within = scored.filter(b => b.said === 'within' || b.said === 'within-until'), above = scored.filter(b => b.said === 'above' || b.said === 'close-then-above');
  const wrong = (k: Key) => within.filter(b => b.over.some(o => o.what === k)).length, days = (state: State) => mornings.filter(m => m.state === state).length;
  return {schema_version: 1, from: first, made_at: iso(now), days: {scored: days('scored'), waiting: days('waiting'), missing: days('missing'), advisory: days('advisory'), advised: days('advised'), unchecked: days('unchecked'), unread: days('unread'), late: days('late')}, advised,
    within: {calls: within.length, wrong: {wind: wrong('wind'), gust: wrong('gust'), sea: wrong('sea')}}, above: {calls: above.length, wrong: above.filter(b => b.outcome === 'wrong').length},
    close: {calls: scored.filter(b => b.said === 'close').length}, mornings: mornings.slice(-30).reverse()};
}
