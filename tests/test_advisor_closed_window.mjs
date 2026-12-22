// AGE-915: a rules row that names a closed window only in words (area_notes "Closed window: ...", from
// scripts/advisor/ca-rules-catalog.mjs) never reads open, and a reply never widens it past the fish and the mode it
// covers. End to end on the committed table, seeded as the deploy seeds it and with every row approved: the photo ID
// reply (answerFor -> lookupRules -> pickRule -> ruleParts) names the closure's fish and says "from a boat"; the planning
// season (seasonFor) calls the Jan 1-Mar 31 boat closure (shore and dive/spear exempt) and the Oct 1-Dec 31 nearshore
// closure (the offshore boat season stays open) limited, not closed; a closure of every mode with no open row is closed;
// April and August are not closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'southern-california': read('../regions/southern-california/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {closedWindow, closedOn} = await import('../server/advisor/answers/rules.ts');
const {answerFor, pickRule} = await import('../server/advisor/answers/fishid.ts');
const planning = await import('../server/advisor/answers/planning.ts');
const {seasonFor} = planning;

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const REGION = 'southern-california';
const noon = day => Date.parse(`${day}T20:00:00Z`);
const fishId = key => ({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}], needs_better_photo: false, reason: null,
  provider: 'claude', model: 'm', ms: 1});

function approved() {
  const now = Date.parse('2026-12-12T18:00:00Z');
  const {sql, db} = advisorDatabase();
  sql.exec(importer.rulesSql(importer.importRows(now)));
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
  return {sql, db};
}

test('every committed row that names a closed window parses; pickRule quotes a closure on its dates in either order', () => {
  const rows = read('../catalog/advisor/ca-rules-2026.json').filter(r => /Closed window:/.test(r.area_notes ?? ''));
  assert.ok(rows.length >= 6);
  for (const r of rows) assert.ok(closedWindow(r), r.id);
  const jan = rows.find(r => r.id === 'ca-gf-rcg-lingcod-southern-boat-jan-mar-closed-2026');
  assert.deepEqual(closedWindow(jan), {from: '01-01', to: '03-31', boat: true});
  assert.deepEqual(['2027-01-01', '2027-03-31', '2027-04-01', '2026-12-31'].map(d => closedOn(jan, d)), [true, true, false, false]);
  assert.equal(closedOn({area_notes: 'Mode: boat. Closed window: 11-01 to 02-28.'}, '2027-01-15'), true, 'a window across the year end');
  assert.equal(closedOn({area_notes: 'Closed window: 2026-11-01 to 2027-04-02.'}, '2027-04-03'), false, 'a dated window ends');
  assert.equal(closedWindow({area_notes: 'Closed window: 2026-11-01 to 04-02.'}), null, 'mixed forms are not read');
  assert.equal(closedWindow({area_notes: null}), null, 'no notes');
  // AGE-915: 14 CCR 27.80(e) closes ocean salmon statewide until the 2027 openers in (f): May 1 north of 40°10′ (the KMZ,
  // (f)(1)(A)), April 3 everywhere south of it ((f)(2)-(4)). CDFW 2026 booklet, DocumentID 239985, re-read 2026-12-17.
  const winter = rows.filter(r => r.id === 'ca-salmon-chinook-statewide-winter-closed-2026');
  assert.deepEqual(Object.fromEntries(winter.map(r => [r.jurisdiction, closedWindow(r).to])), {'california-northern': '2027-04-30',
    'california-mendocino': '2027-04-02', 'california-san-francisco': '2027-04-02', 'california-central': '2027-04-02',
    'california-southern': '2027-04-02'});
  const open = {applies_as: 'species', area_notes: 'Mode: boat.', season_open: null, season_close: null};
  const closure = {...jan, applies_as: 'species'}, group = {...jan, applies_as: 'group'};
  for (const rows of [[open, closure], [closure, open]]) {
    assert.equal(pickRule(rows, ['2027-01-15']), closure, 'the closure on its date, in either order');
    assert.equal(pickRule(rows, ['2027-04-15']), rows[0], 'off its dates, the first row as before');
  }
  // The closure of all rockfish holds for a fish with a row of its own (copper read "open all year" in January); one of
  // some rockfish does not (canary is a shelf fish), and a fish nobody may keep stays "no take".
  assert.equal(pickRule([open, group], ['2027-01-15']), group, 'the whole group\'s closure comes first');
  assert.equal(pickRule([open, group], ['2027-04-15']), open, 'off its dates, the own row');
  assert.equal(pickRule([open, {...group, species_label: 'Nearshore rockfish, cabezon, greenlings'}], ['2027-01-15']), open, 'a part of the group is not the fish');
  const none = {...open, bag_limit: 0};
  assert.equal(pickRule([none, group], ['2027-01-15']), none, 'no take stays no take');
});

test('closureOn: boat-only or beside a row that reads open is limited; a closure of every mode with none open is full', () => {
  const {closureOn} = planning;
  assert.equal(typeof closureOn, 'function', 'planning.ts exports closureOn');
  const row = (notes, extra = {}) => ({applies_as: 'group', area_notes: notes, season_open: null, season_close: null, bag_limit: null, ...extra});
  const nearshore = row('Mode: shore, boat. Closed window: 10-01 to 12-31.');
  const offshore = row('Mode: boat.', {season_open: '10-01', season_close: '12-31'});
  const boat = row('Mode: boat. Closed window: 01-01 to 03-31.');
  for (const rules of [[nearshore, offshore], [offshore, nearshore]]) {
    assert.equal(closureOn(rules, nearshore, '2027-10-15'), 'limited', 'the offshore season reads open beside it, in either order');
    assert.equal(closureOn(rules, nearshore, '2027-09-15'), null, 'outside its window');
  }
  assert.equal(closureOn([nearshore], nearshore, '2027-10-15'), 'full', 'no other row reads open');
  assert.equal(closureOn([nearshore, {...offshore, applies_as: 'species'}], nearshore, '2027-10-15'), 'full', 'only a row of the same level counts');
  assert.equal(closureOn([nearshore, {...offshore, area_notes: 'Mode: boat. Closed window: 10-01 to 12-31.'}], nearshore, '2027-10-15'), 'full',
    'a row closed that day does not count as open');
  assert.equal(closureOn([boat], boat, '2027-01-15'), 'limited', 'a boat-only closure leaves shore and dive/spear');
});

dbTest('Southern rockfish: photo ID and planning keep the closure\'s fish and mode; a full closure still reads closed', async t => {
  const {sql, db} = approved();
  t.after(() => sql.close());
  const reply = async (day, language = 'en') => (await answerFor(fishId('rockfish'), {db, region: REGION, now: noon(day), language})).text;
  const season = async (dates, key = 'rockfish', language = 'en') => seasonFor(db, REGION, key, key, dates, noon(dates[0]), language);

  const jan = await reply('2027-01-15');
  assert.match(jan, /Rockfish, lingcod, cabezon, greenlings: closed from a boat Jan 1 to Mar 31/, jan);
  assert.doesNotMatch(jan, /\bopen\b/i, jan);
  // The Oct-Dec nearshore closure row is "2026 only." (AGE-915, #4676): the photo ID reply quotes it in 2026, not in 2027.
  const oct = await reply('2026-10-15');
  assert.match(oct, /Nearshore rockfish, cabezon, greenlings: closed from a boat Oct 1 to Dec 31/, oct);
  assert.doesNotMatch(oct, /\bopen\b/i, oct);
  assert.doesNotMatch(await reply('2027-10-15'), /Oct 1 to Dec 31/, 'a 2026-only closure is not quoted in 2027');
  for (const day of ['2027-04-15', '2027-08-15']) assert.doesNotMatch(await reply(day), /closed/i, day);
  assert.match(await reply('2027-01-15', 'es'), /Rockfish, lingcod, cabezon, greenlings: cerrada desde embarcación del 1 ene al 31 mar/);

  // Boat versus shore/dive (January) and nearshore versus offshore (October 2026): planning knows neither the mode nor the
  // depth, so it says limited, names the closure, and never says the whole season is closed.
  const janSeason = await season(['2027-01-15']);
  assert.equal(janSeason.status, 'limited', janSeason.line);
  assert.match(janSeason.line, /limited closure that day \(Rockfish, lingcod, cabezon, greenlings: closed from a boat Jan 1 to Mar 31\)/, janSeason.line);
  assert.doesNotMatch(janSeason.line, /season is closed/, janSeason.line);
  const octSeason = await season(['2026-10-15']);
  assert.equal(octSeason.status, 'limited', octSeason.line);
  assert.match(octSeason.line, /\(Nearshore rockfish, cabezon, greenlings: closed from a boat Oct 1 to Dec 31\)/, octSeason.line);
  assert.equal((await season(['2026-09-30', '2026-10-01'])).status, 'limited', 'a trip that runs into the nearshore closure');
  const esLine = (await season(['2026-10-15'], 'rockfish', 'es')).line;
  assert.match(esLine, /cierre parcial ese día \(Nearshore rockfish, cabezon, greenlings: cerrada desde embarcación del 1 oct al 31 dic\)/, esLine);
  // In 2027 the 2026-only boat rows have lapsed (#4676): no 2026 closure is named, and the day is due for a double-check.
  for (const day of ['2027-04-15', '2027-08-15', '2027-10-15']) {
    const later = await season([day]);
    assert.deepEqual([later.status, later.stale], ['open', true], `${day}: ${later.line}`);
    assert.doesNotMatch(later.line, /Oct 1 to Dec 31/, later.line);
  }
  assert.deepEqual([(await season(['2026-08-15'])).status, (await season(['2026-08-15'])).stale], ['open', false], '2026 as before');

  // A closure of boat, shore and pier with no row reading open that day (the statewide winter salmon closure) is closed.
  const salmon = await season(['2026-12-20'], 'salmon');
  assert.equal(salmon.status, 'closed', salmon.line);
  assert.match(salmon.line, /season is closed for that day/);

  // The same January closure past its review date: still limited and named, and it says the rule is due for review.
  sql.prepare("UPDATE advisor_rules SET review_due='2020-01-01' WHERE area_notes LIKE '%Point Conception to U.S./Mexico border) Mode: boat. Closed window: 01-01 to 03-31.%'").run();
  const stale = await season(['2027-01-15']);
  assert.deepEqual([stale.status, stale.stale], ['limited', true], stale.line);
  assert.match(stale.line, /limited closure that day \(Rockfish, lingcod, cabezon, greenlings: closed from a boat Jan 1 to Mar 31\), but that rule is due for review/, stale.line);
});
