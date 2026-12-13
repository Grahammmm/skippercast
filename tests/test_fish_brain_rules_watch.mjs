// Fish Brain wave 2 rw (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice rw): an in-season rule change CDFW posts
// after the pinned page text stops every go. Contracts: (1) the pin is the In-season changes page text G approved on
// 2026-12-09 (jurisdictions review record), and the served day and week carry the daily feed's watch (a re-freeze from a
// feed without it fails here); (2) the day freeze keeps the feed's rules-inseason watch as published (a feed without it
// freezes status 'missing'), never moving the as-of, and the week carries it; (3) rulesWatchOf fails closed: no watch on
// a day as of RULES_WATCH_FROM or later, a missing or failed check, another text reading, no retrieval, a retrieval after
// a given replay time or the served time, a check older than its limit at that time or a changed text is never ok; (4) on
// shore, launch and pier a watch that is not ok (also: the freezer's output for a feed without the source, a check gone
// stale by the served time) turns a go into cannot-recommend naming the page, a skip stays the same skip, and a same-text
// watch changes nothing but the Details line; a day frozen before it (the pinned 12-10 day) is not wired; (5) the spot
// and week cards read the watch as of the time they are served, and a week go stops once the check is stale or the feed
// had no source; (6) the admin card shows the line in Details. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const {replay1210, pinReplay, rulesWatched} = await import('./_fish_brain_replay.mjs');
await pinReplay();
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const SERVED = read('../catalog/advisor/fish-brain-day.json');
const SERVED_WEEK = read('../catalog/advisor/fish-brain-week.json');
const REVIEW = read('../jurisdictions/reviews/2026-12-09-california-southern-map-regions.json');
const DAY = replay1210().day, SURF = replay1210().surf;
const {evaluateSpot, rulesWatchFor} = await import('../server/advisor/fish-brain-spot.ts');
const {RULES_PAGE, RULES_WATCH_FROM, rulesWatchOf, rulesWatchAt} = await import('../server/advisor/fish-brain-rules-watch.ts');
const {freezeDay, rulesPageOf, RULES_PAGE_SOURCE} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {freezeWeek} = await import('../scripts/advisor/freeze-fish-brain-week.mjs');
const {localSurfAt} = await import('../server/advisor/fish-brain-surf.ts');
const {fishBrainSpotCard} = await import('../server/advisor/fish-brain-spot-card.ts');
const {useReplay, dayOf, weekWindow, fishBrainWeekCard} = await import('../server/advisor/fish-brain-week.ts');

const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
const HOUR = 3_600_000;
/** A frozen watch like the served day's, retrieved at `at`. */
const watch = (over = {}, at = DAY.as_of) => ({id: 'rules-inseason', name: 'CDFW in-season changes', url: RULES_PAGE.url, status: 'ok', checked_at: at,
  retrieved_at: at, max_age_hours: 36, normalization: 'text-and-links-v4', content_sha256: RULES_PAGE.content_sha256, ...over});
const CHANGED = 'f'.repeat(64);

test('wave 2 rw: the pin is the page text G approved on 2026-12-09; the served day and week carry the feed\'s watch', () => {
  const approved = REVIEW.sources[RULES_PAGE.id];
  assert.deepEqual([approved.decision, approved.content_sha256], ['approve', RULES_PAGE.content_sha256]);
  assert.match(approved.note, /G decision 2026-12-09/);
  assert.equal(RULES_PAGE.url, 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason');
  for (const [name, w] of [['day', SERVED.rules_watch], ['week', SERVED_WEEK.rules_watch]]) {
    assert.ok(w && w.id === RULES_PAGE.id && w.url === RULES_PAGE.url, `the served ${name} is wired`);
  }
  assert.deepEqual(SERVED_WEEK.rules_watch, SERVED.rules_watch, 'one feed, one watch');
  assert.deepEqual(dayOf(SERVED_WEEK, SERVED_WEEK.dates[0].date).rules_watch, SERVED.rules_watch, 'every week date\'s answers read it');
  assert.equal('rules_watch' in DAY, false, 'the pinned 12-10 day predates it: not wired');
});

/** The two published feeds for the pinned day (as test_fish_brain_buoys.mjs), with `page` as the rules-inseason source. */
function feedsOf(day, page = null) {
  const pts = Object.entries(day.points), at = day.as_of;
  const waves = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)}}));
  const winds = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wind_speed_10m: p.hours.map(h => h.wind_kt),
    wind_gusts_10m: p.hours.map(h => h.gust_kt), wind_direction_10m: p.hours.map(h => h.wind_from)}}));
  const runs = s => ({last_run_initialisation_time: Date.parse(s) / 1000});
  const intel = {region_id: day.region_id, generated_at: at, forecast: {requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]),
    models: {gfs_global: {meta: runs(day.models.wind.run), data: winds}, ncep_gfswave016: {meta: runs(day.models.waves.run), data: waves}}}};
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const far = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [far]}}}, ...(page ? {[RULES_PAGE_SOURCE]: page} : {})}};
  return {intelText: JSON.stringify(intel), dailyText: JSON.stringify(daily), date: day.date};
}
const feedPage = (over = {}) => ({id: 'rules-inseason', name: 'CDFW in-season changes', kind: 'page-watch', url: RULES_PAGE.url, checked_at: DAY.as_of,
  max_age_hours: 36, status: 'ok', data: {content_sha256: RULES_PAGE.content_sha256, interpretation: 'manual review required', normalization: 'text-and-links-v4',
    permission_to_fish: null}, last_success_at: DAY.as_of, data_retrieved_at: DAY.as_of, changed_since_previous: false, ...over});

/** The freezer's watch for a daily feed without the rules-inseason source. */
const MISSING = {id: 'rules-inseason', name: null, url: null, status: 'missing', checked_at: null, retrieved_at: null, max_age_hours: 36,
  normalization: null, content_sha256: null};

test('wave 2 rw: the day freeze keeps the feed\'s watch as published (none: status missing); its retrieval never moves the as-of; the week carries it', () => {
  assert.deepEqual(rulesPageOf(JSON.parse(feedsOf(DAY, feedPage()).dailyText)), watch());
  assert.deepEqual(rulesWatched({as_of: DAY.as_of}).rules_watch, watch(), 'the other tests\' helper gives what the freezer reads from a feed');
  assert.deepEqual(rulesPageOf({sources: {[RULES_PAGE_SOURCE]: feedPage({status: 'failed', data: {}, data_retrieved_at: 'x'})}}),
    watch({status: 'failed', normalization: null, content_sha256: null, retrieved_at: null}), 'a failed check is kept as such');
  assert.deepEqual(rulesPageOf({sources: {}}), MISSING);
  assert.deepEqual(rulesPageOf({}), MISSING);
  const wet = freezeDay(feedsOf(DAY, feedPage())), dry = freezeDay(feedsOf(DAY));
  assert.deepEqual(wet.rules_watch, watch());
  assert.deepEqual(dry.rules_watch, MISSING, 'a feed without the watch freezes a missing one, never none');
  assert.match(wet.method, / Rules watch: rules_watch is the daily feed's watch of CDFW's In-season changes page \(rules-inseason: .* its retrieval never moves as_of\.$/);
  assert.doesNotMatch(dry.method, /Rules watch/, 'the method names no watch the feed did not carry');
  const strip = d => ({...d, method: '', rules_watch: undefined, sources: {...d.sources, daily: {...d.sources.daily, sha256: ''}}});
  assert.deepEqual(strip(wet), strip(dry), 'the watch (and the input it came in) is the only difference');
  const later = iso(Date.parse(DAY.as_of) + HOUR);
  assert.equal(freezeDay(feedsOf(DAY, feedPage({data_retrieved_at: later}))).as_of, dry.as_of, 'a later retrieval never moves the as-of');
  const f = feedsOf(DAY, feedPage()), week = freezeWeek({intelText: f.intelText, dailyText: f.dailyText});
  assert.deepEqual(week.rules_watch, watch());
  assert.match(week.method, / Rules watch: rules_watch is the daily feed's watch of CDFW's In-season changes page, as in freezeDay\./);
  const d = feedsOf(DAY), dryWeek = freezeWeek({intelText: d.intelText, dailyText: d.dailyText});
  assert.deepEqual(dryWeek.rules_watch, MISSING);
  assert.doesNotMatch(dryWeek.method, /Rules watch/);
  assert.deepEqual(dayOf(dryWeek, dryWeek.dates.find(x => x.points).date).rules_watch, MISSING, 'every week date reads the missing watch');
});

test('wave 2 rw: rulesWatchOf is ok only for the pinned text, checked in time; everything else names the page', () => {
  const at = DAY.as_of, D = {as_of: at, issued_at: DAY.issued_at}, read = `: read ${RULES_PAGE.url} before you fish`;
  assert.equal(rulesWatchOf(undefined, D), undefined, 'a day frozen before it: not wired');
  assert.equal(rulesWatchOf(undefined, {issued_at: DAY.issued_at}), undefined, 'nor one with only an issue time before it');
  assert.deepEqual(rulesWatchOf(watch(), D), {ok: true, line: `CDFW In-season changes page: same text as on 2026-12-09 (checked ${at})`});
  const no = (w, why, day = D, when = {}) => assert.deepEqual(rulesWatchOf(w, day, when), {ok: false, line: `the CDFW In-season changes page ${why}${read}`}, why);
  // Explicit compatibility only for days as of before the first day frozen with the watch: a later day without one cannot go.
  no(undefined, 'was not checked with this forecast day', {as_of: RULES_WATCH_FROM, issued_at: DAY.issued_at});
  no(undefined, 'was not checked with this forecast day', {issued_at: RULES_WATCH_FROM});
  no(undefined, 'was not checked with this forecast day', {as_of: 'not a time', issued_at: DAY.issued_at});
  assert.equal(rulesWatchOf(undefined, {as_of: iso(Date.parse(RULES_WATCH_FROM) - 1000), issued_at: DAY.issued_at}), undefined);
  no(null, 'was not checked with this forecast day');
  no(watch({id: 'rules-central'}), 'was not checked with this forecast day');
  no(MISSING, 'was not watched by this forecast day\'s feed');
  no(watch({status: 'failed'}), 'check did not succeed (failed)');
  no(watch({content_sha256: null}), 'check did not succeed (ok)');
  no(watch({normalization: 'text-and-links-v3'}), 'was read as text-and-links-v3 text, not as the text-and-links-v4 text pinned');
  no(watch({retrieved_at: null}), 'check has no retrieval time');
  no(watch({content_sha256: CHANGED}), 'has changed since its text of 2026-12-09, and the rules here may not carry the change');
  const old = iso(Date.parse(at) - 36 * HOUR - 1000);
  no(watch({}, old), `was last checked ${old}, more than 36 h before this forecast's time`);
  assert.equal(rulesWatchOf(watch({}, iso(Date.parse(at) - 36 * HOUR)), D).ok, true, 'exactly 36 h old still counts');
  no(watch({max_age_hours: 2}, iso(Date.parse(at) - 3 * HOUR)), `was last checked ${iso(Date.parse(at) - 3 * HOUR)}, more than 2 h before this forecast's time`);
  const after = watch({}, iso(Date.parse(at) + 3000));
  assert.equal(rulesWatchAt(after, at), after.retrieved_at, 'without a clock it is read as of its retrieval, 3 s after the as-of');
  assert.equal(rulesWatchOf(after, D).ok, true);
  no(after, 'was not checked by this replay\'s time', D, {replay: at});
  assert.equal(rulesWatchOf(watch(), D, {replay: at}).ok, true, 'retrieved exactly at a given replay time: read');
  assert.equal(rulesWatchAt(watch({}, iso(Date.parse(at) - 3000)), at), at, 'an earlier retrieval: read as of the as-of');
  // Served: as of the card's clock. A frozen day served later stops going once its check is older than the limit.
  const served = ms => ({served: iso(Date.parse(at) + ms)});
  assert.equal(rulesWatchOf(watch(), D, served(36 * HOUR)).ok, true, 'served 36 h after the check: still read');
  no(watch(), `was last checked ${at}, more than 36 h before the time of this answer`, D, served(36 * HOUR + 1000));
  no(watch(), `was last checked ${at}, more than 36 h before the time of this answer`, D, served(9 * 24 * HOUR));
  no(watch({max_age_hours: 2}), `was last checked ${at}, more than 2 h before the time of this answer`, D, served(3 * HOUR));
  no(after, 'was not checked by the time of this answer', D, served(0));
  assert.equal(rulesWatchOf(after, D, served(3000)).ok, true, 'served at its retrieval: read');
  // A given replay time wins over the clock (historical replays keep their own time).
  assert.equal(rulesWatchOf(watch(), D, {replay: at, ...served(9 * 24 * HOUR)}).ok, true);
  no(after, 'was not checked by this replay\'s time', D, {replay: at, ...served(HOUR)});
});

// The evaluator on the pinned day, as tests/test_fish_brain_spot.mjs and tests/test_fish_brain_pier.mjs set up a go.
const OPEN = [{species: 'rockfish', checked: '2026-11-30'}, {species: 'lingcod', checked: '2026-11-30'}, {species: 'surfperch', checked: '2026-11-30'}];
const ENTRANCE = {'port-san-luis-launch': {source: 'test entrance review', reviewed_at: DAY.issued_at, applies: true, date: DAY.date, status: 'clear', hours: {start: '05:00', end: '17:00'}}};
const surfCheck = max_ft => ({'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft}))}});
const SHORE = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
const SKIFF = {mode: 'boat', launch: 'port-san-luis-launch', date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1, max_gust_kt: 10, max_wave_ft: 8};
const PIER_DAY = {...DAY, as_of: '2026-12-09T01:00:00Z'}, SURF_AT = localSurfAt(SURF, INDEX, PIER_DAY.as_of);
const PIER = {mode: 'pier', place: 'cayucos-pier', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], max_gust_kt: 40, surf_limit_ft: 3};
const calmPier = {'cayucos-pier': {...SURF_AT['cayucos-pier'], hours: SURF_AT['cayucos-pier'].hours.map(h => ({...h, max_ft: 2})), headlines: []}};
const CASES = [
  ['shore', SHORE, w => ({index: INDEX, day: {...DAY, ...w}, rules: OPEN, local_surf: surfCheck(2)})],
  ['launch', SKIFF, w => ({index: INDEX, day: {...DAY, ...w}, rules: OPEN, entrance: ENTRANCE})],
  ['pier', PIER, w => ({index: INDEX, day: {...PIER_DAY, ...w}, rules: OPEN, local_surf: calmPier})],
];
const noLine = r => ({...r, data: {...r.data, rules_watch: undefined}});

test('wave 2 rw: on shore, launch and pier a watch that is not ok turns a go into cannot-recommend; same text changes only Details', () => {
  for (const [kind, req, inp] of CASES) {
    const base = evaluateSpot(req, inp({}));
    assert.equal(base.decision, 'go', `${kind}: ${base.reasons.join(' | ')}`);
    assert.equal('rules_watch' in base.data, false, `${kind}: not wired without a watch`);
    const asOf = inp({}).day.as_of, same = evaluateSpot(req, inp({rules_watch: watch({}, asOf)}));
    assert.equal(same.data.rules_watch, `CDFW In-season changes page: same text as on 2026-12-09 (checked ${asOf})`);
    assert.deepEqual(noLine(same), noLine(base), `${kind}: the same text changes nothing but the line`);
    // The freezer's own output for a feed whose page text changed (the same reader path the served day takes).
    const produced = rulesPageOf({sources: {[RULES_PAGE_SOURCE]: feedPage({data: {...feedPage().data, content_sha256: CHANGED}, data_retrieved_at: asOf})}});
    for (const frozen of [produced, null, watch({status: 'failed'}, asOf), rulesPageOf({sources: {}})]) {
      const r = evaluateSpot(req, inp({rules_watch: frozen}));
      assert.equal(r.decision, 'cannot-recommend', `${kind} ${JSON.stringify(frozen)}`);
      assert.match(r.reasons[0], /^the CDFW In-season changes page .*: read https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Inseason before you fish$/);
      assert.equal(r.data.rules_watch, r.reasons[0]);
      assert.deepEqual([r.window, r.where, r.trip], [null, null, null], `${kind}: no time, place or trip offered`);
      assert.match(r.instruction, /^Cannot recommend .*: the CDFW In-season changes page /);
    }
    // A replay time before the watch's retrieval: not read by then, so no go.
    const late = evaluateSpot(req, {...inp({rules_watch: watch({}, iso(Date.parse(asOf) + 60_000))}), as_of: asOf});
    assert.match(late.reasons[0], /was not checked by this replay's time/, kind);
    // Served (the cards pass their clock): the same frozen day goes while the check is within 36 h, never after.
    const servedAt = ms => evaluateSpot(req, {...inp({rules_watch: watch({}, asOf)}), served_at: iso(Date.parse(asOf) + ms)});
    assert.deepEqual(noLine(servedAt(36 * HOUR)), noLine(base), `${kind}: served within the limit, unchanged`);
    for (const ms of [36 * HOUR + 1000, 5 * 24 * HOUR]) {
      const stale = servedAt(ms);
      assert.equal(stale.decision, 'cannot-recommend', `${kind} served +${ms} ms`);
      assert.equal(stale.reasons[0], `the CDFW In-season changes page was last checked ${asOf}, more than 36 h before the time of this answer: read ${RULES_PAGE.url} before you fish`);
      assert.deepEqual([stale.window, stale.where, stale.trip], [null, null, null]);
    }
    // A day as of RULES_WATCH_FROM or later that carries no watch cannot go (only older days are read without the gate).
    const plain = inp({}), unwatched = rulesWatchFor({...plain, day: {...plain.day, as_of: RULES_WATCH_FROM}});
    assert.equal(unwatched.ok, false, kind);
    assert.match(unwatched.line, /^the CDFW In-season changes page was not checked with this forecast day: read /);
    assert.equal(rulesWatchFor(plain), undefined, `${kind}: the pinned day is older: not wired`);
  }
});

test('wave 2 rw: a skip stays the same skip with any watch', () => {
  const skip = w => evaluateSpot(SHORE, {index: INDEX, day: {...DAY, ...w}, rules: OPEN, local_surf: surfCheck(4)});
  const base = skip({});
  assert.equal(base.decision, 'skip');
  for (const w of [watch({content_sha256: CHANGED}), null, watch()]) assert.deepEqual(noLine(skip({rules_watch: w})), noLine(base), JSON.stringify(w));
  const windy = evaluateSpot({...SKIFF, max_gust_kt: 2}, {index: INDEX, day: {...DAY, rules_watch: null}, rules: OPEN, entrance: ENTRANCE});
  assert.equal(windy.decision, 'skip', 'a launch over the angler\'s gust limit still says skip, not the page');
  assert.doesNotMatch(windy.reasons.join(' '), /In-season changes/);
});

test('wave 2 rw: the spot and week cards read the watch as of the time they are served; a week go stops once it is stale or missing', async () => {
  const r = replay1210(), dayAt = r.day.as_of, weekAt = r.week.as_of;
  const ok = at => `CDFW In-season changes page: same text as on 2026-12-09 (checked ${at})`;
  const stale = at => `the CDFW In-season changes page was last checked ${at}, more than 36 h before the time of this answer: read ${RULES_PAGE.url} before you fish`;
  useReplay({...r, day: {...r.day, rules_watch: watch({}, dayAt)}, week: {...r.week, rules_watch: watch({}, weekAt)}});
  try {
    const spot = async ms => (await fishBrainSpotCard(null, Date.parse(dayAt) + ms, 'cayucos-beach')).answers.map(a => a.result.data.rules_watch);
    assert.deepEqual(await spot(HOUR), [ok(dayAt)]);
    assert.deepEqual(await spot(36 * HOUR), [ok(dayAt)]);
    assert.deepEqual(await spot(36 * HOUR + 1000), [stale(dayAt)], 'the same frozen day, served later: the check is stale');
    const trial = await fishBrainSpotCard(null, Date.parse(dayAt) + 3 * 24 * HOUR);
    assert.ok(trial.answers.length > 1 && trial.answers.every(a => a.result.data.rules_watch === stale(dayAt)), 'every preset answer');
    const week = async ms => {
      const c = await fishBrainWeekCard(null, Date.parse(weekAt) + ms, {region: r.week.region_id, preset: 'psl-skiff', days: null, start: null, end: null, too_far: {}});
      const lines = c.days.filter(d => d.result).map(d => d.result.data.rules_watch);
      assert.ok(lines.length > 1, 'several dates evaluated');
      return [...new Set(lines)];
    };
    assert.deepEqual(await week(HOUR), [ok(weekAt)]);
    assert.deepEqual(await week(36 * HOUR + 1000), [stale(weekAt)], 'every week date reads it as of the served time');
  } finally { useReplay(replay1210()); }
  // A week go (a beach with a calm test surf check, as tests/test_fish_brain_week.mjs) and the same week served stale or
  // frozen from a feed without the source.
  const surf = {'cayucos-beach': {source: 'test local surf check', issued_at: r.week.issued_at,
    hours: r.week.dates.flatMap(d => d.points ? d.points.central.hours.map(h => ({t: h.t, max_ft: 1})) : [])}};
  const beach = {mode: 'shore', place: 'cayucos-beach', available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
  const run = (w, ms) => weekWindow(beach, null, {week: {...r.week, rules_watch: w}, index: INDEX, rules: OPEN, local_surf: surf, served_at: iso(Date.parse(weekAt) + ms)});
  const go = run(watch({}, weekAt), HOUR);
  assert.equal(go.best?.result.decision, 'go', go.headline);
  for (const [why, w, ms] of [['stale', watch({}, weekAt), 36 * HOUR + 1000], ['missing', MISSING, HOUR], ['changed', watch({content_sha256: CHANGED}, weekAt), HOUR]]) {
    const no = run(w, ms);
    assert.equal(no.best, null, `${why}: ${no.headline}`);
    const calls = no.days.filter(d => d.result);
    assert.ok(calls.length && calls.every(d => d.decision !== 'go'), why);
    const was = go.days.filter(d => d.decision === 'go').map(d => d.date);
    assert.ok(was.length && was.every(date => no.days.find(d => d.date === date).decision === 'cannot-recommend'), `${why}: each go date becomes cannot-recommend`);
    assert.ok(calls.every(d => /^the CDFW In-season changes page /.test(d.result.data.rules_watch)), why);
  }
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-rw-')), 'ask.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {AnswerCard} from './web/admin/fish-brain-ask.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;|’/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('wave 2 rw: the admin card names the watch in Details; a day without one shows nothing', async () => {
  const m = await loadUi(), NOW = Date.parse('2026-12-10T16:00:00Z');
  const details = async () => { const html = m.render(m.h(m.AnswerCard, {answer: (await fishBrainSpotCard(null, NOW, 'cayucos-beach')).answers[0], day: DAY.date}));
    return text(html.slice(html.indexOf('<details'))); };
  assert.doesNotMatch(await details(), /CDFW in-season changes/);
  const r = replay1210();
  // Served 2026-12-10 16:00Z: a check retrieved 6 h before is current, so the line is the changed text's.
  useReplay({...r, day: {...r.day, rules_watch: watch({content_sha256: CHANGED}, '2026-12-10T10:00:00Z')}});
  try {
    assert.match(await details(), /CDFW in-season changes the CDFW In-season changes page has changed since its text of 2026-12-09, and the rules here may not carry the change: read https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Inseason before you fish/);
  } finally { useReplay(replay1210()); }
});
