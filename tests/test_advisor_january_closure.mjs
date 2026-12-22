// AGE-915 (Duet task Grahammmm/duet-hermes#590): from January 1 a photo of a copper, canary or vermilion rockfish was
// answered "bag 1, open all year" and the trip plan said the season "shows open", while boats are closed January 1 to March
// 31 in all five groundfish areas. Each has a row of its own with a bag and no dates; the closure is on the rockfish group's
// row. In December every other rockfish, lingcod and cabezon could read "open all year" too, and the daily answer was sent
// rockfish with no closure. Every species in the table, one region per area, with and without the published feed.
// Source: CDFW Groundfish Summary, read 2026-12-22: "Jan 1 - Mar 31: Closed - unlawful to possess in all waters".
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const AREAS = ['crescent-city', 'fort-bragg-point-arena', 'point-reyes-pigeon', 'morro-bay', 'san-diego'];
globalThis.REGIONS = Object.fromEntries(AREAS.map(r => [r, read(`../regions/${r}/region.json`)]));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {closedWindow, expired, lookupGateRules} = await import('../server/advisor/answers/rules.ts');
const {answerFor} = await import('../server/advisor/answers/fishid.ts');
const {seasonFor} = await import('../server/advisor/answers/planning.ts');
const {dailyInputs} = await import('../server/advisor/answers/reports.ts');
const {ALL_SPECIES_KEYS} = await import('../server/advisor/vision/species.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NOW = Date.parse('2026-12-22T20:00:00Z');
const CLOCKS = ['2026-12-31T23:59:00-08:00', '2027-01-01T00:30:00-08:00', '2027-03-31T23:59:00-07:00', '2027-04-01T00:30:00-07:00'];
const CLOSED = ['2027-01-01', '2027-03-31'];
const BOAT_FISH = ['rockfish', 'copper', 'canary', 'vermilion', 'black', 'blue', 'gopher', 'bocaccio', 'chilipepper', 'lingcod', 'cabezon', 'kelp-greenling', 'rock-greenling'];
const NO_TAKE = ['yelloweye', 'cowcod', 'quillback', 'bronzespotted'];

for (const feed of [true, false]) {
  dbTest(`no answer says "open all year" over a closure, any species, area or clock (${feed ? 'feed + dataset' : 'dataset only'})`, async t => {
    const {sql, db} = advisorDatabase();
    t.after(() => sql.close());
    if (feed) sql.exec(importer.rulesSql(importer.importRows(NOW)));
    sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
    sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
    const photo = async (key, region, now) => (await answerFor({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}],
      needs_better_photo: false, reason: null, provider: 'claude', model: 'm', ms: 1}, {db, region, now, language: 'en'})).text;
    const keys = new Set([...ALL_SPECIES_KEYS, ...sql.prepare('SELECT DISTINCT species_key AS k FROM advisor_rules').all().map(r => r.k)]);
    let yearRound = 0;
    for (const region of AREAS) for (const at of CLOCKS) {
      const now = Date.parse(at), day = at.slice(0, 10);
      for (const key of keys) {
        const name = `${key} ${region} ${at}`, text = await photo(key, region, now), season = await seasonFor(db, region, key, key, [day], now, 'en');
        const rows = await lookupGateRules(db, {region, speciesKey: key, now});
        if (/open all year/.test(text)) {
          yearRound++;
          assert.ok(!rows.some(r => closedWindow(r) && !expired(r, day)), `${name}: ${text}`);
        }
        if (NO_TAKE.includes(key)) {
          assert.match(text, /no take\./, name);
          assert.equal(season.status, 'closed', name);
        } else if (BOAT_FISH.includes(key) && CLOSED.includes(day)) {
          assert.match(text, /closed from a boat Jan 1 to Mar 31/, `${name}: ${text}`);
          assert.equal(season.status, 'limited', `${name}: ${season.line}`);   // from a boat only: shore is not called closed
          assert.match(season.line, /closed from a boat Jan 1 to Mar 31/, name);
        } else if (BOAT_FISH.includes(key) && day === '2027-04-01') {
          assert.equal(season.stale, true, `${name}: the 2027 boat season is not reviewed`);
          assert.doesNotMatch(text, /\bbag \d|open /, `${name}: ${text}`);
        }
      }
    }
    assert.ok(yearRound > 0, 'control: a fish with no closure still reads "open all year"');
    // The Southern October to December closure is of nearshore fish: canary and vermilion stay open offshore.
    for (const key of ['canary', 'vermilion']) {
      assert.doesNotMatch(await photo(key, 'san-diego', Date.parse('2026-12-20T20:00:00Z')), /Nearshore/, key);
      assert.equal((await seasonFor(db, 'san-diego', key, key, ['2026-12-20'], NOW, 'en')).status, 'open', key);
    }
    // Other fish CDFW lists differently from what January answers said (Ocean Fishing Regulations, Southern, read 2026-12-22).
    const jan = Date.parse('2027-01-05T20:00:00Z'), plan = (key, region = 'san-diego') => seasonFor(db, region, key, key, ['2027-01-05'], jan, 'en');
    // Sheephead: "open year-round to divers and shore-based anglers"; boats Mar 1 to Dec 31. Never plainly closed.
    for (const region of AREAS) {
      assert.match((await plan('sheephead', region)).line, /limited closure that day \(.*closed from a boat Jan 1 to Feb 28\)/, region);
      assert.match(await photo('sheephead', region, jan), /12 in\. minimum, bag 2, .*closed from a boat Jan 1 to Feb 28/, region);
    }
    assert.equal((await seasonFor(db, 'san-diego', 'sheephead', 'sheephead', ['2026-12-28'], NOW, 'en')).status, 'open');
    // Leopard shark: "open year-round". Its row was reviewed for 2026: due for a check, not closed.
    for (const key of ['leopard-shark', 'bat-ray', 'jacksmelt']) assert.deepEqual([(await plan(key)).status, (await plan(key)).stale], ['open', true], key);
    // Giant sea bass: "closed year-round". The photo reply keeps "no take" in 2027.
    assert.match(await photo('giant-sea-bass', 'san-diego', jan), /no take\./);
    assert.equal((await plan('giant-sea-bass')).status, 'closed');
    // The daily answer's facts: in January rockfish and lingcod are to double-check, never open.
    const facts = async date => (await dailyInputs({DB: db}, 'morro-bay', date, {feeds: async () => { throw Error('offline'); }}, Date.parse(`${date}T20:00:00Z`))).rules;
    for (const key of ['rockfish', 'lingcod']) {
      assert.deepEqual((await facts('2027-01-02')).find(r => r.species_key === key), {species_key: key, open: null, stale: true});
      assert.equal((await facts('2026-12-28')).find(r => r.species_key === key).stale, false, 'December is as before');
    }
  });
}
