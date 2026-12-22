// AGE-915 (Duet task Grahammmm/duet-hermes#347): a 2026 rule must not read as the current rule on Jan 1, 2027. The published
// feed's rows and the 2026 table, every row approved on 2026-12-21 with the review date the admin gives it (90 days on, so past the new year), is
// read at the five rollover instants. Before the fix 11 species pages printed "2026 only." rows, ended salmon windows and
// the 2026 Pacific halibut season with no "under review", port chips read Pacific halibut "closed" for 2027, and
// get_rules gave a December question about a January trip the 2026 seasons as current. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const AREAS = ['crescent-city', 'fort-bragg-point-arena', 'bodega-point-reyes', 'morro-bay', 'southern-california'];
globalThis.REGIONS = Object.fromEntries(AREAS.map(id => [id, read(`../regions/${id}/region.json`)]));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';

const importer = await import('../scripts/advisor/import-rules.mjs');
const {reviewDue} = await import('../server/advisor/admin/rules.ts');
const {isStale, yearEnded} = await import('../server/advisor/answers/rules.ts');
const {getRules} = await import('../server/advisor/tools/get_rules.ts');
const {portSeasons, portSpeciesKeys} = await import('../server/advisor/pages/port.ts');
const {speciesPage} = await import('../server/advisor/pages/species.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const APPROVED = Date.parse('2026-12-21T18:00:00Z');
// 23:00 Dec 31 and 00:00 Jan 1 Pacific, the same clock times in UTC (both still Dec 31 in California), and Apr 1.
const DEC = ['2026-12-31T23:00:00Z', '2027-01-01T00:00:00Z', '2027-01-01T07:00:00Z'].map(Date.parse);
const JAN = Date.parse('2027-01-01T08:00:00Z'), APR = Date.parse('2027-04-01T07:00:00Z');

function approved() {
  const {sql, db} = advisorDatabase();
  sql.exec(importer.rulesSql(importer.importRows(APPROVED)));
  sql.exec(importer.rulesSql(importer.datasetRows(APPROVED), {origin: importer.DATASET_ORIGIN}));
  const set = sql.prepare("UPDATE advisor_rules SET status='active',updated_by='admin',reviewed_at=?,review_due=? WHERE id=?");
  for (const r of sql.prepare('SELECT id,season_close FROM advisor_rules').all()) set.run(new Date(APPROVED).toISOString(), reviewDue(APPROVED, r.season_close), r.id);
  return db;
}
const halibut = {season_open: '2026-04-01', season_close: '2026-11-15', bag_limit: 1, area_notes: null, status: 'active',
  review_due: '2027-03-21'};

test('a dated season is that year\'s rule after it closes and says nothing about the next year', () => {
  assert.equal(yearEnded(halibut, '2026-12-31'), false);
  assert.equal(yearEnded(halibut, '2027-01-01'), true);
  assert.equal(isStale(halibut, '2026-12-31'), false);
  assert.equal(isStale(halibut, '2027-01-01'), true);
  // A recurring season and a season that spans the new year are unchanged.
  const crab = {...halibut, season_open: '2026-11-07', season_close: '2027-06-30'};
  const annual = {...halibut, season_open: '11-01', season_close: '03-31'};
  for (const row of [crab, annual]) for (const day of ['2026-12-31', '2027-01-01']) {
    assert.equal(isStale(row, day), false);
  }
});

dbTest('species pages: from Jan 1 Pacific every 2026-only or ended row is under review, with its source link', async () => {
  const env = {DB: approved()}, settings = {regionDefault: 'morro-bay', enabled: true};
  const ENDED = /2026 only\.|Closed window: 2026-\d\d-\d\d to 2026-|to (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d+, 2026/;
  const current = async (key, now) => ((await speciesPage(env, key, 'en', settings, {clock: () => now})).match(/<article class="adv-rule[^]*?<\/article>/g) ?? [])
    .filter(card => !card.includes('is-stale') && ENDED.test(card.replace(/<[^>]+>/g, ' ')));
  for (const key of ['rockfish', 'cabezon', 'salmon', 'pacific-halibut', 'lobster']) {
    for (const now of [JAN, APR]) assert.deepEqual(await current(key, now), [], `${key} at ${new Date(now).toISOString()}`);
  }
  for (const now of DEC) assert.ok((await current('rockfish', now)).length, 'the 2026 season is still the rule on Dec 31 Pacific');
  const page = await speciesPage(env, 'pacific-halibut', 'en', settings, {clock: () => JAN});
  const stale = page.match(/<article class="adv-rule is-stale[^]*?<\/article>/g) ?? [];
  assert.ok(stale.length && stale.every(card => /href="https:\/\//.test(card)));
});

dbTest('port season chips: a 2026 season gives no 2027 open or closed', async () => {
  const db = approved();
  const chip = async (region, key, now, day) => (await portSeasons(db, region, [key], day, now))[0];
  for (const now of DEC) assert.equal(await chip('crescent-city', 'pacific-halibut', now, '2026-12-31'), 'closed');
  assert.equal(await chip('crescent-city', 'pacific-halibut', JAN, '2027-01-01'), 'review');
  for (const region of AREAS) for (const key of ['rockfish', 'lingcod', 'salmon'].filter(k => portSpeciesKeys(region).includes(k)))
    assert.notEqual(await chip(region, key, JAN, '2027-01-01'), 'open', `${region} ${key}`);
});

dbTest('get_rules: a season that ended before the trip day is stale, asked in December or in January', async () => {
  const db = approved();
  for (const [now, date] of [[Date.parse('2026-12-28T20:00:00Z'), '2027-01-05'], [JAN, undefined]]) for (const region of AREAS) {
    for (const species_key of portSpeciesKeys(region)) {
      const {result} = await getRules.run({species_key, region, date}, {db, now, contact: {home_port: null}, settings: {}});
      const ended = result.rules.filter(r => r.season_close?.length === 10 && r.season_close < '2027-01-01');
      assert.deepEqual(ended.filter(r => !r.stale), [], `${region} ${species_key}`);
      if (ended.length) assert.equal(result.any_stale, true);
      assert.ok(result.link.startsWith('{{link:rules'));
    }
  }
});
