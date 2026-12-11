// Fish Brain wave 2 g (AGE-2378, WAVE2-PLAN.md slice g): the served replay can move forward. The outcome tests pin the
// 10 December 2026 replay (tests/_fish_brain_replay.mjs, tests/fixtures/fish-brain-replay-1210/), so a morning re-freeze of
// the served catalog files changes no test outcome. These checks hold for any served day, without naming an outcome:
// the five dated inputs agree with each other and the place index, each covers the replay time, and the served card
// answers every trial preset on that day. Re-freeze in this order, from inputs saved with their fetch time:
//   node scripts/advisor/freeze-fish-brain-day.mjs <intelligence.json> <daily.json> <YYYY-MM-DD>
//   node scripts/advisor/freeze-fish-brain-week.mjs <intelligence.json> <daily.json>
//   node scripts/advisor/freeze-fish-brain-surf.mjs --zone <CAZ340.json> --zone <CAZ346.json> <SRF product.json>...
//   node scripts/advisor/freeze-fish-brain-beach-alerts.mjs --fetched <ISO time> <alerts_CAZ340.json> <alerts_CAZ346.json>
//   node scripts/advisor/freeze-fish-brain-tides.mjs --fetched <ISO time> <predictions.json>   (before the week passes its end)
//   node scripts/advisor/freeze-fish-brain-bar-report.mjs --fetched <ISO time> <AllBars.xml>   (wave 2 e4; the latest report)
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const served = n => read(`../catalog/advisor/fish-brain-${n}.json`);
const DAY = served('day'), WEEK = served('week'), SURF = served('surf'), ALERTS = served('beach-alerts'), TIDES = served('tides'), BAR_REPORT = served('bar-report');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const card = await import('../server/advisor/fish-brain-spot-card.ts');
const at = s => Date.parse(s);
const asOf = DAY.as_of ?? DAY.issued_at;
/** UTC bounds of a Pacific calendar date (the evaluator's day), allowing either offset. */
const pacificDay = date => [at(`${date}T00:00:00-08:00`) - 3600e3, at(`${date}T23:59:59-08:00`)];

test('the served replay files are one region, one label and one place index', () => {
  for (const [name, f] of Object.entries({DAY, WEEK, SURF, ALERTS, TIDES, BAR_REPORT})) assert.equal(f.label, 'early, unproven', name);
  assert.deepEqual([DAY.region_id, WEEK.region_id, DAY.timezone, WEEK.timezone], ['morro-bay', 'morro-bay', 'America/Los_Angeles', 'America/Los_Angeles']);
  assert.equal(WEEK.day_version, DAY.version);
  assert.deepEqual([DAY.sources.spots.version, SURF.spots], [INDEX.version, INDEX.version], 'surf zones and the day were frozen for the served index');
  assert.equal(ALERTS.surf, SURF.version, 'the alerts use the served surf file\'s beach zones');
  const shore = new Set(INDEX.shore.map(s => s.habitat_id));
  for (const id of shore) assert.ok(Object.hasOwn(SURF.places, id) || Object.hasOwn(SURF.unzoned ?? {}, id), `${id}: zoned or named as unzoned`);
});

test('each dated input covers the served day and its replay time, and none is from after it is used', () => {
  assert.match(DAY.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(at(DAY.issued_at) <= at(asOf), 'as_of is no earlier than the forecast issue');
  assert.ok(WEEK.dates.some(d => d.date === DAY.date), `the week ${WEEK.dates.map(d => d.date).join(',')} holds the served day ${DAY.date}`);
  assert.ok(SURF.issues.some(i => at(i.issued_at) <= at(asOf)), 'a surf zone forecast issued by the replay time');
  for (const z of ALERTS.zones) assert.ok(at(z.window_from) <= at(asOf) && at(asOf) <= at(z.fetched_at), `${z.id}: the alert record spans the replay time`);
  const [from, to] = pacificDay(DAY.date);
  assert.ok(at(TIDES.from) <= from && to <= at(TIDES.to), `tide predictions ${TIDES.from}..${TIDES.to} cover ${DAY.date}`);
  // The week's bar estimate reads the same predictions on every date (a date past them fails closed for Morro Bay).
  const [weekFrom] = pacificDay(WEEK.dates[0].date), [, weekTo] = pacificDay(WEEK.dates.at(-1).date);
  assert.ok(at(TIDES.from) <= weekFrom && weekTo <= at(TIDES.to), `tide predictions ${TIDES.from}..${TIDES.to} cover the week ${WEEK.dates[0].date}..${WEEK.dates.at(-1).date}`);
});

test('the served card answers every trial preset on the served day', async () => {
  const c = await card.fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'));
  const DECISIONS = new Set(['go', 'skip', 'do-not-target', 'cannot-recommend', 'no-call']);
  assert.deepEqual([c.label, c.frozen_day, c.issued_at, c.as_of], ['early, unproven', DAY.date, DAY.issued_at, asOf]);
  assert.deepEqual(c.answers.map(a => a.id), card.SPOT_PRESETS.map(p => p.id));
  for (const a of c.answers) {
    assert.equal(a.request.date, DAY.date, a.id);
    assert.ok(DECISIONS.has(a.result.decision) && a.result.decision !== 'no-call', `${a.id}: ${a.result.decision} (a preset is always on the served day)`);
  }
});

test('pinReplay moves the served modules to the pinned 10 December replay, presets included', async () => {
  const {pinReplay} = await import('./_fish_brain_replay.mjs');
  await pinReplay();
  const c = await card.fishBrainSpotCard(null, Date.parse('2026-12-09T12:00:00Z'));
  assert.deepEqual([c.frozen_day, c.issued_at], ['2026-12-10', '2026-12-08T19:37:02Z']);
  assert.ok(card.SPOT_PRESETS.every(p => p.request.date === '2026-12-10'));
});
