// Fishing-friend species knowledge base v1 (catalog/advisor/species-kb.json +
// server/advisor/score/species-kb.ts, issue #3845 slice 2): every fact cites an allowed
// source with an explicit unit, unknowns stay null, no odds or scores, feet become metres,
// and every record points at a species the catalog and the rules table already know.
// The fixture rows below are typed from CDFW's Life History table (read 2026-11-28), not
// from the KB file, so a changed or mistyped KB value fails here. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const {SPECIES_KB, FEET_TO_M, kbFor, depthBandM} = await import('../server/advisor/score/species-kb.ts');
const {ruleKeys} = await import('../server/advisor/answers/rules.ts');

const RAW = read('../catalog/advisor/species-kb.json');
const CATALOG_IDS = new Set(read('../catalog/species.json').species.map(s => s.id));
const EXTRA = new Map(read('../catalog/advisor/species-extra.json').species.map(e => [e.key, e]));
const ALLOWED_HOSTS = ['wildlife.ca.gov', 'marinespecies.wildlife.ca.gov', 'nrm.dfg.ca.gov', 'fisheries.noaa.gov', 'www.fisheries.noaa.gov',
  'fishbase.se', 'www.fishbase.se', 'fishbase.org', 'www.fishbase.org', 'int-res.com', 'www.int-res.com'];
const KINDS = new Set(['agency', 'literature', 'global-check']);
const UNKNOWN_IN_V1 = ['temperature', 'tide', 'time_of_day'];
const records = () => SPECIES_KB.species.flatMap(s => [{key: s.id, ...s}, ...s.members.map(m => ({...m, group: s.id}))]);

// CDFW "Life History Information for Selected California Marine Fishes": primary depth (ft) and range.
const CDFW_FIXTURE = [
  ['lingcod', 0, 1400, ['N', 'NC', 'SC', 'S']], ['blue', 0, 300, ['N', 'NC', 'SC', 'S']], ['copper', 0, 600, ['N', 'NC', 'SC', 'S']],
  ['gopher', 0, 180, ['NC', 'SC', 'S']], ['vermilion', 0, 900, ['N', 'NC', 'SC', 'S']], ['olive-rockfish', 0, 480, ['NC', 'SC', 'S']],
  ['black', 0, 1200, ['N', 'NC', 'SC']], ['canary', 0, 900, ['N', 'NC', 'SC']], ['rosy-rockfish', 50, 420, ['N', 'NC', 'SC', 'S']],
  ['starry-rockfish', 80, 900, ['NC', 'SC', 'S']], ['yellowtail-rockfish', 0, 1800, ['N', 'NC', 'SC', 'S']], ['kelp-rockfish', 0, 150, ['NC', 'SC', 'S']],
  ['grass-rockfish', 0, 150, ['N', 'NC', 'SC', 'S']], ['brown-rockfish', 0, 420, ['N', 'NC', 'SC', 'S']], ['china-rockfish', 36, 420, ['N', 'NC', 'SC']],
  ['halibut', 0, 300, ['N', 'NC', 'SC', 'S']],
];

// v1.1 merge of the two research packs (2026-11-28): each value below was re-read on the CDFW Marine
// Species Portal page named first in each row and typed here from that page, not from the KB or either pack.
const PORTAL = 'https://marinespecies.wildlife.ca.gov/';
const PORTAL_FIXTURE = {
  lingcod: {
    spawning: ['lingcod/false/', 'spawning occurs between December and March, and eggs hatch between January and June; a male guards the nest'],
    prey: ['lingcod/false/', ['bottom-dwelling fish (including other lingcod)', 'squid', 'octopus', 'crab']],
  },
  halibut: {
    common_depth: ['california-halibut/the-species/', [0, 197], 'ft'],
    seasonal_movement: ['california-halibut/the-fishery/', 'halibut tend to move to deeper water during the winter'],
    spawning: ['california-halibut/the-species/', 'thought to occur year-round with regional peaks; larval surveys show peaks February to March and June to October'],
    season: ['california-halibut/the-fishery/', 'recreational effort and catch generally peak during the summer (statewide)'],
    prey: ['california-halibut/the-species/', ['small fishes of shallow soft bottom', 'schooling fish such as anchovies (leaves the bottom to feed)', 'market squid', 'small soft-bottom invertebrates']],
    tactics: ['california-halibut/the-fishery/', ['boat-based hook-and-line, one rod with a conventional reel per angler', 'three-way swivel to a leader and a sinker that taps soft bottom', 'live bait on single J-hooks', 'treble hooks or trap rigs, typically for dead bait']],
  },
  // v1.2 (slice 4d): rockfish members, each typed from its Species-at-a-Glance page (Reproduction, Prey, Habitat).
  blue: {
    spawning: ['blue-rockfish/', 'the main spawning season occurs from November to March'],
    prey: ['blue-rockfish/', ['salps', 'jellyfish', 'crustaceans', 'small fish']],
  },
  copper: {
    common_depth: ['copper-rockfish/', [0, 230], 'ft'],
    spawning: ['copper-rockfish/', 'spawning occurs from January through April, and peaks in February'],
    prey: ['copper-rockfish/', ['fishes, including young-of-the-year rockfishes', 'crustaceans', 'squid', 'octopus']],
  },
  gopher: {
    common_depth: ['gopher-rockfish/', [30, 120], 'ft'],
    spawning: ['gopher-rockfish/', 'off central California, spawning takes place between January and July, with peak spawning between February and March'],
    prey: ['gopher-rockfish/', ['crustaceans (particularly Cancer crabs, caridean shrimp, anomurans)', 'fish (including juvenile rockfish)', 'mollusks']],
  },
  vermilion: {
    spawning: ['vermilion-rockfish/', 'spawning occurs December through March'],
    prey: ['vermilion-rockfish/', ['squid', 'octopus', 'small fish, including small rockfish']],
  },
  black: {
    common_depth: ['black-rockfish/', [0, 240], 'ft'],
    spawning: ['black-rockfish/', 'spawning occurs from late January to May, peaking in February off California'],
    prey: ['black-rockfish/', ['small fishes (including juvenile blue and other rockfish)', 'crustaceans', 'polychaetes', 'cephalopods', 'chaetognaths', 'jellyfish']],
  },
  canary: {
    spawning: ['canary-rockfish/', 'spawn during the winter months'],
    prey: ['canary-rockfish/', ['small crustaceans and invertebrates', 'fish, including anchovies, sanddabs and other rockfish']],
  },
};
const PORTAL_MEMBERS = ['blue', 'copper', 'gopher', 'vermilion', 'black', 'canary'];

test('1. every known fact cites an allowed source with a kind, a unit and a check date', () => {
  let facts = 0;
  for (const r of records()) for (const [name, fact] of Object.entries(r.facts)) {
    if (fact === null) continue;
    facts++;
    assert.deepEqual(Object.keys(fact).sort(), ['checked_at', 'source_kind', 'source_url', 'unit', 'value'], `${r.key}.${name} fields`);
    const url = new URL(fact.source_url);
    assert.equal(url.protocol, 'https:', `${r.key}.${name} https`);
    assert.ok(ALLOWED_HOSTS.includes(url.hostname), `${r.key}.${name} host ${url.hostname} not allowed`);
    assert.ok(KINDS.has(fact.source_kind), `${r.key}.${name} kind ${fact.source_kind}`);
    assert.ok(typeof fact.unit === 'string' && fact.unit.length > 0, `${r.key}.${name} unit`);
    assert.match(fact.checked_at, /^\d{4}-\d{2}-\d{2}$/, `${r.key}.${name} checked_at`);
    assert.notEqual(fact.value, null, `${r.key}.${name}: a known fact has a value; an unknown one is null itself`);
  }
  assert.ok(facts >= CDFW_FIXTURE.length * 5, `expected the CDFW facts for every fixture row, got ${facts}`);
});

test('2. depth units are explicit; feet convert to metres and the CDFW rows round-trip', () => {
  assert.equal(FEET_TO_M, 0.3048);
  for (const [key, minFt, maxFt, range] of CDFW_FIXTURE) {
    const rec = kbFor(key);
    assert.ok(rec, `${key} in the KB`);
    assert.deepEqual(rec.facts.primary_depth.value, [minFt, maxFt], `${key} primary depth (ft)`);
    assert.equal(rec.facts.primary_depth.unit, 'ft', `${key} depth unit`);
    assert.deepEqual(rec.facts.ca_range.value, range, `${key} CA range`);
    const band = depthBandM(key);
    assert.equal(band.min, Math.round(minFt * 0.3048 * 10) / 10, `${key} min m`);
    assert.equal(band.max, Math.round(maxFt * 0.3048 * 10) / 10, `${key} max m`);
    assert.equal(band.source_url, rec.facts.primary_depth.source_url);
  }
  assert.deepEqual(depthBandM('lingcod'), {min: 0, max: 426.7, source_url: 'https://wildlife.ca.gov/Conservation/Marine/Life-History-Fish'});
  assert.deepEqual([depthBandM('rosy-rockfish').min, depthBandM('china-rockfish').min], [15.2, 11]);
  assert.equal(depthBandM('rockfish'), null, 'a group has no depth of its own; its members do');
  assert.equal(depthBandM('white-seabass'), null, 'not in v1 -> null, never a guess');
  assert.equal(kbFor('Vermilion').group, 'rockfish', 'lookup is case-insensitive and names the group');
  assert.equal(kbFor('no-such-fish'), null);
});

test('3. every record is a species the catalog and the rules table already know; no odds or scores anywhere', () => {
  const keys = records().map(r => r.key);
  assert.equal(new Set(keys).size, keys.length, 'keys unique');
  assert.deepEqual(SPECIES_KB.species.map(s => s.id).sort(), ['halibut', 'lingcod', 'rockfish']);
  for (const s of SPECIES_KB.species) assert.ok(CATALOG_IDS.has(s.id), `${s.id} in catalog/species.json`);
  for (const s of SPECIES_KB.species) assert.equal(s.regulations_ref, s.id, `${s.id} uses its own catalog key in the rules table`);
  for (const m of records().filter(r => r.group)) {
    assert.ok(!CATALOG_IDS.has(m.key), `member ${m.key} must not collide with a catalog species (e.g. the fish yellowtail)`);
    const extra = EXTRA.get(m.key);
    if (extra) {
      assert.equal(extra.parent, m.group, `${m.key} parent in species-extra`);
      assert.equal(m.regulations_ref, m.key, `${m.key} uses its own rules key`);
      assert.deepEqual(ruleKeys(m.regulations_ref).group, [m.group], `${m.key} rules fall back to the group`);
    } else {
      assert.equal(m.regulations_ref, m.group, `${m.key} has no rules key of its own -> the group's rule`);
    }
    assert.match(m.cdfw_row, /^Rockfish, /i, `${m.key} names its CDFW table row`);
  }
  const banned = /probab|odds|score|percent|chance|catch_rate|cpue/i;
  const walk = (v, path) => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}[${i}]`));
    if (v && typeof v === 'object') return Object.entries(v).forEach(([k, x]) => { assert.doesNotMatch(k, banned, `${path}.${k}`); walk(x, `${path}.${k}`); });
    if (typeof v === 'string' && !path.endsWith('.method')) assert.doesNotMatch(v, /%|\bodds\b|probab/i, `${path}: ${v}`);
  };
  walk(RAW, 'kb');
});

test('4. unknown stays null: temperature, tide and time of day have no cited source in v1', () => {
  for (const r of records()) {
    for (const name of UNKNOWN_IN_V1) assert.ok(name in r.facts && r.facts[name] === null, `${r.key}.${name} must be present and null`);
    for (const name of ['season', 'prey', 'tactics']) {
      if (PORTAL_FIXTURE[r.key]?.[name]) continue;
      assert.equal(r.facts[name], null, `${r.key}.${name} not sourced yet`);
    }
  }
  assert.equal(kbFor('lingcod').facts.tactics, null, 'lingcod: CDFW names legal gear only; angler-media tactics from the packs are left out');
  assert.equal(kbFor('lingcod').facts.season, null, 'lingcod: no CDFW page gives a catch peak');
  for (const name of Object.keys(kbFor('rockfish').facts)) assert.equal(kbFor('rockfish').facts[name], null, `group fact ${name}`);
});

test('5. California halibut (G decision MORRO3): the CDFW row as written, reached by its synonym, never Pacific halibut', () => {
  const hali = kbFor('halibut');
  assert.equal(hali.cdfw_row, 'Halibut, California');
  assert.equal(hali.group, null, 'a species of its own, not a group member');
  assert.deepEqual(hali.facts.juvenile_habitat.value, ['estuaries', 'shallow open coast soft bottom']);
  assert.deepEqual(hali.facts.adult_habitat.value, ['estuaries and soft bottom open coast']);
  assert.equal(hali.facts.life_history.value, 'distribution influenced by El Niño events');
  assert.deepEqual(depthBandM('halibut'), {min: 0, max: 91.4, source_url: 'https://wildlife.ca.gov/Conservation/Marine/Life-History-Fish'});
  assert.equal(kbFor('California-Halibut'), hali, 'the species-extra synonym reaches the same record');
  assert.deepEqual(ruleKeys('california-halibut').species, [hali.regulations_ref], 'the synonym and the KB name the same rules key');
  assert.equal(kbFor('pacific-halibut'), null, 'a different fish: not in the KB, never answered from the California halibut row');
  for (const [synonym] of [...EXTRA].filter(([, e]) => e.same_as_parent)) {
    assert.ok(!records().some(r => r.key === synonym), `synonym ${synonym} must not shadow a KB record`);
  }
});

test('6. merged facts (v1.1 lingcod/halibut, v1.2 rockfish members): each added fact is the CDFW portal value, nothing a pack alone said', () => {
  for (const [key, fields] of Object.entries(PORTAL_FIXTURE)) {
    const rec = kbFor(key);
    for (const [name, [page, value, unit = 'text']] of Object.entries(fields)) {
      const fact = rec.facts[name];
      assert.ok(fact, `${key}.${name} present`);
      assert.equal(fact.source_url, PORTAL + page, `${key}.${name} cites the page it was read on`);
      assert.equal(fact.source_kind, 'agency', `${key}.${name} is CDFW`);
      assert.equal(fact.unit, unit, `${key}.${name} unit`);
      assert.deepEqual(fact.value, value, `${key}.${name} value`);
    }
  }
  const lingFacts = Object.entries(kbFor('lingcod').facts).filter(([, f]) => f).map(([n]) => n).sort();
  assert.deepEqual(lingFacts, ['adult_habitat', 'ca_range', 'juvenile_habitat', 'life_history', 'prey', 'primary_depth', 'spawning']);
  assert.equal(kbFor('halibut').facts.temperature, null, 'halibut: CDFW gives a recruitment temperature, not a fishing one -> null');
  assert.ok(kbFor('halibut').facts.common_depth.value[1] < depthBandM('halibut').max / FEET_TO_M, 'common depth sits inside the primary band');
});

test('7. rockfish members (v1.2): portal spawning/prey/common depth for six Morro members only; the rest stay null', () => {
  const members = SPECIES_KB.species.find(s => s.id === 'rockfish').members;
  for (const m of members) {
    const fixture = PORTAL_FIXTURE[m.key];
    for (const name of ['spawning', 'prey', 'common_depth']) {
      if (fixture?.[name]) continue; // checked value-by-value in test 6
      assert.ok(!m.facts[name], `${m.key}.${name}: no portal value typed for this member -> must stay absent/null`);
    }
    assert.ok(!m.facts.seasonal_movement, `${m.key}.seasonal_movement: no CDFW page states one`);
    if (fixture?.common_depth) {
      const [lo, hi] = m.facts.common_depth.value;
      const [plo, phi] = m.facts.primary_depth.value;
      assert.ok(lo >= plo && hi <= phi && lo < hi, `${m.key}: common depth ${lo}-${hi} ft sits inside the primary band ${plo}-${phi} ft`);
    }
  }
  assert.deepEqual(members.filter(m => m.facts.spawning).map(m => m.key).sort(), [...PORTAL_MEMBERS].sort());
  // The research pack's temperatures for these fish are lab, aggregator or out-of-region values, never a fishing temperature.
  for (const key of PORTAL_MEMBERS) assert.equal(kbFor(key).facts.temperature, null, `${key}.temperature stays null`);
});

// #3845 F3 (Fable ADVISOR-EVAL): the KB reaches the reply path through get_species.life_history.
const {TOOL_RESULT_MAX} = await import('../server/advisor/tools/tool.ts');
const {LIFE_HISTORY_NOTE, getSpecies} = await import('../server/advisor/tools/get_species.ts');
const species = async (key, language) => (await getSpecies.run({species_key: key}, {language})).result;

test('get_species carries the KB life history with its sources; nulls stay null; labelled not-where-today', async () => {
  const ling = await species('lingcod');
  assert.equal(ling.life_history.note, LIFE_HISTORY_NOTE);
  assert.match(ling.life_history.note, /not where fish are today/);
  assert.equal(ling.life_history.spawning.value, kbFor('lingcod').facts.spawning.value);
  assert.equal(ling.life_history.spawning.source, kbFor('lingcod').facts.spawning.source_url);
  assert.equal(ling.life_history.tactics, null, 'a KB null stays null, never filled in');
  assert.equal(ling.life_history.season, null);
  const hal = await species('California halibut');
  assert.deepEqual(hal.life_history.common_depth, {value: [0, 197], unit: 'ft', source: 'https://marinespecies.wildlife.ca.gov/california-halibut/the-species/'});
  assert.deepEqual(hal.life_history.primary_depth.value, [0, 300]);
  assert.equal(hal.life_history.temperature, null);
  const verm = await species('vermilion');
  assert.equal(verm.life_history.spawning.value, kbFor('vermilion').facts.spawning.value, 'a group member gets its own facts');
  const olive = await species('olive rockfish');
  assert.equal(olive.species_key, 'rockfish', 'the resolver folds olive rockfish into the group');
  assert.equal(olive.life_history.about, 'olive-rockfish', 'but its life history is the member\'s own');
  assert.deepEqual(olive.life_history.primary_depth.value, kbFor('olive-rockfish').facts.primary_depth.value);
  const yellowtailRockfish = await species('yellowtail rockfish');
  assert.equal(yellowtailRockfish.species_key, 'rockfish');
  assert.equal(yellowtailRockfish.life_history.about, 'yellowtail-rockfish');
  assert.deepEqual(yellowtailRockfish.life_history.juvenile_habitat.value, ['midwater']);
  assert.equal(yellowtailRockfish.life_history.juvenile_habitat.source, kbFor('yellowtail-rockfish').facts.juvenile_habitat.source_url);
  assert.deepEqual(hal.life_history.juvenile_habitat.value, ['estuaries', 'shallow open coast soft bottom']);
  for (const r of [ling, hal, verm]) {
    for (const [name, f] of Object.entries(r.life_history)) if (f && name !== 'note' && name !== 'about') assert.match(f.source, /^https:\/\//, `${r.species_key}.${name}`);
  }
});

test('get_species: no KB facts -> life_history null, rest unchanged; every key fits one read with room to spare', async () => {
  assert.equal((await species('rockfish')).life_history, null, 'the group record has no facts of its own');
  const keys = new Set([...CATALOG_IDS, ...EXTRA.keys(), ...SPECIES_KB.species.flatMap(s => [s.id, ...s.members.map(m => m.key)])]);
  let withKb = 0;
  for (const key of keys) {
    for (const language of ['en', 'es']) {
      const r = await species(key, language);
      if (r.error) continue;
      const size = JSON.stringify(r).length;
      assert.ok(size <= TOOL_RESULT_MAX - 100, `${key}/${language}: ${size} chars`);
      if (!kbFor(r.species_key)) assert.equal(r.life_history, null, `${key}: no KB row, no life history`);
      if (r.life_history && language === 'en') withKb++;
    }
  }
  assert.ok(withKb >= 15, `KB facts reach get_species for ${withKb} keys`);
});
