// Erase one boat when its owner asks (docs/plans/charter-fleet/design.md § 5 Retention; CF-30).
//
//   GET  /api/admin/fleet/vessels/:id/erase        what would go: the boat's name, rows per table, the other stores, look-alikes
//   POST /api/admin/fleet/vessels/:id/erase        {confirm_name: <the boat's exact name>, cannot_be_undone: true}
//   POST /api/admin/fleet/vessels/:id/legal-demand {reason} hides the boat and erases nothing; {release: true} ends the demand
//   GET  /api/admin/fleet/erasures                 the audit lines with each store's deadline and receipt, and the text for the owner
//   POST /api/admin/fleet/erasures/:id/receipt     {store, removed} for a store a person clears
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
import type {AdminOutcome} from '../advisor/admin/skippers.ts';
import {PAGES_VERSION_KEY, pagesVersionWrite} from '../advisor/intake/reports.ts';
import {GRAPHIC_PREFIX} from '../advisor/media.ts';
import type {Env} from '../env.ts';
import {addKeys, DoNotCollect, listKey, loadList, normal, KINDS} from './do-not-collect.ts';
import type {Keys, Kind, Spot} from './do-not-collect.ts';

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
  fleet_vessels: 'the boat, and any second row with the same document number, state registration or hull id',
  fleet_vessel_facts: 'its facts; its name goes out of a fact of another boat', fleet_aliases: 'its names, and the same name listed as another boat\'s old one', fleet_offerings: 'its trips for sale; its name goes out of the text of any other',
  fleet_departures: 'its dated trips; its name goes out of the text of any other', fleet_link_clicks: 'its click counts', fleet_changes: 'its changes; its name goes out of a change of another boat',
  fleet_reviews: 'reviews about it; its name goes out of a review of another boat', fleet_ais_watch: 'its radio numbers, and an unmatched one that sends its call sign; one that only sends its name waits for a person', fleet_trips: 'its trips, by boat and by radio number',
  fleet_segments: 'of its trips', fleet_events: 'of its trips', fleet_segment_labels: 'of its trips; its name goes out of the text of any other', fleet_trip_reports: 'of its trips and its own reports',
  fleet_aggregates: 'every cell of the seasons it was seen in; the processor builds them again without it',
  fleet_operators: 'the operator when this was its only boat, else a score that names the boat is blanked',
  fleet_outreach: 'notes only about it, and every note of an operator with no other boat; its name goes out of any other note, which stays', fleet_runs: 'run details that name it are blanked; the run stays',
  fleet_legal_holds: 'a demand that was released', advisor_boats: 'the linked advisor boat', advisor_crew: 'its crew', advisor_contacts: 'the link from its people to the boat is blanked; the person and their chat stay, and go with "forget me"', advisor_reports: 'its reports; its name goes out of the notes of any other',
  advisor_report_edits: 'of its reports', advisor_media: 'its photos', advisor_posts: 'its posts; its name goes out of a post about several boats, which is not published any more', advisor_post_stats: 'of its posts', advisor_reviews: 'reviews of any of these; its name goes out of the note of any other',
  advisor_review_events: 'of those reviews', advisor_daily_answers: "saved answers for its port, which may name it", job_state: "advisor keys that carry the id of its advisor boat, photos or posts, or name it",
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
  photos: {who: 'worker', hours: 1, what: 'photos of the boat, pictures made for posts that name it, and data exports of its people, in private storage'},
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
  'unmatched-radios': {who: 'person', hours: 24, what: 'radios no boat was matched to that send its name: this boat, or another one with the same name'},
};
/** Stores that an erase only sometimes has. */
const SOMETIMES = ['held-records', 'hidden-boat', 'edited-texts', 'unsure-texts'];
/** Copies nobody can edit, which go after a fixed time. */
export const FIXED_TIME = [
  {store: 'database history', days: 30}, {store: 'database exports made before an update', days: 90}, {store: 'click statistics', days: 92}, {store: 'server logs', days: 7}, {store: 'new chats in which someone names the boat', days: 180},
] as const;

/** The two answers for the owner. Graham sends them himself; no code sends anything. */
export const OWNER_TEXT = {
  erased: 'Your boat is erased from SkipperCast: its page, trips, positions, reports, photos and contact details. It is also on our do-not-collect list, so our programs skip it from now on. ' +
    'Safety copies keep it for up to three months, then they are deleted. If we ever need one, we erase your boat again before anyone can see it. ' +
    'We also took its name out of the private chats people had with us. If someone names it in a new chat, that text goes within six months. ' +
    'The public history of our website code may still hold older notes, and we cannot change those today.',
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
  fleet_vessel_facts: byBoat, fleet_aliases: byBoat, fleet_link_clicks: byBoat, fleet_changes: byBoat, fleet_ais_watch: byBoat, fleet_trips: byBoat, fleet_offerings: byBoat, fleet_departures: byBoat, fleet_events: byBoat,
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
 * it stands elsewhere, not in small letters, which a person has to look at (the same rule as DoNotCollect.found).
 */
function finder(words: readonly string[], longer: readonly string[]): {has: (text: string) => boolean; without: (text: string) => string; unsure: (text: string) => boolean} {
  const every = [...new Set(words.map(w => w.trim().toLowerCase()).filter(w => w.length > 1))].sort((a, b) => b.length - a.length);
  // The comparison form of a longer name ("SEAEXAMPLE") is one word too, and no common one.
  const one = every.filter(w => /^\p{L}+$/u.test(w) && !every.some(o => o !== w && normal('name', o) === normal('name', w))), clean = every.filter(w => !one.includes(w));
  const keep = [...new Set(longer.map(w => w.trim().toLowerCase()))].filter(w => every.some(c => w !== c && w.includes(c)) && !every.includes(w)).sort((a, b) => b.length - a.length);
  const any = (ws: readonly string[]): string => `(?:${ws.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, L = '(?<![\\p{L}\\p{N}])', R = '(?![\\p{L}\\p{N}])';
  const both = [...keep, ...clean].sort((a, b) => b.length - a.length);   // the longest first, whosever it is
  const its = [...(both.length ? [L + any(both) + R] : []), ...(one.length ? [`(?<=${L}(?:aboard|boat|captain|capt|vessel|[fm]/?v)(?:\\s+the)?\\s+)${any(one)}${R}`, `(?<=^[ \\t]*)${any(one)}(?=[ \\t]*$)`] : [])];
  const find = new RegExp(its.join('|') || '(?!)', 'gimu'), lone = one.length ? new RegExp(L + any(one) + R, 'giu') : null;
  const hits = (text: string): string[] => (text.match(find) ?? []).filter(m => !keep.includes(m.toLowerCase()));
  const without = (text: string): string => text.replace(find, m => keep.includes(m.toLowerCase()) ? m : GONE);
  return {has: text => hits(text).length > 0, without, unsure: text => {
    if (!lone) return false;
    let t = without(text); for (const w of keep) t = t.replaceAll(new RegExp(any([w]), 'giu'), ' ');
    const cased = /\p{Ll}/u.test(text) && /\p{Lu}/u.test(text);
    return (t.match(lone) ?? []).some(m => !(cased && m === m.toLowerCase()));
  }};
}
const GONE = '[erased boat]';
/** The words as SQLite's lower(), which only knows A to Z, leaves them in small letters, as written and in capitals: "ÑANDÚ" is found too. */
const needles = (words: readonly string[]): string => J([...new Set(words.flatMap(w => [w.toLowerCase(), w, w.toUpperCase()].map(s => s.replace(/[A-Z]/g, c => c.toLowerCase()))).filter(w => w.length > 1))]);

/** What was read of some rows: `same` finds those that still say it, `newer` those that were changed since. */
type Read = {id: string; was: (string | null)[]; is?: (string | null)[]};
function asRead(table: string, columns: readonly string[], rows: readonly Read[]): {same: Cond; newer: Cond; part: string} {
  const part = J(rows.map(r => [r.id, ...r.was, ...r.is ?? []])), args = [part, part];
  const says = `EXISTS (SELECT 1 FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=${table}.id AND ${columns.map((c, i) => `json_extract(j.value,'$[${i + 1}]') IS ${table}.${c}`).join(' AND ')})`;
  const among = "id IN (SELECT json_extract(value,'$[0]') FROM json_each(?))";
  return {same: {sql: `(${among} AND ${says})`, args}, newer: {sql: `(${among} AND NOT ${says})`, args}, part};
}
/** New values for rows read before, each only while its row still says what was read. */
function rewrite(table: string, columns: readonly string[], rows: readonly Read[]): Step[] {
  const steps: Step[] = [];
  for (let i = 0; i < rows.length; i += 50) {
    const {same, newer, part} = asRead(table, columns, rows.slice(i, i + 50));
    steps.push({table, where: same, newer, set: columns.map((c, n) => `${c}=(SELECT json_extract(j.value,'$[${1 + columns.length + n}]') FROM json_each(?) j WHERE json_extract(j.value,'$[0]')=${table}.id)`).join(','), args: columns.map(() => part)});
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
interface Identity {boats: Boat[]; aliases: {alias: string; alias_norm: string}[]; advisor: {id: string; slug: string; name: string; port: string; instagram: string | null}[]; mmsis: string[]; regions: string[]; longer?: string[]}
interface Plan {who: Identity; holds: string; boats: Boat[]; lone: boolean; keys: Keys; steps: Step[]; photos: {keys: string[]; prefixes: string[]}; posts: string[]; naming: string[]; saying: string[]; radios: string[]; unsure: string[]; held: boolean; lookAlikes: {id: string; name: string; region: string}[]}

/** Everything the batch will do for this boat, read from the tables as they are now. Null when the boat is not there. */
async function plan(db: D1Database, id: string, list?: DoNotCollect): Promise<Plan | null> {
  const [first] = HEX32.test(id) ? await all<Boat>(db, `SELECT ${BOAT} FROM fleet_vessels WHERE id=?`, id) : [];
  if (!first) return null;
  const boats = await all<Boat>(db, `SELECT ${BOAT} FROM fleet_vessels WHERE id=? OR uscg_doc=? OR state_reg=? OR hull_id=? ORDER BY id<>?,id`, id, first.uscg_doc, first.state_reg, first.hull_id, id);
  const V = boats.map(b => b.id), vessel = (col = 'vessel_id') => IN(col, V);
  const aliases = await all<{alias: string; alias_norm: string}>(db, `SELECT alias,alias_norm FROM fleet_aliases WHERE ${vessel().sql}`, J(V));
  const radio = await all<{m: string}>(db, `SELECT mmsi AS m FROM fleet_ais_watch WHERE ${vessel().sql} AND status='watched' UNION SELECT mmsi FROM fleet_trips WHERE ${vessel().sql}`, J(V), J(V));
  const advisor = await all<Identity['advisor'][number]>(db, `SELECT id,slug,name,port,instagram FROM advisor_boats WHERE ${vessel('fleet_vessel_id').sql}`, J(V));
  const mmsis = [...new Set([...boats.map(b => b.mmsi), ...radio.map(r => r.m)].filter((m): m is string => !!m))];
  // The regions whose collectors can have files about it. One we don't know means every region.
  const seen = [...boats.map(b => b.region), ...(await all<{region: string}>(db, `SELECT region FROM fleet_ais_watch WHERE ${or(vessel(), IN('mmsi', mmsis)).sql} UNION SELECT region FROM fleet_trips WHERE ${or(vessel(), IN('mmsi', mmsis)).sql}`, J(V), J(mmsis), J(V), J(mmsis))).map(r => r.region)];
  const regions = seen.every(r => FLEET_REGIONS.includes(r)) ? [...new Set(seen)].sort() : [...FLEET_REGIONS];
  return build(db, {boats, aliases, advisor, mmsis, regions}, list ?? await loadList(db));
}

/** The plan for a boat found before. After the batch its own rows are gone, and this finds what others' rows still say about it. */
async function build(db: D1Database, who: Identity, list: DoNotCollect): Promise<Plan> {
  const {boats, aliases, advisor, mmsis: M} = who, V = boats.map(b => b.id), B = advisor.map(b => b.id), vessel = (col = 'vessel_id') => IN(col, V);
  const holds = (await all<{h: string}>(db, `SELECT ${HOLDS} AS h`))[0]!.h;
  const O = [...new Set(boats.map(b => b.operator_id).filter((o): o is string => !!o))];
  const others = await all<{id: string; name: string; name_norm: string; slug: string; operator_id: string | null; mmsi: string | null; call_sign: string | null; region: string; held: number}>(db,
    `SELECT id,name,name_norm,slug,operator_id,mmsi,call_sign,region,EXISTS(SELECT 1 FROM fleet_legal_holds h WHERE h.vessel_id=fleet_vessels.id AND h.released_at IS NULL) AS held FROM fleet_vessels WHERE NOT ${vessel('id').sql}`, J(V));
  // An advisor boat with the same name and no link to the registry is not erased; the admin sees it before confirming.
  const unlinked = await all<{id: string; name: string; region: string}>(db, 'SELECT id,name,region FROM advisor_boats WHERE fleet_vessel_id IS NULL');
  const lone = O.filter(o => !others.some(v => v.operator_id === o));   // operators with no other boat

  // Reviews, changes, facts, runs and scores of anything else that name this boat.
  const numbers = [...V, ...M, ...B, ...boats.flatMap(b => [b.uscg_doc, b.state_reg, b.hull_id, b.call_sign])].filter((v): v is string => !!v);
  const names = [...boats.flatMap(b => [b.name, b.name_norm, b.slug]), ...aliases.flatMap(a => [a.alias, a.alias_norm]), ...advisor.flatMap(a => [a.name, a.slug])];
  const spelled = (ns: readonly string[]): string[] => [...numbers, ...advisor.map(a => a.instagram?.replace(/^@/, '') ?? ''), ...ns, ...ns.map(n => J(n).slice(1, -1))], words = spelled(names);
  const olds = await all<{vessel_id: string; alias: string; alias_norm: string}>(db, `SELECT vessel_id,alias,alias_norm FROM fleet_aliases WHERE NOT ${vessel().sql}`, J(V));
  const longer = [...who.longer ?? [], ...others.flatMap(v => [v.name, v.slug, v.name_norm]), ...olds.flatMap(a => [a.alias, a.alias_norm]),
    ...(await all<{id: string; name: string; slug: string}>(db, 'SELECT id,name,slug FROM fleet_operators')).filter(o => !lone.includes(o.id)).flatMap(o => [o.name, o.slug])];
  const named = finder(words, longer), norms = new Set(names.map(n => normal('name', n)).filter(Boolean));
  // A boat with the same name says that name for itself: in its rows only the other names and the numbers count.
  const sameName = new Map(others.filter(v => norms.has(v.name_norm)).map(v => [v.id, finder(spelled(names.filter(n => normal('name', n) !== v.name_norm)), longer)]));
  type Row = {id: string; owner: string | null} & Record<string, string | null>;
  const unsure: string[] = [];
  const naming = async (table: string, owner: string, cols: string[]): Promise<Row[]> => {
    const joined = cols.map(c => `coalesce(${c},'')`).join("||' '||");
    const rows = await all<Row>(db, `SELECT id,${owner} AS owner,${cols.join(',')} FROM ${table} WHERE EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(lower(${joined}),w.value)>0)`,
      needles(words));
    return rows.filter(r => {
      const its = sameName.get(r.owner ?? '') ?? named, text = cols.map(c => values(parse(r[c]!))).join('\n');
      if (owner !== 'NULL' && !V.includes(r.owner ?? '') && !B.includes(r.owner ?? '') && its.unsure(text)) unsure.push(`${table} ${r.id}`);
      return its.has(text);
    });
  };
  const ids = (rows: Row[]): string[] => rows.map(r => r.id);
  const [runs, scores] = [ids(await naming('fleet_runs', 'NULL', ['counts_json', 'error'])), ids(await naming('fleet_operators', 'NULL', ['lead_score_json']))];
  /** A review of nobody whose candidate has the name and a document or hull number of its own: a boat with the same name. */
  const isNamesake = (r: Row): boolean => {
    const c = r.owner ? null : parse(r.candidate_json ?? null) as {name?: unknown; keys?: Record<string, unknown>} | null;
    return !!c && typeof c === 'object' && typeof c.name === 'string' && norms.has(normal('name', c.name)) && [c.keys?.uscg_doc, c.keys?.hull_id].some(k => k && !numbers.includes(String(k)));
  };
  // Another boat's reviews, changes and facts lose the name and stay. A review that belongs to no boat goes when its candidate is this boat.
  const isIt = (r: Row): boolean => {
    const c = parse(r.candidate_json ?? null) as {name?: unknown; keys?: Record<string, unknown>} | null;
    return !r.owner && !!c && typeof c === 'object' && !isNamesake(r) && ((typeof c.name === 'string' && norms.has(normal('name', c.name))) || Object.values(c.keys ?? {}).some(k => numbers.includes(String(k))));
  };
  const ofNobody: string[] = [], records: Step[] = [];
  for (const [table, owner, cols] of [['fleet_reviews', 'subject_id', ['candidate_json', 'proposal_json', 'decision_json']], ['fleet_changes', 'vessel_id', ['before_json', 'after_json']], ['fleet_vessel_facts', 'vessel_id', ['value_json', 'source_url']]] as const) {
    const about = (await naming(table, owner, [...cols])).filter(r => !V.includes(r.owner ?? '') && !B.includes(r.owner ?? ''));
    if (table === 'fleet_reviews') ofNobody.push(...ids(about.filter(isIt)));
    // A fact is read by its type: nothing instead of a name that is not one.
    records.push(...rewrite(table, cols, about.filter(r => !ofNobody.includes(r.id)).map(r => {
      const own = isNamesake(r) ? finder(spelled(names.filter(n => normal('name', n) !== normal('name', (parse(r.candidate_json!) as {name: string}).name))), longer) : sameName.get(r.owner ?? '') ?? named;
      return {id: r.id, was: cols.map(c => r[c]!), is: cols.map(c => withoutBoat(r[c]!, own, table === 'fleet_vessel_facts' && c === 'value_json' ? null : GONE))};
    }).filter(r => r.is.some((v, i) => v !== r.was[i]))));
  }
  // Radios no boat was matched to: one that sends its call sign is its own. One that only sends its name can be a namesake's, which a person decides.
  const calls = new Set(boats.map(b => b.call_sign && normal('cs', b.call_sign)).filter(Boolean));
  const unmatched = await all<{mmsi: string; n: string | null; c: string | null}>(db, 'SELECT mmsi,ais_name AS n,ais_call_sign AS c FROM fleet_ais_watch WHERE vessel_id IS NULL');
  const loose = unmatched.filter(r => r.c && calls.has(normal('cs', r.c))).map(r => r.mmsi);
  const radios = [...new Set(unmatched.filter(r => r.n && norms.has(normal('name', r.n)) && !loose.includes(r.mmsi) && !M.includes(r.mmsi)).map(r => r.mmsi))].sort();

  // Notes on its operator: one that is only about this boat goes. One that names another boat of his, or no boat at all, stays while he has another boat.
  const siblings = others.filter(v => v.operator_id && O.includes(v.operator_id)), sibling = finder([...siblings.flatMap(v => [v.name, v.slug]), ...olds.filter(a => siblings.some(v => v.id === a.vessel_id)).map(a => a.alias)], names);
  const only = (await all<{id: string; body: string}>(db, `SELECT id,body FROM fleet_outreach WHERE ${IN('operator_id', O).sql}`, J(O))).filter(n => named.has(n.body) && !sibling.has(n.body)).map(n => ({id: n.id, was: [n.body]}));
  const read = asRead('fleet_outreach', ['body'], only), ofNotes = or(IN('operator_id', lone), read.same);

  const trip = or(vessel(), IN('mmsi', M)), ofTrip = within('trip_id', 'fleet_trips', trip), ofBoat = IN('boat_id', B);
  const ofReport = within('report_id', 'advisor_reports', ofBoat), ofPost = within('post_id', 'advisor_posts', ofBoat);
  const ofReview = or(IN('ref_id', B), within('ref_id', 'advisor_reports', ofBoat), within('ref_id', 'advisor_media', ofBoat), within('ref_id', 'advisor_posts', ofBoat));
  const media = B.length ? await all<{id: string; r2_key: string}>(db, `SELECT id,r2_key FROM advisor_media WHERE ${ofBoat.sql}`, ...ofBoat.args) : [];
  // A daily post or roundup names several boats and belongs to none: the post stays without this one, and its picture goes.
  type Post = {id: string; boat_id: string | null; ig_media_id: string | null; fb_post_id: string | null; fb_story_id: string | null; held: number};
  const POST = ['caption', 'collaborators_json', 'user_tags_json'], said = await naming('advisor_posts', 'NULL', POST), about = ids(said);
  const found = await all<Post>(db, `SELECT id,boat_id,ig_media_id,fb_post_id,fb_story_id,coalesce((${HELD_ROWS.advisor_posts}),0) AS held FROM advisor_posts WHERE ${or(ofBoat, IN('id', about)).sql}`, ...ofBoat.args, J(about));
  const posts = found.filter(p => !p.held);   // the picture of a post under a legal demand stays too
  const shared = asRead('advisor_posts', POST, said.filter(r => found.some(p => p.id === r.id && (!p.boat_id || !B.includes(p.boat_id)))).map(r => ({id: r.id, was: POST.map(c => r[c]!)})));
  const notes = ids(await naming("(SELECT key AS id,value FROM job_state WHERE key LIKE 'advisor.%')", 'NULL', ['value']));
  // Everything that says it: in its words, in the picture made for it, or with a photo of the boat (barredPosts).
  const pictured = B.length ? await all<{id: string}>(db, `SELECT p.id FROM advisor_posts p WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(p.media_json) THEN p.media_json ELSE '[]' END) j JOIN advisor_media m ON m.id=j.value WHERE m.${ofBoat.sql})`, ...ofBoat.args) : [];
  const saying = [...new Set([...found, ...pictured].map(p => p.id).concat(notes.filter(k => k.startsWith(GRAPHIC_PREFIX)).map(k => k.slice(GRAPHIC_PREFIX.length))))];
  // What people wrote about somebody else: only the name goes.
  const texts: Step[] = [];
  for (const [table, column, own] of [['advisor_messages', 'body', null], ['fleet_outreach', 'body', ofNotes], ['advisor_posts', 'caption', ofBoat], ['advisor_reports', 'notes', ofBoat], ['advisor_reviews', 'note', ofReview],
    ['fleet_offerings', 'name', vessel()], ['fleet_departures', 'load_text', or(vessel(), within('offering_id', 'fleet_offerings', vessel()))], ['fleet_segment_labels', 'basis', ofTrip]] as const) {
    const rows = await all<{id: string; t: string}>(db, `SELECT id,${column} AS t FROM ${table} WHERE ${own ? `NOT coalesce((${own.sql}),0) AND ` : ''}EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(lower(${column}),w.value)>0)`, ...own?.args ?? [], needles(words));
    unsure.push(...rows.filter(r => named.unsure(r.t)).map(r => `${table} ${r.id}`));
    texts.push(...rewrite(table, [column], rows.map(r => ({id: r.id, was: [r.t], is: [named.without(r.t)]})).filter(r => r.is[0] !== r.was[0])));
  }
  const steps: Step[] = [
    {table: 'fleet_trip_reports', where: or(ofTrip, and({sql: "report_kind='advisor'", args: []}, within('report_ref', 'advisor_reports', ofBoat)))},
    {table: 'fleet_segment_labels', where: ofTrip},
    {table: 'fleet_aggregates', where: {sql: `EXISTS (SELECT 1 FROM fleet_events e WHERE e.region=fleet_aggregates.region AND e.season=fleet_aggregates.season AND (e.${vessel().sql} OR e.${ofTrip.sql}))`, args: [J(V), ...ofTrip.args]}},
    {table: 'fleet_events', where: or(vessel(), ofTrip)}, {table: 'fleet_segments', where: ofTrip}, {table: 'fleet_trips', where: trip}, {table: 'fleet_ais_watch', where: or(vessel(), IN('mmsi', M), and({sql: '(vessel_id IS NULL', args: []}, {...IN('mmsi', loose), sql: `${IN('mmsi', loose).sql})`}))},
    {table: 'fleet_departures', where: or(vessel(), within('offering_id', 'fleet_offerings', vessel()))}, {table: 'fleet_offerings', where: vessel()},
    {table: 'fleet_vessel_facts', where: vessel()}, {table: 'fleet_aliases', where: or(vessel(), and(IN('alias_norm', [...norms]), {sql: 'vessel_id NOT IN (SELECT value FROM json_each(?))', args: [J([...sameName.keys()])]}))}, {table: 'fleet_link_clicks', where: vessel()},
    {table: 'fleet_changes', where: vessel()}, {table: 'fleet_reviews', where: or(IN('subject_id', [...V, ...B]), and({sql: 'subject_id IS NULL', args: []}, IN('id', ofNobody)))},
    {table: 'fleet_runs', where: IN('id', runs), set: 'counts_json=NULL,error=NULL'},
    {table: 'fleet_outreach', where: ofNotes, newer: and(read.newer, {sql: 'operator_id NOT IN (SELECT value FROM json_each(?))', args: [J(lone)]})}, {table: 'fleet_legal_holds', where: vessel()},
    {table: 'advisor_review_events', where: within('review_id', 'advisor_reviews', ofReview)}, {table: 'advisor_reviews', where: ofReview}, {table: 'advisor_report_edits', where: ofReport},
    {table: 'advisor_post_stats', where: ofPost}, {table: 'advisor_posts', where: ofBoat}, {table: 'advisor_media', where: ofBoat}, {table: 'advisor_reports', where: ofBoat}, {table: 'advisor_crew', where: ofBoat},
    {table: 'advisor_daily_answers', where: {sql: 'substr(key,1,instr(key,\':\')-1) IN (SELECT value FROM json_each(?))', args: [J(advisor.map(a => a.port))]}},
    {table: 'job_state', where: or(IN('key', notes), {sql: "(key LIKE 'advisor.%' AND EXISTS (SELECT 1 FROM json_each(?) b WHERE instr(job_state.key,b.value)>0))", args: [J([...B, ...media.map(m => m.id), ...posts.map(p => p.id)])]})},
    // Not published any more when it still waited: its picture is gone.
    {table: 'advisor_posts', where: shared.same, newer: shared.newer, set: "collaborators_json=NULL,user_tags_json=NULL,error=CASE WHEN status IN ('draft','approved','scheduled') THEN 'names an erased boat' ELSE error END,status=CASE WHEN status IN ('draft','approved','scheduled') THEN 'rejected' ELSE status END"},
    ...texts, ...records,
    {table: 'advisor_contacts', where: ofBoat, set: 'boat_id=NULL'}, {table: 'advisor_boats', where: IN('id', B)}, {table: 'fleet_vessels', where: vessel('id')},
    // After the boat: an operator with no boat left. The condition is read inside the batch, so a boat added meanwhile keeps its operator.
    {table: 'fleet_operators', where: and(IN('id', O), {sql: 'NOT EXISTS (SELECT 1 FROM fleet_vessels v WHERE v.operator_id=fleet_operators.id)', args: []})},
    {table: 'fleet_operators', where: IN('id', scores), set: 'lead_score_json=NULL'},
  ];

  // The list entries. An id already listed (a restored database) keeps its subject.
  const entries: [Kind, string | null][] = [...boats.flatMap((b): [Kind, string | null][] => [['vessel', b.id], ['doc', b.uscg_doc], ['reg', b.state_reg], ['hin', b.hull_id], ['cs', b.call_sign]]),
    ...M.map((m): [Kind, string] => ['mmsi', m]), ...names.map((n): [Kind, string] => ['name', n.replace(/^[a-z0-9]+(-[a-z0-9]+)+$/, s => s.replace(/-/g, ' '))]), ...lone.map((o): [Kind, string] => ['operator', o])];
  const subject = await list.subjectOf('vessel', V[0]) ?? randomId(), keys: Keys = {};
  for (const [kind, value] of entries) if (value && normal(kind, value)) keys[await listKey(kind, value)] = [kind, subject];

  const people = B.length ? await all<{c: string}>(db, `SELECT owner_contact_id AS c FROM advisor_boats WHERE ${IN('id', B).sql} AND owner_contact_id IS NOT NULL UNION SELECT contact_id FROM advisor_crew WHERE ${ofBoat.sql}
    UNION SELECT id FROM advisor_contacts WHERE ${ofBoat.sql}`, J(B), ...ofBoat.args, ...ofBoat.args) : [];
  const held = (await all(db, `SELECT 1 AS x FROM fleet_legal_holds WHERE ${vessel().sql} AND released_at IS NULL`, J(V))).length > 0 || others.some(v => v.held && v.operator_id && O.includes(v.operator_id));
  return {who, holds, boats, lone: lone.length > 0, keys, steps, held, photos: {keys: media.map(m => m.r2_key).filter(Boolean), prefixes: [...media.map(m => `advisor/derived/${m.id}/`), ...posts.map(p => `advisor/posts/${p.id}/`), ...people.map(p => `advisor/exports/${p.c}/`)]}, posts: posts.flatMap(p => [p.ig_media_id, p.fb_post_id, p.fb_story_id]).filter((p): p is string => !!p), naming: posts.map(p => p.id), saying: [...saying, ...unsure.filter(u => u.startsWith('advisor_posts ')).map(u => u.slice('advisor_posts '.length))], radios, unsure: unsure.sort(),
    lookAlikes: [...unlinked.filter(b => norms.has(normal('name', b.name))), ...others.filter(v => sameName.has(v.id) || (v.mmsi && M.includes(v.mmsi)) || (v.call_sign && boats.some(b => b.call_sign === v.call_sign))).map(({id: other, name, region}) => ({id: other, name, region}))]};
}

const HELD = 'This boat, or another boat of its operator, is under a legal demand. It can be hidden, not erased, until the demand is released.';

const due = (store: string, at: number): string => new Date(at + OUTSIDE[store]!.hours * HOUR).toISOString();
const change = ({table, set}: Step): string => set ? `UPDATE ${table} SET ${set}` : `DELETE FROM ${table}`;
/** So many as a person can go through from one line; it says when there are more. */
const some = (texts: readonly string[]): string[] => texts.length > 200 ? [...texts.slice(0, 200), `and ${texts.length - 200} more`] : [...texts];
const storageJobs = (p: Plan): Record<string, unknown> => ({...(p.photos.prefixes.length ? {photos: p.photos} : {}), ...(p.posts.length ? {'social-posts': {posts: p.posts}} : {}), ...(p.radios.length ? {'unmatched-radios': {radios: p.radios}} : {}), ...(p.unsure.length ? {'unsure-texts': {texts: some(p.unsure)}} : {})});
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
  for (const [key, [kind, subject]] of Object.entries(p.keys))
    statements.push(db.prepare(`INSERT INTO fleet_do_not_collect(key,kind,subject) SELECT ?,?,? WHERE ${mine} ON CONFLICT(key) DO NOTHING`).bind(key, kind, subject, id));
  const box = {regions: p.who.regions, undecided: {}};
  const jobs: Record<string, unknown> = {'page-cache': null, 'box-ais': box, 'box-archive': box, 'box-registry': box, 'box-private-map': box, 'box-schedules': box, 'box-papers': null, 'feed-history': null, 'list-copy': null, ...storageJobs(p)};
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
  const held = await heldRecords(db, p);
  const outside = Object.entries(OUTSIDE).filter(([s]) => !SOMETIMES.includes(s) && (s !== 'photos' || p.photos.prefixes.length) && (s !== 'social-posts' || p.posts.length) && (s !== 'unmatched-radios' || p.radios.length)).map(([store, {who, hours, what}]) => ({store, who, hours, what}));
  return {name: p.boats[0]!.name, same_boat: p.boats.slice(1).map(b => ({id: b.id, name: b.name})), look_alikes: p.lookAlikes, operator_too: p.lone, rows, total: Object.values(rows).reduce((a, b) => a + b, 0),
    outside, fixed_time: FIXED_TIME, legal_demand: p.held, waits_for_lawyer: held, cannot_be_undone: true};
}

/** POST .../erase: the second ask names the boat. */
export async function eraseVessel(env: Env, id: string, input: Record<string, unknown>, by: string, now: string): Promise<AdminOutcome<Record<string, unknown>>> {
  const db = env.DB!;
  for (const key of Object.keys(input)) if (!['confirm_name', 'cannot_be_undone'].includes(key)) return {status: 'invalid', error: `unknown field: ${key}`};
  const p = await plan(db, id);
  if (!p) return {status: 'not-found'};
  if (p.held) return {status: 'conflict', error: HELD};
  if (input.confirm_name !== p.boats[0]!.name || input.cannot_be_undone !== true) return {status: 'invalid', error: "type the boat's exact name to confirm; this can't be undone"};
  const erasure = await commit(db, p, by, now);
  if (!erasure) return {status: 'conflict', error: 'nothing was erased: the boat had just been erased or put under a legal demand; reload the page'};
  await settle(env, now).catch(error => console.error('Fleet erase follow-up failed', {reason: String((error as Error)?.message).slice(0, 200)}));   // the cron tries again
  return {status: 'ok', value: (await listErasures(db, now)).erasures.find(e => e.id === erasure)! as unknown as Record<string, unknown>};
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
 * The posts that say a boat which came back and is only hidden now, also one of a boat under a legal demand, which nobody may change. The
 * publisher asks right before it publishes (advisor/social/publish.ts) and leaves such a post as it is. Empty when no boat is hidden that way.
 */
export async function barredPosts(db: D1Database): Promise<string[]> {
  const out = new Set<string>();
  for (const {v} of await all<{v: string}>(db, "SELECT DISTINCT b.value AS v FROM fleet_erasure_jobs, json_each(detail_json,'$.boats') b WHERE store='hidden-boat' AND done_at IS NULL"))
    for (const id of (await plan(db, v))?.saying ?? []) out.add(id);
  return [...out];
}
/** Why a post stays as it is and does not go out. */
export const BARRED = 'this post names a boat that was erased and is only hidden now, while a legal demand lasts: it is not published';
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
  stores: {store: string; who: Who; what: string; due_at: string; done_at: string | null; removed: number | null; overdue: boolean; posts?: string[]; radios?: string[]; texts?: string[]; regions?: string[]; undecided?: number}[]}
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
  return {erasures: rows.map(({rows_n, ...r}) => ({...r, rows: rows_n, owner_text: r.finished_at ? OWNER_TEXT.erased : null, stores: jobs.filter(j => j.erasure_id === r.id).map(j => ({
    store: j.store, who: OUTSIDE[j.store]?.who ?? 'person', what: OUTSIDE[j.store]?.what ?? j.store, due_at: j.due_at, done_at: j.done_at, removed: j.removed_n, overdue: !j.done_at && j.due_at < now && OUTSIDE[j.store]?.who !== 'lawyer', ...boxState(j),
    ...(['social-posts', 'unmatched-radios', 'unsure-texts'].includes(j.store) && j.detail_json ? JSON.parse(j.detail_json) as {posts?: string[]; radios?: string[]; texts?: string[]} : {}),
    ...(j.store === 'hidden-boat' && j.detail_json ? {posts: (JSON.parse(j.detail_json) as {posts?: string[]}).posts} : {})}))}))};
}

const receipt = (db: D1Database, erasure: string, store: string, removed: number, now: string): D1PreparedStatement =>
  db.prepare('UPDATE fleet_erasure_jobs SET done_at=?,removed_n=?,detail_json=NULL WHERE erasure_id=? AND store=? AND done_at IS NULL').bind(now, removed, erasure, store);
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
    const {keys, etag} = await readCopy(bucket), mine = Object.fromEntries((await loadList(db)).keys);
    if (Object.keys(mine).every(key => Object.hasOwn(keys, key))) return;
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
  const db = env.DB!, out = {boats: 0, strays: 0, held: 0}, hidden = new Set<string>(), restored = !!list;
  list ??= await loadList(db);
  if (list.empty) return out;
  for (const b of await all<Boat>(db, `SELECT ${BOAT} FROM fleet_vessels`)) {
    const hit = await list.refuses({vessel: b.id, doc: b.uscg_doc, reg: b.state_reg, hin: b.hull_id});
    if (!hit) continue;
    let p = await plan(db, b.id, list);
    if (p && !p.held) {
      if (await commit(db, p, 'restore-check', now)) { out.boats++; continue; }
      p = await plan(db, b.id, list);   // a legal demand came in meanwhile, or another run was faster
    }
    if (!p) continue;   // it went with an earlier row of the same boat
    if (!p.held) throw Error('a legal demand came in while a boat was erased again');   // tried again by the next run
    await hide(db, p, now);
    hidden.add(hit.subject);
    out.held++;
  }
  const known = 'NOT EXISTS (SELECT 1 FROM fleet_vessels v WHERE v.id=vessel_id)', waits = (subject: string | null): boolean => !!subject && !hidden.has(subject);   // nothing of a boat that is only hidden goes
  for (const table of ['fleet_events', 'fleet_trips', 'fleet_ais_watch', 'fleet_departures', 'fleet_offerings', 'fleet_vessel_facts', 'fleet_aliases', 'fleet_link_clicks', 'fleet_changes']) {
    for (const {v} of await all<{v: string}>(db, `SELECT DISTINCT vessel_id AS v FROM ${table} WHERE vessel_id IS NOT NULL AND ${known}`)) if (await list.subjectOf('vessel', v)) {
      const trips = 'trip_id IN (SELECT id FROM fleet_trips WHERE vessel_id=?)';
      const batch = table === 'fleet_trips' ? [...['fleet_trip_reports', 'fleet_segment_labels', 'fleet_segments'].map(t => db.prepare(`DELETE FROM ${t} WHERE ${trips}`).bind(v))] : [];
      for (const r of await db.batch([...batch, db.prepare(`DELETE FROM ${table} WHERE vessel_id=?`).bind(v)])) out.strays += Number(r.meta.changes ?? 0);
    }
  }
  for (const {m} of await all<{m: string}>(db, `SELECT DISTINCT mmsi AS m FROM fleet_ais_watch WHERE NOT coalesce((${byBoat}),0)`)) if (waits(await list.subjectOf('mmsi', m))) out.strays += Number((await db.prepare(`DELETE FROM fleet_ais_watch WHERE mmsi=? AND NOT coalesce((${byBoat}),0)`).bind(m).run()).meta.changes ?? 0);
  for (const {id, s} of await all<{id: string; s: string}>(db, "SELECT id,subject_id AS s FROM fleet_reviews WHERE status='open' AND subject_id IS NOT NULL"))
    if (waits(await list.subjectOf('vessel', s))) out.strays += Number((await db.prepare(`DELETE FROM fleet_reviews WHERE id=? AND NOT coalesce((${HELD_ROWS.fleet_reviews}),0)`).bind(id).run()).meta.changes ?? 0);
  out.strays += await strayNames(db, list, now, hidden, restored);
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
async function strayNames(db: D1Database, list: DoNotCollect, now: string, hidden: ReadonlySet<string>, restored: boolean): Promise<number> {
  const names = new Set<string>(), numbers = new Set<string>(), longer = new Set<string>(), unsure = new Set<string>(), read = new Map<string, Spot[]>(), id = randomId();
  for (const {table, key = 'id', columns, only = '1'} of restored ? SPOKEN : SPOKEN.slice(0, 1)) for (let after = 0; ;) {
    const rows = await all<{r: number; k: string} & Record<string, string | null>>(db, `SELECT rowid AS r,${key} AS k,${columns.join(',')} FROM ${table} WHERE rowid>? AND ${only} ORDER BY rowid LIMIT 500`, after);
    for (const row of rows) for (const text of new Set(columns.flatMap(c => values(parse(row[c]!)).split('\n')))) {
      if (!text.trim()) continue;
      if (!read.has(text)) read.set(text, await list.found(text));
      for (const spot of read.get(text)!) {
        if (hidden.has(spot.subject)) continue;
        if (spot.sure) (spot.number ? numbers : names).add(spot.word); else { longer.add(spot.word); if (!spot.other) unsure.add(`${table} ${row.k}`); }
      }
    }
    if (rows.length < 500) break;
    after = Number(rows.at(-1)!.r);
  }
  const line = db.prepare("INSERT INTO fleet_erasures(id,requested_at,requested_by) VALUES(?,?,'restore-check') ON CONFLICT(id) DO NOTHING").bind(id, now);
  const open = await all<Job>(db, "SELECT * FROM fleet_erasure_jobs WHERE done_at IS NULL AND store IN ('held-records','edited-texts','unsure-texts')");
  /** An open job that knows the boat by these words: it goes through all tables itself at every cron (settle), and one line is enough. */
  const said = (...stores: string[]): boolean => open.some(j => { if (!stores.includes(j.store)) return false; const all = j.detail_json!.toLowerCase(); return [...names, ...numbers].every(n => all.includes(J(n).slice(1, -1).toLowerCase())); });
  let removed = 0;
  if ((names.size || numbers.size) && (restored || !said('held-records', 'edited-texts'))) {
    const who: Identity = {boats: [], aliases: [...names].sort().map(n => ({alias: n, alias_norm: normal('name', n)})), advisor: [], mmsis: [...numbers].sort(), regions: [], longer: [...longer].sort()};
    const left = await clearAgain(db, who, id, now, line);
    removed = left.removed;
    for (const [store, n] of [['held-records', left.held], ['edited-texts', left.edited]] as const) if (n && !said(store)) await db.batch([line, openJob(db, id, store, who, now)]);
  }
  const asked = new Set(open.filter(j => j.store === 'unsure-texts').flatMap(j => (JSON.parse(j.detail_json!) as {texts: string[]}).texts)), ask = [...unsure].filter(u => !asked.has(u)).sort();
  if (restored && ask.length) await db.batch([line, openJob(db, id, 'unsure-texts', {texts: some(ask)}, now)]);
  return removed;
}

const TRIES = 3;
/**
 * What others' rows still say about a boat that is gone, for a job that kept who it was: everything that is under no demand is cleared.
 * A text that somebody changes in between is read again, a few times. `edited`: how many still name the boat after that.
 */
async function clearAgain(db: D1Database, who: Identity, erasure: string, now: string, line?: D1PreparedStatement): Promise<{removed: number; held: number; edited: number}> {
  let removed = 0;
  for (let n = 1; ; n++) {
    const p = await build(db, who, await loadList(db)), more = Object.entries(storageJobs({...p, radios: [], unsure: []}));
    const results = await db.batch([...p.steps.map(step => { const may = free(step); return db.prepare(`${change(step)} WHERE ${may.sql}`).bind(...step.args ?? [], ...may.args); }),
      // Not the radios and the unsure texts: a person was asked about them once, when the boat was erased.
      ...(line && more.length ? [line] : []), ...more.map(([store, detail]) => openJob(db, erasure, store, detail, now))]);
    removed += results.slice(0, p.steps.length).reduce((sum, r) => sum + Number(r.meta.changes ?? 0), 0);
    const again = await build(db, who, await loadList(db));
    let edited = 0;
    for (const step of again.steps.filter(s => s.newer)) { const may = free(step); edited += (await all<{n: number}>(db, `SELECT COUNT(*) AS n FROM ${step.table} WHERE ${may.sql}`, ...may.args))[0]!.n; }
    if (!edited || n === TRIES) return {removed, held: await heldRecords(db, again), edited};
  }
}
/** Open a job of an erase, or open it again. */
const openJob = (db: D1Database, erasure: string, store: string, detail: unknown, now: string): D1PreparedStatement => db.prepare(`INSERT INTO fleet_erasure_jobs(erasure_id,store,due_at,detail_json) VALUES(?,?,?,?)
  ON CONFLICT(erasure_id,store) DO UPDATE SET due_at=excluded.due_at,done_at=NULL,detail_json=excluded.detail_json WHERE done_at IS NOT NULL`).bind(erasure, store, due(store, Date.parse(now)), J(detail));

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
      const {removed, held, edited} = await clearAgain(db, JSON.parse(job.detail_json!) as Identity, job.erasure_id, now), other = job.store === 'held-records' ? edited && 'edited-texts' : held && 'held-records';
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
/** True when the database has exactly the keys of the copy, and no sweep is under way. */
async function whole(db: D1Database, bucket: Bucket): Promise<boolean> {
  const [rows, {keys}] = await Promise.all([all<{k: string | null}>(db, 'SELECT key AS k FROM fleet_do_not_collect UNION ALL SELECT NULL FROM job_state WHERE key=?', SWEEPING), readCopy(bucket)]);
  return rows.length === Object.keys(keys).length && rows.every(r => r.k !== null && Object.hasOwn(keys, r.k));
}

/**
 * Erase again the boats the database lacks from the copy, then put their keys back. Returns the keys that were missing. The mark is
 * written before the first change and goes after the last one, so a failure or a stop anywhere leaves the next request or cron the same
 * work. Each run has a mark of its own: one that ends does not take away the mark of another that is still at it.
 */
export async function reapply(env: Env, now: string): Promise<number> {
  const bucket = env.ADVISOR_MEDIA as Bucket | undefined;
  if (!env.DB || !bucket) return 0;
  const list = await loadList(env.DB), copy = (await readCopy(bucket)).keys, missing = Object.entries(copy).filter(([key]) => !list.keys.has(key));
  if (missing.length || (await all(env.DB, 'SELECT 1 AS x FROM job_state WHERE key=?', SWEEPING)).length) {
    const mine = randomId();
    await env.DB.batch([env.DB.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at').bind(SWEEPING, mine, now),
      // The old copy brought an old page version back, and one more than that can be the version of pages saved before the erase. The time is higher than any.
      env.DB.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=CAST(MAX(CAST(value AS INTEGER)+1,CAST(excluded.value AS INTEGER)) AS TEXT),updated_at=excluded.updated_at').bind(PAGES_VERSION_KEY, String(Math.floor(Date.parse(now) / 1000)), now)]);
    await sweep(env, now, new DoNotCollect([...list.keys, ...missing]));
    for (let i = 0; i < missing.length; i += 100) await env.DB.batch(addKeys(env.DB, Object.fromEntries(missing.slice(i, i + 100))));
    await env.DB.prepare('DELETE FROM job_state WHERE key=? AND value=?').bind(SWEEPING, mine).run();
  }
  await writeCopy(env.DB, bucket);   // a number a collector reported since, or one the sweep has learned
  return missing.length;
}

/** Paths that can show a boat. */
const PUBLIC = /^\/(?:boats|ports|species|media|go)(?:\/|$)|^\/(?:sitemap|boats|ports)[^/]*$/;
const SHOWS = /^\/(?:boats|ports|species|media|go|api\/(?:fleet|admin|advisor))(?:\/|$)|^\/(?:sitemap|boats|ports)[^/]*$/;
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
  await sweep(env, now);   // a row whose owner's document number a collector has learned since is that boat too
  return {missing, ...await settle(env, now)};
}
