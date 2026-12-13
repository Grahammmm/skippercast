// Fish Brain wave 2 bk (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice bk): a new CDFW ocean sport fishing booklet
// or a change to the General ocean fishing rules page after the pinned one stops every go, on shore, launch and pier.
// Contracts: (1) the pins are the booklet file and page text G approved (2026-11-14, again 2026-12-09), the booklet pin is
// the very file the rules table cites (ocean-rules.json sources.book, same sha256) and the page is the table's
// sources.general; the served day and week carry the feed's watches; (2) the day freeze keeps each watch as published
// (none: status 'missing'), never moving the as-of, and the week carries them; (3) bookWatchesOf reads both, each against
// its own pin, and otherwise fails closed as rulesWatchOf does; (4) a go turns into cannot-recommend naming the source
// when either watch is not ok (also the freezer's output for a changed file or a feed without it), the In-season changes
// page comes first, and a skip stays the same skip; (5) the cards read them as of the time they are served; (6) the admin
// card shows the line in Details. Offline.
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
const {evaluateSpot, bookWatchFor} = await import('../server/advisor/fish-brain-spot.ts');
const {BOOK_PAGES, BOOK_WATCH_FROM, RULES_PAGE, bookWatchesOf} = await import('../server/advisor/fish-brain-rules-watch.ts');
const {freezeDay, rulesPageOf, BOOK_PAGE_SOURCES} = await import('../scripts/advisor/freeze-fish-brain-day.mjs');
const {freezeWeek} = await import('../scripts/advisor/freeze-fish-brain-week.mjs');
const {localSurfAt} = await import('../server/advisor/fish-brain-surf.ts');
const {fishBrainSpotCard, SPOT_PRESETS} = await import('../server/advisor/fish-brain-spot-card.ts');
const {useReplay, dayOf, fishBrainWeekCard} = await import('../server/advisor/fish-brain-week.ts');

const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
const HOUR = 3_600_000;
const CHANGED = 'f'.repeat(64);
const [BOOK, GEAR] = BOOK_PAGES;
/** A frozen watch of `page` like the served day's, retrieved at `at`. */
const bw = (page, over = {}, at = DAY.as_of) => ({id: page.id, name: 'CDFW source', url: page.url, status: 'ok', checked_at: at, retrieved_at: at,
  max_age_hours: 36, normalization: page.normalization, content_sha256: page.content_sha256, ...over});
const both = (over = {}, at = DAY.as_of) => [bw(BOOK, over.book, at), bw(GEAR, over.gear, at)];
const missing = id => ({id, name: null, url: null, status: 'missing', checked_at: null, retrieved_at: null, max_age_hours: 36, normalization: null, content_sha256: null});
const inseason = (over = {}, at = DAY.as_of) => ({id: 'rules-inseason', name: 'CDFW in-season changes', url: RULES_PAGE.url, status: 'ok', checked_at: at,
  retrieved_at: at, max_age_hours: 36, normalization: 'text-and-links-v4', content_sha256: RULES_PAGE.content_sha256, ...over});
const readOf = page => `: read ${page.url} before you fish`;
const okLine = (page, at) => `${page.title}: same text as on ${page.seen} (checked ${at})`;
const okLines = at => `${okLine(BOOK, at)}; ${okLine(GEAR, at)}`;

test('wave 2 bk: the pins are the booklet and page G approved, the booklet the rules table cites; the served day and week carry the feed\'s watches', () => {
  assert.deepEqual(BOOK_PAGES.map(p => p.id), [...BOOK_PAGE_SOURCES]);
  for (const r of REVIEWS) for (const p of BOOK_PAGES) {
    assert.deepEqual([r.sources[p.id].decision, r.sources[p.id].content_sha256], ['approve', p.content_sha256], `${r.review_date ?? ''} ${p.id}: G approved this text`);
  }
  assert.deepEqual(BOOK_PAGES.map(p => p.seen), ['2026-11-14', '2026-11-14']);
  assert.deepEqual([OCEAN.sources.book.url, OCEAN.sources.book.sha256], [BOOK.url, BOOK.content_sha256], 'the rules table was read from exactly this booklet file');
  assert.equal(BOOK.normalization, 'pdf-bytes-v1');
  assert.equal(OCEAN.sources.general.url, GEAR.url, 'the rules table cites this page');
  for (const [name, ws] of [['day', SERVED.book_watch], ['week', SERVED_WEEK.book_watch]]) {
    assert.deepEqual(ws.map(w => [w.id, w.url, w.status, w.normalization, w.content_sha256]), BOOK_PAGES.map(p => [p.id, p.url, 'ok', p.normalization, p.content_sha256]),
      `the served ${name} reads the pinned texts`);
  }
  assert.ok(Date.parse(SERVED.as_of) >= Date.parse(BOOK_WATCH_FROM), 'the served day is not older than the watch start');
  assert.deepEqual(SERVED_WEEK.book_watch, SERVED.book_watch, 'one feed, one set of watches');
  assert.deepEqual(dayOf(SERVED_WEEK, SERVED_WEEK.dates[0].date).book_watch, SERVED.book_watch);
  assert.equal('book_watch' in DAY, false, 'the pinned 12-10 day predates it: not wired');
});

/** The two published feeds for the pinned day (as test_fish_brain_mpa_watch.mjs), with these page-watch sources. */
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
const feedPage = (page, over = {}) => ({id: page.id, name: 'CDFW source', kind: 'page-watch', url: page.url, checked_at: DAY.as_of, max_age_hours: 36, status: 'ok',
  data: {content_sha256: page.content_sha256, interpretation: 'manual review required', normalization: page.normalization, permission_to_fish: null},
  last_success_at: DAY.as_of, data_retrieved_at: DAY.as_of, changed_since_previous: false, ...over});
const PAGES = {'rules-book': feedPage(BOOK), 'rules-gear': feedPage(GEAR)};

test('wave 2 bk: the day freeze keeps both watches as published (none: status missing); never moves the as-of; the week carries them', () => {
  const wet = freezeDay(feedsOf(DAY, PAGES)), dry = freezeDay(feedsOf(DAY)), half = freezeDay(feedsOf(DAY, {'rules-gear': PAGES['rules-gear']}));
  assert.deepEqual(wet.book_watch, both());
  assert.deepEqual(dry.book_watch, [missing('rules-book'), missing('rules-gear')], 'a feed without the watches freezes missing ones, never none');
  assert.deepEqual(half.book_watch, [missing('rules-book'), bw(GEAR)]);
  assert.deepEqual(rulesPageOf({sources: {'rules-book': feedPage(BOOK, {status: 'failed', data: {}, data_retrieved_at: 'x'})}}, 'rules-book'),
    bw(BOOK, {status: 'failed', normalization: null, content_sha256: null, retrieved_at: null}), 'a failed check is kept as such');
  assert.equal(wet.rules_watch.status, 'missing', 'the booklet is not the In-season page');
  assert.match(wet.method, / Booklet watch: book_watch is the daily feed's watches of CDFW's ocean sport fishing booklet and General ocean fishing rules page \(rules-book, rules-gear; .* their retrieval never moves as_of\.$/);
  assert.match(half.method, / Booklet watch: /);
  assert.doesNotMatch(dry.method, /Booklet watch/);
  const strip = d => ({...d, method: '', book_watch: undefined, sources: {...d.sources, daily: {...d.sources.daily, sha256: ''}}});
  assert.deepEqual(strip(wet), strip(dry), 'the watches (and the input they came in) are the only difference');
  const later = iso(Date.parse(DAY.as_of) + HOUR);
  assert.equal(freezeDay(feedsOf(DAY, {'rules-book': feedPage(BOOK, {data_retrieved_at: later})})).as_of, dry.as_of, 'a later retrieval never moves the as-of');
  const f = feedsOf(DAY, PAGES), week = freezeWeek({intelText: f.intelText, dailyText: f.dailyText});
  assert.deepEqual(week.book_watch, both());
  assert.match(week.method, / Booklet watch: book_watch is the daily feed's watches of CDFW's ocean sport fishing booklet and General ocean fishing rules page, as in freezeDay\./);
  const d = feedsOf(DAY), dryWeek = freezeWeek({intelText: d.intelText, dailyText: d.dailyText});
  assert.deepEqual(dryWeek.book_watch, [missing('rules-book'), missing('rules-gear')]);
  assert.doesNotMatch(dryWeek.method, /Booklet watch/);
  assert.deepEqual(dayOf(dryWeek, dryWeek.dates.find(x => x.points).date).book_watch, dryWeek.book_watch, 'every week date reads the same watches');
});

test('wave 2 bk: bookWatchesOf reads both sources, each ok only for its pinned file or text checked in time', () => {
  const at = DAY.as_of, D = {as_of: at, issued_at: DAY.issued_at, date: DAY.date};
  assert.deepEqual(bookWatchesOf(both(), D), [{ok: true, line: okLine(BOOK, at)}, {ok: true, line: okLine(GEAR, at)}]);
  assert.deepEqual(bookWatchesOf([...both()].reverse(), D), [{ok: true, line: okLine(BOOK, at)}, {ok: true, line: okLine(GEAR, at)}], 'found by id, not position');
  assert.deepEqual(bookWatchesOf(undefined, D), [], 'a day frozen before them: not wired');
  const no = (ws, page, why, day = D, when = {}) => {
    const got = bookWatchesOf(ws, day, when);
    assert.equal(got.length, 2, why);
    assert.deepEqual(got[BOOK_PAGES.indexOf(page)], {ok: false, line: `the ${page.title} ${why}${readOf(page)}`}, why);
  };
  no(undefined, BOOK, 'was not checked with this forecast day', {as_of: BOOK_WATCH_FROM, issued_at: at, date: DAY.date});
  no(null, BOOK, 'was not checked with this forecast day');
  no([], GEAR, 'was not checked with this forecast day');
  no([bw(BOOK)], GEAR, 'was not checked with this forecast day');
  no([bw(GEAR, {id: 'rules-book'}), bw(GEAR)], BOOK, 'was read as text-and-links-v4 text, not as the pdf-bytes-v1 text pinned');
  no([missing('rules-book'), bw(GEAR)], BOOK, 'was not watched by this forecast day\'s feed');
  no(both({gear: {status: 'failed'}}), GEAR, 'check did not succeed (failed)');
  no(both({book: {normalization: 'text-and-links-v4'}}), BOOK, 'was read as text-and-links-v4 text, not as the pdf-bytes-v1 text pinned');
  no(both({gear: {retrieved_at: null}}), GEAR, 'check has no retrieval time');
  no(both({book: {content_sha256: CHANGED}}), BOOK, 'has changed since its text of 2026-11-14, and the rules here may not carry the change');
  no(both({gear: {content_sha256: BOOK.content_sha256, normalization: 'text-and-links-v4'}}), GEAR, 'has changed since its text of 2026-11-14, and the rules here may not carry the change');
  assert.deepEqual(bookWatchesOf(both({book: {content_sha256: CHANGED}}), D).map(w => w.ok), [false, true], 'one line per source');
  const old = iso(Date.parse(at) - 36 * HOUR - 1000);
  no(both({}, old), BOOK, `was last checked ${old}, more than 36 h before this forecast's time`, {as_of: at, issued_at: DAY.issued_at, date: '2026-12-31'});
  assert.deepEqual(bookWatchesOf(both({}, iso(Date.parse(at) - 36 * HOUR)), D).map(w => w.ok), [true, true], 'exactly 36 h old still counts');
  no(both({}, iso(Date.parse(at) + 3000)), BOOK, 'was not checked by this replay\'s time', D, {replay: at});
  assert.deepEqual(bookWatchesOf(both(), D, {served: iso(Date.parse(at) + 36 * HOUR)}).map(w => w.ok), [true, true]);
  no(both(), BOOK, `was last checked ${at}, more than 36 h before the time of this answer`, D, {served: iso(Date.parse(at) + 36 * HOUR + 1000)});
  assert.deepEqual(bookWatchesOf(both(), D, {replay: at, served: iso(Date.parse(at) + 9 * 24 * HOUR)}).map(w => w.ok), [true, true], 'a replay time wins over the clock');
});

// The evaluator on the pinned day, as tests/test_fish_brain_groundfish_watch.mjs sets up a go on shore, launch and pier.
const OPEN = ['rockfish', 'lingcod', 'surfperch', 'cabezon', 'leopard-shark'].map(species => ({species, checked: '2026-11-30'}));
const ENTRANCE = {'port-san-luis-launch': {source: 'test entrance review', reviewed_at: DAY.issued_at, applies: true, date: DAY.date, status: 'clear', hours: {start: '05:00', end: '17:00'}}};
const surfCheck = max_ft => ({'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft}))}});
const SHORE = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
const SKIFF = {mode: 'boat', launch: 'port-san-luis-launch', date: DAY.date, available: {start: '06:30', end: '10:30'}, fish_min: 90, overhead_min: 30,
  target: 'nearshore rockfish', species: ['rockfish', 'lingcod'], speed_kt: 12, range_nmi: 20, fuel_gal: 12, reserve_gal: 4, burn_gph: 8, idle_gph: 1, max_gust_kt: 10, max_wave_ft: 8};
const PIER_DAY = {...DAY, as_of: '2026-12-09T01:00:00Z'}, SURF_AT = localSurfAt(replay1210().surf, INDEX, PIER_DAY.as_of);
const PIER = {mode: 'pier', place: 'cayucos-pier', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], max_gust_kt: 40, surf_limit_ft: 3};
const calmPier = {'cayucos-pier': {...SURF_AT['cayucos-pier'], hours: SURF_AT['cayucos-pier'].hours.map(h => ({...h, max_ft: 2})), headlines: []}};
const CASES = [
  ['shore', SHORE, w => ({index: INDEX, day: {...DAY, ...w}, rules: OPEN, local_surf: surfCheck(2)})],
  ['launch', SKIFF, w => ({index: INDEX, day: {...DAY, ...w}, rules: OPEN, entrance: ENTRANCE})],
  ['pier', PIER, w => ({index: INDEX, day: {...PIER_DAY, ...w}, rules: OPEN, local_surf: calmPier})],
];
const noLine = r => ({...r, data: {...r.data, book_watch: undefined}});

test('wave 2 bk: on shore, launch and pier a go stops on either watch that is not ok; the same texts change only Details', () => {
  for (const [kind, req, inp] of CASES) {
    const base = evaluateSpot(req, inp({}));
    assert.equal(base.decision, 'go', `${kind}: ${base.reasons.join(' | ')}`);
    assert.equal('book_watch' in base.data, false, `${kind}: not wired without the watches`);
    const asOf = inp({}).day.as_of, ws = (o = {}) => both(o, asOf);
    const same = evaluateSpot(req, inp({book_watch: ws()}));
    assert.equal(same.data.book_watch, okLines(asOf));
    assert.deepEqual(noLine(same), noLine(base), `${kind}: the same texts change nothing but the line`);
    for (const page of BOOK_PAGES) {
      const key = page === BOOK ? 'book' : 'gear';
      const produced = freezeDay(feedsOf(DAY, {...PAGES, [page.id]: feedPage(page, {data: {...feedPage(page).data, content_sha256: CHANGED}})}))
        .book_watch.map(w => ({...w, checked_at: asOf, retrieved_at: asOf}));
      const dry = freezeDay(feedsOf(DAY, page === BOOK ? {'rules-gear': PAGES['rules-gear']} : {'rules-book': PAGES['rules-book']})).book_watch
        .map(w => w.status === 'ok' ? {...w, checked_at: asOf, retrieved_at: asOf} : w);
      for (const frozen of [produced, ws({[key]: {status: 'failed'}}), dry, ws({[key]: {content_sha256: CHANGED}})]) {
        const r = evaluateSpot(req, inp({book_watch: frozen}));
        assert.equal(r.decision, 'cannot-recommend', `${kind} ${page.id} ${JSON.stringify(frozen)}`);
        assert.ok(r.reasons[0].startsWith(`the ${page.title} `) && r.reasons[0].endsWith(readOf(page)), r.reasons[0]);
        assert.ok(r.data.book_watch.includes(r.reasons[0]), r.data.book_watch);
        assert.deepEqual([r.window, r.where, r.trip], [null, null, null], `${kind}: no time, place or trip offered`);
        assert.match(r.instruction, /^Cannot recommend .*: the CDFW /);
        // The In-season changes page failing too: it is named first.
        const first = evaluateSpot(req, inp({book_watch: frozen, rules_watch: inseason({content_sha256: CHANGED}, asOf)}));
        assert.match(first.reasons[0], /^the CDFW In-season changes page has changed/, kind);
        assert.equal(first.data.book_watch, r.data.book_watch);
      }
    }
    const none = evaluateSpot(req, inp({book_watch: null}));
    assert.equal(none.decision, 'cannot-recommend', kind);
    assert.equal(none.reasons[0], `the ${BOOK.title} was not checked with this forecast day${readOf(BOOK)}`);
    // Served (the cards pass their clock): the frozen day goes while the checks are within 36 h, never after.
    const servedAt = ms => evaluateSpot(req, {...inp({book_watch: ws()}), served_at: iso(Date.parse(asOf) + ms)});
    assert.deepEqual(noLine(servedAt(36 * HOUR)), noLine(base), `${kind}: served within the limit, unchanged`);
    const stale = servedAt(36 * HOUR + 1000);
    assert.equal(stale.decision, 'cannot-recommend', kind);
    assert.equal(stale.reasons[0], `the ${BOOK.title} was last checked ${asOf}, more than 36 h before the time of this answer${readOf(BOOK)}`);
    // A replay (inp.as_of) reads them as of its own time: a check retrieved after it does not count; without one, it does.
    const later = ws({}).map(w => ({...w, retrieved_at: iso(Date.parse(asOf) + HOUR)}));
    assert.equal(evaluateSpot(req, inp({book_watch: later})).decision, 'go', kind);
    const replay = evaluateSpot(req, {...inp({book_watch: later}), as_of: asOf});
    assert.equal(replay.decision, 'cannot-recommend', kind);
    assert.equal(replay.reasons[0], `the ${BOOK.title} was not checked by this replay's time${readOf(BOOK)}`);
    // A day as of BOOK_WATCH_FROM or later without them cannot go; the pinned day is older and not wired.
    const plain = inp({});
    assert.deepEqual(bookWatchFor({...plain, day: {...plain.day, as_of: BOOK_WATCH_FROM}}).map(w => w.ok), [false, false], kind);
    assert.deepEqual(bookWatchFor(plain), [], kind);
  }
});

test('wave 2 bk: the 2026 booklet covers only 2026: a later date cannot go while the old file stays published unchanged', () => {
  assert.deepEqual([BOOK.through, BOOK.current, GEAR.through], ['2026-12-31', OCEAN.sources.index.url, undefined]);
  const ends = {};
  for (const r of OCEAN.rules.filter(r => r.source === 'book')) ends[r.effective_through] = (ends[r.effective_through] ?? 0) + 1;
  assert.equal(Object.entries(ends).sort((a, b) => b[1] - a[1])[0][0], BOOK.through, 'most booklet rows end on the pinned date');
  const at = DAY.as_of, on = date => ({as_of: at, issued_at: DAY.issued_at, date});
  const cover = date => ({ok: false, line: `the ${BOOK.title} covers only through 2026-12-31, and the rules for ${date} have not been reviewed `
    + `from the one that follows it: read ${OCEAN.sources.index.url} before you fish`});
  assert.deepEqual(bookWatchesOf(both(), on('2026-12-31')).map(w => w.ok), [true, true], 'the last covered date still counts');
  assert.deepEqual(bookWatchesOf(both(), on('2027-01-01')), [cover('2027-01-01'), {ok: true, line: okLine(GEAR, at)}], 'the unchanged old file does not cover the next day');
  for (const date of [undefined, '', '2027-1-1', 'x']) {
    assert.deepEqual(bookWatchesOf(both(), on(date))[0], cover(date || 'this forecast day'), `a day dated ${JSON.stringify(date)} fails closed`);
  }
  assert.deepEqual(bookWatchesOf(both({book: {content_sha256: CHANGED}}), on('2027-03-01'))[0], cover('2027-03-01'), 'coverage is named first');
  assert.deepEqual(bookWatchesOf(undefined, on('2027-01-01')), [], 'a day frozen before the watches stays not wired');
  // On shore, launch and pier: the same go on 2026-12-31 stops on 2027-01-01, with the old booklet watch still ok.
  for (const [kind, req, inp] of CASES) {
    const asOf = inp({}).day.as_of;
    const run = date => {
      const i = inp({book_watch: both({}, asOf), date});
      return evaluateSpot({...req, date}, {...i, ...(i.entrance ? {entrance: {'port-san-luis-launch': {...ENTRANCE['port-san-luis-launch'], date}}} : {})});
    };
    const last = run('2026-12-31');
    assert.equal(last.decision, 'go', `${kind}: ${last.reasons.join(' | ')}`);
    const next = run('2027-01-01');
    assert.equal(next.decision, 'cannot-recommend', kind);
    assert.equal(next.reasons[0], cover('2027-01-01').line, kind);
    assert.equal(next.data.book_watch, `${cover('2027-01-01').line}; ${okLine(GEAR, asOf)}`, kind);
  }
  // A week reads each date's own coverage.
  const w = SERVED_WEEK.dates.find(x => x.points).date, wd = dayOf(SERVED_WEEK, w);
  assert.deepEqual(bookWatchFor({index: INDEX, day: wd}).map(x => x.ok), [true, true]);
  assert.deepEqual(bookWatchFor({index: INDEX, day: {...wd, date: '2027-01-02'}})[0], cover('2027-01-02'));
});

test('wave 2 bk: a skip stays the same skip with any booklet watch', () => {
  const asOf = DAY.as_of;
  for (const [req, inp] of [
    [SHORE, w => ({index: INDEX, day: {...DAY, ...w}, rules: OPEN, local_surf: surfCheck(4)})],
    [{...SKIFF, max_gust_kt: 2}, w => ({index: INDEX, day: {...DAY, ...w}, rules: OPEN, entrance: ENTRANCE})],
  ]) {
    const base = evaluateSpot(req, inp({}));
    assert.equal(base.decision, 'skip');
    for (const w of [both({book: {content_sha256: CHANGED}}, asOf), null, [], both({}, asOf)]) {
      const r = evaluateSpot(req, inp({book_watch: w}));
      assert.deepEqual(noLine(r), noLine(base), `${req.mode} ${JSON.stringify(w)}`);
      assert.doesNotMatch(r.reasons.join(' '), /booklet|General ocean fishing rules/);
    }
  }
});

test('wave 2 bk: the spot and week cards read the watches as of the time they are served, on every answer', async () => {
  const r = replay1210(), dayAt = r.day.as_of, weekAt = r.week.as_of;
  const stale = at => `the ${BOOK.title} was last checked ${at}, more than 36 h before the time of this answer${readOf(BOOK)}; `
    + `the ${GEAR.title} was last checked ${at}, more than 36 h before the time of this answer${readOf(GEAR)}`;
  useReplay({...r, day: {...r.day, book_watch: both({}, dayAt)}, week: {...r.week, book_watch: both({}, weekAt)}});
  try {
    const trial = async ms => Object.fromEntries((await fishBrainSpotCard(null, Date.parse(dayAt) + ms)).answers.map(a => [a.id, a.result.data.book_watch]));
    const early = await trial(HOUR), late = await trial(36 * HOUR + 1000);
    for (const p of SPOT_PRESETS) {
      assert.equal(early[p.id], okLines(dayAt), p.id);
      assert.equal(late[p.id], stale(dayAt), p.id);
    }
    const week = async ms => {
      const c = await fishBrainWeekCard(null, Date.parse(weekAt) + ms, {region: r.week.region_id, preset: 'psl-skiff', days: null, start: null, end: null, too_far: {}});
      const days = c.days.filter(d => d.result);
      assert.ok(days.length > 1, 'several dates evaluated');
      return [[...new Set(days.map(d => d.result.data.book_watch))], days.some(d => d.result.decision === 'go')];
    };
    assert.deepEqual((await week(HOUR))[0], [okLines(weekAt)]);
    assert.deepEqual(await week(36 * HOUR + 1000), [[stale(weekAt)], false], 'every week date reads them as of the served time, and none goes');
  } finally { useReplay(replay1210()); }
});

test('wave 2 bk: every answer on the served day reads both pinned watches as ok', () => {
  assert.deepEqual(bookWatchFor({index: INDEX, day: SERVED}).map(w => w.line), [okLine(BOOK, SERVED.book_watch[0].retrieved_at), okLine(GEAR, SERVED.book_watch[1].retrieved_at)]);
});

let ui;
async function loadUi() {
  if (ui) return ui;
  const out = join(await mkdtemp(join(tmpdir(), 'fb-bk-')), 'ask.mjs');
  await build({stdin: {resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts', contents: `
    export {AnswerCard} from './web/admin/fish-brain-ask.tsx';
    export {render} from 'preact-render-to-string';
    export {h} from 'preact';`},
  bundle: true, format: 'esm', platform: 'node', outfile: out, write: true, logLevel: 'silent', jsx: 'automatic', jsxImportSource: 'preact'});
  ui = await import(pathToFileURL(out).href);
  return ui;
}
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&rsquo;|’/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

test('wave 2 bk: the admin card names the booklet and general rules watches in Details', async () => {
  const m = await loadUi();
  const shell = (await fishBrainSpotCard(null, Date.parse('2026-12-10T16:00:00Z'))).answers[0];
  const details = result => { const html = m.render(m.h(m.AnswerCard, {answer: {...shell, result}, day: DAY.date})); return text(html.slice(html.indexOf('<details'))); };
  const inp = w => ({index: INDEX, day: {...DAY, ...w}, rules: OPEN, local_surf: surfCheck(2)});
  assert.doesNotMatch(details(evaluateSpot(SHORE, inp({}))), /CDFW booklet and general rules/, 'a day without the watches shows nothing');
  assert.match(details(evaluateSpot(SHORE, inp({book_watch: both({book: {content_sha256: CHANGED}})}))),
    /CDFW booklet and general rules the CDFW 2026 Ocean Sport Fishing Regulations booklet has changed since its text of 2026-11-14, and the rules here may not carry the change: read https:\/\/nrm\.dfg\.ca\.gov\/FileHandler\.ashx\?DocumentID=239985 before you fish; CDFW General ocean fishing rules page: same text as on 2026-11-14/);
  assert.match(details(evaluateSpot(SHORE, inp({book_watch: both()}))), new RegExp(`CDFW booklet and general rules CDFW 2026 Ocean Sport Fishing Regulations booklet: same text as on 2026-11-14 \\(checked ${DAY.as_of}\\)`));
});
