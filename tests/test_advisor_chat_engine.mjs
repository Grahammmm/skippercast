import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advisorDatabase} from './_advisor_d1.mjs';
import edition from '../release/rebuild-a/server/edition.mjs';

const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const areas = edition.directory.areas;
const ports = edition.directory.ports;
globalThis.REGIONS = Object.fromEntries([...areas.map(a => a.region), 'southern-california'].map(id => [id, read(`../regions/${id}/region.json`)]));
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {};
globalThis.BUILD_ID = 'chat-engine-test';
const {chatEngine} = await import('../server/index.ts');
const {boat} = await import('../server/routes/boat.ts');
const {runTurn} = await import('../server/advisor/engine.ts');
const {chatStrings} = await import('../server/advisor/strings.ts');
const T0 = Date.parse('2026-10-03T17:00:00Z');
const CHAT = 'chat-fixture-'.padEnd(32, 'x'), ADVISOR = 'advisor-fixture-'.padEnd(32, 'y');
const defaultEnv = {CHAT_ANTHROPIC_KEY: CHAT};
const input = {question: 'How do I use a dive flag?', language: 'en'};
const say = (text = 'Use a dive flag.', usage = {input_tokens: 3, output_tokens: 5}, stop_reason = 'end_turn') =>
  ({content: [{type: 'text', text}], usage, stop_reason});
const use = (name, input) => ({type: 'tool_use', id: name, name, input});
const tools = (...content) => ({content, stop_reason: 'tool_use', usage: {input_tokens: 7, output_tokens: 2}});
const brief = request => JSON.parse(request.body.messages[0].content[0].text);
const results = request => request.body.messages.at(-1).content.map(({content, is_error}) => ({value: JSON.parse(content), is_error}));

function scripted(t) {
  const queue = [], requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    requests.push({body: JSON.parse(init.body), header: new Headers(init.headers).get('x-api-key')});
    assert.ok(queue.length, 'unexpected model call');
    const step = queue.shift(), result = typeof step === 'function' ? await step() : step;
    return result instanceof Response ? result : Response.json(result);
  });
  t.after(() => assert.equal(queue.length, 0, 'unused scripted calls'));
  return {requests, queue};
}

function rulesDb(t) {
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  const insert = sql.prepare(`INSERT INTO advisor_rules
    (id,region,jurisdiction,species_key,species_label,bag_limit,source_name,source_url,reviewed_at,review_due,status,updated_by,updated_at)
    VALUES(?,?,?,'vermilion','Vermilion rockfish',2,?,?,'2026-09-30','2099-12-31','active','fixture','2026-09-30')`);
  for (const {id, region} of areas) insert.run(id, region, REGIONS[region].jurisdiction_id, id, 'https://example.invalid/rules');
  sql.exec('PRAGMA query_only = ON');
  return db;
}

for (const language of ['en', 'es']) test(`every selected coast owns rules and strategy, but is not a harbor (${language})`, async t => {
  const {requests, queue} = scripted(t), DB = rulesDb(t);
  assert.equal(areas.length, 21);
  for (const {id, region} of areas) {
    const place = {id, region}, guessed = region === 'morro-bay' ? 'san-diego' : 'morro-bay';
    queue.push(tools(use('get_rules', {species_key: 'vermilion', region: guessed, date: '2026-10-03'}),
      use('get_strategy', {species_key: 'vermilion', region: guessed}), use('get_trips', {port: 'morro-bay'})), say());
    const out = await chatEngine.answer({env: {...defaultEnv, DB}, ...input, place, language});
    assert.equal(out.outcome, 'ok', id);
    assert.deepEqual(brief(requests.at(-2)).place, place);
    assert.equal(brief(requests.at(-2)).harbor, null);
    const [rules, strategy, trips] = results(requests.at(-1));
    assert.equal(rules.is_error, undefined);
    assert.equal(rules.value.region, region);
    assert.deepEqual(rules.value.rules.map(r => r.source_name), [id]);
    assert.equal(strategy.is_error, undefined);
    assert.equal(strategy.value.region, region);
    assert.equal(strategy.value.first_time, true);
    assert.deepEqual(trips, {value: {error: chatStrings.choose_port[language]}, is_error: true});
  }
  assert.equal(requests.length, 42);
});

test('known port keeps its harbor and rules; unknown and absent places confer no region', async t => {
  const {requests, queue} = scripted(t), DB = rulesDb(t);
  for (const place of [ports.find(p => p.id === 'morro-bay'), {id: 'area-invented', region: 'invented'},
    {id: 'area-invented', region: 'morro-bay'}, undefined]) {
    queue.push(tools(use('get_rules', {species_key: 'vermilion', region: 'san-diego'})), say());
    await chatEngine.answer({env: {...defaultEnv, DB}, ...input, place});
    const page = brief(requests.at(-2)), [rules] = results(requests.at(-1));
    if (place?.id === 'morro-bay') {
      assert.deepEqual(page.harbor, {id: 'morro-bay', name: 'Morro Bay'});
      assert.deepEqual(page.place, {id: 'morro-bay', region: 'morro-bay'});
      assert.equal(rules.value.region, 'morro-bay');
    } else {
      assert.deepEqual([page.harbor, page.place], [null, null]);
      assert.deepEqual(rules, {value: {error: chatStrings.choose_port.en}, is_error: true});
    }
  }
});

test('page trip is separate reference data; one bad field drops the whole trip', async t => {
  const {requests, queue} = scripted(t);
  const trip = {day: '2028-02-29', hour: 0, mode: 'Kayak', target: 'red-rockfish'};
  const question = 'What can I fish for tomorrow from shore in Morro Bay?';
  const reply = 'Check the current conditions.';
  const logs = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, method, (...args) => logs.push(args));
  for (const language of ['en', 'es']) {
    queue.push(say(reply));
    await chatEngine.answer({...input, env: defaultEnv, trip: {...trip, notPageData: 'extra'}, question, language});
    assert.deepEqual(brief(requests.at(-1)).trip, trip);
    assert.equal(requests.at(-1).body.messages[0].content.at(-1).text, question);
  }
  for (const bad of [{day: '2027-02-29'}, {day: undefined}, {hour: -1}, {hour: 24}, {hour: '8'}, {hour: 2.5},
    {mode: 'boat'}, {target: 'a'.repeat(41)}, {target: 'Yellowtail'}, {target: 'red-fish\n'}, {target: 'a/b'}]) {
    queue.push(say(reply));
    await chatEngine.answer({...input, env: defaultEnv, trip: {...trip, ...bad}, question});
    assert.equal(Object.hasOwn(brief(requests.at(-1)), 'trip'), false);
  }
  assert.deepEqual(logs, []);
});

test('Chat, texting and boat model gates use their own key, and Chat ignores ADVISOR_MODEL', async t => {
  const {requests, queue} = scripted(t);
  assert.equal(chatEngine.hold, 50_000);
  for (const env of [{}, {ANTHROPIC_API_KEY: ADVISOR}, {CHAT_ANTHROPIC_KEY: CHAT.slice(1)}]) {
    assert.equal(chatEngine.ready(env), false);
    const out = await chatEngine.answer({env, ...input});
    assert.deepEqual([out.outcome, out.costMicros], ['error', 0]);
  }
  assert.equal(requests.length, 0);
  const {sql, db} = advisorDatabase();
  t.after(() => sql.close());
  const time = new Date(T0).toISOString();
  sql.prepare("INSERT INTO advisor_contacts(id,channel,role,language,status,last_seen_at,created_at,updated_at) VALUES('fixture','sms','angler','en','active',?,?,?)").run(time, time, time);
  const contact = sql.prepare("SELECT * FROM advisor_contacts WHERE id='fixture'").get();
  const message = {id: 'test-inbound', contact_id: contact.id, body: input.question, channel: 'sms', direction: 'in', created_at: time};
  const onlyChat = {...defaultEnv, DB: db, TEXT_ADVISOR_ENABLED: 'true', ADVISOR_REPLIES_ENABLED: 'true'};
  t.mock.method(console, 'warn', () => {});
  assert.equal((await runTurn({env: onlyChat, contact, message, now: T0})).intent, 'unconfigured');
  const disabledBoat = await boat.request('/api/boat/lookup', {method: 'POST'}, onlyChat);
  assert.equal(disabledBoat.status, 503);
  assert.match((await disabledBoat.json()).error, /not configured/);
  assert.equal(requests.length, 0);
  for (const env of [defaultEnv, {...defaultEnv, ANTHROPIC_API_KEY: ADVISOR, ADVISOR_MODEL: 'not-the-chat-model'}]) {
    assert.equal(chatEngine.ready(env), true);
    queue.push(say());
    assert.deepEqual(await chatEngine.answer({env, ...input}), {text: 'Use a dive flag.', outcome: 'ok', costMicros: 3});
    assert.equal(requests.at(-1).header, CHAT);
    assert.equal(requests.at(-1).body.model, 'claude-haiku-5-5');
  }
});

test('meter totals every input category and applies the upper tier to aggregate input', async t => {
  const {queue, requests} = scripted(t);
  const ask = () => chatEngine.answer({env: defaultEnv, ...input});
  queue.push(say('Use a dive flag.', {input_tokens: 3, cache_creation_input_tokens: 12, cache_read_input_tokens: 11, output_tokens: 5}));
  assert.equal((await ask()).costMicros, 6);
  queue.push(tools(use('get_species', {species_key: 'vermilion'})), tools(use('get_species', {species_key: 'vermilion'})), say());
  assert.equal((await ask()).costMicros, 7);
  queue.push(say('Use a dive flag.', {input_tokens: 100_000, output_tokens: 1}));
  assert.equal((await ask()).costMicros, 12_501);
  queue.push({...tools(use('get_species', {species_key: 'vermilion'})), usage: {input_tokens: 60_000, output_tokens: 20}},
    say('Use a dive flag.', {input_tokens: 40_001, output_tokens: 40}));
  assert.equal((await ask()).costMicros, 62_651);
  assert.equal(requests.length, 7);
});

test('cache counts cannot substitute for ordinary input usage in any call', async t => {
  const {queue, requests} = scripted(t);
  const ask = () => chatEngine.answer({env: defaultEnv, ...input});
  const cached = {cache_read_input_tokens: 16, output_tokens: 4};
  const step = tools(use('get_species', {species_key: 'vermilion'}));
  for (const [steps, costMicros] of [
    [[say('Use a dive flag.', cached)], null],
    [[step, say('Use a dive flag.', cached)], null],
    [[{...step, usage: cached}, say()], null],
    [[say('Use a dive flag.', {...cached, input_tokens: 0})], 4],
  ]) {
    queue.push(...steps);
    assert.deepEqual(await ask(), {text: 'Use a dive flag.', outcome: 'ok', costMicros});
  }
  assert.equal(requests.length, 6);
});

test('danger is free, metered refusal costs money, and failed or unmetered calls are unknown', async t => {
  const {queue, requests} = scripted(t);
  const ask = extra => chatEngine.answer({env: defaultEnv, ...input, ...extra});
  const danger = await ask({question: 'We are adrift'});
  assert.deepEqual([danger.outcome, danger.costMicros], ['safety', 0]);
  assert.match(danger.text, /911/);
  assert.equal(requests.length, 0);
  const controller = new AbortController();
  for (const [steps, outcome, cost, extra] of [
    [[say('No.', {input_tokens: 10, output_tokens: 8}, 'refusal')], 'cut_off', 6],
    [[new Response(null, {status: 500})], 'error', null],
    [[() => { throw Error('offline mock failure'); }], 'error', null],
    [[{...say(), usage: undefined}], 'ok', null],
    [[say('Use a dive flag.', {output_tokens: 5})], 'ok', null],
    [[tools(use('get_species', {species_key: 'vermilion'})), {...say(), usage: undefined}], 'ok', null],
    [[() => { controller.abort(new DOMException('Timed out', 'TimeoutError')); return new Promise(() => {}); }], 'budget', null, {signal: controller.signal}],
  ]) {
    queue.push(...steps);
    const out = await ask(extra);
    assert.deepEqual([out.outcome, out.costMicros], [outcome, cost]);
  }
  const preAborted = await ask({signal: controller.signal});
  assert.deepEqual([preAborted.outcome, preAborted.costMicros], ['budget', 0]);
  assert.equal(requests.length, 8);
});
