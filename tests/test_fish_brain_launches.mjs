// Fish Brain wave 2 slice (b) boat (AGE-2378): the reviewed launch records (catalog/advisor/fish-brain-launches.json) as the
// boat answer's harbor-entrance and launch-hours inputs (server/advisor/fish-brain-spot-card.ts ENTRANCE, LAUNCH_HOURS ->
// fish-brain-spot.ts evaluateBoat). Contracts: (1) one record per index launch, each quoting its public sources; Port San
// Luis is reviewed not applicable (33 CFR 165.1196 names no bar there), Morro Bay applies with no status on file and names
// where to read it; (2) a record (entrance or hours) reviewed after the replay's as-of is not used; (3) Morro Bay fails closed and says where
// the bar status is read; (4) Port San Luis passes the entrance gate once reviewed, and its published hours bound launch and
// recovery: a trip outside them skips, and the operator's "weather permitting" stays an unknown. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const LAUNCHES = read('../catalog/advisor/fish-brain-launches.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const {ENTRANCE, LAUNCH_HOURS} = await import('../server/advisor/fish-brain-spot-card.ts');
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const OPEN_REEF = [{species: 'rockfish', checked: '2026-11-30'}, {species: 'lingcod', checked: '2026-11-30'}];
const SKIFF = {mode: 'boat', launch: 'port-san-luis-launch', date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1,
  max_gust_kt: 10, max_wave_ft: 8};
/** The frozen day, replayed as of an hour after the launch review (same forecast, alerts and closures). */
const after = new Date(Date.parse(LAUNCHES.reviewed_at) + 3600_000).toISOString();
const run = (req = {}, over = {}) => evaluateSpot({...SKIFF, ...req}, {index: INDEX, day: DAY, rules: OPEN_REEF, entrance: ENTRANCE, launch_hours: LAUNCH_HOURS, as_of: after, ...over});

test('one reviewed record per index launch, each quoting its sources', () => {
  assert.equal(LAUNCHES.version, 'fb-launches-v2');
  assert.ok(Number.isFinite(Date.parse(LAUNCHES.reviewed_at)) && LAUNCHES.reviewed_at.endsWith('Z'));
  assert.deepEqual(Object.keys(LAUNCHES.launches).sort(), [...new Set(INDEX.sea.map(c => c.launch))].sort());
  for (const [id, l] of Object.entries(LAUNCHES.launches)) {
    assert.ok(l.entrance.source.trim() && l.entrance.basis.length, id);
    for (const b of l.entrance.basis) assert.ok(b.text.trim() && b.source.trim() && b.url.startsWith('https://'), id);
    if (l.hours) assert.ok(HHMM.test(l.hours.start) && HHMM.test(l.hours.end) && l.hours.start < l.hours.end && l.hours.url.startsWith('https://'), id);
  }
  const psl = LAUNCHES.launches['port-san-luis-launch'], mb = LAUNCHES.launches['morro-bay-public-launch'];
  assert.equal(psl.entrance.applies, false);
  assert.ok(psl.entrance.basis.some(b => b.source.startsWith('33 CFR 165.1196(a)') && /Estero-Morro Bay/.test(b.text) && !/San Luis/.test(b.text)));
  assert.equal(mb.entrance.applies, true);
  assert.match(mb.entrance.how_to_check, /Broadcast Notice to Mariners/);
  assert.equal(mb.hours, null, 'no published hours were found for Morro Bay');
  // The card hands the evaluator the file's review time and nothing it does not hold (no date, no status).
  assert.deepEqual(ENTRANCE['port-san-luis-launch'], {source: psl.entrance.source, reviewed_at: LAUNCHES.reviewed_at, applies: false});
  assert.equal(ENTRANCE['morro-bay-public-launch'].date, undefined);
  assert.equal(ENTRANCE['morro-bay-public-launch'].status, undefined);
  assert.deepEqual(Object.keys(LAUNCH_HOURS), ['port-san-luis-launch']);
});

test('a record reviewed after the replay as-of is not used: the frozen trial day still fails closed', () => {
  assert.ok(Date.parse(DAY.as_of) < Date.parse(LAUNCHES.reviewed_at), 'the frozen day predates the review');
  const r = run({}, {as_of: undefined});
  assert.equal(r.decision, 'cannot-recommend');
  assert.match(r.reasons[0], /harbor-entrance review for this launch is dated after the replay time/);
  assert.equal(r.where, null);
});

test('Morro Bay: the bar applies and no status is on file, so the answer fails closed and says where to read it', () => {
  const r = run({launch: 'morro-bay-public-launch', max_gust_kt: 40, max_wave_ft: 30});
  assert.equal(r.decision, 'cannot-recommend');
  assert.match(r.reasons[0], new RegExp(`no bar status for ${DAY.date} is on file .*Broadcast Notice to Mariners \\(VHF-FM 16 and 22A\\).*before crossing`));
  assert.equal(r.where, null);
  assert.equal(r.trip, null);
  assert.ok(r.unknowns.some(u => u.id === 'launch_hours'), 'Morro Bay hours stay unknown');
});

test('Port San Luis: reviewed not applicable passes the entrance; launch hours bound launch and recovery', () => {
  const go = run();
  assert.equal(go.decision, 'go', go.reasons.join(' | '));
  assert.ok(!go.unknowns.some(u => u.id === 'entrance' || u.id === 'launch_hours'));
  assert.match(go.unknowns.find(u => u.id === 'launch_weather').why, /06:00-16:00 "daily weather permitting"/);
  // 04:00-06:30 fits only one 150 min trip, launching 04:15: before the 06:00 opening.
  const early = run({available: {start: '04:00', end: '06:30'}});
  assert.equal(early.decision, 'skip');
  assert.match(early.reasons[0], /the launch runs 06:00-16:00: this trip would launch at 04:15 and recover at 06:15/);
  assert.equal(early.where, null);
  // 14:00-16:45: every trip would recover after 16:00.
  const late = run({available: {start: '14:00', end: '16:45'}});
  assert.equal(late.decision, 'skip');
  assert.match(late.reasons[0], /the launch runs 06:00-16:00: .* recover at 16:(15|30)/);
  // 04:00-09:00: the search moves the trip inside the hours rather than skipping.
  const moved = run({available: {start: '04:00', end: '09:00'}});
  assert.equal(moved.decision, 'go');
  assert.ok(moved.window.start >= '06:00', moved.window.start);
  // Without the hours input the early trip is not stopped by hours (the FB04 behaviour, hours unknown).
  const unknownHours = run({available: {start: '04:00', end: '06:30'}}, {launch_hours: undefined});
  assert.doesNotMatch(unknownHours.reasons.join(' '), /the launch runs/);
  assert.ok(unknownHours.unknowns.some(u => u.id === 'launch_hours'));
});

// Review RETURN 1 (#4161): the hours carry the file's review time like the entrance does. A replay before it keeps the
// hours unknown and never classifies a trip with them; the frozen week (which predates the review) does the same.
const {weekWindow} = await import('../server/advisor/fish-brain-week.ts');
const WEEK = read('./fixtures/fish-brain-replay-1210/fish-brain-week.json');
/** Test-only: a not-applicable entrance reviewed before the frozen day, so only the hours' review time differs. */
const EARLY_ENTRANCE = {'port-san-luis-launch': {source: 'test entrance review', reviewed_at: DAY.issued_at, applies: false}};

test('launch hours carry the review time; a replay before it keeps them unknown and does not use them', () => {
  assert.equal(LAUNCH_HOURS['port-san-luis-launch'].reviewed_at, LAUNCHES.reviewed_at);
  const pre = {as_of: undefined, entrance: EARLY_ENTRANCE};
  const early = run({available: {start: '04:00', end: '06:30'}}, pre);
  const noHours = run({available: {start: '04:00', end: '06:30'}}, {...pre, launch_hours: undefined});
  assert.doesNotMatch(early.reasons.join(' '), /the launch runs/);
  assert.deepEqual([early.decision, early.reasons, early.window], [noHours.decision, noHours.reasons, noHours.window]);
  assert.ok(!early.unknowns.some(u => u.id === 'launch_weather'));
  assert.match(early.unknowns.find(u => u.id === 'launch_hours').why, /launch-hours review is dated after the replay time/);
  const day = run({}, pre);
  assert.ok(!day.unknowns.some(u => u.id === 'launch_weather'));
  assert.ok(day.unknowns.some(u => u.id === 'launch_hours'));
  // The same request after the review: the hours apply and stop the early trip.
  const postEarly = run({available: {start: '04:00', end: '06:30'}}, {entrance: EARLY_ENTRANCE});
  assert.equal(postEarly.decision, 'skip');
  assert.match(postEarly.reasons[0], /the launch runs 06:00-16:00/);
});

test('week path: the frozen week predates the review, so every day keeps launch hours unknown; after it, they apply', () => {
  assert.ok(Date.parse(WEEK.as_of ?? WEEK.issued_at) < Date.parse(LAUNCHES.reviewed_at), 'the frozen week predates the review');
  const {date: _d, ...trip} = {...SKIFF, available: {start: '04:00', end: '06:30'}};
  const inp = {week: WEEK, index: INDEX, rules: OPEN_REEF, entrance: EARLY_ENTRANCE, launch_hours: LAUNCH_HOURS};
  const pre = weekWindow(trip, null, inp).days.filter(d => d.result);
  assert.ok(pre.length, 'some week day is evaluated');
  for (const d of pre) {
    assert.ok(!d.result.unknowns.some(u => u.id === 'launch_weather'), d.date);
    assert.ok(d.result.unknowns.some(u => u.id === 'launch_hours'), d.date);
    assert.doesNotMatch(d.result.reasons.join(' '), /the launch runs/, d.date);
  }
  const post = weekWindow(trip, null, {...inp, week: {...WEEK, as_of: after}}).days.filter(d => d.result);
  assert.ok(post.length && post.every(d => d.result.unknowns.some(u => u.id === 'launch_weather')));
});
