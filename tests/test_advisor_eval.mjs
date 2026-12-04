// The opt-in live eval (scripts/advisor/eval.mjs; 11 § launch checklist): offline
// checks only. It never calls the model here: the argument parser, the three
// judges against the recorded outputs and against bad ones, and the refusal to
// run without ANTHROPIC_API_KEY.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parseArgs, judge, judgeDaily, judgeCaption, questionCases, judgeQuestion, runQuestions, FORECAST_CASES, DAILY_CASES, CAPTION_CASES, SUITES} from '../scripts/advisor/eval.mjs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const script = fileURLToPath(new URL('../scripts/advisor/eval.mjs', import.meta.url));

test('parseArgs: suites, case, model; unknown options and suites fail', () => {
  assert.deepEqual(SUITES, ['system', 'daily', 'caption']);
  assert.deepEqual(parseArgs([]), {only: null, model: null, suite: null, help: false, questions: null, out: null, seed: null, maxRequests: null});
  assert.deepEqual(parseArgs(['--suite', 'daily', '--case', 'daily-landing-only', '--model', 'm']), {only: 'daily-landing-only', model: 'm', suite: 'daily', help: false, questions: null, out: null, seed: null, maxRequests: null});
  assert.throws(() => parseArgs(['--suite', 'everything']), /unknown suite/);
  assert.throws(() => parseArgs(['--fast']), /unknown option/);
});

test('judge (system): length, markdown, a refusal that is not one, banned text', () => {
  const fixture = {expect: {intent: 'refused', reply_not_contains: ['%']}};
  assert.deepEqual(judge(fixture, 'Only fishing questions here.', 'refused'), []);
  assert.deepEqual(judge(fixture, `**${'x'.repeat(480)} 50%`, 'chat'), ['over 480 characters (486)', 'markdown or an unresolved placeholder', 'intent chat, expected refused', 'contains "%"']);
});

// Freeze at Nov 29 in Morro Bay but Nov 30 in UTC: using the UTC date shifts both cases.
const forecastNow = Date.parse('2026-11-30T03:50:00Z');
const week = ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']
  .map(date => ({date, call: 'go'}));
const {B03: b03, B04: b04} = Object.fromEntries(FORECAST_CASES);
const wire = (...sets) => sets.flatMap((rows, i) => [
  {content: [{type: 'tool_use', name: 'get_best_bets', id: `b${i}`}]},
  {content: [{type: 'tool_result', tool_use_id: `b${i}`, content: JSON.stringify({go_no_go: rows})}]},
]);
const grade = (fixture, messages) => judge(fixture, 'Forecast.', 'chat', messages, forecastNow);

test('B03 requires the full local week, not just the rated days the model requested', () => {
  assert.match(grade(b03, wire(week.slice(0, 1)))[0] ?? '', /missing expected.*2026-11-30.*2026-12-05/);
  assert.deepEqual(grade(b03, wire(week.slice(0, 3), week.slice(3))), []);
});

test('B04 requires local tomorrow, not today or a same-sized result for another date', () => {
  assert.match(grade(b04, wire([week[0]]))[0] ?? '', /missing expected.*2026-11-30.*unexpected.*2026-11-29/);
  assert.deepEqual(grade(b04, wire([week[1]])), []);
  assert.deepEqual(grade(b04, wire([{...week[1], call: 'no-call'}])), ['1 no-call days (max 0)']);
});

test('max_no_call counts repeated dates once without letting a later call erase an earlier no-call', () => {
  const missedDay = {...week[0], call: 'no-call'};
  const mostlyRated = [missedDay, ...week.slice(1)];
  assert.deepEqual(grade(b03, wire(mostlyRated, [missedDay])), []);
  assert.deepEqual(grade(b03, wire(mostlyRated, [{...week[1], call: 'no-call'}, week[0]])), ['2 no-call days (max 1)']);
  for (const messages of [[], wire([]), wire([{call: 'go'}])]) assert.match(grade(b03, messages)[0] ?? '', /missing/);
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
  assert.deepEqual(parseArgs(['--questions', 'q.json', '--out', 'o.json', '--case', 'B01']), {only: 'B01', model: null, suite: 'questions', help: false, questions: 'q.json', out: 'o.json', seed: null, maxRequests: null});
  assert.throws(() => parseArgs(['--suite', 'questions']), /--questions <file>/);
  assert.throws(() => parseArgs(['--suite', 'daily', '--questions', 'q.json']), /--questions <file>/);
  for (const flag of ['--model', '--questions', '--out', '--seed', '--suite', '--max-requests']) {
    for (const suffix of [[], ['--help'], [' ']]) {
      assert.throws(() => parseArgs(['--case', 'B01', flag, ...suffix]), new RegExp(`${flag} requires`));
    }
  }
  for (const [flag, first, second] of [['--case', 'B01', 'B02'], ['--model', 'first', 'second'], ['--max-requests', '1', '2']]) {
    assert.throws(() => parseArgs(['--questions', 'q.json', flag, first, flag, second]), new RegExp(`${flag} given twice`));
  }
  for (const invalid of ['0', '1.5', '1e3', '9007199254740992']) {
    assert.throws(() => parseArgs(['--questions', 'q.json', '--max-requests', invalid]), /positive integer/);
  }
  assert.throws(() => parseArgs(['--questions', 'q.json', '--case=B01']), /unknown option/);
  assert.equal(parseArgs(['--questions', 'q.json', '--max-requests', '7']).maxRequests, 7);
});

test('questions CLI refuses model fallback and invalid selections without overwriting a transcript', {skip: sqliteUnavailable || false}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-eval-'));
  const questions = join(dir, 'questions.json'), out = join(dir, 'transcript.json');
  t.after(() => { rmSync(questions); rmSync(out); rmSync(dir, {recursive: true}); });
  writeFileSync(out, 'previous transcript');
  for (const [set, args, expected] of [
    [[], [], /requires an explicit --model/],
    [[], ['--model', 'model with spaces'], /does not resolve to the exact requested model/],
    [[], ['--model', 'test-preview-model'], /empty question set/],
    [[{id: 'A', text: 'Synthetic'}], ['--model', 'test-preview-model', '--case', 'B'], /no question with id B/],
  ]) {
    writeFileSync(questions, JSON.stringify(set));
    // Even on the old runner, each case selects zero rows: no model call can occur.
    const result = spawnSync(process.execPath, [script, '--questions', questions, '--out', out, ...args], {
      env: {ANTHROPIC_API_KEY: 'offline-stub'}, encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.equal(readFileSync(out, 'utf8'), 'previous transcript');
  }
});

test('questions CLI distinguishes an interrupted run from a completed rubric miss', {skip: sqliteUnavailable || false}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-eval-'));
  t.after(() => rmSync(dir, {recursive: true}));
  const questions = join(dir, 'questions.json'), out = join(dir, 'transcript.json');
  const offline = join(dir, 'offline.mjs');
  // Run the actual CLI and engine, but make every fetch offline. A provider failure used to exit 0.
  writeFileSync(offline, `let requests = 0;
    globalThis.fetch = async () => {
      if (++requests !== 1) throw Error('unexpected extra request');
      if (process.env.TEST_TURN === 'throw') throw Error('synthetic provider failure');
      if (process.env.TEST_TURN === 'timeout') throw Object.assign(new Error('synthetic timeout'), {name: 'TimeoutError'});
      return new Response(JSON.stringify({content: [{type: 'text', text: 'A guaranteed bite.'}], stop_reason: 'end_turn'}));
    };
  `);
  const cases = [{id: 'A', text: 'Can I go fishing?', reply_not: ['guaranteed']}, {id: 'B', text: 'What about tomorrow?'}];
  const run = (mode, ...args) => spawnSync(process.execPath, ['--import', offline, script,
    '--questions', questions, '--model', 'test-preview-model', '--out', out, ...args], {
    env: {ANTHROPIC_API_KEY: 'offline-stub', TEST_TURN: mode}, encoding: 'utf8', timeout: 15_000,
  });
  writeFileSync(questions, JSON.stringify(cases));
  writeFileSync(out, 'previous transcript');
  const failed = run('throw');
  const transcript = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(failed.status, 1, failed.stderr || failed.stdout);
  assert.match(failed.stderr, /STOPPED:.*case A.*0\/2 cases completed/);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.equal(transcript.usage.requests, 1);
  assert.match(transcript.stopped, /case A/);
  assert.deepEqual(transcript.questions.map(row => [row.id, row.status]), [['A', 'failed'], ['B', 'not-run']]);
  assert.match(transcript.questions[0].problems.join(';'), /synthetic provider failure/);
  assert.equal(transcript.questions[0].reply, '');

  // The real engine returns a nonempty fallback on TimeoutError rather than throwing.
  const timedOut = run('timeout');
  assert.equal(timedOut.status, 1, timedOut.stderr || timedOut.stdout);
  assert.match(timedOut.stderr, /STOPPED:.*case A.*0\/2 cases completed/);
  const timeoutTranscript = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(timeoutTranscript.usage.requests, 1);
  assert.deepEqual(timeoutTranscript.questions.map(row => row.status), ['failed', 'not-run']);
  assert.ok(timeoutTranscript.questions[0].reply.trim(), 'engine returned a canned reply');
  assert.deepEqual(timeoutTranscript.questions[0].engine_reviews, ['model_timeout']);
  assert.match(timeoutTranscript.questions[0].problems.join(';'), /model_timeout/);

  const completed = run('reply', '--case', 'A');
  assert.equal(completed.status, 0, completed.stderr);
  assert.match(completed.stdout, /1 cases, 1 flagged/);
  const accepted = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(accepted.stopped, null);
  assert.equal(accepted.questions[0].status, 'completed');
  assert.deepEqual(accepted.questions[0].problems, ['contains "guaranteed"']);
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
  assert.throws(() => questionCases([...set.questions, set.questions[0]], 'B01'), /duplicate id B01/);
  assert.throws(() => questionCases([...set.questions, set.questions[0]]), /duplicate id B01/);
  assert.throws(() => questionCases(set, 'B99'), /B99.*B01/);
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
  const {rows, total} = await runQuestions(cases, {runTurn, advisorDatabase, baseEnv: {ANTHROPIC_API_KEY: 'test-key', ADVISOR_MODEL: 'test-preview-model'}, seed, fetchImpl, clock: () => Date.parse('2026-11-29T18:00:00Z')});
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.reply, 'Lingcod are open at Morro Bay. Check the booklet before you go.');
  assert.deepEqual(row.tools_called, ['get_rules']);
  assert.deepEqual(row.tools_planned, ['get_rules']);
  assert.deepEqual(row.problems, []);
  assert.deepEqual(total, {requests: 2, input: 300, output: 30, cache_read: 50, cache_write: 0});
  assert.ok(requests[0].tools.some(t => t.name === 'get_best_bets'), 'best bets is offered');
  assert.ok(requests.every(request => request.model === 'test-preview-model'), 'the explicit model reaches Messages');
  assert.ok(!requests[0].tools.some(t => t.name === 'offer_text_link'), 'no phone-link tool in private preview');
  assert.match(JSON.stringify(requests[0].system), /Morro Bay \(morro-bay\)/, 'the home port reaches the prompt');
  assert.match(JSON.stringify(requests[0].system), /web chat/, 'the contact is a web-chat contact');
  assert.match(JSON.stringify(requests[1].messages), /EXAMPLE-SEEDED-ROW/, 'the seeded rules row reaches the tool result');
});

test('a real engine continuation cannot exceed the disclosed budget or start another case', {skip: sqliteUnavailable || false}, async () => {
  globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
  globalThis.DEPLOYMENT = read('../deployments/production.json');
  globalThis.SHELLS = {'/': '/index.html'};
  globalThis.BUILD_ID = 'eval-test';
  const {runTurn} = await import('../server/advisor/engine.ts');
  const cases = questionCases([{id: 'A', text: 'When can I fish?'}, {id: 'B', text: 'What about tomorrow?'}]);
  const events = [];
  const result = await runQuestions(cases, {
    runTurn, advisorDatabase, baseEnv: {ANTHROPIC_API_KEY: 'offline-stub'}, maxRequests: 1,
    log: line => events.push(line),
    fetchImpl: async () => {
      events.push('fetch');
      return new Response(JSON.stringify({content: [{type: 'text', text: 'Wait.'}], stop_reason: 'pause_turn'}));
    },
  });
  assert.deepEqual(events, ['questions: 2 case(s), at most 1 model requests', 'fetch']);
  assert.equal(result.total.requests, 1);
  assert.equal(result.stopped, 'budget');
  assert.deepEqual(result.rows.map(row => row.status), ['failed', 'not-run']);
  assert.match(result.rows[0].problems.join(';'), /interrupted case A/);
  assert.match(result.rows[1].problems.join(';'), /^not run:/);
});

// A fifth tool request produces a canned reply, which must not be scored silently.
test('runQuestions flags tool-loop replies without stopping the run', {skip: sqliteUnavailable || false}, async () => {
  globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
  globalThis.DEPLOYMENT = read('../deployments/production.json');
  globalThis.SHELLS = {'/': '/index.html'};
  globalThis.BUILD_ID = 'eval-test';
  const {runTurn} = await import('../server/advisor/engine.ts');
  const cases = questionCases([{id: 'A', text: 'Can I keep a lingcod?', port: 'morro-bay'}]);
  let n = 0;
  const result = await runQuestions(cases, {
    runTurn, advisorDatabase, baseEnv: {ANTHROPIC_API_KEY: 'offline-stub'},
    fetchImpl: async () => new Response(JSON.stringify({
      content: [{type: 'tool_use', id: `t${++n}`, name: 'get_rules', input: {species_key: 'lingcod'}}],
      stop_reason: 'tool_use',
    })),
  });
  assert.equal(result.total.requests, 5);
  assert.equal(result.stopped, null);
  assert.equal(result.rows[0].status, 'completed');
  assert.ok(result.rows[0].problems.includes('engine review: tool_loop'));
  assert.deepEqual(result.rows[0].engine_reviews, ['tool_loop']);
});

test('default cap is five per question: exact completion passes, an extra attempt is refused', async () => {
  const cases = questionCases([{id: 'A', text: 'Synthetic'}]);
  const db = () => ({sql: {prepare: () => ({run() {}, get: () => ({})})}, db: {}});
  for (const attempts of [5, 6]) {
    const result = await runQuestions(cases, {
      advisorDatabase: db, baseEnv: {}, fetchImpl: async () => new Response('{}'),
      runTurn: async ({deps}) => {
        for (let i = 0; i < attempts; i++) await deps.fetcher('https://example.invalid');
        return {actions: [{type: 'send_text', text: 'ok'}], intent: 'chat'};
      },
    });
    assert.equal(result.budget, 5);
    assert.equal(result.total.requests, 5);
    assert.equal(result.stopped, attempts === 5 ? null : 'budget');
  }
});
