// Erase one boat when its owner asks (docs/plans/charter-fleet/design.md § 5 Retention; CF-30).
//
//   GET  /api/admin/fleet/vessels/:id/erase        what would go: the boat's name, rows per table, the other stores, look-alikes
//   POST /api/admin/fleet/vessels/:id/erase        {confirm_name: <the boat's exact name>, cannot_be_undone: true, only_this_boats?: [<number key>]}
//   POST /api/admin/fleet/vessels/:id/legal-demand {reason} hides the boat and erases nothing; {release: true} ends the demand
//   GET  /api/admin/fleet/erasures                 the audit lines with each store's deadline and receipt, and the text for the owner
//   POST /api/admin/fleet/erasures/:id/receipt     {store, removed} for a store a person clears
//   POST /api/admin/fleet/erasures/:id/confirm     {only_this_boats: <number key>}: a number left open is only this boat's after all
//   POST /api/fleet/jobs/erasures                  {receipts: [{erasure_id, store, region, removed, remaining, undecided?}]} from the box
//
// In the database an erase is one D1 batch, so it is complete or it did not happen. The batch adds the boat to
// the do-not-collect list, deletes or blanks every row about it (RULES below names every table), writes the
// audit line and opens one job per store outside the database. Every statement in it runs only while the batch's
// own audit line exists, and that line is written only while the boat is there and under no legal demand: a
// second erase at the same time, or a legal demand that got in first, makes the whole batch do nothing.
//
// The other stores follow (OUTSIDE). settle() clears the ones the Worker reaches, at once and from the 15-minute
// cron; the box clears its files and posts receipts; a person records the rest. An erase is finished only when
// every receipt is in and a last look at the tables finds nothing: a write that was already under way when the
// batch ran is caught there. A box job names the regions the boat can be in and is done when each of them has sent its
// receipt. What a program cannot decide there (a namesake, or not?) is counted, and a person signs for that store.
//
// Another boat's rows are never deleted. What proves a row to be the boat's own is written down once, in DoNotCollect.whose: its id, document or
// hull number, or a radio number, call sign, state registration or bare name that a person confirmed for this erase. No program can know that such a
// number never was another boat's, so the preview shows each one with what the database knows of it (`numbers`), and he says so or leaves it open. One
// that the database gives to another boat too cannot be confirmed. His word is about this boat only: when a boat erased before had the same number or
// name, what nothing else ties to a boat goes only when he said so of both (`agreed` in do-not-collect.ts). What is open deletes nothing: its rows stay, no page shows them, nobody collects them,
// and the line 'open-numbers' names it until he confirms it there (confirmNumber) or signs that the rows stay. A confirmed one still leaves a row that
// says another boat; that is on the line 'unsure-rows'. A number or name that another boat has too is not refused: the list has it as 'shared', with this boat's open answer.
//
// The stored graphic and the pictures of a post go only with a post that is the boat's alone. A roundup or a post of another boat keeps them, and
// is not published, nor its picture shown, while the line 'shared-posts' is open (barredPosts): the picture may still say the boat.
//
// A text of somebody else loses the boat's name only while it still says what was read (rewrite). One that was edited in between
// is read again, a few times; after that the job 'edited-texts' stays open and the cron goes on. No newer text is overwritten.
//
// Rows of another boat that is under a legal demand are never changed (HELD_ROWS). If one of them holds the erased boat,
// the job 'held-records' stays open and waits for the lawyer: settle() clears those rows once the demand is released.
//
// A database restored from before an erase holds the boat again and lacks its list entries. A copy of the list is
// kept in private storage, and restoredGuard() compares the two, key by key and on every request, before any page or route that
// can show a boat answers: the boat is erased again first and only then is what the database lacks put back, or the request fails
// closed. The mark SWEEPING is written before the first change and goes when all of it has succeeded, so a stop anywhere is seen.
// A listed boat that may not be erased then, because its operator has another boat under a legal demand, is hidden instead, and
// the job 'hidden-boat' waits for the lawyer; the first sweep after the release erases it.
// Without the bucket (ENABLE_ADVISOR off) there is no such copy: the list-copy job stays open and no erase finishes.
import {body, json} from '../http.ts';
import {degradedUnavailable, recordReads} from '../cost-ceiling.ts';
import {randomId} from '../advisor/ids.ts';
import {clearClosed} from './page-requests.ts';
import {closedBoats} from './closed.ts';
import {mayNameSql, postPhotosSql} from './display.ts';
import type {AdminOutcome} from '../advisor/admin/skippers.ts';
import {PAGES_VERSION_KEY, pagesVersionWrite} from '../advisor/intake/reports.ts';
import {GRAPHIC_PREFIX} from '../advisor/media.ts';
import type {Env} from '../env.ts';
import {addKeys, agreed, alike, beside, boatsOf, DoNotCollect, joined, KEEPS, listKey, loadList, normal, OWN, sign, KINDS} from './do-not-collect.ts';
import type {Entry, Keys, Kind, Spot} from './do-not-collect.ts';

type Sql = string | number | null;
type Cond = {sql: string; args: Sql[]};
/** set (with its args): change these columns instead of deleting the row. newer: the rows it was made for that say something else by now, and so stay. */
type Step = {table: string; where: Cond; set?: string; args?: Sql[]; newer?: Cond};
const HEX32 = /^[0-9a-f]{32}$/;
const HOUR = 3600e3;

/**
 * What an erase does with every table that can hold something about a boat. tests/test_fleet_erase.mjs reads the
 * migrated schema and fails for a fleet_ table, or any table with a boat, trip, MMSI or operator column, that is
 * not here: a new table needs a decision before it ships.
 */
export const RULES: Readonly<Record<string, string>> = {
  fleet_vessels: 'the boat, and any second row with the same document number or hull id, or with its confirmed state registration and nothing that says another boat',
  fleet_vessel_facts: 'its facts; its name goes out of a fact of another boat', fleet_aliases: 'its names; the same name as another boat\'s old one stays, and a person looks at it', fleet_offerings: 'its trips for sale; its name goes out of the text of any other',
  fleet_departures: 'its dated trips, not one another boat runs for it; its name goes out of the text of any other', fleet_link_clicks: 'its click counts', fleet_page_requests: 'what its owner asked to fix or remove; its name goes out of a request about another boat', fleet_changes: 'its changes; its name goes out of a change of another boat',
  fleet_reviews: 'reviews about it; its name goes out of a review of another boat', fleet_ais_watch: 'its radio numbers, and an unmatched one with its confirmed number or call sign; a rejected match, or a guess that sends another name, loses only the id; any other one waits for a person', fleet_trips: 'its trips, by boat; one of another boat under its radio number stays, and a person looks at it',
  fleet_segments: 'of its trips', fleet_events: 'its own', fleet_segment_labels: 'of its trips; its name goes out of the text of any other', fleet_trip_reports: 'of its trips and its own reports',
  fleet_aggregates: 'every cell of the seasons it was seen in; the processor builds them again without it',
  fleet_operators: 'the operator when this was its only boat, else its name goes out of the score',
  fleet_outreach: 'notes only about it, and every note of an operator with no other boat; its name goes out of any other note, which stays', fleet_runs: 'its name goes out of the details of a run',
  fleet_legal_holds: 'a demand that was released', advisor_boats: 'the linked advisor boat', advisor_crew: 'its crew', advisor_contacts: 'the link from its people to the boat is blanked; the person and their chat stay, and go with "forget me"', advisor_reports: 'its reports; its name goes out of the notes of any other',
  advisor_report_edits: 'of its reports', advisor_media: 'its photos', advisor_posts: 'its posts; its name goes out of a post about several boats, which stays with its pictures and is not published before a person has looked', advisor_post_stats: 'of its posts', advisor_reviews: 'reviews of any of these; its name goes out of the note of any other',
  advisor_review_events: 'of those reviews', advisor_daily_answers: "saved answers for its port, which may name it", job_state: "advisor keys that carry the id of its advisor boat, its photos or a post that is its alone, and a saved conversation step about it; its name goes out of any other",
  advisor_messages: "other people's chats: its name goes out of the text, the chat stays",
  // Kept, with the reason.
  fleet_ais_hours: 'kept: message counts per hour, no boat', fleet_do_not_collect: 'kept: how the boat is recognised, as hashes',
  fleet_erasures: 'kept: when, who and how many rows, never which boat', fleet_erasure_jobs: 'kept: stores and receipts, never which boat, except while a record under a legal demand still holds it',
};

type Who = 'worker' | 'clock' | 'box' | 'person' | 'lawyer';
/** Every region a fleet collector runs for: a regions/<id>/fleet.json each (tests/test_fleet_erase.mjs compares). */
export const FLEET_REGIONS: readonly string[] = ['CA', 'OR'];
/** The stores outside these tables, who clears each, and by when. */
export const OUTSIDE: Readonly<Record<string, {who: Who; hours: number; what: string}>> = {
  photos: {who: 'worker', hours: 1, what: 'photos of the boat, pictures made for its own posts, and data exports of its people, in private storage'},
  'list-copy': {who: 'worker', hours: 1, what: 'the copy of the do-not-collect list that survives a database restore'},
  'page-cache': {who: 'clock', hours: 1, what: 'saved copies of public pages and the site map, which expire within an hour'},
  'box-ais': {who: 'box', hours: 1, what: 'radio positions and the trips made from them, on our own computer'},
  'box-archive': {who: 'box', hours: 1, what: 'the long-term archive of radio positions, on our own computer'},
  'box-registry': {who: 'box', hours: 1, what: 'files of the weekly boat search, imports, profiles, page copies, reports and the practice list, on our own computer'},
  'box-private-map': {who: 'box', hours: 1, what: 'daily counts and the private map made from them, on our own computer'},
  'box-schedules': {who: 'box', hours: 1, what: 'saved schedules, on our own computer'},
  'box-papers': {who: 'person', hours: 24, what: 'pictures and PDFs in the research folder on our own computer, which a program cannot search'},
  'feed-history': {who: 'person', hours: 24, what: 'older daily feed files that name the boat: on the data branch, and every old version in feed storage'},
  'social-posts': {who: 'person', hours: 24, what: 'posts about the boat on our Instagram and Facebook pages'},
  'held-records': {who: 'lawyer', hours: 24, what: 'records of another boat that is under a legal demand and that name this one'},
  'hidden-boat': {who: 'lawyer', hours: 24, what: 'the boat itself: an old copy of the database brought it back, and another boat of its operator is under a legal demand, so it is hidden, not erased'},
  'edited-texts': {who: 'worker', hours: 1, what: 'notes and messages that somebody changed while the boat was erased, tried again every 15 minutes'},
  'unsure-texts': {who: 'person', hours: 24, what: 'texts of others that may name the boat: one word that can be a common one, or a part of a longer name'},
  'unsure-rows': {who: 'person', hours: 24, what: 'records of another boat, or perhaps of one, with a radio number, call sign, registration or old name of this boat: they stay as they are, and such a number is not on the do-not-collect list'},
  'shared-posts': {who: 'person', hours: 24, what: 'posts that also show another boat, or may be about this one: their pictures stay, and they are not published before you have looked at them'},
  'open-numbers': {who: 'person', hours: 24, what: 'radio numbers, call signs, registrations and names of this boat that nobody has confirmed yet: what is stored under them stays, and is not shown. Confirm each one that is only this boat’s; sign when the rest may stay'},
  'unmatched-radios': {who: 'person', hours: 24, what: 'radios no boat was matched to that send its name: this boat, or another one with the same name'},
};
const BOX = Object.keys(OUTSIDE).filter(store => OUTSIDE[store]!.who === 'box');
/** Stores that an erase only sometimes has. */
const SOMETIMES = ['open-numbers', 'held-records', 'hidden-boat', 'edited-texts', 'unsure-texts'];
/** Copies nobody can edit, which go after a fixed time. */
export const FIXED_TIME = [
  {store: 'database history', days: 30}, {store: 'database exports made before an update', days: 90}, {store: 'click statistics', days: 92}, {store: 'server logs', days: 7}, {store: 'new chats in which someone names the boat', days: 180}, {store: 'data exports of people who are with another boat too', days: 7},
] as const;

/** The answers for the owner. `left` follows the first one when a person signed for numbers that he did not confirm. Graham sends them himself; no code sends anything. */
export const OWNER_TEXT = {
  erased: 'Your boat is erased from SkipperCast: its page, trips, positions, reports, photos and contact details. It is also on our do-not-collect list, so our programs skip it from now on. ' +
    'Safety copies keep it for up to three months, then they are deleted. If we ever need one, we erase your boat again before anyone can see it. ' +
    'We also took its name out of the private chats people had with us. If someone names it in a new chat, that text goes within six months. ' +
    'The public history of our website code may still hold older notes, and we cannot change those today.',
  left: ' Some older private records carry a radio number, a registration or a name that other boats can have too. We don’t know whose they are, so we keep them, and we don’t show them.',
  hidden: 'Your boat is hidden on SkipperCast: its page, trips and positions are not shown to the public. It is not erased. We received a legal demand, so we have to keep the records until our lawyer says we may erase them. We will tell you when that changes.',
} as const;

const all = async <T>(db: D1Database, sql: string, ...args: Sql[]): Promise<T[]> => (await db.prepare(sql).bind(...args).all<T>()).results;
const J = JSON.stringify;
const IN = (col: string, values: readonly string[]): Cond => ({sql: `${col} IN (SELECT value FROM json_each(?))`, args: [J(values)]});
const or = (...cs: Cond[]): Cond => ({sql: `(${cs.map(c => c.sql).join(' OR ')})`, args: cs.flatMap(c => c.args)});
const and = (...cs: Cond[]): Cond => ({sql: cs.map(c => c.sql).join(' AND '), args: cs.flatMap(c => c.args)});
const within = (col: string, table: string, c: Cond, pick = 'id'): Cond => ({sql: `${col} IN (SELECT ${pick} FROM ${table} WHERE ${c.sql})`, args: c.args});

/** The boats under a legal demand now. HOLDS is all of them as one text: a plan read under other demands than the batch finds is not carried out. */
const HELD_BOATS = 'SELECT vessel_id FROM fleet_legal_holds WHERE released_at IS NULL', HOLDS = `(SELECT json_group_array(vessel_id) FROM (${HELD_BOATS} ORDER BY vessel_id))`;
const heldTexting = `SELECT id FROM advisor_boats WHERE fleet_vessel_id IN (${HELD_BOATS})`, heldOperators = `SELECT operator_id FROM fleet_vessels WHERE operator_id IS NOT NULL AND id IN (${HELD_BOATS})`;
const heldOf = (table: string, column = 'boat_id', boats = heldTexting): string => `SELECT id FROM ${table} WHERE ${column} IN (${boats})`;
const byBoat = `vessel_id IN (${HELD_BOATS})`, byTexting = `boat_id IN (${heldTexting})`, byTrip = `trip_id IN (${heldOf('fleet_trips', 'vessel_id', HELD_BOATS)})`;
const byReview = `ref_id IN (${heldTexting} UNION ${heldOf('advisor_reports')} UNION ${heldOf('advisor_media')} UNION ${heldOf('advisor_posts')})`;
/** Which rows belong to a boat under a legal demand. The erase of another boat leaves them exactly as they are. */
const HELD_ROWS: Readonly<Record<string, string>> = {
  fleet_vessel_facts: byBoat, fleet_aliases: byBoat, fleet_link_clicks: byBoat, fleet_page_requests: byBoat, fleet_changes: byBoat, fleet_ais_watch: byBoat, fleet_trips: byBoat, fleet_offerings: byBoat, fleet_departures: byBoat, fleet_events: byBoat,
  fleet_segments: byTrip, fleet_segment_labels: byTrip, fleet_trip_reports: `(${byTrip} OR (report_kind='advisor' AND report_ref IN (${heldOf('advisor_reports')})))`,
  fleet_reviews: `subject_id IN (${HELD_BOATS} UNION ${heldTexting})`, fleet_outreach: `operator_id IN (${heldOperators})`, fleet_operators: `id IN (${heldOperators})`,
  advisor_reports: byTexting, advisor_media: byTexting, advisor_posts: byTexting, advisor_crew: byTexting, advisor_report_edits: `report_id IN (${heldOf('advisor_reports')})`, advisor_post_stats: `post_id IN (${heldOf('advisor_posts')})`,
  advisor_reviews: byReview, advisor_review_events: `review_id IN (SELECT id FROM advisor_reviews WHERE ${byReview})`,
  advisor_messages: `contact_id IN (SELECT id FROM advisor_contacts WHERE ${byTexting} UNION SELECT contact_id FROM advisor_crew WHERE ${byTexting} UNION SELECT owner_contact_id FROM advisor_boats WHERE owner_contact_id IS NOT NULL AND fleet_vessel_id IN (${HELD_BOATS}))`,
  job_state: `EXISTS (SELECT 1 FROM (${heldTexting} UNION ${heldOf('advisor_media')} UNION ${heldOf('advisor_posts')}) h WHERE instr(job_state.key,h.id)>0)`,
};
/** The rows of a step that may change, and those that belong to a boat under a legal demand. */
const free = ({table, where}: Step): Cond => HELD_ROWS[table] ? {sql: `(${where.sql}) AND NOT coalesce((${HELD_ROWS[table]}),0)`, args: where.args} : {sql: `(${where.sql})`, args: where.args};
const kept = ({table, where}: Step): Cond | null => HELD_ROWS[table] ? {sql: `(${where.sql}) AND coalesce((${HELD_ROWS[table]}),0)`, args: where.args} : null;

interface Boat {id: string; region: string; slug: string; name: string; name_norm: string; operator_id: string | null; uscg_doc: string | null; state_reg: string | null; hull_id: string | null; call_sign: string | null; mmsi: string | null}
const BOAT = 'id,region,slug,name,name_norm,operator_id,uscg_doc,state_reg,hull_id,call_sign,mmsi';

/**
 * Finds the boat's words in free text, but not inside a longer name another boat or operator has ("Example" in "Example II"). A name of
 * one word can be a fish or a place ("Halibut"): it is the boat's only alone or behind a word like "aboard" or "F/V"; `unsure` says that
 * it stands elsewhere, not in small letters, which a person has to look at. So does a longer name nobody has registered ("New Sea
 * Example"): the words beside it decide (`beside`, the same function as in DoNotCollect.found). `numbers` are certain wherever they stand.
 */
function finder(words: readonly string[], longer: readonly string[], numbers: readonly string[] = []): {has: (text: string) => boolean; without: (text: string) => string; unsure: (text: string) => boolean} {
  const every = [...new Set(words.map(w => w.trim().toLowerCase()).filter(w => w.length > 1))].sort((a, b) => b.length - a.length);
  // The comparison form of a longer name ("SEAEXAMPLE") is one word too, and no common one.
  const one = every.filter(w => /^\p{L}+$/u.test(w) && !every.some(o => o !== w && normal('name', o) === normal('name', w))), clean = every.filter(w => !one.includes(w));
  const keep = [...new Set(longer.map(w => w.trim().toLowerCase()))].filter(w => every.some(c => w !== c && w.includes(c)) && !every.includes(w)).sort((a, b) => b.length - a.length);
  const any = (ws: readonly string[]): string => `(?:${ws.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, L = '(?<![\\p{L}\\p{N}])', R = '(?![\\p{L}\\p{N}])';
  const exact = new Set(numbers.map(w => w.trim().toLowerCase()).filter(w => w.length > 1));
  const both = [...new Set([...keep, ...clean, ...exact])].sort((a, b) => b.length - a.length);   // the longest first, whosever it is
  const its = [...(both.length ? [L + any(both) + R] : []), ...(one.length ? [`(?<=${L}(?:aboard|boat|captain|capt|vessel|[fm]/?v)(?:\\s+the)?\\s+)${any(one)}${R}`, `(?<=^[ \\t]*)${any(one)}(?=[ \\t]*$)`] : [])];
  const find = new RegExp(its.join('|') || '(?!)', 'gimu'), lone = one.length ? new RegExp(L + any(one) + R, 'giu') : null;
  const isCased = (text: string): boolean => /\p{Ll}/u.test(text) && /\p{Lu}/u.test(text), W = "[\\p{L}\\p{N}]+(?:['’][\\p{L}\\p{N}]+)*", GAP = '([ \\t]+|[-_])';
  const AHEAD = new RegExp(`(${W})${GAP}$`, 'u'), BEHIND = new RegExp(`^(?:['’]s)?${GAP}(${W})(${GAP}[\\p{L}\\p{N}])?`, 'u');
  /** Every place of a line, and what it is: the boat ("its"), a doubt, or a longer name of somebody else. */
  const judged = (line: string, put: (m: string, is: 'its' | 'doubt' | 'other') => string): string => line.replace(find, (m: string, ...rest: unknown[]) => {
    if (exact.has(m.toLowerCase())) return put(m, 'its');
    if (keep.includes(m.toLowerCase())) return put(m, 'other');
    const at = rest.find(r => typeof r === 'number') as number, a = AHEAD.exec(line.slice(Math.max(0, at - 130), at)), b = BEHIND.exec(line.slice(at + m.length, at + m.length + 260));
    // Written as the site writes it ("sea-example"), a name ends at a blank.
    const holds = (gap = ''): string => /^\S+-\S+$/.test(m) && !/^[-_]$/.test(gap) ? '' : gap;
    const near = beside({before: a?.[1] ?? '', ahead: holds(a?.[2]), after: b?.[2] ?? '', behind: holds(b?.[1]), last: !b?.[3], cased: isCased(line)});
    return put(m, near.other ? 'other' : near.before || near.after ? 'doubt' : 'its');
  });
  const lines = (text: string, put: Parameters<typeof judged>[1]): string => text.split('\n').map(line => judged(line, put)).join('\n');
  const some = (text: string, what: string): boolean => { let yes = false; lines(text, (m, is) => { yes ||= is === what; return m; }); return yes; };
  return {has: text => some(text, 'its'), without: text => lines(text, (m, is) => is === 'its' ? GONE : m), unsure: text => some(text, 'doubt') || (!!lone && text.split('\n').some(line => {
    const t = judged(line, () => ' '), cased = isCased(line);
    return (t.match(lone) ?? []).some(m => !(cased && m === m.toLowerCase()));
  }))};
}
const GONE = '[erased boat]';
/** The words as SQLite's lower(), which only knows A to Z, leaves them in small letters, as written and in capitals: "ÑANDÚ" is found too. */
const needles = (words: readonly string[]): string => J([...new Set(words.flatMap(w => [w.toLowerCase(), w, w.toUpperCase()].map(s => s.replace(/[A-Z]/g, c => c.toLowerCase()))).filter(w => w.length > 1))]);

/** What was read of some rows: `same` finds those that still say it, `newer` those that were changed since. */
type Read = {id: string; was: (string | null)[]; is?: (string | null)[]};
function asRead(table: string, columns: readonly string[], rows: readonly Read[], key = 'id'): {same: Cond; newer: Cond; part: string} {
  const part = J(rows.map(r => [r.id, ...r.was, ...r.is ?? []])), args = [part, part];
  const says = `EXISTS (SELECT 1 FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=${table}.${key} AND ${columns.map((c, i) => `json_extract(j.value,'$[${i + 1}]') IS ${table}.${c}`).join(' AND ')})`;
  const among = `${key} IN (SELECT json_extract(value,'$[0]') FROM json_each(?))`;
  return {same: {sql: `(${among} AND ${says})`, args}, newer: {sql: `(${among} AND NOT ${says})`, args}, part};
}
/** New values for rows read before, each only while its row still says what was read. */
function rewrite(table: string, columns: readonly string[], rows: readonly Read[], key = 'id'): Step[] {
  const steps: Step[] = [];
  for (let i = 0; i < rows.length; i += 50) {
    const {same, newer, part} = asRead(table, columns, rows.slice(i, i + 50), key);
    steps.push({table, where: same, newer, set: columns.map((c, n) => `${c}=(SELECT json_extract(j.value,'$[${1 + columns.length + n}]') FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=${table}.${key})`).join(','), args: columns.map(() => part)});
  }
  return steps;
}

const parse = (text: string | null): unknown => { if (text === null) return null; try { return JSON.parse(text); } catch { return text; } };
/** The values in a stored JSON or free text, one a line; field names are left out, so a boat called "Class" is not found in every review. */
const values = (v: unknown): string => v === null || typeof v !== 'object' ? String(v ?? '') : Object.entries(v).map(([k, x]) => `${/^[a-z_]+$|^\d+$/.test(k) ? '' : k}\n${values(x)}`).join('\n');

/** A stored JSON or free text without the boat. Field names stay. `whole`: what stands for a value that was nothing but its name or number. */
function withoutBoat(text: string | null, words: ReturnType<typeof finder>, whole: string | null): string | null {
  const strip = (v: unknown): unknown => {
    if (typeof v === 'string' || typeof v === 'number') { const t = words.without(String(v)); return t === String(v) ? v : t === GONE ? whole : t; }
    if (Array.isArray(v)) return v.map(strip);
    return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [/^[a-z_]+$|^\d+$/.test(k) ? k : words.without(k), strip(x)])) : v;
  };
  if (text === null) return null;
  let read: unknown; try { read = JSON.parse(text); } catch { return words.without(text); }
  const left = J(strip(read)); return left === J(read) ? text : left;
}

/** What finds the boat in the tables. The jobs 'held-records' and 'edited-texts' keep it, and only while such a record or text still holds the boat. */
interface Identity {boats: Boat[]; aliases: {alias: string; alias_norm: string}[]; advisor: {id: string; slug: string; name: string; port: string; instagram: string | null}[]; mmsis: string[]; calls: string[]; regs: string[]; regions: string[]}
/** A number or name that can be another boat's too, with what the database knows of it: how many rows, the other names and boats seen with it, since when. `other_boat`: the database gives it to another boat, so nobody can confirm it. */
export interface Weak {key: string; kind: Kind; value: string; rows: number; seen: string[]; since: string | null; other_boat: boolean; confirmed: boolean}
interface Plan {who: Identity; subject: string; holds: string; boats: Boat[]; lone: boolean; keys: Keys; steps: Step[]; photos: {keys: string[]; prefixes: string[]}; posts: string[]; naming: string[]; losing: string[]; saying: string[]; shared: string[]; radios: string[]; unsure: string[]; stays: string[]; numbers: Weak[]; held: boolean; lookAlikes: {id: string; name: string; region: string}[]}

type Fields = Record<string, unknown>;
const FIELDS = Object.entries({vessel: ['vessel_id'], doc: ['uscg_doc', 'official_number', 'official_no'], reg: ['state_reg'], hin: ['hull_id', 'hin'], mmsi: ['mmsi'], cs: ['call_sign', 'ais_call_sign', 'callsign']}) as [Kind, string[]][];
/**
 * What a stored record says about which boat it is, in its fields: its own, its `keys`, every one of its `facts`, the `vessels` of a proposal, and a
 * fact's {field, value}, where the radio's hold {mmsi, value} and a licence its call sign. All numbers and all names, as in do_not_collect.py `_identity`.
 */
function identified(record: unknown): {more: [Kind, string][]; names: string[]} {
  const isRow = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v), list = (v: unknown): Fields[] => Array.isArray(v) ? v.filter(isRow) : [];
  if (!isRow(record)) return {more: [], names: []};
  const fact = ({field, value, values}: Fields): Fields[] => typeof field !== 'string' ? [] : [value, values].flat().map(v => { const f = field.replace(/^(?:boat\.)?(?:ais\.)?/, ''); return isRow(v) ? {mmsi: v.mmsi, call_sign: v.call_sign, ...('value' in v ? {[f]: v.value} : {})} : {[f]: v}; });
  const held = [record, record.keys, ...list(record.vessels), ...[record, ...list(record.facts)].flatMap(fact)].filter(isRow);
  const say = (...fields: string[]): string[] => [...new Set(held.flatMap(o => fields.flatMap(f => [o[f]].flat())).filter(v => typeof v === 'number' || (typeof v === 'string' && v !== '')).map(String))];
  return {more: FIELDS.flatMap(([kind, fields]) => say(...fields).map((v): [Kind, string] => [kind, v])), names: say('name', 'name_norm', 'boat', 'boat_name', 'vessel_name', 'ais_name')};
}
/** A row with what its fields say, the boat it belongs to and since when it is there. n: it stands for so many rows. no: a person rejected that match. */
type Held = ReturnType<typeof identified> & {table: string; id: string | null; t: string | null; n?: number; no?: boolean};
/** The facts that say which boat it is: its numbers and names, those of its radio, and its licence. */
const TELLING = "(field IN ('mmsi','call_sign','state_reg','fcc_licence','uscg_doc','hull_id','name','boat_name','vessel_name') OR field LIKE 'ais.%' OR field LIKE 'boat.%')";
/**
 * THE ONE READING of the tables: every row whose fields say a number or a name. The form shows from it what is known (`weigh`), a boat's own numbers
 * come from it (`plan`), and whether another boat has one is asked of it (`othersOf`).
 */
async function sayings(db: D1Database): Promise<Held[]> {
  type Row = {mmsi?: string | null; cs?: string | null; reg?: string | null; name?: string | null; id: string | null; t: string | null; n?: number; s?: string};
  const rows = await Promise.all(([['fleet_vessels', 'SELECT mmsi,call_sign AS cs,state_reg AS reg,name,id,first_seen_at AS t FROM fleet_vessels'], ['advisor_boats', 'SELECT name,coalesce(fleet_vessel_id,id) AS id,created_at AS t FROM advisor_boats'],
    ['fleet_ais_watch', 'SELECT mmsi,ais_call_sign AS cs,ais_name AS name,vessel_id AS id,first_seen_at AS t,status AS s FROM fleet_ais_watch'], ['fleet_trips', 'SELECT mmsi,vessel_id AS id,MIN(departed_at) AS t,COUNT(*) AS n FROM fleet_trips GROUP BY mmsi,vessel_id'],
    ['fleet_aliases', 'SELECT alias AS name,vessel_id AS id,first_seen_at AS t FROM fleet_aliases']] as const).map(async ([table, sql]) => (await all<Row>(db, sql)).map(({mmsi, cs, reg, name, s, ...r}): Held =>
    ({...r, table, no: s === 'rejected', names: name ? [name] : [], more: ([['mmsi', mmsi], ['cs', cs], ['reg', reg]] as const).flatMap(([k, v]): [Kind, string][] => v ? [[k, v]] : [])}))));
  const facts = (await all<{f: string; j: string; id: string; t: string}>(db, `SELECT field AS f,value_json AS j,vessel_id AS id,first_seen_at AS t FROM fleet_vessel_facts WHERE ${TELLING}`)).map(({f, j, id, t}): Held => ({...identified({field: f, value: parse(j)}), table: 'fleet_vessel_facts', id, t}));
  const told = (await all<{table: string; a: string | null; b: string | null; c: string | null; id: string | null; t: string}>(db, "SELECT 'fleet_reviews' AS \"table\",candidate_json AS a,proposal_json AS b,decision_json AS c,coalesce((SELECT fleet_vessel_id FROM advisor_boats b WHERE b.id=subject_id),subject_id) AS id,opened_at AS t FROM fleet_reviews UNION ALL SELECT 'fleet_changes',before_json,after_json,NULL,vessel_id,detected_at FROM fleet_changes"))
    .map(({a, b, c, ...r}): Held => ({...together([a, b, c].map(v => identified(parse(v)))), ...r, no: (parse(c) as Fields | null)?.action === 'reject-mmsi'}));
  return [...rows.flat(), ...facts, ...told];
}
const together = (parts: readonly ReturnType<typeof identified>[]): ReturnType<typeof identified> => ({more: parts.flatMap(p => p.more), names: parts.flatMap(p => p.names)});
const signsOf = (r: ReturnType<typeof identified>): string[] => [...r.more.map(([k, v]) => sign(k, v)), ...r.names.map(n => sign('name', n))];
/** Each number and name with the rows that give it to a boat in our records that is not erased: not on the list by its id, and none of `mine`. */
async function othersOf(said: readonly Held[], list: DoNotCollect, mine: readonly string[] = []): Promise<Map<string, Held[]>> {
  const out = new Map<string, Held[]>(), erased = new Map<string, boolean>(mine.map(id => [id, true]));
  for (const r of said) {
    if (!r.id || r.no) continue;
    if (!erased.has(r.id)) erased.set(r.id, !!await list.subjectOf('vessel', r.id));
    if (!erased.get(r.id)) for (const key of new Set(signsOf(r))) out.set(key, [...out.get(key) ?? [], r]);
  }
  return out;
}
/** How a row that gives a number to another boat is named on the person's list. Its radios are named by `byRadio`. */
const rowOf = (r: Held, key: string): string[] => { const number = key.slice(key.indexOf(' ') + 1); return r.table === 'fleet_vessels' ? [`fleet_vessels ${r.id}`] : r.table === 'fleet_trips' ? [`fleet_trips: ${r.n} of boat ${r.id} with radio ${number}`] : r.table === 'fleet_ais_watch' ? [] : [`${r.table}: ${number} of boat ${r.id}`]; };
/** Everybody's answer for a number: this boat's, and those on the list, also of a boat that was erased while another one had the number too ('shared'). */
const answer = (list: DoNotCollect, key: string, kind: Kind, subject: string, yes: boolean): Entry => joined([kind, subject, yes], list.keys.get(key));
/** The subject under which the list has these boats already, by what stays with a boat for good. */
async function listedAs(list: DoNotCollect, boats: readonly Boat[]): Promise<string | null> {
  for (const b of boats) for (const [kind, value] of [['vessel', b.id], ['doc', b.uscg_doc], ['hin', b.hull_id]] as const) { const s = await list.subjectOf(kind, value); if (s) return s; }
  return null;
}

/**
 * Whether a row of the registry is the listed boat (DoNotCollect.whose), for the erase and the sweep. What its own facts say counts too: a
 * document number, hull number, registration or name that is not the boat's. An old name does not: a boat can have had many. Known by its
 * registration alone it is in doubt also when another record has that registration.
 */
async function isListed(db: D1Database, list: DoNotCollect, b: Boat, said?: readonly Held[]): ReturnType<DoNotCollect['whose']> {
  if (await list.subjectOf('vessel', b.id)) return 'listed';
  const who = {doc: b.uscg_doc, reg: b.state_reg, hin: b.hull_id, names: [b.name]}, is = await list.whose(who);   // its own id is one the list lacks: a second row of the boat has one too
  if (is !== 'listed' && is !== 'open') return is;
  said ??= await sayings(db);
  const reg = b.state_reg ? sign('reg', b.state_reg) : '', facts = together(said.filter(r => r.id === b.id && r.table === 'fleet_vessel_facts'));
  return list.whose({...who, names: [b.name, ...facts.names], more: facts.more.filter(([kind]) => ['doc', 'hin', 'reg'].includes(kind))}, new Set((await othersOf(said, list, [b.id])).has(reg) ? [reg] : []));
}
const place = (r: {region: string; mmsi: string}): string => `${r.region} ${r.mmsi}`, PLACE = "region||' '||mmsi";
type Radio = {region: string; mmsi: string; v: string | null; n: string | null; c: string | null; status: string};
/**
 * The rows that go by a radio number or a call sign (DoNotCollect.whose), for the erase (`list` holds only its boat; `may` picks the rows that
 * can be its) and for every sweep. `goes`: rows of no boat that are the listed one's. `stays`: what a person has to look at, first of all every
 * row with another boat's id. `named`: radios that send only its name. `shared`: the numbers that another boat has too; those with another name
 * beside them in any row are added.
 */
async function byRadio(db: D1Database, list: DoNotCollect, shared: Set<string>, may: (r: Radio) => boolean = () => false): Promise<{goes: string[]; stays: string[]; named: string[]}> {
  const out = {goes: [] as string[], stays: [] as string[], named: [] as string[]}, hits: [Radio, string[]][] = [];
  for (const r of await all<Radio>(db, 'SELECT region,mmsi,vessel_id AS v,ais_name AS n,ais_call_sign AS c,status FROM fleet_ais_watch')) {
    const its = [...(await list.subjectOf('mmsi', r.mmsi) ? [sign('mmsi', r.mmsi)] : []), ...(await list.subjectOf('cs', r.c) ? [sign('cs', r.c!)] : [])];
    if (its.length || may(r)) hits.push([r, its]);
    if (r.v && (r.status !== 'rejected' || await list.subjectOf('vessel', r.v))) continue;
    if (r.n && normal('name', r.n) && !await list.subjectOf('name', r.n)) for (const number of its) shared.add(number);
  }
  for (const [r, its] of hits) {
    if (r.v) { if (its.length && !await list.subjectOf('vessel', r.v)) out.stays.push(`fleet_ais_watch ${place(r)}`); }   // with another boat's id: that boat's
    else if (!its.length) out.named.push(r.mmsi);
    else {
      const is = await list.whose({mmsi: r.mmsi, cs: r.c, names: [r.n]}, shared);
      if (is === 'listed') out.goes.push(place(r)); else if (is !== 'open') out.stays.push(`fleet_ais_watch ${place(r)}`);   // open: the number itself is on the person's list
    }
  }
  return out;
}

/**
 * Radios with the boat's id that may be another boat's: the match was rejected, or it is a guess and the radio sends another name. Such a row
 * loses the id and stays, and a person looks at it.
 */
async function guessed(db: D1Database, list: DoNotCollect, V: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const r of await all<{region: string; mmsi: string; n: string | null; status: string}>(db, `SELECT region,mmsi,ais_name AS n,status FROM fleet_ais_watch WHERE status<>'watched' AND ${IN('vessel_id', V).sql}`, J(V)))
    if (r.status === 'rejected' || (r.n && normal('name', r.n) && !await list.subjectOf('name', r.n))) out.push(place(r));
  return out;
}

/** The posts among the rows in doubt: a post itself, or the graphic made for one. */
const postsIn = (unsure: readonly string[]): string[] => unsure.flatMap(u => ['advisor_posts ', `job_state ${GRAPHIC_PREFIX}`].filter(s => u.startsWith(s)).map(s => u.slice(s.length)));

/** Everything the batch will do for this boat, read from the tables as they are now. Null when the boat is not there. `confirm`: the numbers and names a person confirms now. `as`: the subject by which a sweep knows the boat. */
async function plan(db: D1Database, id: string, list?: DoNotCollect, confirm: readonly string[] = [], as?: string): Promise<Plan | null> {
  const [first] = HEX32.test(id) ? await all<Boat>(db, `SELECT ${BOAT} FROM fleet_vessels WHERE id=?`, id) : [];
  if (!first) return null;
  const known = list ??= await loadList(db), subject = await listedAs(known, [first]) ?? as ?? randomId(), said = await sayings(db);
  const own = new DoNotCollect(await Promise.all(([['vessel', first.id], ['doc', first.uscg_doc], ['reg', first.state_reg], ['hin', first.hull_id], ['name', first.name]] as [Kind, string | null][]).filter(([k, v]) => v && normal(k, v)).map(async ([k, v]) => { const key = await listKey(k, v!), e = known.keys.get(key); return [key, [k, 'own', agreed(answer(known, key, k, subject, confirm.includes(sign(k, v!)) || (!!e && boatsOf(e)[subject] === true)))]] as const; })));
  const same = await all<Boat>(db, `SELECT ${BOAT} FROM fleet_vessels WHERE id=? OR uscg_doc=? OR state_reg=? OR hull_id=? ORDER BY id<>?,id`, id, first.uscg_doc, first.state_reg, first.hull_id, id), boats: Boat[] = [];
  for (const b of same) if (await isListed(db, own, b, said) === 'listed') boats.push(b);
  const V = boats.map(b => b.id), vessel = (col = 'vessel_id') => IN(col, V);
  const aliases = await all<{alias: string; alias_norm: string}>(db, `SELECT alias,alias_norm FROM fleet_aliases WHERE ${vessel().sql}`, J(V));
  // Its radios, but not one whose match is in doubt (guessed): that row stays.
  const its = new Set([...boats.map(b => b.name), ...aliases.map(a => a.alias)].map(n => normal('name', n))), radio = (await all<{m: string; c: string | null; n: string | null; s: string}>(db, `SELECT mmsi AS m,ais_call_sign AS c,ais_name AS n,status AS s FROM fleet_ais_watch WHERE ${vessel().sql} UNION SELECT mmsi,NULL,NULL,'watched' FROM fleet_trips WHERE ${vessel().sql}`, J(V), J(V)))
    .filter(r => r.s === 'watched' || (r.s !== 'rejected' && (!r.n || !normal('name', r.n) || its.has(normal('name', r.n)))));
  const advisor = await all<Identity['advisor'][number]>(db, `SELECT id,slug,name,port,instagram FROM advisor_boats WHERE ${vessel('fleet_vessel_id').sql}`, J(V));
  // A number or a name may stand only in what goes with the boat: a fact, a change, a review of it, or what its radio sends.
  const records = said.filter(r => !r.no && r.id && V.includes(r.id) && ['fleet_vessel_facts', 'fleet_changes', 'fleet_reviews'].includes(r.table)), numbers = (kind: Kind, ...first: (string | null)[]): string[] => [...new Set([...first, ...records.flatMap(r => r.more.filter(([k]) => k === kind).map(([, v]) => v))].filter((v): v is string => !!v && !!normal(kind, v)))];
  const mmsis = numbers('mmsi', ...boats.map(b => b.mmsi), ...radio.map(r => r.m)), calls = numbers('cs', ...boats.map(b => b.call_sign), ...radio.map(r => r.c)), regs = numbers('reg', ...boats.map(b => b.state_reg));
  for (const n of [...records.flatMap(r => r.names), ...radio.map(r => r.n ?? '')]) if (normal('name', n) && !its.has(normal('name', n))) { its.add(normal('name', n)); aliases.push({alias: n, alias_norm: normal('name', n)}); }
  // The regions whose collectors can have files about it. One we don't know means every region.
  const seen = [...boats.map(b => b.region), ...(await all<{region: string}>(db, `SELECT region FROM fleet_ais_watch WHERE ${or(vessel(), IN('mmsi', mmsis)).sql} UNION SELECT region FROM fleet_trips WHERE ${or(vessel(), IN('mmsi', mmsis)).sql}`, J(V), J(mmsis), J(V), J(mmsis))).map(r => r.region)];
  const regions = seen.every(r => FLEET_REGIONS.includes(r)) ? [...new Set(seen)].sort() : [...FLEET_REGIONS];
  return build(db, {boats, aliases, advisor, mmsis, calls, regs, regions}, list, confirm, subject, said);
}

/** What the rows say of each number and name, for the person who confirms it. The texts of others are counted in `build`. */
function weigh(p: Plan, said: readonly Held[]): void {
  const V = p.boats.map(b => b.id), called = new Map(said.filter(r => ['advisor_boats', 'fleet_vessels'].includes(r.table)).reverse().map(r => [r.id, r.names[0]!]));
  const its = new Set(p.numbers.filter(w => w.kind === 'name').map(w => w.key)), ids = new Set([...V, ...p.who.advisor.map(a => a.id), ...p.boats.flatMap(b => [b.uscg_doc, b.hull_id])]);
  for (const w of p.numbers) {
    const rows = said.filter(r => !(r.no && ids.has(r.id) && r.table === 'fleet_reviews') && signsOf(r).includes(w.key));
    w.rows += rows.reduce((n, r) => n + (r.n ?? 1), 0);
    w.since = rows.map(r => r.t).filter((t): t is string => !!t).sort()[0] ?? null;
    const names = [...w.seen, ...rows.flatMap(besides)].filter(n => !ids.has(n)).map(n => called.get(n) ?? n).filter(n => normal('name', n) && !its.has(sign('name', n)));
    w.seen = [...new Map(names.map(n => [normal('name', n), n])).values()].sort();   // once, as the registry writes it
  }
}

/** The names and boats a record says: also a document or hull number, for a boat that the registry does not have. */
const besides = (r: ReturnType<typeof identified> & {id?: string | null}): string[] => [...r.names, ...r.more.filter(([k]) => OWN.includes(k)).map(([, v]) => v), ...(r.id ? [r.id] : [])];

/** The plan for a boat found before. After the batch its own rows are gone, and this finds what others' rows still say about it. */
async function build(db: D1Database, who: Identity, list: DoNotCollect, confirm: readonly string[] = [], as?: string, said?: readonly Held[]): Promise<Plan> {
  said ??= await sayings(db);
  const {boats, aliases, advisor, mmsis: M} = who, V = boats.map(b => b.id), B = advisor.map(b => b.id), vessel = (col = 'vessel_id') => IN(col, V);
  const holds = (await all<{h: string}>(db, `SELECT ${HOLDS} AS h`))[0]!.h;
  const O = [...new Set(boats.map(b => b.operator_id).filter((o): o is string => !!o))];
  const others = await all<{id: string; name: string; name_norm: string; slug: string; operator_id: string | null; uscg_doc: string | null; state_reg: string | null; hull_id: string | null; mmsi: string | null; call_sign: string | null; region: string; held: number}>(db,
    `SELECT id,name,name_norm,slug,operator_id,uscg_doc,state_reg,hull_id,mmsi,call_sign,region,EXISTS(SELECT 1 FROM fleet_legal_holds h WHERE h.vessel_id=fleet_vessels.id AND h.released_at IS NULL) AS held FROM fleet_vessels WHERE NOT ${vessel('id').sql}`, J(V));
  // An advisor boat with the same name and no link to the registry is not erased; the admin sees it before confirming.
  const texting = await all<{id: string; name: string; slug: string; region: string; instagram: string | null; v: string | null}>(db, `SELECT id,name,slug,region,instagram,fleet_vessel_id AS v FROM advisor_boats WHERE NOT ${IN('id', B).sql}`, J(B)), unlinked = texting.filter(b => !b.v);

  const names = [...boats.flatMap(b => [b.name, b.name_norm, b.slug]), ...aliases.flatMap(a => [a.alias, a.alias_norm]), ...advisor.flatMap(a => [a.name, a.slug])];
  const norms = new Set(names.map(n => normal('name', n)).filter(Boolean)), lone = O.filter(o => !others.some(v => v.operator_id === o));   // operators with no other boat
  // Its numbers and names that can be another boat's, each with every way it is written. `yes`: confirmed for this boat, now or on the list. `goes`: and for every other
  // erased boat that has it, so it proves something.
  const known = as ?? await listedAs(list, boats) ?? undefined;
  const account = (a: {instagram: string | null}): string => a.instagram?.replace(/^@/, '') ?? '', weak = new Map<string, {kind: Kind; value: string; words: string[]; handles: string[]; yes: boolean; goes: boolean; rows: number; seen: string[]}>();
  const kindsOf = (kind: Kind): readonly Kind[] => V.length || kind === 'name' ? [kind] : KINDS;   // without its row nobody knows which kind of number it is
  const add = async (kind: Kind, value: string | null, words: string[] = [], handles: string[] = []): Promise<void> => {
    if (!value || !normal(kind, value)) return;
    const key = sign(kind, value), had = weak.get(key), e = known && list.keys.get(await listKey(kind, value));
    const yes = confirm.includes(key) || (V.length ? !!e && boatsOf(e)[known] === true : (await Promise.all(kindsOf(kind).map(k => list.proves(k, value)))).some(Boolean));
    weak.set(key, {kind, value: had?.value ?? value, words: [...had?.words ?? [], ...words], handles: [...had?.handles ?? [], ...handles], yes: yes || !!had?.yes, goes: false, rows: 0, seen: []});
  };
  for (const m of M) await add('mmsi', m);
  for (const c of who.calls) await add('cs', c);
  for (const r of who.regs) await add('reg', r);
  for (const b of boats) await add('name', b.name, [b.name, b.name_norm, b.slug]);
  for (const a of aliases) await add('name', a.alias, [a.alias, a.alias_norm]);
  for (const a of advisor) await add('name', a.name, [a.name, a.slug], [account(a)].filter(Boolean));
  // What the list says of this boat, and what it will say: `its` answers whose a row is.
  const every = [...weak.values()];
  const spoken = (n: string): string => n.replace(/^[a-z0-9]+(-[a-z0-9]+)+$/, s => s.replace(/-/g, ' '));
  const entries: [Kind, string | null, (typeof every)[number]?][] = [...boats.flatMap((b): [Kind, string | null][] => [['vessel', b.id], ['doc', b.uscg_doc], ['hin', b.hull_id]]), ...lone.map((o): [Kind, string] => ['operator', o]),
    ...every.flatMap(w => kindsOf(w.kind).flatMap(kind => (kind === 'name' ? w.words.map(spoken) : [w.value]).map((v): [Kind, string, typeof w] => [kind, v, w])))];
  const hashed = await Promise.all(entries.filter(([kind, value]) => value && normal(kind, value)).map(async ([kind, value, w]) => ({key: await listKey(kind, value!), kind, w})));
  const subjects = new Set(hashed.map(({key}) => list.keys.get(key)?.[1]).filter(s => s !== undefined)), subject = known ?? (V.length ? null : [...subjects][0]) ?? randomId();
  for (const w of every) w.goes = w.yes && (!V.length || hashed.every(h => h.w !== w || agreed(answer(list, h.key, h.kind, subject, true))));
  // Of the list only what it says of this boat: another erased one can have the same name.
  const theirKeys = [...list.keys].flatMap(([key, e]): [string, Entry][] => { const has = boatsOf(e), s = V.length ? subject : [...subjects].find(s => s in has); return s && s in has ? [[key, V.length ? [e[0], s, agreed(e)] : e]] : []; });
  const its = new DoNotCollect([...theirKeys, ...hashed.map(({key, kind, w}) => [key, [kind, subject, !!w?.goes]] as const)]);
  const calls = new Set(who.calls.map(c => normal('cs', c)));
  // A second record of the boat that only its registration gives away: until he confirms that it stays, and no page shows it.
  const twins: string[] = []; for (const v of others) if (v.state_reg && boats.some(b => b.state_reg === v.state_reg) && ['open', 'listed'].includes(await isListed(db, its, v, said) ?? '')) twins.push(v.id);
  // A number or name that another boat has too, wherever it stands in that boat's rows, is that boat's as well: nobody can confirm it, it stays in every
  // row and text, and off the list. The radio number of a second record counts, its registration and name do not.
  const having = await othersOf(said, list, V), keysOf = (w: (typeof every)[number]): string[] => w.kind === 'name' ? w.words.flatMap(n => [n, spoken(n)]).map(n => sign('name', n)) : kindsOf(w.kind).map(k => sign(k, w.value));
  const theirs = new Map(every.map(w => [w, [...new Set(keysOf(w))].flatMap(key => (having.get(key) ?? []).filter(r => !(['reg', 'name'].includes(w.kind) && twins.includes(r.id!))).map(r => [key, r] as const))] as const).filter(([, rows]) => rows.length));
  const taken = new Set([...theirs.keys()].flatMap(keysOf)), {goes, stays, named: radios} = await byRadio(db, its, taken, r => M.includes(r.mmsi) || (!!r.c && calls.has(normal('cs', r.c))) || (!r.v && !!r.n && norms.has(normal('name', r.n))));
  const guesses = await guessed(db, its, V); stays.push(...guesses.map(at => `fleet_ais_watch ${at}`), ...[...theirs].flatMap(([w, rows]) => w.kind === 'name' ? [] : rows.flatMap(([key, r]) => rowOf(r, key))));
  for (const b of boats) for (const v of others) if ((['uscg_doc', 'hull_id'] as const).some(c => b[c] && b[c] === v[c])) stays.push(`fleet_vessels ${v.id}`);   // it says a second one of the kind, else it were a second row of the boat
  const olds = await all<{vessel_id: string; alias: string; alias_norm: string}>(db, `SELECT vessel_id,alias,alias_norm FROM fleet_aliases WHERE NOT ${vessel().sql}`, J(V));
  const longer = [...others.flatMap(v => [v.name, v.slug, v.name_norm]), ...olds.flatMap(a => [a.alias, a.alias_norm]),
    ...(await all<{id: string; name: string; slug: string}>(db, 'SELECT id,name,slug FROM fleet_operators')).filter(o => !lone.includes(o.id)).flatMap(o => [o.name, o.slug])];
  // `named` finds what is proved, and only that goes out of a text. `any` finds the boat under every name and number: nothing goes for it, but no post it finds is shown.
  const numbers = [...V, ...B, ...boats.flatMap(b => [b.uscg_doc, b.hull_id])].filter((v): v is string => !!v), spelled = (ns: readonly string[]): string[] => [...ns, ...ns.map(n => J(n).slice(1, -1))];
  const finds = (ws: readonly {kind: Kind; value: string; words: string[]; handles: string[]}[], more: readonly string[]): ReturnType<typeof finder> => finder(spelled(ws.flatMap(w => w.words)), longer, [...more, ...ws.flatMap(w => w.kind === 'name' ? w.handles : [w.value])]);
  const named = finds(every.filter(w => w.goes && !theirs.has(w)), numbers), any = finds(every, numbers), each = every.map(w => [w, finds([w], [])] as const);
  const words = [...numbers, ...every.flatMap(w => w.kind === 'name' ? [...w.handles, ...spelled(w.words)] : [w.value])];
  /** Counts a text of somebody else under every number and name it holds. `beside`: the names and boats that stand in the fields of its row. No free text is searched for them. */
  const tally = (text: string, beside: readonly string[], fields: readonly string[] = []): void => { for (const [w, f] of each) if (!fields.includes(sign(w.kind, w.value)) && (f.has(text) || f.unsure(text))) { w.rows++; w.seen.push(...beside); } };
  // Every number and account of another boat, by the same reading. One on the list that an old copy brought back is none.
  const theirRows = [...new Set([...having.values()].flat())], there = new Set(theirRows.map(r => r.id)), alive = others.filter(v => there.has(v.id)), chatting = texting.filter(b => there.has(b.v ?? b.id));
  const foreign = [...theirRows.flatMap(r => [r.id, ...r.more.map(([, v]) => v)]), ...alive.flatMap(v => [v.uscg_doc, v.hull_id]), ...chatting.flatMap(b => [b.id, account(b)])].flatMap(n => n ? [n.toLowerCase()] : []);
  /** Whether a text names another boat, of the registry or of those that text, or may (a radio number nobody knows too): then the erased name goes out of it and the rest stays. */
  const elsewhere = (text: string): boolean => {
    const low = text.toLowerCase(), near = [...alive.filter(v => !norms.has(v.name_norm)).flatMap(v => [v.name, v.slug]), ...chatting.flatMap(b => [b.name, b.slug]), ...olds.filter(a => there.has(a.vessel_id)).map(a => a.alias)].filter(n => !norms.has(normal('name', n)) && low.includes(n.toLowerCase()));
    const other = finder(near, names);
    return any.unsure(text) || foreign.some(n => low.includes(n)) || (low.match(/(?<![\w.])[2-7]\d{8}(?!\w)/g) ?? []).some(n => !M.includes(n) && !numbers.includes(n)) || (near.length > 0 && (other.has(text) || other.unsure(text)));
  };
  type Row = {id: string; owner: string | null; boat: string | null} & Record<string, string | null>;
  const unsure: string[] = [], hinted: string[] = [];
  /** `say`: how a row in doubt is named on the person's list. `hinted`: a post or graphic that says the boat with a name or number nobody confirmed. */
  const naming = async (table: string, owner: string, cols: string[], say = owner === 'NULL' ? '' : table, boat = owner): Promise<Row[]> => {
    const joined = cols.map(c => `coalesce(${c},'')`).join("||' '||");
    const rows = await all<Row>(db, `SELECT id,${owner} AS owner,${boat} AS boat,${table === 'fleet_vessel_facts' ? `CASE WHEN ${TELLING} THEN field END` : 'NULL'} AS field,${cols.join(',')} FROM ${table} WHERE EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(lower(${joined}),w.value)>0)`,
      needles(words));
    return rows.filter(r => {
      const read = cols.map(c => parse(r[c]!)), text = read.map(values).join('\n');
      if (V.includes(r.owner ?? '') || B.includes(r.owner ?? '')) return named.has(text);
      const row = together([...read, {field: r.field, value: read[0]}].map(identified));
      tally(text, besides({...row, id: r.boat}), ['fleet_vessel_facts', 'fleet_reviews', 'fleet_changes'].includes(table) ? signsOf(row) : []);   // weigh() counts what its fields say
      if (say && named.unsure(text)) unsure.push(`${say} ${r.id}`);
      if (any.has(text) || any.unsure(text)) hinted.push(`${say || table} ${r.id}`);
      return named.has(text);
    });
  };
  const ids = (rows: Row[]): string[] => rows.map(r => r.id);
  // Another boat's reviews, changes and facts lose the name and stay. A review that belongs to no boat goes when its candidate is this boat and
  // it names no other one. Whose the candidate is, the same rule says as for a radio. A candidate in doubt stays as it is.
  const candidate = (r: Row): {name: string | null; whose: ReturnType<DoNotCollect['whose']>} | null => {
    const c = r.owner ? null : parse(r.candidate_json ?? null) as Record<string, unknown> | null;
    if (!c || typeof c !== 'object') return null;
    return {name: typeof c.name === 'string' ? c.name : null, whose: its.whose(identified(c), taken)};
  };
  const ofNobody: string[] = [], records: Step[] = [];
  for (const [table, owner, cols] of [['fleet_runs', 'NULL', ['counts_json', 'error']], ['fleet_operators', 'NULL', ['lead_score_json']], ['fleet_reviews', 'subject_id', ['candidate_json', 'proposal_json', 'decision_json']], ['fleet_changes', 'vessel_id', ['before_json', 'after_json']], ['fleet_vessel_facts', 'vessel_id', ['value_json', 'source_url']]] as const) {
    const about = (await naming(table, owner, [...cols], table)).filter(r => !V.includes(r.owner ?? '') && !B.includes(r.owner ?? ''));
    const left = new Set<string>();
    if (table === 'fleet_reviews') for (const r of about) {
      const c = candidate(r), whose = await c?.whose, ids = values([parse(r.proposal_json ?? null), parse(r.decision_json ?? null)]).match(/\b[0-9a-f]{32}\b/g) ?? [], more = ids.some(v => !V.includes(v)) || elsewhere(cols.map(k => values(parse(r[k]!))).join('\n'));   // also a boat the registry no longer has
      if (!c || (whose === null && !(c.name && norms.has(normal('name', c.name))))) continue;
      if (whose === 'listed' && !more) { ofNobody.push(r.id); continue; }
      if (whose !== 'listed') left.add(r.id);
      if (whose !== null) unsure.push(`${table} ${r.id}`);   // null: a boat with the same name, which keeps it
    }
    // A fact is read by its type: nothing instead of a name that is not one.
    records.push(...rewrite(table, cols, about.filter(r => !ofNobody.includes(r.id) && !left.has(r.id)).map(r => {
      return {id: r.id, was: cols.map(c => r[c]!), is: cols.map(c => withoutBoat(r[c]!, named, table === 'fleet_vessel_facts' && c === 'value_json' ? null : GONE))};
    }).filter(r => r.is.some((v, i) => v !== r.was[i]))));
  }
  // Other boats' rows that carry something of this one: a trip for sale of its, run by another boat; an event of its trip; its name as an old one.
  for (const [table, key, of] of [['fleet_departures', 'id', within('offering_id', 'fleet_offerings', vessel())], ['fleet_events', 'id', within('trip_id', 'fleet_trips', vessel())],
    ['fleet_aliases', 'vessel_id', and(IN('alias_norm', [...norms]), {sql: 'vessel_id NOT IN (SELECT value FROM json_each(?))', args: [J(others.filter(v => norms.has(v.name_norm)).map(v => v.id))]})]] as const)
    stays.push(...(await all<{k: string}>(db, `SELECT ${key} AS k FROM ${table} WHERE ${of.sql} AND NOT ${vessel().sql}`, ...of.args, J(V))).map(r => `${table} ${r.k}`));

  // Notes on its operator: one that is only about this boat goes. One that names any other boat, or no boat at all, stays while he has another boat.
  const only = (await all<{id: string; body: string}>(db, `SELECT id,body FROM fleet_outreach WHERE ${IN('operator_id', O).sql}`, J(O))).filter(n => named.has(n.body) && !named.unsure(n.body) && !elsewhere(n.body)).map(n => ({id: n.id, was: [n.body]}));
  const read = asRead('fleet_outreach', ['body'], only), ofNotes = or(IN('operator_id', lone), read.same);

  const ofTrip = within('trip_id', 'fleet_trips', vessel()), ofBoat = IN('boat_id', B);
  const ofReport = within('report_id', 'advisor_reports', ofBoat), ofPost = within('post_id', 'advisor_posts', ofBoat);
  const ofReview = or(IN('ref_id', B), within('ref_id', 'advisor_reports', ofBoat), within('ref_id', 'advisor_media', ofBoat), within('ref_id', 'advisor_posts', ofBoat));
  const media = B.length ? await all<{id: string; r2_key: string}>(db, `SELECT id,r2_key FROM advisor_media WHERE ${ofBoat.sql}`, ...ofBoat.args) : [];
  // A daily post or roundup names several boats and belongs to none: the post stays, without this one's name, and so do its graphic and pictures.
  type Post = {id: string; boat_id: string | null; words: string; photos: string; graphic: string | null; ig_media_id: string | null; fb_post_id: string | null; fb_story_id: string | null; held: number};
  const POST = ['caption', 'collaborators_json', 'user_tags_json'], posting = await naming('advisor_posts', 'NULL', POST, '', 'boat_id'), about = [...ids(posting), ...postsIn(hinted)];
  const found = await all<Post>(db, `SELECT id,boat_id,json_array(${POST.join(',')}) AS words,media_json AS photos,(SELECT value FROM job_state WHERE key='${GRAPHIC_PREFIX}'||advisor_posts.id) AS graphic,ig_media_id,fb_post_id,fb_story_id,coalesce((${HELD_ROWS.advisor_posts}),0) AS held FROM advisor_posts WHERE ${or(ofBoat, IN('id', about)).sql}`, ...ofBoat.args, J(about));
  const posts = found.filter(p => !p.held);   // the picture of a post under a legal demand stays too
  // A post is this boat's alone when it belongs to it, names no other boat and no account that is not its own, and every photo is known to be of this boat.
  const photosOf = (p: Post): string[] => [parse(p.photos), (parse(p.graphic) as {media_ids?: unknown} | null)?.media_ids].flat().filter((m): m is string => typeof m === 'string');
  const mine = new Set(media.map(m => m.id));
  const alone = posts.filter(p => p.boat_id && B.includes(p.boat_id) && photosOf(p).every(m => mine.has(m)) && !(parse(p.words) as (string | null)[]).slice(1).flatMap(t => [parse(t)].flat()).some(x => x && !any.has(values(x))) && !elsewhere(values((parse(p.words) as (string | null)[]).map(parse).concat(parse(p.graphic))))).map(p => p.id);
  const roundups = asRead('advisor_posts', POST, posting.filter(r => found.some(p => p.id === r.id && (!p.boat_id || !B.includes(p.boat_id)))).map(r => ({id: r.id, was: POST.map(c => r[c]!)})));
  const saved = await naming("(SELECT key AS id,value FROM job_state WHERE key LIKE 'advisor.%')", 'NULL', ['value'], 'job_state');
  // A saved step of a conversation about this boat goes; the program asks again. What is kept about somebody else loses only the name.
  const flows = ids(saved.filter(r => r.id.startsWith('advisor.flow.') && !elsewhere(values(parse(r.value!)))));
  records.push(...rewrite('job_state', ['value'], saved.filter(r => !flows.includes(r.id)).map(r => ({id: r.id, was: [r.value!], is: [withoutBoat(r.value!, named, GONE)]})), 'key'));
  // The accounts beside a post: only this boat's goes.
  const tags = (text: string | null): string | null => { const list = parse(text); if (!Array.isArray(list)) return text && named.has(text) ? null : text; const left = list.filter(x => !named.has(values(x))); return left.length === list.length ? text : left.length ? J(left) : null; };
  // Everything that says it: in its words, in the picture made for it, or with a photo of the boat (barredPosts).
  // The photos of a post stand in its row, and those the picture was drawn with in its graphic, which can be there without the row.
  const pictured = B.length ? await all<{id: string}>(db, `SELECT p.id FROM (SELECT id,media_json AS photos FROM advisor_posts UNION ALL SELECT substr(key,${GRAPHIC_PREFIX.length + 1}),CASE WHEN json_valid(value) THEN json_extract(value,'$.media_ids') END FROM job_state WHERE key LIKE '${GRAPHIC_PREFIX}%') p
    WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(p.photos) THEN p.photos ELSE '[]' END) j JOIN advisor_media m ON m.id=j.value WHERE m.${ofBoat.sql})`, ...ofBoat.args) : [];
  const saying = () => [...new Set([...found, ...pictured].map(p => p.id).concat(postsIn([...unsure, ...hinted])))];   // and those that may say it
  // What people wrote about somebody else: only the name goes.
  const texts: Step[] = [];
  for (const [table, column, own, boat] of [['advisor_messages', 'body', null, 'NULL'], ['fleet_outreach', 'body', ofNotes, 'NULL'], ['advisor_posts', 'caption', ofBoat, 'NULL'], ['advisor_reports', 'notes', ofBoat, 'boat_id'], ['advisor_reviews', 'note', ofReview, 'NULL'],
    ['fleet_offerings', 'name', vessel(), 'vessel_id'], ['fleet_departures', 'load_text', vessel(), 'vessel_id'], ['fleet_page_requests', 'what', vessel(), 'vessel_id'], ['fleet_page_requests', 'reach', vessel(), 'vessel_id'], ['fleet_page_requests', 'outcome', vessel(), 'vessel_id'], ['fleet_segment_labels', 'basis', ofTrip, '(SELECT t.vessel_id FROM fleet_trips t WHERE t.id=trip_id)']] as const) {
    const rows = await all<{id: string; t: string; boat: string | null}>(db, `SELECT id,${column} AS t,${boat} AS boat FROM ${table} WHERE ${own ? `NOT coalesce((${own.sql}),0) AND ` : ''}EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(lower(${column}),w.value)>0)`, ...own?.args ?? [], needles(words));
    unsure.push(...rows.filter(r => named.unsure(r.t)).map(r => `${table} ${r.id}`));
    if (table !== 'advisor_posts') for (const r of rows) tally(r.t, r.boat ? [r.boat] : []);   // a post is counted above
    texts.push(...rewrite(table, [column], rows.map(r => ({id: r.id, was: [r.t], is: [named.without(r.t)]})).filter(r => r.is[0] !== r.was[0])));
  }
  const steps: Step[] = [
    {table: 'fleet_trip_reports', where: or(ofTrip, and({sql: "report_kind='advisor'", args: []}, within('report_ref', 'advisor_reports', ofBoat)))},
    {table: 'fleet_segment_labels', where: ofTrip},
    {table: 'fleet_aggregates', where: {sql: `EXISTS (SELECT 1 FROM fleet_events e WHERE e.region=fleet_aggregates.region AND e.season=fleet_aggregates.season AND e.${vessel().sql})`, args: [J(V)]}},
    {table: 'fleet_events', where: vessel()}, {table: 'fleet_segments', where: ofTrip}, {table: 'fleet_trips', where: vessel()}, {table: 'fleet_ais_watch', where: IN(PLACE, guesses), set: 'vessel_id=NULL'}, {table: 'fleet_ais_watch', where: or(vessel(), and({sql: 'vessel_id IS NULL', args: []}, IN(PLACE, goes)))},
    {table: 'fleet_departures', where: vessel()}, {table: 'fleet_offerings', where: vessel()},
    {table: 'fleet_vessel_facts', where: vessel()}, {table: 'fleet_aliases', where: vessel()}, {table: 'fleet_link_clicks', where: vessel()}, {table: 'fleet_page_requests', where: vessel()},
    {table: 'fleet_changes', where: vessel()}, {table: 'fleet_reviews', where: or(IN('subject_id', [...V, ...B]), and({sql: 'subject_id IS NULL', args: []}, IN('id', ofNobody)))},
    {table: 'fleet_outreach', where: ofNotes, newer: and(read.newer, {sql: 'operator_id NOT IN (SELECT value FROM json_each(?))', args: [J(lone)]})}, {table: 'fleet_legal_holds', where: vessel()},
    {table: 'advisor_review_events', where: within('review_id', 'advisor_reviews', ofReview)}, {table: 'advisor_reviews', where: ofReview}, {table: 'advisor_report_edits', where: ofReport},
    {table: 'advisor_post_stats', where: ofPost}, {table: 'advisor_posts', where: ofBoat}, {table: 'advisor_media', where: ofBoat}, {table: 'advisor_reports', where: ofBoat}, {table: 'advisor_crew', where: ofBoat},
    {table: 'advisor_daily_answers', where: {sql: 'substr(key,1,instr(key,\':\')-1) IN (SELECT value FROM json_each(?))', args: [J(advisor.map(a => a.port))]}},
    {table: 'job_state', where: or(IN('key', flows), {sql: "(key LIKE 'advisor.%' AND EXISTS (SELECT 1 FROM json_each(?) b WHERE instr(job_state.key,b.value)>0))", args: [J([...B, ...media.map(m => m.id), ...alone])]})},
    // Not published any more when it still waited: its picture may still say the boat (barredPosts).
    {table: 'advisor_posts', where: roundups.same, newer: roundups.newer, set: "error=CASE WHEN status IN ('draft','approved','scheduled') THEN 'names an erased boat' ELSE error END,status=CASE WHEN status IN ('draft','approved','scheduled') THEN 'rejected' ELSE status END"},
    ...rewrite('advisor_posts', POST.slice(1), posting.filter(r => found.some(p => p.id === r.id && (!p.boat_id || !B.includes(p.boat_id)))).map(r => ({id: r.id, was: POST.slice(1).map(c => r[c]!), is: POST.slice(1).map(c => tags(r[c]!))})).filter(r => r.is.some((v, i) => v !== r.was[i]))),
    ...texts, ...records,
    ...(twins.length ? [{table: 'fleet_vessels', where: IN('id', twins), set: "profile_status='hidden',map_display_consent='none',removal_requested_at=COALESCE(removal_requested_at,strftime('%Y-%m-%dT%H:%M:%fZ','now'))"}, {table: 'advisor_boats', where: IN('fleet_vessel_id', twins), set: "status='rejected'"}] : []),
    {table: 'advisor_contacts', where: ofBoat, set: 'boat_id=NULL'}, {table: 'advisor_boats', where: IN('id', B)}, {table: 'fleet_vessels', where: vessel('id')},
    // After the boat: an operator with no boat left. The condition is read inside the batch, so a boat added meanwhile keeps its operator.
    {table: 'fleet_operators', where: and(IN('id', O), {sql: 'NOT EXISTS (SELECT 1 FROM fleet_vessels v WHERE v.operator_id=fleet_operators.id)', args: []})},
    // And his id goes from a boat that his paper still names and that has no owner now.
    {table: 'fleet_vessels', where: and(IN('page_yes_operator_id', lone), {sql: 'NOT EXISTS (SELECT 1 FROM fleet_operators o WHERE o.id=fleet_vessels.page_yes_operator_id)', args: []}, {sql: `id NOT IN (${HELD_BOATS})`, args: []}), set: 'page_yes_operator_id=NULL'},
  ];

  // The list entries. An id already listed (a restored database) keeps its subject.
  const keys: Keys = {};
  // A number or name that another boat in our records has too gets an entry that refuses nothing ('shared'). A real one would refuse every row under it,
  // so that boat could not be collected any more. What the erased one leaves under it stays and is on the person's list ('unsure-rows'), and no page shows
  // the erased boat. An entry that an earlier erase made keeps its kind; there only this boat goes beside it, not confirmed.
  for (const {key, kind, w} of hashed) keys[key] = answer(list, key, w && theirs.has(w) ? 'shared' : kind, subject, (!!w?.yes && !theirs.has(w)) || keys[key]?.[2] === true);

  // An export is a copy made for one person, who can have a new one at once. So it goes whole, and nobody's data is lost, also when a chat in it
  // names another boat. That of somebody who is with another boat too goes after a week (FIXED_TIME).
  const people = B.length ? await all<{c: string}>(db, `SELECT owner_contact_id AS c FROM advisor_boats WHERE ${IN('id', B).sql} AND owner_contact_id IS NOT NULL UNION SELECT contact_id FROM advisor_crew WHERE ${ofBoat.sql}
    UNION SELECT id FROM advisor_contacts WHERE ${ofBoat.sql}`, J(B), ...ofBoat.args, ...ofBoat.args) : [];
  const both = new Set((await all<{c: string}>(db, `SELECT owner_contact_id AS c FROM advisor_boats WHERE owner_contact_id IS NOT NULL AND NOT ${IN('id', B).sql} UNION SELECT contact_id FROM advisor_crew WHERE NOT ${ofBoat.sql}
    UNION SELECT id FROM advisor_contacts WHERE boat_id IS NOT NULL AND NOT ${ofBoat.sql}`, J(B), ...ofBoat.args, ...ofBoat.args)).map(p => p.c));
  const held = (await all(db, `SELECT 1 AS x FROM fleet_legal_holds WHERE ${vessel().sql} AND released_at IS NULL`, J(V))).length > 0 || others.some(v => v.held && v.operator_id && O.includes(v.operator_id));
  const p: Plan = {who, subject, holds, boats, lone: lone.length > 0, keys, steps, held, photos: {keys: media.map(m => m.r2_key).filter(Boolean), prefixes: [...media.map(m => `advisor/derived/${m.id}/`), ...alone.map(p => `advisor/posts/${p}/`), ...people.filter(p => !both.has(p.c)).map(p => `advisor/exports/${p.c}/`)]}, posts: posts.flatMap(p => [p.ig_media_id, p.fb_post_id, p.fb_story_id]).filter((p): p is string => !!p), naming: posts.map(p => p.id), losing: posts.map(p => p.id).filter(p => ids(posting).includes(p)), saying: saying(), shared: saying().filter(p => !alone.includes(p)).sort(), radios: [...new Set(radios)].sort(), unsure: [...new Set(unsure)].sort(), stays: [...new Set(stays)].sort(),
    numbers: every.map(w => ({key: sign(w.kind, w.value), kind: w.kind, value: w.value, rows: w.rows, seen: w.seen, since: null, other_boat: theirs.has(w), confirmed: w.yes && !theirs.has(w)})),
    lookAlikes: [...unlinked.filter(b => norms.has(normal('name', b.name))), ...others.filter(v => norms.has(v.name_norm) || (v.mmsi && M.includes(v.mmsi)) || (v.call_sign && boats.some(b => b.call_sign === v.call_sign))).map(({id: other, name, region}) => ({id: other, name, region}))]};
  weigh(p, said);
  return p;
}

const ANOTHERS = 'The database gives that number or name to another boat too, so it cannot be confirmed.';
const MORE = 'Another name or boat has been seen with it since. Look at the line again before you confirm it.';
const HELD = 'This boat, or another boat of its operator, is under a legal demand. It can be hidden, not erased, until the demand is released.';

const due = (store: string, at: number): string => new Date(at + OUTSIDE[store]!.hours * HOUR).toISOString();
const change = ({table, set}: Step): string => set ? `UPDATE ${table} SET ${set}` : `DELETE FROM ${table}`;
/** So many as a person can go through from one line; it says when there are more. */
const some = (texts: readonly string[]): string[] => texts.length > 200 ? [...texts.slice(0, 200), `and ${texts.length - 200} more`] : [...texts];
type OpenLine = {who: Identity; numbers: Weak[]; subject: string};
const openNumbers = (p: Plan): Weak[] => p.numbers.filter(w => !w.confirmed);
const storageJobs = (p: Plan): Record<string, unknown> => ({...(openNumbers(p).length ? {'open-numbers': {who: p.who, numbers: openNumbers(p), subject: p.subject}} : {}), ...(p.photos.prefixes.length ? {photos: p.photos} : {}), ...(p.posts.length ? {'social-posts': {posts: p.posts}} : {}), ...(p.radios.length ? {'unmatched-radios': {radios: p.radios}} : {}), ...(p.unsure.length ? {'unsure-texts': {texts: some(p.unsure)}} : {}), ...(p.stays.length ? {'unsure-rows': {texts: some(p.stays)}} : {}), ...(p.shared.length ? {'shared-posts': {texts: p.shared}} : {})});
/** The open jobs 'hidden-boat' of these boats (one JSON list of ids). */
const HIDDEN = "store='hidden-boat' AND done_at IS NULL AND EXISTS (SELECT 1 FROM json_each(detail_json,'$.boats') b WHERE b.value IN (SELECT value FROM json_each(?)))";
/** How many records under a legal demand hold the boat. */
async function heldRecords(db: D1Database, p: Plan): Promise<number> {
  let n = 0;
  for (const step of p.steps) { const stays = kept(step); if (stays) n += (await all<{n: number}>(db, `SELECT COUNT(*) AS n FROM ${step.table} WHERE ${stays.sql}`, ...stays.args))[0]!.n; }
  return n;
}

/** The batch (header). Returns the erasure id, or null when it did nothing: the boat had gone, or a legal demand came first. */
async function commit(db: D1Database, p: Plan, by: string, now: string): Promise<string | null> {
  const id = randomId(), V = J(p.boats.map(b => b.id)), mine = 'EXISTS (SELECT 1 FROM fleet_erasures WHERE id=?)', at = Date.parse(now);
  const statements = [db.prepare(`INSERT INTO fleet_erasures(id,requested_at,requested_by) SELECT ?,coalesce((SELECT MIN(requested_at) FROM fleet_erasures WHERE id IN (SELECT erasure_id FROM fleet_erasure_jobs WHERE ${HIDDEN})),?),? WHERE EXISTS (SELECT 1 FROM fleet_vessels WHERE id=?)
    AND NOT EXISTS (SELECT 1 FROM fleet_legal_holds h WHERE h.released_at IS NULL AND (h.vessel_id IN (SELECT value FROM json_each(?))
      OR h.vessel_id IN (SELECT v.id FROM fleet_vessels v WHERE v.operator_id IN (SELECT operator_id FROM fleet_vessels WHERE id IN (SELECT value FROM json_each(?)))))) AND ${HOLDS}=?`).bind(id, V, now, by, p.boats[0]!.id, V, V, p.holds),
    // It was hidden until the demand was released: this erase takes the place of that line.
    db.prepare(`DELETE FROM fleet_erasures WHERE id IN (SELECT erasure_id FROM fleet_erasure_jobs WHERE ${HIDDEN}) AND ${mine}`).bind(V, id), db.prepare(`DELETE FROM fleet_erasure_jobs WHERE ${HIDDEN} AND ${mine}`).bind(V, id)];
  for (const [key, e] of Object.entries(p.keys)) for (const [subject, yes] of Object.entries(boatsOf(e)))
    statements.push(db.prepare(`INSERT INTO fleet_do_not_collect(key,kind,subject,confirmed) SELECT ?,?,?,? WHERE ${mine} ${KEEPS}`).bind(key, e[0], subject, Number(yes), id));
  const jobs: Record<string, unknown> = {'page-cache': null, ...Object.fromEntries(BOX.map(store => [store, {regions: p.who.regions, undecided: {}}])), 'box-papers': null, 'feed-history': null, 'list-copy': null, ...storageJobs(p)};
  for (const [store, detail] of Object.entries(jobs))
    statements.push(db.prepare(`INSERT INTO fleet_erasure_jobs(erasure_id,store,due_at,detail_json) SELECT ?,?,?,? WHERE ${mine}`)
      .bind(id, store, due(store, at), detail === null ? null : J(detail), id));
  for (const step of p.steps) {
    const may = free(step), stays = kept(step);
    if (stays) statements.push(db.prepare(`INSERT INTO fleet_erasure_jobs(erasure_id,store,due_at,detail_json) SELECT ?,'held-records',?,? WHERE ${mine} AND EXISTS (SELECT 1 FROM ${step.table} WHERE ${stays.sql}) ON CONFLICT DO NOTHING`)
      .bind(id, due('held-records', at), J(p.who), id, ...stays.args));
    if (step.newer) statements.push(db.prepare(`INSERT INTO fleet_erasure_jobs(erasure_id,store,due_at,detail_json) SELECT ?,'edited-texts',?,? WHERE ${mine} AND EXISTS (SELECT 1 FROM ${step.table} WHERE ${step.newer.sql}) ON CONFLICT DO NOTHING`)
      .bind(id, due('edited-texts', at), J(p.who), id, ...step.newer.args));
    statements.push(db.prepare(`UPDATE fleet_erasures SET rows_n=rows_n+(SELECT COUNT(*) FROM ${step.table} WHERE ${may.sql}) WHERE id=?`).bind(...may.args, id));
    statements.push(db.prepare(`${change(step)} WHERE ${may.sql} AND ${mine}`).bind(...step.args ?? [], ...may.args, id));
  }
  statements.push(pagesVersionWrite(db, at, mine, [id]));   // public pages are saved under this version: none made before now is served again
  const [first] = await db.batch(statements);
  return first?.meta.changes ? id : null;
}

// ---- the admin's action ---------------------------------------------------------------
/** GET .../erase: the first of the two asks. */
export async function previewErase(db: D1Database, id: string): Promise<Record<string, unknown> | null> {
  const p = await plan(db, id);
  if (!p) return null;
  const rows: Record<string, number> = {};
  for (const step of p.steps.filter(s => s.table !== 'fleet_operators')) {
    const may = free(step), n = (await all<{n: number}>(db, `SELECT COUNT(*) AS n FROM ${step.table} WHERE ${may.sql}`, ...may.args))[0]!.n;
    if (n) rows[step.table] = (rows[step.table] ?? 0) + n;
  }
  // What waits for the lawyer is counted as if he confirmed all he can: he has to know it before he ticks them.
  const held = await heldRecords(db, (await plan(db, id, undefined, p.numbers.filter(w => !w.other_boat).map(w => w.key))) ?? p);
  const outside = Object.entries(OUTSIDE).filter(([s]) => !SOMETIMES.includes(s) && (s !== 'photos' || p.photos.prefixes.length) && (s !== 'social-posts' || p.posts.length) && (s !== 'unmatched-radios' || p.radios.length) && (s !== 'unsure-rows' || p.stays.length) && (s !== 'shared-posts' || p.shared.length)).map(([store, {who, hours, what}]) => ({store, who, hours, what}));
  return {name: p.boats[0]!.name, same_boat: p.boats.slice(1).map(b => ({id: b.id, name: b.name})), look_alikes: p.lookAlikes, operator_too: p.lone, rows, total: Object.values(rows).reduce((a, b) => a + b, 0),
    numbers: p.numbers, outside, fixed_time: FIXED_TIME, legal_demand: p.held, waits_for_lawyer: held, cannot_be_undone: true};
}

/** POST .../erase: the second ask names the boat, and the numbers and names a person confirms to be only this boat's. */
export async function eraseVessel(env: Env, id: string, input: Record<string, unknown>, by: string, now: string): Promise<AdminOutcome<Record<string, unknown>>> {
  const db = env.DB!;
  for (const key of Object.keys(input)) if (!['confirm_name', 'cannot_be_undone', 'only_this_boats'].includes(key)) return {status: 'invalid', error: `unknown field: ${key}`};
  let p = await plan(db, id);
  if (!p) return {status: 'not-found'};
  if (p.held) return {status: 'conflict', error: HELD};
  if (input.confirm_name !== p.boats[0]!.name || input.cannot_be_undone !== true) return {status: 'invalid', error: "type the boat's exact name to confirm; this can't be undone"};
  const confirm = input.only_this_boats ?? [], ask = p.numbers;
  if (!Array.isArray(confirm) || confirm.some(key => !ask.some(w => w.key === key))) return {status: 'invalid', error: 'only_this_boats: numbers and names from the preview'};
  if (ask.some(w => w.other_boat && confirm.includes(w.key))) return {status: 'conflict', error: ANOTHERS};
  if (confirm.length) p = await plan(db, id, undefined, confirm as string[]);
  if (!p) return {status: 'not-found'};
  const erasure = await commit(db, p, by, now);
  if (!erasure) return {status: 'conflict', error: 'nothing was erased: the boat had just been erased or put under a legal demand; reload the page'};
  await settle(env, now).catch(error => console.error('Fleet erase follow-up failed', {reason: String((error as Error)?.message).slice(0, 200)}));   // the cron tries again
  return {status: 'ok', value: (await listErasures(db, now)).erasures.find(e => e.id === erasure)! as unknown as Record<string, unknown>};
}

/**
 * POST .../erasures/:id/confirm: a number or name that was left open is only this boat's after all. It is confirmed on the list, everything that
 * was cleared by the list is looked through again, and the rows go that nothing but this number proves.
 */
export async function confirmNumber(env: Env, id: string, input: Record<string, unknown>, now: string): Promise<AdminOutcome<Record<string, unknown>>> {
  const db = env.DB!, key = input.only_this_boats;
  if (typeof key !== 'string' || Object.keys(input).length !== 1) return {status: 'invalid', error: 'only_this_boats: one number or name of the line'};
  const [job] = await all<{d: string}>(db, "SELECT detail_json AS d FROM fleet_erasure_jobs WHERE erasure_id=? AND store='open-numbers' AND done_at IS NULL", id), detail = job && JSON.parse(job.d) as OpenLine;
  if (!detail?.numbers.some(w => w.key === key)) return {status: 'conflict', error: 'this erase has no such open number'};
  const p = await build(db, detail.who, await loadList(db), [key], detail.subject);   // as the database is now
  const found = p.numbers.find(w => w.key === key);
  if (found?.other_boat !== false) return {status: 'conflict', error: ANOTHERS};
  // The line shows what was known when it was opened. What came since he has to see first.
  const line = detail.numbers.find(w => w.key === key)!, more = found.seen.filter(n => !line.seen.some(s => normal('name', s) === normal('name', n)));
  if (more.length) {
    line.seen = [...line.seen, ...more].sort();
    await db.prepare("UPDATE fleet_erasure_jobs SET detail_json=? WHERE erasure_id=? AND store='open-numbers' AND detail_json=?").bind(J(detail), id, job!.d).run();
    return {status: 'conflict', error: MORE};
  }
  const numbers = detail.numbers.filter(w => w.key !== key);
  await db.batch([...addKeys(db, Object.fromEntries(Object.entries(p.keys).filter(([, v]) => v[2]))), ...lookAgain(db, id, detail.who.regions, now),
    db.prepare("UPDATE fleet_erasure_jobs SET detail_json=? WHERE erasure_id=? AND store='open-numbers' AND detail_json=?").bind(J({...detail, numbers}), id, job!.d)]);
  const {removed, held, edited} = await clearAgain(db, detail.who, id, now, await loadList(db));
  // The line goes with its last number. One that is signed for stays, and the text for the owner then says that something is kept.
  await db.batch([db.prepare('UPDATE fleet_erasures SET rows_n=rows_n+? WHERE id=?').bind(removed, id), ...(held ? [openJob(db, id, 'held-records', detail.who, now)] : []), ...(edited ? [openJob(db, id, 'edited-texts', detail.who, now)] : []), ...(numbers.length ? [] : [db.prepare("DELETE FROM fleet_erasure_jobs WHERE erasure_id=? AND store='open-numbers'").bind(id)])]);
  await settle(env, now);
  return {status: 'ok', value: (await listErasures(db, now)).erasures.find(e => e.id === id)! as unknown as Record<string, unknown>};
}

/** Everything that was cleared by the list is looked through again: a number or name has been confirmed. */
const lookAgain = (db: D1Database, id: string, regions: string[], now: string): D1PreparedStatement[] => [
  db.prepare(`UPDATE fleet_erasure_jobs SET done_at=NULL,due_at=?,detail_json=CASE WHEN store='list-copy' THEN NULL ELSE ? END WHERE erasure_id=? AND ${IN('store', []).sql}`).bind(due('list-copy', Date.parse(now)), J({regions, undecided: {}}), id, J([...BOX, 'list-copy'])),
  db.prepare("UPDATE fleet_erasure_jobs SET done_at=NULL,due_at=?,detail_json=NULL WHERE erasure_id=? AND store='feed-history'").bind(due('feed-history', Date.parse(now)), id)];
/** After a restore: what he has confirmed since the old copy was made. The line that came back does not ask it again, and goes with its last number. */
async function confirmedSince(db: D1Database, now: string): Promise<void> {
  const list = await loadList(db);
  for (const {id, d} of await all<{id: string; d: string}>(db, "SELECT erasure_id AS id,detail_json AS d FROM fleet_erasure_jobs WHERE store='open-numbers' AND done_at IS NULL")) {
    const line = JSON.parse(d) as OpenLine, numbers: Weak[] = [];
    for (const w of line.numbers) { const e = list.keys.get(await listKey(w.kind, w.value)); if (!e || !boatsOf(e)[line.subject]) numbers.push(w); }
    if (numbers.length < line.numbers.length) await db.batch([...lookAgain(db, id, line.who.regions, now), numbers.length ? db.prepare("UPDATE fleet_erasure_jobs SET detail_json=? WHERE erasure_id=? AND store='open-numbers'").bind(J({...line, numbers}), id) : db.prepare("DELETE FROM fleet_erasure_jobs WHERE erasure_id=? AND store='open-numbers'").bind(id)]);
  }
}

/** Nothing public shows these boats (one JSON list of ids) any more; an advisor page of theirs answers 404. */
const hiding = (db: D1Database, V: string, now: string): D1PreparedStatement[] => [
  db.prepare("UPDATE fleet_vessels SET profile_status='hidden',map_display_consent='none',removal_requested_at=COALESCE(removal_requested_at,?),updated_at=? WHERE id IN (SELECT value FROM json_each(?))").bind(now, now, V),
  db.prepare("UPDATE advisor_boats SET status='rejected',updated_at=? WHERE fleet_vessel_id IN (SELECT value FROM json_each(?)) AND status<>'rejected'").bind(now, V),
  pagesVersionWrite(db, Date.parse(now)),
];

/**
 * A listed boat that came back and may not be erased now: it is hidden, no post about it goes out any more, saved answers for its port
 * go, and one line in the list of erased boats waits for the lawyer. Does nothing when all that is so already.
 */
async function hide(db: D1Database, p: Plan, now: string): Promise<void> {
  const V = J(p.boats.map(b => b.id)), posts = J(p.naming), id = randomId(), ofPosts = "status IN ('draft','approved','scheduled') AND id IN (SELECT value FROM json_each(?))";
  const left = await all(db, `SELECT 1 AS x FROM fleet_vessels WHERE id IN (SELECT value FROM json_each(?)) AND (profile_status<>'hidden' OR map_display_consent<>'none') UNION ALL SELECT 1 FROM advisor_boats WHERE fleet_vessel_id IN (SELECT value FROM json_each(?)) AND status<>'rejected'
    UNION ALL SELECT 1 FROM advisor_posts WHERE ${ofPosts} UNION ALL SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM fleet_erasure_jobs WHERE ${HIDDEN})`, V, V, posts, V);
  if (!left.length) return;
  await db.batch([...hiding(db, V, now),
    db.prepare(`UPDATE advisor_posts SET status='rejected',error='names an erased boat',updated_at=? WHERE ${ofPosts}`).bind(now, posts),
    db.prepare("DELETE FROM advisor_daily_answers WHERE substr(key,1,instr(key,':')-1) IN (SELECT port FROM advisor_boats WHERE fleet_vessel_id IN (SELECT value FROM json_each(?)))").bind(V),
    db.prepare(`INSERT INTO fleet_erasures(id,requested_at,requested_by) SELECT ?,?,'restore-check' WHERE NOT EXISTS (SELECT 1 FROM fleet_erasure_jobs WHERE ${HIDDEN})`).bind(id, now, V),
    db.prepare("INSERT INTO fleet_erasure_jobs(erasure_id,store,due_at,detail_json) SELECT id,'hidden-boat',?,? FROM fleet_erasures WHERE id=?").bind(due('hidden-boat', Date.parse(now)), J({boats: p.boats.map(b => b.id)}), id),
  ]);
}
/**
 * The posts that may show an erased boat: those on an open line 'shared-posts', and those that say a boat which came back and is only hidden
 * now, also one of a boat under a legal demand, which nobody may change. The publisher asks right before it publishes
 * (advisor/social/publish.ts) and leaves such a post as it is, and its picture is not served (routes/advisor.ts).
 */
export async function barredPosts(db: D1Database): Promise<string[]> {
  const out = new Set((await all<{id: string}>(db, "SELECT t.value AS id FROM fleet_erasure_jobs, json_each(detail_json,'$.texts') t WHERE store='shared-posts' AND done_at IS NULL")).map(r => r.id));
  for (const {v} of await all<{v: string}>(db, "SELECT DISTINCT b.value AS v FROM fleet_erasure_jobs, json_each(detail_json,'$.boats') b WHERE store='hidden-boat' AND done_at IS NULL"))
    for (const id of (await plan(db, v))?.saying ?? []) out.add(id);
  return [...out];
}
/** Those, and the posts of a boat that is hidden or that somebody asked us to remove, with a photo of it, or that name it in their words or their picture (K-26). `only`: asks for one post, also when it is out. None is published, and its picture is not served; an admin may still change or reject the second kind. */
export async function closedPosts(db: D1Database, only: string | null = null): Promise<string[]> {
  const posts = await all<{id: string; region: string; at: string; words: string; shows: number}>(db, `SELECT p.id,p.region,p.created_at AS at,p.caption||' '||coalesce((SELECT value FROM job_state WHERE key='advisor.graphic.'||p.id),'') AS words,
    EXISTS (SELECT 1 FROM advisor_boats b WHERE NOT ${mayNameSql()} AND (b.id=p.boat_id OR b.id IN (SELECT m.boat_id FROM advisor_media m WHERE m.id IN ${postPhotosSql('p')}))) AS shows
    FROM advisor_posts p WHERE CASE WHEN ?1 IS NULL THEN p.status NOT IN ('posted','rejected') ELSE p.id=?1 END`, only);
  const closed = await closedBoats(db);
  return [...new Set([...await barredPosts(db), ...posts.filter(p => p.shows || closed.named(p.words, p.at, {region: p.region})).map(p => p.id)])];
}
/** Why a post stays as it is and does not go out. */
export const BARRED = 'this post may show a boat that was erased, hidden or removed: it is not published before somebody has looked at it (Fleet, the boat and the list of erased boats)';
/** The line of the hidden boat says which post was not published for its sake. */
export const sayBarred = (db: D1Database, post: string): Promise<unknown> => db.prepare(`UPDATE fleet_erasure_jobs SET detail_json=json_set(detail_json,'$.posts',json_insert(coalesce(json_extract(detail_json,'$.posts'),'[]'),'$[#]',?))
  WHERE store='hidden-boat' AND done_at IS NULL AND NOT EXISTS (SELECT 1 FROM json_each(detail_json,'$.posts') WHERE value=?)`).bind(post, post).run();
/** True while the boat came back with a restored database and waits, hidden, until it can be erased. */
export const comesBackHidden = async (db: D1Database, id: string): Promise<boolean> => (await all(db, `SELECT 1 AS x FROM fleet_erasure_jobs WHERE ${HIDDEN}`, J([id]))).length > 0;

/** POST .../legal-demand: hide only, or release. Nothing is deleted either way. */
export async function legalDemand(db: D1Database, id: string, input: Record<string, unknown>, by: string, now: string): Promise<AdminOutcome<Record<string, unknown>>> {
  for (const key of Object.keys(input)) if (!['reason', 'release'].includes(key)) return {status: 'invalid', error: `unknown field: ${key}`};
  const [boat] = HEX32.test(id) ? await all<{profile_status: string; map_display_consent: string; removal_requested_at: string | null}>(db, 'SELECT profile_status,map_display_consent,removal_requested_at FROM fleet_vessels WHERE id=?', id) : [];
  if (!boat) return {status: 'not-found'};
  if (input.release !== undefined) {
    if (input.release !== true || input.reason !== undefined) return {status: 'invalid', error: 'release must be true, alone'};
    const r = await db.prepare('UPDATE fleet_legal_holds SET released_at=?,released_by=? WHERE vessel_id=? AND released_at IS NULL').bind(now, by, id).run();
    return r.meta.changes ? {status: 'ok', value: {vessel_id: id, legal_demand: false}} : {status: 'conflict', error: 'this boat is under no legal demand'};
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || reason.length > 500) return {status: 'invalid', error: 'reason: say which demand, in at most 500 characters'};
  const linked = await all<{id: string; status: string}>(db, 'SELECT id,status FROM advisor_boats WHERE fleet_vessel_id=?', id);
  await db.batch([
    db.prepare(`INSERT INTO fleet_legal_holds(vessel_id,reason,before_json,held_at,held_by) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM fleet_vessels WHERE id=?)
      ON CONFLICT(vessel_id) DO UPDATE SET reason=excluded.reason,held_at=excluded.held_at,held_by=excluded.held_by,released_at=NULL,released_by=NULL WHERE released_at IS NOT NULL`)
      .bind(id, reason, J({...boat, advisor_boats: linked}), now, by, id),
    ...hiding(db, J([id]), now),
  ]);
  const [hold] = await all(db, 'SELECT 1 AS x FROM fleet_legal_holds WHERE vessel_id=? AND released_at IS NULL', id);
  return hold ? {status: 'ok', value: {vessel_id: id, legal_demand: true, erased: false, owner_text: OWNER_TEXT.hidden}} : {status: 'conflict', error: 'the boat had just been erased; reload the page'};
}

/** The current legal demand on a boat, for its admin page and to keep it hidden. */
export const holdOf = (db: D1Database, id: string): Promise<{reason: string; held_at: string} | null> =>
  db.prepare('SELECT reason,held_at FROM fleet_legal_holds WHERE vessel_id=? AND released_at IS NULL').bind(id).first<{reason: string; held_at: string}>();

// ---- receipts --------------------------------------------------------------------------
interface Job {erasure_id: string; store: string; due_at: string; done_at: string | null; removed_n: number | null; detail_json: string | null}
export interface Erasure {id: string; requested_at: string; requested_by: string; rows: number; finished_at: string | null; owner_text: string | null;
  stores: {store: string; who: Who; what: string; due_at: string; done_at: string | null; removed: number | null; overdue: boolean; posts?: string[]; radios?: string[]; texts?: string[]; numbers?: Weak[]; regions?: string[]; undecided?: number}[]}
type BoxDetail = {regions: string[]; undecided: Record<string, number>};

/** What a box store still waits for: the regions with no receipt, and how many places there a program could not decide. */
function boxState(j: Job): {regions?: string[]; undecided?: number} {
  if (j.done_at || !j.detail_json || OUTSIDE[j.store]?.who !== 'box') return {};
  const {regions, undecided} = JSON.parse(j.detail_json) as BoxDetail, n = Object.values(undecided).reduce((a, b) => a + b, 0);
  return {regions, ...(n ? {undecided: n} : {})};
}

/** GET /api/admin/fleet/erasures: newest first. The text for the owner is there only when the erase is finished. */
export async function listErasures(db: D1Database, now: string): Promise<{erasures: Erasure[]}> {
  const rows = await all<{id: string; requested_at: string; requested_by: string; rows_n: number; finished_at: string | null}>(db, 'SELECT * FROM fleet_erasures ORDER BY requested_at DESC,id LIMIT 100');
  const jobs = await all<Job>(db, `SELECT * FROM fleet_erasure_jobs WHERE ${IN('erasure_id', []).sql} ORDER BY store`, J(rows.map(r => r.id)));
  return {erasures: rows.map(({rows_n, ...r}) => ({...r, rows: rows_n, owner_text: r.finished_at ? OWNER_TEXT.erased + (jobs.some(j => j.erasure_id === r.id && j.store === 'open-numbers') ? OWNER_TEXT.left : '') : null, stores: jobs.filter(j => j.erasure_id === r.id).map(j => ({
    store: j.store, who: OUTSIDE[j.store]?.who ?? 'person', what: OUTSIDE[j.store]?.what ?? j.store, due_at: j.due_at, done_at: j.done_at, removed: j.removed_n, overdue: !j.done_at && j.due_at < now && OUTSIDE[j.store]?.who !== 'lawyer', ...boxState(j),
    ...(['social-posts', 'unmatched-radios', 'unsure-texts', 'unsure-rows', 'shared-posts'].includes(j.store) && j.detail_json ? JSON.parse(j.detail_json) as {posts?: string[]; radios?: string[]; texts?: string[]} : {}),
    ...(j.store === 'open-numbers' && j.detail_json ? {numbers: (JSON.parse(j.detail_json) as {numbers: Weak[]}).numbers} : {}),
    ...(j.store === 'hidden-boat' && j.detail_json ? {posts: (JSON.parse(j.detail_json) as {posts?: string[]}).posts} : {})}))}))};
}

/** Done, and what the line said of the boat goes. */
const receipt = (db: D1Database, erasure: string, store: string, removed: number, now: string): D1PreparedStatement =>
  db.prepare("UPDATE fleet_erasure_jobs SET done_at=?,removed_n=?,detail_json=NULL WHERE erasure_id=? AND store=? AND done_at IS NULL").bind(now, removed, erasure, store);
const count = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < 1e12;

/**
 * The box's receipt for one region of a store: the region is done, or it has places only a person can decide and stays open with
 * their number. The store is done with its last region. A region the job does not name changes nothing.
 */
function regionReceipt(db: D1Database, erasure: string, store: string, region: string, removed: number, undecided: number, now: string): D1PreparedStatement[] {
  const open = "erasure_id=? AND store=? AND done_at IS NULL", named = "EXISTS (SELECT 1 FROM json_each(detail_json,'$.regions') WHERE value=?)";
  return [undecided
    ? db.prepare(`UPDATE fleet_erasure_jobs SET removed_n=coalesce(removed_n,0)+?,detail_json=json_set(detail_json,'$.undecided.'||?,?) WHERE ${open} AND ${named}`).bind(removed, region, undecided, erasure, store, region)
    : db.prepare(`UPDATE fleet_erasure_jobs SET removed_n=coalesce(removed_n,0)+?,detail_json=json_remove(json_set(detail_json,'$.regions',json((SELECT json_group_array(value) FROM json_each(detail_json,'$.regions') WHERE value<>?))),'$.undecided.'||?) WHERE ${open} AND ${named}`)
      .bind(removed, region, region, erasure, store, region),
  db.prepare(`UPDATE fleet_erasure_jobs SET done_at=?,detail_json=NULL WHERE ${open} AND json_array_length(detail_json,'$.regions')=0`).bind(now, erasure, store)];
}
/** A person signs for a box store: only when every region that is left waits for exactly that. */
const decided = (db: D1Database, erasure: string, store: string, removed: number, now: string): D1PreparedStatement => db.prepare(`UPDATE fleet_erasure_jobs SET done_at=?,removed_n=coalesce(removed_n,0)+?,detail_json=NULL
  WHERE erasure_id=? AND store=? AND done_at IS NULL AND NOT EXISTS (SELECT 1 FROM json_each(detail_json,'$.regions') r WHERE json_extract(fleet_erasure_jobs.detail_json,'$.undecided.'||r.value) IS NULL)`).bind(now, removed, erasure, store);

/** Record receipts from `who`. A store that still holds something, or that somebody else clears, gives no receipt. */
async function record(env: Env, given: unknown, who: Who, now: string): Promise<{done: number} | {error: string}> {
  const db = env.DB!;
  if (!Array.isArray(given) || !given.length || given.length > 500) return {error: 'receipts must be a list of 1 to 500'};
  const statements: D1PreparedStatement[] = [], own: number[] = [];
  for (const [i, raw] of given.entries()) {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>, store = typeof r.store === 'string' ? OUTSIDE[r.store] : undefined;
    if (typeof r.erasure_id !== 'string' || !store || (store.who !== who && !(who === 'person' && store.who === 'box')) || !count(r.removed)) return {error: `receipts[${i}]: invalid`};
    if (r.remaining !== 0) return {error: `receipts[${i}]: the store still holds the boat`};
    own.push(statements.length);
    if (who === 'box') {
      if (typeof r.region !== 'string' || !/^[A-Z]{2}$/.test(r.region) || !(r.undecided === undefined || count(r.undecided))) return {error: `receipts[${i}]: a region, and a count of what it could not decide`};
      statements.push(...regionReceipt(db, r.erasure_id, r.store as string, r.region, r.removed, (r.undecided as number | undefined) ?? 0, now));
    }
    else statements.push((store.who === 'box' ? decided : receipt)(db, r.erasure_id, r.store as string, r.removed, now));
  }
  const results = await db.batch(statements), done = own.reduce((n, i) => n + Number(results[i]!.meta.changes ?? 0), 0);
  await settle(env, now);
  return {done};
}
/** POST /api/fleet/jobs/erasures. */
export async function boxReceipts(env: Env, request: Request, now: string): Promise<{status: number; body: Record<string, unknown>}> {
  const raw = await body(request, 256 * 1024), out = await record(env, raw.receipts, 'box', now);
  return 'error' in out ? {status: 400, body: out} : {status: 200, body: {ok: true, ...out}};
}
/** POST /api/admin/fleet/erasures/:id/receipt. */
export async function personReceipt(env: Env, id: string, input: Record<string, unknown>, now: string): Promise<AdminOutcome<Record<string, unknown>>> {
  const out = await record(env, [{erasure_id: id, store: input.store, removed: input.removed, remaining: 0}], 'person', now);
  if ('error' in out) return {status: 'invalid', error: 'store and removed (a count) are needed, for a store a person clears'};
  return out.done ? {status: 'ok', value: {id, ...out}} : {status: 'conflict', error: 'no open job for that store'};
}

// ---- after the batch, and after a restore ------------------------------------------------
export const LIST_COPY = 'fleet/do-not-collect.json';   // in the private bucket, never served
type Bucket = Pick<R2Bucket, 'get' | 'put' | 'list' | 'delete'>;

type Copy = {keys: Keys; etag: string | null};
const copies = new WeakMap<Bucket, Copy>();   // what this isolate read last; storage is asked every time whether it still holds
async function readCopy(bucket: Bucket): Promise<Copy> {
  recordReads(1);
  const last = copies.get(bucket), object = last?.etag ? await bucket.get(LIST_COPY, {onlyIf: new Headers({'If-None-Match': last.etag})}) : await bucket.get(LIST_COPY);
  if (!object) return {keys: {}, etag: null};
  if (last && object.httpEtag === last.etag) return last;
  const value = await (object as R2ObjectBody).json() as {keys?: Keys};
  if (!value || typeof value.keys !== 'object' || !value.keys || Object.values(value.keys).some(v => !Array.isArray(v) || !KINDS.includes(v[0]))) throw Error('the copy of the do-not-collect list is unreadable');
  const read = {keys: value.keys, etag: object.httpEtag};
  copies.set(bucket, read);
  return read;
}

const COPY_TRIES = 20;
/**
 * Add the database's list to the copy, keeping every key the copy already had. It is written only over the version that was read,
 * so two erases at once cannot lose each other's keys: the later one reads again. Returns only when the copy holds the whole list.
 */
async function writeCopy(db: D1Database, bucket: Bucket): Promise<void> {
  for (let n = 0; n < COPY_TRIES; n++) {
    const {keys, etag} = await readCopy(bucket), mine: Keys = Object.fromEntries([...(await loadList(db)).keys].map(([key, v]) => [key, joined(v, keys[key])]));
    if (Object.entries(mine).every(([key, v]) => Object.hasOwn(keys, key) && alike(keys[key]!, v))) return;
    if (await bucket.put(LIST_COPY, J({schema_version: 1, keys: {...keys, ...mine}}), {httpMetadata: {contentType: 'application/json'}, onlyIf: new Headers(etag === null ? {'If-None-Match': '*'} : {'If-Match': etag})}) !== null) return;
  }
  throw Error('the copy of the do-not-collect list kept changing');
}

/**
 * Erase again whatever the tables hold of a listed boat: the boat itself after a restore, or rows a request that was
 * already running wrote after the batch. A boat that may not be erased now is hidden, and waits for the lawyer. Returns how many boats
 * and stray rows went and how many wait; it throws when a listed boat is neither erased nor hidden.
 * `list` is the list to go by when the database's own is not whole.
 */
export async function sweep(env: Env, now: string, list?: DoNotCollect): Promise<{boats: number; strays: number; held: number}> {
  const db = env.DB!, out = {boats: 0, strays: 0, held: 0}, hidden = new Set<string>(), restored = !!list, stays: string[] = [];
  list ??= await loadList(db);
  if (list.empty) return out;
  for (const b of await all<Boat>(db, `SELECT ${BOAT} FROM fleet_vessels`)) {
    const is = await isListed(db, list, b), hit = is && await list.refuses({vessel: b.id, doc: b.uscg_doc, reg: b.state_reg, hin: b.hull_id});
    if (hit && (is === 'doubt' || is === 'open')) stays.push(`fleet_vessels ${b.id}`);   // its registration is listed, and it can be another boat
    if (!hit || is !== 'listed') continue;
    let p = await plan(db, b.id, list, [], hit.subject);
    if (p && !p.held) {
      if (await commit(db, p, 'restore-check', now)) { out.boats++; list = list.with((await loadList(db)).keys); continue; }   // its rows can say a number that nobody has answered for it yet
      p = await plan(db, b.id, list, [], hit.subject);   // a legal demand came in meanwhile, or another run was faster
    }
    if (!p) continue;   // it went with an earlier row of the same boat
    if (!p.held) throw Error('a legal demand came in while a boat was erased again');   // tried again by the next run
    await hide(db, p, now);
    hidden.add(hit.subject);
    out.held++;
  }
  const known = 'NOT EXISTS (SELECT 1 FROM fleet_vessels v WHERE v.id=vessel_id)', waits = (subjects: readonly string[]): boolean => subjects.length > 0 && !subjects.some(s => hidden.has(s));   // nothing of a boat that is only hidden goes
  for (const table of ['fleet_events', 'fleet_trips', 'fleet_ais_watch', 'fleet_departures', 'fleet_offerings', 'fleet_vessel_facts', 'fleet_aliases', 'fleet_link_clicks', 'fleet_changes']) {
    for (const {v} of await all<{v: string}>(db, `SELECT DISTINCT vessel_id AS v FROM ${table} WHERE vessel_id IS NOT NULL AND ${known}`)) if (await list.subjectOf('vessel', v)) {
      if (table === 'fleet_ais_watch') for (const at of await guessed(db, list, [v])) { await db.prepare(`UPDATE fleet_ais_watch SET vessel_id=NULL WHERE ${PLACE}=?`).bind(at).run(); stays.push(`fleet_ais_watch ${at}`); }
      const trips = 'trip_id IN (SELECT id FROM fleet_trips WHERE vessel_id=?)';
      const batch = table === 'fleet_trips' ? [...['fleet_trip_reports', 'fleet_segment_labels', 'fleet_segments'].map(t => db.prepare(`DELETE FROM ${t} WHERE ${trips}`).bind(v))] : [];
      for (const r of await db.batch([...batch, db.prepare(`DELETE FROM ${table} WHERE vessel_id=?`).bind(v)])) out.strays += Number(r.meta.changes ?? 0);
    }
  }
  // By the same rule as in the erase. What other boats have is read only after a restore, or when a radio of no boat would go.
  const shared = new Set<string>(); let radios = await byRadio(db, list, shared);
  if (restored || radios.goes.length) {
    for (const [key, rows] of await othersOf(await sayings(db), list)) { const at = key.indexOf(' '), kind = key.slice(0, at) as Kind; if ((kind === 'mmsi' || kind === 'cs') && await list.subjectOf(kind, key.slice(at + 1))) { shared.add(key); stays.push(...rows.flatMap(r => rowOf(r, key))); } }
    radios = await byRadio(db, list, shared);
  }
  stays.push(...radios.stays);
  for (const at of radios.goes) {
    const [r] = await all<{mmsi: string; c: string | null}>(db, `SELECT mmsi,ais_call_sign AS c FROM fleet_ais_watch WHERE vessel_id IS NULL AND ${PLACE}=?`, at);
    if (r && waits([...await list.subjectsOf('mmsi', r.mmsi), ...await list.subjectsOf('cs', r.c)])) out.strays += Number((await db.prepare(`DELETE FROM fleet_ais_watch WHERE vessel_id IS NULL AND ${PLACE}=?`).bind(at).run()).meta.changes ?? 0);
  }
  for (const {id, s} of await all<{id: string; s: string}>(db, "SELECT id,subject_id AS s FROM fleet_reviews WHERE status='open' AND subject_id IS NOT NULL"))
    if (waits(await list.subjectsOf('vessel', s))) out.strays += Number((await db.prepare(`DELETE FROM fleet_reviews WHERE id=? AND NOT coalesce((${HELD_ROWS.fleet_reviews}),0)`).bind(id).run()).meta.changes ?? 0);
  out.strays += await strayNames(db, list, now, hidden, restored, stays);
  return out;
}

/**
 * The texts that are searched for a boat with no row of its own. The first at each cron: a run that was under way can have written it. All
 * of them after a restore. Not the chats, of which there can be too many to try every run of words in one request: nothing shows them, the
 * erase clears them when the boat has its row or a name is found in any other table (build), and else they go after 180 days (FIXED_TIME).
 */
const SPOKEN: readonly {table: string; key?: string; columns: readonly string[]; only?: string}[] = [
  {table: 'fleet_reviews', columns: ['candidate_json', 'proposal_json', 'decision_json'], only: "status='open'"},
  {table: 'fleet_reviews', columns: ['candidate_json', 'proposal_json', 'decision_json'], only: "status<>'open'"}, {table: 'fleet_changes', columns: ['before_json', 'after_json']}, {table: 'fleet_vessel_facts', columns: ['value_json', 'source_url']},
  {table: 'fleet_runs', columns: ['counts_json', 'error']}, {table: 'fleet_operators', columns: ['lead_score_json']}, {table: 'fleet_outreach', columns: ['body']}, {table: 'fleet_offerings', columns: ['name']}, {table: 'fleet_departures', columns: ['load_text']},
  {table: 'fleet_segment_labels', columns: ['basis']}, {table: 'advisor_posts', columns: ['caption', 'collaborators_json', 'user_tags_json']}, {table: 'advisor_reports', columns: ['notes']}, {table: 'advisor_reviews', columns: ['note']},
  {table: 'job_state', key: 'key', columns: ['value'], only: "key LIKE 'advisor.%'"},
];
/**
 * An erased boat in the texts of others when its own row is not there to say its names: the list, which has only hashes, finds how it is
 * written (DoNotCollect.found), and from there on it is the erase itself (build, clearAgain) that finds and clears it in every table.
 * What stays gets a line in the list of erased boats: a text under a legal demand, one that somebody goes on changing, and, after a
 * restore, one where the words may be something else.
 */
async function strayNames(db: D1Database, list: DoNotCollect, now: string, hidden: ReadonlySet<string>, restored: boolean, stays: readonly string[]): Promise<number> {
  const names = new Set<string>(), numbers = new Set<string>(), unsure = new Set<string>(), read = new Map<string, Spot[]>(), id = randomId();
  for (const {table, key = 'id', columns, only = '1'} of restored ? SPOKEN : SPOKEN.slice(0, 1)) for (let after = 0; ;) {
    const rows = await all<{r: number; k: string} & Record<string, string | null>>(db, `SELECT rowid AS r,${key} AS k,${columns.join(',')} FROM ${table} WHERE rowid>? AND ${only} ORDER BY rowid LIMIT 500`, after);
    for (const row of rows) for (const text of new Set(columns.flatMap(c => values(parse(row[c]!)).split('\n')))) {
      if (!text.trim()) continue;
      if (!read.has(text)) read.set(text, await list.found(text));
      for (const spot of read.get(text)!) {
        if (hidden.has(spot.subject)) continue;
        if (spot.sure && spot.proof) (spot.number ? numbers : names).add(spot.word); else if (!spot.other) unsure.add(`${table} ${row.k}`);
      }
    }
    if (rows.length < 500) break;
    after = Number(rows.at(-1)!.r);
  }
  const line = db.prepare("INSERT INTO fleet_erasures(id,requested_at,requested_by) VALUES(?,?,'restore-check') ON CONFLICT(id) DO NOTHING").bind(id, now);
  const open = await all<Job>(db, "SELECT * FROM fleet_erasure_jobs WHERE done_at IS NULL AND store IN ('held-records','edited-texts','unsure-texts','unsure-rows')");
  /** An open job that knows the boat by these words: it goes through all tables itself at every cron (settle), and one line is enough. */
  const said = (...stores: string[]): boolean => open.some(j => { if (!stores.includes(j.store)) return false; const all = j.detail_json!.toLowerCase(); return [...names, ...numbers].every(n => all.includes(J(n).slice(1, -1).toLowerCase())); });
  let removed = 0;
  if ((names.size || numbers.size) && (restored || !said('held-records', 'edited-texts'))) {
    const who: Identity = {boats: [], aliases: [...names].sort().map(n => ({alias: n, alias_norm: normal('name', n)})), advisor: [], mmsis: [...numbers].sort(), calls: [], regs: [], regions: []};
    const left = await clearAgain(db, who, id, now, list, line);   // the whole list: after a restore the database's own is not whole yet
    removed = left.removed;
    for (const [store, n] of [['held-records', left.held], ['edited-texts', left.edited]] as const) if (n && !said(store)) await db.batch([line, openJob(db, id, store, who, now)]);
  }
  // The old copy brought them back, so whoever signed before is asked again; the erase of a boat that came back has asked already.
  const asked = new Set((await all<{t: string}>(db, "SELECT t.value AS t FROM fleet_erasure_jobs, json_each(detail_json,'$.texts') t WHERE done_at IS NULL AND store IN ('unsure-texts','unsure-rows')")).map(r => r.t));
  if (restored) for (const [store, found] of [['unsure-texts', unsure], ['unsure-rows', new Set(stays)]] as const) {
    const ask = [...found].filter(u => !asked.has(u)).sort();
    if (ask.length) await db.batch([line, openJob(db, id, store, {texts: some(ask)}, now)]);
  }
  const posts = restored ? postsIn([...unsure]) : [];
  if (posts.length) await db.batch([line, openJob(db, id, 'shared-posts', {texts: posts}, now)]);
  return removed;
}

const TRIES = 3;
/**
 * What others' rows still say about a boat that is gone, for a job that kept who it was: everything that is under no demand is cleared.
 * A text that somebody changes in between is read again, a few times. `edited`: how many still name the boat after that.
 */
async function clearAgain(db: D1Database, who: Identity, erasure: string, now: string, list: DoNotCollect, line?: D1PreparedStatement): Promise<{removed: number; held: number; edited: number}> {
  let removed = 0;
  for (let n = 1; ; n++) {
    const p = await build(db, who, list), more = Object.entries(storageJobs({...p, numbers: [], radios: [], unsure: [], stays: [], shared: line ? p.shared : p.shared.filter(id => p.losing.includes(id))}));
    const results = await db.batch([...p.steps.map(step => { const may = free(step); return db.prepare(`${change(step)} WHERE ${may.sql}`).bind(...step.args ?? [], ...may.args); }),
      // Not the radios, the unsure texts and what stays: a person was asked about them once, when the boat was erased.
      ...(line && more.length ? [line] : []), ...more.map(([store, detail]) => openJob(db, erasure, store, detail, now))]);
    removed += results.slice(0, p.steps.length).reduce((sum, r) => sum + Number(r.meta.changes ?? 0), 0);
    const again = await build(db, who, list);
    let edited = 0;
    for (const step of again.steps.filter(s => s.newer)) { const may = free(step); edited += (await all<{n: number}>(db, `SELECT COUNT(*) AS n FROM ${step.table} WHERE ${may.sql}`, ...may.args))[0]!.n; }
    if (!edited || n === TRIES) return {removed, held: await heldRecords(db, again), edited};
  }
}
/** Open a job of an erase, or open it again. */
const openJob = (db: D1Database, erasure: string, store: string, detail: unknown, now: string): D1PreparedStatement => db.prepare(`INSERT INTO fleet_erasure_jobs(erasure_id,store,due_at,detail_json) VALUES(?,?,?,?)
  ON CONFLICT(erasure_id,store) DO UPDATE SET due_at=excluded.due_at,done_at=NULL,detail_json=CASE WHEN done_at IS NULL THEN json_object('texts',json((SELECT json_group_array(value) FROM (SELECT value FROM json_each(fleet_erasure_jobs.detail_json,'$.texts') UNION SELECT value FROM json_each(excluded.detail_json,'$.texts'))))) ELSE excluded.detail_json END
  WHERE done_at IS NOT NULL OR store='shared-posts'`).bind(erasure, store, due(store, Date.parse(now)), J(detail));

/** Clear what the Worker reaches, look at the tables once more, and finish every erase whose receipts are all in. Safe to run at any time. */
export async function settle(env: Env, now: string): Promise<{open: number; overdue: number; finished: number}> {
  const db = env.DB!, bucket = env.ADVISOR_MEDIA as Bucket | undefined;
  const open = await all<Job>(db, 'SELECT * FROM fleet_erasure_jobs WHERE done_at IS NULL');
  const waiting = await all<{id: string}>(db, 'SELECT id FROM fleet_erasures WHERE finished_at IS NULL');
  if (!open.length && !waiting.length) return {open: 0, overdue: 0, finished: 0};
  await sweep(env, now);
  for (const job of open) {
    if (job.store === 'page-cache' && job.due_at <= now) await receipt(db, job.erasure_id, job.store, 0, now).run();
    if (job.store === 'list-copy' && bucket) { await writeCopy(db, bucket); await receipt(db, job.erasure_id, job.store, 0, now).run(); }
    if (job.store === 'photos' && bucket) {
      const {keys, prefixes} = JSON.parse(job.detail_json ?? '{"keys":[],"prefixes":[]}') as Plan['photos'];
      let removed = 0;
      for (let i = 0; i < keys.length; i += 1000) { await bucket.delete(keys.slice(i, i + 1000)); removed += Math.min(1000, keys.length - i); }
      for (const prefix of prefixes) for (;;) {
        const found = (await bucket.list({prefix, limit: 1000})).objects.map(o => o.key);
        if (!found.length) break;
        await bucket.delete(found); removed += found.length;
      }
      await receipt(db, job.erasure_id, job.store, removed, now).run();
    }
    // What is no longer under a demand is cleared now, and a text that was edited during the erase is read again. The rest goes on waiting.
    if (job.store === 'held-records' || job.store === 'edited-texts') {
      const {removed, held, edited} = await clearAgain(db, JSON.parse(job.detail_json!) as Identity, job.erasure_id, now, await loadList(db)), other = job.store === 'held-records' ? edited && 'edited-texts' : held && 'held-records';
      await db.batch([...(other ? [openJob(db, job.erasure_id, other, JSON.parse(job.detail_json!), now)] : []), ...((job.store === 'held-records' ? held : edited) ? [] : [receipt(db, job.erasure_id, job.store, removed, now)])]);
    }
  }
  const finished = await db.prepare(`UPDATE fleet_erasures SET finished_at=? WHERE finished_at IS NULL AND NOT EXISTS (SELECT 1 FROM fleet_erasure_jobs j WHERE j.erasure_id=fleet_erasures.id AND j.done_at IS NULL)`).bind(now).run();
  const left = await all<{store: string; due_at: string}>(db, 'SELECT store,due_at FROM fleet_erasure_jobs WHERE done_at IS NULL'), overdue = left.filter(j => j.due_at < now && OUTSIDE[j.store]?.who !== 'lawyer').length;
  if (overdue) console.error('Fleet erase overdue', {stores: overdue});   // counts only
  return {open: left.length, overdue, finished: Number(finished.meta.changes ?? 0)};
}

/** job_state: a sweep after a restore is under way. While it is there no page that can show a boat answers. */
export const SWEEPING = 'fleet.erase.sweep';
/** True when the database has exactly the keys of the copy, each confirmed or not as there, and no sweep is under way. */
async function whole(db: D1Database, bucket: Bucket): Promise<boolean> {
  const [rows, {keys}] = await Promise.all([all<{k: string | null; kind: Kind; c: number; s: string; o: string | null}>(db, "SELECT key AS k,kind,confirmed AS c,subject AS s,others AS o FROM fleet_do_not_collect UNION ALL SELECT NULL,'',0,'',NULL FROM job_state WHERE key=?", SWEEPING), readCopy(bucket)]);
  return rows.length === Object.keys(keys).length && rows.every(r => r.k !== null && Object.hasOwn(keys, r.k) && alike(keys[r.k]!, [r.kind, r.s, r.c === 1, parse(r.o) as Record<string, number> ?? undefined]));
}

/**
 * Erase again the boats the database lacks from the copy, then put their keys back. Returns the keys that were missing. The mark is
 * written before the first change and goes after the last one, so a failure or a stop anywhere leaves the next request or cron the same
 * work. Each run has a mark of its own: one that ends does not take away the mark of another that is still at it.
 */
export async function reapply(env: Env, now: string): Promise<number> {
  const bucket = env.ADVISOR_MEDIA as Bucket | undefined;
  if (!env.DB || !bucket) return 0;
  const list = await loadList(env.DB), copy = (await readCopy(bucket)).keys, missing = Object.entries(copy).map(([key, v]) => [key, joined(v, list.keys.get(key))] as const).filter(([key, v]) => !list.keys.has(key) || !alike(v, list.keys.get(key)!));
  if (missing.length || (await all(env.DB, 'SELECT 1 AS x FROM job_state WHERE key=?', SWEEPING)).length) {
    const mine = randomId();
    await env.DB.batch([env.DB.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at').bind(SWEEPING, mine, now),
      // The old copy brought an old page version back, and one more than that can be the version of pages saved before the erase. The time is higher than any.
      env.DB.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=CAST(MAX(CAST(value AS INTEGER)+1,CAST(excluded.value AS INTEGER)) AS TEXT),updated_at=excluded.updated_at').bind(PAGES_VERSION_KEY, String(Math.floor(Date.parse(now) / 1000)), now)]);
    await sweep(env, now, new DoNotCollect([...list.keys, ...missing]));
    for (let i = 0; i < missing.length; i += 100) await env.DB.batch(addKeys(env.DB, Object.fromEntries(missing.slice(i, i + 100))));
    await confirmedSince(env.DB, now);
    await env.DB.prepare('DELETE FROM job_state WHERE key=? AND value=?').bind(SWEEPING, mine).run();
  }
  await writeCopy(env.DB, bucket);   // a number a collector reported since, or one the sweep has learned
  return missing.length;
}

/** Paths that can show a boat. */
const PUBLIC = /^\/(?:boats|ports|species|media|go)(?:\/|$)|^\/(?:sitemap|boats|ports)[^/]*$/;
const SHOWS = /^\/(?:boats|ports|species|media|go|admin\/drafts|api\/(?:fleet|admin|advisor))(?:\/|$)|^\/(?:sitemap|boats|ports)[^/]*$/;
/**
 * Let through: provider webhooks that only store a message and queue it. Their own answer is a code that names no boat, and what answers
 * the person checks the list itself (queue in server/index.ts, dispatchInbound), so no text or STOP is refused while storage is down.
 */
export const TAKES_IN = /^\/api\/advisor\/inbound\/(?:(?:bluebubbles|twilio|twilio-status)\/[^/]+|meta)$/;
/** Let through: it says which parts are switched on, never a boat, and the launch check reads it. */
export const SHOWS_NONE = /^\/api\/advisor\/health$/;
/**
 * Before anything that can show a boat answers: the list is whole, or it is made whole first (header). Every request compares the keys
 * themselves with the copy, which a restore of the database does not touch: nothing an isolate remembers can hide a restore from it.
 * That is one storage read a request, counted like the others. `degraded`: the day's ceiling of reads is passed (cost-ceiling.ts), so
 * public pages are not checked and answer 503; an admin, a job or a text is checked all the same. Null lets the request through.
 */
export async function restoredGuard(env: Env, path: string, at = Date.now(), degraded = false): Promise<Response | null> {
  const db = env.DB;
  if (!db || !env.ADVISOR_MEDIA || !SHOWS.test(path) || TAKES_IN.test(path) || SHOWS_NONE.test(path)) return null;
  if (degraded && PUBLIC.test(path)) return degradedUnavailable();
  try {
    if (!await whole(db, env.ADVISOR_MEDIA)) await reapply(env, new Date(at).toISOString());
    return null;
  }
  catch (error) {
    console.error('Fleet list check failed', {reason: String((error as Error)?.message).slice(0, 200)});
    return json({error: 'This service is temporarily unavailable.'}, 503);
  }
}

/** The 15-minute cron: a restore is noticed and every open erase moves on. */
export async function eraseCron(env: Env, at: number): Promise<{missing: number; open: number; overdue: number; finished: number} | null> {
  if (!env.DB) return null;
  const now = new Date(at).toISOString(), missing = await reapply(env, now);
  await clearClosed(env.DB, at);
  await sweep(env, now);   // a row whose owner's document number a collector has learned since is that boat too
  return {missing, ...await settle(env, now)};
}
