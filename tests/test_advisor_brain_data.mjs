// Fishing Friend brain v1 data (spec 012 FR-001/FR-002): catalog/advisor/audience-playbook.json and
// catalog/advisor/species-drivers.json. Contracts: the playbook covers 6 modes x 3 region groups, every
// condition check names its SkipperCast tool (a get_conditions path that exists on the real result) or says what
// is missing, spearfishing leads with alerts, visibility and surge, every high-surf safety gate is checked, and no
// shore/kayak/pier/dive trip is ever cleared without cited limits (score/safety.ts). Every
// driver card covers the same nine drivers; a known driver cites a public https source with a date and a
// confidence, an unknown one says what is missing; rules are never copied. Internal-only research hosts
// (party-boat counts, RecFIN exports) must never appear in these public files. The fixture rows were typed
// from the CDFW pages read 2026-12-05, not from the data file, so a changed value fails here. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readdirSync, existsSync, readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const PLAYBOOK = read('../catalog/advisor/audience-playbook.json');
const CARDS = read('../catalog/advisor/species-drivers.json');
// The real get_conditions result (tripConditions) for the fixture feeds; the region config must be set before the import.
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
const {resolveSpecies} = await import('../server/advisor/answers/resolve.ts');
const {ANGLER_TYPES} = await import('../server/advisor/score/safety.ts');
const {tripConditions} = await import('../server/advisor/answers/planning.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');

const MODES = ['charter', 'private_boat', 'kayak', 'shore', 'pier', 'spear'];
const GROUPS = ['North', 'Central', 'South'];
const FIRST_SET = ['rockfish', 'lingcod', 'halibut', 'white-seabass', 'kelp-bass', 'surfperch', 'striped-bass', 'yellowtail', 'dungeness', 'lobster'];
const DRIVERS = ['season', 'depth', 'habitat', 'water_temp', 'tide_current', 'light', 'bait', 'spawning', 'rules'];
// Not species the advisor keys (no species page or fish-ID target yet): get_approach finds their cards by name
// (answers/audience.ts cardFor, tests/test_advisor_audience.mjs); everything else must resolve to its own key.
const NOT_YET_KEYED = new Set(['surfperch', 'striped-bass', 'jacksmelt', 'white-croaker', 'leopard-shark', 'bat-ray', 'monkeyface-prickleback']);
const INTERNAL_HOSTS = /sportfishingreport|psmfc\.org|recfin/i;
const NO_ODDS = /\d\s*%|\bodds\b|\bchances?\b|guarantee|hotspot|bite score/i;
const CARD = new Map(CARDS.species.map(c => [c.id, c]));

test('playbook: 6 modes x 3 region groups, each with checks, a safety gate, rule topics, an answer order and species', () => {
  assert.deepEqual(Object.keys(PLAYBOOK.modes), MODES);
  assert.deepEqual(Object.keys(PLAYBOOK.region_groups), GROUPS);
  assert.match(PLAYBOOK.ask_mode.question, /boat.*kayak.*shore.*pier.*diving/i);
  for (const [id, mode] of Object.entries(PLAYBOOK.modes)) {
    assert.ok(mode.check_first.length && mode.answer_order.length && mode.rules_topics.length && mode.words.length, id);
    for (const check of mode.check_first) assert.ok(PLAYBOOK.checks[check], `${id}: unknown check ${check}`);
    assert.ok(mode.safety_angler === null || ANGLER_TYPES.includes(mode.safety_angler), id);
    assert.ok(mode.safety.thresholds.length, id);
    for (const t of mode.safety.thresholds) assert.ok(t.source_url === null || t.source_url.startsWith('https://'), id);
    for (const g of GROUPS) {
      assert.ok(mode.species[g]?.length, `${id}/${g}: no species`);
      for (const s of mode.species[g]) {
        assert.ok(CARD.has(s), `${id}/${g}: ${s} has no driver card`);
        assert.ok(CARD.get(s).region_groups.includes(g), `${id}/${g}: ${s}'s sourced range does not cover ${g}`);
      }
    }
  }
});

test('playbook: a check with no feed says what is missing; a fed check names a SkipperCast tool', () => {
  for (const [id, check] of Object.entries(PLAYBOOK.checks)) {
    assert.ok(check.missing_say.length > 10, id);
    if (check.data !== null) assert.match(check.data, /^(get_conditions\.(\w+|days\[\]\.\w+)|get_port_report|get_rules|species-drivers\.json)$/, id);
  }
  for (const id of ['tide', 'visibility', 'surge', 'surf', 'water_temp', 'high_surf_alert']) assert.equal(PLAYBOOK.checks[id].data, null, `${id} has no feed yet`);
});

// Terra RETURN 1 at c21e794a: wind, seas and swell are per day (days[]), not at the result root; a field name
// that only looks plausible must fail here, so every get_conditions path is read off a real tripConditions result.
test('playbook: every get_conditions path resolves on the real get_conditions result', async () => {
  const intel = read('./fixtures/feeds/intelligence.json'), daily = read('./fixtures/feeds/daily-latest.json');
  const feeds = async url => /intelligence\.json$/.test(url) ? intel : /latest\.json$/.test(url) ? daily : Promise.reject(Error('no feed'));
  // The fixture forecast covers 17:00-19:00 local on its run day.
  const out = await tripConditions({port: 'morro-bay', date: 'today', start_hour: 17, end_hour: 20},
    {now: Date.parse(intel.completed_at), language: 'en', deps: {feeds}, contact: null, settings: advisorSettings({})});
  assert.equal(out.error, undefined);
  assert.ok(out.days.length && out.days[0].available, 'the fixture day has a forecast');
  const paths = Object.values(PLAYBOOK.checks).map(c => c.data).filter(d => d?.startsWith('get_conditions.'));
  assert.deepEqual(paths.sort(), ['get_conditions.advisories', 'get_conditions.days[].seas_ft', 'get_conditions.days[].swell_ft', 'get_conditions.days[].wind_kt']);
  for (const path of paths) {
    const [, leaf, root] = path.match(/^get_conditions\.(?:days\[\]\.(\w+)|(\w+))$/);
    if (!leaf) { assert.ok(Object.hasOwn(out, root), `${path}: not on the result`); continue; }
    for (const day of out.days) assert.ok(Object.hasOwn(day, leaf), `${path}: not on each day`);
    const v = out.days[0][leaf];
    assert.ok(Array.isArray(v) && v.length === 2 && v.every(Number.isFinite), `${path}: no low-high reading on the fixture day`);
  }
  assert.ok(Array.isArray(out.advisories) && out.advisories.length, 'the fixture has an advisory');
});

test('playbook: spearfishing leads with alerts, visibility and surge and never gives boat depth advice; no trip is cleared without cited limits', () => {
  const spear = PLAYBOOK.modes.spear;
  assert.deepEqual(spear.check_first.slice(0, 4), ['marine_alerts', 'high_surf_alert', 'visibility', 'surge']);
  assert.deepEqual(spear.answer_order.slice(0, 4), ['marine_alerts', 'high_surf_alert', 'visibility', 'surge']);
  assert.ok(spear.never.some(n => /boat-only depth/.test(n)));
  assert.equal(PLAYBOOK.modes.charter.safety.gate, 'captain-decides');
  assert.equal(PLAYBOOK.modes.private_boat.safety.gate, 'boat-call');
  for (const id of ['kayak', 'shore', 'pier', 'spear']) assert.equal(PLAYBOOK.modes[id].safety.gate, 'cannot-clear', id);
  for (const id of ['shore', 'pier']) assert.equal(PLAYBOOK.modes[id].check_first[0], 'high_surf_alert', id);
});

// Terra RETURN 2 at c21e794a: a safety gate on the high surf advisory is useless unless the mode checks it, and with no
// NWS surf advisory feed that check's missing wording is the only prompt to look it up.
test('playbook: a mode whose safety gate names a high surf advisory checks it, and says the feed is missing', () => {
  assert.match(PLAYBOOK.checks.high_surf_alert.missing_say, /high surf advisory/i);
  const gated = Object.entries(PLAYBOOK.modes).filter(([, m]) => m.safety.thresholds.some(t => /high surf advisory/i.test(t.rule))).map(([id]) => id);
  assert.deepEqual(gated, ['shore', 'pier', 'spear']);
  for (const id of gated) {
    assert.ok(PLAYBOOK.modes[id].check_first.includes('high_surf_alert'), `${id}: checks for the high surf advisory`);
    assert.ok(PLAYBOOK.modes[id].answer_order.includes('high_surf_alert'), `${id}: answers it`);
  }
});

test('playbook: every SkipperCast region is in exactly one region group', () => {
  const regions = readdirSync(new URL('../regions/', import.meta.url)).filter(r => existsSync(new URL(`../regions/${r}/region.json`, import.meta.url)));
  const grouped = GROUPS.flatMap(g => PLAYBOOK.region_groups[g].regions);
  assert.equal(new Set(grouped).size, grouped.length, 'a region is in two groups');
  assert.deepEqual([...grouped].sort(), [...regions].sort());
});

test('driver cards: the 10 first-set species, cabezon (wave 2 B5), kelp greenling (wave 2 kg), jacksmelt (wave 2 js), Pacific bonito (wave 2 bn), white croaker (wave 2 wc), leopard shark and bat ray (wave 2 lb), monkeyface prickleback (wave 2 mp), each with the nine drivers, sourced or saying what is missing', () => {
  assert.deepEqual(CARDS.species.map(c => c.id), [...FIRST_SET, 'cabezon', 'kelp-greenling', 'jacksmelt', 'bonito', 'white-croaker', 'leopard-shark', 'bat-ray', 'monkeyface-prickleback']);
  for (const card of CARDS.species) {
    assert.deepEqual(Object.keys(card.drivers), DRIVERS, card.id);
    assert.ok(card.region_groups.length && card.region_groups.every(g => GROUPS.includes(g)), card.id);
    assert.equal(card.regulations_ref, card.advisor_key, card.id);
    if (NOT_YET_KEYED.has(card.id)) assert.equal(card.advisor_key, null, card.id);
    else assert.equal(resolveSpecies(card.advisor_key)?.key, card.advisor_key, card.id);
    const {rules, ...rest} = card.drivers;
    assert.equal(rules.via, 'get_rules', card.id);
    assert.ok(rules.topics.length, card.id);
    for (const [name, d] of Object.entries(rest)) {
      const at = `${card.id}.${name}`;
      if (d.value === null) { assert.ok(d.missing?.length > 10, at); assert.equal(d.sources, undefined, at); continue; }
      assert.ok(typeof d.value === 'string' && d.value.length > 5, at);
      assert.ok(d.sources.length && d.sources.every(u => u.startsWith('https://')), at);
      assert.ok(['agency', 'literature', 'secondary'].includes(d.source_kind), at);
      assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(d.checked_at) && d.checked_at <= CARDS.reviewed_at, at);
      assert.ok(Object.hasOwn(CARDS.confidence_words, d.confidence), at);
      const fit = d.fit ?? {};
      if (fit.months) assert.ok(fit.months.length && fit.months.every(m => Number.isInteger(m) && m >= 1 && m <= 12), at);
      for (const k of ['ft', 'f']) if (fit[k]) assert.ok(fit[k].length === 2 && fit[k][0] < fit[k][1], at);
      // A temperature range says whether it is tied to catches or only where the fish is found (worth_it reads only catch).
      if (fit.f) assert.ok(['catch', 'range'].includes(fit.basis), `${at}: basis`);
      else assert.equal(fit.basis, undefined, at);
      if (fit.best) assert.ok(['day', 'dusk', 'night'].includes(fit.best), at);
      if (fit.effect) assert.equal(fit.effect, 'none', at);
    }
  }
});

test('public files: no internal-only research host, no odds or scores, no copied rule numbers', () => {
  for (const [name, data] of [['playbook', PLAYBOOK], ['cards', CARDS]]) {
    const text = JSON.stringify(data);
    const urls = text.match(/https?:\/\/[^"\s]+/g) ?? [];
    assert.deepEqual(urls.filter(u => INTERNAL_HOSTS.test(new URL(u).host)), [], name);
    const {method, ...rest} = data;
    const odds = JSON.stringify(rest).match(NO_ODDS);
    assert.equal(odds, null, `${name}: ${odds?.[0]}`);
  }
  for (const card of CARDS.species) assert.doesNotMatch(JSON.stringify(card.drivers.rules), /\d/, `${card.id}: rule text copied`);
});

test('driver cards match the CDFW pages read 2026-12-05', () => {
  const d = (id, name) => CARD.get(id).drivers[name];
  assert.deepEqual(d('white-seabass', 'water_temp').fit, {f: [55, 61], basis: 'range'}); // "between 55° and 61°F" (time spent, not catches)
  assert.deepEqual(d('white-seabass', 'spawning').fit.months, [3, 4, 5, 6, 7, 8, 9]); // "March through September"
  assert.deepEqual(d('kelp-bass', 'spawning').fit.months, [4, 5, 6, 7, 8, 9, 10, 11]); // "April through November"
  assert.deepEqual(d('kelp-bass', 'depth').fit.ft, [9, 70]);                    // "most abundant from 9.0 to 70.0 ft"
  assert.deepEqual(d('yellowtail', 'spawning').fit.months, [4, 5, 6, 7, 8, 9, 10]); // "April through October"
  assert.deepEqual(d('lobster', 'depth').fit.ft, [0, 210]);                     // "intertidal to 64 m (210 ft)"
  assert.equal(d('lobster', 'light').fit.best, 'night');                        // "nocturnal foraging"
  assert.ok(!CARD.get('dungeness').region_groups.includes('South'));            // "rarely found south of Point Conception"
});

// Wave 2 B5 (AGE-2378): the cabezon card, typed from the CDFW Marine Species Portal cabezon page read 2026-12-10.
test('the cabezon card matches the CDFW page read 2026-12-10, and says what no source gave', () => {
  const d = name => CARD.get('cabezon').drivers[name];
  assert.deepEqual(d('spawning').fit.months, [10, 11, 12, 1, 2, 3]);           // "spawning occurs October to March and peaks in January"
  assert.match(d('spawning').value, /poisonous/);                             // "Cabezon eggs are poisonous to humans."
  assert.deepEqual(d('depth').fit.ft, [0, 758]);                              // "from the intertidal to 231 meters (758 feet)"
  assert.match(d('habitat').value, /jetties/);                                // "often found near kelp beds, jetties, isolated rocky reefs"
  assert.match(d('bait').value, /crabs, small lobsters/);                     // "crabs, small lobsters, mollusks (abalone, squid, octopi)"
  for (const name of ['season', 'water_temp', 'tide_current', 'light']) assert.equal(d(name).value, null, name);
  assert.deepEqual(new Set(['depth', 'habitat', 'bait', 'spawning'].flatMap(n => d(n).sources)), new Set(['https://marinespecies.wildlife.ca.gov/cabezon/']));
});

// Wave 2 kg (AGE-2378): the kelp greenling card, typed from the CDFW Marine Species Portal kelp greenling page read 2026-12-11.
test('the kelp greenling card matches the CDFW page read 2026-12-11, and says what no source gave', () => {
  const card = CARD.get('kelp-greenling');
  const d = name => card.drivers[name];
  assert.deepEqual(card.region_groups, ['North', 'Central']);                // "rare south of Point Conception"
  assert.deepEqual(d('spawning').fit.months, [9, 10, 11, 12]);               // "spawning occurs between September and December"
  assert.match(d('spawning').value, /males guard/);                          // "male kelp greenling guard the egg masses"
  assert.deepEqual(d('depth').fit.ft, [0, 489]);                             // "from the intertidal to approximately 149 meters (489 feet)"
  assert.match(d('depth').value, /328 ft/);                                  // "more common at depths shallower than 100 meters (328 feet)"
  assert.match(d('habitat').value, /rocky coasts, around jetties and in kelp beds/);
  assert.deepEqual(d('habitat').fit.tags, ['rock', 'kelp']);
  assert.match(d('bait').value, /crabs, shrimp, snails, chitons/);           // "crabs, shrimp, snails, chitons, abalones, octopi, fish, fish eggs, and algae"
  for (const name of ['season', 'water_temp', 'tide_current', 'light']) assert.equal(d(name).value, null, name);
  assert.deepEqual(new Set(['depth', 'habitat', 'bait', 'spawning'].flatMap(n => d(n).sources)), new Set(['https://marinespecies.wildlife.ca.gov/kelp-greenling/']));
  assert.equal(card.advisor_key, 'kelp-greenling', 'the rules table key');
});

// Wave 2 js (AGE-2378): the jacksmelt card, typed from CDFW's Jacksmelt Enhanced Status Report pages on the Marine Species
// Portal (at a glance, the species, the fishery), read 2026-12-11 (Pacific).
test('the jacksmelt card matches the CDFW Enhanced Status Report pages read 2026-12-11 and the Central beach guide, and says what no source gave', () => {
  const card = CARD.get('jacksmelt');
  const d = name => card.drivers[name];
  assert.deepEqual(card.region_groups, ['North', 'Central', 'South']);   // "range from Yaquina Bay, Oregon to Santa Maria Bay, Baja California"
  assert.deepEqual([card.advisor_key, card.regulations_ref], [null, null], 'the diet card does not link to unconfirmed rules');
  assert.deepEqual(d('depth').fit.ft, [5, 95]);                         // "school in nearshore waters from 5 to 50 feet ... down to 95 feet"
  assert.match(d('depth').value, /5-50 ft/);
  assert.match(d('habitat').value, /^Shallow estuaries, bays, kelp canopy and sandy beaches\./);   // "estuaries, bays, kelp canopy, and along sandy beaches"
  assert.match(d('habitat').value, /after barred surfperch and striped bass/);                      // 2007-2018 Santa Cruz to San Luis Obispo surveys
  assert.match(d('bait').value, /^Sabiki jigs, small squid strips under a float, metal lures or flies/);   // "'sabiki' jigs ..., strips of squid suspended beneath floats, or metal lures"
  assert.deepEqual(d('spawning').fit.months, [10, 11, 12, 1, 2, 3]);    // "peaks in the fall to early spring"; "October through March" (south)
  assert.match(d('spawning').value, /January-February in northern California/);
  assert.match(d('water_temp').value, /60 F/);                           // "when water temperatures are elevated above 15.6°C (60°F)"
  assert.equal(d('water_temp').fit, undefined, 'an observation, not a temperature window');
  assert.equal(d('water_temp').confidence, 'low');
  for (const name of ['tide_current', 'light']) assert.equal(d(name).value, null, name);
  // Run 109 (wave 2 js2): the Central beach guide (C.CAsurfbro.pdf, re-read 2026-12-12) gives "Jacksmelt April – August";
  // the Southern guide lists no jacksmelt, so no other region's months are claimed. Commercial landings stay out.
  assert.deepEqual(d('season').fit.months, [4, 5, 6, 7, 8]);
  assert.match(d('season').value, /^Peak beach months in Central California are April to August \(CDFG beach guide\)\./);
  assert.match(d('season').value, /commercial landings by month .* are not angler catch/);
  assert.deepEqual([d('season').sources[0], d('season').confidence], ['https://caseagrant.ucsd.edu/sites/default/files/C.CAsurfbro.pdf', 'medium']);
  const pages = new Set(['depth', 'habitat', 'water_temp', 'bait', 'spawning'].flatMap(n => d(n).sources));
  assert.deepEqual([...pages].sort(), ['https://marinespecies.wildlife.ca.gov/jacksmelt/the-fishery/', 'https://marinespecies.wildlife.ca.gov/jacksmelt/the-species/']);
  assert.deepEqual(card.diet.measured, []);
  assert.match(card.diet.not_measured.said, /without amounts/);
});

// Typed from the CDFG beach guides (caseagrant.ucsd.edu C.CAsurfbro.pdf, S.CAsurfbro.pdf) and the CDFW striped bass
// page (wildlife.ca.gov/Fishing/Inland/Striped-Bass), read 2026-12-09.
test('surfperch, striped bass and halibut season, tide and light match the beach guides read 2026-12-09', () => {
  const d = (id, name) => CARD.get(id).drivers[name];
  // "Surfperch October – June" (Central) and "Surfperch September – May" (Southern): only the shared months.
  assert.deepEqual(d('surfperch', 'season').fit.months, [10, 11, 12, 1, 2, 3, 4, 5]);
  assert.deepEqual(d('striped-bass', 'season').fit.months, [4, 5, 6, 7, 8, 9]);  // "Striped Bass April – September"
  assert.match(d('striped-bass', 'season').value, /do not feed actively in cold water/); // CDFW Seasons
  // Run 109 (wave 2 hb, re-read 2026-12-12): "California Halibut May – August" (Central) and "June – October" (Southern);
  // the card's CDFW summer months are exactly the months both guides share.
  assert.deepEqual(d('halibut', 'season').fit.months, [6, 7, 8]);
  // Both guides list California halibut among the commonly caught surf species, so their when-to-go advice covers it too.
  for (const id of ['surfperch', 'striped-bass', 'halibut']) {
    assert.match(d(id, 'tide_current').value, /incoming high tide/);            // "On an incoming high tide"
    assert.match(d(id, 'light').value, /early morning or the hour before dusk/); // "In the early morning or an hour before dusk"
    // Generic angling advice, not a catch study: never more than a rough guide, and never typed for the score.
    for (const name of ['tide_current', 'light']) {
      assert.equal(d(id, name).confidence, 'low', `${id}.${name}`);
      assert.equal(d(id, name).fit, undefined, `${id}.${name}`);
    }
  }
  assert.equal(d('striped-bass', 'water_temp').fit, undefined);                // no number: never a temperature window
});

// Wave 2 bn (AGE-2378): the Pacific bonito card, typed from CDFW's bonito chapters in California's Living Marine
// Resources (2001, pp. 215-218) and the Status of the Fisheries Report 2008 (chapter 9), both re-read 2026-12-12.
test('the Pacific bonito card matches the CDFW 2001 and 2008 status reports read 2026-12-12, and says what no source gave', () => {
  const card = CARD.get('bonito');
  const d = name => card.drivers[name];
  const [LMR, SFR] = ['https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=34315&inline', 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=34441&inline'];
  assert.deepEqual(card.region_groups, ['Central', 'South']);   // centred between southern California and central Baja; north in warm years
  assert.deepEqual([card.advisor_key, card.regulations_ref], ['bonito', 'bonito'], 'the rules table key');
  // "North of Point Conception, recreational anglers usually take bonito during the fall months."
  assert.deepEqual(d('season').fit.months, [9, 10, 11]);
  assert.match(d('season').value, /^North of Point Conception, anglers usually take bonito in the fall months \(read here as September to November\)/);
  assert.equal(d('season').confidence, 'medium', 'the guide names a season, not months');
  assert.deepEqual(d('depth').fit.ft, [0, 120]);                    // "over the continental shelf (to a depth of 120 feet; 37 meters)"
  assert.match(d('habitat').value, /occasional catches from piers and jetties/);   // "occasional catches from the shore modes, primarily piers and jetties"
  assert.equal(d('habitat').fit, undefined);
  assert.match(d('bait').value, /^Live anchovies and sardines, or cast or trolled metal lures and feather jigs/);
  assert.deepEqual(d('spawning').fit.months, [1, 2, 3, 4, 5]);      // "begins in January and lasts about five months"
  assert.equal(d('water_temp').fit, undefined, 'no number: never a temperature window');
  assert.equal(d('water_temp').confidence, 'low');
  for (const name of ['tide_current', 'light']) assert.equal(d(name).value, null, name);
  assert.deepEqual(new Set(['season', 'depth', 'habitat', 'water_temp', 'bait', 'spawning'].flatMap(n => d(n).sources)), new Set([LMR, SFR]));
  assert.deepEqual(card.diet.measured, []);
  assert.match(card.diet.not_measured.said, /^No Central stomach study was reviewed\..*without amounts/);
});

// Wave 2 ws (AGE-2378): white seabass from a pier, jetty or breakwater. The card is the reviewed first-set card; it gains
// only a diet row, from CDFW's White Seabass Enhanced Status Report (the species, 1.4.2), re-read 2026-12-12.
test('the white seabass card gains a not-measured diet row from the CDFW species page read 2026-12-12; its drivers are unchanged', () => {
  const card = CARD.get('white-seabass');
  const SPECIES = 'https://marinespecies.wildlife.ca.gov/white-seabass/the-species/';
  assert.deepEqual(card.diet.measured, []);
  // "opportunistic feeders on a variety of pelagic fish and invertebrate species including northern anchovy, jack
  // mackerel, Pacific mackerel, Pacific sardine, as well as market squid, other small fishes, and pelagic red crabs when available"
  assert.match(card.diet.not_measured.said, /^No measured stomach study of white seabass from Central California was reviewed\. CDFW calls them opportunistic feeders/);
  for (const prey of ['northern anchovy', 'jack mackerel', 'Pacific mackerel', 'Pacific sardine', 'market squid', 'pelagic red crabs']) assert.ok(card.diet.not_measured.said.includes(prey), prey);
  assert.match(card.diet.not_measured.said, /without amounts\.$/);
  assert.deepEqual([card.diet.not_measured.sources, card.diet.not_measured.checked_at], [[SPECIES], '2026-12-12']);
  // The drivers the Friend and the FB03 catalog read are the 12-05 card's: spring-summer months, no tide effect (so no
  // shore timing), squid first.
  assert.deepEqual(card.drivers.season.fit.months, [4, 5, 6, 7, 8, 9]);
  assert.equal(card.drivers.tide_current.fit.effect, 'none');
  assert.match(card.drivers.bait.value, /^Squid first/);
  assert.deepEqual([card.advisor_key, card.regulations_ref], ['white-seabass', 'white-seabass'], 'the rules table key');
});

// Wave 2 wc (AGE-2378): the white croaker card, typed from CDFW's White Croaker Enhanced Status Report (2019; the species
// and the fishery pages), re-read 2026-12-12.
test('the white croaker card matches the CDFW Enhanced Status Report read 2026-12-12, and says what no source gave', () => {
  const card = CARD.get('white-croaker');
  const d = name => card.drivers[name];
  const [SPECIES, FISHERY] = ['https://marinespecies.wildlife.ca.gov/white-croaker/the-species/', 'https://marinespecies.wildlife.ca.gov/white-croaker/the-fishery/'];
  // A rules-only key (species-synonyms.json rules_only), like jacksmelt: the card is found by name; SHORE_FISH carries
  // the rules table key `white-croaker`.
  assert.deepEqual([card.advisor_key, card.regulations_ref, card.region_groups], [null, null, ['Central', 'South']]);
  // No peak catch months anywhere in the report: the season says so and never fits a month.
  assert.equal(d('season').value, null);
  assert.match(d('season').missing, /No source we reviewed gives peak catch months/);
  // "most abundant in the surf zone (10 feet (ft) or 3 meters (m)) to about 130 m (426 ft)"
  assert.deepEqual(d('depth').fit.ft, [10, 426]);
  // "most fish caught from manmade/jetty structures (54.3%)"; "very easy to catch from piers or jetties in sand or muddy
  // areas"; "shifted north to the central and bay areas" after 2012. Said in words: the public files carry no percentages.
  assert.match(d('habitat').value, /Over half the catch is from piers and jetties, where CDFW calls them very easy to catch over sand or mud/);
  assert.match(d('habitat').value, /shifted north to the central coast after 2012/);
  assert.equal(d('habitat').fit, undefined);
  // "all year off the central California coast, with peak spawning occurring from January through April"
  assert.deepEqual(d('spawning').fit.months, [1, 2, 3, 4]);
  assert.equal(d('water_temp').fit, undefined, 'no number: never a temperature window');
  assert.equal(d('water_temp').confidence, 'low');
  // Movement studies, not catch: a low-confidence line with no fit, so it never times a trip.
  assert.equal(d('light').fit, undefined);
  assert.equal(d('light').confidence, 'low');
  for (const name of ['tide_current', 'bait']) assert.equal(d(name).value, null, name);
  assert.deepEqual(new Set(['depth', 'habitat', 'water_temp', 'light', 'spawning'].flatMap(n => d(n).sources)), new Set([SPECIES, FISHERY]));
  // "45% crustaceans (amphipods and copepods dominate) and 44% polychaetes (Ware 1979)": outer Los Angeles Harbor, no
  // sampling years given, so it is not a measured row.
  assert.deepEqual(card.diet.measured, []);
  assert.match(card.diet.not_measured.said, /^No measured stomach study of white croaker from Central California was reviewed\. CDFW summarises one gut-content study near waste discharges in outer Los Angeles Harbor \(Ware 1979; it gives no sampling years\)/);
  assert.match(card.diet.not_measured.said, /crustaceans \(amphipods and copepods most\) and polychaete worms, each a little under half/);
  assert.equal(JSON.stringify(card).includes('%'), false);
});

// Wave 2 lb (AGE-2378): the leopard shark and bat ray cards, typed from CDFW's Species-at-a-Glance pages, the 2001
// California's Living Marine Resources leopard shark chapter and CDFW's leopard shark Status of the Fisheries chapter,
// all re-read 2026-12-12.
test('the leopard shark and bat ray cards match the CDFW pages read 2026-12-12, and say what no source gave', () => {
  const LS_GLANCE = 'https://marinespecies.wildlife.ca.gov/leopard-shark/false/', LS_SFR = 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=34410';
  const LS_CLMR = 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=34290', BR_GLANCE = 'https://marinespecies.wildlife.ca.gov/bat-ray/false/';
  for (const id of ['leopard-shark', 'bat-ray']) {
    const card = CARD.get(id), d = name => card.drivers[name];
    // Rules keys with no species page yet (asked of AGE-915): the card is found by name; SHORE_FISH carries the key.
    assert.deepEqual([card.advisor_key, card.regulations_ref, card.region_groups], [null, null, ['North', 'Central', 'South']], id);
    // No peak catch months, light advice or bait in any source read: each says so, and no season, timing or bait line is made.
    for (const name of ['season', 'water_temp', 'light', 'bait']) assert.equal(d(name).value, null, `${id} ${name}`);
    assert.match(d('season').missing, /^No source we reviewed gives peak catch months/, id);
    assert.deepEqual(card.diet.measured, [], id);
    assert.equal(JSON.stringify(card).includes('%'), false, id);
  }
  const ls = name => CARD.get('leopard-shark').drivers[name], br = name => CARD.get('bat-ray').drivers[name];
  // "seasonally abundant in central and northern California bays and estuaries, but leave for the open coast in the winter months"
  assert.match(ls('season').missing, /seasonally abundant in bays and estuaries and leave for the open coast in winter/);
  // "primarily in shallow water areas less then 60 feet"; "rarely found in water more than ... 65 feet"; "as deep as ... 300 feet"
  assert.deepEqual(ls('depth').fit.ft, [0, 60]);
  assert.deepEqual(new Set(ls('depth').sources), new Set([LS_SFR, LS_GLANCE]));
  // "abundant in bays and along sandy beaches of southern and central California"; shore 44 percent (survey), 41 percent
  // (1980s central California tagging); private boats 55 percent. Said in words.
  assert.match(ls('habitat').value, /abundant in bays and along sandy beaches of central and southern California/);
  assert.match(ls('habitat').value, /Shore anglers land a little under half of the sport catch and private boats most of the rest/);
  // "known to move out and in with the tides to feed over shallow tidal mudflats": movement, not catch, and with no light
  // advice the timing never applies it.
  assert.match(ls('tide_current').value, /^Bay tracking, not catch studies/);
  assert.equal(ls('tide_current').fit, undefined);
  // "Birth apparently takes place from March through July."
  assert.deepEqual(ls('spawning').fit.months, [3, 4, 5, 6, 7]);
  assert.deepEqual(CARD.get('leopard-shark').diet.not_measured.sources, [LS_CLMR, LS_GLANCE]);
  // "Shallow Sandy Environment from the surface to depths of 150 feet."; "Taken statewide primarily in bays and estuaries
  // but also on the open coast."; "Mating takes place during the summer months and the young are born alive, apparently the
  // following summer" (no month numbers, so no fit).
  assert.deepEqual(br('depth').fit.ft, [0, 150]);
  assert.match(br('habitat').value, /^Shallow sandy bottom\. Taken all along the coast, mostly in bays and estuaries but also on the open coast/);
  assert.equal(br('spawning').fit, undefined);
  assert.equal(br('tide_current').value, null);
  assert.deepEqual(new Set(['depth', 'habitat', 'spawning'].flatMap(n => br(n).sources)), new Set([BR_GLANCE]));
  assert.match(CARD.get('bat-ray').diet.not_measured.said, /in bays and sloughs clams, oysters, shrimp and crabs, and on the open coast abalones and other snails\.$/);
});

// Wave 2 mp (AGE-2378): the monkeyface prickleback card, typed from CDFW's Species-at-a-Glance page and the 2001
// California's Living Marine Resources monkeyface prickleback chapter (Lea and Reilly), both re-read 2026-12-12.
test('the monkeyface prickleback card matches the CDFW pages read 2026-12-12, and says what no source gave', () => {
  const GLANCE = 'https://marinespecies.wildlife.ca.gov/monkeyface-prickleback/false/', CLMR = 'https://nrm.dfg.ca.gov/FileHandler.ashx?DocumentID=34299';
  const card = CARD.get('monkeyface-prickleback'), d = name => card.drivers[name];
  // A rules key with no species page yet: the card is found by name; SHORE_FISH carries the key. Its range runs to Baja
  // California ("rare south of Point Conception", said in the habitat words), so every group keeps the card.
  assert.deepEqual([card.advisor_key, card.regulations_ref, card.region_groups], [null, null, ['North', 'Central', 'South']]);
  // No peak catch months, light advice, water temperature or named bait in either source: each says so.
  for (const name of ['season', 'water_temp', 'light', 'bait']) assert.equal(d(name).value, null, name);
  assert.match(d('season').missing, /^No source we reviewed gives peak catch months; CDFW says they may be taken all year\.$/);
  // "a small baited hook ... inserted into crevices or cracks in the rocks"; "The bait is placed in front of or in holes"
  assert.match(d('bait').missing, /^No source we reviewed names a bait/);
  // "from the intertidal zone to 24 meters (80 feet)"; "normally occur in the intertidal zone"
  assert.deepEqual(d('depth').fit.ft, [0, 80]);
  // "rocky areas with ample crevices, including high and low intertidal tide pools, jetties and breakwaters"; "most
  // common off central California from San Luis Obispo County to Sonoma County, and is uncommon south of Point Conception"
  assert.match(d('habitat').value, /^Rocky intertidal with plenty of crevices, boulders and seaweed cover: high and low tide pools, jetties and breakwaters/);
  assert.match(d('habitat').value, /most common from San Luis Obispo County to Sonoma County and uncommon south of Point Conception/);
  // "primarily active during periods of a flooding tide" (telemetry, not catch); with no light advice the timing never
  // applies it.
  assert.match(d('tide_current').value, /^Tracking, not catch studies: CDFW says they are mostly active on a flooding \(rising\) tide\./);
  assert.equal(d('tide_current').fit, undefined);
  assert.equal(d('tide_current').confidence, 'medium');
  // "Spawning occurs from January to May, with peak spawning from February to April."
  assert.deepEqual(d('spawning').fit.months, [1, 2, 3, 4, 5]);
  for (const name of ['depth', 'habitat', 'tide_current', 'spawning']) assert.deepEqual(d(name).sources, [CLMR, GLANCE], name);
  // The CLMR chapter cites a measured study of large fish (Miller and Marshall 1987) that was not read: no measured row.
  assert.deepEqual(card.diet.measured, []);
  assert.deepEqual(card.diet.not_measured.sources, [CLMR, GLANCE]);
  assert.match(card.diet.not_measured.said, /from about 3 inches they eat almost only seaweed/);
  assert.equal(JSON.stringify(card).includes('%'), false);
});
