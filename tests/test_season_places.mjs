// K-15, spec check 4: every place that prints a season as open, and the answer it goes by. A new file that reads a
// season, or says in words that one is open, fails here until it is on the list; so does a listed file that stops using
// the answer it is listed with. A place with an answer of its own says why.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
/** The four answers that go by the daily check of the official pages: a changed page takes "open" away. */
const SHARED = {
  trip: 'server/alert-policy.ts tripRules',            // "unverified" at the next check after the daily read
  map: 'web/regs.ts regulationState',                  // "unknown" with the same receipts
  table: 'the advisor rules table',                    // rows go into review when a page they rest on changed (admin/rules.ts)
  watch: 'the published rules watch',                  // the guest edition's warning
};
const own = (sign, why) => ({own: true, sign, why});
const uses = (answer, sign) => ({answer, sign});

const PLACES = {
  // Trip messages and the pages about a saved trip.
  'server/alert-policy.ts': uses('trip', 'function tripRules('),
  'server/trips.ts': uses('trip', 'assessTrip('),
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
  'server/advisor/answers/rules.ts': uses('table', 'everyRowLegal('),
  'server/advisor/answers/fishid.ts': uses('table', 'inSeason('),
  'server/advisor/answers/planning.ts': uses('table', 'seasonDay('),
  'server/advisor/answers/reports.ts': uses('table', 'seasonDay('),
  'server/advisor/score/legal.ts': uses('table', '!row.stale'),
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
  // The public season pages, as they are on December 23. AGE-7408 changes them itself (pull request 4969).
  'server/advisor/pages/season-status.ts': own('SEASONS.max_age_days', 'Dated readings of official pages in catalog/advisor/season-status.json, shown for a limited number of days. Until AGE-7408 joins them to the daily check, a changed page does not stop them.'),
  'server/advisor/pages/species.ts': own('seasonStatus(', 'Its season card is season-status.ts; its rules card is the rules table.'),
  'server/advisor/pages/index-pages.ts': own('IN_SEASON_PATH', 'Only links to the season page.'),
  'server/advisor/pages/sitemap.ts': own('SEASONS', 'Only takes the day of the last reading.'),
  'server/routes/advisor.ts': own('inSeasonPage(', 'Serves the season page of season-status.ts.'),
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
