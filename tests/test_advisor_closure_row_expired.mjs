// AGE-915 (follow-up to 6bbff11c, run 184 (a)): the 2026 rules table files several salmon closures as rows with no season
// bounds and no bag, only a dated closed window ("Closed window: 2026-05-01 to 2026-05-15."; the statewide row runs
// 2026-11-01 to 2027-04-02, and to 2027-04-30 in the KMZ). When no row states a 2027 season, the planning season read the first such row after its
// window had ended as a year-round row (no bounds, no bag) and said the season "shows open" from 2027-04-03 in the
// Northern, Mendocino, San Francisco and Southern areas, and the photo ID reply quoted last year's window ("closed May 1
// to May 15") as if it were this year's. Such a row is now read as expired once its dated window has ended, as a dated
// season row is (#4544): closed and due for a double-check, never open. On the committed table seeded as the deploy seeds
// it (and with the published feed too), every row approved.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const REGIONS = ['trinidad-klamath', 'fort-bragg-point-arena', 'point-reyes-pigeon', 'morro-bay', 'southern-california'];
globalThis.REGIONS = Object.fromEntries(REGIONS.map(r => [r, read(`../regions/${r}/region.json`)]));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {answerFor, expired} = await import('../server/advisor/answers/fishid.ts');
const {seasonFor} = await import('../server/advisor/answers/planning.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const noon = day => Date.parse(`${day}T20:00:00Z`);
const fishId = key => ({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}], needs_better_photo: false, reason: null,
  provider: 'claude', model: 'm', ms: 1});

function approved(feed) {
  const now = Date.parse('2026-12-12T18:00:00Z');
  const {sql, db} = advisorDatabase();
  if (feed) sql.exec(importer.rulesSql(importer.importRows(now)));
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
  return {sql, db};
}

test('a row with only a dated closed window expires after it; recurring windows and rows with a season or a bag do not', () => {
  const row = (notes, extra = {}) => ({season_open: null, season_close: null, bag_limit: null, area_notes: notes, ...extra});
  const may = row('KMZ Mode: boat, shore, pier. Closed window: 2026-05-01 to 2026-05-15.');
  assert.equal(expired(may, '2026-04-30'), false);
  assert.equal(expired(may, '2026-05-15'), false);
  assert.equal(expired(may, '2026-05-16'), true);
  assert.equal(expired(may, '2027-04-03'), true);
  assert.equal(expired(row('Mode: boat. Closed window: 01-01 to 03-31.'), '2027-04-03'), false, 'a recurring window never expires');
  assert.equal(expired(row('Closed window: 2026-05-01 to 2026-05-15.', {bag_limit: 2}), '2027-04-03'), false, 'a row with a bag states a season');
  assert.equal(expired(row('No closed window.'), '2027-04-03'), false, 'a row with no bounds and no window is year-round');
  // A dated season row still expires after its close, as before (#4544).
  assert.equal(expired({season_open: '2026-06-13', season_close: '2026-07-19', bag_limit: 2, area_notes: ''}, '2026-07-20'), true);
});

for (const feed of [false, true]) {
  dbTest(`salmon after the statewide closed window (${feed ? 'feed + dataset' : 'dataset only'}): never "shows open"`, async t => {
    const {sql, db} = approved(feed);
    t.after(() => sql.close());
    for (const region of REGIONS) {
      // Inside the statewide window the closure is read as it is: closed, not a double-check. The window ends 2027-04-02
      // except in the KMZ (Northern, trinidad-klamath), where the 2027 opener is May 1 (14 CCR 27.80(f)(1)(A)).
      const end = region === 'trinidad-klamath' ? '2027-04-30' : '2027-04-02';
      for (const day of [...new Set(['2027-04-02', end])]) {
        const inside = await seasonFor(db, region, 'salmon', 'salmon', [day], noon(day), 'en');
        assert.equal(inside.status, 'closed', `${region} ${day}: ${inside.line}`);
        assert.equal(inside.stale, false, `${region} ${day}: ${inside.line}`);
      }
      for (const day of ['2027-04-03', '2027-05-15', '2027-08-01']) {
        const s = await seasonFor(db, region, 'salmon', 'salmon', [day], noon(day), 'en');
        assert.equal(s.status, 'closed', `${region} ${day}: ${s.line}`);
        assert.doesNotMatch(s.line, /\bopen\b/, `${region} ${day}: ${s.line}`);
        const reply = (await answerFor(fishId('salmon'), {db, region, now: noon(day), language: 'en'})).text;
        assert.doesNotMatch(reply, /\bopen\b/i, `${region} ${day}: ${reply}`);
        if (!feed && day > end) {
          // No 2027 row states the season yet, so the answer is a double-check, not last year's dates.
          assert.equal(s.stale, true, `${region} ${day}: ${s.line}`);
          assert.match(s.line, /due for review, so double-check/, `${region} ${day}: ${s.line}`);
          assert.match(reply, /due for review/, `${region} ${day}: ${reply}`);
          assert.doesNotMatch(reply, /closed (Apr|May|Aug|Sep|Nov) \d/, `${region} ${day}: ${reply}`);
        }
      }
    }
  });
}
