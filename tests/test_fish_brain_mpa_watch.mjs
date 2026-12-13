// Fish Brain wave 2 mw (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice mw): a boundary or take rule CDFW posts on
// its own page for a protected area after the pinned text stops every shore or pier go at a place the day's closure
// screen found in or next to that area, and only those. Contracts: (1) the pins are the Point Buchon page text G approved
// (2026-11-14) and the Cambria and White Rock page text the Cambria SMCA take record was reviewed from (2026-12-10); each
// page names DS582 areas the region's protected-area list holds; the served day and week carry the feed's watches;
// (2) the day freeze keeps each watch as published (none: status 'missing'), never moving the as-of, and the week carries
// them; (3) mpaWatchesOf reads only the pages holding an area the place lies in or touches, each against its own pin, and
// otherwise fails closed as rulesWatchOf does; (4) on shore and pier a go at such a place turns into cannot-recommend
// naming the page when its watch is not ok (also the freezer's output for a changed page or a feed without it), a place
// next to no watched area and every boat or kayak answer are untouched, the In-season changes page comes first, and a skip
// stays the same skip; (5) the answer reads them as of the time it is served; (6) the admin card shows the line in
// Details. Offline.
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
const TAKE_FILE = read('../catalog/advisor/fish-brain-mpa-take.json');
const NOTICE = read('../catalog/advisor/mpa-notice.json');
const REVIEW = read('../jurisdictions/reviews/2026-11-14-california-central.json');
const DAY = replay1210().day;
const {evaluateSpot, mpaWatchFor} = await import('../server/advisor/fish-brain-spot.ts');
const {MPA_PAGES, MPA_WATCH_FROM, RULES_PAGE, mpaWatchesOf} = await import('../server/advisor/fish-brain-rules-watch.ts');
const {freezeDay, rulesPageOf, MPA_PAGE_SOURCES} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {freezeWeek} = await import('../scripts/advisor/freeze-fish-brain-week.mjs');
const {localSurfAt} = await import('../server/advisor/fish-brain-surf.ts');
const {fishBrainSpotCard} = await import('../server/advisor/fish-brain-spot-card.ts');
const {dayOf} = await import('../server/advisor/fish-brain-week.ts');

const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
const HOUR = 3_600_000;
const CHANGED = 'f'.repeat(64);
const [BUCHON, CAMBRIA_PAGE] = MPA_PAGES;
/** A frozen watch of `page` like the served day's, retrieved at `at`. */
const mw = (page, over = {}, at = DAY.as_of) => ({id: page.id, name: 'CDFW page', url: page.url, status: 'ok', checked_at: at, retrieved_at: at,
  max_age_hours: 36, normalization: 'text-and-links-v4', content_sha256: page.content_sha256, ...over});
const both = (over = {}, at = DAY.as_of) => [mw(BUCHON, over.buchon, at), mw(CAMBRIA_PAGE, over.cambria, at)];
const missing = id => ({id, name: null, url: null, status: 'missing', checked_at: null, retrieved_at: null, max_age_hours: 36, normalization: null, content_sha256: null});
const inseason = (over = {}, at = DAY.as_of) => ({id: 'rules-inseason', name: 'CDFW in-season changes', url: RULES_PAGE.url, status: 'ok', checked_at: at,
  retrieved_at: at, max_age_hours: 36, normalization: 'text-and-links-v4', content_sha256: RULES_PAGE.content_sha256, ...over});
const readOf = page => `: read ${page.url} before you fish`;
const okLine = (page, at) => `${page.title}: same text as on ${page.seen} (checked ${at})`;

test('wave 2 mw: the pins are the reviewed page texts; each page names areas the region lists; the served day and week carry the feed\'s watches', () => {
  assert.deepEqual(MPA_PAGES.map(p => p.id), [...MPA_PAGE_SOURCES]);
  const b = REVIEW.sources['mpa-buchon'];
  assert.deepEqual([b.decision, b.content_sha256, BUCHON.seen], ['approve', BUCHON.content_sha256, '2026-11-14'], 'G approved this Point Buchon text');
  assert.match(b.note, /G approved all in chat 2026-11-14/);
  // The Cambria and White Rock page changed after G's 11-14 approval; the pin is the text the Cambria SMCA take record (the
  // record that lets a go there pass) was reviewed from, on the date it names.
  assert.notEqual(REVIEW.sources['mpa-cambria'].content_sha256, CAMBRIA_PAGE.content_sha256);
  const rec = TAKE_FILE.areas['Cambria SMCA'];
  assert.ok(rec.source.startsWith(`${CAMBRIA_PAGE.url} `), rec.source);
  assert.equal(rec.reviewed_at.slice(0, 10), CAMBRIA_PAGE.seen);
  const listed = new Set(NOTICE.regions.find(r => r.region === 'morro-bay').areas.map(a => a.name));
  for (const p of MPA_PAGES) for (const a of p.areas) assert.ok(listed.has(a), `${p.id}: ${a} is a DS582 area the region lists`);
  for (const a of Object.keys(TAKE_FILE.areas)) {
    if (a === 'Morro Bay SMRMA') continue;   // its page is not one the daily feed watches
    assert.ok(MPA_PAGES.some(p => p.areas.includes(a)), `every area with a take record outside Morro Bay has a watched page: ${a}`);
  }
  for (const [name, ws] of [['day', SERVED.mpa_watch], ['week', SERVED_WEEK.mpa_watch]]) {
    assert.deepEqual(ws.map(w => [w.id, w.url, w.status, w.content_sha256]), MPA_PAGES.map(p => [p.id, p.url, 'ok', p.content_sha256]), `the served ${name} reads the pinned texts`);
  }
  assert.ok(Date.parse(SERVED.as_of) >= Date.parse(MPA_WATCH_FROM), 'the served day is not older than the watch start');
  assert.deepEqual(SERVED_WEEK.mpa_watch, SERVED.mpa_watch, 'one feed, one set of watches');
  assert.deepEqual(dayOf(SERVED_WEEK, SERVED_WEEK.dates[0].date).mpa_watch, SERVED.mpa_watch);
  assert.equal('mpa_watch' in DAY, false, 'the pinned 12-10 day predates it: not wired');
});

/** The two published feeds for the pinned day (as test_fish_brain_groundfish_watch.mjs), with these page-watch sources. */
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
const feedPage = (page, over = {}) => ({id: page.id, name: 'CDFW page', kind: 'page-watch', url: page.url, checked_at: DAY.as_of, max_age_hours: 36, status: 'ok',
  data: {content_sha256: page.content_sha256, interpretation: 'manual review required', normalization: 'text-and-links-v4', permission_to_fish: null},
  last_success_at: DAY.as_of, data_retrieved_at: DAY.as_of, changed_since_previous: false, ...over});
const PAGES = {'mpa-buchon': feedPage(BUCHON), 'mpa-cambria': feedPage(CAMBRIA_PAGE)};

test('wave 2 mw: the day freeze keeps each protected-area page watch as published (none: status missing); never moves the as-of; the week carries them', () => {
  const wet = freezeDay(feedsOf(DAY, PAGES)), dry = freezeDay(feedsOf(DAY)), half = freezeDay(feedsOf(DAY, {'mpa-cambria': PAGES['mpa-cambria']}));
  assert.deepEqual(wet.mpa_watch, both());
  assert.deepEqual(dry.mpa_watch, [missing('mpa-buchon'), missing('mpa-cambria')], 'a feed without the watches freezes missing ones, never none');
  assert.deepEqual(half.mpa_watch, [missing('mpa-buchon'), mw(CAMBRIA_PAGE)]);
  assert.deepEqual(rulesPageOf({sources: {'mpa-buchon': feedPage(BUCHON, {status: 'failed', data: {}, data_retrieved_at: 'x'})}}, 'mpa-buchon'),
    mw(BUCHON, {status: 'failed', normalization: null, content_sha256: null, retrieved_at: null}), 'a failed check is kept as such');
  assert.equal(wet.rules_watch.status, 'missing', 'a protected-area page is not the In-season page');
  assert.equal(wet.groundfish_watch.status, 'missing');
  assert.match(wet.method, / Protected-area watch: mpa_watch is the daily feed's watches of CDFW's protected-area pages \(mpa-buchon, mpa-cambria\), .* their retrieval never moves as_of\.$/);
  assert.match(half.method, / Protected-area watch: /);
  assert.doesNotMatch(dry.method, /Protected-area watch/);
  const strip = d => ({...d, method: '', mpa_watch: undefined, sources: {...d.sources, daily: {...d.sources.daily, sha256: ''}}});
  assert.deepEqual(strip(wet), strip(dry), 'the watches (and the input they came in) are the only difference');
  const later = iso(Date.parse(DAY.as_of) + HOUR);
  assert.equal(freezeDay(feedsOf(DAY, {'mpa-buchon': feedPage(BUCHON, {data_retrieved_at: later})})).as_of, dry.as_of, 'a later retrieval never moves the as-of');
  const f = feedsOf(DAY, PAGES), week = freezeWeek({intelText: f.intelText, dailyText: f.dailyText});
  assert.deepEqual(week.mpa_watch, both());
  assert.match(week.method, / Protected-area watch: mpa_watch is the daily feed's watches of CDFW's protected-area pages, as in freezeDay\./);
  const d = feedsOf(DAY), dryWeek = freezeWeek({intelText: d.intelText, dailyText: d.dailyText});
  assert.deepEqual(dryWeek.mpa_watch, [missing('mpa-buchon'), missing('mpa-cambria')]);
  assert.doesNotMatch(dryWeek.method, /Protected-area watch/);
  assert.deepEqual(dayOf(dryWeek, dryWeek.dates.find(x => x.points).date).mpa_watch, dryWeek.mpa_watch, 'every week date reads the same watches');
});

test('wave 2 mw: mpaWatchesOf reads only the pages holding an area the place lies in or touches, each ok only for its pinned text checked in time', () => {
  const at = DAY.as_of, D = {as_of: at, issued_at: DAY.issued_at};
  for (const ws of [both(), both({buchon: {content_sha256: CHANGED}, cambria: {content_sha256: CHANGED}}), null, undefined, []]) {
    assert.deepEqual(mpaWatchesOf(ws, D, []), [], 'no area');
    assert.deepEqual(mpaWatchesOf(ws, {as_of: MPA_WATCH_FROM, issued_at: at}, ['Morro Bay SMRMA', 'Piedras Blancas SMR', 'Morro Bay SMR']), [], 'no watched area');
  }
  assert.deepEqual(mpaWatchesOf(both(), D, ['Point Buchon SMR']), [{ok: true, line: okLine(BUCHON, at)}]);
  assert.deepEqual(mpaWatchesOf(both(), D, ['Point Buchon SMCA']), [{ok: true, line: okLine(BUCHON, at)}]);
  assert.deepEqual(mpaWatchesOf(both(), D, ['Cambria SMCA', 'White Rock SMCA']), [{ok: true, line: okLine(CAMBRIA_PAGE, at)}], 'one page, one line');
  assert.deepEqual(mpaWatchesOf(both(), D, ['White Rock SMCA', 'Point Buchon SMR']).map(w => w.line), [okLine(BUCHON, at), okLine(CAMBRIA_PAGE, at)], 'page order');
  assert.deepEqual(mpaWatchesOf([...both()].reverse(), D, ['Cambria SMCA']), [{ok: true, line: okLine(CAMBRIA_PAGE, at)}], 'found by id, not position');
  const no = (ws, page, why, day = D, when = {}, areas = page.areas) =>
    assert.deepEqual(mpaWatchesOf(ws, day, areas, when), [{ok: false, line: `the ${page.title} ${why}${readOf(page)}`}], why);
  assert.deepEqual(mpaWatchesOf(undefined, D, ['Cambria SMCA']), [], 'a day frozen before them: not wired');
  no(undefined, CAMBRIA_PAGE, 'was not checked with this forecast day', {as_of: MPA_WATCH_FROM, issued_at: at});
  no(null, BUCHON, 'was not checked with this forecast day');
  no([], BUCHON, 'was not checked with this forecast day');
  no({id: 'mpa-buchon'}, BUCHON, 'was not checked with this forecast day', D, {}, ['Point Buchon SMR']);
  no([mw(CAMBRIA_PAGE)], BUCHON, 'was not checked with this forecast day', D, {}, ['Point Buchon SMR']);
  no([mw(BUCHON, {id: 'mpa-cambria'}), mw(BUCHON)], CAMBRIA_PAGE, 'has changed since its text of 2026-12-10, and the rules here may not carry the change', D, {}, ['Cambria SMCA']);
  no([missing('mpa-buchon'), mw(CAMBRIA_PAGE)], BUCHON, 'was not watched by this forecast day\'s feed', D, {}, ['Point Buchon SMR']);
  no(both({buchon: {status: 'failed'}}), BUCHON, 'check did not succeed (failed)', D, {}, ['Point Buchon SMR']);
  no(both({cambria: {normalization: 'text-and-links-v3'}}), CAMBRIA_PAGE, 'was read as text-and-links-v3 text, not as the text-and-links-v4 text pinned', D, {}, ['White Rock SMCA']);
  no(both({buchon: {retrieved_at: null}}), BUCHON, 'check has no retrieval time', D, {}, ['Point Buchon SMR']);
  no(both({cambria: {content_sha256: CHANGED}}), CAMBRIA_PAGE, 'has changed since its text of 2026-12-10, and the rules here may not carry the change', D, {}, ['Cambria SMCA']);
  no(both({buchon: {content_sha256: CAMBRIA_PAGE.content_sha256}}), BUCHON, 'has changed since its text of 2026-11-14, and the rules here may not carry the change', D, {}, ['Point Buchon SMR']);
  assert.deepEqual(mpaWatchesOf(both({buchon: {content_sha256: CHANGED}}), D, ['Cambria SMCA']), [{ok: true, line: okLine(CAMBRIA_PAGE, at)}], 'another page\'s change is not read');
  const old = iso(Date.parse(at) - 36 * HOUR - 1000);
  no(both({}, old), BUCHON, `was last checked ${old}, more than 36 h before this forecast's time`, D, {}, ['Point Buchon SMR']);
  assert.equal(mpaWatchesOf(both({}, iso(Date.parse(at) - 36 * HOUR)), D, ['Point Buchon SMR'])[0].ok, true, 'exactly 36 h old still counts');
  no(both({}, iso(Date.parse(at) + 3000)), BUCHON, 'was not checked by this replay\'s time', D, {replay: at}, ['Point Buchon SMR']);
  assert.equal(mpaWatchesOf(both(), D, ['Cambria SMCA'], {served: iso(Date.parse(at) + 36 * HOUR)})[0].ok, true);
  no(both(), CAMBRIA_PAGE, `was last checked ${at}, more than 36 h before the time of this answer`, D, {served: iso(Date.parse(at) + 36 * HOUR + 1000)}, ['Cambria SMCA']);
});

// The evaluator on the pinned day: Cayucos beach and pier go there (test_fish_brain_mpa_take.mjs sets up the same goes),
// here given watched areas in the day's closure screen.
const EARLY = '2026-12-08T00:00:00Z';
const TAKE = {...TAKE_FILE, areas: Object.fromEntries(Object.entries(TAKE_FILE.areas).map(([k, v]) => [k, {...v, reviewed_at: EARLY}]))};
const OPEN = ['surfperch', 'rockfish', 'lingcod'].map(species => ({species, checked: '2026-11-30'}));
const CAMBRIA = [{name: 'Cambria SMCA', how: 'touches'}];
const POINT_BUCHON = [{name: 'Point Buchon SMR', how: 'touches'}];
const surfCheck = max_ft => ({'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft}))}});
const SHORE = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
const STRETCHES = INDEX.shore.filter(s => s.habitat_id === 'cayucos-beach' && s.normal_deg !== null && s.normal_spread_deg && !s.unknowns.some(u => u.id === 'aspect')).map(s => s.id);
/** The pinned day with `hits` for the place, and (beside Point Buchon) its first measured stretch screened clear with ends (wave 2 m). */
const withHits = (day, place, hits) => {
  const screened = hits === POINT_BUCHON ? {stretches: Object.fromEntries(STRETCHES.map((id, i) => [id, i ? hits : []])), ends: {[STRETCHES[0]]: [[-120.9, 35.45], [-120.9, 35.451]]}} : {};
  return {...day, closures: {...day.closures, places: {...day.closures.places, [place]: hits}, ...screened}};
};
const PIER_DAY = {...DAY, as_of: '2026-12-09T01:00:00Z'}, SURF_AT = localSurfAt(replay1210().surf, INDEX, PIER_DAY.as_of);
const PIER = {mode: 'pier', place: 'cayucos-pier', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], max_gust_kt: 40, surf_limit_ft: 3};
const calmPier = {'cayucos-pier': {...SURF_AT['cayucos-pier'], hours: SURF_AT['cayucos-pier'].hours.map(h => ({...h, max_ft: 2})), headlines: []}};
const ENTRANCE = {'port-san-luis-launch': {source: 'test entrance review', reviewed_at: DAY.issued_at, applies: true, date: DAY.date, status: 'clear', hours: {start: '05:00', end: '17:00'}}};
const SKIFF = {mode: 'boat', launch: 'port-san-luis-launch', date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1, max_gust_kt: 10, max_wave_ft: 8};
// [name, request, hits, page read, inputs for extra day fields]
const CASES = [
  ['shore beside Cambria SMCA', SHORE, CAMBRIA, CAMBRIA_PAGE, w => ({index: INDEX, day: {...withHits(DAY, 'cayucos-beach', CAMBRIA), ...w}, rules: OPEN, local_surf: surfCheck(2), mpa_take: TAKE})],
  ['shore beside Point Buchon SMR', SHORE, POINT_BUCHON, BUCHON, w => ({index: INDEX, day: {...withHits(DAY, 'cayucos-beach', POINT_BUCHON), ...w}, rules: OPEN, local_surf: surfCheck(2), mpa_take: TAKE})],
  ['pier beside Cambria SMCA', PIER, CAMBRIA, CAMBRIA_PAGE, w => ({index: INDEX, day: {...withHits(PIER_DAY, 'cayucos-pier', CAMBRIA), ...w}, rules: OPEN, local_surf: calmPier, mpa_take: TAKE})],
];
const other = page => page === BUCHON ? CAMBRIA_PAGE : BUCHON;
const noLine = r => ({...r, data: {...r.data, mpa_watch: undefined}});

test('wave 2 mw: a go beside a watched area stops on its page\'s watch that is not ok; the same text changes only Details; other pages are not read', () => {
  for (const [kind, req, , page, inp] of CASES) {
    const base = evaluateSpot(req, inp({}));
    assert.equal(base.decision, 'go', `${kind}: ${base.reasons.join(' | ')}`);
    assert.equal('mpa_watch' in base.data, false, `${kind}: not wired without the watches`);
    const asOf = inp({}).day.as_of, ws = (o = {}) => both(o, asOf);
    const same = evaluateSpot(req, inp({mpa_watch: ws()}));
    assert.equal(same.data.mpa_watch, okLine(page, asOf));
    assert.deepEqual(noLine(same), noLine(base), `${kind}: the same text changes nothing but the line`);
    const key = page === BUCHON ? 'buchon' : 'cambria', otherKey = page === BUCHON ? 'cambria' : 'buchon';
    assert.deepEqual(evaluateSpot(req, inp({mpa_watch: ws({[otherKey]: {content_sha256: CHANGED}})})), same, `${kind}: ${other(page).id} changed is not read`);
    const produced = freezeDay(feedsOf(DAY, {[page.id]: feedPage(page, {data: {...feedPage(page).data, content_sha256: CHANGED}, data_retrieved_at: asOf})})).mpa_watch;
    for (const frozen of [produced, null, ws({[key]: {status: 'failed'}}), freezeDay(feedsOf(DAY)).mpa_watch, [mw(other(page), {}, asOf)]]) {
      const r = evaluateSpot(req, inp({mpa_watch: frozen}));
      assert.equal(r.decision, 'cannot-recommend', `${kind} ${JSON.stringify(frozen)}`);
      assert.ok(r.reasons[0].startsWith(`the ${page.title} `) && r.reasons[0].endsWith(readOf(page)), r.reasons[0]);
      assert.equal(r.data.mpa_watch, r.reasons[0]);
      assert.deepEqual([r.window, r.where, r.trip], [null, null, null], `${kind}: no time or place offered`);
      assert.match(r.instruction, /^Cannot recommend surfperch from .*: the CDFW .* protected areas page /);
      // The In-season changes page failing too: it is named first.
      const first = evaluateSpot(req, inp({mpa_watch: frozen, rules_watch: inseason({content_sha256: CHANGED}, asOf)}));
      assert.match(first.reasons[0], /^the CDFW In-season changes page has changed/, kind);
      assert.equal(first.data.mpa_watch, r.data.mpa_watch);
    }
    // Served (the cards pass their clock): the frozen day goes while the checks are within 36 h, never after.
    const servedAt = ms => evaluateSpot(req, {...inp({mpa_watch: ws()}), served_at: iso(Date.parse(asOf) + ms)});
    assert.deepEqual(noLine(servedAt(36 * HOUR)), noLine(base), `${kind}: served within the limit, unchanged`);
    const stale = servedAt(36 * HOUR + 1000);
    assert.equal(stale.decision, 'cannot-recommend', kind);
    assert.equal(stale.reasons[0], `the ${page.title} was last checked ${asOf}, more than 36 h before the time of this answer${readOf(page)}`);
    // A day as of MPA_WATCH_FROM or later without them cannot go; the pinned day is older and not wired.
    const plain = inp({});
    assert.deepEqual(mpaWatchFor({...plain, day: {...plain.day, as_of: MPA_WATCH_FROM}}, req.place).map(w => w.ok), [false], kind);
    assert.deepEqual(mpaWatchFor(plain, req.place), [], kind);
  }
});

test('wave 2 mw: a place next to no watched area, every boat answer and a skip are untouched by any protected-area watch', () => {
  const asOf = DAY.as_of;
  const watches = [both({buchon: {content_sha256: CHANGED}, cambria: {content_sha256: CHANGED}}), null, [], both()];
  for (const [req, inp] of [
    [SHORE, w => ({index: INDEX, day: {...DAY, ...w}, rules: OPEN, local_surf: surfCheck(2), mpa_take: TAKE})],
    [SHORE, w => ({index: INDEX, day: {...withHits(DAY, 'cayucos-beach', [{name: 'Morro Bay SMRMA', how: 'touches'}]), ...w}, rules: OPEN, local_surf: surfCheck(2)})],
    [PIER, w => ({index: INDEX, day: {...PIER_DAY, ...w}, rules: OPEN, local_surf: calmPier})],
    // A boat trip: even with watched-area hits filed under its launch's id, no protected-area watch is read.
    [SKIFF, w => ({index: INDEX, day: {...withHits(DAY, SKIFF.launch, CAMBRIA), ...w}, rules: OPEN, entrance: ENTRANCE})],
    [{...SKIFF, max_gust_kt: 2}, w => ({index: INDEX, day: {...withHits(DAY, SKIFF.launch, CAMBRIA), ...w}, rules: OPEN, entrance: ENTRANCE})],
    [SHORE, w => ({index: INDEX, day: {...withHits(DAY, 'cayucos-beach', CAMBRIA), ...w}, rules: OPEN, local_surf: surfCheck(4), mpa_take: TAKE})],
  ]) {
    const base = evaluateSpot(req, inp({}));
    for (const w of watches) {
      const r = evaluateSpot(req, inp({mpa_watch: w}));
      assert.deepEqual(noLine(r), noLine(base), `${req.mode} ${base.decision} ${JSON.stringify(w)}`);
      assert.doesNotMatch(r.reasons.join(' '), /protected areas page/);
    }
  }
  // The skip beside Cambria SMCA keeps its reason and only gains the Details line.
  const skip = evaluateSpot(SHORE, {index: INDEX, day: {...withHits(DAY, 'cayucos-beach', CAMBRIA), mpa_watch: both({cambria: {content_sha256: CHANGED}})}, rules: OPEN, local_surf: surfCheck(4), mpa_take: TAKE});
  assert.equal(skip.decision, 'skip');
  assert.match(skip.data.mpa_watch, /^the CDFW Cambria and White Rock protected areas page has changed/);
  assert.equal(evaluateSpot(SKIFF, {index: INDEX, day: {...withHits(DAY, SKIFF.launch, CAMBRIA), mpa_watch: both()}, rules: OPEN, entrance: ENTRANCE}).data.mpa_watch, undefined, 'a boat answer shows no line');
  assert.ok(Date.parse(asOf) < Date.parse(MPA_WATCH_FROM));
});

test('wave 2 mw: on the served day, every place the closure screen found beside Point Buchon, Cambria or White Rock reads its page, and only those', () => {
  const watched = new Set(MPA_PAGES.flatMap(p => p.areas));
  const near = Object.entries(SERVED.closures.places).filter(([, hits]) => hits.some(h => watched.has(h.name))).map(([id]) => id).sort();
  assert.ok(near.length >= 7, `places beside a watched area: ${near.join(', ')}`);
  for (const [id, hits] of Object.entries(SERVED.closures.places)) {
    const lines = mpaWatchFor({index: INDEX, day: SERVED}, id);
    assert.equal(lines.length > 0, near.includes(id), id);
    for (const w of lines) assert.equal(w.ok, true, `${id}: ${w.line}`);
    if (hits.some(h => h.name.startsWith('Point Buchon'))) assert.match(lines[0].line, /^CDFW Point Buchon protected areas page: same text as on 2026-11-14/, id);
  }
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-mw-')), 'ask.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {AnswerCard} from './web/admin/fish-brain-ask.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;|’/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('wave 2 mw: the admin card names the protected-area page watch in Details', async () => {
  const m = await loadUi();
  const shell = (await fishBrainSpotCard(null, Date.parse('2026-12-10T16:00:00Z'))).answers[0];
  const details = result => { const html = m.render(m.h(m.AnswerCard, {answer: {...shell, result}, day: DAY.date})); return text(html.slice(html.indexOf('<details'))); };
  const inp = w => ({index: INDEX, day: {...withHits(DAY, 'cayucos-beach', CAMBRIA), ...w}, rules: OPEN, local_surf: surfCheck(2), mpa_take: TAKE});
  assert.doesNotMatch(details(evaluateSpot(SHORE, inp({}))), /CDFW protected-area pages/, 'a day without the watches shows nothing');
  assert.match(details(evaluateSpot(SHORE, inp({mpa_watch: both({cambria: {content_sha256: CHANGED}})}))),
    /CDFW protected-area pages the CDFW Cambria and White Rock protected areas page has changed since its text of 2026-12-10, and the rules here may not carry the change: read https:\/\/wildlife\.ca\.gov\/Conservation\/Marine\/MPAs\/Cambria-White-Rock before you fish/);
  assert.match(details(evaluateSpot(SHORE, inp({mpa_watch: both()}))), new RegExp(`CDFW protected-area pages CDFW Cambria and White Rock protected areas page: same text as on 2026-12-10 \\(checked ${DAY.as_of}\\)`));
});
