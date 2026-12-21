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
const {getRules, fitRules, rulesForDay} = await import('../server/advisor/tools/get_rules.ts');
const {lookupRules} = await import('../server/advisor/answers/rules.ts');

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

// #4676 RETURN 2: the text advisor's get_rules. It clips area_notes to 280 (or 100) characters, which cut off "2026 only."
// and the 2027 warning, and passed season_open/season_close through with stale computed from today only, so a 2027-04-15
// rules question got an unqualified Apr 1 - Dec 31 lingcod season with stale: false. Now a "2026 only." row is left out
// on a 2027 trip day (the note says why and to double-check), the rows beside it read stale, and an in-year row carries
// only_year whole. End to end on the real approved rows, with a 2026 control.
const getRulesFor = (db, region, species_key, date) =>
  getRules.run({region, species_key, date}, {db, now: noon('2026-12-21'), contact: {home_port: region}, settings: {}});
const SEASON_2026 = /Apr 1 - Dec 31|April 1 through December 31|Apr 1 - Sep 30|Oct 1 - Dec 31|2026 only\./;

for (const feed of [false, true]) {
  dbTest(`get_rules (${feed ? 'feed + dataset' : 'dataset only'}): no 2026-only boat season reaches a 2027 rules answer`, async t => {
    const {sql, db} = approved(feed);
    t.after(() => sql.close());
    let marked2026 = 0;
    for (const region of AREAS) {
      for (const key of ['lingcod', 'rockfish', 'cabezon']) {
        // Central lingcod and cabezon have only the statewide row under their own key (their area season is the rockfish
        // host row, which get_rules does not read for them): nothing 2026-only to leave out there.
        const lapses = (await lookupRules(db, {region, speciesKey: key, now: noon('2026-12-21')})).some(r => /2026 only\.$/.test(r.area_notes ?? ''));
        for (const day of ['2027-04-15', '2027-11-15']) {
          const {result} = await getRulesFor(db, region, key, day);
          const text = JSON.stringify(result);
          assert.ok(result.rules.every(r => r.only_year === undefined), `${key} ${region} ${day}: no 2026-only row`);
          assert.doesNotMatch(text.replace(/"note":"[^"]*"/, ''), SEASON_2026, `${key} ${region} ${day}: ${text}`);
          if (!lapses) continue;
          assert.equal(result.any_stale, true, `${key} ${region} ${day}`);
          assert.ok(result.rules.every(r => r.stale), `${key} ${region} ${day}: every row left reads stale`);
          assert.match(result.note, new RegExp(`season rows? reviewed for 2026 only (is|are) left out: no season is confirmed for ${day}`), `${key} ${region} ${day}`);
          assert.match(result.note, /double-check with CDFW/, `${key} ${region} ${day}`);
        }
        // The 2026 control: the same question on a 2026 day still gets the reviewed 2026 season, marked only_year 2026.
        const {result: now} = await getRulesFor(db, region, key, '2026-12-20');
        const own = now.rules.filter(r => r.only_year === 2026);
        // get_rules sends a species' first 6 rows (MAX_RULES): every 2026-only row among them arrives marked.
        const first = (await lookupRules(db, {region, speciesKey: key, now: noon('2026-12-21')})).slice(0, 6);
        const sig = r => [r.species_label ?? r.label, r.season_open, r.season_close, r.source_url, r.bag_notes?.slice(0, 40)].join('|');
        const sent = new Set(now.rules.map(sig));
        const expected = first.filter(r => /2026 only\.$/.test(r.area_notes ?? '') && sent.has(sig(r)));
        assert.equal(own.length, expected.length, `${key} ${region} 2026-12-20 (${now.rules_not_shown ?? 0} rows not shown)`);
        marked2026 += own.length;
        assert.ok(own.every(r => r.stale === false && (r.season_open || r.area_notes)), `${key} ${region} 2026-12-20`);
        assert.doesNotMatch(now.note, /left out/, `${key} ${region} 2026-12-20`);
        if (own.length) assert.match(now.note, /only_year: that row holds in that year only/, `${key} ${region} 2026-12-20`);
      }
    }
    assert.ok(marked2026 >= 8, `${marked2026} 2026-only rows quoted on 2026 days, marked only_year`);
    // The case the RETURN names: Northern lingcod on 2027-04-15, against 2026-12-20.
    const {result: apr} = await getRulesFor(db, 'crescent-city', 'lingcod', '2027-04-15');
    assert.ok(!apr.rules.some(r => r.season_open === '04-01' && r.season_close === '12-31'), JSON.stringify(apr.rules));
    const {result: dec} = await getRulesFor(db, 'crescent-city', 'lingcod', '2026-12-20');
    const season = dec.rules.find(r => r.season_open === '04-01' && r.season_close === '12-31');
    assert.ok(season, JSON.stringify(dec.rules.map(r => r.label)));
    assert.deepEqual([season.only_year, season.stale], [2026, false]);
    // In the closure itself (2027-01-15) the recurring Jan 1 - Mar 31 boat closure row (a rockfish row naming lingcod) is
    // still quoted, not marked stale, while the 2026-only open season row beside it is left out.
    const jan = rulesForDay(await lookupRules(db, {region: 'crescent-city', speciesKey: 'rockfish', now: noon('2026-12-21')}), '2027-01-15');
    const closure = jan.rules.find(r => /Closed window: 01-01 to 03-31\./.test(r.area_notes ?? ''));
    assert.ok(closure && closure.stale === false, JSON.stringify(jan.rules.map(r => [r.species_label, r.stale])));
    assert.ok(jan.lapsed.some(r => /boat open season/.test(r.species_label)), JSON.stringify(jan.lapsed.map(r => r.species_label)));
    assert.match((await getRulesFor(db, 'crescent-city', 'rockfish', '2027-01-15')).result.note, /1 season row reviewed for 2026 only is left out/);
  });
}

dbTest('get_rules: only_year survives the 280- and 100-character clips; the 2026-only rows leave the 2027 table under any budget', async t => {
  const {sql, db} = approved(false);
  t.after(() => sql.close());
  const all = await lookupRules(db, {region: 'crescent-city', speciesKey: 'lingcod', now: noon('2026-12-21')});
  const marked = all.filter(r => /2026 only\.$/.test(r.area_notes ?? ''));
  assert.ok(marked.length > 0 && marked.every(r => r.area_notes.length > 280), 'the marker sits past both clips');
  const make = (rows, cut) => ({rules: rows, cut});
  for (const budget of [undefined, JSON.stringify(fitRules(make, all)).length - 1]) {
    const sent = fitRules(make, rulesForDay(all, '2026-12-20').rules, budget);
    const kept = sent.rules.filter(r => r.only_year === 2026);
    assert.equal(kept.length, marked.length, `budget ${budget}`);
    assert.ok(kept.every(r => r.area_notes.length <= (budget ? 100 : 280) && !/2026 only\./.test(r.area_notes)), `budget ${budget}: clipped, yet marked 2026`);
  }
  const later = rulesForDay(all, '2027-04-15');
  assert.equal(later.lapsed.length, marked.length);
  assert.ok(later.rules.every(r => !/2026 only\./.test(r.area_notes ?? '') && r.stale), 'every row left is stale');
});

// #4676 RETURN 3: only season rows lapse. A "2026 only." row that states no season (a bag, size or no-take restriction) is
// kept on a 2027 day with its source, as stale and reviewed_for 2026, and the note says it is not a season and never that
// it ended. The real giant sea bass rows (bag 0: no take, return incidental fish immediately), in every area.
dbTest('get_rules keeps the giant sea bass no-take rule, with its source, on 2027 days (reviewed_for 2026, double-check)', async t => {
  const {sql, db} = approved(false);
  t.after(() => sql.close());
  for (const region of AREAS) {
    for (const day of ['2027-01-15', '2027-04-15', '2027-11-15']) {
      const {result} = await getRulesFor(db, region, 'giant-sea-bass', day);
      const gsb = result.rules.find(r => r.species_key === 'giant-sea-bass' && r.bag_limit === 0);
      assert.ok(gsb, `${region} ${day}: the no-take row reaches the reader (${JSON.stringify(result.rules.map(r => r.label))})`);
      assert.match(gsb.bag_notes, /^No take off California\. Immediately return incidental giant \(black\) sea bass/, `${region} ${day}`);
      assert.equal(gsb.source_url, 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=239985', `${region} ${day}`);
      assert.deepEqual([gsb.stale, gsb.reviewed_for, gsb.only_year], [true, 2026, undefined], `${region} ${day}`);
      assert.equal(result.any_stale, true);
      assert.match(result.note, /reviewed_for: a limit or no-take rule last reviewed for that year, not a season/, `${region} ${day}`);
      assert.match(result.note, /never say it has ended or no longer applies/);
      assert.doesNotMatch(result.note, /left out|season for that day is not confirmed|only_year/, `${region} ${day}: ${result.note}`);
      assert.equal(result.rules_not_shown, undefined);
    }
    // 2026 control: the same row, current, marked only_year 2026.
    const {result: now} = await getRulesFor(db, region, 'giant-sea-bass', '2026-12-20');
    const gsb = now.rules.find(r => r.species_key === 'giant-sea-bass' && r.bag_limit === 0);
    assert.deepEqual([gsb.stale, gsb.only_year, gsb.reviewed_for], [false, 2026, undefined], region);
    assert.doesNotMatch(now.note, /reviewed_for|left out/);
  }
  // Under the short budget too (100-character notes) the prohibition, its source and reviewed_for arrive.
  const all = await lookupRules(db, {region: 'morro-bay', speciesKey: 'giant-sea-bass', now: noon('2026-12-21')});
  const day = rulesForDay(all, '2027-04-15');
  assert.equal(day.lapsed.length, 0, 'a restriction is never a lapsed season');
  const make = (rows, cut) => ({rules: rows, cut});
  const short = fitRules(make, day.rules, JSON.stringify(fitRules(make, day.rules)).length - 1);
  const gsb = short.rules.find(r => r.bag_limit === 0);
  assert.ok(gsb && gsb.reviewed_for === 2026 && gsb.stale && gsb.bag_notes.length <= 100 && /^No take/.test(gsb.bag_notes), JSON.stringify(short));
  // A season row next to a kept restriction still lapses: Southern rockfish on 2027-04-15 leaves out its 2026 windows.
  const rock = rulesForDay(await lookupRules(db, {region: 'southern-california', speciesKey: 'rockfish', now: noon('2026-12-21')}), '2027-04-15');
  assert.ok(rock.lapsed.length >= 4 && rock.lapsed.every(r => r.season_open !== null || /Closed window:/.test(r.area_notes)));
});
