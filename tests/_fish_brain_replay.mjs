// Wave 2 g (AGE-2378, WAVE2-PLAN.md slice g): the dated Fish Brain replay the tests pin. The served catalog files
// (catalog/advisor/fish-brain-{day,week,surf,beach-alerts,tides}.json) move to a later day with each morning re-freeze;
// these copies keep the frozen 10 December 2026 day (issue 2026-12-08T19:37Z) that the outcome tests were written
// against. pinReplay() makes the served modules (spot card, week, routes) read this copy for the rest of the test file.
import {readFileSync} from 'node:fs';

export const REPLAY_DIR = './fixtures/fish-brain-replay-1210/';
export const replayFile = name => JSON.parse(readFileSync(new URL(`${REPLAY_DIR}fish-brain-${name}.json`, import.meta.url), 'utf8'));

/** A fresh parse of the pinned replay, so the served copy never shares objects with a test's own copy. */
export const replay1210 = () => ({day: replayFile('day'), week: replayFile('week'), surf: replayFile('surf'),
  beach_alerts: replayFile('beach-alerts'), tides: replayFile('tides')});

export async function pinReplay() {
  const {useReplay} = await import('../server/advisor/fish-brain-week.ts');
  useReplay(replay1210());
}
