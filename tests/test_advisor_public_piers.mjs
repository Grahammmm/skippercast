// CDFW's public piers in get_approach (AGE-3342). Contracts: (1) the list is CDFW's, with its closed marks and license notes;
// (2) a place gives the listed structures of that place, else ones named as near it, else says none is listed, never that there
// is no pier; (3) every answer says that listed is neither open today nor a license exemption; (4) the result is never cut, and
// outside pier mode get_approach is as it was. Bugs caught: another town's pier given as this one's, a closed pier offered
// first, "the pier" ignoring the home port, and a long list cutting the safety part off. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {existsSync, readFileSync, readdirSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const REGION_IDS = readdirSync(new URL('../regions/', import.meta.url)).filter(id => existsSync(new URL(`../regions/${id}/region.json`, import.meta.url)));
globalThis.REGIONS = Object.fromEntries(REGION_IDS.map(id => [id, read(`../regions/${id}/region.json`)]));
const {PIER_NOTE, publicPiersFor} = await import('../server/advisor/answers/public-piers.ts');
const {APPROACH_NOTE, APPROACH_RESULT_MAX, getApproach} = await import('../server/advisor/tools/get_approach.ts');
const {TOOL_RESULT_MAX} = await import('../server/advisor/tools/tool.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const {regionGroup} = await import('../server/advisor/answers/audience.ts');
const LIST = read('../catalog/advisor/public-piers.json');
const SPECIES = read('../catalog/advisor/species-drivers.json').species.map(s => s.id);

const names = (place, home = null) => publicPiersFor(place, home).block.listed?.map(p => p.name) ?? null;
const ctx = (contact = {}) => ({contact: {id: 'c1', role: 'angler', home_port: 'morro-bay', fishing_mode: null, ...contact}, settings: advisorSettings({}), now: Date.parse('2026-12-22T20:00:00Z'), env: {}, language: 'en',
  deps: {fetcher: async () => { throw Error('offline'); }}});
const approach = async (input, contact) => (await getApproach.run(input, ctx(contact))).result;

test('public piers: CDFW\'s whole list, each with a real region, and the same Morro Bay facts as the spot list', () => {
  assert.equal(LIST.piers.length, 132);
  assert.equal(new Set(LIST.piers.map(p => p.id)).size, 132);
  assert.match(LIST.sha256, /^[0-9a-f]{64}$/);
  for (const p of LIST.piers) {
    assert.ok(REGIONS[p.region] && regionGroup(p.region) && p.county && p.at.length === 2, p.name);
    assert.doesNotMatch(p.name, /closed/i, `${p.name}: closed is a mark, not a name`);
    if (p.license_note) assert.match(p.license_note, /license is required$/, p.name);
  }
  assert.deepEqual(LIST.piers.filter(p => p.closed).map(p => p.name).sort(), ['Avila Pier', 'Ocean Beach Pier', 'Pacifica Pier', 'San Francisco Municipal Wharf "Muni" Pier', 'San Leandro Marina Pier']);
  const here = new Map(LIST.piers.map(p => [p.id, p]));
  for (const p of read('../catalog/advisor/fish-brain-piers.json').piers) {
    const same = here.get(p.source_objectid);
    assert.deepEqual([same.name, same.kind, Boolean(same.closed)], [p.name, p.kind, p.listed_closed]);
  }
});

test('public piers: a place gives its own structures, open ones first', () => {
  for (const p of LIST.piers) {
    assert.equal(names(p.name)?.[0], p.name, 'by its own name');
    assert.equal(publicPiersFor(p.name, null).region, p.region, p.name);
    for (const town of p.towns) { const {block} = publicPiersFor(town, null); assert.ok(block.more_not_shown || block.listed.some(x => x.name === p.name), `${p.name} by ${town}`); }
  }
  const want = {'the pier in Eureka': ['Adorni Center Pier', 'Del Norte Street Pier'], 'Redondo': ['Redondo Beach Pier', 'Redondo Beach/King Harbor Breakwater'], 'Stearns Wharf': ["Stearn's Wharf"], 'Pier 7': ['Pier 7'],
    'Avila Beach': ['Harford Pier, Port San Luis', 'Port San Luis Breakwater', 'Avila Pier'],                    // the closed one last,
    'Avila': ['Harford Pier, Port San Luis', 'Port San Luis Breakwater', 'Avila Pier'],                          // also when only its name matches
    'Santa Barbara County': ['Goleta Pier', "Stearn's Wharf", 'Santa Barbara Breakwater']};
  for (const [place, list] of Object.entries(want)) assert.deepEqual(names(place), list, place);
  assert.deepEqual(publicPiersFor('Pacifica', null).block.listed, [{name: 'Pacifica Pier', kind: 'pier', county: 'San Mateo', cdfw_lists_as: 'closed'}]);
  assert.match(publicPiersFor('Fort Bragg', null).block.listed[0].license_note, /rock wall .* license is required/);
});

test('public piers: near, not listed and no place are said as such', () => {
  const oxnard = publicPiersFor('Oxnard', null).block;
  assert.deepEqual([oxnard.near, oxnard.place, oxnard.listed.map(p => p.name)], ['Oxnard', undefined, ['Ventura Pier', 'Port Hueneme Pier']], 'other towns\' piers are near it, not in it');
  for (const place of ['Berkeley', 'Bakersfield', 'Trinidad']) {
    const {block, region} = publicPiersFor(place, 'morro-bay');
    assert.deepEqual([block.place, block.not_listed, block.listed, region], [place, true, undefined, null], 'never the home port\'s instead');
  }
  // Offshore islands that share a mainland town's name: not that town's pier, and not "near" it either.
  for (const place of ['Santa Cruz Island', 'Santa Barbara Island', 'San Clemente Island', 'the Coronado Islands']) {
    const {block, region} = publicPiersFor(place, 'morro-bay');
    assert.deepEqual([block.place, block.near, block.not_listed, block.listed, region], [place, undefined, true, undefined, null], place);
  }
  assert.deepEqual(names('Catalina Island'), ['Cabrillo Mole, Catalina Island', 'Avalon Pier, Catalina Island']);
  for (const town of ['San Francisco', 'South San Francisco']) {   // one name holds the other
    const {block} = publicPiersFor(town, null), own = LIST.piers.filter(p => p.towns.includes(town)).map(p => p.name);
    assert.equal(block.listed.length + (block.more_not_shown ?? 0), own.length, town);
    assert.deepEqual(block.listed.filter(p => !own.includes(p.name)), [], town);
  }
  for (const text of ['San Francisco or South San Francisco', 'South San Francisco, San Francisco']) {   // and named together they are both meant
    const {block} = publicPiersFor(text, null), either = LIST.piers.filter(p => p.towns.some(t => ['San Francisco', 'South San Francisco'].includes(t)));
    assert.equal(block.listed.length + (block.more_not_shown ?? 0), either.length, text);
  }
  for (const place of [null, 'the pier', 'a jetty', '  ']) {   // no place in the words: near home, else ask
    assert.deepEqual([publicPiersFor(place, 'morro-bay').block.near, names(place, 'morro-bay').includes('Morro Bay North T-Pier')], ['their home port', true], String(place));
    assert.deepEqual(publicPiersFor(place, null).block, {need_place: true}, String(place));
  }
  assert.doesNotMatch(JSON.stringify(LIST.piers.map(p => publicPiersFor(p.name, null).block)), /"at"|-1[12]\d\.\d/, 'no position is sent');
});

test('get_approach: piers only in pier mode, with the caveats, that place\'s region and nothing cut off', async () => {
  const got = await approach({mode: 'pier', port: 'Redondo Beach'});
  assert.deepEqual([got.piers.listed[0].name, got.region, got.port_unknown, got.note], ['Redondo Beach Pier', 'santa-monica-palos-verdes', undefined, `${APPROACH_NOTE} ${PIER_NOTE}`]);
  assert.match(PIER_NOTE, /listed does not mean open today, so check with whoever runs it; and size, bag and gear rules still apply there\..*never say from it that no license is needed\. Rules only from get_rules/);
  const saved = await approach({}, {fishing_mode: 'pier'});
  assert.deepEqual([saved.piers.near, saved.region], ['their home port', 'morro-bay']);
  assert.equal((await approach({mode: 'pier', port: 'Bakersfield'})).port_unknown, 'Bakersfield');
  for (const mode of ['shore', 'kayak', 'charter', undefined]) {
    const other = await approach({...(mode ? {mode} : {}), port: 'Redondo Beach'});
    assert.deepEqual([other.piers, other.note, JSON.stringify(other).length <= TOOL_RESULT_MAX], [undefined, APPROACH_NOTE, true], String(mode));
  }
  // The longest lists with every fish: whole, and the playbook part is what pier mode gives without them.
  for (const port of ['Oakland', 'San Francisco', 'Moss Landing', 'Alamitos Bay']) for (const species_key of SPECIES) {
    const {piers, note, ...rest} = await approach({mode: 'pier', port, species_key});
    assert.ok(JSON.stringify({...rest, piers, note}).length <= APPROACH_RESULT_MAX, `${port} ${species_key}`);
    assert.ok(piers.listed.length && note && rest.safety.rules.length === 2, `${port} ${species_key}`);
    assert.ok(JSON.stringify({...rest, note: APPROACH_NOTE}).length <= TOOL_RESULT_MAX, `${port} ${species_key}: the rest is no longer than before`);
  }
});
