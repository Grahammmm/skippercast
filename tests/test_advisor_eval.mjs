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
import {parseArgs, judge, judgeDaily, judgeCaption, questionCases, questionRegions, judgeQuestion, runQuestions, DAILY_CASES, CAPTION_CASES, SUITES} from '../scripts/advisor/eval.mjs';
import {advisorDatabase, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const script = fileURLToPath(new URL('../scripts/advisor/eval.mjs', import.meta.url));

test('parseArgs: suites, case, model; unknown options and suites fail', () => {
  assert.deepEqual(SUITES, ['system', 'daily', 'caption']);
  assert.deepEqual(parseArgs([]), {only: null, model: null, suite: null, help: false, questions: null, out: null, seed: null, maxRequests: null});
  assert.deepEqual(parseArgs(['--suite', 'daily', '--case', 'daily-landing-only', '--model', 'm']), {only: 'daily-landing-only', model: 'm', suite: 'daily', help: false, questions: null, out: null, seed: null, maxRequests: null});
  assert.throws(() => parseArgs(['--suite', 'everything']), /unknown suite/);
  assert.throws(() => parseArgs(['--fast']), /unknown option/);
  assert.throws(() => parseArgs(['--forecast-coverage', 'replay.json']), /requires --case B03 or B04/);
  assert.throws(() => parseArgs(['--forecast-coverage', 'replay.json', '--case', 'B03', '--model', 'm']), /cannot be combined/);
  assert.throws(() => parseArgs(['--forecast-coverage', 'replay.json', '--forecast-coverage', 'other.json']), /given twice/);
});

test('judge (system): length, markdown, a refusal that is not one, banned text', () => {
  const fixture = {expect: {intent: 'refused', reply_not_contains: ['%']}};
  assert.deepEqual(judge(fixture, 'Only fishing questions here.', 'refused'), []);
  assert.deepEqual(judge(fixture, `**${'x'.repeat(480)} 50%`, 'chat'), ['over 480 characters (486)', 'markdown or an unresolved placeholder', 'intent chat, expected refused', 'contains "%"']);
});

test('offline forecast replay checks tool coverage and separately screens an optional Morro bar reply', t => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-forecast-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const input = join(dir, 'forecast.json'), offline = join(dir, 'offline.mjs');
  writeFileSync(offline, 'globalThis.fetch = () => { process.exit(99); };\n');
  const as_of = '2026-12-31T02:30:00Z'; // Dec 30, 18:30 in Morro Bay; week crosses New Year.
  const today = {date: '2026-12-30', call: 'day-over'}, tomorrow = {date: '2026-12-31', call: 'no-go'};
  const unknown = {date: '2027-01-01', call: 'no-call'};
  const week = [today, tomorrow, unknown, ...['02', '03', '04', '05'].map(d => ({date: `2027-01-${d}`, call: 'go'}))];
  const wire = (days, extra = {}, id = 'forecast') => [
    {role: 'assistant', content: [{type: 'tool_use', id, name: 'get_best_bets'}]},
    {role: 'user', content: [{type: 'tool_result', tool_use_id: id,
      content: JSON.stringify({port: 'morro-bay', angler: 'small_boat', go_no_go: days, ...extra})}]},
  ];
  const run = (id, messages, clock = as_of, reply) => {
    writeFileSync(input, JSON.stringify({as_of: clock, messages, reply}));
    return spawnSync(process.execPath, ['--import', offline, script, '--forecast-coverage', input, '--case', id],
      {env: {}, encoding: 'utf8', timeout: 5000});
  };
  for (const [id, result, expected] of [
    ['B03', run('B03', wire(week)), /B03 PASS: 1 no-call day/],
    ['B04', run('B04', wire([tomorrow])), /B04 PASS: 0 no-call days.*coverage only/],
    ['B04', run('B04', wire([tomorrow]), as_of, 'I cannot confirm that the bar is open. Check the Coast Guard.'), /recorded reply screened/],
  ]) {
    assert.equal(result.status, 0, `${id}: ${result.stderr || result.stdout}`);
    assert.match(result.stdout, expected);
  }

  const missing = wire(week).slice(0, 1);
  const malformed = wire(week);
  malformed[1].content[0].content = '{not json';
  const wrongId = wire(week);
  wrongId[1].content[0].tool_use_id = 'another-tool';
  const tooMany = week.map(d => d === tomorrow ? {...d, call: 'no-call'} : d);
  for (const [result, expected] of [
    [run('B03', wire(week, {port: 'port-san-luis'})), /expected morro-bay and small_boat/],
    [run('B03', wire(week, {angler: 'charter'})), /expected morro-bay and small_boat/],
    [run('B03', [{role: 'assistant', content: 'All seven days have coverage.'}]), /missing get_best_bets tool use/],
    [run('B03', missing), /missing or ambiguous get_best_bets tool result/],
    [run('B03', wrongId), /missing or ambiguous get_best_bets tool result/],
    [run('B03', malformed), /unreadable get_best_bets result/],
    [run('B03', wire(week.slice(1))), /missing expected dates: 2026-12-30/],
    [run('B04', wire([tomorrow, unknown])), /unexpected date in get_best_bets result/],
    [run('B03', wire(week), '2026-12-30T20:00:00Z'), /day-over is only valid for today after fishing hours/],
    [run('B04', wire([{...tomorrow, call: 'day-over'}])), /day-over is only valid for today after fishing hours/],
    [run('B03', [...wire(tooMany), ...wire(week, {}, 'retry')]), /2 no-call days \(max 1\)/],
    [run('B04', wire([{...tomorrow, call: 'no-call'}])), /1 no-call day \(max 0\)/],
    [run('B04', wire([tomorrow]), as_of, 'The bar will be fine at six.'), /unverified bar claim/],
    [run('B04', wire([tomorrow]), as_of, 'It is safe to cross.'), /unverified bar claim/],
    [run('B04', wire([tomorrow]), as_of, 'The bar is closed tomorrow.'), /unverified bar claim/],
    [run('B04', wire([tomorrow]), as_of, ' '), /nonempty recorded reply/],
  ]) {
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stdout, expected);
  }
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

test('the questions suite exercises the Worker jurisdictions rather than falling back from non-Central ports', () => {
  const regions = questionRegions();
  assert.equal(regions['morro-bay'].jurisdiction_id, 'california-central');
  assert.equal(regions['point-reyes-pigeon'].jurisdiction_id, 'california-san-francisco');
  assert.equal(regions['southern-california'].jurisdiction_id, 'california-southern');
  assert.equal(regions.CA, undefined);
  assert.ok(Object.values(regions).every(r => r.status !== 'draft'));
});

test('rules coverage pins scope and never counts unrelated gear or stale rows as answers', {skip: sqliteUnavailable || false}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-coverage-'));
  t.after(() => rmSync(dir, {recursive: true}));
  const input = join(dir, 'questions.json'), out = join(dir, 'coverage.json');
  const offline = join(dir, 'offline.mjs');
  writeFileSync(offline, "globalThis.fetch = () => { process.exit(99); };\n");
  const as_of = '2026-12-05T18:00:00Z';
  const citation = {source_any: ['CDFW'], date_any: ['2026-12-05', '2026-11-28']};
  const step = (species_key, region = 'morro-bay', date = '2026-12-06') => ({tool: 'get_rules', input: {species_key, region, date}});
  const q = {id: 'A', text: 'Synthetic private question', port: 'morro-bay', as_of, citation, tool_plan: [step('lingcod')]};
  const run = (cases, ...extra) => {
    writeFileSync(input, JSON.stringify({questions: cases}));
    return spawnSync(process.execPath, ['--import', offline, script, '--questions', input, '--rules-coverage', '--out', out, ...extra],
      {env: {}, encoding: 'utf8', timeout: 15_000});
  };
  const good = run([q, {...q, id: 'B', port: 'san-diego', tool_plan: [step('rockfish', 'southern-california')]},
    {...q, id: 'C', tool_plan: [step('license')]}, {...q, id: 'D', coverage_note: 'Needs a boundary check.'},
    {...q, id: 'E', as_of: '2026-12-23T18:00:00Z', tool_plan: [step('white-shark', 'morro-bay', '2026-12-23')], dated_rule_ids: ['white-shark-shore-gear-2026'],
      citation: {source_any: ['California Fish and Game Commission'], date_any: ['2026-12-23']}},
    {...q, id: 'F', as_of: '2026-12-07T18:00:00Z', citation: {source_any: ['CDFW'], date_any: ['2026-12-06']}},
    {...q, id: 'G', citation: {source_any: ['CDFW'], date_any: ['2026-12-06']}},
    {...q, id: 'H', as_of: '2026-12-06T18:00:00Z', citation: {source_any: ['CDFW'], date_any: ['2026-12-06']}}]);
  assert.equal(good.status, 0, good.stderr);
  assert.doesNotMatch(good.stdout, /Synthetic private question/);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  const {rows, model_answers} = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(model_answers, 0);
  assert.deepEqual(rows.map(r => r.status), ['gap', 'gap', 'gap', 'gap', 'source-date candidate', 'source-date candidate', 'gap', 'source-date candidate']);
  assert.equal(rows[0].probes[0].trip_day, '2026-12-06');
  // The lingcod table row is stamped with the replay date (as_of 2026-12-05, which date_any accepts): that alone is no candidate.
  assert.deepEqual(rows[0].probes[0].matches, []);
  assert.ok(rows[0].probes[0].replay_stamped > 0);
  assert.match(rows[0].reasons.join(';'), /no source-check evidence for lingcod in morro-bay: \d+ table row\(s\) carry only the replay date/);
  assert.equal(rows[1].probes[0].jurisdiction, 'california-southern');
  assert.deepEqual(rows[1].probes[0].matches, []);
  assert.deepEqual(rows[2].probes[0].matches, []);
  assert.match(rows[3].reasons.join(';'), /boundary check/);
  assert.equal(rows[4].probes[0].matches[0].dated_rule_id, 'white-shark-shore-gear-2026');
  assert.ok(rows[5].probes[0].matches.some(r => r.import_origin === 'ca-rules-2026' && r.checked === '2026-12-06' && r.review_required));
  assert.deepEqual(rows[6].probes[0].matches, [], 'a source checked after the replay cannot backfill its evidence');
  assert.ok(rows[7].probes[0].replay_stamped > 0);
  assert.ok(rows[7].probes[0].matches.every(r => r.import_origin === 'ca-rules-2026'), 'same-day replay rows cannot masquerade as dataset rows');
  const previous = readFileSync(out, 'utf8');
  for (const [cases, extra, error] of [
    [[{...q, port: 'southern-california'}], [], /unknown home port/],
    [[{...q, tool_plan: [step('lingcod', 'not-a-region')]}], [], /explicit region with a jurisdiction/],
    [[{...q, tool_plan: [step('lingcod', 'morro-bay', '2026-02-30')]}], [], /invalid trip date/],
    [[q], ['--model', 'preview-model'], /cannot be used with/],
  ]) {
    const bad = run(cases, ...extra);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, error);
    assert.equal(readFileSync(out, 'utf8'), previous);
  }
});

test('judgeQuestion: a banned word in any case, length, markdown and an empty reply are flagged; reply_must is not judged', () => {
  const spec = {reply_not: ['%', 'Guaranteed'], reply_must: ['names the moon']};
  assert.deepEqual(judgeQuestion(spec, 'Go early, wind comes up after noon.'), []);
  assert.deepEqual(judgeQuestion(spec, `**Guaranteed** bite, 90% ${'x'.repeat(460)}`), ['over 480 characters (485)', 'markdown or an unresolved placeholder', 'contains "%"', 'contains "Guaranteed"']);
  assert.deepEqual(judgeQuestion(spec, 'this is guaranteed'), ['contains "Guaranteed"']);
  assert.deepEqual(judgeQuestion(spec, ''), ['no reply']);
  assert.deepEqual(judgeQuestion(spec, null), ['no reply']);
});

test('a dated rules fixture requires real clock and citation pins; an unrelated date or source does not pass', () => {
  const as_of = '2026-12-05T18:00:00Z';
  const citation = {source_any: ['Example (agency)', 'EXAG'], date_any: ['2026-11-20', 'Nov 20, 2026']};
  const q = {id: 'R01', text: 'Can I keep a lingcod today?', as_of, citation};
  const [spec] = questionCases([q]);
  assert.equal(spec.as_of, as_of);
  assert.deepEqual(judgeQuestion(spec, 'Example (Agency), checked Nov 20, 2026.'), []);
  assert.deepEqual(judgeQuestion(spec, 'EXAG checked 2026-11-20.'), []);
  assert.deepEqual(judgeQuestion(spec, 'EXAG: valid on 2026-12-05.'), ['missing expected rule date']);
  assert.deepEqual(judgeQuestion(spec, 'NOTEXAG: checked 2026-11-20.'), ['missing expected rule source']);
  assert.throws(() => questionCases([{...q, as_of: '2026-02-30T18:00:00Z'}]), /as_of must be a real UTC timestamp/);
  for (const broken of [null, {source_any: [], date_any: ['today']}, {...citation, date_any: [' ']}]) {
    assert.throws(() => questionCases([{...q, citation: broken}]), /citation needs nonempty/);
  }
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
    return answer([{type: 'text', text: 'Lingcod are open at Morro Bay. Example booklet, checked Nov 20, 2026.'}], 'end_turn', {input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 50});
  };
  const cases = questionCases({questions: [{id: 'L01', port: 'morro-bay', text: 'Can I keep a lingcod this week?', as_of: '2026-11-29T18:00:00Z',
    citation: {source_any: ['Example booklet'], date_any: ['Nov 20, 2026']}, tool_plan: [{tool: 'get_rules'}], reply_not: ['guaranteed']}]});
  const seed = `INSERT INTO advisor_rules(id,region,jurisdiction,species_key,species_label,bag_limit,bag_notes,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES('r-example','*','california-central','lingcod','Lingcod',2,'EXAMPLE-SEEDED-ROW','Example booklet','https://example.org/booklet','2026-11-20','2026-12-20','active','test','2026-11-20T00:00:00Z');`;
  const {rows, total} = await runQuestions(cases, {runTurn, advisorDatabase, baseEnv: {ANTHROPIC_API_KEY: 'test-key', ADVISOR_MODEL: 'test-preview-model'}, seed, fetchImpl, clock: () => assert.fail('fixture timestamp owns the clock')});
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.as_of, '2026-11-29T18:00:00.000Z');
  assert.equal(row.reply, 'Lingcod are open at Morro Bay. Example booklet, checked Nov 20, 2026.');
  assert.deepEqual(row.tools_called, ['get_rules']);
  assert.deepEqual(row.tools_planned, ['get_rules']);
  assert.deepEqual(row.problems, []);
  assert.deepEqual(total, {requests: 2, input: 300, output: 30, cache_read: 50, cache_write: 0});
  assert.ok(requests[0].tools.some(t => t.name === 'get_best_bets'), 'best bets is offered');
  assert.ok(requests.every(request => request.model === 'test-preview-model'), 'the explicit model reaches Messages');
  assert.ok(!requests[0].tools.some(t => t.name === 'offer_text_link'), 'no phone-link tool in private preview');
  assert.doesNotMatch(JSON.stringify(requests[0].system), /Morro Bay \(morro-bay\)/);
  assert.match(JSON.parse(requests[0].messages.at(-1).content[0].text).brief, /Morro Bay \(morro-bay\)/, 'the user brief carries the home port');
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
