// Fish Brain wave 2 rw (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice rw): CDFW posts in-season rule changes
// (emergency closures, season and bag changes) on its In-season changes page, and nothing in a Fish Brain answer noticed a
// new one: the rules table only changes when its rows are re-checked. The daily feed watches the page (sources
// rules-inseason, a hash of its text and links); the frozen day keeps that watch (catalog/advisor/fish-brain-day.json
// `rules_watch`). An answer reaches go only while the page text is the pinned one (RULES_PAGE); a changed page, a failed
// or stale watch, or a watch read by another text reading turns what would be a go into cannot-recommend with a line
// naming the page, and changes no other answer (a skip stays a skip). It never opens a closed rule. A day frozen before
// this slice, or from a feed without the watch, carries none: the gate is not wired there (the pinned 12-10 test day);
// tests/test_fish_brain_rules_watch.mjs fails while the served day or week lacks one, so a re-freeze cannot drop it. The
// watch is read as of the replay's as-of, or its retrieval when later (the HRRR wind_as_of pattern). When CDFW changes
// the page, a reviewed PR re-pins RULES_PAGE once the new text has been read and the rules table carries it (AGE-915).

/** The pinned page text: the daily feed's rules-inseason hash (text-and-links-v4), first observed 2026-12-09T03:19Z
 *  (packet da51fd3f39e5) and approved by G 2026-12-09 in jurisdictions/reviews/2026-12-09-california-southern-map-regions.json;
 *  the same in every daily feed kept since (12-09 22:05Z, 12-10 10:00Z, 12-11 07:18Z, 12-12 05:30Z), which spans the
 *  last retrieval of the rule sources (catalog/advisor/ocean-rules.json sources.changes, 2026-12-11). */
export const RULES_PAGE = Object.freeze({
  id: 'rules-inseason', title: 'CDFW In-season changes page', url: 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason',
  normalization: 'text-and-links-v4', content_sha256: '2947d8331ed33aceb95469dd0f35e5da9da8dc29ea432f5a66e6324ef8d9c9b2',
  seen: '2026-12-09',
});

/** The frozen day's watch of the page (scripts/advisor/freeze-fish-brain-day.mjs rulesPageOf). */
export interface FrozenRulesWatch {id: string; name: string | null; url: string | null; status: string; checked_at: string | null;
  retrieved_at: string | null; max_age_hours: number; normalization: string | null; content_sha256: string | null}
/** What an answer reads: `ok` lets open rules stand; otherwise `line` is why the answer cannot go. */
export interface RulesWatch {ok: boolean; line: string}

const HOUR = 3_600_000;

/** The time the watch is read as of: the replay's as-of, or the watch's retrieval when later. */
export function rulesWatchAt(w: FrozenRulesWatch | null | undefined, asOf: string): string {
  const r = w?.retrieved_at;
  return r && Number.isFinite(Date.parse(r)) && Date.parse(r) > Date.parse(asOf) ? r : asOf;
}

/** The watch as an answer reads it, failing closed; undefined when the day carries none (frozen before this slice). Read
 *  as of `asOf`, or (`later`, the served card: no replay time given) its retrieval when later. */
export function rulesWatchOf(w: FrozenRulesWatch | null | undefined, asOf: string, later = true, page: typeof RULES_PAGE = RULES_PAGE): RulesWatch | undefined {
  if (w === undefined) return undefined;
  const no = (why: string): RulesWatch => ({ok: false, line: `the ${page.title} ${why}: read ${page.url} before you fish`});
  if (!w || w.id !== page.id) return no('was not checked with this forecast day');
  if (w.status !== 'ok' || typeof w.content_sha256 !== 'string' || !w.content_sha256) return no(`check did not succeed (${w.status || 'no status'})`);
  if (w.normalization !== page.normalization) return no(`was read as ${w.normalization ?? 'unknown'} text, not as the ${page.normalization} text pinned`);
  const at = Date.parse(later ? rulesWatchAt(w, asOf) : asOf), got = Date.parse(w.retrieved_at ?? '');
  if (!Number.isFinite(at) || !Number.isFinite(got)) return no('check has no retrieval time');
  if (got > at) return no('was not checked by this replay\'s time');
  const limit = Number.isFinite(w.max_age_hours) && w.max_age_hours > 0 ? w.max_age_hours : 36;
  if (at - got > limit * HOUR) return no(`was last checked ${w.retrieved_at}, more than ${limit} h before this forecast`);
  if (w.content_sha256 !== page.content_sha256) return no(`has changed since its text of ${page.seen}, and the rules here may not carry the change`);
  return {ok: true, line: `${page.title}: same text as on ${page.seen} (checked ${w.retrieved_at})`};
}
