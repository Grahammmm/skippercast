// AGE-7408: the trip plan never reads "open" inside the Dungeness health closure, Reading Rock to Cape Mendocino, which has
// no end date. Before: Humboldt Bay and Trinidad read "shows open, double-check" from January 2.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const REGIONS = ['crescent-city', 'trinidad-klamath', 'humboldt-bay-cape-mendocino'];
globalThis.REGIONS = Object.fromEntries(REGIONS.map(id => [id, read(`../regions/${id}/region.json`)]));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {seasonFor} = await import('../server/advisor/answers/planning.ts');
const importer = await import('../scripts/advisor/import-rules.mjs');

const NOW = Date.parse('2026-12-23T18:00:00Z');

test('Dungeness: closed inside the health closure, part closed where it crosses the region, unchanged outside it',
  {skip: sqliteUnavailable ?? false}, async t => {
    const {db, sql} = advisorDatabase();
    t.after(() => sql.close());
    sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
    const plan = (region, date, language = 'en') => seasonFor(db, region, 'dungeness', 'Dungeness crab', [date], NOW, language);
    for (const date of ['2027-01-01', '2027-01-02', '2027-02-15']) {
      const bay = await plan('humboldt-bay-cape-mendocino', date);
      assert.equal(bay.status, 'closed', date);
      assert.match(bay.line, /shows closed for that day.*double-check/, date);
      const trinidad = await plan('trinidad-klamath', date);
      assert.equal(trinidad.status, 'limited', date);
      assert.match(trinidad.line, /closed from 40°10′ N to 41°17\.6′ N until CDFW lifts it/, date);
    }
    // The open part north of Reading Rock still has the trap ban to 8:01 a.m. on January 2: both limits, both sources.
    for (const dates of [['2027-01-01'], ['2027-01-02'], ['2027-01-02', '2027-01-03']]) {
      const both = await seasonFor(db, 'trinidad-klamath', 'dungeness', 'Dungeness crab', dates, NOW, 'en');
      assert.match(both.line, /closed from 40°10′ N to 41°17\.6′ N until CDFW lifts it; Crab trap prohibition until 8:01 a\.m\. Jan 2, 2027/, String(dates));
      assert.equal(both.also.length, 1, String(dates));
      assert.match(both.also[0].source_url, /^https:\/\//);
    }
    const after = await plan('trinidad-klamath', '2027-01-03');
    assert.equal(after.status, 'limited');
    assert.doesNotMatch(after.line, /trap/i, 'the ban has ended');
    assert.equal(after.also, undefined);
    assert.equal((await plan('crescent-city', '2027-01-03')).status, 'open', 'north of Reading Rock, after the trap ban');
    assert.match((await plan('trinidad-klamath', '2027-01-02', 'es')).line, /hasta que CDFW lo levante/);
  });
