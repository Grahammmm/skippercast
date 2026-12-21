// AGE-915 (Duet task Grahammmm/duet-hermes#253): the 2026 boat groundfish season rows must not state their 2026 windows
// in 2027. The 2027 federal rule (91 FR 76986, 50 CFR 660.360(c)(3), effective 2027-01-01) covers federal waters only and
// the 2027 California state-waters text is not published (14 CCR 1.95 pending at OAL), so the boat season rows are
// "2026 only." (score/legal.ts reads them only for 2026 trip days). The one 2027 boat fact that is final in both waters, the
// Jan 1 - Mar 31 closure for rockfish and lingcod (state text with no end year; federal rule for 2027), stays in the five
// area closure rows, whose recurring closed window now carries that 2027 confirmation. Contracts, on the real dataset
// seeded as the deploy seeds it (with and without the published feed), every row approved:
// (1) a 2027-01-15 boat answer for rockfish, lingcod and cabezon, in every groundfish area, is closed or double-check,
// never open: the Fish Brain gate (every row, host rows included) and the photo ID reply; (2) from Apr 1, 2027 the boat
// gate reads double-check, never a 2026 window as open, and the photo ID reply (Apr and Nov 2027) quotes no 2026 window
// (fishid expired() honors "2026 only."); 2026 boat days, 2026 photo replies and 2027 shore days are unchanged.
// Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
// One region per groundfish management area: Northern, Mendocino, San Francisco, Central, Southern.
const AREAS = ['crescent-city', 'fort-bragg-point-arena', 'bodega-point-reyes', 'morro-bay', 'southern-california'];
globalThis.REGIONS ??= {};
for (const id of AREAS) globalThis.REGIONS[id] ??= read(`../regions/${id}/region.json`);
globalThis.DEPLOYMENT ??= read('../deployments/production.json');
globalThis.SHELLS ??= {'/': '/index.0123456789.html'};
globalThis.BUILD_ID ??= 'build-test';

const importer = await import('../scripts/advisor/import-rules.mjs');
const {everyRowLegal} = await import('../server/advisor/score/legal.ts');
const {lookupGateRules} = await import('../server/advisor/answers/rules.ts');
const {answerFor} = await import('../server/advisor/answers/fishid.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const noon = day => Date.parse(`${day}T20:00:00Z`);
const word = r => r.closed?.length ? 'closed' : r.double_check?.length ? 'double-check' : 'open';
const fishId = key => ({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}], needs_better_photo: false, reason: null,
  provider: 'claude', model: 'm', ms: 1});
const FISH = ['rockfish', 'lingcod', 'cabezon'];
// The 2026 boat season and closure windows of the "2026 only." rows, as the photo ID reply words them.
const STALE = /this rule is due for review, so double-check with CDFW/;
const WINDOWS_2026 = /open Apr 1 to (Dec 31|Sep 30|Jun 30)|open Jul 1 to Sep 30|open Oct 1 to Dec 31|closed from a boat Oct 1 to Dec 31/;

function approved(feed) {
  const now = Date.parse('2026-12-20T18:00:00Z');
  const {sql, db} = advisorDatabase();
  if (feed) sql.exec(importer.rulesSql(importer.importRows(now)));
  sql.exec(importer.rulesSql(importer.datasetRows(now), {origin: importer.DATASET_ORIGIN}));
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
  return {sql, db};
}

test('the 2026 boat groundfish season rows are 2026 only; the Jan-Mar closure rows carry the 2027 confirmation', () => {
  const table = read('../catalog/advisor/ca-rules-2026.json');
  const boat = table.filter(r => /-gf-|groundfish/.test(r.id) && !/transit/.test(r.id) && /Mode: boat\./.test(r.area_notes ?? '') &&
    (r.season_open !== null || /Closed window:/.test(r.area_notes ?? '')));
  const closures = boat.filter(r => /Closed window: 01-01 to 03-31\./.test(r.area_notes) && r.season_open === null);
  assert.deepEqual(closures.map(r => r.jurisdiction),
    ['california-northern', 'california-mendocino', 'california-san-francisco', 'california-central', 'california-southern']);
  for (const r of closures) {
    assert.doesNotMatch(r.area_notes, /2026 only\./, r.id);
    assert.match(r.area_notes, /2027 \(Duet QA, read 2026-12-20\): this Jan 1 - Mar 31 boat closure recurs\./, r.id);
    assert.match(r.area_notes, /https:\/\/www\.govinfo\.gov\/content\/pkg\/FR-2026-11-30\/pdf\/2026-24262\.pdf/, r.id);
    assert.match(r.area_notes, /Cabezon and greenlings in 2027: closed to boats inside 3 nm only/, r.id);
  }
  // 5 area seasons, 3 Southern windows, the Southern Oct-Dec nearshore closure and 16 own-key rows.
  const seasons = boat.filter(r => !closures.includes(r));
  assert.equal(seasons.length, 24);
  for (const r of seasons) assert.match(r.area_notes, /check CDFW\. 2026 only\.$/, r.id);
  // Shore and dive rows are not boat seasons: the shore and diving exemptions continue in 2027.
  const exempt = table.filter(r => /(groundfish|gf)-rcg-lingcod-\w+-(shore|dive)-2026/.test(r.id));
  assert.equal(exempt.length, 10, '5 shore and 5 dive rows');
  for (const r of exempt) {
    assert.doesNotMatch(r.area_notes ?? '', /2026 only\./, r.id);
  }
});

for (const feed of [false, true]) {
  dbTest(`2027 boat groundfish (${feed ? 'feed + dataset' : 'dataset only'}): closed or double-check, never open, in every area`, async t => {
    const {sql, db} = approved(feed);
    t.after(() => sql.close());
    for (const region of AREAS) {
      for (const key of FISH) {
        const rows = await lookupGateRules(db, {region, speciesKey: key, now: noon('2027-01-15')});
        const on = (date, mode) => word(everyRowLegal(rows, key, [date], mode));
        for (const day of ['2027-01-01', '2027-01-15', '2027-03-31']) {
          assert.notEqual(on(day, 'boat'), 'open', `${key} ${region} ${day}: boat in the 2027 closure`);
        }
        for (const day of ['2027-04-01', '2027-07-15', '2027-11-15']) {
          assert.equal(on(day, 'boat'), 'double-check', `${key} ${region} ${day}: no 2027 state season reviewed`);
        }
        const text = (await answerFor(fishId(key), {db, region, now: noon('2027-01-15'), language: 'en'})).text;
        // The photo ID reply names the day closed from a boat (a current closure row), never the day open, and never a
        // "2026 only." row's season words (fishid expired() reads the marker, #4676 RETURN).
        assert.match(text, /closed from a boat (Jan|Oct) 1 to Mar 31/, `${key} ${region} photo ID on 2027-01-15: ${text}`);
        assert.doesNotMatch(text, /open all year/i, `${key} ${region} photo ID on 2027-01-15: ${text}`);
        assert.doesNotMatch(text, WINDOWS_2026, `${key} ${region} photo ID on 2027-01-15: ${text}`);
        // From Apr 1, 2027 no 2026 boat season window or 2026 closure is quoted as current (Apr and Nov 2027).
        for (const day of ['2027-04-15', '2027-11-15']) {
          const later = (await answerFor(fishId(key), {db, region, now: noon(day), language: 'en'})).text;
          assert.doesNotMatch(later, WINDOWS_2026, `${key} ${region} photo ID on ${day}: ${later}`);
          assert.doesNotMatch(later, /closed from a boat/, `${key} ${region} photo ID on ${day}: ${later}`);
          // The reviewed 2026 season lapsed: the reply quotes no numbers or season and says to double-check.
          assert.match(later, STALE, `${key} ${region} photo ID on ${day}: ${later}`);
          assert.doesNotMatch(later, /open all year|\bbag \d/, `${key} ${region} photo ID on ${day}: ${later}`);
        }
      }
      // Unchanged in 2026: the Southern Oct-Dec nearshore boat closure and the Southern cabezon boat season still read.
      if (region === 'southern-california') {
        const dec = (await answerFor(fishId('rockfish'), {db, region, now: noon('2026-12-20'), language: 'en'})).text;
        assert.match(dec, /closed from a boat Oct 1 to Dec 31/, `rockfish 2026-12-20: ${dec}`);
        const cab = (await answerFor(fishId('cabezon'), {db, region, now: noon('2026-12-20'), language: 'en'})).text;
        assert.match(cab, /open Apr 1 to Sep 30/, `cabezon 2026-12-20: ${cab}`);
      }
      // Unchanged: a 2026 boat day north of Point Conception, and rockfish from shore in 2027 (shore anglers are exempt).
      const rockfish = await lookupGateRules(db, {region, speciesKey: 'rockfish', now: noon('2026-12-20')});
      if (region !== 'southern-california') assert.equal(word(everyRowLegal(rockfish, 'rockfish', ['2026-12-20'], 'boat')), 'open', region);
      // The published feed's own rows are dated 2026, so with the feed a 2027 shore day already reads double-check on main.
      if (!feed) assert.equal(word(everyRowLegal(rockfish, 'rockfish', ['2027-01-15'], 'shore')), 'open', `${region}: shore`);
    }
  });
}
