// Named marine protected areas in get_rules (AGE-3342). Contracts: (1) catalog/advisor/protected-areas.json holds every area of
// 14 CCR 632(b) and agrees with the CDFW boundary files the map draws, kind by kind and no-take by no-take; (2) a name gives a
// rule only when it can mean one area, else a question; (3) the reply gets that area's own exceptions and the fish rules of the
// place it lies in, never the home port's; (4) no fish limit is sent for a place where nothing may be taken.
// Bugs caught: Point Buchon's conservation-area exception told for the reserve beside it, a town read as its protected area, a
// Morro Bay season quoted for an area in the north, and a boundary refresh that adds an area nobody wrote a rule for. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const REGION_IDS = readdirSync(new URL('../regions/', import.meta.url)).filter(id => existsSync(new URL(`../regions/${id}/region.json`, import.meta.url)));
globalThis.REGIONS = Object.fromEntries(REGION_IDS.map(id => [id, read(`../regions/${id}/region.json`)]));
const {AREA_CATALOG, AREA_NOTE, ASK_NOTE, CLOSURE_NOTE, UNKNOWN_NOTE, areaAnswer, findArea} = await import('../server/advisor/answers/protected-areas.ts');
const {getRules, RULES_RESULT_MAX} = await import('../server/advisor/tools/get_rules.ts');
const {portRegion, resolveLinks} = await import('../server/advisor/links.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const {datasetRows, DATASET_ORIGIN, importRows, rulesSql} = await import('../scripts/advisor/import-rules.mjs');

const {areas, kinds} = AREA_CATALOG, label = a => `${a.name} ${a.kind === 'closure' ? 'Special Closure' : a.kind}`;
const named = text => { const m = findArea(text); return m && ('area' in m ? label(m.area) : m.which.map(label)); };
const TODAY = AREA_CATALOG.checked, NOW = Date.parse(`${TODAY}T20:00:00Z`);

test('protected areas: every subsection of 632(b) once, each with a real region and only a visitor\'s exceptions', () => {
  // (17), Rockport Rocks, is repealed.
  assert.deepEqual(areas.map(a => a.n), Array.from({length: 147}, (_, i) => i + 1).filter(n => n !== 17).sort((a, b) => areas.findIndex(x => x.n === a) - areas.findIndex(x => x.n === b)));
  assert.equal(new Set(areas.map(a => `${a.name}|${a.kind}`)).size, 146);
  for (const a of areas) {
    assert.ok(kinds[a.kind] && REGIONS[a.region] && a.county && a.page, label(a));
    for (const s of a.allowed) { assert.match(s, /recreational/i, `${label(a)}: a visitor's exception`); assert.doesNotMatch(s, /commercial/i, label(a)); }
    assert.doesNotMatch([...a.allowed, ...a.also ?? []].join(' '), /tribe|\[|five percent|kelp harvester/i, label(a));
    if (a.kind === 'closure') assert.ok(a.also?.length && !a.allowed.length, `${label(a)}: the keep-out rule is stated`);
  }
  // A reserve allows nothing; Harris Point's Cuyler Harbor is the regulation's one exemption.
  assert.deepEqual(areas.filter(a => a.kind === 'SMR' && a.allowed.length).map(a => a.name), ['Harris Point']);
  // 632(b) alone reads as leave to fish these from shore; section 630 prohibits it.
  assert.deepEqual(areas.filter(a => /fishing from shore is prohibited/.test(a.also)).map(a => a.name), ['Fagan Marsh', 'Redwood Shores']);
});

test('protected areas: the list agrees with the CDFW boundary files the map draws', () => {
  const files = ['../dist/data/protected-areas.geojson', ...REGION_IDS.map(id => `../dist/regions/${id}/protected-areas.geojson`)]
    .filter(p => existsSync(new URL(p, import.meta.url)));
  const drawn = new Map(files.flatMap(p => read(p).features.map(f => [f.properties.NAME, f.properties.Type])));
  assert.ok(drawn.size > 60, `${drawn.size} areas drawn`);
  for (const [name, type] of drawn) {
    // The federal reserves and conservation areas round the Channel Islands are not in 632: asked about, never answered.
    if (/^F(MR|MCA)/.test(type)) { assert.ok(!('area' in (findArea(name) ?? {})), name); continue; }
    const kind = type.startsWith('Special') ? 'closure' : type.split(' ')[0], found = findArea(kind === 'closure' && !/closure/i.test(name) ? `${name} Special Closure` : name);
    assert.ok(found && 'area' in found, `${name} (${type}) is one area of the list`);
    assert.equal(found.area.kind, kind, name);
    if (/no-take/i.test(type)) assert.deepEqual(found.area.allowed, [], `${name}: drawn as no-take`);
  }
});

test('protected areas: one area only when the words can mean no other', () => {
  for (const a of areas) assert.equal(named(`${a.name} ${kinds[a.kind]}`), label(a), 'its full official name');
  const one = {'Point Buchon SMCA': 'Point Buchon SMCA', 'the Pt. Buchon state marine reserve': 'Point Buchon SMR', 'swamis mpa': "Swami's SMCA", 'Año Nuevo reserve': 'Año Nuevo SMR',
    'SE Farallon special closure': 'Southeast Farallon Island Special Closure', 'Cabrillo SMR': 'Cabrillo SMR', 'Point Cabrillo SMR': 'Point Cabrillo SMR', 'north Point Cabrillo SMR': 'Point Cabrillo SMR', 'Catalina Harbor SMCA': 'Cat Harbor SMCA'};
  for (const [text, want] of Object.entries(one)) assert.equal(named(text), want, text);
  const ask = {'Point Buchon': ['Point Buchon SMR', 'Point Buchon SMCA'], 'Point Buchon MPA': ['Point Buchon SMR', 'Point Buchon SMCA'],
    'Morro Bay': ['Morro Bay SMRMA', 'Morro Bay SMR'], 'Blue Cavern SMCA': ['Blue Cavern Onshore SMCA', 'Blue Cavern Offshore SMCA'],
    'Cabrillo MPA': ['Point Cabrillo SMR', 'Cabrillo SMR'], 'La Jolla': ['Matlahuayl SMR', 'South La Jolla SMR', 'South La Jolla SMCA'],
    'Dana Point': ['Dana Point SMCA'], 'Crystal Cove State Park': ['Crystal Cove SMCA'],   // a town and a park, not the area
    'Natural Bridges SMCA': ['Natural Bridges SMR'],                                       // no area of that kind has the name
    'Carmel Pinnacles and Point Lobos SMR': ['Carmel Pinnacles SMR', 'Point Lobos SMR'],
    'Point Buchon SMR or SMCA': ['Point Buchon SMR', 'Point Buchon SMCA'],                    // two kinds with opposite rules
    'Upper Newport Bay SMR or SMCA': ['Upper Newport Bay SMCA'],                             // unsure of the kind, though only one exists
    'Harris Point Federal Marine Reserve': ['Harris Point SMR'], 'Harris Point FMR': ['Harris Point SMR']};   // the federal area beside it is not in 632
  for (const [text, want] of Object.entries(ask)) assert.deepEqual(named(text), want, text);
  // Two areas named together are both asked about, also when one name (or other name) holds the other, in either order.
  const all = areas.flatMap(a => [a.name, ...a.aka ?? []].map(name => ({a, name}))), held = [];
  for (const x of all) for (const y of all) {
    if (x.a === y.a || x.name === y.name || !` ${y.name} `.includes(` ${x.name} `)) continue;
    held.push(x.name);
    for (const pair of [[x, y], [y, x]]) for (const joined of [' or ', ', ']) {
      const text = pair.map(({a, name}) => `${name} ${kinds[a.kind]}`).join(joined), got = named(text);
      assert.ok(Array.isArray(got) && got.includes(label(x.a)) && got.includes(label(y.a)), `${text}: ${got}`);
    }
  }
  assert.ok(['Cabrillo', 'Ten Mile', 'Point Reyes'].every(name => held.includes(name)), `${held}`);
  assert.deepEqual(named('Cabrillo SMR or Point Cabrillo SMR'), ['Point Cabrillo SMR', 'Cabrillo SMR']);
  assert.equal(named('Point Cabrillo SMR, is Point Cabrillo open'), 'Point Cabrillo SMR', 'one area named twice');
  for (const text of ['', 'MPA', 'the reserve', 'the bay', 'Point', 'Catalina', 'Monterey Bay sanctuary', 'Atlantis SMR']) assert.equal(named(text), null, text);
});

test('protected areas: the answer states that area\'s rule, its terms and the areas it is mistaken for', () => {
  const {block, note, region} = areaAnswer('Point Buchon SMCA', TODAY);
  assert.equal(block.name, 'Point Buchon State Marine Conservation Area');
  assert.deepEqual(block.allowed, ['The recreational take of salmon and albacore is allowed.']);
  assert.deepEqual(block.separate_areas, ['Point Buchon State Marine Reserve']);
  assert.deepEqual([block.section, block.checked, block.review_required, region], ['14 CCR 632(b)(94)', TODAY, true, 'morro-bay']);
  assert.equal(note, AREA_NOTE);
  assert.match(AREA_NOTE, /never say a spot is inside, outside or near it/);
  const reserve = areaAnswer('Point Buchon SMR', TODAY);
  assert.deepEqual([reserve.block.allowed, reserve.region], [[], null]);
  assert.match(reserve.block.rule, /^Nothing may be taken there by a recreational visitor/);
  // The defined words come with the areas that use them, and only then: "pelagic finfish" is not "finfish".
  const terms = text => Object.keys(areaAnswer(text, TODAY).block.terms ?? {});
  assert.deepEqual(terms('South La Jolla SMCA'), ['pelagic finfish']);
  assert.deepEqual(terms('Carmel Bay SMCA'), ['finfish']);
  assert.deepEqual(terms('Swami\'s SMCA'), ['pelagic finfish', 'from shore']);
  assert.deepEqual(terms('Farnsworth Onshore SMCA'), ['pelagic finfish', 'trolling', 'dip net']);
  assert.deepEqual(terms('Point Buchon SMCA'), []);
  // A special closure limits entry, boats or gear; it is not a ban on taking fish, and Anacapa's is not a keep-out rule for boats.
  const closure = areaAnswer('Anacapa Island Special Closure', TODAY);
  assert.match(closure.block.rule, /does not say which fish may be taken/);
  assert.deepEqual(['allowed' in closure.block, closure.region, closure.note], [false, null, CLOSURE_NOTE]);   // an empty list would read as no fishing
  // Its neighbour on the same CDFW page, though neither name holds the other.
  assert.deepEqual(areaAnswer('Blue Cavern Onshore SMCA', TODAY).block.separate_areas, ['Blue Cavern Offshore State Marine Conservation Area']);
  // Every area has a link to a map of its own region, also where no home port is.
  for (const a of areas) assert.equal(resolveLinks(areaAnswer(label(a), TODAY).block.map_link, {publicBase: 'https://x.test', openPages: 'all'}).links[0], `https://x.test/?region=${portRegion(a.region) ?? a.region}&s=txt`, label(a));
  // A reviewed list still turns to "double-check" once its review date has passed.
  const active = {...AREA_CATALOG, status: 'active'};
  assert.equal(areaAnswer('Cambria SMCA', AREA_CATALOG.review_due, active).block.review_required, false);
  assert.equal(areaAnswer('Cambria SMCA', '2099-01-01', active).block.review_required, true);
});

const ctx = db => ({db, contact: {id: 'c1', role: 'angler', home_port: 'morro-bay', language: 'en'}, message: {id: 'm1'}, language: 'en', now: NOW, env: {}, settings: advisorSettings({}), deps: {}});
const call = async (db, input) => { const {result} = await getRules.run(input, ctx(db)); assert.ok(JSON.stringify(result).length <= RULES_RESULT_MAX, 'whole'); return result; };

test('get_rules area: the area\'s rule beside the fish rules of the place it lies in', {skip: sqliteUnavailable || false}, async t => {
  const {db, sql} = advisorDatabase();
  t.after(() => sql.close());
  sql.exec(rulesSql(importRows(NOW)));
  sql.exec(rulesSql(datasetRows(NOW), {origin: DATASET_ORIGIN}));
  // A Morro Bay contact asks about an area in Orange County: the southern rules, not the central ones.
  const south = await call(db, {species_key: 'lingcod', area: 'Dana Point SMCA', region: 'morro-bay'});
  assert.equal(south.region, 'san-pedro-orange-county');
  assert.equal(south.protected_area.name, 'Dana Point State Marine Conservation Area');
  assert.ok(south.rules.length && south.note.includes(AREA_NOTE));
  assert.deepEqual(south.rules, (await call(db, {species_key: 'lingcod', region: 'san-pedro-orange-county'})).rules);
  // Nothing may be taken: no bag limit, season or dated rule that would read as leave to fish.
  const none = await call(db, {species_key: 'lingcod', area: 'Point Buchon SMR'});
  assert.deepEqual([none.rules, none.dated_rules, none.protected_area.allowed], [[], undefined, []]);
  // Something may be taken there, but not this fish: that is settled before any of its limits.
  const other = await call(db, {species_key: 'lingcod', area: 'Point Buchon SMCA'});
  assert.ok(other.rules.length && other.note.startsWith('First settle from protected_area.allowed whether their fish may be taken there at all; if not, the answer is no'));
  // The region's rows are not the rules that apply: a river mouth, and an area with a season line through it, whichever side is asked.
  for (const region of [undefined, 'fort-bragg-point-arena', 'point-arena-bodega']) for (const area of ['Navarro River Estuary SMCA', 'Point Arena SMCA']) {
    const {rules, protected_area: block} = await call(db, {species_key: 'salmon', area, ...(region ? {region} : {})});
    assert.deepEqual([rules, block.allowed.length], [[], 1], area);
    assert.match(block.also[0], /river rules, not the ocean salmon rules|check with CDFW which side/, area);
  }
  // The area alone.
  const alone = await call(db, {area: 'Point Lobos SMCA'});
  assert.deepEqual([alone.rules, 'species_key' in alone, alone.protected_area.section], [[], false, '14 CCR 632(b)(82)']);
  // An unclear or unknown name: a question beside the ordinary fish rules, and no area rule.
  const unclear = await call(db, {species_key: 'lingcod', area: 'Point Buchon'});
  assert.deepEqual(unclear.protected_area, {which: ['Point Buchon State Marine Reserve (San Luis Obispo County)', 'Point Buchon State Marine Conservation Area (San Luis Obispo County)']});
  assert.ok(unclear.rules.length && unclear.note.includes(ASK_NOTE) && unclear.region === 'morro-bay');
  // Two reserves at opposite ends of the state, one name inside the other: neither one's rule or map.
  const two = await call(db, {species_key: 'lingcod', area: 'Cabrillo SMR or Point Cabrillo SMR'});
  assert.deepEqual(two.protected_area, {which: ['Point Cabrillo State Marine Reserve (Mendocino County)', 'Cabrillo State Marine Reserve (San Diego County)']});
  assert.ok(two.rules.length && two.note.includes(ASK_NOTE) && two.region === 'morro-bay');
  const unknown = await call(db, {area: 'Atlantis SMR'});
  assert.deepEqual([unknown.protected_area, unknown.rules], [{not_found: true}, []]);
  assert.match(unknown.note, /never say the place is not protected/);
  assert.equal(unknown.note, UNKNOWN_NOTE);
  // Without an area nothing changes.
  for (const input of [{species_key: 'lingcod'}, {species_key: 'lingcod', area: '  '}]) {
    const got = await call(db, input);
    assert.ok(!('protected_area' in got) && got.rules.length && got.note.startsWith('Quote only these rows'), JSON.stringify(input));
  }
  // Neither named: nothing was looked up, so the reply guard must not take it for a rule's source (engine.ts usableRules).
  for (const input of [{}, {species_key: ' '}, {area: ' '}]) assert.equal((await call(db, input)).unavailable, true, JSON.stringify(input));
});
