// Wave 2 m2 (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice m2): protected areas whose rules allow the trip's take.
// Contracts: (1) the committed record file quotes 14 CCR 632(b) for each area (as CDFW posts it), names areas the served
// day screens against, and never holds a marine reserve; (2) a shore place or pier that lies in or touches only allowing
// areas is answered on the merits, and a go names the area and its rule; (3) everything else blocks as before: no record,
// a record reviewed after the replay time, a malformed record, a target the record does not cover, a beach against a
// lat-conditioned record, a structure whose screening circle reaches south of the line, or any other area touched;
// (4) a hazard is never cleared by a record; (5) the card and the week pass the records to the evaluator; (6, run 99) every
// fish a beach or pier offers is a finfish key, reviewed with the area records or classified under the quoted 14 CCR 1.46
// definition, which counts only for a replay at or after its own review time. Offline.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const FILE = read('../catalog/advisor/fish-brain-mpa-take.json');
const INDEX = read('../catalog/advisor/fish-brain-spots.json');
const DAY = read('./fixtures/fish-brain-replay-1210/fish-brain-day.json');
const SURF = read('./fixtures/fish-brain-replay-1210/fish-brain-surf.json');
const WEEK = read('./fixtures/fish-brain-replay-1210/fish-brain-week.json');
const {evaluateSpot} = await import('../server/advisor/fish-brain-spot.ts');
const {localSurfAt} = await import('../server/advisor/fish-brain-surf.ts');
const card = await import('../server/advisor/fish-brain-spot-card.ts');
const wk = await import('../server/advisor/fish-brain-week.ts');

/** The committed records, reviewed (for the test only) before the pinned replay's as-of. */
const EARLY = '2026-12-08T00:00:00Z';
const reviewed = (t = EARLY, over = {}) => ({...FILE, areas: Object.fromEntries(Object.entries(FILE.areas).map(([k, v]) => [k, {...v, reviewed_at: t, ...(over[k] ?? {})}]))});
const TAKE = reviewed();
/** Run 99: the committed records reviewed early, with the 14 CCR 1.46 definition reviewed at `t`. */
const defAt = t => ({...TAKE, finfish_defined: {...FILE.finfish_defined, reviewed_at: t}});
const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('the record file quotes 14 CCR 632(b) for each area the served day screens, and holds no marine reserve', () => {
  assert.equal(FILE.version, 'fb-mpa-take-v1');
  assert.deepEqual(Object.keys(FILE.areas).sort(), ['Cambria SMCA', 'Morro Bay SMRMA']);
  assert.ok(FILE.finfish.includes('surfperch'));
  // Run 99: every fish a beach or pier offers is a finfish key, either reviewed with the area records (`finfish`) or
  // classified under the quoted 14 CCR 1.46 definition at its own review time (`finfish_defined.species`); otherwise the
  // SMRMA blocked it although its rule allows it. A non-fish target (crab) is in neither list.
  const DEF = FILE.finfish_defined;
  assert.equal(DEF.section, '14 CCR 1.46');
  assert.match(DEF.quote, /^Finfish are defined as any species of bony fish or cartilaginous fish \(sharks, skates and rays\)\. Finfish do not include amphibians, invertebrates, plants or algae\.$/);
  assert.equal(DEF.reviewed_at, '2026-12-12T00:40:00Z');   // run 100: re-read with jacksmelt added
  assert.deepEqual(FILE.finfish, ['surfperch', 'rockfish', 'lingcod'], 'the keys reviewed with the area records are unchanged');
  assert.deepEqual(DEF.species, ['striped-bass', 'cabezon', 'kelp-greenling', 'jacksmelt']);
  // Run 109 (wave 2 hb): California halibut was classified later, in its own batch, so the keys above keep their time.
  // Run 110 (wave 2 bn): Pacific bonito, its own later batch. Run 111 (wave 2 ws): white seabass, its own later batch.
  // Run 113 (wave 2 wc): white croaker, its own later batch. Run 123 (wave 2 lb): leopard shark and bat ray, one later batch.
  // Run 126 (wave 2 mp): monkeyface prickleback, its own later batch.
  assert.deepEqual(DEF.added.map(b => [b.reviewed_at, b.species]), [['2026-12-12T08:10:00Z', ['halibut']], ['2026-12-12T09:11:00Z', ['bonito']], ['2026-12-12T09:56:00Z', ['white-seabass']], ['2026-12-12T12:20:00Z', ['white-croaker']], ['2026-12-12T19:15:00Z', ['leopard-shark', 'bat-ray']], ['2026-12-12T21:05:00Z', ['monkeyface-prickleback']]]);
  assert.ok(DEF.added.every(b => Date.parse(b.reviewed_at) > Date.parse(DEF.reviewed_at)), 'a batch is reviewed after the definition');
  const added = DEF.added.flatMap(b => b.species);
  for (const f of card.SHORE_FISH) for (const s of f.species) assert.ok(FILE.finfish.includes(s) || DEF.species.includes(s) || added.includes(s), `${f.target}: ${s} is a finfish key`);
  assert.ok(!FILE.finfish.includes('crab') && !DEF.species.includes('crab') && !added.includes('crab'));
  const served = read('../catalog/advisor/fish-brain-day.json');
  const names = new Set(Object.values(served.closures.places).flat().map(h => h.name));
  for (const [name, r] of Object.entries(FILE.areas)) {
    assert.ok(names.has(name), `${name} is a DS582 name the served day screens against`);
    assert.doesNotMatch(name, /\bSMR$/, 'a marine reserve never gets a record');
    assert.match(r.section, /^14 CCR 632\(b\)\(\d+\)$/);
    assert.ok(['all', 'finfish'].includes(r.take));
    assert.ok(r.north_of_lat === null || Number.isFinite(r.north_of_lat));
    assert.ok(r.quote.startsWith('It is unlawful to injure, damage, take, or possess any living, geological, or cultural marine resource, EXCEPT:'));
    assert.match(r.source, /^https:\/\/wildlife\.ca\.gov\//);
    assert.ok(Number.isFinite(Date.parse(r.reviewed_at)));
  }
  assert.equal(FILE.areas['Cambria SMCA'].take, 'all');
  assert.match(FILE.areas['Cambria SMCA'].quote, /EXCEPT: Recreational take is allowed\.$/);
  assert.deepEqual([FILE.areas['Morro Bay SMRMA'].take, FILE.areas['Morro Bay SMRMA'].north_of_lat], ['finfish', 35.328333]);
  assert.match(FILE.areas['Morro Bay SMRMA'].quote, /North of latitude 35° 19\.700' N only: Recreational take of finfish/);
  assert.equal(Math.round(FILE.areas['Morro Bay SMRMA'].north_of_lat * 60 * 1000) % 60_000, 19_700, "35° 19.700' N");
  assert.deepEqual(card.MPA_TAKE, FILE, 'the card serves the committed file');
});

// Shore: Cayucos is a go on the pinned replay with a 2 ft local surf check (test_fish_brain_spot.mjs); here it is given
// test areas in the day's closure screen.
const SHORE = {mode: 'shore', place: 'cayucos-beach', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120,
  target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
const shoreSurf = ft => ({'cayucos-beach': {source: 'test local surf check', issued_at: DAY.issued_at, hours: DAY.points.central.hours.map(h => ({t: h.t, max_ft: ft}))}});
const withHits = (hits, stretches) => ({...DAY, closures: {...DAY.closures, places: {...DAY.closures.places, 'cayucos-beach': hits},
  ...(stretches ? {stretches} : {})}});
const shore = (hits, over = {}, req = {}) => evaluateSpot({...SHORE, ...req}, {index: INDEX, day: withHits(hits), rules: [{species: 'surfperch', checked: '2026-11-30'}, {species: 'crab', checked: '2026-11-30'}],
  local_surf: shoreSurf(2), mpa_take: TAKE, ...over});
const CAMBRIA = [{name: 'Cambria SMCA', how: 'touches'}];
const CAMBRIA_RULE = '(Cambria SMCA allows recreational take under the general sport fishing rules)';

test('a beach that lies in or touches only Cambria SMCA is answered, and a go names the area and its rule', () => {
  assert.ok(Date.parse(DAY.as_of) > Date.parse(EARLY));
  for (const how of ['touches', 'inside']) {
    const r = shore([{name: 'Cambria SMCA', how}]);
    assert.equal(r.decision, 'go', `${how}: ${r.reasons.join(' | ')}`);
    assert.match(r.instruction, new RegExp(`^Fish the public Cayucos sandy shore, the \\d+ m stretch from [^,]+, [^,]+ to [^,]+, [^,]+, on 2026-12-10, \\d\\d:\\d\\d-\\d\\d:\\d\\d Pacific ${esc(CAMBRIA_RULE)}\\.$`));
    // The take record clears the whole beach; wave 2 (n) still names the stretch the exposure check chose.
    assert.equal(r.where.area, 'Cayucos sandy shore');
    assert.match(r.where.sector, /^the \d+ m stretch from /);
    const u = r.unknowns.filter(x => x.id === 'mpa_take');
    assert.equal(u.length, 1);
    assert.equal(u[0].why, `this beach ${how === 'inside' ? 'lies in' : 'touches'} Cambria SMCA, where 14 CCR 632(b)(89) allows recreational take under the general sport fishing rules (CDFW's posted text, reviewed 2026-12-08); not a legal finding: check the CDFW rules and map before fishing, and keep to what that area allows`);
    assert.ok(!r.unknowns.some(x => x.id === 'mpa_boundary'));
  }
  // The same beach clear of every area: no take line.
  const clear = shore([]);
  assert.equal(clear.decision, 'go');
  assert.ok(!clear.unknowns.some(x => x.id === 'mpa_take'));
  assert.ok(!clear.instruction.includes('allows'));
  // A day that also screened its stretches (the served days do, wave 2 m): with only allowing areas the beach is not cut to
  // the screened clear stretch; wave 2 (n) names the stretch the exposure check chose, by the index's ends.
  const ids = INDEX.shore.filter(s => s.habitat_id === 'cayucos-beach' && s.normal_deg !== null && s.normal_spread_deg && !s.unknowns.some(u => u.id === 'aspect')).map(s => s.id);
  assert.ok(ids.length >= 2);
  const screened = Object.fromEntries(ids.map((id, i) => [id, i ? CAMBRIA : []]));
  const day = {...withHits(CAMBRIA, screened), closures: {...withHits(CAMBRIA, screened).closures, ends: {[ids[0]]: [[-120.9, 35.45], [-120.9, 35.451]]}}};
  const whole = evaluateSpot(SHORE, {index: INDEX, day, rules: [{species: 'surfperch', checked: '2026-11-30'}], local_surf: shoreSurf(2), mpa_take: TAKE});
  assert.equal(whole.decision, 'go');
  assert.equal(whole.where.area, 'Cayucos sandy shore');
  assert.deepEqual(whole.where, evaluateSpot(SHORE, {index: INDEX, day: DAY, rules: [{species: 'surfperch', checked: '2026-11-30'}], local_surf: shoreSurf(2)}).where,
    'the same stretch as with no area at all');
  assert.ok(!whole.where.sector.includes('35.45000° N, 120.90000° W'), 'never the screen\'s clear stretch');
  assert.ok(!whole.unknowns.some(x => x.id === 'mpa_boundary'));
  assert.ok(whole.instruction.endsWith(`Pacific ${CAMBRIA_RULE}.`));
  // Without the record the same day answers only the clear stretch (wave 2 m), with no take line.
  const cut = evaluateSpot(SHORE, {index: INDEX, day, rules: [{species: 'surfperch', checked: '2026-11-30'}], local_surf: shoreSurf(2)});
  assert.equal(cut.decision, 'go', cut.reasons.join(' | '));
  assert.match(cut.where.sector, /^the \d+ m stretch from 35\.45000° N, 120\.90000° W to 35\.45100° N, 120\.90000° W$/);
  assert.ok(!cut.unknowns.some(x => x.id === 'mpa_take'));
});

test('a beach stays blocked without a usable record, against a lat-conditioned record, or next to another area', () => {
  const touching = 'part of this beach touches Cambria SMCA: only a checked portion could be fished';
  const blocked = (r, first = touching) => { assert.equal(r.decision, 'cannot-recommend', r.reasons.join(' | ')); assert.equal(r.reasons[0], first); assert.equal(r.window, null); };
  blocked(shore(CAMBRIA, {mpa_take: undefined}));
  blocked(shore(CAMBRIA, {mpa_take: reviewed(new Date(Date.parse(DAY.as_of) + 1000).toISOString())}), touching);
  blocked(shore(CAMBRIA, {mpa_take: reviewed('not a time')}));
  for (const bad of [{take: 'some'}, {quote: ' '}, {quote: undefined}, {section: undefined}, {words: undefined}, {north_of_lat: '35'}])
    blocked(shore(CAMBRIA, {mpa_take: reviewed(EARLY, {'Cambria SMCA': bad})}));
  blocked(shore(CAMBRIA, {mpa_take: {...TAKE, areas: {'Cambria SMCA ': TAKE.areas['Cambria SMCA']}}}));
  // An area with no record (White Rock SMCA allows no recreational take) still blocks the whole place, even next to Cambria.
  blocked(shore([...CAMBRIA, {name: 'White Rock SMCA', how: 'touches'}]), 'part of this beach touches Cambria SMCA, White Rock SMCA: only a checked portion could be fished');
  assert.equal(shore([{name: 'Cambria SMCA', how: 'inside'}, {name: 'White Rock SMCA', how: 'inside'}]).decision, 'do-not-target');
  assert.equal(shore([{name: 'Piedras Blancas SMR', how: 'inside'}]).decision, 'do-not-target');
  // Morro Bay SMRMA holds only north of a line, and the evaluator does not hold a beach's extent: never ashore.
  blocked(shore([{name: 'Morro Bay SMRMA', how: 'touches'}]), 'part of this beach touches Morro Bay SMRMA: only a checked portion could be fished');
  assert.equal(shore([{name: 'Morro Bay SMRMA', how: 'inside'}]).decision, 'do-not-target');
  // Moved south of nothing: the same record without its line allows a finfish trip, and only finfish.
  const noLine = reviewed(EARLY, {'Morro Bay SMRMA': {north_of_lat: null}});
  assert.equal(shore([{name: 'Morro Bay SMRMA', how: 'touches'}], {mpa_take: noLine}).decision, 'go');
  blocked(shore([{name: 'Morro Bay SMRMA', how: 'touches'}], {mpa_take: noLine}, {target: 'crab', species: ['crab']}), 'part of this beach touches Morro Bay SMRMA: only a checked portion could be fished');
  blocked(shore([{name: 'Morro Bay SMRMA', how: 'touches'}], {mpa_take: noLine}, {species: ['surfperch', 'crab']}), 'part of this beach touches Morro Bay SMRMA: only a checked portion could be fished');
  blocked(shore([{name: 'Morro Bay SMRMA', how: 'touches'}], {mpa_take: {...noLine, finfish: undefined}}), 'part of this beach touches Morro Bay SMRMA: only a checked portion could be fished');
  // Cambria allows any recreational take: a crab trip passes the area (the rules table still decides the species).
  assert.equal(shore(CAMBRIA, {}, {target: 'crab', species: ['crab']}).decision, 'go');
  assert.equal(shore(CAMBRIA, {}, {target: 'crab', species: []}).reasons[0], touching, 'no species named: nothing to allow');
  // The area's name must match the record's exactly.
  blocked(shore([{name: 'Cambria SMCA ', how: 'touches'}]), 'part of this beach touches Cambria SMCA : only a checked portion could be fished');
});

test('a record never clears a hazard or a closed species', () => {
  const skip = shore(CAMBRIA, {local_surf: shoreSurf(4)});
  assert.equal(skip.decision, 'skip');
  assert.match(skip.reasons[0], /above your 3 ft limit/);
  const closed = shore(CAMBRIA, {rules: [{species: 'surfperch', checked: '2026-11-30', closed: [DAY.date]}]});
  assert.equal(closed.decision, 'do-not-target');
  assert.match(closed.reasons[0], /closed on 2026-12-10/);
});

// Piers: the Morro Bay T-piers touch Morro Bay SMRMA in the pinned day's own screen; the 22:35Z surf issue is in force.
const pday = {...DAY, as_of: '2026-12-09T01:00:00Z'};
const SURF_AT = localSurfAt(SURF, INDEX, pday.as_of);
const calm = place => ({[place]: {...SURF_AT[place], hours: SURF_AT[place].hours.map(h => ({...h, max_ft: 2})), headlines: []}});
const PIER = {mode: 'pier', date: DAY.date, available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], max_gust_kt: 40, surf_limit_ft: 3};
const pier = (place, over = {}, req = {}, index = INDEX) => evaluateSpot({...PIER, place, ...req}, {index, day: pday, rules: [{species: 'surfperch', checked: '2026-11-30'}, {species: 'crab', checked: '2026-11-30'}],
  local_surf: calm(place), mpa_take: TAKE, ...over});
const MB_RULE = "(Morro Bay SMRMA allows recreational take of finfish only, and only north of 35° 19.700' N)";
const withPierAt = (id, lat) => ({...INDEX, pier: INDEX.pier.map(p => (p.id === id ? {...p, centre: [p.centre[0], lat]} : p))});

test('a Morro Bay pier north of the line is answered for finfish, and a go names the area and its rule', () => {
  for (const id of ['morro-bay-north-t-pier', 'morro-bay-south-t-pier', 'anchor-memorial-park-pier']) {
    assert.deepEqual(pday.closures.places[id], [{name: 'Morro Bay SMRMA', how: 'touches'}], `${id} touches the SMRMA in the pinned day`);
    const before = pier(id, {mpa_take: undefined});
    assert.equal(before.decision, 'cannot-recommend');
    assert.equal(before.reasons[0], 'this pier touches Morro Bay SMRMA: check where fishing is allowed');
    const r = pier(id);
    assert.equal(r.decision, 'go', `${id}: ${r.reasons.join(' | ')}`);
    assert.match(r.instruction, new RegExp(`^Fish from .+ on 2026-12-10, \\d\\d:\\d\\d-\\d\\d:\\d\\d Pacific ${esc(MB_RULE)}\\.$`));
    assert.match(r.unknowns.find(x => x.id === 'mpa_take')?.why ?? '', /^this pier touches Morro Bay SMRMA, where 14 CCR 632\(b\)\(91\) allows recreational take of finfish only, and only north of 35° 19\.700' N \(CDFW's posted text, reviewed 2026-12-08\); not a legal finding/);
    assert.ok(r.unknowns.some(x => x.id === 'owner_status'), 'the pier unknowns stay');
  }
  // Run 99: striped bass is finfish under the 14 CCR 1.46 definition (re-reviewed 2026-12-12T00:40Z, run 100). A T-pier striped bass
  // trip passes only for a replay at or after that review; before it, it blocks while surfperch (reviewed with the area
  // records) still goes. The pinned day's as-of is 2026-12-09T01:00Z.
  const bassRules = {rules: [{species: 'striped-bass', checked: '2026-11-30'}]};
  const BASS = {target: 'striped bass', species: ['striped-bass']};
  const SMRMA_PIER = 'this pier touches Morro Bay SMRMA: check where fishing is allowed';
  for (const id of ['morro-bay-north-t-pier', 'morro-bay-south-t-pier', 'anchor-memorial-park-pier']) {
    const before = pier(id, bassRules, BASS);
    assert.equal(before.decision, 'cannot-recommend', `${id}: the committed definition is dated after the pinned replay`);
    assert.equal(before.reasons[0], SMRMA_PIER);
    assert.equal(pier(id).decision, 'go', `${id}: surfperch keeps its earlier review`);
    for (const t of [pday.as_of, EARLY]) {
      const b = pier(id, {...bassRules, mpa_take: defAt(t)}, BASS);
      assert.equal(b.decision, 'go', `${id} striped bass, definition reviewed ${t}: ${b.reasons.join(' | ')}`);
      assert.ok(b.instruction.endsWith(`Pacific ${MB_RULE}.`));
    }
    assert.equal(pier(id, {...bassRules, mpa_take: defAt('2026-12-09T01:00:01Z')}, BASS).reasons[0], SMRMA_PIER, 'one second after the replay');
  }
  // A malformed or missing definition never adds a fish.
  for (const bad of [{quote: ' '}, {reviewed_at: 'soon'}, {species: 'striped-bass'}, {section: undefined}]) {
    const m = {...TAKE, finfish_defined: {...defAt(EARLY).finfish_defined, ...bad}};
    assert.equal(pier('morro-bay-north-t-pier', {...bassRules, mpa_take: m}, BASS).reasons[0], SMRMA_PIER, JSON.stringify(bad));
  }
  assert.equal(pier('morro-bay-north-t-pier', {...bassRules, mpa_take: {...TAKE, finfish_defined: undefined}}, BASS).reasons[0], SMRMA_PIER);
  // A trip mixing an earlier-reviewed key with a new one, in both orders: blocked before the definition's review, then
  // answered; and the earlier answer comes back when the before-review input is asked again.
  const both = {rules: [{species: 'surfperch', checked: '2026-11-30'}, {species: 'striped-bass', checked: '2026-11-30'}]};
  for (const species of [['surfperch', 'striped-bass'], ['striped-bass', 'surfperch']]) {
    const ask = t => pier('morro-bay-north-t-pier', {...both, ...(t ? {mpa_take: defAt(t)} : {})}, {target: 'striped bass', species});
    assert.equal(ask(null).reasons[0], SMRMA_PIER, species.join('+'));
    assert.equal(ask(EARLY).decision, 'go', species.join('+'));
    assert.equal(ask(null).reasons[0], SMRMA_PIER, `${species.join('+')} again`);
  }
  // Not finfish, or reviewed after the replay time: blocked as before.
  const crab = pier('morro-bay-north-t-pier', {}, {target: 'crab', species: ['crab']});
  assert.equal(crab.decision, 'cannot-recommend');
  assert.equal(crab.reasons[0], 'this pier touches Morro Bay SMRMA: check where fishing is allowed');
  assert.equal(pier('morro-bay-north-t-pier', {mpa_take: reviewed('2026-12-09T01:00:01Z')}).decision, 'cannot-recommend');
  assert.equal(pier('morro-bay-north-t-pier', {mpa_take: reviewed('2026-12-09T01:00:00Z')}).decision, 'go', 'reviewed at the replay time is in time');
  // A clear pier gets no take line.
  const clear = pier('cayucos-pier');
  assert.equal(clear.decision, 'go');
  assert.ok(!clear.unknowns.some(x => x.id === 'mpa_take'));
  assert.match(clear.instruction, /Pacific\.$/);
  // Run 100 (wave 2 js): on the same calm pier, jacksmelt with no rules row is never a go and says what to check; with a
  // confirmed open row it goes like surfperch; closed that day, it is do-not-target.
  const JS = {target: 'jacksmelt', species: ['jacksmelt']};
  const noRow = pier('cayucos-pier', {}, JS);
  assert.equal(noRow.decision, 'cannot-recommend');
  assert.match(noRow.reasons.join(' | '), /no jacksmelt rule confirmed open on 2026-12-10 in the rules table/);
  assert.equal(pier('cayucos-pier', {rules: [{species: 'jacksmelt', checked: '2026-11-30'}]}, JS).decision, 'go');
  assert.equal(pier('cayucos-pier', {rules: [{species: 'jacksmelt', checked: '2026-11-30', closed: [DAY.date]}]}, JS).decision, 'do-not-target');
  // ... and at a Morro Bay T-pier it passes the SMRMA only for a replay at or after the definition's re-review: at the
  // replay time it goes, one second later it stops at the SMRMA, and with the committed (later) time it stops too.
  const jsRow = {rules: [{species: 'jacksmelt', checked: '2026-11-30'}]};
  assert.equal(pier('morro-bay-north-t-pier', {...jsRow, mpa_take: defAt(pday.as_of)}, JS).decision, 'go');
  assert.equal(pier('morro-bay-north-t-pier', {...jsRow, mpa_take: defAt('2026-12-09T01:00:01Z')}, JS).reasons[0], SMRMA_PIER);
  assert.equal(pier('morro-bay-north-t-pier', jsRow, JS).reasons[0], SMRMA_PIER);
  // Run 109 (wave 2 hb): California halibut, classified as finfish in a later batch (finfish_defined.added). On a calm
  // pier with no halibut row it is never a go and says what to check; with a confirmed open row it goes like surfperch.
  const HB = {target: 'California halibut', species: ['halibut']}, hbRow = {rules: [{species: 'halibut', checked: '2026-11-30'}]};
  const hbNoRow = pier('cayucos-pier', {}, HB);
  assert.equal(hbNoRow.decision, 'cannot-recommend');
  assert.match(hbNoRow.reasons.join(' | '), /no halibut rule confirmed open on 2026-12-10 in the rules table/);
  assert.equal(pier('cayucos-pier', hbRow, HB).decision, 'go');
  // At a Morro Bay T-pier halibut passes the SMRMA only when both the definition and its own batch were reviewed by the
  // replay time; the batch never moves the time the definition's earlier keys count from.
  const batchAt = (def, batch) => ({...TAKE, finfish_defined: {...FILE.finfish_defined, reviewed_at: def, added: [{...FILE.finfish_defined.added[0], reviewed_at: batch}]}});
  const tp = 'morro-bay-north-t-pier', after = '2026-12-09T01:00:01Z';
  assert.equal(pier(tp, {...hbRow, mpa_take: batchAt(EARLY, pday.as_of)}, HB).decision, 'go', 'batch reviewed at the replay time');
  assert.equal(pier(tp, {...hbRow, mpa_take: batchAt(EARLY, after)}, HB).reasons[0], SMRMA_PIER, 'batch one second after the replay');
  assert.equal(pier(tp, {...hbRow, mpa_take: batchAt(after, EARLY)}, HB).reasons[0], SMRMA_PIER, 'definition after the replay: no batch counts');
  assert.equal(pier(tp, {...hbRow, mpa_take: defAt(EARLY)}, HB).reasons[0], SMRMA_PIER, 'the committed batch time is after the pinned replay');
  assert.equal(pier(tp, {...bassRules, mpa_take: batchAt(EARLY, after)}, BASS).decision, 'go', 'striped bass keeps the definition\'s time');
  for (const bad of [[null], [{reviewed_at: EARLY, species: 'halibut'}], [{reviewed_at: 'soon', species: ['halibut']}], [{species: ['halibut']}], 'halibut']) {
    const m = {...TAKE, finfish_defined: {...FILE.finfish_defined, reviewed_at: EARLY, added: bad}};
    assert.equal(pier(tp, {...hbRow, mpa_take: m}, HB).reasons[0], SMRMA_PIER, JSON.stringify(bad));
  }
  // Run 110 (wave 2 bn): Pacific bonito, in its own later batch: it counts only from that batch's time, and the halibut
  // batch (or the bonito batch for halibut) never clears the other fish, whichever batch is listed first.
  const BN = {target: 'Pacific bonito', species: ['bonito']}, bnRow = {rules: [{species: 'bonito', checked: '2026-11-30'}]};
  const [hbBatch, bnBatch] = FILE.finfish_defined.added;
  const batches = (...added) => ({...TAKE, finfish_defined: {...FILE.finfish_defined, reviewed_at: EARLY, added}});
  assert.deepEqual(bnBatch.species, ['bonito']);
  assert.equal(pier(tp, {...bnRow, mpa_take: batches({...bnBatch, reviewed_at: pday.as_of})}, BN).decision, 'go', 'bonito batch at the replay time');
  assert.equal(pier(tp, {...bnRow, mpa_take: batches({...bnBatch, reviewed_at: after})}, BN).reasons[0], SMRMA_PIER, 'bonito batch one second after');
  assert.equal(pier(tp, {...bnRow, mpa_take: defAt(EARLY)}, BN).reasons[0], SMRMA_PIER, 'the committed bonito batch is after the pinned replay');
  for (const order of [[{...hbBatch, reviewed_at: EARLY}, {...bnBatch, reviewed_at: after}], [{...bnBatch, reviewed_at: after}, {...hbBatch, reviewed_at: EARLY}]]) {
    assert.equal(pier(tp, {...bnRow, mpa_take: batches(...order)}, BN).reasons[0], SMRMA_PIER, 'the halibut batch does not clear bonito');
    assert.equal(pier(tp, {...hbRow, mpa_take: batches(...order)}, HB).decision, 'go', 'the later bonito batch does not hold halibut back');
  }
  assert.equal(pier('cayucos-pier', {}, BN).decision, 'cannot-recommend', 'no bonito row: never a go');
  assert.equal(pier('cayucos-pier', bnRow, BN).decision, 'go');
  // Run 111 (wave 2 ws): white seabass, in a third later batch: it counts only from its own time; the earlier batches
  // never clear it, and it never holds back a fish of an earlier batch, in any listed order.
  const WS = {target: 'white seabass', species: ['white-seabass']}, wsRow = {rules: [{species: 'white-seabass', checked: '2026-11-30'}]};
  const wsBatch = FILE.finfish_defined.added[2];
  assert.deepEqual(wsBatch.species, ['white-seabass']);
  assert.ok(Date.parse(wsBatch.reviewed_at) > Date.parse(bnBatch.reviewed_at), 'reviewed after the bonito batch');
  assert.equal(pier(tp, {...wsRow, mpa_take: batches({...wsBatch, reviewed_at: pday.as_of})}, WS).decision, 'go', 'white seabass batch at the replay time');
  assert.equal(pier(tp, {...wsRow, mpa_take: batches({...wsBatch, reviewed_at: after})}, WS).reasons[0], SMRMA_PIER, 'white seabass batch one second after');
  assert.equal(pier(tp, {...wsRow, mpa_take: defAt(EARLY)}, WS).reasons[0], SMRMA_PIER, 'the committed white seabass batch is after the pinned replay');
  const early = [{...hbBatch, reviewed_at: EARLY}, {...bnBatch, reviewed_at: EARLY}], late = {...wsBatch, reviewed_at: after};
  for (const order of [[...early, late], [late, ...early]]) {
    assert.equal(pier(tp, {...wsRow, mpa_take: batches(...order)}, WS).reasons[0], SMRMA_PIER, 'the halibut and bonito batches do not clear white seabass');
    assert.equal(pier(tp, {...bnRow, mpa_take: batches(...order)}, BN).decision, 'go', 'the later white seabass batch does not hold bonito back');
    assert.equal(pier(tp, {...hbRow, mpa_take: batches(...order)}, HB).decision, 'go', 'nor halibut');
  }
  assert.equal(pier('cayucos-pier', {}, WS).decision, 'cannot-recommend', 'no white seabass row: never a go');
  assert.equal(pier('cayucos-pier', wsRow, WS).decision, 'go');
  // Run 113 (wave 2 wc): white croaker, in a fourth later batch: the same contract against all three earlier batches.
  const WC = {target: 'white croaker', species: ['white-croaker']}, wcRow = {rules: [{species: 'white-croaker', checked: '2026-11-30'}]};
  const wcBatch = FILE.finfish_defined.added[3];
  assert.deepEqual(wcBatch.species, ['white-croaker']);
  assert.ok(Date.parse(wcBatch.reviewed_at) > Date.parse(wsBatch.reviewed_at), 'reviewed after the white seabass batch');
  assert.equal(pier(tp, {...wcRow, mpa_take: batches({...wcBatch, reviewed_at: pday.as_of})}, WC).decision, 'go', 'white croaker batch at the replay time');
  assert.equal(pier(tp, {...wcRow, mpa_take: batches({...wcBatch, reviewed_at: after})}, WC).reasons[0], SMRMA_PIER, 'white croaker batch one second after');
  assert.equal(pier(tp, {...wcRow, mpa_take: defAt(EARLY)}, WC).reasons[0], SMRMA_PIER, 'the committed white croaker batch is after the pinned replay');
  const earlier = [...early, {...wsBatch, reviewed_at: EARLY}], later = {...wcBatch, reviewed_at: after};
  for (const order of [[...earlier, later], [later, ...earlier]]) {
    assert.equal(pier(tp, {...wcRow, mpa_take: batches(...order)}, WC).reasons[0], SMRMA_PIER, 'the earlier batches do not clear white croaker');
    assert.equal(pier(tp, {...wsRow, mpa_take: batches(...order)}, WS).decision, 'go', 'the later white croaker batch does not hold white seabass back');
    assert.equal(pier(tp, {...bnRow, mpa_take: batches(...order)}, BN).decision, 'go', 'nor bonito');
  }
  assert.equal(pier('cayucos-pier', {}, WC).decision, 'cannot-recommend', 'no white croaker row: never a go');
  assert.equal(pier('cayucos-pier', wcRow, WC).decision, 'go');
  // Run 123 (wave 2 lb): leopard shark and bat ray, one fifth batch (the definition names sharks, skates and rays): each
  // fish counts only from that batch's time, and the batch never clears another fish or the other fish's own row.
  const lbBatch = FILE.finfish_defined.added[4];
  assert.deepEqual(lbBatch.species, ['leopard-shark', 'bat-ray']);
  assert.ok(Date.parse(lbBatch.reviewed_at) > Date.parse(wcBatch.reviewed_at), 'reviewed after the white croaker batch');
  for (const key of lbBatch.species) {
    const F = {target: key.replace('-', ' '), species: [key]}, row = {rules: [{species: key, checked: '2026-11-30'}]};
    assert.equal(pier(tp, {...row, mpa_take: batches({...lbBatch, reviewed_at: pday.as_of})}, F).decision, 'go', `${key} batch at the replay time`);
    assert.equal(pier(tp, {...row, mpa_take: batches({...lbBatch, reviewed_at: after})}, F).reasons[0], SMRMA_PIER, `${key} batch one second after`);
    assert.equal(pier(tp, {...row, mpa_take: defAt(EARLY)}, F).reasons[0], SMRMA_PIER, `the committed ${key} batch is after the pinned replay`);
    const prior = [...early, {...wsBatch, reviewed_at: EARLY}, {...wcBatch, reviewed_at: EARLY}], lb = {...lbBatch, reviewed_at: after};
    for (const order of [[...prior, lb], [lb, ...prior]]) {
      assert.equal(pier(tp, {...row, mpa_take: batches(...order)}, F).reasons[0], SMRMA_PIER, `the earlier batches do not clear ${key}`);
      assert.equal(pier(tp, {...wcRow, mpa_take: batches(...order)}, WC).decision, 'go', `the later ${key} batch does not hold white croaker back`);
    }
    assert.equal(pier('cayucos-pier', {}, F).decision, 'cannot-recommend', `no ${key} row: never a go`);
    assert.match(pier('cayucos-pier', {}, F).reasons.join(' | '), new RegExp(`no ${key} rule confirmed open on 2026-12-10 in the rules table`));
    assert.equal(pier('cayucos-pier', row, F).decision, 'go');
  }
  // One fish's row never clears the other.
  const LS = {target: 'leopard shark', species: ['leopard-shark']};
  assert.equal(pier('cayucos-pier', {rules: [{species: 'bat-ray', checked: '2026-11-30'}]}, LS).decision, 'cannot-recommend');
  // Run 126 (wave 2 mp): monkeyface prickleback (a bony fish), one sixth batch: the same contract against all five earlier
  // batches, in either listed order.
  const MP = {target: 'monkeyface prickleback', species: ['monkeyface-prickleback']}, mpRow = {rules: [{species: 'monkeyface-prickleback', checked: '2026-11-30'}]};
  const mpBatch = FILE.finfish_defined.added[5];
  assert.deepEqual(mpBatch.species, ['monkeyface-prickleback']);
  assert.ok(Date.parse(mpBatch.reviewed_at) > Date.parse(lbBatch.reviewed_at), 'reviewed after the leopard shark and bat ray batch');
  assert.equal(pier(tp, {...mpRow, mpa_take: batches({...mpBatch, reviewed_at: pday.as_of})}, MP).decision, 'go', 'monkeyface batch at the replay time');
  assert.equal(pier(tp, {...mpRow, mpa_take: batches({...mpBatch, reviewed_at: after})}, MP).reasons[0], SMRMA_PIER, 'monkeyface batch one second after');
  assert.equal(pier(tp, {...mpRow, mpa_take: defAt(EARLY)}, MP).reasons[0], SMRMA_PIER, 'the committed monkeyface batch is after the pinned replay');
  const before = [...early, {...wsBatch, reviewed_at: EARLY}, {...wcBatch, reviewed_at: EARLY}, {...lbBatch, reviewed_at: EARLY}], mp = {...mpBatch, reviewed_at: after};
  const BR = {target: 'bat ray', species: ['bat-ray']}, brRow = {rules: [{species: 'bat-ray', checked: '2026-11-30'}]};
  for (const order of [[...before, mp], [mp, ...before]]) {
    assert.equal(pier(tp, {...mpRow, mpa_take: batches(...order)}, MP).reasons[0], SMRMA_PIER, 'the earlier batches do not clear monkeyface prickleback');
    assert.equal(pier(tp, {...brRow, mpa_take: batches(...order)}, BR).decision, 'go', 'the later monkeyface batch does not hold bat ray back');
    assert.equal(pier(tp, {...wcRow, mpa_take: batches(...order)}, WC).decision, 'go', 'nor white croaker');
  }
  assert.equal(pier('cayucos-pier', {}, MP).decision, 'cannot-recommend', 'no monkeyface row: never a go');
  assert.match(pier('cayucos-pier', {}, MP).reasons.join(' | '), /no monkeyface-prickleback rule confirmed open on 2026-12-10 in the rules table/);
  assert.equal(pier('cayucos-pier', wcRow, MP).decision, 'cannot-recommend', 'another fish\'s row never clears it');
  assert.equal(pier('cayucos-pier', mpRow, MP).decision, 'go');
});

test('a pier whose screening circle reaches south of the line, or has no usable centre, stays blocked', () => {
  const id = 'morro-bay-north-t-pier', line = FILE.areas['Morro Bay SMRMA'].north_of_lat, r = 300 / 110_540;
  assert.equal(INDEX.pier.find(p => p.id === id).radius_m, 300);
  assert.equal(pier(id, {}, {}, withPierAt(id, line + r + 1e-5)).decision, 'go', 'the whole circle north of the line');
  assert.equal(pier(id, {}, {}, withPierAt(id, line + r - 1e-5)).decision, 'cannot-recommend', 'its south edge over the line');
  assert.equal(pier(id, {}, {}, withPierAt(id, line + r)).decision, 'cannot-recommend', 'on the line is not north of it');
  assert.equal(pier(id, {}, {}, withPierAt(id, Number.NaN)).decision, 'cannot-recommend');
  const noRadius = {...INDEX, pier: INDEX.pier.map(p => (p.id === id ? {...p, radius_m: -1} : p))};
  assert.equal(pier(id, {}, {}, noRadius).decision, 'cannot-recommend');
  // Cambria's record has no line: a structure there passes wherever it is.
  const inCambria = {...pday, closures: {...pday.closures, places: {...pday.closures.places, 'cayucos-pier': CAMBRIA}}};
  const c = evaluateSpot({...PIER, place: 'cayucos-pier'}, {index: INDEX, day: inCambria, rules: [{species: 'surfperch', checked: '2026-11-30'}], local_surf: calm('cayucos-pier'), mpa_take: TAKE});
  assert.equal(c.decision, 'go');
  assert.ok(c.instruction.endsWith(`Pacific ${CAMBRIA_RULE}.`));
  const inside = {...pday, closures: {...pday.closures, places: {...pday.closures.places, 'cayucos-pier': [{name: 'Cambria SMCA', how: 'inside'}]}}};
  const ci = evaluateSpot({...PIER, place: 'cayucos-pier'}, {index: INDEX, day: inside, rules: [{species: 'surfperch', checked: '2026-11-30'}], local_surf: calm('cayucos-pier'), mpa_take: TAKE});
  assert.equal(ci.decision, 'go', 'a structure inside an area that allows the take');
  assert.match(ci.unknowns.find(x => x.id === 'mpa_take').why, /^this pier lies in Cambria SMCA, where/);
  assert.equal(evaluateSpot({...PIER, place: 'cayucos-pier'}, {index: INDEX, day: inside, rules: [{species: 'surfperch', checked: '2026-11-30'}], local_surf: calm('cayucos-pier')}).decision, 'do-not-target');
  // A jetty touching the SMRMA still meets its own hazards first (the jetties are skipped on a high-surf headline).
  const jetty = pier('morro-bay-north-jetty', {local_surf: {'morro-bay-north-jetty': {...calm('morro-bay-north-jetty')['morro-bay-north-jetty'], headlines: ['HIGH SURF ADVISORY THROUGH 9 PM']}}});
  assert.equal(jetty.decision, 'skip');
  // Run 99: on a calm day the jetty's rock fish pass the SMRMA too once the definition is reviewed (cabezon, kelp
  // greenling); nearshore rockfish (rockfish + lingcod, reviewed with the area records) passes either way.
  const JETTY = 'this jetty or breakwater touches Morro Bay SMRMA: check where fishing is allowed';
  for (const [target, species, old] of [['cabezon', ['cabezon'], false], ['kelp greenling', ['kelp-greenling'], false], ['jacksmelt', ['jacksmelt'], false], ['nearshore rockfish', ['rockfish', 'lingcod'], true]]) {
    const rules = {rules: species.map(s => ({species: s, checked: '2026-11-30'}))}, later = {...rules, mpa_take: defAt(EARLY)};
    const j = pier('morro-bay-north-jetty', later, {target, species});
    assert.equal(j.decision, 'go', `${target}: ${j.reasons.join(' | ')}`);
    assert.ok(j.instruction.endsWith(`Pacific ${MB_RULE}.`), j.instruction);
    const committed = pier('morro-bay-north-jetty', rules, {target, species});
    if (old) assert.equal(committed.decision, 'go', `${target} needs no later review`);
    else assert.equal(committed.reasons[0], JETTY, `${target}: definition reviewed after the replay`);
    assert.equal(pier('morro-bay-north-jetty', {...rules, mpa_take: undefined}, {target, species}).reasons[0], JETTY);
    // The record never clears a closed fish or the jetty's high-surf skip for these fish either.
    const shut = pier('morro-bay-north-jetty', {...later, rules: species.map(s => ({species: s, checked: '2026-11-30', closed: [DAY.date]}))}, {target, species});
    assert.equal(shut.decision, 'do-not-target', `${target}: ${shut.reasons.join(' | ')}`);
    const surfUp = {'morro-bay-north-jetty': {...calm('morro-bay-north-jetty')['morro-bay-north-jetty'], headlines: ['HIGH SURF ADVISORY THROUGH 9 PM']}};
    assert.equal(pier('morro-bay-north-jetty', {...later, local_surf: surfUp}, {target, species}).decision, 'skip');
  }
});

test('the week passes the records to every evaluator call', () => {
  const seen = [];
  const evaluate = (req, inp) => { seen.push(inp.mpa_take); return evaluateSpot(req, inp); };
  const SHORE_W = {mode: 'shore', place: 'cayucos-beach', available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'surfperch', species: ['surfperch'], surf_limit_ft: 3};
  wk.weekWindow(SHORE_W, null, {week: WEEK, index: INDEX, rules: [{species: 'surfperch', checked: '2026-11-30'}], mpa_take: TAKE}, {}, evaluate);
  assert.ok(seen.length > 0);
  assert.ok(seen.every(x => x === TAKE));
  // Run 99: through the week's own caller, a Morro Bay T-pier striped bass trip reads the definition at the week's as-of:
  // the committed (later) review blocks every day at the SMRMA, an earlier one lets none stop there.
  const BASS_W = {mode: 'pier', place: 'morro-bay-north-t-pier', available: {start: '08:30', end: '11:30'}, fish_min: 120, target: 'striped bass', species: ['striped-bass'], max_gust_kt: 40, surf_limit_ft: 3};
  const firsts = take => {
    const out = [];
    wk.weekWindow(BASS_W, null, {week: WEEK, index: INDEX, rules: [{species: 'striped-bass', checked: '2026-11-30'}], mpa_take: take}, {}, (req, inp) => { const r = evaluateSpot(req, inp); out.push(r.reasons[0]); return r; });
    return out;
  };
  assert.ok(Date.parse(WEEK.as_of ?? WEEK.issued_at) < Date.parse(FILE.finfish_defined.reviewed_at));
  const blocked = firsts(TAKE), open = firsts(defAt(EARLY));
  assert.ok(blocked.length > 0 && blocked.every(x => x === 'this pier touches Morro Bay SMRMA: check where fishing is allowed'), blocked.join(' | '));
  assert.ok(open.length === blocked.length && open.every(x => x !== 'this pier touches Morro Bay SMRMA: check where fishing is allowed'), open.join(' | '));
  // Run 109 (wave 2 hb): the same through the week for a halibut trip, whose key is in a later finfish batch: the committed
  // batch time is after the week's as-of, so every day stops at the SMRMA; with the batch (and definition) early, none does,
  // while striped bass on the same week keeps the definition's time either way.
  const HB_W = {...BASS_W, target: 'California halibut', species: ['halibut']};
  const hbFirsts = take => {
    const out = [];
    wk.weekWindow(HB_W, null, {week: WEEK, index: INDEX, rules: [{species: 'halibut', checked: '2026-11-30'}], mpa_take: take}, {}, (req, inp) => { const r = evaluateSpot(req, inp); out.push(r.reasons[0]); return r; });
    return out;
  };
  const early = {...TAKE, finfish_defined: {...FILE.finfish_defined, reviewed_at: EARLY, added: FILE.finfish_defined.added.map(b => ({...b, reviewed_at: EARLY}))}};
  const hbBlocked = hbFirsts(defAt(EARLY)), hbOpen = hbFirsts(early);
  assert.ok(hbBlocked.length > 0 && hbBlocked.every(x => x === 'this pier touches Morro Bay SMRMA: check where fishing is allowed'), hbBlocked.join(' | '));
  assert.ok(hbOpen.length === hbBlocked.length && hbOpen.every(x => x !== 'this pier touches Morro Bay SMRMA: check where fishing is allowed'), hbOpen.join(' | '));
  assert.deepEqual(firsts(early), open, 'striped bass is unchanged by the halibut batch');
});
