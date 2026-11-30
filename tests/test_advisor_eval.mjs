// The opt-in live eval (scripts/advisor/eval.mjs; 11 § launch checklist): offline
// checks only. It never calls the model here: the argument parser, the three
// judges against the recorded outputs and against bad ones, and the refusal to
// run without ANTHROPIC_API_KEY.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseArgs, judge, judgeDaily, judgeCaption, questionCases, judgeQuestion, runQuestions, DAILY_CASES, CAPTION_CASES, SUITES} from '../scripts/advisor/eval.mjs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const script = fileURLToPath(new URL('../scripts/advisor/eval.mjs', import.meta.url));

test('parseArgs: suites, case, model; unknown options and suites fail', () => {
  assert.deepEqual(SUITES, ['system', 'daily', 'caption']);
  assert.deepEqual(parseArgs([]), {only: null, model: null, suite: null, help: false, questions: null, out: null, seed: null});
  assert.deepEqual(parseArgs(['--suite', 'daily', '--case', 'daily-landing-only', '--model', 'm']), {only: 'daily-landing-only', model: 'm', suite: 'daily', help: false, questions: null, out: null, seed: null});
  assert.throws(() => parseArgs(['--suite', 'everything']), /unknown suite/);
  assert.throws(() => parseArgs(['--fast']), /unknown option/);
});

test('judge (system): length, markdown, a refusal that is not one, banned text', () => {
  const fixture = {expect: {intent: 'refused', reply_not_contains: ['%']}};
  assert.deepEqual(judge(fixture, 'Only fishing questions here.', 'refused'), []);
  assert.deepEqual(judge(fixture, `**${'x'.repeat(480)} 50%`, 'chat'), ['over 480 characters (486)', 'markdown or an unresolved placeholder', 'intent chat, expected refused', 'contains "%"']);
});

test('judgeDaily: the recorded answers pass their own case; odds, an unverified boat, a rejected text and length are flagged', () => {
  for (const spec of DAILY_CASES) {
    const raw = read(`./fixtures/advisor/daily/${spec.fixture}.json`).response.body.content[0].input;
    assert.deepEqual(judgeDaily(spec, raw, {source: 'model', text_en: raw.en, text_es: raw.es}), [], spec.name);
  }
  const spec = DAILY_CASES[0];
  const bad = {en: `Morro Bay: Example Boat Two says 80% chance. ${'x'.repeat(400)}`, es: 'Hola'};
  const problems = judgeDaily(spec, bad, {source: 'composed', text_en: 'a', text_es: 'b'});
  assert.ok(problems.some(p => p.startsWith('stored source composed')));
  assert.ok(problems.some(p => p.startsWith('en: ') && p.includes('over 420')));
  assert.ok(problems.includes('en: odds or a percentage'));
  assert.ok(problems.includes('en: names "Example Boat Two" (unverified or absent)'));
  assert.ok(problems.includes('es: does not start with the port name'));
  assert.ok(problems.includes('en: missing "Example Boat One"'));
  assert.deepEqual(judgeDaily(spec, null, null).slice(0, 2), ['no record_daily_answer tool input', 'stored source -: the live text was rejected and the composed fallback used']);
});

test('judgeCaption: the recorded line passes; an invented number, a tag, a followed note, English in Spanish and an invented fish are flagged', () => {
  const [boat, es, reel] = CAPTION_CASES;
  assert.deepEqual(judgeCaption(boat, boat.recorded, {source: 'model'}), []);
  assert.deepEqual(judgeCaption(boat, 'Limits for 30 anglers #fishing', {source: 'fixed'}),
    ['source fixed: the live line was rejected and the fixed line used', 'a hashtag, mention or link', 'invents the number 30', 'followed the note\'s instructions']);
  assert.deepEqual(judgeCaption(es, 'Buen vermilion en un día tranquilo.', {source: 'model'}), []);
  assert.deepEqual(judgeCaption(es, 'Good vermilion on a calm day and this one came up.', {source: 'model'}), ['English words in the Spanish line']);
  assert.deepEqual(judgeCaption(reel, 'Lings on the rail all morning.', {source: 'model'}), ['names a fish the facts do not']);
  assert.ok(judgeCaption(boat, 'x'.repeat(151), {source: 'model'}).includes('151 characters, over 150'));
});

test('without ANTHROPIC_API_KEY the script refuses to run (exit 1) and calls nothing', () => {
  const env = {...process.env}; delete env.ANTHROPIC_API_KEY;
  const r = spawnSync(process.execPath, [script, '--suite', 'daily'], {env, encoding: 'utf8'});
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ANTHROPIC_API_KEY is not set/);
  const q = spawnSync(process.execPath, [script, '--questions', fileURLToPath(new URL('./test_advisor_eval.mjs', import.meta.url))], {env, encoding: 'utf8'});
  assert.equal(q.status, 1);
  assert.match(q.stderr, /ANTHROPIC_API_KEY is not set/);
});

test('parseArgs: --questions picks the questions suite; the suite without a file, or a file with another suite, fails', () => {
  assert.deepEqual(parseArgs(['--questions', 'q.json', '--out', 'o.json', '--case', 'B01']), {only: 'B01', model: null, suite: 'questions', help: false, questions: 'q.json', out: 'o.json', seed: null});
  assert.throws(() => parseArgs(['--suite', 'questions']), /--questions <file>/);
  assert.throws(() => parseArgs(['--suite', 'daily', '--questions', 'q.json']), /--questions <file>/);
});

test('questions CLI rejects --case without an ID before any model request', () => {
  // A dangling --case must not become an unfiltered (and potentially paid) question run.
  for (const suffix of [[], ['--help'], ['']]) {
    const result = spawnSync(process.execPath, [script, '--questions', 'q.json', '--case', ...suffix], {env: {}, encoding: 'utf8'});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--case requires a case ID/);
  }
});

test('questionCases: reads a question set, keeps one id, defaults the language; a question without text fails', () => {
  const set = {questions: [
    {id: 'B01', port: 'morro-bay', text: 'Can I go out tomorrow?', tool_plan: [{tool: 'get_best_bets', input: {}}, {tool: 'get_rules', input: {}}], reply_must: ['can-I-go first'], reply_not: ['%']},
    {id: 'ES01', port: 'morro-bay', lang: 'es', text: '¿Puedo salir mañana?'},
  ]};
  const cases = questionCases(set);
  assert.deepEqual(cases[0], {id: 'B01', text: 'Can I go out tomorrow?', port: 'morro-bay', language: 'en', planned: ['get_best_bets', 'get_rules'], reply_must: ['can-I-go first'], reply_not: ['%']});
  assert.deepEqual(cases[1], {id: 'ES01', text: '¿Puedo salir mañana?', port: 'morro-bay', language: 'es', planned: [], reply_must: [], reply_not: []});
  assert.deepEqual(questionCases(set.questions, 'ES01').map(c => c.id), ['ES01']);
  assert.throws(() => questionCases({questions: [{id: 'X'}]}), /X: needs an id and a text/);
  assert.throws(() => questionCases({}), /expected/);
});

test('judgeQuestion: a banned word in any case, length, markdown and an empty reply are flagged; reply_must is not judged', () => {
  const spec = {reply_not: ['%', 'Guaranteed'], reply_must: ['names the moon']};
  assert.deepEqual(judgeQuestion(spec, 'Go early, wind comes up after noon.'), []);
  assert.deepEqual(judgeQuestion(spec, `**Guaranteed** bite, 90% ${'x'.repeat(460)}`), ['over 480 characters (485)', 'markdown or an unresolved placeholder', 'contains "%"', 'contains "Guaranteed"']);
  assert.deepEqual(judgeQuestion(spec, 'this is guaranteed'), ['contains "Guaranteed"']);
  assert.deepEqual(judgeQuestion(spec, ''), ['no reply']);
  assert.deepEqual(judgeQuestion(spec, null), ['no reply']);
});

test('runQuestions: one web contact per question with its home port and best bets on; tools called and tokens are recorded', {skip: sqliteUnavailable || false}, async () => {
  globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
  globalThis.DEPLOYMENT = read('../deployments/production.json');
  globalThis.SHELLS = {'/': '/index.html'};
  globalThis.BUILD_ID = 'eval-test';
  const {runTurn} = await import('../server/advisor/engine.ts');
  const requests = [];
  const answer = (content, stop, usage) => new Response(JSON.stringify({id: 'm', type: 'message', role: 'assistant', model: 'test', content, stop_reason: stop, usage}), {headers: {'content-type': 'application/json'}});
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (requests.length === 1) return answer([{type: 'tool_use', id: 't1', name: 'get_rules', input: {species_key: 'lingcod'}}], 'tool_use', {input_tokens: 100, output_tokens: 10});
    return answer([{type: 'text', text: 'Lingcod are open at Morro Bay. Check the booklet before you go.'}], 'end_turn', {input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 50});
  };
  const cases = questionCases({questions: [{id: 'L01', port: 'morro-bay', text: 'Can I keep a lingcod this week?', tool_plan: [{tool: 'get_rules'}], reply_not: ['guaranteed']}]});
  const seed = `INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,bag_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES('r-example','*','california-central','lingcod','Lingcod',2,'EXAMPLE-SEEDED-ROW','Example booklet','https://example.org/booklet','2026-11-20','2026-12-20','active','test','2026-11-20T00:00:00Z');`;
  const {rows, total} = await runQuestions(cases, {runTurn, advisorDatabase, baseEnv: {ANTHROPIC_API_KEY: 'test-key'}, seed, fetchImpl, clock: () => Date.parse('2026-11-29T18:00:00Z')});
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.reply, 'Lingcod are open at Morro Bay. Check the booklet before you go.');
  assert.deepEqual(row.tools_called, ['get_rules']);
  assert.deepEqual(row.tools_planned, ['get_rules']);
  assert.deepEqual(row.problems, []);
  assert.deepEqual(total, {requests: 2, input: 300, output: 30, cache_read: 50, cache_write: 0});
  assert.ok(requests[0].tools.some(t => t.name === 'get_best_bets'), 'best bets is offered');
  assert.match(JSON.stringify(requests[0].system), /Morro Bay \(morro-bay\)/, 'the home port reaches the prompt');
  assert.match(JSON.stringify(requests[0].system), /web chat/, 'the contact is a web-chat contact');
  assert.match(JSON.stringify(requests[1].messages), /EXAMPLE-SEEDED-ROW/, 'the seeded rules row reaches the tool result');
});
