// AGE-915 (a67f1e79): in the Central area the boat closure for lingcod, cabezon and greenlings (Jan 1-Mar 31) lives only
// on the rockfish rows, labelled "Rockfish, lingcod, cabezon, greenlings"; their own rows carry no season. The photo ID
// reply and the planning season read those host rows (lookupGateRules), so on the committed
// table, seeded as the deploy seeds it and with the feed too, every row approved, the photo ID reply says closed from a
// boat in January and the planning season reads limited with that closure named (planning knows no mode: closureOn), and
// neither does so on open dates. Own rows still come first, and a rockfish reply is unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {answerFor} = await import('../server/advisor/answers/fishid.ts');
const {seasonFor} = await import('../server/advisor/answers/planning.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const REGION = 'morro-bay';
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

for (const feed of [false, true]) {
  dbTest(`Central lingcod, cabezon, kelp greenling (${feed ? 'feed + dataset' : 'dataset only'}): closed from a boat Jan-Mar, not after`, async t => {
    const {sql, db} = approved(feed);
    t.after(() => sql.close());
    const reply = async (key, day, language = 'en') => (await answerFor(fishId(key), {db, region: REGION, now: noon(day), language})).text;
    const season = async (key, dates) => (await seasonFor(db, REGION, key, key, dates, noon(dates[0]), 'en'));
    const boatClosure = /limited closure that day \(Rockfish, lingcod, cabezon, greenlings: closed from a boat Jan 1 to Mar 31\)/;
    for (const key of ['lingcod', 'cabezon', 'kelp-greenling']) {
      for (const day of ['2027-01-15', '2027-03-31']) {
        const text = await reply(key, day);
        assert.match(text, /closed from a boat Jan 1 to Mar 31/, `${key} ${day}: ${text}`);
        assert.doesNotMatch(text, /\bopen\b/i, `${key} ${day}: ${text}`);
        // Planning knows neither mode nor depth, so a boat-only closure reads limited and is named (closureOn, #4541).
        const s = await season(key, [day]);
        assert.equal(s.status, 'limited', `${key} ${day}: ${s.line}`);
        assert.match(s.line, boatClosure, `${key} ${day}: ${s.line}`);
      }
      // The feed's own rows are dated 2026 (04-01..2026-12-31), so with the feed a 2027 open date already reads closed on main.
      for (const day of feed ? ['2026-12-20'] : ['2027-04-01', '2027-08-15', '2026-12-20']) {
        // Outside the window the reply may name the yearly closure (duet-hermes #590), never "open all year" and never that it is closed now.
        const text = await reply(key, day);
        assert.doesNotMatch(text.replace(/Rockfish, lingcod, cabezon, greenlings: closed from a boat Jan 1 to Mar 31/, ''), /closed/i, `${key} ${day}: ${text}`);
        assert.doesNotMatch(text, /open all year/, `${key} ${day}: ${text}`);
        assert.equal((await season(key, [day])).status, 'open', `${key} ${day}`);
      }
      const edge = await season(key, ['2027-03-31', '2027-04-01']);
      assert.equal(edge.status, 'limited', `${key}: a trip that starts in the closure: ${edge.line}`);
      assert.equal((await season(key, ['2027-04-01', '2027-03-31'])).status, 'limited', `${key}: the same trip, dates in reverse`);
    }
    assert.match(await reply('lingcod', '2027-01-15', 'es'), /cerrada desde embarcación del 1 ene al 31 mar/);
    assert.match(await reply('lingcod', '2026-12-20'), /22 in\. minimum/, 'an own row is still quoted on an open date');
    // In 2027 the reviewed 2026 boat season has lapsed ("2026 only.", #4676): the reply says double-check, with no numbers.
    assert.match(await reply('lingcod', '2027-08-15'), /due for review, so double-check with CDFW/, 'a lapsed season is not quoted');
  });
}
