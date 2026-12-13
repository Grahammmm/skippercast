// Fish Brain wave 2 rw (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice rw): CDFW posts in-season rule changes
// (emergency closures, season and bag changes) on its In-season changes page, and nothing in a Fish Brain answer noticed a
// new one: the rules table only changes when its rows are re-checked. The daily feed watches the page (sources
// rules-inseason, a hash of its text and links); the frozen day keeps that watch (catalog/advisor/fish-brain-day.json
// `rules_watch`). An answer reaches go only while the page text is the pinned one (RULES_PAGE); a changed page, a failed,
// missing or stale watch, or a watch read by another text reading turns what would be a go into cannot-recommend with a
// line naming the page, and changes no other answer (a skip stays a skip). It never opens a closed rule. The freezer
// always writes the watch (status 'missing' when the feed has no rules-inseason source). Only a day frozen before this
// slice (as of before RULES_WATCH_FROM: the pinned 12-10 test day) may carry none, and is not wired; a later day without
// one cannot go. The watch is read as of a given replay time; else as of the time the answer is served (`served`: the
// card's clock), so a frozen day served on later days stops going once the check is older than its limit; else (no
// clock: unit tests, harnesses) as of the day's as-of or the watch's retrieval when later (the HRRR wind_as_of
// pattern). When CDFW changes the page, a reviewed PR re-pins RULES_PAGE once the new text has been read and the rules
// table carries it (AGE-915).
// Wave 2 gw: the same gate for CDFW's Groundfish Summary page (sources rules-groundfish; the day's `groundfish_watch`),
// where CDFW posts the groundfish seasons, depths and in-season changes, read only by answers whose fish is a groundfish
// (GROUNDFISH_SPECIES). It pins its own text and has its own start (GROUNDFISH_WATCH_FROM).
// Wave 2 mw: the same gate for CDFW's own pages for the protected areas a shore place or pier lies in or touches
// (sources mpa-buchon and mpa-cambria; the day's `mpa_watch`), where CDFW posts each area's boundary and the take its
// rule allows (MPA_PAGES): read only by an answer whose place the day's closure screen found in or next to one of them.
// Wave 2 bk: the same gate for the two CDFW sources every answer's rules come from (sources rules-book and rules-gear; the
// day's `book_watch`): the 2026 Ocean Sport Fishing Regulations booklet the rules table cites, byte for byte, and the
// General ocean fishing rules page (BOOK_PAGES), read by every answer.

/** The pinned page text: the daily feed's rules-inseason hash (text-and-links-v4), first observed 2026-12-09T03:19Z
 *  (packet da51fd3f39e5) and approved by G 2026-12-09 in jurisdictions/reviews/2026-12-09-california-southern-map-regions.json;
 *  the same in every daily feed kept since (12-09 22:05Z, 12-10 10:00Z, 12-11 07:18Z, 12-12 05:30Z), which spans the
 *  last retrieval of the rule sources (catalog/advisor/ocean-rules.json sources.changes, 2026-12-11). */
export const RULES_PAGE = Object.freeze({
  id: 'rules-inseason', title: 'CDFW In-season changes page', url: 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason',
  normalization: 'text-and-links-v4', content_sha256: '2947d8331ed33aceb95469dd0f35e5da9da8dc29ea432f5a66e6324ef8d9c9b2',
  seen: '2026-12-09',
});

/** The as-of of the first day frozen with the watch (the 2026-12-13 day). A day as of this time or later must carry a
 *  watch; only an older one (frozen before the freezer kept it) is read without the gate. */
export const RULES_WATCH_FROM = '2026-12-12T05:36:04Z';

/** Wave 2 gw: the pinned Groundfish Summary page text: the daily feed's rules-groundfish hash (text-and-links-v4), approved
 *  by G 2026-11-14 in jurisdictions/reviews/2026-11-14-california-central.json and again 2026-12-09 (same hash) in
 *  jurisdictions/reviews/2026-12-09-california-southern-map-regions.json; the same in every daily feed kept since
 *  (12-09 22:05Z, 12-10 10:00Z, 12-11 07:18Z, 12-12 05:30Z). */
export const GROUNDFISH_PAGE = Object.freeze({
  id: 'rules-groundfish', title: 'CDFW Groundfish Summary page', url: 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary',
  normalization: 'text-and-links-v4', content_sha256: '9cff8ec8f1368f26d094dd1aabef12f10d86260b1afc5a4c4d414ada3c728bf2',
  seen: '2026-11-14',
});
/** The as-of of the first day frozen with the groundfish watch; an older day without one is read without it. */
export const GROUNDFISH_WATCH_FROM = '2026-12-12T05:36:04Z';
/** The rules keys Fish Brain answers for that catalog/advisor/ocean-rules.json groups.groundfish lists (the Groundfish
 *  Summary page's fish); an answer for any of them reads the groundfish watch. */
export const GROUNDFISH_SPECIES: readonly string[] = Object.freeze(['rockfish', 'lingcod', 'cabezon', 'kelp-greenling', 'leopard-shark']);

/** A pinned page: its feed source id, title and address, and the text reading and hash a go needs. Wave 2 bk: `through`,
 *  the last Pacific date the source's rules cover, and `current`, where to read the rules after it: an answer for a later
 *  date (or a day without a date) cannot go on it, even while the old file stays published unchanged. */
export interface WatchedPage {id: string; title: string; url: string; normalization: string; content_sha256: string; seen: string;
  through?: string; current?: string}
/** The frozen day's watch of the page (scripts/advisor/freeze-fish-brain-day.mjs rulesPageOf). */
export interface FrozenRulesWatch {id: string; name: string | null; url: string | null; status: string; checked_at: string | null;
  retrieved_at: string | null; max_age_hours: number; normalization: string | null; content_sha256: string | null}
/** What an answer reads: `ok` lets open rules stand; otherwise `line` is why the answer cannot go. */
export interface RulesWatch {ok: boolean; line: string}
/** When the watch is read: `replay`, a given replay time; `served`, the time the answer is served. */
export interface RulesWatchWhen {replay?: string; served?: string}

const HOUR = 3_600_000;

/** The time the watch is read as of without a replay time or clock: the day's as-of, or the watch's retrieval when later. */
export function rulesWatchAt(w: FrozenRulesWatch | null | undefined, asOf: string): string {
  const r = w?.retrieved_at;
  return r && Number.isFinite(Date.parse(r)) && Date.parse(r) > Date.parse(asOf) ? r : asOf;
}

/** The watch as an answer reads it, failing closed; undefined only for a day frozen before RULES_WATCH_FROM without one. */
export function rulesWatchOf(w: FrozenRulesWatch | null | undefined, day: {as_of?: string; issued_at: string}, when: RulesWatchWhen = {},
  page: WatchedPage = RULES_PAGE, from: string = RULES_WATCH_FROM): RulesWatch | undefined {
  const dayAt = day.as_of ?? day.issued_at;
  if (w === undefined && Date.parse(dayAt) < Date.parse(from)) return undefined;
  const no = (why: string): RulesWatch => ({ok: false, line: `the ${page.title} ${why}: read ${page.url} before you fish`});
  if (!w || w.id !== page.id) return no('was not checked with this forecast day');
  if (w.status === 'missing') return no('was not watched by this forecast day\'s feed');
  if (w.status !== 'ok' || typeof w.content_sha256 !== 'string' || !w.content_sha256) return no(`check did not succeed (${w.status || 'no status'})`);
  if (w.normalization !== page.normalization) return no(`was read as ${w.normalization ?? 'unknown'} text, not as the ${page.normalization} text pinned`);
  const [time, of] = when.replay ? [when.replay, 'this replay\'s time'] : when.served ? [when.served, 'the time of this answer']
    : [rulesWatchAt(w, dayAt), 'this forecast\'s time'];
  const at = Date.parse(time), got = Date.parse(w.retrieved_at ?? '');
  if (!Number.isFinite(at) || !Number.isFinite(got)) return no('check has no retrieval time');
  if (got > at) return no(`was not checked by ${of}`);
  const limit = Number.isFinite(w.max_age_hours) && w.max_age_hours > 0 ? w.max_age_hours : 36;
  if (at - got > limit * HOUR) return no(`was last checked ${w.retrieved_at}, more than ${limit} h before ${of}`);
  if (w.content_sha256 !== page.content_sha256) return no(`has changed since its text of ${page.seen}, and the rules here may not carry the change`);
  return {ok: true, line: `${page.title}: same text as on ${page.seen} (checked ${w.retrieved_at})`};
}

/** Wave 2 gw: the day's Groundfish Summary page watch as an answer for `species` reads it (as rulesWatchOf, against
 *  GROUNDFISH_PAGE); undefined when none of the answer's fish is a groundfish, or for a day as of before
 *  GROUNDFISH_WATCH_FROM that carries none. */
export function groundfishWatchOf(w: FrozenRulesWatch | null | undefined, day: {as_of?: string; issued_at: string}, species: readonly string[],
  when: RulesWatchWhen = {}): RulesWatch | undefined {
  if (!species.some(s => GROUNDFISH_SPECIES.includes(s))) return undefined;
  return rulesWatchOf(w, day, when, GROUNDFISH_PAGE, GROUNDFISH_WATCH_FROM);
}

/** A watched protected-area page and the DS582 area names (the day's closure screen) it holds the rules for. */
export interface WatchedMpaPage extends WatchedPage {areas: readonly string[]}
/** Wave 2 mw: the pinned CDFW protected-area pages the daily feed watches (text-and-links-v4).
 *  - mpa-buchon: approved by G 2026-11-14 in jurisdictions/reviews/2026-11-14-california-central.json; the same in every
 *    daily feed kept since (12-09 22:05Z, 12-10 10:00Z, 12-11 07:18Z, 12-12 05:30Z).
 *  - mpa-cambria: the page changed after G's 2026-11-14 approval (841aca01; the feed lists it as review required). This
 *    is the text the Cambria SMCA take record (catalog/advisor/fish-brain-mpa-take.json, reviewed 2026-12-10T12:45Z) was
 *    read from: the same hash in every feed kept from 12-09 22:05Z to 12-12 05:30Z. A go that record allows needs it. */
export const MPA_PAGES: readonly WatchedMpaPage[] = Object.freeze([
  Object.freeze({id: 'mpa-buchon', title: 'CDFW Point Buchon protected areas page', url: 'https://wildlife.ca.gov/Conservation/Marine/MPAs/Point-Buchon',
    normalization: 'text-and-links-v4', content_sha256: 'e104bad0ddfe3d754e4b0088122ee0430d831ec7b5ca5f7b15a9c4b0c6c165a3',
    seen: '2026-11-14', areas: Object.freeze(['Point Buchon SMR', 'Point Buchon SMCA'])}),
  Object.freeze({id: 'mpa-cambria', title: 'CDFW Cambria and White Rock protected areas page', url: 'https://wildlife.ca.gov/Conservation/Marine/MPAs/Cambria-White-Rock',
    normalization: 'text-and-links-v4', content_sha256: 'b47b51bd13db6bf71ceebbcd7f86ff1978c4e5eec0a8f0963e24a430c389c5a5',
    seen: '2026-12-10', areas: Object.freeze(['Cambria SMCA', 'White Rock SMCA'])}),
]);
/** The as-of of the first day frozen with the protected-area page watches; an older day without them is read without. */
export const MPA_WATCH_FROM = '2026-12-12T05:36:04Z';

/** Wave 2 mw: the watches an answer for a place the closure screen found in or next to `areas` reads, one per watched
 *  page holding one of those areas (MPA_PAGES order), each read as rulesWatchOf against its own pin; empty when the place
 *  touches no watched area, or in a day as of before MPA_WATCH_FROM that carries none. A watch is found by its page id. */
export function mpaWatchesOf(ws: readonly FrozenRulesWatch[] | null | undefined, day: {as_of?: string; issued_at: string}, areas: readonly string[],
  when: RulesWatchWhen = {}): RulesWatch[] {
  return pagesWatchesOf(ws, day, MPA_PAGES.filter(p => p.areas.some(a => areas.includes(a))), when, MPA_WATCH_FROM);
}

/** One watch per page in `pages` (that order), each found by its page id in `ws` and read as rulesWatchOf against its own
 *  pin; null reads as none checked, undefined (a day as of before `from`) as not wired. A page with `through` fails for a
 *  day dated after it, or without a date, before its watch is read. */
function pagesWatchesOf(ws: readonly FrozenRulesWatch[] | null | undefined, day: {as_of?: string; issued_at: string; date?: string},
  pages: readonly WatchedPage[], when: RulesWatchWhen, from: string): RulesWatch[] {
  const list = Array.isArray(ws) ? ws : ws === undefined ? undefined : [];
  return pages.map(p => {
    const w = rulesWatchOf(list ? list.find(x => x?.id === p.id) ?? null : undefined, day, when, p, from);
    return w && p.through && !(/^\d{4}-\d{2}-\d{2}$/.test(day.date ?? '') && day.date! <= p.through) ? {ok: false, line: `the ${p.title} covers only through `
      + `${p.through}, and the rules for ${day.date || 'this forecast day'} have not been reviewed from the one that follows it: read ${p.current ?? p.url} before you fish`} : w;
  }).filter((w): w is RulesWatch => w !== undefined);
}

/** Wave 2 bk: the pinned sources every answer's rules come from, as the daily feed watches them.
 *  - rules-book: the 2026 Ocean Sport Fishing Regulations booklet (pdf-bytes-v1: the hash of the file's bytes), approved
 *    by G 2026-11-14 in jurisdictions/reviews/2026-11-14-california-central.json and again 2026-12-09 (same hash) in
 *    jurisdictions/reviews/2026-12-09-california-southern-map-regions.json; the very file the rules table cites
 *    (catalog/advisor/ocean-rules.json sources.book, retrieved 2026-12-11, same sha256).
 *  - rules-gear: the General ocean fishing rules page (text-and-links-v4; ocean-rules.json sources.general), approved by G
 *    2026-11-14 and again 2026-12-09 (same hash).
 *  Both the same in every daily feed kept since (12-09 22:05Z, 12-10 10:00Z, 12-11 07:18Z, 12-12 05:30Z).
 *  The booklet covers one calendar year (its cover: "2026 California Ocean Sport Fishing Regulations"; 277 of the rules
 *  table's booklet rows end 2026-12-31) and CDFW may post the next one at another address while this file stays
 *  unchanged, so it pins `through` 2026-12-31: an answer for a later date cannot go until a reviewed PR pins the next
 *  booklet, once the rules table has been read from it. `current` is the table's sources.index page. */
export const BOOK_PAGES: readonly WatchedPage[] = Object.freeze([
  Object.freeze({id: 'rules-book', title: 'CDFW 2026 Ocean Sport Fishing Regulations booklet', url: 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=239985',
    normalization: 'pdf-bytes-v1', content_sha256: 'd0e1b4867bccc3ea33e16555fc638e61527b3a99148ae46a631173bc3bef90a1', seen: '2026-11-14',
    through: '2026-12-31', current: 'https://wildlife.ca.gov/Fishing/Ocean'}),
  Object.freeze({id: 'rules-gear', title: 'CDFW General ocean fishing rules page', url: 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Sport-Fishing/General-Ocean-Fishing-Regs',
    normalization: 'text-and-links-v4', content_sha256: '04b8462a51b83d5e3460e5d803e8ebc9fc35f52b57b34654a9b396be36a7e558', seen: '2026-11-14'}),
]);
/** The as-of of the first day frozen with the booklet and general rules watches; an older day without them is read without. */
export const BOOK_WATCH_FROM = '2026-12-12T05:36:04Z';

/** Wave 2 bk: the booklet and General ocean fishing rules watches every answer reads (BOOK_PAGES order), each as
 *  rulesWatchOf against its own pin, the booklet also only for a `day.date` it covers; empty only in a day as of before
 *  BOOK_WATCH_FROM that carries none. */
export function bookWatchesOf(ws: readonly FrozenRulesWatch[] | null | undefined, day: {as_of?: string; issued_at: string; date?: string},
  when: RulesWatchWhen = {}): RulesWatch[] {
  return pagesWatchesOf(ws, day, BOOK_PAGES, when, BOOK_WATCH_FROM);
}
