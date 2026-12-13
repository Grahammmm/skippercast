// Fish Brain wave 2 gw (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice gw): a groundfish season, depth or
// in-season change CDFW posts on its Groundfish Summary page after the pinned text stops every groundfish go, and only
// those. Contracts: (1) the pin is the page text G approved (2026-11-14, again 2026-12-09), the served day and week carry
// the feed's rules-groundfish watch, and GROUNDFISH_SPECIES is exactly the Fish Brain rules keys ocean-rules.json lists as
// groundfish; (2) the day freeze keeps the feed's watch as published (none: status 'missing'), never moving the as-of,
// and the week carries it; (3) groundfishWatchOf reads nothing for an answer with no groundfish and otherwise fails
// closed as rulesWatchOf does, against its own pin and start; (4) on shore, launch and pier a groundfish go turns into
// cannot-recommend naming the page when the watch is not ok (also the freezer's output for a changed page or a feed
// without it), a non-groundfish answer is untouched by any groundfish watch, the In-season changes page line comes first
// when both fail, and a skip stays the same skip; (5) the cards read it as of the time they are served; (6) the admin card
// shows the line in Details on a groundfish answer only. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

const {replay1210, pinReplay} = await import('./_fish_brain_replay.mjs');
await pinReplay();
const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const SERVED = read('../catalog/advisor/fish-brain-day.json');
const SERVED_WEEK = read('../catalog/advisor/fish-brain-week.json');
const OCEAN = read('../catalog/advisor/ocean-rules.json');
const REVIEWS = ['2026-11-14-california-central', '2026-12-09-california-southern-map-regions'].map(n => read(`../jurisdictions/reviews/${n}.json`));
const DAY = replay1210().day;
const {evaluateSpot, groundfishWatchFor} = await import('../server/advisor/fish-brain-spot.ts');
const {GROUNDFISH_PAGE, GROUNDFISH_SPECIES, GROUNDFISH_WATCH_FROM, RULES_PAGE, groundfishWatchOf} = await import('../server/advisor/fish-brain-rules-watch.ts');
const {freezeDay, rulesPageOf, GROUNDFISH_PAGE_SOURCE, RULES_PAGE_SOURCE} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {freezeWeek} = await import('../scripts/advisor/freeze-fish-brain-week.mjs');
const {localSurfAt} = await import('../server/advisor/fish-brain-surf.ts');
const {fishBrainSpotCard, SHORE_FISH, SPOT_PRESETS} = await import('../server/advisor/fish-brain-spot-card.ts');
const {useReplay, dayOf, fishBrainWeekCard} = await import('../server/advisor/fish-brain-week.ts');

const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
const HOUR = 3_600_000;
const CHANGED = 'f'.repeat(64);
/** A frozen groundfish watch like the served day's, retrieved at `at`; `inseason` the same for the In-season page. */
const gw = (over = {}, at = DAY.as_of) => ({id: 'rules-groundfish', name: 'CDFW groundfish', url: GROUNDFISH_PAGE.url, status: 'ok', checked_at: at,
  retrieved_at: at, max_age_hours: 36, normalization: 'text-and-links-v4', content_sha256: GROUNDFISH_PAGE.content_sha256, ...over});
const inseason = (over = {}, at = DAY.as_of) => ({id: 'rules-inseason', name: 'CDFW in-season changes', url: RULES_PAGE.url, status: 'ok', checked_at: at,
  retrieved_at: at, max_age_hours: 36, normalization: 'text-and-links-v4', content_sha256: RULES_PAGE.content_sha256, ...over});
const MISSING = {id: 'rules-groundfish', name: null, url: null, status: 'missing', checked_at: null, retrieved_at: null, max_age_hours: 36,
  normalization: null, content_sha256: null};
const read_ = `: read ${GROUNDFISH_PAGE.url} before you fish`;

test('wave 2 gw: the pin is the page text G approved; the served day and week carry the feed\'s watch; the groundfish keys are ocean-rules\' own', () => {
  for (const r of REVIEWS) {
    const a = r.sources[GROUNDFISH_PAGE.id];
    assert.deepEqual([a.decision, a.content_sha256], ['approve', GROUNDFISH_PAGE.content_sha256], r.jurisdiction_id ?? r.revision);
  }
  assert.match(REVIEWS[0].sources[GROUNDFISH_PAGE.id].note, /G approved all in chat 2026-11-14/);
  assert.equal(GROUNDFISH_PAGE.url, 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary');
  assert.equal(GROUNDFISH_PAGE_SOURCE, GROUNDFISH_PAGE.id);
  for (const [name, w] of [['day', SERVED.groundfish_watch], ['week', SERVED_WEEK.groundfish_watch]]) {
    assert.ok(w && w.id === GROUNDFISH_PAGE.id && w.url === GROUNDFISH_PAGE.url && w.status === 'ok', `the served ${name} is wired`);
  }
  assert.equal(SERVED.groundfish_watch.content_sha256, GROUNDFISH_PAGE.content_sha256, 'the served day reads the pinned text');
  assert.ok(Date.parse(SERVED.as_of) >= Date.parse(GROUNDFISH_WATCH_FROM), 'the served day is not older than the watch start');
  assert.deepEqual(SERVED_WEEK.groundfish_watch, SERVED.groundfish_watch, 'one feed, one watch');
  assert.deepEqual(dayOf(SERVED_WEEK, SERVED_WEEK.dates[0].date).groundfish_watch, SERVED.groundfish_watch);
  assert.equal('groundfish_watch' in DAY, false, 'the pinned 12-10 day predates it: not wired');
  const asked = new Set([...SHORE_FISH.flatMap(f => f.species), ...SPOT_PRESETS.flatMap(p => p.request.species)]);
  const groundfish = new Set(OCEAN.groups.groundfish);
  assert.deepEqual([...GROUNDFISH_SPECIES].sort(), [...asked].filter(s => groundfish.has(s)).sort(), 'every asked groundfish, and only those');
});

/** The two published feeds for the pinned day (as test_fish_brain_rules_watch.mjs), with these page-watch sources. */
function feedsOf(day, pages = {}) {
  const pts = Object.entries(day.points), at = day.as_of;
  const waves = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wave_height: p.hours.map(h => h.wave_ft)}}));
  const winds = pts.map(([, p]) => ({hourly: {time: p.hours.map(h => h.epoch), wind_speed_10m: p.hours.map(h => h.wind_kt),
    wind_gusts_10m: p.hours.map(h => h.gust_kt), wind_direction_10m: p.hours.map(h => h.wind_from)}}));
  const runs = s => ({last_run_initialisation_time: Date.parse(s) / 1000});
  const intel = {region_id: day.region_id, generated_at: at, forecast: {requested_points: pts.map(([name, p]) => [name, p.latitude, p.longitude]),
    models: {gfs_global: {meta: runs(day.models.wind.run), data: winds}, ncep_gfswave016: {meta: runs(day.models.waves.run), data: waves}}}};
  const alerts = Object.fromEntries(Object.keys(day.alerts).map(z => [`alerts-${z}`, {status: 'ok', data: {issued_at: at, alerts: []}}]));
  const far = {type: 'Feature', properties: {NAME: 'Test far area'}, geometry: {type: 'Polygon', coordinates: [[[-150, 10], [-150, 10.01], [-149.99, 10.01], [-150, 10]]]}};
  const daily = {generated_at: at, sources: {...alerts, 'mpa-boundaries': {status: 'ok', data: {checked_at: at, geojson: {features: [far]}}}, ...pages}};
  return {intelText: JSON.stringify(intel), dailyText: JSON.stringify(daily), date: day.date};
}
const feedPage = (over = {}) => ({id: 'rules-groundfish', name: 'CDFW groundfish', kind: 'page-watch', url: GROUNDFISH_PAGE.url, checked_at: DAY.as_of,
  max_age_hours: 36, status: 'ok', data: {content_sha256: GROUNDFISH_PAGE.content_sha256, interpretation: 'manual review required', normalization: 'text-and-links-v4',
    permission_to_fish: null}, last_success_at: DAY.as_of, data_retrieved_at: DAY.as_of, changed_since_previous: false, ...over});

test('wave 2 gw: the day freeze keeps the feed\'s groundfish watch as published (none: status missing); never moves the as-of; the week carries it', () => {
  assert.deepEqual(rulesPageOf(JSON.parse(feedsOf(DAY, {[GROUNDFISH_PAGE_SOURCE]: feedPage()}).dailyText), GROUNDFISH_PAGE_SOURCE), gw());
  assert.deepEqual(rulesPageOf({sources: {[GROUNDFISH_PAGE_SOURCE]: feedPage({status: 'failed', data: {}, data_retrieved_at: 'x'})}}, GROUNDFISH_PAGE_SOURCE),
    gw({status: 'failed', normalization: null, content_sha256: null, retrieved_at: null}), 'a failed check is kept as such');
  assert.deepEqual(rulesPageOf({sources: {}}, GROUNDFISH_PAGE_SOURCE), MISSING);
  assert.equal(rulesPageOf({sources: {[GROUNDFISH_PAGE_SOURCE]: feedPage()}}).id, RULES_PAGE_SOURCE, 'the default source is still the In-season page');
  const wet = freezeDay(feedsOf(DAY, {[GROUNDFISH_PAGE_SOURCE]: feedPage()})), dry = freezeDay(feedsOf(DAY));
  assert.deepEqual(wet.groundfish_watch, gw());
  assert.deepEqual(dry.groundfish_watch, MISSING, 'a feed without the watch freezes a missing one, never none');
  assert.equal(wet.rules_watch.status, 'missing', 'the groundfish page is not the In-season page');
  assert.match(wet.method, / Groundfish watch: groundfish_watch is the daily feed's watch of CDFW's Groundfish Summary page \(rules-groundfish\), .* its retrieval never moves as_of\.$/);
  assert.doesNotMatch(dry.method, /Groundfish watch/);
  const strip = d => ({...d, method: '', groundfish_watch: undefined, sources: {...d.sources, daily: {...d.sources.daily, sha256: ''}}});
  assert.deepEqual(strip(wet), strip(dry), 'the watch (and the input it came in) is the only difference');
  const later = iso(Date.parse(DAY.as_of) + HOUR);
  assert.equal(freezeDay(feedsOf(DAY, {[GROUNDFISH_PAGE_SOURCE]: feedPage({data_retrieved_at: later})})).as_of, dry.as_of, 'a later retrieval never moves the as-of');
  const f = feedsOf(DAY, {[GROUNDFISH_PAGE_SOURCE]: feedPage()}), week = freezeWeek({intelText: f.intelText, dailyText: f.dailyText});
  assert.deepEqual(week.groundfish_watch, gw());
  assert.match(week.method, / Groundfish watch: groundfish_watch is the daily feed's watch of CDFW's Groundfish Summary page, as in freezeDay\./);
  const d = feedsOf(DAY), dryWeek = freezeWeek({intelText: d.intelText, dailyText: d.dailyText});
  assert.deepEqual(dryWeek.groundfish_watch, MISSING);
  assert.doesNotMatch(dryWeek.method, /Groundfish watch/);
  assert.deepEqual(dayOf(dryWeek, dryWeek.dates.find(x => x.points).date).groundfish_watch, MISSING, 'every week date reads the missing watch');
});

test('wave 2 gw: groundfishWatchOf reads nothing without a groundfish; with one it is ok only for the pinned text, checked in time', () => {
  const at = DAY.as_of, D = {as_of: at, issued_at: DAY.issued_at}, ROCK = ['rockfish', 'lingcod'];
  for (const w of [gw(), gw({content_sha256: CHANGED}), null, MISSING]) {
    assert.equal(groundfishWatchOf(w, D, ['surfperch']), undefined, `surfperch: ${JSON.stringify(w)}`);
    assert.equal(groundfishWatchOf(w, {as_of: GROUNDFISH_WATCH_FROM, issued_at: at}, ['striped-bass', 'halibut']), undefined);
  }
  for (const s of GROUNDFISH_SPECIES) assert.equal(groundfishWatchOf(gw({content_sha256: CHANGED}), D, [s])?.ok, false, s);
  assert.equal(groundfishWatchOf(gw({content_sha256: CHANGED}), D, ['surfperch', 'cabezon'])?.ok, false, 'one groundfish is enough');
  assert.deepEqual(groundfishWatchOf(gw(), D, ROCK), {ok: true, line: `CDFW Groundfish Summary page: same text as on 2026-11-14 (checked ${at})`});
  const no = (w, why, day = D, when = {}) => assert.deepEqual(groundfishWatchOf(w, day, ROCK, when), {ok: false, line: `the CDFW Groundfish Summary page ${why}${read_}`}, why);
  assert.equal(groundfishWatchOf(undefined, D, ROCK), undefined, 'a day frozen before it: not wired');
  assert.equal(groundfishWatchOf(undefined, {as_of: iso(Date.parse(GROUNDFISH_WATCH_FROM) - 1000), issued_at: at}, ROCK), undefined);
  no(undefined, 'was not checked with this forecast day', {as_of: GROUNDFISH_WATCH_FROM, issued_at: at});
  no(undefined, 'was not checked with this forecast day', {issued_at: GROUNDFISH_WATCH_FROM});
  no(null, 'was not checked with this forecast day');
  no(inseason(), 'was not checked with this forecast day');
  no(MISSING, 'was not watched by this forecast day\'s feed');
  no(gw({status: 'failed'}), 'check did not succeed (failed)');
  no(gw({normalization: 'text-and-links-v3'}), 'was read as text-and-links-v3 text, not as the text-and-links-v4 text pinned');
  no(gw({retrieved_at: null}), 'check has no retrieval time');
  no(gw({content_sha256: RULES_PAGE.content_sha256}), 'has changed since its text of 2026-11-14, and the rules here may not carry the change');
  no(gw({content_sha256: CHANGED}), 'has changed since its text of 2026-11-14, and the rules here may not carry the change');
  const old = iso(Date.parse(at) - 36 * HOUR - 1000);
  no(gw({}, old), `was last checked ${old}, more than 36 h before this forecast's time`);
  assert.equal(groundfishWatchOf(gw({}, iso(Date.parse(at) - 36 * HOUR)), D, ROCK).ok, true, 'exactly 36 h old still counts');
  no(gw({}, iso(Date.parse(at) + 3000)), 'was not checked by this replay\'s time', D, {replay: at});
  assert.equal(groundfishWatchOf(gw(), D, ROCK, {served: iso(Date.parse(at) + 36 * HOUR)}).ok, true, 'served 36 h after the check: still read');
  no(gw(), `was last checked ${at}, more than 36 h before the time of this answer`, D, {served: iso(Date.parse(at) + 36 * HOUR + 1000)});
  assert.equal(groundfishWatchOf(gw(), D, ROCK, {replay: at, served: iso(Date.parse(at) + 9 * 24 * HOUR)}).ok, true, 'a replay time wins over the clock');
});

// The evaluator on the pinned day, as tests/test_fish_brain_rules_watch.mjs sets up a go, asked for a groundfish.
const OPEN = ['rockfish', 'lingcod', 'surfperch', 'cabezon', 'leopard-shark'].map(species => ({species, checked: '2026-11-30'}));
const ENTRANCE = {'port-san-luis-launch': {source: 'test entrance review', reviewed_at: DAY.issued_at, applies: true, date: DAY.date, status: 'clear', hours: {start: '05:00', end: '17:00'}}};
const surfCheck = max_ft => ({'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft}))}});
const SHORE = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'leopard shark', species: ['leopard-shark'], surf_limit_ft: 3};
const SKIFF = {mode: 'boat', launch: 'port-san-luis-launch', date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1, max_gust_kt: 10, max_wave_ft: 8};
const PIER_DAY = {...DAY, as_of: '2026-12-09T01:00:00Z'}, SURF_AT = localSurfAt(replay1210().surf, INDEX, PIER_DAY.as_of);
const PIER = {mode: 'pier', place: 'cayucos-pier', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'cabezon', species: ['cabezon'], max_gust_kt: 40, surf_limit_ft: 3};
const calmPier = {'cayucos-pier': {...SURF_AT['cayucos-pier'], hours: SURF_AT['cayucos-pier'].hours.map(h => ({...h, max_ft: 2})), headlines: []}};
const CASES = [
  ['shore', SHORE, {...SHORE, target: 'surfperch', species: ['surfperch']}, w => ({index: INDEX, day: {...DAY, ...w}, rules: OPEN, local_surf: surfCheck(2)})],
  ['launch', SKIFF, null, w => ({index: INDEX, day: {...DAY, ...w}, rules: OPEN, entrance: ENTRANCE})],
  ['pier', PIER, {...PIER, target: 'surfperch', species: ['surfperch']}, w => ({index: INDEX, day: {...PIER_DAY, ...w}, rules: OPEN, local_surf: calmPier})],
];
const noLine = r => ({...r, data: {...r.data, groundfish_watch: undefined}});

test('wave 2 gw: a groundfish go stops on a watch that is not ok; same text changes only Details; other fish are untouched', () => {
  for (const [kind, req, other, inp] of CASES) {
    const base = evaluateSpot(req, inp({}));
    assert.equal(base.decision, 'go', `${kind}: ${base.reasons.join(' | ')}`);
    assert.equal('groundfish_watch' in base.data, false, `${kind}: not wired without a watch`);
    const asOf = inp({}).day.as_of, same = evaluateSpot(req, inp({groundfish_watch: gw({}, asOf)}));
    assert.equal(same.data.groundfish_watch, `CDFW Groundfish Summary page: same text as on 2026-11-14 (checked ${asOf})`);
    assert.deepEqual(noLine(same), noLine(base), `${kind}: the same text changes nothing but the line`);
    const produced = rulesPageOf({sources: {[GROUNDFISH_PAGE_SOURCE]: feedPage({data: {...feedPage().data, content_sha256: CHANGED}, data_retrieved_at: asOf})}}, GROUNDFISH_PAGE_SOURCE);
    for (const frozen of [produced, null, gw({status: 'failed'}, asOf), rulesPageOf({sources: {}}, GROUNDFISH_PAGE_SOURCE)]) {
      const r = evaluateSpot(req, inp({groundfish_watch: frozen}));
      assert.equal(r.decision, 'cannot-recommend', `${kind} ${JSON.stringify(frozen)}`);
      assert.match(r.reasons[0], /^the CDFW Groundfish Summary page .*: read https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Groundfish-Summary before you fish$/);
      assert.equal(r.data.groundfish_watch, r.reasons[0]);
      assert.deepEqual([r.window, r.where, r.trip], [null, null, null], `${kind}: no time, place or trip offered`);
      assert.match(r.instruction, /^Cannot recommend .*: the CDFW Groundfish Summary page /);
      // Both pages failing: the In-season changes page is named first.
      const both = evaluateSpot(req, inp({groundfish_watch: frozen, rules_watch: inseason({content_sha256: CHANGED}, asOf)}));
      assert.match(both.reasons[0], /^the CDFW In-season changes page has changed/, kind);
      assert.equal(both.data.groundfish_watch, r.data.groundfish_watch);
    }
    // Served (the cards pass their clock): the frozen day goes while the check is within 36 h, never after.
    const servedAt = ms => evaluateSpot(req, {...inp({groundfish_watch: gw({}, asOf)}), served_at: iso(Date.parse(asOf) + ms)});
    assert.deepEqual(noLine(servedAt(36 * HOUR)), noLine(base), `${kind}: served within the limit, unchanged`);
    const stale = servedAt(36 * HOUR + 1000);
    assert.equal(stale.decision, 'cannot-recommend', kind);
    assert.equal(stale.reasons[0], `the CDFW Groundfish Summary page was last checked ${asOf}, more than 36 h before the time of this answer${read_}`);
    // A day as of GROUNDFISH_WATCH_FROM or later without one cannot go; the pinned day is older and not wired.
    const plain = inp({});
    assert.equal(groundfishWatchFor({...plain, day: {...plain.day, as_of: GROUNDFISH_WATCH_FROM}}, req.species).ok, false, kind);
    assert.equal(groundfishWatchFor(plain, req.species), undefined, kind);
    // The same place for a fish that is not a groundfish: any groundfish watch changes nothing, and no line is shown.
    if (other) {
      const o = evaluateSpot(other, inp({}));
      assert.equal(o.decision, 'go', `${kind} ${other.target}: ${o.reasons.join(' | ')}`);
      for (const w of [gw({content_sha256: CHANGED}, asOf), null, MISSING, gw({}, asOf)]) {
        const r = evaluateSpot(other, inp({groundfish_watch: w}));
        assert.deepEqual(r, o, `${kind} ${other.target} ${JSON.stringify(w)}`);
        assert.equal('groundfish_watch' in r.data, false);
      }
    }
  }
});

test('wave 2 gw: a skip stays the same skip with any groundfish watch', () => {
  const skip = w => evaluateSpot(SHORE, {index: INDEX, day: {...DAY, ...w}, rules: OPEN, local_surf: surfCheck(4)});
  const base = skip({});
  assert.equal(base.decision, 'skip');
  for (const w of [gw({content_sha256: CHANGED}), null, gw()]) assert.deepEqual(noLine(skip({groundfish_watch: w})), noLine(base), JSON.stringify(w));
  const windy = evaluateSpot({...SKIFF, max_gust_kt: 2}, {index: INDEX, day: {...DAY, groundfish_watch: null}, rules: OPEN, entrance: ENTRANCE});
  assert.equal(windy.decision, 'skip');
  assert.doesNotMatch(windy.reasons.join(' '), /Groundfish Summary/);
});

test('wave 2 gw: the spot and week cards read the groundfish watch as of the time they are served, on groundfish answers only', async () => {
  const r = replay1210(), dayAt = r.day.as_of, weekAt = r.week.as_of;
  const ok = at => `CDFW Groundfish Summary page: same text as on 2026-11-14 (checked ${at})`;
  const stale = at => `the CDFW Groundfish Summary page was last checked ${at}, more than 36 h before the time of this answer${read_}`;
  useReplay({...r, day: {...r.day, groundfish_watch: gw({}, dayAt)}, week: {...r.week, groundfish_watch: gw({}, weekAt)}});
  try {
    const trial = async ms => Object.fromEntries((await fishBrainSpotCard(null, Date.parse(dayAt) + ms)).answers.map(a => [a.id, a.result.data.groundfish_watch]));
    const early = await trial(HOUR), late = await trial(36 * HOUR + 1000);
    const rock = SPOT_PRESETS.filter(p => p.request.species.some(s => GROUNDFISH_SPECIES.includes(s))).map(p => p.id);
    assert.ok(rock.includes('psl-skiff') && rock.length < SPOT_PRESETS.length, 'some presets ask for a groundfish, some do not');
    for (const p of SPOT_PRESETS) {
      assert.equal(early[p.id], rock.includes(p.id) ? ok(dayAt) : undefined, p.id);
      assert.equal(late[p.id], rock.includes(p.id) ? stale(dayAt) : undefined, p.id);
    }
    const week = async ms => {
      const c = await fishBrainWeekCard(null, Date.parse(weekAt) + ms, {region: r.week.region_id, preset: 'psl-skiff', days: null, start: null, end: null, too_far: {}});
      const lines = c.days.filter(d => d.result).map(d => d.result.data.groundfish_watch);
      assert.ok(lines.length > 1, 'several dates evaluated');
      return [...new Set(lines)];
    };
    assert.deepEqual(await week(HOUR), [ok(weekAt)]);
    assert.deepEqual(await week(36 * HOUR + 1000), [stale(weekAt)], 'every week date reads it as of the served time');
  } finally { useReplay(replay1210()); }
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-gw-')), 'ask.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {AnswerCard} from './web/admin/fish-brain-ask.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;|’/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('wave 2 gw: the admin card names the groundfish watch in Details on a groundfish answer only', async () => {
  const m = await loadUi(), NOW = Date.parse('2026-12-10T16:00:00Z');
  const details = async id => { const a = (await fishBrainSpotCard(null, NOW)).answers.find(x => x.id === id);
    const html = m.render(m.h(m.AnswerCard, {answer: a, day: DAY.date})); return text(html.slice(html.indexOf('<details'))); };
  assert.doesNotMatch(await details('psl-skiff'), /CDFW groundfish rules/, 'a day without the watch shows nothing');
  const r = replay1210();
  useReplay({...r, day: {...r.day, groundfish_watch: gw({content_sha256: CHANGED}, '2026-12-10T10:00:00Z')}});
  try {
    assert.match(await details('psl-skiff'), /CDFW groundfish rules the CDFW Groundfish Summary page has changed since its text of 2026-11-14, and the rules here may not carry the change: read https:\/\/wildlife\.ca\.gov\/Fishing\/Ocean\/Regulations\/Groundfish-Summary before you fish/);
    const beach = SPOT_PRESETS.find(p => !p.request.species.some(s => GROUNDFISH_SPECIES.includes(s))).id;
    assert.doesNotMatch(await details(beach), /CDFW groundfish rules/, `${beach}: not a groundfish answer`);
  } finally { useReplay(replay1210()); }
});
