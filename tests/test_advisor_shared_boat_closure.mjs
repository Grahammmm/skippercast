// AGE-915 (duet-hermes #590): copper, canary and vermilion have a limit row of their own with no dates, and their boat closure
// is on the rockfish rows, so on January 1 the photo reply said "bag 1, open all year" and the planning season read open.
// Every species in the table, every rule area, with and without the published feed's rows, around each edge of the closure.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const dir = new URL('../regions/', import.meta.url);
globalThis.REGIONS = Object.fromEntries(readdirSync(dir).filter(d => existsSync(new URL(`${d}/region.json`, dir))).map(d => [d, read(`../regions/${d}/region.json`)]));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {answerFor} = await import('../server/advisor/answers/fishid.ts');
const {seasonFor} = await import('../server/advisor/answers/planning.ts');
const {closedOn, closedWindow, lookupGateRules} = await import('../server/advisor/answers/rules.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NOW = Date.parse('2026-12-22T20:00:00Z');
const AREAS = {Southern: 'san-diego', Central: 'morro-bay', 'San Francisco': 'point-reyes-pigeon', Mendocino: 'fort-bragg-point-arena', Northern: 'crescent-city'};
// Pacific time: December 31 at 23:59, January 1 at 00:30, mid-January, the last day of the closure and April 1.
const CLOCKS = {'2026-12-31': '2027-01-01T07:59:00Z', '2027-01-01': '2027-01-01T08:30:00Z', '2027-01-15': '2027-01-15T20:00:00Z', '2027-03-31': '2027-04-01T06:59:00Z', '2027-04-01': '2027-04-01T07:30:00Z'};
const ROCKFISH = ['copper', 'canary', 'vermilion', 'bocaccio', 'chilipepper', 'black', 'blue', 'gopher', 'rockfish'], NAMED = ['lingcod', 'cabezon', 'kelp-greenling'];
const NO_TAKE = ['yelloweye', 'cowcod', 'quillback', 'bronzespotted'];

function approved(t, feed) {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  if (feed) sql.exec(importer.rulesSql(importer.importRows(NOW)));
  sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
  return {sql, db,
    photo: async (key, region, at, language = 'en') => (await answerFor({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}], needs_better_photo: false, reason: null, provider: 'claude', model: 'm', ms: 1},
      {db, region, now: Date.parse(at), language})).text,
    season: (key, region, day, at) => seasonFor(db, region, key, key, [day], Date.parse(at), 'en')};
}

for (const feed of [true, false]) {
  const data = feed ? 'feed + dataset' : 'dataset only';

  dbTest(`January to March (${data}): every rockfish, lingcod, cabezon and greenling names the boat closure, in every area`, async t => {
    const {photo, season} = approved(t, feed);
    for (const [area, region] of Object.entries(AREAS)) for (const key of [...ROCKFISH, ...NAMED]) for (const day of ['2027-01-01', '2027-01-15', '2027-03-31']) {
      const where = `${key}, ${area}, ${day}`, text = await photo(key, region, CLOCKS[day]), s = await season(key, region, day, CLOCKS[day]);
      assert.match(text, /closed from a boat Jan 1 to Mar 31/, `${where}: ${text}`);
      assert.doesNotMatch(text, /\bopen\b/i, `${where}: ${text}`);
      assert.equal(s.status, 'limited', `${where}: ${s.line}`);           // closed to boats, not to shore anglers
      assert.match(s.line, /closed from a boat Jan 1 to Mar 31/, `${where}: ${s.line}`);
      assert.equal(s.stale, false, `${where}: a closure that holds every year is quoted as it stands`);
    }
  });

  dbTest(`the fish keeps its own limit beside the closure (${data})`, async t => {
    const {photo} = approved(t, feed);
    assert.match(await photo('copper', 'morro-bay', CLOCKS['2027-01-01']), /: bag 1, Rockfish, lingcod, cabezon, greenlings: closed from a boat Jan 1 to Mar 31\./);
    assert.match(await photo('vermilion', 'crescent-city', CLOCKS['2027-01-01']), /: bag 4, Rockfish, lingcod, cabezon, greenlings - boat closed season: closed from a boat/);
  });

  dbTest(`the January sweep (${data}): sheephead, crab and surfperch quote the fish's own rule`, async t => {
    const {photo, season} = approved(t, feed), day = '2027-01-01', at = CLOCKS[day];
    for (const [area, region] of Object.entries(AREAS)) {
      // Sheephead: boats Mar 1 to Dec 31, shore anglers and divers all year. It read plainly "closed".
      const text = await photo('sheephead', region, at), s = await season('sheephead', region, day, at);
      assert.match(text, /12 in\. minimum, bag 2, California sheephead - boat-based angling: closed from a boat Jan 1 to Feb 28\./, `${area}: ${text}`);
      assert.equal(s.status, 'limited', `${area}: ${s.line}`);
      assert.match(s.line, /closed from a boat Jan 1 to Feb 28/);
      assert.equal((await season('sheephead', region, '2027-03-01', '2027-03-01T20:00:00Z')).status, 'open', area);
      // The family's bag, with the redtail size limit kept: it read the size alone, with no bag.
      assert.match(await photo('surfperch', region, at), /: 10\.5 in\. minimum, bag 20, open all year\./, area);
    }
    // The trap prohibition is a gear rule, not the season: these read "opens Nov 7; closing date not listed".
    assert.match(await photo('dungeness', 'morro-bay', at), /5\.75 in\. minimum, bag 10, open Nov 7 to Jun 30\./);
    assert.match(await photo('dungeness', 'crescent-city', at), /5\.75 in\. minimum, bag 10, open Nov 7 to Jul 30\./);
    for (const region of ['humboldt-bay-cape-mendocino', 'trinidad-klamath']) {
      const text = await photo('dungeness', region, at), s = await season('dungeness', region, day, at);
      assert.match(text, /double-check with CDFW/, `${region} (domoic acid closure): ${text}`);
      assert.equal(s.stale, true, `${region}: ${s.line}`);
    }
  });

  dbTest(`no fish with a closure anywhere in its rows says "open all year", on any day (${data})`, async t => {
    const {sql, db, photo} = approved(t, feed);
    const keys = sql.prepare('SELECT DISTINCT species_key k FROM advisor_rules ORDER BY 1').all().map(r => r.k);
    assert.ok(keys.length > 30);
    let checked = 0;
    for (const region of Object.values(AREAS)) for (const key of new Set([...keys, ...ROCKFISH])) for (const [day, at] of Object.entries(CLOCKS)) {
      const rows = await lookupGateRules(db, {region, speciesKey: key, now: Date.parse(at)});
      if (!rows.some(r => /^\d\d-\d\d$/.test(closedWindow(r)?.from ?? ''))) continue;
      checked++;
      assert.doesNotMatch(await photo(key, region, at), /open all year/, `${key}, ${region}, ${day}`);
    }
    assert.ok(checked > 300, `${checked} answers checked`);
  });

  dbTest(`April 1, 2027 (${data}): the 2026 boat season has lapsed, so nothing reads as plainly open`, async t => {
    const {photo, season} = approved(t, feed);
    for (const region of Object.values(AREAS)) for (const key of [...ROCKFISH, ...NAMED]) {
      const text = await photo(key, region, CLOCKS['2027-04-01']), s = await season(key, region, '2027-04-01', CLOCKS['2027-04-01']);
      assert.match(text, /due for review, so double-check with CDFW/, `${key} ${region}: ${text}`);
      assert.equal(s.stale, true, `${key} ${region}: ${s.line}`);
    }
  });

  dbTest(`a no-take rockfish never reads open (${data})`, async t => {
    const {photo, season} = approved(t, feed);
    for (const region of Object.values(AREAS)) for (const key of NO_TAKE) for (const [day, at] of Object.entries(CLOCKS)) {
      assert.doesNotMatch(await photo(key, region, at), /\bopen\b/i, `${key} ${region} ${day}`);
      assert.equal((await season(key, region, day, at)).status, 'closed', `${key} ${region} ${day}`);
    }
  });
}

dbTest('the southern nearshore closure (October to December) binds copper, not canary or vermilion', async t => {
  const {photo, season} = approved(t, false);
  const at = '2026-11-15T20:00:00Z';
  assert.match(await photo('copper', 'san-diego', at), /closed from a boat Oct 1 to/);
  for (const key of ['canary', 'vermilion']) {
    assert.doesNotMatch(await photo(key, 'san-diego', at), /Nearshore|Oct 1/, key);
    assert.equal((await season(key, 'san-diego', '2026-11-15', at)).status, 'open', key);
  }
});

dbTest('fish with no closure are untouched: scorpionfish, sanddab and California halibut stay open in January', async t => {
  const {db, photo, season} = approved(t, true);
  for (const region of Object.values(AREAS)) for (const key of ['scorpionfish', 'sanddab', 'halibut']) {
    const rows = await lookupGateRules(db, {region, speciesKey: key, now: NOW});
    assert.ok(!rows.some(r => closedOn(r, '2027-01-01')), `${key} ${region} has no closure row`);
    assert.doesNotMatch(await photo(key, region, CLOCKS['2027-01-01']), /closed/, `${key} ${region}`);
    assert.equal((await season(key, region, '2027-01-01', CLOCKS['2027-01-01'])).status, 'open', `${key} ${region}`);
  }
});
