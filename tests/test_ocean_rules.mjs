// Contract: a private trip query cannot turn an old source, a partial district
// or a seasonal exception into permission. All dates and watcher inputs local.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {lookupRules, materialize, pacificDay, upcoming} from '../scripts/advisor/ocean-rules.mjs';

const load = file => JSON.parse(readFileSync(new URL('../catalog/advisor/' + file + '.json', import.meta.url)));
const db = load('ocean-rules');
const rules = db.rules.map(r => materialize(db, r));
const today = '2026-12-11';
const watch = {version: 1, sources: Object.fromEntries(Object.entries(db.sources).map(([key, s]) =>
  [key, {state: 'current', checked: today, sha256: s.sha256}]))};
const trip = {species: 'lingcod', area: 'southern', date: today, mode: 'boat'};
const query = (q, state = watch, asOf = today) => lookupRules(db, state, {...trip, ...q}, asOf);
const card = (q, id) => query(q).rows.find(r => r.id === id);
const row = id => rules.find(r => r.id === id);

test('every row expands to dated primary evidence and the entire private projection uses watched sources', () => {
  assert.equal(new Set(rules.map(r => r.id)).size, rules.length);
  const citations = new Set();
  for (const r of [...rules, ...db.calendar]) {
    const start = r.effective_from ?? r.date, end = r.effective_through ?? r.through;
    assert.ok(start <= end && r.value && r.section && !r.section.includes('§14 CCR'), r.id);
    for (const day of [start, end]) assert.equal(new Date(day).toISOString().slice(0, 10), day);
    for (const k of [r.source, ...r.also ?? []]) {
      const src = db.sources[k];
      assert.ok(src && /^https:\/\/(?:wildlife\.ca\.gov|nrm\.dfg\.ca\.gov|fgc\.ca\.gov|www\.fisheries\.noaa\.gov|www\.govinfo\.gov)\//.test(src.url), k);
      assert.match(src.sha256, /^[a-f0-9]{64}$/);
      assert.equal(new Date(src.retrieved).toISOString().slice(0, 10), src.retrieved);
      citations.add(src.url);
    }
    if (!r.id) continue;
    assert.ok(r.species.length && r.species.every(key => key && !key.startsWith('@')), r.id);
    assert.ok(r.area && r.areas.length && r.areas.every(a => Object.hasOwn(db.areas, a)), r.id);
    assert.ok(r.source_url && r.retrieved && r.content_hash, r.id);
    assert.ok(['federal', 'state', 'both'].includes(r.water));
    assert.ok(!r.modes || r.modes.every(m => ['boat', 'dive', 'pier', 'shore'].includes(m)));
    if (r.species.includes('*')) assert.ok(['mpa', 'access'].includes(r.kind) && r.area);
  }
  assert.equal(citations.size, Object.keys(db.sources).length);
  for (const r of load('ca-rules-2026')) assert.ok(citations.has(r.source_url), r.id);
  const species = {...load('species-pages').species, ...load('species-synonyms').rules_only};
  for (const driver of load('species-drivers').species) assert.ok(Object.hasOwn(species, driver.id ?? driver.species));
  for (const key of Object.keys(species)) for (const area of Object.keys(db.areas)) {
    assert.ok(rules.some(r => r.water !== 'federal' && r.species.includes(key) && r.areas.includes(area) &&
      ['closure', 'limit', 'season'].includes(r.kind) && r.effective_from <= today && r.effective_through >= today), key + '/' + area);
  }
});

test('AGE-915 623b8edb + 8c318a9d: the rules-table rows for leopard shark, bat ray and monkeyface prickleback agree with their cited limits', () => {
  const table = load('ca-rules-2026'), shore = row('shore-gear');
  for (const [key, id] of [['leopard-shark', 'leopard-shark'], ['bat-ray', 'ordinary-finfish'], ['monkeyface-prickleback', 'ordinary-finfish']]) {
    const limit = row(id), own = table.filter(r => r.species_key === key);
    assert.ok(limit.species.includes(key) && limit.water === 'state', key);
    // One row per jurisdiction (the Bay district is not a table jurisdiction).
    assert.deepEqual(own.map(r => r.jurisdiction), Object.keys(db.areas).filter(a => a !== 'sf-bay').map(a => `california-${a}`), key);
    for (const r of own) {
      const area = r.jurisdiction.replace('california-', '');
      assert.deepEqual([r.bag_limit, r.size_min_in], [limit.bag_limit, limit.minimum_in ?? null], r.jurisdiction);
      assert.ok(r.source_name.includes(limit.section.replace('14 CCR ', '')) && r.source_url === db.sources[limit.source].url, r.jurisdiction);
      // The 28.65(c) shore gear note is on exactly the areas south of Pigeon Point.
      assert.equal(r.gear_notes?.includes(shore.section.replace('§', '')) ?? false, shore.areas.includes(area), r.jurisdiction);
    }
  }
});

test('known gaps retain their own scope, species, aggregate and measurement', () => {
  assert.equal(row('giant-sea-bass').bag_limit, 0);
  assert.equal(query({species: 'giant-sea-bass'}).status, 'closure');
  assert.equal(row('white-croaker').bag_limit, 10);
  assert.equal(row('white-croaker').aggregate, 20);
  assert.match(row('white-croaker').section, /27\.60\(a\)/);
  for (const key of ['cabezon', 'kelp-greenling', 'rock-greenling']) {
    const limit = rules.find(r => r.species.includes(key) && r.kind === 'limit' && r.water === 'state');
    assert.equal(limit.size, 'none');
    assert.equal(limit.minimum_in, undefined);
    assert.equal(limit.group, 'RCG');
    assert.equal(limit.bag_limit, 10);
    const projection = load('ca-rules-2026').filter(r => r.species_key === key && r.id.endsWith('-statewide-all-2026'));
    assert.equal(projection.length, 5);
    assert.ok(projection.every(r => r.size_min_in === null && /no minimum size/i.test(r.bag_notes)));
  }
  assert.equal(query({species: 'halibut', area: 'central'}).status, 'verify');
  assert.equal(query({species: 'pacific-halibut', area: 'central'}).status, 'verify');
  assert.equal(query({species: 'pacific-halibut', area: 'northern'}).status, 'closure');
  assert.equal(query({species: 'dungeness', area: 'sf-bay'}).status, 'closure');
  assert.equal(query({species: 'dungeness', area: 'san-francisco', date: '2026-07-30'}).status, 'verify');
  assert.equal(query({species: 'dungeness', area: 'san-francisco', date: '2026-07-31'}).status, 'closure');
  assert.equal(query({species: 'kellets-whelk', date: '2026-03-19'}).status, 'closure');
  assert.equal(query({species: 'moon-snail', area: 'mendocino'}).status, 'closure');
});

test('Southern waypoints, shore, dive, protected species and narrower local closures cannot bleed across trips', () => {
  for (const [date, key] of [['03-31', 'winter'], ['04-01', 'spring'], ['06-30', 'spring'],
    ['07-01', 'summer'], ['09-30', 'summer'], ['10-01', 'offshore'], ['12-31', 'offshore']]) {
    assert.ok(card({date: '2026-' + date}, 'southern-' + key), date);
  }
  assert.match(card({}, 'southern-offshore').value, /seaward/);
  assert.equal(query({species: 'cabezon'}).status, 'closure');
  assert.equal(card({species: 'cabezon'}, 'cabezon').value, null);
  assert.ok(card({mode: 'pier', date: '2026-02-01'}, 'groundfish-shore'));
  assert.ok(card({mode: 'dive'}, 'groundfish-dive'));
  assert.equal(card({mode: 'shore'}, 'southern-offshore'), undefined);
  assert.equal(query({species: 'yelloweye', mode: 'shore'}).status, 'closure');
  assert.equal(query({species: 'lobster', date: '2026-10-02'}).status, 'verify');
  assert.equal(query({species: 'salmon', area: 'mendocino', date: '2026-08-10'}).status, 'closure');
  assert.equal(query({species: 'salmon', area: 'san-francisco', date: '2026-09-15'}).status, 'verify');
  const {places, rows} = query({area: 'central'});
  assert.ok(!rows.some(r => r.kind === 'mpa'));
  assert.ok(places.some(r => r.id === 'mpa-85' && /anchoring/.test(r.value)));
  assert.ok(places.some(r => r.id === 'mpa-86' && !/anchoring/.test(r.value)));
  assert.equal(rules.filter(r => r.kind === 'mpa' || r.kind === 'access').length, 146);
  assert.throws(() => query({area: 'unknown'}), RangeError);
  assert.throws(() => query({mode: 'shore', water: 'federal'}), RangeError);
  assert.throws(() => query({date: '2026-02-30'}), RangeError);
  assert.equal(query({species: 'unlisted'}).status, 'incomplete');
});

test('Pacific dates and federal effective changes stay separate from California conformance', () => {
  assert.equal(pacificDay(Date.parse('2027-01-01T07:59:59Z')), '2026-12-31');
  const date = pacificDay(Date.parse('2027-01-01T08:00:00Z'));
  assert.equal(date, '2027-01-01');
  assert.ok(card({date, water: 'federal'}, 'us-27-winter'));
  assert.equal(card({date}, 'us-27-winter'), undefined);
  assert.ok(card({date}, 'pending-conformance'));
  assert.equal(query({date, species: 'barracuda'}).status, 'incomplete');
  assert.match(card({date, species: 'barracuda'}, 'length-27-barracuda').value, /alternate length option was removed/);
  assert.ok(card({date: '2027-12-01', water: 'federal', species: 'cowcod'}, 'us-27-cowcod'));
  assert.equal(query({date: '2027-11-30', water: 'federal', species: 'cowcod'}).status, 'closure');
  assert.ok(upcoming(db, watch, today).some(e => e.kind === 'meeting' && e.from === '2026-12-15'));
  assert.ok(!upcoming(db, watch, '2026-12-19').some(e => e.from === '2026-12-15'));
  // AGE-915 (all-research-1216 gap e): the 2027 package also adds the salmon tissue-sample duty, cited to the same file.
  const tissue = upcoming(db, watch, today).find(e => e.section.startsWith('14 CCR §1.73(c)'));
  assert.deepEqual([tissue?.from, tissue?.citations[0].key, tissue?.status], ['2027-01-01', 'state27', 'checked']);
  assert.match(tissue.value, /adipose fin present .* tissue sample/);
  // AGE-915 (gap b): the white seabass 28 -> 35 in proposal is a hearing row only; no limit row changes.
  const wsb = upcoming(db, watch, today).find(e => e.kind === 'meeting' && e.section.includes('28.35'));
  assert.deepEqual([wsb?.from, wsb?.through, wsb?.citations[0].key, wsb?.status], ['2027-02-10', '2027-02-11', 'hearings', 'checked']);
  assert.match(wsb.value, /28 to 35 inches .* Proposed only/);
  assert.ok(db.rules.filter(r => r.species.includes('white-seabass') && r.kind === 'limit').every(r => r.minimum_in === 28));
});

test('a change to an overriding order suppresses adjacent limits, including after a restart', () => {
  const crab = {species: 'dungeness', area: 'northern'};
  const limit = card(crab, 'crab-northern-2026');
  assert.equal(limit.label, 'Rules checked 2026-12-11 · official source');
  assert.equal(limit.source_url, db.sources.book.url);
  const changed = structuredClone(watch);
  changed.sources.crabOrder.state = 'changed';
  const result = query(crab, JSON.parse(JSON.stringify(changed)));
  assert.equal(result.status, 'changed - check');
  assert.ok(result.rows.every(r => r.value === null));
  assert.ok(result.rows.some(r => r.problems.some(p => p.url === db.sources.crabOrder.url)));
  assert.ok(card({}, 'lingcod').value);
  assert.equal(query({}, changed).status, 'checked');
  for (const state of [null, {version: 1, sources: {}}, {...watch, version: 0}]) assert.equal(query({}, state).status, 'check source');
  assert.equal(query({}, watch, '2026-12-13').status, 'check source');
  changed.sources.book.sha256 = '0'.repeat(64);
  assert.equal(query({}, changed).status, 'check source');
});

// Values read on 2026-12-22 in CDFW's December 14 in-season notice.
test('the Dungeness health closure ends at Cape Mendocino from December 14, and the older line stays for earlier days', () => {
  const health = (area, date) => rules.filter(r => /^crab-health/.test(r.id) && r.areas.includes(area) &&
    r.effective_from <= date && r.effective_through >= date).map(r => r.area);
  for (const area of ['northern', 'mendocino']) for (const date of ['2026-11-05', '2026-12-13'])
    assert.match(health(area, date).join(), /^Reading Rock .* to Ten Mile SMR southern boundary \(39°33\.3′ N\)$/, area + date);
  // The notice gives no end date, so the line runs on past New Year to the season's last day.
  for (const date of ['2026-12-14', '2026-12-31', '2027-01-01', '2027-07-30']) {
    assert.match(health('northern', date).join(), /^Reading Rock .* to Cape Mendocino \(40°10′ N\)$/, date);
    assert.deepEqual(health('mendocino', date), [], date);
  }
  assert.match(row('crab-recheck').value, /Reading Rock to Cape Mendocino health closure/);
  // The new line rests on the notice that drew it, read after it was issued. The December 11 snapshots cannot vouch for it.
  const cape = row('crab-health-cape'), release = db.sources.crabOpening;
  assert.match(cape.source_url, /\/News\/Archive\/recreational-dungeness-crab-fishery-opens-in-portions-of-humboldt-and-mendocino-counties$/);
  assert.deepEqual([cape.source_url, cape.retrieved, cape.content_hash], [release.url, release.retrieved, release.sha256]);
  assert.ok(cape.retrieved >= cape.effective_from, 'read on or after the day it took effect');
  // An ordinary lookup with every watched source current.
  const day = '2026-12-26', now = {version: 1, sources: Object.fromEntries(Object.entries(db.sources).map(([key, s]) => [key, {state: 'current', checked: day, sha256: s.sha256}]))};
  const ask = (area, state = now) => query({species: 'dungeness', area, date: day}, state, day), seen = ask('northern').places.find(r => r.id === 'crab-health-cape');
  assert.deepEqual([seen.status, seen.label, seen.source_url], ['checked', `Rules checked ${day} · official source`, release.url]);
  assert.match(seen.value, /take and possession prohibited/);
  assert.match(seen.area, /to Cape Mendocino \(40°10′ N\)$/);
  assert.ok(!ask('mendocino').places.some(r => /^crab-health/.test(r.id)));
  // A changed release, or one last checked before it was read, withholds the line and links it.
  for (const [entry, status] of [[{state: 'changed'}, 'changed - check'], [{checked: '2026-12-11'}, 'check source']]) {
    const state = structuredClone(now); Object.assign(state.sources.crabOpening, entry);
    const held = ask('northern', state).places.find(r => r.id === 'crab-health-cape');
    assert.deepEqual([held.status, held.value], [status, null]);
    assert.ok(held.problems.some(p => p.url === release.url));
  }
});

test('the December 14 crab notice goes through the rules watch: withheld until reviewed, shown once reviewed, withheld when edited', () => {
  // Hashes the watch itself wrote, not entries made from this catalog. The fixture says how it was run.
  const {day, reviewed_source, watch: saw} = JSON.parse(readFileSync(new URL('fixtures/advisor/ocean-rules-watch-crab.json', import.meta.url)));
  const reviewed = structuredClone(db);
  Object.assign(reviewed.sources.crabOpening, reviewed_source, {retrieved: day});
  const ask = (catalog, state) => {
    const found = lookupRules(catalog, state, {species: 'dungeness', area: 'northern', date: day, mode: 'boat'}, day);
    return {...found, cards: [...found.rows, ...found.places], cape: found.places.find(r => r.id === 'crab-health-cape')};
  };
  // The watch reads every source in the catalog, so the notice needs no list of its own. A new one starts unapproved.
  const {normalization, ...entry} = db.sources.crabOpening;
  assert.equal(normalization, undefined, 'the watch hashes page bytes, like every other source here');
  for (const [name, catalog] of [['first', db], ['edited', reviewed]]) {
    const {status, cards, cape} = ask(catalog, saw[name]);
    assert.equal(status, 'changed - check', name);
    assert.ok(cards.length > 3 && cards.every(card => card.value === null), name + ' withholds every value');
    assert.deepEqual([cape.status, cape.problems], ['changed - check', [{key: 'crabOpening', url: entry.url}]], name);
  }
  // Reviewed: every request gives different bytes, and the watch still knows the page.
  const crab = saw.reviewed.sources.crabOpening;
  assert.notEqual(crab.observed_sha256, crab.sha256);
  const {status, rows, cape} = ask(reviewed, saw.reviewed);
  assert.equal(status, 'checked');
  assert.equal(cape.label, 'Rules checked 2026-12-22 · official source');
  assert.match(cape.value, /take and possession prohibited/);
  assert.match(cape.area, /to Cape Mendocino \(40°10′ N\)$/);
  assert.match(rows.find(r => r.id === 'crab-northern-2026').value, /^Ten Dungeness crab/);
});

test('AGE-7736: the trip reader accepts the reviewed crab notice but withholds a later edit', () => {
  const day = '2026-12-26';
  const sha256 = '8c46031a1ee5f5fabcd22bff25fe3afbe5a8102511d7b94383facc705a96b165';
  const current = structuredClone(watch);
  for (const entry of Object.values(current.sources)) entry.checked = day;
  // Supply the frozen review pin independently of the production catalog.
  current.sources.crabOpening.sha256 = sha256;
  const cape = state => query({species: 'dungeness', area: 'northern', date: day}, state, day)
    .places.find(row => row.id === 'crab-health-cape');
  const accepted = cape(current);
  assert.equal(accepted.status, 'checked');
  assert.match(accepted.value, /take and possession prohibited/);
  const citation = accepted.citations[0];
  assert.deepEqual([citation.key, citation.retrieved, citation.reviewed_work], ['crabOpening', day, 'AGE-7736']);
  current.sources.crabOpening.state = 'changed';
  assert.deepEqual([cape(current).status, cape(current).value], ['changed - check', null]);
});

test('the 2027 bonito size is 24 inches fork length, all year and in every area', () => {
  const size = rules.filter(r => r.kind === 'size' && r.species.includes('bonito') && r.effective_through >= '2027-01-01');
  assert.equal(size.length, 1);
  const [r] = size;
  assert.deepEqual([r.minimum_in, r.measurement, r.undersize, r.alternative_lb], [24, 'fork length', 5, undefined]);
  assert.match(r.value, /^Minimum 24 inches fork length, except up to five shorter fish\./);
  assert.deepEqual([r.effective_from, r.effective_through], ['2027-01-01', '2027-12-31']);
  assert.deepEqual([...r.areas].sort(), Object.keys(db.areas).sort());
});
