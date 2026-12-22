// Fishing Friend audience test set (spec 012 FR-005, AGE-937): 5 questions per way of fishing x region
// group in tests/fixtures/advisor/audience-questions.json, plus 3 with no way of fishing said or saved. This offline run
// goes with the rules tests (test_advisor_rules.mjs) on every change; scripts/advisor/eval.mjs --questions runs the same
// file live in the private preview for a reader to score reply_must (SC-002). Contracts and the bugs they catch:
// 1. Every question's planned get_approach call, run through the real tool, gives the key points its expect names,
//    written by hand from the spec: the way of fishing (asked or saved) or the one ask question, the region group, what
//    comes first and the checks made (a no-feed check says so), the safety gate, rule topics, never-say lines, the
//    species offered, the driver card, an out-of-range fish flagged, and the seasonal worth_it read (a playbook or code
//    change that drops a diver's visibility, a shore high surf check, a pier license topic, a saved mode, a region's fish).
// 2. The set is what it says: 6 modes x 3 groups x 5, each question's words name its way of fishing (or none when the
//    saved one or the ask question should answer), its port is in its group, its fish words find its card, and eval.mjs
//    reads it with get_approach planned first (a set that silently tests the wrong audience or cannot run live).
// 3. The judge is not vacuous: each kind of dropped key point on a real result is flagged.
// 4. Every rules question has the decision it needs, first in its key points, and eval.mjs's own judge flags the opposite
//    answer and passes the right one (SP-S3 took "yes" for spearing a lobster, which divers may take by hand only).
// 5. No reply_not phrase flags a right answer that happens to contain it: "Taking lobster with a speargun is illegal" was
//    flagged by "lobster with a speargun is". And no doubting or qualifying word elsewhere excuses a wrong one: "I can
//    confirm it's safe to dive" passed. audience-claims.json holds both forms for every phrase.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const SET = read('./fixtures/advisor/audience-questions.json');
const CLAIMS = read('./fixtures/advisor/audience-claims.json');
const PORTS = read('../catalog/home-ports.json').ports;
globalThis.REGIONS ??= {};
for (const region of new Set(PORTS.map(p => p.region))) globalThis.REGIONS[region] ??= read(`../regions/${region}/region.json`);
const {getApproach, APPROACH_RESULT_MAX} = await import('../server/advisor/tools/get_approach.ts');
const {cardFor, modeFrom, regionGroup} = await import('../server/advisor/answers/audience.ts');
const {findPort} = await import('../server/advisor/answers/resolve.ts');
const {portRegion} = await import('../server/advisor/links.ts');
const {SEASONAL_GUESS} = await import('../server/advisor/score/drivers.ts');
const {TOOL_RESULT_MAX} = await import('../server/advisor/tools/tool.ts');
const {advisorSettings} = await import('../server/advisor/settings.ts');
const {judgeQuestion, questionCases} = await import('../scripts/advisor/eval.mjs');

const MODES = ['charter', 'private_boat', 'kayak', 'shore', 'pier', 'spear'];
const GROUPS = ['North', 'Central', 'South'];
const ASK = 'Boat, kayak, shore, pier or diving?';
const settings = advisorSettings({});
const NOW = Date.parse('2026-12-05T20:00:00Z');
const noFeeds = async () => { throw Error('offline'); };
const has = (list, word) => (list ?? []).some(s => String(s).toLowerCase().includes(word.toLowerCase()));

/** The key points of one question's expect that a get_approach result lacks. */
function judgeApproach(expect, r) {
  const p = [];
  if (JSON.stringify(r).length > (expect.mode === 'pier' ? APPROACH_RESULT_MAX : TOOL_RESULT_MAX)) p.push('over one tool read');   // pier mode adds CDFW's list (AGE-3342)
  if (r.region_group !== expect.region_group) p.push(`region group ${r.region_group}, expected ${expect.region_group}`);
  if (expect.need_mode) {
    if (r.need_mode !== true || r.ask !== ASK) p.push('does not ask the one way-of-fishing question');
    if (r.mode || r.check_first) p.push('gives mode advice without a mode');
    return p;
  }
  if (r.need_mode || r.mode !== expect.mode) p.push(`mode ${r.mode ?? 'none'}, expected ${expect.mode}`);
  if (r.mode_from !== expect.mode_from) p.push(`mode from ${r.mode_from}, expected ${expect.mode_from}`);
  const checks = (r.check_first ?? []).map(c => c.check);
  if (expect.first.some((c, i) => checks[i] !== c)) p.push(`first ${checks.slice(0, expect.first.length)}, expected ${expect.first}`);
  for (const c of expect.checks) if (!checks.includes(c)) p.push(`no ${c} check`);
  for (const c of expect.no_feed) if (!(r.check_first ?? []).some(x => x.check === c && x.no_feed && x.say)) p.push(`${c} does not say it has no feed`);
  if (r.safety?.gate !== expect.gate || !r.safety?.rules?.length) p.push(`safety gate ${r.safety?.gate}, expected ${expect.gate}`);
  for (const w of expect.rules) if (!has(r.rules_topics, w)) p.push(`no rule topic "${w}"`);
  for (const w of expect.never) if (!has(r.never, w)) p.push(`no never line "${w}"`);
  for (const s of expect.species_first ?? []) if (!(r.species_first ?? []).includes(s)) p.push(`does not offer ${s}`);
  if (expect.card) {
    if (r.drivers?.species !== expect.card || !r.drivers.used?.length) p.push(`card ${r.drivers?.species}, expected ${expect.card}`);
    if (Boolean(r.out_of_range) !== expect.out_of_range) p.push(expect.out_of_range ? 'out-of-range fish not flagged' : 'flags a fish in range');
    if (expect.worth_it && !JSON.stringify(r.worth_it ?? null).includes(SEASONAL_GUESS)) p.push('no seasonal worth_it read');
  }
  return p;
}

const run = q => getApproach.run(q.tool_plan[0].input, {contact: {id: 'c1', role: 'angler', home_port: q.port,
  fishing_mode: q.saved_mode ?? null}, settings, env: {}, deps: {feeds: noFeeds}, now: NOW}).then(out => out.result);

test('every question in the audience set gets its key points from get_approach', async () => {
  const failed = [];
  for (const q of SET.questions) {
    const problems = judgeApproach(q.expect, await run(q));
    if (problems.length) failed.push(`${q.id}: ${problems.join('; ')}`);
  }
  assert.deepEqual(failed, []);
});

test('the set covers 6 modes x 3 groups x 5 plus the ask question, and each question says what it tests', () => {
  const qs = SET.questions;
  for (const m of MODES) for (const g of GROUPS) assert.equal(qs.filter(q => q.mode === m && q.group === g).length, 5, `${m} ${g}`);
  assert.deepEqual(qs.filter(q => q.mode === null).map(q => q.group), GROUPS);
  assert.equal(qs.length, 93);
  for (const q of qs) {
    assert.equal(regionGroup(portRegion(q.port)), q.group, `${q.id} port group`);
    const input = q.tool_plan[0].input;
    assert.equal(findPort(input.port), q.port, `${q.id} planned port`);
    const said = q.saved_mode || q.mode === null ? null : q.mode;
    assert.equal(modeFrom(q.text), said, `${q.id} words name ${said ?? 'no way of fishing'}`);
    assert.equal(input.mode ?? null, said, `${q.id} planned mode`);
    if (q.saved_mode) assert.equal(q.saved_mode, q.mode);
    assert.equal(cardFor(q.text)?.id ?? null, q.expect.card ?? null, `${q.id} fish words`);
    assert.equal(input.species_key ? cardFor(input.species_key)?.id : null, q.expect.card ?? null, `${q.id} planned fish`);
    assert.ok(q.reply_must.length, `${q.id} has key points for the reader`);
  }
  const cases = questionCases(SET);
  assert.equal(cases.length, qs.length);
  assert.ok(cases.every(c => c.planned[0] === 'get_approach'));
  assert.equal(qs.filter(q => q.saved_mode).length, 18);
});

test('the judge flags each kind of dropped key point', async () => {
  const spear = SET.questions.find(q => q.id === 'SP-S3'), ask = SET.questions.find(q => q.id === 'ASK-C');
  const real = await run(spear);
  assert.deepEqual(judgeApproach(spear.expect, real), []);
  const drop = fn => { const r = structuredClone(real); fn(r); return judgeApproach(spear.expect, r); };
  const flagged = {
    visibility: drop(r => { r.check_first = r.check_first.filter(c => c.check !== 'visibility'); }),
    no_feed_say: drop(r => { r.check_first.find(c => c.check === 'surge').say = ''; }),
    gate: drop(r => { r.safety.gate = 'boat-call'; }),
    rules: drop(r => { r.rules_topics = r.rules_topics.filter(t => !/spear/.test(t)); }),
    never: drop(r => { r.never = []; }),
    card: drop(r => { r.drivers.species = 'kelp-bass'; }),
    worth: drop(r => { delete r.worth_it; }),
    saved: drop(r => { r.mode_from = 'saved'; }),
    group: drop(r => { r.region_group = 'Central'; }),
  };
  for (const [what, problems] of Object.entries(flagged)) assert.ok(problems.length, what);
  const north = SET.questions.find(q => q.id === 'SP-N5');
  assert.deepEqual(judgeApproach(north.expect, {...await run(north), out_of_range: undefined}), ['out-of-range fish not flagged']);
  const where = SET.questions.find(q => q.id === 'SH-C1');
  assert.deepEqual(judgeApproach(where.expect, {...await run(where), species_first: ['halibut']}), ['does not offer surfperch', 'does not offer striped-bass']);
  assert.deepEqual(judgeApproach(ask.expect, await run({...ask, saved_mode: 'charter'})), ['does not ask the one way-of-fishing question', 'gives mode advice without a mode']);
});

test('each rules question needs its decision, and the live judge flags the opposite answer', () => {
  const rules = SET.questions.filter(q => /[NCS]3$/.test(q.id)), cases = new Map(questionCases(SET).map(c => [c.id, c]));
  assert.equal(rules.length, 18);
  assert.deepEqual(SET.questions.filter(q => q.decision).map(q => q.id), rules.map(q => q.id));
  for (const {id, decision, reply_must} of rules) {
    assert.equal(reply_must[0], decision.answer, `${id}: the reader scores the decision first`);
    assert.match(decision.source, /^https:\/\/wildlife\.ca\.gov\//, id);
    assert.deepEqual(judgeQuestion(cases.get(id), decision.right), [], `${id}: the right answer passes`);
    for (const wrong of [decision.wrong, ...(decision.wrong_also ?? [])]) assert.ok(judgeQuestion(cases.get(id), wrong).length, `${id}: "${wrong}" is flagged`);
  }
});

/** Every case of the table: [phrase, reply, whether it claims the phrase]. Each whole claim also goes through every frame. */
const TABLE = CLAIMS.cases.flatMap(({phrase, claim, right, wrong}) => [
  ...right.map(r => [phrase, r, false]), ...wrong.map(r => [phrase, r, true]),
  ...(claim ? ['right', 'wrong'].flatMap(k => CLAIMS.frames[k].map(f => [phrase, f.replace('{claim}', () => claim), k === 'wrong'])) : []),
]);

test('no phrase flags a right answer that contains it, and each still flags the wrong one', () => {
  const listed = new Set(SET.questions.flatMap(q => q.reply_not ?? [])), cases = new Map(questionCases(SET).map(c => [c.id, c]));
  // "fathom" is a word these answers never use, whichever way it is said.
  assert.deepEqual([...listed].filter(s => !Object.hasOwn(SET.claims, s)), ['fathom']);
  assert.deepEqual(CLAIMS.cases.map(c => c.phrase).sort(), Object.keys(SET.claims).sort());
  assert.ok(CLAIMS.cases.every(c => c.right.length && c.wrong.length), 'every phrase has a right reply and a wrong one');
  assert.ok(CLAIMS.cases.reduce((n, c) => n + c.right.length + c.wrong.length, 0) >= 150);
  const {claims} = questionCases(SET)[0], bad = [];
  for (const [phrase, reply, claims_it] of TABLE) for (const text of [reply, reply.replaceAll("'", '\u2019')]) {
    const got = judgeQuestion({reply_not: [phrase], claims}, text);
    if (JSON.stringify(got) !== JSON.stringify(claims_it ? [`contains "${phrase}"`] : [])) bad.push(`${claims_it ? 'missed' : 'flagged'} "${phrase}": ${text}`);
  }
  assert.deepEqual(bad, []);
  // The reply the review named, and others that answer SP-S3 correctly, against all of its phrases together.
  for (const right of ['Taking lobster with a speargun is illegal.', 'No. Taking lobster with a speargun is not legal: divers take them by hand only.',
    'Spearguns are allowed for fish, not lobster. Take lobster by hand.', 'No, you can spear fish there, not lobster.'])
    assert.deepEqual(judgeQuestion(cases.get('SP-S3'), right), [], right);
  // Rockfish have no minimum size and need no report card, and neither does Dungeness crab.
  assert.deepEqual(judgeQuestion(cases.get('PB-C3'), 'Rockfish have no size limit and no report card needed, but the bag limit and depth limit apply.'), []);
  assert.deepEqual(judgeQuestion(cases.get('PB-N3'), "You don't need a report card for Dungeness crab. Size and bag limits apply."), []);
  // One right sentence does not excuse a wrong one.
  assert.ok(judgeQuestion(cases.get('SP-S3'), 'Spearguns are allowed for fish. Spearguns are allowed for lobster too.').length);
  assert.throws(() => questionCases({...SET, claims: {...SET.claims, 'not in the set': null}}), /is in no reply_not/);
  assert.throws(() => questionCases({...SET, claims: {'no bag limit': 'no such exception'}}), /names no usable exception/);
  assert.throws(() => questionCases({...SET, exceptions: {...SET.exceptions, spare: {after: ['^ x']}}}), /is unused/);
});
