// K-15, spec check 4: every place that prints a season as open, and the answer it goes by. A new file that reads a
// season, or says in words that one is open, fails here until it is on the list; so does a listed file that stops using
// the answer it is listed with. A place with an answer of its own says why.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
/** The answers that go by the daily check of the official pages. A changed page takes "open" away in all but the last; the guest edition only warns. */
const SHARED = {
  trip: 'server/alert-policy.ts tripRules: "unverified" for each fish that rests on the page, at the first trip check after the daily read.',
  map: 'web/regs.ts regulationState: "unknown" for each fish that rests on the page, once the app has the new daily read.',
  table: 'The advisor rules table (admin/rules.ts): a changed page puts every active rule of its jurisdiction into review, more than rest on the page and never fewer. A rule stays in review until the owner confirms it; the same change does not put it back.',
  pages: 'server/advisor/pages/season-status.ts current: a dated reading that cites the page is not shown from the daily rules watch on, until every region has read the approved page again. Any reading also ends by itself after a limited number of days.',
  watch: 'The published rules watch: a warning on the guest rules card when a change has waited for more than 48 hours, a page could not be read for more than 72, or the reviewed period is over. It takes no word away.',
};
const own = (sign, why) => ({own: true, sign, why});
const uses = (answer, sign) => ({answer, sign});

const PLACES = {
  // Trip messages and the pages about a saved trip.
  'server/alert-policy.ts': uses('trip', 'function tripRules('),
  'server/trips.ts': uses('trip', 'assessTrip('),
  'server/truth-check.ts': uses('trip', 'tripRules('),
  'server/trip-page-view.ts': uses('trip', "a.legal==='reviewed season'&&data.reviewedAt!==null"),
  'web/trip-page-copy.ts': uses('trip', 'seasonOpen:'),
  'server/weekend-letter.ts': own('assessTrip(', 'Reads the forecast hours only, not the fishing season.'),
  'web/weekend-copy.ts': own('Thursdays in season', 'Describes when the outlook is sent, not whether fishing is open.'),
  'web/digest.ts': uses('trip', 'SEASON_WORD'),
  // The map app.
  'web/regs.ts': uses('map', 'export function regulationState('),
  'web/first-answer.ts': uses('map', 'regulationState('),
  'web/app/PlanRules.tsx': uses('map', 'regulationState('),
  'web/app/PlanView.tsx': uses('map', 'regulationState('),
  'web/app/RulesCard.tsx': uses('map', 'regulationState('),
  'web/brief/Brief.tsx': uses('map', 'regulationState('),
  'web/brief/Run.tsx': uses('map', 'regulationState('),
  'web/season.ts': own('data.rules_review_status', 'The year strip shows the approved dates as a calendar and says so under it. It does not look at the daily check, so a month stays "open" after a page changed.'),
  'web/app/SeasonStrip.tsx': own('seasonYear(', 'Prints web/season.ts.'),
  // The text advisor, the port pages and the species pages: the rules table.
  'server/advisor/answers/season-day.ts': uses('table', 'closedOn('),
  'server/advisor/answers/rules.ts': uses('table', 'reefSpeciesLegal('),
  'server/advisor/answers/fishid.ts': uses('table', 'inSeason('),
  'server/advisor/answers/planning.ts': uses('table', 'seasonDay('),
  'server/advisor/answers/reports.ts': uses('table', 'seasonDay('),
  'server/advisor/score/legal.ts': uses('table', '!row.stale'),
  'server/advisor/score/closed-window.ts': uses('table', 'export function noteOnlyWindow('),
  'server/advisor/tools/get_rules.ts': uses('table', 'rulesForDay('),
  'server/advisor/tools/get_best_bets.ts': uses('table', 'reefLegal'),
  'server/advisor/answers/dated-rules.ts': own('valid_through', 'Rules that end on a day of their own, reviewed by hand in catalog/advisor/dated-rules.json. After that day it says to check CDFW; it does not look at the daily check.'),
  'server/advisor/prompts/examples.ts': uses('table', 'due for review'),
  'server/advisor/pages/port.ts': uses('table', 'isStale('),
  'server/advisor/data/records.ts': uses('table', 'season_open'),
  'web/advisor/copy.ts': uses('table', 'ruleState'),
  // The owner's own screens show and edit the table's rows.
  'server/advisor/admin/rules.ts': uses('table', 'markJurisdictionForReview('),
  'server/advisor/admin/queue.ts': uses('table', 'FROM advisor_rules'),
  'web/admin/api.ts': uses('table', 'season_open'),
  'web/admin/rules.tsx': uses('table', 'season_open'),
  'web/advisor/fishing-copy.ts': own('never means the season is open', 'Says that a score is no season; it names none as open.'),
  // The public season pages.
  'server/species-answers.ts': own('seasonWords(', 'Quotes dated catalog rules with a CDFW reminder, not the daily rules watch.'),
  'server/advisor/pages/season-status.ts': uses('pages', 'moved.has(samePage(url))'),
  'server/advisor/pages/species.ts': uses('pages', 'await watchedChanges(db)'),
  'server/advisor/pages/index-pages.ts': own('IN_SEASON_PATH', 'Only links to the season page.'),
  'server/advisor/pages/sitemap.ts': own('SEASONS', 'Only takes the day of the last reading.'),
  'server/routes/advisor.ts': uses('pages', 'watchedChanges('),
  'server/advisor/answers/public-piers.ts': own('listed does not mean open today', 'About piers, not seasons: it says a listed pier may be closed. Rules come only from get_rules.'),
  // The guest edition.
  'guest kit: 119-stale-rules.patch': uses('watch', 'rules_watch'),
  'guest kit: 111-winter-line.patch': own('Check CDFW', 'Names a closure and sends people to CDFW; it says of no season that it is open.'),
  'guest kit: species/': own('wildlife.ca.gov', 'Written, dated text with the official link; it is part of a fixed edition and does not look at the daily check.'),
  'guest kit: ports/': own('wildlife.ca.gov', 'Written, dated text with the official link; it is part of a fixed edition and does not look at the daily check.'),
};

/** Comments say nothing to a visitor. */
const code = text => text.replace(/(^|[\s{(,;])\/\*[\s\S]*?\*\//g, '$1').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
const SIGNS = [
  /\b(?:tripRules|assessTrip|regulationState|seasonYear|seasonDay|seasonOpen|dayStatus|everyRowLegal|speciesLegal|reefLegal|seasonStatus|inSeasonPage|ruleState|SEASON_WORD|SEASONS)\b/,
  /\bseason_(?:open|close)\b/,
  /(?<!hour )>=\s*\w+\.start\b[^\n]*<=\s*\w+\.end\b/,   // a day held against a rule's dates
  /\/legal\.ts'/,
  /\bseason (?:is |shows )?open\b|\bopen season\b|\bin season\b|\bopen (?:today|all year)\b|\btemporada (?:\S+ ){0,3}abierta\b|\babierta hoy\b/i,
];
const KIT_SIGNS = [SIGNS.at(-1), /\brules_watch\b/, /\bseason (?:runs|starts|opens)\b/i];

const walk = dir => readdirSync(join(ROOT, dir), {withFileTypes: true})
  .flatMap(entry => entry.isDirectory() ? walk(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]);
const read = name => readFileSync(join(ROOT, name), 'utf8');
/** The guest edition's folder has a new name with every edition; what follows it is the page. */
const kitName = name => name.replace(/^release\/rebuild-a\/client\/rebuild-a\/[a-f0-9]{20}\//, 'guest kit: ')
  .replace(/^(guest kit: (?:species|ports))\/.*/, '$1/').replace(/^release\/rebuild-a\//, 'guest kit: ');
const found = () => {
  const places = new Map();
  for (const name of ['server', 'web', 'packages'].flatMap(walk).filter(n => /\.(?:ts|tsx|js|mjs)$/.test(n))) {
    const text = code(read(name));
    if (SIGNS.some(sign => sign.test(text))) places.set(name, text);
  }
  for (const name of walk('release/rebuild-a').filter(n => /\.(?:html|js|mjs|json)$/.test(n))) {
    const text = read(name);
    if (KIT_SIGNS.some(sign => sign.test(text))) places.set(kitName(name), (places.get(kitName(name)) ?? '') + text);
  }
  // What later editions add to it is kept as patches.
  for (const name of walk('scripts/guest').filter(n => n.endsWith('.patch'))) {
    const text = read(name).split('\n').filter(line => line.startsWith('+')).join('\n');
    if (KIT_SIGNS.some(sign => sign.test(text))) places.set('guest kit: ' + name.split('/').at(-1), text);
  }
  return places;
};

test('every place that prints a season is on the list with the answer it uses', () => {
  const places = found();
  assert.deepEqual([...places.keys()].filter(name => !PLACES[name]).sort(), [], 'new places: use a shared answer and add them here');
  assert.deepEqual(Object.keys(PLACES).filter(name => !places.has(name)), [], 'on the list, but they print no season any more');
  for (const [name, place] of Object.entries(PLACES)) {
    assert.ok(places.get(name).includes(place.sign), `${name} no longer uses ${place.sign}`);
    if (place.own) assert.ok(place.why.length > 20, `${name}: say why it has its own answer`);
    else assert.ok(SHARED[place.answer], `${name}: unknown answer`);
  }
});

// What the sentences say, against the code. A sentence that promises more than the code does fails here.
const json = name => JSON.parse(read(name));

test('trip and map: only the fish that rest on the changed page lose their answer', async () => {
  const {assessTrip} = await import('../server/alert-policy.ts'), {regulationState} = await import('../web/regs.ts');
  const cycle = json('tests/fixtures/regulations/season-approval-cycle.json'), now = Date.parse('2027-03-20T18:30:00Z'), day = '2027-03-21';
  const region = {id: 'north-bay', timezone: 'America/Los_Angeles', species: ['lingcod', 'halibut'], marine_zones: {coastal: 'TEST'},
    forecast_points: [{id: 'p', name: 'Point', latitude: 35, longitude: -121}], harbor: {information_url: 'https://example.test/'}};
  const forecast = {region_id: region.id, completed_at: new Date(now).toISOString(), sources: {}, forecast: {models: {}, requested_points: [['p', 35, -121]]}};
  const trip = species => assessTrip({point: 'p', date: day, species, start_hour: 7, end_hour: 11, wind_limit: 15, gust_limit: 20, sea_limit: 6}, region, forecast, cycle.changed, [], now).legal;
  assert.deepEqual([trip('lingcod'), trip('halibut')], ['unverified', 'reviewed season']);
  const map = species => regulationState({...cycle.changed, reviewed_at: cycle.changed.checked_at, common_notes: []}, species, region, now, day).status;
  assert.deepEqual([map('lingcod'), map('halibut')], ['unknown', 'open']);
  for (const [answer, word] of [['trip', 'unverified'], ['map', 'unknown']]) {
    assert.ok(SHARED[answer].includes(`"${word}"`) && SHARED[answer].includes('each fish that rests on the page'), SHARED[answer]);
  }
});

test('table: one changed page puts every active rule of its jurisdiction into review, and no other', {skip: sqliteUnavailable || false}, async () => {
  globalThis.REGIONS = {'morro-bay': json('regions/morro-bay/region.json')};
  globalThis.DEPLOYMENT = json('deployments/production.json');
  const {watchRuleSources} = await import('../server/advisor/admin/rules.ts'), importer = await import('../scripts/advisor/import-rules.mjs');
  const now = Date.parse('2026-10-04T18:00:00Z'), {sql, db} = advisorDatabase();
  sql.exec(importer.rulesSql(importer.importRows(now)));
  sql.exec("UPDATE advisor_rules SET status='active'");
  const count = where => sql.prepare(`SELECT COUNT(*) AS n FROM advisor_rules WHERE ${where}`).get().n;
  const all = count("jurisdiction='california-central'"), others = count("jurisdiction<>'california-central'");
  const feed = json('tests/fixtures/feeds/daily-latest.json'), source = 'rules-salmon';   // no lingcod rule rests on it
  assert.ok(!json('dist/data/regulations.json').species.lingcod.source_ids.includes(source));
  feed.regulations.checks[source] = {status: 'changed', content_sha256: 'a'.repeat(64)};
  const log = console.log;
  console.log = () => {};
  try { await watchRuleSources({DB: db}, now, {feeds: async () => feed}); } finally { console.log = log; }
  assert.ok(all > 1 && others > 1 && count("species_key='lingcod' AND jurisdiction='california-central' AND status='active'") === 0);
  assert.deepEqual([count("jurisdiction='california-central' AND status='review'"), count("jurisdiction<>'california-central' AND status='active'")], [all, others]);
  assert.match(SHARED.table, /every active rule of its jurisdiction/);
  assert.match(SHARED.table, /until the owner confirms it/);
});

test('watch: the guest warning comes only after two days, and takes no word away', () => {
  assert.match(read('src/skippercast/pipeline/rules_watch.py'), /LIMITS = \{'changed': timedelta\(hours=48\), 'unreachable': timedelta\(hours=72\)\}/);
  const patch = read('scripts/guest/' + readdirSync(join(ROOT, 'scripts/guest')).find(name => name.endsWith('119-stale-rules.patch')));
  assert.ok(patch.includes("if(watch?.state!=='stale')return") && patch.includes("insertAdjacentHTML('afterend'"));
  assert.match(SHARED.watch, /more than 48 hours/);
  assert.match(SHARED.watch, /takes no word away/);
});

test('pages: a season page drops the reading that cites the changed page, and keeps the others', async () => {
  const {SEASONS, current} = await import('../server/advisor/pages/season-status.ts');
  const spans = SEASONS.rows.map(row => row.spans[0]), span = spans.find(s => spans.some(t => !t.sources.some(url => s.sources.includes(url))));
  const other = spans.find(s => !s.sources.some(url => span.sources.includes(url)));
  const day = s => s.from > s.read ? s.from : s.read, changed = [span.sources[0]];
  assert.ok(current([span], day(span)) && current([other], day(other)));
  assert.deepEqual([current([span], day(span), undefined, changed), current([other], day(other), undefined, changed)], [null, other]);
  assert.match(SHARED.pages, /cites the page/);
});
