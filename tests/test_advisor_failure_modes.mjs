// AGE-6621 (duet #349): how texting behaves when something fails. test_advisor_launch_pack.mjs checks the launch rules on
// a good day; this file breaks one thing at a time (the provider, the queue, the model, the database, the order and
// timing of messages) and checks what the person gets. Signed Twilio webhooks reach the real route, the real engine and
// consumer answer, and the real Twilio adapter sends to a fake api.twilio.com. Offline: no provider, no model, no cost.
// Each test names the line of docs/plans/text-advisor/ that asks for the behaviour. Numbers are the fictional 555 series.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {advisorDatabase, fakeBucket, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../server/index.ts');
const {consumeAdvisor, consumeAdvisorDeadLetters, ADVISOR_QUEUE_NAME, ADVISOR_DLQ_NAME} = await import('../server/advisor/consumer.ts');
const {engineHandler} = await import('../server/advisor/engine.ts');
const {createTwilio} = await import('../server/advisor/channels/twilio.ts');
const {flowKey} = await import('../server/advisor/intake/skippers.ts');
const {t} = await import('../server/advisor/strings.ts');
const {ADVISOR_QUEUES} = await import('../scripts/wrangler_config.mjs');

const dbTest = (name, fn) => test(name, {skip: sqliteUnavailable || false}, fn);
const KEY = Buffer.alloc(32, 7).toString('base64'), TOKEN = 'tok_' + 'a'.repeat(40);
const SID = 'AC' + '0123456789abcdef'.repeat(2), AUTH = 'twilio-auth-token-0123456789abcdef';
const T0 = Date.parse('2026-10-05T17:00:00Z'), MINUTE = 60000;
const PHONE = '+15555550101', OURS = '+15555550100';
const INBOUND = `/api/advisor/inbound/twilio/${TOKEN}`, STATUS = `/api/advisor/inbound/twilio-status/${TOKEN}`;
const MAX_ATTEMPTS = ADVISOR_QUEUES.consumers[0].max_retries + 1;
const iso = ms => new Date(ms).toISOString();
const sid = n => 'SM' + String(n).padStart(32, '0');
const ASSETS = {fetch: async () => new Response('', {status: 299})};
const quiet = async fn => { const saved = {log: console.log, warn: console.warn, error: console.error}; console.log = console.warn = console.error = () => {}; try { return await fn(); } finally { Object.assign(console, saved); } };
const reply = (status, body) => new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}});
const answer = text => reply(200, {model: 'test', stop_reason: 'end_turn', content: [{type: 'text', text}], usage: {input_tokens: 1, output_tokens: 1}});
const QUESTION = 'what knot holds best for a shrimp fly?';   // no canned answer: it needs the model

/** Twilio's documented signature: base64(HMAC-SHA1(token, url + sorted key+value)). */
const sign = (path, params, token = AUTH) => createHmac('sha1', token)
  .update(`https://skippercast.com${path}` + Object.keys(params).sort().map(k => k + params[k]).join('')).digest('base64');

/**
 * One phone on Twilio, one Worker. text() posts a signed webhook and leaves the message in the queue; run() hands one
 * queue message to the consumer and says whether it was acked or retried; say() does both. `twilio(form)` and
 * `model(init)` may be replaced to fail. `handset` is what Twilio accepted, `tries` every request to it.
 */
function line(vars = {}) {
  const {sql, db} = advisorDatabase(), queue = [], handset = [], tries = [];
  let accepted = 0;
  const l = {sql, db, queue, handset, tries, now: T0, broken: null, asked: 0, twilio: null, model: async () => answer('An improved clinch knot.')};
  const fetcher = async (_url, init) => {
    const form = new URLSearchParams(init.body);
    tries.push(form.get('Body'));
    const custom = await l.twilio?.(form);
    if (custom) return custom;
    handset.push(form.get('Body'));
    return reply(201, {sid: sid(9000 + ++accepted), status: 'queued', error_code: null});
  };
  // The database, failing any statement that `broken` matches.
  const flaky = {prepare(q) { if (l.broken?.test(q)) throw Error('D1_ERROR: storage timeout'); return db.prepare(q); }, batch: q => db.batch(q)};
  const twilio = createTwilio({fetcher});
  const env = {ASSETS, TEXT_ADVISOR_ENABLED: 'true', ADVISOR_CHANNEL: 'twilio', DB: flaky, ADVISOR_PHONE_KEY: KEY, ADVISOR_WEBHOOK_TOKEN: TOKEN, ADVISOR_NUMBER: OURS,
    TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: AUTH, TWILIO_FROM: OURS, ANTHROPIC_API_KEY: 'test-key', ADVISOR_MEDIA: fakeBucket(), ADVISOR_QUEUE: {async send(b) { queue.push(b.message_id); }}, ...vars};
  const deps = {channelFor: () => twilio, sleep: async () => {}, now: () => l.now, handler: engineHandler,
    engine: {clock: () => l.now, sleep: async () => {}, fetcher: async (_url, init) => { l.asked++; return l.model(init); }}};
  let n = 0;
  l.env = env;
  l.params = (body, id = sid(++n)) => ({MessageSid: id, SmsSid: id, AccountSid: SID, From: PHONE, To: OURS, Body: body, NumMedia: '0'});
  l.post = (params, {path = INBOUND, signature = sign(path, params)} = {}) => quiet(() => worker.fetch(new Request(`https://skippercast.com${path}`, {method: 'POST', body: new URLSearchParams(params),
    headers: {'cf-connecting-ip': '203.0.113.9', ...(signature === null ? {} : {'X-Twilio-Signature': signature})}}), env));
  l.text = async (body, id) => {
    l.now += MINUTE;
    assert.equal((await l.post(l.params(body, id))).status, 200);
    const queued = queue.at(-1);
    sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(l.now), queued);   // the webhook stamps the real clock
    return queued;
  };
  l.run = async (id, attempts = 1, over = {}) => {
    let outcome = null;
    await quiet(() => consumeAdvisor({queue: ADVISOR_QUEUE_NAME, messages: [{id, body: {message_id: id}, attempts, ack() { outcome = 'ack'; }, retry() { outcome = 'retry'; }}], ackAll() {}, retryAll() {}}, env, {...deps, ...over}));
    return outcome;
  };
  l.dead = id => quiet(() => consumeAdvisorDeadLetters({queue: ADVISOR_DLQ_NAME, messages: [{id, body: {message_id: id}, attempts: 1, ack() {}, retry() {}}], ackAll() {}, retryAll() {}}, env, deps));
  l.say = async body => { const from = handset.length; await l.run(await l.text(body)); return handset.slice(from); };
  /** Someone who has texted before, so no welcome is mixed into what a test looks at. */
  l.known = async () => { await l.say('HELP'); handset.length = tries.length = queue.length = 0; };
  l.contact = () => sql.prepare('SELECT * FROM advisor_contacts').get();
  l.row = id => sql.prepare('SELECT * FROM advisor_messages WHERE id=?').get(id);
  l.out = id => sql.prepare("SELECT status,error,body,provider_id FROM advisor_messages WHERE direction='out' AND in_reply_to=? ORDER BY rowid").all(id).map(r => ({...r}));
  return l;
}
const gate = () => { let open; const wait = new Promise(resolve => { open = resolve; }); return {wait, open}; };

const LONG = 'A sentence about rigs. '.repeat(55);   // three SMS parts
const says = (...actions) => async () => ({intent: 'test', actions});
/** The part number a text carries: "(2/3) ..." is 2; the first part has no number. */
const parts = texts => texts.map(body => Number(/^\((\d)\/3\)/.exec(body)?.[1] ?? 1));

// ---- webhooks -----------------------------------------------------------------------------

// 01 § request flow, step 1: Twilio is verified by X-Twilio-Signature over the public URL and sorted form params; a failed check answers 401.
dbTest('a webhook whose signature is missing, wrong, or made for another request is refused and stores nothing', async () => {
  const l = line(), params = l.params('STOP'), genuine = sign(INBOUND, params);
  const cases = {
    missing: [params, null], empty: [params, ''], garbage: [params, 'AAAA'], 'another auth token': [params, sign(INBOUND, params, 'other')],
    'made for the status URL': [params, sign(STATUS, params)], 'text changed': [{...params, Body: 'START'}, genuine], 'sender changed': [{...params, From: '+15555550102'}, genuine],
    'message id changed': [{...params, MessageSid: sid(77)}, genuine], 'field added': [{...params, OptOutType: 'STOP'}, genuine],
  };
  for (const [name, [body, signature]] of Object.entries(cases)) assert.equal((await l.post(body, {signature})).status, 401, name);
  const foreign = {...params, AccountSid: 'AC' + 'f'.repeat(32)};
  assert.equal((await l.post(foreign)).status, 401, 'signed, but for another account');
  for (const table of ['advisor_messages', 'advisor_contacts']) assert.equal(l.sql.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0, table);
  assert.deepEqual(l.queue, []);
});

// 01 § request flow, step 2: provider_id is unique per channel; a second delivery answers 200 and does nothing.
dbTest('a genuine webhook replayed after the answer, and again after STOP, changes nothing and texts nothing', async () => {
  const l = line();
  await l.known();
  const start = l.params('START'), stop = l.params('STOP');
  for (const params of [start, stop]) { assert.equal((await l.post(params)).status, 200); await l.run(l.queue.at(-1)); }
  assert.equal(l.contact().status, 'stopped');
  const texts = l.handset.length, queued = l.queue.length;
  for (const params of [start, stop, start]) assert.equal((await l.post(params)).status, 200);
  assert.deepEqual([l.queue.length, l.handset.length, l.contact().status], [queued, texts, 'stopped'], 'a replayed START does not undo STOP');
});

// 04 § Stage 1: DELETE runs forget only when the previous message was answered with the forget prompt.
dbTest('DELETE handled before the FORGET ME it answers erases nothing', async () => {
  const l = line();
  await l.known();
  const {id} = l.contact(), ask = await l.text('forget me'), confirm = await l.text('DELETE');
  await l.run(confirm);
  assert.ok(!l.handset.includes(t('en', 'forget_done')));
  await l.run(ask);
  assert.equal(l.handset.at(-1), t('en', 'forget_ask'));
  assert.equal(l.contact().id, id);
});

// 03 § Twilio adapter, "Retries": sent/delivered map to sent, undelivered/failed to failed.
dbTest('status callbacks that repeat or arrive in the wrong order never turn a failed text back into a sent one', async () => {
  const l = line();
  await l.known();
  const question = await l.text(QUESTION);
  await l.run(question);
  const [{provider_id: id}] = l.out(question);
  const callback = status => l.post({MessageSid: id, MessageStatus: status, AccountSid: SID, ...(status === 'undelivered' ? {ErrorCode: '30003'} : {})}, {path: STATUS});
  for (const status of ['delivered', 'sent', 'queued']) { assert.equal((await callback(status)).status, 204); assert.equal(l.out(question)[0].status, 'sent', status); }
  for (const status of ['undelivered', 'undelivered', 'delivered', 'sent']) {
    assert.equal((await callback(status)).status, 204);
    assert.deepEqual([l.out(question)[0].status, l.out(question)[0].error], ['failed', 'twilio-30003'], status);
  }
  assert.equal(l.handset.length, 1, 'a callback never sends');
});

// ---- the provider fails ---------------------------------------------------------------------

// 03 § Twilio adapter, "Retries": no retry on any HTTP status; a timeout or a 5xx is unknown, a 4xx (429 too) failed.
// 01 § Idempotency: a send that may have been accepted is never sent again blindly.
dbTest('Twilio answers 429, 503 or not at all: one request, the row says why, and a redelivery resends only the refused one', async () => {
  const refuse = {
    429: [async () => reply(429, {code: 20429, status: 429}), 'failed', 'twilio-20429', 2],
    503: [async () => reply(503, {code: 20500, status: 503}), 'unknown', 'http-503', 1],
    timeout: [async () => { throw Object.assign(Error('timed out'), {name: 'TimeoutError'}); }, 'unknown', 'timeout', 1],
  };
  for (const [name, [twilio, status, error, afterRedelivery]] of Object.entries(refuse)) {
    const l = line();
    await l.known();
    l.twilio = twilio;
    const question = await l.text(QUESTION);
    assert.equal(await l.run(question), 'ack', name);
    assert.equal(l.tries.length, 1, `${name}: one request`);
    assert.deepEqual(l.out(question).map(r => [r.status, r.error]), [[status, error]], name);
    l.twilio = null;
    l.sql.prepare("UPDATE advisor_messages SET status='queued' WHERE id=?").run(question);   // the ack was lost
    await l.run(question, 2);
    assert.equal(l.tries.length, afterRedelivery, `${name}: after a redelivery`);
  }
});

// 03 § Message splitting: chunks go in order, one row each. 01 § request flow, step 6: a retry never resends a message already sent.
dbTest('a long reply that loses its middle part: the other parts go once, in order, and a redelivery sends only a refused part', async () => {
  for (const [status, resent] of [[429, [2]], [503, []]]) {
    const l = line();
    await l.known();
    l.twilio = async () => l.tries.length === 2 ? reply(status, {code: 20001, status}) : null;
    const question = await l.text(QUESTION), handler = says({type: 'send_text', text: LONG});
    await l.run(question, 1, {handler});
    assert.deepEqual(parts(l.tries), [1, 2, 3], `${status}: order`);
    assert.deepEqual(parts(l.handset), [1, 3], `${status}: delivered`);
    assert.deepEqual(l.out(question).map(r => r.status), ['sent', status === 429 ? 'failed' : 'unknown', 'sent']);
    l.sql.prepare("UPDATE advisor_messages SET status='queued' WHERE id=?").run(question);
    await l.run(question, 2, {handler});
    assert.deepEqual(parts(l.tries.slice(3)), resent, `${status}: redelivery`);
  }
});

// 03 § Twilio adapter, "Media URLs": private media fails with media-not-public, never as an MMS Twilio cannot fetch.
dbTest('a picture that cannot go does not take the words with it', async () => {
  const l = line();
  await l.known();
  const add = (id, state) => l.sql.prepare("INSERT INTO advisor_media(id,contact_id,kind,mime,bytes,r2_key,sha256,publish_state,created_at) VALUES(?,?,'image','image/jpeg',10,?,'s',?,?)").run(id, l.contact().id, `advisor/media/x/${id}.jpg`, state, iso(T0));
  add('hidden', 'private'); add('shown', 'approved');
  l.twilio = async form => form.has('MediaUrl') ? reply(400, {code: 12300, status: 400}) : null;
  const question = await l.text(QUESTION);
  await l.run(question, 1, {handler: says(...['hidden', 'shown'].map(id => ({type: 'send_media', r2Key: `advisor/media/x/${id}.jpg`, caption: 'Look'})), {type: 'send_text', text: 'The words.'})});
  assert.deepEqual(l.out(question).map(r => [r.status, r.error]), [['failed', 'media-not-public'], ['failed', 'twilio-12300'], ['sent', null]]);
  assert.deepEqual(l.handset, ['The words.']);
  assert.equal(l.tries.length, 2, 'the private picture never reached Twilio');
});

// ---- the queue and the model fail -------------------------------------------------------------

// 04 § As built: 429 and 529 are retried once, any other HTTP error throws so the consumer retries the message.
// 01 § Idempotency: the dead-letter consumer sends one apology.
dbTest('a model that keeps failing: every delivery is retried, nothing is sent, then the dead letter apologises once', async () => {
  for (const [status, calls] of [[500, 1], [529, 2]]) {
    const l = line();
    await l.known();
    l.model = async () => reply(status, {type: 'error'});
    const question = await l.text(QUESTION);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) assert.equal(await l.run(question, attempt), 'retry', `${status}, attempt ${attempt}`);
    assert.equal(l.asked, MAX_ATTEMPTS * calls);
    assert.deepEqual(l.handset, []);
    await l.dead(question); await l.dead(question);
    assert.deepEqual(l.handset, [t('en', 'apology')]);
    assert.equal(l.row(question).status, 'failed');
    assert.equal(await l.run(question, 1), 'ack', 'a stray copy is dropped');
    assert.equal(l.handset.length, 1);
  }
});

// 04 § As built: a spent time budget ends the turn with "Let me check on that and get back to you." and a model_timeout review.
dbTest('a model that times out is answered once, with a review for a person, and not asked again', async () => {
  const l = line();
  await l.known();
  l.model = async () => { throw Object.assign(Error('timed out'), {name: 'TimeoutError'}); };
  const question = await l.text(QUESTION);
  assert.equal(await l.run(question), 'ack');
  assert.deepEqual(l.handset, [t('en', 'tool_loop')]);
  assert.equal(l.asked, 1);
  assert.deepEqual({...l.sql.prepare('SELECT ref_id,reason,status FROM advisor_reviews').get()}, {ref_id: question, reason: 'model_timeout', status: 'open'});
});

// 01 § request flow, "Budget": past 45 s the person gets "Still working on that" and the message is retried once.
dbTest('an answer that arrives after the hard stop is dropped; the retry sends one', async () => {
  const l = line(), slow = gate();
  await l.known();
  l.model = async () => { await slow.wait; return answer('Too late.'); };
  const question = await l.text(QUESTION);
  assert.equal(await l.run(question, 1, {turnTimeoutMs: 5}), 'retry');
  assert.deepEqual(l.handset, [t('en', 'still_working')]);
  slow.open(); await new Promise(setImmediate);
  l.model = async () => answer('An improved clinch knot.');
  assert.equal(await l.run(question, 2), 'ack');
  assert.deepEqual(l.handset, [t('en', 'still_working'), 'An improved clinch knot.']);
});

// ---- STOP and the caps ------------------------------------------------------------------------

// 02 § STOP: status stopped, no outbound of any kind.
dbTest('a question still waiting in the queue when STOP is handled is never answered, nor apologised for', async () => {
  const l = line();
  await l.known();
  const question = await l.text(QUESTION), failing = await l.text(QUESTION), stop = await l.text('STOP');
  await l.run(stop);
  const texts = l.handset.length;
  assert.equal(await l.run(question, 2), 'ack');
  await l.dead(failing);
  assert.equal(l.asked, 0, 'no model call');
  assert.equal(l.handset.length, texts);
});

// 02 § STOP: the queue does not keep order, so an older text can be handled while the STOP still waits.
dbTest('a STOP that is stored but not handled yet already holds back every other text, unless a START followed it', async () => {
  for (const [older, stop] of [['START', 'STOP'], ['HELP', 'STOP'], [QUESTION, 'STOP'], ['START', 'please stop texting me']]) {
    const l = line();
    await l.known();
    const first = await l.text(older), waiting = await l.text(stop);
    assert.equal(l.contact().status, 'active');
    assert.equal(await l.run(first), 'ack', older);
    assert.deepEqual([l.handset, l.out(first).at(-1).error], [[], 'stop-waiting'], `${older}, then ${stop}`);
    await l.run(waiting);
    assert.equal(l.contact().status, 'stopped');
    // Twilio confirms its own word; ours is the last text for the others.
    assert.deepEqual(l.handset, stop === 'STOP' ? [] : [t('en', 'stop_done')]);
    assert.deepEqual(await l.say('START'), [t('en', 'welcome')], 'a later START works as before');
  }
  // A STOP whose queue entry was lost does not silence someone who came back, and other waiting texts hold nothing back.
  const l = line();
  await l.known();
  await l.text('STOP');
  assert.deepEqual(await l.say('START'), [t('en', 'welcome')]);
  await l.text(QUESTION);
  assert.deepEqual(await l.say('HELP'), [t('en', 'help')]);
});

// AGE-6621: a text that gets no turn is never handled later, so the opt-out in it has to be saved on the way out.
dbTest('an opt-out that never gets a turn is saved: every try failed, the advisor switched off, or the private preview switched on', async () => {
  for (const body of ['STOP', 'please stop texting me']) {
    const l = line();
    await l.known();
    const stop = await l.text(body);
    l.broken = /^UPDATE advisor_contacts SET status='stopped'/;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) assert.equal(await l.run(stop, attempt), 'retry', `${body}, attempt ${attempt}`);
    await l.dead(stop);
    assert.deepEqual([l.contact().status, l.row(stop).status], ['active', 'queued'], 'not saved yet, so it still counts as waiting');
    assert.deepEqual(await l.say('HELP'), [], 'and holds everything back');
    l.broken = null;
    await l.dead(stop);
    assert.deepEqual([l.contact().status, l.row(stop).status, l.handset], ['stopped', 'failed', []], `${body}: saved, with no apology`);
    assert.deepEqual(await l.say('START'), [t('en', 'welcome')]);
    for (const off of [{TEXT_ADVISOR_ENABLED: 'false'}, {ADVISOR_WEB_INVITE: 'invite-code-0123456789'}]) {
      const off1 = line(), name = `${body}, ${Object.keys(off)}`;
      await off1.known();
      const [question, late] = [await off1.text(QUESTION), await off1.text(body)];
      Object.assign(off1.env, off);
      assert.equal(await off1.run(question), 'ack');
      assert.deepEqual([off1.row(question).status, off1.contact().status], ['dropped', 'active'], name);
      assert.equal(await off1.run(late), 'ack');
      assert.deepEqual([off1.row(late).status, off1.contact().status, off1.handset], ['dropped', 'stopped', []], name);
    }
  }
});

// 04 § Spend and caps: ADVISOR_DAILY_LLM_PER_CONTACT is counted just before the call; each capped reply goes out once a day.
dbTest('five questions handled at the same moment cannot pass the daily model cap, and the limit is said once', async () => {
  const l = line({ADVISOR_DAILY_LLM_PER_CONTACT: '2'});
  await l.known();
  const questions = [];
  for (let i = 0; i < 5; i++) questions.push(await l.text(QUESTION));
  await Promise.all(questions.map(id => l.run(id)));
  assert.equal(l.asked, 2);
  assert.equal(l.handset.filter(body => body === 'An improved clinch knot.').length, 2);
  assert.equal(l.handset.length, 3, 'two answers and one notice');
});

// ---- the database fails -------------------------------------------------------------------------

// 01 § request flow, steps 2-3: a message is acknowledged once it is stored, so one that was not stored must not be.
dbTest('a text the database could not store is not acknowledged, and the provider sending it again is answered', async () => {
  const l = line(), params = l.params('HELP');
  l.broken = /advisor_messages/;
  assert.equal((await l.post(params)).status, 503);
  assert.deepEqual(l.queue, []);
  l.broken = null;
  assert.equal((await l.post(params)).status, 200);
  assert.equal(await l.run(l.queue[0]), 'ack');
  assert.equal(l.handset.at(-1), t('en', 'help'));
});

// 01 § request flow, step 5: a crash mid-way leaves a consistent record; every action is idempotent by stable id.
dbTest('a write that fails anywhere in a STOP turn: the retry ends stopped, and the confirmation never goes twice', async () => {
  for (const broken of [/SET status='stopped'/, /INSERT INTO advisor_messages/, /SET status='done'/]) {
    // Not on Twilio, which confirms STOP itself (04 § Commands): the relay's side of the same turn.
    const l = line({ADVISOR_CHANNEL: 'bluebubbles'});
    await l.known();
    const stop = await l.text('STOP');
    l.broken = broken;
    assert.equal(await l.run(stop), 'retry', String(broken));
    l.broken = null;
    assert.equal(await l.run(stop, 2), 'ack', String(broken));
    assert.equal(l.contact().status, 'stopped', String(broken));
    assert.ok(l.handset.length <= 1 && l.handset.every(body => body === t('en', 'stop_done')), String(broken));
    assert.deepEqual(await l.say(QUESTION), [], 'and silence after it');
  }
});

// The same line: the model may word the second answer differently, and the person must still get one.
dbTest('an answer that went out but could not be recorded as done is not sent again in other words', async () => {
  const l = line();
  await l.known();
  const question = await l.text(QUESTION);
  l.broken = /SET status='done'/;
  assert.equal(await l.run(question), 'retry');
  l.broken = null;
  l.model = async () => answer('Try a Palomar knot.');
  assert.equal(await l.run(question, 2), 'ack');
  assert.deepEqual(l.handset, ['An improved clinch knot.']);
});

/** A boat owner who has just been asked whether their photos may be posted. */
async function askedForConsent() {
  const l = line();
  await l.known();
  const {id} = l.contact(), at = iso(T0);
  l.sql.prepare("INSERT INTO advisor_boats(id,slug,name,port,region,owner_contact_id,status,created_at,updated_at) VALUES('b1','sea-example','Sea Example','morro-bay','morro-bay',?,'active',?,?)").run(id, at, at);
  l.sql.prepare("UPDATE advisor_contacts SET role='skipper',boat_id='b1' WHERE id=?").run(id);
  l.sql.prepare('INSERT INTO job_state(key,value,updated_at) VALUES(?,?,?)').run(flowKey(id), JSON.stringify({flow: 'consent', step: 'asked', draft: {boat_id: 'b1', lang: 'en'}, asked_at: at}), at);
  l.boat = () => l.sql.prepare('SELECT * FROM advisor_boats').get();
  return l;
}

// 05 § Consent: yes sets consent_photos_at and consent_message_id.
dbTest('photo consent that could not be saved is not confirmed; the retry saves it and says so once', async () => {
  const l = await askedForConsent(), yes = await l.text('YES');
  l.broken = /SET consent_photos_at/;
  assert.equal(await l.run(yes), 'retry');
  assert.equal(l.boat().consent_photos_at, null);
  assert.deepEqual(l.handset, [], 'no thanks for a consent we do not hold');
  l.broken = null;
  assert.equal(await l.run(yes, 2), 'ack');
  assert.equal(l.boat().consent_message_id, yes);
  assert.equal(l.handset.length, 1);
  assert.match(l.handset[0], /^Thanks\. Your photos can go on the SkipperCast feed/);
});
