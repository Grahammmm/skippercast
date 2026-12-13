// Wave 2 cp (AGE-2378, specs/014-fish-brain-mvp/WAVE2-PLAN.md slice cp; DESIGN-BRAIN.md principles 3 and 5 and step 4
// "Choose one"): the same trip asked of two to six beaches or piers the angler says they can reach. Contracts: (1) the body
// is read strictly (2-6 distinct beaches or piers, a fish every one offers, only fields some asked place takes, each value
// checked by the one-place reader); (2) each place gets exactly the answer it gets alone, every place on one rules read;
// (3) the winner is a go, by the week's order (fit, then evidence, then earlier start), never a better-fitting skip; goes
// level on all of those are a tie named together (the area's name is an order, not a reason); without a go, or when
// any search was cut short, no place is named; (4) each place reads only the fields it takes,
// and the answer says which places a limit applied to and that travel is not compared.
import assert from 'node:assert/strict';
import test from 'node:test';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

await (await import('./_fish_brain_replay.mjs')).pinReplay();   // wave 2 g: the served modules read the pinned 12-10 replay
const {fishBrainSpotCard, SPOT_PLACES} = await import('../server/advisor/fish-brain-spot-card.ts');
const cp = await import('../server/advisor/fish-brain-compare.ts');
const importer = await import('../scripts/advisor/import-rules.mjs');
const NOW = Date.parse('2026-12-10T16:00:00Z');
const PIER = SPOT_PLACES.find(p => p.kind === 'pier' && p.substrate === 'pier');
const JETTY = SPOT_PLACES.find(p => p.kind === 'pier' && p.substrate !== 'pier');
const ROCK = SPOT_PLACES.find(p => p.kind === 'shore' && p.fish?.includes('nearshore rockfish'));
const SAND = ['cayucos-beach', 'morro-strand'];
const name = id => SPOT_PLACES.find(p => p.id === id).name;

test('wave 2 cp: the compare body is read strictly', () => {
  assert.deepEqual(cp.readCompareAsk({places: [...SAND], target: 'striped bass', start: '07:00', end: '', surf_limit_ft: null}),
    {places: SAND, set: {target: 'striped bass', start: '07:00'}});
  assert.deepEqual(cp.readCompareAsk({places: ['cayucos-beach', PIER.id], max_gust_kt: 15, surf_limit_ft: 4}).set, {max_gust_kt: 15, surf_limit_ft: 4});
  const six = SPOT_PLACES.filter(p => p.kind === 'shore').slice(0, 6).map(p => p.id);
  assert.equal(cp.readCompareAsk({places: six}).places.length, 6);
  for (const [body, why] of [
    [{}, 'places: 2 to 6 beaches or piers'], [{places: 'cayucos-beach'}, 'places: 2 to 6 beaches or piers'],
    [{places: ['cayucos-beach']}, 'places: 2 to 6 beaches or piers'],
    [{places: [...six, PIER.id]}, 'places: 2 to 6 beaches or piers'], [{places: ['cayucos-beach', 7]}, 'places: 2 to 6 beaches or piers'],
    [{places: ['cayucos-beach', 'cayucos-beach']}, 'places: each place once'],
    [{places: ['cayucos-beach', 'nowhere']}, 'unknown place'], [{places: ['cayucos-beach', 'cayucos-beach-1']}, 'unknown place'],
    [{places: ['cayucos-beach', 'port-san-luis-launch']}, 'places: port-san-luis-launch is a launch, not a beach or pier'],
    [{places: SAND, mode: 'kayak'}, 'unknown field'], [{places: SAND, speed_kt: 10}, 'unknown field'], [{places: SAND, place: 'cayucos-beach'}, 'unknown field'],
    [{places: ['cayucos-beach', ROCK.id], target: 'nearshore rockfish'}, `target: not offered at ${name('cayucos-beach')}`],
    [{places: SAND, max_gust_kt: 15}, 'max_gust_kt: not a field for these places'],
    [{places: [PIER.id, 'cayucos-beach'], target: 'surfperch', surf_limit_ft: 0}, 'surf_limit_ft: 0.5-30 ft'],
    [{places: SAND, start: '9:00'}, 'start: HH:MM'], [{places: SAND, start: '12:00'}, 'end: not after start'],
  ]) assert.throws(() => cp.readCompareAsk(body), {message: why}, JSON.stringify(body));
  const proto = JSON.parse('{"places":["cayucos-beach","morro-strand"],"__proto__":{"surf_limit_ft":30}}');
  assert.throws(() => cp.readCompareAsk(proto), {message: 'unknown field'}, 'a prototype key is a field it does not take');
});

// A one-place card with a given result, in the card's shape (the seam stands in for fishBrainSpotCard).
const result = (id, x) => ({label: 'early, unproven', date: '2026-12-14', decision: x.decision, fit: x.fit ?? 'insufficient evidence',
  evidence: x.evidence ?? 'insufficient', window: x.start ? {start: x.start, end: '10:30'} : null, where: x.decision === 'go' ? {area: name(id)} : null,
  instruction: x.decision === 'go' ? `Fish from ${name(id)} on 2026-12-14, ${x.start}-10:30 Pacific.` : '',
  reasons: [`reason at ${id}`], search: {checked: 3, cap: 2000, complete: x.complete ?? true}});
const seamOf = (by, seen = []) => async (db, now, id, mode, set, shared) => {
  seen.push({id, mode, set, shared});
  return {label: 'early, unproven', recipe: 'r', frozen_day: '2026-12-14', issued_at: 'i', as_of: 'a', served_at: 's', spots_as_of: null, places: [],
    answers: [{id, title: name(id), request: {}, result: result(id, by[id])}]};
};
const run = (by, set = {}) => cp.fishBrainCompareCard(null, NOW, {places: Object.keys(by), set}, seamOf(by));

test('wave 2 cp: the winner is a go by fit, then evidence, then start; a better-fitting skip never wins', async () => {
  const [a, b, c] = ['cayucos-beach', 'morro-strand', PIER.id];
  let card = await run({[a]: {decision: 'go', fit: 'mixed', evidence: 'limited', start: '08:30'}, [b]: {decision: 'go', fit: 'favorable', start: '10:00'},
    [c]: {decision: 'skip', fit: 'favorable', evidence: 'limited'}});
  assert.equal(card.compare.best, b, 'fit first');
  assert.equal(card.compare.headline, `Best of your 3 places: Fish from ${name(b)} on 2026-12-14, 10:00-10:30 Pacific.`);
  assert.deepEqual(card.compare.lines.map(l => [l.id, l.decision]), [[b, 'go'], [a, 'go'], [c, 'skip']]);
  assert.deepEqual(card.compare.lines[2], {id: c, name: name(c), decision: 'skip', said: `reason at ${c}`});
  assert.deepEqual(card.answers.map(x => x.id), [a, b, c], 'every answer, in the order asked');
  card = await run({[a]: {decision: 'go', fit: 'mixed', evidence: 'insufficient', start: '08:30'}, [b]: {decision: 'go', fit: 'mixed', evidence: 'limited', start: '10:00'}});
  assert.equal(card.compare.best, b, 'then evidence');
  card = await run({[a]: {decision: 'go', fit: 'poor', start: '10:00'}, [b]: {decision: 'go', fit: 'insufficient evidence', start: '10:00'}});
  assert.equal(card.compare.best, b, 'no band ranks above a poor month');
  card = await run({[a]: {decision: 'go', start: '10:00'}, [b]: {decision: 'go', start: '08:30'}});
  assert.equal(card.compare.best, b, 'then the earlier start');
  assert.deepEqual(card.compare.tied, [], 'one go ahead: no tie');
  card = await run({[c]: {decision: 'cannot-recommend'}, [a]: {decision: 'go', fit: 'poor', start: '11:00'}});
  assert.equal(card.compare.best, a, 'a lone go wins whatever its fit');
});

test('wave 2 cp: goes level on everything but the area name are a tie, named together, never one best', async () => {
  const [a, b, c] = ['cayucos-beach', 'morro-strand', PIER.id];
  const [first, second] = name(a) < name(b) ? [a, b] : [b, a];
  for (const by of [{[b]: {decision: 'go', start: '08:30'}, [a]: {decision: 'go', start: '08:30'}, [c]: {decision: 'skip'}},
    {[a]: {decision: 'go', start: '08:30'}, [c]: {decision: 'skip'}, [b]: {decision: 'go', start: '08:30'}}]) {
    const card = await run(by);
    assert.equal(card.compare.best, null, 'an area name is not a reason to prefer a place');
    assert.deepEqual(card.compare.tied, [first, second], 'in the area order, whatever the order asked');
    assert.equal(card.compare.headline, `2 of your 3 places are equally good on 2026-12-14: ${name(first)} 08:30-10:30, ${name(second)} 08:30-10:30. Nothing on file puts one ahead.`);
    assert.deepEqual(card.compare.lines.map(l => l.id), [first, second, c]);
  }
  let card = await run({[a]: {decision: 'go', fit: 'favorable', start: '08:30'}, [b]: {decision: 'go', start: '08:30'}, [c]: {decision: 'go', start: '08:30'}});
  assert.deepEqual([card.compare.best, card.compare.tied], [a, []], 'a tie below the leader does not touch the leader');
  card = await run({[a]: {decision: 'go', evidence: 'limited', start: '08:30'}, [b]: {decision: 'go', start: '08:30'}});
  assert.deepEqual([card.compare.best, card.compare.tied], [a, []], 'evidence breaks the tie');
  card = await run({[a]: {decision: 'go', start: '08:30'}, [b]: {decision: 'go', start: '08:30', complete: false}});
  assert.deepEqual([card.compare.best, card.compare.tied], [null, []], 'a cut search names no tie either');
  assert.match(card.compare.headline, /^Search incomplete at /);
  card = await run({[a]: {decision: 'skip'}, [b]: {decision: 'skip'}});
  assert.deepEqual([card.compare.best, card.compare.tied], [null, []]);
});

test('wave 2 cp: without a go, or with a search cut short, no place is named', async () => {
  const [a, b, c] = ['cayucos-beach', 'morro-strand', PIER.id];
  let card = await run({[a]: {decision: 'skip', fit: 'favorable'}, [b]: {decision: 'cannot-recommend'}, [c]: {decision: 'do-not-target'}});
  assert.equal(card.compare.best, null);
  assert.equal(card.compare.headline, "No go at any of your 3 places on 2026-12-14 in your free time: each place's reason is below.");
  for (const id of [a, b, c]) assert.doesNotMatch(card.compare.headline, new RegExp(name(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.deepEqual(card.compare.lines.map(l => [l.id, l.said]), [[a, `reason at ${a}`], [b, `reason at ${b}`], [c, `reason at ${c}`]]);
  card = await run({[a]: {decision: 'go', fit: 'favorable', start: '08:30'}, [b]: {decision: 'cannot-recommend', complete: false}});
  assert.equal(card.compare.best, null, 'an unfinished search makes no best unproven');
  assert.equal(card.compare.headline, `Search incomplete at ${name(b)}: no best place is named; ask fewer places or a shorter time.`);
  card = await run({[b]: {decision: 'cannot-recommend', complete: false}, [a]: {decision: 'go', fit: 'favorable', start: '08:30'}});
  assert.equal(card.compare.best, null, 'in either order');
  assert.deepEqual(card.compare.lines.map(l => l.id), [a, b], 'the go still leads the lines');
});

test('wave 2 cp: each place reads only the fields it takes, on one shared rules read; the answer says where a limit applied', async () => {
  const seen = [];
  const places = ['cayucos-beach', PIER.id, JETTY.id];
  const card = await cp.fishBrainCompareCard(null, NOW, {places, set: {start: '07:00', max_gust_kt: 15, surf_limit_ft: 4}},
    seamOf(Object.fromEntries(places.map(id => [id, {decision: 'skip'}])), seen));
  assert.deepEqual(seen.map(s => [s.id, s.mode, s.set]), [['cayucos-beach', undefined, {start: '07:00', surf_limit_ft: 4}],
    [PIER.id, undefined, {start: '07:00', max_gust_kt: 15}], [JETTY.id, undefined, {start: '07:00', max_gust_kt: 15, surf_limit_ft: 4}]]);
  assert.ok(seen.every(s => s.shared === seen[0].shared) && 'rules' in seen[0].shared, 'one rules read for every place');
  assert.deepEqual(card.compare.notes, [cp.NO_TRAVEL, `Your gust limit applies to ${name(PIER.id)}, ${name(JETTY.id)} only.`,
    `Your surf limit applies to ${name('cayucos-beach')}, ${name(JETTY.id)} only.`]);
  assert.deepEqual((await run({'cayucos-beach': {decision: 'skip'}, 'morro-strand': {decision: 'skip'}}, {surf_limit_ft: 4})).compare.notes, [cp.NO_TRAVEL]);
  assert.deepEqual([card.compare.recipe, card.compare.asked, card.label], ['cp-compare-v1', 3, 'early, unproven']);
});

test('wave 2 cp: each place gets exactly its own answer, and the rules table is read once', {skip: sqliteUnavailable || false}, async () => {
  const {sql, db} = advisorDatabase();
  sql.exec(importer.rulesSql(importer.importRows(Date.parse('2026-12-08T12:00:00Z'))));
  sql.exec("UPDATE advisor_rules SET status='active', review_due='2026-12-31' WHERE jurisdiction='california-central';");
  let reads = 0;
  const counted = new Proxy(db, {get(t, k) {
    const v = t[k];
    return k === 'prepare' ? (...a) => { reads += 1; return v.apply(t, a); } : typeof v === 'function' ? v.bind(t) : v;
  }});
  await fishBrainSpotCard(counted, NOW, 'cayucos-beach');
  const alone = reads;
  assert.ok(alone > 0);
  reads = 0;
  const ask = cp.readCompareAsk({places: ['cayucos-beach', PIER.id, JETTY.id, 'morro-strand'], target: 'surfperch', start: '07:30', max_gust_kt: 18, surf_limit_ft: 5});
  const card = await cp.fishBrainCompareCard(counted, NOW, ask);
  assert.equal(reads, alone, 'four places, one rules read');
  const own = {'cayucos-beach': {target: 'surfperch', start: '07:30', surf_limit_ft: 5}, [PIER.id]: {target: 'surfperch', start: '07:30', max_gust_kt: 18},
    [JETTY.id]: {target: 'surfperch', start: '07:30', max_gust_kt: 18, surf_limit_ft: 5}, 'morro-strand': {target: 'surfperch', start: '07:30', surf_limit_ft: 5}};
  for (const [i, id] of ask.places.entries()) {
    const single = (await fishBrainSpotCard(db, NOW, id, undefined, own[id])).answers[0];
    assert.deepEqual(card.answers[i], single, id);
  }
  // The pinned day has no go at these places (a High Surf Advisory and unconfirmed surfperch rows): no place is named.
  assert.ok(card.answers.every(a => a.result.decision !== 'go'));
  assert.equal(card.compare.best, null);
  assert.deepEqual(card.compare.lines.map(l => [l.id, l.decision, l.said]), card.answers.map(a => [a.id, a.result.decision, a.result.reasons[0]]));
  assert.equal(card.frozen_day, '2026-12-10');
});
