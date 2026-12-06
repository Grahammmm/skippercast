// Fishing Friend brain v1, check 2 (spec 012, AgentOrange AGE-937): get_approach and answers/audience.ts read
// the reviewed audience playbook and species driver cards, so a spearfisher in Morro Bay, a shore angler in
// San Diego and a charter angler out of Avila get different guidance from the same question. Contracts and the
// bugs they catch:
// 1. The three sample audiences get their own first checks, safety gate and region group (a mode that silently
//    falls back to boat advice for a diver).
// 2. Mode: the saved one is used, a stated one wins and asks to be saved, none gives need_mode with the one
//    playbook question and no mode advice (asking every turn, or guessing a mode).
// 3. A check with no SkipperCast feed carries its missing_say, word for word (a guessed visibility or surf).
// 4. Drivers keep their confidence in the card's words; missing drivers say what is missing; species words find
//    the right card ("striped bass" never lands on calico bass); a fish outside the region is flagged.
// 5. Every mode x region group x card (and no card) fits one tool read and never loses the safety gate (the
//    engine cuts longer JSON, which would no longer parse).
// 6. Every port resolves to a region group; the prompt's confidence words match the cards'.
// Offline: pure reads of the committed catalog files.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const PLAYBOOK = read('../catalog/advisor/audience-playbook.json');
const CARDS = read('../catalog/advisor/species-drivers.json');
const PORTS = read('../catalog/home-ports.json').ports;
const {getApproach, APPROACH_NOTE} = await import('../server/advisor/tools/get_approach.ts');
const {approachFor, cardFor, modeFrom, regionGroup, MODE_IDS, ASK_MODE} = await import('../server/advisor/answers/audience.ts');
const {TOOL_RESULT_MAX} = await import('../server/advisor/tools/tool.ts');
const {APPROACH_RULE} = await import('../server/advisor/prompts/system.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');

const settings = advisorSettings({});
const approach = (input, contact = {}) => getApproach.run(input, {contact: {id: 'c1', role: 'angler', home_port: null, fishing_mode: null, ...contact}, settings, env: {}})
  .then(out => out.result);
const checks = r => r.check_first.map(c => c.check);

test('three sample audiences: spear in Morro Bay, shore in San Diego, charter out of Avila get different, correct guidance', async () => {
  const spear = await approach({species_key: 'white seabass'}, {home_port: 'morro-bay', fishing_mode: 'spear'});
  const shore = await approach({mode: 'shore', species_key: 'surfperch'}, {home_port: 'san-diego'});
  const charter = await approach({mode: 'charter', species_key: 'rockfish'}, {home_port: 'port-san-luis'});
  assert.deepEqual([spear.region_group, shore.region_group, charter.region_group], ['Central', 'South', 'Central']);
  // Spearfishing leads with alerts, the high surf advisory, visibility and surge (no feed for the last three) and keeps diver safety.
  assert.deepEqual(checks(spear).slice(0, 4), ['marine_alerts', 'high_surf_alert', 'visibility', 'surge']);
  assert.deepEqual(spear.answer_order.slice(0, 4), ['marine_alerts', 'high_surf_alert', 'visibility', 'surge']);
  assert.equal(spear.safety.gate, 'cannot-clear');
  assert.ok(spear.safety.notes.some(n => /buddy/.test(n)) && spear.safety.notes.some(n => /blackout/.test(n)));
  assert.ok(spear.never.some(n => /depth/.test(n)), 'never boat depth advice for a diver');
  assert.ok(spear.rules_topics.some(t => /spear/.test(t)));
  // Shore starts with surf hazards it cannot read, and the tide it cannot read either.
  assert.deepEqual(checks(shore).slice(0, 2), ['high_surf_alert', 'surf']);
  assert.ok(checks(shore).includes('tide') && shore.safety.gate === 'cannot-clear');
  assert.ok(shore.species_first.includes('surfperch') && shore.drivers.species === 'surfperch');
  // Charter: the captain decides; seas and wind come from get_conditions; reports from get_port_report.
  assert.equal(charter.safety.gate, 'captain-decides');
  assert.deepEqual(charter.check_first.slice(0, 4), [{check: 'marine_alerts', from: 'get_conditions.advisories'}, {check: 'seas', from: 'get_conditions.days[].seas_ft'},
    {check: 'wind', from: 'get_conditions.days[].wind_kt'}, {check: 'recent_reports', from: 'get_port_report'}]);
  assert.ok(!charter.check_first.some(c => c.no_feed), 'every charter check has a feed');
  assert.equal(new Set([spear, shore, charter].map(r => checks(r).join())).size, 3, 'three different check orders');
  for (const r of [spear, shore, charter]) assert.equal(r.note, APPROACH_NOTE);
});

test('mode: saved is used, a stated one wins and is to be saved, none asks the one playbook question', async () => {
  const saved = await approach({}, {home_port: 'morro-bay', fishing_mode: 'kayak'});
  assert.deepEqual([saved.mode, saved.mode_from, saved.save_mode], ['kayak', 'saved', undefined]);
  const stated = await approach({mode: 'pier'}, {home_port: 'morro-bay', fishing_mode: 'kayak'});
  assert.deepEqual([stated.mode, stated.mode_from, stated.save_mode], ['pier', 'asked', 'Save it with update_profile fishing_mode pier.']);
  const none = await approach({species_key: 'lings'}, {home_port: 'morro-bay'});
  assert.equal(none.need_mode, true);
  assert.equal(none.ask, 'Boat, kayak, shore, pier or diving?');
  assert.equal(none.ask, ASK_MODE);
  assert.equal(none.check_first, undefined, 'no mode advice without a mode');
  assert.equal(none.drivers.species, 'lingcod', 'drivers do not depend on the mode');
  assert.equal((await approach({mode: 'yacht'}, {fishing_mode: 'nonsense'})).need_mode, true, 'unknown modes are not modes');
  assert.deepEqual(MODE_IDS, Object.keys(PLAYBOOK.modes));
  for (const [text, mode] of [['spearfishing', 'spear'], ['off the pier', 'pier'], ['party boat', 'charter'], ['my boat', 'private_boat'], ['from the beach', 'shore'], ['yak', 'kayak'], ['golf', null]])
    assert.equal(modeFrom(text), mode, text);
});

test('a check with no SkipperCast feed says its missing_say word for word; a fed check names its tool', () => {
  for (const mode of MODE_IDS) for (const group of Object.keys(PLAYBOOK.region_groups)) {
    const region = PLAYBOOK.region_groups[group].regions[0];
    const {result} = approachFor(mode, region, null, TOOL_RESULT_MAX);
    assert.deepEqual(checks(result), PLAYBOOK.modes[mode].check_first, `${mode}/${group}`);
    for (const c of result.check_first) {
      const want = PLAYBOOK.checks[c.check];
      assert.deepEqual(c, want.data ? {check: c.check, from: want.data} : {check: c.check, no_feed: true, say: want.missing_say}, `${mode}/${c.check}`);
    }
    assert.deepEqual(result.species_first, PLAYBOOK.modes[mode].species[group]);
  }
});

test('drivers: confidence in the card words, missing ones say what is missing, rules only as get_rules topics; species words find the right card', async () => {
  const words = CARDS.confidence_words;
  for (const card of CARDS.species) {
    const {result} = approachFor('shore', 'morro-bay', card.id, TOOL_RESULT_MAX * 2);
    const d = result.drivers;
    assert.equal(d.species, card.id);
    for (const u of d.used) {
      const src = card.drivers[u.driver];
      assert.equal(u.value, src.value, `${card.id}.${u.driver}`);
      assert.equal(u.confidence, words[src.confidence], `${card.id}.${u.driver} confidence words`);
      assert.equal(u.source, src.sources[0]);
    }
    for (const m of d.missing) assert.equal(m.say, card.drivers[m.driver].missing, `${card.id}.${m.driver}`);
    assert.equal(d.used.length + d.missing.length, Object.keys(card.drivers).length - 1, `${card.id}: every driver but rules`);
    assert.deepEqual(d.rules, {via: 'get_rules', topics: card.drivers.rules.topics});
  }
  for (const [text, id] of [['lings', 'lingcod'], ['vermilion', 'rockfish'], ['striped bass', 'striped-bass'], ['stripers striped bass', 'striped-bass'], ['calico bass', 'kelp-bass'],
    ['barred surfperch', 'surfperch'], ['california-halibut', 'halibut'], ['spiny lobster', 'lobster'], ['Dungeness crab', 'dungeness'], ['unicorn', null]])
    assert.equal(cardFor(text)?.id ?? null, id, text);
  const unknown = await approach({mode: 'charter', species_key: 'unicorn'}, {home_port: 'morro-bay'});
  assert.deepEqual([unknown.drivers, unknown.drivers_missing], [null, "I don't have a driver card for that fish yet."]);
  const north = await approach({mode: 'kayak', port: 'Crescent City', species_key: 'lobster'});
  assert.equal(north.region_group, 'North');
  assert.match(north.out_of_range, /California spiny lobster.*North/);
  assert.equal((await approach({mode: 'kayak', port: 'San Diego', species_key: 'lobster'})).out_of_range, undefined);
});

test('every mode x region group x card fits one tool read and keeps the safety gate and rules', async () => {
  const species = [null, ...CARDS.species.map(c => c.id)];
  for (const mode of [null, ...MODE_IDS]) for (const group of Object.keys(PLAYBOOK.region_groups)) for (const s of species) {
    const port = PORTS.find(p => regionGroup(p.region) === group).id;
    const r = await approach({...(mode ? {mode} : {}), port, ...(s ? {species_key: s} : {})});
    const size = JSON.stringify(r).length;
    assert.ok(size <= TOOL_RESULT_MAX, `${mode}/${group}/${s}: ${size} chars`);
    if (mode) {
      assert.deepEqual([r.safety.gate, r.safety.rules], [PLAYBOOK.modes[mode].safety.gate, PLAYBOOK.modes[mode].safety.thresholds.map(t => t.rule)], `${mode}/${group}/${s}`);
      assert.deepEqual(r.never, PLAYBOOK.modes[mode].never);
    }
    if (s) assert.equal(r.drivers.species, s);
  }
});

test('places: every port is in a region group; a named port wins; an unknown port is echoed; an unlisted region answers only generally', async () => {
  for (const p of PORTS) assert.ok(regionGroup(p.region), `${p.id} (${p.region}) has a region group`);
  const named = await approach({mode: 'shore', port: 'San Diego'}, {home_port: 'morro-bay'});
  assert.deepEqual([named.region, named.region_group], ['southern-california', 'South']);
  const unknown = await approach({mode: 'shore', port: 'Atlantis'}, {home_port: 'morro-bay'});
  assert.deepEqual([unknown.region_group, unknown.port_unknown], ['Central', 'Atlantis']);
  assert.match(approachFor('shore', 'gulf-of-maine', null, TOOL_RESULT_MAX).result.region_note, /only generally/);
});

test('the HOW THEY FISH prompt rule uses the cards\' confidence words and the playbook\'s safety gates', () => {
  for (const w of Object.values(CARDS.confidence_words)) assert.ok(APPROACH_RULE.includes(w), w);
  for (const gate of new Set(Object.values(PLAYBOOK.modes).map(m => m.safety.gate))) {
    if (gate === 'boat-call') continue;   // the boat call itself comes from get_best_bets / get_conditions
    assert.ok(APPROACH_RULE.includes(gate), gate);
  }
  assert.match(APPROACH_RULE, /update_profile fishing_mode/);
  assert.match(APPROACH_RULE, /Never ask again/);
});
