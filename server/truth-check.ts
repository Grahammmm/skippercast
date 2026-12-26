// The daily truth check and the sales stop (K-06). At 5 am Pacific the Worker's own timer asks the real trip check about a fixed set of made-up
// trips: the inshore forecast points, seven days, every species in season. Too few answers, or none by 5:30, and nobody can buy.
//
//   cron (every 15 min) -> truthCheck: once a day, one row in truth_checks -> a message for Graham when sales are stopped (tellGraham, K-08)
//   code that sells (K-12) -> maySell: worked out from the stored days each time it is asked, so a timer that never fires stops sales too
//
// The made-up trips live in this file's memory only. They are never saved, queued, sent or counted. docs/cloudflare.md, "Daily truth check".
import {finite, tripRules, windowInstants} from './alert-policy.ts';
import type {AlertTrip, Assessment} from './alert-policy.ts';
import {assess, inputsOf as tripInputs} from './trips.ts';
import {tripDaily} from './trip-feed-read.ts';
import {readFeed} from './feeds.ts';
function publicFeed(feeds: Map<string,Promise<ExternalJSON>>, url: string): Promise<ExternalJSON> {
  if (!feeds.has(url)) feeds.set(url, readFeed(url).catch(() => null));
  return feeds.get(url)!;
}
import {feedAgeMinutes} from './watchdog.ts';
import {regions} from './config.ts';
import {db} from './http.ts';
import type {Env} from './env.ts';
import type {ExternalJSON, Region, TripRow} from './types.ts';

const ZONE = 'America/Los_Angeles', REGION = 'morro-bay';
/** Minutes after midnight, Pacific: the run is due, and the hour by which its result must be there. */
const DUE = 5 * 60, DEADLINE = 5 * 60 + 30;
/** The share of the set that must be answered, in percent. */
export const PASS = 95;
const DAYS = 7;
/** Every trip of the set: 6 am to 1 pm, for the second boat of the public record. No boat length, so every Coast Guard restriction counts. */
const TRIP = {start_hour: 6, end_hour: 13, wind_limit: 12, gust_limit: 18, sea_limit: 6} as const;

const clock = new Intl.DateTimeFormat('en-CA', {timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
/** The Pacific day and minutes after its midnight. The clocks change at 2 am, so 5:00 and 5:30 are there once on every day. */
function pacific(at: number): {day: string; minute: number} {
  const p = Object.fromEntries(clock.formatToParts(at).map(({type, value}) => [type, value]));
  return {day: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute)};
}
const plusDays = (day: string, n: number): string => new Date(Date.parse(day + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);

export interface Miss {point: string; day: string; species: string; reason: string}
/** Minutes. Null: there is none, or it could not be read. */
export interface Ages {/** Since our forecast was built. */ feed: number | null; /** Since the state's pages were last checked. */ rules: number | null;
  /** Since the saved-trip checks were last queued. */ queue: number | null; /** The oldest message still waiting to go out. */ waiting: number | null;
  /** Since a phone's push service last accepted a message. */ receipt: number | null}
export interface TruthRow {day: string; finished_at: string | null; answered: number | null; total: number | null; green: number | null; misses: string | null; ages: string | null;
  message: string | null; opened_at: string | null; opened_by: string | null}

/** In season on that day, by the reviewed rules the trip check itself reads. `unconfirmed` stays in the set, and is not answered. */
function seasonOn(region: Region, rules: ExternalJSON, species: string, day: string, now: number): {state: 'in' | 'closed' | 'unconfirmed'; notes: string[]} {
  const times = windowInstants(day, region.timezone, TRIP.start_hour, TRIP.end_hour);
  // Reef is two species to the state. One that can't be read must not hide behind the other's closed season.
  const read = (species === 'reef' ? ['lingcod', 'rockfish'] : [species]).map((id): {closed: boolean; open: string[]} => {
    try {
      const {legal, rules: notes} = tripRules({...TRIP, point: '', date: day, species: id}, region, rules, times, now), window = rules?.species?.[id]?.windows.find((w: ExternalJSON) => day >= w.start && day <= w.end);
      // An opening that still needs its review isn't confirmed, also when the season has a restriction: tripRules then names only that.
      const open = [...legal === 'unverified' ? notes.filter(note => note !== window?.restriction) : [], ...window?.requires_opening_review ? ['Scheduled opening needs review'] : []];
      return {closed: legal === 'closed', open: [...new Set(open)]};
    } catch { return {closed: false, open: ['Rules can\'t be read']}; }
  });
  const notes = [...new Set(read.flatMap(r => r.open))];
  // Rules that were edited after their review: the site shows "Check rules" for all of them (web/regs.ts).
  if (!notes.length && rules?.rules_review_status !== 'reviewed') notes.push('Rules not reviewed');
  return {state: notes.length ? 'unconfirmed' : read.some(r => r.closed) ? 'closed' : 'in', notes};
}

/** Why a trip has no answer. Null: it has one, a result or a reason that isn't ours to fix (an NWS warning, a Coast Guard restriction, a hazardous entrance). */
export function missing({call, entrance, unchecked, issues}: Assessment): string | null {
  if (!call || call.blocks.includes('unchecked')) return `Could not check${unchecked ? ' ' + unchecked : ''}: ${issues.join('; ') || 'no reason given'}`;
  if (entrance?.blocks && entrance.kind === 'not-checked') return 'The Coast Guard\'s bar report has not been read for a day';
  return call.result || call.blocks.some(b => b === 'nws' || b === 'coast-guard' || b === 'entrance') ? null : 'No result and no reason';
}

/** `silent`: species without one answered trip. An empty set proves nothing. */
export const isGreen = (answered: number, total: number, silent: string[]): boolean => total > 0 && answered * 100 >= PASS * total && !silent.length;

/** The set, asked. Nothing is stored here. An input that can't be asked for at all throws: that is no result, and the next timer run tries again. */
async function askAll(env: Env, now: number): Promise<{total: number; misses: Miss[]; silent: string[]; ages: Ages}> {
  const region = regions[REGION]!, feeds = new Map(), daily = await tripDaily(feeds, region);
  // Older small copies omitted the review status and check time. Don't guess either.
  const rules = daily?.regulations?.rules_review_status != null && daily.regulations.checked_at != null
    ? daily.regulations : (await publicFeed(feeds, region.daily_feed))?.regulations;
  // A late run starts with tomorrow: this morning's trip is out by then.
  const {day, minute} = pacific(now), first = minute < TRIP.start_hour * 60 ? 0 : 1;
  const days = Array.from({length: DAYS}, (_, i) => plusDays(day, first + i));
  const set = region.species.flatMap(species => days.map(d => ({species, day: d, season: seasonOn(region, rules, species, d, now)}))).filter(s => s.season.state !== 'closed');
  const misses: Miss[] = [], answered = new Set<string>();
  let total = 0, feed = -Infinity;
  for (const {id: point} of region.forecast_points.filter(p => !p.offshore)) {
    const about: AlertTrip = {...TRIP, point, species: '', date: ''}, inputs = await tripInputs(env, about as TripRow, region, now, feeds);
    feed = Math.max(feed, feedAgeMinutes(inputs[0], now));
    for (const {species, day: date, season} of set) {
      total++;
      let reason: string | null;
      try {
        reason = missing(assess({...about, species, date} as TripRow, region, ...inputs, null, now));
        if (season.state === 'unconfirmed') reason = ['Season not confirmed: ' + season.notes.join('; '), ...reason ? [reason] : []].join('. ');
      } catch (error) { reason = 'The check failed: ' + String((error as Error)?.message).slice(0, 200); }
      if (reason) misses.push({point, day: date, species, reason}); else answered.add(species);
    }
  }
  const minutes = (at: unknown) => { const t = typeof at === 'string' ? Date.parse(at) : NaN; return finite(t) ? Math.max(0, Math.round((now - t) / 60000)) : null; };
  const kept = await db(env).prepare("SELECT (SELECT value FROM job_state WHERE key='trip_checks.slot') AS queued,(SELECT MIN(created_at) FROM alert_events WHERE status='pending') AS waiting,(SELECT MAX(attempt_at) FROM delivery_receipts WHERE status='accepted') AS receipt")
    .first<{queued: string | null; waiting: string | null; receipt: string | null}>();

  return {total, misses, silent: [...new Set(set.map(s => s.species))].filter(s => !answered.has(s)),
    ages: {feed: finite(feed) ? Math.round(feed) : null, rules: minutes(rules?.checked_at), queue: minutes(kept?.queued), waiting: minutes(kept?.waiting), receipt: minutes(kept?.receipt)}};
}

export interface Sales {open: boolean; /** Why not, in words for Graham. */ why: string | null; /** The green day his tap would start sales on. Null: a tap does nothing now. */ start: string | null}
const inTime = (row: TruthRow): boolean => { const at = pacific(Date.parse(row.finished_at!)); return at.day === row.day && at.minute < DEADLINE; };
const share = (row: Pick<TruthRow, 'answered' | 'total'>): string => row.total ? `${Math.floor(row.answered! / row.total * 1000) / 10}%` : 'none';   // never rounded up to a pass
/**
 * Sales are open only while every morning since Graham's last tap came in green and in time. So a red morning, a late one and one that never came
 * each stop them until a later green one and a new tap. Before the very first tap they are stopped as well. `rows`: every day since that tap.
 */
export function salesFrom(rows: TruthRow[], now: number): Sales {
  const {day: today, minute} = pacific(now), byDay = new Map(rows.map(row => [row.day, row])), result = (day: string) => { const row = byDay.get(day); return row?.finished_at ? row : null; };
  const stopped = (why: string, start: string | null = null): Sales => ({open: false, why, start});
  // Today's result counts as soon as it is there. Until 5:30 yesterday's still does.
  const current = result(today) ?? (minute < DEADLINE ? result(plusDays(today, -1)) : null);
  if (!current) return stopped(minute < DEADLINE ? 'There is no result from yesterday morning.' : 'There was no result by 5:30 this morning.');
  if (!current.green) return stopped(`On ${current.day} ${share(current)} of the test trips were answered. It takes ${PASS}%, and an answer for every species.`);
  const tapped = rows.filter(row => row.green && row.finished_at && row.opened_at).map(row => row.day).sort().at(-1);
  if (!tapped) return stopped('This needs your tap to start.', current.day);
  for (let day = plusDays(tapped, 1); day <= current.day; day = plusDays(day, 1)) {
    const row = result(day);
    if (!row?.green || !inTime(row)) return stopped(`Sales stopped on ${day}: ${!row ? 'there was no result' : row.green ? 'the result came after 5:30' : `${share(row)} was answered, and it takes ${PASS}% with every species`}. The check is green again, so your tap starts them.`, current.day);
  }
  return {open: true, why: null, start: null};
}
const COLUMNS = 'day,finished_at,answered,total,green,misses,ages,message,opened_at,opened_by';
/** Every day since the last tap; without one, the last two weeks (today's or yesterday's is all that counts then). */
async function since(env: Env, now: number): Promise<TruthRow[]> {
  return (await db(env).prepare(`SELECT ${COLUMNS} FROM truth_checks WHERE day>=COALESCE((SELECT MAX(day) FROM truth_checks WHERE opened_at IS NOT NULL),?) ORDER BY day`).bind(plusDays(pacific(now).day, -14)).all<TruthRow>()).results;
}
export const salesNow = async (env: Env, now = Date.now()): Promise<Sales> => salesFrom(await since(env, now), now);
/** May we sell now? The one question for code that takes money: ask right before each sale and keep no answer. When it can't be worked out, no. */
export async function maySell(env: Env, now = Date.now()): Promise<boolean> {
  try { return (await salesNow(env, now)).open; }
  catch (error) { console.error('Sales stopped: the truth check can\'t be read', {reason: String((error as Error)?.message).slice(0, 200)}); return false; }
}
/** Graham's tap, for the green day he was looking at. False: that day can't start sales now, and nothing is stored. */
export async function startSales(env: Env, day: unknown, by: string, now = Date.now()): Promise<boolean> {
  if ((await salesNow(env, now)).start !== day || typeof day !== 'string') return false;
  const done = await db(env).prepare('UPDATE truth_checks SET opened_at=?,opened_by=? WHERE day=? AND green=1 AND finished_at IS NOT NULL AND opened_at IS NULL').bind(new Date(now).toISOString(), by, day).run();
  if (done.meta.changes) console.log(JSON.stringify({event: 'sales_started', day}));
  return done.meta.changes > 0;
}

/** `message`: what is stored in the day's row and shown in the admin. */
export interface Notice {day: string; message: string}
/**
 * K-08: THE SENDER GOES HERE. Called once for each message, after it is stored: when a morning stops sales, when 5:30 passes without a result, and when a
 * green one waits for his tap. Today it sends nothing, and Graham sees the message in the admin under Sales.
 */
export async function tellGraham(_env: Env, _notice: Notice): Promise<void> {}

const nameOf = (species: string): string => species[0]!.toUpperCase() + species.slice(1);
/** "Halibut, 28 trips: Season not confirmed: ...", the most frequent first. */
export function missLines(misses: Miss[]): string[] {
  const groups = new Map<string, {species: string; reason: string; n: number}>();
  for (const {species, reason} of misses) { const key = species + ' ' + reason, group = groups.get(key) ?? {species, reason, n: 0}; group.n++; groups.set(key, group); }
  return [...groups.values()].sort((a, b) => b.n - a.n).map(g => `${nameOf(g.species)}, ${g.n} ${g.n === 1 ? 'trip' : 'trips'}: ${g.reason}.`);
}
const HOW = 'Sales start again after a green morning and your tap in the admin, under Sales.';
function messageFor(row: TruthRow, misses: Miss[], silent: string[], sales: Sales): string | null {
  if (sales.open) return null;
  const counts = `${row.answered} of ${row.total} test trips were answered (${share(row)}).`;
  if (row.green) return `SkipperCast is not selling. This morning's check is green: ${counts} Tap "Start sales" in the admin, under Sales.`;
  const lines = missLines(misses);
  return [`SkipperCast is not selling. ${counts} It takes ${PASS}%, and an answer for every species.`, ...silent.length ? [`No answer at all: ${silent.map(nameOf).join(', ')}.`] : [],
    ...lines.slice(0, 6), ...lines.length > 6 ? [`And ${lines.length - 6} more, in the admin.`] : [], HOW].join('\n');
}

export type TruthOutcome = 'not-yet' | 'done' | 'green' | 'red' | 'no-db';
/**
 * One timer run. From 5 am until the day has its result; then nothing more that day, so a second run can't turn a red morning green. The result is one
 * write at the end: a run that stops halfway leaves nothing behind, and the next quarter hour starts over. Of two runs at once the first to write counts.
 */
export async function truthCheck(env: Env, now = Date.now(), tell: typeof tellGraham = tellGraham): Promise<TruthOutcome> {
  const {day, minute} = pacific(now);
  if (minute < DUE) return 'not-yet';
  if (!env.DB) return 'no-db';
  const rows = await since(env, now);
  if (rows.some(row => row.day === day && row.finished_at)) return 'done';
  if (minute >= DEADLINE) {
    const message = `SkipperCast is not selling. The morning check had no result by 5:30. It tries again every 15 minutes.\n${HOW}`;
    if ((await db(env).prepare('INSERT INTO truth_checks(day,message) VALUES(?,?) ON CONFLICT(day) DO NOTHING').bind(day, message).run()).meta.changes) await tell(env, {day, message});
  }
  const {total, misses, silent, ages} = await askAll(env, now), answered = total - misses.length, finished = Date.now();
  const green = isGreen(answered, total, silent);
  const row: TruthRow = {day, finished_at: new Date(finished).toISOString(), answered, total, green: green ? 1 : 0, misses: JSON.stringify(misses), ages: JSON.stringify(ages), message: null, opened_at: null, opened_by: null};
  row.message = messageFor(row, misses, silent, salesFrom([...rows.filter(r => r.day !== day), row], finished));
  const written = await db(env).prepare(`INSERT INTO truth_checks(day,finished_at,answered,total,green,misses,ages,message) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET finished_at=excluded.finished_at,answered=excluded.answered,
    total=excluded.total,green=excluded.green,misses=excluded.misses,ages=excluded.ages,message=excluded.message WHERE truth_checks.finished_at IS NULL`)
    .bind(day, row.finished_at, answered, total, row.green, row.misses, row.ages, row.message).run();
  if (!written.meta.changes) return 'done';
  console.log(JSON.stringify({event: 'truth_check', day, answered, total, green, silent}));
  if (row.message) await tell(env, {day, message: row.message});
  return green ? 'green' : 'red';
}

/** The admin's Sales page: how it stands, and the last two weeks. */
export async function salesReport(env: Env, now = Date.now()): Promise<Sales & {checked_at: string; days: (Omit<TruthRow, 'misses' | 'ages' | 'opened_by' | 'green'> & {green: boolean | null; share: string | null; misses: Miss[]; summary: string[]; ages: Ages | null})[]}> {
  const recent = (await db(env).prepare(`SELECT ${COLUMNS} FROM truth_checks ORDER BY day DESC LIMIT 14`).all<TruthRow>()).results;
  return {...await salesNow(env, now), checked_at: new Date(now).toISOString(), days: recent.map(({opened_by: _, ...row}) => {
    const misses = JSON.parse(row.misses ?? '[]') as Miss[];
    return {...row, green: row.finished_at ? row.green === 1 : null, share: row.finished_at ? share(row) : null, misses, summary: missLines(misses), ages: JSON.parse(row.ages ?? 'null') as Ages | null};
  })};
}
