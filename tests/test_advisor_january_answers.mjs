// AGE-915 (duet-hermes #596): three January answers left after the boat closure fix. From January 1 the giant sea bass photo
// dropped "no take", the trip plan called leopard shark and other all-year fish closed, and the daily answer was sent rockfish
// and lingcod with no closure. Every fish in the table, with and without the published feed, around New Year and on April 1.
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
const {dailyInputs} = await import('../server/advisor/answers/reports.ts');
const {dailyPrompt} = await import('../server/advisor/prompts/daily.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const NOW = Date.parse('2026-12-22T20:00:00Z');
const PORTS = {'san-diego': 'san-diego', 'morro-bay': 'morro-bay', 'point-reyes-pigeon': 'pillar-point', 'fort-bragg-point-arena': 'noyo-harbor', 'crescent-city': 'crescent-city'};
// Pacific time: December 31 at 23:59, January 1 at noon, January 2 at 8:00 and 8:01 (the crab trap ban ends), April 1 at noon.
const CLOCKS = [['2026-12-31', '2027-01-01T07:59:00Z'], ['2027-01-01', '2027-01-01T20:00:00Z'], ['2027-01-02', '2027-01-02T16:00:00Z'], ['2027-01-02', '2027-01-02T16:01:00Z'], ['2027-04-01', '2027-04-01T19:00:00Z']];
const NEW_YEAR = CLOCKS.slice(1, 4), ALL_YEAR = ['leopard-shark', 'bat-ray', 'jacksmelt', 'white-croaker', 'monkeyface-prickleback'];

function approved(t, feed) {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  if (feed) sql.exec(importer.rulesSql(importer.importRows(NOW)));
  sql.exec(importer.rulesSql(importer.datasetRows(NOW), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
  return {sql, db,
    photo: async (key, region, at, language = 'en') => (await answerFor({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}], needs_better_photo: false, reason: null, provider: 'claude', model: 'm', ms: 1},
      {db, region, now: Date.parse(at), language})).text,
    season: (key, region, day, at) => seasonFor(db, region, key, key, [day], Date.parse(at), 'en'),
    daily: async (region, day, at) => (await dailyInputs({DB: db}, PORTS[region], day, {feeds: async () => null}, Date.parse(at))).rules};
}

for (const feed of [true, false]) {
  const data = feed ? 'feed + dataset' : 'dataset only';

  dbTest(`a no-take fish says "no take" at every moment, lapsed or not (${data})`, async t => {
    const {sql, photo} = approved(t, feed);
    const none = sql.prepare("SELECT species_key k FROM advisor_rules GROUP BY 1 HAVING max(coalesce(bag_limit,1))=0").all().map(r => r.k);
    assert.ok(none.includes('giant-sea-bass') && none.length > 3, none.join());
    for (const region of Object.keys(PORTS)) for (const key of none) for (const [, at] of CLOCKS) {
      const text = await photo(key, region, at);
      assert.match(text, /: no take\b/, `${key} ${region} ${at}: ${text}`); assert.doesNotMatch(text, /\bopen\b|due for review/i, `${key} ${region} ${at}`);
    }
    assert.match(await photo('giant-sea-bass', 'san-diego', NEW_YEAR[0][1], 'es'), /no se puede quedar/);
  });

  dbTest(`a lapsed rule with a limit is still not quoted (${data})`, async t => {
    const {photo} = approved(t, feed);
    const text = await photo('leopard-shark', 'san-diego', NEW_YEAR[0][1]);
    assert.match(text, /due for review, so double-check with CDFW/); assert.doesNotMatch(text, /bag 3|open/);
  });

  dbTest(`a fish open all year is due for a check from January 1, never "closed" (${data})`, async t => {
    const {season} = approved(t, feed);
    for (const region of Object.keys(PORTS)) for (const key of ALL_YEAR) for (const [day, at] of CLOCKS) {
      const s = await season(key, region, day, at);
      assert.equal(s.status, 'open', `${key} ${region} ${at}: ${s.line}`);
      if (day > '2026-12-31') assert.equal(s.stale, true, `${key} ${region} ${at} is to double-check`);
    }
    assert.match((await season('leopard-shark', 'san-diego', '2027-01-01', NEW_YEAR[0][1])).line, /shows open, but that rule is due for review, so double-check before you go/);
  });

  dbTest(`a no-take fish and a dated season that ended stay closed (${data})`, async t => {
    const {season} = approved(t, feed);
    for (const [day, at] of NEW_YEAR) {
      assert.equal((await season('giant-sea-bass', 'san-diego', day, at)).status, 'closed');
      assert.equal((await season('yelloweye', 'morro-bay', day, at)).status, 'closed');
      assert.equal((await season('pacific-halibut', 'crescent-city', day, at)).status, 'closed');
    }
  });

  dbTest(`the daily answer is sent the January boat closure, to double-check (${data})`, async t => {
    const {daily} = approved(t, feed);
    for (const region of Object.keys(PORTS)) {
      for (const [day, at] of NEW_YEAR) for (const key of ['rockfish', 'lingcod'])
        assert.deepEqual((await daily(region, day, at)).find(r => r.species_key === key), {species_key: key, open: null, stale: true, limited: 'boat'}, `${key} ${region} ${at}`);
      // From April 1 the 2026 boat season has lapsed: nothing to call a closure, everything to double-check.
      for (const key of ['rockfish', 'lingcod']) assert.deepEqual((await daily(region, ...CLOCKS[4])).find(r => r.species_key === key), {species_key: key, open: null, stale: true}, `${key} ${region} April 1`);
    }
    // Sheephead: closed from a boat in January, open to shore anglers and divers. It was sent as plainly closed.
    assert.equal((await daily('san-diego', ...NEW_YEAR[0])).find(r => r.species_key === 'sheephead').limited, 'boat');
  });

  dbTest(`the daily answer and the trip plan read every target the same way (${data})`, async t => {
    const {daily, season} = approved(t, feed);
    let compared = 0;
    for (const region of Object.keys(PORTS)) for (const [day, at] of CLOCKS) for (const r of await daily(region, day, at)) {
      const s = await season(r.species_key, region, day, at), where = `${r.species_key} ${region} ${at}`;
      assert.equal(r.limited ? 'limited' : r.open === false ? 'closed' : 'open', s.status, where);
      if (!r.limited) assert.equal(r.stale, s.stale, where);
      compared++;
    }
    assert.ok(compared > 150, `${compared} compared`);
  });
}

test('the daily prompt says what a limited closure means', () => {
  assert.match(dailyPrompt({port: 'morro-bay'}, '{{link:port:morro-bay}}'), /"limited": "boat" means closed from a boat today.*never that it is open/);
});
