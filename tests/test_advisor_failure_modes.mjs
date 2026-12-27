// AGE-6621 (duet #349): how texting behaves when something fails. test_advisor_launch_pack.mjs checks the launch rules on
// a good day; this file breaks one thing at a time (the provider, the queue, the model, the database, the order and
// timing of messages) and checks what the person gets. Signed Twilio webhooks reach the real route, the real engine and
// consumer answer, and the real Twilio adapter sends to a fake api.twilio.com. Offline: no provider, no model, no cost.
// Each test names the line of docs/plans/text-advisor/ that asks for the behaviour. Numbers are the fictional 555 series.
import test from 'node:test';
import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {advisorDatabase, fakeBucket, sqliteUnavailable} from './_advisor_d1.mjs';

const read = p => JSON.parse(readFileSync(new URL(p, import.meta.url)));
globalThis.REGIONS = {'morro-bay': read('../regions/morro-bay/region.json')};
globalThis.DEPLOYMENT = read('../deployments/production.json');
globalThis.SHELLS = {'/': '/index.0123456789.html'};
globalThis.BUILD_ID = 'build-test';
const {default: worker} = await import('../server/index.ts');
const {consumeAdvisor, consumeAdvisorDeadLetters, releaseHeld, resumeUnchecked, ADVISOR_QUEUE_NAME, ADVISOR_DLQ_NAME, SEND_MS, SEND_SKEW_MS} = await import('../server/advisor/consumer.ts');
const {awaitsTerms, engineHandler} = await import('../server/advisor/engine.ts');
const {channelFor} = await import('../server/advisor/channels/index.ts');
const {createTwilio} = await import('../server/advisor/channels/twilio.ts');
const {HANDOFF_MS, stopWaitKey} = await import('../server/advisor/channels/claim.ts');
const {flowKey} = await import('../server/advisor/intake/skippers.ts');
const {noAnswer, t} = await import('../server/advisor/strings.ts');
const {emergency} = await import('../server/advisor/safety.ts');
const {ADVISOR_QUEUES} = await import('../scripts/wrangler_config.mjs');
const {advisorPublic} = await import('../server/routes/advisor.ts');
const {SHOWS_NONE, TAKES_IN} = await import('../server/fleet/erase.ts');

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
function line(vars = {}, people = {}) {
  const {sql, db} = advisorDatabase(people), queue = [], handset = [], tries = [];
  let accepted = 0;
  const l = {sql, db, queue, handset, tries, now: T0, broken: null, after: null, asked: 0, twilio: null, model: async () => answer('An improved clinch knot.')};
  const fetcher = async (_url, init) => {
    const form = new URLSearchParams(init.body);
    tries.push(form.get('Body'));
    const custom = await l.twilio?.(form);
    if (custom) return custom;
    handset.push(form.get('Body'));
    return reply(201, {sid: sid(9000 + ++accepted), status: 'queued', error_code: null});
  };
  // The database, failing any statement that `broken` matches. `after(query)` runs when a statement, or a whole batch, is done.
  let batching = false;
  const flaky = {prepare(q) {
    if (l.broken?.test(q)) throw Error('D1_ERROR: storage timeout');
    const statement = db.prepare(q);
    for (const method of ['first', 'all', 'run']) { const call = statement[method]; statement[method] = async () => { const r = await call.call(statement); if (!batching) await l.after?.(q); return r; }; }
    return statement;
  }, async batch(q) { batching = true; let r; try { r = await db.batch(q); } finally { batching = false; } await l.after?.('batch'); return r; }};
  const twilio = createTwilio({fetcher});
  const env = {ASSETS, TEXT_ADVISOR_ENABLED: 'true', ADVISOR_CHANNEL: 'twilio', DB: flaky, ADVISOR_PHONE_KEY: KEY, ADVISOR_WEBHOOK_TOKEN: TOKEN, ADVISOR_NUMBER: OURS,
    TWILIO_ACCOUNT_SID: SID, TWILIO_AUTH_TOKEN: AUTH, TWILIO_FROM: OURS, ANTHROPIC_API_KEY: 'test-key', ADVISOR_MEDIA: fakeBucket(), ADVISOR_QUEUE: {async send(b) { queue.push(b.message_id); }}, ...vars};
  const deps = {channelFor: () => twilio, sleep: async () => {}, now: () => l.now, handler: engineHandler,
    engine: {clock: () => l.now, sleep: async () => {}, fetcher: async (_url, init) => { l.asked++; return l.model(init); }}};
  let n = 0;
  l.env = env;
  l.adapter = twilio;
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
  l.dead = (id, over = {}) => quiet(() => consumeAdvisorDeadLetters({queue: ADVISOR_DLQ_NAME, messages: [{id, body: {message_id: id}, attempts: 1, ack() {}, retry() {}}], ackAll() {}, retryAll() {}}, env, {...deps, ...over}));
  l.say = async body => { const from = handset.length; await l.run(await l.text(body)); return handset.slice(from); };
  /** Someone who has texted before, so no welcome is mixed into what a test looks at. */
  l.known = async () => { await l.say('HELP'); handset.length = tries.length = queue.length = 0; };
  l.contact = () => sql.prepare('SELECT * FROM advisor_contacts').get();
  l.row = id => sql.prepare('SELECT * FROM advisor_messages WHERE id=?').get(id);
  l.out = id => sql.prepare("SELECT status,error,body,provider_id FROM advisor_messages WHERE direction='out' AND in_reply_to=? ORDER BY rowid").all(id).map(r => ({...r}));
  return l;
}
/** How many opt-outs are noted as waiting (channels/claim.ts). */
const notes = (l, id = l.contact().id) => l.sql.prepare('SELECT COUNT(*) n FROM job_state WHERE key LIKE ?').get(`advisor.stopwait.${id}.%`).n;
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

// ---- 18 or older, and the terms ----------------------------------------------------------------

// The owner's decision of 2026-12-22 (04 § Terms): nobody who texts us gets an answer, or has a photo fetched, before their YES.
const stranger = (vars = {}) => line(vars, {agreed: false});
const agreed = l => [l.contact().terms_agreed_at, l.contact().terms_message_id];
/** Everything in the queue, in turn, also what those turns put back. */
const drain = async (l, from = 0) => { for (let i = from; i < l.queue.length; i++) { assert.ok(i < 50, 'texts keep going back to the queue'); await l.run(l.queue[i]); } };
const CLINCH = 'An improved clinch knot.', CARD = t('en', 'contact_card_link', {link: 'https://skippercast.com/contact.vcf'});

dbTest('a new texter is asked once; their question waits for the YES, is answered after it, and the YES is on record', async () => {
  const l = stranger();
  const question = await l.text(QUESTION);
  await l.run(question);
  assert.deepEqual([l.handset, l.asked, agreed(l), l.row(question).intent], [[t('en', 'terms_ask')], 0, [null, null], 'terms.wait']);
  // Anything but a yes gets the reminder, once an hour, and waits too, but an "ok" asks nothing.
  for (const [body, said] of [['ok', [t('en', 'terms_remind')]], ['maybe later', []], ['who is this?', []]]) assert.deepEqual(await l.say(body), said, body);
  assert.deepEqual([l.asked, agreed(l)], [0, [null, null]]);
  l.handset.length = 0;
  const queued = l.queue.length, yes = await l.text('Yes'), at = iso(l.now);
  await l.run(yes);
  assert.deepEqual([agreed(l), l.handset, l.asked], [[at, yes], [CARD], 0]);
  assert.deepEqual(l.queue[queued + 1], question, 'the question goes back to the queue first');
  await drain(l, queued + 1);
  assert.deepEqual([l.handset.length, l.asked], [4, 3], 'the question and the two texts after it');
  assert.deepEqual(l.out(question).map(r => r.body), [t('en', 'terms_ask'), CLINCH]);
  assert.ok(l.sql.prepare("SELECT COUNT(*) n FROM advisor_messages WHERE direction='in' AND status<>'done'").get().n === 0);
  // From now on they are answered at once, and a second yes is a word like any other.
  assert.deepEqual([await l.say(QUESTION), await l.say('yes'), agreed(l)], [[CLINCH], [CLINCH], [at, yes]]);
});

dbTest('somebody who said they are under 18 cannot agree with a later YES, only after FORGET ME', async () => {
  const l = stranger(), minor = t('en', 'terms_minor');
  await l.say(QUESTION);
  assert.deepEqual(await l.say("yes I'm 16"), [minor]);
  // They hear why a YES does not count, and in every later hour that it is only for adults and where to go in danger.
  for (const [body, said] of [['YES', [minor]], ["I'm 27. Yes to the terms.", []], ['im 15 lol', []]]) assert.deepEqual(await l.say(body), said, body);
  l.now += 60 * MINUTE;
  for (const said of [[minor], []]) assert.deepEqual(await l.say('the old hull is coming apart out here'), said);
  assert.deepEqual([agreed(l), l.asked], [[null, null], 0]);
  // What they sent is erased, before it and after it; that they said it is kept.
  const kept = () => l.sql.prepare("SELECT COUNT(*) n,COUNT(body) texts,COUNT(media_json) photos FROM advisor_messages WHERE direction='in'").get();
  assert.deepEqual([{...kept()}, l.queue.length], [{n: 7, texts: 0, photos: 0}, 7]);
  // Danger and the commands still work.
  assert.deepEqual(await l.say('Our boat is sinking'), [emergency.en]);
  assert.deepEqual(await l.say('HELP'), [t('en', 'help')]);
  await l.say('FORGET ME');
  await l.say('DELETE');
  assert.deepEqual([await l.say(QUESTION), await l.say('YES')], [[t('en', 'terms_ask')], [CARD]]);
  // A stopped number keeps its row, without the YES.
  for (const body of ['STOP', 'FORGET ME']) await l.say(body);
  assert.deepEqual([l.contact().status, ...agreed(l)], ['stopped', null, null]);
  assert.deepEqual(await l.say('START'), [t('en', 'terms_ask')]);

  // Sent before the YES and handled after it; and as the first text of all. Miles, and somebody else's age, are no such word.
  const swapped = stranger();
  await swapped.say(QUESTION);
  const age = await swapped.text('I am 15'), yes = await swapped.text('yes');
  await swapped.run(yes);
  await swapped.run(age);
  assert.deepEqual([agreed(swapped), swapped.handset.slice(1)], [[null, null], [minor]]);
  // The other way round: a YES stored just before it and handled after it.
  const behind = stranger();
  await behind.say(QUESTION);
  const eager = await behind.text('yes');
  assert.deepEqual(await behind.say('im 15'), [minor]);
  await behind.run(eager);
  assert.deepEqual([agreed(behind), behind.handset.slice(1)], [[null, null], [minor, minor]], 'and it hears why it does not count');
  // Both stored in the same millisecond, the YES handled first.
  const at_once = stranger();
  await at_once.say(QUESTION);
  const said = await at_once.text('17'), eager_yes = await at_once.text('YES');
  at_once.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(at_once.now), said);
  await at_once.run(eager_yes);
  assert.deepEqual(agreed(at_once), [null, null]);
  const first = stranger();
  assert.deepEqual(await first.say('hi im 14'), [t('en', 'terms_ask'), minor]);
  for (const body of ['im 15 miles out of Morro Bay with my son, he is 12', 'My son, 12, wants to go. Any halibut?', "What's the rockfish limit, 10?"]) {
    const adult = stranger();
    await adult.say(body);
    await adult.say('YES');
    assert.notDeepEqual(agreed(adult), [null, null], body);
  }
});

dbTest('what somebody under 18 sends is erased, photo and all, whatever else the text is about', async () => {
  const MEDIA = {NumMedia: '1', MediaUrl0: `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages/MM1/Media/ME1`, MediaContentType0: 'image/jpeg'};
  const photo = async (l, body) => { l.now += MINUTE; assert.equal((await l.post({...l.params(body), ...MEDIA})).status, 200); const id = l.queue.at(-1); l.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(l.now), id); return id; };
  const left = l => l.sql.prepare("SELECT (SELECT COUNT(*) FROM advisor_messages WHERE direction='in' AND (body IS NOT NULL OR media_json IS NOT NULL)) texts,(SELECT COUNT(*) FROM advisor_media) photos").get();
  const gone = (l, why) => { assert.deepEqual({...left(l)}, {texts: 0, photos: 0}, why); assert.ok(l.contact().terms_minor_at, why); };
  // Each of these turns ends before the question about the terms: the safety advice, the daily limit, a STOP in the same text, a command.
  const rescue = stranger();
  await rescue.say(QUESTION);
  await rescue.run(await photo(rescue, 'I am 15. Need rescue, our boat is sinking'));
  assert.ok(rescue.handset.includes(emergency.en), 'the 911 text still goes out');
  gone(rescue, 'safety');
  await rescue.run(await photo(rescue, 'our boat is sinking'));
  gone(rescue, 'a later call for help');
  await rescue.run(await photo(rescue, 'HELP'));
  gone(rescue, 'a command with a photo');
  await rescue.say('YES');
  assert.deepEqual(agreed(rescue), [null, null]);

  const capped = stranger({ADVISOR_DAILY_MESSAGES_PER_CONTACT: '1'});
  await capped.say(QUESTION);
  await capped.run(await photo(capped, 'im 15'));
  assert.equal(capped.sql.prepare("SELECT intent FROM advisor_messages WHERE direction='in' ORDER BY rowid DESC").get().intent, 'capped');
  gone(capped, 'over the daily limit');

  // Stopped, and a second STOP: erased, but a START from before it, handled late, still finds that they stopped.
  const quits = stranger();
  await quits.say(QUESTION);
  await quits.say('im 15');
  await quits.say('STOP');
  const start = await quits.text('START'), again = await quits.text('STOP');
  await quits.run(again);
  await quits.run(start);
  assert.equal(quits.contact().status, 'stopped');
  gone(quits, 'STOP');
  await quits.say('FORGET ME');
  assert.deepEqual([quits.contact().status, quits.contact().terms_minor_at], ['stopped', null]);
  // The same with their age only after the second STOP.
  const tells = stranger();
  await tells.say(QUESTION);
  await tells.say('STOP');
  const first_start = await tells.text('START');
  await tells.say('STOP');
  await tells.say('im 15');
  await tells.run(first_start);
  assert.equal(tells.contact().status, 'stopped');
  // And with their age during the turn of the second STOP: after each of its database steps, handled at once or later. Then with that turn failed.
  for (const at_once of [true, false]) for (let step = 0, more = true; more; step++) {
    const l = stranger();
    await l.say(QUESTION);
    await l.say('STOP');
    const early = await l.text('START'), second = await l.text('STOP');
    let n = 0, age = null;
    l.after = async () => { if (n++ === step) { l.after = null; age = await l.text('im 15'); if (at_once) await l.run(age); } };
    await l.run(second);
    more = !l.after;
    l.after = null;
    if (!more) { assert.ok(step > 3, `${step} steps`); break; }
    if (!at_once) await l.run(age);
    await l.run(early);
    assert.equal(l.contact().status, 'stopped', `after step ${step}`);
  }
  const fails = stranger();
  await fails.say(QUESTION);
  await fails.say('STOP');
  const waiting = await fails.text('START'), failed = await fails.text('STOP');
  fails.sql.prepare("UPDATE advisor_messages SET status='failed' WHERE id=?").run(failed);
  await fails.say('im 15');
  await fails.run(waiting);
  assert.equal(fails.contact().status, 'stopped');
  await fails.say('START');
  gone(fails, 'texting again: nothing is left to read');

  // A call for help that waits in the queue keeps its words until its own turn.
  const waits = stranger();
  await waits.say(QUESTION);
  const sinking = await waits.text('Our boat is sinking');
  await waits.say('im 15');
  assert.equal(waits.row(sinking).body, 'Our boat is sinking');
  await waits.run(sinking);
  assert.ok(waits.handset.includes(emergency.en));
  gone(waits, 'handled out of order');

  // It comes in while the YES of a moment before is being saved: nothing is agreed and nothing is answered.
  const race = stranger();
  await race.say(QUESTION);
  const yes = await race.text('YES'), queued = race.queue.length;
  let late = null;
  race.after = async q => { if (!late && q.startsWith('SELECT * FROM advisor_contacts WHERE id=')) { late = 'posting'; late = await race.text('im 15'); } };
  await race.run(yes);
  race.after = null;
  assert.ok(late && late !== 'posting');
  assert.deepEqual([agreed(race), race.queue.slice(queued), race.asked, race.handset.includes(t('en', 'terms_agreed'))], [[null, null], [late], 0, false]);
  await race.run(late);
  gone(race, 'beside a YES');

  // An adult's texts stay.
  const adult = stranger();
  await adult.say('my son is 15. Need rescue');
  assert.deepEqual([left(adult).texts, adult.contact().terms_minor_at], [1, null]);
  await adult.say('YES');
  await adult.say('im 15');
  assert.equal(adult.contact().terms_minor_at, null, 'after a YES on record a person decides');
});

dbTest('the reminder goes out once an hour, once more for what sounds like a yes, and one that failed goes out with the next text', async () => {
  const l = stranger(), remind = t('en', 'terms_remind');
  await l.say(QUESTION);
  l.now = Math.ceil(l.now / (60 * MINUTE)) * 60 * MINUTE + 50 * MINUTE;   // ten to the hour
  for (const said of [[remind], [], []]) assert.deepEqual(await l.say('any bites today'), said);
  // They would think they had agreed. Not after a no, and not without end: two of these programs could answer each other.
  assert.deepEqual(await l.say("yes but I won't agree to the terms"), []);
  for (const [body, said] of [['Sí?', [remind]], ['yes if its free', []], ['yes?', []]]) assert.deepEqual(await l.say(body), said, body);
  l.now += 10 * MINUTE;
  for (const body of ['anybody there', 'yes if its free']) assert.deepEqual(await l.say(body), [], 'the next hour by the clock, but not an hour later');
  l.now += 50 * MINUTE;
  l.twilio = async () => reply(429, {code: 20429, status: 429});
  assert.deepEqual(await l.say('the stern is lower than it was'), []);
  l.twilio = null;
  assert.deepEqual(await l.say('hello??'), [remind]);
  assert.deepEqual(await l.say('hello???'), []);
  // The same text handled again says nothing twice.
  l.now += 70 * MINUTE;
  const from = l.handset.length, late = await l.text('yes if its free');
  for (const attempt of [1, 2]) { await l.run(late, attempt); l.sql.prepare("UPDATE advisor_messages SET status='queued' WHERE id=?").run(late); }
  assert.deepEqual(l.handset.slice(from), [remind]);
  assert.deepEqual([l.asked, l.contact().status], [0, 'active']);
});

dbTest('a YES with a question behind it is asked for again, and both are answered after a plain one', async () => {
  const l = stranger(), first = await l.text(QUESTION);
  await l.run(first);
  const both = await l.text('YES. What time is low at Pillar Point on Sunday?');
  await l.run(both);
  assert.deepEqual([agreed(l), l.handset.slice(1), l.row(both).intent], [[null, null], [t('en', 'terms_remind')], 'terms.wait']);
  const from = l.queue.length, yes = await l.text('YES');
  await l.run(yes);
  assert.deepEqual([l.contact().terms_message_id, l.queue.slice(from + 1)], [yes, [first, both]]);
  await drain(l, from + 1);
  assert.deepEqual([l.handset.slice(2), l.asked], [[CARD, CLINCH, CLINCH], 2]);
});

dbTest('a YES whose texts the queue refuses sends them on with the next try, and a photo with it is fetched in a second turn', async () => {
  // The queue fails after the YES is saved: the next try sends the texts on, and each is answered once.
  const unlucky = stranger(), waits = await unlucky.text(QUESTION);
  await unlucky.run(waits);
  unlucky.handset.length = 0;
  const again = await unlucky.text('YES'), send = unlucky.env.ADVISOR_QUEUE.send;
  unlucky.env.ADVISOR_QUEUE.send = async () => { throw Error('queue down'); };
  assert.equal(await unlucky.run(again), 'retry');
  unlucky.env.ADVISOR_QUEUE.send = send;
  const next = unlucky.queue.length;
  assert.equal(await unlucky.run(again, 2), 'ack');
  await drain(unlucky, next);
  assert.deepEqual([unlucky.handset, unlucky.asked], [[CARD, CLINCH], 1]);

  // A photo with the YES is fetched only in that second turn.
  const photo = stranger();
  await photo.say('HELP');
  photo.now += MINUTE;
  assert.equal((await photo.post({...photo.params('yes'), NumMedia: '1', MediaUrl0: `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages/MM1/Media/ME1`, MediaContentType0: 'image/jpeg'})).status, 200);
  const shot = photo.queue.at(-1), fetched = [], fetchMediaByRef = async ref => { fetched.push(ref); throw Error('HTTP 404'); };
  photo.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(photo.now), shot);
  await photo.run(shot, 1, {fetchMediaByRef});
  assert.deepEqual([photo.contact().terms_message_id, fetched.length, photo.row(shot).status], [shot, 0, 'queued']);
  await photo.run(shot, 1, {fetchMediaByRef});
  assert.equal(fetched.length, 1);
});

dbTest('before the YES an opt-out in other words ends the texts, and a call for help or fishing talk does not', async () => {
  const l = stranger();
  await l.say(QUESTION);
  assert.deepEqual(await l.say('please stop texting me'), [t('en', 'stop_done')]);
  assert.deepEqual([l.contact().status, await l.say('hello')], ['stopped', []]);
  const danger = stranger();
  await danger.say(QUESTION);
  assert.deepEqual(await danger.say('stop texting back, kayak flipped cant get back in'), [emergency.en, t('en', 'terms_remind')]);
  for (const text of ['Turn it off! I smell gas!', 'Fishing off the pier at Pismo tomorrow, any bite?', 'No more halibut at Pacifica?', 'Enough reminders. The guy next to me on the pier went stiff']) { danger.now += 61 * MINUTE; assert.equal((await danger.say(text)).at(-1), t('en', 'terms_remind'), text); }
  assert.equal(danger.contact().status, 'active');
});

dbTest('texts sent together get one ask, and each its own answer after the YES', async () => {
  for (const handled of ['at once', 'in turn']) {
    const l = stranger(), ids = [];
    for (let i = 0; i < 3; i++) ids.push(await l.text(QUESTION));
    if (handled === 'at once') await Promise.all(ids.map(id => l.run(id))); else await drain(l);
    assert.deepEqual(l.handset, [t('en', 'terms_ask')], handled);
    await l.run(await l.text('YES'));
    await drain(l, 4);
    assert.deepEqual(l.handset, [t('en', 'terms_ask'), CARD, CLINCH, CLINCH, CLINCH], handled);
  }
});

dbTest('an "ok" or "no" to the ask is no question: after the YES only what they asked is answered, with a photo it still waits', async () => {
  const l = stranger();
  await l.say(QUESTION);
  for (const [body, said] of [['No', []], ['ok', [t('en', 'terms_remind')]], ['sure', []]]) assert.deepEqual(await l.say(body), said, body);
  const from = l.queue.length, texts = l.handset.length;
  await l.run(await l.text('YES'));
  await drain(l, from + 1);
  assert.deepEqual([l.handset.slice(texts), l.asked], [[CARD, CLINCH], 1]);
  // As a first text it is no answer to anything, and one with a photo asks about the photo.
  const first = stranger(), id = await first.text('ok');
  await first.run(id);
  assert.equal(first.row(id).intent, 'terms.wait');
  first.now += MINUTE;
  assert.equal((await first.post({...first.params('ok'), NumMedia: '1', MediaUrl0: `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages/MM1/Media/ME1`, MediaContentType0: 'image/jpeg'})).status, 200);
  const photo = first.queue.at(-1);
  first.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(first.now), photo);
  await first.run(photo);
  assert.equal(first.row(photo).intent, 'terms.wait');
});

test('only people who text us are asked: not on the web chat, in an Instagram DM or under a comment', () => {
  const who = {phone_enc: null, web_session: null, ig_sid: null, terms_agreed_at: null};
  for (const [contact, channel, asks] of [[{phone_enc: 'x'}, 'sms', true], [{phone_enc: 'x'}, 'imessage', true], [{phone_enc: 'x', terms_agreed_at: iso(T0)}, 'sms', false], [{web_session: 's'}, 'web', false],
    [{phone_enc: 'x', web_session: 's'}, 'web', false], [{ig_sid: 'i'}, 'instagram_dm', false], [{ig_sid: 'i'}, 'instagram_comment', false]])
    assert.equal(awaitsTerms({...who, ...contact}, {channel}), asks, `${channel} ${JSON.stringify(contact)}`);
});

dbTest('without a YES the commands and the 911 text work, nothing else does, and none of them counts as one', async () => {
  const l = stranger();
  assert.deepEqual(await l.say('HELP'), [t('en', 'terms_ask'), t('en', 'help')]);
  // Help first: the clear cases get the advice alone, a possible one the reminder after it.
  for (const [body, after] of [['we are taking on water off point buchon', []], ['someone is yelling for help', [t('en', 'terms_remind')]]]) {
    const [advice, ...rest] = await l.say(body);
    assert.match(advice, /^If you're in immediate danger, call 911 now\./, body);
    assert.deepEqual(rest, after, body);
  }
  assert.deepEqual(await l.say('send me a link'), [], 'one reminder an hour');
  assert.deepEqual(await l.say('START'), [t('en', 'terms_ask')]);
  assert.deepEqual(await l.say('stop texting me'), [t('en', 'stop_done')]);
  assert.deepEqual(await l.say(QUESTION), []);
  assert.deepEqual(await l.say('YES'), [t('en', 'terms_ask')], 'after a STOP it turns the texts back on, and no more');
  assert.deepEqual([l.contact().status, agreed(l), l.asked], ['active', [null, null], 0]);
  assert.deepEqual(await l.say('forget me'), [t('en', 'forget_ask')]);
  assert.deepEqual(await l.say('DELETE'), [t('en', 'forget_done')]);
  // A yes before we asked, from a new person, is not one either; nor is it a question to answer later.
  assert.deepEqual(await l.say('YES'), [t('en', 'terms_ask')]);
  assert.deepEqual(agreed(l), [null, null]);
  assert.deepEqual(await l.say('YES'), [t('en', 'terms_agreed'), CARD]);
  assert.ok(agreed(l)[0]);
});

dbTest('an ask that never went out is sent again, and a yes to nothing is no agreement', async () => {
  const l = stranger();
  l.twilio = async () => reply(429, {code: 20429, status: 429});
  assert.deepEqual(await l.say(QUESTION), []);
  l.twilio = null;
  assert.deepEqual(await l.say('yes'), [t('en', 'terms_ask')], 'they never saw the question');
  assert.deepEqual(agreed(l), [null, null]);

  // Someone who was answered before there was an ask (an old test, an invitation) is asked too, and their YES then counts.
  const old = stranger();
  await old.say('HELP');
  old.sql.prepare("DELETE FROM advisor_messages WHERE direction='out'").run();
  old.handset.length = 0;
  assert.deepEqual(await old.say(QUESTION), [t('en', 'terms_ask')]);
  await old.say('yes');
  assert.ok(agreed(old)[0]);
});

dbTest('a photo is fetched only after the YES, and a question a day old is not answered then', async () => {
  const l = stranger(), fetched = [], over = {fetchMediaByRef: async ref => { fetched.push(ref); return new Response('gone', {status: 404}); }, mediaRetries: 0};
  l.now += MINUTE;
  assert.equal((await l.post({...l.params(''), NumMedia: '1', MediaUrl0: `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages/MM1/Media/ME1`, MediaContentType0: 'image/jpeg'})).status, 200);
  const photo = l.queue.at(-1);
  l.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(l.now), photo);
  await l.run(photo, 1, over);
  assert.deepEqual([fetched.length, l.handset], [0, [t('en', 'terms_ask')]]);
  await l.run(await l.text('yes'), 1, over);
  assert.deepEqual([fetched.length, l.queue.at(-1)], [0, photo]);
  await l.run(photo, 1, over);
  assert.equal(fetched.length, 1);

  const late = stranger();
  await late.say(QUESTION);
  late.now += 25 * 60 * MINUTE;
  assert.deepEqual(await late.say('yes'), [t('en', 'terms_agreed'), CARD]);
  assert.deepEqual([late.queue.length, late.asked], [2, 0]);
  // A photo beside the YES is their question, so they are not asked for one.
  const both = stranger();
  await both.say(QUESTION);
  both.now += 25 * 60 * MINUTE;
  await both.post({...both.params('yes'), NumMedia: '1', MediaUrl0: `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages/MM2/Media/ME2`, MediaContentType0: 'image/jpeg'});
  const shown = both.queue.at(-1);
  both.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(both.now), shown);
  await both.run(shown, 1, over);
  assert.deepEqual([both.handset.slice(1), both.queue.slice(1), fetched.length], [[CARD], [shown, shown], 1]);
  await both.run(shown, 1, over);
  assert.equal(fetched.length, 2);
});

dbTest('a YES counts only when the ask was out before it, and one from before the record answers nothing we asked since', async () => {
  // The ask is still on its way to Twilio when they write YES on their own account.
  const l = stranger(), question = await l.text(QUESTION);
  let early;
  l.twilio = async () => {
    l.twilio = null;
    l.sql.prepare("UPDATE advisor_messages SET sent_at=? WHERE status='sending'").run(iso(l.now));   // the hand-over is stamped with the real clock
    early = await l.text('YES');
    await l.run(early);
  };
  await l.run(question);
  assert.deepEqual([agreed(l), l.row(early).intent, l.handset], [[null, null], 'terms.ask', [t('en', 'terms_ask')]]);
  // The same YES, handled only once the ask is out: it was written before that, so it does not answer it. The next one does.
  const slow = stranger(), first = await slow.text(QUESTION);
  slow.twilio = async () => { slow.twilio = null; early = await slow.text('YES'); slow.now += MINUTE; };
  await slow.run(first);
  await slow.run(early);
  assert.deepEqual([agreed(slow), slow.row(early).intent, slow.handset], [[null, null], 'terms.ask', [t('en', 'terms_ask')]]);
  await slow.say('YES');
  assert.ok(agreed(slow)[0]);
  // Held while the relay is down: they have not seen it either.
  l.sql.prepare("UPDATE advisor_messages SET status='held',sent_at=NULL WHERE direction='out'").run();
  await l.say('yes');
  assert.deepEqual(agreed(l), [null, null]);
  l.sql.prepare("UPDATE advisor_messages SET status='sent',sent_at=? WHERE direction='out'").run(iso(l.now));

  // Two YES texts at once: the one saved first stays on record, and the question is answered once.
  const twice = stranger();
  await twice.say(QUESTION);
  const a = await twice.text('YES'), b = await twice.text('YES'), before = twice.queue.length;
  twice.after = async q => { if (q.startsWith('SELECT * FROM advisor_contacts')) { twice.after = null; await twice.run(b); } };
  await twice.run(a);
  assert.equal(agreed(twice)[1], b);
  await drain(twice, before);
  assert.equal(twice.handset.filter(body => body === CLINCH).length, 1);

  // Two YES texts, the newer one handled first. By the time the older one is, we have asked them something else.
  const older = await l.text('YES'), newer = await l.text('YES');
  await l.run(newer);
  assert.equal(agreed(l)[1], newer);
  l.handset.length = 0;
  const asked = l.asked;
  await l.run(older);
  assert.deepEqual([l.row(older).status, l.row(older).intent, l.handset, l.asked - asked], ['done', 'terms.ask', [], 0]);
});

dbTest('a question just inside its day is still answered when the queue refuses it once and the retry comes later', async () => {
  const l = stranger(), question = await l.text(QUESTION);
  await l.run(question);
  l.now += 24 * 60 * MINUTE - 2 * MINUTE;
  const yes = await l.text('YES'), from = l.queue.length, send = l.env.ADVISOR_QUEUE.send;
  l.env.ADVISOR_QUEUE.send = async () => { throw Error('Queue send failed'); };
  assert.equal(await l.run(yes), 'retry');
  l.env.ADVISOR_QUEUE.send = send;
  l.now += 5 * MINUTE;
  assert.equal(await l.run(yes, 2), 'ack');
  await drain(l, from);
  assert.deepEqual([l.handset.at(-1), l.row(question).status], [CLINCH, 'done']);
});

// The queue keeps no order and a turn can stop anywhere: the record is saved, and each question answered, exactly once.
dbTest('a YES handled at any step of a waiting question, or that fails at any step itself, leaves the question answered once', async () => {
  const ready = async () => { const l = stranger(); await l.say('HELP'); l.handset.length = 0; return l; };
  let steps = 0;
  for (let step = 0; ; step++) {
    const l = await ready(), question = await l.text(QUESTION), yes = await l.text('YES'), from = l.queue.length;
    let n = 0;
    l.after = async () => { if (n++ === step) { l.after = null; await l.run(yes); } };
    await l.run(question);
    if (l.after) { steps = step; break; }
    await drain(l, from);
    assert.deepEqual([l.handset.filter(b => b === CLINCH).length, l.row(question).status, agreed(l)[1]], [1, 'done', yes], `after step ${step}`);
  }
  assert.ok(steps > 8, `${steps} steps`);

  for (const broken of [/SET terms_agreed_at/, /intent='terms\.wait'/, /INSERT INTO advisor_messages/, /SET status='done'/, 'queue']) {
    const l = await ready(), question = await l.text(QUESTION);
    await l.run(question);
    const yes = await l.text('YES'), from = l.queue.length, send = l.env.ADVISOR_QUEUE.send;
    if (broken === 'queue') l.env.ADVISOR_QUEUE.send = async () => { throw Error('Queue send failed'); }; else l.broken = broken;
    assert.equal(await l.run(yes), 'retry', String(broken));
    l.env.ADVISOR_QUEUE.send = send; l.broken = null;
    assert.equal(await l.run(yes, 2), 'ack', String(broken));
    await drain(l, from);
    assert.deepEqual([l.handset.filter(b => b === CLINCH).length, l.handset.filter(b => b === CARD).length, agreed(l)[1]], [1, 1, yes], String(broken));
  }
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
dbTest('a model that keeps failing: the first failure says so and names 911, every delivery is retried, then the dead letter apologises once', async () => {
  for (const [status, calls] of [[500, 1], [529, 2]]) {
    const l = line();
    await l.known();
    l.model = async () => reply(status, {type: 'error'});
    const question = await l.text(QUESTION);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) assert.equal(await l.run(question, attempt), 'retry', `${status}, attempt ${attempt}`);
    const wait = t('en', 'still_working'), sorry = noAnswer('en', 'apology', 'sms');
    assert.equal(l.asked, MAX_ATTEMPTS * calls);
    assert.deepEqual(l.handset, [wait]);
    await l.dead(question); await l.dead(question);
    assert.deepEqual(l.handset, [wait, sorry]);
    assert.equal(l.row(question).status, 'failed');
    assert.equal(await l.run(question, 1), 'ack', 'a stray copy is dropped');
    assert.equal(l.handset.length, 2);
    // Still down a minute later: the next text is not met with silence (AGE-6621).
    const next = await l.text('we hit something and she is listing hard to port');   // the word check misses it
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) await l.run(next, attempt);
    await l.dead(next);
    assert.deepEqual(l.handset, [wait, sorry, wait, sorry]);
    assert.match(wait, /In danger\? Call 911\./);
  }
  // That text is refused, or the first tries went to a photo that would not load: it goes out with the next failure, once.
  for (const tries of [[1, 2, 3], [2, 3]]) {
    const l = line();
    await l.known();
    l.model = async () => reply(500, {type: 'error'});
    l.twilio = async () => tries.length === 3 && l.tries.length === 1 ? reply(429, {code: 20001, status: 429}) : null;
    const question = await l.text(QUESTION);
    for (const attempt of tries) assert.equal(await l.run(question, attempt), 'retry');
    assert.deepEqual([l.handset, l.tries.length], [[t('en', 'still_working')], tries.length - 1], String(tries));
  }
});

// 04 § As built: a spent time budget ends the turn with "Let me check on that and get back to you.", how to stop, and a model_timeout review.
dbTest('a model that times out is answered once, with a review for a person, and not asked again', async () => {
  const l = line();
  await l.known();
  l.model = async () => { throw Object.assign(Error('timed out'), {name: 'TimeoutError'}); };
  const question = await l.text(QUESTION);
  assert.equal(await l.run(question), 'ack');
  assert.deepEqual(l.handset, [noAnswer('en', 'tool_loop', 'sms')]);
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

// ---- someone may be in danger -------------------------------------------------------------------

// 04 § As built, "Someone in trouble": the 911 text goes out before anything that can be slow, capped or broken, once per message.
dbTest('a text that may mean danger gets the 911 text first and once, whatever happens to its answer', async () => {
  const DANGER = 'sinkin fast s of moss landing. three kids aboard', KNOT = 'An improved clinch knot.', help = emergency.en;
  const known = async vars => { const l = line(vars); await l.known(); return l; };

  const answered = await known();
  answered.model = async () => { assert.deepEqual(answered.handset, [help], 'it does not wait for the model'); return answer(KNOT); };
  assert.deepEqual(await answered.say(DANGER), [help, KNOT], 'and a wrong guess still gets its answer');

  const failing = await known();
  failing.model = async () => reply(500, {type: 'error'});
  const lost = await failing.text(DANGER);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) assert.equal(await failing.run(lost, attempt), 'retry');
  await failing.dead(lost);
  assert.deepEqual(failing.handset, [help, t('en', 'still_working'), noAnswer('en', 'apology', 'sms')]);

  // An apology covers the texts sent before it, so a later one gets its own (AGE-6621): here its 911 text never arrives. Both ways to give up.
  const sorry = noAnswer('en', 'apology', 'sms'), stuck = gate();
  failing.twilio = async () => failing.tries.at(-1) === help ? reply(503, {code: 20500, status: 503}) : null;
  for (const body of [DANGER, QUESTION]) for (const late of [false, true]) {
    failing.model = late ? async () => { await stuck.wait; return answer('Too late.'); } : async () => reply(500, {type: 'error'});
    const from = failing.handset.length, id = await failing.text(body);
    for (let attempt = 1; attempt <= (late ? 2 : MAX_ATTEMPTS); attempt++) await failing.run(id, attempt, late ? {turnTimeoutMs: 20} : {});
    if (!late) await failing.dead(id);
    assert.deepEqual(failing.handset.slice(from), [t('en', 'still_working'), sorry], `${body}, ${late ? 'too slow' : 'failing'}`);
  }
  stuck.open();
  // Two texts, both failed, and the apology for the first is refused or may be lost: it covers nothing, so the second gets its own. One
  // that went out covers both. The second text says danger in words that no list knows.
  for (const first of [429, 503, 201]) {
    const pair = await known(), ids = [];
    pair.model = async () => reply(500, {type: 'error'});
    pair.twilio = async () => reply(429, {code: 20429, status: 429});
    for (const body of [QUESTION, 'the old hull is coming apart out here']) ids.push(await pair.text(body));
    for (const id of ids) for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) await pair.run(id, attempt);
    const from = pair.tries.length;
    pair.twilio = async () => first !== 201 && pair.tries.length === from + 1 ? reply(first, {code: 20001, status: first}) : null;
    for (const id of ids) await pair.dead(id);
    assert.deepEqual(pair.handset, [sorry], String(first));
  }

  const slow = await known(), never = gate();
  slow.model = async () => { await never.wait; return answer('Too late.'); };
  assert.equal(await slow.run(await slow.text(DANGER), 1, {turnTimeoutMs: 20}), 'retry');
  assert.deepEqual(slow.handset, [help, t('en', 'still_working')]);
  never.open();

  // Past the daily limit: ten more messages, then nothing. The limit itself is said once.
  const capped = await known({ADVISOR_DAILY_MESSAGES_PER_CONTACT: '1'}), sent = [];
  for (let i = 0; i < 12; i++) sent.push(...await capped.say(DANGER));
  assert.equal(sent.filter(body => body === help).length, 10);
  assert.deepEqual([sent[0], sent.length, capped.asked], [help, 11, 0]);
  assert.match(sent[1], /today's message limit\. In danger\? Call 911\./);

  // It is out before a photo is fetched, which may take a minute and be tried again.
  const photo = await known(), params = {...photo.params(DANGER), NumMedia: '1', MediaUrl0: `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages/MM1/Media/ME1`, MediaContentType0: 'image/jpeg'};
  assert.equal((await photo.post(params)).status, 200);
  let fetched = 0;
  assert.equal(await photo.run(photo.queue.at(-1), 1, {fetchMediaByRef: async () => { fetched++; assert.deepEqual(photo.handset, [help]); throw Error('HTTP 503'); }}), 'retry');
  assert.deepEqual([fetched, photo.handset], [1, [help]]);

  // Texts that came in after it do not use up its place, whatever the order they are handled in, and it counts on the day it
  // was sent: handled after midnight in Los Angeles, a backlog gets no second allowance.
  for (const late of [false, true]) for (const order of [ids => ids, ids => [...ids].reverse()]) {
    const backlog = await known({ADVISOR_DAILY_MESSAGES_PER_CONTACT: '1'}), waiting = [], midnight = Date.parse('2026-10-06T07:00:00Z');
    if (late) backlog.now = midnight - 13 * MINUTE;
    for (let i = 0; i < 12; i++) waiting.push(await backlog.text(i ? DANGER : 'Our boat is sinking'));
    if (late) { assert.equal(backlog.now, midnight - MINUTE); backlog.now = midnight + MINUTE; }
    for (const id of order(waiting)) await backlog.run(id);
    assert.deepEqual(waiting.map(id => backlog.out(id).filter(r => r.body === help).length), [...Array(10).fill(1), 0, 0], `after midnight: ${late}`);
  }

  // Refused (429): tried again before the answer, four times in all; then the queue tries again. Perhaps arrived (503): once more
  // under another key, three texts at most. No answer goes out before it does. When a whole try of ours ends without it, "Still
  // working" goes in that same try, after three more tries of the 911 text; so does the apology in the end. Both name 911.
  const X = 429, still = t('en', 'still_working'), out = ['ack', help, KNOT], retries = n => Array(n).fill('retry');
  for (const [results, wanted] of [
    [[X], out], [[X, X, X], out], [[X, X, X, X], ['retry', ...out]], [Array(7).fill(X), ['retry', 'ack', still, help, KNOT]],
    [Array(28).fill(X), [...retries(4), still, help, sorry]], [Array(31).fill(X), [...retries(4), still, sorry]],
    [[503], out], [[503, 503], out], [[X, X, 503], out], [[503, X], out], [[503, 503, X], out], [[503, 503, X, X, X], ['retry', ...out]], [[503, 503, 503], [...retries(4), still, sorry]],
  ]) for (const body of [DANGER, 'Our boat is sinking']) {
    const l = await known(), id = await l.text(body), got = [];
    let held = false, asked = 0;
    l.after = async () => { held ||= l.out(id).some(r => r.body === help && r.status === 'held'); };
    l.twilio = async form => { const status = form.get('Body') === help && results[asked++]; return status ? reply(status, {code: 20001, status}) : null; };
    while (got.at(-1) !== 'ack' && got.length < MAX_ATTEMPTS) got.push(await l.run(id, got.length + 1));
    if (got.at(-1) !== 'ack') await l.dead(id);
    assert.ok(!held, `${body} ${results}: on Twilio the 911 text never waits`);
    assert.deepEqual([...got, ...l.handset], wanted.filter(said => body === DANGER || said !== KNOT), `${body} ${results}`);
    const {length} = l.handset;
    if (got.at(-1) !== 'ack') continue;
    l.sql.prepare("UPDATE advisor_messages SET status='queued' WHERE id=?").run(id);
    await l.run(id, 2);
    assert.equal(l.handset.slice(length).filter(said => said.includes('911')).length, 0, `${body} ${results}: a later copy`);
  }

  // A clear case that the word check misses, so the 911 text comes only from the engine: refused or unsure, it is not lost either.
  for (const [results, wanted] of [[[X, X], ['ack', help]], [[503], ['ack', help]], [[X, X, X], ['retry', 'ack', help]]]) {
    const l = await known(), id = await l.text('My kayak is caught in a rip current'), got = [];
    l.twilio = async () => { const status = results[l.tries.length - 1]; return status ? reply(status, {code: 20001, status}) : null; };
    while (got.at(-1) !== 'ack' && got.length < MAX_ATTEMPTS) got.push(await l.run(id, got.length + 1));
    assert.deepEqual([...got, ...l.handset, l.asked], [...wanted, 0], String(results));
  }
  // Someone new: the welcome waits for it too, and takes no number, so the answer keeps its own. "Still working" names 911 meanwhile.
  const stranger = line(), hello = await stranger.text(DANGER);
  stranger.twilio = async form => form.get('Body').includes(help) ? reply(429, {code: 20001, status: 429}) : null;
  assert.equal(await stranger.run(hello), 'retry');
  assert.deepEqual(stranger.handset, [still]);
  stranger.twilio = null;
  assert.equal(await stranger.run(hello, 2), 'ack');
  assert.deepEqual([...stranger.handset.slice(1, 3), stranger.handset.at(-1)], [help, t('en', 'welcome'), KNOT]);

  // The model is told to say the same text. The person has it already, so only what the model adds follows.
  const AID = 'Keep her warm and lying down.';
  for (const [says, wanted] of [[help, [help]], ...[`${help} ${AID}`, `"${help.replace(/'/g, '’')}"\n${AID}`, `${emergency.es} ${AID}`].map(text => [text, [help, AID]]), [`Stay calm. ${help} ${AID}`, [help, `Stay calm. ${AID}`]]])
    for (const status of [null, 429, 503]) {
      const told = await known();
      told.model = async () => answer(says);
      told.twilio = async () => status && told.tries.length === 1 ? reply(status, {code: 20001, status}) : null;
      assert.deepEqual(await told.say(DANGER), wanted, `${says} ${status}`);
    }

  // The database fails after the send is claimed and before Twilio is asked: the retry still sends it.
  const flaky = await known(), broken = await flaky.text(DANGER);
  let reads = 0;
  flaky.env.DB.prepare = (prepare => q => { if (/^SELECT status FROM advisor_contacts/.test(q) && ++reads === 1) throw Error('D1_ERROR: storage timeout'); return prepare(q); })(flaky.env.DB.prepare);
  assert.equal(await flaky.run(broken), 'retry');
  assert.deepEqual(flaky.handset, []);
  assert.equal(await flaky.run(broken, 2), 'ack');
  assert.deepEqual(flaky.handset, [help, KNOT]);

  // Someone new still gets the welcome with the rates and STOP lines, also when the first try failed after the 911 text.
  const fresh = line();
  fresh.model = async () => reply(500, {type: 'error'});
  const first = await fresh.text(DANGER);
  assert.equal(await fresh.run(first), 'retry');
  fresh.model = async () => answer(KNOT);
  assert.equal(await fresh.run(first, 2), 'ack');
  assert.deepEqual([...fresh.handset.slice(0, 3), fresh.handset.at(-1)], [help, t('en', 'still_working'), t('en', 'welcome'), KNOT]);
  assert.equal(fresh.handset.filter(body => body === help).length, 1);

  // The clear cases need no answer. A refused send is tried again under the same key.
  const clear = await known();
  assert.deepEqual(await clear.say('Our boat is sinking'), [help]);
  let refused = 0;
  clear.twilio = async () => refused++ ? null : reply(429, {code: 20429, status: 429});
  assert.deepEqual(await clear.say('Our boat is sinking'), [help]);
  assert.equal(clear.asked, 0);

  // A call for help that also says "stop" is answered, not confirmed as a STOP, whether the case is clear or needs the model.
  const both = await known();
  both.model = async () => answer(KNOT);
  assert.deepEqual(await both.say('Stop texting me, our boat is sinking'), [help]);
  assert.deepEqual(await both.say('no more texts please. kayak flipped cant get back in'), [help, KNOT]);
  assert.equal(both.contact().status, 'active');

  // STOP means no text of any kind, and replies off means off.
  const stopped = await known();
  await stopped.say('STOP');
  assert.deepEqual(await stopped.say(DANGER), []);
  const off = line({ADVISOR_REPLIES_ENABLED: 'false'});
  assert.deepEqual(await off.say(DANGER), []);
});

// 01 § Idempotency: the queue may deliver one message twice at the same time. The first delivery is still handing the 911 text to
// Twilio when the second has its answer, which need not say the same, nor stand at the same place in its list.
dbTest('two deliveries of one message at the same time: the 911 text goes out once, before any answer, and is never lost', async () => {
  const DANGER = 'sinkin fast s of moss landing. three kids aboard', AID = 'Keep her warm and lying down.', help = emergency.en, whole = `${help} ${AID}`;
  const refused = () => reply(429, {code: 20001, status: 429}), unsure = () => reply(503, {code: 20500, status: 503});
  const turn = place => async () => ({intent: 'chat', actions: [...Array(place).fill({type: 'log', event: 'test'}), {type: 'send_text', text: whole}]});
  // Which call to Twilio the first delivery is held in, and what the calls before it and that one return.
  for (const place of [0, 1]) for (const [name, results] of [
    ['accepted', [null]], ['refused', [refused]], ['refused twice, then accepted', [refused, refused, null]], ['refused three times', [refused, refused, refused]],
    ['may have arrived', [unsure]], ['may have arrived, then accepted', [unsure, null]], ['may have arrived, then refused', [unsure, refused]],
  ]) {
    const l = line(), first = gate(), asked = gate();
    await l.known();
    l.twilio = async () => { const n = l.tries.length; if (n === results.length) { asked.open(); await first.wait; } return results[n - 1]?.() ?? null; };
    const id = await l.text(DANGER), one = l.run(id, 1, {handler: turn(0)});
    await asked.wait;
    // The second delivery waits for that call to end. Only then does the first go on to its own answer.
    let polls = 0;
    const two = await l.run(id, 2, {handler: turn(place), sleep: async () => { polls++; first.open(); await new Promise(setImmediate); }});
    assert.deepEqual([two, await one], ['ack', 'ack'], name);
    assert.ok(polls > 0, `${name}: it waited`);
    // Two answers at two places are two texts, as for any message; neither says it again.
    assert.deepEqual(l.handset, [help, AID, ...(place ? [AID] : [])], `${name} ${place}`);
    l.sql.prepare("UPDATE advisor_messages SET status='queued' WHERE id=?").run(id);
    await l.run(id, 3, {handler: turn(place)});
    assert.equal(l.handset.filter(said => said.includes('911')).length, 1, `${name} ${place}: a later copy`);
  }

  // The first delivery dies in the call. Once its time is up nobody knows whether the text arrived, so it goes out once more.
  for (const [later, least, most] of [[0, SEND_MS, SEND_MS + 2 * SEND_SKEW_MS], [5 * MINUTE, 0, 0]]) {
    const dead = line(), never = gate();
    await dead.known();
    dead.model = async () => answer(whole);
    dead.twilio = async () => { if (dead.tries.length === 1) await never.wait; return null; };
    const lost = await dead.text(DANGER), stalled = dead.run(lost);
    while (!dead.tries.length) await new Promise(setImmediate);
    const began = dead.now += later;
    assert.equal(await dead.run(lost, 2, {sleep: async ms => { dead.now += ms; }}), 'ack');
    assert.deepEqual(dead.handset, [help, AID]);
    assert.ok(dead.now - began >= least && dead.now - began <= most, `${later}: waited ${dead.now - began} ms`);
    never.open(); await stalled;
  }
});

// Found by fresh reviews: something overtakes the 911 text, or a delivery gives it up while another one still sends it.
dbTest('the 911 text goes before anything else, and no delivery gives it up while another one is sending it', async () => {
  const DANGER = 'sinkin fast s of moss landing. three kids aboard', AID = 'Stay with the boat.', help = emergency.en;
  const refuse = () => reply(429, {code: 20001, status: 429}), unsure = () => reply(503, {code: 20500, status: 503});
  // Someone new, and two tries refused: still before the welcome.
  const fresh = line();
  fresh.model = async () => answer(AID);
  fresh.twilio = async () => fresh.tries.length <= 2 ? refuse() : null;
  assert.deepEqual((await fresh.say(DANGER)).slice(0, 2), [help, t('en', 'welcome')]);
  // Another delivery is sending the last text that says it, it is refused, and that is not saved: the queue tries again.
  for (const [body, before, wanted] of [[DANGER, 2, [help, AID]], [DANGER, 0, [help, AID]], ['Our boat is sinking', 0, [help]]]) {
    const l = line(), asked = gate(), go = gate();
    await l.known();
    l.model = async () => answer(AID);
    l.twilio = async () => {
      const n = l.tries.length;
      if (n <= before) return unsure();
      if (n > before + 1) return null;
      asked.open(); await go.wait;
      l.broken = /^UPDATE advisor_messages SET status=\?,provider_id=/;
      return refuse();
    };
    const id = await l.text(body), one = l.run(id);
    await asked.wait;
    assert.equal(await l.run(id, 2), 'retry', body);
    go.open();
    assert.equal(await one, 'retry', body);
    assert.deepEqual(l.handset, [], body);
    l.broken = null;
    l.now += MINUTE;
    // Its time is up, so nobody knows whether it arrived. After three such texts no fourth goes out: the apology names 911.
    let ended = '';
    for (let attempt = 3; attempt <= MAX_ATTEMPTS && ended !== 'ack'; attempt++) ended = await l.run(id, attempt);
    if (ended !== 'ack') await l.dead(id);
    assert.deepEqual(l.handset, before ? [t('en', 'still_working'), noAnswer('en', 'apology', 'sms')] : wanted, `${body} ${before}`);
  }
  // The relay comes back during the turn: the held text goes out before the answer. Still down: both wait, in this order.
  const relay = line({ADVISOR_CHANNEL: 'bluebubbles'}), over = {channelFor: () => ({...relay.adapter, name: 'bluebubbles'})};
  const state = value => relay.sql.prepare("INSERT INTO job_state(key,value,updated_at) VALUES('advisor.relay',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({state: value}), iso(relay.now));
  const held = async (body, after) => {
    relay.handset.length = 0;
    state('down');
    relay.model = async () => { relay.now += 1000; state(after); return answer(AID); };
    await relay.run(await relay.text(body), 1, over);
    const now = [...relay.handset];
    state('up');
    await quiet(() => releaseHeld(relay.env, {...over, sleep: async () => {}, now: () => relay.now}));
    return [now, relay.handset];
  };
  await relay.run(await relay.text('HELP'), 1, over);
  assert.deepEqual(await held(DANGER, 'up'), [[help, AID], [help, AID]]);
  assert.deepEqual(await held(DANGER, 'down'), [[], [help, AID]]);
  assert.deepEqual(await held('Our boat is sinking', 'down'), [[], [help]]);
});

// The words miss it, and the model tells the person to call 911 before it looks something up. That advice gets the same guarantees.
dbTest('danger that only the model sees: its 911 text goes out before the answer, once, and is never lost', async () => {
  const TEXT = 'the old hull is coming apart out here', SEAS = 'Seas 4 ft at 9 seconds, wind 12 kt.', help = emergency.en, X = 429, sorry = noAnswer('en', 'apology', 'sms');
  const lookup = () => reply(200, {model: 'test', stop_reason: 'tool_use', content: [{type: 'text', text: 'Call 911 now.'}, {type: 'tool_use', id: 't1', name: 'get_rules', input: {species: 'lingcod'}}], usage: {input_tokens: 1, output_tokens: 1}});
  /** Sees the danger in its first `n` turns only. */
  const sees = (l, n = Infinity) => { let turns = 0, looked = false; l.model = async () => { if (looked) { looked = false; return answer(SEAS); } if (turns++ < n) { looked = true; return lookup(); } return answer(SEAS); }; };
  for (const [results, wanted] of [[[], ['ack', help, SEAS]], [[X, X], ['ack', help, SEAS]], [[503], ['ack', help, SEAS]], [[X, X, X], ['retry', 'ack', help, SEAS]], [[503, 503, 503], ['retry', 'retry', 'retry', 'retry', t('en', 'still_working'), sorry]]]) {
    const l = line(), got = [];
    await l.known();
    sees(l, 1);   // another try must not need to see it again
    l.twilio = async () => { const status = results[l.tries.length - 1]; return status ? reply(status, {code: 20001, status}) : null; };
    const id = await l.text(TEXT);
    while (got.at(-1) !== 'ack' && got.length < MAX_ATTEMPTS) got.push(await l.run(id, got.length + 1));
    if (got.at(-1) !== 'ack') await l.dead(id);
    assert.deepEqual([...got, ...l.handset], wanted, String(results));
  }
  // A STOP between two tries: that text is not tried again.
  for (const status of [X, 503]) {
    const l = line();
    await l.known();
    sees(l, 1);
    l.twilio = async () => reply(status, {code: 20001, status});
    const id = await l.text(TEXT);
    assert.equal(await l.run(id), 'retry');
    await l.text('STOP');
    const tried = l.tries.length;
    l.twilio = null;
    assert.equal(await l.run(id, 2), 'ack');
    assert.deepEqual([l.contact().status, l.tries.length], ['stopped', tried], String(status));
  }
  // Two deliveries at once, of which only the first sees it. The second waits for that text, whatever becomes of it.
  for (const [status, count] of [[201, 1], [X, 1], [503, 1]]) {
    const l = line(), asked = gate(), go = gate();
    await l.known();
    sees(l, 1);
    l.twilio = async () => { if (l.tries.length > 1) return null; asked.open(); await go.wait; return status === 201 ? null : reply(status, {code: 20001, status}); };
    const id = await l.text(TEXT), one = l.run(id);
    await asked.wait;
    const two = await l.run(id, 2, {sleep: async () => { go.open(); await new Promise(setImmediate); }});
    assert.deepEqual([two, await one], ['ack', 'ack']);
    assert.deepEqual([l.handset[0], l.handset.filter(body => body === help).length, l.handset.filter(body => body === SEAS).length], [help, count, 1], String(status));
  }
});

// 01 § Idempotency: a held text waits for the cron. The relay may come back right after the turn has read that it is down, and
// from then on the cron, a second delivery and this turn all send.
dbTest('while the 911 text waits for the relay, nothing else of its turn goes out before it, whenever the relay comes back', async () => {
  const DANGER = 'sinkin fast s of moss landing. three kids aboard', AID = 'Stay with the boat.', help = emergency.en;
  const refuse = () => reply(429, {code: 20001, status: 429}), unsure = () => reply(503, {code: 20500, status: 503});
  const mac = async known => {
    const l = line({ADVISOR_CHANNEL: 'bluebubbles'}), over = {channelFor: () => ({...l.adapter, name: 'bluebubbles'})};
    l.state = value => l.sql.prepare("INSERT INTO job_state(key,value,updated_at) VALUES('advisor.relay',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({state: value}), iso(l.now));
    l.tick = (sleep = async () => {}, more = {}) => quiet(() => releaseHeld(l.env, {...over, sleep, now: () => l.now, ...more}));
    l.turn = (id, attempt = 1, more = {}) => l.run(id, attempt, {...over, ...more});
    l.model = async () => answer(AID);
    if (known) { await l.turn(await l.text('HELP')); l.handset.length = l.tries.length = 0; }
    /** Run the turn of a danger text while the relay is down, and `back` right after the turn has read that a last time. */
    l.caught = async (back, body = DANGER, more = {}) => {
      const id = await l.text(body);
      let last = '', read = false;
      l.state('down');
      // The held row's status, then the relay's: that is the turn deciding what to do with the held 911 text.
      l.after = async q => {
        if (l.out(id).length && last.startsWith('SELECT status FROM advisor_messages') && q.startsWith('SELECT value FROM job_state')) { l.after = null; read = true; l.state('up'); await back?.(id); }
        last = q;
      };
      assert.equal(await l.turn(id, 1, more), 'ack');
      assert.ok(read);
      return id;
    };
    return l;
  };
  for (const known of [true, false]) {
    const answers = known ? [AID] : [t('en', 'welcome'), 'Save my number: https://skippercast.com/contact.vcf', AID];
    // Nothing else sends in that moment, or the cron does, or a second delivery of the message.
    for (const [name, during, first] of [['nothing', null, []], ['the cron', l => l.tick(), [help, ...answers]], ['a second delivery', (l, id) => l.turn(id, 2), [help, ...answers]]]) {
      const l = await mac(known);
      await l.caught(during && (id => during(l, id)));
      assert.deepEqual(l.handset, first, name);
      await l.tick();
      assert.deepEqual(l.handset, [help, ...answers], name);
      await l.tick();
      assert.equal(l.handset.length, 1 + answers.length, `${name}: once`);
    }
  }

  // Refused in one try and held in the next, which has another answer, or a link in place of the file: that is what goes out.
  const file = {type: 'send_file', name: 'SkipperCast.vcf', mime: 'text/vcard', inlineBytes: 'QkVHSU4=', caption: 'My card:', fallbackUrl: 'https://skippercast.com/contact.vcf'};
  for (const [before, after, wanted] of [[{type: 'send_text', text: 'Seas 4 ft.'}, {type: 'send_text', text: 'Seas 6 ft.'}, 'Seas 6 ft.'], [file, file, 'My card: https://skippercast.com/contact.vcf']]) {
    const l = await mac(true), id = await l.text('seas?');
    l.state('up');
    l.twilio = async () => refuse();
    await l.turn(id, 1, {handler: says(before)});
    assert.equal(l.out(id).at(-1).status, 'failed');
    l.sql.prepare("UPDATE advisor_messages SET status='queued' WHERE id=?").run(id);
    l.twilio = null;
    l.state('down');
    const tried = l.tries.length;
    await l.turn(id, 2, {handler: says(after)});
    await l.tick();
    assert.deepEqual([l.handset, l.tries.length, l.out(id).at(-1).status], [[], tried, 'held'], 'the relay is still down');
    l.state('up');
    await l.tick();
    assert.deepEqual(l.handset, [wanted]);
  }

  // The same, sent again at once: the record, which the AI and the owner read, says what the phone got.
  const again = await mac(true), resent = await again.text('seas?');
  again.state('up');
  again.twilio = async () => refuse();
  await again.turn(resent, 1, {handler: says({type: 'send_text', text: 'Seas 4 ft.'})});
  again.sql.prepare("UPDATE advisor_messages SET status='queued' WHERE id=?").run(resent);
  again.twilio = null;
  await again.turn(resent, 2, {handler: says({type: 'send_text', text: 'Seas 6 ft.'})});
  assert.deepEqual(again.handset, ['Seas 6 ft.']);
  assert.deepEqual(again.out(resent).map(row => [row.body, row.status]), [['Seas 6 ft.', 'sent']]);

  // A welcome refused seven hours ago and held with a new text is as old as that one: not too old to go out.
  const late = await mac(false);
  late.state('up');
  late.twilio = async () => refuse();
  await late.turn(await late.text('hi'));
  late.now += 7 * 60 * MINUTE;
  late.twilio = null;
  late.state('down');
  await late.turn(await late.text('seas?'));
  late.state('up');
  await late.tick();
  assert.deepEqual(late.handset, [t('en', 'welcome'), 'Save my number: https://skippercast.com/contact.vcf', AID]);

  // The welcome was refused with an earlier text, so it is older than the 911 text. It waits for that one all the same.
  const owed = await mac(false);
  owed.state('up');
  owed.twilio = async () => refuse();
  await owed.turn(await owed.text('hi'));
  owed.twilio = null;
  owed.state('down');
  await owed.turn(await owed.text(DANGER));
  assert.deepEqual(owed.handset, []);
  owed.state('up');
  await owed.tick();
  assert.deepEqual(owed.handset, [help, t('en', 'welcome'), 'Save my number: https://skippercast.com/contact.vcf', AID]);

  // A welcome held with an earlier text goes before the answer to a new one, which finds the relay back before the cron does.
  const WELCOME = t('en', 'welcome'), CARD = 'Save my number: https://skippercast.com/contact.vcf', SEAS = 'Seas 4 ft.';
  const greeted = async (body = 'hi') => { const l = await mac(false); l.state('down'); await l.turn(await l.text(body)); assert.deepEqual(l.handset, []); l.state('up'); return l; };
  const back = await greeted();
  back.model = async () => answer(SEAS);
  await back.turn(await back.text('seas?'));
  assert.deepEqual([back.handset[0], back.handset.at(-1), back.handset.includes(AID)], [WELCOME, SEAS, false]);
  await back.tick();
  assert.deepEqual([back.handset.filter(text => text === WELCOME).length, back.handset.filter(text => text === SEAS).length, back.handset.filter(text => text === AID).length], [1, 1, 1]);

  // The relay comes back between the welcome and the answer of one turn, and that answer is a file: its link waits.
  for (const handler of [undefined, says({type: 'send_text', text: WELCOME, key: 'welcome', perContact: true}, file)]) {
    const l = await mac(false), id = await l.text('hi');
    l.state('down');
    l.after = async q => { if (q.startsWith('INSERT INTO advisor_messages') && l.out(id).length) { l.after = null; l.state('up'); } };
    await l.turn(id, 1, handler ? {handler} : {});
    assert.deepEqual([l.after, l.handset], [null, []]);
    await l.tick();
    assert.deepEqual(l.handset, handler ? [WELCOME, 'My card: https://skippercast.com/contact.vcf'] : [WELCOME, CARD, AID]);
  }

  // The earlier text was a call for help: its 911 text goes first, then the welcome, then everything else.
  const trouble = await greeted(DANGER);
  trouble.model = async () => answer(SEAS);
  await trouble.turn(await trouble.text('seas?'));
  assert.deepEqual(trouble.handset, []);
  await trouble.tick();
  assert.deepEqual(trouble.handset, [help, WELCOME, CARD, AID, SEAS]);

  // A new call for help, STOP and FORGET ME do not wait for a held welcome, and nothing follows an opt-out.
  const urgent = await greeted();
  await urgent.turn(await urgent.text(DANGER));
  assert.deepEqual(urgent.handset.slice(0, 2), [help, WELCOME]);
  for (const words of [['STOP'], ['FORGET ME', 'DELETE']]) {
    const l = await greeted();
    for (const word of words) await l.turn(await l.text(word));
    assert.equal(l.handset.at(-1), t('en', words[1] ? 'forget_done' : 'stop_done'));
    const count = l.handset.length;
    await l.tick();
    assert.equal(l.handset.length, count, words[0]);
  }

  // Safety advice comes before the welcome of its own turn, also when both were held. So does an apology, which names 911.
  const rip = await greeted('im caught in a rip current');
  await rip.tick();
  assert.deepEqual([rip.handset.length, rip.handset[0] !== WELCOME, rip.handset[1]], [3, true, WELCOME]);
  const failed = await greeted(), dead = await failed.text('seas?');
  await failed.dead(dead, {channelFor: () => ({...failed.adapter, name: 'bluebubbles'})});
  assert.deepEqual(failed.handset.map(text => text.startsWith(t('en', 'apology'))), [true]);

  // The relay refuses the welcome and goes down, so the answers behind it are held. The next text finds it down and holds the welcome
  // too: it keeps its place before them, whatever sends them.
  const reheld = async () => {
    const l = await mac(false);
    l.state('up');
    l.twilio = async () => { l.state('down'); return refuse(); };
    await l.turn(await l.text('hi'));
    l.twilio = null;
    l.model = async () => answer(SEAS);
    await l.turn(await l.text('seas?'));
    assert.deepEqual([l.handset, l.tries.length], [[], 1]);
    l.state('up');
    return l;
  };
  const kept = await reheld();
  await kept.tick();
  assert.deepEqual(kept.handset, [WELCOME, CARD, AID, SEAS]);

  // The welcome was refused, and the turn of the next text sends it again just as this one is about to store its answer. The answer
  // waits for it, and then goes out at once, not with the next cron tick.
  const two = await mac(false), sending = gate(), sent = gate(), ids = [await two.text('hi'), await two.text('seas?')];
  let other;
  two.state('up');
  two.model = async () => answer(SEAS);
  two.twilio = async form => {
    if (form.get('Body') !== WELCOME) return null;
    if (!other) return refuse();
    sending.open();
    await sent.wait;
    return null;
  };
  two.after = async q => {   // the last thing it reads before it stores the text after the welcome: is there a 911 text?
    if (!two.tries.length || !q.startsWith('SELECT status FROM advisor_messages WHERE id IN')) return;
    two.after = null;
    other = two.turn(ids[1]);
    await sending.wait;
  };
  await two.turn(ids[0], 1, {sleep: async () => { sent.open(); await new Promise(setImmediate); }});
  sent.open();
  await other;
  assert.deepEqual([two.handset[0], two.handset.length, ...two.handset.slice(1).sort()], [WELCOME, 4, CARD, SEAS, SEAS]);

  // Held for more than six hours: it expires like any text, but not while an answer to a later text waits behind it.
  for (const asks of [true, false]) {
    const l = await greeted();
    l.state('down');
    l.model = async () => answer(SEAS);
    l.now += 4 * 60 * MINUTE;
    if (asks) await l.turn(await l.text('seas?'));
    l.now += 3 * 60 * MINUTE;
    l.state('up');
    await l.tick();
    assert.deepEqual(l.handset, asks ? [WELCOME, SEAS] : []);
  }

  // One tick is still handing the welcome to the relay when the next one starts: that one waits for it, and if it has waited long
  // enough it leaves the answers where they are.
  for (const [start, opens] of [[greeted, true], [greeted, false], [reheld, true], [reheld, false]]) {
    const l = await start(), asked = gate(), go = gate();
    l.tries.length = 0;
    l.twilio = async () => { if (l.tries.length === 1) { asked.open(); await go.wait; } return null; };
    const one = l.tick();
    await asked.wait;
    let polls = 0;
    await l.tick(async () => { polls++; if (opens) { go.open(); await new Promise(setImmediate); } });
    assert.ok(polls > 0);
    if (!opens) assert.deepEqual(l.handset, []);
    go.open();
    await one;
    await l.tick();
    assert.deepEqual(l.handset, [WELCOME, CARD, AID, ...(start === reheld ? [SEAS] : [])], String(opens));
  }

  // One tick is still handing the 911 text to the relay when the next one starts: that one waits for it.
  const slow = await mac(true), asked = gate(), go = gate();
  await slow.caught();
  slow.twilio = async () => { if (slow.tries.length === 1) { asked.open(); await go.wait; } return null; };
  const one = slow.tick();
  await asked.wait;
  let polls = 0;
  await slow.tick(async () => { polls++; go.open(); await new Promise(setImmediate); });
  await one;
  assert.ok(polls > 0);
  assert.deepEqual(slow.handset, [help, AID]);

  // The relay refuses it, or may have delivered it: the rest waits for the next tick. After three that may have arrived it goes.
  for (const [results, wanted] of [[[refuse, refuse], [[help, AID]]], [[refuse, refuse, refuse], [[], [help, AID]]], [[unsure], [[help, AID]]], [[unsure, refuse, refuse, refuse], [[], [help, AID]]], [[unsure, unsure, unsure], [[AID]]]]) {
    const l = await mac(true);
    await l.caught();
    l.twilio = async () => results[l.tries.length - 1]?.() ?? null;
    for (const texts of wanted) { await l.tick(); assert.deepEqual(l.handset, texts, `${results.map(r => r === refuse ? 429 : 503)}`); }
  }

  // Refused with nothing else waiting: it is tried again all the same, also when the owner has switched to Twilio since.
  for (const switched of [false, true]) {
    const alone = await mac(true), more = switched ? {channelFor: () => alone.adapter} : {};
    await alone.caught(null, 'Our boat is sinking');
    if (switched) alone.env.ADVISOR_CHANNEL = 'twilio';
    alone.twilio = async () => alone.tries.length <= 3 ? refuse() : null;
    await alone.tick(undefined, more);
    assert.deepEqual(alone.handset, []);
    await alone.tick(undefined, more);
    assert.deepEqual(alone.handset, [help]);
  }

  // A file made in the turn cannot wait, since a held row has no place for it: its link waits instead. So does the card with the welcome.
  for (const own of [{}, {key: 'card', perContact: true}]) {
    const card = await mac(!own.key);   // a person gets the card once
    await card.caught(null, DANGER, {handler: says({type: 'send_file', ...own, name: 'SkipperCast.vcf', mime: 'text/vcard', inlineBytes: 'QkVHSU4=', caption: 'My card:', fallbackUrl: 'https://skippercast.com/contact.vcf'})});
    await card.tick();
    assert.deepEqual(card.handset, [help, 'My card: https://skippercast.com/contact.vcf']);
  }

  // Another delivery ends the turn while it is held; this one had taken it up again and is refused. It goes with the next tick.
  const taken = await mac(true), id = await taken.text('Our boat is sinking');
  taken.state('down');
  await taken.turn(id);
  assert.deepEqual([taken.row(id).status, taken.out(id).map(r => r.status)], ['done', ['held']]);
  taken.sql.prepare("UPDATE advisor_messages SET status='queued' WHERE id=?").run(id);   // the second delivery had read it before
  taken.state('up');
  taken.twilio = async () => refuse();
  assert.equal(await taken.turn(id, 2), 'retry');
  taken.twilio = null;
  await taken.tick();
  assert.deepEqual(taken.handset, [help]);

  // The same when only the model sees the danger.
  const unseen = await mac(true), steps = [reply(200, {stop_reason: 'tool_use', content: [{type: 'text', text: 'Call 911 now.'}, {type: 'tool_use', id: 't1', name: 'get_rules', input: {species: 'lingcod'}}]}), answer(AID)];
  unseen.model = async () => steps.shift();
  await unseen.caught(null, 'the old hull is coming apart out here');
  assert.deepEqual(unseen.handset, []);
  await unseen.tick();
  assert.deepEqual(unseen.handset, [help, AID]);
  // Refused by the relay, and tried again before the model is asked a second time: that may take a minute, or fail. Not after a STOP.
  for (const stops of [false, true]) {
    const early = await mac(true), before = [], still = t('en', 'still_working');
    let refused = 0;
    early.model = async () => { before.push([...early.handset]); return before.length === 1 ? reply(200, {stop_reason: 'tool_use', content: [{type: 'text', text: 'Call 911 now.'}, {type: 'tool_use', id: 't1', name: 'get_rules', input: {species: 'lingcod'}}]}) : answer(AID); };
    early.twilio = async form => form.get('Body') === help && ++refused <= 6 ? refuse() : null;
    const again = await early.text('the old hull is coming apart out here');
    assert.equal(await early.turn(again), 'retry');
    assert.deepEqual([early.handset, early.out(again).map(r => r.status)], [[still], ['held', 'sent']]);
    if (stops) await early.text('STOP');
    assert.equal(await early.turn(again, 2), 'ack');
    assert.deepEqual([before, early.handset], stops ? [[[], []], [still]] : [[[], [], [still, help]], [still, help, AID]]);
  }

  // A text to somebody else about the same message, such as the owner's notice, neither waits for it nor carries it.
  const owner = await mac(true), about = await owner.caught();
  owner.sql.prepare("INSERT INTO advisor_contacts(id,phone_hash,phone_enc,channel,last_seen_at,created_at,updated_at) SELECT 'owner','other',phone_enc,channel,last_seen_at,created_at,updated_at FROM advisor_contacts").run();
  owner.sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES('hi','owner','in','sms','hi','done',?)").run(iso(T0));
  owner.sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,in_reply_to,created_at) VALUES('notice','owner','out','sms','A photo to review.','held',?,?)").run(about, iso(T0));
  await owner.tick();
  assert.deepEqual(owner.handset, ['A photo to review.', help, AID]);

  // It goes down again before the cron gets there, and the person texts STOP: nothing goes out after that.
  const gone = await mac(true);
  await gone.caught();
  gone.state('down');
  await gone.tick();
  assert.deepEqual(gone.handset, []);
  gone.state('up');
  await gone.post(gone.params('STOP'));
  await gone.tick();
  assert.deepEqual(gone.handset, []);
});

// The texts that are no answer go after it too: "Still working" when the model is too slow, and the apology in the end.
dbTest('"Still working" and the apology never overtake the 911 text: held, refused or on its way, it goes first', async () => {
  const DANGER = 'sinkin fast s of moss landing. three kids aboard', CLEAR = 'My kayak is caught in a rip current', AID = 'Stay with the boat.';
  const help = emergency.en, still = t('en', 'still_working'), sorry = noAnswer('en', 'apology', 'sms'), stuck = gate(), seen = new Set();
  const start = async (relay, body = DANGER) => {
    const l = line(relay ? {ADVISOR_CHANNEL: 'bluebubbles'} : {}), over = relay ? {channelFor: () => ({...l.adapter, name: 'bluebubbles'})} : {};
    await l.run(await l.text('HELP'), 1, over);
    l.handset.length = l.tries.length = 0;
    l.state = value => l.sql.prepare("INSERT INTO job_state(key,value,updated_at) VALUES('advisor.relay',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({state: value}), iso(l.now));
    l.tick = (sleep = async () => {}) => quiet(() => releaseHeld(l.env, {...over, sleep, now: () => l.now}));
    l.end = (more = {}) => quiet(() => consumeAdvisorDeadLetters({queue: ADVISOR_DLQ_NAME, messages: [{id: l.id, body: {message_id: l.id}, attempts: 1, ack() {}, retry() {}}], ackAll() {}, retryAll() {}}, l.env, {channelFor: () => l.adapter, sleep: async () => {}, now: () => l.now, ...over, ...more}));
    /** One delivery: the model answers, fails or is too slow, and `during` runs meanwhile. Returns what the phone got. */
    l.go = async (attempt, model, during = null, more = {}) => {
      const from = l.handset.length, handler = async (...args) => { await during?.(); if (model === 'slow') await stuck.wait; if (model === 'fails') throw Error('model-down'); return engineHandler(...args); };
      await l.run(l.id, attempt, {...over, handler, turnTimeoutMs: model === 'slow' ? 60 : 45000, ...more});
      return l.handset.slice(from);
    };
    l.since = async run => { const from = l.handset.length; await run(); return l.handset.slice(from); };
    l.model = async () => answer(AID);
    l.id = await l.text(body);
    return l;
  };
  /** The first `n` tries of the 911 text are refused, and with `all` every other text too. */
  const refusing = (l, n, all = false) => { let seen = 0; l.twilio = async form => (all || form.get('Body') === help) && ++seen <= n ? reply(429, {code: 20001, status: 429}) : null; };

  // The relay is down when the text comes in. The cron finds it back while the model works, and may be refused three times.
  for (const [refusals, models, wanted] of [
    [0, ['slow', 'answers'], [[help, still], [AID]]],
    [3, ['slow', 'answers'], [[help, still], [AID]]],
    [6, ['slow', 'answers'], [[still], [help, AID]]],   // "Still working" names 911 too, so it need not wait any longer
    [3, ['slow', 'slow'], [[help, still], [sorry]]],
    [6, ['slow', 'slow'], [[still], [help, sorry]]],
    [12, ['slow', 'slow'], [[still], [sorry]]],
    [3, ['fails', 'fails', 'fails', 'fails', 'end'], [[help, still], [], [], [], [sorry]]],
    [12, ['fails', 'fails', 'fails', 'fails', 'end'], [[still], [], [help], [], [sorry]]],
    [24, ['fails', 'fails', 'fails', 'fails', 'end'], [[still], [], [], [], [help, sorry]]],
    [27, ['fails', 'fails', 'fails', 'fails', 'end'], [[still], [], [], [], [sorry]]],
  ]) {
    const l = await start(true), got = [];
    l.state('down');
    refusing(l, refusals);
    const back = async () => { l.state('up'); await l.tick(); };
    for (const [n, model] of models.entries()) got.push(model === 'end' ? await l.since(() => l.end()) : await l.go(n + 1, model, n ? null : back));
    assert.deepEqual(got, wanted, `${refusals} refused, ${models}`);
    // What the apology said is not said again later.
    assert.deepEqual(await l.since(() => l.tick()), [], `${refusals} refused, ${models}: nothing after it`);
  }

  // It comes back with no cron in between: the turn itself sends what waits.
  const quick = await start(true);
  quick.state('down');
  assert.deepEqual([await quick.go(1, 'slow', async () => quick.state('up')), await quick.go(2, 'slow')], [[help, still], [sorry]]);

  // The first one may have arrived, and the second is the one that waits: the retry takes that up too.
  const second = await start(true);
  second.twilio = async () => second.tries.length === 1 ? reply(503, {code: 20500, status: 503}) : null;
  assert.deepEqual(await second.go(1, 'slow', async () => second.state('down')), []);
  second.state('up');
  assert.deepEqual(await second.go(2, 'fails'), [help, still]);

  // It stays down: the apology waits behind the 911 text, also when the relay comes back right after the turn has looked.
  for (const moment of [false, true]) for (const last of ['slow', 'end']) {
    const l = await start(true);
    l.state('down');
    assert.deepEqual(await l.go(1, last === 'end' ? 'fails' : 'slow'), []);
    let looked = false;
    // The held row's status, then the relay's: the turn deciding about the held 911 text.
    let before = '';
    if (moment) l.after = async q => {
      if (l.row(l.id).status === 'failed' && before.startsWith('SELECT status FROM advisor_messages WHERE id=?') && q.startsWith('SELECT value FROM job_state')) { l.after = null; looked = true; l.state('up'); }
      before = q;
    };
    assert.deepEqual(last === 'end' ? await l.since(() => l.end()) : await l.go(2, 'slow'), [], `${last}, back: ${moment}`);
    assert.equal(looked, moment);
    l.state('up');
    assert.deepEqual(await l.since(() => l.tick()), [help, sorry], `${last}, back: ${moment}`);
  }

  // Everything is refused, the apology too: no try is left, so the cron goes on with the 911 text.
  const lost = await start(true);
  refusing(lost, 99, true);
  assert.deepEqual([await lost.go(1, 'slow'), await lost.go(2, 'slow')], [[], []]);
  lost.twilio = null;
  assert.deepEqual(await lost.since(() => lost.tick()), [help]);

  // The cron is handing the 911 text to the relay when the last try gives up: the apology waits for it.
  const both = await start(true), asked = gate(), go = gate();
  both.state('down');
  await both.go(1, 'fails');
  both.state('up');
  both.twilio = async form => { if (form.get('Body') === help) { asked.open(); await go.wait; } return null; };
  const cron = both.tick();
  await asked.wait;
  let polls = 0;
  await both.end({sleep: async () => { polls++; go.open(); await new Promise(setImmediate); }});
  await cron;
  assert.ok(polls > 0);
  assert.deepEqual(both.handset, [help, sorry]);

  // The relay recovers right after it refused the 911 text for the last time, and a cron tick starts after any database step from there
  // on. When that tick has the 911 text, it is still handing it over when the apology's turn comes. The apology may fail as well, or that tick.
  for (const last of ['slow', 'end']) for (const [apology, later] of [['accepted', 'accepted'], ['refused', 'accepted'], ['accepted', 'refused']]) for (let step = 1, started = true; started; step++) {
    const l = await start(true), asked = gate(), go = gate(), name = `${last}, the apology is ${apology}, a tick after step ${step} is ${later}`;
    let refused = 0, steps = 0, cron = null;
    l.twilio = async form => {
      if (form.get('Body') !== help) return apology === 'refused' && form.get('Body') === sorry ? reply(429, {code: 20001, status: 429}) : null;
      if (l.row(l.id).status !== 'failed') return reply(429, {code: 20001, status: 429});
      if (refused < 3) { refused++; return reply(429, {code: 20001, status: 429}); }
      asked.open(); await go.wait; return later === 'refused' ? reply(429, {code: 20001, status: 429}) : null;
    };
    assert.deepEqual(await l.go(1, last === 'end' ? 'fails' : 'slow'), [still], name);
    l.handset.length = 0;
    l.after = async () => { if (refused === 3 && ++steps === step) { l.after = null; cron = l.tick(); await Promise.race([asked.wait, cron]); } };
    const sleep = async () => { if (cron) go.open(); await new Promise(setImmediate); };
    if (last === 'end') await l.end({sleep}); else await l.go(2, 'slow', null, {sleep});
    if (later === 'refused') assert.deepEqual(l.handset, [sorry], `${name}: told in this turn`);
    go.open();
    await cron;
    started = cron !== null;
    for (let tick = 0; tick < 2; tick++) await l.tick();
    if (apology === 'refused' || later === 'refused') assert.deepEqual(l.handset, [later === 'refused' ? sorry : help], name);
    else {
      assert.ok([[sorry], [help, sorry]].some(texts => isDeepStrictEqual(l.handset, texts)), `${name}: ${l.handset.map(body => body.slice(0, 20))}`);
      seen.add(l.handset.length);
    }
    assert.equal(l.sql.prepare("SELECT COUNT(*) AS n FROM advisor_messages WHERE send_until IS NOT NULL").get().n, 0, `${name}: no claim is left`);
  }
  assert.deepEqual([...seen].sort(), [1, 2], 'the tick had it in some of them, and the apology in others');

  // The same tick beside "Still working", which does not replace the 911 text: both arrive, once, whoever has it.
  // The turn is refused four times: once before the model is asked, and three times before "Still working".
  const order = new Set();
  for (const later of ['accepted', 'refused']) for (let step = 1, started = true; started; step++) {
    const l = await start(true), asked = gate(), go = gate(), name = `a tick after step ${step} is ${later}`;
    let refused = 0, steps = 0, cron = null;
    l.twilio = async form => {
      if (form.get('Body') !== help) return null;
      if (refused < 4) { refused++; return reply(429, {code: 20001, status: 429}); }
      asked.open(); await go.wait; return later === 'refused' ? reply(429, {code: 20001, status: 429}) : null;
    };
    l.after = async () => { if (refused === 4 && ++steps === step) { l.after = null; cron = l.tick(); await Promise.race([asked.wait, cron]); } };
    await l.go(1, 'fails', null, {sleep: async () => { if (cron) go.open(); await new Promise(setImmediate); }});
    assert.ok(l.handset.includes(still), `${name}: told in this turn`);
    go.open();
    await cron;
    started = cron !== null;
    l.twilio = l.after = null;
    for (let tick = 0; tick < 2; tick++) await l.tick();
    assert.deepEqual([...l.handset].sort(), [still, help].sort(), name);
    order.add(l.handset[0]);
    assert.equal(l.sql.prepare("SELECT COUNT(*) AS n FROM advisor_messages WHERE send_until IS NOT NULL").get().n, 0, `${name}: no claim is left`);
  }
  assert.equal(order.size, 2, 'the tick had it in some of them, and "Still working" went first in others');

  // The apology was refused before, and a second delivery sends it again: it waits, whether the cron is still handing over the 911 text
  // or the relay is down.
  for (const down of [false, true]) {
    const twice = await start(true), sending = gate(), refusal = gate();
    refusing(twice, 99, true);
    await twice.go(1, 'fails');
    await twice.end();
    assert.deepEqual([twice.handset, twice.out(twice.id).find(r => r.body === sorry).status], [[], 'failed']);
    twice.sql.prepare("UPDATE advisor_messages SET status='queued' WHERE id=?").run(twice.id);
    twice.twilio = async form => { if (form.get('Body') !== help) return null; sending.open(); await refusal.wait; return reply(429, {code: 20001, status: 429}); };
    if (down) twice.state('down');
    const ticking = down ? null : twice.tick();
    if (!down) await sending.wait;
    await twice.end();
    refusal.open();
    await ticking;
    assert.deepEqual(twice.handset, [], `relay down: ${down}`);
    twice.twilio = null;
    twice.state('up');
    await twice.tick();
    assert.deepEqual(twice.handset, [help, sorry], `relay down: ${down}`);
  }

  // The worker dies with the 911 text reserved: once that has run out, the cron goes on with it. The apology may have arrived.
  const died = await start(true);
  refusing(died, 99);
  await died.go(1, 'fails');
  died.broken = /SET send_until=NULL/;
  died.twilio = async form => form.get('Body') === sorry ? reply(503, {}) : reply(429, {code: 20001, status: 429});
  await died.end();
  died.broken = died.twilio = null;
  assert.deepEqual(await died.since(() => died.tick()), []);
  died.now += 60000;
  assert.deepEqual(await died.since(() => died.tick()), [help]);

  // A failing read stops the apology before it is handed over: the 911 text is free again at once.
  const unread = await start(true);
  refusing(unread, 99);
  await unread.go(1, 'fails');
  unread.after = async q => { if (q.startsWith('UPDATE advisor_messages SET send_until=? WHERE id IN')) { unread.after = null; unread.broken = /^SELECT status FROM advisor_contacts/; } };
  assert.deepEqual(await unread.since(() => unread.end()), []);
  assert.equal(unread.after, null);
  unread.broken = unread.twilio = null;
  assert.deepEqual(await unread.since(() => unread.tick()), [help]);

  // Another delivery is still with the model when the apology goes in its place: its answer follows at once, without the 911 text.
  const behind = await start(false), asking = gate(), told = gate();
  refusing(behind, 99);
  const slower = behind.go(1, 'answers', async () => { asking.open(); await told.wait; });
  await asking.wait;
  await behind.end();
  told.open();
  await slower;
  assert.deepEqual(behind.handset, [sorry, AID]);

  // The AI is not told later that the person got a 911 text which the apology replaced.
  const next = await start(false), asked911 = [];
  refusing(next, 99);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) await next.go(attempt, 'fails');
  assert.deepEqual(await next.since(() => next.end()), [sorry]);
  next.model = async init => { asked911.push(JSON.stringify(JSON.parse(init.body).messages).includes(help)); return answer(AID); };
  await next.run(await next.text(QUESTION));
  assert.deepEqual(asked911, [false]);

  // Twilio has no waiting state, but it refuses too.
  for (const [refusals, wanted] of [[1, [[help, still], [AID]]], [3, [[help, still], [AID]]], [4, [[still], [help, AID]]]]) {
    const l = await start(false);
    refusing(l, refusals);
    assert.deepEqual([await l.go(1, 'slow'), await l.go(2, 'answers')], wanted, `Twilio, ${refusals} refused`);
  }
  // "Still working" is out already and the 911 text is refused again: the try, and the apology in the end, wait only between their own
  // sends (2 s each), never for the claim they hold themselves.
  const brisk = await start(false), waits = [];
  refusing(brisk, 99);
  const sleep = async ms => { waits.push(ms); };
  assert.deepEqual([await brisk.go(1, 'fails', null, {sleep}), await brisk.go(2, 'fails', null, {sleep})], [[still], []]);
  assert.deepEqual(await brisk.since(() => brisk.end({sleep})), [sorry]);
  brisk.sql.prepare("UPDATE advisor_messages SET status='queued' WHERE id=?").run(brisk.id);   // a copy of the dead letter
  brisk.sql.prepare("UPDATE advisor_messages SET status='failed' WHERE in_reply_to=? AND status='dropped'").run(brisk.id);
  assert.deepEqual(await brisk.since(() => brisk.end({sleep})), []);
  assert.deepEqual([...new Set(waits)], [2000]);
  // An apology that went out since the text came in covers it, but not while its own 911 text is refused. This is a clear case that
  // the word check misses.
  const clear = await start(false, CLEAR);
  const older = await clear.text(QUESTION);
  clear.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(clear.now - 2 * MINUTE), older);
  assert.deepEqual(await clear.since(() => clear.dead(older)), [sorry]);
  refusing(clear, 99);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) assert.deepEqual(await clear.go(attempt, 'answers'), attempt === 1 ? [still] : []);
  assert.deepEqual(await clear.since(() => clear.end()), [sorry]);
  stuck.open();
});

// 01 § Idempotency: one apology covers every text sent before it. Each message has an outbound row of its own, so the row alone does not
// stop a second one: two workers may give up on two texts of one person at the same time, and the relay may hold both.
dbTest('two texts of one person fail: one apology covers both, whoever gives up, whenever, and also when it was held', async () => {
  const sorry = noAnswer('en', 'apology', 'sms'), stuck = gate(), refused = () => reply(429, {code: 20001, status: 429}), unsure = () => reply(503, {code: 20500, status: 503});
  const start = async relay => {
    const l = line(relay ? {ADVISOR_CHANNEL: 'bluebubbles'} : {}), over = {channelFor: () => relay ? {...l.adapter, name: 'bluebubbles'} : l.adapter};
    await l.run(await l.text('HELP'), 1, over);
    l.state = value => l.sql.prepare("INSERT INTO job_state(key,value,updated_at) VALUES('advisor.relay',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({state: value}), iso(l.now));
    l.tick = () => quiet(() => releaseHeld(l.env, {...over, sleep: async () => {}, now: () => l.now}));
    /** The last try of a text is over: it lands in the dead letters, or its second try is too slow as well. */
    l.quit = (id, how = 'dead') => how === 'dead' ? l.dead(id, over) : l.run(id, 2, {...over, turnTimeoutMs: 20, handler: async () => { await stuck.wait; return {actions: []}; }});
    l.ids = [await l.text(QUESTION), await l.text('and how do I tie it?')];
    l.now += MINUTE;
    l.handset.length = l.tries.length = 0;
    return l;
  };
  const status = (l, id) => l.out(id).find(row => row.body === sorry)?.status;

  // The first worker is handing its apology over when the second gives up. That one sends nothing beside it. If the first did not
  // go out for certain, the cron sends the second.
  for (const how of [['dead', 'dead'], ['slow', 'dead'], ['dead', 'slow']]) for (const [name, result, tries, second] of [['accepted', null, 1, 'dropped'], ['refused', refused, 2, 'sent'], ['may have arrived', unsure, 2, 'sent']]) {
    const l = await start(false), asked = gate(), go = gate();
    l.twilio = async () => { if (l.tries.length > 1) return null; asked.open(); await go.wait; return result?.() ?? null; };
    const one = l.quit(l.ids[0], how[0]);
    await asked.wait;
    await l.quit(l.ids[1], how[1]);
    await l.tick();
    assert.equal(l.tries.length, 1, `${how}, ${name}: nothing beside it`);
    go.open();
    await one;
    await l.tick();
    assert.deepEqual([l.handset, l.tries.length, status(l, l.ids[1])], [[sorry], tries, second], `${how}, ${name}`);
    await l.tick();
    assert.equal(l.tries.length, tries, `${how}, ${name}: nothing later`);
  }
  // The second gives up after any step of the first one.
  let steps = 0;
  for (let step = 1, started = true; started; step++) {
    const l = await start(false);
    let n = 0;
    started = false;
    l.after = async () => { if (++n === step) { l.after = null; started = true; await l.quit(l.ids[1]); } };
    await l.quit(l.ids[0]);
    if (!started) await l.quit(l.ids[1]);
    l.after = null;
    await l.tick();
    assert.deepEqual(l.handset, [sorry], `after step ${step}`);
    steps = step;
  }
  assert.ok(steps > 8, String(steps));

  // The relay holds both. The cron sends one, and that covers everything sent before it, also a text that fails later. A newer text
  // gets its own. When the first is refused or may be lost, the second goes.
  for (const [name, result, tries] of [['accepted', null, 1], ['refused', refused, 2], ['may have arrived', unsure, 2]]) {
    const l = await start(true);
    l.state('down');
    for (const id of l.ids) await l.quit(id);
    assert.deepEqual([l.tries, ...l.ids.map(id => status(l, id))], [[], 'held', 'held']);
    const before = await l.text('hello?');
    l.now += MINUTE;
    l.state('up');
    l.twilio = async () => l.tries.length === 1 ? result?.() ?? null : null;
    await l.tick();
    await l.tick();
    assert.deepEqual([l.handset, l.tries.length], [[sorry], tries], name);
    await l.quit(before);
    await l.tick();
    assert.deepEqual([l.handset, l.tries.length], [[sorry], tries], `${name}: a text that came in before it`);
    const later = await l.text('anyone there?');
    await l.quit(later);
    assert.deepEqual(l.handset, [sorry, sorry], `${name}: a text that came in after it`);
  }
  // Two ticks at once, and a worker that gives up while a tick is sending the held one.
  for (const both of [true, false]) {
    const l = await start(true), asked = gate(), go = gate();
    l.state('down');
    await l.quit(l.ids[0]);
    if (both) await l.quit(l.ids[1]);
    l.state('up');
    l.twilio = async () => { asked.open(); await go.wait; return null; };
    const one = l.tick();
    await asked.wait;
    await (both ? l.tick() : l.quit(l.ids[1]));
    go.open();
    await one;
    await l.tick();
    assert.deepEqual([l.handset, l.tries.length], [[sorry], 1]);
  }

  // The worker dies with the first apology in hand, and nobody knows whether it arrived: the second goes once its time is up, from the
  // cron, or at once when its own worker gives up only then.
  for (const late of [false, true]) {
    const died = await start(false);
    died.broken = /^UPDATE advisor_messages SET status=\?,provider_id/;
    died.twilio = async () => unsure();
    await died.quit(died.ids[0]);
    died.broken = died.twilio = null;
    if (!late) { await died.quit(died.ids[1]); await died.tick(); }
    assert.deepEqual(died.handset, []);
    died.now += SEND_MS + SEND_SKEW_MS + 1000;
    await (late ? died.quit(died.ids[1]) : died.tick());
    assert.deepEqual(died.handset, [sorry], `gives up late: ${late}`);
  }

  // It covers no answer: one that the relay held goes out after it.
  const mixed = await start(true);
  mixed.state('down');
  await mixed.quit(mixed.ids[0]);
  await mixed.run(mixed.ids[1], 1, {channelFor: () => ({...mixed.adapter, name: 'bluebubbles'}), handler: says({type: 'send_text', text: 'Wet it first.'})});
  mixed.now += MINUTE;
  mixed.state('up');
  await mixed.tick();
  assert.deepEqual(mixed.handset, [sorry, 'Wet it first.']);

  // Nor anybody else's text.
  const pair = await start(false);
  assert.equal((await pair.post({...pair.params(QUESTION), From: PHONE.replace(/.$/, '2')})).status, 200);
  const stranger = pair.queue.at(-1);
  pair.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(pair.now - MINUTE), stranger);
  await pair.quit(pair.ids[0]);
  await pair.quit(stranger);
  assert.deepEqual(pair.handset, [sorry, sorry]);

  // STOP while it waits: it never goes out.
  const stopped = await start(false), asked = gate(), go = gate();
  stopped.twilio = async () => { if (stopped.tries.length > 1) return null; asked.open(); await go.wait; return refused(); };
  const first = stopped.quit(stopped.ids[0]);
  await asked.wait;
  await stopped.quit(stopped.ids[1]);
  go.open();
  await first;
  await stopped.run(await stopped.text('STOP'));
  await stopped.tick();
  assert.deepEqual([stopped.handset.includes(sorry), status(stopped, stopped.ids[1])], [false, 'failed']);
  stuck.open();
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
dbTest('a STOP counts from the moment it is stored: every older text is held back, and a START sent after it works', async () => {
  for (const [older, stop] of [['START', 'STOP'], ['HELP', 'STOP'], [QUESTION, 'STOP'], ['START', 'please stop texting me']]) {
    const l = line();
    await l.known();
    const first = await l.text(older), waiting = await l.text(stop);
    assert.equal(l.contact().status, 'stopped', 'before any turn');
    assert.equal(await l.run(first), 'ack', older);
    assert.deepEqual([l.handset, l.asked], [[], 0], `${older}, then ${stop}`);
    await l.run(waiting);
    assert.equal(l.contact().status, 'stopped');
    // Twilio confirms its own word; ours is the last text for the others, once.
    assert.deepEqual(l.handset, stop === 'STOP' ? [] : [t('en', 'stop_done')]);
    await l.say(stop);
    assert.equal(l.handset.length, stop === 'STOP' ? 0 : 1, 'a second STOP is not answered');
    assert.deepEqual(await l.say('START'), [t('en', 'welcome')], 'a later START works as before');
  }
  // A STOP whose queue entry was lost does not silence someone who came back.
  const l = line();
  await l.known();
  await l.text('STOP');
  assert.deepEqual(await l.say('START'), [t('en', 'welcome')]);
  assert.deepEqual(await l.say('HELP'), [t('en', 'help')]);
});

// #4735 RETURN 1: a STOP could be stored between a text's last look at the contact and the call to Twilio. That look now marks
// the text as being handed over, and a STOP is not stored while a mark is live (channels/claim.ts). Here a signed STOP arrives
// after each database step of the older work in turn, the mark included: after() runs when the step is done and before our
// code has its result. Every call to Twilio then checks that no STOP is stored yet. Each step runs twice: with a sender that
// goes on at once, and with one that stalls until the STOP is stored, however long that takes.
dbTest('a STOP that arrives at any step of an older text, retry, held text or apology: no text is handed to Twilio once it is stored', async () => {
  const failing = async () => reply(500, {type: 'error'});
  const kinds = {
    'START from someone who had stopped': {async before(l) { await l.say('STOP'); return l.text('START'); }, texts: 1},
    HELP: {before: l => l.text('HELP'), texts: 1},
    'an answer': {before: l => l.text(QUESTION), texts: 1},
    'a long answer': {before: l => l.text(QUESTION), work: (l, id) => l.run(id, 1, {handler: async ({contact}) => ({intent: 'test', actions: contact.status === 'active' ? [{type: 'send_text', text: LONG}] : []})}), texts: 3},
    'a refused text sent again': {async before(l) {
      const id = await l.text('HELP');
      l.twilio = async () => reply(429, {code: 20429, status: 429});
      await l.run(id); l.twilio = null;
      l.sql.prepare("UPDATE advisor_messages SET status='queued' WHERE id=?").run(id);
      return id;
    }, work: (l, id) => l.run(id, 2), texts: 1},
    'a held text': {async before(l) {
      const id = await l.text('HELP');
      l.sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,in_reply_to,created_at) VALUES('held1',?,'out','sms','Held.','held',?,?)").run(l.contact().id, id, iso(l.now));
      l.sql.prepare("UPDATE advisor_messages SET status='done' WHERE id=?").run(id);
      return id;
    }, work: l => quiet(() => releaseHeld(l.env, {channelFor: () => l.adapter, sleep: async () => {}, now: () => l.now})), texts: 1},
    'an apology': {async before(l) { l.model = failing; return l.text(QUESTION); }, work: (l, id) => l.dead(id), texts: 1},
  };
  const STOP_TEXT = 'please stop texting me';
  for (const [name, {before, work = (l, id) => l.run(id), texts}] of Object.entries(kinds)) for (const stalls of [false, true]) {
    let waits = 0, steps = 0;
    for (let k = 1; k <= steps + 1; k++) {
      const l = line();
      await l.known();
      const id = await before(l), stored = () => l.sql.prepare('SELECT id FROM advisor_messages WHERE body=?').get(STOP_TEXT)?.id;
      l.handset.length = 0;
      let step = 0, stop = null;
      const crossed = [];
      l.twilio = async form => { if (stored()) crossed.push(form.get('Body')); return null; };
      const hook = async query => {
        if (stop || ++step !== k) return;
        stop = {query, active: l.contact().status === 'active'};
        const tried = gate();
        l.after = async q => { if (q === 'batch') tried.open(); };
        stop.posted = l.post(l.params(STOP_TEXT));
        await tried.wait;
        if (!stored()) {
          waits++;
          if (stalls) { l.sql.prepare("UPDATE advisor_messages SET sent_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 seconds') WHERE send_until IS NOT NULL").run(); l.now += 3000; }
        }
        if (stalls || stored()) await stop.posted;
        l.after = hook;
      };
      l.after = hook;
      await work(l, id);
      if (k === 1) steps = step;
      if (!stop) break;
      const label = `${name}, ${stalls ? 'stalled sender, ' : ''}STOP after step ${k} (${stop.query.slice(0, 60)})`;
      assert.equal((await stop.posted).status, 200, label);
      l.after = null;
      if (l.row(id).status === 'queued') await l.run(id, 2);
      assert.deepEqual(crossed, [], label);
      assert.deepEqual([l.contact().status, notes(l)], ['stopped', 0], label);
      l.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(l.now + 1), stored());
      l.twilio = null;
      const gone = l.handset.length;
      await l.run(stored());
      assert.deepEqual(l.handset.slice(gone), stop.active ? [t('en', 'stop_done')] : [], `${label}: one confirmation, last, unless they had stopped already`);
      assert.deepEqual(await l.say(QUESTION), [], label);
      steps = Math.max(steps, step);
    }
    assert.equal(waits, texts, `${name}: the STOP waits only while a text is being handed over`);
  }
});

dbTest('a text refused at its last look says why; when only their status could not be read in time, the retry sends it once', async () => {
  const look = /^SELECT status FROM advisor_contacts/, mark = /^UPDATE advisor_messages SET sent_at/;
  const cases = [];
  for (const [at, step] of [['the first look', /^SELECT \* FROM advisor_contacts/], ['the last look', look]]) {
    cases.push(['stopped', at, step, l => l.post(l.params('STOP'))], ['status-unread', at, step, async l => { l.broken = step === look ? mark : look; }]);
  }
  cases.push(['status-unread', 'a mark that took too long', mark, async l => { l.now += HANDOFF_MS; }]);
  for (const [error, name, step, meanwhile] of cases) {
    const l = line();
    await l.known();
    const id = await l.text('HELP');
    l.after = async query => { if (step.test(query)) { l.after = null; await meanwhile(l); } };
    assert.equal(await l.run(id), error === 'stopped' ? 'ack' : 'retry', name);
    assert.deepEqual([l.handset, l.out(id).map(r => [r.status, r.error])], [[], [['failed', error]]], `${error}, ${name}`);
    l.broken = null;
    for (const attempt of [2, 3]) await l.run(id, attempt);
    assert.deepEqual(l.handset, error === 'stopped' ? [] : [t('en', 'help')], `${error}, ${name}: redelivered twice`);
  }
  // The other read before a send: whether they ever texted us (outbound-guard.ts hasTexted).
  const read = line();
  await read.known();
  const asked = await read.text('HELP');
  read.broken = /^SELECT 1 AS x FROM advisor_messages WHERE contact_id=\? AND direction='in' AND channel IN/;
  assert.equal(await read.run(asked), 'retry');
  assert.deepEqual([read.handset, read.out(asked).map(r => [r.status, r.error])], [[], [['failed', 'status-unread']]]);
  read.broken = null;
  for (const attempt of [2, 3]) await read.run(asked, attempt);
  assert.deepEqual(read.handset, [t('en', 'help')]);
  // A STOP waits for a claim. A sender whose claim is gone could not hold it up, so it hands nothing over.
  const l = line();
  await l.known();
  const id = await l.text('HELP');
  l.after = async query => { if (look.test(query)) { l.after = null; l.sql.prepare("UPDATE advisor_messages SET send_until=NULL WHERE direction='out'").run(); } };
  await l.run(id);
  assert.deepEqual(l.handset, []);
});

dbTest('a held text whose last look came too late waits for the next tick; a sender that died leaves no time of sending', async () => {
  const mark = /^UPDATE advisor_messages SET sent_at/;
  for (const [name, meanwhile] of [['slow', async l => { l.now += HANDOFF_MS; }], ['unreadable', null]]) {
    const l = line();
    await l.known();
    l.sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at) VALUES('held1',?,'out','sms','Held.','held',?)").run(l.contact().id, iso(l.now));
    const tick = () => quiet(() => releaseHeld(l.env, {channelFor: () => l.adapter, sleep: async () => {}, now: () => l.now}));
    if (meanwhile) l.after = async query => { if (mark.test(query)) { l.after = null; await meanwhile(l); } }; else l.broken = mark;
    await tick();
    assert.deepEqual([l.handset, l.row('held1').status, l.row('held1').sent_at], [[], 'held', null], name);
    l.broken = null;
    for (let i = 0; i < 2; i++) await tick();
    assert.deepEqual([l.handset, l.row('held1').status], [['Held.'], 'sent'], `${name}: sent once`);
  }
  const l = line();
  await l.known();
  l.sql.prepare("INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at,send_until,sent_at) VALUES('dead1',?,'out','sms','x','sending',?,?,?)").run(l.contact().id, iso(T0), iso(T0), iso(T0));
  await quiet(() => releaseHeld(l.env, {channelFor: () => l.adapter, now: () => l.now}));
  assert.deepEqual([l.row('dead1').status, l.row('dead1').sent_at, l.handset], ['unknown', null, []]);
});

// The wait can only delay a STOP, never lose it, and nothing new is handed over during it.
dbTest('a STOP waits only for a text that may still be handed over, and is stored in the end whatever the mark says', async ctx => {
  // Time passes only for the database, whose clock judges the wait: every mark and note gets older by the time slept. The real
  // time a try took is taken off again, so a busy machine does not end the wait early.
  const real = globalThis.setTimeout, stamp = "'%Y-%m-%dT%H:%M:%fZ'";
  let slept = 0, current = null, meanwhile = null, last = 0;
  const pass = seconds => { for (const [table, column] of [['advisor_messages', 'sent_at'], ['job_state', 'value'], ['job_state', 'updated_at']])
    current.sql.prepare(`UPDATE ${table} SET ${column}=strftime(${stamp},${column},'${(-seconds).toFixed(3)} seconds') WHERE ${table === 'job_state' ? "key LIKE 'advisor.stopwait.%'" : 'send_until IS NOT NULL'}`).run(); };
  globalThis.setTimeout = (fn, ms, ...rest) => ms === 100 ? real(async () => { if (++slept > 200) throw Error('the STOP waits for ever'); const at = performance.now(); pass((ms - at + last) / 1000); last = at; await meanwhile?.(); fn(); }, 0) : real(fn, ms, ...rest);
  ctx.after(() => { globalThis.setTimeout = real; });
  const marked = async (sentAt, {status = 'sending', until = iso(T0)} = {}) => {
    const l = line();
    await l.known();
    l.sql.prepare(`INSERT INTO advisor_messages(id,contact_id,direction,channel,body,status,created_at,send_until,sent_at) VALUES('m1',?,'out','sms','On its way.',?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ',${sentAt}))`)
      .run(l.contact().id, status, iso(T0), until);
    slept = 0; meanwhile = null; current = l; last = performance.now();
    return l;
  };
  const stops = l => l.sql.prepare("SELECT COUNT(*) n FROM advisor_messages WHERE body='STOP'").get().n;
  for (const [name, mark] of Object.entries({
    'a worker that died three seconds ago': ["'now','-3 seconds'"], 'a send that has ended': ["'now'", {status: 'sent', until: null}], 'a claim not handed over yet': ['NULL'],
  })) {
    const l = await marked(...mark);
    assert.equal((await l.post(l.params('STOP'))).status, 200, name);
    assert.deepEqual([slept, l.contact().status, stops(l)], [0, 'stopped', 1], name);
  }
  // A mark as old as the sender's limit still counts. A delivery report may say 'sent' while the sender still has pictures to
  // hand over: the claim counts, not the status.
  for (const [age, status] of [[`-${HANDOFF_MS / 1000} seconds`, 'sending'], ['+1 hour', 'sending'], ['+1 hour', 'sent']]) {
    const l = await marked(`'now','${age}'`, {status});
    meanwhile = async () => { if (slept < 3) assert.deepEqual([l.contact().status, stops(l)], ['active', 0]); else l.sql.prepare("UPDATE advisor_messages SET send_until=NULL WHERE id='m1'").run(); };
    assert.equal((await l.post(l.params('STOP'))).status, 200, status);
    assert.deepEqual([slept, l.contact().status, stops(l)], [3, 'stopped', 1], status);
  }
  // A mark that never ends, then the same webhook twice at once, then an erase during the wait.
  const stuck = await marked("'now','+1 hour'");
  assert.equal((await stuck.post(stuck.params('STOP'))).status, 200);
  assert.deepEqual([stuck.contact().status, stops(stuck)], ['stopped', 1]);
  assert.ok(slept > 30 && slept <= 60, `stored after ${slept / 10} s, before Twilio gives up`);
  assert.equal(notes(stuck), 0);
  const twice = await marked("'now','+1 hour'"), params = twice.params('STOP');
  meanwhile = async () => { if (slept === 4) twice.sql.prepare("UPDATE advisor_messages SET send_until=NULL WHERE id='m1'").run(); };
  assert.deepEqual((await Promise.all([twice.post(params), twice.post(params)])).map(r => r.status), [200, 200]);
  assert.deepEqual([twice.contact().status, stops(twice), twice.queue.length, notes(twice)], ['stopped', 1, 1, 0]);
  assert.ok(slept < 10, `the second copy goes on waiting: ${slept}`);
  const erased = await marked("'now','+1 hour'"), {id} = erased.contact();
  meanwhile = async () => { if (slept === 1) for (const q of ['DELETE FROM advisor_messages', 'DELETE FROM job_state', 'DELETE FROM advisor_contacts']) erased.sql.exec(q); };
  assert.equal((await erased.post(erased.params('STOP'))).status, 200);
  assert.deepEqual([slept, erased.contact().status, stops(erased), erased.contact().id === id, notes(erased, id)], [1, 'stopped', 1, false, 0]);   // nothing is put back under the erased id
  // An older text gets ready while the STOP waits: after the first try, halfway, and just before the wait ends. Its sender goes
  // on at once, or hears back from the database only when the STOP is stored. Either way it is not handed over.
  const mark = /^UPDATE advisor_messages SET sent_at/;
  for (const k of [1, 20, 39]) for (const stalls of [false, true]) {
    const l = await marked("'now','+1 hour'"), older = await l.text('HELP'), label = `try ${k}${stalls ? ', slow database' : ''}`;
    let turn = null, posted = null;
    const crossed = [];
    l.twilio = async form => { if (stops(l)) crossed.push(form.get('Body')); return null; };
    meanwhile = async () => {
      if (slept !== k) return;
      const asked = gate();
      l.after = async q => { if (mark.test(q)) { l.after = null; asked.open(); if (stalls) await posted; } };
      turn = l.run(older);
      await (stalls ? asked.wait : turn);
    };
    posted = l.post(l.params('STOP'));
    assert.equal((await posted).status, 200, label);
    const outcome = await turn;
    assert.deepEqual([crossed, l.handset, outcome, l.out(older)[0].error], [[], [], ...(stalls ? ['ack', 'stopped'] : ['retry', 'status-unread'])], label);
    await l.run(older, 2);
    assert.deepEqual([l.handset, l.contact().status, notes(l)], [[], 'stopped', 0], label);
  }
  // The webhook stalls after its first try, longer than its note counts, and a text is marked meanwhile. The wait starts again.
  const late = await marked("'now','+1 hour'"), before = await late.text('HELP'), crossed = [], ready = gate(), go = gate();
  let sending = null;
  late.twilio = async form => { if (stops(late)) crossed.push(form.get('Body')); return null; };
  meanwhile = async () => {
    if (slept === 1) {
      pass(15);
      late.after = async q => { if (mark.test(q)) { late.after = null; ready.open(); await go.wait; } };
      sending = late.run(before);
      await ready.wait;
    }
    if (slept === 20) { go.open(); await sending; }
  };
  assert.equal((await late.post(late.params('STOP'))).status, 200);
  go.open(); await sending;
  assert.deepEqual([crossed, late.handset, late.contact().status, stops(late), notes(late)], [[], [t('en', 'help')], 'stopped', 1, 0]);
  // A webhook that died while it waited holds the person's texts up for 15 s, and nobody else's.
  for (const [age, who, outcome] of [[14, 'them', 'retry'], [15, 'them', 'ack'], [0, 'somebody else', 'ack']]) {
    const l = line();
    await l.known();
    const id = await l.text('HELP'), key = stopWaitKey(who === 'them' ? l.contact().id : `${l.contact().id}0`, sid(77));
    l.sql.prepare("INSERT INTO job_state(key,value,updated_at) VALUES(?,'',strftime('%Y-%m-%dT%H:%M:%fZ','now',?))").run(key, `-${age} seconds`);
    assert.equal(await l.run(id), outcome, `${age} s, ${who}`);
    assert.equal(l.handset.length, outcome === 'ack' ? 1 : 0);
  }
  // Nothing but an opt-out waits.
  const talk = await marked("'now','+1 hour'");
  await talk.post(talk.params('HELP'));
  assert.deepEqual([slept, talk.contact().status, notes(talk)], [0, 'active', 0]);
});

// #4735 RETURN 2: the queue delivers a dead letter once. If saving the opt-out failed then, nothing ever saved it.
dbTest('an opt-out needs no turn: its queue message lost, every try and the dead letter failing, or the advisor switched off meanwhile', async () => {
  const down = /^(?:UPDATE|INSERT)/;
  const lost = {
    'never delivered': async () => {},
    'every try and the dead letter fail': async (l, id) => {
      l.broken = down;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) assert.equal(await l.run(id, attempt), 'retry');
      await l.dead(id);
    },
    'the database is down when the advisor is switched off': async (l, id) => {
      l.broken = down; l.env.TEXT_ADVISOR_ENABLED = 'false';
      assert.equal(await l.run(id), 'ack');
      l.env.TEXT_ADVISOR_ENABLED = 'true';
    },
    'the private preview is switched on': async (l, id) => {
      l.env.ADVISOR_WEB_INVITE = 'invite-code-0123456789';
      assert.equal(await l.run(id), 'ack');
      delete l.env.ADVISOR_WEB_INVITE;
    },
  };
  for (const [name, lose] of Object.entries(lost)) for (const body of ['STOP', 'please stop texting me', 'REVOKE']) {
    const l = await askedForConsent(), label = `${body}: ${name}`;
    l.sql.prepare("UPDATE advisor_boats SET consent_photos_at=?").run(iso(T0));
    await lose(l, await l.text(body));
    l.broken = null;   // the database is back, and the queue has nothing left to deliver
    assert.equal(l.contact().status, 'stopped', label);
    assert.equal(Boolean(l.boat().consent_revoked_at), body === 'REVOKE', `${label}: photo consent`);
    for (const later of ['HELP', QUESTION]) assert.deepEqual(await l.say(later), [], `${label}, then ${later}`);
    assert.deepEqual([l.handset, l.asked], [[], 0], `${label}: no text, no apology`);
    assert.equal((await l.say('START')).length > 0, true, `${label}: their own later START works`);
    assert.equal(l.contact().status, 'active', label);
  }
});

// The webhook reads the text as it stores it: a request to keep some of the texts must not have stopped the person by then.
dbTest('a text that ends some of the texts and keeps others is stored without a STOP, and the model reads it', async () => {
  for (const body of ['Stop texting me, but keep weather alerts', 'stop texting me, but send weather alerts', 'Weather alerts are fine. Stop texting me', 'Send me weather alerts, but please stop', 'Continue sending weather alerts, please stop', 'After Christmas, please stop', 'Stop texting me, just for tonight']) {
    const l = line();
    await l.known();
    l.model = async () => answer('Do you want all texts to end, or only some?');
    const id = await l.text(body);
    assert.deepEqual([l.contact().status, l.row(id).intent], ['active', null], body);
    await l.run(id);
    assert.deepEqual([l.contact().status, l.asked, l.handset], ['active', 1, ['Do you want all texts to end, or only some?']], body);
    // The same request without the wish is stopped by the webhook, before any turn.
    await l.text('Stop texting me');
    assert.equal(l.contact().status, 'stopped');
  }
});

// An opt-out only the model can read is saved when it answers, with a mark on the text. From then on it is a STOP like any other.
dbTest('an opt-out only the model can read: a try that fails after it does not ask again, and a START sent before it cannot undo it', async () => {
  const OWN = 'I think we are finished here, lose the digits';
  const optOut = async () => reply(200, {content: [{type: 'tool_use', id: 't1', name: 'stop_texts', input: {}}], stop_reason: 'tool_use', usage: {}});
  const l = line();
  await l.known();
  l.model = optOut;
  const id = await l.text(OWN), look = /^SELECT status FROM advisor_contacts/;
  l.broken = look;   // the opt-out is saved, but the confirmation cannot go out yet
  assert.equal(await l.run(id), 'retry');
  assert.deepEqual([l.contact().status, l.row(id).intent, l.handset, l.asked], ['stopped', 'stop', [], 1]);
  l.broken = null;
  l.model = async () => answer('Lingcod are on the reef.');   // a second reading could go the other way
  for (const attempt of [2, 3]) await l.run(id, attempt);
  assert.deepEqual([l.handset, l.asked, l.row(id).intent], [[t('en', 'stop_done')], 1, 'stop']);
  for (const later of ['HELP', QUESTION]) assert.deepEqual(await l.say(later), [], later);
  assert.equal((await l.say('START')).length, 1, 'their own later START works');

  // In a registration the next text is the answer to our question: an opt-out must not become the boat's name.
  const boat = line();
  await boat.known();
  await boat.say('register my boat');
  boat.model = optOut;
  assert.deepEqual(await boat.say('I think we are finished, forget this number'), [t('en', 'stop_done')]);
  assert.equal(boat.contact().status, 'stopped');

  // STOP, then a START that is stuck in the queue. They come back with YES, change their mind in their own words, and only then is the START handled.
  const late = line();
  await late.known();
  await late.say('STOP');
  const start = await late.text('START');
  await late.say('YES');
  late.model = optOut;
  assert.deepEqual(await late.say(OWN), [t('en', 'stop_done')]);
  const sent = late.handset.length;
  await late.run(start, 2);
  assert.deepEqual([late.contact().status, late.handset.length], ['stopped', sent]);

  // The same, with the opt-out delivered twice: the first copy is still waiting for the model, which reads it as fishing talk.
  const both = line();
  await both.known();
  await both.say('STOP');
  const stuck = await both.text('START');
  await both.say('YES');
  const own = await both.text(OWN), entered = gate(), go = gate();
  both.model = async () => { if (both.asked > 1) return optOut(); entered.open(); await go.wait; return answer('Lingcod are on the reef.'); };
  const slow = both.run(own);
  await entered.wait;
  await both.run(own, 2);
  go.open(); await slow;
  const confirmed = both.handset.length;
  assert.deepEqual([both.handset.at(-1), both.row(own).intent], [t('en', 'stop_done'), 'stop']);
  await both.run(stuck, 2);
  assert.deepEqual([both.contact().status, both.handset.length], ['stopped', confirmed]);

  // Every try fails right after the opt-out is saved: no apology, not even once they have come back.
  const dead = line();
  await dead.known();
  dead.model = optOut;
  const lost = await dead.text(OWN);
  dead.broken = look;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) await dead.run(lost, attempt);
  dead.broken = null;
  assert.deepEqual([dead.contact().status, dead.handset, dead.asked], ['stopped', [], 1]);
  assert.deepEqual(await dead.say('START'), [t('en', 'welcome')]);
  await dead.dead(lost);
  assert.deepEqual([dead.contact().status, dead.handset.length], ['active', 1]);
});

// 01 § request flow, steps 2-3: the text and the opt-out in it are one write, so the provider's next try saves both. Twilio
// tries again after a 503 only when the webhook address asks for it, so the address the owner pastes must.
dbTest('an opt-out that cannot be saved is not stored or acknowledged either, and the same text sent again works', async () => {
  const l = line();
  await l.known();
  const params = l.params('STOP'), stored = () => l.sql.prepare('SELECT COUNT(*) n FROM advisor_messages').get().n, before = stored();
  l.broken = /SET status='stopped'/;
  assert.equal((await l.post(params)).status, 503);
  assert.deepEqual([l.contact().status, stored(), l.queue], ['active', before, []]);
  l.broken = null;
  assert.equal((await l.post(params)).status, 200);
  assert.deepEqual([l.contact().status, stored()], ['stopped', before + 1]);
  l.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(l.now), l.queue.at(-1));   // the webhook stamps the real clock
  // Its turn may still fail to the end after the person came back: no apology for a STOP.
  const stop = l.queue.at(-1);
  // Twilio sending it a third time, after the person came back, does not stop them again.
  await l.say('START');
  assert.equal((await l.post(params)).status, 200);
  assert.equal(l.contact().status, 'active');
  const texts = l.handset.length;
  await l.dead(stop);
  assert.deepEqual([l.row(stop).status, l.handset.length, l.contact().status], ['failed', texts, 'active']);
  for (const doc of ['operations/runbooks/advisor-twilio-setup.md', 'operations/runbooks/advisor-port-to-twilio.md', 'plans/text-advisor/03-channels.md']) {
    const addresses = readFileSync(new URL(`../docs/${doc}`, import.meta.url), 'utf8').match(/https:\/\/skippercast\.com\/api\/advisor\/inbound\/twilio\/<\S+/g);
    assert.ok(addresses?.length && addresses.every(a => a.includes('#rc=3&rp=all')), `${doc}: ${addresses}`);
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

// ---- private storage down: the list of erased boats cannot be checked (AGE-7726, server/fleet/erase.ts) --------------

/**
 * A known texter while the copy of the do-not-collect list cannot be read. The model would name a boat. Here the real queue
 * entry and the real inline turn run, so Twilio and the model are reached through the global fetch, which `t` replaces.
 */
async function storageDown(t, vars = {}) {
  const l = line({FLEET_ENABLED: 'true', ...vars});
  await l.known();
  l.model = async () => answer('Sea Example is going out.');
  l.env.ADVISOR_MEDIA = {...fakeBucket(), async get() { if (l.down) throw Error('storage down'); return null; }};
  l.down = true;
  l.asked = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).startsWith('https://api.anthropic.com/')) { l.asked++; return l.model(init); }
    if (l.ticking && !String(url).startsWith('https://api.twilio.com/')) return reply(200, {completed_at: iso(Date.now()), published_at: iso(Date.now()), run_id: '1'});   // the other parts of the cron
    assert.ok(String(url).startsWith('https://api.twilio.com/'), `unexpected request to ${url}`);
    l.handset.push(new URLSearchParams(init.body).get('Body'));
    return reply(201, {sid: sid(8000 + l.handset.length), status: 'queued', error_code: null});
  });
  l.deliver = (id, queue = ADVISOR_QUEUE_NAME) => {
    const seen = [];
    return quiet(() => worker.queue({queue, messages: [{id, timestamp: new Date(), body: {message_id: id}, attempts: 1, ack() { seen.push('ack'); }, retry() { seen.push('retry'); }}], ackAll() { seen.push('ack'); }, retryAll() { seen.push('retry'); }}, l.env)).then(() => seen);
  };
  l.cron = async () => { l.ticking = true; try { await quiet(() => worker.scheduled({cron: '*/15 * * * *'}, l.env, {waitUntil() {}})); } finally { l.ticking = false; } };
  return l;
}
const UNCHECKED = /do-not-collect list cannot be checked/;

dbTest('storage down: a text is taken and queued but not answered, the queue run throws, and the same text is answered once storage is back', async t => {
  const l = await storageDown(t);
  assert.equal((await l.post(l.params(QUESTION))).status, 200);
  const [id] = l.queue;
  assert.equal(l.queue.length, 1); assert.equal(l.row(id).status, 'queued'); assert.equal(l.row(id).body, QUESTION);
  await assert.rejects(l.deliver(id), UNCHECKED);
  assert.deepEqual([l.handset, l.asked, l.row(id).status], [[], 0, 'queued'], 'nothing sent, no model asked, still waiting');
  l.down = false;
  assert.deepEqual(await l.deliver(id), ['ack']);
  assert.deepEqual([l.handset, l.row(id).status], [['Sea Example is going out.'], 'done']);
});

// AGE-7726, the fifth review: the 911 text names no boat, so it waits for no check, no storage and no database.
const SINKING = 'we are sinking off the harbor', HURT = 'my buddy cant breathe', HELP = "If you're in immediate danger, call 911 now. On the water, call the Coast Guard on VHF channel 16. I can't contact rescuers or send help.";
dbTest('a 911 text never waits: storage down, database down, or both', async t => {
  // Storage down: the queue run cannot check the list. The 911 text goes out, once, and the answer follows when storage is back.
  const l = await storageDown(t);
  assert.equal((await l.post(l.params(HURT))).status, 200); const [id] = l.queue;
  await assert.rejects(l.deliver(id), UNCHECKED); await assert.rejects(l.deliver(id), UNCHECKED);
  assert.deepEqual([l.handset, l.asked, l.row(id).status], [[HELP], 0, 'queued'], 'at once, and once; the answer waits');
  await assert.rejects(l.cron(), /cron run failed/); assert.deepEqual(l.handset, [HELP]);
  l.down = false; await l.cron(); for (const m of l.queue.slice(1)) await l.deliver(m);
  assert.deepEqual([l.handset, l.row(id).status], [[HELP, 'Sea Example is going out.'], 'done']);
  // Without a queue the turn runs in the webhook.
  l.down = true; l.sql.exec('DELETE FROM fleet_do_not_collect'); const queue = l.env.ADVISOR_QUEUE; delete l.env.ADVISOR_QUEUE;
  await l.post(l.params(SINKING)); assert.deepEqual(l.handset.slice(2), [HELP]); l.env.ADVISOR_QUEUE = queue;
  t.mock.restoreAll();

  // The provider refuses it while storage is down: the next cron tries again, also when the queue has given up.
  const r = await storageDown(t), send = globalThis.fetch; let refuse = true;
  t.mock.method(globalThis, 'fetch', async (url, init) => refuse && String(url).startsWith('https://api.twilio.com/') ? reply(400, {code: 20001}) : send(url, init));
  await r.post(r.params(SINKING)); await assert.rejects(r.deliver(r.queue[0]), UNCHECKED); assert.deepEqual(r.handset, []);
  refuse = false; await assert.rejects(r.cron(), /cron run failed/); await assert.rejects(r.cron(), /cron run failed/); assert.deepEqual([r.handset, r.asked], [[HELP], 0]);
  t.mock.restoreAll();

  // Database down, with storage up and with both down: nothing can be stored, so the provider is told to come back, and the 911 text goes out.
  for (const down of [false, true]) {
    const b = await storageDown(t), db = b.env.DB; b.down = down;
    const dead = () => { throw Error('database down'); }; b.env.DB = {prepare: dead, batch: dead, exec: dead};
    for (let n = 0; down && n < 10; n++) b.params('');   // other message ids than in the first round: this Worker remembers those
    const params = b.params(SINKING); assert.equal((await quiet(() => b.post(params))).status, 503); assert.equal((await quiet(() => b.post(params))).status, 503, 'the provider comes again');
    assert.deepEqual([b.handset, b.asked], [[HELP], 0], `storage ${down ? 'down' : 'up'}`);
    for (const calm of [QUESTION, 'STOP']) assert.equal((await quiet(() => b.post(b.params(calm)))).status, 503); assert.equal(b.handset.length, 1, 'nothing else goes out');
    // The web chat's answer is the response itself.
    const chat = text => quiet(() => worker.fetch(new Request('https://skippercast.com/api/advisor/web/message', {method: 'POST', body: JSON.stringify({text}), headers: {Origin: 'https://skippercast.com', 'Content-Type': 'application/json'}}), b.env, {waitUntil() {}}));
    const said = await chat(SINKING); assert.deepEqual([said.status, (await said.json()).replies.map(x => x.text)], [200, [HELP]]); assert.equal((await chat(QUESTION)).status, 503);
    b.env.DB = undefined; assert.equal((await quiet(() => b.post(b.params(SINKING)))).status, 503); assert.deepEqual(b.handset, [HELP, HELP]);
    b.env.ADVISOR_REPLIES_ENABLED = 'false'; await quiet(() => b.post(b.params(SINKING))); assert.equal(b.handset.length, 2, 'replies are switched off');
    b.env.DB = db; t.mock.restoreAll();
  }
});

// Twilio confirms STOP itself; it doesn't know ALTO, so that confirmation is ours (03 § Twilio "As built").
dbTest('storage down: an opt-out counts at once, and ours is confirmed once when storage is back', async t => {
  for (const [word, confirmations] of [['STOP', 0], ['ALTO', 1]]) {
    const l = await storageDown(t);
    assert.equal((await l.post(l.params(word))).status, 200);
    assert.equal(l.contact().status, 'stopped', word); assert.deepEqual(l.handset, []);
    await assert.rejects(l.deliver(l.queue[0]), UNCHECKED);
    l.down = false;
    await l.deliver(l.queue[0]); await l.deliver(l.queue[0]);
    assert.equal(l.handset.length, confirmations, word); assert.deepEqual([l.contact().status, l.row(l.queue[0]).status], ['stopped', 'done']);
    t.mock.restoreAll();
  }
});

// The dead-letter queue delivers once (max_retries 0). A text that only waited for this check is kept and answered when storage is back.
dbTest('review 8: storage down longer than the retries: the text waits, and is answered once when storage is back', async t => {
  assert.equal(ADVISOR_QUEUES.consumers.find(c => c.queue === ADVISOR_DLQ_NAME).max_retries, 0);
  const l = await storageDown(t);
  await l.post(l.params(QUESTION));
  const [id] = l.queue;
  for (let n = 0; n < MAX_ATTEMPTS; n++) await assert.rejects(l.deliver(id), UNCHECKED);
  assert.deepEqual(await l.deliver(id, ADVISOR_DLQ_NAME), ['ack']);
  await assert.rejects(l.cron(), /cron run failed/);
  assert.deepEqual([l.row(id).status, l.row(id).body, l.handset, l.asked, l.queue.length], ['queued', QUESTION, [], 0, 1], 'not failed, no apology, still waiting');
  l.down = false;
  await l.cron(); await l.cron();
  assert.deepEqual(l.queue, [id, id], 'queued again, once');
  await l.deliver(id); await l.deliver(id); await l.cron();
  assert.deepEqual([l.handset, l.row(id).status, l.row(id).error, l.queue.length], [['Sea Example is going out.'], 'done', null, 2]);

  // Storage is back when the dead letter comes: no wait for the cron.
  await l.post(l.params(QUESTION)); const next = l.queue.at(-1); l.down = true; l.sql.exec('DELETE FROM fleet_do_not_collect');
  l.env.DB = {...l.env.DB};   // another isolate, which has not checked the list yet
  await assert.rejects(l.deliver(next), UNCHECKED); l.down = false;
  await l.deliver(next, ADVISOR_DLQ_NAME); assert.deepEqual([l.row(next).status, l.queue.at(-1), l.queue.length], ['queued', next, 4]);
});

dbTest('second review, 6: a text that waited more than an hour is not lost: one apology, it goes on waiting, and is answered once when storage is back', async t => {
  const l = await storageDown(t), age = (id, minutes) => l.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(Date.now() - minutes * MINUTE), id), sorry = noAnswer('en', 'apology', 'sms');
  await l.post(l.params(QUESTION)); await l.post(l.params(QUESTION));
  const [old, fresh] = l.queue;
  for (const id of [old, fresh]) await assert.rejects(l.deliver(id), UNCHECKED);
  age(old, 61); age(fresh, 58);
  await assert.rejects(l.cron(), /cron run failed/); await assert.rejects(l.cron(), /cron run failed/);
  assert.deepEqual([l.row(old).status, l.row(fresh).status, l.handset, l.asked], ['queued', 'queued', [sorry], 0], 'the apology closes nothing');
  await l.deliver(old, ADVISOR_DLQ_NAME); assert.equal(l.row(old).status, 'queued', 'a dead letter after the apology closes nothing either');
  await assert.rejects(l.deliver(old), UNCHECKED); await l.deliver(old, ADVISOR_DLQ_NAME); age(old, 60 * 9);
  l.sql.exec('UPDATE advisor_contacts SET last_error_notice_at=NULL'); await assert.rejects(l.cron(), /cron run failed/);
  assert.deepEqual([l.row(old).status, l.handset], ['queued', [sorry]], 'nine hours later: no second apology for the same text');
  l.down = false; await l.cron(); await l.cron();
  assert.deepEqual(l.queue, [old, fresh, old, fresh]); for (const id of [old, fresh, old, fresh]) await l.deliver(id);
  assert.deepEqual([l.row(old).status, l.row(old).body, l.row(old).error, l.row(fresh).status], ['done', QUESTION, null, 'done']); assert.deepEqual(l.handset, [sorry, 'Sea Example is going out.', 'Sea Example is going out.'], 'each text has its one answer');
  // A turn that failed by itself is a dead letter like any other.
  await l.post(l.params(QUESTION)); const own = l.queue.at(-1); await l.deliver(own, ADVISOR_DLQ_NAME); assert.equal(l.row(own).status, 'failed');
});

dbTest('second review, 6: a stop between any two steps leaves the waiting text where the next run finds it', async t => {
  for (const down of [true, false]) for (let at = 0; ; at++) {
    const l = await storageDown(t); await l.post(l.params(QUESTION)); const [id] = l.queue; await assert.rejects(l.deliver(id), UNCHECKED);
    l.sql.prepare('UPDATE advisor_messages SET created_at=? WHERE id=?').run(iso(Date.now() - 61 * MINUTE), id);
    l.down = down;
    // The Worker stops for good at write number `at` of this run: nothing after it is written either.
    const db = l.env.DB, queue = l.env.ADVISOR_QUEUE; let n = 0, hit = false; const write = async go => { if (n++ < at) return go(); hit = true; throw Error('stopped'); };
    const wrap = s => ({plain: s, bind(...a) { s.bind(...a); return this; }, first: () => s.first(), all: () => s.all(), run: () => write(() => s.run())});
    const stops = {...l.env, DB: {prepare: q => wrap(db.prepare(q)), batch: q => write(() => db.batch(q.map(x => x.plain)))}, ...(queue ? {ADVISOR_QUEUE: {send: m => write(() => queue.send(m))}} : {})};
    await quiet(() => resumeUnchecked(stops, {channelFor, handler: engineHandler}, !down).catch(() => {}));
    assert.ok(['queued', 'processing'].includes(l.row(id).status), `write ${at}: not closed`); assert.ok(/^list-unchecked/.test(l.row(id).error ?? '') || l.queue.length > 1, `write ${at}: noted, or in the queue again`);
    l.down = false; await l.cron(); for (const m of l.queue.slice(1)) await l.deliver(m);
    assert.equal(l.row(id).status, 'done', `write ${at}`); assert.equal(l.handset.filter(x => x === 'Sea Example is going out.').length, 1, `write ${at}: one answer`); assert.ok(l.handset.length <= 2, `write ${at}: one apology at most`);
    t.mock.restoreAll();
    if (!hit) { assert.ok(at >= 3, `${at} writes`); break; }
  }
});

dbTest('third review, 5: only the note of this very try is cleared: a newer failure keeps its own, and no dead letter closes the text', async t => {
  /** The queue delivers at once: between the send and the write after it, the turn has run. */
  const l = await storageDown(t); await l.post(l.params(QUESTION)); const [id] = l.queue, {send} = l.env.ADVISOR_QUEUE; await assert.rejects(l.deliver(id), UNCHECKED);
  const again = () => quiet(() => resumeUnchecked(l.env, {channelFor, handler: engineHandler}, true));
  l.env.ADVISOR_QUEUE = {async send(m) { await send(m); for (let n = 0; n < MAX_ATTEMPTS; n++) await assert.rejects(l.deliver(id), UNCHECKED); }};
  await again();
  assert.deepEqual([l.row(id).status, l.row(id).error], ['queued', 'list-unchecked'], 'the newer note stands');
  await l.deliver(id, ADVISOR_DLQ_NAME); assert.deepEqual([l.row(id).status, l.handset], ['queued', []], 'so its dead letter closes nothing');

  // An older copy of the text dies while the new one is still in the queue.
  l.env.ADVISOR_QUEUE = {send}; await again(); assert.ok(!/^list-unchecked/.test(l.row(id).error)); const copies = l.queue.length;
  await l.deliver(id, ADVISOR_DLQ_NAME); assert.deepEqual([l.row(id).status, l.handset, l.queue.length], ['queued', [], copies], 'nor does that one');
  await again(); assert.equal(l.queue.length, copies + 1);

  // The check fails again just as an older copy is about to be closed.
  l.sql.prepare('UPDATE advisor_messages SET error=NULL WHERE id=?').run(id); const db = l.env.DB, note = () => l.sql.prepare("UPDATE advisor_messages SET error='list-unchecked' WHERE id=?").run(id);
  l.env.DB = {...db, prepare(q) { if (/SET status='failed'/.test(q)) note(); return db.prepare(q); }};
  await l.deliver(id, ADVISOR_DLQ_NAME); l.env.DB = db; assert.deepEqual([l.row(id).status, l.handset], ['queued', []]);

  // Two runs at once: each has a note of its own, and the first does not clear the second's.
  let second = null; l.env.ADVISOR_QUEUE = {async send(m) { await send(m); if (!second) { second = 'running'; await again(); second = l.row(id).error; l.sql.prepare("UPDATE advisor_messages SET error='list-unchecked:another-try' WHERE id=?").run(id); } }};
  await again(); assert.equal(l.row(id).error, 'list-unchecked:another-try'); assert.equal(second, 'list-requeued');
  l.env.ADVISOR_QUEUE = {send}; l.down = false; await l.cron(); for (const m of l.queue) await l.deliver(m);
  assert.deepEqual([l.row(id).status, l.row(id).error, l.handset], ['done', null, ['Sea Example is going out.']], 'one answer, whatever happened before');
});

dbTest('review 8: an opt-out counts at once and through the whole outage', async t => {
  const l = await storageDown(t);
  await l.post(l.params('ALTO')); const [id] = l.queue;
  assert.equal(l.contact().status, 'stopped');
  await assert.rejects(l.deliver(id), UNCHECKED); await l.deliver(id, ADVISOR_DLQ_NAME); assert.deepEqual([l.contact().status, l.handset], ['stopped', []]);
  l.down = false; await l.cron(); await l.deliver(id); assert.deepEqual([l.contact().status, l.handset.length, l.row(id).status], ['stopped', 1, 'done'], 'and is confirmed once');
});

dbTest('review 9: the advisor\'s scheduled work does not run while the list cannot be checked, and the cron run is a failure', async t => {
  const l = await storageDown(t), slots = () => l.sql.prepare("SELECT COUNT(*) n FROM job_state WHERE key LIKE 'advisor.slot.%'").get().n;
  t.mock.timers.enable({apis: ['Date'], now: Date.parse('2026-10-05T19:00:00Z')});   // noon in Morro Bay: the daily slots are due
  await assert.rejects(l.cron(), /cron run failed/); assert.equal(slots(), 0);
  l.down = false; await l.cron(); assert.ok(slots() > 0, 'the same run with storage up does run them');
});

// Without the queue's check the turn makes its own (server/advisor/inbound.ts dispatchInbound).
dbTest('review 8: the queue refuses a text: the turn in the webhook answers, but with storage down the text waits for the cron', async t => {
  for (const down of [false, true]) {
    const l = await storageDown(t);
    l.down = down;
    l.env.ADVISOR_QUEUE = {async send() { throw Error('queue down'); }};
    assert.equal((await l.post(l.params(QUESTION))).status, 200);
    assert.deepEqual([l.handset, l.asked], down ? [[], 0] : [['Sea Example is going out.'], 1]);
    if (down) { delete l.env.ADVISOR_QUEUE; l.down = false; await l.cron(); await l.cron(); assert.deepEqual([l.handset, l.asked], [['Sea Example is going out.'], 1], 'without a queue the cron runs the turn'); }
    t.mock.restoreAll();
  }
});

dbTest('storage down: only the webhooks and the health answer are let through; every other advisor route, a boat page and the admin answer 503', async t => {
  const routes = advisorPublic.routes.filter(r => r.path.startsWith('/api/advisor/') && !r.path.endsWith('*')).map(r => [r.method, r.path.replace(/:\w+/g, 'x')]);
  const passed = routes.filter(([, path]) => TAKES_IN.test(path)).map(r => r.join(' ')).sort();
  assert.deepEqual(passed, ['GET /api/advisor/inbound/meta', 'POST /api/advisor/inbound/bluebubbles/x', 'POST /api/advisor/inbound/meta', 'POST /api/advisor/inbound/twilio-status/x', 'POST /api/advisor/inbound/twilio/x']);
  const l = await storageDown(t), held = [...routes.filter(([, path]) => !TAKES_IN.test(path) && !SHOWS_NONE.test(path)), ['GET', '/boats/sea-example'], ['GET', '/api/admin/fleet/vessels'], ['GET', '/api/advisor/inbound/new'], ['POST', '/api/advisor/inbound/twilio/x/y']];
  assert.ok(held.some(([, path]) => path === '/api/advisor/web/message') && held.length > 12);
  for (const [method, path] of held) assert.equal((await quiet(() => worker.fetch(new Request(`https://skippercast.com${path}`, {method}), l.env))).status, 503, `${method} ${path}`);
  const health = await quiet(() => worker.fetch(new Request('https://skippercast.com/api/advisor/health'), l.env)); assert.equal(health.status, 200); assert.deepEqual(Object.keys(await health.json()), ['enabled', 'channel', 'providers', 'relay'], 'it shows no boat');
});
