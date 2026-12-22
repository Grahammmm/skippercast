// Wave 2 g (AGE-2378, WAVE2-PLAN.md slice g): the dated Fish Brain replay the tests pin. The served catalog files
// (catalog/advisor/fish-brain-{day,week,surf,beach-alerts,tides}.json) move to a later day with each morning re-freeze;
// these copies keep the frozen 10 December 2026 day (issue 2026-12-08T19:37Z) that the outcome tests were written
// against. pinReplay() makes the served modules (spot card, week, routes) read this copy, at a fixed clock,
// for the rest of the test file.
import {readFileSync} from 'node:fs';
import {BOOK_PAGES, GROUNDFISH_PAGE, MPA_PAGES, RULES_PAGE} from '../server/advisor/fish-brain-rules-watch.ts';

export const REPLAY_DIR = './fixtures/fish-brain-replay-1210/';
export const replayFile = name => JSON.parse(readFileSync(new URL(`${REPLAY_DIR}fish-brain-${name}.json`, import.meta.url), 'utf8'));

/** A fresh parse of the pinned replay, so the served copy never shares objects with a test's own copy. */
export const replay1210 = () => ({day: replayFile('day'), week: replayFile('week'), surf: replayFile('surf'),
  beach_alerts: replayFile('beach-alerts'), tides: replayFile('tides')});

/** The clock the replayed routes are served at. The tests approve the rule rows until 2026-12-31, so on the real clock the
 *  Fish Brain route tests failed from Jan 1, 2027 Pacific, whatever the code did (AGE-915). */
export const REPLAY_SERVED_AT = Date.parse('2026-12-21T20:00:00Z');

export async function pinReplay() {
  const {useReplay} = await import('../server/advisor/fish-brain-week.ts');
  useReplay(replay1210());
  // The routes' module loads only where the test file has set the region globals; the others pass their own clock.
  if (globalThis.REGIONS && globalThis.DEPLOYMENT) (await import('../server/advisor/fish-brain.ts')).fishBrainDeps.now = () => REPLAY_SERVED_AT;
}

/** Wave 2 rw: a day or week frozen from a test's own feeds (which carry no rules-inseason source, so it freezes the
 *  watch 'missing' and never goes), given the watch rulesPageOf freezes for a published feed's unchanged In-season
 *  changes page, retrieved at its as-of. Wave 2 gw: and the same for its unchanged Groundfish Summary page. Wave 2 mw: and
 *  for its unchanged protected-area pages. Wave 2 bk: and for its unchanged booklet and General ocean fishing rules page. */
export function rulesWatched(frozen) {
  const at = frozen.as_of ?? frozen.issued_at;
  return {...frozen, rules_watch: {id: 'rules-inseason', name: 'CDFW in-season changes', url: RULES_PAGE.url, status: 'ok', checked_at: at,
    retrieved_at: at, max_age_hours: 36, normalization: RULES_PAGE.normalization, content_sha256: RULES_PAGE.content_sha256},
    groundfish_watch: {id: 'rules-groundfish', name: 'CDFW groundfish', url: GROUNDFISH_PAGE.url, status: 'ok', checked_at: at, retrieved_at: at,
      max_age_hours: 36, normalization: GROUNDFISH_PAGE.normalization, content_sha256: GROUNDFISH_PAGE.content_sha256},
    mpa_watch: MPA_PAGES.map(p => ({id: p.id, name: p.title, url: p.url, status: 'ok', checked_at: at, retrieved_at: at, max_age_hours: 36,
      normalization: p.normalization, content_sha256: p.content_sha256})),
    book_watch: BOOK_PAGES.map(p => ({id: p.id, name: p.title, url: p.url, status: 'ok', checked_at: at, retrieved_at: at, max_age_hours: 36,
      normalization: p.normalization, content_sha256: p.content_sha256}))};
}
