// Fish Brain FB05 (specs 014 FB05, AGE-2238): the week selector (server/advisor/fish-brain-week.ts) over the frozen week
// (catalog/advisor/fish-brain-week.json, scripts/advisor/freeze-fish-brain-week.mjs) and its drawer
// (web/admin/fish-brain-week.tsx). Contracts: (1) the committed week is seven consecutive Pacific dates from one issue, one
// as-of clock; (2) one FB04 evaluator call per free covered date, no second scorer; (3) go answers rank by fit, evidence,
// shorter travel, earlier start, area id, and changing the free days reranks; (4) a back-by time not after the free-from
// time gives no trip with no evaluator call; (5) "no forecast yet" differs from a poor fit; (6) "too far" limits the trip
// only when sent back, and dropping it restores; (7) another region names no place; (8) the drawer keeps the trip in memory
// and sends it only in a POST body. Offline; the entrance and surf records below are test-only (none is reviewed yet).
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const WEEK = read('./fixtures/fish-brain-replay-1210/fish-brain-week.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const wk = await import('../server/advisor/fish-brain-week.ts');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const {addDays, pacificDate, WEEK_DAYS} = await import('../scripts/advisor/freeze-fish-brain-week.mjs');
await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay

const OPEN = ['rockfish', 'lingcod', 'surfperch'].map(species => ({species, checked: '2026-11-30'}));
/** Test-only: a reviewed-not-applicable entrance record for the skiff's launch (the live card has none and fails closed). */
const ENTRANCE = {'port-san-luis-launch': {source: 'test entrance review', reviewed_at: WEEK.issued_at, applies: false}};
const SKIFF = {mode: 'boat', launch: 'port-san-luis-launch', available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1,
  max_gust_kt: 10, max_wave_ft: 8};
const SHORE = {mode: 'shore', place: 'cayucos-beach', available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
const inputs = (over = {}) => ({week: WEEK, index: INDEX, rules: OPEN, entrance: ENTRANCE, ...over});
const counting = () => { const calls = []; return {calls, evaluate: (req, inp) => { calls.push(req.date); return evaluateSpot(req, inp); }}; };
const later = WEEK.dates.slice(1).map(d => d.date);

test('FB05 week: the committed week is seven consecutive Pacific dates from one issue, on one as-of clock', () => {
  assert.deepEqual([WEEK.version, WEEK.label, WEEK.horizon_days, WEEK.dates.length], ['fb05-week-v1', 'early, unproven', 7, WEEK_DAYS]);
  assert.equal(WEEK.today, pacificDate(WEEK.issued_at), 'today is the Pacific date of the issue');
  assert.deepEqual(WEEK.dates.map(d => d.date), [...Array(7).keys()].map(i => addDays(WEEK.today, i)));
  assert.ok(Date.parse(WEEK.as_of) >= Date.parse(WEEK.issued_at));
  assert.match(WEEK.sources.intelligence.sha256, /^[0-9a-f]{64}$/);
  for (const d of WEEK.dates) {
    const day = wk.dayOf(WEEK, d.date);
    assert.ok(day && day.date === d.date && day.as_of === WEEK.as_of && day.issued_at === WEEK.issued_at, d.date);
    assert.ok(Object.values(day.points).every(p => p.hours.every(h => h.t.startsWith(d.date))), `${d.date}: only its own hours`);
  }
  assert.equal(JSON.stringify(WEEK).includes('"centre"'), false, 'no coordinate of a sea cell');
});

test('FB05 week: one FB04 evaluator call per free covered date; today\'s past hours are clipped, not evaluated', () => {
  const {calls, evaluate} = counting();
  const r = wk.weekWindow(SKIFF, null, inputs(), {}, evaluate);
  assert.deepEqual(calls, later, 'six calls: today was over by the replay time');
  assert.equal(r.days[0].state, 'no-trip');
  assert.match(r.days[0].why, /had passed by the replay time/);
  const picked = counting();
  wk.weekWindow(SKIFF, [later[2], later[0]], inputs(), {}, picked.evaluate);
  assert.deepEqual(picked.calls, [later[0], later[2]], 'only the free dates, in date order');
  // Each call is FB04's own answer for that date's frozen day, as of the week's clock.
  const one = wk.weekWindow(SKIFF, [later[0]], inputs());
  const direct = evaluateSpot({...SKIFF, date: later[0]}, {index: INDEX, day: wk.dayOf(WEEK, later[0]), rules: OPEN, entrance: ENTRANCE});
  assert.deepEqual(one.days[1].result, direct);
  assert.equal(direct.as_of, WEEK.as_of);
});

test('FB05 week: one best window and area; changing the free days reranks', () => {
  const r = wk.weekWindow(SKIFF, null, inputs());
  const goes = r.days.filter(d => d.decision === 'go').map(d => d.date);
  assert.ok(goes.length >= 2, `needs two go dates in the frozen week: ${r.days.map(d => `${d.date} ${d.decision}`).join(', ')}`);
  assert.equal(r.best.date, goes[0], 'equal fit, evidence and travel: the earlier date');
  assert.match(r.headline, /^Best this week: From Port San Luis .* on \d{4}-\d{2}-\d{2}, \d{2}:\d{2}-\d{2}:\d{2} Pacific; return by/);
  assert.equal(r.best.result.where.area, 'Diablo coast');
  assert.deepEqual([r.label, r.recipe, r.data.day], ['early, unproven', 'fb05-week-v1', `fb05-week-v1:${r.best.date}`], 'sources follow the selected window');
  const without = wk.weekWindow(SKIFF, WEEK.dates.map(d => d.date).filter(d => d !== goes[0]), inputs());
  assert.equal(without.best.date, goes[1], 'that day dropped: the next go date wins');
  assert.equal(without.data.day, `fb05-week-v1:${goes[1]}`);
});

test('FB05 week: the rank is fit, then evidence, then shorter travel, then earlier start, then area id', () => {
  const res = (o = {}) => ({fit: 'insufficient evidence', evidence: 'limited', trip: {round_trip_nmi: 5}, window: {start: '07:00'}, where: {area: 'b'}, ...o});
  const rank = (a, b) => wk.rankGo({date: a[0], result: res(a[1])}, {date: b[0], result: res(b[1])});
  assert.ok(rank(['2026-12-12', {evidence: 'limited'}], ['2026-12-09', {evidence: 'insufficient'}]) < 0, 'evidence before date');
  assert.ok(rank(['2026-12-12', {trip: {round_trip_nmi: 5}}], ['2026-12-09', {trip: {round_trip_nmi: 11}}]) < 0, 'shorter travel before date');
  assert.ok(rank(['2026-12-09', {}], ['2026-12-10', {}]) < 0, 'earlier date');
  assert.ok(rank(['2026-12-09', {window: {start: '06:30'}}], ['2026-12-09', {window: {start: '07:00'}}]) < 0, 'earlier start');
  assert.ok(rank(['2026-12-09', {where: {area: 'a'}}], ['2026-12-09', {where: {area: 'b'}}]) < 0, 'area id last');
  assert.equal(rank(['2026-12-09', {}], ['2026-12-09', {}]), 0);
});

test('FB05 week: a back-by time not after the free-from time gives no trip on every date, with no evaluator call', () => {
  // The last date has no forecast hours: a trip that cannot fit is still no trip there, not "no forecast yet".
  const gap = {...WEEK, dates: WEEK.dates.map((d, i) => i === 6 ? {date: d.date, points: null, why: 'the issued forecast has no hours for this date'} : d)};
  for (const available of [{start: '10:30', end: '06:30'}, {start: '08:00', end: '08:00'}]) {
    const {calls, evaluate} = counting();
    const r = wk.weekWindow({...SKIFF, available}, null, inputs({week: gap}), {}, evaluate);
    assert.deepEqual(calls, []);
    assert.equal(r.best, null);
    assert.ok(r.days.every(d => d.state === 'no-trip' && /back-by time is not after your free-from time/.test(d.why)), JSON.stringify(r.days.map(d => d.state)));
    assert.match(r.headline, /^No compatible window in your free time this week: your back-by time is not after/);
    const uncovered = wk.weekWindow({...SKIFF, available}, [WEEK.dates[6].date], inputs({week: gap}), {}, evaluate);
    assert.deepEqual([uncovered.days[6].state, calls], ['no-trip', []]);
    assert.match(uncovered.headline, /^No compatible window in your free time this week: your back-by time is not after/);
  }
});

test('FB05 week: "no forecast yet" differs from a poor fit and never reads as one', () => {
  const [d1, d2, d3] = later;
  // d2's issue has no hours; d3's hours stop before the trip ends (the evaluator's coverage no-call).
  const short = WEEK.dates.map(d => d.date === d2 ? {date: d2, points: null, why: 'the issued forecast has no hours for this date'}
    : d.date === d3 ? {...d, points: Object.fromEntries(Object.entries(d.points).map(([k, p]) => [k, {...p, hours: p.hours.filter(h => h.t.slice(11, 13) < '08')}]))} : d);
  const {calls, evaluate} = counting();
  const near = {...SKIFF, max_gust_kt: 1, destination: 'psl-diablo-near'};
  const r = wk.weekWindow(near, [d1, d2, d3], inputs({week: {...WEEK, dates: short}}), {}, evaluate);
  assert.deepEqual(calls, [d1, d3], 'no call for a date without hours');
  const by = Object.fromEntries(r.days.map(d => [d.date, d]));
  assert.deepEqual([by[d1].state, by[d1].decision], ['call', 'skip'], 'a 1 kt gust limit: a poor fit');
  assert.deepEqual([by[d2].state, by[d3].state], ['no-forecast', 'no-forecast']);
  assert.match(by[d2].why, /^no forecast yet/);
  assert.match(by[d3].why, /^no forecast yet for your free time: the frozen forecast day does not cover your trip/);
  // A rejected covered day says nothing about the unknown ones: the headline names them and does not rule them out.
  assert.equal(r.headline.startsWith(`No forecast yet for your free time on ${d2}, ${d3} (unknown, not ruled out); no compatible window on your other free days: gusts reach`), true, r.headline);
  assert.doesNotMatch(r.headline, /this week/);
  // Every free date covered and rejected: then, and only then, no compatible window this week.
  assert.match(wk.weekWindow(near, [d1], inputs({week: {...WEEK, dates: short}})).headline, /^No compatible window in your free time this week: gusts reach/);
  // Both sectors: FB04 lets the far sector's fuel veto outrank the near sector's missing hours, so the week says the rest is unknown.
  const both = wk.weekWindow({...SKIFF, max_gust_kt: 1}, [d3], inputs({week: {...WEEK, dates: short}}));
  assert.equal(both.days[3].decision, 'skip');
  assert.match(both.days[3].why, /the forecast covers only 04:00-08:00 of this date: the rest of your free time is unknown\)$/);
  // ...and so does the headline: a veto on the covered hours does not rule out the unforecast ones.
  assert.match(both.headline, new RegExp(`^The forecast covers only part of your free time on ${d3} \\(the rest is unknown, not ruled out\\); no compatible window in its covered hours: `));
  assert.doesNotMatch(both.headline, /this week|other free days/);
  const mixed = wk.weekWindow({...SKIFF, max_gust_kt: 1}, [d1, d2, d3], inputs({week: {...WEEK, dates: short}}));
  assert.deepEqual(mixed.days.filter(d => d.state !== 'not-free').map(d => [d.date, d.state]), [[d1, 'call'], [d2, 'no-forecast'], [d3, 'call']]);
  assert.equal(mixed.headline.startsWith(`No forecast yet for your free time on ${d2} (unknown, not ruled out); the forecast covers only part of your free time on ${d3} (the rest is unknown, not ruled out); no compatible window in its covered hours: `), true, mixed.headline);
  assert.match(mixed.headline, /; no compatible window on your other free days: gusts reach/);
  assert.doesNotMatch(mixed.headline, /this week/);
  const none = wk.weekWindow(SKIFF, [d2], inputs({week: {...WEEK, dates: short}}));
  assert.match(none.headline, /^No forecast yet for your free days: the issued forecast covers /);
  const onlyToday = wk.weekWindow(SKIFF, null, inputs({week: {...WEEK, dates: WEEK.dates.map((d, i) => i ? {date: d.date, points: null} : d)}}));
  assert.equal(onlyToday.only_today, true);
  assert.equal(wk.weekWindow(SKIFF, [], inputs()).headline, 'No free day chosen: pick at least one date.');
});

test('FB05 week: "too far" is offered, limits the trip only when sent back, and dropping it restores the answer', () => {
  const r = wk.weekWindow(SKIFF, null, inputs());
  assert.deepEqual(r.reach, [5.4, 11.2], 'the launch\'s two sectors by water');
  assert.deepEqual(r.too_far, {question: `Too far? Limit this trip to under ${r.best.result.trip.round_trip_nmi} nmi round trip for this visit?`,
    apply: {below_nmi: r.best.result.trip.round_trip_nmi}});
  const limited = wk.weekWindow(SKIFF, null, inputs(), r.too_far.apply);
  assert.equal(limited.best, null);
  assert.deepEqual(limited.corrections, ['This visit only: trips under 5.4 nmi round trip.']);
  assert.match(limited.headline, /beyond your 5.3 nmi range/);
  assert.deepEqual(wk.weekWindow(SKIFF, null, inputs(), {}), r, 'reset: the same answer as before');
  // No go named (the live card: no entrance record): the offer is the farthest sector in reach, and it reranks to the nearer one.
  const closed = wk.weekWindow(SKIFF, null, inputs({entrance: undefined}));
  assert.equal(closed.best, null);
  assert.deepEqual(closed.too_far.apply, {below_nmi: 11.2});
  assert.deepEqual(wk.weekWindow(SKIFF, null, inputs({entrance: undefined}), closed.too_far.apply).reach, [5.4]);
  // A beach: "too far" leaves it out for the visit, no evaluator call; without the correction it is evaluated again.
  const beach = wk.weekWindow(SHORE, null, inputs());
  assert.deepEqual(beach.too_far.apply, {places: ['cayucos-beach']});
  const {calls, evaluate} = counting();
  const out = wk.weekWindow(SHORE, null, inputs(), beach.too_far.apply, evaluate);
  assert.deepEqual(calls, []);
  assert.ok(out.days.filter(d => d.state !== 'no-trip' || !/passed/.test(d.why)).every(d => /too far for this visit/.test(d.why)));
  assert.equal(out.too_far, null);
});

test('FB05 week: a beach is never a go from offshore data; with a test surf check it can be', () => {
  const r = wk.weekWindow(SHORE, null, inputs());
  assert.equal(r.best, null);
  assert.ok(r.days.filter(d => d.state === 'call').every(d => d.decision !== 'go'));
  const surf = {'cayucos-beach': {source: 'test local surf check', issued_at: WEEK.issued_at,
    hours: WEEK.dates.flatMap(d => d.points ? d.points.central.hours.map(h => ({t: h.t, max_ft: 1})) : [])}};
  const go = wk.weekWindow(SHORE, null, inputs({local_surf: surf}));
  assert.equal(go.best?.result.decision, 'go', go.headline);
  assert.match(go.headline, /^Best this week: Fish the public /);
});

test('FB05 week card: another region names no place; the ask is read strictly', async () => {
  const card = await wk.fishBrainWeekCard(null, Date.parse('2026-12-09T02:00:00Z'), {region: 'san-diego', preset: 'psl-skiff', days: null, start: null, end: null, too_far: {}});
  assert.match(card.headline, /^No call for San Diego this week: no reviewed public places or frozen forecast week/);
  assert.ok(card.days.every(d => d.state === 'no-place' && d.result === null));
  assert.equal(card.best, null);
  const {presets: _p, regions: _r, trip: _t, preset: _pr, ...rest} = card;
  assert.doesNotMatch(JSON.stringify(rest), /morro|avila|cayucos|diablo|port san luis/i);
  const mb = await wk.fishBrainWeekCard(null, Date.parse('2026-12-09T02:00:00Z'), {region: 'morro-bay', preset: 'psl-skiff', days: null, start: null, end: '07:00', too_far: {}});
  assert.deepEqual(mb.trip.available, {start: '06:30', end: '07:00'});
  assert.match(mb.headline, /^No compatible window/, 'no rules table: no go');
  const ok = wk.readWeekAsk({region: 'morro-bay', preset: 'cayucos-beach', days: [later[0]], start: '07:00', end: '', too_far: {below_nmi: 5.4, places: ['cayucos-beach']}});
  assert.deepEqual(ok, {region: 'morro-bay', preset: 'cayucos-beach', days: [later[0]], start: '07:00', end: null, too_far: {below_nmi: 5.4, places: ['cayucos-beach']}});
  for (const bad of [{region: 'nowhere', preset: 'psl-skiff'}, {region: 'morro-bay', preset: 'x'}, {region: 'morro-bay', preset: 'psl-skiff', days: ['tomorrow']},
    {region: 'morro-bay', preset: 'psl-skiff', start: '25:00'}, {region: 'morro-bay', preset: 'psl-skiff', too_far: {below_nmi: -1}},
    {region: 'morro-bay', preset: 'psl-skiff', too_far: {places: ['../x']}}, {region: 'morro-bay', preset: 'psl-skiff', days: Array(8).fill(later[0])}]) {
    assert.throws(() => wk.readWeekAsk(bad), JSON.stringify(bad));
  }
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-week-')), 'week.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {WeekView, WEEK_COPY, mergeTooFar, FIRST_ASK, weekSession} from './web/admin/fish-brain-week.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const card = r => ({...r, region_name: 'Morro Bay', precision: 'pilot grounds', preset: 'psl-skiff', trip: SKIFF,
  presets: [{id: 'psl-skiff', title: 'Port San Luis skiff', mode: 'boat', start: '06:30', end: '10:30'}], regions: [{id: 'morro-bay', name: 'Morro Bay', precision: 'pilot grounds'}]});

test('FB05 drawer: one window or a reason per date, "no forecast yet" apart from a poor fit, and "too far" asks first', async () => {
  const m = await loadUi();
  const noop = () => {};
  const short = WEEK.dates.map((d, i) => i === 6 ? {date: d.date, points: null} : d);
  const r = card(wk.weekWindow(SKIFF, null, inputs({week: {...WEEK, dates: short}})));
  const view = asking => text(m.render(m.h(m.WeekView, {card: r, state: 'ready', ask: m.FIRST_ASK, asking, change: noop, setAsking: noop, confirm: noop, reset: noop})));
  const closed = view(false);
  assert.match(closed, /Next seven days/);
  assert.match(closed, /Best this week: From Port San Luis/);
  assert.match(closed, /early, unproven/);
  assert.match(closed, new RegExp(`${r.best.date} ?: Worth considering · \\d{2}:\\d{2}-\\d{2}:\\d{2}, back by`));
  assert.match(closed, new RegExp(`${WEEK.dates[6].date} ?: No forecast yet · no forecast yet`));
  assert.match(closed, / ?: Skip · .*gusts reach/);
  assert.match(closed, /Forecast issued .* rules table checked 2026-11-30/);
  assert.match(closed, /Too far/);
  assert.doesNotMatch(closed, /Yes, limit it/);
  const open = view(true);
  assert.match(open, /Too far\? Limit this trip to under 5.4 nmi round trip for this visit\? Yes, limit it Cancel/);
  assert.deepEqual(m.mergeTooFar({below_nmi: 11.2, places: ['a']}, {below_nmi: 5.4, places: ['b']}), {below_nmi: 5.4, places: ['a', 'b']});
  assert.doesNotMatch(JSON.stringify(m.WEEK_COPY), /will catch|guaranteed|validated|best odds|hot bite/i);
});

test('FB05 drawer: while a changed ask loads, the old answer and its "too far" question are hidden, and a late old reply is dropped', async () => {
  const m = await loadUi();
  const skiff = card(wk.weekWindow(SKIFF, null, inputs()));
  const sd = card(await wk.fishBrainWeekCard(null, Date.parse(WEEK.as_of), {...m.FIRST_ASK, region: 'san-diego'}));
  // A delayed server: each POST waits until the test answers it.
  const pending = [];
  const post = ask => new Promise((resolve, reject) => pending.push({ask, resolve, reject}));
  let snap = null;
  const s = m.weekSession(post, x => { snap = x; });
  const shown = () => text(m.render(m.h(m.WeekView, {...snap, change: s.change, setAsking: s.setAsking, confirm: s.confirm, reset: s.reset})));
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  s.start();
  assert.match(shown(), /Loading the week/);
  pending.shift().resolve(skiff); await settle();
  assert.equal(snap.state, 'ready');
  s.setAsking(true);
  assert.match(shown(), /Too far\? Limit this trip to under 5.4 nmi round trip for this visit\? Yes, limit it Cancel/);
  // Change the area with the question open: the old card, its headline and the question go away until the new reply.
  s.change({region: 'san-diego'});
  const page = shown();
  assert.deepEqual([snap.state, snap.asking, snap.ask.region], ['loading', false, 'san-diego']);
  assert.match(page, /Loading the week/);
  assert.doesNotMatch(page, /Best this week|Too far|Yes, limit it|Worth considering/);
  assert.match(page, /Area/, 'the controls stay usable while it loads');
  // Nothing to confirm against a stale answer: no correction is sent with the new ask.
  s.setAsking(true); s.confirm();
  assert.equal(pending.length, 1);
  assert.deepEqual([snap.asking, pending[0].ask.too_far], [false, {}]);
  // Change again before the reply: the reply to the superseded ask arrives late and is dropped.
  s.change({region: 'morro-bay', days: [later[0]]});
  const [stale, fresh] = pending.splice(0);
  assert.deepEqual(stale.ask.region, 'san-diego');
  stale.resolve(sd); await settle();
  assert.equal(snap.state, 'loading');
  assert.doesNotMatch(shown(), /No call for San Diego/);
  fresh.resolve(skiff); await settle();
  assert.equal(snap.state, 'ready');
  assert.match(shown(), /Best this week: From Port San Luis/);
  // Confirming against the current answer sends the correction once; Reset drops it; stop() drops a reply in flight.
  s.setAsking(true); s.confirm();
  assert.deepEqual(pending.shift().ask.too_far, {below_nmi: 5.4, places: []});
  s.reset();
  assert.deepEqual(pending[0].ask, m.FIRST_ASK);
  s.stop(); pending.shift().resolve(skiff); await settle();
  assert.equal(snap.state, 'loading');
});

test('FB05 drawer: the trip stays in memory and leaves only in one POST body', () => {
  const src = readFileSync(new URL('../web/admin/fish-brain-week.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /localStorage|sessionStorage|indexedDB|document\.cookie|location\.|history\.|sendBeacon/);
  assert.equal(src.match(/fetch\(/g).length, 1);
  assert.match(src, /fetch\('\/api\/admin\/fish-brain\/week', \{method: 'POST', credentials: 'same-origin', cache: 'no-store'/);
  assert.doesNotMatch(src, /\/api\/admin\/fish-brain\/week\?/);
});

test('wave 2 wk: a date the local surf check does not reach yet is no forecast yet, not ruled out; the week never gives one date\'s reason for all', () => {
  const [d1, d2, d3] = later;
  const shore = {...SHORE, surf_limit_ft: 50};   // no offshore head-on veto: the surf check decides
  const hoursOn = d => WEEK.dates.find(x => x.date === d).points[Object.keys(WEEK.dates.find(x => x.date === d).points)[0]].hours.map(h => h.t);
  // Test-only check: every hour of d1 at 60 ft, ending with d1's last hour.
  const check = (over = {}) => ({'cayucos-beach': {source: 'test surf check', issued_at: WEEK.issued_at, hours: hoursOn(d1).map(t => ({t, max_ft: 60})), through: hoursOn(d1).at(-1), ...over}});
  const r = wk.weekWindow(shore, [d1, d2, d3], inputs({local_surf: check()}));
  const by = Object.fromEntries(r.days.map(d => [d.date, d]));
  assert.deepEqual([by[d1].state, by[d1].decision], ['call', 'skip']);
  assert.match(by[d1].why, /the local surf check reaches 60 ft, above your 50 ft limit/);
  for (const d of [d2, d3]) {
    assert.deepEqual([by[d].state, by[d].decision], ['no-forecast', 'no-call'], d);
    assert.match(by[d].why, /^no forecast yet for your free time: the local surf check in force ends before your free time: not issued for it yet/);
  }
  assert.equal(r.headline, `No forecast yet for your free time on ${d2}, ${d3} (unknown, not ruled out); no compatible window on your other free days: the local surf check reaches 60 ft, above your 50 ft limit.`);
  // A check whose end is unknown (no `through`) fails closed as before: a missing check, cannot recommend, ruled out.
  const blind = wk.weekWindow(shore, [d1, d2], inputs({local_surf: check({through: undefined})}));
  assert.deepEqual(blind.days.filter(d => d.state !== 'not-free').map(d => d.decision), ['skip', 'cannot-recommend']);
  assert.match(blind.days.find(d => d.date === d2).why, /the local surf check does not cover your whole free time/);
  assert.match(blind.headline, /^No compatible window in your free time this week: the reasons differ by date \(see each day\)\.$/);
  // A known blocker stays cannot-recommend whatever the check reaches: no surfperch rule here, so d2 is ruled out, not unknown.
  const shut = wk.weekWindow(shore, [d2], inputs({local_surf: check(), rules: OPEN.filter(x => x.species !== 'surfperch')}));
  const s2 = shut.days.find(d => d.date === d2);
  assert.deepEqual([s2.state, s2.decision, s2.result.search?.uncovered], ['call', 'cannot-recommend', undefined]);
  assert.match(s2.why, /surfperch rule/);
  // A window the check reaches only in part is still a missing check (cannot recommend); the windows past its end make the
  // date partly unknown, and the week says so instead of ruling the date out.
  const nine = hoursOn(d2).find(t => t.slice(11, 13) === '09');
  const edge = check({hours: [...check()['cayucos-beach'].hours, ...hoursOn(d2).filter(t => t <= nine).map(t => ({t, max_ft: 60}))], through: nine});
  const e = wk.weekWindow({...shore, available: {start: '06:00', end: '12:00'}, fish_min: 60}, [d2], inputs({local_surf: edge}));
  const e2 = e.days.find(d => d.date === d2);
  assert.equal(e2.decision, 'cannot-recommend');
  assert.ok(e2.result.search.uncovered > 0, JSON.stringify(e2.result.search));
  assert.match(e2.why, / \(the checks issued so far do not reach part of your free time on this date: the rest of your free time is unknown\)$/);
  assert.match(e.headline, new RegExp(`^The forecast covers only part of your free time on ${d2} \\(the rest is unknown, not ruled out\\)`));
});

test('wave 2 wk: one reason shared by every ruled-out date is named; different ones are left to each day, and the reasons carry their date', () => {
  const [d1, d2, d3] = later;
  const fake = why => req => ({decision: 'skip', reasons: [why(req.date)], instruction: '', window: null, search: {checked: 1, cap: 10, complete: true}, data: null});
  const same = wk.weekWindow(SKIFF, [d1, d2, d3], inputs(), {}, fake(() => 'gusts reach 30 kt'));
  assert.equal(same.headline, 'No compatible window in your free time this week: gusts reach 30 kt.');
  assert.deepEqual(same.reasons, [`${d1}: gusts reach 30 kt`]);
  const differ = wk.weekWindow(SKIFF, [d1, d2, d3], inputs(), {}, fake(d => d === d1 ? 'an NWS Small Craft Advisory covers this coast' : 'gusts reach 30 kt'));
  assert.equal(differ.headline, 'No compatible window in your free time this week: the reasons differ by date (see each day).');
  assert.doesNotMatch(differ.headline, /Small Craft Advisory/);
  assert.deepEqual(differ.reasons, [`${d1}: an NWS Small Craft Advisory covers this coast`]);
  assert.deepEqual(differ.days.filter(d => d.state === 'call').map(d => d.why), ['an NWS Small Craft Advisory covers this coast', 'gusts reach 30 kt', 'gusts reach 30 kt']);
});

test('wave 2 wk: a pier date the NWS surf zone forecast does not reach yet is no forecast yet', () => {
  const [d1, d2] = later;
  const pier = {mode: 'pier', place: 'pismo-beach-pier', available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], max_gust_kt: 99, surf_limit_ft: 50};
  const day1 = WEEK.dates.find(x => x.date === d1).points, hours = Object.values(day1)[0].hours.map(h => h.t);
  const srf = {'pismo-beach-pier': {source: 'test surf zone forecast', issued_at: WEEK.issued_at, hours: hours.map(t => ({t, max_ft: 1})), headlines: [], through: hours.at(-1)}};
  const r = wk.weekWindow(pier, [d1, d2], inputs({local_surf: srf}));
  const on = d => r.days.find(x => x.date === d);
  assert.notEqual(on(d1).state, 'no-forecast', on(d1).why);
  assert.deepEqual([on(d2).state, on(d2).decision], ['no-forecast', 'no-call'], on(d2).why);
  assert.match(on(d2).why, /the NWS surf zone forecast in force ends before your free time: not issued for it yet/);
  // Without its end the same forecast is a missing check on d2, as before.
  const {through: _t, ...blind} = srf['pismo-beach-pier'];
  const b = wk.weekWindow(pier, [d2], inputs({local_surf: {'pismo-beach-pier': blind}})).days.find(x => x.date === d2);
  assert.deepEqual([b.state, b.decision], ['call', 'cannot-recommend'], b.why);
});
