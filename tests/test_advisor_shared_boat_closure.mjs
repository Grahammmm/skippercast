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
const {closedOn, closedWindow, lookupGateRules, reefLegal} = await import('../server/advisor/answers/rules.ts');
const {everyRowLegal, shutDays} = await import('../server/advisor/score/legal.ts');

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
    rowFor: (key, region, at) => answerFor({candidates: [{species_key: key, label: key, confidence: 0.95, cues: []}], needs_better_photo: false, reason: null, provider: 'claude', model: 'm', ms: 1}, {db, region, now: Date.parse(at), language: 'en'}),
    season: (key, region, day, at) => seasonFor(db, region, key, key, [day], Date.parse(at), 'en')};
}

dbTest('the feed alone: the gap between two reviewed seasons reads double-check and the later one is used when it opens', async t => {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.importRows(NOW)));
  sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01', reviewed_at='2026-12-22T00:00:00.000Z'").run();  // not the day of the last source review
  const ask = day => seasonFor(db, 'san-diego', 'sheephead', 'sheephead', [day], Date.parse(`${day}T20:00:00Z`), 'en');
  for (const day of ['2027-01-15', '2027-02-28']) {
    const gap = await ask(day);
    assert.deepEqual([gap.status, gap.stale], ['closed', true], `${day}: ${gap.line}`);
    assert.match(gap.line, /double-check/);
  }
  for (const day of ['2027-03-01', '2027-03-31']) {
    const open = await ask(day);
    assert.deepEqual([open.status, open.stale], ['open', false], `${day}: ${open.line}`);
  }
  assert.equal((await ask('2027-04-01')).stale, true, 'past the last reviewed day');
  // Asked before the gap, about days at the gap and the reopening: the requested day decides, not the day of asking.
  const early = day => seasonFor(db, 'san-diego', 'sheephead', 'sheephead', [day], Date.parse('2026-12-31T20:00:00Z'), 'en');
  for (const [day, status, stale] of [['2026-12-31', 'open', false], ['2027-01-01', 'closed', true], ['2027-02-28', 'closed', true],
    ['2027-03-01', 'open', false], ['2027-03-31', 'open', false], ['2027-04-01', 'closed', true]]) {
    const trip = await early(day);
    assert.deepEqual([trip.status, trip.stale], [status, stale], `${day} asked on Dec 31: ${trip.line}`);
  }
  // The later season's row changes nothing while the current one runs: best bets needs every row of a fish to agree.
  const rows = await lookupGateRules(db, {region: 'san-diego', speciesKey: 'sheephead', now: NOW});
  assert.equal(rows.length, 2);
  assert.deepEqual(everyRowLegal(rows, 'sheephead', ['2026-12-23']).closed, undefined);
  assert.equal(everyRowLegal(rows, 'sheephead', ['2026-12-23']).double_check, undefined);
  assert.equal(shutDays([rows], ['sheephead'], ['2026-12-23']).size, 0);
});

dbTest('the published feed alone: sheephead is closed in the gap and open again on March 1, on every page and reply (duet-hermes #601)', async t => {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(importer.rulesSql(importer.importRows(NOW)));
  sql.prepare("UPDATE advisor_rules SET status='active'").run();                       // the import's own review_due, March 22
  const {portSeasons} = await import('../server/advisor/pages/port.ts'), {speciesPage} = await import('../server/advisor/pages/species.ts'), {getRules} = await import('../server/advisor/tools/get_rules.ts');
  const region = 'san-diego', noon = day => Date.parse(`${day}T20:00:00Z`);
  const photo = async day => (await answerFor({candidates: [{species_key: 'sheephead', label: 'sheephead', confidence: 0.95, cues: []}], needs_better_photo: false, reason: null, provider: 'claude', model: 'm', ms: 1},
    {db, region, now: noon(day), language: 'en'})).text;
  const told = async (day, asked = day) => (await getRules.run({species_key: 'sheephead', region, date: day}, {db, now: noon(asked), contact: {}, settings: {regionDefault: region}})).result.rules
    .map(r => [r.season_open, r.season_close, r.stale]);
  for (const [day, status, open, close] of [['2026-12-31', 'open', 'Mar 1', 'Dec 31'], ['2027-01-01', 'closed', 'Mar 1', 'Dec 31'], ['2027-02-28', 'closed', 'Mar 1', 'Dec 31'], ['2027-03-01', 'open', 'Mar 1', 'Mar 31']]) {
    const season = await seasonFor(db, region, 'sheephead', 'sheephead', [day], noon(day), 'en'), text = await photo(day);
    const gap = status === 'closed';
    assert.deepEqual([season.status, season.stale], [status, gap], `${day}: ${season.line}`);
    if (gap) assert.match(text, /due for review, so double-check/, day);
    else assert.ok(text.includes(`12 in. minimum, bag 2, open ${open} to ${close}`), `${day}: ${text}`);
    if (!gap) assert.doesNotMatch(text, /due for review/, day);
    assert.deepEqual(await portSeasons(db, region, ['sheephead'], day, noon(day)), [gap ? 'review' : status], day);
    const page = await speciesPage({DB: db}, 'sheephead', 'en', {regionDefault: region}, {clock: () => noon(day)});
    assert.match(page, new RegExp(day < '2027' ? 'Mar 1, 2026[^<]*Dec 31, 2026' : 'Mar 1, 2027[^<]*Mar 31, 2027'), day);
    assert.deepEqual(await told(day), [day < '2027-03-01' ? ['2026-03-01', '2026-12-31', gap] : ['2027-03-01', '2027-03-31', false]], day);
  }
  assert.deepEqual(await told('2027-03-10', '2026-12-22'), [['2027-03-01', '2027-03-31', false]], 'a March trip asked about in December');
  // Past its last reviewed season the row is due for a check: no date is made up.
  const april = await seasonFor(db, region, 'sheephead', 'sheephead', ['2027-04-01'], noon('2027-04-01'), 'en');
  assert.deepEqual([april.status, april.stale], ['closed', true], april.line);
  assert.match(await photo('2027-04-01'), /due for review/);
});

// The best-bets reader, asked before a gap about days in it, at the reopening and past the last reviewed window. Its two
// reef fish have one season in today's feed, so the second case gives rockfish a gap to show the later row decides.
dbTest('the feed alone: reef decisions for days across a gap, asked before it (duet-hermes #601)', async t => {
  const before = Date.parse('2026-12-22T20:00:00Z'), days = ['2026-12-31', '2027-01-01', '2027-03-01', '2027-04-15', '2027-07-15', '2028-01-15'];
  const seeded = rows => {
    const {sql, db} = advisorDatabase();
    t.after(() => sql.close());
    sql.exec(importer.rulesSql(rows));
    sql.prepare("UPDATE advisor_rules SET status='active', review_due='2099-01-01'").run();
    return db;
  };
  const decide = async (db, day) => {
    const {legal, shut} = await reefLegal(db, 'san-diego', [day], before);
    return [legal.map(l => l.closed ? 'closed' : l.double_check ? 'double_check' : 'open'), shut.has(day)];
  };
  const feed = seeded(importer.importRows(NOW)), real = [];
  for (const day of days) real.push([day, ...await decide(feed, day)]);
  // Open on the last day of the reviewed season; shut from Jan 1. Nothing past the reviewed windows ever reads open.
  const reef = (day, status, shut) => [day, [status, status], shut];
  assert.deepEqual(real, [reef('2026-12-31', 'open', false), ...days.slice(1).map(day => reef(day, 'closed', true))]);
  const w = (start, end) => ({start, end});
  const gapped = seeded(importer.importRows(NOW, [{jurisdiction: 'california-southern', data: {sources: {}, official_map_url: 'https://example.invalid/map',
    reviewed_at: '2026-12-22T17:00:00Z', species: {rockfish: {name: 'Rockfish', bag: '10 fish', season: 'Two seasons',
      windows: [w('2026-04-01', '2026-12-31'), w('2027-04-01', '2027-12-31')]}}}}]));
  const made = [];
  for (const day of days) { const [legal, shut] = await decide(gapped, day); made.push([day, legal[0], shut]); }
  // Gap, then the later season from its own row, then closed past it. Not "shut": lingcod has no row in this made-up feed.
  assert.deepEqual(made.map(m => m[1]), ['open', 'closed', 'closed', 'open', 'open', 'closed']);
  assert.ok(made.every(m => m[2] === false));
});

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
    assert.match(await photo('copper', 'morro-bay', CLOCKS['2027-01-01']), /: bag 1, Rockfish, lingcod, cabezon, greenlings: closed from a boat Jan 1 to Mar 31 \(.*, checked [A-Z][a-z]{2} \d+\)\./);
    assert.match(await photo('vermilion', 'crescent-city', CLOCKS['2027-01-01']), /: bag 4, Rockfish, lingcod, cabezon, greenlings - boat closed season: closed from a boat/);
  });

  dbTest(`a closure from another row is cited to that row (${data})`, async t => {
    const {sql, db, rowFor, photo, season} = approved(t, feed), at = CLOCKS['2027-01-01'];
    const {rules} = await rowFor('copper', 'morro-bay', at), closing = (await lookupGateRules(db, {region: 'morro-bay', speciesKey: 'copper', now: Date.parse(at)})).find(r => closedWindow(r) && r.source_name === rules.closed_source.name);
    assert.match(rules.source_url, /DocumentID=239985/); assert.equal(rules.closed_source.url, closing.source_url); assert.notEqual(rules.closed_source.url, rules.source_url);
    const said = await photo('copper', 'morro-bay', at), ref = `DocumentID ${/DocumentID=(\d+)/.exec(closing.source_url)[1]}`;
    assert.ok(said.includes(`closed from a boat Jan 1 to Mar 31 (${closing.source_name}, ${ref}, checked `), said);
    const trip = await season('copper', 'morro-bay', '2027-01-01', at);
    assert.deepEqual([trip.source_name, trip.source_url, trip.checked], [rules.closed_source.name, rules.closed_source.url, rules.closed_source.checked]);
    // The same agency on the same day is still two documents.
    sql.prepare("UPDATE advisor_rules SET source_name='CDFW', reviewed_at='2026-12-20'").run();
    assert.ok((await photo('copper', 'morro-bay', at)).includes(`Mar 31 (CDFW, ${ref}, checked Dec 20).`));
    assert.ok((await photo('dungeness', 'morro-bay', at)).includes('(CDFW, wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason, checked Dec 20).'));
    assert.equal((await season('copper', 'morro-bay', '2027-01-01', at)).source_url, closing.source_url);
    assert.equal((await season('dungeness', 'morro-bay', '2027-01-01', at)).source_url, 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason');
    // One document is said once.
    sql.prepare('UPDATE advisor_rules SET source_url=?').run(closing.source_url);
    assert.equal((await photo('copper', 'morro-bay', at)).match(/checked Dec 20/g).length, 1);
  });

  dbTest(`the January sweep (${data}): sheephead, crab and surfperch quote the fish's own rule`, async t => {
    const {photo, season, rowFor} = approved(t, feed), day = '2027-01-01', at = CLOCKS[day];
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
    // The trap prohibition is a gear rule, not the season: these read "opens Nov 7; closing date not listed". Both are said, each with its source.
    const NOTICE = 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Inseason';
    for (const [region, close] of [['morro-bay', 'Jun 30'], ['crescent-city', 'Jul 30']]) {
      const season_ = new RegExp(`5\\.75 in\\. minimum, bag 10, open Nov 7 to ${close}`), ban = /Crab trap prohibition until 8:01 a\.m\. Jan 2, 2027.*, checked Dec 20\)\./;
      for (const [when, held] of [['2027-01-01T20:00:00Z', true], ['2027-01-02T16:00:00Z', true], ['2027-01-02T16:01:00Z', false], ['2027-01-15T20:00:00Z', false]]) {
        const text = await photo('dungeness', region, when);
        assert.match(text, season_, `${region} ${when}: ${text}`);
        if (held) assert.match(text, ban, `${region} ${when}: ${text}`); else assert.doesNotMatch(text, /prohibition/, `${region} ${when}`);
      }
      // A trip names a day, not an hour: January 2 still carries the ban, January 3 does not.
      for (const [d, status] of [['2027-01-01', 'limited'], ['2027-01-02', 'limited'], ['2027-01-03', 'open']]) {
        const trip = await season('dungeness', region, d, at);
        assert.equal(trip.status, status, `${region} ${d}: ${trip.line}`);
        if (status === 'limited') assert.match(trip.line, /Crab trap prohibition until 8:01 a\.m\. Jan 2, 2027/);
      }
      const {rules} = await rowFor('dungeness', region, at);
      assert.equal(rules.gear[0].url, NOTICE); assert.notEqual(rules.source_url, NOTICE);
    }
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
