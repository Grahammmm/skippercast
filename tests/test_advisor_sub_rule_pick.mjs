// AGE-915 / AGE-2378 item 4: a sub-rule row (isSubRule) is a different limit inside its window, not a season. The 2026
// table's Southern white seabass spring row (1 fish, 03-15 to 06-15, "Seasonal sub-rule of the statewide 3-fish rule") sits
// beside the statewide 3-fish row (PR #4544 adds that Southern copy). Read as a season, a quoted sub-rule made the photo ID
// say "bag 1; open Mar 15 to Jun 15" and the planning season and the daily answer say closed in December, though the fish
// is open all year; and the rules table orders the two rows only by key and label, so with the statewide copy first the
// photo ID said "bag 3" in the spring. End to end on the committed table seeded as the deploy seeds it (the ordinary
// import), and with the Southern statewide copy placed before (the converter's order) and after the sub-rule, every row
// approved: in its window the sub-rule is quoted (the stricter bag), outside it the statewide row.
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
const {isSubRule} = await import('../server/advisor/score/legal.ts');
const {answerFor, pickRule, limitRow} = await import('../server/advisor/answers/fishid.ts');
const {seasonFor, planningBrief} = await import('../server/advisor/answers/planning.ts');
const {dailyInputs} = await import('../server/advisor/answers/reports.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const REGION = 'southern-california';
const PORT = 'santa-barbara';
const noon = day => Date.parse(`${day}T20:00:00Z`);
const fishId = key => ({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}], needs_better_photo: false, reason: null,
  provider: 'claude', model: 'm', ms: 1});

const TABLE = read('../catalog/advisor/ca-rules-2026.json');
const SUB = TABLE.find(r => r.id === 'ca-wsb-white-seabass-south-of-point-conception-spring-all-2026');
const CENTRAL = TABLE.find(r => r.id === 'ca-wsb-white-seabass-statewide-all-2026' && r.jurisdiction === 'california-central');
const SOUTH = {...CENTRAL, jurisdiction: 'california-southern'};
/** The committed table as the deploy reads it, or with the Southern statewide copy right before or after the sub-rule. */
function table(order) {
  if (order === 'committed') return undefined;
  const rest = TABLE.filter(r => r !== SUB && !(r.id === SOUTH.id && r.jurisdiction === SOUTH.jurisdiction));
  const at = TABLE.indexOf(SUB);
  return [...rest.slice(0, at), ...(order === 'before' ? [SOUTH, SUB] : [SUB, SOUTH]), ...rest.slice(at)];
}
const OUTSIDE = ['2026-12-20', '2027-03-14', '2027-06-16'], INSIDE = ['2027-03-15', '2027-04-15', '2027-06-15'];
const CROSSING = [['2027-03-14', '2027-03-15'], ['2027-06-15', '2027-06-16'], ['2027-03-15', '2027-03-14'], ['2027-06-16', '2027-06-15']];

test('pickRule and limitRow: a sub-rule is quoted only inside its window, in either order; alone, it is still quoted', () => {
  assert.ok(SUB && CENTRAL && isSubRule(SUB) && !isSubRule(CENTRAL));
  assert.ok(TABLE.some(r => r.id === SOUTH.id && r.jurisdiction === SOUTH.jurisdiction), 'the committed table has the Southern copy');
  const sub = {...SUB, applies_as: 'species'}, statewide = {...SOUTH, applies_as: 'species'};
  for (const rows of [[sub, statewide], [statewide, sub]]) {
    for (const pick of [pickRule, limitRow]) {
      for (const day of OUTSIDE) assert.equal(pick(rows, [day]), statewide, day);
      for (const day of INSIDE) assert.equal(pick(rows, [day]), sub, day);
      assert.equal(pick(rows, ['2027-03-10', '2027-03-20']), sub, 'a trip that runs into the window');
      assert.equal(pick(rows), statewide, 'no dates: the statewide row');
    }
  }
  assert.equal(pickRule([sub], ['2026-12-20']), sub, 'no other row: the sub-rule as before');
  assert.equal(limitRow([sub], ['2026-12-20']), sub);
  assert.equal(limitRow([], ['2026-12-20']), null);
});

for (const order of ['committed', 'before', 'after']) {
  dbTest(`Southern white seabass (${order === 'committed' ? 'the ordinary import' : `statewide copy ${order} the sub-rule`}): photo ID, planning and the daily answer read the sub-rule only in its window`, async t => {
    const now = Date.parse('2026-12-12T18:00:00Z');
    const {sql, db} = advisorDatabase();
    t.after(() => sql.close());
    sql.exec(importer.rulesSql(importer.datasetRows(now, table(order)), {origin: importer.DATASET_ORIGIN}));
    sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
    const reply = async day => (await answerFor(fishId('white-seabass'), {db, region: REGION, now: noon(day), language: 'en'})).text;
    const season = async dates => (await seasonFor(db, REGION, 'white-seabass', 'white seabass', dates, noon(dates[0]), 'en')).status;
    const daily = async day => (await dailyInputs({DB: db}, PORT, day, {feeds: async () => null}, noon(day))).rules.find(r => r.species_key === 'white-seabass');

    for (const day of OUTSIDE) {
      const text = await reply(day);
      assert.match(text, /bag 3/, `${day}: ${text}`);
      assert.doesNotMatch(text, /bag 1|Mar 15/, `${day}: ${text}`);
      assert.equal(await season([day]), 'open', day);
      assert.deepEqual(await daily(day), {species_key: 'white-seabass', open: true, stale: false}, day);
    }
    for (const day of INSIDE) {
      const text = await reply(day);
      assert.match(text, /bag 1/, `${day}: ${text}`);
      assert.doesNotMatch(text, /bag 3/, `${day}: ${text}`);
      assert.equal(await season([day]), 'open', day);
      assert.deepEqual(await daily(day), {species_key: 'white-seabass', open: true, stale: false}, day);
    }
    // #4544 RETURN: a trip across either edge of the window quotes the sub-rule (pickRule) but is still open: each day is
    // read against its own row, so the days outside the window are not closed by the sub-rule's dates.
    for (const dates of CROSSING) assert.equal(await season(dates), 'open', dates.join(' '));
    // Nearest allowed result: a day whose own row really reads closed still closes the trip (the statewide row cut to
    // Jan 1-Jun 15 here, so Jun 16 is out of season while Jun 15 keeps the sub-rule).
    sql.prepare("UPDATE advisor_rules SET season_close='06-15' WHERE species_key='white-seabass' AND bag_limit=3").run();
    for (const dates of [['2027-06-15', '2027-06-16'], ['2027-06-16', '2027-06-15']]) assert.equal(await season(dates), 'closed', dates.join(' '));
    assert.equal(await season(['2027-06-14', '2027-06-15']), 'open');
  });
}

// Two-day trips across each edge of the spring window, and the planning brief's real weekends across them (Sat Mar 14 +
// Sun Mar 15 2026, Sat Jun 15 + Sun Jun 16 2030), asked on the Thursday before.
const WEEKENDS = [['2026-03-12', ['2026-03-14', '2026-03-15']], ['2030-06-13', ['2030-06-15', '2030-06-16']]];
for (const order of ['committed', 'before', 'after']) {
  dbTest(`Southern white seabass planning brief (${order === 'committed' ? 'the ordinary import' : `statewide copy ${order} the sub-rule`}): a weekend across either edge of the spring limit reads open`, async t => {
    const {sql, db} = advisorDatabase();
    t.after(() => sql.close());
    sql.exec(importer.rulesSql(importer.datasetRows(Date.parse('2026-12-12T18:00:00Z'), table(order)), {origin: importer.DATASET_ORIGIN}));
    sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
    for (const [asked, weekend] of WEEKENDS) {
      for (const language of ['en', 'es']) {
        const out = await planningBrief({DB: db}, {port: PORT, date: 'this weekend', species: 'white seabass'}, {now: noon(asked), language, deps: {feeds: async () => null}});
        assert.equal(out.error, undefined, asked);
        assert.deepEqual(out.dates, weekend, asked);
        const {season} = out.planning;
        assert.equal(season.status, 'open', `${weekend.join(' ')} ${language}: ${season.line}`);
        assert.equal(season.stale, false);
        assert.doesNotMatch(season.line, /closed|cerrad/i, `${weekend.join(' ')} ${language}: ${season.line}`);
      }
    }
  });
}

dbTest('Southern white seabass with the published feed seeded first: in the spring window the sub-rule still wins', async t => {
  const now = Date.parse('2026-12-12T18:00:00Z');
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.importRows(now)));
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
  for (const day of INSIDE) {
    const text = (await answerFor(fishId('white-seabass'), {db, region: REGION, now: noon(day), language: 'en'})).text;
    assert.match(text, /bag 1/, `${day}: ${text}`);
    assert.doesNotMatch(text, /bag 3/, `${day}: ${text}`);
    assert.equal((await dailyInputs({DB: db}, PORT, day, {feeds: async () => null}, noon(day))).rules.find(r => r.species_key === 'white-seabass').open, true, day);
  }
});
