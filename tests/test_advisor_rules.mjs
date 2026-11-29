// Text Advisor rules table (TA-A0; docs/plans/text-advisor/02-data-model.md §
// advisor_rules, 06 § fish ID step 3, OP-6): the importer
// (scripts/advisor/import-rules.mjs) maps every species in every published
// regulations file to a row and is idempotent; lookupRules returns active and
// review rows (review rows stale), never retired, stale also past review_due,
// group rules for a sub-species; markJurisdictionForReview; the real get_rules
// tool; and the engine's rules guard with a real get_rules call that returned a
// stale row (recorded response: the reply keeps its rule and says
// "double-check"). Offline: real migrations in node:sqlite, a fake Messages API.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json'), 'southern-california': read('../regions/southern-california/region.json'),
  'crescent-city': read('../regions/crescent-city/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const importer = await import('../scripts/advisor/import-rules.mjs');
const {lookupRules, markJurisdictionForReview, isStale, ruleKeys} = await import('../server/advisor/answers/rules.ts');
const {TOOL_BY_NAME} = await import('../server/advisor/tools/index.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const {runTurn} = await import('../server/advisor/engine.ts');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const T0 = Date.parse('2026-10-04T17:00:00Z');   // Sunday 10:00 in Morro Bay
const DAY = 86400000;

/** Every published regulations file, as the importer finds it (jurisdictions/*.json -> dist/<asset>, plus dist/data/regulations*.json). */
function regulationFiles() {
  const paths = new Set(readdirSync(new URL('../jurisdictions/', import.meta.url)).filter(f => f.endsWith('.json'))
    .map(f => `dist/${read(`../jurisdictions/${f}`).regulations_asset}`));
  for (const f of readdirSync(new URL('../dist/data/', import.meta.url))) if (/^regulations.*\.json$/.test(f)) paths.add(`dist/data/${f}`);
  return [...paths].map(p => ({path: p, data: read(`../${p}`)}));
}

function seeded(now = T0) {
  const {sql, db} = advisorDatabase();
  sql.exec(importer.rulesSql(importer.importRows(now)));
  return {sql, db};
}

// ---- the importer --------------------------------------------------------------------

test('the importer reads every regulations file: one per jurisdiction, each species in each file becomes a row', () => {
  const files = regulationFiles();
  assert.equal(files.length, 5, 'central, mendocino, northern, san-francisco, southern');
  const pairs = files.flatMap(f => Object.keys(f.data.species).map(s => `${f.data.jurisdiction_id}:${s}`));
  assert.equal(pairs.length, 46, 'species entries across the five files (7 + 7 + 7 + 6 + 19)');
  const rows = importer.importRows(T0);
  for (const pair of pairs) {
    const [jurisdiction, species] = pair.split(':');
    const row = rows.find(r => r.jurisdiction === jurisdiction && r.file_species === species && r.species_key === importer.speciesKeyFor(species));
    assert.ok(row, pair);
    assert.notEqual(row.species_key, 'other', `${pair} maps to a catalog key`);
  }
  assert.deepEqual(new Set(rows.map(r => r.jurisdiction)), new Set(['california-central', 'california-mendocino', 'california-northern', 'california-san-francisco', 'california-southern']));
});

test('the importer maps names to catalog or species-extra keys; unknown names become "other" with the label kept', () => {
  assert.equal(importer.speciesKeyFor('lingcod'), 'lingcod');
  assert.equal(importer.speciesKeyFor('california-halibut'), 'halibut', 'a same_as_parent synonym is canonicalised');
  assert.equal(importer.speciesKeyFor('vermilion'), 'vermilion');
  assert.equal(importer.speciesKeyFor('greenling'), 'kelp-greenling');
  assert.equal(importer.speciesKeyFor('pacific-halibut'), 'pacific-halibut');
  // TA-A3: quillback is a species-extra key now (it joined the no-retention list), so it maps to itself.
  assert.equal(importer.speciesKeyFor('quillback'), 'quillback');
  assert.equal(importer.speciesKeyFor('sunset'), 'other');
  const central = importer.importRows(T0).filter(r => r.jurisdiction === 'california-central');
  // The rockfish text names its sub-limits and its no-retention species: each gets a row.
  for (const key of ['copper', 'canary', 'vermilion', 'yelloweye', 'quillback', 'cowcod', 'bronzespotted', 'cabezon', 'kelp-greenling']) assert.ok(central.some(r => r.species_key === key), key);
  const others = central.filter(r => r.species_key === 'other').map(r => r.species_label).sort();
  assert.deepEqual(others, ['Sunset rockfish']);
  assert.equal(central.find(r => r.species_key === 'quillback').bag_limit, 0, 'quillback: no retention is a 0 bag');
  assert.equal(central.find(r => r.species_key === 'yelloweye').bag_limit, 0, 'no retention is a 0 bag');
  assert.equal(central.find(r => r.species_key === 'vermilion').bag_limit, 2);
  assert.equal(importer.importRows(T0).find(r => r.jurisdiction === 'california-northern' && r.species_key === 'vermilion').bag_limit, 4, 'the northern file says 4');
});

test('the importer reads sizes, bags, seasons and sources from the file; every row starts in review for 90 days or to the season end', () => {
  const rows = importer.importRows(T0), row = (j, k) => rows.find(r => r.jurisdiction === `california-${j}` && r.species_key === k);
  const ling = row('central', 'lingcod');
  assert.deepEqual([ling.size_min_in, ling.bag_limit, ling.season_open, ling.season_close], [22, 2, '2026-04-01', '2026-12-31']);
  assert.equal(ling.source_name, 'CDFW Central Region rules');
  assert.match(ling.source_url, /^https:\/\/wildlife\.ca\.gov\//);
  assert.equal(row('central', 'dungeness').size_min_in, 5.75);
  assert.equal(row('central', 'dungeness').source_name, 'CDFW crab');
  assert.equal(row('southern', 'lobster').size_min_in, 3.25);
  const closed = row('northern', 'salmon');
  assert.deepEqual([closed.season_open, closed.season_close, closed.bag_limit], [null, null, 0]);
  assert.match(closed.area_notes, /^Closed: /);
  for (const r of rows) {
    assert.equal(r.status, 'review', `${r.jurisdiction}/${r.species_key}`);
    assert.equal(r.region, '*');
    assert.equal(r.reviewed_at, new Date(T0).toISOString());
    assert.ok(r.review_due <= '2027-01-02' && r.review_due >= '2026-10-04', r.review_due);
    assert.ok(r.source_name && /^https:\/\//.test(r.source_url), `${r.jurisdiction}/${r.species_key} has a source`);
  }
  assert.equal(row('central', 'lingcod').review_due, '2026-12-31', 'the season end is sooner than 90 days');
  assert.equal(row('central', 'salmon').review_due, '2027-01-02', 'a season already over: 90 days');
  assert.equal(row('mendocino', 'pacific-halibut').review_due, '2026-11-15');
});

dbTest('the importer SQL is idempotent: twice is the same table; a changed row goes back to review; retired stays retired', () => {
  const {sql} = seeded();
  const snapshot = () => sql.prepare('SELECT * FROM advisor_rules ORDER BY id').all();
  const first = snapshot();
  assert.equal(first.length, importer.importRows(T0).length);
  assert.equal(new Set(first.map(r => r.id)).size, first.length, 'one row per (jurisdiction, region, species_key[, label])');
  sql.exec(importer.rulesSql(importer.importRows(T0 + DAY)));
  assert.deepEqual(snapshot(), first, 'a re-run with the same content changes nothing, not even reviewed_at');
  // An admin approved one row and retired another; the next import keeps both decisions while the content is unchanged.
  const ling = first.find(r => r.jurisdiction === 'california-central' && r.species_key === 'lingcod');
  const cab = first.find(r => r.jurisdiction === 'california-central' && r.species_key === 'cabezon');
  sql.prepare("UPDATE advisor_rules SET status='active' WHERE id=?").run(ling.id);
  sql.prepare("UPDATE advisor_rules SET status='retired' WHERE id=?").run(cab.id);
  sql.exec(importer.rulesSql(importer.importRows(T0 + 2 * DAY)));
  assert.equal(sql.prepare('SELECT status FROM advisor_rules WHERE id=?').get(ling.id).status, 'active');
  // The source file changed: the row is re-imported and needs review again; a retired row stays retired.
  const changed = importer.importRows(T0 + 3 * DAY).map(r => r.id === ling.id || r.id === cab.id ? {...r, bag_notes: r.bag_notes + ' (changed)'} : r);
  sql.exec(importer.rulesSql(changed));
  assert.equal(sql.prepare('SELECT status FROM advisor_rules WHERE id=?').get(ling.id).status, 'review');
  assert.equal(sql.prepare('SELECT status FROM advisor_rules WHERE id=?').get(cab.id).status, 'retired');
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM advisor_rules').get().n, first.length);
});

test('the importer prints SQL by default and runs wrangler with --file only on --apply', () => {
  const lines = [], calls = [];
  assert.equal(importer.main([], {log: l => lines.push(l), run: () => { throw Error('no'); }, now: T0}), 0);
  assert.match(lines.join('\n'), /^INSERT INTO advisor_rules\(/);
  assert.equal(importer.main(['--apply'], {log: () => {}, run: (cmd, args) => { calls.push([cmd, args]); return {status: 0}; }, now: T0}), 0);
  assert.equal(calls[0][0], 'npx');
  assert.deepEqual(calls[0][1].slice(0, 7), ['--yes', 'wrangler', 'd1', 'execute', 'skippercast', '--remote', '--file']);
  assert.throws(() => importer.main(['--force']), /unknown option/);
});

// ---- lookupRules ---------------------------------------------------------------------

test('staleness: review rows are stale; active rows are stale only past review_due', () => {
  assert.equal(isStale({status: 'review', review_due: '2099-01-01'}, '2026-10-04'), true);
  assert.equal(isStale({status: 'active', review_due: '2026-10-04'}, '2026-10-04'), false, 'due today is still current');
  assert.equal(isStale({status: 'active', review_due: '2026-10-03'}, '2026-10-04'), true);
  assert.deepEqual(ruleKeys('vermilion'), {species: ['vermilion'], group: ['rockfish']});
  assert.deepEqual(ruleKeys('reef'), {species: ['lingcod', 'rockfish'], group: []});
  assert.deepEqual(ruleKeys('california-halibut'), {species: ['halibut'], group: []}, 'a synonym is its catalog key');
});

dbTest('lookupRules: the region\'s jurisdiction only; review rows stale; retired never; past review_due stale; a sub-species gets its group', async () => {
  const {sql, db} = seeded();
  const central = await lookupRules(db, {region: 'morro-bay', speciesKey: 'lingcod', now: T0});
  assert.equal(central.length, 1);
  assert.equal(central[0].jurisdiction, 'california-central');
  assert.equal(central[0].stale, true, 'imported rows are in review');
  assert.equal(central[0].source_name, 'CDFW Central Region rules');
  assert.equal(central[0].reviewed_at, new Date(T0).toISOString());
  assert.equal((await lookupRules(db, {region: 'crescent-city', speciesKey: 'lingcod', now: T0}))[0].jurisdiction, 'california-northern');
  assert.deepEqual(await lookupRules(db, {region: 'nowhere', speciesKey: 'lingcod', now: T0}), []);
  // Active: not stale until review_due passes.
  sql.prepare("UPDATE advisor_rules SET status='active' WHERE jurisdiction='california-central' AND species_key='lingcod'").run();
  assert.equal((await lookupRules(db, {region: 'morro-bay', speciesKey: 'lingcod', now: T0}))[0].stale, false);
  assert.equal((await lookupRules(db, {region: 'morro-bay', speciesKey: 'lingcod', now: Date.parse('2027-01-01T20:00:00Z')}))[0].stale, true, 'past review_due');
  // Retired rows never come back.
  sql.prepare("UPDATE advisor_rules SET status='retired' WHERE jurisdiction='california-central' AND species_key='lingcod'").run();
  assert.deepEqual(await lookupRules(db, {region: 'morro-bay', speciesKey: 'lingcod', now: T0}), []);
  // A vermilion question gets the vermilion row and the rockfish group's row.
  const verm = await lookupRules(db, {region: 'morro-bay', speciesKey: 'vermilion', now: T0});
  assert.deepEqual(verm.map(r => [r.species_key, r.applies_as]), [['rockfish', 'group'], ['vermilion', 'species']]);
  // A region-specific row comes before the jurisdiction's.
  sql.prepare(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES('local1','morro-bay','california-central','halibut','California halibut',3,'CDFW test page','https://wildlife.ca.gov/x','2026-10-01T00:00:00Z','2026-12-01','active','admin','2026-10-01T00:00:00Z')`).run();
  const halibut = await lookupRules(db, {region: 'morro-bay', speciesKey: 'halibut', now: T0});
  assert.deepEqual(halibut.map(r => [r.region, r.stale]), [['morro-bay', false], ['*', true]]);
  assert.ok(!('id' in halibut[0]) && !('updated_by' in halibut[0]));
});

dbTest('markJurisdictionForReview puts every active row of one jurisdiction back into review', async () => {
  const {sql, db} = seeded();
  sql.exec("UPDATE advisor_rules SET status='active'");
  assert.equal(await markJurisdictionForReview(db, 'california-central', T0), sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE jurisdiction='california-central'").get().n);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE jurisdiction='california-central' AND status<>'review'").get().n, 0);
  assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM advisor_rules WHERE jurisdiction<>'california-central' AND status<>'active'").get().n, 0);
  assert.equal(sql.prepare("SELECT updated_by FROM advisor_rules WHERE jurisdiction='california-central' LIMIT 1").get().updated_by, 'rule-watch');
  assert.equal(await markJurisdictionForReview(db, 'california-central', T0), 0, 'nothing active is left');
});

// ---- the get_rules tool --------------------------------------------------------------

const ctx = (db, contact = {}) => ({env: {}, contact: {id: 'c1', role: 'angler', home_port: 'morro-bay', ...contact}, message: {id: 'm1'}, deps: {}, db,
  language: 'en', settings: advisorSettings({}), now: T0});

dbTest('get_rules: the table for the contact region, with source, checked date and stale; never a retired row', async () => {
  const {sql, db} = seeded();
  const tool = TOOL_BY_NAME.get('get_rules');
  const out = await tool.run({species_key: 'Lingcod'}, ctx(db));
  assert.equal(out.actions, undefined);
  assert.equal(out.result.region, 'morro-bay');
  assert.equal(out.result.rules.length, 1);
  assert.deepEqual([out.result.rules[0].size_min_in, out.result.rules[0].bag_limit, out.result.rules[0].stale, out.result.rules[0].checked], [22, 2, true, '2026-10-04']);
  assert.equal(out.result.rules[0].source_name, 'CDFW Central Region rules');
  assert.equal(out.result.any_stale, true);
  assert.equal(out.result.link, '{{link:rules:lingcod}}');
  // Another region by id; an unknown region falls back to the contact's.
  assert.equal((await tool.run({species_key: 'sheephead', region: 'southern-california'}, ctx(db))).result.rules[0].jurisdiction, undefined, 'internal columns stay out');
  assert.equal((await tool.run({species_key: 'sheephead', region: 'southern-california'}, ctx(db))).result.rules[0].bag_limit, 2);
  assert.equal((await tool.run({species_key: 'lingcod', region: 'atlantis'}, ctx(db))).result.region, 'morro-bay');
  sql.exec("UPDATE advisor_rules SET status='retired' WHERE species_key='lingcod'");
  const none = await tool.run({species_key: 'lingcod'}, ctx(db));
  assert.deepEqual(none.result.rules, []);
  assert.match(none.result.note, /check the current CDFW rules/);
  assert.ok(!JSON.stringify(none.result).includes('"unavailable"'), 'an empty answer is a real answer');
});

// ---- dated rules (slice 6b): a rule that ends on its own date ------------------------

const {datedRules, DATED_RULES} = await import('../server/advisor/answers/dated-rules.ts');
const {DATED_NOTE} = await import('../server/advisor/tools/get_rules.ts');
const SHARK = DATED_RULES.find(e => e.id === 'white-shark-shore-gear-2026');

test('dated rules: the 2026 shore-gear rule is in force south of Pigeon Point through 2026-12-31, then "check CDFW", never allowed', () => {
  assert.ok(SHARK, 'the catalog carries the shore-gear rule');
  assert.deepEqual([SHARK.valid_from, SHARK.valid_through, SHARK.status], ['2026-07-03', '2026-12-31', 'review']);
  assert.match(SHARK.source_url, /^https:\/\/fgc\.ca\.gov\//);
  const on = d => datedRules('morro-bay', d).map(r => [r.id, r.applies, r.status, r.review_required]);
  assert.deepEqual(on('2026-11-28'), [['white-shark-shore-gear-2026', 'yes', 'in_force', true]]);
  assert.deepEqual(on('2026-12-31'), [['white-shark-shore-gear-2026', 'yes', 'in_force', true]], 'the last day is still in force');
  assert.deepEqual(on('2027-01-01'), [['white-shark-shore-gear-2026', 'yes', 'check_cdfw', true]], 'after its date: may have ended or been extended');
  assert.deepEqual(on('2026-07-02'), [], 'not yet in force');
  assert.deepEqual(on('2026-07-03').map(r => r[2]), ['in_force']);
  assert.deepEqual(datedRules('southern-california', '2026-11-28').map(r => r.applies), ['yes']);
  assert.deepEqual(datedRules('crescent-city', '2026-11-28'), [], 'north of Pigeon Point: not mentioned');
  for (const bad of ['2026-11-31', 'Saturday', '', null]) assert.deepEqual(datedRules('morro-bay', bad), [], `${bad}: not a real day`);
  assert.deepEqual(datedRules('atlantis', '2026-11-28'), [], 'unknown region');
  const r = datedRules('morro-bay', '2026-11-28')[0];
  assert.equal(r.valid_through, '2026-12-31');
  assert.equal(r.rule, SHARK.rule, 'the approved wording passes through unchanged');
  assert.match(r.extension, /pending/);
});

test('dated rules: the shore-gear rule keeps the approved wording of 14 CCR 28.65(c) (mean high tide line, man-made structures)', () => {
  // Approved emergency regulatory language (nrm.dfg.ca.gov DocumentID=246749), section 28.65(c), read 2026-11-28.
  for (const words of [
    "South of Pigeon Point (San Mateo County, 37° 11' N. lat.)",
    'when angling from shore (including beaches, banks, piers, jetties, breakwaters, docks, and other man-made structures connected to the shore)',
    'or within 1,000 yards of the mean high tide line',
    'The use of wire or metallic lines or leaders.',
    'The use of hooks greater than one and one-half inches at the widest inside measurement.',
  ]) assert.ok(SHARK.rule.includes(words), words);
  assert.doesNotMatch(SHARK.rule, /yd of shore|from shore or within/, 'not the paraphrase: the distance is from the mean high tide line');
  assert.match(SHARK.rule_wording, /^Verbatim .*28\.65\(c\): https:\/\/nrm\.dfg\.ca\.gov\/FileHandler\.ashx\?DocumentID=246749/);
});

test('dated rules: scope by the line (wholly south yes, crossing may, wholly north none), state, and an unreadable end date', () => {
  const entry = over => [{...SHARK, ...over}];
  // morro-bay bounds run 34.95 .. 35.85 N.
  assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({south_of_lat: 35.85})).map(r => r.applies), ['yes'], 'north edge on the line');
  assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({south_of_lat: 35.5})).map(r => r.applies), ['may'], 'the line crosses it');
  assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({south_of_lat: 34.95})), [], 'south edge on the line: other side');
  assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({jurisdiction: 'oregon'})), [], 'another state');
  for (const end of ['2026-13-01', '', null]) {
    assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({valid_through: end})).map(r => r.status), ['check_cdfw'], `end ${end}: never in force`);
  }
  assert.deepEqual(datedRules('morro-bay', '2026-11-28', entry({valid_from: 'soon'})), [], 'an unreadable start is never stated');
  assert.equal(datedRules('morro-bay', '2026-11-28', entry({status: 'active'}))[0].review_required, false);
  const saved = globalThis.REGIONS['morro-bay'];
  globalThis.REGIONS['morro-bay'] = {...saved, bounds: undefined};
  try { assert.deepEqual(datedRules('morro-bay', '2026-11-28').map(r => r.applies), ['may'], 'no bounds: may apply'); }
  finally { globalThis.REGIONS['morro-bay'] = saved; }
});

dbTest('get_rules: dated rules for the trip day come before the table rows, with how to say them; none north of the line', async () => {
  const {db} = seeded();
  const tool = TOOL_BY_NAME.get('get_rules');
  const today = await tool.run({species_key: 'lingcod'}, ctx(db));
  assert.equal(today.result.day, '2026-10-04', 'no date: today in the region');
  assert.deepEqual(today.result.dated_rules.map(r => [r.id, r.status]), [['white-shark-shore-gear-2026', 'in_force']]);
  const keys = Object.keys(today.result);
  assert.ok(keys.indexOf('dated_rules') < keys.indexOf('rules'), 'a long result never cuts the dated rule off');
  assert.ok(today.result.note.includes(DATED_NOTE));
  assert.match(DATED_NOTE, /never say it is allowed now/);
  const later = await tool.run({species_key: 'lingcod', date: '2027-01-09'}, ctx(db));
  assert.deepEqual([later.result.day, later.result.dated_rules[0].status], ['2027-01-09', 'check_cdfw']);
  assert.equal((await tool.run({species_key: 'lingcod', date: 'next Saturday'}, ctx(db))).result.day, '2026-10-04', 'not a YYYY-MM-DD day: today');
  const north = await tool.run({species_key: 'lingcod', region: 'crescent-city'}, ctx(db));
  assert.equal(north.result.dated_rules, undefined);
  assert.equal(north.result.day, undefined);
  assert.ok(!north.result.note.includes(DATED_NOTE));
  assert.ok(JSON.stringify(today.result).length < 4000, 'inside the engine tool-result limit');
  assert.equal(today.result.dated_rules[0].rule, SHARK.rule, 'the tool passes the approved wording through');
  assert.equal(today.result.rules_not_shown, undefined, 'a short table is sent whole');
});

// ---- the protected-area notice (slice 6c) -----------------------------------------
const {mpaNotice, MPA_NOTE} = await import('../server/advisor/answers/mpa-notice.ts');

dbTest('get_rules: the region\'s named protected areas come before the table rows; none for a region without a reviewed list', async () => {
  const {db} = seeded();
  const tool = TOOL_BY_NAME.get('get_rules');
  const out = (await tool.run({species_key: 'lingcod'}, ctx(db))).result;
  assert.deepEqual(out.mpa_notice, mpaNotice('morro-bay'));
  assert.ok(out.mpa_notice.areas.includes('Point Buchon SMR'));
  const keys = Object.keys(out);
  assert.ok(keys.indexOf('mpa_notice') < keys.indexOf('rules'), 'a long result never cuts the notice off');
  assert.ok(out.note.includes(MPA_NOTE) && out.note.endsWith(DATED_NOTE), 'how to say it, before the dated-rule guidance');
  assert.equal((await tool.run({species_key: 'lingcod', region: 'crescent-city'}, ctx(db))).result.mpa_notice, undefined);
  assert.equal((await tool.run({species_key: 'sheephead', region: 'southern-california'}, ctx(db))).result.mpa_notice, undefined, 'no reviewed list yet');
  assert.ok(JSON.stringify(out).length <= RULES_RESULT_MAX - 100);
});

// #3889 RETURN 1: what actually reaches the model (engine.ts slices the JSON at the tool's limit, RULES_RESULT_MAX for get_rules) with several long rows.
const LONG = 'Use only the gear allowed for this area, depth, season and species. Check the current regulations and any notices before fishing. '.repeat(3);
function longRows(sql, count) {
  for (let i = 1; i <= count; i++) {
    sql.prepare(`INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,size_min_in,bag_limit,bag_notes,season_open,season_close,depth_limit_ft,area_notes,gear_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
      VALUES(?,'morro-bay','california-central','lingcod',?,22,2,?,'2026-04-01','2026-12-31',180,?,?,'California Department of Fish and Wildlife','https://wildlife.ca.gov/Fishing/Ocean/Regulations','2026-10-01T00:00:00Z','2026-12-31',?,'admin','2026-10-01T00:00:00Z')`)
      .run(`long${i}`, `Lingcod area ${i}`, LONG, LONG, LONG, 'active');
  }
}
const {TOOL_RESULT_MAX} = await import('../server/advisor/tools/tool.ts');
const {RULES_RESULT_MAX} = await import('../server/advisor/tools/get_rules.ts');

for (const [count, date, status] of [[1, '2027-01-01', 'check_cdfw'], [3, '2027-01-01', 'check_cdfw'], [5, '2026-11-28', 'in_force']]) {
  dbTest(`get_rules reaches the model whole with ${count} long local row(s) + the table row on ${date}: dated rule, its guidance and whole rows`, async () => {
    const {sql, db} = seeded();
    longRows(sql, count);
    const api = fakeApi([
      {content: [{type: 'tool_use', id: 't1', name: 'get_rules', input: {species_key: 'lingcod', date}}], stop_reason: 'tool_use', usage},
      {content: [{type: 'text', text: 'Lingcod: 22 in, 2 fish, double-check the rules: {{link:rules:lingcod}}'}], stop_reason: 'end_turn', usage},
    ]);
    const {env, contact, message} = turnSetup(db, sql);
    await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
    const sent = api.requests[1].messages.at(-1).content[0].content;
    const direct = (await TOOL_BY_NAME.get('get_rules').run({species_key: 'lingcod', date}, ctx(db))).result;
    assert.ok(sent.length <= RULES_RESULT_MAX - 100, `${sent.length} chars`);
    const seen = JSON.parse(sent);   // a cut JSON would throw here
    assert.deepEqual(seen, direct, 'the model sees the complete result');
    assert.deepEqual(seen.dated_rules.map(r => [r.status, r.rule]), [[status, SHARK.rule]], 'the dated rule with the approved wording');
    assert.ok(seen.note.endsWith(DATED_NOTE), 'the how-to-say guidance is whole');
    assert.deepEqual(seen.mpa_notice, mpaNotice('morro-bay'), 'the protected-area notice is whole');
    if (status === 'check_cdfw') assert.ok(sent.includes('may have ended or been extended'));
    const total = count + 1;   // the long local rows + the imported table row
    assert.equal(seen.rules.length + (seen.rules_not_shown ?? 0), total, 'every row is sent or counted');
    for (const r of seen.rules) assert.deepEqual([typeof r.bag_limit, r.source_url.startsWith('https://'), typeof r.stale], ['number', true, 'boolean'], 'whole rows only');
    assert.equal(seen.any_stale, true, 'any_stale covers every row, sent or not');
    // The imported table row (region '*', in review = stale) sorts last, so it is the first to give way.
    if (seen.rules_not_shown) assert.ok(seen.rules.every(r => !r.stale), 'any_stale came from a row not sent');
    if (seen.rules_not_shown) assert.match(seen.note, new RegExp(`${seen.rules_not_shown} more rule rows? not shown`));
  });
}

// Slice 6c: a rockfish species' group row + its own row, the dated rule and the protected-area notice pass the shared
// TOOL_RESULT_MAX; get_rules' own limit lets the engine send it whole with full row notes (another tool keeps the shared one).
dbTest('get_rules: the engine sends a rules result longer than TOOL_RESULT_MAX whole (its own limit), with full row notes', async () => {
  const {sql, db} = seeded();
  const api = fakeApi([
    {content: [{type: 'tool_use', id: 't1', name: 'get_rules', input: {species_key: 'vermilion'}}], stop_reason: 'tool_use', usage},
    {content: [{type: 'text', text: 'Vermilion: double-check the rules: {{link:rules:vermilion}}'}], stop_reason: 'end_turn', usage},
  ]);
  const {env, contact, message} = turnSetup(db, sql);
  await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
  const sent = api.requests[1].messages.at(-1).content[0].content;
  assert.ok(sent.length > TOOL_RESULT_MAX && sent.length <= RULES_RESULT_MAX - 100, `${sent.length} chars`);
  const seen = JSON.parse(sent);   // cut at the shared limit this would throw
  assert.deepEqual(seen.rules.map(r => r.species_key), ['rockfish', 'vermilion'], 'the group row and the species row');
  assert.equal(seen.rules_not_shown, undefined);
  assert.ok(seen.rules.some(r => [r.bag_notes, r.area_notes, r.gear_notes].some(n => n && n.length > 100)), 'full notes, not the 100-character ones');
  assert.deepEqual(seen.mpa_notice, mpaNotice('morro-bay'));
  assert.equal(TOOL_BY_NAME.get('get_rules').resultMax, RULES_RESULT_MAX);
  assert.equal(TOOL_BY_NAME.get('get_best_bets').resultMax, undefined, 'other tools keep the shared limit');
});

// #3894 RETURN 1 + 2: a named-spot legality question end to end. The protected-area list is regional and partial and no spot
// is checked, so after links and the SMS cap the reply starts with the boundary-check line and a working map link, a sentence
// that clears the spot is replaced by the fixed conditional line (which keeps that sentence's rules link) and opens a review,
// and a conditional rule passes unchanged; a short reply is not cut, a long one is cut around the line, never into it.
const LEAD = 'Spot not checked against marine protected areas (my list is partial), so check the boundaries on the map first: https://skippercast.com/?region=morro-bay&s=txt';
const WITHHELD = "I can't tell you that exact spot is open. If you're outside every protected area, the species rules are here: https://skippercast.com/species/lingcod?s=txt#rules";
const SPOT_ANSWER = 'Lingcod is open off Point Buchon this Saturday, 2 fish at 22 in, double-check the rules: {{link:rules:lingcod}}';
const LONG_ANSWER = `${SPOT_ANSWER} ${'Fish the rocky edges in 60 to 120 ft early and keep a heavy jig on. '.repeat(8)}`;
// An affirmative claim about the unchecked spot, however phrased: it may not reach the angler, warning or not.
const SPOT_CLAIM = /Point Buchon|\b(?:is|are|it's)\s+(?:open|legal|allowed)\s+(?:off|at|near|there)\b|\b(?:fine|ok|good)\s+to\s+fish\s+(?:off|at|near|there)\b|\byou\s+can\s+fish\s+(?:off|at|near|there)\b/i;
async function spotTurn(answer) {
  const {sql, db} = seeded();
  const api = fakeApi([
    {content: [{type: 'tool_use', id: 't1', name: 'get_rules', input: {species_key: 'lingcod', date: '2026-10-10'}}], stop_reason: 'tool_use', usage},
    {content: [{type: 'text', text: answer}], stop_reason: 'end_turn', usage},
  ]);
  const {env, contact, message} = turnSetup(db, sql, 'is it legal to fish for lingcod off Point Buchon this Saturday?');
  const result = await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
  return {api, result, reply: result.actions.find(a => a.type === 'send_text').text,
    spotReviews: result.actions.filter(a => a.type === 'review_open' && a.reason === 'mpa_spot_claim').length};
}
for (const [name, answer] of [['short', SPOT_ANSWER], ['long', LONG_ANSWER]]) {
  dbTest(`get_rules reply: a ${name} answer clearing Point Buchon leads with the boundary check and does not clear the spot`, async () => {
    const {api, reply, spotReviews} = await spotTurn(answer);
    const seen = JSON.parse(api.requests[1].messages.at(-1).content[0].content);
    assert.deepEqual([seen.mpa_notice.coverage, seen.mpa_notice.spot_checked], ['partial', false], 'the model was told the spot was not checked');
    assert.ok(reply.startsWith(`${LEAD} I can't tell you that exact spot is open.`), reply);
    assert.ok(reply.includes('https://skippercast.com/species/lingcod?s=txt#rules'), `the rules link is kept: ${reply}`);
    assert.doesNotMatch(reply, SPOT_CLAIM, 'the unchecked spot is not cleared');
    assert.equal(spotReviews, 1, 'the guard opened a review');
    assert.ok(reply.length <= 480, `${reply.length} chars: three segments at most`);
    assert.doesNotMatch(reply, /\{\{|wildlife\.ca\.gov/, 'no placeholder, no raw source address');
    if (name === 'long') assert.match(reply, /Fish the rocky edges in 60 to 120 ft early/, 'the tactics after the claim are kept');
    if (name === 'short') assert.equal(reply, `${LEAD} ${WITHHELD}`);
  });
}

dbTest('get_rules reply: other ways of clearing the spot are withheld too', async () => {
  for (const answer of [
    'Point Buchon is open for lingcod right now, 2 fish at 22 in: {{link:rules:lingcod}}',
    "You're fine to fish off Point Buchon this Saturday. Lingcod 2 fish at 22 in: {{link:rules:lingcod}}",
    'Yes, you can fish there for lingcod this weekend. Go early on the outgoing tide.',
    'It is legal at Point Buchon. Bring a heavy jig.',
  ]) {
    const {reply, spotReviews} = await spotTurn(answer);
    assert.ok(reply.startsWith(`${LEAD} I can't tell you that exact spot is open`), reply);
    assert.doesNotMatch(reply, SPOT_CLAIM, reply);
    assert.equal(reply.match(/https:\/\/skippercast\.com\/(?:species\/lingcod\?s=txt#rules|\?s=txt#species-regulations)/g)?.length, 1, `one rules link is kept: ${reply}`);
    assert.doesNotMatch(reply, /\{\{/, reply);
    assert.equal(spotReviews, 1, answer);
  }
});

dbTest('get_rules reply: a clearly conditional species rule passes unchanged after the boundary check', async () => {
  const {reply, spotReviews} = await spotTurn("If you're outside every protected area, lingcod is 2 fish at 22 in this Saturday: {{link:rules:lingcod}}");
  assert.equal(reply, `${LEAD} If you're outside every protected area, lingcod is 2 fish at 22 in this Saturday: https://skippercast.com/species/lingcod?s=txt#rules`);
  assert.equal(spotReviews, 0);
});

test('spotGuard: clears-a-spot sentences in English and Spanish are replaced once; conditional rules and tactics pass', async () => {
  const {spotGuard, clearsSpot} = await import('../server/advisor/reply.ts');
  for (const s of ['Lingcod is open off Point Buchon.', 'Point Buchon is open for lingcod.', "You're good to fish at the jetty.",
    'You can fish there today.', 'Halibut is allowed inside Morro Bay.', 'Está abierto frente a Punta Buchon.', 'Puedes pescar ahí hoy.']) {
    assert.ok(clearsSpot(s), s);
  }
  for (const s of ["If you're outside every protected area, lingcod is 2 fish at 22 in.", 'Outside the protected areas, lingcod is open.',
    'Si estás fuera de las áreas protegidas, el lingcod está abierto.', 'Fish the rocky edges in 60 to 120 ft early.',
    'Lingcod season is open in the Central management area.', 'Lingcod is open in October.', 'Seas 5 ft at noon.']) {
    assert.equal(clearsSpot(s), false, s);
  }
  const out = spotGuard('Lingcod is open off Point Buchon: {{link:rules:lingcod}} You can fish there too. Go early.', 'en');
  assert.deepEqual(out, {fired: true, text: "I can't tell you that exact spot is open. If you're outside every protected area, the species rules are here: {{link:rules:lingcod}} Go early."});
  assert.match(spotGuard('Puedes pescar ahí hoy.', 'es').text, /^No puedo decirte que ese lugar exacto esté abierto\..*\{\{link:rules\}\}$/);
  assert.deepEqual(spotGuard('You can fish there. Lingcod 2 fish at 22 in: {{link:rules:lingcod}}', 'en'), {fired: true,
    text: "I can't tell you that exact spot is open; the species rules apply only outside every protected area. Lingcod 2 fish at 22 in: {{link:rules:lingcod}}"});
  assert.deepEqual(spotGuard('Go early on the outgoing tide.', 'en'), {fired: false, text: 'Go early on the outgoing tide.'});
});

dbTest('get_rules reply: a region without a reviewed protected-area list gets no boundary line', async () => {
  const {sql, db} = seeded();
  const api = fakeApi([
    {content: [{type: 'tool_use', id: 't1', name: 'get_rules', input: {species_key: 'lingcod', region: 'crescent-city'}}], stop_reason: 'tool_use', usage},
    {content: [{type: 'text', text: 'Check the current CDFW rules for lingcod: {{link:rules:lingcod}}'}], stop_reason: 'end_turn', usage},
  ]);
  const {env, contact, message} = turnSetup(db, sql, 'can I keep a lingcod at Crescent City?');
  const result = await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
  assert.equal(result.actions.find(a => a.type === 'send_text').text, 'Check the current CDFW rules for lingcod: https://skippercast.com/species/lingcod?s=txt#rules');
});

test('fitRules: never cuts the dated rules or the note; shorter row notes first, then whole rows from the end', async () => {
  const {fitRules} = await import('../server/advisor/tools/get_rules.ts');
  const rule = i => ({species_key: 'lingcod', species_label: `L${i}`, applies_as: 'species', size_min_in: 22, size_max_in: null, bag_limit: 2,
    bag_notes: LONG, season_open: null, season_close: null, depth_limit_ft: null, area_notes: LONG, gear_notes: LONG,
    source_name: 'CDFW', source_url: 'https://wildlife.ca.gov/x', reviewed_at: '2026-10-01T00:00:00Z', review_due: '2026-12-31', stale: false});
  const make = (keep = '') => (rows, cut) => ({keep, cut, rules: rows});
  const two = fitRules(make(), [rule(1), rule(2)], 2000);
  assert.deepEqual([two.cut, two.rules.length], [0, 2], 'short notes fit both rows');
  assert.ok(two.rules[0].bag_notes.length <= 100 && two.rules[0].bag_notes.endsWith('…'));
  const one = fitRules(make(), [rule(1), rule(2), rule(3), rule(4)], 2000);
  assert.deepEqual([one.cut + one.rules.length, one.rules.at(-1).label], [4, `L${one.rules.length}`], 'drops from the end');
  assert.ok(JSON.stringify(one).length <= 2000);
  const none = fitRules(make('x'.repeat(3000)), [rule(1)], 2000);
  assert.deepEqual([none.cut, none.rules, none.keep.length], [1, [], 3000], 'the fixed part is never cut');
  const whole = fitRules(make(), [rule(1)]);
  assert.equal(whole.rules[0].bag_notes.length <= 280 && whole.rules[0].bag_notes.length > 100, true, 'fits: full notes kept');
  // #3889 RETURN 2: the zero-row result is checked too; when it is still too long the short no-call is sent instead.
  const noCall = cut => ({no_call: true, cut});
  assert.deepEqual(fitRules(make('x'.repeat(3000)), [rule(1), rule(2)], 2000, noCall), {no_call: true, cut: 2}, 'oversized fixed part: the no-call');
  assert.deepEqual(fitRules(make('x'.repeat(3000)), [], 2000, noCall), {no_call: true, cut: 0}, 'no rows and oversized: the no-call');
  assert.equal(fitRules(make(), [rule(1)], 2000, noCall).rules.length, 1, 'a result that fits never becomes the no-call');
});

// #3889 RETURN 2: a long species description that matches no species is never echoed whole; the complete result,
// the expiry guidance and the official link reach the model.
const UNMATCHED = 'that weird spotted bottom fish my buddy caught off the jetty last week, kind of orange with long spines and big lips, '.repeat(40);
for (const [label, input, status] of [['today', {species_key: UNMATCHED}, 'in_force'], ['after the end date', {species_key: UNMATCHED, date: '2027-01-01'}, 'check_cdfw']]) {
  dbTest(`get_rules reaches the model whole for an unmatched long species description (${label}): short echo, guidance and link`, async () => {
    const {sql, db} = seeded();
    longRows(sql, 5);   // rows for another species are in the table; none match the description
    const api = fakeApi([
      {content: [{type: 'tool_use', id: 't1', name: 'get_rules', input}], stop_reason: 'tool_use', usage},
      {content: [{type: 'text', text: 'Not sure which fish that is, so check the current CDFW rules: {{link:rules}}'}], stop_reason: 'end_turn', usage},
    ]);
    const {env, contact, message} = turnSetup(db, sql);
    await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
    const sent = api.requests[1].messages.at(-1).content[0].content;
    assert.ok(UNMATCHED.length > 4000, 'the probe input alone is longer than the engine limit');
    assert.ok(sent.length <= RULES_RESULT_MAX - 100, `${sent.length} chars`);
    const seen = JSON.parse(sent);   // a cut JSON would throw here
    assert.deepEqual(seen, (await TOOL_BY_NAME.get('get_rules').run(input, ctx(db))).result, 'the model sees the complete result');
    assert.equal(seen.species_key.length, 60, 'the unmatched words are echoed short, never whole');
    assert.ok(UNMATCHED.trim().toLowerCase().startsWith(seen.species_key));
    assert.deepEqual(seen.rules, []);
    assert.match(seen.note, /check the current CDFW rules/);
    assert.ok(seen.note.endsWith(DATED_NOTE), 'the how-to-say guidance is whole');
    assert.deepEqual(seen.dated_rules.map(r => [r.status, r.rule]), [[status, SHARK.rule]]);
    assert.deepEqual(seen.mpa_notice, mpaNotice('morro-bay'), 'the protected-area notice is whole');
    assert.equal(seen.link, '{{link:rules}}', 'the official rules link');
  });
}
dbTest('get_rules: a matched species sends its key; a short unmatched name is echoed unchanged', async () => {
  const {db} = seeded();
  const out = (await TOOL_BY_NAME.get('get_rules').run({species_key: 'Lingcod'}, ctx(db))).result;
  assert.equal(out.species_key, 'lingcod');
  const short = (await TOOL_BY_NAME.get('get_rules').run({species_key: 'Mystery Fish'}, ctx(db))).result;
  assert.deepEqual([short.species_key, short.link], ['mystery fish', '{{link:rules}}']);
});

// ---- the engine's rules guard with a real get_rules call ------------------------------

function fakeApi(responses) {
  const requests = [], queue = [...responses];
  return {requests, async fetcher(_url, init) {
    requests.push(JSON.parse(init.body));
    const next = queue.shift();
    return new Response(JSON.stringify(next), {status: 200, headers: {'content-type': 'application/json'}});
  }};
}
const usage = {input_tokens: 100, output_tokens: 40};
function turnSetup(db, sql, body = 'can I keep a vermilion?') {
  const iso = new Date(T0).toISOString();
  sql.prepare(`INSERT INTO advisor_contacts(id,phone_hash,phone_enc,channel,role,language,status,home_port,last_seen_at,created_at,updated_at) VALUES('c1','h1','ENC','imessage','angler','en','active','morro-bay',?,?,?)`).run(iso, iso, iso);
  sql.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,provider_id,body,status,created_at) VALUES('old','c1','in','imessage','p-old','earlier','done',?)`).run(new Date(T0 - DAY).toISOString());
  sql.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,provider_id,body,status,created_at) VALUES('in1','c1','in','imessage','p-in1',?,'processing',?)`).run(body, iso);
  return {env: {TEXT_ADVISOR_ENABLED: 'true', DB: db, ADVISOR_NUMBER: '+15555550199', ANTHROPIC_API_KEY: 'k'},
    contact: sql.prepare("SELECT * FROM advisor_contacts WHERE id='c1'").get(), message: sql.prepare("SELECT * FROM advisor_messages WHERE id='in1'").get()};
}

dbTest('rules guard: a real get_rules call that returned a stale row lets the reply quote it with "double-check" (recorded response)', async () => {
  const {sql, db} = seeded();
  const fixture = read('./fixtures/advisor/engine/tools/rules-stale-row.json');
  const api = fakeApi(fixture.exchanges.map(e => e.response.body));
  const {env, contact, message} = turnSetup(db, sql);
  const result = await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
  const toolResult = JSON.parse(api.requests[1].messages.at(-1).content[0].content);
  assert.equal(toolResult.rules.find(r => r.species_key === 'vermilion').stale, true, 'the model saw a stale row');
  const reply = result.actions.find(a => a.type === 'send_text').text;
  assert.equal(result.intent, 'rules');
  assert.ok(reply.includes('double-check'), reply);
  for (const s of fixture.expect.reply_contains) assert.ok(reply.includes(s), `${s} in ${reply}`);
  assert.deepEqual(result.actions.filter(a => a.type === 'review_open'), [], 'the guard did not fire: a real get_rules call satisfied it');
  void usage;
});

dbTest('rules guard: a real get_rules call that returned no rows still counts as called (the model was told to send people to CDFW)', async () => {
  const {sql, db} = advisorDatabase();   // empty table
  const api = fakeApi([
    {content: [{type: 'tool_use', id: 't1', name: 'get_rules', input: {species_key: 'vermilion'}}], stop_reason: 'tool_use', usage},
    {content: [{type: 'text', text: 'I have no reviewed rule for vermilion yet, so check the current CDFW rules: {{link:rules:vermilion}}'}], stop_reason: 'end_turn', usage},
  ]);
  const {env, contact, message} = turnSetup(db, sql);
  const result = await runTurn({env, contact, message, now: T0, deps: {fetcher: api.fetcher, clock: () => T0, sleep: async () => {}}});
  assert.deepEqual(JSON.parse(api.requests[1].messages.at(-1).content[0].content).rules, []);
  assert.deepEqual(result.actions.filter(a => a.type === 'review_open'), []);
  assert.match(result.actions.find(a => a.type === 'send_text').text, /\/species\/vermilion\?s=txt#rules/);
});

dbTest('migration 0008 adds advisor_rules and advisor_daily_answers with their indexes', () => {
  const {sql} = advisorDatabase();
  const cols = t => sql.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
  assert.deepEqual(cols('advisor_rules'), importer.COLUMNS);
  assert.deepEqual(cols('advisor_daily_answers'), ['key', 'text_en', 'text_es', 'inputs_hash', 'generated_at']);
  const idx = sql.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='advisor_rules'").all().map(r => r.name).sort();
  assert.deepEqual(idx.filter(n => !n.startsWith('sqlite_')), ['rule_due', 'rule_lookup']);
});
