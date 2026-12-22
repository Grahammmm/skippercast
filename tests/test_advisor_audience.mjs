// Fishing Friend brain v1, check 2 (spec 012, ops tracker AGE-937): get_approach and answers/audience.ts read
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
// 7. worth_it (check 3 slice 1, score/drivers.ts): season and a catch-basis water temperature help inside the card's
//    fit and hurt outside it; use: false is neutral; a card gap or no current reading goes to missing in the card's or
//    the fixed words; the call word follows the effects; every read says it is only a seasonal guess (a guessed
//    temperature, a stale or far-off reading counted as live, or a read sounding like a validated forecast).
// 8. A temperature range that is only where the fish is found or does well (basis range: kelp bass, surfperch,
//    Dungeness, white seabass) is neutral with RANGE_LIMIT, and its card wording survives compaction (a habitat or
//    lab range read as fishing being favoured or hurt, with the card's limitation cut away).
// Offline: pure reads of the committed catalog files and an injected daily feed.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS ??= {};
globalThis.REGIONS['morro-bay'] ??= read('../regions/morro-bay/region.json');
const PLAYBOOK = read('../catalog/advisor/audience-playbook.json');
const CARDS = read('../catalog/advisor/species-drivers.json');
const PORTS = read('../catalog/home-ports.json').ports;
const {getApproach, APPROACH_NOTE, APPROACH_RESULT_MAX} = await import('../server/advisor/tools/get_approach.ts');
const {approachFor, cardFor, modeFrom, regionGroup, MODE_IDS, ASK_MODE} = await import('../server/advisor/answers/audience.ts');
const {seaTempNear, worthIt, monthRuns, SEASONAL_GUESS, NO_SEA_TEMP, SEA_TOO_FAR, SST_MAX_KM, RANGE_LIMIT} = await import('../server/advisor/score/drivers.ts');
const {TOOL_RESULT_MAX} = await import('../server/advisor/tools/tool.ts');
const {APPROACH_RULE} = await import('../server/advisor/prompts/system.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');

const settings = advisorSettings({});
const NOW = Date.parse('2026-12-05T20:00:00Z');   // Sat noon in Morro Bay
// A current Morro Bay daily feed whose sst source holds a land cell at the harbor, open water 4 km out and a far cell.
const SST_AT = '2026-12-04T12:00:00Z';
const cell = (latitude, longitude, analysed_sst, mask = 1) => ({time: SST_AT, latitude, longitude, analysed_sst, analysis_error: 0.1, mask});
const sstSource = (over = {}) => ({id: 'sst', kind: 'grid', status: 'ok', max_age_hours: 72, ...over, data: {kind: 'sst', sample_at: SST_AT,
  units: {analysed_sst: 'degree_C', analysis_error: 'degree_C', mask: 'flag'},
  samples: [cell(35.375, -120.875, null, 2), cell(35.375, -120.925, 15.5), cell(34.5, -121.9, 25)], ...over.data}});
const daily = (sst = sstSource()) => ({...read('./fixtures/feeds/daily-latest.json'), generated_at: '2026-12-05T19:00:00Z', sources: {sst}});
const feeds = (feed = daily()) => async url => /latest\.json$/.test(url) ? feed : Promise.reject(Error('no feed'));
const approach = (input, contact = {}, deps = {feeds: feeds()}) => getApproach.run(input,
  {contact: {id: 'c1', role: 'angler', home_port: null, fishing_mode: null, ...contact}, settings, env: {}, deps, now: NOW}).then(out => out.result);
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
  // Each also gets its own worth_it next to the diver's safety notes: white seabass in December is out of its season
  // months; its temperature range is where it is found, so it points neither way. Surfperch in December is inside the
  // beach guides' peak months.
  assert.deepEqual([spear.worth_it.call, shore.worth_it.call, charter.worth_it.call], ['poor-timing', 'good-timing', 'no-call']);
  assert.deepEqual(spear.worth_it.drivers.map(d => [d.driver, d.effect]), [['season', 'hurts'], ['water_temp', 'neutral']]);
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
    assert.ok(size <= (mode === 'pier' ? APPROACH_RESULT_MAX : TOOL_RESULT_MAX), `${mode}/${group}/${s}: ${size} chars`);   // pier mode adds CDFW's list (AGE-3342)
    if (mode) {
      assert.deepEqual([r.safety.gate, r.safety.rules], [PLAYBOOK.modes[mode].safety.gate, PLAYBOOK.modes[mode].safety.thresholds.map(t => t.rule)], `${mode}/${group}/${s}`);
      assert.deepEqual(r.never, PLAYBOOK.modes[mode].never);
    }
    if (s) assert.equal(r.drivers.species, s);
    if (s) assert.ok(r.worth_it?.confidence_words, `${mode}/${group}/${s}: worth_it kept`);
    if (mode) assert.ok(r.safety.notes, `${mode}/${group}/${s}: safety notes kept`);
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
  for (const call of ['good-timing', 'poor-timing', 'mixed', 'no-call']) assert.ok(APPROACH_RULE.includes(call), call);
  assert.match(APPROACH_RULE, /confidence_words word for word/);
});

const card = id => CARDS.species.find(c => c.id === id);
const NO_ODDS = /\d\s*%|\bodds\b|\bchances?\b|guarantee|bite score/i;

test('worth_it: season and a catch-basis water temperature help inside the card fit and hurt outside; gaps say what is missing; always a seasonal guess', () => {
  const at = (id, date, f) => worthIt(card(id), date, f === null ? null : {f, at: '2026-12-04'});
  const eff = w => Object.fromEntries(w.drivers.map(d => [d.driver, d.effect]));
  // Halibut: summer season months (6-8) help in July and hurt in December; the card has no temperature, so it is missing in the card's words.
  const july = at('halibut', '2026-07-11', 60), dec = at('halibut', '2026-12-05', 60);
  assert.deepEqual([eff(july), july.call], [{season: 'helps', spawning: 'neutral'}, 'good-timing']);
  assert.deepEqual([eff(dec), dec.call], [{season: 'hurts'}, 'poor-timing']);
  assert.deepEqual(dec.missing, ['water_temp'], 'a card gap: its words are in drivers.missing');
  assert.deepEqual(dec.drivers[0], {driver: 'season', card: 'best Jun-Aug', live: 'Dec', effect: 'hurts'});
  // Yellowtail's 58-65 F is a catch range (party-boat best fishing): both ends count; outside it hurts.
  for (const [f, effect] of [[58, 'helps'], [65, 'helps'], [57, 'hurts'], [66, 'hurts']]) assert.equal(eff(at('yellowtail', '2026-07-11', f)).water_temp, effect, `${f} F`);
  const tail = at('yellowtail', '2026-07-11', 70).drivers.find(d => d.driver === 'water_temp');
  assert.deepEqual(tail, {driver: 'water_temp', card: 'best fishing 58-65 F', live: '70 F (NOAA satellite, 2026-12-04)', effect: 'hurts'});
  // White seabass in July with 66 F: season helps; its 55-61 F is where it spends its time, not a catch range.
  const ws = at('white-seabass', '2026-07-11', 66);
  assert.deepEqual([eff(ws), ws.call], [{season: 'helps', water_temp: 'neutral', spawning: 'neutral'}, 'good-timing']);
  // No current reading: never guessed, never neutral; the fixed words.
  const none = at('white-seabass', '2026-07-11', null);
  assert.deepEqual([eff(none).water_temp, none.missing, none.no_reading], [undefined, undefined, NO_SEA_TEMP]);
  // Rockfish: the card says temperature is not a driver (neutral, not used); no season months, so nothing can be called.
  const rock = at('rockfish', '2026-12-05', 60);
  assert.deepEqual([eff(rock), rock.call], [{water_temp: 'neutral', spawning: 'neutral'}, 'no-call']);
  assert.equal(rock.drivers[0].live, 'not used');
  for (const c of CARDS.species) for (const date of ['2026-01-15', '2026-07-15']) for (const f of [50, 60, null]) {
    const w = at(c.id, date, f);
    assert.equal(w.confidence_words, SEASONAL_GUESS, `${c.id}: always only a seasonal guess`);
    assert.doesNotMatch(JSON.stringify(w), NO_ODDS, c.id);
    const helps = w.drivers.some(d => d.effect === 'helps'), hurts = w.drivers.some(d => d.effect === 'hurts');
    assert.equal(w.call, helps && hurts ? 'mixed' : helps ? 'good-timing' : hurts ? 'poor-timing' : 'no-call', c.id);
    for (const d of w.drivers) assert.ok(c.drivers[d.driver].value !== null, `${c.id}.${d.driver}: only a driver the card has`);
  }
  assert.match(SEASONAL_GUESS, /^only a seasonal guess/);
  assert.deepEqual([[11, 12, 1, 2, 3], [2, 3, 6, 7, 8, 9, 10], [6]].map(monthRuns), ['Nov-Mar', 'Feb-Mar, Jun-Oct', 'Jun']);
});

test('a found-in temperature range never favours or hurts the trip, and keeps its card wording with and without compaction', () => {
  const rangeCards = CARDS.species.filter(c => c.drivers.water_temp.fit?.f && c.drivers.water_temp.fit.basis !== 'catch').map(c => c.id);
  assert.deepEqual(rangeCards, ['white-seabass', 'kelp-bass', 'surfperch', 'dungeness']);
  const at = (id, date, f) => worthIt(card(id), date, {f, at: '2026-12-04'});
  // Kelp bass at 70 F in July sits inside 55-82 F, but that range is where they are found: no good-timing from it.
  const kelp = at('kelp-bass', '2026-07-11', 70);
  assert.deepEqual(kelp.drivers.find(d => d.driver === 'water_temp'),
    {driver: 'water_temp', card: 'found in 55-82 F', live: '70 F (NOAA satellite, 2026-12-04)', effect: 'neutral', limit: RANGE_LIMIT});
  assert.equal(kelp.call, 'no-call');
  for (const id of rangeCards) for (const f of [30, 60, 90]) for (const date of ['2026-01-15', '2026-07-15']) {
    const t = at(id, date, f).drivers.find(d => d.driver === 'water_temp');
    assert.deepEqual([t.effect, t.limit], ['neutral', RANGE_LIMIT], `${id} ${f} F ${date}`);
  }
  // A card range with no basis is a found-in range too (fails closed).
  const bare = structuredClone(card('yellowtail'));
  delete bare.drivers.water_temp.fit.basis;
  assert.equal(worthIt(bare, '2026-07-11', {f: 60, at: '2026-12-04'}).drivers.find(d => d.driver === 'water_temp').effect, 'neutral');
  // Through approachFor: uncompacted, and at the tightest fit that still carries worth_it (driver wording cut for the
  // season worth_it repeats), the range card's water_temp keeps its card value next to the limit.
  for (const id of rangeCards) {
    const worth = at(id, '2026-07-11', 60);
    const tempUsed = r => r.drivers.used.find(u => u.driver === 'water_temp');
    const full = approachFor('spear', 'morro-bay', id, TOOL_RESULT_MAX * 2, worth).result;
    assert.equal(tempUsed(full).value, card(id).drivers.water_temp.value, `${id} uncompacted`);
    let tight = null;
    for (let fit = TOOL_RESULT_MAX; fit > 200; fit -= 10) {
      const r = approachFor('spear', 'morro-bay', id, fit, worth).result;
      if (!r.worth_it) break;
      tight = r;
    }
    assert.ok(tight && tight.species_first === undefined, `${id}: reached the compacted levels`);
    assert.equal(tempUsed(tight).value, card(id).drivers.water_temp.value, `${id} compacted: card wording kept`);
    assert.equal(tight.worth_it.drivers.find(d => d.driver === 'water_temp').limit, RANGE_LIMIT, `${id} compacted: limit kept`);
    if (id === 'white-seabass') assert.equal(tight.drivers.used.find(u => u.driver === 'season').value, undefined, 'level 3: the season wording worth_it repeats is cut');
  }
  assert.match(APPROACH_RULE, /a driver with a limit points neither way: say its limit/);
});

test('seaTempNear: nearest open-water cell, in F, only from a current ok source within reach', () => {
  const [lat, lon] = PORTS.find(p => p.id === 'morro-bay').match;
  assert.deepEqual(seaTempNear(daily(), lat, lon, NOW), {f: 60, at: '2026-12-04'}, 'the land cell is skipped; 15.5 C is 60 F');
  const hours = h => Date.parse(SST_AT) + h * 3_600_000;
  assert.ok(seaTempNear(daily(), lat, lon, hours(72)), 'max_age_hours old still counts');
  assert.equal(seaTempNear(daily(), lat, lon, hours(72.1)), null, 'older than max_age_hours');
  assert.equal(seaTempNear(daily(), lat, lon, hours(-1.1)), null, 'more than an hour ahead of now');
  for (const over of [{status: 'retained'}, {status: 'failed'}, {data: {units: {analysed_sst: 'K'}}}, {data: {kind: 'chlorophyll'}}, {data: {samples: []}}])
    assert.equal(seaTempNear(daily(sstSource(over)), lat, lon, NOW), null, JSON.stringify(over));
  assert.equal(seaTempNear(daily(sstSource({data: {samples: [{...cell(35.375, -120.925, 15.5), time: '2026-12-03T12:00:00Z'}]}})), lat, lon, NOW), null, 'a cell from another analysis');
  assert.equal(seaTempNear(daily(sstSource({data: {samples: [cell(35.375 + (SST_MAX_KM + 1) / 110.57, lon, 15.5)]}})), lat, lon, NOW), null, 'beyond SST_MAX_KM');
  assert.equal(seaTempNear(null, lat, lon, NOW), null);
});

test('get_approach worth_it: the named day, the harbor water, and no reading without a feed', async () => {
  const sat = await approach({mode: 'kayak', species_key: 'white seabass', date: '2026-12-12'}, {home_port: 'morro-bay'});
  assert.equal(sat.worth_it.date, '2026-12-12');
  assert.equal(sat.worth_it.drivers.find(d => d.driver === 'water_temp').live, '60 F (NOAA satellite, 2026-12-04)');
  assert.equal(sat.worth_it.call, 'poor-timing', 'December is outside the season months; 55-61 F is only where they are found');
  const summer = await approach({mode: 'kayak', species_key: 'white seabass', date: '2027-07-10'}, {home_port: 'morro-bay'});
  assert.deepEqual([summer.worth_it.call, summer.worth_it.no_reading], ['good-timing', SEA_TOO_FAR], 'today\'s water never stands for next summer');
  const today = await approach({species_key: 'halibut', date: 'last year'}, {home_port: 'morro-bay'});
  assert.equal(today.worth_it.date, '2026-12-05', 'an unreadable or past day is read as today');
  const offline = await approach({mode: 'shore', species_key: 'rockfish'}, {home_port: 'morro-bay'}, {feeds: async () => { throw Error('down'); }});
  assert.deepEqual([offline.worth_it.missing, offline.worth_it.no_reading], [['season'], undefined], 'rockfish has no temperature window to read');
  assert.ok(offline.drivers.missing.some(m => m.driver === 'season'), 'what is missing is said once, in drivers.missing');
  assert.equal(offline.worth_it.call, 'no-call');
  // Surfperch now has season months (the beach guides): December helps even with the water feed down.
  const perch = await approach({mode: 'shore', species_key: 'surfperch'}, {home_port: 'morro-bay'}, {feeds: async () => { throw Error('down'); }});
  assert.deepEqual([perch.worth_it.call, perch.worth_it.missing, perch.worth_it.no_reading], ['good-timing', undefined, NO_SEA_TEMP]);
  assert.equal((await approach({mode: 'shore', species_key: 'unicorn'}, {home_port: 'morro-bay'})).worth_it, undefined, 'no card, no read');
  assert.equal((await approach({mode: 'shore'}, {home_port: 'morro-bay'})).worth_it, undefined, 'no species, no read');
});
